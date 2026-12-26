'use strict';
// REPA-2026-12-13-32: PC NLC Node carrier-receiver must not starve fresh delivery receipts behind old uncertain rows.
// 1. recover() (called every 60s by QUIET_STREAM_CATCHUP and by mail.cjs on receipt sign) and ingest() must not reset reconcileAfter back to row 1.
// 2. Newly signed receipts (from watchRecord / portBus) and already-signed receipts in signed.json at startup must be prioritized and settled promptly ahead of old uncertain backlog.
// 3. Reconciling a row that settles must not engage exponential unsettledHold backoff.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInstallation } = require('../../lib/carrier-receiver-delivery.cjs');
const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const { createNodeInstallation } = require('../../lib/carrier-receiver-node.cjs');
const { markerFor } = require('../../lib/agent-mail-memo-delivery.cjs');

const AGENT = '11111111-1111-4111-8111-111111111111';
const SESSION = '22222222-2222-4222-8222-222222222222';
const hex = (n) => n.toString(16).padStart(64, '0');
const makeRow = (n, { recipientId = AGENT, expiresAt = null } = {}) => ({
  version: 1,
  eventId: 'ev-' + n,
  cursor: 'cur-' + n,
  recipientId,
  filename: 'decision-' + hex(n) + '.json',
  digest: hex(n + 10000),
  mode: 'agentmail',
  expiresAt,
});

function seedUncertain(state, rows, binding = { agentId: AGENT, sessionId: 'old-claude', runtime: 'claude', nativeSessionId: null, nativeTranscriptPath: null, nativeStateRoot: null }) {
  const cur = state.load();
  const next = { ...cur, owner: 'push', generation: 1, rows: { ...(cur.rows || {}) } };
  for (const row of rows) {
    const k = JSON.stringify([row.recipientId, row.filename, row.digest]);
    next.rows[k] = { row, status: 'uncertain', nativeBinding: binding, attemptedAt: Date.now() - 86400000, reason: 'old uncertain' };
  }
  state.save(next);
}

test('recover() and ingest() do not reset reconcileAfter back to row 1, so circular reconciliation reaches tail rows', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-starve-cursor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rows = [1, 2, 3, 4, 5].map((n) => makeRow(n));
  const reconciledOrder = [];
  const targetFilename = rows[4].filename;
  const provider = {
    admit: () => true,
    admitNotification: () => true,
    stream: async function* () { await new Promise(() => {}); },
    catchUp: async ({ cursor }) => ({ events: [], cursor: cursor || 'cur-5', hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } }),
  };
  const native = {
    admit: () => true,
    async dispatch() { throw new Error('unexpected new dispatch'); },
    async reconcile(row) {
      reconciledOrder.push(row.filename);
      return row.filename === targetFilename ? { status: 'received' } : { status: 'uncertain' };
    },
  };
  let fakeNow = 1000000;
  const inst = createInstallation({
    stateFile: path.join(dir, 'delivery.json'),
    memoFile: path.join(dir, 'memo.json'),
    provider,
    native,
    memoDependencies: {},
    resolveNativeIdentity: async () => null,
    receiverOptions: { receiver: 'node', registeredOnly: true, retryMs: 10, now: () => fakeNow },
  });
  seedUncertain(inst.state, rows);
  await inst.receiver.recover();
  for (let i = 0; i < 6; i++) {
    fakeNow += 60000; // simulate 60s quietCatchUp rotation calling recover() before each drain
    await inst.receiver.recover();
    await inst.receiver.drain();
  }
  const finalRows = inst.state.load().rows;
  const targetEntry = finalRows[JSON.stringify([AGENT, targetFilename, rows[4].digest])];
  assert.equal(targetEntry.status, 'accepted', 'tail row 5 must be reached and accepted across recover() cycles; seen: ' + JSON.stringify(reconciledOrder));
  await inst.stop();
});

test('newly signed receipt via watchRecord settles immediately ahead of 50 old uncertain rows in delivery.json', async (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-starve-live-'));
  const dbPath = path.join(dir, SESSION + '.db');
  const writer = new DatabaseSync(dbPath);
  let mail;
  try {
    writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob);');
    const oldRows = Array.from({ length: 50 }, (_, i) => makeRow(i + 1));
    const freshRow = makeRow(51);
    const freshMarker = markerFor(freshRow.recipientId, freshRow.filename, freshRow.digest);
    const receivedCalls = [];
    const contentCalls = [];
    const PLUGS = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
    const doorbell = {
      list: () => [{ agentId: AGENT, plug: 'antigravity', sessionId: SESSION, registeredAt: '2026-12-01T00:00:00.000Z', receiptFile: dbPath }],
      ring: async () => ({ ok: true }),
    };
    const provider = {
      admit: () => true,
      admitNotification: () => true,
      stream: async function* () { await new Promise(() => {}); },
      catchUp: async ({ cursor }) => ({ events: [], cursor: cursor || 'cur-51', hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } }),
      content: async (row) => {
        contentCalls.push(row.filename);
        return { recipientId: row.recipientId, filename: row.filename, digest: row.digest, marker: markerFor(row.recipientId, row.filename, row.digest), prompt: 'hello ' + markerFor(row.recipientId, row.filename, row.digest) };
      },
      received: async (row) => { receivedCalls.push(row.filename); return { ok: true }; },
    };
    const signedEvents = [];
    let triggerStreamStart = () => {};
    mail = createNodeMail({
      stateRoot: dir,
      credential: {},
      doorbell,
      portBus: { subscribe: () => () => {} },
      plugsDirs: [PLUGS],
      provider,
      onSigned: (m) => signedEvents.push(m),
      install: (opts) => { triggerStreamStart = opts.onStreamStart; return createNodeInstallation({ ...opts, receiverOptions: { ...opts.receiverOptions, retryMs: 5000 } }); },
    });
    seedUncertain(mail.installation.state, oldRows);
    // Stage fresh row as staged after stream start so deliverable() accepts decision-*.json.
    await mail.installation.state.save({
      ...mail.installation.state.load(),
      rows: {
        ...mail.installation.state.load().rows,
        [JSON.stringify([freshRow.recipientId, freshRow.filename, freshRow.digest])]: {
          row: freshRow,
          status: 'staged',
        },
      },
    });
    triggerStreamStart();
    await mail.installation.receiver.recover();
    await mail.installation.receiver.drain();
    // Drain dispatched freshRow, which went uncertain waiting for WAL; now write WAL step_type 101!
    writer.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(1, 101, Buffer.from('incoming ' + freshMarker, 'utf8'));
    for (let i = 0; i < 40 && !receivedCalls.includes(freshRow.filename); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(receivedCalls.includes(freshRow.filename), 'fresh row must settle to Central promptly without scanning 50 old rows; received=' + JSON.stringify(receivedCalls) + ' contentCalls=' + contentCalls.length);
    const entry = mail.installation.state.load().rows[JSON.stringify([freshRow.recipientId, freshRow.filename, freshRow.digest])];
    assert.equal(entry.status, 'accepted');
    assert.ok(contentCalls.length <= 5, 'must not scan all 50 old rows to reach the fresh signed row; contentCalls=' + contentCalls.length);
  } finally {
    if (mail) try { await mail.stop(); } catch { /* stopped */ }
    try { writer.close(); } catch { /* closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('at startup, rows already signed in signed.json settle promptly ahead of old uncertain backlog', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-starve-boot-'));
  let mail;
  try {
    const oldRows = Array.from({ length: 30 }, (_, i) => makeRow(i + 1));
    const signedRows = [makeRow(31), makeRow(32)];
    const mailDir = path.join(dir, 'mail');
    fs.mkdirSync(mailDir, { recursive: true });
    const signedLedger = { pending: {}, signed: {} };
    for (const r of signedRows) {
      signedLedger.signed[markerFor(r.recipientId, r.filename, r.digest)] = {
        agentId: AGENT,
        at: '2026-12-13T15:24:00.000Z',
        port: 'record-file',
        plug: 'antigravity',
        sessionId: SESSION,
      };
    }
    fs.writeFileSync(path.join(mailDir, 'signed.json'), JSON.stringify(signedLedger));
    const receivedCalls = [];
    const contentCalls = [];
    const doorbell = {
      list: () => [{ agentId: AGENT, plug: 'antigravity', sessionId: SESSION, registeredAt: '2026-12-01T00:00:00.000Z' }],
      ring: async () => ({ ok: true }),
    };
    const provider = {
      admit: () => true,
      admitNotification: () => true,
      stream: async function* () { await new Promise(() => {}); },
      catchUp: async ({ cursor }) => ({ events: [], cursor: cursor || 'cur-32', hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } }),
      content: async (row) => {
        contentCalls.push(row.filename);
        return { recipientId: row.recipientId, filename: row.filename, digest: row.digest, marker: markerFor(row.recipientId, row.filename, row.digest), prompt: 'hello' };
      },
      received: async (row) => { receivedCalls.push(row.filename); return { ok: true }; },
    };
    let triggerStreamStart = () => {};
    mail = createNodeMail({
      stateRoot: dir,
      credential: {},
      doorbell,
      portBus: { subscribe: () => () => {} },
      provider,
      install: (opts) => { triggerStreamStart = opts.onStreamStart; return createNodeInstallation({ ...opts, receiverOptions: { ...opts.receiverOptions, retryMs: 5000 } }); },
    });
    seedUncertain(mail.installation.state, [...oldRows, ...signedRows]);
    // Simulate real boot sequence: recover -> stream opens (onStreamStart triggers prioritizeSigned + drain).
    await mail.installation.receiver.recover();
    triggerStreamStart();
    for (let i = 0; i < 40 && receivedCalls.length < signedRows.length; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(receivedCalls.sort(), signedRows.map((r) => r.filename).sort(), 'both already-signed tail rows must settle immediately');
    assert.ok(contentCalls.length <= 4, 'should not scan all 30 old rows; contentCalls=' + contentCalls.length);
  } finally {
    if (mail) try { await mail.stop(); } catch { /* stopped */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('priorityReconcile drains multiple signed rows without retryHold throttling when recipient has a prior uncertain error, newest live row first', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-starve-prio-'));
  let mail;
  try {
    const oldDead = Array.from({ length: 10 }, (_, i) => makeRow(i + 1));
    const preSigned = Array.from({ length: 6 }, (_, i) => makeRow(20 + i));
    const mailDir = path.join(dir, 'mail');
    fs.mkdirSync(mailDir, { recursive: true });
    const signedLedger = { pending: {}, signed: {} };
    preSigned.forEach((r, idx) => {
      signedLedger.signed[markerFor(r.recipientId, r.filename, r.digest)] = {
        agentId: AGENT,
        at: new Date(Date.UTC(2026, 11, 8 + idx, 10, 0, 0)).toISOString(),
        port: 'record-file',
        plug: 'antigravity',
        sessionId: SESSION,
      };
    });
    fs.writeFileSync(path.join(mailDir, 'signed.json'), JSON.stringify(signedLedger));
    const receivedOrder = [];
    const doorbell = {
      list: () => [{ agentId: AGENT, plug: 'antigravity', sessionId: SESSION, registeredAt: '2026-12-01T00:00:00.000Z' }],
      ring: async () => ({ ok: true }),
    };
    const provider = {
      admit: () => true,
      admitNotification: () => true,
      stream: async function* () { await new Promise(() => {}); },
      catchUp: async ({ cursor }) => ({ events: [], cursor: cursor || 'cur-30', hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } }),
      content: async (row) => ({ recipientId: row.recipientId, filename: row.filename, digest: row.digest, marker: markerFor(row.recipientId, row.filename, row.digest), prompt: 'hello' }),
      received: async (row) => { receivedOrder.push(row.filename); return { ok: true }; },
    };
    let triggerStreamStart = () => {};
    mail = createNodeMail({
      stateRoot: dir,
      credential: {},
      doorbell,
      portBus: { subscribe: () => () => {} },
      provider,
      // Long retryMs (60s) proves retryHold must NOT throttle healthy prioritized reconciles even after an uncertain dispatch error.
      install: (opts) => { triggerStreamStart = opts.onStreamStart; return createNodeInstallation({ ...opts, receiverOptions: { ...opts.receiverOptions, retryMs: 60000 } }); },
    });
    seedUncertain(mail.installation.state, [...oldDead, ...preSigned]);
    // Stage a brand-new row that fails its initial submit with "Native acceptance remains uncertain", populating receiver errors[AGENT]!
    const liveRow = makeRow(99);
    await mail.installation.state.save({
      ...mail.installation.state.load(),
      rows: {
        ...mail.installation.state.load().rows,
        [JSON.stringify([liveRow.recipientId, liveRow.filename, liveRow.digest])]: { row: liveRow, status: 'staged' },
      },
    });
    await mail.installation.receiver.recover();
    triggerStreamStart();
    for (let i = 0; i < 40 && receivedOrder.length < preSigned.length; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(receivedOrder.length, preSigned.length, 'all 6 pre-signed rows must drain immediately despite uncertain error; got ' + receivedOrder.length);
    assert.equal(receivedOrder[0], preSigned[preSigned.length - 1].filename, 'newest pre-signed row must settle first');
  } finally {
    if (mail) try { await mail.stop(); } catch { /* stopped */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
