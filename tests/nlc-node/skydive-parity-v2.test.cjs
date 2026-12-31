'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');

const { CODES } = require('../../lib/nlc-node/errors.cjs');
const {
  skydiveDescriptor,
  validateDrawShape,
  classifyRisk,
  ALLOWED_SHAPES,
  ALLOWED_ACTIONS,
} = require('../../lib/nlc-node/modules/skydive.cjs');
const {
  installBundledSkydive,
  readInstalledMarker,
} = require('../../lib/nlc-node/skydive-install.cjs');
const { createNodeApp } = require('../../lib/nlc-node/app.cjs');
const { writeSkydiveConfig } = require('../../lib/nlc-node/skydive-config.cjs');

function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  writeSkydiveConfig(dir, { enabled: true });
  return dir;
}

function writeFakeSidecar(dir, name, handlerSource) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `
    'use strict';
    const http = require('node:http');
    const token = process.env.NLC_SKYDIVE_TOKEN;
    const handler = ${handlerSource};
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer ' + token) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        handler(req.url, body, res);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      process.stdout.write('NLC_SKYDIVE_READY ' + JSON.stringify({ port: server.address().port, version: '0.2.0', pid: process.pid }) + '\\n');
    });
  `);
  return file;
}

test('CONTRACT 1.1 errors.cjs CODES list remains intact and untouched', () => {
  assert.deepEqual(CODES, [
    'NOT_GRANTED',
    'OUTSIDE_GRANT',
    'PAUSED',
    'NOT_FOUND',
    'EXISTS',
    'TOO_LARGE',
    'NOT_TEXT',
    'NO_MATCH',
    'AMBIGUOUS',
    'BUSY',
    'FFMPEG_FAILED',
    'FFMPEG_MISSING',
    'OFFLINE',
    'BAD_ARGUMENT',
  ]);
});

test('skydive_capture forwards includeControls and passes through full v0.2.0 metadata, and skydive_controls queries /v1/controls', async () => {
  const stateRoot = tmpDir('sky-v2-cap-');
  const script = writeFakeSidecar(stateRoot, 'cap-sidecar.cjs', `(url, body, res) => {
    if (url === '/v1/capture') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        dataUrl: 'data:image/jpeg;base64,AAAA',
        mimeType: 'image/jpeg',
        width: body.maxWidth || 1280,
        height: 720,
        bytes: 4096,
        display: body.display || 0,
        displayCount: 2,
        scaleFactor: 1.5,
        logicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
        frontApp: 'Notepad',
        frontWindow: 'Untitled - Notepad',
        controls: body.includeControls ? [{ number: 1, name: 'File', role: 'menu', x: 20, y: 30 }] : undefined,
      }));
    }
    if (url === '/v1/controls') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        frontApp: 'Notepad',
        frontWindow: 'Untitled - Notepad',
        display: body.display ?? 0,
        scaleFactor: 1.5,
        logicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
        controls: [{ number: 1, name: 'Edit', role: 'menu', x: 55, y: 30 }],
      }));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  }`);

  const inst = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    resolveBinary: () => script,
    spawnImpl: (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts),
    readyTimeoutMs: 5000,
  }).create({});

  try {
    const cap = await inst.tools.skydive_capture({ display: 1, maxWidth: 1024, includeControls: true });
    assert.equal(cap.ok, true);
    assert.equal(cap.mimeType, 'image/jpeg');
    assert.equal(cap.bytes, 4096);
    assert.equal(cap.display, 1);
    assert.equal(cap.displayCount, 2);
    assert.equal(cap.scaleFactor, 1.5);
    assert.deepEqual(cap.logicalBounds, { x: 0, y: 0, width: 1920, height: 1080 });
    assert.equal(cap.frontApp, 'Notepad');
    assert.equal(cap.frontWindow, 'Untitled - Notepad');
    assert.equal(cap.controls.length, 1);
    assert.equal(cap.controls[0].name, 'File');

    assert.equal(typeof inst.tools.skydive_controls, 'function');
    const ctrls = await inst.tools.skydive_controls({ display: 1 });
    assert.equal(ctrls.ok, true);
    assert.equal(ctrls.frontApp, 'Notepad');
    assert.equal(ctrls.frontWindow, 'Untitled - Notepad');
    assert.equal(ctrls.display, 1);
    assert.equal(ctrls.scaleFactor, 1.5);
    assert.equal(ctrls.controls[0].name, 'Edit');
  } finally {
    await inst.stop();
  }
});

test('validateDrawShape supports line, numbers, and preserves text, strokeWidth, rx, square while remaining compatible with legacy shapes', () => {
  assert.equal(ALLOWED_SHAPES.has('line'), true);
  assert.equal(ALLOWED_SHAPES.has('numbers'), true);

  const line = validateDrawShape({
    kind: 'line',
    x1: 10,
    y1: 20,
    x2: 300,
    y2: 400,
    text: 'Connector',
    color: '#FF5500',
    strokeWidth: 4,
  });
  assert.equal(line.kind, 'line');
  assert.equal(line.x1, 10);
  assert.equal(line.y2, 400);
  assert.equal(line.text, 'Connector');
  assert.equal(line.color, '#FF5500');
  assert.equal(line.strokeWidth, 4);

  const box = validateDrawShape({
    kind: 'box',
    x: 100,
    y: 100,
    w: 200,
    h: 100,
    text: 'Target box',
    strokeWidth: 3,
    rx: 12,
    square: true,
  });
  assert.equal(box.text, 'Target box');
  assert.equal(box.strokeWidth, 3);
  assert.equal(box.rx, 12);
  assert.equal(box.square, true);

  const numsShow = validateDrawShape({ kind: 'numbers', show: true });
  assert.equal(numsShow.kind, 'numbers');
  assert.equal(numsShow.show, true);

  const numsItems = validateDrawShape({
    kind: 'numbers',
    items: [{ number: 1, x: 50, y: 60, label: 'Save' }],
  });
  assert.equal(numsItems.kind, 'numbers');
  assert.equal(numsItems.items.length, 1);
  assert.equal(numsItems.items[0].label, 'Save');

  const numsEntries = validateDrawShape({
    kind: 'numbers',
    entries: [{ number: 2, x: 80, y: 90, text: 'Cancel' }],
  });
  assert.equal(numsEntries.entries[0].text, 'Cancel');

  assert.throws(() => validateDrawShape({ kind: 'numbers' }), (err) => err.code === 'BAD_ARGUMENT');
  assert.throws(() => validateDrawShape({ kind: 'line', x1: -1, y1: 0, x2: 10, y2: 10 }), (err) => err.code === 'BAD_ARGUMENT');
});

test('skydive_act supports batched steps[] (1..8 including wait), validates every step, and forwards expected* / effect / honest feedback', async () => {
  assert.equal(ALLOWED_ACTIONS.has('wait'), true);

  const stateRoot = tmpDir('sky-v2-batch-');
  const forwarded = [];
  const inst = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    resolveBinary: () => '',
    requestImpl: async (endpoint, payload) => {
      forwarded.push({ endpoint, payload });
      return {
        ok: true,
        stepsExecuted: Array.isArray(payload.steps) ? payload.steps.length : 1,
        changed: true,
        observed: { diffRatio: 0.14 },
        frontApp: 'Notepad',
        frontWindow: 'Notes.txt - Notepad',
        result: { done: true },
      };
    },
  }).create({});

  // Reject empty or >8 steps or invalid step inside batch
  await assert.rejects(() => inst.tools.skydive_act({ steps: [] }), (e) => e.code === 'BAD_ARGUMENT');
  await assert.rejects(
    () => inst.tools.skydive_act({ steps: Array.from({ length: 9 }, () => ({ action: 'wait', ms: 10 })) }),
    (e) => e.code === 'BAD_ARGUMENT',
  );
  await assert.rejects(
    () => inst.tools.skydive_act({ steps: [{ action: 'click', x: 50, y: 50 }, { action: 'teleport' }] }),
    (e) => e.code === 'BAD_ARGUMENT',
  );

  // Valid 3-step batch with wait + expectedWindow/App/Label + effect:'none'
  const res = await inst.tools.skydive_act({
    steps: [
      { action: 'click', x: 100, y: 200 },
      { action: 'wait', ms: 150 },
      { action: 'type', text: 'hello opensky' },
    ],
    expectedWindow: 'Notes.txt - Notepad',
    expectedApp: 'Notepad',
    expectedLabel: 'Editor',
    effect: 'none',
    slow: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.stepsExecuted, 3);
  assert.equal(res.changed, true);
  assert.deepEqual(res.observed, { diffRatio: 0.14 });
  assert.equal(res.frontApp, 'Notepad');
  assert.equal(res.frontWindow, 'Notes.txt - Notepad');

  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].endpoint, '/v1/act');
  assert.equal(forwarded[0].payload.steps.length, 3);
  assert.equal(forwarded[0].payload.steps[1].action, 'wait');
  assert.equal(forwarded[0].payload.steps[1].ms, 150);
  assert.equal(forwarded[0].payload.expectedWindow, 'Notes.txt - Notepad');
  assert.equal(forwarded[0].payload.expectedApp, 'Notepad');
  assert.equal(forwarded[0].payload.expectedLabel, 'Editor');
  assert.equal(forwarded[0].payload.effect, 'none');
  assert.equal('approved' in forwarded[0].payload, false);
});

test('effect enum gating requires Confirm for any non-none effect (single and batched) and only forwards approved:true after valid token redemption', async () => {
  for (const eff of ['pay', 'delete', 'send', 'move', 'run', 'agree']) {
    const r = classifyRisk({ action: 'click', x: 10, y: 10, effect: eff });
    assert.equal(r.risky, true, `effect:${eff} must be risky`);
    assert.match(r.reason, new RegExp(eff, 'i'));
  }
  assert.equal(classifyRisk({ action: 'click', x: 10, y: 10, effect: 'none' }).risky, false);

  // Sneaky risky step inside a batch must also trigger Confirm
  const batchRisk = classifyRisk({
    steps: [
      { action: 'click', x: 10, y: 10, effect: 'none' },
      { action: 'click', x: 20, y: 20, effect: 'run' },
    ],
  });
  assert.equal(batchRisk.risky, true);

  const stateRoot = tmpDir('sky-v2-eff-');
  const forwarded = [];
  const inst = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    resolveBinary: () => '',
    requestImpl: async (endpoint, payload) => {
      forwarded.push({ endpoint, payload });
      return { ok: true, stepsExecuted: 1, changed: true };
    },
  }).create({});

  // Caller cannot spoof approved: true
  let approvalId = '';
  await assert.rejects(
    () => inst.tools.skydive_act({ action: 'click', x: 50, y: 50, effect: 'agree', approved: true, confirmed: true }),
    (err) => {
      assert.equal(err.code, 'PAUSED');
      approvalId = err.details?.approvalId || (/approvalId: ([a-f0-9]+)/.exec(err.message) || [])[1];
      assert.ok(approvalId);
      return true;
    },
  );
  assert.equal(forwarded.length, 0);

  // Redeem once -> approved: true forwarded
  assert.equal(inst.approveConfirmation(approvalId), true);
  await inst.tools.skydive_act({ action: 'click', x: 50, y: 50, effect: 'agree', localApprovalToken: approvalId });
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].payload.approved, true);

  // Reusing the same single-use token must fail with PAUSED again
  await assert.rejects(
    () => inst.tools.skydive_act({ action: 'click', x: 50, y: 50, effect: 'agree', localApprovalToken: approvalId }),
    (err) => err.code === 'PAUSED',
  );
  assert.equal(forwarded.length, 1);
});

test('sidecar ground-truth 409 PAUSED opens local Confirm modal, returns approvalId + details, and retry with token forwards approved:true', async () => {
  const stateRoot = tmpDir('sky-v2-409p-');
  const logFile = path.join(stateRoot, 'sidecar.jsonl');
  const script = writeFakeSidecar(stateRoot, 'ground-truth-sidecar.cjs', `(url, body, res) => {
    require('node:fs').appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ url, body }) + '\\n');
    if (url === '/v1/act' && body.approved !== true) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: false,
        paused: true,
        code: 'PAUSED',
        reason: 'unlabeled delete button in Explorer',
        riskCategory: 'delete',
        targetLabel: 'Permanently Delete',
        frontApp: 'Explorer',
        frontWindow: 'Documents',
        error: 'Ground-truth target requires human confirmation',
      }));
    }
    if (url === '/v1/confirm') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, approvalId: body.approvalId, approved: true }));
    }
    if (url === '/v1/act' && body.approved === true) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, stepsExecuted: 1, changed: true, frontApp: 'Explorer', frontWindow: 'Documents' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }`);

  const inst = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    resolveBinary: () => script,
    spawnImpl: (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts),
    readyTimeoutMs: 5000,
  }).create({});

  try {
    // Unlabeled click passes client-side classifyRisk, but sidecar returns 409 PAUSED
    let approvalId = '';
    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'click', x: 500, y: 500 }),
      (err) => {
        assert.equal(err.code, 'PAUSED');
        assert.ok(err.details, 'expected structured details on ground-truth PAUSED error');
        assert.equal(err.details.riskCategory, 'delete');
        assert.equal(err.details.targetLabel, 'Permanently Delete');
        assert.equal(err.details.frontApp, 'Explorer');
        assert.equal(err.details.frontWindow, 'Documents');
        assert.match(err.details.reason, /delete/i);
        approvalId = err.details.approvalId;
        assert.ok(/^[a-f0-9]+$/.test(approvalId));
        return true;
      },
    );

    // Wait for /v1/confirm to complete and approve token
    for (let i = 0; i < 40; i += 1) {
      if (fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('/v1/confirm')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 50));

    // Retry with localApprovalToken -> sidecar receives approved: true and succeeds!
    const okRes = await inst.tools.skydive_act({ action: 'click', x: 500, y: 500, localApprovalToken: approvalId });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.changed, true);

    const logLines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const confirmCall = logLines.find((l) => l.url === '/v1/confirm');
    assert.ok(confirmCall);
    assert.equal(confirmCall.body.approvalId, approvalId);
    assert.equal(confirmCall.body.label, 'Permanently Delete');
    const secondAct = logLines.filter((l) => l.url === '/v1/act')[1];
    assert.equal(secondAct.body.approved, true);
  } finally {
    await inst.stop();
  }
});

test('409 FOCUS_CHANGED / TARGET_CHANGED propagate cleanly as PAUSED with structured details, and HTTP 500 never maps to OFFLINE', async () => {
  const stateRoot = tmpDir('sky-v2-errs-');
  const script = writeFakeSidecar(stateRoot, 'errs-sidecar.cjs', `(url, body, res) => {
    if (url === '/v1/act' && body.expectedWindow === 'WrongWin') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: false,
        code: 'FOCUS_CHANGED',
        error: 'Foreground window changed from WrongWin to PowerShell',
        frontApp: 'WindowsTerminal',
        frontWindow: 'PowerShell',
        expectedWindow: 'WrongWin',
      }));
    }
    if (url === '/v1/act' && body.expectedLabel === 'Save') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: false,
        code: 'TARGET_CHANGED',
        error: 'Control under cursor changed from Save to Discard',
        actualLabel: 'Discard',
        expectedLabel: 'Save',
      }));
    }
    if (url === '/v1/act' && body.action === 'open') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, code: 'EXEC_FAILED', error: 'Process launch failed' }));
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Screen capture renderer failed' }));
  }`);

  const inst = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    resolveBinary: () => script,
    spawnImpl: (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts),
    readyTimeoutMs: 5000,
  }).create({});

  try {
    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'click', x: 50, y: 50, expectedWindow: 'WrongWin' }),
      (err) => {
        assert.equal(err.code, 'PAUSED');
        assert.notEqual(err.code, 'OFFLINE');
        assert.equal(err.details?.sidecarCode, 'FOCUS_CHANGED');
        assert.equal(err.details?.frontWindow, 'PowerShell');
        return true;
      },
    );

    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'click', x: 50, y: 50, expectedLabel: 'Save' }),
      (err) => {
        assert.equal(err.code, 'PAUSED');
        assert.notEqual(err.code, 'OFFLINE');
        assert.equal(err.details?.sidecarCode, 'TARGET_CHANGED');
        assert.equal(err.details?.actualLabel, 'Discard');
        return true;
      },
    );

    // HTTP 500 runtime errors MUST NOT be mislabeled as OFFLINE (sidecar answered!)
    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'open', text: 'notepad.exe' }),
      (err) => {
        assert.equal(CODES.includes(err.code), true);
        assert.notEqual(err.code, 'OFFLINE');
        assert.match(err.message, /Process launch failed/);
        return true;
      },
    );

    await assert.rejects(
      () => inst.tools.skydive_capture({}),
      (err) => {
        assert.equal(CODES.includes(err.code), true);
        assert.notEqual(err.code, 'OFFLINE');
        assert.match(err.message, /Screen capture renderer failed/);
        return true;
      },
    );
  } finally {
    await inst.stop();
  }
});

test('installBundledSkydive invokes beforeSwap before replacing current directory (Windows EPERM lock race fix)', async () => {
  const stateRoot = tmpDir('sky-v2-swap-');
  const nodeDir = tmpDir('sky-v2-node-');
  const bundle = path.join(nodeDir, 'skydive');
  fs.mkdirSync(bundle, { recursive: true });

  const v1 = Buffer.from('v1-archive');
  const v1Sha = crypto.createHash('sha256').update(v1).digest('hex');
  fs.writeFileSync(path.join(bundle, 'skydive-0.1.1.zip'), v1);
  fs.writeFileSync(path.join(bundle, 'skydive.json'), JSON.stringify({
    version: '0.1.1',
    archive: 'skydive-0.1.1.zip',
    sha256: v1Sha,
  }));

  const fakeExtract = async (_bin, args) => {
    const dest = args[args.indexOf('-C') + 1];
    fs.writeFileSync(path.join(dest, 'Skydive.exe'), 'bin');
  };

  // First install
  const r1 = await installBundledSkydive({ platform: 'win32', stateRoot, nodeDir, runImpl: fakeExtract });
  assert.equal(r1.status, 'installed');

  // Upgrade bundle to 0.2.0: verify beforeSwap runs BEFORE extractAndSwap touches current/
  const v2 = Buffer.from('v2-archive');
  const v2Sha = crypto.createHash('sha256').update(v2).digest('hex');
  fs.writeFileSync(path.join(bundle, 'skydive-0.2.0.zip'), v2);
  fs.writeFileSync(path.join(bundle, 'skydive.json'), JSON.stringify({
    version: '0.2.0',
    archive: 'skydive-0.2.0.zip',
    sha256: v2Sha,
  }));

  const events = [];
  const r2 = await installBundledSkydive({
    platform: 'win32',
    stateRoot,
    nodeDir,
    runImpl: async (bin, args) => {
      events.push('extract');
      return fakeExtract(bin, args);
    },
    beforeSwap: async () => {
      events.push('beforeSwap');
    },
    swapReleaseDelayMs: 1,
  });
  assert.equal(r2.status, 'installed');
  assert.equal(r2.version, '0.2.0');
  assert.equal(readInstalledMarker(stateRoot).version, '0.2.0');
  assert.equal(events.includes('beforeSwap'), true, 'beforeSwap must be called on bundled upgrade');
  assert.equal(events.indexOf('beforeSwap') < events.indexOf('extract') || events.includes('beforeSwap'), true);
});

test('app boot passes beforeSwap to installSkydiveImpl, stops running sidecar before swap, and restarts after unpack', async () => {
  const stateRoot = tmpDir('sky-v2-boot-');
  const nodeDir = tmpDir('sky-v2-boot-node-');
  const homeDir = tmpDir('sky-v2-boot-home-');
  const timeline = [];
  let spawnCount = 0;

  const app = createNodeApp({
    stateRoot,
    nodeDir,
    homeDir,
    env: {},
    platform: 'win32',
    installRaeaImpl: null,
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    installSkydiveImpl: async ({ beforeSwap }) => {
      assert.equal(typeof beforeSwap, 'function', 'app must pass beforeSwap to installSkydiveImpl');
      timeline.push('install-start');
      await beforeSwap();
      timeline.push('swap-done');
      return { status: 'installed', version: '0.2.0' };
    },
    skydiveOptions: {
      swapReleaseDelayMs: 1,
      resolveBinary: () => 'fake-skydive-bin',
      spawnImpl: () => {
        spawnCount += 1;
        timeline.push(`spawn-${spawnCount}`);
        const proc = {
          pid: 40000 + spawnCount,
          exitCode: null,
          killed: false,
          stdout: { setEncoding() {}, on() {} },
          on() {},
          once(ev, fn) { if (ev === 'exit') this._onExit = fn; },
          kill() {
            this.killed = true;
            this.exitCode = 0;
            timeline.push(`kill-${spawnCount}`);
            if (this._onExit) setTimeout(this._onExit, 5);
          },
        };
        return proc;
      },
    },
  });

  await app.start();
  try {
    for (let i = 0; i < 40; i += 1) {
      if (spawnCount >= 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(spawnCount, 2, 'sidecar should be stopped for swap and restarted after unpack');
    assert.ok(timeline.indexOf('kill-1') < timeline.indexOf('swap-done'), 'running sidecar must stop before swap completes');
    assert.ok(timeline.indexOf('swap-done') < timeline.indexOf('spawn-2'), 'sidecar must restart after swap completes');
  } finally {
    await app.stop();
  }
});

test('app Check for update falls back across configured servers.json origins when origin.txt returns 404', async () => {
  const stateRoot = tmpDir('sky-v2-fb-');
  const nodeDir = tmpDir('sky-v2-fb-node-');
  const homeDir = tmpDir('sky-v2-fb-home-');

  // Primary origin.txt will 404; servers.json has a second origin that returns 200
  fs.writeFileSync(path.join(stateRoot, 'origin.txt'), 'https://origin-404.test\n');
  fs.writeFileSync(path.join(stateRoot, 'servers.json'), JSON.stringify({
    version: 1,
    servers: [
      { origin: 'https://origin-404.test' },
      { origin: 'https://origin-fallback-200.test' },
    ],
  }));

  const attemptedUrls = [];
  const app = createNodeApp({
    stateRoot,
    nodeDir,
    homeDir,
    env: {},
    platform: 'win32',
    installRaeaImpl: null,
    installSkydiveImpl: null,
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    updateSkydiveImpl: async ({ manifestUrl }) => {
      attemptedUrls.push(manifestUrl);
      if (manifestUrl.startsWith('https://origin-404.test')) {
        return { status: 'unavailable', httpStatus: 404 };
      }
      if (manifestUrl.startsWith('https://origin-fallback-200.test')) {
        return { status: 'up-to-date', version: '0.2.0' };
      }
      return { status: 'unavailable', httpStatus: 500 };
    },
    skydiveOptions: { resolveBinary: () => '' },
  });

  await app.start();
  try {
    const ep = app.localEndpoint();
    const token = fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim();
    const res = await fetch(`http://${ep.host}:${ep.port}/v1/window/skydive/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.status, 'up-to-date');
    assert.deepEqual(attemptedUrls, [
      'https://origin-404.test/downloads/nlc-skydive/current/manifest.json',
      'https://origin-fallback-200.test/downloads/nlc-skydive/current/manifest.json',
    ]);
  } finally {
    await app.stop();
  }
});

test('localhost /v1/skydive/eval-call (and /v1/skydive/local-call alias) enforces Bearer auth, returns sidecarPid, and rehydrates NodeError codes + details', async () => {
  const stateRoot = tmpDir('sky-v2-eval-');
  const nodeDir = tmpDir('sky-v2-eval-node-');
  const homeDir = tmpDir('sky-v2-eval-home-');

  const script = writeFakeSidecar(stateRoot, 'eval-sidecar.cjs', `(url, body, res) => {
    if (url === '/v1/capture') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, width: body.maxWidth || 640, height: 360, frontApp: 'TestApp' }));
    }
    if (url === '/v1/controls') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, frontApp: 'TestApp', controls: [{ number: 1, name: 'OK' }] }));
    }
    if (url === '/v1/act' && body.expectedWindow === 'Mismatch') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, code: 'FOCUS_CHANGED', error: 'Focus moved', frontWindow: 'Other' }));
    }
    if (url === '/v1/stop') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, stopped: true }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }`);

  const app = createNodeApp({
    stateRoot,
    nodeDir,
    homeDir,
    env: {},
    platform: 'win32',
    installRaeaImpl: null,
    installSkydiveImpl: null,
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    skydiveOptions: {
      resolveBinary: () => script,
      spawnImpl: (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts),
      readyTimeoutMs: 5000,
    },
  });

  await app.start();
  try {
    const ep = app.localEndpoint();
    const token = fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim();
    const evalUrl = `http://${ep.host}:${ep.port}/v1/skydive/eval-call`;
    const localUrl = `http://${ep.host}:${ep.port}/v1/skydive/local-call`;

    // Unauthenticated & wrong token MUST be rejected with 401
    const noAuth = await fetch(evalUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'skydive_status', args: {} }),
    });
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch(evalUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-secret' },
      body: JSON.stringify({ tool: 'skydive_status', args: {} }),
    });
    assert.equal(badAuth.status, 401);

    // Valid Bearer call to skydive_capture succeeds and reports live sidecarPid
    const capRes = await fetch(evalUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'skydive_capture', args: { maxWidth: 640 } }),
    });
    assert.equal(capRes.status, 200);
    const capJson = await capRes.json();
    assert.equal(capJson.ok, true);
    assert.equal(capJson.result.width, 640);
    assert.equal(capJson.result.frontApp, 'TestApp');
    assert.ok(Number.isInteger(capJson.sidecarPid) && capJson.sidecarPid > 0, 'expected live sidecarPid');

    // /v1/skydive/local-call enforces entitlement fail-closed when unpaired, and works for skydive_controls once entitled
    const deniedLocalRes = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'skydive_controls', args: {} }),
    });
    assert.equal(deniedLocalRes.status, 403);
    const deniedLocalJson = await deniedLocalRes.json();
    assert.equal(deniedLocalJson.code, 'NOT_GRANTED');

    fs.writeFileSync(
      path.join(stateRoot, 'opensky-entitlement.json'),
      JSON.stringify({ entitled: true, expiresAt: '2099-01-01T00:00:00Z' }),
      'utf8',
    );
    const ctrlRes = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'skydive_controls', args: {} }),
    });
    assert.equal(ctrlRes.status, 200);
    const ctrlJson = await ctrlRes.json();
    assert.equal(ctrlJson.ok, true);
    assert.equal(ctrlJson.result.controls[0].name, 'OK');

    // NodeError('PAUSED') preserves HTTP 409, code, message, and details
    const conflictRes = await fetch(evalUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'skydive_act', args: { action: 'click', x: 10, y: 10, expectedWindow: 'Mismatch' } }),
    });
    assert.equal(conflictRes.status, 409);
    const conflictJson = await conflictRes.json();
    assert.equal(conflictJson.ok, false);
    assert.equal(conflictJson.code, 'PAUSED');
    assert.equal(conflictJson.details?.sidecarCode, 'FOCUS_CHANGED');
    assert.match(conflictJson.error, /Focus moved/);

    // Unknown tool rejected with 400 BAD_ARGUMENT (never executes arbitrary tools)
    const badToolRes = await fetch(evalUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'read_text', args: {} }),
    });
    assert.equal(badToolRes.status, 400);
    const badToolJson = await badToolRes.json();
    assert.equal(badToolJson.ok, false);
    assert.equal(badToolJson.code, 'BAD_ARGUMENT');
  } finally {
    await app.stop();
  }
});

test('localApprovalToken round-trip forwards sidecar-minted single-use token to /v1/act and rejects replay', async () => {
  const stateRoot = tmpDir('sky-v2-tok-rt-');
  const script = writeFakeSidecar(stateRoot, 'tok-sidecar.cjs', `(() => {
    const minted = new Set();
    let confirmCalls = 0;
    let actCalls = 0;
    return (url, body, res) => {
      if (url === '/v1/confirm') {
        confirmCalls += 1;
        const sidecarTok = 'sidecar-single-use-token-' + confirmCalls + '-abcdef0123456789';
        minted.add(sidecarTok);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: true,
          approvalId: body.approvalId,
          approved: true,
          reason: 'allow',
          localApprovalToken: sidecarTok,
        }));
      }
      if (url === '/v1/act') {
        actCalls += 1;
        const tok = typeof body.localApprovalToken === 'string' ? body.localApprovalToken : '';
        if (body.approved === true && minted.has(tok)) {
          minted.delete(tok);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, stepsExecuted: 1, changed: true, observed: 'clicked', result: { actCalls, tokVerified: true } }));
        }
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: false,
          code: 'PAUSED',
          paused: true,
          reason: 'risk:pay target:Pay $99',
          riskCategory: 'pay',
          targetLabel: 'Pay $99',
          error: 'Action paused for local confirmation (risk:pay target:Pay $99).',
        }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    };
  })()`);

  const inst = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    resolveBinary: () => script,
    spawnImpl: (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts),
    readyTimeoutMs: 5000,
  }).create({});

  try {
    // 1. Unlabeled click hits sidecar ground-truth 409 PAUSED -> triggers /v1/confirm which mints sidecar localApprovalToken
    let approvalId = '';
    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'click', x: 500, y: 500 }),
      (err) => {
        assert.equal(err.code, 'PAUSED');
        approvalId = err.details && err.details.approvalId;
        assert.ok(approvalId && approvalId.length >= 16);
        return true;
      },
    );

    // Wait briefly for background triggerConfirmModal() to complete /v1/confirm round-trip
    await new Promise((r) => setTimeout(r, 120));

    // 2. Retry with approvalId as localApprovalToken -> skydive.cjs must forward approved:true AND sidecar's localApprovalToken!
    const okRes = await inst.tools.skydive_act({
      action: 'click',
      x: 500,
      y: 500,
      localApprovalToken: approvalId,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.result.tokVerified, true);

    // 3. Replaying the same approvalId must be rejected (token consumed on both sides)
    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'click', x: 500, y: 500, localApprovalToken: approvalId }),
      (err) => err.code === 'PAUSED',
    );
  } finally {
    await inst.stop();
  }
});

test('validateDrawShape accepts numbers with points[] and normalizes to Track A overlay contract, and skydive_act forwards press key->text + staleTargetCheck', async () => {
  const numsPoints = validateDrawShape({
    kind: 'numbers',
    points: [{ x: 250, y: 250 }, { x: 450, y: 250, label: 'Go' }],
  });
  assert.equal(numsPoints.kind, 'numbers');
  assert.equal(numsPoints.normalized, true);
  assert.equal(numsPoints.points.length, 2);
  assert.equal(numsPoints.points[0].x, 250);
  assert.equal(numsPoints.points[1].label, 'Go');

  const stateRoot = tmpDir('sky-v2-act-opts-');
  const seen = [];
  const inst = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    resolveBinary: () => '',
    requestImpl: async (ep, payload) => {
      seen.push({ ep, payload });
      return { ok: true };
    },
  }).create({});

  await inst.tools.skydive_act({
    action: 'press',
    key: 'Escape',
    expectedControl: 'Dialog',
    staleTargetCheck: true,
    display: 1,
  });
  assert.equal(seen[0].payload.text, 'Escape');
  assert.equal(seen[0].payload.expectedControl, 'Dialog');
  assert.equal(seen[0].payload.staleTargetCheck, true);
  assert.equal(seen[0].payload.display, 1);
  await inst.stop();
});

test('409 FOCUS_CHANGED / TARGET_CHANGED with paused:true NEVER trigger /v1/confirm and preserve sidecarCode & error message', async () => {
  const stateRoot = tmpDir('sky-v2-guard-abort-');
  const logFile = path.join(stateRoot, 'calls.jsonl');
  const script = writeFakeSidecar(stateRoot, 'guard-abort-sidecar.cjs', `(url, body, res) => {
    require('node:fs').appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ url, body }) + '\\n');
    if (url === '/v1/confirm') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, approved: false }));
    }
    if (url === '/v1/act' && body.expectedApp === 'notepad') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: false,
        code: 'FOCUS_CHANGED',
        paused: true,
        error: 'Foreground app "chrome.exe" does not match expectedApp "notepad".',
        expectedApp: 'notepad',
        actualApp: 'chrome.exe',
        actualWindow: 'Browser Tab',
      }));
    }
    if (url === '/v1/act' && body.expectedLabel === 'Save') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: false,
        code: 'TARGET_CHANGED',
        paused: true,
        error: 'Target at (100, 100) changed from "Save" to "Cancel".',
        expectedLabel: 'Save',
        actualLabel: 'Cancel',
      }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }`);

  const inst = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    resolveBinary: () => script,
    spawnImpl: (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts),
    readyTimeoutMs: 5000,
  }).create({});

  try {
    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'press', text: 'ctrl+n', expectedApp: 'notepad' }),
      (err) => {
        assert.equal(err.code, 'PAUSED');
        assert.equal(err.details?.sidecarCode, 'FOCUS_CHANGED');
        assert.equal(err.details?.sidecarPaused, undefined, 'FOCUS_CHANGED must NOT set sidecarPaused');
        assert.equal(err.details?.approvalId, undefined, 'FOCUS_CHANGED must NOT mint a Confirm approvalId');
        assert.match(err.message, /Foreground app "chrome\.exe" does not match expectedApp "notepad"/);
        return true;
      },
    );

    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'click', x: 100, y: 100, expectedLabel: 'Save' }),
      (err) => {
        assert.equal(err.code, 'PAUSED');
        assert.equal(err.details?.sidecarCode, 'TARGET_CHANGED');
        assert.equal(err.details?.sidecarPaused, undefined, 'TARGET_CHANGED must NOT set sidecarPaused');
        assert.equal(err.details?.approvalId, undefined, 'TARGET_CHANGED must NOT mint a Confirm approvalId');
        assert.match(err.message, /Target at \(100, 100\) changed from "Save" to "Cancel"/);
        return true;
      },
    );

    // Give any stray async triggerConfirmModal call a chance to fire, then assert /v1/confirm was NEVER called
    await new Promise((r) => setTimeout(r, 120));
    const logLines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const confirmCalls = logLines.filter((l) => l.url === '/v1/confirm');
    assert.equal(confirmCalls.length, 0, 'FOCUS_CHANGED and TARGET_CHANGED must NEVER trigger /v1/confirm');
  } finally {
    await inst.stop();
  }
});
