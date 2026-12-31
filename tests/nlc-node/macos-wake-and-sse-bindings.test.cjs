'use strict';
// End-to-end regression suite for macOS wake hardening, exit-code/notSubmitted semantics,
// attemptedAt non-stranding, /runtime/agentmail/blocked reporting, inode-aware doorbell cache + post-wake nativeBinding heal,
// SSE agent_binding_updated + capability refresh rotation, and cold-start session-dir fs.watch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
const { createNodeInstallation } = require('../../lib/carrier-receiver-node.cjs');
const { createProvider } = require('../../lib/carrier-receiver-provider.cjs');
const { createReceiver } = require('../../lib/carrier-receiver.cjs');
const { markerFor } = require('../../lib/agent-mail-memo-delivery.cjs');

const AGENT = '11111111-1111-4111-8111-111111111111';
const S1 = '33333333-3333-4333-8333-333333333333';
const S2 = '44444444-4444-4444-8444-444444444444';
const hex = (n) => n.toString(16).padStart(64, '0');
const makeRow = (n, recipientId = AGENT) => ({
  version: 1,
  eventId: 'ev-' + n,
  cursor: 'cur-' + n,
  recipientId,
  filename: 'decision-' + hex(n) + '.json',
  digest: hex(n + 5000),
  mode: 'agentmail',
  expiresAt: null,
});

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('mail.cjs classifies exitCode 1 and 2 as notSubmitted:true, and exitCode 3 or SIGTERM as notSubmitted:false', async (t) => {
  const root = tmpDir(t, 'nlc-exit-code-');
  let nextRing = { ok: false, exitCode: 1, error: 'no live session' };
  const doorbell = {
    list: () => [{ agentId: AGENT, plug: 'claude', sessionId: S1, registeredAt: '2026-12-01T00:00:00.000Z' }],
    ring: async () => nextRing,
  };
  let opts;
  const mail = createNodeMail({
    stateRoot: root,
    credential: {},
    doorbell,
    portBus: { subscribe: () => () => {} },
    install: (o) => {
      opts = o;
      return { installation: { receiver: { recover: async () => {}, drain: async () => {} } }, async stop() {} };
    },
  });
  try {
    const row = makeRow(1);
    const content = { marker: markerFor(AGENT, row.filename, row.digest), prompt: 'hi' };
    const binding = { agentId: AGENT };

    nextRing = { ok: false, exitCode: 1, error: 'The agent has no live Claude desktop session.' };
    await assert.rejects(() => opts.submit({ row, content, binding }), (e) => e.notSubmitted === true);

    nextRing = { ok: false, exitCode: 2, error: 'The wake packet is not JSON.' };
    await assert.rejects(() => opts.submit({ row, content, binding }), (e) => e.notSubmitted === true);

    nextRing = { ok: false, exitCode: 3, error: 'Claude submission outcome unknown' };
    await assert.rejects(() => opts.submit({ row, content, binding }), (e) => e.notSubmitted === false);

    nextRing = { ok: false, exitCode: null, signal: 'SIGTERM', error: 'killed' };
    await assert.rejects(() => opts.submit({ row, content, binding }), (e) => e.notSubmitted === false);
  } finally {
    await mail.stop();
  }
});

test('carrier-receiver-node clears attemptedAt on !hadAttempt && notSubmitted:true so post-rebind retry re-pins and succeeds without stranding', async (t) => {
  const root = tmpDir(t, 'nlc-rebind-retry-');
  let currentSession = S1;
  let attempts = 0;
  let submittedS2 = false;
  const row = makeRow(2);
  const marker = markerFor(AGENT, row.filename, row.digest);

  const node = createNodeInstallation({
    root,
    credential: {},
    provider: {
      admit: () => true,
      stream: async function* () { await new Promise(() => {}); },
      catchUp: async () => ({ events: [], cursor: 'cur-2', hasMore: false }),
      content: async (r) => ({ recipientId: r.recipientId, filename: r.filename, digest: r.digest, marker, prompt: 'hello' }),
      received: async () => {},
    },
    directory: () => [{ agentId: AGENT, sessionId: currentSession, runtime: 'claude', mailCapabilities: ['agentmail'] }],
    submit: async ({ binding }) => {
      attempts++;
      if (binding.sessionId === S1) {
        throw Object.assign(new Error('dead session S1'), { notSubmitted: true });
      }
      submittedS2 = true;
      return { sessionId: S2, nativeSessionId: S2 };
    },
    observe: async ({ binding }) => (submittedS2 && binding.sessionId === S2 ? { agentId: AGENT, filename: row.filename, digest: row.digest, marker, receivedAt: new Date().toISOString() } : null),
    resolveNaturalIdentity: async () => null,
  });

  try {
    const key = JSON.stringify([row.recipientId, row.filename, row.digest]);
    node.installation.state.save({
      ...node.installation.state.load(),
      owner: 'push',
      generation: 1,
      rows: { [key]: { row, status: 'staged', attemptedAt: null } },
    });

    // Attempt 1 on dead S1 fails with notSubmitted: true -> attemptedAt MUST be cleared!
    await assert.rejects(() => node.native.dispatch(row, { owner: 'push', generation: 1, signal: new AbortController().signal }), (e) => e.notSubmitted === true);
    assert.equal(node.installation.state.getEntry(key).attemptedAt, null, 'attemptedAt must be reset to null when !hadAttempt && notSubmitted:true');

    // Session rebinds to S2 -> Attempt 2 re-pins to S2 and succeeds instead of throwing "Original native channel changed"!
    currentSession = S2;
    await node.native.dispatch(row, { owner: 'push', generation: 1, signal: new AbortController().signal });
    assert.equal(attempts, 2);
    assert.equal(node.installation.state.getEntry(key).nativeBinding.sessionId, S2);

    // Safety invariant: if submit fails with notSubmitted: false, attemptedAt MUST stay set!
    const row2 = makeRow(3);
    const key2 = JSON.stringify([row2.recipientId, row2.filename, row2.digest]);
    node.installation.state.save({
      ...node.installation.state.load(),
      rows: { ...node.installation.state.load().rows, [key2]: { row: row2, status: 'staged', attemptedAt: null } },
    });
    const nodeUnknown = createNodeInstallation({
      root: path.join(root, 'unknown'),
      credential: {},
      provider: {
        admit: () => true,
        stream: async function* () { await new Promise(() => {}); },
        catchUp: async () => ({ events: [], cursor: 'cur-3', hasMore: false }),
        content: async (r) => ({ recipientId: r.recipientId, filename: r.filename, digest: r.digest, marker: markerFor(AGENT, r.filename, r.digest), prompt: 'hi' }),
      },
      directory: () => [{ agentId: AGENT, sessionId: S1, runtime: 'claude', mailCapabilities: ['agentmail'] }],
      submit: async () => { throw Object.assign(new Error('unknown outcome'), { notSubmitted: false }); },
      observe: async () => null,
      resolveNaturalIdentity: async () => null,
    });
    nodeUnknown.installation.state.save({
      ...nodeUnknown.installation.state.load(),
      owner: 'push',
      generation: 1,
      rows: { [key2]: { row: row2, status: 'staged', attemptedAt: null } },
    });
    await assert.rejects(() => nodeUnknown.native.dispatch(row2, { owner: 'push', generation: 1, signal: new AbortController().signal }), (e) => e.notSubmitted === false);
    assert.ok(nodeUnknown.installation.state.getEntry(key2).attemptedAt != null, 'attemptedAt must stay set when notSubmitted is false');
    await nodeUnknown.stop();
  } finally {
    await node.stop();
  }
});

test('mail.cjs reports wake failures to /runtime/agentmail/blocked, dedupes, clears on success, and guards missing blocked method', async (t) => {
  const root = tmpDir(t, 'nlc-blocked-');
  const blockedCalls = [];
  let ringResult = { ok: false, exitCode: 1, error: 'The agent has no live Claude desktop session.' };
  const doorbell = {
    list: () => [{ agentId: AGENT, plug: 'claude', sessionId: S1, registeredAt: '2026-12-01T00:00:00.000Z' }],
    ring: async () => ringResult,
  };
  let opts;
  const mail = createNodeMail({
    stateRoot: root,
    credential: {},
    doorbell,
    portBus: { subscribe: () => () => {} },
    install: (o) => {
      opts = o;
      return {
        provider: {
          blocked: async (payload) => { blockedCalls.push(payload); return { ok: true }; },
        },
        installation: { receiver: { recover: async () => {}, drain: async () => {} } },
        async stop() {},
      };
    },
  });
  try {
    const row = makeRow(10);
    const content = { marker: markerFor(AGENT, row.filename, row.digest), prompt: 'hi' };
    const binding = { agentId: AGENT };

    await assert.rejects(() => opts.submit({ row, content, binding }));
    await assert.rejects(() => opts.submit({ row, content, binding })); // same reason -> deduped!
    assert.deepEqual(blockedCalls, [{ recipientId: AGENT, reason: 'no_live_session', clear: false }]);

    ringResult = { ok: false, exitCode: 1, error: 'More than one live Claude session is linked; ambiguous' };
    await assert.rejects(() => opts.submit({ row, content, binding }));
    assert.deepEqual(blockedCalls[1], { recipientId: AGENT, reason: 'agent_cannot_start_turn', clear: false });

    ringResult = { ok: true };
    await opts.submit({ row, content, binding });
    assert.deepEqual(blockedCalls[2], { recipientId: AGENT, reason: 'other', clear: true });
  } finally {
    await mail.stop();
  }

  // Guard: provider without blocked() never throws.
  const mailNoBlocked = createNodeMail({
    stateRoot: path.join(root, 'no-blocked'),
    credential: {},
    doorbell: { list: () => [{ agentId: AGENT, plug: 'claude', sessionId: S1, registeredAt: '2026-12-01T00:00:00.000Z' }], ring: async () => ({ ok: false, exitCode: 1, error: 'no live' }) },
    portBus: { subscribe: () => () => {} },
    install: (o) => { opts = o; return { provider: {}, installation: { receiver: { recover: async () => {}, drain: async () => {} } }, async stop() {} }; },
  });
  try {
    const row = makeRow(11);
    await assert.rejects(() => opts.submit({ row, content: { marker: markerFor(AGENT, row.filename, row.digest), prompt: 'hi' }, binding: { agentId: AGENT } }), /did not deliver/);
  } finally {
    await mailNoBlocked.stop();
  }
});

test('doorbell.loadShared detects same-size UUID atomic rename (via stat.ino) and carrier-receiver-node heals nativeBinding post-wake', async (t) => {
  const root = tmpDir(t, 'nlc-ino-heal-');
  const bell = createDoorbell({ stateRoot: root });
  const rf1 = path.join(root, S1 + '.jsonl');
  const rf2 = path.join(root, S2 + '.jsonl');
  fs.writeFileSync(rf1, '');
  fs.writeFileSync(rf2, '');
  bell.register({ agentId: AGENT, command: process.execPath, plug: 'claude', sessionId: S1, receiptFile: rf1 });
  assert.equal(bell.list()[0].sessionId, S1);

  // External atomic rename replacing S1 with same-length S2 at the exact same mtime!
  const dbFile = path.join(root, 'doorbell.json');
  const beforeStat = fs.statSync(dbFile);
  const rawText = fs.readFileSync(dbFile, 'utf8').replaceAll(S1, S2);
  assert.equal(Buffer.byteLength(rawText), beforeStat.size, 'must have identical byte size');
  const tmpFile = dbFile + '.swap';
  fs.writeFileSync(tmpFile, rawText);
  fs.utimesSync(tmpFile, beforeStat.atime, beforeStat.mtime);
  fs.renameSync(tmpFile, dbFile);

  const afterList = bell.list();
  assert.equal(afterList[0].sessionId, S2, 'loadShared must detect same-size same-mtime atomic rename via stat.ino');
  assert.equal(afterList[0].receiptFile, rf2);

  // Post-wake nativeBinding heal in carrier-receiver-node.cjs:
  const row = makeRow(12);
  const marker = markerFor(AGENT, row.filename, row.digest);
  let observedBinding = null;
  let submittedHeal = false;
  const node = createNodeInstallation({
    root: path.join(root, 'node'),
    credential: {},
    provider: {
      admit: () => true,
      stream: async function* () { await new Promise(() => {}); },
      catchUp: async () => ({ events: [], cursor: 'cur-12', hasMore: false }),
      content: async (r) => ({ recipientId: r.recipientId, filename: r.filename, digest: r.digest, marker, prompt: 'hi' }),
      received: async () => {},
    },
    directory: () => [{ agentId: AGENT, sessionId: S1, runtime: 'claude', nativeSessionId: S1, nativeTranscriptPath: rf1 }],
    submit: async () => { submittedHeal = true; return { sessionId: S2, nativeSessionId: S2, nativeTranscriptPath: rf2 }; },
    observe: async ({ binding }) => {
      if (!submittedHeal) return null;
      observedBinding = binding;
      return { agentId: AGENT, filename: row.filename, digest: row.digest, marker, receivedAt: new Date().toISOString() };
    },
    resolveNaturalIdentity: async () => null,
  });
  try {
    const key = JSON.stringify([row.recipientId, row.filename, row.digest]);
    node.installation.state.save({
      ...node.installation.state.load(),
      owner: 'push',
      generation: 1,
      rows: { [key]: { row, status: 'staged', attemptedAt: null } },
    });
    await node.native.dispatch(row, { owner: 'push', generation: 1, signal: new AbortController().signal });
    assert.equal(observedBinding.sessionId, S2);
    assert.equal(observedBinding.nativeTranscriptPath, rf2);
    const saved = node.installation.state.getEntry(key);
    assert.equal(saved.nativeBinding.sessionId, S2);
    assert.equal(saved.nativeBinding.nativeTranscriptPath, rf2);
  } finally {
    await node.stop();
  }
});

test('provider SSE handles agent_binding_updated without id line, ignores inline comments, survives malformed payloads, hydrates via session-bindings, and receiver.refresh rotates cleanly', async () => {
  const eventsSeen = [];
  let localCaps = [];
  const catchUpCaps = [];
  let sessionBindingsCalls = 0;
  let rosterCalls = 0;

  const provider = createProvider({
    credential: {
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: 'tok',
      localPrincipalDigest: 'a'.repeat(64),
    },
    receiver: 'node',
    admit: () => true,
    capabilities: () => localCaps,
    unboundSessionIds: () => [S1],
    onStreamEvent: (ev) => {
      eventsSeen.push(ev);
      if (ev.event === 'binding_updated') throw new Error('handler throw must not kill stream');
    },
    onSessionBindings: (bindings) => {
      if (bindings.some((b) => b.agentId === AGENT)) {
        localCaps = [{ id: AGENT, runtime: 'claude', modes: ['agentmail', 'memo'] }];
        return true;
      }
      return false;
    },
    fetchImpl: async (url, init = {}) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/runtime/agentmail/roster')) {
        rosterCalls++;
        return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [{ id: AGENT, agentHandle: AGENT, localHandles: [S1] }] }) };
      }
      if (u.pathname.endsWith('/runtime/agentmail/session-bindings')) {
        sessionBindingsCalls++;
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, at: '2026-12-24T00:00:00.000Z', bindings: [{ sessionId: S1, agentId: AGENT, agentName: 'Atlas' }] }) };
      }
      if (u.pathname.endsWith('/runtime/agentmail/catchup')) {
        const body = JSON.parse(init.body);
        catchUpCaps.push(body.capabilities);
        return { ok: true, status: 200, text: async () => JSON.stringify({ cursor: body.cursor || 'c1', events: [], hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } }) };
      }
      if (u.pathname.endsWith('/runtime/agentmail/stream')) {
        const encoder = new TextEncoder();
        const frames = [
          ': inline comment before event\nevent: agent_binding_updated\ndata: {"sessionId":"' + S1 + '","agentId":"' + AGENT + '","agentName":"Atlas","at":"2026-12-24T00:00:00.000Z"}\n\n',
          'event: agent_binding_updated\ndata: {bad-json\n\n',
          'event: binding_updated\ndata: {"sessionId":"' + S2 + '","agentId":"' + AGENT + '"}\n\n',
          ': comment before mail\nevent: mail\nid: c2\ndata: {"cursor":"c2","events":[]}\n\n',
        ];
        return {
          ok: true,
          status: 200,
          body: {
            async *[Symbol.asyncIterator]() {
              for (const f of frames) yield encoder.encode(f);
            },
          },
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  // First catchUp hydrates bindings and advertises newly bound AGENT in the very first /catchup call!
  await provider.catchUp({ cursor: 'c1' });
  assert.equal(rosterCalls, 1);
  assert.equal(sessionBindingsCalls, 1);
  assert.equal(catchUpCaps.length, 1);
  assert.deepEqual(catchUpCaps[0], [{ id: AGENT, runtime: 'claude', modes: ['agentmail', 'memo'] }], 'first catchup must advertise hydrated agent in 1 round-trip');

  // Second catchUp does NOT redundantly re-fetch /roster because lastLocalCapsHash was updated after hydration!
  await provider.catchUp({ cursor: 'c1' });
  assert.equal(rosterCalls, 1, 'no redundant /roster call after hydration');

  // Stream parses out-of-band events (including comment lines, bad JSON, throwing handler) without losing cursor!
  const pages = [];
  for await (const page of provider.stream({ cursor: 'c1' })) {
    pages.push(page);
  }
  assert.deepEqual(pages.map((p) => p.cursor), ['c2']);
  assert.equal(eventsSeen.length, 3);
  assert.equal(eventsSeen[0].event, 'agent_binding_updated');
  assert.equal(eventsSeen[0].id, null);
  assert.equal(eventsSeen[0].data.agentId, AGENT);
  assert.equal(eventsSeen[1].data, null, 'malformed JSON parsed as null without killing stream');

  // Test receiver.refresh() rotates an open stream cleanly with 0 backoff and 0 stream errors!
  let catchUps = 0;
  let streamOpens = 0;
  const rx = createReceiver({
    receiver: 'node',
    retryMs: 500,
    quietCatchUpMs: 300000,
    catchUp: async ({ cursor }) => {
      catchUps++;
      return { events: [], cursor: cursor || 'c1', hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } };
    },
    stream: async function* ({ signal }) {
      streamOpens++;
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
    stage: async () => {},
    loadCursor: async () => 'c1',
    saveCursor: async () => {},
    admit: () => true,
    dispatch: async () => {},
    listStaged: async () => [],
    getOwnership: () => ({ owner: 'push', generation: 1 }),
  });
  rx.start();
  for (let i = 0; i < 40 && streamOpens < 1; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(streamOpens, 1);
  assert.equal(catchUps, 1);

  const rotated = rx.refresh();
  assert.equal(rotated, true);
  for (let i = 0; i < 40 && catchUps < 2; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(catchUps, 2, 'receiver.refresh() immediately triggered catchUp without waiting 5m or retryMs');
  assert.deepEqual(rx.stats().errors, {}, 'clean capability refresh must not record a stream error');
  await rx.stop();
});

test('central.cjs cold-start sessionWatchDirs watches session directory with zero polling and starts mail when a session appears', async (t) => {
  const base = tmpDir(t, 'nlc-coldstart-');
  const plugs = path.join(base, 'plugs');
  const cfg = path.join(base, 'cfg');
  const sessionsDir = path.join(base, 'sessions');
  const stateRoot = path.join(base, 'state');
  fs.mkdirSync(plugs, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  const credDir = path.join(cfg, 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'nlc-central-installation.json'), JSON.stringify({
    runtimeExchangeUrl: 'https://central.fixture/runtime/event',
    runtimeInstallationToken: 'tok',
    localPrincipalDigest: 'a'.repeat(64),
    sourceId: 'src-cold',
  }));

  // Plug with sessionWatchDirs + unboundSessionIds that checks sessionsDir for *.json.
  fs.writeFileSync(path.join(plugs, 'watch-plug.cjs'), `
    'use strict';
    const fs = require('node:fs');
    const dir = ${JSON.stringify(sessionsDir)};
    module.exports = {
      desktop: {
        places: () => [],
        configRoot: () => ${JSON.stringify(cfg)},
        installerArgs: () => [],
        sessionWatchDirs: () => [dir],
        unboundSessionIds: () => fs.readdirSync(dir).filter(n => n.endsWith('.json')).map(n => n.slice(0, -5)),
      },
    };
  `);

  const started = [];
  const connector = createCentralConnector({
    stateRoot,
    homeDir: base,
    env: {},
    plugsDirs: [plugs],
    plugNames: ['watch'],
    disableWatchdog: true,
    createMail: (args) => {
      started.push(args);
      return { async start() {}, async stop() {} };
    },
    execute: async () => ({ stdout: '{}', exitCode: 0 }),
  });

  const mod = connector.descriptor.create();
  await mod.start();
  try {
    assert.equal(started.length, 0, 'no session file yet -> waiting_for_agent');
    assert.equal(mod.health().mail.state, 'waiting_for_agent');

    // A live unbound desktop session appears on disk -> fs.watch triggers startMail()!
    fs.writeFileSync(path.join(sessionsDir, S1 + '.json'), JSON.stringify({ sessionId: S1 }));
    for (let i = 0; i < 40 && started.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(started.length, 1, 'session file appearance started mail receiver via fs.watch');
    assert.ok(started[0].agentSync, 'agentSync passed to createNodeMail');
  } finally {
    await mod.stop();
  }
});

test('end-to-end SSE agent_binding_updated for connection-source_<uuid> registers on Doorbell, advertises in /catchup capabilities, and wakes idle session', async (t) => {
  const net = require('node:net');
  const crypto = require('node:crypto');
  const { createDesktopAgentSync } = require('../../lib/nlc-node/desktop-agents.cjs');
  const PLUGS = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
  const CONN_AGENT = 'connection-source_aaaa4444-4444-4444-8444-444444444444';
  const HOST = 'local_88888888-8888-4888-8888-888888888888';
  const TOKEN = 'peer-token-0123456789abcdef';

  const dir = tmpDir(t, 'nlc-conn-e2e-');
  const stateRoot = path.join(dir, 'state');
  const socketPath = process.platform === 'win32'
    ? '\\\\.\\pipe\\LOCAL\\cc-msg-' + crypto.randomBytes(8).toString('hex')
    : path.join(dir, 'cc-msg-' + crypto.randomBytes(4).toString('hex') + '.sock');
  const sessionsDir = path.join(dir, '.claude', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const procStart = '134419391583791121';
  const pidDomain = process.platform + ':conn-e2e';
  fs.writeFileSync(path.join(sessionsDir, process.pid + '.json'), JSON.stringify({
    pid: process.pid, sessionId: S1, cwd: dir, startedAt: Date.now(), procStart, version: '2.1.355',
    peerProtocol: 1, kind: 'interactive', entrypoint: 'claude-desktop', hostSessionId: HOST, pidDomain,
    messagingSocketPath: socketPath, name: 'Connected Atlas', status: 'idle',
  }));
  const digest = crypto.createHash('sha256').update(socketPath.toLowerCase()).digest('hex');
  fs.writeFileSync(path.join(sessionsDir, process.pid + '.' + digest + '.key'), JSON.stringify({
    peerToken: TOKEN, procStartFt: procStart, pidDomain,
  }));

  const received = [];
  const server = net.createServer((socket) => {
    let text = '';
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('end', () => {
      const [auth, frame] = text.split('\n');
      if (JSON.parse(auth).token === TOKEN) received.push(JSON.parse(frame));
    });
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const env = { NLC_WAKE_NODE: process.execPath, HOME: dir, USERPROFILE: dir, NLC_DESKTOP_HOOKS_DIR: path.join(dir, 'no-hooks') };
  const rawDoorbell = createDoorbell({ stateRoot });
  const agentSync = createDesktopAgentSync({
    doorbell: rawDoorbell,
    homeDir: dir,
    env,
    plugsDirs: [PLUGS],
    stateRoot,
    windowMs: 0,
  });
  const doorbell = agentSync.wrap(rawDoorbell);

  const catchUpCaps = [];
  let mailOpts = null;
  const mail = createNodeMail({
    stateRoot,
    credential: {
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: 'tok',
      localPrincipalDigest: 'a'.repeat(64),
    },
    doorbell,
    portBus: { subscribe: () => () => {} },
    agentSync,
    plugsDirs: [PLUGS],
    refreshDebounceMs: 10,
    install: (opts) => {
      mailOpts = opts;
      const provider = createProvider({
        credential: opts.credential,
        admit: () => true,
        receiver: 'node',
        capabilities: () => opts.directory().map((b) => ({ id: b.agentId, runtime: b.runtime, modes: b.mailCapabilities })),
        onStreamEvent: opts.onStreamEvent,
        onSessionBindings: opts.onSessionBindings,
        onRoster: opts.onRoster,
        unboundSessionIds: opts.unboundSessionIds,
        fetchImpl: async (url, init = {}) => {
          const u = new URL(String(url));
          if (u.pathname.endsWith('/runtime/agentmail/stream')) {
            const encoder = new TextEncoder();
            const frames = [
              'event: agent_binding_updated\ndata: ' + JSON.stringify({ sessionId: S1, agentId: CONN_AGENT, agentName: 'Connected Atlas' }) + '\n\n',
              'event: mail\nid: cur-1\ndata: {"cursor":"cur-1","events":[]}\n\n',
            ];
            return { ok: true, status: 200, body: { async *[Symbol.asyncIterator]() { for (const f of frames) yield encoder.encode(f); } } };
          }
          if (u.pathname.endsWith('/runtime/agentmail/roster')) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [{ id: CONN_AGENT, localHandles: [S1] }] }) };
          }
          if (u.pathname.endsWith('/runtime/agentmail/session-bindings')) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, bindings: [{ sessionId: S1, agentId: CONN_AGENT }] }) };
          }
          if (u.pathname.endsWith('/runtime/agentmail/catchup')) {
            catchUpCaps.push(JSON.parse(init.body).capabilities);
            return { ok: true, status: 200, text: async () => JSON.stringify({ cursor: 'cur-1', events: [], hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } }) };
          }
          throw new Error('Unexpected fetch: ' + url);
        },
      });
      return {
        provider,
        installation: { receiver: { recover: async () => {}, drain: async () => {}, refresh: () => {} } },
        async stop() {},
      };
    },
  });

  try {
    for await (const _page of mail.provider.stream({ cursor: 'cur-0' })) { /* consume */ }
    const entry = rawDoorbell.list().find((e) => e.agentId === CONN_AGENT);
    assert.ok(entry, 'connection-source_* registered on Doorbell after SSE agent_binding_updated');
    assert.equal(entry.sessionId, S1);

    await mail.provider.catchUp({ cursor: 'cur-1' });
    assert.ok(catchUpCaps[0].some((c) => c.id === CONN_AGENT), '/catchup capabilities advertise connection-source_*');

    // Ring Doorbell end-to-end -> wakes idle Claude Desktop socket with priority: 'now'
    const rung = await doorbell.ring({ agentId: CONN_AGENT, message: 'wake via doorbell', metadata: {} });
    assert.equal(rung.ok, true, rung.error);
    assert.equal(received.length, 1);
    assert.equal(received[0].message.content, 'wake via doorbell');
    assert.equal(received[0].priority, 'now');
    assert.ok(mailOpts);
  } finally {
    await mail.stop();
  }
});

test('post-submit stall reports /runtime/agentmail/blocked (agent_cannot_start_turn / no_live_session), skips when busy, clears on receipt, canonicalizes recipientId, and retries after transient POST failure', async (t) => {
  const CONN_AGENT = 'connection-source_aaaa4444-4444-4444-8444-444444444444';
  const root = tmpDir(t, 'nlc-stall-blocked-');
  const transcriptFile = path.join(root, S1 + '.jsonl');
  fs.writeFileSync(transcriptFile, '');

  const blockedCalls = [];
  let failNextBlocked = null;
  let doorbellEntries = [{ agentId: CONN_AGENT, plug: 'claude', sessionId: S1, receiptFile: transcriptFile, registeredAt: '2026-12-01T00:00:00.000Z' }];
  let inspectedState = { alive: true, busy: false, idle: true };
  let opts;

  const mail = createNodeMail({
    stateRoot: root,
    credential: {},
    doorbell: {
      list: () => doorbellEntries,
      listCached: () => doorbellEntries,
      ring: async () => ({ ok: true }),
    },
    portBus: { subscribe: () => () => {} },
    blockedStallMs: 40,
    inspectSessionState: async () => inspectedState,
    install: (o) => {
      opts = o;
      return {
        provider: {
          blocked: async (payload) => {
            blockedCalls.push(payload);
            if (failNextBlocked) {
              const err = failNextBlocked;
              failNextBlocked = null;
              throw err;
            }
            return { ok: true };
          },
        },
        installation: { receiver: { recover: async () => {}, drain: async () => {} } },
        async stop() {},
      };
    },
  });

  try {
    // 1) Row addressed by session UUID S1 -> canonicalized to CONN_AGENT!
    //    Transient 500 on first /blocked POST clears dedupe cache so next stall retry succeeds.
    const row1 = makeRow(101, S1);
    const marker1 = markerFor(S1, row1.filename, row1.digest);
    failNextBlocked = Object.assign(new Error('HTTP 500'), { status: 500 });
    await opts.submit({ row: row1, content: { marker: marker1, prompt: 'm1' }, binding: { agentId: S1 } });
    await new Promise((r) => setTimeout(r, 90));
    assert.deepEqual(blockedCalls, [{ recipientId: CONN_AGENT, reason: 'agent_cannot_start_turn', clear: false }]);

    // Because first POST failed transiently (500), dedupe entry must be cleared so a second stall reports again!
    const row2 = makeRow(102, S1);
    const marker2 = markerFor(S1, row2.filename, row2.digest);
    await opts.submit({ row: row2, content: { marker: marker2, prompt: 'm2' }, binding: { agentId: S1 } });
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(blockedCalls.length, 2, 'retry after transient 500 must not be suppressed by dedupe cache');
    assert.deepEqual(blockedCalls[1], { recipientId: CONN_AGENT, reason: 'agent_cannot_start_turn', clear: false });

    // 2) When receipt arrives -> clears blocked with canonical CONN_AGENT!
    fs.appendFileSync(transcriptFile, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), text: marker2 }) + '\n');
    const proof = await opts.observe({ row: row2, marker: marker2 });
    assert.ok(proof, 'receipt observed');
    assert.deepEqual(blockedCalls[2], { recipientId: CONN_AGENT, reason: 'other', clear: true });

    // 3) When session is explicitly BUSY -> must NOT emit agent_cannot_start_turn!
    inspectedState = { alive: true, busy: true, idle: false };
    const row3 = makeRow(103, CONN_AGENT);
    const marker3 = markerFor(CONN_AGENT, row3.filename, row3.digest);
    await opts.submit({ row: row3, content: { marker: marker3, prompt: 'm3' }, binding: { agentId: CONN_AGENT } });
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(blockedCalls.length, 3, 'busy session must NOT emit agent_cannot_start_turn');

    // 4) When session is GONE (unregistered from doorbell) -> emits no_live_session!
    inspectedState = { alive: true, busy: false, idle: true };
    const row4 = makeRow(104, CONN_AGENT);
    const marker4 = markerFor(CONN_AGENT, row4.filename, row4.digest);
    await opts.submit({ row: row4, content: { marker: marker4, prompt: 'm4' }, binding: { agentId: CONN_AGENT } });
    doorbellEntries = [];
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(blockedCalls.length, 4);
    assert.deepEqual(blockedCalls[3], { recipientId: CONN_AGENT, reason: 'no_live_session', clear: false });
  } finally {
    await mail.stop();
  }

  // 5) Real agentSync + claude-plug inspectSessionState wiring: busy session (<pid>.json status:'busy') skips blocked; idle session reports agent_cannot_start_turn!
  const { createDesktopAgentSync } = require('../../lib/nlc-node/desktop-agents.cjs');
  const crypto = require('node:crypto');
  const PLUGS = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
  const dir = tmpDir(t, 'nlc-stall-plug-');
  const stateRoot2 = path.join(dir, 'state');
  const sessionsDir = path.join(dir, '.claude', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const socketPath = process.platform === 'win32'
    ? '\\\\.\\pipe\\LOCAL\\cc-msg-' + crypto.randomBytes(8).toString('hex')
    : path.join(dir, 'cc-msg-' + crypto.randomBytes(4).toString('hex') + '.sock');
  const procStart = '134419391583791121';
  const pidDomain = process.platform + ':stall-plug';
  const writeSessionStatus = (status) => {
    fs.writeFileSync(path.join(sessionsDir, process.pid + '.json'), JSON.stringify({
      pid: process.pid, sessionId: S1, cwd: dir, startedAt: Date.now(), procStart, version: '2.1.355',
      peerProtocol: 1, kind: 'interactive', entrypoint: 'claude-desktop', hostSessionId: 'local_88888888-8888-4888-8888-888888888888', pidDomain,
      messagingSocketPath: socketPath, name: 'Connected Atlas', status,
    }));
  };
  writeSessionStatus('busy');
  const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credsDir, { recursive: true });
  fs.writeFileSync(path.join(credsDir, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: { [CONN_AGENT]: { id: CONN_AGENT, runtime: 'claude', linkedSessionId: S1, updatedAt: new Date().toISOString() } },
  }));
  const rawBell = createDoorbell({ stateRoot: stateRoot2 });
  const sync2 = createDesktopAgentSync({
    doorbell: rawBell,
    homeDir: dir,
    env: { NLC_WAKE_NODE: process.execPath, HOME: dir, USERPROFILE: dir },
    plugsDirs: [PLUGS],
    stateRoot: stateRoot2,
    windowMs: 0,
  });
  sync2.sync();
  const realBlocked = [];
  let opts2;
  const mail2 = createNodeMail({
    stateRoot: stateRoot2,
    credential: {},
    doorbell: { ...sync2.wrap(rawBell), ring: async () => ({ ok: true }) },
    portBus: { subscribe: () => () => {} },
    agentSync: sync2,
    plugsDirs: [PLUGS],
    blockedStallMs: 40,
    install: (o) => {
      opts2 = o;
      return {
        provider: { blocked: async (p) => { realBlocked.push(p); return { ok: true }; } },
        installation: { receiver: { recover: async () => {}, drain: async () => {} } },
        async stop() {},
      };
    },
  });
  try {
    const rBusy = makeRow(105, CONN_AGENT);
    await opts2.submit({ row: rBusy, content: { marker: markerFor(CONN_AGENT, rBusy.filename, rBusy.digest), prompt: 'busy' }, binding: { agentId: CONN_AGENT } });
    await new Promise((r) => setTimeout(r, 90));
    assert.deepEqual(realBlocked, [], 'real busy session inspected via agentSync must not report agent_cannot_start_turn');

    writeSessionStatus('idle');
    const rIdle = makeRow(106, CONN_AGENT);
    await opts2.submit({ row: rIdle, content: { marker: markerFor(CONN_AGENT, rIdle.filename, rIdle.digest), prompt: 'idle' }, binding: { agentId: CONN_AGENT } });
    await new Promise((r) => setTimeout(r, 90));
    assert.deepEqual(realBlocked, [{ recipientId: CONN_AGENT, reason: 'agent_cannot_start_turn', clear: false }]);
  } finally {
    await mail2.stop();
  }
});

test('busy session re-arms stall check until idle, submit() does not clear stall blocks without receipt, and transient clear failure retries', async (t) => {
  const CONN_AGENT = 'connection-source_aaaa4444-4444-4444-8444-444444444444';
  const root = tmpDir(t, 'nlc-stall-rearm-');
  const transcriptFile = path.join(root, S1 + '.jsonl');
  fs.writeFileSync(transcriptFile, '');

  const blockedCalls = [];
  let failNextClear = null;
  let inspectedState = { alive: true, busy: true, idle: false };
  let opts;

  const mail = createNodeMail({
    stateRoot: root,
    credential: {},
    doorbell: {
      list: () => [{ agentId: CONN_AGENT, plug: 'claude', sessionId: S1, receiptFile: transcriptFile, registeredAt: '2026-12-01T00:00:00.000Z' }],
      listCached: () => [{ agentId: CONN_AGENT, plug: 'claude', sessionId: S1, receiptFile: transcriptFile, registeredAt: '2026-12-01T00:00:00.000Z' }],
      ring: async () => ({ ok: true }),
    },
    portBus: { subscribe: () => () => {} },
    blockedStallMs: 40,
    inspectSessionState: async () => inspectedState,
    install: (o) => {
      opts = o;
      return {
        provider: {
          blocked: async (payload) => {
            blockedCalls.push(payload);
            if (payload.clear === true && failNextClear) {
              const err = failNextClear;
              failNextClear = null;
              throw err;
            }
            return { ok: true };
          },
        },
        installation: { receiver: { recover: async () => {}, drain: async () => {} } },
        async stop() {},
      };
    },
  });

  try {
    // Finding 1: session is busy at first blockedStallMs -> 0 /blocked emitted -> transitions to idle without receipt -> re-armed timer emits agent_cannot_start_turn!
    const row1 = makeRow(201, CONN_AGENT);
    const marker1 = markerFor(CONN_AGENT, row1.filename, row1.digest);
    await opts.submit({ row: row1, content: { marker: marker1, prompt: 'm1' }, binding: { agentId: CONN_AGENT } });
    await new Promise((r) => setTimeout(r, 65));
    assert.deepEqual(blockedCalls, [], 'busy at first blockedStallMs emits 0 blocked calls');

    inspectedState = { alive: true, busy: false, idle: true };
    await new Promise((r) => setTimeout(r, 90));
    assert.deepEqual(blockedCalls, [{ recipientId: CONN_AGENT, reason: 'agent_cannot_start_turn', clear: false }], 're-armed stall emits agent_cannot_start_turn once session turns idle');

    // Finding 2: a 2nd mail whose doorbell.ring() exits 0 must NOT emit clear:true for a stall-reported block!
    const row2 = makeRow(202, CONN_AGENT);
    const marker2 = markerFor(CONN_AGENT, row2.filename, row2.digest);
    await opts.submit({ row: row2, content: { marker: marker2, prompt: 'm2' }, binding: { agentId: CONN_AGENT } });
    assert.equal(blockedCalls.length, 1, 'submit() ring ok must not prematurely clear stall-reported block');

    // Finding 5: when clear:true fails transiently (503), reportedBlocked restores entry so next receipt retries clear:true!
    failNextClear = Object.assign(new Error('HTTP 503'), { status: 503 });
    fs.appendFileSync(transcriptFile, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), text: marker1 }) + '\n');
    const proof1 = await opts.observe({ row: row1, marker: marker1 });
    assert.ok(proof1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(blockedCalls.length, 2);
    assert.deepEqual(blockedCalls[1], { recipientId: CONN_AGENT, reason: 'other', clear: true });

    // Next receipt retries clear:true and succeeds!
    fs.appendFileSync(transcriptFile, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), text: marker2 }) + '\n');
    const proof2 = await opts.observe({ row: row2, marker: marker2 });
    assert.ok(proof2);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(blockedCalls.length, 3, 'transient clear failure restored reportedBlocked so next receipt retried clear:true');
    assert.deepEqual(blockedCalls[2], { recipientId: CONN_AGENT, reason: 'other', clear: true });
  } finally {
    await mail.stop();
  }
});

test('agentSync.inspectSessionState prefers exact agentId match over stale sessionId and returns null when omitted from non-exhaustive scan', async (t) => {
  const { createDesktopAgentSync } = require('../../lib/nlc-node/desktop-agents.cjs');
  const CONN_AGENT = 'connection-source_aaaa4444-4444-4444-8444-444444444444';
  const base = tmpDir(t, 'nlc-inspect-prio-');
  const plugsDir = path.join(base, 'plugs');
  const stateRoot = path.join(base, 'state');
  fs.mkdirSync(plugsDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  // Mock plug returning S1 (busy, belongs to OTHER agent) BEFORE S2 (idle, belongs to CONN_AGENT)
  fs.writeFileSync(path.join(plugsDir, 'mock-plug.cjs'), `
    'use strict';
    module.exports = {
      desktop: {
        inspectSessions: () => [
          { agentId: 'other-agent', sessionId: ${JSON.stringify(S1)}, isSubagent: false, sessionAlive: true, isBusy: true, isIdle: false },
          { agentId: ${JSON.stringify(CONN_AGENT)}, sessionId: ${JSON.stringify(S2)}, isSubagent: false, sessionAlive: true, isBusy: false, isIdle: true },
        ],
      },
    };
  `);
  const bell = createDoorbell({ stateRoot });
  const sync = createDesktopAgentSync({ doorbell: bell, homeDir: base, env: {}, plugsDirs: [plugsDir], stateRoot });

  // Stale doorbell sessionId=S1 with agentId=CONN_AGENT must match CONN_AGENT (idle), NOT other-agent (busy)!
  const st = await sync.inspectSessionState({ agentId: CONN_AGENT, sessionId: S1, plug: 'mock' });
  assert.deepEqual(st, { alive: true, busy: false, idle: true });

  // Omitted agent/session returns null (indeterminate on potentially non-exhaustive scan), NOT { alive: false }
  const missing = await sync.inspectSessionState({ agentId: 'unseen-agent', sessionId: '99999999-9999-4999-8999-999999999999', plug: 'mock' });
  assert.equal(missing, null);
});
