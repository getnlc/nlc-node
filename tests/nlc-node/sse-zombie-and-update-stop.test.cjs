'use strict';
// Regression tests for SSE half-open/zombie socket recovery, wake recovery + session-bindings + catchup,
// transport header/body timeouts & pool reset, macOS supervisor ProcessType, and installer user-stopped.json cleanup.

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const { createReceiver } = require(path.join(ROOT, 'lib', 'carrier-receiver.cjs'));
const { createProvider, createKeepAliveFetch } = require(path.join(ROOT, 'lib', 'carrier-receiver-provider.cjs'));
const { createInstallation } = require(path.join(ROOT, 'lib', 'carrier-receiver-delivery.cjs'));
const { createCentralConnector } = require(path.join(ROOT, 'lib', 'nlc-node', 'central.cjs'));
const { createNodeMail } = require(path.join(ROOT, 'lib', 'nlc-node', 'mail.cjs'));
const { createDoorbell } = require(path.join(ROOT, 'lib', 'nlc-node', 'doorbell.cjs'));
const { createConnection } = require(path.join(ROOT, 'lib', 'nlc-node', 'connection.cjs'));
const { createNodeApp } = require(path.join(ROOT, 'lib', 'nlc-node', 'app.cjs'));
const { macosSupervisorPlan } = require(path.join(ROOT, 'lib', 'nlc-node', 'platform-adapters.cjs'));
const { run: runRuntime } = require(path.join(ROOT, 'lib', 'nlc-node', 'runtime.cjs'));
const { requestStop, resolveStoppedState, userStoppedPath } = require(path.join(ROOT, 'lib', 'nlc-node', 'local-state.cjs'));
const { markerFor } = require(path.join(ROOT, 'lib', 'agent-mail-memo-delivery.cjs'));

const AGENT_ID = 'agent-alpha';
const SESSION_ID = 'session-alpha-1';
const DIGEST_HEX = 'a'.repeat(64);
const TEST_CREDENTIAL = {
  runtimeExchangeUrl: 'https://central.example/runtime/event',
  runtimeInstallationToken: 'test-token-value',
  localPrincipalDigest: DIGEST_HEX,
};

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function hex64(n) {
  return n.toString(16).padStart(64, '0');
}

function makeEventRow(n, recipientId = AGENT_ID) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  return {
    version: 1,
    eventId: 'ev-sse-' + n,
    cursor: 'cur-sse-' + n,
    recipientId,
    filename: `${stamp}_mail-${n}.json`,
    digest: hex64(n + 700),
    mode: 'agentmail',
    expiresAt: null,
  };
}

async function waitFor(predicate, { timeoutMs = 4000, stepMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(predicate());
}

test('1. silent HTTP SSE stream (200 headers + 0 body bytes) rotates on quietCatchUpMs, closes TCP socket, runs catchup and reconnects', async (t) => {
  const dir = tmpDir(t, 'nlc-sse-silent-');
  let streamOpens = 0;
  let streamSocketCloses = 0;
  let catchUpCalls = 0;
  const queuedEvent = makeEventRow(1);
  const delivered = [];

  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/runtime/agentmail/stream')) {
      streamOpens++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.flushHeaders();
      // Intentionally send 0 body bytes (matches Central quiet stream contract).
      res.on('close', () => { streamSocketCloses++; });
      return;
    }
    if (req.url.startsWith('/runtime/agentmail/catchup')) {
      catchUpCalls++;
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {};
        const events = catchUpCalls === 2 ? [queuedEvent] : [];
        const cursor = catchUpCalls === 2 ? queuedEvent.cursor : (parsed.cursor || 'cur-0');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          cursor,
          events,
          hasMore: false,
          scanned: events.length,
          mailReconcile: { hasMore: false, cursor: null },
        }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const kaFetch = createKeepAliveFetch();
  t.after(async () => {
    kaFetch.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const provider = createProvider({
    credential: TEST_CREDENTIAL,
    receiver: 'node',
    admit: () => true,
    fetchImpl: (url, init) => {
      const u = new URL(String(url));
      return kaFetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, init);
    },
  });

  const inst = createInstallation({
    stateFile: path.join(dir, 'delivery.json'),
    memoFile: path.join(dir, 'memo.json'),
    provider,
    native: {
      admit: () => true,
      async dispatch(row) { delivered.push(row.eventId); },
    },
    memoDependencies: {},
    resolveNativeIdentity: async () => null,
    receiverOptions: { receiver: 'node', retryMs: 20, quietCatchUpMs: 120, stopMs: 2000 },
  });
  await inst.handoff('poll', 'push', 1);
  inst.receiver.start();
  try {
    assert.equal(await waitFor(() => streamOpens >= 2 && catchUpCalls >= 2 && streamSocketCloses >= 1 && delivered.length === 1), true,
      `expected silent stream rotation: streamOpens=${streamOpens} catchUpCalls=${catchUpCalls} closes=${streamSocketCloses} delivered=${delivered.length}`);
    assert.deepEqual(delivered, [queuedEvent.eventId]);
    assert.deepEqual(inst.receiver.stats().errors, {}, 'clean quiet stream rotation must record 0 stream errors');
  } finally {
    await inst.stop();
  }
});

test('2. broken hanging async iterator ignoring AbortSignal cannot wedge createReceiver', async () => {
  let streamOpens = 0;
  let catchUpCalls = 0;
  let returnCalls = 0;

  const rx = createReceiver({
    receiver: 'node',
    retryMs: 20,
    quietCatchUpMs: 80,
    stopMs: 1000,
    catchUp: async ({ cursor }) => {
      catchUpCalls++;
      return { events: [], cursor: cursor || 'cur-0', hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } };
    },
    stream: async () => {
      streamOpens++;
      // Intentionally ignores signal completely; both next() and return() hang forever.
      return {
        [Symbol.asyncIterator]() {
          return {
            next() { return new Promise(() => {}); },
            return() { returnCalls++; return new Promise(() => {}); },
          };
        },
      };
    },
    stage: async () => {},
    loadCursor: async () => 'cur-0',
    saveCursor: async () => {},
    admit: () => true,
    dispatch: async () => {},
    listStaged: async () => [],
    getOwnership: () => ({ owner: 'push', generation: 1 }),
  });

  rx.start();
  try {
    assert.equal(await waitFor(() => streamOpens >= 2 && catchUpCalls >= 2, { timeoutMs: 2000 }), true,
      `expected Promise.race to break hanging iterator: streamOpens=${streamOpens} catchUpCalls=${catchUpCalls}`);
    assert.ok(returnCalls >= 1, 'fire-and-forget iter.return() should be invoked on abort');
    assert.deepEqual(rx.stats().errors, {}, 'clean rotation out of hanging iterator must record 0 stream errors');
  } finally {
    await rx.stop();
  }
});

test('3. continuous stream traffic resetting lastPageAt still rotates on maxStreamLifetimeMs and provider.stream enforces maxStreamMs', async (t) => {
  let streamOpens = 0;
  let catchUpCalls = 0;
  const abortCodes = [];
  let pageSeq = 0;

  const rx = createReceiver({
    receiver: 'node',
    retryMs: 20,
    quietCatchUpMs: 10_000,
    maxStreamLifetimeMs: 120,
    stopMs: 1500,
    catchUp: async ({ cursor }) => {
      catchUpCalls++;
      return { events: [], cursor: cursor || 'cur-0', hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } };
    },
    stream: async function* ({ signal }) {
      streamOpens++;
      signal.addEventListener('abort', () => { abortCodes.push(signal.reason?.code || null); }, { once: true });
      while (!signal.aborted) {
        await new Promise((r) => setTimeout(r, 25));
        if (signal.aborted) break;
        pageSeq++;
        yield { events: [], cursor: 'cur-live-' + pageSeq };
      }
      throw signal.reason;
    },
    stage: async () => {},
    loadCursor: async () => 'cur-0',
    saveCursor: async () => {},
    admit: () => true,
    dispatch: async () => {},
    listStaged: async () => [],
    getOwnership: () => ({ owner: 'push', generation: 1 }),
  });

  rx.start();
  try {
    assert.equal(await waitFor(() => streamOpens >= 2 && catchUpCalls >= 2, { timeoutMs: 2500 }), true,
      `expected maxStreamLifetimeMs rotation despite live pages: streamOpens=${streamOpens} catchUpCalls=${catchUpCalls}`);
    assert.ok(abortCodes.includes('MAX_STREAM_LIFETIME'), `expected MAX_STREAM_LIFETIME abort code, got ${JSON.stringify(abortCodes)}`);
    assert.deepEqual(rx.stats().errors, {}, 'maxStreamLifetimeMs rotation must record 0 stream errors');
  } finally {
    await rx.stop();
  }

  // Also prove direct provider.stream({ maxStreamMs }) self-aborts and closes underlying HTTP socket.
  let serverClosed = false;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.flushHeaders();
    res.on('close', () => { serverClosed = true; });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const kaFetch = createKeepAliveFetch();
  t.after(async () => {
    kaFetch.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const provider = createProvider({
    credential: TEST_CREDENTIAL,
    receiver: 'node',
    admit: () => true,
    fetchImpl: (url, init) => {
      const u = new URL(String(url));
      return kaFetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, init);
    },
  });

  await assert.rejects(async () => {
    for await (const _page of provider.stream({ cursor: 'cur-0', maxStreamMs: 80 })) {
      // waits for maxStreamMs timeout
    }
  }, (err) => err && err.code === 'MAX_STREAM_LIFETIME');
  assert.equal(await waitFor(() => serverClosed, { timeoutMs: 1000 }), true, 'provider.stream maxStreamMs must close server socket');
});

test('4. receiver wakeGapMs clock jump & wake() reset transport, invoke onWakeRefresh, abort with WAKE_RECOVERY, and wake backoff sleep', async () => {
  let fakeNow = 1_700_000_000_000;
  let resetCalls = 0;
  let wakeRefreshCalls = 0;
  let catchUpCalls = 0;
  let streamOpens = 0;
  const abortCodes = [];
  let failStreamOnce = false;

  const rx = createReceiver({
    receiver: 'node',
    retryMs: 25,
    quietCatchUpMs: 300_000,
    wakeGapMs: 15_000,
    stopMs: 1500,
    now: () => fakeNow,
    resetTransport: () => { resetCalls++; },
    onWakeRefresh: () => { wakeRefreshCalls++; },
    catchUp: async ({ cursor }) => {
      catchUpCalls++;
      return { events: [], cursor: cursor || 'cur-0', hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } };
    },
    stream: async function* ({ signal }) {
      streamOpens++;
      if (failStreamOnce) {
        failStreamOnce = false;
        throw Object.assign(new Error('transient 401'), { status: 401 });
      }
      signal.addEventListener('abort', () => { abortCodes.push(signal.reason?.code || null); }, { once: true });
      await new Promise((_res, rej) => {
        if (signal.aborted) rej(signal.reason);
        else signal.addEventListener('abort', () => rej(signal.reason), { once: true });
      });
    },
    stage: async () => {},
    loadCursor: async () => 'cur-0',
    saveCursor: async () => {},
    admit: () => true,
    dispatch: async () => {},
    listStaged: async () => [],
    getOwnership: () => ({ owner: 'push', generation: 1 }),
  });

  rx.start();
  try {
    assert.equal(await waitFor(() => streamOpens === 1 && catchUpCalls === 1), true);
    // Simulate a 20s sleep clock jump (> wakeGapMs 15s, << quietCatchUpMs 300s).
    fakeNow += 20_000;
    assert.equal(await waitFor(() => streamOpens >= 2 && catchUpCalls >= 2, { timeoutMs: 2000 }), true,
      `clock jump must trigger immediate wake recovery: streamOpens=${streamOpens} catchUpCalls=${catchUpCalls}`);
    assert.ok(resetCalls >= 1, 'resetTransport must be called on wake clock jump');
    assert.ok(wakeRefreshCalls >= 1, 'onWakeRefresh must be called on wake clock jump');
    assert.ok(abortCodes.includes('WAKE_RECOVERY'), `expected WAKE_RECOVERY abort code, got ${JSON.stringify(abortCodes)}`);
    assert.deepEqual(rx.stats().errors, {}, 'wake recovery must not record a stream error');
  } finally {
    await rx.stop();
  }

  // Also test wake() interrupts a long backoff sleep immediately.
  let sleepCatchUps = 0;
  let sleepStreamOpens = 0;
  let rejectFirst = true;
  const rxBackoff = createReceiver({
    receiver: 'node',
    retryMs: 5000,
    quietCatchUpMs: 300_000,
    stopMs: 1500,
    catchUp: async ({ cursor }) => {
      sleepCatchUps++;
      return { events: [], cursor: cursor || 'cur-0', hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } };
    },
    stream: async function* ({ signal }) {
      sleepStreamOpens++;
      if (rejectFirst) {
        rejectFirst = false;
        throw new Error('offline during sleep');
      }
      await new Promise((_res, rej) => {
        if (signal.aborted) rej(signal.reason);
        else signal.addEventListener('abort', () => rej(signal.reason), { once: true });
      });
    },
    stage: async () => {},
    loadCursor: async () => 'cur-0',
    saveCursor: async () => {},
    admit: () => true,
    dispatch: async () => {},
    listStaged: async () => [],
    getOwnership: () => ({ owner: 'push', generation: 1 }),
  });

  rxBackoff.start();
  try {
    assert.equal(await waitFor(() => sleepStreamOpens === 1), true);
    await new Promise((r) => setTimeout(r, 30));
    const t0 = Date.now();
    rxBackoff.wake();
    assert.equal(await waitFor(() => sleepStreamOpens >= 2 && sleepCatchUps >= 2, { timeoutMs: 1000 }), true,
      'wake() must interrupt 5s backoff sleep immediately');
    assert.ok(Date.now() - t0 < 1500, 'wake() recovered far faster than 5s retryMs');
  } finally {
    await rxBackoff.stop();
  }
});

test('5. wake wiring: connection.cjs -> app.cjs -> central.cjs -> mail.cjs resets transport, refreshes session-bindings, runs catchup, and delivers mail queued during sleep', async (t) => {
  // 5a: Real HTTP server + createKeepAliveFetch + createCentralConnector -> service.notifyWake()
  const dir = tmpDir(t, 'nlc-wake-e2e-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const plugsDir = path.join(dir, 'plugs');
  fs.mkdirSync(plugsDir, { recursive: true });

  const queuedRow = makeEventRow(42, AGENT_ID);
  const queuedMarker = markerFor(AGENT_ID, queuedRow.filename, queuedRow.digest);
  let mailQueuedDuringSleep = false;
  let streamOpens = 0;
  let streamCloses = 0;
  let sessionBindingsCalls = 0;
  let catchUpCalls = 0;
  let rosterCalls = 0;
  const rungMessages = [];

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/runtime/agentmail/roster') {
      rosterCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ recipients: [{ id: AGENT_ID, agentHandle: AGENT_ID, localHandles: [SESSION_ID] }] }));
      return;
    }
    if (u.pathname === '/runtime/agentmail/session-bindings') {
      sessionBindingsCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, at: new Date().toISOString(), bindings: [{ sessionId: SESSION_ID, agentId: AGENT_ID, agentName: 'Alpha' }] }));
      return;
    }
    if (u.pathname === '/runtime/agentmail/catchup') {
      catchUpCalls++;
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {};
        const events = mailQueuedDuringSleep ? [queuedRow] : [];
        if (mailQueuedDuringSleep) mailQueuedDuringSleep = false;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          cursor: events.length ? queuedRow.cursor : (parsed.cursor || 'cur-init'),
          events,
          hasMore: false,
          scanned: events.length,
          mailReconcile: { hasMore: false, cursor: null },
        }));
      });
      return;
    }
    if (u.pathname === '/runtime/agentmail/content') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        recipientId: queuedRow.recipientId,
        filename: queuedRow.filename,
        digest: queuedRow.digest,
        marker: queuedMarker,
        prompt: 'Mail queued while asleep',
      }));
      return;
    }
    if (u.pathname === '/runtime/agentmail/stream') {
      streamOpens++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.flushHeaders();
      res.on('close', () => { streamCloses++; });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const kaFetch = createKeepAliveFetch();
  t.after(async () => {
    kaFetch.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  // Ring endpoint webhook server so doorbell.ring delivers cleanly without spawning child processes.
  const hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { rungMessages.push(JSON.parse(body)); } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  const hookPort = hookServer.address().port;
  t.after(async () => {
    hookServer.closeAllConnections?.();
    await new Promise((resolve) => hookServer.close(resolve));
  });

  const connector = createCentralConnector({
    stateRoot,
    homeDir: dir,
    env: {},
    plugsDirs: [plugsDir],
    plugNames: [],
    disableWatchdog: true,
    readMailCredentials: () => [TEST_CREDENTIAL],
    fetchImpl: (url, init) => {
      const u = new URL(String(url));
      return kaFetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, init);
    },
    execute: async () => ({ stdout: '{}', exitCode: 0 }),
  });

  await connector.service.handleDoorbell('register', {
    agentId: AGENT_ID,
    runtime: 'test-runtime',
    chatAnchor: SESSION_ID,
    mode: 'webhook',
    webhookUrl: `http://127.0.0.1:${hookPort}/ring`,
  });

  const mod = connector.descriptor.create();
  await mod.start();
  try {
    assert.equal(await waitFor(() => streamOpens >= 1 && catchUpCalls >= 1 && sessionBindingsCalls >= 1, { timeoutMs: 3000 }), true,
      `initial mail startup did not open stream: streamOpens=${streamOpens} catchUpCalls=${catchUpCalls} sessionBindingsCalls=${sessionBindingsCalls}`);
    const beforeBindings = sessionBindingsCalls;
    const beforeCatchUp = catchUpCalls;
    const beforeRoster = rosterCalls;

    // Queue mail during sleep and trigger wake!
    mailQueuedDuringSleep = true;
    assert.equal(typeof connector.service.notifyWake, 'function', 'central service must expose notifyWake()');
    connector.service.notifyWake('wake');

    assert.equal(await waitFor(() =>
      streamCloses >= 1 &&
      streamOpens >= 2 &&
      sessionBindingsCalls > beforeBindings &&
      catchUpCalls > beforeCatchUp &&
      rosterCalls > beforeRoster &&
      rungMessages.length >= 1, { timeoutMs: 3000 }), true,
      `wake recovery failed: closes=${streamCloses} opens=${streamOpens} bindings=${sessionBindingsCalls}/${beforeBindings} catchUp=${catchUpCalls}/${beforeCatchUp} rung=${rungMessages.length}`);
    assert.ok(rungMessages.some((m) => String(m.message || '').includes('Mail queued while asleep')));
  } finally {
    await mod.stop();
  }

  // 5b: connection.cjs invokes onWake on clock jump, wake event, and online event; app.cjs wires wake & reconnect into central.
  const events = new EventEmitter();
  const wakeReasons = [];
  let fakeNow = 1_700_000_000_000;
  const scheduled = [];
  const sockets = [];

  class FakeWebSocket {
    constructor() {
      sockets.push(this);
      queueMicrotask(() => {
        if (this.onopen) this.onopen();
        if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'node-auth-challenge' }) });
      });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === 'node-auth') {
        queueMicrotask(() => {
          if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'node-auth-ok' }) });
        });
      }
    }
    close() {}
  }

  const conn = createConnection({
    origin: 'https://server.example',
    tokenStore: {
      load: async () => ({ machineId: 'm-1', token: 't-1', expiresAt: new Date(fakeNow + 86400_000).toISOString() }),
      save: async () => {},
      clear: async () => {},
    },
    dispatcher: { handle: async () => ({ ok: true }) },
    WebSocketImpl: FakeWebSocket,
    events,
    now: () => fakeNow,
    setTimer: (fn, ms) => { const entry = { fn, ms, cleared: false }; scheduled.push(entry); return entry; },
    clearTimer: (entry) => { if (entry) entry.cleared = true; },
    keepaliveMs: 1000,
    onWake: (info) => wakeReasons.push(info?.reason || 'unknown'),
  });
  await conn.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(conn.status(), 'connected');

  events.emit('wake');
  events.emit('online');
  // Simulate sleep clock jump on keepalive timer:
  const kaTimer = scheduled.find((item) => !item.cleared && item.ms === 1000);
  assert.ok(kaTimer, 'keepalive timer must be scheduled');
  fakeNow += 30_000;
  kaTimer.fn();

  assert.deepEqual(wakeReasons, ['wake', 'online', 'clock-jump']);
  await conn.stop();

  // 5c: app.cjs wires wake event AND reconnect-after-offline into central mail notifyWake!
  const appDir = tmpDir(t, 'nlc-app-wake-');
  const appEvents = new EventEmitter();
  const appWakeReasons = [];
  const appSockets = [];
  class AppFakeWebSocket {
    constructor() {
      appSockets.push(this);
      queueMicrotask(() => {
        if (this.onopen) this.onopen();
        if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'node-auth-challenge' }) });
      });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === 'node-auth') {
        queueMicrotask(() => {
          if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'node-auth-ok' }) });
        });
      }
    }
    close() {}
  }

  const protector = { protect: async (b) => b, unprotect: async (b) => b };
  const tokenStorePath = path.join(appDir, 'node-token.bin');
  fs.writeFileSync(tokenStorePath, Buffer.from(JSON.stringify({
    machineId: 'm-app',
    token: 't-app',
    expiresAt: new Date(Date.now() + 86400_000).toISOString(),
  }), 'utf8'));

  // Seed one persisted self-registered doorbell entry BEFORE createNodeApp so createCentralConnector starts mail!
  const seedBell = createDoorbell({ stateRoot: appDir });
  seedBell.registerSelf({ agentId: AGENT_ID, runtime: 'test-runtime', chatAnchor: SESSION_ID, mode: 'webhook', webhookUrl: `http://127.0.0.1:${hookPort}/ring` });
  seedBell.close?.();

  const app = createNodeApp({
    stateRoot: appDir,
    homeDir: appDir,
    env: {},
    origin: 'https://server.example',
    protector,
    events: appEvents,
    WebSocketImpl: AppFakeWebSocket,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}', json: async () => ({}) }),
    installRaeaImpl: null,
    installSkydiveImpl: null,
    registerOpenskyMcpImpl: null,
    centralOptions: {
      plugNames: [],
      plugsDirs: [path.join(appDir, 'empty-plugs')],
      disableWatchdog: true,
      readMailCredentials: () => [TEST_CREDENTIAL],
      createMail: () => ({
        async start() {},
        async stop() {},
        notifyWake(reason) { appWakeReasons.push(reason || 'wake'); return true; },
      }),
    },
    centralConnectOptions: { ensure: async () => ({ ok: true }) },
  });

  await app.start();
  try {
    assert.equal(await waitFor(() => app.status() === 'connected', { timeoutMs: 2000 }), true);
    // Initial cold connect must NOT spuriously trigger wake!
    assert.deepEqual(appWakeReasons, []);

    // Emitting 'wake' triggers central mail notifyWake!
    appEvents.emit('wake');
    assert.equal(await waitFor(() => appWakeReasons.length >= 1, { timeoutMs: 1000 }), true);

    // Dropping WebSocket -> offline -> reconnect triggers notifyWake('reconnect')!
    const beforeCount = appWakeReasons.length;
    appSockets[appSockets.length - 1].onclose();
    assert.equal(app.status(), 'offline');
    app.connection.retry();
    assert.equal(await waitFor(() => app.status() === 'connected' && appWakeReasons.length > beforeCount, { timeoutMs: 2000 }), true,
      `expected reconnect-after-offline to invoke notifyWake, reasons=${JSON.stringify(appWakeReasons)}`);
    assert.ok(appWakeReasons.includes('reconnect'), `expected 'reconnect' in ${JSON.stringify(appWakeReasons)}`);
  } finally {
    await app.stop();
  }
});

test('6. createKeepAliveFetch enforces headerTimeoutMs on hanging TCP server, bodyTimeoutMs on hanging response body, and reset() purges idle freeSockets', async (t) => {
  // 6a: Real raw TCP server accepts connection and never sends HTTP headers.
  let tcpSocketClosed = false;
  const tcpSockets = new Set();
  const tcpServer = net.createServer((sock) => {
    tcpSockets.add(sock);
    sock.resume();
    sock.on('close', () => { tcpSockets.delete(sock); tcpSocketClosed = true; });
    sock.on('error', () => {});
  });
  await new Promise((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
  const tcpPort = tcpServer.address().port;
  const kaFetch = createKeepAliveFetch({ headerTimeoutMs: 5000 });
  t.after(async () => {
    kaFetch.close();
    for (const s of [...tcpSockets]) { try { s.destroy(); } catch {} }
    await new Promise((resolve) => tcpServer.close(resolve));
  });

  const t0 = Date.now();
  await assert.rejects(
    () => kaFetch(`http://127.0.0.1:${tcpPort}/never-answers`, { headerTimeoutMs: 80 }),
    (err) => err && err.code === 'HEADER_TIMEOUT' && err.transient === true,
  );
  assert.ok(Date.now() - t0 < 1500, 'HEADER_TIMEOUT must fire promptly');
  assert.equal(await waitFor(() => tcpSocketClosed, { timeoutMs: 1000 }), true, 'HEADER_TIMEOUT must destroy underlying TCP socket');

  // 6b: HTTP server sends headers + partial body and hangs -> bodyTimeoutMs aborts text() and closes socket.
  let bodyHangClosed = false;
  let keepAliveConnections = 0;
  let idleSocketClosed = false;
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/body-hang') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"partial":');
      res.on('close', () => { bodyHangClosed = true; });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', connection: 'keep-alive', 'keep-alive': 'timeout=30' });
    res.end(JSON.stringify({ ok: true }));
  });
  httpServer.keepAliveTimeout = 30000;
  httpServer.on('connection', (sock) => {
    keepAliveConnections++;
    if (keepAliveConnections === 1) sock.on('close', () => { idleSocketClosed = true; });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const httpPort = httpServer.address().port;
  t.after(async () => {
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => httpServer.close(resolve));
  });

  // 6c: keepAliveFetch.reset() purges idle freeSockets cleanly!
  assert.equal(typeof kaFetch.reset, 'function', 'createKeepAliveFetch must expose reset()');
  const r1 = await kaFetch(`http://127.0.0.1:${httpPort}/ok`);
  assert.equal(r1.ok, true);
  assert.deepEqual(await r1.json(), { ok: true });
  assert.equal(keepAliveConnections, 1);

  kaFetch.reset();
  assert.equal(await waitFor(() => idleSocketClosed, { timeoutMs: 1000 }), true, 'reset() must destroy idle keep-alive sockets');

  const r2 = await kaFetch(`http://127.0.0.1:${httpPort}/ok`);
  assert.equal(r2.ok, true);
  assert.deepEqual(await r2.json(), { ok: true });
  assert.equal(keepAliveConnections, 2, 'request after reset() must open a fresh TCP socket');

  // Now verify bodyTimeoutMs on hanging body:
  const hangRes = await kaFetch(`http://127.0.0.1:${httpPort}/body-hang`, { bodyTimeoutMs: 80 });
  await assert.rejects(
    () => hangRes.text(),
    (err) => err && err.code === 'BODY_TIMEOUT' && err.transient === true,
  );
  assert.equal(await waitFor(() => bodyHangClosed, { timeoutMs: 1000 }), true, 'BODY_TIMEOUT must close hanging response socket');
});

test('7. macOS supervisor plist uses ProcessType Interactive (preventing App Nap throttling)', () => {
  const plan = macosSupervisorPlan({ executablePath: '/Applications/NLC Node.app/Contents/MacOS/NLC Node Host', homeDirectory: '/Users/customer', uid: 501 });
  assert.match(plan.document, /<key>ProcessType<\/key><string>Interactive<\/string>/);
  assert.doesNotMatch(plan.document, /<key>ProcessType<\/key><string>Background<\/string>/);
});

test('8. macOS & Windows installers clear user-stopped.json before --install-supervision, copies match byte-for-byte, and runtime preserves genuine Quit', async (t) => {
  const shOneLine = fs.readFileSync(path.join(ROOT, 'installer', 'nlc-node', 'one-line', 'install.sh'));
  const shUi = fs.readFileSync(path.join(ROOT, 'ui', 'lib', 'node-install', 'install.sh'));
  assert.equal(Buffer.compare(shOneLine, shUi), 0, 'installer/nlc-node/one-line/install.sh and ui/lib/node-install/install.sh must be byte-for-byte identical');

  const shText = shOneLine.toString('utf8');
  const macSection = shText.slice(shText.indexOf('main() {'), shText.indexOf('linux_main() {'));
  const macStopIdx = macSection.indexOf('"$HOST_BIN" --stop');
  const macClearIdx = macSection.indexOf('rm -f "$BASE/user-stopped.json"');
  const macSupIdx = macSection.indexOf('"$HOST_BIN" --install-supervision');
  assert.ok(macStopIdx > 0, 'macOS install.sh must stop older Host');
  assert.ok(macClearIdx > macStopIdx, 'macOS install.sh must clear user-stopped.json after --stop');
  assert.ok(macClearIdx < macSupIdx, 'macOS install.sh must clear user-stopped.json before --install-supervision');

  const psOneLine = fs.readFileSync(path.join(ROOT, 'installer', 'nlc-node', 'one-line', 'install.ps1'));
  const psUi = fs.readFileSync(path.join(ROOT, 'ui', 'lib', 'node-install', 'install.ps1'));
  assert.equal(Buffer.compare(psOneLine, psUi), 0, 'installer/nlc-node/one-line/install.ps1 and ui/lib/node-install/install.ps1 must be byte-for-byte identical');

  const psText = psOneLine.toString('utf8');
  const psStopIdx = psText.indexOf('Stop-Node', psText.indexOf('1/5  Downloading'));
  const psClearIdx = psText.indexOf("Remove-Item -LiteralPath (Join-Path $StateDir 'user-stopped.json')");
  const psSupIdx = psText.indexOf("'--install-supervision'");
  assert.ok(psStopIdx > 0, 'install.ps1 must invoke Stop-Node');
  assert.ok(psClearIdx > psStopIdx, 'install.ps1 must clear user-stopped.json after Stop-Node');
  assert.ok(psClearIdx < psSupIdx, 'install.ps1 must clear user-stopped.json before --install-supervision');

  const nsiText = fs.readFileSync(path.join(ROOT, 'installer', 'nlc-node', 'windows', 'nlc-node.nsi'), 'utf8');
  const installSec = nsiText.slice(nsiText.indexOf('Section "Install NLC Node"'), nsiText.indexOf('Section "Uninstall"'));
  const nsiStopIdx = installSec.indexOf('--stop');
  const nsiClearIdx = installSec.indexOf('Delete "$LOCALAPPDATA\\NLC Node\\user-stopped.json"');
  const nsiSupIdx = installSec.indexOf('--install-supervision');
  assert.ok(nsiStopIdx > 0, 'nlc-node.nsi must invoke --stop');
  assert.ok(nsiClearIdx > nsiStopIdx, 'nlc-node.nsi must delete user-stopped.json after --stop');
  assert.ok(nsiClearIdx < nsiSupIdx, 'nlc-node.nsi must delete user-stopped.json before --install-supervision');

  // Behavioral runtime.cjs proof:
  const stateRoot = tmpDir(t, 'nlc-runtime-stop-');
  // 1) Genuine user Quit (--stop) marks user-stopped.json and holds --supervised within the same boot!
  await runRuntime({ argumentsList: ['--stop'], stateRoot });
  assert.equal(fs.existsSync(userStoppedPath(stateRoot)), true, '--stop must write user-stopped.json');
  assert.deepEqual({ ...resolveStoppedState(stateRoot, { supervised: true }) }, { was: true, cleared: false, hold: true });
  const held = await runRuntime({ argumentsList: ['--supervised'], stateRoot });
  assert.equal(held, null, 'genuine user Quit must still hold --supervised within the same boot');

  // 2) Installer clearing user-stopped.json after --stop lets --supervised start with userStoppedWas: false!
  fs.rmSync(userStoppedPath(stateRoot), { force: true });
  assert.deepEqual({ ...resolveStoppedState(stateRoot, { supervised: true }) }, { was: false, cleared: false, hold: false });
  const protector = { protect: async (b) => b, unprotect: async (b) => b };
  fs.writeFileSync(path.join(stateRoot, 'node-token.bin'), Buffer.from(JSON.stringify({
    machineId: 'm-sup',
    token: 't-sup',
    expiresAt: new Date(Date.now() + 86400_000).toISOString(),
  }), 'utf8'));
  let authStartup = null;
  class StartupCaptureWs {
    constructor() {
      queueMicrotask(() => {
        if (this.onopen) this.onopen();
        if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'node-auth-challenge' }) });
      });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === 'node-auth') {
        authStartup = msg.startup;
        queueMicrotask(() => {
          if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'node-auth-ok' }) });
        });
      }
    }
    close() {}
  }
  const started = await runRuntime({
    argumentsList: ['--supervised'],
    stateRoot,
    appOptions: {
      homeDir: stateRoot,
      origin: 'https://server.example',
      protector,
      WebSocketImpl: StartupCaptureWs,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}', json: async () => ({}) }),
      installRaeaImpl: null,
      installSkydiveImpl: null,
      registerOpenskyMcpImpl: null,
      centralOptions: { plugNames: [], plugsDirs: [path.join(stateRoot, 'empty-plugs')], disableWatchdog: true },
      centralConnectOptions: { ensure: async () => ({ ok: true }) },
    },
    taskProbe: () => 'registered',
  });
  try {
    assert.ok(started, '--supervised must start cleanly once installer clears user-stopped.json');
    assert.equal(await waitFor(() => authStartup !== null, { timeoutMs: 2000 }), true, 'expected startupReport on node-auth');
    assert.equal(authStartup.how, 'supervised');
    assert.equal(authStartup.userStoppedWas, false);
    assert.equal(started.readyState().state, 'ready');
    assert.equal(fs.existsSync(userStoppedPath(stateRoot)), false);
  } finally {
    // Signal runtime.cjs's stopWatcher so its 250ms interval clears cleanly and lets the test process exit.
    requestStop(stateRoot);
    await waitFor(() => started?.readyState?.()?.state === 'stopped', { timeoutMs: 2000 });
    if (started && typeof started.stop === 'function') await started.stop().catch(() => {});
  }
});

test('9. coordinated wake coalescing produces exactly ONE rotation in both orderings (notifyWake before tick clock-jump, and tick clock-jump before notifyWake)', async (t) => {
  async function runOrdering(order) {
    const dir = tmpDir(t, `nlc-wake-coalesce-${order}-`);
    let fakeNow = 1_700_000_000_000;
    let catchUpCalls = 0;
    let streamOpens = 0;

    const bell = createDoorbell({ stateRoot: dir });
    t.after(() => bell.close?.());
    bell.registerSelf({ agentId: AGENT_ID, runtime: 'test-runtime', chatAnchor: SESSION_ID, mode: 'webhook', webhookUrl: 'http://127.0.0.1:19999/ring' });

    const mail = createNodeMail({
      stateRoot: dir,
      credential: TEST_CREDENTIAL,
      doorbell: bell,
      portBus: { subscribe: () => () => {} },
      wakeCoalesceMs: 500,
      now: () => fakeNow,
      receiverOptions: {
        retryMs: 25,
        quietCatchUpMs: 300_000,
        wakeGapMs: 15_000,
        stopMs: 1500,
        now: () => fakeNow,
      },
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/runtime/agentmail/roster')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [{ id: AGENT_ID, agentHandle: AGENT_ID, localHandles: [] }] }) };
        }
        if (u.pathname.endsWith('/runtime/agentmail/catchup')) {
          catchUpCalls++;
          return { ok: true, status: 200, text: async () => JSON.stringify({ cursor: 'cur-0', events: [], hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } }) };
        }
        if (u.pathname.endsWith('/runtime/agentmail/stream')) {
          streamOpens++;
          return {
            ok: true,
            status: 200,
            body: {
              [Symbol.asyncIterator]() {
                return {
                  next() { return new Promise(() => {}); },
                  return() { return Promise.resolve({ done: true }); },
                };
              },
              cancel() {},
            },
          };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
      },
    });
    mail.start();
    try {
      assert.equal(await waitFor(() => streamOpens === 1 && catchUpCalls === 1, { timeoutMs: 2000 }), true);

      if (order === 'notify-first') {
        // Clock jumps, then notifyWake() runs BEFORE tick() observes the jump.
        fakeNow += 20_000;
        mail.notifyWake('wake');
        assert.equal(await waitFor(() => streamOpens === 2 && catchUpCalls === 2, { timeoutMs: 2000 }), true);
        // Let several tick() intervals fire after the jump; must NOT double-wake!
        await new Promise((r) => setTimeout(r, 120));
      } else {
        // Clock jumps, tick() observes it first and rotates, then notifyWake() arrives within wakeCoalesceMs.
        fakeNow += 20_000;
        assert.equal(await waitFor(() => streamOpens === 2 && catchUpCalls === 2, { timeoutMs: 2000 }), true);
        fakeNow += 50;
        const second = mail.notifyWake('wake');
        assert.equal(second, false, 'notifyWake within wakeCoalesceMs after tick() clock-jump must coalesce');
        await new Promise((r) => setTimeout(r, 120));
      }

      assert.equal(streamOpens, 2, `${order}: expected exactly 2 stream opens (1 initial + 1 wake), got ${streamOpens}`);
      assert.equal(catchUpCalls, 2, `${order}: expected exactly 2 catchUps (1 initial + 1 wake), got ${catchUpCalls}`);
    } finally {
      await mail.stop();
    }
  }

  await runOrdering('notify-first');
  await runOrdering('tick-first');
});

test('10. wake() arriving during error publish() skips backoff sleep immediately, early provider.stream break closes body iterator, and app forwards wake even when server connection is disconnected', async (t) => {
  // 10a: wake() during pending error publish() skips 5s backoff immediately!
  let catchUpCalls = 0;
  let streamOpens = 0;
  let failOnce = true;
  let releasePublish = null;
  let publishStarted = false;

  const rx = createReceiver({
    receiver: 'node',
    retryMs: 5000,
    quietCatchUpMs: 300_000,
    stopMs: 1500,
    catchUp: async ({ cursor }) => {
      catchUpCalls++;
      return { events: [], cursor: cursor || 'cur-0', hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } };
    },
    stream: async function* ({ signal }) {
      streamOpens++;
      if (failOnce) {
        failOnce = false;
        throw new Error('transient network drop');
      }
      await new Promise((_res, rej) => {
        if (signal.aborted) rej(signal.reason);
        else signal.addEventListener('abort', () => rej(signal.reason), { once: true });
      });
    },
    onObservation: async (obs) => {
      if (obs.errors && obs.errors.stream && !publishStarted) {
        publishStarted = true;
        await new Promise((resolve) => { releasePublish = resolve; });
      }
    },
    stage: async () => {},
    loadCursor: async () => 'cur-0',
    saveCursor: async () => {},
    admit: () => true,
    dispatch: async () => {},
    listStaged: async () => [],
    getOwnership: () => ({ owner: 'push', generation: 1 }),
  });
  t.after(() => rx.stop());

  rx.start();
  assert.equal(await waitFor(() => publishStarted === true, { timeoutMs: 2000 }), true, 'error publish() should be in flight');
  const t0 = Date.now();
  // wake() arrives BEFORE sleep() is entered (while error publish() is still pending)!
  rx.wake();
  releasePublish();
  assert.equal(await waitFor(() => streamOpens === 2 && catchUpCalls === 2, { timeoutMs: 1500 }), true,
    `wake() during publish() must skip 5s backoff sleep immediately: streamOpens=${streamOpens} catchUpCalls=${catchUpCalls}`);
  assert.ok(Date.now() - t0 < 1500, 'recovery bypassed 5000ms backoff');

  // 10b: Early break on provider.stream() invokes body iterator return() cleanly.
  let bodyReturnCalled = false;
  const encoder = new TextEncoder();
  const provider = createProvider({
    credential: TEST_CREDENTIAL,
    receiver: 'node',
    admit: () => true,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: {
        [Symbol.asyncIterator]() {
          let sent = 0;
          return {
            async next() {
              sent++;
              if (sent === 1) return { value: encoder.encode('event: mail\nid: cur-1\ndata: {"cursor":"cur-1","events":[]}\n\n'), done: false };
              return new Promise(() => {});
            },
            return() {
              bodyReturnCalled = true;
              return Promise.resolve({ done: true });
            },
          };
        },
      },
    }),
  });
  for await (const page of provider.stream({ cursor: 'cur-0' })) {
    assert.equal(page.cursor, 'cur-1');
    break;
  }
  assert.equal(bodyReturnCalled, true, 'early break out of provider.stream() must invoke response.body iterator return()');

  // 10c: app.cjs forwards OS wake/online events to central mail even after connection.disconnect().
  const appDir = tmpDir(t, 'nlc-app-disc-wake-');
  const appEvents = new EventEmitter();
  const wakeReasons = [];
  const seedBell = createDoorbell({ stateRoot: appDir });
  seedBell.registerSelf({ agentId: AGENT_ID, runtime: 'test-runtime', chatAnchor: SESSION_ID, mode: 'webhook', webhookUrl: 'http://127.0.0.1:19999/ring' });
  seedBell.close?.();
  fs.writeFileSync(path.join(appDir, 'node-token.bin'), Buffer.from(JSON.stringify({
    machineId: 'm-disc',
    token: 't-disc',
    expiresAt: new Date(Date.now() + 86400_000).toISOString(),
  }), 'utf8'));
  class DiscWs {
    constructor() {
      queueMicrotask(() => {
        if (this.onopen) this.onopen();
        if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'node-auth-challenge' }) });
      });
    }
    send(raw) {
      if (JSON.parse(raw).type === 'node-auth') {
        queueMicrotask(() => { if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'node-auth-ok' }) }); });
      }
    }
    close() {}
  }
  const app = createNodeApp({
    stateRoot: appDir,
    homeDir: appDir,
    env: {},
    origin: 'https://server.example',
    protector: { protect: async (b) => b, unprotect: async (b) => b },
    events: appEvents,
    WebSocketImpl: DiscWs,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}', json: async () => ({}) }),
    installRaeaImpl: null,
    installSkydiveImpl: null,
    registerOpenskyMcpImpl: null,
    centralOptions: {
      plugNames: [],
      plugsDirs: [path.join(appDir, 'empty-plugs')],
      disableWatchdog: true,
      readMailCredentials: () => [TEST_CREDENTIAL],
      createMail: () => ({
        async start() {},
        async stop() {},
        notifyWake(reason) { wakeReasons.push(reason || 'wake'); return true; },
      }),
    },
    centralConnectOptions: { ensure: async () => ({ ok: true }) },
  });
  await app.start();
  try {
    assert.equal(await waitFor(() => app.status() === 'connected', { timeoutMs: 2000 }), true);
    await app.connection.disconnect();
    assert.equal(app.status(), 'disconnected');
    wakeReasons.length = 0;
    appEvents.emit('wake');
    assert.equal(await waitFor(() => wakeReasons.includes('wake'), { timeoutMs: 1000 }), true,
      'OS wake event must still reach central mail even when NLC server connection is disconnected');
  } finally {
    await app.stop();
  }
});
