'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createNodeApp } = require('../../lib/nlc-node/app.cjs');
const { createLaunchController } = require('../../lib/nlc-node/launch-protocol.cjs');
const { skydiveDescriptor } = require('../../lib/nlc-node/modules/skydive.cjs');
const { writeSkydiveConfig } = require('../../lib/nlc-node/skydive-config.cjs');

const ROOT = path.resolve(__dirname, '../..');
const noopProtector = {
  protect: async (buf) => buf,
  unprotect: async (buf) => buf,
};

function makeFakeSidecarChild({ withStderr = true } = {}) {
  const child = new EventEmitter();
  child.pid = 42424;
  child.exitCode = null;
  child.killed = false;
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = withStderr ? Object.assign(new EventEmitter(), { setEncoding() {} }) : null;
  child.kill = () => {
    child.killed = true;
    child.exitCode = 0;
    process.nextTick(() => child.emit('exit', 0, null));
  };
  return child;
}

test('fresh createNodeApp boot with OpenSky pre-installed & enabled passes NLC_OPENSKY_NODE_URL and NLC_OPENSKY_NODE_TOKEN on the very first sidecar spawn', async (t) => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-opensky-boot-'));
  let app = null;
  t.after(async () => {
    if (app) await app.stop().catch(() => {});
    fs.rmSync(stateRoot, { recursive: true, force: true });
  });

  // Pre-install OpenSky binary and explicitly opt in so sharedSkydive.start() spawns immediately during host.start().
  const binDir = path.join(stateRoot, 'skydive', 'current');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'OpenSky.exe'), 'stub');
  writeSkydiveConfig(stateRoot, { enabled: true });
  fs.writeFileSync(path.join(stateRoot, 'skydive-config.json'), JSON.stringify({ enabled: true }));

  const homeDir = path.join(stateRoot, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const spawnedEnvs = [];
  app = createNodeApp({
    stateRoot,
    homeDir,
    env: {},
    platform: 'win32',
    protector: noopProtector,
    installRaeaImpl: async () => {},
    installSkydiveImpl: async () => {},
    registerOpenskyMcpImpl: async () => {},
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    skydiveOptions: {
      spawnImpl: (_bin, _args, opts) => {
        spawnedEnvs.push({ ...opts.env });
        return makeFakeSidecarChild();
      },
    },
  });

  await app.start();

  assert.equal(spawnedEnvs.length, 1, 'OpenSky sidecar must spawn once during app.start()');
  const ep = app.localEndpoint();
  const token = app.controller.localToken();
  assert.ok(ep && ep.port > 0, 'loopback endpoint must be active');
  assert.ok(token && token.length >= 32, 'local token must be present');
  assert.equal(
    spawnedEnvs[0].NLC_OPENSKY_NODE_URL,
    `http://${ep.host}:${ep.port}`,
    'first sidecar spawn must receive NLC_OPENSKY_NODE_URL',
  );
  assert.equal(
    spawnedEnvs[0].NLC_OPENSKY_NODE_TOKEN,
    token,
    'first sidecar spawn must receive NLC_OPENSKY_NODE_TOKEN',
  );
});

test('launch controller rollback closes pre-bound loopback server and does not leave endpoint.json when a module throws in host.start()', async (t) => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-boot-rollback-'));
  t.after(() => fs.rmSync(stateRoot, { recursive: true, force: true }));

  let observedEndpointDuringStart = null;
  let observedEndpointFileDuringStart = null;
  let controller = null;

  const probeModule = {
    manifest: { apiVersion: 'nlc-node.module/v1', id: 'probe-and-fail', version: '1.0.0', dependsOn: [] },
    create: () => ({
      async start() {
        observedEndpointDuringStart = controller.localEndpoint();
        observedEndpointFileDuringStart = fs.existsSync(path.join(stateRoot, 'endpoint.json'));
        throw new Error('simulated host start failure');
      },
      health: () => ({ ok: true }),
      stop: async () => {},
    }),
  };

  controller = createLaunchController({
    version: '1.0.0',
    stateRoot,
    modules: [probeModule],
  });

  await assert.rejects(() => controller.start(), /simulated host start failure/);

  assert.ok(
    observedEndpointDuringStart && observedEndpointDuringStart.port > 0,
    'loopback server must already be bound before host.start() runs',
  );
  assert.equal(
    observedEndpointFileDuringStart,
    false,
    'endpoint.json must not be written before host.start() completes',
  );
  assert.equal(fs.existsSync(path.join(stateRoot, 'endpoint.json')), false, 'endpoint.json must not exist after rollback');
  assert.equal(fs.existsSync(path.join(stateRoot, 'instance.lock')), false, 'instance.lock must be released after rollback');
  assert.equal(controller.localEndpoint(), null, 'controller.localEndpoint() must be null after rollback');

  // Verify the pre-bound loopback port was actually closed (connecting must fail).
  const portClosed = await new Promise((resolve) => {
    const sock = net.connect(observedEndpointDuringStart.port, '127.0.0.1');
    sock.once('connect', () => { sock.destroy(); resolve(false); });
    sock.once('error', () => { sock.destroy(); resolve(true); });
  });
  assert.equal(portClosed, true, 'pre-bound loopback server must be closed on rollback');
});

test('skydive sidecar drains stderr to bounded token-scrubbed opensky-sidecar.log and tolerates stderr: null', async (t) => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-stderr-log-'));
  t.after(() => fs.rmSync(stateRoot, { recursive: true, force: true }));

  const binDir = path.join(stateRoot, 'skydive', 'current');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'OpenSky.exe'), 'stub');
  writeSkydiveConfig(stateRoot, { enabled: true });

  const liveNodeToken = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4';
  const secretBase64 = 'QWxhZGRpbjpvcGVuIHNlc2FtZSBzdXBlciBzZWNyZXQgdG9rZW4xMjM0NTY=';
  let fakeChild = null;
  const desc = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    nodeEndpoint: () => ({ url: 'http://127.0.0.1:45555', token: liveNodeToken }),
    spawnImpl: () => {
      fakeChild = makeFakeSidecarChild({ withStderr: true });
      return fakeChild;
    },
  });
  const inst = desc.create({});
  t.after(() => inst.stop().catch(() => {}));

  await inst.start();
  assert.ok(fakeChild, 'sidecar must spawn');
  assert.ok(fakeChild.stderr.listenerCount('data') >= 1, 'stderr data listener must be attached to drain chunks');

  fakeChild.stderr.emit('data', `boot error Authorization: Bearer secret-bearer-xyz123\n`);
  fakeChild.stderr.emit('data', `env NLC_OPENSKY_NODE_TOKEN=${liveNodeToken} base64=${secretBase64}\n`);
  const fakeKey = 'sk-' + 'test1234567890abcdef';
  fakeChild.stderr.emit('data', `api_key=${fakeKey} rawhex=0123456789abcdef0123456789abcdef\n`);

  const logFile = path.join(stateRoot, 'opensky-sidecar.log');
  assert.equal(fs.existsSync(logFile), true, 'opensky-sidecar.log must be written');
  const firstText = fs.readFileSync(logFile, 'utf8');
  assert.match(firstText, /boot error Authorization: Bearer \[redacted\]/);
  assert.equal(firstText.includes('secret-bearer-xyz123'), false, 'Bearer token must be scrubbed');
  assert.equal(firstText.includes(liveNodeToken), false, 'NLC_OPENSKY_NODE_TOKEN must be scrubbed');
  assert.equal(firstText.includes(secretBase64), false, 'long base64 token must be scrubbed');
  assert.equal(firstText.includes('sk-' + 'test1234567890abcdef'), false, 'sk- key must be scrubbed');
  assert.equal(firstText.includes('0123456789abcdef0123456789abcdef'), false, 'long hex token must be scrubbed');

  // Emit > 300 KiB of stderr to verify bounded cap (<= 256 KiB) and no pipe deadlock.
  const line = 'x'.repeat(2000) + '\n';
  for (let i = 0; i < 160; i++) {
    fakeChild.stderr.emit('data', `chunk-${i} ${line}`);
  }
  const stat = fs.statSync(logFile);
  assert.ok(stat.size <= 256 * 1024, `opensky-sidecar.log must stay <= 256 KiB, got ${stat.size}`);
  const tailText = fs.readFileSync(logFile, 'utf8');
  assert.match(tailText, /chunk-159/, 'newest stderr lines must be retained after rotation');

  await inst.stop();

  // Verify stderr: null mock does not throw.
  const descNull = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    spawnImpl: () => makeFakeSidecarChild({ withStderr: false }),
  });
  const instNull = descNull.create({});
  t.after(() => instNull.stop().catch(() => {}));
  await assert.doesNotReject(() => instNull.start());
});

test('OpenSky modal height is synchronized to 500 across window.css, launcher.cpp, and Launcher.swift while keeping drag handle and 422x372 tray flyout intact', () => {
  const css = fs.readFileSync(path.join(ROOT, 'lib/nlc-node/ui/window.css'), 'utf8');
  const cpp = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/windows/launcher.cpp'), 'utf8');
  const swift = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/macos/Launcher.swift'), 'utf8');

  // Synchronized 500px height in all three places.
  assert.match(css, /\.se-inner\s*\{[^}]*max-width:\s*768px;[^}]*max-height:\s*500px;[^}]*padding:\s*var\(--space-5\);/);
  assert.doesNotMatch(css, /max-height:\s*432px/);
  assert.match(cpp, /MulDiv\(768,\s*dpi,\s*96\)[\s\S]{0,160}MulDiv\(500,\s*dpi,\s*96\)/);
  assert.doesNotMatch(cpp, /MulDiv\(432,\s*dpi,\s*96\)/);
  assert.match(swift, /makeView\(width:\s*768,\s*height:\s*500\)/);
  assert.match(swift, /NSRect\(x:\s*0,\s*y:\s*0,\s*width:\s*768,\s*height:\s*500\)/);
  assert.doesNotMatch(swift, /height:\s*432/);

  // Redundant margin-top removed from .os-wizard.
  const wizardRule = /\.os-wizard\s*\{([^}]*)\}/.exec(css);
  assert.ok(wizardRule, '.os-wizard rule must exist');
  assert.doesNotMatch(wizardRule[1], /margin-top\s*:/, '.os-wizard must not carry redundant margin-top');

  // Drag rule preserved intact.
  assert.match(css, /\.modal-page \.se-inner h3 \{ app-region: drag; margin: calc\(-1 \* var\(--space-5\)\)[^}]*padding: var\(--space-5\) 0 0/);

  // Bounded dynamic tray flyout (422px wide, 260..620px dynamic height) on both Windows and macOS.
  assert.match(cpp, /FLYOUT_WIDTH_CSS\s*=\s*422/);
  assert.match(cpp, /FLYOUT_MIN_HEIGHT_CSS\s*=\s*260/);
  assert.match(cpp, /FLYOUT_MAX_HEIGHT_CSS\s*=\s*620/);
  assert.match(swift, /flyoutWidth:\s*CGFloat\s*=\s*422/);
  assert.match(swift, /flyoutMinHeight:\s*CGFloat\s*=\s*260/);
  assert.match(swift, /flyoutMaxHeight:\s*CGFloat\s*=\s*620/);
});

test('createNodeApp isolates homeDir and env from host credentials and every createNodeApp/createCentralConnector unit test passes explicit homeDir and env', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-isolation-'));
  const stateRoot = path.join(root, 'state');
  const isolatedHome = path.join(root, 'home');
  const poisonedCredDir = path.join(root, 'poisoned-cred');
  fs.mkdirSync(isolatedHome, { recursive: true });
  fs.mkdirSync(poisonedCredDir, { recursive: true });
  fs.writeFileSync(path.join(poisonedCredDir, 'nlc-central-installation.json'), JSON.stringify({
    runtimeExchangeUrl: 'https://live-central.example.invalid/runtime/event',
    runtimeInstallationToken: 'secret-host-token',
    localPrincipalDigest: 'a'.repeat(64),
  }));
  const prevCredEnv = process.env.NLC_CENTRAL_CREDENTIAL_DIR;
  process.env.NLC_CENTRAL_CREDENTIAL_DIR = poisonedCredDir;
  let app = null;
  t.after(async () => {
    if (prevCredEnv === undefined) delete process.env.NLC_CENTRAL_CREDENTIAL_DIR;
    else process.env.NLC_CENTRAL_CREDENTIAL_DIR = prevCredEnv;
    if (app) await app.stop().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const outboundCalls = [];
  app = createNodeApp({
    stateRoot,
    homeDir: isolatedHome,
    env: {},
    platform: 'win32',
    protector: noopProtector,
    installRaeaImpl: null,
    installSkydiveImpl: null,
    registerOpenskyMcpImpl: null,
    fetchImpl: async (url) => {
      outboundCalls.push(String(url));
      throw new Error('unexpected outbound fetch: ' + url);
    },
    centralOptions: {
      disableWatchdog: true,
    },
  });
  await app.start();
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(outboundCalls, [], 'isolated createNodeApp with env: {} must make 0 outbound Central calls even when host NLC_CENTRAL_CREDENTIAL_DIR is set');
  const health = await app.host.health();
  const centralHealth = health.modules.find((m) => m.id === 'central');
  assert.equal(centralHealth?.health?.mail?.state, 'waiting_for_connection', 'isolated homeDir + env: {} must not load host Central credentials');

  // Static guardrail: every createNodeApp({ and createCentralConnector({ call across tests/nlc-node/*.test.cjs MUST explicitly pass homeDir AND env.
  const testsDir = path.join(ROOT, 'tests', 'nlc-node');
  const unisolated = [];
  const callRe = /\b(?:createNodeApp|createCentralConnector)\s*\(\s*\{/;
  for (const name of fs.readdirSync(testsDir).sort()) {
    if (!name.endsWith('.test.cjs')) continue;
    const file = path.join(testsDir, name);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!callRe.test(lines[i])) continue;
      if (lines[i].trim().startsWith('//') || lines[i].trim().startsWith('*')) continue;
      const snippet = lines.slice(i, Math.min(lines.length, i + 20)).join('\n');
      if (!/\bhomeDir\b/.test(snippet) || !/\benv\b/.test(snippet)) {
        unisolated.push(`${name}:${i + 1}`);
      }
    }
  }
  assert.deepEqual(unisolated, [], 'every createNodeApp() and createCentralConnector() call in tests/nlc-node/*.test.cjs must explicitly pass isolated homeDir and env');
});
