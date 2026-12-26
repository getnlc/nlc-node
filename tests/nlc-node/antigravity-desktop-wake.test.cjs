'use strict';
// REPA-2026-12-06-18 / NN2-2026-12-06-01 (the PC): the antigravity plug lists the computer's registered Antigravity workers (desktop.agents), so the Node
// puts them on its Doorbell and declares agentmail and memo for them; with no listing Central holds no mail capability for a worker and refuses mail to it.
// Only registrations that are switched on are listed. Waking one is the Antigravity app's own send-message, through the local registration reader.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const wakeModule = require('../../packages/nlc-central-transport/plugs/antigravity-desktop-wake.cjs');
const plug = require('../../packages/nlc-central-transport/plugs/antigravity-plug.cjs');
const { listPlugs, loadPlug } = require('../../lib/nlc-node/plug-registry.cjs');
const { createDesktopAgentSync } = require('../../lib/nlc-node/desktop-agents.cjs');
const PLUGS = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222', C = '33333333-3333-4333-8333-333333333333', D = '44444444-4444-4444-8444-444444444444';
function home(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wake-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
function registrations(dir, rows) {
  const root = path.join(dir, '.codex', 'gateway-runtime', 'antigravity-agent-bindings'); fs.mkdirSync(root, { recursive: true });
  for (const [file, row] of rows) fs.writeFileSync(path.join(root, file + '.json'), JSON.stringify(row));
}
const reg = (id, extra = {}) => ({ schema: 1, runtime: 'antigravity', agentId: id, conversationId: id, name: 'Worker ' + id.slice(0, 1), enabled: true, registeredAt: '2026-11-26T00:00:00.000Z', ...extra });
test('listAgents names each switched-on Antigravity registration once and nothing else', t => {
  const dir = home(t);
  registrations(dir, [[A, reg(A)], [B, reg(B, { enabled: false })], [C, reg(C, { runtime: 'codex' })], [D, reg(C)], ['not-a-uuid', reg(A)]]);
  assert.deepEqual(wakeModule.listAgents({ homeDir: dir, env: {} }), [{ agentId: A, sessionId: A, displayName: 'Worker 1' }]);
});
test('a computer with no Antigravity registrations lists no agent', t => {
  assert.deepEqual(wakeModule.listAgents({ homeDir: home(t), env: {} }), []);
});
test('the plug offers each switched-on worker to the Doorbell with the command that wakes it, and none without a node program or state folder', t => {
  const dir = home(t), stateRoot = path.join(dir, 'state'); registrations(dir, [[A, reg(A)], [B, reg(B, { enabled: false })]]);
  const env = { PATH: path.dirname(process.execPath) };
  assert.deepEqual(plug.desktop.agents({ homeDir: dir, env: { PATH: '' }, stateRoot }), []);
  assert.deepEqual(plug.desktop.agents({ homeDir: dir, env }), []);
  const rows = plug.desktop.agents({ homeDir: dir, env, stateRoot });
  assert.equal(rows.length, 1); assert.equal(rows[0].agentId, A); assert.equal(rows[0].command, process.execPath);
  assert.ok(fs.existsSync(rows[0].args[0]) && rows[0].args[0].startsWith(stateRoot));
});
test('the plug declares no desktop place, config root or installer, so Node never tries to connect Central to an Antigravity app by itself', () => {
  assert.equal(typeof plug.desktop.agents, 'function');
  for (const name of ['places', 'configRoot', 'installerArgs']) assert.equal(plug.desktop[name], undefined);
  assert.equal(plug.attach, undefined);
});
test('the Node puts the listed workers on its Doorbell under the antigravity plug and takes a disabled one off', t => {
  const dir = home(t), stateRoot = path.join(dir, 'state'); registrations(dir, [[A, reg(A)], [B, reg(B)]]);
  const entries = new Map();
  const doorbell = { registered: (id) => entries.has(id), register: (row) => { entries.set(row.agentId, row); }, unregister: ({ agentId }) => { entries.delete(agentId); }, list: () => [...entries.values()].map((row) => ({ agentId: row.agentId, plug: row.plug })) };
  const sync = createDesktopAgentSync({ doorbell, homeDir: dir, env: { PATH: path.dirname(process.execPath) }, plugsDirs: [PLUGS], stateRoot });
  sync.sync();
  const ours = [...entries.values()].filter((row) => row.plug === 'antigravity').map((row) => row.agentId).sort();
  assert.deepEqual(ours, [A, B]);
  registrations(dir, [[B, reg(B, { enabled: false })]]);
  sync.sync();
  assert.deepEqual([...entries.values()].filter((row) => row.plug === 'antigravity').map((row) => row.agentId), [A]);
});
test('the plug is found and loaded from the plugs folder like any other', () => {
  assert.ok(listPlugs({ plugsDirs: [PLUGS] }).map((p) => p.name).includes('antigravity'));
  assert.equal(typeof loadPlug(path.join(PLUGS, 'antigravity-plug.cjs')).desktop.agents, 'function');
});
test('wake hands the message to the Antigravity conversation through its registration, and refuses a packet without agent or message', async () => {
  const seen = [];
  const reader = { binding: async (id) => ({ agentId: id, conversationId: id }), deliver: async (b, text) => { seen.push([b.conversationId, text]); return { submitted: true }; } };
  assert.deepEqual(await wakeModule.wake({ packet: { agentId: A, message: 'hello' }, reader }), { submitted: true });
  assert.deepEqual(seen, [[A, 'hello']]);
  await assert.rejects(() => wakeModule.wake({ packet: { agentId: A }, reader }), (e) => e.notSubmitted === true);
});
test('wake says nothing was submitted when the Antigravity app refuses or the computer has no reader', async () => {
  const refusing = { binding: async (id) => ({ conversationId: id }), deliver: async () => { throw Object.assign(new Error('The Antigravity app is not running'), { notSubmitted: true }); } };
  await assert.rejects(() => wakeModule.wake({ packet: { agentId: A, message: 'x' }, reader: refusing }), (e) => e.notSubmitted === true && /not running/.test(e.message));
  await assert.rejects(() => wakeModule.wake({ packet: { agentId: A, message: 'x' }, readerDir: path.join(os.tmpdir(), "no-such-agy-reader") }), (e) => e.notSubmitted === true);
});
test('listAgents attaches receiptFile only when the conversation store exists on disk', t => {
  const dir = home(t);
  registrations(dir, [[A, reg(A)], [B, reg(B)]]);
  const convDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, A + '.db');
  fs.writeFileSync(dbPath, '');
  const rows = wakeModule.listAgents({ homeDir: dir, env: {} });
  assert.deepEqual(rows, [
    { agentId: A, sessionId: A, receiptFile: dbPath, displayName: 'Worker 1' },
    { agentId: B, sessionId: B, displayName: 'Worker 2' },
  ]);
});
test('findReceipt reads an incoming step (step_type 101) from a real SQLite WAL store, ignores other step types, and handles missing or unreadable files', t => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = home(t);
  const file = path.join(dir, A + '.db');
  const marker = 'NLC-AGENTMAIL-INCOMING-' + 'a'.repeat(64);
  const wrongMarker = 'NLC-AGENTMAIL-INCOMING-' + 'b'.repeat(64);
  const writer = new DatabaseSync(file);
  try {
    writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob);');
    writer.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(1, 102, Buffer.from('wrong step ' + wrongMarker, 'utf8'));
    assert.equal(typeof plug.desktop.findReceipt, 'function');
    assert.equal(plug.desktop.findReceipt({ file, marker }), null, 'marker not yet written');
    assert.equal(plug.desktop.findReceipt({ file, marker: wrongMarker }), null, 'non-incoming step_type 102 is ignored');
    writer.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(2, 101, Buffer.from('incoming mail ' + marker, 'utf8'));
    const found = plug.desktop.findReceipt({ file, marker });
    assert.ok(found && Number.isFinite(Date.parse(found.at)), 'found in SQLite WAL with valid ISO timestamp');
    assert.equal(plug.desktop.findReceipt({ file: path.join(dir, 'missing.db'), marker }), null);
    const corrupt = path.join(dir, 'corrupt.db');
    fs.writeFileSync(corrupt, 'not a sqlite database');
    assert.equal(plug.desktop.findReceipt({ file: corrupt, marker }), null);
  } finally {
    try { writer.close(); } catch { /* closed */ }
  }
});

function agentRecords(dir, agents) {
  const file = path.join(dir, '.gemini', 'config', 'nlc-central-v2', 'credentials', 'agent-records.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, agents }));
  return file;
}

test('listAgents includes continue_agent-bound Antigravity agents from agent-records.json and bindings with agentId !== conversationId, while skipping unlinked, missing-db, and disabled entries', t => {
  const dir = home(t);
  const convDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const P1 = '01a10aa5-e644-7d40-8c4e-9d1fb1dd7824', S1 = '370a1d51-3a9f-47b6-8600-c4ec9920a645';
  const P2 = '019fc74d-dc7f-7292-9107-ac85db9e355f', S2 = '0cd09a42-65bb-4f6e-9041-648072840097';
  const P3 = '11111111-1111-4111-8111-111111111111', S3 = '22222222-2222-4222-8222-222222222222';
  const P4 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', S4 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const db1 = path.join(convDir, S1 + '.db');
  const db2 = path.join(convDir, S2 + '.db');
  const db4 = path.join(convDir, S4 + '.db');
  fs.writeFileSync(db1, '');
  fs.writeFileSync(db2, '');
  fs.writeFileSync(db4, '');
  // P2 disabled in bindings must NOT be resurrected by agent-records.json; P4 explicitly bound with agentId !== conversationId must be listed.
  registrations(dir, [
    [P2, { schema: 1, runtime: 'antigravity', agentId: P2, conversationId: S2, name: 'Disabled Partner', enabled: false }],
    [P4, { schema: 1, runtime: 'antigravity', agentId: P4, conversationId: S4, name: 'Explicit Linked', enabled: true }],
  ]);
  agentRecords(dir, {
    [P1]: { id: P1, name: 'Tess', runtime: 'antigravity', linkedSessionId: S1, updatedAt: '2026-12-11T13:19:15.815Z' },
    [P2]: { id: P2, name: 'Disabled Partner', runtime: 'antigravity', linkedSessionId: S2, updatedAt: '2026-12-11T15:06:38.583Z' },
    [P3]: { id: P3, name: 'No DB Yet', runtime: 'antigravity', linkedSessionId: S3, updatedAt: '2026-12-12T01:23:09.409Z' },
    [A]: { id: A, name: 'Casual Self Chat', runtime: 'antigravity', linkedSessionId: A, updatedAt: '2026-12-12T02:00:00.000Z' },
    [B]: { id: B, name: 'Claude Record', runtime: 'claude', linkedSessionId: C, updatedAt: '2026-12-12T02:00:00.000Z' },
  });
  const rows = wakeModule.listAgents({ homeDir: dir, env: {} });
  assert.deepEqual(rows, [
    { agentId: P1, sessionId: S1, receiptFile: db1, displayName: 'Tess' },
    { agentId: P4, sessionId: S4, receiptFile: db4, displayName: 'Explicit Linked' },
  ]);
});

test('wake resolves a continue_agent-bound permanent agentId to its linked Antigravity conversationId when reader.binding has no direct registration file', async t => {
  const dir = home(t);
  const convDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const P1 = '01a10aa5-e644-7d40-8c4e-9d1fb1dd7824', S1 = '370a1d51-3a9f-47b6-8600-c4ec9920a645';
  fs.writeFileSync(path.join(convDir, S1 + '.db'), '');
  agentRecords(dir, {
    [P1]: { id: P1, name: 'Tess', runtime: 'antigravity', linkedSessionId: S1, updatedAt: '2026-12-11T13:19:15.815Z' },
  });
  const seen = [];
  const reader = {
    binding: async () => { throw Object.assign(new Error('This PC holds no Antigravity registration for that recipient'), { code: 'LOCAL_NO_ROUTE' }); },
    deliver: async (b, text) => { seen.push([b.agentId, b.conversationId, text]); return { sent: true }; },
  };
  assert.deepEqual(await wakeModule.wake({ packet: { agentId: P1, message: 'hello tess' }, reader, homeDir: dir, env: {} }), { sent: true });
  assert.deepEqual(seen, [[P1, S1, 'hello tess']]);
});

test('Node mail routes mail addressed to a continue_agent-bound Antigravity agentId, wakes its linked conversation, and signs receipt from its WAL db', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
  const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
  const dir = home(t);
  const stateRoot = path.join(dir, 'state');
  const convDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  const readerDir = path.join(dir, 'reader');
  const logFile = path.join(dir, 'deliveries.json');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(readerDir, { recursive: true });
  const P1 = '01a10aa5-e644-7d40-8c4e-9d1fb1dd7824', S1 = '370a1d51-3a9f-47b6-8600-c4ec9920a645';
  const dbPath = path.join(convDir, S1 + '.db');
  const db = new DatabaseSync(dbPath);
  let mail;
  try {
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob);');
    const recordsFile = agentRecords(dir, {
      [P1]: { id: P1, name: 'Tess', runtime: 'antigravity', linkedSessionId: S1, updatedAt: '2026-12-11T13:19:15.815Z' },
    });
    fs.writeFileSync(path.join(readerDir, 'antigravity.cjs'),
      'const fs=require("node:fs");module.exports={async binding(){throw Object.assign(new Error("no binding"),{code:"LOCAL_NO_ROUTE"});},async deliver(b,text){fs.writeFileSync(' + JSON.stringify(logFile) + ',JSON.stringify({agentId:b.agentId,conversationId:b.conversationId,text}));return {sent:true};}};');
    const env = {
      PATH: path.dirname(process.execPath),
      NLC_ANTIGRAVITY_READER_DIR: readerDir,
      NLC_ANTIGRAVITY_BINDINGS_DIR: path.join(dir, 'empty-bindings'),
      NLC_ANTIGRAVITY_CONVERSATIONS_DIR: convDir,
      NLC_ANTIGRAVITY_AGENT_RECORDS_FILE: recordsFile,
    };
    const doorbell = createDoorbell({ stateRoot });
    const sync = createDesktopAgentSync({ doorbell, homeDir: dir, env, plugsDirs: [PLUGS], stateRoot, windowMs: 0 });
    const wrappedDoorbell = sync.wrap(doorbell);
    let opts;
    mail = createNodeMail({
      stateRoot, credential: {}, doorbell: wrappedDoorbell, portBus: { subscribe: () => () => {} }, plugsDirs: [PLUGS],
      install: (o) => { opts = o; return { installation: { receiver: { recover: async () => {}, drain: async () => {} } }, async stop() {} }; },
    });
    const dirRows = opts.directory().filter((r) => r.runtime === 'antigravity');
    assert.deepEqual(dirRows.map((r) => r.agentId).sort(), [P1, S1].sort());
    opts.onStreamStart();
    const marker = 'NLC-AGENTMAIL-INCOMING-' + 'f'.repeat(64);
    const row = { recipientId: P1, filename: 'decision-' + 'e'.repeat(64) + '.json', digest: 'd'.repeat(64), mode: 'agentmail' };
    assert.equal(opts.deliverable(row), true);
    await opts.submit({ row, content: { marker, prompt: 'ping tess ' + marker }, binding: { agentId: P1 } });
    const delivered = JSON.parse(fs.readFileSync(logFile, 'utf8'));
    assert.equal(delivered.conversationId, S1);
    assert.ok(delivered.text.includes(marker));
    assert.equal(await opts.observe({ row, marker }), null);
    db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(1, 101, Buffer.from('ping tess ' + marker, 'utf8'));
    const proof = await opts.observe({ row, marker });
    assert.ok(proof && proof.agentId === P1 && proof.nativeSessionId === S1 && Number.isFinite(Date.parse(proof.receivedAt)));
  } finally {
    if (mail) try { await mail.stop(); } catch { /* stopped */ }
    try { db.close(); } catch { /* closed */ }
  }
});

test('previousSessionIds window with newer .db or non-empty -wal beats older linkedSessionId in both listAgents and wake', async t => {
  const dir = home(t);
  const convDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const P1 = '01a10aa5-e644-7d40-8c4e-9d1fb1dd7824';
  const S_PREV = '370a1d51-3a9f-47b6-8600-c4ec9920a645';
  const S_LINKED = '0cd09a42-65bb-4f6e-9041-648072840097';
  const prevDb = path.join(convDir, S_PREV + '.db');
  const linkedDb = path.join(convDir, S_LINKED + '.db');
  fs.writeFileSync(prevDb, 'prev');
  fs.writeFileSync(linkedDb, 'linked');
  const tOld = new Date('2026-12-11T10:00:00.000Z');
  const tNew = new Date('2026-12-12T10:00:00.000Z');
  fs.utimesSync(linkedDb, tOld, tOld);
  fs.utimesSync(prevDb, tNew, tNew);
  agentRecords(dir, {
    [P1]: { id: P1, name: 'Tess', runtime: 'antigravity', linkedSessionId: S_LINKED, previousSessionIds: [S_PREV], updatedAt: '2026-12-12T05:00:00.000Z' },
  });
  assert.deepEqual(wakeModule.listAgents({ homeDir: dir, env: {} }), [
    { agentId: P1, sessionId: S_PREV, receiptFile: prevDb, displayName: 'Tess' },
  ]);
  const seen = [];
  const reader = {
    binding: async () => { throw Object.assign(new Error('no binding'), { code: 'LOCAL_NO_ROUTE' }); },
    deliver: async (b, text) => { seen.push([b.agentId, b.conversationId, text]); return { sent: true }; },
  };
  await wakeModule.wake({ packet: { agentId: P1, message: 'ping-db' }, reader, homeDir: dir, env: {} });
  assert.deepEqual(seen, [[P1, S_PREV, 'ping-db']]);

  // Now linkedDb has a newer .db mtime, but prevDb has an even newer non-empty -wal.
  const tMid = new Date('2026-12-12T12:00:00.000Z');
  const tWal = new Date('2026-12-12T14:00:00.000Z');
  fs.utimesSync(linkedDb, tMid, tMid);
  fs.utimesSync(prevDb, tOld, tOld);
  const prevWal = prevDb + '-wal';
  fs.writeFileSync(prevWal, Buffer.alloc(64, 1));
  fs.utimesSync(prevWal, tWal, tWal);
  assert.deepEqual(wakeModule.listAgents({ homeDir: dir, env: {} }), [
    { agentId: P1, sessionId: S_PREV, receiptFile: prevDb, displayName: 'Tess' },
  ]);
  await wakeModule.wake({ packet: { agentId: P1, message: 'ping-wal' }, reader, homeDir: dir, env: {} });
  assert.deepEqual(seen, [[P1, S_PREV, 'ping-db'], [P1, S_PREV, 'ping-wal']]);
});

test('newer agent-records.json window beats older static binding in both listAgents and wake even when reader.binding returns the older static binding', async t => {
  const dir = home(t);
  const convDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const P1 = '01a10aa5-e644-7d40-8c4e-9d1fb1dd7824';
  const S_STATIC = '11111111-1111-4111-8111-111111111111';
  const S_ACTIVE = '22222222-2222-4222-8222-222222222222';
  const staticDb = path.join(convDir, S_STATIC + '.db');
  const activeDb = path.join(convDir, S_ACTIVE + '.db');
  fs.writeFileSync(staticDb, 'old');
  fs.writeFileSync(activeDb, 'new');
  const tOld = new Date('2026-12-11T10:00:00.000Z');
  const tNew = new Date('2026-12-12T15:00:00.000Z');
  fs.utimesSync(staticDb, tOld, tOld);
  fs.utimesSync(activeDb, tNew, tNew);
  registrations(dir, [
    [P1, { schema: 1, runtime: 'antigravity', agentId: P1, conversationId: S_STATIC, name: 'Static Name', enabled: true, registeredAt: '2026-12-11T00:00:00.000Z' }],
  ]);
  agentRecords(dir, {
    [P1]: { id: P1, name: 'Record Name', runtime: 'antigravity', linkedSessionId: S_ACTIVE, previousSessionIds: [S_STATIC], updatedAt: '2026-12-12T15:00:00.000Z' },
  });
  assert.deepEqual(wakeModule.listAgents({ homeDir: dir, env: {} }), [
    { agentId: P1, sessionId: S_ACTIVE, receiptFile: activeDb, displayName: 'Record Name' },
  ]);
  const seen = [];
  const reader = {
    binding: async (id) => ({ schema: 1, runtime: 'antigravity', agentId: id, conversationId: S_STATIC, enabled: true }),
    deliver: async (b, text) => { seen.push([b.agentId, b.conversationId, text]); return { sent: true }; },
  };
  await wakeModule.wake({ packet: { agentId: P1, message: 'hello active' }, reader, homeDir: dir, env: {} });
  assert.deepEqual(seen, [[P1, S_ACTIVE, 'hello active']]);
});

test('0-byte -wal with newer mtime does not beat an actually active conversation in listAgents, wake, or findReceipt', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = home(t);
  const convDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const P1 = '01a10aa5-e644-7d40-8c4e-9d1fb1dd7824';
  const S_IDLE = '370a1d51-3a9f-47b6-8600-c4ec9920a645';
  const S_ACTIVE = '0cd09a42-65bb-4f6e-9041-648072840097';
  const idleDb = path.join(convDir, S_IDLE + '.db');
  const activeDb = path.join(convDir, S_ACTIVE + '.db');
  fs.writeFileSync(idleDb, 'idle');
  fs.writeFileSync(idleDb + '-wal', ''); // 0-byte checkpointed -wal
  fs.writeFileSync(activeDb, 'active');
  const tOld = new Date('2026-12-11T08:00:00.000Z');
  const tActive = new Date('2026-12-12T12:00:00.000Z');
  const tFakeWal = new Date('2026-12-12T23:59:59.000Z');
  fs.utimesSync(idleDb, tOld, tOld);
  fs.utimesSync(idleDb + '-wal', tFakeWal, tFakeWal);
  fs.utimesSync(activeDb, tActive, tActive);
  agentRecords(dir, {
    [P1]: { id: P1, name: 'Tess', runtime: 'antigravity', linkedSessionId: S_IDLE, previousSessionIds: [S_ACTIVE], updatedAt: '2026-12-12T00:00:00.000Z' },
  });
  assert.deepEqual(wakeModule.listAgents({ homeDir: dir, env: {} }), [
    { agentId: P1, sessionId: S_ACTIVE, receiptFile: activeDb, displayName: 'Tess' },
  ]);
  const seen = [];
  const reader = {
    binding: async () => { throw Object.assign(new Error('no binding'), { code: 'LOCAL_NO_ROUTE' }); },
    deliver: async (b, text) => { seen.push([b.agentId, b.conversationId, text]); return { sent: true }; },
  };
  await wakeModule.wake({ packet: { agentId: P1, message: 'no fake wal' }, reader, homeDir: dir, env: {} });
  assert.deepEqual(seen, [[P1, S_ACTIVE, 'no fake wal']]);

  // Also verify findReceipt ignores a 0-byte -wal with a newer mtime.
  const receiptDb = path.join(dir, 'receipt-zero-wal.db');
  const marker = 'NLC-AGENTMAIL-INCOMING-' + '9'.repeat(64);
  const db = new DatabaseSync(receiptDb);
  try {
    db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob);');
    db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(1, 101, Buffer.from('hi ' + marker, 'utf8'));
  } finally {
    db.close();
  }
  fs.utimesSync(receiptDb, tActive, tActive);
  fs.writeFileSync(receiptDb + '-wal', '');
  fs.utimesSync(receiptDb + '-wal', tFakeWal, tFakeWal);
  const receipt = wakeModule.findReceipt({ file: receiptDb, marker });
  assert.ok(receipt);
  assert.equal(Date.parse(receipt.at), tActive.getTime(), 'findReceipt ignores 0-byte -wal mtime');
});

test('multiple binding files for the same agentId pick the most recently active window instead of alphabetically first', async t => {
  const dir = home(t);
  const convDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const P1 = '01a10aa5-e644-7d40-8c4e-9d1fb1dd7824';
  const S1 = '11111111-1111-4111-8111-111111111111';
  const S2 = '99999999-9999-4999-8999-999999999999';
  const db1 = path.join(convDir, S1 + '.db');
  const db2 = path.join(convDir, S2 + '.db');
  fs.writeFileSync(db1, 's1');
  fs.writeFileSync(db2, 's2');
  const tOld = new Date('2026-12-11T10:00:00.000Z');
  const tNew = new Date('2026-12-12T18:00:00.000Z');
  fs.utimesSync(db1, tOld, tOld);
  fs.utimesSync(db2, tNew, tNew);
  registrations(dir, [
    [S1, { schema: 1, runtime: 'antigravity', agentId: P1, conversationId: S1, name: 'Window 1', enabled: true, registeredAt: '2026-12-11T00:00:00.000Z' }],
    [S2, { schema: 1, runtime: 'antigravity', agentId: P1, conversationId: S2, name: 'Window 2', enabled: true, registeredAt: '2026-12-11T00:00:00.000Z' }],
  ]);
  assert.deepEqual(wakeModule.listAgents({ homeDir: dir, env: {} }), [
    { agentId: P1, sessionId: S2, receiptFile: db2, displayName: 'Window 2' },
  ]);
  const seen = [];
  const reader = {
    binding: async () => ({ schema: 1, runtime: 'antigravity', agentId: P1, conversationId: S1, enabled: true }),
    deliver: async (b, text) => { seen.push([b.agentId, b.conversationId, text]); return { sent: true }; },
  };
  await wakeModule.wake({ packet: { agentId: P1, message: 'newest binding' }, reader, homeDir: dir, env: {} });
  assert.deepEqual(seen, [[P1, S2, 'newest binding']]);
});

test('enabled: false still blocks listing and refuses wake even when agent-records.json has newer windows or another binding file is enabled', async t => {
  const dir = home(t);
  const convDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const P2 = '019fc74d-dc7f-7292-9107-ac85db9e355f';
  const S1 = '11111111-1111-4111-8111-111111111111';
  const S2 = '99999999-9999-4999-8999-999999999999';
  const S3 = '33333333-3333-4333-8333-333333333333';
  const db1 = path.join(convDir, S1 + '.db');
  const db3 = path.join(convDir, S3 + '.db');
  fs.writeFileSync(db1, 's1');
  fs.writeFileSync(db3, 's3');
  const tNew = new Date('2026-12-12T20:00:00.000Z');
  fs.utimesSync(db3, tNew, tNew);
  // S1 sorts alphabetically BEFORE S2 (which disables P2); P2 must still be excluded!
  registrations(dir, [
    [S1, { schema: 1, runtime: 'antigravity', agentId: P2, conversationId: S1, name: 'Earlier Enabled', enabled: true }],
    [S2, { schema: 1, runtime: 'antigravity', agentId: P2, conversationId: S2, name: 'Disabled', enabled: false }],
  ]);
  agentRecords(dir, {
    [P2]: { id: P2, name: 'Disabled Agent', runtime: 'antigravity', linkedSessionId: S3, previousSessionIds: [S1], updatedAt: '2026-12-12T20:00:00.000Z' },
  });
  assert.deepEqual(wakeModule.listAgents({ homeDir: dir, env: {} }), []);
  const reader = {
    binding: async () => { throw Object.assign(new Error('The worker is disabled.'), { code: 'LOCAL_RECIPIENT_DISABLED' }); },
    deliver: async () => { throw new Error('must not deliver to disabled agent'); },
  };
  await assert.rejects(
    () => wakeModule.wake({ packet: { agentId: P2, message: 'blocked' }, reader, homeDir: dir, env: {} }),
    (e) => e.notSubmitted === true && /disabled/i.test(e.message)
  );
});

test('NodeMail live-switches from S1 to S2 and back to S1 without restarting Node, delivering to the active window, signing from its WAL, and preserving registeredAt', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
  const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
  const dir = home(t);
  const stateRoot = path.join(dir, 'state');
  const convDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  const readerDir = path.join(dir, 'reader');
  const logFile = path.join(dir, 'deliveries.jsonl');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(readerDir, { recursive: true });
  const P1 = '01a10aa5-e644-7d40-8c4e-9d1fb1dd7824';
  const S1 = '370a1d51-3a9f-47b6-8600-c4ec9920a645';
  const S2 = '0cd09a42-65bb-4f6e-9041-648072840097';
  const dbPath1 = path.join(convDir, S1 + '.db');
  const dbPath2 = path.join(convDir, S2 + '.db');
  const db1 = new DatabaseSync(dbPath1);
  const db2 = new DatabaseSync(dbPath2);
  let mail;
  try {
    db1.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob);');
    db2.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob);');
    const setActivity = (basePath, iso) => {
      const ts = new Date(iso);
      fs.utimesSync(basePath, ts, ts);
      if (fs.existsSync(basePath + '-wal')) fs.utimesSync(basePath + '-wal', ts, ts);
    };
    // Start with S1 newer than S2; agent-records points linkedSessionId at S2 and previousSessionIds at S1.
    setActivity(dbPath2, '2026-12-12T01:00:00.000Z');
    setActivity(dbPath1, '2026-12-12T02:00:00.000Z');
    const recordsFile = agentRecords(dir, {
      [P1]: { id: P1, name: 'Tess', runtime: 'antigravity', linkedSessionId: S2, previousSessionIds: [S1], updatedAt: '2026-12-12T01:00:00.000Z' },
    });
    fs.writeFileSync(path.join(readerDir, 'antigravity.cjs'),
      'const fs=require("node:fs");module.exports={async binding(){throw Object.assign(new Error("no binding"),{code:"LOCAL_NO_ROUTE"});},async deliver(b,text){fs.appendFileSync(' + JSON.stringify(logFile) + ',JSON.stringify({agentId:b.agentId,conversationId:b.conversationId,text})+"\\n");return {sent:true};}};');
    const env = {
      PATH: path.dirname(process.execPath),
      NLC_ANTIGRAVITY_READER_DIR: readerDir,
      NLC_ANTIGRAVITY_BINDINGS_DIR: path.join(dir, 'empty-bindings'),
      NLC_ANTIGRAVITY_CONVERSATIONS_DIR: convDir,
      NLC_ANTIGRAVITY_AGENT_RECORDS_FILE: recordsFile,
    };
    const doorbell = createDoorbell({ stateRoot });
    const sync = createDesktopAgentSync({ doorbell, homeDir: dir, env, plugsDirs: [PLUGS], stateRoot, windowMs: 0 });
    const wrappedDoorbell = sync.wrap(doorbell);
    let opts;
    mail = createNodeMail({
      stateRoot, credential: {}, doorbell: wrappedDoorbell, portBus: { subscribe: () => () => {} }, plugsDirs: [PLUGS],
      install: (o) => { opts = o; return { installation: { receiver: { recover: async () => {}, drain: async () => {} } }, async stop() {} }; },
    });
    const readDeliveries = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

    // Round 1: S1 is active.
    opts.directory();
    const initialEntry = doorbell.list().find((e) => e.agentId === P1);
    assert.equal(initialEntry.sessionId, S1);
    const initialRegisteredAt = initialEntry.registeredAt;
    opts.onStreamStart();
    const m1 = 'NLC-AGENTMAIL-INCOMING-' + '1'.repeat(64);
    const r1 = { recipientId: P1, filename: 'decision-' + '1'.repeat(64) + '.json', digest: '1'.repeat(64), mode: 'agentmail' };
    await opts.submit({ row: r1, content: { marker: m1, prompt: 'round 1 ' + m1 }, binding: { agentId: P1 } });
    assert.equal(readDeliveries().at(-1).conversationId, S1);
    db1.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(1, 101, Buffer.from('round 1 ' + m1, 'utf8'));
    const proof1 = await opts.observe({ row: r1, marker: m1 });
    assert.ok(proof1 && proof1.agentId === P1 && proof1.nativeSessionId === S1);

    // Round 2: Switch to S2 (write a real WAL step so S2 becomes newer) without restarting Node.
    await new Promise((resolve) => setTimeout(resolve, 25));
    db2.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(1, 102, Buffer.from('user opened S2', 'utf8'));
    setActivity(dbPath1, '2026-12-12T02:00:00.000Z');
    setActivity(dbPath2, '2026-12-12T03:00:00.000Z');
    const m2 = 'NLC-AGENTMAIL-INCOMING-' + '2'.repeat(64);
    const r2 = { recipientId: P1, filename: 'decision-' + '2'.repeat(64) + '.json', digest: '2'.repeat(64), mode: 'agentmail' };
    await opts.submit({ row: r2, content: { marker: m2, prompt: 'round 2 ' + m2 }, binding: { agentId: P1 } });
    assert.equal(readDeliveries().at(-1).conversationId, S2);
    const entry2 = doorbell.list().find((e) => e.agentId === P1);
    assert.equal(entry2.sessionId, S2);
    assert.equal(entry2.registeredAt, initialRegisteredAt, 'switching S1 -> S2 preserves registeredAt');
    db2.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(2, 101, Buffer.from('round 2 ' + m2, 'utf8'));
    const proof2 = await opts.observe({ row: r2, marker: m2 });
    assert.ok(proof2 && proof2.agentId === P1 && proof2.nativeSessionId === S2);

    // Round 3: Switch back to S1 without restarting Node.
    await new Promise((resolve) => setTimeout(resolve, 25));
    db1.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(2, 102, Buffer.from('user returned to S1', 'utf8'));
    setActivity(dbPath2, '2026-12-12T03:00:00.000Z');
    setActivity(dbPath1, '2026-12-12T04:00:00.000Z');
    const m3 = 'NLC-AGENTMAIL-INCOMING-' + '3'.repeat(64);
    const r3 = { recipientId: P1, filename: 'decision-' + '3'.repeat(64) + '.json', digest: '3'.repeat(64), mode: 'agentmail' };
    await opts.submit({ row: r3, content: { marker: m3, prompt: 'round 3 ' + m3 }, binding: { agentId: P1 } });
    assert.equal(readDeliveries().at(-1).conversationId, S1);
    const entry3 = doorbell.list().find((e) => e.agentId === P1);
    assert.equal(entry3.sessionId, S1);
    assert.equal(entry3.registeredAt, initialRegisteredAt, 'switching S2 -> S1 preserves registeredAt');
    db1.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(3, 101, Buffer.from('round 3 ' + m3, 'utf8'));
    const proof3 = await opts.observe({ row: r3, marker: m3 });
    assert.ok(proof3 && proof3.agentId === P1 && proof3.nativeSessionId === S1);
  } finally {
    if (mail) try { await mail.stop(); } catch { /* stopped */ }
    try { db1.close(); } catch { /* closed */ }
    try { db2.close(); } catch { /* closed */ }
  }
});

test('an Antigravity registration requires its own conversation database, not a supplied wake command',async t=>{
  const homeDir=home(t), stateRoot=path.join(homeDir,'state'), env={NLC_WAKE_NODE:process.execPath,PATH:path.dirname(process.execPath)};
  registrations(homeDir,[[A,reg(A)]]);
  const {service}=require('../../lib/nlc-node/central.cjs').createCentralConnector({stateRoot,homeDir,env,plugsDirs:[path.join(__dirname,'../../packages/nlc-central-transport/plugs')],disableWatchdog:true});
  const register=()=>service.handleDoorbell('register',{agentId:A});
  await assert.rejects(register(),e=>e.status===400);
  const convDir=path.join(homeDir,'.gemini','antigravity','conversations');fs.mkdirSync(convDir,{recursive:true});
  const file=path.join(convDir,A+'.db');
  const db=new (require('node:sqlite').DatabaseSync)(file);
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob)');db.close();
  assert.ok((await register()).ok);
  const saved=JSON.parse(fs.readFileSync(path.join(stateRoot,'doorbell.json'))).agents[A];
  assert.equal(saved.receiptFile,file);assert.equal(saved.sessionId,A);
});
