'use strict';
// BUIL-2026-11-29-10 P3 (Lead 30 Nov 2026 2:12 PM SGT): NLC Node's receiver only handles agents that are on its Doorbell. A computer with a long mail
// history must not replay it, and a refusal of an agent that is not on the Doorbell must not rewrite the state file (standards/no-sweep-or-scan.md).
// Seen on Felix's PC: the receiver staged the installation's whole history, refused every recipient on every retry, and rewrote a 10-13 MB state
// file continuously (0.5 to 0.75 core, never ready).
const test = require('node:test'), assert = require('node:assert/strict');
const { createReceiver } = require('../../lib/carrier-receiver.cjs');

const digest = (n) => String(n).padStart(64, '0').replace(/0/g, 'a').slice(0, 64);
function event(recipientId, n, cursor) { return { version: 1, eventId: 'e' + n, cursor, recipientId, filename: 'f' + n + '.json', digest: digest(n), mode: 'agentmail', expiresAt: null }; }

function harness({ registered = new Set(), registeredOnly = true, history = 300, perPage = 128 } = {}) {
  const staged = [], observations = [], dispatched = [];
  let cursor = null;
  const all = Array.from({ length: history }, (_, i) => event('old-agent-' + (i % 40), i + 1, 'c' + (i + 1)));
  const pages = [];
  for (let i = 0; i < all.length; i += perPage) pages.push(all.slice(i, i + perPage));
  let calls = 0;
  const receiver = createReceiver({
    receiver: 'node', registeredOnly, retryMs: 5,
    stream: async function* () { await new Promise(() => {}); },
    catchUp: async ({ cursor: from }) => {
      calls++;
      const index = from ? pages.findIndex((p) => p[p.length - 1].cursor === from) + 1 : 0;
      const events = pages[index] || [];
      return { events, cursor: events.length ? events[events.length - 1].cursor : from, hasMore: index + 1 < pages.length, scanned: events.length, mailReconcile: { hasMore: false, cursor: null } };
    },
    stage: async (page) => { for (const row of page.events) staged.push(row); cursor = page.cursor; },
    loadCursor: async () => cursor,
    saveCursor: async () => {},
    admit: () => true, // the notification itself is genuine; whether the agent is on the Doorbell is canDispatch
    canDispatch: (id) => registered.has(id),
    dispatch: async (row) => { dispatched.push(row); const at = staged.findIndex((r) => r.recipientId === row.recipientId && r.filename === row.filename); if (at >= 0) staged.splice(at, 1); },
    listStaged: async (query) => staged.filter((row) => !query.recipientId || row.recipientId === query.recipientId).slice(0, query.limit || 1),
    getOwnership: () => ({ owner: 'push', generation: 1 }),
    onObservation: async (value) => { observations.push(value); },
  });
  return { receiver, staged, observations, dispatched, calls: () => calls, cursor: () => cursor };
}

test('history for agents that are not on the Doorbell is passed over: the cursor reaches the end, nothing is staged, nothing is refused or published', async () => {
  const h = harness();
  await h.receiver.catchUp();
  assert.equal(h.cursor(), 'c300', 'the cursor is at the end of the history');
  assert.equal(h.staged.length, 0, 'no row of the history is staged');
  assert.equal(h.dispatched.length, 0);
  assert.deepEqual(h.receiver.stats().errors, {}, 'no recipient is refused');
  assert.equal(h.observations.filter((o) => Object.keys(o.errors || {}).length).length, 0, 'no failure is published');
  assert.equal(h.receiver.stats().recipients, 0, 'no recipient is tracked');
  await h.receiver.stop();
});

test('a post for an agent that is on the Doorbell is still staged and dispatched', async () => {
  const h = harness({ registered: new Set(['old-agent-1']), history: 4 });
  await h.receiver.catchUp();
  await h.receiver.drain();
  assert.deepEqual(h.dispatched.map((r) => r.recipientId), ['old-agent-1'], 'only the registered agent\'s post is dispatched, once');
  assert.deepEqual(h.receiver.stats().errors, {});
  await h.receiver.stop();
});

test('a row already staged for an agent that has left the Doorbell is left where it is: no refusal, no published failure, no retry', async () => {
  const registered = new Set(['gone-agent']);
  const h = harness({ registered, history: 1 });
  h.staged.push(event('gone-agent', 900, 'c900'));
  await h.receiver.recover();
  registered.delete('gone-agent');
  await h.receiver.drain();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(h.receiver.stats().errors, {});
  assert.equal(h.observations.length, 0, 'nothing is published for a refusal');
  assert.equal(h.dispatched.length, 0);
  assert.equal(h.staged.length, 1, 'the row stays staged');
  await h.receiver.stop();
});

test('the default receiver (the NLC app) still refuses an agent it cannot admit, as before', async () => {
  const h = harness({ registeredOnly: false, history: 1 });
  h.staged.push(event('someone', 901, 'c901'));
  await h.receiver.recover();
  await h.receiver.drain();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(h.receiver.stats().errors.someone?.code, 'RECIPIENT_ADMISSION_REFUSED');
  await h.receiver.stop();
});

// The real composition (owner, journal state file) over a long history: the file stays small and no failure is recorded.
test('the real state file stays small over a long history for agents that are not on the Doorbell', async (t) => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { createInstallation } = require('../../lib/carrier-receiver-delivery.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-regonly-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const n = 1500, perPage = 128, all = Array.from({ length: n }, (_, i) => event('pc-agent-' + (i % 60), i + 1, 'c' + (i + 1)));
  const pages = []; for (let i = 0; i < n; i += perPage) pages.push(all.slice(i, i + perPage));
  const provider = {
    admit: () => false,
    admitNotification: () => true,
    stream: async function* () { await new Promise(() => {}); },
    catchUp: async ({ cursor }) => {
      const index = cursor ? pages.findIndex((p) => p[p.length - 1].cursor === cursor) + 1 : 0, events = pages[index] || [];
      return { events, cursor: events.length ? events[events.length - 1].cursor : cursor, hasMore: index + 1 < pages.length, scanned: events.length, mailReconcile: { hasMore: false, cursor: null } };
    },
  };
  const native = { admit: () => false, async dispatch() { throw new Error('nothing may be dispatched'); }, async reconcile() { return { status: 'uncertain' }; } };
  const installation = createInstallation({ stateFile: path.join(dir, 'delivery.json'), memoFile: path.join(dir, 'memo.json'), provider, native, memoDependencies: {}, resolveNativeIdentity: async () => null, receiverOptions: { receiver: 'node', registeredOnly: true, retryMs: 5 } });
  await installation.receiver.catchUp();
  assert.equal(installation.state.loadMetadata().cursor, 'c' + n, 'the cursor is at the end of the history');
  assert.ok(fs.statSync(path.join(dir, 'delivery.json')).size < 20000, 'the state file stays small: ' + fs.statSync(path.join(dir, 'delivery.json')).size);
  assert.deepEqual(installation.receiver.stats().errors, {});
  await installation.receiver.stop();
});
