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
  const P3 = '6e42f90d-41ec-4fca-8d37-3c8695e48950', S3 = '51192011-d058-4b75-9f23-0520a0546699';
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
