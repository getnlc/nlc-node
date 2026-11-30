'use strict';
// BUIL-2026-11-29-10 P3 (30 Nov 11:13 AM SGT, Felix's PC showed "NLC Node could not start. Please try again."): the Node never raises a window when its host is
// slow to become ready. It records the failure in launch-failure.json in its state folder, and the host reaches ready without waiting for the mail receiver.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
test('the launcher records a failed start in launch-failure.json and shows no dialog', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'installer', 'nlc-node', 'windows', 'launcher.cpp'), 'utf8');
  assert.doesNotMatch(source, /MessageBoxW\([^;]*could not start\. Please try again/);
  assert.match(source, /launch-failure\.json/);
});
test('the Central module is started even while the mail receiver is still starting or never finishes, and its status says starting until it does', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-start-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), cfg = path.join(base, 'cfg'), stateRoot = path.join(base, 'state'); fs.mkdirSync(plugs); fs.mkdirSync(stateRoot);
  fs.writeFileSync(path.join(plugs, 'fake-plug.cjs'), 'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[]}};');
  const dir = path.join(cfg, 'nlc-central-v2', 'credentials'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'tok', localPrincipalDigest: 'a'.repeat(64), sourceId: 's', transport: 'x' }));
  let release; const slow = new Promise(resolve => { release = resolve; });
  const connector = createCentralConnector({ stateRoot, homeDir: base, plugsDirs: [plugs], plugNames: ['fake'], createMail: () => ({ start: () => slow, async stop() {} }), execute: async () => ({ stdout: '{}', exitCode: 0 }) });
  const module = connector.descriptor.create();
  await connector.service.handleDoorbell('register', { agentId: 'agent-1', command: process.execPath, plug: 'fake' }); // the receiver runs only while an agent is on the Doorbell
  const outcome = await Promise.race([module.start().then(() => 'started'), new Promise(resolve => setTimeout(() => resolve('blocked'), 500))]);
  assert.equal(outcome, 'started');
  assert.equal(module.health().mail.state, 'starting');
  release(); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.equal(module.health().mail.state, 'running');
});

// A receiver that comes up on a computer with a long mail history never replays it: only posts accepted after the agent's Doorbell registration are rung.
test('a post is rung only if it was accepted after the agent was put on the Doorbell (two minutes of grace), and never if its time cannot be read', () => {
  const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
  let captured; const registeredAt = '2026-11-30T03:00:00.000Z';
  const doorbell = { list: () => [{ agentId: 'A', plug: 'p', sessionId: 's', registeredAt }], ring: async () => ({ ok: true }) };
  const portBus = { subscribe: () => () => {} };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-recent-'));
  createNodeMail({ stateRoot: root, credential: {}, doorbell, portBus, install: (opts) => { captured = opts; return { installation: {}, async stop() {} }; } });
  fs.rmSync(root, { recursive: true, force: true });
  const row = (filename) => ({ recipientId: 'A', filename });
  assert.equal(captured.deliverable(row('20261130T030500_x.json')), true, 'after the registration');
  assert.equal(captured.deliverable(row('20261130T025900_x.json')), true, 'inside the two minutes of grace');
  assert.equal(captured.deliverable(row('20261129T235959_x.json')), false, 'the backlog from before');
  assert.equal(captured.deliverable(row('not-a-time.json')), false, 'unreadable time');
  assert.equal(captured.deliverable({ recipientId: 'unknown', filename: '20261130T030500_x.json' }), false, 'not on the Doorbell');
});

// The receiver is told that only agents on this Doorbell are its business (so the installation's own history is passed over, not staged or refused).
test('Node mail runs the shared receiver registered-only', () => {
  const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
  let captured;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-regonly-'));
  createNodeMail({ stateRoot: root, credential: {}, doorbell: { list: () => [], ring: async () => ({ ok: true }) }, portBus: { subscribe: () => () => {} }, install: (opts) => { captured = opts; return { installation: {}, async stop() {} }; } });
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(captured.receiverOptions.registeredOnly, true);
});
