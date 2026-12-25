'use strict';
// BUIL-2026-11-29-10 P3 (contracts/carrier-one-guaranteed-path-from-central-to-every-agent.md): NLC Node runs the one receiver. The connector starts
// it (createNodeMail) as soon as the Central connection exists (its installation credential is on this computer), is event-driven (no timer), and
// stops it when the connector stops. Before the connection exists it starts nothing.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
function fixture(t, { credential = true } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-wiring-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), cfg = path.join(base, 'cfg'), stateRoot = path.join(base, 'state'); fs.mkdirSync(plugs); fs.mkdirSync(stateRoot);
  fs.writeFileSync(path.join(plugs, 'fake-plug.cjs'), 'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:({stateRoot})=>require("fs").existsSync(require("path").join(stateRoot,"linked"))?[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]:[]}};');
  const writeCredential = () => { const dir = path.join(cfg, 'nlc-central-v2', 'credentials'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'tok', localPrincipalDigest: 'a'.repeat(64), sourceId: 'src-1' })); };
  if (credential) writeCredential();
  const started = [], stopped = [];
  const createMail = args => { started.push(args); return { async start() { args.started = true; }, async stop() { stopped.push(args); } }; };
  const connector = createCentralConnector({ stateRoot, homeDir: base, plugsDirs: [plugs], plugNames: ['fake'], createMail, execute: async () => ({ stdout: '{}', exitCode: 0 }) });
  const addAgent = () => { fs.writeFileSync(path.join(stateRoot,'linked'),''); return connector.service.handleDoorbell('register', { agentId: 'agent-1' }); };
  return { connector, started, stopped, writeCredential, stateRoot, addAgent };
}
test('the receiver starts with the connector once the Central connection exists, with the Doorbell and the port bus, and stops with it', async t => {
  const f = fixture(t); const module = f.connector.descriptor.create();
  await module.start();
  assert.equal(f.started.length, 0, 'no agent is on the Doorbell yet: nothing starts');
  await f.addAgent(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.started.length, 1);
  const args = f.started[0];
  assert.equal(args.stateRoot, f.stateRoot); assert.equal(args.credential.installationToken, 'tok'); assert.equal(args.credential.localPrincipalDigest, 'a'.repeat(64));
  assert.equal(typeof args.doorbell.ring, 'function'); assert.equal(typeof args.portBus.subscribe, 'function'); assert.equal(args.started, true);
  await module.start(); await f.addAgent(); assert.equal(f.started.length, 1, 'never started twice');
  await module.stop(); assert.equal(f.stopped.length, 1);
});
test('before the connection exists nothing starts, and the first agent event after it does', async t => {
  const f = fixture(t, { credential: false }); const module = f.connector.descriptor.create();
  await module.start(); assert.equal(f.started.length, 0);
  f.writeCredential(); await f.addAgent();
  await f.connector.service.handleLifecycle({ plug: 'fake', port: 'UserPromptSubmit', input: { hook_event_name: 'UserPromptSubmit' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.started.length, 1);
});

// BUIL-2026-11-29-10 P3: a receiver that fails to start says so. Its state is in the Node's health and in <state>/mail-status.json (the failure's own message).
test('the receiver reports running, waiting for a connection, or failed with its own message, in health and in mail-status.json', async t => {
  const none = fixture(t, { credential: false }); const waiting = none.connector.descriptor.create(); await waiting.start();
  assert.equal(waiting.health().mail.state, 'waiting_for_connection');
  assert.equal(JSON.parse(fs.readFileSync(path.join(none.stateRoot, 'mail-status.json'), 'utf8')).state, 'waiting_for_connection');
  const idle = fixture(t); const quiet = idle.connector.descriptor.create(); await quiet.start();
  assert.equal(quiet.health().mail.state, 'waiting_for_agent', 'a connection but no agent on the Doorbell: the receiver waits, using nothing');
  const ok = fixture(t); const running = ok.connector.descriptor.create(); await running.start(); await ok.addAgent(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(running.health().mail.state, 'running');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-fail-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), cfg = path.join(base, 'cfg'), stateRoot = path.join(base, 'state'); fs.mkdirSync(plugs); fs.mkdirSync(stateRoot);
  fs.writeFileSync(path.join(plugs, 'fake-plug.cjs'), 'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:({stateRoot})=>require("fs").existsSync(require("path").join(stateRoot,"linked"))?[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]:[]}};');
  const dir = path.join(cfg, 'nlc-central-v2', 'credentials'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'tok', localPrincipalDigest: 'a'.repeat(64), sourceId: 's', transport: 'x' }));
  const failConnector = createCentralConnector({ stateRoot, homeDir: base, plugsDirs: [plugs], plugNames: ['fake'], createMail: () => ({ async start() { throw new Error('receiver exploded for the test'); }, async stop() {} }), execute: async () => ({ stdout: '{}', exitCode: 0 }) });
  const failing = failConnector.descriptor.create(); await failing.start(); fs.writeFileSync(path.join(stateRoot,'linked'),''); await failConnector.service.handleDoorbell('register', { agentId: 'agent-1' }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(failing.health().mail.state, 'failed'); assert.match(failing.health().mail.error, /receiver exploded for the test/);
  assert.match(JSON.parse(fs.readFileSync(path.join(stateRoot, 'mail-status.json'), 'utf8')).error, /receiver exploded for the test/);
});
