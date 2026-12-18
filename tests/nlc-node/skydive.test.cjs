'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const {
  DEFAULTS,
  readSkydiveConfig,
  writeSkydiveConfig,
  createLiveKeyStore,
} = require('../../lib/nlc-node/skydive-config.cjs');
const {
  isNewerVersion,
  installBundledSkydive,
  checkAndUpdateSkydive,
  readInstalledMarker,
  resolveSkydiveBinary,
} = require('../../lib/nlc-node/skydive-install.cjs');
const {
  skydiveDescriptor,
  validateDrawShape,
  classifyRisk,
} = require('../../lib/nlc-node/modules/skydive.cjs');
const { createWindow } = require('../../lib/nlc-node/window.cjs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeProtector() {
  const tag = Buffer.from('ENC:');
  return {
    protect: async (buf) => Buffer.concat([tag, Buffer.from(buf).reverse()]),
    unprotect: async (buf) => {
      assert.equal(buf.subarray(0, 4).toString('utf8'), 'ENC:');
      return Buffer.from(buf.subarray(4)).reverse();
    },
  };
}

test('skydive config defaults to enabled hybrid mode and clamps caps', () => {
  const dir = tmpDir('sky-cfg-');
  const initial = readSkydiveConfig(dir);
  assert.deepEqual(initial, DEFAULTS);
  assert.equal(initial.enabled, true);
  assert.equal(initial.mode, 'hybrid');

  const updated = writeSkydiveConfig(dir, {
    mode: 'live',
    liveProvider: 'gemini-live',
    sessionCapMinutes: 999,
    spendCapUsd: -10,
  });
  assert.equal(updated.mode, 'live');
  assert.equal(updated.liveProvider, 'gemini-live');
  assert.equal(updated.sessionCapMinutes, 240);
  assert.equal(updated.spendCapUsd, 0);

  const invalid = writeSkydiveConfig(dir, { mode: 'bogus', liveProvider: 'unknown' });
  assert.equal(invalid.mode, 'hybrid');
  assert.equal(invalid.liveProvider, '');
});

test('live API key store encrypts at rest and never exposes raw key in summary', async () => {
  const dir = tmpDir('sky-key-');
  const store = createLiveKeyStore({ stateRoot: dir, protector: fakeProtector() });
  assert.deepEqual(await store.summary(), { hasKey: false, provider: '', keyHint: '' });

  await assert.rejects(() => store.save({ provider: 'gemini-live', apiKey: 'short' }));
  await assert.rejects(() => store.save({ provider: 'bad', apiKey: 'AIzaSyTestKey123456' }));

  const saved = await store.save({ provider: 'gemini-live', apiKey: 'AIzaSyTestKey9876' });
  assert.deepEqual(saved, { hasKey: true, provider: 'gemini-live', keyHint: '••••9876' });

  const diskBytes = fs.readFileSync(store.path, 'utf8');
  assert.equal(diskBytes.includes('AIzaSyTestKey9876'), false);

  const summary = await store.summary();
  assert.deepEqual(summary, { hasKey: true, provider: 'gemini-live', keyHint: '••••9876' });
  assert.equal('apiKey' in summary, false);

  const secret = await store.loadSecret();
  assert.equal(secret.apiKey, 'AIzaSyTestKey9876');

  await store.clear();
  assert.deepEqual(await store.summary(), { hasKey: false, provider: '', keyHint: '' });
});

test('bundled install, independent update, checksum rejection, and no downgrade', async () => {
  assert.equal(isNewerVersion('0.2.0', '0.1.0'), true);
  assert.equal(isNewerVersion('0.1.0', '0.1.0'), false);
  assert.equal(isNewerVersion('0.1.0', '0.2.0'), false);

  const stateRoot = tmpDir('sky-state-');
  const nodeDir = tmpDir('sky-node-');
  const bundle = path.join(nodeDir, 'skydive');
  fs.mkdirSync(bundle, { recursive: true });

  const v1Bytes = Buffer.from('fake-zip-v1');
  const v1Sha = crypto.createHash('sha256').update(v1Bytes).digest('hex');
  fs.writeFileSync(path.join(bundle, 'skydive-0.1.0.zip'), v1Bytes);
  fs.writeFileSync(path.join(bundle, 'skydive.json'), JSON.stringify({
    version: '0.1.0',
    archive: 'skydive-0.1.0.zip',
    sha256: v1Sha,
    upstreamCommit: '2edeca4f0b0248a52079bfbd8d8dca235ce1af23',
  }));

  const fakeExtract = async (_bin, args) => {
    const dest = args[args.indexOf('-C') + 1];
    fs.writeFileSync(path.join(dest, 'Skydive.exe'), 'bin');
  };

  const r1 = await installBundledSkydive({ platform: 'win32', stateRoot, nodeDir, runImpl: fakeExtract });
  assert.equal(r1.status, 'installed');
  assert.equal(r1.version, '0.1.0');
  assert.ok(resolveSkydiveBinary({ stateRoot, platform: 'win32' }).endsWith('Skydive.exe'));

  // Independent update with bad checksum is rejected without replacing current
  const v2Bytes = Buffer.from('fake-zip-v2');
  const v2Sha = crypto.createHash('sha256').update(v2Bytes).digest('hex');
  let badSha = true;
  let stoppedBeforeSwap = false;
  const fetchImpl = async (url) => {
    if (url.endsWith('manifest.json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: '0.2.0',
          upstreamCommit: '2edeca4f0b0248a52079bfbd8d8dca235ce1af23',
          assets: {
            'win32-x64': {
              url: 'skydive-0.2.0.zip',
              sha256: badSha ? '0'.repeat(64) : v2Sha,
            },
          },
        }),
      };
    }
    return { ok: true, status: 200, body: Readable.from([v2Bytes]) };
  };

  await assert.rejects(
    () => checkAndUpdateSkydive({
      stateRoot,
      manifestUrl: 'https://example.test/downloads/nlc-skydive/current/manifest.json',
      platform: 'win32',
      arch: 'x64',
      fetchImpl,
      runImpl: fakeExtract,
      beforeSwap: async () => { stoppedBeforeSwap = true; },
    }),
    /checksum_mismatch/,
  );
  assert.equal(stoppedBeforeSwap, false);
  assert.equal(readInstalledMarker(stateRoot).version, '0.1.0');

  // Good checksum succeeds and calls beforeSwap (sidecar-only restart)
  badSha = false;
  const r2 = await checkAndUpdateSkydive({
    stateRoot,
    manifestUrl: 'https://example.test/downloads/nlc-skydive/current/manifest.json',
    platform: 'win32',
    arch: 'x64',
    fetchImpl,
    runImpl: fakeExtract,
    beforeSwap: async () => { stoppedBeforeSwap = true; },
  });
  assert.equal(r2.status, 'updated');
  assert.equal(r2.version, '0.2.0');
  assert.equal(stoppedBeforeSwap, true);
  assert.equal(readInstalledMarker(stateRoot).source, 'update');

  // Re-running bundled 0.1.0 install must NOT downgrade newer 0.2.0 independent update
  const r3 = await installBundledSkydive({ platform: 'win32', stateRoot, nodeDir, runImpl: fakeExtract });
  assert.equal(r3.status, 'kept-newer-update');
  assert.equal(r3.version, '0.2.0');
});

test('skydive module validates draw shapes, enforces toggle, and requires local Confirm for risky actions', async () => {
  const stateRoot = tmpDir('sky-mod-');
  const store = createLiveKeyStore({ stateRoot, protector: fakeProtector() });
  const forwarded = [];
  const inst = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    liveKeyStore: store,
    resolveBinary: () => '',
    requestImpl: async (endpoint, payload) => {
      forwarded.push({ endpoint, payload });
      return { ok: true, endpoint };
    },
  }).create({});

  await inst.start();
  const status = await inst.tools.skydive_status();
  assert.equal(status.ok, true);
  assert.equal(status.enabled, true);
  assert.equal(status.mode, 'hybrid');

  // Draw shape validation
  assert.equal(validateDrawShape({ kind: 'circle', x: 500, y: 300, r: 40 }).kind, 'circle');
  assert.equal(validateDrawShape({ kind: 'box', x: 10, y: 20, w: 100, h: 50 }).kind, 'box');
  assert.equal(validateDrawShape({ kind: 'arrow', x1: 0, y1: 0, x2: 100, y2: 100 }).kind, 'arrow');
  assert.equal(validateDrawShape({ kind: 'label', x: 50, y: 50, text: 'Click here' }).text, 'Click here');
  assert.throws(() => validateDrawShape({ kind: 'triangle', x: 1, y: 1 }));
  assert.throws(() => validateDrawShape({ kind: 'circle', x: 1500, y: 0 }));

  await inst.tools.skydive_draw({ shapes: [{ kind: 'circle', x: 100, y: 200, r: 25 }] });
  assert.equal(forwarded.length, 1);

  // Risky action: caller cannot bypass with confirmed: true
  assert.equal(classifyRisk({ action: 'click', label: 'Pay $50 now' }).risky, true);
  assert.equal(classifyRisk({ action: 'type', isPasswordField: true }).risky, true);
  assert.equal(classifyRisk({ action: 'click', intent: 'delete' }).risky, true);

  let approvalId = '';
  await assert.rejects(
    () => inst.tools.skydive_act({ action: 'click', x: 50, y: 50, label: 'Send email', confirmed: true }),
    (err) => {
      assert.equal(err.code, 'PAUSED');
      const m = /approvalId: ([a-f0-9]+)/.exec(err.message);
      assert.ok(m);
      approvalId = m[1];
      return true;
    },
  );
  assert.equal(forwarded.length, 1);

  // Local human approves -> action proceeds once
  assert.equal(inst.approveConfirmation(approvalId), true);
  await inst.tools.skydive_act({ action: 'click', x: 50, y: 50, label: 'Send email', localApprovalToken: approvalId });
  assert.equal(forwarded.length, 2);

  // Toggle off blocks calls with NOT_GRANTED
  await inst.setEnabled(false);
  await assert.rejects(
    () => inst.tools.skydive_capture({}),
    (err) => err.code === 'NOT_GRANTED',
  );
  await inst.stop();
});

test('window exposes Skydive toggle, settings, key save/clear without leaking secret, and update route', async () => {
  const stateRoot = tmpDir('sky-win-');
  const store = createLiveKeyStore({ stateRoot, protector: fakeProtector() });
  const inst = skydiveDescriptor({ stateRoot, liveKeyStore: store, resolveBinary: () => '' }).create({});
  const win = createWindow({
    grants: { list: () => [], isPaused: () => false, setPaused: async () => {} },
    actionLog: { tools: { log_recent: async () => ({ entries: [] }) } },
    connectionState: { getState: () => 'connected' },
    machineName: 'Test PC',
    skydiveState: {
      getStatus: () => inst.statusSnapshot(),
      setEnabled: (v) => inst.setEnabled(v),
      updateSettings: (p) => inst.updateSettings(p),
      saveKey: (p) => store.save(p),
      clearKey: () => store.clear(),
      checkUpdate: async () => ({ status: 'up-to-date', version: '0.1.0' }),
    },
  });

  const view = await win.windowApi('GET', '/v1/window/view');
  assert.match(view.text, /data-action="toggle-skydive"/);
  assert.match(view.text, /data-action="open-skydive"/);

  const toggled = await win.windowApi('POST', '/v1/window/skydive/toggle', { enabled: false });
  assert.equal(toggled.json.ok, true);
  assert.equal(toggled.json.enabled, false);

  const keyRes = await win.windowApi('POST', '/v1/window/skydive/key', { provider: 'openai-realtime', apiKey: 'sk-proj-secret-4321' });
  assert.equal(keyRes.json.ok, true);
  assert.equal(keyRes.json.keyHint, '••••4321');
  assert.equal(JSON.stringify(keyRes.json).includes('sk-proj-secret-4321'), false);

  const stateRes = await win.windowApi('GET', '/v1/window/state');
  assert.equal(stateRes.json.skydive.hasLiveKey, true);
  assert.equal(JSON.stringify(stateRes.json).includes('sk-proj-secret-4321'), false);

  const updRes = await win.windowApi('POST', '/v1/window/skydive/update', {});
  assert.equal(updRes.json.ok, true);
  assert.equal(updRes.json.status, 'up-to-date');

  const clearRes = await win.windowApi('POST', '/v1/window/skydive/key', { clear: true });
  assert.equal(clearRes.json.ok, true);
  assert.equal((await store.summary()).hasKey, false);
});

test('end-to-end loopback handshake with real child process sidecar (ready, capture, draw, confirm, stop)', async () => {
  const { spawn } = require('node:child_process');
  const stateRoot = tmpDir('sky-e2e-');
  const fakeScript = path.join(stateRoot, 'fake-sidecar.cjs');
  fs.writeFileSync(fakeScript, `
    const http = require('node:http');
    const token = process.env.NLC_SKYDIVE_TOKEN;
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); return res.end('{}'); }
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/v1/capture') return res.end(JSON.stringify({ ok: true, dataUrl: 'data:image/png;base64,AA==', width: body.maxWidth || 1280, height: 720 }));
        if (req.url === '/v1/draw') return res.end(JSON.stringify({ ok: true, count: (body.shapes || []).length }));
        if (req.url === '/v1/act') return res.end(JSON.stringify({ ok: true, action: body.action }));
        if (req.url === '/v1/confirm') return res.end(JSON.stringify({ ok: true, approvalId: body.approvalId, approved: true, reason: 'allow' }));
        if (req.url === '/v1/stop') return res.end(JSON.stringify({ ok: true, stopped: true }));
        res.end('{}');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      process.stdout.write('NLC_SKYDIVE_READY ' + JSON.stringify({ port: server.address().port, version: '0.1.0', pid: process.pid }) + '\\n');
    });
  `);

  const inst = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    resolveBinary: () => fakeScript,
    spawnImpl: (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts),
  }).create({});

  await inst.start();
  try {
    // Wait briefly for NLC_SKYDIVE_READY stdout line to be parsed
    for (let i = 0; i < 40; i += 1) {
      try {
        const cap = await inst.tools.skydive_capture({ maxWidth: 800 });
        assert.equal(cap.width, 800);
        break;
      } catch (err) {
        if (i === 39) throw err;
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    const drawRes = await inst.tools.skydive_draw({ shapes: [{ kind: 'arrow', x1: 10, y1: 10, x2: 200, y2: 200 }] });
    assert.equal(drawRes.count, 1);

    // Risky action triggers PAUSED + auto-calls /v1/confirm on sidecar -> retries with approvalId
    let approvalId = '';
    await assert.rejects(
      () => inst.tools.skydive_act({ action: 'click', x: 50, y: 50, label: 'Delete file' }),
      (err) => {
        approvalId = /approvalId: ([a-f0-9]+)/.exec(err.message)[1];
        return err.code === 'PAUSED';
      },
    );
    await new Promise((r) => setTimeout(r, 50));
    const actRes = await inst.tools.skydive_act({ action: 'click', x: 50, y: 50, label: 'Delete file', localApprovalToken: approvalId });
    assert.equal(actRes.ok, true);

    const stopRes = await inst.tools.skydive_stop();
    assert.equal(stopRes.stopped, true);
  } finally {
    await inst.stop();
  }
});
