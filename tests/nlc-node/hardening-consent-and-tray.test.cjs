'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const { readSkydiveConfig, DEFAULTS } = require('../../lib/nlc-node/skydive-config.cjs');
const { createConnection, createTokenStore, normalizeGrantedScopes } = require('../../lib/nlc-node/connection.cjs');
const { createNodeApp } = require('../../lib/nlc-node/app.cjs');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
const { createDeadLoopWatchdog, resolveRuntimeCredential } = require('../../lib/nlc-node/dead-loop-watchdog.cjs');
const { createSelfUpdater, verifyUpdateSignature } = require('../../lib/nlc-node/self-update.cjs');
const { cleanupWiredHooks } = require('../../lib/nlc-node/uninstall-cleanup.cjs');
const { invocationShouldExit } = require('../../lib/nlc-node/runtime.cjs');
const { renderBundle } = require('../../scripts/nlc-node/bundle-core.cjs');
const { signDirectory, verifyDirectory, renderChecksumsMarkdown } = require('../../scripts/nlc-node/sign-checksums.cjs');

const noopProtector = {
  protect: async (buf) => buf,
  unprotect: async (buf) => buf,
};

function tmpDir(t, prefix = 'nlc-hardening-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.readyState = 0;
    FakeWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; if (this.onclose) this.onclose(); }
  open() { this.readyState = 1; if (this.onopen) this.onopen(); }
  receive(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }); }
}
FakeWebSocket.instances = [];

test('1. Bounded dynamic tray height: no hardcoded 372px lock, empty-state overflow guard, intrinsic height bridge on Windows & macOS', () => {
  const css = fs.readFileSync(path.join(ROOT, 'lib/nlc-node/ui/window.css'), 'utf8');
  assert.match(css, /\.list:has\(\s*>\s*\.empty\s*\)\s*\{\s*overflow-y:\s*hidden;/, 'window.css must hide scrollbar on empty .list');

  const appJs = fs.readFileSync(path.join(ROOT, 'lib/nlc-node/ui/app.js'), 'utf8');
  assert.match(appJs, /TRAY_MIN_HEIGHT\s*=\s*260/, 'app.js defines min tray height');
  assert.match(appJs, /TRAY_MAX_HEIGHT\s*=\s*620/, 'app.js defines max tray height');
  assert.match(appJs, /toLauncher\('height:' \+ next\)/, 'app.js reports dynamic height to native launcher');
  assert.match(appJs, /addEventListener\('toggle'/, 'app.js re-measures on <details> toggle');

  const cpp = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/windows/launcher.cpp'), 'utf8');
  assert.doesNotMatch(cpp, /MulDiv\(372\b/, 'launcher.cpp must not hardcode 372px flyout height');
  assert.match(cpp, /FLYOUT_MIN_HEIGHT_CSS\s*=\s*260/, 'launcher.cpp defines bounded min height');
  assert.match(cpp, /FLYOUT_MAX_HEIGHT_CSS\s*=\s*620/, 'launcher.cpp defines bounded max height');
  assert.match(cpp, /wcsncmp\(message,\s*L"height:",\s*7\)\s*==\s*0/, 'launcher.cpp handles height: WebMessage');
  assert.match(cpp, /positionNodeWindow\(/, 'launcher.cpp repositions and anchors flyout dynamically');

  const swift = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/macos/Launcher.swift'), 'utf8');
  assert.doesNotMatch(swift, /height:\s*372\b/, 'Launcher.swift must not hardcode 372px popover height');
  assert.match(swift, /flyoutMinHeight:\s*CGFloat\s*=\s*260/, 'Launcher.swift defines bounded min height');
  assert.match(swift, /flyoutMaxHeight:\s*CGFloat\s*=\s*620/, 'Launcher.swift defines bounded max height');
  assert.match(swift, /text\.hasPrefix\("height:"\)/, 'Launcher.swift handles height: message');

  const proofPs1 = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/windows/window-proof.ps1'), 'utf8');
  assert.doesNotMatch(proofPs1, /-ne\s+372\b/, 'window-proof.ps1 must assert bounded dynamic height, not hardcoded 372');
});

test('2a. OpenSky defaults to OFF and fresh app boot neither starts sidecar nor registers MCP', async (t) => {
  const stateRoot = tmpDir(t, 'nlc-opensky-off-');
  const cfg = readSkydiveConfig(stateRoot);
  assert.equal(DEFAULTS.enabled, false);
  assert.equal(cfg.enabled, false);

  const binDir = path.join(stateRoot, 'skydive', 'current');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'OpenSky.exe'), 'stub');
  fs.writeFileSync(path.join(stateRoot, 'opensky-entitlement.json'), JSON.stringify({ entitled: true, expiresAt: '2099-01-01T00:00:00Z' }));

  const homeDir = tmpDir(t, 'nlc-opensky-off-home-');
  let spawns = 0;
  let mcpRegs = 0;
  const app = createNodeApp({
    stateRoot,
    homeDir,
    env: {},
    platform: 'win32',
    protector: noopProtector,
    installRaeaImpl: null,
    installSkydiveImpl: null,
    registerOpenskyMcpImpl: () => { mcpRegs += 1; return { ok: true, results: [] }; },
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    skydiveOptions: {
      spawnImpl: () => {
        spawns += 1;
        const c = new EventEmitter();
        c.pid = 12345;
        c.stdout = new EventEmitter();
        c.stderr = new EventEmitter();
        c.kill = () => {};
        return c;
      },
    },
  });
  t.after(() => app.stop().catch(() => {}));
  await app.start();
  assert.equal(spawns, 0, 'fresh boot with OpenSky OFF must not spawn sidecar');
  assert.equal(mcpRegs, 0, 'fresh boot with OpenSky OFF must not auto-register MCP');
});

test('2b. Pairing consent scopes fail closed, honor { wireHooks, opensky }, preserve across token refresh, and allow 1-click tray toggle', async (t) => {
  assert.deepEqual(normalizeGrantedScopes(undefined), { wireHooks: false, opensky: false });
  assert.deepEqual(normalizeGrantedScopes({ wireHooks: 'yes', opensky: 1 }), { wireHooks: false, opensky: false });
  assert.deepEqual(normalizeGrantedScopes({ wireHooks: true, opensky: false }), { wireHooks: true, opensky: false });
  assert.deepEqual(normalizeGrantedScopes({ wireHooks: true, opensky: true }), { wireHooks: true, opensky: true });

  // Case 1: Allow with wireHooks=false, opensky=false -> connectToCentral NOT called, OpenSky stays OFF
  {
    FakeWebSocket.instances = [];
    const stateRoot = tmpDir(t, 'nlc-scopes-off-');
    let centralConnectCalls = 0;
    const fetchImpl = async (url) => {
      if (url.endsWith('/api/node/pair/request')) {
        return { ok: true, status: 200, json: async () => ({ requestId: 'req-1', secret: 'sec-1' }) };
      }
      if (url.endsWith('/api/node/pair/request/status')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            state: 'allowed',
            machineId: 'm-1',
            token: 'tok-1',
            expiresAt: new Date(Date.now() + 7 * 86400e3).toISOString(),
            grantedScopes: { wireHooks: false, opensky: false },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const homeDir = tmpDir(t, 'nlc-scopes-off-home-');
    const app = createNodeApp({
      stateRoot,
      homeDir,
      env: {},
      origin: 'https://nlc.example.test',
      platform: 'win32',
      protector: noopProtector,
      fetchImpl,
      WebSocketImpl: FakeWebSocket,
      askRetryMs: 50,
      installRaeaImpl: null,
      installSkydiveImpl: null,
      registerOpenskyMcpImpl: null,
      centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
      centralConnectOptions: {
        plugs: [{ name: 'test', desktop: { places: () => [stateRoot], configRoot: () => stateRoot, installerArgs: () => [] } }],
        fetchImpl: async () => { centralConnectCalls += 1; return { ok: false, status: 500 }; },
      },
    });
    t.after(() => app.stop().catch(() => {}));
    await app.start();
    // Wait for pollAsk -> WebSocket connect
    for (let i = 0; i < 40 && FakeWebSocket.instances.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(FakeWebSocket.instances.length >= 1, 'WebSocket should open after Allow');
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    ws.open();
    ws.receive({ type: 'node-auth-challenge' });
    ws.receive({ type: 'node-auth-ok' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(centralConnectCalls, 0, 'connectToCentral must NOT run when wireHooks=false');
    assert.equal(readSkydiveConfig(stateRoot).enabled, false, 'OpenSky must stay OFF when opensky=false');
  }

  // Case 2: Allow with wireHooks=true, opensky=true -> enables OpenSky on fresh pair; token refresh preserves scopes
  {
    FakeWebSocket.instances = [];
    const stateRoot = tmpDir(t, 'nlc-scopes-on-');
    const store = createTokenStore({ stateRoot, protector: noopProtector });
    const connectedSessions = [];
    let refreshed = false;
    const fetchImpl = async (url) => {
      if (url.endsWith('/api/node/pair/exchange')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            machineId: 'm-2',
            token: 'tok-2',
            expiresAt: new Date(Date.now() + 1000).toISOString(),
            grantedScopes: { wireHooks: true, opensky: true },
          }),
        };
      }
      if (url.endsWith('/api/node/refresh')) {
        refreshed = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            token: 'tok-2-rotated',
            expiresAt: new Date(Date.now() + 7 * 86400e3).toISOString(),
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const conn = createConnection({
      origin: 'https://nlc.example.test',
      tokenStore: store,
      dispatcher: { handle: async () => ({ ok: true }) },
      fetchImpl,
      WebSocketImpl: FakeWebSocket,
      onConnected: (session) => connectedSessions.push(session),
    });
    t.after(() => conn.stop().catch(() => {}));
    const res = await conn.pair('ABC123');
    assert.deepEqual(res.grantedScopes, { wireHooks: true, opensky: true });
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    ws.open();
    ws.receive({ type: 'node-auth-challenge' });
    ws.receive({ type: 'node-auth-ok' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(connectedSessions.length, 1);
    assert.equal(connectedSessions[0].freshPair, true);
    assert.deepEqual(connectedSessions[0].grantedScopes, { wireHooks: true, opensky: true });
    assert.equal(refreshed, true, 'near-expiry token should refresh');
    const saved = await store.load();
    assert.equal(saved.token, 'tok-2-rotated');
    assert.deepEqual(saved.grantedScopes, { wireHooks: true, opensky: true }, 'token rotation must preserve grantedScopes');
  }
});

test('3. Free Ed25519 auto-update verification & automated fresh checksums fail closed on missing/bad signatures', async (t) => {
  const keyPair = crypto.generateKeyPairSync('ed25519');
  const otherPair = crypto.generateKeyPairSync('ed25519');
  const privB64 = keyPair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const pubB64 = keyPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const otherPubB64 = otherPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

  // Sign a temp release directory with sign-checksums.cjs
  const relDir = tmpDir(t, 'nlc-rel-sig-');
  const sha = 'a'.repeat(64);
  const shaContent = `${sha}  payload-win-x64.zip\n`;
  fs.writeFileSync(path.join(relDir, 'payload-win-x64.zip.sha256'), shaContent, 'utf8');
  const signed = signDirectory({ dir: relDir, privateKeyB64: privB64 });
  assert.equal(signed.publicKeyB64, pubB64);
  assert.equal(verifyDirectory({ dir: relDir, publicKeyB64: pubB64 }).ok, true);
  assert.throws(() => verifyDirectory({ dir: relDir, publicKeyB64: otherPubB64 }), /Invalid Ed25519 signature/);

  const validSig = fs.readFileSync(path.join(relDir, 'payload-win-x64.zip.sha256.sig'), 'utf8').trim();
  assert.equal(verifyUpdateSignature({ publicKeyB64: pubB64, payload: 'win-x64.zip', sha256: sha, signature: validSig }), true);
  assert.equal(verifyUpdateSignature({ publicKeyB64: otherPubB64, payload: 'win-x64.zip', sha256: sha, signature: validSig }), false);

  const md = renderChecksumsMarkdown({
    entries: [{ targetFile: 'payload-win-x64.zip', sha256: sha }],
    buildId: 'test123456',
    date: '2026-12-29',
    repoRoot: ROOT,
    publicKeyB64: pubB64,
  });
  assert.match(md, /payload-win-x64\.zip/);
  assert.match(md, /Ed25519/);

  // Bundled installer so only payload signature is needed
  const nodeDir = tmpDir(t, 'nlc-node-dir-');
  fs.mkdirSync(path.join(nodeDir, 'node-install'), { recursive: true });
  fs.writeFileSync(path.join(nodeDir, 'node-install', 'install.ps1'), '# NLC Node installer\nWrite-Host "__NLC_ORIGIN__"\n', 'utf8');

  // Missing signature -> refused (untrusted)
  let launches = 0;
  const uMissing = createSelfUpdater({
    stateRoot: tmpDir(t, 'nlc-upd-miss-'),
    origin: 'https://updates.example.test',
    platform: 'win32',
    arch: 'x64',
    nodeDir,
    updatePublicKey: pubB64,
    fetchImpl: async () => ({ ok: false, status: 404, text: async () => '' }),
    launch: async () => { launches += 1; },
  });
  const resMiss = await uMissing.handleNotice({ payload: 'win-x64.zip', sha256: sha });
  assert.equal(resMiss.status, 'untrusted');
  assert.equal(launches, 0);

  // Wrong-key signature -> refused (untrusted)
  const uWrong = createSelfUpdater({
    stateRoot: tmpDir(t, 'nlc-upd-wrong-'),
    origin: 'https://updates.example.test',
    platform: 'win32',
    arch: 'x64',
    nodeDir,
    updatePublicKey: otherPubB64,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => validSig }),
    launch: async () => { launches += 1; },
  });
  const resWrong = await uWrong.handleNotice({ payload: 'win-x64.zip', sha256: sha, signature: validSig });
  assert.equal(resWrong.status, 'untrusted');
  assert.equal(launches, 0);

  // Valid Ed25519 signature -> accepted and launched
  const uValid = createSelfUpdater({
    stateRoot: tmpDir(t, 'nlc-upd-ok-'),
    origin: 'https://updates.example.test',
    platform: 'win32',
    arch: 'x64',
    nodeDir,
    updatePublicKey: pubB64,
    fetchImpl: async (url) => {
      if (url.endsWith('.sha256.sig')) return { ok: true, status: 200, text: async () => validSig };
      if (url.endsWith('.sha256')) return { ok: true, status: 200, text: async () => shaContent };
      return { ok: false, status: 404, text: async () => '' };
    },
    launch: async () => { launches += 1; },
  });
  const resOk = await uValid.handleNotice({ payload: 'win-x64.zip', sha256: sha });
  assert.equal(resOk.status, 'started');
  assert.equal(launches, 1);
});

test('4. Real Pause kill-switch stops background watchdog immediately and resumes on unpause', async (t) => {
  const stateRoot = tmpDir(t, 'nlc-pause-wd-');
  const homeDir = tmpDir(t, 'nlc-pause-home-');
  let inspectCalls = 0;
  let paused = false;
  const connector = createCentralConnector({
    homeDir,
    env: {},
    stateRoot,
    disableMail: true,
    readMailCredentials: () => [],
    plugsDirs: [],
    isPaused: () => paused,
    watchdogOptions: {
      intervalMs: 60_000,
      requireConnectedRuntime: false,
      plugs: [{
        name: 'mock',
        desktop: {
          inspectSessions: async () => { inspectCalls += 1; return []; },
        },
      }],
    },
  });
  const inst = connector.descriptor.create();
  t.after(() => inst.stop().catch(() => {}));
  await inst.start();

  assert.equal(connector.service.getWatchdogStatus().running, true);
  assert.equal(connector.service.getWatchdogStatus().paused, false);
  await connector.service.runWatchdogTick();
  assert.equal(inspectCalls, 1);

  // Pause -> immediately stops watchdog and skips ticks
  paused = true;
  connector.service.setPaused(true);
  assert.equal(connector.service.getWatchdogStatus().running, false);
  assert.equal(connector.service.getWatchdogStatus().paused, true);
  const pausedTick = await connector.service.runWatchdogTick();
  assert.equal(pausedTick.paused, true);
  assert.equal(pausedTick.skipped, true);
  assert.equal(inspectCalls, 1, 'paused watchdog must perform 0 inspections');

  // Resume -> restarts watchdog
  paused = false;
  connector.service.setPaused(false);
  assert.equal(connector.service.getWatchdogStatus().running, true);
  assert.equal(connector.service.getWatchdogStatus().paused, false);
  await connector.service.runWatchdogTick();
  assert.equal(inspectCalls, 2);

  // Starting while already paused must NOT start timer
  const stateRoot2 = tmpDir(t, 'nlc-pause-boot-');
  const connector2 = createCentralConnector({
    homeDir,
    env: {},
    stateRoot: stateRoot2,
    disableMail: true,
    readMailCredentials: () => [],
    plugsDirs: [],
    isPaused: () => true,
    watchdogOptions: { intervalMs: 60_000, plugs: [] },
  });
  const inst2 = connector2.descriptor.create();
  t.after(() => inst2.stop().catch(() => {}));
  await inst2.start();
  assert.equal(connector2.service.getWatchdogStatus().running, false, 'booting while paused must not start watchdog');
  assert.equal(connector2.service.getWatchdogStatus().paused, true);
});

test('5. Watchdog is strictly scoped to user-connected runtimes (never scans unconnected runtimes or borrows foreign credentials)', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-scope-home-');
  const stateRoot = tmpDir(t, 'nlc-wd-scope-state-');

  const connectedRoot = path.join(homeDir, '.alpha-rt');
  const credFile = path.join(connectedRoot, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json');
  fs.mkdirSync(path.dirname(credFile), { recursive: true });
  fs.writeFileSync(credFile, JSON.stringify({
    installationToken: 'tok-alpha',
    localPrincipalDigest: 'c'.repeat(64),
    runtimeExchangeUrl: 'https://central.example.test/runtime/event',
  }));

  let alphaCalls = 0;
  let betaCalls = 0;
  const plugs = [
    {
      name: 'alpha',
      desktop: {
        configRoot: () => connectedRoot,
        inspectSessions: async () => { alphaCalls += 1; return []; },
      },
    },
    {
      name: 'beta',
      desktop: {
        configRoot: () => path.join(homeDir, '.beta-rt'),
        inspectSessions: async () => { betaCalls += 1; return []; },
      },
    },
  ];

  // resolveRuntimeCredential must return alpha's cred for alpha and null for beta (no cross-runtime fallback)
  assert.ok(resolveRuntimeCredential('alpha', { plugs, homeDir, env: {} }));
  assert.equal(resolveRuntimeCredential('beta', { plugs, homeDir, env: {} }), null);

  const wd = createDeadLoopWatchdog({
    plugs,
    stateRoot,
    homeDir,
    env: {},
    requireConnectedRuntime: true,
    emitReconcile: false,
  });
  t.after(() => wd.stop().catch(() => {}));
  await wd.tick();
  assert.equal(alphaCalls, 1, 'connected runtime must be inspected');
  assert.equal(betaCalls, 0, 'unconnected runtime must NOT be inspected');
});

test('6. Full Uninstall cleanup removes wired agent hooks & OpenSky MCP idempotently, preserves user settings, and is wired in all uninstallers', (t) => {
  const homeDir = tmpDir(t, 'nlc-uninst-home-');
  const stateRoot = tmpDir(t, 'nlc-uninst-state-');
  const plugsDir = path.join(ROOT, 'packages', 'nlc-central-transport', 'plugs');

  // Seed Claude settings + .claude.json
  const claudeDir = path.join(homeDir, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const claudeSettings = path.join(claudeDir, 'settings.json');
  fs.writeFileSync(claudeSettings, JSON.stringify({
    theme: 'dark',
    hooks: {
      UserPromptSubmit: [
        { hooks: [{ type: 'command', command: 'node', args: ['-e', '/*nlc-node-central-client:v1*/{nodeReply}startRefresh(); // nlc-central-warm-launch:v1'] }] },
        { hooks: [{ type: 'command', command: 'echo', args: ['my-custom-hook'] }] },
      ],
    },
  }, null, 2));
  const claudeJson = path.join(homeDir, '.claude.json');
  fs.writeFileSync(claudeJson, JSON.stringify({
    mcpServers: {
      'nlc-opensky': { type: 'stdio', command: 'C:\\NLC Node Host.exe', args: ['--opensky-mcp'] },
      'user-mcp': { type: 'stdio', command: 'my-tool', args: [] },
    },
  }, null, 2));

  // Seed Codex hooks.json + warm launcher + config.toml
  const codexDir = path.join(homeDir, '.codex');
  fs.mkdirSync(path.join(codexDir, 'hooks'), { recursive: true });
  const codexHooks = path.join(codexDir, 'hooks.json');
  fs.writeFileSync(codexHooks, JSON.stringify({
    hooks: {
      Stop: [
        { hooks: [{ type: 'command', command: 'node', args: ['nlc-central-warm-launch.cjs'] }] },
        { hooks: [{ type: 'command', command: 'echo', args: ['keep-me'] }] },
      ],
    },
  }, null, 2));
  const warmFile = path.join(codexDir, 'hooks', 'nlc-central-warm-launch.cjs');
  fs.writeFileSync(warmFile, "'use strict';\n/*nlc-node-central-client:v1*/\n(function(){return;})();\nconsole.log('orig');\n");
  const codexToml = path.join(codexDir, 'config.toml');
  fs.writeFileSync(codexToml, "[mcp_servers.user_tool]\ncommand = 'keep'\n\n[mcp_servers.nlc-opensky]\ncommand = 'NLC Node Host.exe'\nargs = [\"--opensky-mcp\"]\n");

  // Seed Antigravity mcp_config.json
  const gemCfgDir = path.join(homeDir, '.gemini', 'config');
  fs.mkdirSync(gemCfgDir, { recursive: true });
  const gemMcp = path.join(gemCfgDir, 'mcp_config.json');
  fs.writeFileSync(gemMcp, JSON.stringify({
    mcpServers: {
      'nlc-opensky': { command: 'NLC Node Host.exe', args: ['--opensky-mcp'] },
      'keep-server': { command: 'custom', args: [] },
    },
  }, null, 2));

  const first = cleanupWiredHooks({ stateRoot, homeDir, env: {}, platform: 'linux', plugsDirs: [plugsDir] });
  assert.equal(first.ok, true);

  const claudeAfter = JSON.parse(fs.readFileSync(claudeSettings, 'utf8'));
  assert.equal(claudeAfter.theme, 'dark');
  assert.equal(claudeAfter.hooks.UserPromptSubmit.length, 1);
  assert.deepEqual(claudeAfter.hooks.UserPromptSubmit[0].hooks[0].args, ['my-custom-hook']);

  const claudeMcpAfter = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
  assert.equal(claudeMcpAfter.mcpServers['nlc-opensky'], undefined);
  assert.ok(claudeMcpAfter.mcpServers['user-mcp']);

  const codexHooksAfter = JSON.parse(fs.readFileSync(codexHooks, 'utf8'));
  assert.equal(codexHooksAfter.hooks.Stop.length, 1);
  assert.deepEqual(codexHooksAfter.hooks.Stop[0].hooks[0].args, ['keep-me']);
  assert.doesNotMatch(fs.readFileSync(warmFile, 'utf8'), /nlc-node-central-client:v1/);

  const codexTomlAfter = fs.readFileSync(codexToml, 'utf8');
  assert.doesNotMatch(codexTomlAfter, /nlc-opensky/);
  assert.match(codexTomlAfter, /user_tool/);

  const gemMcpAfter = JSON.parse(fs.readFileSync(gemMcp, 'utf8'));
  assert.equal(gemMcpAfter.mcpServers['nlc-opensky'], undefined);
  assert.ok(gemMcpAfter.mcpServers['keep-server']);

  // Second run must be idempotent
  const second = cleanupWiredHooks({ stateRoot, homeDir, env: {}, platform: 'linux', plugsDirs: [plugsDir] });
  assert.equal(second.ok, true);
  assert.equal(second.hooks.every((h) => (h.removed || 0) === 0), true);

  // Runtime CLI flag & uninstaller wiring
  assert.equal(invocationShouldExit(['--cleanup-hooks']), true);
  assert.equal(invocationShouldExit(['--uninstall-cleanup']), true);

  const nsi = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/windows/nlc-node.nsi'), 'utf8');
  assert.match(nsi, /--cleanup-hooks/);
  const ps1a = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/one-line/install.ps1'), 'utf8');
  const ps1b = fs.readFileSync(path.join(ROOT, 'ui/lib/node-install/install.ps1'), 'utf8');
  assert.equal(ps1a, ps1b, 'install.ps1 copies must stay byte-identical');
  assert.match(ps1a, /--cleanup-hooks/);
  assert.match(ps1a, /if \(\$AttachCentral -and -not \$NoCentralAttach\)/, 'install.ps1 must not silently wire Central hooks without opt-in');

  const sha1 = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/one-line/install.sh'), 'utf8');
  const sha2 = fs.readFileSync(path.join(ROOT, 'ui/lib/node-install/install.sh'), 'utf8');
  assert.equal(sha1, sha2, 'install.sh copies must stay byte-identical');
  assert.equal((sha1.match(/--cleanup-hooks/g) || []).length, 2, 'install.sh must call --cleanup-hooks in both macOS and Linux uninstall');

  // Zero runtime names in lib/nlc-node/uninstall-cleanup.cjs + bundle-core compiles cleanly
  const cleanupSrc = fs.readFileSync(path.join(ROOT, 'lib/nlc-node/uninstall-cleanup.cjs'), 'utf8');
  assert.doesNotMatch(cleanupSrc, /\b(claude|codex|antigravity|kimi|hermes|openclaw)\b/i);
  const pubKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const bundle = renderBundle({ updatePublicKey: pubKey });
  assert.ok(bundle.includes('uninstall-cleanup.cjs'));
});
