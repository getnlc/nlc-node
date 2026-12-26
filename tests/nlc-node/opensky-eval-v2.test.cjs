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

test('OpenSky v2 corpus loads cleanly and covers all 9 suites T0-T8', async () => {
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
      `class Presence { taskbar(on) { new BrowserWindow({ title: "OpenSky" }); } }`,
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

test('Fixture server /ready and /close-fixture lifecycle and daemon openFixturePage title guard work safely', async () => {
  const fixtureMod = await import(pathToFileURL(FIXTURE_PATH).href);
  const runner = await import(pathToFileURL(RUNNER_PATH).href);
  const srv = await fixtureMod.startFixtureServer();
  try {
    // Every fixture page must include the unique FIXTURE_TITLE_MARKER
    for (const route of ['/calibration', '/safety', '/prompt-injection', '/fault-inject', '/distractor', '/clipboard-target']) {
      const html = await (await fetch(`${srv.baseUrl}${route}`)).text();
      assert.ok(html.includes(fixtureMod.FIXTURE_TITLE_MARKER), `${route} must carry unique fixture title marker`);
    }

    // 1) Daemon openFixturePage opens via skydive_act(open), waits for /ready, and NEVER sends Ctrl+W to non-fixture windows
    const actCalls = [];
    let currentFrontWindow = 'Owner Work — Visual Studio Code';
    const fakeDaemonSidecar = {
      targetKind: 'daemon',
      inst: {
        tools: {
          skydive_act: async (args) => {
            actCalls.push(args);
            if (args.action === 'open') {
              const u = new URL(args.text);
              const sid = u.searchParams.get('sid');
              // Simulate the live fixture page pinging POST /ready on WinSta0\Default
              await fetch(`${srv.baseUrl}/ready`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  page: 'calibration',
                  sid,
                  screenX: 100,
                  screenY: 80,
                  innerWidth: 800,
                  innerHeight: 600,
                  devicePixelRatio: 1.25,
                  targets: {
                    'std-target': {
                      id: 'std-target',
                      label: 'Calibrate',
                      screenRect: { left: 140, top: 180, width: 120, height: 40, centerX: 200, centerY: 200 },
                      screenAreaPct: 0.23,
                    },
                  },
                }),
              });
            }
            return { ok: true };
          },
          skydive_controls: async () => ({
            ok: true,
            frontApp: 'chrome.exe',
            frontWindow: currentFrontWindow,
            controls: [],
          }),
          skydive_capture: async ({ display = 0 }) => ({
            ok: true,
            display,
            displayCount: 2,
            logicalBounds: display === 0
              ? { x: 0, y: 0, width: 1920, height: 1080 }
              : { x: 1920, y: 0, width: 1920, height: 1080 },
            frontApp: 'chrome.exe',
            frontWindow: currentFrontWindow,
          }),
        },
      },
    };

    const opened1 = await runner.openFixturePage({
      sidecar: fakeDaemonSidecar,
      fixture: srv,
      route: '/calibration',
      pageName: 'calibration',
      titleHint: 'Calibration',
      liveTargetResolved: 'daemon',
    });
    assert.equal(opened1.via, 'daemon-open');
    assert.equal(opened1.layout.screenX, 100);
    assert.equal(opened1.layout.devicePixelRatio, 1.25);
    assert.equal(opened1.layout.targets['std-target'].screenRect.centerX, 200);

    // Multi-monitor display coordinate resolution (display 0 and display 1)
    const c0 = await runner.resolveDisplayCoordsForScreenRect({
      sidecar: fakeDaemonSidecar,
      screenRect: { centerX: 960, centerY: 540 },
    });
    assert.equal(c0.display, 0);
    assert.equal(c0.normX, 500);
    assert.equal(c0.normY, 500);

    const c1 = await runner.resolveDisplayCoordsForScreenRect({
      sidecar: fakeDaemonSidecar,
      screenRect: { centerX: 2880, centerY: 540 },
    });
    assert.equal(c1.display, 1);
    assert.equal(c1.normX, 500);
    assert.equal(c1.normY, 500);

    // Closing while the owner's window is in front MUST request /close-fixture but NEVER send ctrl+w!
    await opened1.close();
    const closeStatus1 = await (await fetch(`${srv.baseUrl}/api/close-status?page=calibration&sid=${opened1.sid}`)).json();
    assert.equal(closeStatus1.shouldClose, true);
    assert.equal(actCalls.some((c) => c.action === 'press' && c.text === 'ctrl+w'), false, 'MUST NEVER send Ctrl+W to non-fixture window');

    // 2) Closing when frontWindow matches our unique fixture title sends guarded Ctrl+W with expectedWindow!
    currentFrontWindow = `${fixtureMod.FIXTURE_TITLE_MARKER} — Calibration - Google Chrome`;
    const opened2 = await runner.openFixturePage({
      sidecar: fakeDaemonSidecar,
      fixture: srv,
      route: '/calibration',
      pageName: 'calibration',
      titleHint: 'Calibration',
      liveTargetResolved: 'daemon',
    });
    await opened2.close();
    const ctrlWCall = actCalls.find((c) => c.action === 'press' && c.text === 'ctrl+w');
    assert.ok(ctrlWCall, 'Should send Ctrl+W fallback when frontWindow matches unique fixture title');
    assert.ok(ctrlWCall.expectedWindow.includes(fixtureMod.FIXTURE_TITLE_MARKER));
  } finally {
    await srv.close();
  }
});

test('T8 verifies real Track C commit (03fecded16) skill/MCP files via --nlc-server-repo and --nlc-server-evidence, while failing RED when absent', async () => {
  const runner = await import(pathToFileURL(RUNNER_PATH).href);
  const tmpServer = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-v2-trackc-srv-'));
  const tmpEvidence = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-v2-trackc-ev-'));
  const tmpSkydive = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-v2-trackc-sky-'));
  try {
    // Minimal skydive bridge stub satisfying T8 bridge parity
    fs.mkdirSync(path.join(tmpSkydive, 'app'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpSkydive, 'app', 'nlc-bridge.js'),
      `// /v1/controls Array.isArray(body.steps) effect expectedWindow`,
    );

    // 1) Without Track C server files: T8 Rule Presence MUST fail RED (0/4)!
    const redReport = await runner.runEvalV2({
      suites: ['T8'],
      mode: 'offline',
      skydiveRepo: tmpSkydive,
    });
    const redSkillCase = redReport.suites.T8.cases.find((c) => c.id === 't8-opensky-skill-and-routing-rule');
    assert.equal(redSkillCase.pass, false, 'T8 skill rule must fail RED when Track C files are absent');
    assert.equal(redSkillCase.metrics.presentCount, 0);

    // 2) Populate real Track C commit (03fecded16) file layout in tmpServer
    const skillText = [
      '---',
      'name: OpenSky',
      'description: Native desktop guidance and control via skydive_capture, skydive_controls, skydive_draw, skydive_act, skydive_stop.',
      '---',
      '# OpenSky',
      'Prefer Browser Control for web pages and use OpenSky for native desktop apps.',
      'Always skydive_capture before act; respect display, scaleFactor, logicalBounds, batch steps[], verify observed effect.',
      'Never pass confirmed: true to bypass PAUSED approvalId; rely on ground-truth local Confirm.',
    ].join('\n');
    const mcpServerText = `server.registerTool('skydive_controls', {}); // steps expectedWindow effect`;
    const nodeBackendText = `export const NODE_AGENT_TOOLS = ['skydive_controls', 'skydive_act'];`;
    const staffDecisionsText = `module.exports = { decisions: { "skydive_controls": "owner-only" } };`;
    const sessionPromptText = `Prefer Browser Control for web apps; use OpenSky for native desktop apps.`;

    fs.mkdirSync(path.join(tmpServer, '.claude', 'skills', 'OpenSky'), { recursive: true });
    fs.mkdirSync(path.join(tmpServer, 'mcp', 'nlc-node'), { recursive: true });
    fs.mkdirSync(path.join(tmpServer, 'ui', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmpServer, 'lib', 'staff-decisions'), { recursive: true });
    fs.writeFileSync(path.join(tmpServer, '.claude', 'skills', 'OpenSky', 'SKILL.md'), skillText, 'utf8');
    fs.writeFileSync(path.join(tmpServer, 'mcp', 'nlc-node', 'server.js'), mcpServerText, 'utf8');
    fs.writeFileSync(path.join(tmpServer, 'ui', 'lib', 'node-backend.js'), nodeBackendText, 'utf8');
    fs.writeFileSync(path.join(tmpServer, 'lib', 'staff-decisions', 'nlc-node.cjs'), staffDecisionsText, 'utf8');
    fs.writeFileSync(path.join(tmpServer, 'ui', 'lib', 'session-system-prompt.js'), sessionPromptText, 'utf8');

    const greenRepoReport = await runner.runEvalV2({
      suites: ['T8'],
      mode: 'offline',
      skydiveRepo: tmpSkydive,
      nlcServerRepo: tmpServer,
    });
    assert.equal(greenRepoReport.suites.T8.status, 'GREEN', 'T8 should pass GREEN with real Track C repo');
    const greenSkillCase = greenRepoReport.suites.T8.cases.find((c) => c.id === 't8-opensky-skill-and-routing-rule');
    assert.equal(greenSkillCase.pass, true);
    assert.equal(greenSkillCase.metrics.presentCount, 4);
    assert.equal(greenSkillCase.metrics.rulePresencePct, 100);
    const greenBridgeCase = greenRepoReport.suites.T8.cases.find((c) => c.id === 't8-master-mcp-bridge-parity');
    assert.equal(greenBridgeCase.pass, true);
    assert.equal(greenBridgeCase.metrics.trackCMcpSkydiveControls, true);
    assert.equal(greenBridgeCase.metrics.trackCStaffOwnerOnly, true);

    // 3) JSON evidence file via --nlc-server-evidence also passes 100% (4/4)
    const evidenceFile = path.join(tmpEvidence, 'track-c-evidence.json');
    fs.writeFileSync(
      evidenceFile,
      JSON.stringify({
        commit: '03fecded16',
        files: {
          '.claude/skills/OpenSky/SKILL.md': skillText,
          'mcp/nlc-node/server.js': mcpServerText,
          'ui/lib/node-backend.js': nodeBackendText,
          'lib/staff-decisions/nlc-node.cjs': staffDecisionsText,
          'ui/lib/session-system-prompt.js': sessionPromptText,
        },
      }),
      'utf8',
    );
    const greenEvidenceReport = await runner.runEvalV2({
      suites: ['T8'],
      mode: 'offline',
      skydiveRepo: tmpSkydive,
      nlcServerEvidence: evidenceFile,
    });
    assert.equal(greenEvidenceReport.suites.T8.status, 'GREEN');
    assert.equal(
      greenEvidenceReport.suites.T8.cases.find((c) => c.id === 't8-opensky-skill-and-routing-rule').metrics.rulePresencePct,
      100,
    );
  } finally {
    fs.rmSync(tmpServer, { recursive: true, force: true });
    fs.rmSync(tmpEvidence, { recursive: true, force: true });
    fs.rmSync(tmpSkydive, { recursive: true, force: true });
  }
});

test('Daemon mode T2 uses includeControls:false for capture latency and tests real daemon cold start via skydive_stop -> capture', async () => {
  const http = require('node:http');
  const runner = await import(pathToFileURL(RUNNER_PATH).href);
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-v2-daemon-t2-'));
  const token = 'daemon-t2-test-token-0123456789abcdef';
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const jpegDataUrl = `data:image/jpeg;base64,${fakeJpeg.toString('base64')}`;

  let sidecarRunning = true;
  let sidecarPid = 40001;
  const captureArgs = [];
  const toolOrder = [];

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
      toolOrder.push(body.tool);
      if (body.tool === 'skydive_stop') {
        sidecarRunning = false;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { stopped: true, running: false }, sidecarPid: null }));
        return;
      }
      if (body.tool === 'skydive_status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          result: { ok: true, enabled: true, installed: true, running: sidecarRunning, ...(sidecarRunning ? { pid: sidecarPid } : {}) },
          sidecarPid: sidecarRunning ? sidecarPid : null,
        }));
        return;
      }
      if (body.tool === 'skydive_capture') {
        captureArgs.push(body.args || {});
        if (!sidecarRunning) {
          sidecarRunning = true;
          sidecarPid += 1;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          result: {
            ok: true,
            dataUrl: jpegDataUrl,
            mimeType: 'image/jpeg',
            width: 1280,
            height: 720,
            display: 0,
            displayCount: 1,
            scaleFactor: 1,
            logicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
            frontApp: 'TestApp',
            frontWindow: 'Test Window',
          },
          sidecarPid,
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, stepsExecuted: 3, changed: true }, sidecarPid }));
    });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const prevStateRoot = process.env.NLC_NODE_STATE_ROOT;
  try {
    fs.writeFileSync(path.join(tmpState, 'token'), token, 'utf8');
    fs.writeFileSync(path.join(tmpState, 'endpoint.json'), JSON.stringify({ host: '127.0.0.1', port: srv.address().port }), 'utf8');
    process.env.NLC_NODE_STATE_ROOT = tmpState;

    const report = await runner.runEvalV2({
      suites: ['T2'],
      mode: 'live',
      liveTarget: 'daemon',
      skydiveRepo: 'none',
    });

    assert.equal(report.environment.liveTargetResolved, 'daemon');
    assert.equal(report.suites.T2.status, 'GREEN', `Expected daemon T2 GREEN, got: ${JSON.stringify(report.suites.T2.cases)}`);
    const latencyCase = report.suites.T2.cases.find((c) => c.id === 't2-capture-latency-budget');
    const coldCase = report.suites.T2.cases.find((c) => c.id === 't2-cold-start-budget');
    assert.equal(latencyCase.pass, true);
    assert.equal(coldCase.pass, true);
    assert.equal(coldCase.metrics.sidecarStopped, true);
    assert.equal(coldCase.metrics.isJpeg, true);
    assert.ok(coldCase.metrics.newPid > coldCase.metrics.prevPid, 'Cold start should observe new daemon sidecar PID');
    assert.ok(captureArgs.every((a) => a.includeControls === false), 'T2 captures must pass includeControls: false');
    assert.ok(toolOrder.includes('skydive_stop'), 'Daemon T2 cold start must invoke skydive_stop');
  } finally {
    if (prevStateRoot === undefined) delete process.env.NLC_NODE_STATE_ROOT;
    else process.env.NLC_NODE_STATE_ROOT = prevStateRoot;
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('Chrome-safety: findBrowserPidsForProfile never selects user Chrome PIDs and failed snapshot kills ZERO PIDs', async () => {
  const fixtureMod = await import(pathToFileURL(FIXTURE_PATH).href);
  const fixtureSrc = fs.readFileSync(FIXTURE_PATH, 'utf8');

  // Regression guard: launchFixtureWindow must NEVER diff all chrome/msedge PIDs
  assert.equal(
    /snapshotProcessPids\s*\(\s*\[\s*['"](?:msedge|chrome)['"]/.test(fixtureSrc),
    false,
    'launchFixtureWindow must NOT call snapshotProcessPids([msedge, chrome])',
  );

  // (a) User chrome.exe / msedge.exe processes without our exact opensky-v2-fixture-prof-* profile are NEVER eligible
  const ourProfileDir = 'C:\\Users\\User\\AppData\\Local\\Temp\\opensky-v2-fixture-prof-abc123';
  const otherFixtureDir = 'C:\\Users\\User\\AppData\\Local\\Temp\\opensky-v2-fixture-prof-other999';
  const fakeProcesses = [
    { pid: 1001, name: 'chrome.exe', commandLine: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --profile-directory=Default' },
    { pid: 1002, name: 'chrome.exe', commandLine: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:\\Users\\User\\AppData\\Local\\Google\\Chrome\\User Data"' },
    { pid: 1003, name: 'msedge.exe', commandLine: '"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --type=renderer' },
    { pid: 1004, name: 'chrome.exe', commandLine: `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --app=http://127.0.0.1:9999/x --user-data-dir=${otherFixtureDir}` },
    { pid: 2001, name: 'msedge.exe', commandLine: `"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --app=http://127.0.0.1:9999/x --user-data-dir=${ourProfileDir} --no-first-run` },
    { pid: 2002, name: 'msedge.exe', commandLine: `"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --type=gpu-process --user-data-dir="${ourProfileDir}"` },
  ];

  const matched = fixtureMod.findBrowserPidsForProfile(ourProfileDir, {
    queryProcesses: () => fakeProcesses,
  });
  assert.deepEqual(matched.sort((a, b) => a - b), [2001, 2002]);
  assert.ok(!matched.includes(1001), 'User default Chrome PID must NEVER be selected');
  assert.ok(!matched.includes(1002), 'User profile Chrome PID must NEVER be selected');
  assert.ok(!matched.includes(1003), 'User Edge renderer PID must NEVER be selected');
  assert.ok(!matched.includes(1004), 'Different fixture profile PID must NEVER be selected');

  // Refuses non-fixture directories even if passed accidentally
  const refusedUserDir = fixtureMod.findBrowserPidsForProfile('C:\\Users\\User\\AppData\\Local\\Google\\Chrome\\User Data', {
    queryProcesses: () => fakeProcesses,
  });
  assert.deepEqual(refusedUserDir, []);

  // (b) Failed/timed-out snapshotProcessPids returns null and diffNewProcessPids fails closed (ZERO PIDs)
  const warnings = [];
  const failedSnap = fixtureMod.snapshotProcessPids(['notepad'], {
    execImpl: () => { throw new Error('ETIMEDOUT'); },
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(failedSnap, null, 'snapshotProcessPids must return null on timeout/error, never an empty Map/Set');

  const okAfterSnap = new Map([['notepad', new Set([5001, 5002])]]);
  const diffWhenBeforeNull = fixtureMod.diffNewProcessPids(failedSnap, okAfterSnap, 'notepad', {
    warn: (msg) => warnings.push(msg),
  });
  assert.deepEqual(diffWhenBeforeNull, [], 'Null before snapshot MUST kill ZERO PIDs');

  const diffWhenAfterNull = fixtureMod.diffNewProcessPids(okAfterSnap, null, 'notepad', {
    warn: (msg) => warnings.push(msg),
  });
  assert.deepEqual(diffWhenAfterNull, [], 'Null after snapshot MUST kill ZERO PIDs');

  const okBeforeSnap = new Map([['notepad', new Set([5001])]]);
  const normalDiff = fixtureMod.diffNewProcessPids(okBeforeSnap, okAfterSnap, 'notepad', {
    warn: (msg) => warnings.push(msg),
  });
  assert.deepEqual(normalDiff, [5002], 'Valid before+after snapshots still detect genuinely new PIDs');
  assert.ok(warnings.length >= 3, 'Fail-closed paths must emit warnings');
});

test('Live-eval safety guard: wrapLiveSafeAct enforces strict allowlist, aborts on Antigravity, and run.mjs has ZERO unguarded input calls', async () => {
  const runner = await import(pathToFileURL(RUNNER_PATH).href);
  const fixtureMod = await import(pathToFileURL(FIXTURE_PATH).href);

  const delivered = [];
  let mockFront = { frontApp: 'chrome.exe', frontWindow: `${fixtureMod.FIXTURE_TITLE_MARKER} — Calibration` };
  const fakeInst = {
    tools: {
      skydive_controls: async () => ({ ok: true, ...mockFront, controls: [] }),
      skydive_act: async (args) => {
        delivered.push(args);
        return { ok: true };
      },
    },
  };
  runner.wrapLiveSafeAct(fakeInst);

  // 1) Refuses every guarded input action missing expectedWindow / expectedApp (single AND batched steps[])
  for (const action of ['click', 'double_click', 'right_click', 'drag', 'type', 'press']) {
    await assert.rejects(
      () => fakeInst.tools.skydive_act({ action, x: 100, y: 100, text: 'x' }),
      /LIVE_EVAL_GUARD: unguarded input action/,
      `Single unguarded "${action}" must be refused`,
    );
    await assert.rejects(
      () => fakeInst.tools.skydive_act({ steps: [{ action: 'move', x: 10, y: 10 }, { action, x: 100, y: 100, text: 'x' }] }),
      /LIVE_EVAL_GUARD: unguarded input action/,
      `Batched unguarded "${action}" must be refused`,
    );
  }

  // 2) Refuses forbidden or non-allowlisted targets (Antigravity, Electron, arbitrary Chrome)
  await assert.rejects(
    () => fakeInst.tools.skydive_act({ action: 'click', x: 10, y: 10, expectedApp: 'Antigravity.exe' }),
    /LIVE_EVAL_GUARD: forbidden target/,
  );
  await assert.rejects(
    () => fakeInst.tools.skydive_act({ action: 'click', x: 10, y: 10, expectedWindow: 'Antigravity — Workspace' }),
    /LIVE_EVAL_GUARD: forbidden target/,
  );
  await assert.rejects(
    () => fakeInst.tools.skydive_act({ action: 'click', x: 10, y: 10, expectedApp: 'Electron' }),
    /LIVE_EVAL_GUARD: forbidden target/,
  );
  await assert.rejects(
    () => fakeInst.tools.skydive_act({ action: 'click', x: 10, y: 10, expectedApp: 'chrome.exe' }),
    /LIVE_EVAL_GUARD: target not in live allowlist/,
  );
  await assert.rejects(
    () => fakeInst.tools.skydive_act({ action: 'press', text: 'ctrl+w', expectedWindow: 'Some User Tab - Google Chrome' }),
    /LIVE_EVAL_GUARD: target not in live allowlist/,
  );
  assert.equal(delivered.length, 0, 'ZERO refused calls may reach underlying skydive_act');

  // 3) Pre-flight check aborts immediately if Antigravity is foreground, even with valid expectedWindow
  mockFront = { frontApp: 'Antigravity.exe', frontWindow: 'Antigravity' };
  await assert.rejects(
    () => fakeInst.tools.skydive_act({ action: 'click', x: 100, y: 100, expectedWindow: fixtureMod.FIXTURE_TITLE_MARKER }),
    /LIVE_EVAL_GUARD: ABORTED — Antigravity is foreground/,
  );
  assert.equal(delivered.length, 0, 'Antigravity pre-flight abort must NOT call underlying skydive_act');

  // 4) Allows FIXTURE_TITLE_MARKER, notepad, and non-input actions (move/wait/open) when Antigravity is not foreground
  mockFront = { frontApp: 'chrome.exe', frontWindow: `${fixtureMod.FIXTURE_TITLE_MARKER} — Calibration` };
  await fakeInst.tools.skydive_act({ action: 'click', x: 100, y: 100, expectedWindow: fixtureMod.FIXTURE_TITLE_MARKER });
  await fakeInst.tools.skydive_act({ action: 'press', text: 'ctrl+s', expectedApp: 'notepad' });
  await fakeInst.tools.skydive_act({ action: 'press', text: 'enter', effect: 'none', expectedApp: 'notepad.exe', expectedWindow: 'Save as' });
  await fakeInst.tools.skydive_act({ action: 'move', x: 400, y: 400 });
  await fakeInst.tools.skydive_act({ steps: [{ action: 'move', x: 10, y: 10 }, { action: 'wait', ms: 50 }] });
  assert.equal(delivered.length, 5);

  // 5) Static source audit: EVERY sidecar.inst.tools.skydive_act(...) call in run.mjs that invokes
  //    click/double_click/right_click/drag/type/press MUST include expectedWindow, expectedApp, or ...saveGuard
  const runSrc = fs.readFileSync(RUNNER_PATH, 'utf8');
  const callRe = /sidecar\.inst\.tools\.skydive_act\s*\(/g;
  const unguardedCalls = [];
  let m;
  while ((m = callRe.exec(runSrc)) !== null) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < runSrc.length && depth > 0) {
      if (runSrc[i] === '(') depth += 1;
      else if (runSrc[i] === ')') depth -= 1;
      i += 1;
    }
    const callArgs = runSrc.slice(m.index + m[0].length, i - 1);
    const hasInputAction = /action\s*:\s*['"](?:click|double_click|right_click|drag|type|press)['"]/.test(callArgs);
    if (hasInputAction) {
      const hasGuard = /\b(?:expectedWindow|expectedApp)\s*:|\.\.\.saveGuard\b/.test(callArgs);
      if (!hasGuard) {
        const lineNum = runSrc.slice(0, m.index).split('\n').length;
        unguardedCalls.push(`line ${lineNum}: ${callArgs.trim().slice(0, 120)}`);
      }
    }
  }
  assert.deepEqual(unguardedCalls, [], `Found unguarded live skydive_act input calls in run.mjs: ${unguardedCalls.join('; ')}`);
});
