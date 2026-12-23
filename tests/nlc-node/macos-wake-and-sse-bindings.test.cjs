'use strict';
// REPA-2026-12-24-02: End-to-end regression suite for macOS wake hardening, exit-code/notSubmitted semantics,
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
      return { sessionId: S2, nativeSessionId: S2 };
    },
    observe: async ({ binding }) => (binding.sessionId === S2 ? { agentId: AGENT, filename: row.filename, digest: row.digest, marker, receivedAt: new Date().toISOString() } : null),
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
    submit: async () => ({ sessionId: S2, nativeSessionId: S2, nativeTranscriptPath: rf2 }),
    observe: async ({ binding }) => {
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
