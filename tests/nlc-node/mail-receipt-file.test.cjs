'use strict';
// BUIL-2026-11-29-10 P3 (Lead, 30 Nov 2026): on a computer whose agents' hooks do not post to the Node (Felix's PC: the desktop broker's hooks), the Node signs
// for a post from the agent's OWN record: the file the plug names for the agent (its conversation record). The post is signed for, at the time its line was
// written, once its marker is in that file. Event-driven: a change to the file, never a timer.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
const AGENT = '6e42f90d-41ec-4fca-8d37-3c8695e48950', SESSION = '37cf5882-c448-4a5f-bb27-ca10b74bec19';
const MARKER = 'NLC-AGENTMAIL-INCOMING-' + 'e'.repeat(64);
function fixture(t, { receiptFile } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-receipt-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rings = [], rechecks = [];
  const doorbell = { list: () => [{ agentId: AGENT, plug: 'claude', sessionId: SESSION, registeredAt: '2026-11-30T03:00:00.000Z', ...(receiptFile ? { receiptFile } : {}) }], ring: async (b) => { rings.push(b); return { ok: true }; } };
  const portBus = { subscribe: () => () => {} };
  let opts;
  const mail = createNodeMail({ stateRoot: root, credential: {}, doorbell, portBus, install: (o) => { opts = o; return { installation: { receiver: { recover: async () => { rechecks.push('recover'); }, drain: async () => { rechecks.push('drain'); } } }, async stop() {} }; } });
  return { opts, rings, rechecks, root, mail };
}
const row = { recipientId: SESSION, filename: 'decision-' + 'f'.repeat(64) + '.json', digest: 'd'.repeat(64), mode: 'agentmail' };
const line = (text, timestamp) => JSON.stringify({ type: 'user', timestamp, message: { role: 'user', content: text } }) + '\n';
const recordFile = (name) => path.join(os.tmpdir(), 'nlc-record-' + process.pid + '-' + name + '.jsonl');

test('a post is signed for from the agent\'s own record, at the time of the line that holds its marker', async (t) => {
  const file = recordFile('a'); t.after(() => fs.rmSync(file, { force: true }));
  fs.writeFileSync(file, line('earlier', '2026-11-30T07:00:00.000Z'));
  const f = fixture(t, { receiptFile: file });
  assert.equal(await f.opts.observe({ row, marker: MARKER }), null, 'not in the record yet');
  fs.appendFileSync(file, line('NLC-AGENTMAIL hello ' + MARKER, '2026-11-30T07:38:10.128Z'));
  const proof = await f.opts.observe({ row, marker: MARKER });
  assert.equal(proof.agentId, SESSION); assert.equal(proof.receivedAt, '2026-11-30T07:38:10.128Z'); assert.equal(proof.marker, MARKER);
});

test('an agent with no record file is signed for only by its own hook event, as before', async (t) => {
  const f = fixture(t);
  assert.equal(await f.opts.observe({ row, marker: MARKER }), null);
});

test('after the Doorbell rings, a change to the agent\'s record that holds the marker makes the receiver settle the post, with no timer', async (t) => {
  const file = recordFile('b'); t.after(() => fs.rmSync(file, { force: true }));
  fs.writeFileSync(file, line('earlier', '2026-11-30T07:00:00.000Z'));
  const f = fixture(t, { receiptFile: file });
  await f.opts.submit({ row, content: { marker: MARKER, prompt: 'hello' }, binding: { agentId: SESSION } });
  assert.equal(f.rings.length, 1); assert.deepEqual(f.rechecks, [], 'nothing yet');
  fs.appendFileSync(file, line('hello ' + MARKER, '2026-11-30T07:38:10.128Z'));
  for (let i = 0; i < 40 && !f.rechecks.length; i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(f.rechecks.includes('recover') && f.rechecks.includes('drain'), 'the receiver was asked to settle: ' + JSON.stringify(f.rechecks));
});

test('the Doorbell keeps the record file a plug names for an agent, and lists it', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-doorbell-rf-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bell = createDoorbell({ stateRoot: root }); const rf = path.join(root, 'x.jsonl');
  bell.register({ agentId: AGENT, command: process.execPath, plug: 'claude', sessionId: SESSION, receiptFile: rf });
  assert.equal(bell.list()[0].receiptFile, rf);
  assert.throws(() => bell.register({ agentId: AGENT, command: process.execPath, receiptFile: 'relative.jsonl' }), /absolute/);
});

test('the Claude desktop plug names each agent\'s own record as its record file', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-wake-rf-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const bindings = path.join(base, 'bindings'); fs.mkdirSync(bindings);
  const record = path.join(base, SESSION + '.jsonl');
  fs.writeFileSync(path.join(bindings, SESSION + '.json'), JSON.stringify({ enabled: true, sessionId: SESSION, agentId: AGENT, name: 'Lead', transcriptPath: record }));
  const rows = require('../../packages/nlc-central-transport/plugs/claude-desktop-wake.cjs').listAgents({ env: { NLC_CLAUDE_BINDINGS_DIR: bindings } });
  assert.equal(rows[0].receiptFile, record);
});

test('a Memo the agent\'s hook was given is signed for from the agent\'s own record: the receiver is asked to confirm it when the record changes, with no timer', async (t) => {
  const file = recordFile('memo'); t.after(() => fs.rmSync(file, { force: true }));
  fs.writeFileSync(file, line('earlier', '2026-11-30T07:00:00.000Z'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-memo-sign-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const confirmed = [];
  const doorbell = { list: () => [{ agentId: AGENT, plug: 'claude', sessionId: SESSION, registeredAt: '2026-11-30T03:00:00.000Z', receiptFile: file }], ring: async () => ({ ok: true }) };
  const mail = createNodeMail({ stateRoot: root, credential: {}, doorbell, portBus: { subscribe: () => () => {} }, install: () => ({
    installation: { receiver: { recover: async () => {}, drain: async () => {} } },
    naturalHook: async () => ({ receipts: [{ identity: 'x', marker: MARKER, naturalTurnId: 'turn-1' }], hookSpecificOutput: { additionalContext: 'MEMO' } }),
    reconcileMemos: async (id) => { const inRecord = fs.readFileSync(file, 'utf8').includes(MARKER); if (inRecord) confirmed.push(id); return { checked: 1, confirmed: inRecord ? 1 : 0 }; },
    async stop() {},
  }) });
  const answer = await mail.naturalHook({ hook_event_name: 'UserPromptSubmit', trustedBinding: { recipientId: AGENT, naturalTurnId: 'turn-1', boundary: 'UserPromptSubmit', nativeContext: { recipientId: AGENT } } });
  assert.equal(answer.hookSpecificOutput.additionalContext, 'MEMO', 'the hook answer is passed through unchanged');
  assert.deepEqual(confirmed, [], 'not in the record yet');
  fs.appendFileSync(file, line('[Memo] ' + MARKER, '2026-11-30T10:26:50.000Z'));
  for (let i = 0; i < 40 && !confirmed.length; i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(confirmed, [AGENT], 'the receiver was asked to confirm the Memo for the agent once its marker was in the record');
  await mail.stop();
});

test('a plug with desktop.findReceipt signs a post from a real SQLite WAL store when the WAL changes, with no timer', async (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-wal-receipt-'));
  const dbPath = path.join(root, AGENT + '.db');
  const writer = new DatabaseSync(dbPath);
  t.after(() => { try { writer.close(); } catch { /* closed */ } fs.rmSync(root, { recursive: true, force: true }); });
  writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_payload blob);');
  writer.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(1, 101, Buffer.from('earlier prompt', 'utf8'));
  const rings = [], rechecks = [];
  const PLUGS = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
  const doorbell = { list: () => [{ agentId: AGENT, plug: 'antigravity', sessionId: AGENT, registeredAt: '2026-12-06T00:00:00.000Z', receiptFile: dbPath }], ring: async (b) => { rings.push(b); return { ok: true }; } };
  let opts;
  const mail = createNodeMail({ stateRoot: root, credential: {}, doorbell, portBus: { subscribe: () => () => {} }, plugsDirs: [PLUGS], install: (o) => { opts = o; return { installation: { receiver: { recover: async () => { rechecks.push('recover'); }, drain: async () => { rechecks.push('drain'); } } }, async stop() {} }; } });
  try {
    const agyRow = { recipientId: AGENT, filename: 'decision-' + 'a'.repeat(64) + '.json', digest: 'd'.repeat(64), mode: 'agentmail' };
    await opts.submit({ row: agyRow, content: { marker: MARKER, prompt: 'hello worker' }, binding: { agentId: AGENT } });
    assert.equal(rings.length, 1);
    assert.equal(await opts.observe({ row: agyRow, marker: MARKER }), null, 'not in SQLite store yet');
    assert.deepEqual(rechecks, [], 'receiver not asked before WAL write');
    writer.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(2, 101, Buffer.from('hello worker ' + MARKER, 'utf8'));
    for (let i = 0; i < 40 && !rechecks.length; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(rechecks.includes('recover') && rechecks.includes('drain'), 'WAL write triggered settlement: ' + JSON.stringify(rechecks));
    const proof = await opts.observe({ row: agyRow, marker: MARKER });
    assert.ok(proof, 'proof signed from SQLite WAL store');
    assert.equal(proof.agentId, AGENT);
    assert.equal(proof.marker, MARKER);
    assert.ok(Number.isFinite(Date.parse(proof.receivedAt)));
  } finally {
    await mail.stop();
    try { writer.close(); } catch { /* closed */ }
  }
});
