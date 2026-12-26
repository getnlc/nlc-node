'use strict';
// REPA-2026-11-30-36 (30 Nov 2026): on the owner's PC mail-status.json said "starting" for hours while the receiver polled and delivered, because the Node wrote
// "running" only when the receiver's start() resolved, and start() is the receiver's whole run loop: it never resolves while the receiver works.
// The status is "running" as soon as the receiver's stream is open, whether or not start() ever returns.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-running-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), cfg = path.join(base, 'cfg'), stateRoot = path.join(base, 'state'); fs.mkdirSync(plugs); fs.mkdirSync(stateRoot);
  fs.writeFileSync(path.join(plugs, 'fake-plug.cjs'), 'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:({stateRoot})=>require("fs").existsSync(require("path").join(stateRoot,"linked"))?[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]:[]}};');
  const dir = path.join(cfg, 'nlc-central-v2', 'credentials'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'tok', localPrincipalDigest: 'a'.repeat(64), sourceId: 's', transport: 'x' }));
  return { base, plugs, stateRoot };
}

test('the mail status reads running once the receiver stream is open, although its start() never resolves', async t => {
  const { base, plugs, stateRoot } = fixture(t);
  let options = null;
  const connector = createCentralConnector({ stateRoot, homeDir: base, plugsDirs: [plugs], plugNames: ['fake'], createMail: opts => { options = opts; return { start: () => new Promise(() => {}), async stop() {} }; }, execute: async () => ({ stdout: '{}', exitCode: 0 }) });
  const module = connector.descriptor.create();
  fs.writeFileSync(path.join(stateRoot,'linked'),'');
  await connector.service.handleDoorbell('register', { agentId: 'agent-1' });
  await module.start();
  assert.equal(module.health().mail.state, 'starting');
  assert.equal(typeof options.onRunning, 'function', 'the receiver is given a way to say its stream is open');
  options.onRunning();
  assert.equal(module.health().mail.state, 'running');
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateRoot, 'mail-status.json'), 'utf8')).state, 'running');
});

test('createNodeMail tells its owner the receiver is running when the stream opens', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-running-mail-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  let opened = null, running = 0;
  createNodeMail({ stateRoot: base, credential: {}, doorbell: { list: () => [] }, portBus: { subscribe: () => () => {} }, onRunning: () => { running++; }, install: opts => { opened = opts.onStreamStart; return { installation: { receiver: {} }, start: async () => {}, stop: async () => {} }; } });
  assert.equal(running, 0);
  opened();
  assert.equal(running, 1);
});
