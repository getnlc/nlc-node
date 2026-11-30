'use strict';
// BUIL-2026-11-29-10 P3: Central addresses a post to the channel an agent is live on, which for a desktop agent is its session id, not its permanent
// agent id (seen 30 Nov 2026: CARRIER-PC-A2 to Nex was filed for recipient 37cf5882-... while Nex's Doorbell entry is 6e42f90d-...). The Node must take a post
// addressed to a Doorbell agent's session, ring that agent, and sign for it when that agent's own hook event carries the marker.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const AGENT = '6e42f90d-41ec-4fca-8d37-3c8695e48950', SESSION = '37cf5882-c448-4a5f-bb27-ca10b74bec19';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-session-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rings = []; let listener = () => {};
  const doorbell = { list: () => [{ agentId: AGENT, plug: 'claude', sessionId: SESSION, registeredAt: '2026-11-30T03:00:00.000Z' }], ring: async (body) => { rings.push(body); return { ok: true }; } };
  const portBus = { subscribe: (fn) => { listener = fn; return () => {}; } };
  let opts; createNodeMail({ stateRoot: root, credential: {}, doorbell, portBus, install: (o) => { opts = o; return { installation: { receiver: { recover: async () => {}, drain: async () => {} } }, async stop() {} }; } });
  return { opts, rings, emit: (event) => listener(event) };
}
const post = (id) => ({ recipientId: id, filename: 'decision-' + 'b'.repeat(64) + '.json' });

test('the Node knows an agent by its permanent id and by the session it is live on', (t) => {
  const f = fixture(t);
  const ids = f.opts.directory().map((e) => e.agentId).sort();
  assert.deepEqual(ids, [AGENT, SESSION].sort());
  f.opts.onStreamStart();
  assert.equal(f.opts.deliverable(post(SESSION)), true, 'a live post addressed to the session is the agent\'s');
  assert.equal(f.opts.deliverable(post(AGENT)), true);
  assert.equal(f.opts.deliverable(post('someone-else')), false);
});

test('a post addressed to the session rings the agent, and is signed for by the agent\'s own hook event', async (t) => {
  const f = fixture(t); f.opts.onStreamStart();
  const marker = 'NLC-AGENTMAIL-INCOMING-' + 'c'.repeat(64), row = { ...post(SESSION), digest: 'd'.repeat(64), mode: 'agentmail' };
  await f.opts.submit({ row, content: { marker, prompt: 'hello' }, binding: { agentId: SESSION } });
  assert.equal(f.rings.length, 1); assert.equal(f.rings[0].agentId, AGENT, 'the Doorbell is rung under the agent\'s own id');
  assert.equal(await f.opts.observe({ row, marker }), null, 'not signed for yet');
  f.emit({ agentId: AGENT, port: 'UserPromptSubmit', plug: 'claude', sessionId: SESSION, input: { prompt: 'hello ' + marker }, at: '2026-11-30T07:00:00.000Z' });
  const proof = await f.opts.observe({ row, marker });
  assert.equal(proof.agentId, SESSION, 'the receiver reads the proof under the recipient it was addressed to');
  assert.equal(proof.receivedAt, '2026-11-30T07:00:00.000Z');
});
