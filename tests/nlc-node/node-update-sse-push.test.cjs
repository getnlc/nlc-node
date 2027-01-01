'use strict';
// Event-driven self-update push over the live Central /runtime/agentmail/stream SSE connection.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createProvider } = require('../../lib/carrier-receiver-provider.cjs');
const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
const { createSelfUpdater, launchInstaller, canonicalPayloadFile, BUILD_FILE, ATTEMPT_FILE, DOWNLOAD_RETRY_MS, INSTALL_RETRY_MS } = require('../../lib/nlc-node/self-update.cjs');
const { createNodeApp } = require('../../lib/nlc-node/app.cjs');

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const VALID_SCRIPT = '#!/bin/sh\necho "Installing NLC Node"\n';
const FIVE_MIN_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sseResponse(frames) {
  const encoder = new TextEncoder();
  return {
    ok: true,
    status: 200,
    body: {
      async *[Symbol.asyncIterator]() {
        for (const frame of frames) yield encoder.encode(frame);
      },
    },
  };
}

function okTextResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return body; },
  };
}

function makeCred(origin = 'https://central.fixture', token = 'tok-1', digest = '1'.repeat(64)) {
  return {
    runtimeExchangeUrl: `${origin}/runtime/event`,
    runtimeInstallationToken: token,
    localPrincipalDigest: digest,
  };
}

// ---------------------------------------------------------------------------
// 1. carrier-receiver-provider.cjs
// ---------------------------------------------------------------------------

test('carrier-receiver-provider accepts node_update_available frames (with/without id, JSON/empty/malformed data), preserves mail cursor, and passes winning credential origin', async () => {
  const events = [];
  const staleCred = makeCred('https://stale.example', 'stale-tok', '1'.repeat(64));
  const goodCred = makeCred('https://central.example', 'good-tok', '2'.repeat(64));

  const provider = createProvider({
    credentials: [staleCred, goodCred],
    admit: () => true,
    receiver: 'node',
    onStreamEvent: (frame) => { events.push(frame); },
    fetchImpl: async (url, init) => {
      if (init.headers.authorization === 'Bearer stale-tok') {
        return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'unauthorized' }) };
      }
      assert.ok(String(url).endsWith('/runtime/agentmail/stream'));
      return sseResponse([
        'event: node_update_available\nid: upd-1\ndata: {"build":"abc1234567","tag":"v0.9.1"}\n\n',
        'event: node_update_available\ndata: {"payload":"win-x64.zip","sha256":"' + SHA_A + '"}\n\n',
        'event: node_update_available\ndata: \n\n',
        'event: node_update_available\ndata: {not-valid-json\n\n',
        'event: mail\nid: cur-1\ndata: {"cursor":"cur-1","events":[]}\n\n',
      ]);
    },
  });

  const pages = [];
  for await (const page of provider.stream({ cursor: 'cur-0' })) {
    pages.push(page);
  }

  assert.equal(pages.length, 1);
  assert.equal(pages[0].cursor, 'cur-1');
  assert.equal(provider.validatePage(pages[0], 'cur-0'), true, 'out-of-band node_update_available must not advance mail cursor');

  assert.deepEqual(events, [
    { event: 'node_update_available', id: 'upd-1', data: { build: 'abc1234567', tag: 'v0.9.1' }, origin: 'https://central.example' },
    { event: 'node_update_available', id: null, data: { payload: 'win-x64.zip', sha256: SHA_A }, origin: 'https://central.example' },
    { event: 'node_update_available', id: null, data: null, origin: 'https://central.example' },
    { event: 'node_update_available', id: null, data: null, origin: 'https://central.example' },
  ]);
});

// ---------------------------------------------------------------------------
// 2. lib/nlc-node/mail.cjs
// ---------------------------------------------------------------------------

test('mail.cjs intercepts node_update_available before roster/binding logic, does not invalidate roster or rotate stream, and ignores callback errors', async (t) => {
  const root = tmpDir(t, 'nlc-mail-upd-');
  const received = [];
  let invalidateCalls = 0;
  let refreshCalls = 0;
  let applyBindingCalls = 0;
  let syncCalls = 0;
  let capturedOpts = null;

  const doorbell = {
    list: () => [],
    listCached: () => [],
    ring: async () => ({ ok: true }),
  };
  const agentSync = {
    applyBindingUpdates: () => { applyBindingCalls += 1; return true; },
    sync: () => { syncCalls += 1; },
    unboundSessionIds: () => [],
  };

  const mail = createNodeMail({
    stateRoot: root,
    credential: makeCred(),
    doorbell,
    portBus: { subscribe: () => () => {} },
    agentSync,
    refreshDebounceMs: 5,
    onUpdateAvailable: async (data, frame) => {
      received.push({ data, frame });
      if (data && data.boom) throw new Error('simulated async callback error');
    },
    install: (opts) => {
      capturedOpts = opts;
      return {
        provider: { invalidateRoster: () => { invalidateCalls += 1; } },
        installation: {
          receiver: {
            recover: async () => {},
            drain: async () => {},
            refresh: () => { refreshCalls += 1; },
          },
        },
        async stop() {},
      };
    },
  });

  try {
    assert.equal(typeof capturedOpts.onStreamEvent, 'function');
    const f1 = { event: 'node_update_available', id: 'u1', data: { build: 'b1' }, origin: 'https://central.example' };
    const f2 = { event: 'node_update_available', id: null, data: null, origin: 'https://central.example' };
    const f3 = { event: 'node_update_available', id: null, data: { boom: true }, origin: 'https://central.example' };

    capturedOpts.onStreamEvent(f1);
    capturedOpts.onStreamEvent(f2);
    capturedOpts.onStreamEvent(f3);

    await new Promise((r) => setTimeout(r, 25));

    assert.deepEqual(received, [
      { data: { build: 'b1' }, frame: f1 },
      { data: null, frame: f2 },
      { data: { boom: true }, frame: f3 },
    ]);
    assert.equal(invalidateCalls, 0, 'node_update_available must never invalidate roster');
    assert.equal(refreshCalls, 0, 'node_update_available must never rotate/refresh SSE stream');
    assert.equal(applyBindingCalls, 0, 'node_update_available must never touch agentSync.applyBindingUpdates');
    assert.equal(syncCalls, 0, 'node_update_available must never trigger agentSync.sync');
  } finally {
    await mail.stop();
  }
});

test('mail.cjs wires onStreamEvent for onUpdateAvailable even when agentSync is null without registering agentSync hooks', async (t) => {
  const root = tmpDir(t, 'nlc-mail-no-sync-');
  const received = [];
  let capturedOpts = null;

  const mail = createNodeMail({
    stateRoot: root,
    credential: makeCred(),
    doorbell: { list: () => [], ring: async () => ({ ok: true }) },
    portBus: { subscribe: () => () => {} },
    agentSync: null,
    onUpdateAvailable: (data, frame) => { received.push({ data, frame }); },
    install: (opts) => {
      capturedOpts = opts;
      return {
        provider: { invalidateRoster: () => { assert.fail('must not invalidate roster when agentSync is null'); } },
        installation: { receiver: { recover: async () => {}, drain: async () => {}, refresh: () => { assert.fail('must not refresh'); } } },
        async stop() {},
      };
    },
  });

  try {
    assert.equal(typeof capturedOpts.onStreamEvent, 'function');
    assert.equal(capturedOpts.onSessionBindings, undefined);
    assert.equal(capturedOpts.onRoster, undefined);
    assert.equal(capturedOpts.unboundSessionIds, undefined);

    const frame = { event: 'node_update_available', id: null, data: { tag: 'v2' }, origin: 'https://central.example' };
    capturedOpts.onStreamEvent(frame);
    // Unrelated stream event must be safely ignored when agentSync is null.
    capturedOpts.onStreamEvent({ event: 'roster_updated', id: null, data: null, origin: 'https://central.example' });
    assert.deepEqual(received, [{ data: { tag: 'v2' }, frame }]);
  } finally {
    await mail.stop();
  }
});

// ---------------------------------------------------------------------------
// 3. lib/nlc-node/central.cjs
// ---------------------------------------------------------------------------

test('central.cjs forwards onUpdateAvailable into createMail', async (t) => {
  const base = tmpDir(t, 'nlc-central-upd-');
  const plugs = path.join(base, 'plugs');
  const cfg = path.join(base, 'cfg');
  const stateRoot = path.join(base, 'state');
  fs.mkdirSync(plugs, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.writeFileSync(
    path.join(plugs, 'fake-plug.cjs'),
    'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:()=>[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]}};',
  );
  const credDir = path.join(cfg, 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'nlc-central-installation.json'), JSON.stringify(makeCred('https://central.example')));

  const started = [];
  const onUpdateAvailable = () => {};
  const connector = createCentralConnector({
    stateRoot,
    homeDir: base,
    env: {},
    plugsDirs: [plugs],
    plugNames: ['fake'],
    disableWatchdog: true,
    onUpdateAvailable,
    createMail: (args) => {
      started.push(args);
      return { async start() {}, async stop() {} };
    },
    execute: async () => ({ stdout: '{}', exitCode: 0 }),
  });

  const mod = connector.descriptor.create();
  await mod.start();
  await new Promise((r) => setImmediate(r));
  try {
    assert.equal(started.length, 1);
    assert.equal(started[0].onUpdateAvailable, onUpdateAvailable);
  } finally {
    await mod.stop();
  }
});

// ---------------------------------------------------------------------------
// 4. lib/nlc-node/self-update.cjs checkNow()
// ---------------------------------------------------------------------------

function createUpdaterHarness(t, opts = {}) {
  const stateRoot = opts.stateRoot || tmpDir(t, 'nlc-checknow-');
  let clock = opts.startAt !== undefined ? opts.startAt : 1_700_000_000_000;
  const fetches = [];
  const launches = [];
  const updater = createSelfUpdater({
    stateRoot,
    origin: opts.origin || 'https://updates.example',
    platform: opts.platform || 'linux',
    arch: opts.arch || 'x64',
    now: () => clock,
    fetchImpl: async (url, init) => {
      fetches.push(String(url));
      if (opts.fetchImpl) return opts.fetchImpl(String(url), fetches.length, init);
      if (String(url).endsWith('.sha256')) return okTextResponse(`${SHA_A}  linux-x64.tar.gz\n`);
      return okTextResponse(VALID_SCRIPT);
    },
    launch: async (details) => {
      launches.push(details);
      if (opts.launch) return opts.launch(launches.length, details);
    },
  });
  return {
    stateRoot,
    updater,
    fetches,
    launches,
    get clock() { return clock; },
    advance(ms) { clock += ms; },
  };
}

test('self-update.checkNow handles direct payload+sha256 notice, ignores other platforms and unsupported platforms', async (t) => {
  const h = createUpdaterHarness(t, { platform: 'win32', arch: 'x64' });

  const otherPlatform = await h.updater.checkNow({ payload: 'mac-arm64.tar.gz', sha256: SHA_A });
  assert.equal(otherPlatform.status, 'ignored');
  assert.equal(h.fetches.length, 0);

  const matching = await h.updater.checkNow({ payload: 'win-x64.zip', sha256: SHA_A.toUpperCase() });
  assert.deepEqual(matching, { status: 'started', sha256: SHA_A });
  assert.deepEqual(h.fetches, ['https://updates.example/downloads/nlc-node/install.ps1']);
  assert.equal(h.launches.length, 1);
  assert.equal(h.launches[0].sha256, SHA_A);

  const unsupported = createUpdaterHarness(t, { platform: 'freebsd', arch: 'x64' });
  assert.equal((await unsupported.updater.checkNow({ build: 'abc' })).status, 'ignored');
  assert.equal(unsupported.fetches.length, 0);
});

test('self-update.checkNow handles multi-platform maps (payloads, sha256s, builds) with or without payload- prefix', async (t) => {
  const h1 = createUpdaterHarness(t, { platform: 'darwin', arch: 'arm64' });
  const r1 = await h1.updater.checkNow({
    payloads: { 'win-x64.zip': SHA_B, 'mac-arm64.tar.gz': SHA_A },
  });
  assert.deepEqual(r1, { status: 'started', sha256: SHA_A });
  assert.deepEqual(h1.fetches, ['https://updates.example/downloads/nlc-node/install.sh']);

  const h2 = createUpdaterHarness(t, { platform: 'win32', arch: 'x64' });
  const r2 = await h2.updater.checkNow({
    sha256s: { 'payload-win-x64.zip': SHA_B },
  });
  assert.deepEqual(r2, { status: 'started', sha256: SHA_B });
  assert.deepEqual(h2.fetches, ['https://updates.example/downloads/nlc-node/install.ps1']);

  const h3 = createUpdaterHarness(t, { platform: 'linux', arch: 'arm64' });
  const r3 = await h3.updater.checkNow({
    builds: { 'linux-arm64.tar.gz': { sha256: SHA_A } },
  });
  assert.deepEqual(r3, { status: 'started', sha256: SHA_A });
});

test('self-update.checkNow aligns 1:1 with server node_update_available sha256 & checksums maps including payload-macos-* keys', async (t) => {
  const SHA_WIN = '1'.repeat(64);
  const SHA_MAC_ARM = '2'.repeat(64);
  const SHA_MAC_X64 = '3'.repeat(64);
  const SHA_LIN_X64 = '4'.repeat(64);
  const SHA_LIN_ARM = '5'.repeat(64);
  const serverEvent = {
    type: 'node_update_available',
    version: '0.2.7',
    tag: 'node-unified-0123456789',
    sha256: {
      'payload-win-x64.zip': SHA_WIN,
      'payload-macos-arm64.tar.gz': SHA_MAC_ARM,
      'payload-macos-x64.tar.gz': SHA_MAC_X64,
      'payload-linux-x64.tar.gz': SHA_LIN_X64,
      'payload-linux-arm64.tar.gz': SHA_LIN_ARM,
    },
    checksums: {
      'payload-win-x64.zip': SHA_WIN,
      'payload-macos-arm64.tar.gz': SHA_MAC_ARM,
      'payload-macos-x64.tar.gz': SHA_MAC_X64,
      'payload-linux-x64.tar.gz': SHA_LIN_X64,
      'payload-linux-arm64.tar.gz': SHA_LIN_ARM,
    },
    at: '2026-12-26T15:00:00.000Z',
  };

  // Already on exact SHA -> skips cleanly with 0 HTTP fetches (no fallback .sha256 fetch!).
  const macArmCurrent = createUpdaterHarness(t, { platform: 'darwin', arch: 'arm64' });
  fs.writeFileSync(path.join(macArmCurrent.stateRoot, BUILD_FILE), `${SHA_MAC_ARM}\n`, 'utf8');
  assert.deepEqual(await macArmCurrent.updater.checkNow(serverEvent), { status: 'current' });
  assert.equal(macArmCurrent.fetches.length, 0, 'must not do fallback .sha256 fetch when already current');
  assert.equal(macArmCurrent.launches.length, 0);

  // Different SHA on macOS arm64 -> starts update directly with exact platform SHA and zero fallback .sha256 fetch.
  const macArmUpdate = createUpdaterHarness(t, { platform: 'darwin', arch: 'arm64' });
  assert.deepEqual(await macArmUpdate.updater.checkNow(serverEvent), { status: 'started', sha256: SHA_MAC_ARM });
  assert.deepEqual(macArmUpdate.fetches, ['https://updates.example/downloads/nlc-node/install.sh']);
  assert.equal(macArmUpdate.launches.length, 1);
  assert.equal(macArmUpdate.launches[0].sha256, SHA_MAC_ARM);

  // Checksums-only event on macOS x64 (without sha256 object) also extracts payload-macos-x64.tar.gz directly.
  const macX64Checksums = createUpdaterHarness(t, { platform: 'darwin', arch: 'x64' });
  assert.deepEqual(
    await macX64Checksums.updater.checkNow({ type: 'node_update_available', checksums: serverEvent.checksums }),
    { status: 'started', sha256: SHA_MAC_X64 },
  );
  assert.deepEqual(macX64Checksums.fetches, ['https://updates.example/downloads/nlc-node/install.sh']);
  assert.equal(macX64Checksums.launches[0].sha256, SHA_MAC_X64);

  // Windows x64 and Linux x64/arm64 also match directly from serverEvent.sha256 map with zero fallback fetch.
  const winUpdate = createUpdaterHarness(t, { platform: 'win32', arch: 'x64' });
  assert.deepEqual(await winUpdate.updater.checkNow(serverEvent), { status: 'started', sha256: SHA_WIN });
  assert.deepEqual(winUpdate.fetches, ['https://updates.example/downloads/nlc-node/install.ps1']);
  assert.equal(winUpdate.launches[0].sha256, SHA_WIN);
});

test('self-update.checkNow ping without sha256 fetches .sha256, checks installedBuild, and enforces 5m/1h cooldowns', async (t) => {
  const h = createUpdaterHarness(t, { platform: 'linux', arch: 'x64' });

  // 1) Already current -> fetches .sha256 only, never downloads installer.
  fs.writeFileSync(path.join(h.stateRoot, BUILD_FILE), `${SHA_A}\n`, 'utf8');
  const current = await h.updater.checkNow({ build: 'abc1234567' });
  assert.equal(current.status, 'current');
  assert.deepEqual(h.fetches, ['https://updates.example/downloads/nlc-node/payload/linux-x64.tar.gz.sha256']);
  assert.equal(h.launches.length, 0);

  // 2) Different installed build + download failure on install script -> 5m cooldown enforced on subsequent pings.
  fs.writeFileSync(path.join(h.stateRoot, BUILD_FILE), `${SHA_B}\n`, 'utf8');
  let failInstallFetch = true;
  const h2 = createUpdaterHarness(t, {
    platform: 'linux',
    arch: 'x64',
    fetchImpl: async (url) => {
      if (url.endsWith('.sha256')) return okTextResponse(`${SHA_A.toUpperCase()}  payload-linux-x64.tar.gz\n`);
      if (failInstallFetch) return okTextResponse('down', 503);
      return okTextResponse(VALID_SCRIPT);
    },
  });
  assert.equal((await h2.updater.checkNow({ tag: 'v1.0.0' })).status, 'unavailable');
  assert.equal(h2.fetches.length, 2);

  h2.advance(FIVE_MIN_MS - 1000);
  assert.equal((await h2.updater.checkNow({})).status, 'waiting');
  assert.equal(h2.fetches.length, 3, 'ping re-checks .sha256 but respects 5m cooldown before re-downloading installer');

  failInstallFetch = false;
  h2.advance(1000);
  assert.deepEqual(await h2.updater.checkNow({ version: '1.0.0' }), { status: 'started', sha256: SHA_A });
  assert.equal(h2.launches.length, 1);

  // 3) Install failure -> 1h cooldown enforced on subsequent pings.
  const h3 = createUpdaterHarness(t, {
    platform: 'linux',
    arch: 'x64',
    launch: async (n) => {
      if (n === 1) throw new Error('launch failed');
    },
  });
  assert.equal((await h3.updater.checkNow({ build: 'b1' })).status, 'failed');
  h3.advance(FIVE_MIN_MS);
  assert.equal((await h3.updater.checkNow({ build: 'b1' })).status, 'waiting');
  h3.advance(ONE_HOUR_MS - FIVE_MIN_MS - 1000);
  assert.equal((await h3.updater.checkNow({ build: 'b1' })).status, 'waiting');
  h3.advance(1000);
  assert.deepEqual(await h3.updater.checkNow({ build: 'b1' }), { status: 'started', sha256: SHA_A });
  assert.equal(h3.launches.length, 2);
});

test('self-update.checkNow holds single-flight working lock across .sha256 fetch and installer download/launch', async (t) => {
  let releaseSha;
  const shaGate = new Promise((resolve) => { releaseSha = resolve; });
  const h = createUpdaterHarness(t, {
    fetchImpl: async (url) => {
      if (url.endsWith('.sha256')) {
        await shaGate;
        return okTextResponse(`${SHA_A}\n`);
      }
      return okTextResponse(VALID_SCRIPT);
    },
  });

  const first = h.updater.checkNow({ build: 'abc' });
  // Wait a tick so first is suspended inside .sha256 fetch.
  await new Promise((r) => setImmediate(r));
  const second = await h.updater.checkNow({ build: 'abc' });
  const third = await h.updater.handleNotice({ payload: 'linux-x64.tar.gz', sha256: SHA_A });

  assert.equal(second.status, 'busy');
  assert.equal(third.status, 'busy');

  releaseSha();
  const res = await first;
  assert.deepEqual(res, { status: 'started', sha256: SHA_A });
  assert.equal(h.launches.length, 1);
});

test('self-update.checkNow records 5m download cooldown when .sha256 fetch fails and skips hammering during outage', async (t) => {
  let failCheck = true;
  const h = createUpdaterHarness(t, {
    fetchImpl: async (url) => {
      if (url.endsWith('.sha256')) {
        if (failCheck) return okTextResponse('error', 503);
        return okTextResponse(`${SHA_A}\n`);
      }
      return okTextResponse(VALID_SCRIPT);
    },
  });

  assert.equal((await h.updater.checkNow({ build: 'outage' })).status, 'unavailable');
  assert.equal(h.fetches.length, 1);
  const attempt = JSON.parse(fs.readFileSync(path.join(h.stateRoot, ATTEMPT_FILE), 'utf8'));
  assert.equal(attempt.sha256, 'check');
  assert.equal(attempt.stage, 'failed');
  assert.equal(attempt.failureKind, 'download');

  // Repeated SSE pings within 5m must NOT hit the network.
  h.advance(FIVE_MIN_MS - 1000);
  assert.equal((await h.updater.checkNow({ build: 'outage' })).status, 'waiting');
  assert.equal(h.fetches.length, 1);

  // At 5m00s, ping retries and succeeds.
  failCheck = false;
  h.advance(1000);
  assert.deepEqual(await h.updater.checkNow({ build: 'recovered' }), { status: 'started', sha256: SHA_A });
  assert.equal(h.fetches.length, 3);
  assert.equal(h.launches.length, 1);
  assert.equal(DOWNLOAD_RETRY_MS, FIVE_MIN_MS);
  assert.equal(INSTALL_RETRY_MS, ONE_HOUR_MS);
});

// ---------------------------------------------------------------------------
// 5. lib/nlc-node/app.cjs end-to-end Central SSE integration
// ---------------------------------------------------------------------------

function makeAppFixture(t, { origin = '', visitingFn = async () => false, customOnUpdateAvailable = null, credOrigin = 'https://central.example', sseFrames = [] } = {}) {
  const base = tmpDir(t, 'nlc-app-sse-upd-');
  const stateRoot = path.join(base, 'state');
  const plugs = path.join(base, 'plugs');
  const cfg = path.join(base, 'cfg');
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(plugs, { recursive: true });
  fs.writeFileSync(
    path.join(plugs, 'fake-plug.cjs'),
    'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:()=>[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]}};',
  );
  const credDir = path.join(cfg, 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'nlc-central-installation.json'), JSON.stringify(makeCred(credOrigin)));

  const updaterCreations = [];
  const checkNowCalls = [];
  let streamProvider = null;

  const app = createNodeApp({
    stateRoot,
    homeDir: base,
    nodeDir: base,
    origin,
    env: {},
    installRaeaImpl: null,
    installSkydiveImpl: null,
    registerOpenskyMcpImpl: null,
    askRetryMs: 60000,
    fetchImpl: async () => okTextResponse('', 503),
    openskyIdlePollMs: 15,
    skydiveOptions: {
      visiting: visitingFn,
    },
    createSelfUpdaterImpl: (opts) => {
      updaterCreations.push(opts);
      return {
        installedBuild: () => '',
        handleNotice: async (notice) => ({ status: 'started', sha256: notice?.sha256 || SHA_A }),
        checkNow: async (eventData) => {
          checkNowCalls.push({ origin: opts.origin, eventData });
          return { status: 'started', sha256: SHA_A };
        },
      };
    },
    centralOptions: {
      plugsDirs: [plugs],
      plugNames: ['fake'],
      disableWatchdog: true,
      ...(customOnUpdateAvailable ? { onUpdateAvailable: customOnUpdateAvailable } : {}),
      createMail: (mailOpts) => {
        const mail = createNodeMail({
          ...mailOpts,
          install: (installOpts) => {
            streamProvider = createProvider({
              credential: installOpts.credential,
              admit: () => true,
              receiver: 'node',
              onStreamEvent: installOpts.onStreamEvent,
              fetchImpl: async () => sseResponse(sseFrames),
            });
            return {
              provider: streamProvider,
              installation: { receiver: { recover: async () => {}, drain: async () => {}, refresh: () => {} } },
              async stop() {},
            };
          },
        });
        return {
          async start() {
            for await (const _page of streamProvider.stream({ cursor: 'cur-0' })) {
              // drain stream
            }
          },
          async stop() { await mail.stop(); },
        };
      },
    },
  });

  return { app, stateRoot, updaterCreations, checkNowCalls };
}

test('app.cjs waits for whenNobodyIsWithOpensky(), uses trusted origin (never eventData.origin), and triggers checkNow on Central SSE node_update_available', async (t) => {
  let visiting = true;
  const customSeen = [];
  const f = makeAppFixture(t, {
    origin: 'https://paired.example',
    visitingFn: async () => visiting,
    customOnUpdateAvailable: (data, frame) => { customSeen.push({ data, origin: frame?.origin }); },
    credOrigin: 'https://central.example',
    sseFrames: [
      'event: node_update_available\nid: e1\ndata: {"build":"newbuild1","origin":"https://evil.example"}\n\n',
    ],
  });

  await f.app.start();
  try {
    // Wait briefly so SSE frame is delivered while OpenSky is still visiting.
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(customSeen.length, 1);
    assert.equal(customSeen[0].origin, 'https://central.example');
    assert.equal(f.checkNowCalls.length, 0, 'checkNow must wait while OpenSky is visiting');

    // Finish OpenSky visit -> checkNow fires immediately with trusted paired origin (NOT evil.example).
    visiting = false;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(f.checkNowCalls.length, 1);
    assert.equal(f.checkNowCalls[0].origin, 'https://paired.example');
    assert.deepEqual(f.checkNowCalls[0].eventData, { build: 'newbuild1', origin: 'https://evil.example' });
  } finally {
    await f.app.stop();
  }
});

test('app.cjs falls back to authenticated https Central credential origin when unpaired, and never trusts eventData.origin', async (t) => {
  const f = makeAppFixture(t, {
    origin: '',
    visitingFn: async () => false,
    credOrigin: 'https://central.example',
    sseFrames: [
      'event: node_update_available\ndata: {"tag":"v2.0","origin":"https://attacker.example"}\n\n',
    ],
  });

  await f.app.start();
  try {
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(f.checkNowCalls.length, 1);
    assert.equal(f.checkNowCalls[0].origin, 'https://central.example');
    assert.deepEqual(f.checkNowCalls[0].eventData, { tag: 'v2.0', origin: 'https://attacker.example' });
  } finally {
    await f.app.stop();
  }
});

test('app.cjs safely no-ops when unpaired and frame.origin is non-https or missing, even if eventData carries a URL', async (t) => {
  const base = tmpDir(t, 'nlc-app-no-origin-');
  const stateRoot = path.join(base, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  let capturedOnUpdate = null;
  const checkNowCalls = [];

  const app = createNodeApp({
    stateRoot,
    homeDir: base,
    nodeDir: base,
    origin: '',
    env: {},
    installRaeaImpl: null,
    installSkydiveImpl: null,
    registerOpenskyMcpImpl: null,
    askRetryMs: 60000,
    fetchImpl: async () => okTextResponse('', 503),
    openskyIdlePollMs: 10,
    skydiveOptions: { visiting: async () => false },
    createSelfUpdaterImpl: (opts) => ({
      installedBuild: () => '',
      handleNotice: async () => ({ status: 'started' }),
      checkNow: async (data) => { checkNowCalls.push({ origin: opts.origin, data }); },
    }),
    centralOptions: {
      disableWatchdog: true,
      plugsDirs: [],
      plugNames: [],
      createMail: () => ({ async start() {}, async stop() {} }),
      onUpdateAvailable: (data, frame) => { capturedOnUpdate = { data, frame }; },
    },
  });

  // Trigger the wrapped central connector's onUpdateAvailable via a test-wired connector by checking direct behavior:
  // Re-verify using a mock createMail that invokes mailOpts.onUpdateAvailable with insecure frame.origin.
  await app.stop();

  const f2Base = tmpDir(t, 'nlc-app-http-frame-');
  const f2State = path.join(f2Base, 'state');
  const f2Plugs = path.join(f2Base, 'plugs');
  const f2Cfg = path.join(f2Base, 'cfg');
  fs.mkdirSync(f2State, { recursive: true });
  fs.mkdirSync(f2Plugs, { recursive: true });
  fs.writeFileSync(
    path.join(f2Plugs, 'fake-plug.cjs'),
    'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(f2Cfg) + ',installerArgs:()=>[],agents:()=>[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]}};',
  );
  const f2CredDir = path.join(f2Cfg, 'nlc-central-v2', 'credentials');
  fs.mkdirSync(f2CredDir, { recursive: true });
  fs.writeFileSync(path.join(f2CredDir, 'nlc-central-installation.json'), JSON.stringify(makeCred('https://central.example')));

  let capturedMailOpts = null;
  const app2 = createNodeApp({
    stateRoot: f2State,
    homeDir: f2Base,
    nodeDir: f2Base,
    origin: '',
    env: {},
    installRaeaImpl: null,
    installSkydiveImpl: null,
    registerOpenskyMcpImpl: null,
    askRetryMs: 60000,
    fetchImpl: async () => okTextResponse('', 503),
    openskyIdlePollMs: 10,
    skydiveOptions: { visiting: async () => false },
    createSelfUpdaterImpl: (opts) => ({
      installedBuild: () => '',
      handleNotice: async () => ({ status: 'started' }),
      checkNow: async (data) => { checkNowCalls.push({ origin: opts.origin, data }); },
    }),
    centralOptions: {
      disableWatchdog: true,
      plugsDirs: [f2Plugs],
      plugNames: ['fake'],
      createMail: (opts) => {
        capturedMailOpts = opts;
        return { async start() {}, async stop() {} };
      },
    },
  });

  await app2.start();
  try {
    await new Promise((r) => setImmediate(r));
    assert.ok(capturedMailOpts && typeof capturedMailOpts.onUpdateAvailable === 'function');
    // Insecure http: frame.origin, credentialed https://user:pass@ frame.origin, and missing frame.origin must all no-op!
    capturedMailOpts.onUpdateAvailable({ origin: 'https://evil.example', build: 'x' }, { event: 'node_update_available', origin: 'http://insecure.example' });
    capturedMailOpts.onUpdateAvailable({ origin: 'https://evil.example', build: 'x' }, { event: 'node_update_available', origin: 'https://user:pass@central.example' });
    capturedMailOpts.onUpdateAvailable({ origin: 'https://evil.example', build: 'x' }, { event: 'node_update_available', origin: null });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(checkNowCalls.length, 0, 'non-https, credentialed, or missing frame.origin must safely no-op');
    assert.equal(capturedOnUpdate, null);
  } finally {
    await app2.stop();
  }
});

test('app.cjs prioritizes paired servers.list()[0].origin over Central credential frame.origin when originUrl is empty', async (t) => {
  const base = tmpDir(t, 'nlc-app-paired-list-');
  const stateRoot = path.join(base, 'state');
  const plugs = path.join(base, 'plugs');
  const cfg = path.join(base, 'cfg');
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(plugs, { recursive: true });
  fs.writeFileSync(
    path.join(plugs, 'fake-plug.cjs'),
    'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:()=>[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]}};',
  );
  const credDir = path.join(cfg, 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'nlc-central-installation.json'), JSON.stringify(makeCred('https://central.example')));

  const checkNowCalls = [];
  let capturedMailOpts = null;
  const app = createNodeApp({
    stateRoot,
    homeDir: base,
    nodeDir: base,
    origin: '',
    env: {},
    installRaeaImpl: null,
    installSkydiveImpl: null,
    registerOpenskyMcpImpl: null,
    askRetryMs: 60000,
    fetchImpl: async () => okTextResponse('', 503),
    openskyIdlePollMs: 10,
    skydiveOptions: { visiting: async () => false },
    createSelfUpdaterImpl: (opts) => ({
      installedBuild: () => '',
      handleNotice: async () => ({ status: 'started' }),
      checkNow: async (data) => { checkNowCalls.push({ origin: opts.origin, data }); return { status: 'started' }; },
    }),
    centralOptions: {
      disableWatchdog: true,
      plugsDirs: [plugs],
      plugNames: ['fake'],
      createMail: (opts) => {
        capturedMailOpts = opts;
        return { async start() {}, async stop() {} };
      },
    },
  });

  // Adopt a paired server into servers.list() without setting originUrl.
  app.servers.adopt('https://server-one.example', {
    connection: { status: () => 'connected', start() {}, stop() {}, publishState() {} },
    grants: app.grants,
    dispatcher: app.dispatcher,
  });

  await app.start();
  try {
    await new Promise((r) => setImmediate(r));
    assert.ok(capturedMailOpts && typeof capturedMailOpts.onUpdateAvailable === 'function');
    capturedMailOpts.onUpdateAvailable({ build: 'p2', origin: 'https://evil.example' }, { event: 'node_update_available', origin: 'https://central.example' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(checkNowCalls.length, 1);
    assert.equal(checkNowCalls[0].origin, 'https://server-one.example');
  } finally {
    await app.stop();
  }
});

test('app.cjs serializes concurrent /node-ws onUpdateNotice and Central SSE onUpdateAvailable so they never race two updates', async (t) => {
  const base = tmpDir(t, 'nlc-app-serial-');
  const stateRoot = path.join(base, 'state');
  const plugs = path.join(base, 'plugs');
  const cfg = path.join(base, 'cfg');
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(plugs, { recursive: true });
  fs.writeFileSync(
    path.join(plugs, 'fake-plug.cjs'),
    'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:()=>[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]}};',
  );
  const credDir = path.join(cfg, 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'nlc-central-installation.json'), JSON.stringify(makeCred('https://central.example')));

  // Seed a plaintext-protected paired token so buildConnection opens /node-ws immediately via fake WebSocketImpl.
  const identityProtector = {
    protect: async (buf) => buf,
    unprotect: async (buf) => buf,
  };
  fs.writeFileSync(
    path.join(stateRoot, 'node-token.bin'),
    Buffer.from(JSON.stringify({ machineId: 'm1', token: 'tok-node-1' }), 'utf8'),
  );

  let fakeSocket = null;
  class FakeWebSocket {
    constructor() {
      this.readyState = 1;
      this.listeners = new Map();
      fakeSocket = this;
      setImmediate(() => this.emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    emit(type, evt) {
      if (typeof this['on' + type] === 'function') this['on' + type](evt);
      for (const fn of this.listeners.get(type) || []) fn(evt);
    }
    send() {}
    close() { this.readyState = 3; }
  }

  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let inFlightCalls = 0;
  let maxConcurrent = 0;
  let updaterCount = 0;
  const calls = [];
  let capturedMailOpts = null;

  const app = createNodeApp({
    stateRoot,
    homeDir: base,
    nodeDir: base,
    origin: 'https://paired.example/',
    env: {},
    protector: identityProtector,
    WebSocketImpl: FakeWebSocket,
    installRaeaImpl: null,
    installSkydiveImpl: null,
    registerOpenskyMcpImpl: null,
    askRetryMs: 60000,
    fetchImpl: async () => okTextResponse('', 503),
    openskyIdlePollMs: 10,
    skydiveOptions: { visiting: async () => false },
    createSelfUpdaterImpl: () => {
      updaterCount += 1;
      return {
        installedBuild: () => '',
        handleNotice: async (notice) => {
          calls.push({ via: 'ws', notice });
          inFlightCalls += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlightCalls);
          await firstGate;
          inFlightCalls -= 1;
          return { status: 'started' };
        },
        checkNow: async (data) => {
          calls.push({ via: 'sse', data });
          inFlightCalls += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlightCalls);
          await firstGate;
          inFlightCalls -= 1;
          return { status: 'started' };
        },
      };
    },
    centralOptions: {
      disableWatchdog: true,
      plugsDirs: [plugs],
      plugNames: ['fake'],
      createMail: (opts) => {
        capturedMailOpts = opts;
        return { async start() {}, async stop() {} };
      },
    },
  });

  await app.start();
  try {
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(fakeSocket, 'expected fake /node-ws socket to open');
    assert.ok(capturedMailOpts && typeof capturedMailOpts.onUpdateAvailable === 'function');

    // Trigger /node-ws node-update-notice first, then Central SSE node_update_available concurrently.
    fakeSocket.emit('message', { data: JSON.stringify({ type: 'node-update-notice', notice: { payload: 'win-x64.zip', sha256: SHA_A } }) });
    capturedMailOpts.onUpdateAvailable({ build: 'b2' }, { event: 'node_update_available', origin: 'https://central.example' });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(maxConcurrent, 1, 'concurrent /node-ws and Central SSE update triggers must never race');
    assert.equal(calls.length, 1, 'second concurrent update trigger must be suppressed while first is in flight');
    assert.equal(calls[0].via, 'ws');
    assert.equal(updaterCount, 1, 'same normalized origin reuses one shared updater instance');

    // Release first update, then verify a subsequent SSE push runs cleanly.
    releaseFirst();
    await new Promise((r) => setTimeout(r, 30));
    capturedMailOpts.onUpdateAvailable({ build: 'b3' }, { event: 'node_update_available', origin: 'https://central.example' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].via, 'sse');
  } finally {
    await app.stop();
  }
});

// ---------------------------------------------------------------------------
// 6. Central release-channel verification & download-base isolation (Ed25519)
// ---------------------------------------------------------------------------

function makeEd25519Pair() {
  const pair = crypto.generateKeyPairSync('ed25519');
  return {
    privateKey: pair.privateKey,
    publicKeyB64: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  };
}

function signChecksumLine(privateKey, sha256, fileName) {
  const text = `${sha256}  ${fileName}\n`;
  const sig = crypto.sign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64');
  return { text, sig };
}

test('app.cjs + self-update verifies against Central /downloads/nlc-node/current/ when paired server is stale, sets NLC_NODE_DOWNLOAD_BASE, and preserves origin.txt', async (t) => {
  const { privateKey, publicKeyB64 } = makeEd25519Pair();
  const OLD_SHA = '1'.repeat(64);
  const NEW_SHA = '2'.repeat(64);
  const oldRelease = signChecksumLine(privateKey, OLD_SHA, 'payload-win-x64.zip');
  const newRelease = signChecksumLine(privateKey, NEW_SHA, 'payload-win-x64.zip');

  const base = tmpDir(t, 'nlc-central-stale-paired-');
  const stateRoot = path.join(base, 'state');
  const nodeDir = path.join(base, 'node');
  const plugs = path.join(base, 'plugs');
  const cfg = path.join(base, 'cfg');
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(path.join(nodeDir, 'node-install'), { recursive: true });
  fs.mkdirSync(plugs, { recursive: true });
  fs.writeFileSync(path.join(stateRoot, 'origin.txt'), 'https://paired.example\n', 'utf8');
  fs.writeFileSync(path.join(stateRoot, BUILD_FILE), `${OLD_SHA}\n`, 'utf8');
  fs.writeFileSync(
    path.join(nodeDir, 'node-install', 'install.ps1'),
    "# NLC Node bundled installer\n$Origin = '__NLC_ORIGIN__'\n",
    'utf8',
  );
  fs.writeFileSync(
    path.join(plugs, 'fake-plug.cjs'),
    'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:()=>[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]}};',
  );
  const credDir = path.join(cfg, 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'nlc-central-installation.json'), JSON.stringify(makeCred('https://central.example')));

  const fetches = [];
  const launches = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    fetches.push(u);
    if (u.startsWith('https://evil.example')) {
      assert.fail(`untrusted eventData.origin must never be fetched: ${u}`);
    }
    if (u === 'https://central.example/downloads/nlc-node/current/payload-win-x64.zip.sha256.sig') {
      return okTextResponse(newRelease.sig);
    }
    if (u === 'https://central.example/downloads/nlc-node/current/payload-win-x64.zip.sha256') {
      return okTextResponse(newRelease.text);
    }
    if (u === 'https://paired.example/downloads/nlc-node/payload/win-x64.zip.sha256.sig') {
      return okTextResponse(oldRelease.sig);
    }
    if (u === 'https://paired.example/downloads/nlc-node/payload/win-x64.zip.sha256') {
      return okTextResponse(oldRelease.text);
    }
    return okTextResponse('', 404);
  };

  let capturedMailOpts = null;
  const app = createNodeApp({
    stateRoot,
    homeDir: base,
    nodeDir,
    platform: 'win32',
    reportedOs: 'win32',
    env: {},
    installRaeaImpl: null,
    installSkydiveImpl: null,
    registerOpenskyMcpImpl: null,
    askRetryMs: 60000,
    fetchImpl,
    openskyIdlePollMs: 10,
    skydiveOptions: { visiting: async () => false },
    createSelfUpdaterImpl: (opts) => createSelfUpdater({
      ...opts,
      arch: 'x64',
      updatePublicKey: publicKeyB64,
      launch: async (details) => {
        launches.push(details);
        await launchInstaller({
          ...details,
          execFileImpl: (_file, _args, _opts, cb) => cb(null),
        });
      },
    }),
    centralOptions: {
      disableWatchdog: true,
      plugsDirs: [plugs],
      plugNames: ['fake'],
      createMail: (opts) => {
        capturedMailOpts = opts;
        return { async start() {}, async stop() {} };
      },
    },
  });

  await app.start();
  try {
    await new Promise((r) => setImmediate(r));
    assert.ok(capturedMailOpts && typeof capturedMailOpts.onUpdateAvailable === 'function');

    capturedMailOpts.onUpdateAvailable(
      {
        type: 'node_update_available',
        origin: 'https://evil.example',
        sha256: { 'payload-win-x64.zip': NEW_SHA },
      },
      { event: 'node_update_available', origin: 'https://central.example' },
    );
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(launches.length, 1, 'update should verify against Central and launch cleanly');
    assert.equal(launches[0].sha256, NEW_SHA);
    assert.equal(launches[0].downloadBase, 'https://central.example/downloads/nlc-node/current');
    assert.equal(fetches.some((u) => u.startsWith('https://evil.example')), false, 'must never fetch eventData.origin');
    assert.equal(
      fetches.includes('https://central.example/downloads/nlc-node/current/payload-win-x64.zip.sha256.sig'),
      true,
      'must verify signature against Central canonical release path first',
    );

    const writtenScript = fs.readFileSync(launches[0].scriptPath, 'utf8');
    assert.match(writtenScript, /\$Origin = 'https:\/\/paired\.example'/, 'bundled installer must retain paired origin for pairing');
    assert.doesNotMatch(writtenScript, /https:\/\/central\.example/, 'bundled installer __NLC_ORIGIN__ must not be overwritten with Central origin');

    const runnerScript = fs.readFileSync(launches[0].runnerPath, 'utf8');
    assert.match(
      runnerScript,
      /\$env:NLC_NODE_DOWNLOAD_BASE = 'https:\/\/central\.example\/downloads\/nlc-node\/current'/,
      'Windows runner must pass Central download base via NLC_NODE_DOWNLOAD_BASE',
    );
    assert.match(
      runnerScript,
      new RegExp(`\\$env:NLC_NODE_EXPECT_SHA = '${NEW_SHA}'`),
      'Windows runner must enforce NLC_NODE_EXPECT_SHA',
    );

    assert.equal(fs.readFileSync(path.join(stateRoot, 'origin.txt'), 'utf8').trim(), 'https://paired.example', 'origin.txt must remain untouched');
    const attempt = JSON.parse(fs.readFileSync(path.join(stateRoot, ATTEMPT_FILE), 'utf8'));
    assert.equal(attempt.stage, 'launched');
    assert.equal(attempt.error, undefined);
  } finally {
    await app.stop();
  }
});

test('self-update.checkNow verifies inline eventData.signatures, selects matching downloadBase, and fails closed immediately on forged inline signature', async (t) => {
  const good = makeEd25519Pair();
  const attacker = makeEd25519Pair();
  const OLD_SHA = '3'.repeat(64);
  const NEW_SHA = '4'.repeat(64);
  const validCentral = signChecksumLine(good.privateKey, NEW_SHA, 'payload-win-x64.zip');
  const stalePaired = signChecksumLine(good.privateKey, OLD_SHA, 'payload-win-x64.zip');
  const forged = signChecksumLine(attacker.privateKey, NEW_SHA, 'payload-win-x64.zip');

  const nodeDir = tmpDir(t, 'nlc-inline-sig-node-');
  fs.mkdirSync(path.join(nodeDir, 'node-install'), { recursive: true });
  fs.writeFileSync(path.join(nodeDir, 'node-install', 'install.ps1'), "# NLC Node\n$Origin = '__NLC_ORIGIN__'\n", 'utf8');

  // 1) Forged inline signature -> immediate fail-closed invalid_signature with 0 network fetches.
  {
    const fetches = [];
    const launches = [];
    const stateRoot = tmpDir(t, 'nlc-inline-forged-');
    const updater = createSelfUpdater({
      stateRoot,
      origin: 'https://paired.example',
      platform: 'win32',
      arch: 'x64',
      nodeDir,
      updatePublicKey: good.publicKeyB64,
      fetchImpl: async (url) => { fetches.push(String(url)); return okTextResponse('', 404); },
      launch: async (d) => { launches.push(d); },
    });
    const res = await updater.checkNow(
      {
        sha256: { 'payload-win-x64.zip': NEW_SHA },
        signatures: { 'payload-win-x64.zip': forged.sig },
      },
      { centralOrigin: 'https://central.example' },
    );
    assert.deepEqual(res, { status: 'untrusted', reason: 'invalid_signature' });
    assert.equal(fetches.length, 0, 'forged inline signature must fail closed before any network fetch');
    assert.equal(launches.length, 0);
    const attempt = JSON.parse(fs.readFileSync(path.join(stateRoot, ATTEMPT_FILE), 'utf8'));
    assert.equal(attempt.failureKind, 'install');
    assert.equal(attempt.error, 'invalid_signature');
  }

  // 2) Valid inline signature + Central serves NEW_SHA -> downloads from Central /current without needing .sha256.sig fetch.
  {
    const fetches = [];
    const launches = [];
    const stateRoot = tmpDir(t, 'nlc-inline-central-');
    const updater = createSelfUpdater({
      stateRoot,
      origin: 'https://paired.example',
      platform: 'win32',
      arch: 'x64',
      nodeDir,
      updatePublicKey: good.publicKeyB64,
      fetchImpl: async (url) => {
        const u = String(url);
        fetches.push(u);
        if (u === 'https://central.example/downloads/nlc-node/current/payload-win-x64.zip.sha256') {
          return okTextResponse(validCentral.text);
        }
        if (u === 'https://paired.example/downloads/nlc-node/payload/win-x64.zip.sha256') {
          return okTextResponse(stalePaired.text);
        }
        return okTextResponse('', 404);
      },
      launch: async (d) => { launches.push(d); },
    });
    const res = await updater.checkNow(
      {
        sha256: { 'payload-win-x64.zip': NEW_SHA },
        signatures: { 'payload-win-x64.zip': validCentral.sig },
        origin: 'https://evil.example',
      },
      { centralOrigin: 'https://central.example' },
    );
    assert.deepEqual(res, { status: 'started', sha256: NEW_SHA });
    assert.equal(launches.length, 1);
    assert.equal(launches[0].downloadBase, 'https://central.example/downloads/nlc-node/current');
    assert.deepEqual(fetches, ['https://central.example/downloads/nlc-node/current/payload-win-x64.zip.sha256']);
  }

  // 3) Valid inline signature + Central 404s + paired serves NEW_SHA -> falls back to paired downloadBase ('').
  {
    const launches = [];
    const stateRoot = tmpDir(t, 'nlc-inline-paired-');
    const updater = createSelfUpdater({
      stateRoot,
      origin: 'https://paired.example',
      platform: 'win32',
      arch: 'x64',
      nodeDir,
      updatePublicKey: good.publicKeyB64,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u === 'https://paired.example/downloads/nlc-node/payload/win-x64.zip.sha256') {
          return okTextResponse(validCentral.text);
        }
        return okTextResponse('', 404);
      },
      launch: async (d) => { launches.push(d); },
    });
    const res = await updater.checkNow(
      {
        sha256: { 'win-x64.zip': NEW_SHA },
        signatures: { 'win-x64.zip': validCentral.sig },
      },
      { centralOrigin: 'https://central.example' },
    );
    assert.deepEqual(res, { status: 'started', sha256: NEW_SHA });
    assert.equal(launches.length, 1);
    assert.equal(launches[0].downloadBase || '', '');
  }

  // 4) Valid inline signature + neither Central nor paired serves NEW_SHA -> origin_stale_build (failureKind: download).
  {
    const launches = [];
    const stateRoot = tmpDir(t, 'nlc-inline-stale-');
    const updater = createSelfUpdater({
      stateRoot,
      origin: 'https://paired.example',
      platform: 'win32',
      arch: 'x64',
      nodeDir,
      updatePublicKey: good.publicKeyB64,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('.sha256')) return okTextResponse(stalePaired.text);
        return okTextResponse('', 404);
      },
      launch: async (d) => { launches.push(d); },
    });
    const res = await updater.checkNow(
      {
        sha256: { 'payload-win-x64.zip': NEW_SHA },
        signatures: { 'payload-win-x64.zip': validCentral.sig },
      },
      { centralOrigin: 'https://central.example' },
    );
    assert.equal(res.reason, 'origin_stale_build');
    assert.equal(launches.length, 0);
    const attempt = JSON.parse(fs.readFileSync(path.join(stateRoot, ATTEMPT_FILE), 'utf8'));
    assert.equal(attempt.failureKind, 'download');
    assert.equal(attempt.error, 'origin_stale_build');
  }
});
