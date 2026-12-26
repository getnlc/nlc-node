'use strict';
// BUIL-2026-11-29-10 P3 (contracts/carrier-one-guaranteed-path-from-central-to-every-agent.md): NLC Node runs the one receiver. The connector starts
// it (createNodeMail) as soon as the Central connection exists (its installation credential is on this computer), is event-driven (no timer), and
// stops it when the connector stops. Before the connection exists it starts nothing.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
function fixture(t, { credential = true } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-wiring-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), cfg = path.join(base, 'cfg'), stateRoot = path.join(base, 'state'); fs.mkdirSync(plugs); fs.mkdirSync(stateRoot);
  fs.writeFileSync(path.join(plugs, 'fake-plug.cjs'), 'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:({stateRoot})=>require("fs").existsSync(require("path").join(stateRoot,"linked"))?[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]:[]}};');
  const writeCredential = () => { const dir = path.join(cfg, 'nlc-central-v2', 'credentials'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'tok', localPrincipalDigest: 'a'.repeat(64), sourceId: 'src-1' })); };
  if (credential) writeCredential();
  const started = [], stopped = [];
  const createMail = args => { started.push(args); return { async start() { args.started = true; }, async stop() { stopped.push(args); } }; };
  const connector = createCentralConnector({ stateRoot, homeDir: base, plugsDirs: [plugs], plugNames: ['fake'], createMail, execute: async () => ({ stdout: '{}', exitCode: 0 }) });
  const addAgent = () => { fs.writeFileSync(path.join(stateRoot,'linked'),''); return connector.service.handleDoorbell('register', { agentId: 'agent-1' }); };
  return { connector, started, stopped, writeCredential, stateRoot, addAgent };
}
test('the receiver starts with the connector once the Central connection exists, with the Doorbell and the port bus, and stops with it', async t => {
  const f = fixture(t); const module = f.connector.descriptor.create();
  await module.start();
  assert.equal(f.started.length, 0, 'no agent is on the Doorbell yet: nothing starts');
  await f.addAgent(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.started.length, 1);
  const args = f.started[0];
  assert.equal(args.stateRoot, f.stateRoot); assert.equal(args.credential.installationToken, 'tok'); assert.equal(args.credential.localPrincipalDigest, 'a'.repeat(64));
  assert.equal(typeof args.doorbell.ring, 'function'); assert.equal(typeof args.portBus.subscribe, 'function'); assert.equal(args.started, true);
  await module.start(); await f.addAgent(); assert.equal(f.started.length, 1, 'never started twice');
  await module.stop(); assert.equal(f.stopped.length, 1);
});
test('before the connection exists nothing starts, and the first agent event after it does', async t => {
  const f = fixture(t, { credential: false }); const module = f.connector.descriptor.create();
  await module.start(); assert.equal(f.started.length, 0);
  f.writeCredential(); await f.addAgent();
  await f.connector.service.handleLifecycle({ plug: 'fake', port: 'UserPromptSubmit', input: { hook_event_name: 'UserPromptSubmit' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.started.length, 1);
});

// BUIL-2026-11-29-10 P3: a receiver that fails to start says so. Its state is in the Node's health and in <state>/mail-status.json (the failure's own message).
test('the receiver reports running, waiting for a connection, or failed with its own message, in health and in mail-status.json', async t => {
  const none = fixture(t, { credential: false }); const waiting = none.connector.descriptor.create(); await waiting.start();
  assert.equal(waiting.health().mail.state, 'waiting_for_connection');
  assert.equal(JSON.parse(fs.readFileSync(path.join(none.stateRoot, 'mail-status.json'), 'utf8')).state, 'waiting_for_connection');
  const idle = fixture(t); const quiet = idle.connector.descriptor.create(); await quiet.start();
  assert.equal(quiet.health().mail.state, 'waiting_for_agent', 'a connection but no agent on the Doorbell: the receiver waits, using nothing');
  const ok = fixture(t); const running = ok.connector.descriptor.create(); await running.start(); await ok.addAgent(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(running.health().mail.state, 'running');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-fail-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), cfg = path.join(base, 'cfg'), stateRoot = path.join(base, 'state'); fs.mkdirSync(plugs); fs.mkdirSync(stateRoot);
  fs.writeFileSync(path.join(plugs, 'fake-plug.cjs'), 'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:({stateRoot})=>require("fs").existsSync(require("path").join(stateRoot,"linked"))?[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]:[]}};');
  const dir = path.join(cfg, 'nlc-central-v2', 'credentials'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'tok', localPrincipalDigest: 'a'.repeat(64), sourceId: 's', transport: 'x' }));
  const failConnector = createCentralConnector({ stateRoot, homeDir: base, plugsDirs: [plugs], plugNames: ['fake'], createMail: () => ({ async start() { throw new Error('receiver exploded for the test'); }, async stop() {} }), execute: async () => ({ stdout: '{}', exitCode: 0 }) });
  const failing = failConnector.descriptor.create(); await failing.start(); fs.writeFileSync(path.join(stateRoot,'linked'),''); await failConnector.service.handleDoorbell('register', { agentId: 'agent-1' }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(failing.health().mail.state, 'failed'); assert.match(failing.health().mail.error, /receiver exploded for the test/);
  assert.match(JSON.parse(fs.readFileSync(path.join(stateRoot, 'mail-status.json'), 'utf8')).error, /receiver exploded for the test/);
});

test('findMailCredentials enumerates unique valid credentials preferring explicit env', (t) => {
  const mailCred = require('../../lib/nlc-node/mail-credential.cjs');
  assert.equal(typeof mailCred.findMailCredentials, 'function', 'findMailCredentials must be exported');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-mail-creds-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs');
  const cfgA = path.join(base, 'cfg-a');
  const cfgB = path.join(base, 'cfg-b');
  const explicitDir = path.join(base, 'explicit-env');
  fs.mkdirSync(plugs, { recursive: true });
  fs.writeFileSync(
    path.join(plugs, 'alpha-plug.cjs'),
    'module.exports={desktop:{configRoot:()=>' + JSON.stringify(cfgA) + ',credentialFiles:()=>[' + JSON.stringify(path.join(cfgB, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json')) + ']}};',
  );
  const writeCred = (dir, token, digest) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'nlc-central-installation.json'), JSON.stringify({
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: token,
      localPrincipalDigest: digest,
    }));
  };
  writeCred(path.join(cfgA, 'nlc-central-v2', 'credentials'), 'tok-a', '1'.repeat(64));
  writeCred(path.join(cfgB, 'nlc-central-v2', 'credentials'), 'tok-a', '1'.repeat(64)); // exact duplicate of tok-a
  writeCred(path.join(base, '.nlc-work', 'nlc-central-v2', 'credentials'), 'tok-work', '2'.repeat(64));
  writeCred(explicitDir, 'tok-env', '3'.repeat(64));

  const withoutEnv = mailCred.findMailCredentials({ homeDir: base, plugsDirs: [plugs], env: {} });
  assert.deepEqual(withoutEnv.map((c) => c.installationToken), ['tok-a', 'tok-work'], 'deduplicates identical credentials and enumerates ~/.nlc-* profiles');

  const withEnv = mailCred.findMailCredentials({ homeDir: base, plugsDirs: [plugs], env: { NLC_CENTRAL_CREDENTIAL_DIR: explicitDir } });
  assert.deepEqual(withEnv.map((c) => c.installationToken), ['tok-env', 'tok-a', 'tok-work'], 'prefers explicit NLC_CENTRAL_CREDENTIAL_DIR first');
});

test('createProvider rotates across credentials on HTTP 401 & auth-403 across /roster, /catchup, /session-bindings, and /stream, remembering the working cred', async () => {
  const { createProvider } = require('../../lib/carrier-receiver-provider.cjs');
  const staleCred = { runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'stale-tok', localPrincipalDigest: '1'.repeat(64) };
  const revokedCred = { runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'revoked-tok', localPrincipalDigest: '2'.repeat(64) };
  const validCred = { runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'valid-tok', localPrincipalDigest: '3'.repeat(64) };

  // 1) POST /roster + POST /catchup rotation + memory
  {
    const seen = [];
    const provider = createProvider({
      credential: staleCred,
      credentials: [staleCred, revokedCred, validCred],
      admit: () => true,
      receiver: 'node',
      fetchImpl: async (url, init) => {
        seen.push({ path: new URL(url).pathname, auth: init.headers.authorization });
        if (init.headers.authorization === 'Bearer stale-tok') {
          return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) };
        }
        if (init.headers.authorization === 'Bearer revoked-tok') {
          return { ok: false, status: 403, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) };
        }
        if (String(url).endsWith('/roster')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [] }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ cursor: 'c1', events: [], mailReconcile: { hasMore: false } }) };
      },
    });

    const roster = await provider.roster();
    assert.deepEqual(roster, { recipients: [] });
    assert.deepEqual(seen, [
      { path: '/runtime/agentmail/roster', auth: 'Bearer stale-tok' },
      { path: '/runtime/agentmail/roster', auth: 'Bearer revoked-tok' },
      { path: '/runtime/agentmail/roster', auth: 'Bearer valid-tok' },
    ], '/roster rotates past 401 and auth-403 to valid cred');

    seen.length = 0;
    const page = await provider.catchUp({ cursor: null });
    assert.equal(page.cursor, 'c1');
    assert.deepEqual(seen, [
      { path: '/runtime/agentmail/catchup', auth: 'Bearer valid-tok' },
    ], '/catchup reuses remembered working credential directly');
  }

  // 2) GET /session-bindings rotation
  {
    const seen = [];
    const provider = createProvider({
      credential: staleCred,
      getCredentials: () => [staleCred, validCred],
      admit: () => true,
      receiver: 'node',
      fetchImpl: async (url, init) => {
        seen.push({ path: new URL(url).pathname, auth: init.headers.authorization });
        if (init.headers.authorization === 'Bearer stale-tok') {
          return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, bindings: [{ sessionId: 's1', agentId: 'a1' }] }) };
      },
    });
    const res = await provider.sessionBindings(['s1']);
    assert.equal(res.ok, true);
    assert.deepEqual(res.bindings, [{ sessionId: 's1', agentId: 'a1' }]);
    assert.deepEqual(seen, [
      { path: '/runtime/agentmail/session-bindings', auth: 'Bearer stale-tok' },
      { path: '/runtime/agentmail/session-bindings', auth: 'Bearer valid-tok' },
    ]);
  }

  // 3) GET /stream rotation + .status on all-failed 401
  {
    const seen = [];
    const provider = createProvider({
      credential: staleCred,
      credentials: [staleCred, validCred],
      admit: () => true,
      receiver: 'node',
      fetchImpl: async (url, init) => {
        seen.push({ path: new URL(url).pathname, auth: init.headers.authorization });
        if (init.headers.authorization === 'Bearer stale-tok') {
          return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) };
        }
        const encoder = new TextEncoder();
        return {
          ok: true,
          status: 200,
          body: {
            async *[Symbol.asyncIterator]() {
              yield encoder.encode('event: mail\nid: c2\ndata: {"cursor":"c2","events":[]}\n\n');
            },
          },
        };
      },
    });
    const pages = [];
    for await (const p of provider.stream({ cursor: 'c1' })) pages.push(p);
    assert.deepEqual(pages.map((p) => p.cursor), ['c2']);
    assert.deepEqual(seen, [
      { path: '/runtime/agentmail/stream', auth: 'Bearer stale-tok' },
      { path: '/runtime/agentmail/stream', auth: 'Bearer valid-tok' },
    ]);

    const failingProvider = createProvider({
      credential: staleCred,
      admit: () => true,
      receiver: 'node',
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) }),
    });
    await assert.rejects(
      async () => { for await (const _p of failingProvider.stream({ cursor: 'c1' })) {} },
      (err) => err && err.status === 401,
      'stream auth rejection must attach err.status for receiver backoff',
    );
  }
});

test('createReceiver applies capped exponential backoff on repeated 401/403 auth failures and resets on success', async () => {
  const { createReceiver } = require('../../lib/carrier-receiver.cjs');
  const sleeps = [];
  let attempt = 0;
  let rx;
  rx = createReceiver({
    receiver: 'node',
    retryMs: 10,
    maxAuthRetryMs: 35,
    wait: async (ms, signal) => {
      sleeps.push(ms);
      if (signal?.aborted) throw signal.reason;
      if (sleeps.length >= 6) {
        // Stop receiver cleanly after capturing backoff + reset sequence
        void rx.stop();
        throw Object.assign(new Error('stop'), { code: 'RECEIVER_STOPPED' });
      }
    },
    catchUp: async () => {
      attempt++;
      // Attempts 1,2,3,4 fail with 401/403 -> sleeps 10, 20, 35 (capped), 35 (capped)
      if (attempt <= 4) {
        throw Object.assign(new Error('auth failed'), { status: attempt === 2 ? 403 : 401 });
      }
      // Attempt 5 succeeds -> resets auth backoff streak; then stream closes cleanly -> sleep 10
      if (attempt === 5) {
        return { cursor: 'c1', events: [], hasMore: false, mailReconcile: { hasMore: false } };
      }
      // Attempt 6 fails with 401 again -> must sleep 10 (reset!), NOT 35
      throw Object.assign(new Error('auth failed again'), { status: 401 });
    },
    stream: async function* () {
      // Stream completes cleanly without error on attempt 5
    },
    stage: async () => {},
    loadCursor: async () => null,
    saveCursor: async () => {},
    admit: () => true,
    dispatch: async () => {},
    listStaged: async () => [],
    getOwnership: () => ({ owner: 'push', generation: 1 }),
  });

  await rx.start();
  await rx.stop();
  assert.deepEqual(sleeps, [10, 20, 35, 35, 10, 10], '401/403 failures must back off exponentially (10, 20, 35, 35) and reset to retryMs (10) after success');
});
