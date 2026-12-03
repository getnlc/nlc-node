'use strict';
// MC2-2026-11-18-19 on the Node: the one receiver admits a recipient by its place on this computer's Doorbell (a session and a runtime), never by a pipe or a plugin.
// An enrolled headless worker that is on the Doorbell is therefore admitted, and one that is not is refused. This test builds the Node's own installation, no injected admission.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createNodeInstallation } = require('../../lib/carrier-receiver-node.cjs');
const ID = '01a18743-1a6f-7153-a4fd-c5848835ae5b';
const provider = { admit: () => true, admitNotification: () => true, stream: async function* () { await new Promise(() => {}); }, catchUp: async () => ({ events: [], cursor: 'c', hasMore: false, mailReconcile: { hasMore: false, cursor: null } }), content: async () => ({}), received: async () => {} };
function node(t, directory) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-headless-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const made = createNodeInstallation({ root, credential: {}, provider, directory: () => directory, submit: async () => {}, observe: async () => null, resolveNaturalIdentity: async () => null, receiverOptions: { registeredOnly: true, retryMs: 5 } });
  t.after(() => made.stop());
  return made;
}
test('an enrolled headless worker on the Doorbell is admitted with no pipe and no plugin', (t) => {
  assert.equal(node(t, [{ agentId: ID, sessionId: ID, runtime: 'codex', mailCapabilities: ['agentmail'] }]).native.admit(ID), true);
});
test('an agent that is not on the Doorbell is refused', (t) => { assert.equal(node(t, []).native.admit(ID), false); });
test('a retired entry, an entry with no session and an entry for another agent are refused', (t) => {
  assert.equal(node(t, [{ agentId: ID, sessionId: ID, runtime: 'codex', retired: true }]).native.admit(ID), false);
  assert.equal(node(t, [{ agentId: ID, runtime: 'codex' }]).native.admit(ID), false);
  assert.equal(node(t, [{ agentId: 'other', sessionId: 's', runtime: 'codex' }]).native.admit(ID), false);
});
