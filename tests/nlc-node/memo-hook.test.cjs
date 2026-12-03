'use strict';
// BUIL-2026-11-29-10 P3/P4 (Lead 30 Nov 2026, Felix 9 Nov: one transport from Central, adapted per runtime by the Node): a Memo reaches an agent on a computer the
// Node serves through the Node. The agent's own hook (UserPromptSubmit, PreToolUse) asks the Node for what is waiting; the one receiver's Memo store answers.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
const { startLoopbackServer } = require('../../lib/nlc-node/loopback-server.cjs');
const AGENT = '6e42f90d-41ec-4fca-8d37-3c8695e48950';

function fixture(t, { withHook = true } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-memo-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), cfg = path.join(base, 'cfg'), stateRoot = path.join(base, 'state'); fs.mkdirSync(plugs); fs.mkdirSync(stateRoot);
  fs.writeFileSync(path.join(plugs, 'fake-plug.cjs'), 'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[]}};');
  const dir = path.join(cfg, 'nlc-central-v2', 'credentials'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'tok', localPrincipalDigest: 'a'.repeat(64), sourceId: 's', transport: 'x' }));
  const asked = [];
  const createMail = () => ({ async start() {}, async stop() {}, ...(withHook ? { naturalHook: async (input) => { asked.push(input); return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: 'MEMO: hello' }, releasedMemos: [], surfaceReceipts: [], errors: [] }; } } : {}) });
  const connector = createCentralConnector({ stateRoot, homeDir: base, plugsDirs: [plugs], plugNames: ['fake'], createMail, execute: async () => ({ stdout: '{}', exitCode: 0 }) });
  return { connector, asked, register: () => connector.service.handleDoorbell('register', { agentId: AGENT, command: process.execPath, plug: 'fake', sessionId: 's1' }) };
}
const body = { event: 'UserPromptSubmit', runtime: 'fake', runtimeAgentHandle: AGENT, naturalTurnId: 'turn-1' };

test('the Node answers the Memo hook of an agent on its Doorbell with what the receiver holds for it', async (t) => {
  const f = fixture(t); const module = f.connector.descriptor.create(); await module.start(); await f.register(); await new Promise((r) => setImmediate(r));
  const answer = await f.connector.service.handleMemoHook(body);
  assert.equal(answer.hookSpecificOutput.additionalContext, 'MEMO: hello');
  assert.deepEqual(f.asked[0], { hook_event_name: 'UserPromptSubmit', trustedBinding: { recipientId: AGENT, naturalTurnId: 'turn-1', boundary: 'UserPromptSubmit', nativeContext: { recipientId: AGENT, runtime: 'fake' } } });
});

test('a Memo hook that names the agent by its session is answered for the agent itself (the Claude hook on the PC sends the session id)', async (t) => {
  const f = fixture(t); const module = f.connector.descriptor.create(); await module.start(); await f.register(); await new Promise((r) => setImmediate(r));
  await f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: 's1' });
  assert.equal(f.asked[0].trustedBinding.recipientId, AGENT, 'the receiver is asked for the agent, not for its session');
  assert.equal(f.asked[0].trustedBinding.nativeContext.recipientId, AGENT);
});

test('a session named by two Doorbell entries (the agent and a listing keyed by the session id) is answered for the agent, not for the listing', async (t) => {
  const f = fixture(t); const module = f.connector.descriptor.create(); await module.start();
  // The PC Claude plug lists the session itself as an agent whose id is the session id, beside the agent it serves; the alias is registered first.
  await f.connector.service.handleDoorbell('register', { agentId: 's1', command: process.execPath, plug: 'fake', sessionId: 's1' });
  await f.register(); await new Promise((r) => setImmediate(r));
  await f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: 's1' });
  assert.equal(f.asked[0].trustedBinding.recipientId, AGENT, 'the receiver is asked for the agent, not for the session-named listing');
  await f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: AGENT, naturalTurnId: 'turn-2' });
  assert.equal(f.asked[1].trustedBinding.recipientId, AGENT);
});

test('the Memo hook is refused for an agent that is not on the Doorbell, before the receiver runs, and for a bad boundary', async (t) => {
  const f = fixture(t); const module = f.connector.descriptor.create(); await module.start(); await f.register(); await new Promise((r) => setImmediate(r));
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: '11111111-1111-4111-8111-111111111111' }), (e) => e.status === 404);
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, event: 'Stop' }), (e) => e.status === 403);
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, naturalTurnId: '' }), (e) => e.status === 403);
  assert.equal(f.asked.length, 0);
});

test('the Memo hook says so when the receiver is not running (the caller falls back)', async (t) => {
  const f = fixture(t, { withHook: false }); const module = f.connector.descriptor.create(); await module.start(); await f.register(); await new Promise((r) => setImmediate(r));
  await assert.rejects(() => f.connector.service.handleMemoHook(body), (e) => e.status === 503);
});

test('POST /v1/memo/natural-hook on the loopback server needs the Node token and reaches the handler', async (t) => {
  const token = 't'.repeat(40); let got = null;
  const server = await startLoopbackServer({ token, getIdentity: () => ({}), getModules: () => [], getReadiness: () => ({ state: 'ready' }), handleMemoHook: async (b) => { got = b; return { ok: true }; } });
  t.after(() => server.close && server.close());
  const call = (headers) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.port, path: '/v1/memo/natural-hook', method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => { let text = ''; res.on('data', (c) => text += c); res.on('end', () => resolve({ status: res.statusCode, text })); });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  assert.equal((await call({})).status, 401);
  const ok = await call({ authorization: 'Bearer ' + token });
  assert.equal(ok.status, 200); assert.deepEqual(got, body);
});

test('a helper (subagent) Memo hook call, which shares the parent session id, is not asked for, shows nothing and does not consume the main agent Memo', async (t) => {
  const f = fixture(t); const module = f.connector.descriptor.create(); await module.start(); await f.register(); await new Promise((r) => setImmediate(r));
  for (const field of ['agent_id', 'agentId']) {
    const answer = await f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: 's1', [field]: 'helper-1', naturalTurnId: 'helper-turn' });
    assert.equal(answer.hookSpecificOutput.additionalContext, '', field + ': nothing shown to the helper');
    assert.deepEqual(answer.releasedMemos, []);
  }
  assert.equal(f.asked.length, 0, 'the receiver was never asked, so nothing is consumed');
  const main = await f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: 's1' });
  assert.equal(main.hookSpecificOutput.additionalContext, 'MEMO: hello', 'the main agent still gets its Memo');
  assert.equal(f.asked.length, 1);
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, event: 'Stop', agent_id: 'helper-1' }), (e) => e.status === 403);
});

test('POST /v1/memo/natural-hook passes agent_id through to the handler', async (t) => {
  const token = 't'.repeat(40); let got = null;
  const server = await startLoopbackServer({ token, getIdentity: () => ({}), getModules: () => [], getReadiness: () => ({ state: 'ready' }), handleMemoHook: async (b) => { got = b; return { ok: true }; } });
  t.after(() => server.close && server.close());
  await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.port, path: '/v1/memo/natural-hook', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token } }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject); req.end(JSON.stringify({ ...body, agent_id: 'helper-1' }));
  });
  assert.equal(got.agent_id, 'helper-1');
});
