'use strict';
// NN2-2026-12-20-01: TDD regression suite for the 3 verified forensic root causes of NLC Node 24/7 churn:
// 1. SQLite WAL -shm self-trigger loop, stat-gated incremental findReceipt, incremental .jsonl byte-offset reader,
//    coalesced per-file watcher + debounce + TTL, and safe doorbell.json pruning.
// 2. delivery.json compaction on startup/checkpoint, immortal uncertain >24h expiration, missing receiptFile expiry,
//    zero disk writes on idle/empty catch-up cycles, and signed.json non-thrash during observe().
// 3. Persistent HTTP keep-alive socket reuse (>5s gap), 403/404/410 content refusal cache, and unchanged capabilities non-reupload.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');

const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
const { createState } = require('../../lib/carrier-receiver-state.cjs');
const { createOwner } = require('../../lib/carrier-receiver-owner.cjs');
const { createInstallation } = require('../../lib/carrier-receiver-delivery.cjs');
const { createNodeInstallation } = require('../../lib/carrier-receiver-node.cjs');
const { createProvider, createKeepAliveFetch } = require('../../lib/carrier-receiver-provider.cjs');
const { markerFor } = require('../../lib/agent-mail-memo-delivery.cjs');
const agyWake = require('../../packages/nlc-central-transport/plugs/antigravity-desktop-wake.cjs');

const AGENT = '11111111-1111-4111-8111-111111111111';
const SESSION = '37cf5882-c448-4a5f-bb27-ca10b74bec19';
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

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ============================================================================
// 1. SQLite WAL -shm self-trigger loop & stat-gated incremental findReceipt
// ============================================================================

test('1a. closed SQLite WAL .db does not self-trigger a -shm watch loop in createNodeMail', async (t) => {
  const dir = tmpDir(t, 'nlc-churn-shm-');
  const plugsDir = path.join(dir, 'plugs');
  fs.mkdirSync(plugsDir, { recursive: true });
  const dbPath = path.join(dir, AGENT + '.db');

  // Create a real WAL-mode SQLite DB, insert an unrelated row, then CLOSE the writer
  // so opening read-only creates/touches -shm.
  const writer = new DatabaseSync(dbPath);
  writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob);');
  writer.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(1, 101, Buffer.from('earlier step', 'utf8'));
  writer.close();

  const countFile = path.join(dir, 'find-count.txt');
  fs.writeFileSync(countFile, '0');
  const agyWakePath = path.resolve(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs', 'antigravity-desktop-wake.cjs');
  fs.writeFileSync(
    path.join(plugsDir, 'walspy-plug.cjs'),
    `'use strict';
const fs = require('node:fs');
const real = require(${JSON.stringify(agyWakePath)});
module.exports = {
  desktop: {
    findReceipt(args) {
      const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1;
      fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
      return real.findReceipt(args);
    },
  },
};
`,
  );

  const doorbell = {
    list: () => [{ agentId: AGENT, plug: 'walspy', sessionId: AGENT, registeredAt: '2026-12-01T00:00:00.000Z', receiptFile: dbPath }],
    ring: async () => ({ ok: true }),
  };
  let opts;
  const mail = createNodeMail({
    stateRoot: path.join(dir, 'state'),
    credential: {},
    doorbell,
    portBus: { subscribe: () => () => {} },
    plugsDirs: [plugsDir],
    watchDebounceMs: 30,
    install: (o) => {
      opts = o;
      return { installation: { receiver: { recover: async () => {}, drain: async () => {} } }, async stop() {} };
    },
  });
  try {
    const marker = 'NLC-AGENTMAIL-INCOMING-' + 'a'.repeat(64);
    const row = makeRow(1);
    await opts.submit({ row, content: { marker, prompt: 'hello' }, binding: { agentId: AGENT } });
    // Now simulate a read-only open of the closed WAL DB (which creates/mutates -shm) OR direct -shm touch while watching!
    const probe = new DatabaseSync(dbPath, { readOnly: true });
    probe.prepare('SELECT count(*) FROM steps').get();
    probe.close();
    fs.writeFileSync(dbPath + '-shm', Buffer.alloc(32, 1));
    // Wait 450ms: if -shm triggers watchRecordPath, findReceipt will fire repeatedly!
    await new Promise((r) => setTimeout(r, 450));
    const calls = Number(fs.readFileSync(countFile, 'utf8'));
    assert.equal(calls, 1, `findReceipt must run exactly ONCE on a closed WAL db without -shm self-trigger loop, got ${calls}`);
  } finally {
    await mail.stop();
  }
});

test('1b. antigravity-desktop-wake.findReceipt is stat-gated and incremental (0 extra SQLite opens when unchanged)', (t) => {
  const dir = tmpDir(t, 'nlc-churn-agy-');
  const dbPath = path.join(dir, AGENT + '.db');
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob);');
    const m1 = 'NLC-AGENTMAIL-INCOMING-' + '1'.repeat(64);
    const m2 = 'NLC-AGENTMAIL-INCOMING-' + '2'.repeat(64);
    const m3 = 'NLC-AGENTMAIL-INCOMING-' + '3'.repeat(64);
    writer.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(1, 101, Buffer.from('step 1 ' + m1, 'utf8'));

    assert.equal(typeof agyWake._getReceiptOpenCount, 'function', 'expected _getReceiptOpenCount diagnostic hook');
    const before = agyWake._getReceiptOpenCount();

    // First call opens SQLite once and finds m1.
    const r1 = agyWake.findReceipt({ file: dbPath, marker: m1 });
    assert.ok(r1 && Number.isFinite(Date.parse(r1.at)));
    assert.equal(agyWake._getReceiptOpenCount() - before, 1, 'first scan opens SQLite once');

    // Checking m2 (not present) and m1 (present) while file is unchanged must do 0 SQLite opens!
    assert.equal(agyWake.findReceipt({ file: dbPath, marker: m2 }), null);
    assert.ok(agyWake.findReceipt({ file: dbPath, marker: m1 }));
    assert.equal(agyWake.findReceipt({ file: dbPath, marker: m3 }), null);
    assert.equal(agyWake._getReceiptOpenCount() - before, 1, 'unchanged DB+WAL must perform 0 additional SQLite opens');

    // Insert m2 into WAL -> file/wal changes -> 1 incremental SQLite open finds m2!
    writer.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(2, 101, Buffer.from('step 2 ' + m2, 'utf8'));
    const r2 = agyWake.findReceipt({ file: dbPath, marker: m2 });
    assert.ok(r2 && Number.isFinite(Date.parse(r2.at)), 'incremental WAL scan finds newly appended m2');
    assert.equal(agyWake._getReceiptOpenCount() - before, 2, 'WAL growth triggers exactly 1 incremental SQLite open');

    // Subsequent check of both m1 and m2 does 0 opens.
    assert.ok(agyWake.findReceipt({ file: dbPath, marker: m1 }));
    assert.ok(agyWake.findReceipt({ file: dbPath, marker: m2 }));
    assert.equal(agyWake._getReceiptOpenCount() - before, 2);
  } finally {
    try { writer.close(); } catch {}
  }

  // Recreate/replace DB from scratch with idx=1 containing m3 -> resets cursor cleanly!
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(dbPath + '-wal', { force: true });
  fs.rmSync(dbPath + '-shm', { force: true });
  const m3 = 'NLC-AGENTMAIL-INCOMING-' + '3'.repeat(64);
  const recreated = new DatabaseSync(dbPath);
  try {
    recreated.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob);');
    recreated.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(1, 101, Buffer.from('recreated ' + m3, 'utf8'));
    const r3 = agyWake.findReceipt({ file: dbPath, marker: m3 });
    assert.ok(r3 && Number.isFinite(Date.parse(r3.at)), 'recreated DB resets incremental cursor and finds idx=1');
  } finally {
    try { recreated.close(); } catch {}
  }
});

// ============================================================================
// 2. Incremental .jsonl byte-offset reader
// ============================================================================

test('1c. incremental .jsonl reader does 0 reads when unchanged and reads only appended delta bytes on growth', async (t) => {
  const dir = tmpDir(t, 'nlc-churn-jsonl-');
  const recordFile = path.join(dir, SESSION + '.jsonl');
  // Create a ~1.5 MB jsonl file (larger than INITIAL_TAIL_BYTES).
  const padLine = JSON.stringify({ type: 'user', timestamp: '2026-12-19T00:00:00.000Z', message: { role: 'user', content: 'x'.repeat(1000) } }) + '\n';
  fs.writeFileSync(recordFile, padLine.repeat(1500));
  const initialSize = fs.statSync(recordFile).size;
  assert.ok(initialSize > 1_200_000, 'fixture must be > 1.2 MB');

  const doorbell = {
    list: () => [{ agentId: AGENT, plug: 'claude', sessionId: SESSION, registeredAt: '2026-12-01T00:00:00.000Z', receiptFile: recordFile }],
    ring: async () => ({ ok: true }),
  };
  let opts;
  const mail = createNodeMail({
    stateRoot: path.join(dir, 'state'),
    credential: {},
    doorbell,
    portBus: { subscribe: () => () => {} },
    install: (o) => {
      opts = o;
      return { installation: { receiver: { recover: async () => {}, drain: async () => {} } }, async stop() {} };
    },
  });

  const origReadSync = fs.readSync;
  let readCalls = 0;
  let bytesRead = 0;
  fs.readSync = function wrappedReadSync(fd, buffer, offset, length, position) {
    readCalls++;
    const n = origReadSync.apply(this, arguments);
    bytesRead += n;
    return n;
  };

  try {
    const m1 = 'NLC-AGENTMAIL-INCOMING-' + 'c'.repeat(64);
    const row1 = makeRow(1, { recipientId: SESSION });

    // First observe: reads bounded initial tail (<= 512 KB, NOT 1.5 MB).
    assert.equal(await opts.observe({ row: row1, marker: m1 }), null);
    assert.equal(readCalls, 1, 'initial scan does 1 readSync');
    assert.ok(bytesRead <= 512 * 1024, `initial tail read must be <= 512 KB, read ${bytesRead}`);

    // Second observe with unchanged file: MUST do 0 reads!
    readCalls = 0;
    bytesRead = 0;
    assert.equal(await opts.observe({ row: row1, marker: m1 }), null);
    assert.equal(readCalls, 0, 'unchanged .jsonl file must do 0 fs.readSync calls');
    assert.equal(bytesRead, 0);

    // Append 1 small line (~160 bytes) with m1 -> reads ONLY the delta bytes!
    const deltaLine = JSON.stringify({ type: 'user', timestamp: '2026-12-20T05:00:00.000Z', message: { role: 'user', content: 'hi ' + m1 } }) + '\n';
    fs.appendFileSync(recordFile, deltaLine);
    const proof = await opts.observe({ row: row1, marker: m1 });
    assert.ok(proof && proof.receivedAt === '2026-12-20T05:00:00.000Z', 'signed from delta append');
    assert.equal(readCalls, 1, 'append triggers 1 incremental readSync');
    assert.ok(bytesRead <= Buffer.byteLength(deltaLine) + 1024, `must read only delta bytes (~${Buffer.byteLength(deltaLine)}), read ${bytesRead}`);

    // Truncate/rotate file and write a new marker m2 -> resets cursor cleanly!
    const m2 = 'NLC-AGENTMAIL-INCOMING-' + 'd'.repeat(64);
    const row2 = makeRow(2, { recipientId: SESSION });
    fs.writeFileSync(recordFile, JSON.stringify({ type: 'user', timestamp: '2026-12-20T06:00:00.000Z', message: { role: 'user', content: 'rot ' + m2 } }) + '\n');
    const proof2 = await opts.observe({ row: row2, marker: m2 });
    assert.ok(proof2 && proof2.receivedAt === '2026-12-20T06:00:00.000Z', 'truncation/rotation resets cursor cleanly');
  } finally {
    fs.readSync = origReadSync;
    await mail.stop();
  }
});

// ============================================================================
// 3. Coalesced per-file watcher + debounce + TTL eviction
// ============================================================================

test('1d. 20 markers on the same file share 1 coalesced file watcher, debounce bursts, and auto-evict on TTL', async (t) => {
  const dir = tmpDir(t, 'nlc-churn-watch-');
  const recordFile = path.join(dir, SESSION + '.jsonl');
  fs.writeFileSync(recordFile, JSON.stringify({ type: 'user', timestamp: '2026-12-20T00:00:00.000Z', message: { content: 'init' } }) + '\n');

  const origWatch = fs.watch;
  const origReadSync = fs.readSync;
  let watchCount = 0;
  let activeWatches = 0;
  let readCalls = 0;
  fs.watch = function wrappedWatch() {
    watchCount++;
    activeWatches++;
    const w = origWatch.apply(this, arguments);
    const origClose = w.close.bind(w);
    let closed = false;
    w.close = function wrappedClose() {
      if (!closed) { closed = true; activeWatches--; }
      return origClose();
    };
    return w;
  };
  fs.readSync = function wrappedReadSync() {
    readCalls++;
    return origReadSync.apply(this, arguments);
  };

  const doorbell = {
    list: () => [{ agentId: AGENT, plug: 'claude', sessionId: SESSION, registeredAt: '2026-12-01T00:00:00.000Z', receiptFile: recordFile }],
    ring: async () => ({ ok: true }),
  };
  const signed = [];
  let opts;
  const mail = createNodeMail({
    stateRoot: path.join(dir, 'state'),
    credential: {},
    doorbell,
    portBus: { subscribe: () => () => {} },
    watchDebounceMs: 120,
    watchTtlMs: 250,
    onSigned: (m) => signed.push(m),
    install: (o) => {
      opts = o;
      return { installation: { receiver: { recover: async () => {}, drain: async () => {} } }, async stop() {} };
    },
  });

  try {
    // Submit 20 markers for the same file!
    const markers = Array.from({ length: 20 }, (_, i) => 'NLC-AGENTMAIL-INCOMING-' + hex(i + 100));
    for (let i = 0; i < markers.length; i++) {
      await opts.submit({ row: makeRow(i + 1, { recipientId: SESSION }), content: { marker: markers[i], prompt: 'hi' }, binding: { agentId: SESSION } });
    }
    // Must create at most 1 watcher set (file + dir = <= 3 handles), NOT 20 * 3 = 60!
    assert.ok(watchCount <= 3, `20 markers on 1 file must share 1 file watcher (<= 3 fs.watch handles), got ${watchCount}`);

    // Reset readCalls and append a rapid burst of 20 lines (1 per marker).
    readCalls = 0;
    for (const m of markers) {
      fs.appendFileSync(recordFile, JSON.stringify({ type: 'user', timestamp: '2026-12-20T05:00:00.000Z', message: { content: m } }) + '\n');
    }
    // A busy computer may need long for it; what counts is that all arrive, with few reads.
    for (let i = 0; i < 400 && signed.length < 20; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(signed.length, 20, `all 20 markers must settle, got ${signed.length}`);
    assert.ok(readCalls <= 3, `debounced coalesced watcher must scan in ~1 read (<= 3), got ${readCalls}`);
    assert.equal(activeWatches, 0, 'file watcher must close automatically once all markers settle');

    // Now test TTL eviction: submit an unsettled marker and never write it.
    const orphanMarker = 'NLC-AGENTMAIL-INCOMING-' + 'f'.repeat(64);
    await opts.submit({ row: makeRow(999, { recipientId: SESSION }), content: { marker: orphanMarker, prompt: 'orphan' }, binding: { agentId: SESSION } });
    assert.ok(activeWatches > 0, 'watcher active for unsettled marker');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(activeWatches, 0, 'unsettled marker watcher must auto-close after watchTtlMs');
  } finally {
    fs.watch = origWatch;
    fs.readSync = origReadSync;
    await mail.stop();
  }
});

// ============================================================================
// 4. doorbell.json safe stale pruning & no-op write avoidance
// ============================================================================

test('1e. doorbell.pruneStale removes >7d entries with missing receiptFile, preserves active/recent/no-receiptFile entries, and skips unchanged writes', (t) => {
  const dir = tmpDir(t, 'nlc-churn-doorbell-');
  const existingFile = path.join(dir, 'alive.jsonl');
  const missingOldFile = path.join(dir, 'gone-old.jsonl');
  const missingRecentFile = path.join(dir, 'gone-recent.jsonl');
  fs.writeFileSync(existingFile, 'alive\n');

  const DAY = 24 * 60 * 60 * 1000;
  let fakeNow = Date.UTC(2026, 11, 20, 6, 0, 0);
  const bell = createDoorbell({ stateRoot: dir, now: () => fakeNow });

  // Register 3 old entries 10 days ago
  fakeNow = Date.UTC(2026, 11, 10, 6, 0, 0);
  bell.register({ agentId: 'active-old', command: process.execPath, plug: 'claude', receiptFile: existingFile });
  bell.register({ agentId: 'missing-old', command: process.execPath, plug: 'claude', receiptFile: missingOldFile });
  bell.register({ agentId: 'no-receipt-old', command: process.execPath, plug: 'codex' });

  // Register 1 recent entry 2 days ago (missing receiptFile, within 7d grace)
  fakeNow = Date.UTC(2026, 11, 18, 6, 0, 0);
  bell.register({ agentId: 'missing-recent', command: process.execPath, plug: 'claude', receiptFile: missingRecentFile });

  // Advance to present
  fakeNow = Date.UTC(2026, 11, 20, 6, 0, 0);

  // Re-registering unchanged entry must NOT rewrite doorbell.json!
  const doorbellFile = path.join(dir, 'doorbell.json');
  const oldTime = new Date(Date.UTC(2026, 11, 18, 0, 0, 0));
  fs.utimesSync(doorbellFile, oldTime, oldTime);
  bell.register({ agentId: 'active-old', command: process.execPath, plug: 'claude', receiptFile: existingFile });
  assert.equal(fs.statSync(doorbellFile).mtimeMs, oldTime.getTime(), 'unchanged register must not rewrite doorbell.json');

  // Prune stale entries (>7d with missing receiptFile)
  assert.equal(typeof bell.pruneStale, 'function', 'doorbell must expose pruneStale()');
  const res = bell.pruneStale({ maxAgeMs: 7 * DAY });
  assert.deepEqual(res.pruned, ['missing-old']);
  assert.deepEqual(bell.list().map((e) => e.agentId).sort(), ['active-old', 'missing-recent', 'no-receipt-old']);

  // Calling pruneStale again when nothing to prune must NOT rewrite doorbell.json!
  fs.utimesSync(doorbellFile, oldTime, oldTime);
  const res2 = bell.pruneStale({ maxAgeMs: 7 * DAY });
  assert.deepEqual(res2.pruned, []);
  assert.equal(fs.statSync(doorbellFile).mtimeMs, oldTime.getTime(), 'no-op pruneStale must not rewrite doorbell.json');
});

// ============================================================================
// 5. delivery.json compaction, immortal uncertain expiration, idle 0-write, signed.json non-thrash
// ============================================================================

test('2a. delivery.json compacts terminal rows on startup load and checkpoint while preserving all non-terminal rows', (t) => {
  const dir = tmpDir(t, 'nlc-churn-compact-');
  const stateFile = path.join(dir, 'delivery.json');
  const nowMs = Date.UTC(2026, 11, 20, 6, 0, 0);
  const oldMs = nowMs - 48 * 3600 * 1000; // 48h ago
  const recentMs = nowMs - 60 * 1000; // 1m ago

  // Write an uncompacted snapshot with 350 old accepted rows + 10 recent accepted rows + 2 staged + 1 uncertain
  const rows = {};
  for (let i = 1; i <= 350; i++) {
    const r = makeRow(i);
    rows[JSON.stringify([r.recipientId, r.filename, r.digest])] = { row: r, status: 'accepted', attemptedAt: oldMs, settledAt: oldMs };
  }
  for (let i = 351; i <= 360; i++) {
    const r = makeRow(i);
    rows[JSON.stringify([r.recipientId, r.filename, r.digest])] = { row: r, status: 'accepted', attemptedAt: recentMs, settledAt: recentMs };
  }
  const stagedRow = makeRow(900);
  const uncertainRow = makeRow(901);
  rows[JSON.stringify([stagedRow.recipientId, stagedRow.filename, stagedRow.digest])] = { row: stagedRow, status: 'staged' };
  rows[JSON.stringify([uncertainRow.recipientId, uncertainRow.filename, uncertainRow.digest])] = { row: uncertainRow, status: 'uncertain', attemptedAt: recentMs };

  fs.writeFileSync(stateFile, JSON.stringify({ owner: 'push', generation: 1, cursor: 'cur-901', rows, _revision: 5 }));
  const sizeBefore = fs.statSync(stateFile).size;

  // Loading with createState({ journal: true }) must immediately compact on startup!
  const state = createState(stateFile, undefined, { journal: true, sharedSnapshots: true, now: () => nowMs });
  const loaded = state.load();
  const sizeAfter = fs.statSync(stateFile).size;

  assert.equal(loaded.cursor, 'cur-901');
  assert.equal(loaded.owner, 'push');
  assert.equal(loaded.generation, 1);
  assert.ok(loaded.rows[JSON.stringify([stagedRow.recipientId, stagedRow.filename, stagedRow.digest])], 'staged row preserved');
  assert.ok(loaded.rows[JSON.stringify([uncertainRow.recipientId, uncertainRow.filename, uncertainRow.digest])], 'uncertain row preserved');
  const terminalKept = Object.values(loaded.rows).filter((e) => e.status === 'accepted');
  assert.equal(terminalKept.length, 10, `only the 10 recent (<24h) terminal rows should remain, got ${terminalKept.length}`);
  assert.ok(sizeAfter < sizeBefore / 5, `delivery.json must shrink dramatically on startup load (${sizeBefore} -> ${sizeAfter})`);
});

test('2b. immortal uncertain rows without expiresAt expire after fallback TTL (>24h) with 0 reconcile calls, and missing receiptFile expires after 10m', async (t) => {
  const dir = tmpDir(t, 'nlc-churn-expire-');
  const stateFile = path.join(dir, 'delivery.json');
  const nowMs = Date.UTC(2026, 11, 20, 6, 0, 0);
  const state = createState(stateFile, undefined, { journal: true, sharedSnapshots: true, now: () => nowMs });
  const oldRow = makeRow(1, { expiresAt: null });
  const oldKey = JSON.stringify([oldRow.recipientId, oldRow.filename, oldRow.digest]);
  state.save({
    ...state.load(),
    owner: 'push',
    generation: 1,
    rows: {
      [oldKey]: { row: oldRow, status: 'uncertain', attemptedAt: nowMs - 26 * 3600 * 1000 },
    },
  });

  let reconcileCalls = 0;
  const owner = createOwner({
    ...state,
    admit: () => true,
    deliver: async () => {},
    reconcile: async () => { reconcileCalls++; return { status: 'uncertain' }; },
    stageMemo: async () => {},
    now: () => nowMs,
  });
  const outcome = await owner.drain(AGENT, 'push', 1, oldRow);
  assert.equal(outcome.settled, true);
  assert.equal(reconcileCalls, 0, 'immortal uncertain row >24h must expire without calling reconcile');
  assert.equal(state.getEntry(oldKey).status, 'expired');
  assert.equal(state.getEntry(oldKey).reason, 'MAIL_EXPIRED_UNCERTAIN');

  // Part 2: missing receiptFile on disk + attemptedAt > 10 min -> carrier-receiver-node reconcile expires it
  const missingPath = path.join(dir, 'deleted-session.jsonl');
  const node = createNodeInstallation({
    root: path.join(dir, 'node'),
    credential: {},
    provider: {
      admit: () => true,
      stream: async function* () { await new Promise(() => {}); },
      catchUp: async () => ({ events: [], cursor: 'c0', hasMore: false }),
      content: async (row) => ({ recipientId: row.recipientId, filename: row.filename, digest: row.digest, marker: markerFor(row.recipientId, row.filename, row.digest), prompt: 'hi' }),
    },
    directory: () => [{ agentId: AGENT, sessionId: SESSION, runtime: 'claude', nativeSessionId: SESSION, nativeTranscriptPath: missingPath }],
    submit: async () => {},
    observe: async () => null,
    resolveNaturalIdentity: async () => null,
  });
  const missingRow = makeRow(2, { expiresAt: null });
  const missingKey = JSON.stringify([missingRow.recipientId, missingRow.filename, missingRow.digest]);
  node.installation.state.save({
    ...node.installation.state.load(),
    owner: 'push',
    generation: 1,
    rows: {
      [missingKey]: {
        row: missingRow,
        status: 'uncertain',
        attemptedAt: Date.now() - 15 * 60 * 1000,
        nativeBinding: { agentId: AGENT, sessionId: SESSION, runtime: 'claude', nativeSessionId: SESSION, nativeTranscriptPath: missingPath, nativeStateRoot: null },
      },
    },
  });
  const rec = await node.native.reconcile(missingRow);
  assert.equal(rec.status, 'expired', 'missing receiptFile past 10m grace must settle as expired, not loop uncertain forever');
  await node.stop();
});

test('2c. empty catch-up cycles and unchanged observations perform 0 disk writes to delivery.json', async (t) => {
  const dir = tmpDir(t, 'nlc-churn-idle-write-');
  const stateFile = path.join(dir, 'delivery.json');
  const memoFile = path.join(dir, 'memo.json');
  let cursor = 'cur-1';
  const provider = {
    admit: () => true,
    admitNotification: () => true,
    stream: async function* () { await new Promise(() => {}); },
    catchUp: async () => ({ events: [], cursor, hasMore: false, scanned: 0, mailReconcile: { hasMore: false, cursor: null } }),
  };
  const native = { admit: () => true, async dispatch() {}, async reconcile() { return { status: 'uncertain' }; } };
  let fakeNow = Date.UTC(2026, 11, 20, 6, 0, 0);
  const inst = createInstallation({
    stateFile,
    memoFile,
    provider,
    native,
    memoDependencies: {},
    resolveNativeIdentity: async () => null,
    receiverOptions: { receiver: 'node', registeredOnly: true, retryMs: 50, now: () => fakeNow },
  });
  // Initial catch-up sets cursor to 'cur-1'
  await inst.receiver.catchUp();
  const revAfterFirst = inst.state.loadMetadata()._revision;
  const sizeAfterFirst = fs.statSync(stateFile).size;

  // Run 10 empty catch-up cycles with unchanged cursor -> 0 revisions, 0 bytes appended!
  for (let i = 0; i < 10; i++) {
    fakeNow += 5000;
    await inst.receiver.catchUp();
  }
  assert.equal(inst.state.loadMetadata()._revision, revAfterFirst, 'empty catch-up cycles must not increment state revision');
  assert.equal(fs.statSync(stateFile).size, sizeAfterFirst, 'empty catch-up cycles must append 0 bytes to delivery.json');
  await inst.stop();
});

test('2d. observe() on 600 uncertain rows does 0 writes to mail/signed.json', async (t) => {
  const dir = tmpDir(t, 'nlc-churn-signed-');
  const doorbell = {
    list: () => [{ agentId: AGENT, plug: 'claude', sessionId: SESSION, registeredAt: '2026-12-01T00:00:00.000Z' }],
    ring: async () => ({ ok: true }),
  };
  let opts;
  const mail = createNodeMail({
    stateRoot: dir,
    credential: {},
    doorbell,
    portBus: { subscribe: () => () => {} },
    maxKept: 50,
    install: (o) => {
      opts = o;
      return { installation: { receiver: { recover: async () => {}, drain: async () => {} } }, async stop() {} };
    },
  });
  try {
    // Seed 1 live submission so signed.json exists
    const liveRow = makeRow(1, { recipientId: SESSION });
    await opts.submit({ row: liveRow, content: { marker: markerFor(SESSION, liveRow.filename, liveRow.digest), prompt: 'hi' }, binding: { agentId: SESSION } });
    const signedFile = path.join(dir, 'mail', 'signed.json');
    assert.ok(fs.existsSync(signedFile));
    const fixed = new Date(Date.UTC(2026, 11, 19, 0, 0, 0));
    fs.utimesSync(signedFile, fixed, fixed);

    // Call observe() 600 times for old uncertain rows (more than maxKept = 50)
    for (let i = 2; i <= 601; i++) {
      const r = makeRow(i, { recipientId: SESSION });
      const m = markerFor(SESSION, r.filename, r.digest);
      assert.equal(await opts.observe({ row: r, marker: m }), null);
    }
    assert.equal(fs.statSync(signedFile).mtimeMs, fixed.getTime(), 'observe() must never rewrite signed.json when nothing was signed');
  } finally {
    await mail.stop();
  }
});

// ============================================================================
// 6. HTTP keep-alive socket reuse (>5s), 403 refusal cache, capabilities non-reupload
// ============================================================================

test('3a. keep-alive transport reuses 1 TCP socket across sequential requests >5s apart (no TIME_WAIT churn)', async (t) => {
  assert.equal(typeof createKeepAliveFetch, 'function', 'provider must export createKeepAliveFetch');
  let connections = 0;
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive', 'keep-alive': 'timeout=30' });
      res.end(JSON.stringify({ ok: true, n: requests, echo: body.length }));
    });
  });
  server.keepAliveTimeout = 30000;
  server.on('connection', () => { connections++; });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const kaFetch = createKeepAliveFetch();
  t.after(async () => {
    kaFetch.close?.();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const url = `http://127.0.0.1:${port}/test`;
  const r1 = await kaFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seq: 1 }) });
  assert.equal(r1.ok, true);
  assert.equal(JSON.parse(await r1.text()).n, 1);

  // Wait 5.2 seconds (> undici's 4000ms default keepAliveTimeout!)
  await new Promise((r) => setTimeout(r, 5200));

  const r2 = await kaFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seq: 2 }) });
  assert.equal(r2.ok, true);
  assert.equal(JSON.parse(await r2.text()).n, 2);
  assert.equal(connections, 1, `expected 1 reused TCP connection across 5.2s gap, got ${connections}`);
});

test('3b. provider.content caches HTTP 403/404/410 refusals without reason for a bounded TTL', async () => {
  let hits = 0;
  let fakeNow = 1_000_000;
  const fetchImpl = async () => {
    hits++;
    return { ok: false, status: 403, async text() { return JSON.stringify({ error: 'forbidden without reason' }); } };
  };
  const provider = createProvider({
    credential: {
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: 'tok',
      localPrincipalDigest: 'a'.repeat(64),
    },
    fetchImpl,
    admit: () => true,
    refusalCacheTtlMs: 60_000,
    now: () => fakeNow,
  });
  const row = makeRow(77);
  await assert.rejects(() => provider.content(row), (e) => e.status === 403);
  assert.equal(hits, 1);

  // Repeated calls within TTL hit cache -> 0 network requests!
  await assert.rejects(() => provider.content(row), (e) => e.status === 403);
  await assert.rejects(() => provider.content(row), (e) => e.status === 403);
  assert.equal(hits, 1, 'HTTP 403 refusal without reason must be cached within TTL');

  // After TTL expires, it re-checks once.
  fakeNow += 61_000;
  await assert.rejects(() => provider.content(row), (e) => e.status === 403);
  assert.equal(hits, 2, 'after TTL expires, provider.content retries once');
});

test('3c. provider.catchUp sends capabilities only when declared changed (never re-uploaded across scans or idle cycles)', async () => {
  const rosterCalls = [];
  const catchUpBodies = [];
  let scanIdx = 0;
  let currentCaps = [{ id: AGENT, runtime: 'claude', modes: ['agentmail', 'memo'], displayName: 'Agent 1' }];

  const fetchImpl = async (url, opts = {}) => {
    const pathname = new URL(String(url)).pathname;
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (pathname.endsWith('/runtime/agentmail/roster')) {
      rosterCalls.push(body);
      return { ok: true, status: 200, async text() { return JSON.stringify({ recipients: [{ id: AGENT, agentHandle: AGENT, localHandles: [] }] }); } };
    }
    if (pathname.endsWith('/runtime/agentmail/catchup')) {
      catchUpBodies.push(body);
      // On the very first catchUp(), force 2 scans (scan 0 returns hasMore:true with scanned:0, scan 1 finishes).
      const more = scanIdx === 0;
      scanIdx++;
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ cursor: body.cursor || 'c1', events: [], hasMore: false, scanned: 0, mailReconcile: { hasMore: more, cursor: more ? 'mc1' : null } });
        },
      };
    }
    throw new Error('Unexpected fetch: ' + pathname);
  };

  const provider = createProvider({
    credential: {
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: 'tok',
      localPrincipalDigest: 'a'.repeat(64),
    },
    fetchImpl,
    admit: () => true,
    capabilities: () => currentCaps,
  });

  // First catchUp: 2 scans (cursor unchanged & scanned === 0 on scan 0 -> continues to scan 1)
  await provider.catchUp({ cursor: 'c1' });
  assert.equal(rosterCalls.length, 1, 'initial catchUp fetches roster once');
  assert.equal(catchUpBodies.length, 2, 'multi-scan catchUp performed 2 scans');
  assert.ok(Array.isArray(catchUpBodies[0].capabilities) && catchUpBodies[0].capabilities.length === 1, 'scan 0 uploads capabilities');
  assert.equal(catchUpBodies[1].capabilities, undefined, 'scan 1 must NOT re-upload unchanged capabilities');

  // Second catchUp with identical capabilities: /roster NOT called, capabilities NOT uploaded!
  await provider.catchUp({ cursor: 'c1' });
  assert.equal(rosterCalls.length, 1, 'unchanged catchUp must not re-fetch /roster');
  assert.equal(catchUpBodies.length, 3);
  assert.equal(catchUpBodies[2].capabilities, undefined, 'idle catchUp must NOT re-upload unchanged capabilities');

  // Change capabilities -> /roster refreshed & new capabilities uploaded!
  currentCaps = [{ id: AGENT, runtime: 'claude', modes: ['agentmail'], displayName: 'Agent 1 Renamed' }];
  await provider.catchUp({ cursor: 'c1' });
  assert.equal(rosterCalls.length, 2, 'changed capabilities refreshes /roster');
  assert.equal(catchUpBodies.length, 4);
  assert.deepEqual(catchUpBodies[3].capabilities, currentCaps, 'changed capabilities must be uploaded');
});

test('3d. createKeepAliveFetch handles SSE streaming, AbortController teardown, early break, headers.get, json(), post-header abort, and non-2xx stream cleanup', async (t) => {
  let streamHits = 0;
  let streamClosedCount = 0;
  let lastEventIdSeen = null;
  let return503 = false;

  const server = http.createServer((req, res) => {
    if (req.url === '/runtime/agentmail/stream') {
      streamHits++;
      lastEventIdSeen = req.headers['last-event-id'] || null;
      if (return503) {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.write('service unavailable');
        // Intentionally hold open briefly; client must cancel without starving maxSockets.
        const timer = setTimeout(() => { if (!res.writableEnded) res.end(); }, 2000);
        res.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.on('close', () => { streamClosedCount++; });
      // Send comment heartbeat + split SSE frame across two chunks + second frame, then stay open for abort/break.
      res.write(': keepalive\n\n');
      res.write('event: mail\nid: cur-1\nda');
      setTimeout(() => {
        if (!res.writableEnded) res.write('ta: {"cursor":"cur-1","events":[]}\n\n');
      }, 20);
      setTimeout(() => {
        if (!res.writableEnded) res.write('event: mail\nid: cur-2\ndata: {"cursor":"cur-2","events":[]}\n\n');
      }, 50);
      return;
    }
    if (req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, value: 42 }));
      return;
    }
    if (req.url === '/hang') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('partial');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const kaFetch = createKeepAliveFetch({ maxSockets: 2, freeSocketTimeoutMs: 120 });
  t.after(async () => {
    kaFetch.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  // 1. Case-insensitive headers.get() and json()
  const jsonRes = await kaFetch(`http://127.0.0.1:${port}/json`);
  assert.equal(jsonRes.ok, true);
  assert.equal(jsonRes.headers.get('Content-Type'), 'application/json');
  assert.equal(jsonRes.headers.get('X-Missing'), null);
  assert.deepEqual(await jsonRes.json(), { ok: true, value: 42 });

  // 2. Post-header abort BEFORE text() must reject promptly (never hang)
  const lateAc = new AbortController();
  const hangRes = await kaFetch(`http://127.0.0.1:${port}/hang`, { signal: lateAc.signal });
  lateAc.abort(new Error('late-abort'));
  await new Promise((r) => setTimeout(r, 25));
  await assert.rejects(() => hangRes.text(), /late-abort/);

  // Helper provider wired through createKeepAliveFetch to local HTTP SSE server
  const provider = createProvider({
    credential: {
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: 'tok',
      localPrincipalDigest: 'a'.repeat(64),
    },
    fetchImpl: (url, init) => {
      const u = new URL(String(url));
      return kaFetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, init);
    },
    admit: () => true,
  });

  // 3. End-to-end SSE streaming with split frames, heartbeat comment, and AbortController teardown
  const sseAc = new AbortController();
  const received = [];
  await assert.rejects(async () => {
    for await (const page of provider.stream({ cursor: 'cur-0', signal: sseAc.signal })) {
      received.push(page.cursor);
      if (received.length === 2) sseAc.abort(new Error('stop-sse'));
    }
  }, /stop-sse/);
  assert.deepEqual(received, ['cur-1', 'cur-2']);
  assert.equal(lastEventIdSeen, 'cur-0');
  for (let i = 0; i < 20 && streamClosedCount < 1; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(streamClosedCount, 1, 'AbortController must close underlying SSE socket cleanly');

  // 4. Early break out of SSE for-await closes underlying socket without needing abort
  const early = [];
  for await (const page of provider.stream({ cursor: 'cur-2' })) {
    early.push(page.cursor);
    break;
  }
  assert.deepEqual(early, ['cur-1']);
  for (let i = 0; i < 20 && streamClosedCount < 2; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(streamClosedCount, 2, 'early break from SSE stream must close underlying socket');

  // 5. Repeated HTTP 503 on /stream must release sockets immediately without starving maxSockets=2
  return503 = true;
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) {
    await assert.rejects(async () => {
      for await (const _ of provider.stream({ cursor: null })) { /* unreachable */ }
    }, /Authenticated mail stream unavailable/);
  }
  assert.ok(Date.now() - t0 < 1500, `5x HTTP 503 stream failures must not starve maxSockets=2 (took ${Date.now() - t0}ms)`);
  assert.equal(streamHits, 7);
});
