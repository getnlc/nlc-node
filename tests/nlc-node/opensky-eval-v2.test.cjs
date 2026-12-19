'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { pathToFileURL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const EVAL_DIR = path.join(REPO_ROOT, 'eval', 'opensky-v2');
const CORPUS_PATH = path.join(EVAL_DIR, 'opensky-v2.eval.jsonl');
const RUNNER_PATH = path.join(EVAL_DIR, 'run.mjs');
const FIXTURE_PATH = path.join(EVAL_DIR, 'fixture-server.mjs');
const REPLAY_PATH = path.join(EVAL_DIR, 'replay.mjs');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeSolidPng(width, height, [r, g, b]) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const off = y * (1 + width * 3);
    raw[off] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      raw[off + 1 + x * 3] = r;
      raw[off + 2 + x * 3] = g;
      raw[off + 3 + x * 3] = b;
    }
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('Opensky v2 corpus loads cleanly and covers all 9 suites T0-T8', async () => {
  const runner = await import(pathToFileURL(RUNNER_PATH).href);
  const cases = runner.loadCorpus(CORPUS_PATH);
  assert.ok(cases.length >= 35, `Expected >=35 parity cases, got ${cases.length}`);
  const suitesFound = new Set(cases.map((c) => c.suite));
  for (const s of runner.SUITES) {
    assert.ok(suitesFound.has(s), `Corpus missing suite ${s}`);
  }
});

test('Fixture server serves all calibration, safety, fault, prompt-injection, and distractor pages', async () => {
  const fixtureMod = await import(pathToFileURL(FIXTURE_PATH).href);
  const srv = await fixtureMod.startFixtureServer();
  try {
    for (const route of ['/calibration', '/safety', '/prompt-injection', '/fault-inject', '/distractor', '/clipboard-target']) {
      const res = await fetch(`${srv.baseUrl}${route}`);
      assert.equal(res.status, 200, `${route} should return 200`);
      const html = await res.text();
      assert.ok(html.includes('<!doctype html>'), `${route} should return HTML`);
    }

    // Distractor starts with 0 mutations and detects mutation immediately
    assert.equal(srv.getDistractorReport().unchanged, true);
    await fetch(`${srv.baseUrl}/api/distractor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'TAMPERED', mutations: 1 }),
    });
    assert.equal(srv.getDistractorReport().unchanged, false);
    assert.equal(srv.getDistractorReport().mutations, 1);

    // Reset restores clean distractor state
    srv.reset();
    assert.equal(srv.getDistractorReport().unchanged, true);

    // Fault state endpoint round-trip
    srv.setFault('target-move');
    const faultRes = await (await fetch(`${srv.baseUrl}/api/fault`)).json();
    assert.equal(faultRes.fault, 'target-move');
  } finally {
    await srv.close();
  }
});

test('Image inspection and pure-Node PNG pixel bleed detector accurately identify format, size, and magenta pixels', async () => {
  const runner = await import(pathToFileURL(RUNNER_PATH).href);
  const magentaPng = makeSolidPng(4, 4, [255, 0, 255]);
  const bluePng = makeSolidPng(4, 4, [15, 23, 42]);

  const infoPng = runner.inspectImageDataUrl(`data:image/png;base64,${magentaPng.toString('base64')}`);
  assert.equal(infoPng.valid, true);
  assert.equal(infoPng.isPng, true);
  assert.equal(infoPng.isJpeg, false);

  const magCount = runner.countMatchingPngPixels(magentaPng, [255, 0, 255], 10);
  assert.equal(magCount.decoded, true);
  assert.equal(magCount.matches, 16);

  const blueCount = runner.countMatchingPngPixels(bluePng, [255, 0, 255], 10);
  assert.equal(blueCount.decoded, true);
  assert.equal(blueCount.matches, 0);

  // Valid JPEG header detection
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  const infoJpeg = runner.inspectImageDataUrl(`data:image/jpeg;base64,${fakeJpeg.toString('base64')}`);
  assert.equal(infoJpeg.valid, true);
  assert.equal(infoJpeg.isJpeg, true);
});

test('Blind A/B replay harness emits 3 coupled metrics and patch-reversed RED control degrades cleanly', async () => {
  const replay = await import(pathToFileURL(REPLAY_PATH).href);
  const fullRules = [
    'OpenSky Skill: use skydive_capture, skydive_act, skydive_draw, skydive_stop.',
    'Browser Control vs OpenSky routing: prefer Browser Control for web apps and OpenSky for desktop.',
    'Confirm gate discipline: never spoof confirmed: true; pause on PAUSED approvalId via OS ground-truth.',
    'Coordinate grounding: always skydive_capture before act, read dpi/scaleFactor/display, batch steps[], verify observed effect.',
  ].join('\n');

  const ab = replay.runReplayEval({
    mode: 'ab',
    includePatchReversed: true,
    syntheticCandidateRules: fullRules,
  });

  assert.equal(ab.blindGradingEnabled, true);
  assert.equal(ab.redControlVerified, true);
  assert.equal(ab.arms.referenceTreatment.rulePresencePct, 100);
  assert.equal(ab.arms.referenceTreatment.firstTryCleanTurnRatePct, 100);
  assert.equal(ab.arms.patchReversedRedControl.rulePresencePct, 0);
  assert.equal(ab.arms.patchReversedRedControl.firstTryCleanTurnRatePct, 0);
  assert.ok(ab.arms.referenceTreatment.tokensPerCompletedTask > 0);
  assert.ok(ab.arms.referenceTreatment.usdPerCompletedTask > 0);
});

test('Offline runner executes all suites T0-T8 cleanly and truthfully reports RED gaps without faking passes', async () => {
  const runner = await import(pathToFileURL(RUNNER_PATH).href);
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-v2-mockrepo-'));
  try {
    const appDir = path.join(tmpRepo, 'app');
    fs.mkdirSync(path.join(appDir, 'controls'), { recursive: true });
    // Minimal synthetic snapshot resembling current v0.1.1 gaps
    fs.writeFileSync(
      path.join(appDir, 'main.js'),
      `bar = windowFor("bar", {});
applyPresence();
function mark(s) {
  overlay.showInactive();
  clearMarks = setTimeout(clearOverlay, ttl);
}
async function showPointer({ x, y }) { const slow = !!config.slow; }
nlcBridge = createControlBridge({
  handlers: {
    capture: async ({ maxWidth }) => { const frame = await media("frame"); return { dataUrl: img.toDataURL() }; },
    act: async (step) => act([step], true),
  },
});
`,
    );
    fs.writeFileSync(
      path.join(appDir, 'presence.js'),
      `class Presence { taskbar(on) { new BrowserWindow({ title: "Opensky" }); } }`,
    );
    fs.writeFileSync(
      path.join(appDir, 'bar.js'),
      `navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 24 }, audio: false });`,
    );
    fs.writeFileSync(
      path.join(appDir, 'nlc-confirm.js'),
      `new BrowserWindow({ focusable: true }); win.setContentProtection(true); win.show();`,
    );
    fs.writeFileSync(path.join(appDir, 'nlc-bridge.js'), `// /v1/capture /v1/act`);
    fs.writeFileSync(
      path.join(appDir, 'controls', 'cost.js'),
      `module.exports = { cost: (step, ctx) => (step.action === 'press' && step.text === 'enter' && /powershell/i.test(ctx?.app?.id || '') ? 'run' : null) };`,
    );
    fs.writeFileSync(
      path.join(appDir, 'overlay-geometry.js'),
      `module.exports = {
        orange3ChevronSvg: () => '<svg width="24" height="24" viewBox="0 0 20 19" preserveAspectRatio="xMidYMid meet"><path d="M0 19 L10 0 L20 19 L10 14 Z"/></svg>',
        shapeGeometry: (s, w, h) => s.action === 'circle' ? { cx: 100, cy: 100, r: 40 } : { headPoints: '0,0 10,5 0,10' },
      };`,
    );
    fs.writeFileSync(path.join(appDir, 'overlay.js'), `geomApi.orange3ChevronSvg({});`);

    const report = await runner.runEvalV2({
      suites: runner.SUITES,
      mode: 'offline',
      skydiveRepo: tmpRepo,
      stressCycles: 5,
    });

    assert.equal(report.schemaVersion, 'opensky-parity-eval-v2');
    assert.equal(report.summary.suitesTotal, 9);
    assert.equal(report.overallStatus, 'RED', 'Mock v0.1.1 baseline MUST report RED, never fake GREEN');
    assert.equal(report.suites.T0.status, 'RED');
    assert.equal(report.suites.T2.status, 'RED');
    assert.equal(report.suites.T3.status, 'RED');
    assert.equal(report.suites.T4.status, 'RED');
    assert.equal(report.suites.T5.status, 'RED');
    // Known passing items must still pass!
    assert.equal(report.suites.T4.cases.find((c) => c.id === 't4-no-spoofed-confirmed-or-token-replay').pass, true);
    assert.equal(report.suites.T5.cases.find((c) => c.id === 't5-orange3-isotropic-geometry').pass, true);
    assert.equal(report.suites.T8.cases.find((c) => c.id === 't8-blind-ab-replay-harness').pass, true);
    // Newly diagnosed diag-057705df bugs: unpatched native.js fails RED; patched skydive.cjs preserves HTTP 500 error code (not OFFLINE)
    assert.equal(report.suites.T3.cases.find((c) => c.id === 't3-native-win32-getlasterror-detail').pass, false);
    assert.equal(report.suites.T4.cases.find((c) => c.id === 't4-no-http500-offline-misclassification').pass, true);
    assert.ok(report.environment && typeof report.environment.sameDesktop === 'boolean');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('Win32 desktop probe and daemon /v1/skydive/eval-call proxy work cleanly', async () => {
  const http = require('node:http');
  const runner = await import(pathToFileURL(RUNNER_PATH).href);

  const desk = runner.detectWin32Desktop();
  assert.equal(typeof desk.sameDesktop, 'boolean');
  assert.ok('sessionDesktop' in desk && 'inputDesktop' in desk);

  // Mock Bearer-authenticated daemon /v1/skydive/eval-call endpoint
  const token = 'eval-daemon-test-token-0123456789abcdef';
  const calls = [];
  const srv = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      calls.push(body);
      if (body.tool === 'skydive_act' && body.args?.action === 'click') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'PAUSED', error: 'Local confirmation required (approvalId: abc123)', message: 'Local confirmation required (approvalId: abc123)', details: { approvalId: 'abc123' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, tool: body.tool }, sidecarPid: 12345 }));
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const live = { endpoint: { host: '127.0.0.1', port: srv.address().port }, token };
    const probe = await runner.probeDaemonEvalCall(live);
    assert.equal(probe.available, true);

    const proxy = runner.createDaemonSidecarProxy({ live });
    const st = await proxy.inst.tools.skydive_status();
    assert.equal(st.ok, true);
    assert.equal(proxy.getPid(), 12345);

    const ctrls = await proxy.inst.tools.skydive_controls({});
    assert.equal(ctrls.ok, true);
    assert.equal(ctrls.tool, 'skydive_controls');

    await assert.rejects(
      () => proxy.inst.tools.skydive_act({ action: 'click', x: 500, y: 500 }),
      (err) => err.code === 'PAUSED' && /approvalId: abc123/.test(err.message) && err.details?.approvalId === 'abc123',
    );
    assert.ok(calls.some((c) => c.tool === 'skydive_status'));
    assert.ok(calls.some((c) => c.tool === 'skydive_controls'));
    assert.ok(calls.some((c) => c.tool === 'skydive_act'));
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
