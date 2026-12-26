'use strict';
// BUIL-2026-11-29-10 / NN2-2026-12-04-01: NLC Node serves POST /v1/memo/natural-hook on its loopback from the
// Carrier's one Memo code (lib/carrier-memo-facade.cjs + the one shared receiver), with constant-time
// localPrincipalDigest and Doorbell agent+runtime identity checks before the receiver runs.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const { startLoopbackServer } = require('../../lib/nlc-node/loopback-server.cjs');
const { markerFor } = require('../../lib/agent-mail-memo-delivery.cjs');
const AGENT = '33333333-3333-4333-8333-333333333333';
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);

function fixture(t, { withHook = true, withCredential = true } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-memo-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), cfg = path.join(base, 'cfg'), stateRoot = path.join(base, 'state'); fs.mkdirSync(plugs); fs.mkdirSync(stateRoot);
  fs.writeFileSync(path.join(plugs, 'claude-plug.cjs'), 'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:()=>["s1",' + JSON.stringify(AGENT) + '].map(agentId=>({agentId,sessionId:"s1",command:process.execPath}))}};');
  if (withCredential) {
    const dir = path.join(cfg, 'nlc-central-v2', 'credentials'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'tok', localPrincipalDigest: DIGEST, sourceId: 's', transport: 'x' }));
  }
  const asked = [];
  const createMail = () => ({ async start() {}, async stop() {}, ...(withHook ? { naturalHook: async (input) => { asked.push(input); return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: 'MEMO: hello' }, releasedMemos: [], surfaceReceipts: [], errors: [] }; } } : {}) });
  const connector = createCentralConnector({ stateRoot, homeDir: base, plugsDirs: [plugs], plugNames: ['claude'], createMail, execute: async () => ({ stdout: '{}', exitCode: 0 }) });
  return { connector, asked, register: () => connector.service.handleDoorbell('register', { agentId: AGENT }) };
}

function postJson(port, urlPath, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* raw text */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(payload));
  });
}

const body = { event: 'UserPromptSubmit', runtime: 'claude', runtimeAgentHandle: AGENT, naturalTurnId: 'turn-1', localPrincipalDigest: DIGEST };

test('the Node answers the Memo hook of an agent on its Doorbell with what the receiver holds for it', async (t) => {
  const f = fixture(t); const mod = f.connector.descriptor.create(); await mod.start(); await f.register(); await new Promise((r) => setImmediate(r));
  t.after(() => mod.stop());
  const answer = await f.connector.service.handleMemoHook(body);
  assert.equal(answer.hookSpecificOutput.additionalContext, 'MEMO: hello');
  assert.deepEqual(f.asked[0], { hook_event_name: 'UserPromptSubmit', trustedBinding: { recipientId: AGENT, naturalTurnId: 'turn-1', boundary: 'UserPromptSubmit', nativeContext: { recipientId: AGENT, runtime: 'claude' } } });
});

test('a Memo hook that names the agent by its session is answered for the agent itself (the Claude hook on the PC sends the session id)', async (t) => {
  const f = fixture(t); const mod = f.connector.descriptor.create(); await mod.start(); await f.register(); await new Promise((r) => setImmediate(r));
  t.after(() => mod.stop());
  await f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: 's1' });
  assert.equal(f.asked[0].trustedBinding.recipientId, AGENT, 'the receiver is asked for the agent, not for its session');
  assert.equal(f.asked[0].trustedBinding.nativeContext.recipientId, AGENT);
});

test('a session named by two Doorbell entries (the agent and a listing keyed by the session id) is answered for the agent, not for the listing', async (t) => {
  const f = fixture(t); const mod = f.connector.descriptor.create(); await mod.start();
  t.after(() => mod.stop());
  // The PC Claude plug lists the session itself as an agent whose id is the session id, beside the agent it serves; the alias is registered first.
  await f.connector.service.handleDoorbell('register', { agentId: 's1' });
  await f.register(); await new Promise((r) => setImmediate(r));
  await f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: 's1' });
  assert.equal(f.asked[0].trustedBinding.recipientId, AGENT, 'the receiver is asked for the agent, not for the session-named listing');
  await f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: AGENT, naturalTurnId: 'turn-2' });
  assert.equal(f.asked[1].trustedBinding.recipientId, AGENT);
});

test('SC-002: wrong or missing digest, wrong runtime, or unregistered agent gets 403 and releases nothing; bad hook input gets 400', async (t) => {
  const f = fixture(t); const mod = f.connector.descriptor.create(); await mod.start(); await f.register(); await new Promise((r) => setImmediate(r));
  t.after(() => mod.stop());
  // Foreign caller refusals -> 403, before receiver runs.
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, localPrincipalDigest: OTHER_DIGEST }), (e) => e.status === 403);
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, localPrincipalDigest: undefined }), (e) => e.status === 403);
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, runtime: 'codex' }), (e) => e.status === 403);
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: '11111111-1111-4111-8111-111111111111' }), (e) => e.status === 403);
  // Invalid hook shape -> 400 (from carrier-memo-facade memoHookInput).
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, event: 'Stop' }), (e) => e.status === 400);
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, runtime: 'unknown' }), (e) => e.status === 400);
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: '' }), (e) => e.status === 400);
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, naturalTurnId: '' }), (e) => e.status === 400);
  assert.equal(f.asked.length, 0, 'no refusal ever reaches the receiver');
  // Valid caller still succeeds afterwards.
  const ok = await f.connector.service.handleMemoHook(body);
  assert.equal(ok.hookSpecificOutput.additionalContext, 'MEMO: hello');
  assert.equal(f.asked.length, 1);
});

test('the Memo hook returns 503 when Central credential is missing or the receiver has no naturalHook', async (t) => {
  const noCred = fixture(t, { withCredential: false }); const m1 = noCred.connector.descriptor.create(); await m1.start(); await noCred.register();
  t.after(() => m1.stop());
  await assert.rejects(() => noCred.connector.service.handleMemoHook(body), (e) => e.status === 503);

  const noHook = fixture(t, { withHook: false }); const m2 = noHook.connector.descriptor.create(); await m2.start(); await noHook.register(); await new Promise((r) => setImmediate(r));
  t.after(() => m2.stop());
  await assert.rejects(() => noHook.connector.service.handleMemoHook(body), (e) => e.status === 503);
});

test('POST /v1/memo/natural-hook on the loopback server needs the Node token and reaches the handler', async (t) => {
  const token = 't'.repeat(40); let got = null;
  const server = await startLoopbackServer({ token, getIdentity: () => ({}), getModules: () => [], getReadiness: () => ({ state: 'ready' }), handleMemoHook: async (b) => { got = b; return { ok: true }; } });
  t.after(() => server.close && server.close());
  assert.equal((await postJson(server.port, '/v1/memo/natural-hook', body)).status, 401);
  assert.equal((await postJson(server.port, '/v1/memo/natural-hook', body, { authorization: 'Bearer ' + 'x'.repeat(40) })).status, 401);
  const ok = await postJson(server.port, '/v1/memo/natural-hook', body, { authorization: 'Bearer ' + token });
  assert.equal(ok.status, 200); assert.deepEqual(got, body);
});

test('SC-001 + SC-002 end-to-end: real connector, real receiver (createNodeMail), and real loopback POST /v1/memo/natural-hook show a Memo once and refuse foreign callers', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-memo-e2e-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), cfg = path.join(base, 'cfg'), stateRoot = path.join(base, 'state'); fs.mkdirSync(plugs); fs.mkdirSync(stateRoot);
  fs.writeFileSync(path.join(plugs, 'claude-plug.cjs'), 'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:()=>["s1",' + JSON.stringify(AGENT) + '].map(agentId=>({agentId,sessionId:"s1",command:process.execPath}))}};');
  const credDir = path.join(cfg, 'nlc-central-v2', 'credentials'); fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'tok', localPrincipalDigest: DIGEST, sourceId: 's', transport: 'x' }));

  const filename = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + '_memo.json';
  const digest = 'c'.repeat(64);
  const marker = markerFor(AGENT, filename, digest);
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const row = { version: 1, eventId: 'ev-1', cursor: 'cur-1', recipientId: AGENT, filename, digest, mode: 'memo', expiresAt };
  let caughtUp = false;
  let streamOpened;
  const streamReady = new Promise((resolve) => { streamOpened = resolve; });

  const jsonResponse = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/runtime/agentmail/roster')) return jsonResponse({ recipients: [{ id: AGENT, agentHandle: AGENT, retired: false }] });
    if (pathname.endsWith('/runtime/agentmail/catchup')) {
      if (!caughtUp) { caughtUp = true; return jsonResponse({ events: [row], cursor: 'cur-1', hasMore: false }); }
      return jsonResponse({ events: [], cursor: 'cur-1', hasMore: false });
    }
    if (pathname.endsWith('/runtime/agentmail/content')) {
      return jsonResponse({ recipientId: AGENT, filename, digest, mode: 'memo', marker, expiresAt, senderId: 'sender-1', prompt: 'Quiet memo for turn 1\n' + marker });
    }
    if (pathname.endsWith('/runtime/agentmail/delivery-receipt')) return jsonResponse({ ok: true });
    if (pathname.endsWith('/runtime/agentmail/stream')) {
      streamOpened();
      return {
        ok: true,
        status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            await new Promise((resolve) => {
              if (init.signal?.aborted) return resolve();
              init.signal?.addEventListener('abort', resolve, { once: true });
            });
          },
        },
      };
    }
    throw new Error('Unexpected fetch URL: ' + url);
  };

  const connector = createCentralConnector({ stateRoot, homeDir: base, plugsDirs: [plugs], plugNames: ['claude'], fetchImpl, execute: async () => ({ stdout: '{}', exitCode: 0 }) });
  const mod = connector.descriptor.create();
  t.after(() => mod.stop());
  await mod.start();
  await connector.service.handleDoorbell('register', { agentId: AGENT });

  const token = 't'.repeat(40);
  const server = await startLoopbackServer({ token, getIdentity: () => ({}), getModules: () => [], getReadiness: () => ({ state: 'ready' }), handleMemoHook: connector.service.handleMemoHook });
  t.after(() => server.close && server.close());

  // Wait until the real receiver has completed catch-up, opened its endless stream, and staged the Memo into memo.json.
  await streamReady;
  const memoFile = path.join(stateRoot, 'mail', 'memo.json');
  for (let i = 0; i < 100; i += 1) {
    try {
      const m = JSON.parse(fs.readFileSync(memoFile, 'utf8'));
      if (m && m.memos && Object.keys(m.memos).length > 0) break;
    } catch { /* staging in progress */ }
    await new Promise((r) => setTimeout(r, 20));
  }

  const auth = { authorization: 'Bearer ' + token };
  // Foreign callers get 403 and must NOT release or consume the staged Memo.
  for (const badReq of [
    { ...body, localPrincipalDigest: OTHER_DIGEST },
    { ...body, localPrincipalDigest: undefined },
    { ...body, runtime: 'codex' },
    { ...body, runtimeAgentHandle: '11111111-1111-4111-8111-111111111111' },
  ]) {
    const res = await postJson(server.port, '/v1/memo/natural-hook', badReq, auth);
    assert.equal(res.status, 403, 'foreign caller refused: ' + JSON.stringify(badReq));
  }

  // Turn 1: legitimate caller gets the staged Memo once.
  const turn1 = await postJson(server.port, '/v1/memo/natural-hook', body, auth);
  assert.equal(turn1.status, 200, turn1.text);
  assert.match(turn1.json.hookSpecificOutput.additionalContext, /Quiet memo for turn 1/);
  assert.equal(turn1.json.releasedMemos.length, 1);

  // Turn 2: Memo is not shown a second time.
  const turn2 = await postJson(server.port, '/v1/memo/natural-hook', { ...body, naturalTurnId: 'turn-2' }, auth);
  assert.equal(turn2.status, 200, turn2.text);
  assert.equal(turn2.json.hookSpecificOutput.additionalContext, '');
  assert.deepEqual(turn2.json.releasedMemos, []);
});

test('mail.cjs advertises memo capability only for runtimes accepted by carrier-memo-facade memoHookInput', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-mail-cap-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const doorbell = {
    list: () => [
      { agentId: 'a-claude', plug: 'claude', sessionId: 's-claude' },
      { agentId: 'a-codex', plug: 'codex', sessionId: 'a-codex' },
      { agentId: 'a-agy', plug: 'antigravity', sessionId: 'a-agy' },
    ],
  };
  let captured;
  createNodeMail({ stateRoot: root, credential: {}, doorbell, portBus: { subscribe: () => () => {} }, install: (opts) => { captured = opts; return { installation: {}, async stop() {} }; } });
  const byId = new Map(captured.directory().map((entry) => [entry.agentId, entry.mailCapabilities]));
  assert.deepEqual(byId.get('a-claude'), ['agentmail', 'memo']);
  assert.deepEqual(byId.get('s-claude'), ['agentmail', 'memo']);
  assert.deepEqual(byId.get('a-codex'), ['agentmail', 'memo']);
  assert.deepEqual(byId.get('a-agy'), ['agentmail']);
});

test('SC-003: lib/nlc-node/central.cjs compares through carrier-memo-facade equal and defines no second constant-time compare', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'nlc-node', 'central.cjs'), 'utf8');
  assert.match(source, /require\(\s*['"]\.\.\/carrier-memo-facade\.cjs['"]\s*\)/, 'imports carrier-memo-facade.cjs');
  assert.match(source, /\bmemoHookInput\b/, 'uses memoHookInput from carrier-memo-facade.cjs');
  assert.match(source, /\bequal\b/, 'uses equal from carrier-memo-facade.cjs');
  assert.doesNotMatch(source, /\bsameText\b/, 'no duplicate sameText helper');
  assert.doesNotMatch(source, /\btimingSafeEqual\b/, 'no second timingSafeEqual compare in central.cjs');
});

test('a helper (subagent) Memo hook call, which shares the parent session id, is not asked for, shows nothing and does not consume the main agent Memo', async (t) => {
  const f = fixture(t); const mod = f.connector.descriptor.create(); await mod.start(); t.after(() => mod.stop()); await f.register(); await new Promise((r) => setImmediate(r));
  for (const field of ['agent_id', 'agentId']) {
    const answer = await f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: 's1', [field]: 'helper-1', naturalTurnId: 'helper-turn' });
    assert.equal(answer.hookSpecificOutput.additionalContext, '', field + ': nothing shown to the helper');
    assert.deepEqual(answer.releasedMemos, []);
  }
  assert.equal(f.asked.length, 0, 'the receiver was never asked, so nothing is consumed');
  const main = await f.connector.service.handleMemoHook({ ...body, runtimeAgentHandle: 's1' });
  assert.equal(main.hookSpecificOutput.additionalContext, 'MEMO: hello', 'the main agent still gets its Memo');
  assert.equal(f.asked.length, 1);
  await assert.rejects(() => f.connector.service.handleMemoHook({ ...body, event: 'Stop', agent_id: 'helper-1' }), (e) => e.status === 400);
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
