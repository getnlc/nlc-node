'use strict';
// The person's own NLC agent as OpenSky's AI: rung on the Doorbell, answering with skydive_voice.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentLink, namedAgents } = require('../../lib/nlc-node/opensky-agent.cjs');
const { normalizeAi, aiId, aiFromId } = require('../../lib/nlc-node/opensky-voice.cjs');

const picture = 'data:image/jpeg;base64,/9j/4AAQ';

async function setup(t, options = {}) {
  const rung = [];
  const link = createAgentLink({
    agents: () => [{ id: 'agent-1', name: 'Test agent' }],
    ring: async (agentId, message) => { rung.push({ agentId, message, id: /"id":"([^"]+)"/.exec(message)[1] }); return { ok: true }; },
    nextMs: 500,
    ...options,
  });
  t.after(() => link.close());
  const at = await link.address(() => 'agent-1');
  const ask = (body, signal) => fetch(at.url, { method: 'POST', headers: { authorization: `Bearer ${at.key}` }, body: JSON.stringify(body), signal }).then((r) => r.json());
  const ringing = async () => { while (!rung.length) await new Promise((r) => setImmediate(r)); return rung[0]; };
  return { link, at, ask, rung, ringing };
}

test('a spoken request rings the agent, which gets the words and picture, sends steps and then the answer', async (t) => {
  const { link, ask, ringing } = await setup(t);
  const first = ask({ id: 'r1', text: 'Press send.', rules: 'RULES', picture });
  const { agentId, id, message } = await ringing();
  assert.equal(agentId, 'agent-1');
  assert.ok(message.includes('Their words: "Press send."'));
  assert.match((await link.tool({ id, answer: '{"steps":[]}' })).message, /id alone first/, 'no steps without the picture');
  const got = await link.tool({ id });
  assert.match(got.instructions, /^RULES\n/);
  assert.equal(got.message, 'Press send.');
  assert.equal(got.dataUrl, picture);
  const after = link.tool({ id, answer: '{"steps":[{"action":"click","x":1,"y":2}]}' });
  assert.deepEqual(await first, { answer: '{"steps":[{"action":"click","x":1,"y":2}]}' });
  const second = ask({ id, text: 'Done. This is the screen now.', picture });
  assert.equal((await after).message, 'Done. This is the screen now.');
  assert.equal((await link.tool({ id, answer: 'It is sent.' })).done, true);
  assert.deepEqual(await second, { answer: 'It is sent.' });
});

test('plain words can be answered in one call, with no picture fetched', async (t) => {
  const { link, ask, ringing } = await setup(t);
  const first = ask({ id: 'r6', text: 'What is my code word?', rules: 'RULES', picture });
  const { id } = await ringing();
  assert.equal((await link.tool({ id, answer: 'Heron.' })).done, true);
  assert.deepEqual(await first, { answer: 'Heron.' });
});

test('stop ends it: the agent is told to do nothing more', async (t) => {
  const { link, ask, ringing } = await setup(t);
  const stop = new AbortController();
  const asked = ask({ id: 'r2', text: 'Hello.', rules: '', picture }, stop.signal).catch(() => 'stopped');
  const { id } = await ringing();
  await link.tool({ id });
  stop.abort();
  assert.equal(await asked, 'stopped');
  await new Promise((r) => setTimeout(r, 50));
  assert.match((await link.tool({ id, answer: 'Too late.' })).message, /stopped/);
});

test('a slow or unreachable agent is told apart', async (t) => {
  const slow = await setup(t, { firstMs: 100 });
  assert.deepEqual(await slow.ask({ id: 'r3', text: 'a', picture }), { error: 'slow' });
  const away = await setup(t, { ring: async () => ({ ok: false, error: 'no' }) });
  assert.deepEqual(await away.ask({ id: 'r4', text: 'a', picture }), { error: 'away' });
  const none = await setup(t, { agents: () => [] });
  assert.deepEqual(await none.ask({ id: 'r5', text: 'a', picture }), { error: 'away' });
});

test('only the key OpenSky was sent can ask', async (t) => {
  const { at } = await setup(t);
  const res = await fetch(at.url, { method: 'POST', headers: { authorization: 'Bearer wrong' }, body: '{}' });
  assert.equal(res.status, 401);
});

test('agents are offered once each, by the names the person knows them by', () => {
  assert.deepEqual(namedAgents([{ agentId: 'b', displayName: 'Bo' }, { agentId: 'c', displayName: 'Bo' }, { agentId: 'd' }, { agentId: 'a', displayName: 'Ada' }]),
    [{ id: 'a', name: 'Ada' }, { id: 'c', name: 'Bo' }]);
  const ai = { kind: 'agent', agent: 'agent-1', name: 'Ada' };
  assert.deepEqual(normalizeAi({ ...ai, key: 'x', url: 'http://127.0.0.1:1/ask' }), ai);
  assert.deepEqual(aiFromId(aiId(ai)), { kind: 'agent', agent: 'agent-1' });
  assert.deepEqual(normalizeAi({ kind: 'agent' }), { kind: 'none' });
});
