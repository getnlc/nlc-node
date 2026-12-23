'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { readSkydiveConfig, writeSkydiveConfig, DEFAULTS } = require('../../lib/nlc-node/skydive-config.cjs');
const { checkAndUpdateSkydive } = require('../../lib/nlc-node/skydive-install.cjs');
const { skydiveDescriptor } = require('../../lib/nlc-node/modules/skydive.cjs');
const { createWindow } = require('../../lib/nlc-node/window.cjs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeSidecar(dir, name, handlerSource) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `
    'use strict';
    const http = require('node:http');
    const token = process.env.NLC_SKYDIVE_TOKEN;
    let autoAllow = process.env.NLC_SKYDIVE_AUTO_ALLOW === '1';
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
        handler(req.url, body, res, { getAutoAllow: () => autoAllow, setAutoAllow: (v) => { autoAllow = Boolean(v); } });
      });
    });
    server.listen(0, '127.0.0.1', () => {
      process.stdout.write('NLC_SKYDIVE_READY ' + JSON.stringify({ port: server.address().port, version: '0.2.3', pid: process.pid }) + '\\n');
    });
  `);
  return file;
}

test('fork-policy: skydive-config defaults autoAllow=false and permanently pins autoUpdate=false; upstream saadkamal/opensky update URLs are rejected', async () => {
  assert.equal(DEFAULTS.autoAllow, false);
  assert.equal(DEFAULTS.autoUpdate, false);

  const stateRoot = tmpDir('sky-cfg-fork-');
  const initial = readSkydiveConfig(stateRoot);
  assert.equal(initial.autoAllow, false);
  assert.equal(initial.autoUpdate, false);

  // Attempting to enable autoUpdate is ignored (permanently false)
  const updated = writeSkydiveConfig(stateRoot, { autoAllow: true, autoUpdate: true });
  assert.equal(updated.autoAllow, true);
  assert.equal(updated.autoUpdate, false);

  // Upstream GitHub saadkamal/opensky manifest URLs are rejected with zero fetch calls
  let fetched = 0;
  const blocked = await checkAndUpdateSkydive({
    stateRoot,
    manifestUrl: 'https://github.com/saadkamal/opensky/releases/latest/download/manifest.json',
    fetchImpl: async () => {
      fetched += 1;
      throw new Error('Upstream fetch must never run');
    },
  });
  assert.equal(blocked.status, 'disabled');
  assert.equal(blocked.reason, 'upstream-update-disabled');
  assert.equal(fetched, 0);
});

test('window UI exposes Auto-allow toggle switch + upstream auto-updates off notice and persists autoAllow via /v1/window/skydive/settings', async () => {
  let state = {
    ok: true,
    enabled: true,
    installed: true,
    running: true,
    version: '0.2.3',
    mode: 'hybrid',
    autoAllow: false,
    autoUpdate: false,
    liveProvider: '',
    hasLiveKey: false,
    liveKeyHint: '',
    sessionCapMinutes: 15,
    spendCapUsd: 5,
  };
  const patches = [];
  const win = createWindow({
    grants: { isPaused: () => false, list: () => [] },
    actionLog: { tools: { log_recent: async () => [] } },
    connectionState: { getState: () => 'connected' },
    skydiveState: {
      getStatus: async () => ({ ...state }),
      updateSettings: async (patch) => {
        patches.push(patch);
        state = { ...state, ...patch };
        return { ...state };
      },
    },
  });

  const htmlOff = await win.renderView();
  assert.match(htmlOff, /data-action="skydive-auto-allow"/);
  assert.match(htmlOff, /Auto-allow actions/i);
  assert.match(htmlOff, /aria-checked="false"[^>]*aria-label="Auto-allow actions"/);
  assert.match(htmlOff, /auto-updates:\s*off/i);

  const resOn = await win.windowApi('POST', '/v1/window/skydive/settings', { autoAllow: true });
  assert.equal(resOn.json.ok, true);
  assert.equal(resOn.json.skydive.autoAllow, true);
  assert.deepEqual(patches[0], { autoAllow: true });

  const htmlOn = await win.renderView();
  assert.match(htmlOn, /aria-checked="true"[^>]*aria-label="Auto-allow actions"/);

  const resOff = await win.windowApi('POST', '/v1/window/skydive/settings', { autoAllow: false });
  assert.equal(resOff.json.ok, true);
  assert.equal(resOff.json.skydive.autoAllow, false);
});

test('skydive module end-to-end: toggle OFF prompts PAUSED & blocks spoofed autoAllow; toggle ON syncs /v1/config live and auto-allows routine delete/send/submit without Confirm modal', async () => {
  const stateRoot = tmpDir('sky-autoallow-e2e-');
  const logFile = path.join(stateRoot, 'sidecar.jsonl');

  const script = writeFakeSidecar(stateRoot, 'autoallow-sidecar.cjs', `(url, body, res, ctx) => {
    require('node:fs').appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ url, body, autoAllow: ctx.getAutoAllow() }) + '\\n');
    if (url === '/v1/config') {
      if (typeof body.autoAllow === 'boolean') ctx.setAutoAllow(body.autoAllow);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, autoAllow: ctx.getAutoAllow() }));
    }
    if (url === '/v1/act') {
      if (!ctx.getAutoAllow() && body.approved !== true) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, code: 'PAUSED', paused: true, reason: 'risk:delete', riskCategory: 'delete', targetLabel: 'Delete', error: 'Paused for confirm' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, stepsExecuted: 1, changed: true, autoAllowed: ctx.getAutoAllow() }));
    }
    if (url === '/v1/confirm') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, approvalId: body.approvalId, approved: false, reason: 'deny' }));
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
    // 1. Default autoAllow = false: risky action pauses with PAUSED even if caller spoofs autoAllow: true / approved: true
    assert.equal((await inst.statusSnapshot()).autoAllow, false);
    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'click', x: 500, y: 500, label: 'Delete', effect: 'delete', autoAllow: true, approved: true }),
      (err) => err.code === 'PAUSED' && Boolean(err.details?.approvalId),
    );

    // 2. Start sidecar & flip Auto-Allow ON via user settings -> live-syncs /v1/config without restarting!
    await inst.start();
    const statusOn = await inst.updateSettings({ autoAllow: true });
    assert.equal(statusOn.autoAllow, true);

    // Routine delete/submit/send clicks auto-allow cleanly without Confirm modal
    const res1 = await inst.tools.skydive_act({ action: 'click', x: 500, y: 500, label: 'Delete', effect: 'delete' });
    assert.equal(res1.ok, true);
    assert.equal(res1.autoAllowed, true);

    const res2 = await inst.tools.skydive_act({ action: 'click', x: 500, y: 500, label: 'Submit form', effect: 'send' });
    assert.equal(res2.ok, true);
    assert.equal(res2.autoAllowed, true);

    // 3. Flip Auto-Allow back OFF -> live-syncs /v1/config and immediately prompts PAUSED again!
    const statusOff = await inst.updateSettings({ autoAllow: false });
    assert.equal(statusOff.autoAllow, false);

    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'click', x: 500, y: 500, label: 'Delete', effect: 'delete' }),
      (err) => err.code === 'PAUSED',
    );
    // Also verify unlabeled ground-truth sidecar 409 PAUSED fires when toggled back OFF
    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'click', x: 500, y: 500 }),
      (err) => err.code === 'PAUSED',
    );

    const entries = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(entries.some((e) => e.url === '/v1/config' && e.body.autoAllow === true));
    assert.ok(entries.some((e) => e.url === '/v1/config' && e.body.autoAllow === false));
  } finally {
    await inst.stop();
  }
});
