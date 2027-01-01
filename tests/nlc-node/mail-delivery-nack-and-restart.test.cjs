'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const { createState } = require('../../lib/carrier-receiver-state.cjs');
const { createProvider } = require('../../lib/carrier-receiver-provider.cjs');
const { markerFor, identity } = require('../../lib/agent-mail-memo-delivery.cjs');
const claudeSession = require('../../packages/nlc-central-transport/plugs/claude-desktop-session.cjs');

const AGENT_LIVE = '11111111-1111-4111-8111-111111111111';
const AGENT_ABSENT = '22222222-2222-4222-8222-222222222222';
const SESSION_1 = '33333333-3333-4333-8333-333333333333';
const HOST_ID = 'local_99999999-9999-4999-8999-999999999999';
const PEER_TOKEN = 'peer-token-0123456789abcdef';
const hex = (n) => n.toString(16).padStart(64, '0');

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRow(n, { recipientId = AGENT_LIVE, filename = `decision-${hex(n)}.json`, mode = 'agentmail', expiresAt = null, cursor = `cur-${n}` } = {}) {
  return {
    version: 1,
    eventId: `ev-${n}`,
    cursor,
    recipientId,
    filename,
    digest: hex(n + 5000),
    mode,
    expiresAt,
  };
}

function makeFakeProvider({ catchUpPages = [], streamPages = [], onStreamOpen = null } = {}) {
  const nacks = [];
  const acks = [];
  const blocked = [];
  let catchUpIdx = 0;

  const provider = {
    admit: () => true,
    admitNotification: () => true,
    catchUp: async ({ cursor }) => {
      const next = catchUpPages[catchUpIdx++];
      if (next) return next;
      return { events: [], cursor: cursor || 'cur-0', hasMore: false, mailReconcile: { hasMore: false, cursor: null } };
    },
    stream: async function* ({ signal }) {
      if (onStreamOpen) onStreamOpen();
      for (const page of streamPages) {
        if (signal?.aborted) return;
        yield page;
      }
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', resolve, { once: true });
      });
    },
    content: async (row) => ({
      recipientId: row.recipientId,
      filename: row.filename,
      digest: row.digest,
      marker: markerFor(row.recipientId, row.filename, row.digest),
      prompt: `mail body ${markerFor(row.recipientId, row.filename, row.digest)}`,
    }),
    deliveryAck: async (payload) => { acks.push(payload); return { ok: true }; },
    received: async (payload) => { acks.push(payload); return { ok: true }; },
    deliveryNack: async (payload) => { nacks.push(payload); return { ok: true }; },
    blocked: async (payload, meta) => { blocked.push({ payload, meta }); return { ok: true }; },
  };
  return { provider, nacks, acks, blocked };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

// Boundary A: unadmitted live agentmail NACK on catchup (persisted cursor), live stream, and drain;
// zero NACK on cold-start history sweep (cursor === null), memo, expired row, or admitted agent skipped by deliverable().
test('Boundary A: unadmitted live agentmail rows emit delivery-nack on persisted catchup, stream, and drain without NACKing cold-start history, memos, expired rows, or deliverable-filtered backlog', async (t) => {
  // 1) Cold-start (cursor === null): catchup skips unadmitted agentmail with ZERO NACKs;
  //    then once stream opens, live stream unadmitted agentmail DOES emit delivery-nack,
  //    while memo, expired row, and old timestamped backlog for an admitted agent do NOT NACK.
  const stateRoot = tmpDir(t, 'nlc-mail-nack-a1-');
  const registeredAt = '2026-12-26T10:00:00.000Z';
  const nowMs = Date.parse('2026-12-26T12:00:00.000Z');
  let bellEntries = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'fake', registeredAt }];

  const coldHistoryRow = makeRow(1, { recipientId: AGENT_ABSENT, cursor: 'cur-1' });
  const liveUnadmittedRow = makeRow(2, { recipientId: AGENT_ABSENT, cursor: 'cur-2' });
  const liveMemoRow = makeRow(3, { recipientId: AGENT_ABSENT, mode: 'memo', cursor: 'cur-3' });
  const liveExpiredRow = makeRow(4, { recipientId: AGENT_ABSENT, expiresAt: '2026-12-26T11:00:00.000Z', cursor: 'cur-4' });
  const oldBacklogForLiveAgent = makeRow(5, { recipientId: AGENT_LIVE, filename: '20261225T090000_old.json', cursor: 'cur-5' });

  const { provider, nacks } = makeFakeProvider({
    catchUpPages: [{ events: [coldHistoryRow], cursor: 'cur-1', hasMore: false, mailReconcile: { hasMore: false, cursor: null } }],
    streamPages: [{ events: [liveUnadmittedRow, liveMemoRow, liveExpiredRow, oldBacklogForLiveAgent], cursor: 'cur-5' }],
  });

  const mail = createNodeMail({
    stateRoot,
    credential: {},
    provider,
    doorbell: {
      list: () => bellEntries,
      listCached: () => bellEntries,
      ring: async () => ({ ok: true }),
    },
    portBus: { subscribe: () => () => {} },
    now: () => nowMs,
  });
  t.after(() => mail.stop().catch(() => {}));

  mail.start();
  const gotLiveNack = await waitFor(() => nacks.length >= 1);
  assert.equal(gotLiveNack, true, 'expected live unadmitted stream row to emit delivery-nack');
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(nacks.length, 1, 'only the live non-expired unadmitted agentmail row should NACK');
  assert.equal(nacks[0].recipientId, AGENT_ABSENT);
  assert.equal(nacks[0].filename, liveUnadmittedRow.filename);
  assert.equal(nacks[0].digest, liveUnadmittedRow.digest);
  assert.equal(nacks[0].reason, 'no_live_session');
  assert.equal(nacks[0].wakeMethod, 'doorbell-admission');
  assert.equal(nacks[0].detail, 'recipient_not_on_doorbell_ingest');

  // 2) Persisted cursor catchup + drain NACK: seed delivery.json with a saved cursor and an already-staged row
  //    whose recipient then leaves the Doorbell before drain.
  const stateRoot2 = tmpDir(t, 'nlc-mail-nack-a2-');
  const deliveryFile = path.join(stateRoot2, 'mail', 'delivery.json');
  const preStagedRow = makeRow(10, { recipientId: AGENT_ABSENT, cursor: 'cur-10' });
  const persistedCatchUpRow = makeRow(11, { recipientId: AGENT_ABSENT, cursor: 'cur-11' });

  const st = createState(deliveryFile, { owner: 'push', generation: 1, rows: {}, memos: {} }, { journal: true, sharedSnapshots: true });
  const initial = st.load();
  st.save({
    ...initial,
    owner: 'push',
    generation: 1,
    cursor: 'cur-10',
    rows: {
      [identity(preStagedRow)]: { row: preStagedRow, status: 'staged', owner: 'push', generation: 1 },
    },
  });

  const fx2 = makeFakeProvider({
    catchUpPages: [{ events: [persistedCatchUpRow], cursor: 'cur-11', hasMore: false, mailReconcile: { hasMore: false, cursor: null } }],
    streamPages: [],
  });

  const mail2 = createNodeMail({
    stateRoot: stateRoot2,
    credential: {},
    provider: fx2.provider,
    doorbell: {
      list: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'fake', registeredAt }],
      listCached: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'fake', registeredAt }],
      ring: async () => ({ ok: true }),
    },
    portBus: { subscribe: () => () => {} },
    now: () => nowMs,
  });
  t.after(() => mail2.stop().catch(() => {}));

  mail2.start();
  const gotBoth = await waitFor(() => fx2.nacks.length >= 2);
  assert.equal(gotBoth, true, 'expected both persisted-catchup ingest NACK and departed-recipient drain NACK');
  await new Promise((r) => setTimeout(r, 40));

  const byFile = new Map(fx2.nacks.map((n) => [n.filename, n]));
  assert.equal(byFile.get(persistedCatchUpRow.filename)?.reason, 'no_live_session');
  assert.equal(byFile.get(persistedCatchUpRow.filename)?.detail, 'recipient_not_on_doorbell_ingest');
  assert.equal(byFile.get(preStagedRow.filename)?.reason, 'no_live_session');
  assert.equal(byFile.get(preStagedRow.filename)?.detail, 'recipient_not_on_doorbell_drain');
  assert.equal(fx2.nacks.length, 2, 'NACKs must be deduped');
});

// Boundary B: persisted-cursor restart delivers decision-<hash>.json during catchup -> delivery-ack,
// while cold-start (cursor === null) still skips decision-<hash>.json before stream opens.
test('Boundary B: persisted-cursor restart delivers decision-<hash>.json in catchup and sends delivery-ack while cold-start still skips pre-stream history', async (t) => {
  const base = tmpDir(t, 'nlc-mail-restart-b-');
  const plugsDir = path.join(base, 'plugs');
  fs.mkdirSync(plugsDir, { recursive: true });
  fs.writeFileSync(
    path.join(plugsDir, 'mockrt-plug.cjs'),
    'module.exports = { desktop: { receivedInput: (row, marker) => typeof row.text === "string" && row.text.includes(marker) } };',
  );

  const stateRoot = path.join(base, 'state');
  const receiptFile = path.join(base, 'transcript.jsonl');
  fs.writeFileSync(receiptFile, '');
  const deliveryFile = path.join(stateRoot, 'mail', 'delivery.json');
  const st = createState(deliveryFile, { owner: 'push', generation: 1, rows: {}, memos: {} }, { journal: true, sharedSnapshots: true });
  const snap = st.load();
  st.save({ ...snap, owner: 'push', generation: 1, cursor: 'cur-20' });

  const decisionRow = makeRow(21, { recipientId: AGENT_LIVE, cursor: 'cur-21' });
  const expectedMarker = markerFor(decisionRow.recipientId, decisionRow.filename, decisionRow.digest);
  const bell = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', receiptFile, registeredAt: '2026-12-26T10:00:00.000Z' }];

  const rung = [];
  const fx = makeFakeProvider({
    catchUpPages: [{ events: [decisionRow], cursor: 'cur-21', hasMore: false, mailReconcile: { hasMore: false, cursor: null } }],
    streamPages: [],
  });

  const mail = createNodeMail({
    stateRoot,
    credential: {},
    provider: fx.provider,
    plugsDirs: [plugsDir],
    watchDebounceMs: 10,
    doorbell: {
      list: () => bell,
      listCached: () => bell,
      ring: async (packet) => {
        rung.push(packet);
        fs.appendFileSync(receiptFile, JSON.stringify({ timestamp: '2026-12-26T12:01:00.000Z', text: packet.message }) + '\n');
        return { ok: true };
      },
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail.stop().catch(() => {}));

  mail.start();
  const acked = await waitFor(() => fx.acks.some((a) => a.marker === expectedMarker));
  assert.equal(acked, true, 'decision-<hash>.json arriving in persisted-cursor catchup must be rung and delivery-acked');
  assert.equal(rung.length, 1);

  // Contrast: fresh install (cursor === null) must NOT ring decision-<hash>.json during initial catchup.
  const coldRoot = path.join(base, 'cold-state');
  const coldRung = [];
  let allowStream = false;
  const fxCold = makeFakeProvider({
    catchUpPages: [{ events: [decisionRow], cursor: 'cur-21', hasMore: false, mailReconcile: { hasMore: false, cursor: null } }],
    streamPages: [],
    onStreamOpen: () => { allowStream = true; },
  });
  const coldMail = createNodeMail({
    stateRoot: coldRoot,
    credential: {},
    provider: fxCold.provider,
    plugsDirs: [plugsDir],
    doorbell: {
      list: () => bell,
      listCached: () => bell,
      ring: async (packet) => { coldRung.push(packet); return { ok: true }; },
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => coldMail.stop().catch(() => {}));

  coldMail.start();
  await waitFor(() => allowStream);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(coldRung.length, 0, 'fresh install (cursor === null) must skip pre-stream decision-<hash>.json');
});

// Boundary C: exit-3 and SIGTERM uncertain submits attach watchRecord + armStall
// -> transcript receipt triggers delivery-ack; missing receipt triggers stall -> delivery-nack.
test('Boundary C: exit-3 and SIGTERM uncertain submits arm watchRecord and stall timer for delivery-ack and delivery-nack', async (t) => {
  const base = tmpDir(t, 'nlc-mail-exit3-c-');
  const plugsDir = path.join(base, 'plugs');
  fs.mkdirSync(plugsDir, { recursive: true });
  fs.writeFileSync(
    path.join(plugsDir, 'mockrt-plug.cjs'),
    'module.exports = { desktop: { receivedInput: (row, marker) => typeof row.text === "string" && row.text.includes(marker) } };',
  );

  // C1: exitCode: 3 -> never appears in transcript -> stall timer fires delivery-nack.
  const stateRoot1 = path.join(base, 'state1');
  const receipt1 = path.join(base, 'receipt1.jsonl');
  fs.writeFileSync(receipt1, '');
  const bell1 = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', receiptFile: receipt1, registeredAt: '2026-12-26T10:00:00.000Z' }];
  const row1 = makeRow(31, { recipientId: AGENT_LIVE, cursor: 'cur-31' });
  const fx1 = makeFakeProvider({
    catchUpPages: [],
    streamPages: [{ events: [row1], cursor: 'cur-31' }],
  });

  const mail1 = createNodeMail({
    stateRoot: stateRoot1,
    credential: {},
    provider: fx1.provider,
    plugsDirs: [plugsDir],
    blockedStallMs: 35,
    watchDebounceMs: 10,
    inspectSessionState: async () => 'idle',
    doorbell: {
      list: () => bell1,
      listCached: () => bell1,
      ring: async () => ({ ok: false, exitCode: 3, signal: null, error: 'uncertain exit 3' }),
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail1.stop().catch(() => {}));

  mail1.start();
  const gotNack1 = await waitFor(() => fx1.nacks.some((n) => n.filename === row1.filename), 2500);
  assert.equal(gotNack1, true, 'exit-3 uncertain submit must arm stall timer and emit delivery-nack when unreceived');
  assert.equal(fx1.nacks.find((n) => n.filename === row1.filename).reason, 'agent_cannot_start_turn');

  // C2: SIGTERM -> transcript receives marker shortly after -> watchRecord signs it and triggers delivery-ack!
  const stateRoot2 = path.join(base, 'state2');
  const receipt2 = path.join(base, 'receipt2.jsonl');
  fs.writeFileSync(receipt2, '');
  const bell2 = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', receiptFile: receipt2, registeredAt: '2026-12-26T10:00:00.000Z' }];
  const row2 = makeRow(32, { recipientId: AGENT_LIVE, cursor: 'cur-32' });
  const expectedMarker2 = markerFor(row2.recipientId, row2.filename, row2.digest);
  const fx2 = makeFakeProvider({
    catchUpPages: [],
    streamPages: [{ events: [row2], cursor: 'cur-32' }],
  });

  const mail2 = createNodeMail({
    stateRoot: stateRoot2,
    credential: {},
    provider: fx2.provider,
    plugsDirs: [plugsDir],
    blockedStallMs: 500,
    watchDebounceMs: 10,
    doorbell: {
      list: () => bell2,
      listCached: () => bell2,
      ring: async (packet) => {
        setTimeout(() => {
          fs.appendFileSync(receipt2, JSON.stringify({ timestamp: '2026-12-26T12:02:00.000Z', text: packet.message }) + '\n');
        }, 25);
        return { ok: false, exitCode: null, signal: 'SIGTERM', error: 'killed on timeout' };
      },
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail2.stop().catch(() => {}));

  mail2.start();
  const gotAck2 = await waitFor(() => fx2.acks.some((a) => a.marker === expectedMarker2), 2500);
  assert.equal(gotAck2, true, 'SIGTERM uncertain submit must watch transcript and emit delivery-ack when marker arrives');
  assert.equal(fx2.nacks.length, 0, 'receipt-confirmed SIGTERM submit must not emit delivery-nack');
});

// Boundary D: restarted uncertain row with persisted attemptedAt triggers delivery-nack
// (both when elapsed >= blockedStallMs and when elapsed < blockedStallMs via remaining-time timer).
test('Boundary D: restarted uncertain rows with persisted attemptedAt emit delivery-nack without waiting 10 minutes', async (t) => {
  const base = tmpDir(t, 'nlc-mail-uncertain-d-');
  const plugsDir = path.join(base, 'plugs');
  fs.mkdirSync(plugsDir, { recursive: true });
  fs.writeFileSync(
    path.join(plugsDir, 'mockrt-plug.cjs'),
    'module.exports = { desktop: { receivedInput: () => false } };',
  );

  // D1: elapsed >= blockedStallMs -> immediate delivery-nack on reconcile observe().
  const stateRoot1 = path.join(base, 'state1');
  const receipt1 = path.join(base, 'receipt1.jsonl');
  fs.writeFileSync(receipt1, '');
  const now1 = Date.now();
  const row1 = makeRow(41, { recipientId: AGENT_LIVE, cursor: 'cur-41' });
  const deliveryFile1 = path.join(stateRoot1, 'mail', 'delivery.json');
  const st1 = createState(deliveryFile1, { owner: 'push', generation: 1, rows: {}, memos: {} }, { journal: true, sharedSnapshots: true });
  st1.save({
    ...st1.load(),
    owner: 'push',
    generation: 1,
    cursor: 'cur-41',
    rows: {
      [identity(row1)]: {
        row: row1,
        status: 'uncertain',
        owner: 'push',
        generation: 1,
        attemptedAt: now1 - 90_000, // 90s ago (> 60s stall threshold, < 10m grace)
        nativeBinding: { agentId: AGENT_LIVE, sessionId: SESSION_1, runtime: 'mockrt', nativeSessionId: SESSION_1, nativeTranscriptPath: receipt1 },
      },
    },
  });

  const bell1 = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', receiptFile: receipt1, registeredAt: '2026-12-26T10:00:00.000Z' }];
  const fx1 = makeFakeProvider();
  const mail1 = createNodeMail({
    stateRoot: stateRoot1,
    credential: {},
    provider: fx1.provider,
    plugsDirs: [plugsDir],
    blockedStallMs: 60_000,
    now: () => now1,
    inspectSessionState: async () => 'idle',
    doorbell: { list: () => bell1, listCached: () => bell1, ring: async () => ({ ok: true }) },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail1.stop().catch(() => {}));

  mail1.start();
  const gotImmediate = await waitFor(() => fx1.nacks.some((n) => n.filename === row1.filename), 2000);
  assert.equal(gotImmediate, true, 'restarted uncertain row past blockedStallMs must emit delivery-nack immediately on reconcile');
  assert.equal(fx1.nacks.find((n) => n.filename === row1.filename).reason, 'agent_cannot_start_turn');

  // D2: elapsed < blockedStallMs -> arms remaining-time timer and emits delivery-nack when remaining window elapses.
  const stateRoot2 = path.join(base, 'state2');
  const receipt2 = path.join(base, 'receipt2.jsonl');
  fs.writeFileSync(receipt2, '');
  const now2 = Date.now();
  const row2 = makeRow(42, { recipientId: AGENT_LIVE, cursor: 'cur-42' });
  const deliveryFile2 = path.join(stateRoot2, 'mail', 'delivery.json');
  const st2 = createState(deliveryFile2, { owner: 'push', generation: 1, rows: {}, memos: {} }, { journal: true, sharedSnapshots: true });
  st2.save({
    ...st2.load(),
    owner: 'push',
    generation: 1,
    cursor: 'cur-42',
    rows: {
      [identity(row2)]: {
        row: row2,
        status: 'uncertain',
        owner: 'push',
        generation: 1,
        attemptedAt: now2 - 40, // 40ms elapsed out of 80ms stall window -> ~40ms left
        nativeBinding: { agentId: AGENT_LIVE, sessionId: SESSION_1, runtime: 'mockrt', nativeSessionId: SESSION_1, nativeTranscriptPath: receipt2 },
      },
    },
  });

  const bell2 = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', receiptFile: receipt2, registeredAt: '2026-12-26T10:00:00.000Z' }];
  const fx2 = makeFakeProvider();
  const mail2 = createNodeMail({
    stateRoot: stateRoot2,
    credential: {},
    provider: fx2.provider,
    plugsDirs: [plugsDir],
    blockedStallMs: 80,
    inspectSessionState: async () => 'idle',
    doorbell: { list: () => bell2, listCached: () => bell2, ring: async () => ({ ok: true }) },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail2.stop().catch(() => {}));

  mail2.start();
  const gotDelayed = await waitFor(() => fx2.nacks.some((n) => n.filename === row2.filename), 2000);
  assert.equal(gotDelayed, true, 'restarted uncertain row within blockedStallMs must arm remaining-time stall timer and emit delivery-nack');
});

// Boundary E: claude-desktop-session.cjs deliverToSession detects explicit JSON error/rejection frames
// with notSubmitted: true and sanitized non-secret error message, while clean 0-byte half-open sockets still succeed.
test('Boundary E: deliverToSession rejects explicit JSON error/rejection socket frames with notSubmitted: true and preserves clean half-open sockets', async (t) => {
  const dir = tmpDir(t, 'nlc-claude-socket-reject-');
  const socketPath = process.platform === 'win32'
    ? '\\\\.\\pipe\\LOCAL\\cc-rej-' + crypto.randomBytes(8).toString('hex')
    : path.join(dir, 'cc-rej-' + crypto.randomBytes(4).toString('hex') + '.sock');

  const sessionsDir = path.join(dir, '.claude', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const procStart = '134419391583791121';
  const pidDomain = process.platform + ':reject-test';
  fs.writeFileSync(path.join(sessionsDir, process.pid + '.json'), JSON.stringify({
    pid: process.pid,
    sessionId: SESSION_1,
    cwd: dir,
    startedAt: Date.now(),
    procStart,
    version: '2.1.355',
    peerProtocol: 1,
    kind: 'interactive',
    entrypoint: 'claude-desktop',
    hostSessionId: HOST_ID,
    pidDomain,
    messagingSocketPath: socketPath,
    name: 'Worker',
    status: 'idle',
  }));
  const digest = crypto.createHash('sha256').update(socketPath.toLowerCase()).digest('hex');
  fs.writeFileSync(path.join(sessionsDir, process.pid + '.' + digest + '.key'), JSON.stringify({
    peerToken: PEER_TOKEN,
    procStartFt: procStart,
    pidDomain,
  }));
  const record = claudeSession.liveSessions({ homeDir: dir, env: {} })[0];

  const cases = [
    { label: 'ok:false', reply: JSON.stringify({ ok: false, error: `cross_session_denied token=${PEER_TOKEN}` }) + '\n', expectMatch: /cross_session_denied/ },
    { label: 'type:error', reply: JSON.stringify({ type: 'error', message: 'Bearer secret-abc-123 auth rejected' }) + '\n', expectMatch: /auth rejected/ },
    { label: 'status:rejected', reply: JSON.stringify({ status: 'rejected', reason: 'session_busy_refused' }) + '\n', expectMatch: /session_busy_refused/ },
    { label: 'status:held without trailing newline', reply: JSON.stringify({ status: 'held', reason: 'inbound_held_by_policy' }), expectMatch: /inbound_held_by_policy/ },
  ];

  for (const c of cases) {
    await assert.rejects(
      claudeSession.deliverToSession(record, 'wake payload', { homeDir: dir, env: {} }, {
        halfOpenGraceMs: 60,
        connect: () => {
          const s = new EventEmitter();
          s.setTimeout = () => {};
          s.destroy = () => {};
          s.end = () => {
            process.nextTick(() => {
              s.emit('finish');
              s.emit('data', Buffer.from(c.reply, 'utf8'));
              s.emit('end');
              s.emit('close');
            });
          };
          process.nextTick(() => s.emit('connect'));
          return s;
        },
      }),
      (err) => {
        assert.equal(err.notSubmitted, true, `${c.label}: rejection must set notSubmitted: true`);
        assert.match(err.message, c.expectMatch, `${c.label}: sanitized reason must be surfaced`);
        assert.equal(err.message.includes(PEER_TOKEN), false, `${c.label}: must never leak peerToken`);
        assert.equal(err.message.includes('secret-abc-123'), false, `${c.label}: must never leak Bearer secret`);
        return true;
      },
    );
  }

  // Real local socket/named-pipe returning JSON error frame upon receiving the newline-delimited auth+user frames.
  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.split('\n').length >= 3) {
        sock.end(JSON.stringify({ ok: false, error: 'policy_hold_active' }) + '\n');
      }
    });
    sock.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => new Promise((done) => server.close(done)));

  await assert.rejects(
    claudeSession.deliverToSession(record, 'wake over real pipe', { homeDir: dir, env: {} }, { halfOpenGraceMs: 100 }),
    (err) => err.notSubmitted === true && /policy_hold_active/.test(err.message),
  );

  // Clean 0-byte half-open socket still resolves { submitted: true }.
  const cleanHalfOpen = await claudeSession.deliverToSession(record, 'clean half-open', { homeDir: dir, env: {} }, {
    halfOpenGraceMs: 30,
    connect: () => {
      const s = new EventEmitter();
      s.setTimeout = () => {};
      s.destroy = () => {};
      s.end = () => { process.nextTick(() => s.emit('finish')); };
      process.nextTick(() => s.emit('connect'));
      return s;
    },
  });
  assert.deepEqual(cleanHalfOpen, { submitted: true });

  // Benign {"ok":true} reply also resolves { submitted: true }.
  const benignAck = await claudeSession.deliverToSession(record, 'benign ack', { homeDir: dir, env: {} }, {
    halfOpenGraceMs: 30,
    connect: () => {
      const s = new EventEmitter();
      s.setTimeout = () => {};
      s.destroy = () => {};
      s.end = () => {
        process.nextTick(() => {
          s.emit('finish');
          s.emit('data', Buffer.from('{"ok":true}\n', 'utf8'));
          s.emit('end');
          s.emit('close');
        });
      };
      process.nextTick(() => s.emit('connect'));
      return s;
    },
  });
  assert.deepEqual(benignAck, { submitted: true });
});

// Boundary F: connection-<thisSourceId> single unambiguous live Claude Desktop session fallback in sessionAgents() & wakeAgent(),
// fail-closed on 0 or 2+ sessions (triggering delivery-nack no_live_session), and explicit binding precedence.
test('Boundary F: single unambiguous live Claude Desktop session maps connection-<thisSourceId>, while 0/2+ sessions fail closed with delivery-nack and explicit binding wins', async (t) => {
  const SOURCE_ID = 'source_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const CONN_AGENT = 'connection-' + SOURCE_ID;
  const SESSION_A = '66666666-6666-4666-8666-666666666666';
  const SESSION_B = '77777777-7777-4777-8777-777777777777';
  const OTHER_AGENT = '88888888-8888-4888-8888-888888888888';

  const makeSocketPath = (dir, tag) => (process.platform === 'win32'
    ? '\\\\.\\pipe\\LOCAL\\cc-conn-' + tag + '-' + crypto.randomBytes(6).toString('hex')
    : path.join(dir, 'cc-conn-' + tag + '-' + crypto.randomBytes(4).toString('hex') + '.sock'));

  const writeCred = (dir) => {
    const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
    fs.mkdirSync(credsDir, { recursive: true });
    fs.writeFileSync(path.join(credsDir, 'nlc-central-installation.json'), JSON.stringify({
      runtimeExchangeUrl: 'https://central.example/runtime/event',
      runtimeInstallationToken: 'tok-test',
      localPrincipalDigest: 'a'.repeat(64),
      sourceId: SOURCE_ID,
    }));
    return credsDir;
  };

  const writeLive = (dir, { pid, sessionId, socketPath }) => {
    const sessionsDir = path.join(dir, '.claude', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const procStart = '134419391583791121';
    const pidDomain = process.platform + ':conn-fallback-test';
    fs.writeFileSync(path.join(sessionsDir, pid + '.json'), JSON.stringify({
      pid,
      sessionId,
      cwd: dir,
      startedAt: Date.now(),
      procStart,
      version: '2.1.355',
      peerProtocol: 1,
      kind: 'interactive',
      entrypoint: 'claude-desktop',
      hostSessionId: HOST_ID,
      pidDomain,
      messagingSocketPath: socketPath,
      name: 'Fresh Session',
      status: 'idle',
    }));
    const digest = crypto.createHash('sha256').update(socketPath.toLowerCase()).digest('hex');
    fs.writeFileSync(path.join(sessionsDir, pid + '.' + digest + '.key'), JSON.stringify({
      peerToken: PEER_TOKEN,
      procStartFt: procStart,
      pidDomain,
    }));
  };

  // 1) Single unambiguous live Claude Desktop session + sourceId known + no explicit binding -> sessionAgents() includes connection-<sourceId> and wakeAgent delivers!
  const dir1 = tmpDir(t, 'nlc-conn-single-');
  const state1 = path.join(dir1, 'state');
  const sock1 = makeSocketPath(dir1, 'single');
  writeCred(dir1);
  writeLive(dir1, { pid: process.pid, sessionId: SESSION_A, socketPath: sock1 });

  const listed1 = claudeSession.sessionAgents({ homeDir: dir1, env: {}, stateRoot: state1, isAlive: () => true });
  assert.equal(listed1.length, 1, 'single live unbound session must map to connection-<sourceId>');
  assert.equal(listed1[0].agentId, CONN_AGENT);
  assert.equal(listed1[0].sessionId, SESSION_A);

  const received = [];
  const srv = net.createServer((sock) => {
    let text = '';
    sock.on('data', (c) => { text += c; });
    sock.on('end', () => {
      const [, frame] = text.split('\n');
      if (frame) received.push(JSON.parse(frame));
      sock.end();
    });
    sock.on('error', () => {});
  });
  await new Promise((resolve) => srv.listen(sock1, resolve));
  t.after(() => new Promise((done) => srv.close(done)));

  const woke = await claudeSession.wakeAgent(
    { agentId: CONN_AGENT, message: 'wake fresh single session' },
    { homeDir: dir1, env: {}, stateRoot: state1 },
    { isAlive: () => true, fetchBindings: async () => null },
  );
  assert.equal(woke.submitted, true);
  assert.equal(received.length, 1);
  assert.equal(received[0].message.content, 'wake fresh single session');

  // 1b) Do NOT steal a single session already explicitly bound to a different permanent agent.
  const creds1 = path.join(dir1, '.claude', 'nlc-central-v2', 'credentials');
  fs.writeFileSync(path.join(creds1, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: {
      [OTHER_AGENT]: { id: OTHER_AGENT, runtime: 'claude', linkedSessionId: SESSION_A, updatedAt: new Date().toISOString() },
    },
  }));
  const listedOther = claudeSession.sessionAgents({ homeDir: dir1, env: {}, stateRoot: state1, isAlive: () => true });
  assert.deepEqual(listedOther.map((r) => r.agentId), [OTHER_AGENT], 'must not steal a session explicitly bound to another permanent agent');

  // 2) 0 live sessions -> fail-closed (empty list).
  const dir0 = tmpDir(t, 'nlc-conn-zero-');
  writeCred(dir0);
  assert.deepEqual(claudeSession.sessionAgents({ homeDir: dir0, env: {}, stateRoot: path.join(dir0, 'state'), isAlive: () => true }), []);

  // 3) 2+ ambiguous live sessions with no explicit binding -> fail-closed (connection-<sourceId> NOT bound) -> live mail emits delivery-nack no_live_session!
  const dir2 = tmpDir(t, 'nlc-conn-two-');
  const state2 = path.join(dir2, 'state');
  writeCred(dir2);
  writeLive(dir2, { pid: 10001, sessionId: SESSION_A, socketPath: makeSocketPath(dir2, 'a') });
  writeLive(dir2, { pid: 10002, sessionId: SESSION_B, socketPath: makeSocketPath(dir2, 'b') });
  const listedAmbig = claudeSession.sessionAgents({ homeDir: dir2, env: {}, stateRoot: state2, isAlive: () => true });
  assert.equal(listedAmbig.some((r) => r.agentId === CONN_AGENT), false, '2+ ambiguous live sessions must NOT guess connection-<sourceId>');

  // Prove end-to-end that mail for unadmitted connection-<sourceId> emits delivery-nack no_live_session.
  const mailRow = makeRow(61, { recipientId: CONN_AGENT, cursor: 'cur-61' });
  const fxAmbig = makeFakeProvider({
    catchUpPages: [],
    streamPages: [{ events: [mailRow], cursor: 'cur-61' }],
  });
  const mailAmbig = createNodeMail({
    stateRoot: state2,
    credential: {},
    provider: fxAmbig.provider,
    doorbell: {
      list: () => listedAmbig.map((r) => ({ ...r, plug: 'claude', registeredAt: '2026-12-26T10:00:00.000Z' })),
      listCached: () => listedAmbig.map((r) => ({ ...r, plug: 'claude', registeredAt: '2026-12-26T10:00:00.000Z' })),
      ring: async () => ({ ok: true }),
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mailAmbig.stop().catch(() => {}));
  mailAmbig.start();
  const gotAmbigNack = await waitFor(() => fxAmbig.nacks.some((n) => n.recipientId === CONN_AGENT && n.reason === 'no_live_session'));
  assert.equal(gotAmbigNack, true, 'unadmitted connection-<sourceId> under 2+ ambiguous sessions must emit delivery-nack no_live_session');

  // 4) Explicit connection-<sourceId> binding present among 2 live sessions -> explicit binding still wins!
  const creds2 = path.join(dir2, '.claude', 'nlc-central-v2', 'credentials');
  fs.writeFileSync(path.join(creds2, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: {
      [CONN_AGENT]: { id: CONN_AGENT, runtime: 'claude', linkedSessionId: SESSION_B, updatedAt: new Date().toISOString() },
    },
  }));
  const listedExplicit = claudeSession.sessionAgents({ homeDir: dir2, env: {}, stateRoot: state2, isAlive: () => true });
  assert.equal(listedExplicit.length, 1);
  assert.equal(listedExplicit[0].agentId, CONN_AGENT);
  assert.equal(listedExplicit[0].sessionId, SESSION_B, 'explicit connection-<sourceId> binding must win');
});

// Boundary G: replayed already-accepted AgentMail/Memo/suppressed rows re-ACK Central without re-ringing the doorbell,
// including after signed.json eviction, transient 5xx ACK retry, and delivery.json terminal compaction.
test('Boundary G: replayed already-accepted rows re-ACK Central without double-ringing (in-state, evicted, 5xx retry, suppressed, memo, and compacted delivery.json)', async (t) => {
  const { createNodeInstallation } = require('../../lib/carrier-receiver-node.cjs');
  const { createOwner } = require('../../lib/carrier-receiver-owner.cjs');

  // G1: Replayed accepted AgentMail row still in delivery.json -> re-ACKs Central, 0 extra doorbell rings, clears reackOnly.
  const base1 = tmpDir(t, 'nlc-reack-g1-');
  const plugsDir = path.join(base1, 'plugs');
  fs.mkdirSync(plugsDir, { recursive: true });
  fs.writeFileSync(
    path.join(plugsDir, 'mockrt-plug.cjs'),
    'module.exports = { desktop: { receivedInput: (row, marker) => typeof row.text === "string" && row.text.includes(marker) } };',
  );
  const receipt1 = path.join(base1, 'receipt1.jsonl');
  fs.writeFileSync(receipt1, '');
  const stateRoot1 = path.join(base1, 'state');
  const bell1 = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', receiptFile: receipt1, registeredAt: '2026-12-26T10:00:00.000Z' }];

  const row1 = makeRow(71, { recipientId: AGENT_LIVE, cursor: 'cur-71' });
  const row1Replay = { ...row1, eventId: 'ev-71-replay', cursor: 'cur-72' };
  const marker1 = markerFor(row1.recipientId, row1.filename, row1.digest);
  const rings1 = [];
  let emitReplayPage = null;
  const acks1 = [];
  const provider1 = {
    admit: () => true,
    admitNotification: () => true,
    catchUp: async ({ cursor }) => ({ events: [], cursor: cursor || 'cur-70', hasMore: false, mailReconcile: { hasMore: false, cursor: null } }),
    stream: async function* ({ signal }) {
      yield { events: [row1], cursor: 'cur-71' };
      await new Promise((resolve) => {
        emitReplayPage = resolve;
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', resolve, { once: true });
      });
      if (signal?.aborted) return;
      yield { events: [row1Replay], cursor: 'cur-72' };
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', resolve, { once: true });
      });
    },
    content: async (r) => ({ recipientId: r.recipientId, filename: r.filename, digest: r.digest, marker: markerFor(r.recipientId, r.filename, r.digest), prompt: 'hello ' + markerFor(r.recipientId, r.filename, r.digest) }),
    deliveryAck: async (payload) => { acks1.push(payload); return { ok: true }; },
    received: async (payload) => { acks1.push(payload); return { ok: true }; },
    deliveryNack: async () => ({ ok: true }),
    blocked: async () => ({ ok: true }),
  };

  const mail1 = createNodeMail({
    stateRoot: stateRoot1,
    credential: {},
    provider: provider1,
    plugsDirs: [plugsDir],
    watchDebounceMs: 10,
    receiverOptions: { retryMs: 25 },
    doorbell: {
      list: () => bell1,
      listCached: () => bell1,
      ring: async (packet) => {
        rings1.push(packet);
        fs.appendFileSync(receipt1, JSON.stringify({ timestamp: '2026-12-26T12:10:00.000Z', text: packet.message }) + '\n');
        return { ok: true };
      },
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail1.stop().catch(() => {}));

  mail1.start();
  assert.equal(await waitFor(() => acks1.length >= 1), true, 'initial delivery must ACK');
  assert.equal(rings1.length, 1);

  emitReplayPage();
  assert.equal(await waitFor(() => acks1.length >= 2), true, 'replayed already-accepted row must re-ACK Central');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(rings1.length, 1, 'replayed already-accepted row must NEVER ring doorbell a second time');
  assert.equal(acks1[1].marker, marker1);
  assert.equal(acks1[1].sessionId, SESSION_1);
  assert.equal(acks1[1].runtime, 'mockrt');
  const settled1 = mail1.installation.state.getEntry(identity(row1));
  assert.equal(settled1.status, 'accepted');
  assert.equal(settled1.reackOnly, undefined, 'reackOnly must be cleared after re-ACK settles');

  // G2 + G3: Evicted signed.json + content 404 + transient 500 on first ACK -> retries without re-staging, 0 NACKs, 0 rings!
  const base2 = tmpDir(t, 'nlc-reack-g2-');
  const stateRoot2 = path.join(base2, 'state');
  const receipt2 = path.join(base2, 'receipt2.jsonl');
  fs.writeFileSync(receipt2, '');
  const row2 = makeRow(72, { recipientId: AGENT_LIVE, cursor: 'cur-80' });
  const row2Replay = { ...row2, eventId: 'ev-72-replay', cursor: 'cur-81' };
  const marker2 = markerFor(row2.recipientId, row2.filename, row2.digest);
  const settledAt2 = Date.now() - 60_000;
  const deliveryFile2 = path.join(stateRoot2, 'mail', 'delivery.json');
  const st2 = createState(deliveryFile2, { owner: 'push', generation: 1, rows: {}, memos: {} }, { journal: true, sharedSnapshots: true });
  st2.save({
    ...st2.load(),
    owner: 'push',
    generation: 1,
    cursor: 'cur-80',
    rows: {
      [identity(row2)]: {
        row: row2,
        status: 'accepted',
        attemptedAt: settledAt2 - 5000,
        settledAt: settledAt2,
        nativeBinding: { agentId: AGENT_LIVE, sessionId: SESSION_1, runtime: 'mockrt', nativeSessionId: SESSION_1, nativeTranscriptPath: receipt2 },
      },
    },
  });

  let ackAttempts2 = 0;
  const acks2 = [];
  const nacks2 = [];
  const rings2 = [];
  const provider2 = {
    admit: () => true,
    admitNotification: () => true,
    catchUp: async ({ cursor }) => (cursor === 'cur-80'
      ? { events: [row2Replay], cursor: 'cur-81', hasMore: false, mailReconcile: { hasMore: false, cursor: null } }
      : { events: [], cursor, hasMore: false, mailReconcile: { hasMore: false, cursor: null } }),
    stream: async function* ({ signal }) {
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', resolve, { once: true });
      });
    },
    content: async () => { throw Object.assign(new Error('content gone'), { status: 404 }); },
    deliveryAck: async (payload) => {
      ackAttempts2++;
      if (ackAttempts2 === 1) throw Object.assign(new Error('Central 503'), { status: 503, transient: true });
      acks2.push(payload);
      return { ok: true };
    },
    received: async (payload) => { acks2.push(payload); return { ok: true }; },
    deliveryNack: async (payload) => { nacks2.push(payload); return { ok: true }; },
    blocked: async () => ({ ok: true }),
  };
  const bell2 = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', receiptFile: receipt2, registeredAt: '2026-12-26T10:00:00.000Z' }];
  const mail2 = createNodeMail({
    stateRoot: stateRoot2,
    credential: {},
    provider: provider2,
    plugsDirs: [plugsDir],
    blockedStallMs: 10,
    receiverOptions: { retryMs: 25 },
    doorbell: {
      list: () => bell2,
      listCached: () => bell2,
      ring: async (p) => { rings2.push(p); return { ok: true }; },
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail2.stop().catch(() => {}));

  mail2.start();
  assert.equal(await waitFor(() => acks2.length >= 1, 2500), true, 'evicted accepted row must fallback-ACK and retry past 503');
  assert.equal(ackAttempts2, 2);
  assert.equal(rings2.length, 0, 'must NEVER re-ring doorbell on reackOnly replay or retry');
  assert.equal(nacks2.length, 0, 'must NEVER emit false delivery-nack on reackOnly replay');
  assert.equal(acks2[0].marker, marker2);
  assert.equal(acks2[0].receivedAt, new Date(settledAt2).toISOString());
  assert.equal(acks2[0].sessionId, SESSION_1);
  assert.equal(acks2[0].runtime, 'mockrt');
  const settled2 = mail2.installation.state.getEntry(identity(row2));
  assert.equal(settled2.status, 'accepted');
  assert.equal(settled2.reackOnly, undefined);

  // G4: Suppressed accepted row + accepted Memo row + reackOnly never re-stages on 'absent'.
  const base4 = tmpDir(t, 'nlc-reack-g4-');
  const rowSup = makeRow(74, { recipientId: AGENT_LIVE, cursor: 'cur-90' });
  const rowMemo = makeRow(75, { recipientId: AGENT_LIVE, mode: 'memo', cursor: 'cur-90' });
  const received4 = [];
  const acks4 = [];
  let submitCalls4 = 0;
  const node4 = createNodeInstallation({
    root: base4,
    credential: {},
    provider: {
      admit: () => true,
      admitNotification: () => true,
      stream: async function* () { await new Promise(() => {}); },
      catchUp: async ({ cursor }) => ({ events: [], cursor: cursor || 'cur-90', hasMore: false }),
      content: async (r) => ({ recipientId: r.recipientId, filename: r.filename, digest: r.digest, marker: markerFor(r.recipientId, r.filename, r.digest), prompt: 'memo body' }),
      deliveryAck: async (p) => { acks4.push(p); return { ok: true }; },
      received: async (p) => { received4.push(p); return { ok: true }; },
    },
    directory: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, runtime: 'claude', mailCapabilities: ['agentmail', 'memo'] }],
    submit: async () => { submitCalls4++; return { sessionId: SESSION_1 }; },
    observe: async () => null,
    resolveNaturalIdentity: async () => null,
  });
  t.after(() => node4.stop().catch(() => {}));

  const settledAt4 = Date.now() - 60_000;
  node4.installation.state.save({
    ...node4.installation.state.load(),
    owner: 'push',
    generation: 1,
    cursor: 'cur-90',
    rows: {
      [identity(rowSup)]: { row: rowSup, status: 'accepted', settledAt: settledAt4, suppressionReason: 'automatic-notice-suppressed' },
      [identity(rowMemo)]: { row: rowMemo, status: 'accepted', settledAt: settledAt4, nativeBinding: { agentId: AGENT_LIVE, sessionId: SESSION_1, runtime: 'claude' } },
    },
  });
  await node4.installation.receiver.ingest({
    events: [
      { ...rowSup, eventId: 'ev-74-r', cursor: 'cur-91' },
      { ...rowMemo, eventId: 'ev-75-r', cursor: 'cur-91' },
    ],
    cursor: 'cur-91',
  });
  await node4.installation.receiver.drain();
  await node4.installation.receiver.drain();
  assert.equal(submitCalls4, 0, 'suppressed and memo replays must NEVER call submit');
  assert.equal(received4.length, 1, 'suppressed row must re-post provider.received with suppressed reason');
  assert.equal(received4[0].suppressed, 'automatic-notice-suppressed');
  assert.equal(received4[0].receivedAt, new Date(settledAt4).toISOString());
  assert.equal(acks4.length, 1, 'accepted memo replay must re-ACK with surfaced-memo state');
  assert.equal(acks4[0].state, 'surfaced-memo');
  assert.equal(node4.installation.state.getEntry(identity(rowSup)).status, 'accepted');
  assert.equal(node4.installation.state.getEntry(identity(rowSup)).reackOnly, undefined);
  assert.equal(node4.installation.state.getEntry(identity(rowMemo)).status, 'accepted');
  assert.equal(node4.installation.state.getEntry(identity(rowMemo)).reackOnly, undefined);

  // Direct owner guard: reackOnly row whose reconcile returns 'absent' MUST NOT re-stage!
  let memState = { owner: 'push', generation: 1, cursor: 'c0', rows: { [identity(row1)]: { row: row1, status: 'accepted', settledAt: settledAt4 } }, _revision: 0 };
  const ownerGuard = createOwner({
    load: () => memState,
    save: async (next) => { memState = { ...next, _revision: memState._revision + 1 }; },
    admit: () => true,
    deliver: async () => { throw new Error('must never deliver'); },
    reconcile: async () => ({ status: 'absent' }),
    stageMemo: async () => {},
  });
  await ownerGuard.stage({ events: [row1Replay], cursor: 'c1' });
  assert.equal(memState.rows[identity(row1)].status, 'uncertain');
  assert.equal(memState.rows[identity(row1)].reackOnly, true);
  await ownerGuard.drain(AGENT_LIVE, 'push', 1, row1Replay);
  assert.equal(memState.rows[identity(row1)].status, 'uncertain', 'reackOnly row must NEVER re-stage on absent');
  assert.equal(memState.rows[identity(row1)].reackOnly, true);

  // G5: Compacted delivery.json (>200 terminal rows pruned) while signed.json still has marker -> dispatch re-ACKs before submit with 0 doorbell rings!
  const base5 = tmpDir(t, 'nlc-reack-g5-');
  const stateRoot5 = path.join(base5, 'state');
  const mailDir5 = path.join(stateRoot5, 'mail');
  fs.mkdirSync(mailDir5, { recursive: true });
  const row5 = makeRow(76, { recipientId: AGENT_LIVE, cursor: 'cur-95' });
  const marker5 = markerFor(row5.recipientId, row5.filename, row5.digest);
  fs.writeFileSync(path.join(mailDir5, 'signed.json'), JSON.stringify({
    pending: {},
    signed: {
      [marker5]: { agentId: AGENT_LIVE, at: '2026-12-26T11:55:00.000Z', port: 'record-file', plug: 'mockrt', sessionId: SESSION_1 },
    },
  }));
  const rings5 = [];
  const fx5 = makeFakeProvider({
    catchUpPages: [],
    streamPages: [{ events: [row5], cursor: 'cur-95' }],
  });
  const bell5 = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', registeredAt: '2026-12-26T10:00:00.000Z' }];
  const mail5 = createNodeMail({
    stateRoot: stateRoot5,
    credential: {},
    provider: fx5.provider,
    doorbell: {
      list: () => bell5,
      listCached: () => bell5,
      ring: async (p) => { rings5.push(p); return { ok: true }; },
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail5.stop().catch(() => {}));

  mail5.start();
  assert.equal(await waitFor(() => fx5.acks.some((a) => a.marker === marker5), 2500), true, 'compacted row present in signed.json must re-ACK immediately');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(rings5.length, 0, 'compacted row already in signed.json must NEVER ring doorbell again');
  assert.equal(mail5.installation.state.getEntry(identity(row5)).status, 'accepted');

  // G6: Replayed unsurfaced (memo.json status === 'pending') memo MUST NOT emit a false surfaced-memo ACK,
  // and MUST still surface normally and re-ACK with its real receipt once surfaced!
  const base6 = tmpDir(t, 'nlc-reack-g6-');
  const rowPendingMemo = makeRow(77, { recipientId: AGENT_LIVE, mode: 'memo', cursor: 'cur-96' });
  const marker6 = markerFor(rowPendingMemo.recipientId, rowPendingMemo.filename, rowPendingMemo.digest);
  const acks6 = [];
  let memoSurfacedInHistory = false;
  const surfacedIso = '2026-12-31T06:40:00.000Z';
  const node6 = createNodeInstallation({
    root: base6,
    credential: {},
    provider: {
      admit: () => true,
      admitNotification: () => true,
      stream: async function* () { await new Promise(() => {}); },
      catchUp: async ({ cursor }) => ({ events: [], cursor: cursor || 'cur-96', hasMore: false }),
      content: async (r) => ({
        recipientId: r.recipientId,
        filename: r.filename,
        digest: r.digest,
        mode: 'memo',
        marker: marker6,
        prompt: 'Memo body\n' + marker6,
      }),
      deliveryAck: async (p) => { acks6.push(p); return { ok: true }; },
      received: async (p) => { acks6.push(p); return { ok: true }; },
    },
    directory: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, runtime: 'claude', mailCapabilities: ['agentmail', 'memo'] }],
    submit: async () => { throw new Error('memo must never call submit'); },
    observe: async () => (memoSurfacedInHistory
      ? { agentId: AGENT_LIVE, filename: rowPendingMemo.filename, digest: rowPendingMemo.digest, marker: marker6, receivedAt: surfacedIso, nativeSessionId: SESSION_1 }
      : null),
    resolveNaturalIdentity: async () => ({ recipientId: AGENT_LIVE }),
  });
  t.after(() => node6.stop().catch(() => {}));

  await node6.installation.handoff('poll', 'push', 1);
  // Initial ingest & drain stages memo into memo.json (status: 'pending') and marks delivery.json 'accepted'.
  await node6.installation.receiver.ingest({ events: [rowPendingMemo], cursor: 'cur-96' });
  await node6.installation.receiver.drain();
  assert.equal(node6.installation.state.getEntry(identity(rowPendingMemo)).status, 'accepted');
  assert.equal(node6.installation.memoState.load().memos[identity(rowPendingMemo)].status, 'pending');
  assert.equal(acks6.length, 0, 'staging an unsurfaced memo must not send surfaced-memo ACK');

  // Central replays the unsurfaced memo -> MUST NOT send a false surfaced-memo ACK!
  await node6.installation.receiver.ingest({ events: [{ ...rowPendingMemo, eventId: 'ev-77-r1', cursor: 'cur-97' }], cursor: 'cur-97' });
  await node6.installation.receiver.drain();
  assert.equal(acks6.length, 0, 'replaying an unsurfaced pending memo must emit 0 false surfaced-memo ACKs');
  assert.equal(node6.installation.state.getEntry(identity(rowPendingMemo)).status, 'accepted');
  assert.equal(node6.installation.state.getEntry(identity(rowPendingMemo)).reackOnly, undefined);
  assert.equal(node6.installation.memoState.load().memos[identity(rowPendingMemo)].status, 'pending', 'memo must remain pending for real surfacing');

  // Now the natural hook surfaces and confirms the memo -> real surfaced-memo ACK is emitted!
  const surfaced = await node6.installation.memo.surfaceMemos({
    recipientId: AGENT_LIVE,
    naturalTurnId: 'turn-1',
    boundary: 'UserPromptSubmit',
    nativeContext: { recipientId: AGENT_LIVE },
  });
  assert.equal(surfaced.receipts.length, 1);
  memoSurfacedInHistory = true;
  await node6.installation.memo.confirmSurface({ row: rowPendingMemo, evidence: null });
  assert.equal(node6.installation.memoState.load().memos[identity(rowPendingMemo)].status, 'surfaced');
  assert.equal(acks6.length, 1);
  assert.equal(acks6[0].state, 'surfaced-memo');
  assert.equal(acks6[0].receivedAt, surfacedIso);

  // Replay AFTER surfacing (even if native history no longer returns proof) -> re-ACKs using memoEntry.receipt!
  memoSurfacedInHistory = false;
  await node6.installation.receiver.ingest({ events: [{ ...rowPendingMemo, eventId: 'ev-77-r2', cursor: 'cur-98' }], cursor: 'cur-98' });
  await node6.installation.receiver.drain();
  assert.equal(acks6.length, 2, 'replaying an already-surfaced memo must re-ACK Central');
  assert.equal(acks6[1].state, 'surfaced-memo');
  assert.equal(acks6[1].receivedAt, surfacedIso);
});

// Boundary H: exit-4 / NATIVE_WRITER_BUSY doorbell rings keep rows queued (attemptedAt: null, 0 blocked, 0 NACK)
// and retry cleanly with backoff until the headless worker becomes free.
test('Boundary H: NATIVE_WRITER_BUSY (exit 4) emits 0 blocked and 0 delivery-nack, keeps attemptedAt null, and delivers on retry', async (t) => {
  const base = tmpDir(t, 'nlc-mail-busy-h-');
  const plugsDir = path.join(base, 'plugs');
  fs.mkdirSync(plugsDir, { recursive: true });
  fs.writeFileSync(
    path.join(plugsDir, 'mockrt-plug.cjs'),
    'module.exports = { desktop: { receivedInput: (row, marker) => typeof row.text === "string" && row.text.includes(marker) } };',
  );
  const receiptFile = path.join(base, 'receipt.jsonl');
  fs.writeFileSync(receiptFile, '');
  const stateRoot = path.join(base, 'state');
  const bell = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', receiptFile, registeredAt: '2026-12-26T10:00:00.000Z' }];
  const row = makeRow(81, { recipientId: AGENT_LIVE, cursor: 'cur-81' });
  const expectedMarker = markerFor(row.recipientId, row.filename, row.digest);

  let ringCount = 0;
  const fx = makeFakeProvider({
    catchUpPages: [],
    streamPages: [{ events: [row], cursor: 'cur-81' }],
  });
  const mail = createNodeMail({
    stateRoot,
    credential: {},
    provider: fx.provider,
    plugsDirs: [plugsDir],
    watchDebounceMs: 10,
    receiverOptions: { retryMs: 25 },
    doorbell: {
      list: () => bell,
      listCached: () => bell,
      ring: async (packet) => {
        ringCount++;
        if (ringCount === 1) {
          return { ok: false, exitCode: 4, signal: null, error: 'NATIVE_WRITER_BUSY: worker already running; mail remains queued' };
        }
        fs.appendFileSync(receiptFile, JSON.stringify({ timestamp: '2026-12-26T12:20:00.000Z', text: packet.message }) + '\n');
        return { ok: true };
      },
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail.stop().catch(() => {}));

  mail.start();
  assert.equal(await waitFor(() => fx.acks.some((a) => a.marker === expectedMarker), 2500), true, 'busy worker must retry and deliver cleanly once free');
  assert.equal(ringCount, 2);
  assert.equal(fx.nacks.length, 0, 'NATIVE_WRITER_BUSY must emit 0 delivery-nack');
  assert.equal(fx.blocked.length, 0, 'NATIVE_WRITER_BUSY must emit 0 blocked reports');
  assert.equal(mail.installation.state.getEntry(identity(row)).status, 'accepted');
});

// Boundary I: evaluateStall treats inspect === null (indeterminate) on an installed/linked plug as re-arm (0 NACK),
// clears on later receipt, and NACKs cleanly once inspect explicitly returns idle/offline or maxUnknownInspectMs elapses.
test('Boundary I: indeterminate inspect (null) on installed/linked plug re-arms with 0 NACK, settles on receipt, and NACKs once idle/offline or maxUnknownInspectMs elapses', async (t) => {
  const base = tmpDir(t, 'nlc-mail-unknown-i-');
  const plugsDir = path.join(base, 'plugs');
  fs.mkdirSync(plugsDir, { recursive: true });
  fs.writeFileSync(
    path.join(plugsDir, 'mockrt-plug.cjs'),
    'module.exports = { desktop: { receivedInput: (row, marker) => typeof row.text === "string" && row.text.includes(marker) } };',
  );

  // I1: inspect returns null twice -> 0 NACK, then receipt arrives -> delivery-ack with 0 NACK!
  const receipt1 = path.join(base, 'receipt1.jsonl');
  fs.writeFileSync(receipt1, '');
  const bell1 = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', receiptFile: receipt1, registeredAt: '2026-12-26T10:00:00.000Z' }];
  const row1 = makeRow(82, { recipientId: AGENT_LIVE, cursor: 'cur-82' });
  const marker1 = markerFor(row1.recipientId, row1.filename, row1.digest);
  let inspectCalls1 = 0;
  let lastPacket1 = null;
  const fx1 = makeFakeProvider({ catchUpPages: [], streamPages: [{ events: [row1], cursor: 'cur-82' }] });
  const mail1 = createNodeMail({
    stateRoot: path.join(base, 'state1'),
    credential: {},
    provider: fx1.provider,
    plugsDirs: [plugsDir],
    blockedStallMs: 30,
    maxUnknownInspectMs: 5000,
    watchDebounceMs: 10,
    inspectSessionState: async () => {
      inspectCalls1++;
      if (inspectCalls1 === 2 && lastPacket1) {
        fs.appendFileSync(receipt1, JSON.stringify({ timestamp: '2026-12-26T12:25:00.000Z', text: lastPacket1.message }) + '\n');
      }
      return null;
    },
    doorbell: {
      list: () => bell1,
      listCached: () => bell1,
      ring: async (packet) => { lastPacket1 = packet; return { ok: true }; },
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail1.stop().catch(() => {}));

  mail1.start();
  assert.equal(await waitFor(() => fx1.acks.some((a) => a.marker === marker1), 2500), true, 'receipt after indeterminate inspect must ACK');
  assert.ok(inspectCalls1 >= 2, 'indeterminate inspect must re-arm rather than stalling on first check');
  assert.equal(fx1.nacks.length, 0, 'indeterminate inspect must emit 0 delivery-nack while re-arming');
  assert.equal(fx1.blocked.length, 0, 'indeterminate inspect must emit 0 blocked reports while re-arming');

  // I2: inspect returns null once (0 NACK), then explicitly returns 'idle' -> emits agent_cannot_start_turn NACK!
  const receipt2 = path.join(base, 'receipt2.jsonl');
  fs.writeFileSync(receipt2, '');
  const bell2 = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', receiptFile: receipt2, registeredAt: '2026-12-26T10:00:00.000Z' }];
  const row2 = makeRow(83, { recipientId: AGENT_LIVE, cursor: 'cur-83' });
  let inspectCalls2 = 0;
  let nacksAfterFirstUnknown = -1;
  const fx2 = makeFakeProvider({ catchUpPages: [], streamPages: [{ events: [row2], cursor: 'cur-83' }] });
  const mail2 = createNodeMail({
    stateRoot: path.join(base, 'state2'),
    credential: {},
    provider: fx2.provider,
    plugsDirs: [plugsDir],
    blockedStallMs: 30,
    maxUnknownInspectMs: 5000,
    inspectSessionState: async () => {
      inspectCalls2++;
      if (inspectCalls2 === 1) {
        nacksAfterFirstUnknown = fx2.nacks.length;
        return null;
      }
      return 'idle';
    },
    doorbell: { list: () => bell2, listCached: () => bell2, ring: async () => ({ ok: true }) },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail2.stop().catch(() => {}));

  mail2.start();
  assert.equal(await waitFor(() => fx2.nacks.some((n) => n.filename === row2.filename), 2500), true, 'transition from null to idle must emit NACK');
  assert.equal(nacksAfterFirstUnknown, 0);
  assert.equal(inspectCalls2, 2);
  assert.equal(fx2.nacks[0].reason, 'agent_cannot_start_turn');

  // I3: inspect stays null past maxUnknownInspectMs -> emits agent_cannot_start_turn NACK!
  const receipt3 = path.join(base, 'receipt3.jsonl');
  fs.writeFileSync(receipt3, '');
  const bell3 = [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'mockrt', receiptFile: receipt3, registeredAt: '2026-12-26T10:00:00.000Z' }];
  const row3 = makeRow(84, { recipientId: AGENT_LIVE, cursor: 'cur-84' });
  let inspectCalls3 = 0;
  const fx3 = makeFakeProvider({ catchUpPages: [], streamPages: [{ events: [row3], cursor: 'cur-84' }] });
  const mail3 = createNodeMail({
    stateRoot: path.join(base, 'state3'),
    credential: {},
    provider: fx3.provider,
    plugsDirs: [plugsDir],
    blockedStallMs: 25,
    maxUnknownInspectMs: 75,
    inspectSessionState: async () => { inspectCalls3++; return null; },
    doorbell: { list: () => bell3, listCached: () => bell3, ring: async () => ({ ok: true }) },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail3.stop().catch(() => {}));

  mail3.start();
  assert.equal(await waitFor(() => fx3.nacks.some((n) => n.filename === row3.filename), 2500), true, 'persistent null inspect past maxUnknownInspectMs must eventually NACK');
  assert.ok(inspectCalls3 >= 2, 'must re-arm at least once before maxUnknownInspectMs elapses');
  assert.equal(fx3.nacks[0].reason, 'agent_cannot_start_turn');
});

// Boundary J: permanent delivery-nack rejections (403 recipient_refused / mail_gone, 410, 404 mail_gone)
// settle orphaned delivery.json rows as undeliverable per-item without disabling global NACKs,
// while transient 5xx errors keep retrying and 404 route-unsupported still disables NACKs.
test('Boundary J: permanent 403 recipient_refused / mail_gone / 410 / 404 mail_gone delivery-nacks settle orphaned rows undeliverable per-item without disabling global NACKs', async (t) => {
  const AGENT_OLD_1 = '55555555-5555-4555-8555-555555555555';
  const AGENT_OLD_2 = '66666666-6666-4666-8666-666666666666';
  const AGENT_GONE_403 = '77777777-7777-4777-8777-777777777777';
  const AGENT_GONE_410 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const AGENT_GONE_404 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const AGENT_TRANSIENT = '88888888-8888-4888-8888-888888888888';
  const AGENT_VALID_UNADMITTED = '99999999-9999-4999-8999-999999999999';
  const registeredAt = '2026-12-26T10:00:00.000Z';

  // J1: Orphaned delivery.json staged rows with permanent rejections settle undeliverable and never retry across restarts,
  // while valid recipients continue NACKing normally and mail_gone settles only the targeted row (not sibling rows).
  const stateRoot = tmpDir(t, 'nlc-mail-perm-nack-j1-');
  const deliveryFile = path.join(stateRoot, 'mail', 'delivery.json');
  const rowOld1a = makeRow(901, { recipientId: AGENT_OLD_1, cursor: 'cur-901' });
  const rowOld1b = makeRow(902, { recipientId: AGENT_OLD_1, cursor: 'cur-902' });
  const rowOld2 = makeRow(903, { recipientId: AGENT_OLD_2, cursor: 'cur-903' });
  const rowGone403 = makeRow(904, { recipientId: AGENT_GONE_403, cursor: 'cur-904' });
  const rowGone403Sibling = makeRow(909, { recipientId: AGENT_GONE_403, cursor: 'cur-909' });
  const rowGone410 = makeRow(905, { recipientId: AGENT_GONE_410, cursor: 'cur-905' });
  const rowGone404 = makeRow(906, { recipientId: AGENT_GONE_404, cursor: 'cur-906' });
  const rowValid1 = makeRow(907, { recipientId: AGENT_VALID_UNADMITTED, cursor: 'cur-907' });
  const rowValid2 = makeRow(908, { recipientId: AGENT_VALID_UNADMITTED, cursor: 'cur-908' });

  const st = createState(deliveryFile, { owner: 'push', generation: 1, rows: {}, memos: {} }, { journal: true, sharedSnapshots: true });
  const initial = st.load();
  st.save({
    ...initial,
    owner: 'push',
    generation: 1,
    cursor: 'cur-909',
    rows: {
      [identity(rowOld1a)]: { row: rowOld1a, status: 'staged', owner: 'push', generation: 1 },
      [identity(rowOld1b)]: { row: rowOld1b, status: 'staged', owner: 'push', generation: 1 },
      [identity(rowOld2)]: { row: rowOld2, status: 'staged', owner: 'push', generation: 1 },
      [identity(rowGone403)]: { row: rowGone403, status: 'staged', owner: 'push', generation: 1 },
      [identity(rowGone403Sibling)]: { row: rowGone403Sibling, status: 'staged', owner: 'push', generation: 1 },
      [identity(rowGone410)]: { row: rowGone410, status: 'staged', owner: 'push', generation: 1 },
      [identity(rowGone404)]: { row: rowGone404, status: 'staged', owner: 'push', generation: 1 },
      [identity(rowValid1)]: { row: rowValid1, status: 'staged', owner: 'push', generation: 1 },
    },
  });

  const makeRejectingProvider = (extraCatchUp = []) => {
    const nackAttempts = [];
    const fx = makeFakeProvider({ catchUpPages: extraCatchUp, streamPages: [] });
    fx.provider.deliveryNack = async (payload) => {
      nackAttempts.push(payload);
      if (payload.recipientId === AGENT_OLD_1 || payload.recipientId === AGENT_OLD_2) {
        throw Object.assign(new Error('Mail recipient refused for this installation.'), { status: 403, reason: 'recipient_refused' });
      }
      if (payload.filename === rowGone403.filename) {
        throw Object.assign(new Error('Mail is gone.'), { status: 403, reason: 'mail_gone' });
      }
      if (payload.filename === rowGone410.filename) {
        throw Object.assign(new Error('Gone'), { status: 410 });
      }
      if (payload.filename === rowGone404.filename) {
        throw Object.assign(new Error('Mail no longer exists.'), { status: 404, reason: 'mail_gone' });
      }
      fx.nacks.push(payload);
      return { ok: true };
    };
    return { provider: fx.provider, nacks: fx.nacks, nackAttempts };
  };

  const run1 = makeRejectingProvider();
  const mail1 = createNodeMail({
    stateRoot,
    credential: {},
    provider: run1.provider,
    doorbell: {
      list: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'fake', registeredAt }],
      listCached: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'fake', registeredAt }],
      ring: async () => ({ ok: true }),
    },
    portBus: { subscribe: () => () => {} },
  });

  mail1.start();
  const settledAll = await waitFor(() => {
    const rows = st.load().rows || {};
    return [rowOld1a, rowOld1b, rowOld2, rowGone403, rowGone410, rowGone404].every((r) => rows[identity(r)]?.status === 'undeliverable')
      && run1.nacks.some((n) => n.filename === rowValid1.filename);
  }, 2500);
  await mail1.stop();

  assert.equal(settledAll, true, 'all permanently rejected rows must settle as undeliverable while valid recipient still NACKs');

  const persisted = st.load().rows || {};
  for (const r of [rowOld1a, rowOld1b, rowOld2, rowGone403, rowGone410, rowGone404]) {
    const entry = persisted[identity(r)];
    assert.equal(entry?.status, 'undeliverable', `${r.filename} must be durably settled as undeliverable`);
    assert.ok(Number.isFinite(entry?.settledAt), `${r.filename} must record settledAt`);
    assert.match(String(entry?.reason || ''), /^delivery_nack_/, `${r.filename} must record delivery_nack_* reason`);
  }
  assert.equal(persisted[identity(rowGone403Sibling)]?.status, 'staged', 'mail_gone must settle only the gone row, leaving sibling rows staged');
  assert.equal(persisted[identity(rowValid1)]?.status, 'staged', 'accepted NACK row must not be settled as undeliverable');

  // Restart a fresh mail receiver against the same stateRoot (simulating reconnect/restart cycles) with a new valid unadmitted mail.
  const run2 = makeRejectingProvider([
    { events: [rowValid2], cursor: 'cur-908', hasMore: false, mailReconcile: { hasMore: false, cursor: null } },
  ]);
  const mail2 = createNodeMail({
    stateRoot,
    credential: {},
    provider: run2.provider,
    doorbell: {
      list: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'fake', registeredAt }],
      listCached: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'fake', registeredAt }],
      ring: async () => ({ ok: true }),
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mail2.stop().catch(() => {}));

  mail2.start();
  const gotValid2 = await waitFor(() => run2.nacks.some((n) => n.filename === rowValid2.filename) && run2.nacks.some((n) => n.filename === rowGone403Sibling.filename), 2500);
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(gotValid2, true, 'live valid recipient and surviving sibling row must still emit delivery-nack after restart');
  const orphanedRetries = run2.nackAttempts.filter((a) => [rowOld1a.filename, rowOld1b.filename, rowOld2.filename, rowGone403.filename, rowGone410.filename, rowGone404.filename].includes(a.filename));
  assert.deepEqual(orphanedRetries, [], 'permanently rejected orphaned rows must never be re-NACKed across restarts');

  // J2: Transient 503 NACK error does NOT settle the row and DOES retry after restart.
  const stateRoot2 = tmpDir(t, 'nlc-mail-transient-nack-j2-');
  const deliveryFile2 = path.join(stateRoot2, 'mail', 'delivery.json');
  const rowTransient = makeRow(920, { recipientId: AGENT_TRANSIENT, cursor: 'cur-920' });
  const st2 = createState(deliveryFile2, { owner: 'push', generation: 1, rows: {}, memos: {} }, { journal: true, sharedSnapshots: true });
  st2.save({
    ...st2.load(),
    owner: 'push',
    generation: 1,
    cursor: 'cur-920',
    rows: { [identity(rowTransient)]: { row: rowTransient, status: 'staged', owner: 'push', generation: 1 } },
  });

  let transientCalls = 0;
  const makeTransientProvider = () => {
    const fx = makeFakeProvider({ catchUpPages: [], streamPages: [] });
    fx.provider.deliveryNack = async (payload) => {
      transientCalls++;
      if (transientCalls === 1) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
      fx.nacks.push(payload);
      return { ok: true };
    };
    return fx;
  };

  const t1 = makeTransientProvider();
  const mailT1 = createNodeMail({
    stateRoot: stateRoot2,
    credential: {},
    provider: t1.provider,
    doorbell: {
      list: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'fake', registeredAt }],
      listCached: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'fake', registeredAt }],
      ring: async () => ({ ok: true }),
    },
    portBus: { subscribe: () => () => {} },
  });
  mailT1.start();
  assert.equal(await waitFor(() => transientCalls >= 1, 2000), true);
  await new Promise((r) => setTimeout(r, 40));
  await mailT1.stop();
  assert.equal(st2.load().rows[identity(rowTransient)]?.status, 'staged', 'transient 503 must leave row staged');

  const t2 = makeTransientProvider();
  const mailT2 = createNodeMail({
    stateRoot: stateRoot2,
    credential: {},
    provider: t2.provider,
    doorbell: {
      list: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'fake', registeredAt }],
      listCached: () => [{ agentId: AGENT_LIVE, sessionId: SESSION_1, plug: 'fake', registeredAt }],
      ring: async () => ({ ok: true }),
    },
    portBus: { subscribe: () => () => {} },
  });
  t.after(() => mailT2.stop().catch(() => {}));
  mailT2.start();
  assert.equal(await waitFor(() => t2.nacks.some((n) => n.filename === rowTransient.filename), 2000), true, 'transient 503 must retry and succeed on next cycle');

  // J3: createProvider must not treat 404 reason=mail_gone as global nackUnsupported, while bare 404 still marks unsupported.
  const urls = [];
  let mode404 = 'mail_gone';
  const realProv = createProvider({
    credential: {
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: 'tok',
      localPrincipalDigest: 'a'.repeat(64),
    },
    receiver: 'node',
    admit: () => true,
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (mode404 === 'mail_gone') {
        return new Response(JSON.stringify({ error: 'Mail no longer exists.', reason: 'mail_gone' }), { status: 404, headers: { 'content-type': 'application/json' } });
      }
      if (mode404 === 'ok') {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    },
  });
  await assert.rejects(
    () => realProv.deliveryNack({ recipientId: AGENT_GONE_404, filename: rowGone404.filename, digest: rowGone404.digest, reason: 'no_live_session' }, { fallbackToBlocked: false }),
    (err) => err && err.status === 404 && err.reason === 'mail_gone',
  );
  mode404 = 'ok';
  const okAfterMailGone = await realProv.deliveryNack({ recipientId: AGENT_VALID_UNADMITTED, filename: rowValid1.filename, digest: rowValid1.digest, reason: 'no_live_session' }, { fallbackToBlocked: false });
  assert.equal(okAfterMailGone.ok, true, '404 with reason=mail_gone must not trip provider nackUnsupported');
  assert.equal(urls.filter((u) => u.endsWith('/runtime/agentmail/delivery-nack')).length, 2);

  mode404 = 'route_404';
  const unsupportedRes = await realProv.deliveryNack({ recipientId: AGENT_VALID_UNADMITTED, filename: rowValid2.filename, digest: rowValid2.digest, reason: 'no_live_session' }, { fallbackToBlocked: false });
  assert.equal(unsupportedRes.unsupported, true, 'bare 404 without mail_gone must still trip provider nackUnsupported');
});
