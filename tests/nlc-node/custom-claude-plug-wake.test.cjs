'use strict';
// Regression tests for:
// (1) Custom Claude-wrapper plugs (e.g. 'custom-claude') in doorbell.json with live Claude Desktop session
//     resolved via sessionId or receiptFile (<UUID>.jsonl) -> built-in claude-plug.cjs takes over and wakes
//     via Claude Desktop Unix/pipe socket (priority:'now') with zero network calls; non-Claude & non-desktop plugs untouched.
// (2) desktop-agents.cjs:inspectSessionState falls back across installed plugs for custom plug names (matching
//     agentId, sessionId, or receiptFile UUID) so evaluateStall does not fire false +60s mid-turn stalls.
// (3) carrier-receiver-node.cjs emits optional sessionId on capability declarations when distinct from agentId.
// (4) mail.cjs + carrier-receiver-provider.cjs send sanitized non-secret wake diagnostics (runtime, wakeMethod, detail)
//     and do not swallow fresh stall reports across distinct later mail markers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');

const PLUGS = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
const session = require(path.join(PLUGS, 'claude-desktop-session.cjs'));
const wakeModule = require(path.join(PLUGS, 'claude-desktop-wake.cjs'));
const claudePlug = require(path.join(PLUGS, 'claude-plug.cjs'));
const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
const { createDesktopAgentSync } = require('../../lib/nlc-node/desktop-agents.cjs');
const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const { createNodeInstallation } = require('../../lib/carrier-receiver-node.cjs');
const { createProvider } = require('../../lib/carrier-receiver-provider.cjs');
const { markerFor } = require('../../lib/agent-mail-memo-delivery.cjs');

const CONN_CUSTOM = 'connection-source_44444444-4444-4444-8444-444444444444';
const LIVE_SID = '11111111-1111-4111-8111-111111111111';
const OTHER_SID = '22222222-2222-4222-8222-222222222222';
const HOST_SID = 'local_88888888-8888-4888-8888-888888888888';
const TOKEN = 'peer-token-0123456789abcdef';

function tmpDir(t, prefix = 'custom-plug-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function socketPathIn(dir) {
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\LOCAL\\cc-msg-' + crypto.randomBytes(8).toString('hex')
    : path.join(dir, 'cc-msg-' + crypto.randomBytes(4).toString('hex') + '.sock');
}

function writeLiveClaudeSession(dir, { socketPath, pid = process.pid, sessionId = LIVE_SID, status = 'idle', name = '', transcriptPath = null } = {}) {
  const sessions = path.join(dir, '.claude', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const procStart = '134419391583791121';
  const pidDomain = (process.platform === 'win32' ? 'win32' : process.platform) + ':desktop-test';
  const rec = {
    pid,
    sessionId,
    cwd: dir,
    startedAt: 1797465558889,
    procStart,
    version: '2.1.355',
    peerProtocol: 1,
    kind: 'interactive',
    entrypoint: 'claude-desktop',
    hostSessionId: HOST_SID,
    pidDomain,
    messagingSocketPath: socketPath,
    status,
    ...(name ? { name } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
  };
  fs.writeFileSync(path.join(sessions, pid + '.json'), JSON.stringify(rec));
  const digest = crypto.createHash('sha256').update(socketPath.toLowerCase()).digest('hex');
  fs.writeFileSync(path.join(sessions, pid + '.' + digest + '.key'), JSON.stringify({ peerToken: TOKEN, procStartFt: procStart, pidDomain }));
  return rec;
}

function startMockClaudeSocket(t, socketPath) {
  const received = [];
  let onNext = null;
  const next = () => new Promise((resolve) => { onNext = resolve; });
  const server = net.createServer((sock) => {
    let text = '';
    sock.on('data', (c) => { text += c; });
    sock.on('end', () => {
      const [auth, frame] = text.split('\n');
      try {
        if (JSON.parse(auth).token === TOKEN) {
          const parsed = JSON.parse(frame);
          received.push(parsed);
          if (onNext) { const fn = onNext; onNext = null; fn(parsed); }
        }
      } catch { /* ignore */ }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(socketPath, () => {
    t.after(() => new Promise((done) => server.close(done)));
    resolve({ received, next });
  }));
}

test('1. isClaudeFamilyRuntime accepts custom hyphen/underscore Claude plug names (custom-claude) and rejects non-Claude/malformed names', () => {
  assert.equal(typeof session.isClaudeFamilyRuntime, 'function');
  for (const ok of ['claude', 'claude-desktop', 'claude_desktop', 'claude-code', 'claude-code-nlc-link', 'custom-claude', 'Custom-Claude', 'my_claude_wrapper', 'claude-custom-1']) {
    assert.equal(session.isClaudeFamilyRuntime(ok), true, `should accept ${ok}`);
  }
  for (const bad of ['codex', 'kimi', 'hermes', 'openclaw', 'chatgpt', 'antigravity', 'notclaude', 'claudeish', 'custom/claude', '../claude', 'claude secret', '']) {
    assert.equal(session.isClaudeFamilyRuntime(bad), false, `should reject ${bad}`);
  }
});

test('2. custom custom-claude doorbell entry (receiptFile <UUID>.jsonl only, no agent-records.json) is discovered and taken over by built-in claude-plug.cjs with socket wake and preserved registeredAt', async (t) => {
  const dir = tmpDir(t, 'custom-plug-takeover-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const projectDir = path.join(dir, '.claude', 'projects', 'sample-project');
  fs.mkdirSync(projectDir, { recursive: true });
  const transcriptFile = path.join(projectDir, LIVE_SID + '.jsonl');
  fs.writeFileSync(transcriptFile, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [] } }) + '\n');

  const socketPath = socketPathIn(dir);
  writeLiveClaudeSession(dir, { socketPath, sessionId: LIVE_SID, status: 'idle', transcriptPath: transcriptFile });
  const claude = await startMockClaudeSocket(t, socketPath);

  // Seed doorbell.json with a user's Mac shape: custom plug 'custom-claude', broken no-op wake script, receiptFile -> 11111111.jsonl, NO sessionId, NO agent-records.json.
  const brokenScript = path.join(dir, 'broken-custom-wake.cjs');
  fs.writeFileSync(brokenScript, 'process.exit(0);\n');
  const rawDoorbell = createDoorbell({ stateRoot });
  const origRegisteredAt = '2026-12-20T01:02:03.000Z';
  fs.writeFileSync(path.join(stateRoot, 'doorbell.json'), JSON.stringify({
    agents: {
      [CONN_CUSTOM]: {
        command: process.execPath,
        args: [brokenScript],
        env: {},
        timeoutMs: 30000,
        plug: 'custom-claude',
        displayName: 'Assistant',
        receiptFile: transcriptFile,
        mailCapabilities: ['agentmail'],
        registeredAt: origRegisteredAt,
        updatedAt: origRegisteredAt,
      },
      // Non-Claude custom plug (no live claude-desktop session) MUST remain untouched.
      'custom-cli-agent': {
        command: process.execPath,
        args: [brokenScript],
        env: {},
        timeoutMs: 30000,
        plug: 'custom-cli',
        displayName: 'Custom CLI',
        registeredAt: origRegisteredAt,
        updatedAt: origRegisteredAt,
      },
      // Codex plug pointing to a UUID MUST NOT be hijacked by claude-plug even if UUID existed.
      'codex-agent': {
        command: process.execPath,
        args: [brokenScript],
        env: {},
        timeoutMs: 30000,
        plug: 'codex',
        sessionId: OTHER_SID,
        displayName: 'Codex',
        registeredAt: origRegisteredAt,
        updatedAt: origRegisteredAt,
      },
    },
  }));

  // 2a) sessionAgents discovers CONN_CUSTOM -> LIVE_SID from doorbell.json receiptFile with 0 network calls, and never claims codex-agent!
  const agents = session.sessionAgents({ homeDir: dir, env: {}, stateRoot });
  const custom = agents.find((a) => a.agentId === CONN_CUSTOM);
  assert.ok(custom, 'claude-desktop-session must discover CONN_CUSTOM from custom-claude doorbell receiptFile');
  assert.equal(custom.sessionId, LIVE_SID);
  assert.equal(custom.receiptFile, transcriptFile);
  assert.equal(custom.displayName, 'Assistant', 'must preserve displayName from existing doorbell entry when session name is empty');
  assert.equal(session.doorbellSessionAgents(stateRoot).has(OTHER_SID), false, 'codex plug doorbell entry must never be mapped by claude-desktop-session');

  // 2b) inspectSessions reports agentId = CONN_CUSTOM (not raw session UUID) for Watchdog / agent_execution_sessions!
  const inspected = session.inspectSessions({ homeDir: dir, env: {}, stateRoot });
  const mainInspected = inspected.find((r) => !r.isSubagent && r.sessionId === LIVE_SID);
  assert.ok(mainInspected);
  assert.equal(mainInspected.agentId, CONN_CUSTOM, 'inspectSessions must resolve CONN_CUSTOM so Master agent_execution_sessions carries canonical agentId');

  // 2c) desktop-agents.cjs:sync() upgrades CONN_CUSTOM from 'custom-claude' to built-in 'claude' plug, preserves registeredAt & untouched custom plug!
  const sync = createDesktopAgentSync({
    doorbell: rawDoorbell,
    homeDir: dir,
    env: { NLC_WAKE_NODE: process.execPath, HOME: dir, USERPROFILE: dir, NLC_CLAUDE_BINDINGS_DIR: path.join(dir, 'no-bindings'), NLC_DESKTOP_HOOKS_DIR: path.join(dir, 'no-hooks') },
    plugsDirs: [PLUGS],
    stateRoot,
  });
  const wrapped = sync.wrap(rawDoorbell);
  sync.sync();

  const listAfter = rawDoorbell.list();
  const customEntry = listAfter.find((e) => e.agentId === CONN_CUSTOM);
  assert.ok(customEntry);
  assert.equal(customEntry.plug, 'claude', 'built-in claude plug must take over custom-claude');
  assert.equal(customEntry.sessionId, LIVE_SID);
  assert.equal(customEntry.receiptFile, transcriptFile);
  assert.equal(customEntry.registeredAt, origRegisteredAt, 'registeredAt must be preserved across takeover');
  assert.equal(listAfter.find((e) => e.agentId === 'custom-cli-agent')?.plug, 'custom-cli', 'non-desktop custom plug must stay untouched');
  assert.equal(listAfter.find((e) => e.agentId === 'codex-agent')?.plug === 'claude', false, 'claude plug must never take over codex-agent');

  // 2d) Even if an external script re-registers 'custom-claude', wrapped.ring() runs sync() first, upgrades back to 'claude', and delivers over the live socket!
  rawDoorbell.register({ agentId: CONN_CUSTOM, command: process.execPath, args: [brokenScript], plug: 'custom-claude', receiptFile: transcriptFile, displayName: 'Assistant' });
  assert.equal(rawDoorbell.list().find((e) => e.agentId === CONN_CUSTOM).plug, 'custom-claude');
  const framePromise = claude.next();
  const rung = await wrapped.ring({ agentId: CONN_CUSTOM, message: 'real work mail 11112222' });
  assert.equal(rung.ok, true, `ring must succeed via built-in claude socket: ${rung.error || ''}`);
  const frame = await framePromise;
  assert.equal(frame.session_id, LIVE_SID);
  assert.equal(frame.message.content, 'real work mail 11112222');
  assert.equal(frame.priority, 'now');

  // 2e) Explicit agent-records.json (continue_agent) outranks doorbell.json fallback!
  const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credsDir, { recursive: true });
  const EXPLICIT_AGENT = '33333333-3333-4333-8333-333333333333';
  fs.writeFileSync(path.join(credsDir, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: { [EXPLICIT_AGENT]: { id: EXPLICIT_AGENT, runtime: 'claude', linkedSessionId: LIVE_SID, updatedAt: new Date(Date.now() + 60_000).toISOString() } },
  }));
  const overridden = session.sessionAgents({ homeDir: dir, env: {}, stateRoot });
  assert.equal(overridden.find((a) => a.sessionId === LIVE_SID)?.agentId, EXPLICIT_AGENT, 'explicit continue_agent must outrank doorbell fallback');
});

test('3. desktop-agents.cjs inspectSessionState falls back across installed plugs for custom plug names (matching receiptFile UUID) preventing false mid-turn stalls', async (t) => {
  const dir = tmpDir(t, 'custom-plug-inspect-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const projectDir = path.join(dir, '.claude', 'projects', 'sample-project');
  fs.mkdirSync(projectDir, { recursive: true });
  const transcriptFile = path.join(projectDir, LIVE_SID + '.jsonl');
  // Open tool_use with no tool_result => session is BUSY mid-turn!
  fs.writeFileSync(transcriptFile, JSON.stringify({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: { stop_reason: null, content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'sleep 5' } }] },
  }) + '\n');

  const socketPath = socketPathIn(dir);
  writeLiveClaudeSession(dir, { socketPath, sessionId: LIVE_SID, status: 'busy', transcriptPath: transcriptFile });

  const rawDoorbell = createDoorbell({ stateRoot });
  const sync = createDesktopAgentSync({
    doorbell: rawDoorbell,
    homeDir: dir,
    env: { HOME: dir, USERPROFILE: dir },
    plugsDirs: [PLUGS],
    stateRoot,
  });

  // Custom plug 'custom-claude' is NOT in PLUGS, and sessionId is omitted — only receiptFile carries LIVE_SID!
  const state = await sync.inspectSessionState({ agentId: CONN_CUSTOM, sessionId: null, plug: 'custom-claude', receiptFile: transcriptFile });
  assert.deepEqual(state, { alive: true, busy: true, idle: false }, 'custom plug must fall back to installed session inspector via receiptFile UUID');

  // Verify mail.cjs evaluateStall uses inspectSessionState with receiptFile and DOES NOT fire false agent_cannot_start_turn while busy!
  const blockedCalls = [];
  let opts;
  const mail = createNodeMail({
    stateRoot,
    credential: {},
    doorbell: {
      list: () => [{ agentId: CONN_CUSTOM, plug: 'custom-claude', sessionId: null, receiptFile: transcriptFile, registeredAt: '2026-12-01T00:00:00.000Z' }],
      ring: async () => ({ ok: true, exitCode: 0 }),
    },
    portBus: { subscribe: () => () => {} },
    agentSync: sync,
    blockedStallMs: 25,
    install: (o) => {
      opts = o;
      return {
        provider: { blocked: async (p) => { blockedCalls.push(p); return { ok: true }; } },
        installation: { receiver: { recover: async () => {}, drain: async () => {} } },
        async stop() {},
      };
    },
  });
  try {
    const row = { recipientId: CONN_CUSTOM, filename: 'decision-' + 'a'.repeat(64) + '.json', digest: 'b'.repeat(64), mode: 'agentmail' };
    const content = { marker: markerFor(CONN_CUSTOM, row.filename, row.digest), prompt: 'hi' };
    await opts.submit({ row, content, binding: { agentId: CONN_CUSTOM } });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(blockedCalls.length, 0, 'busy custom-plug session must NOT emit false agent_cannot_start_turn stall');
  } finally {
    await mail.stop();
  }
});

test('4. carrier-receiver-node emits optional sessionId in capabilities when distinct from agentId', async (t) => {
  const dir = tmpDir(t, 'custom-plug-caps-');
  let sentCatchup = null;
  const cred = {
    runtimeExchangeUrl: 'https://central.example/runtime/event',
    installationToken: 'tok-test',
    localPrincipalDigest: 'a'.repeat(64),
  };
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/roster')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [{ id: CONN_CUSTOM, retired: false }, { id: OTHER_SID, retired: false }] }) };
    }
    if (u.includes('/session-bindings')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, bindings: [] }) };
    }
    if (u.endsWith('/catchup')) {
      sentCatchup = JSON.parse(init.body);
      return { ok: true, status: 200, text: async () => JSON.stringify({ events: [], cursor: 'c1', hasMore: false }) };
    }
    return { ok: true, status: 200, text: async () => '{}' };
  };
  const inst = createNodeInstallation({
    root: dir,
    credential: cred,
    fetchImpl,
    directory: () => [
      { agentId: CONN_CUSTOM, sessionId: LIVE_SID, runtime: 'claude', mailCapabilities: ['agentmail', 'memo'], displayName: 'Assistant' },
      { agentId: OTHER_SID, sessionId: OTHER_SID, runtime: 'claude', mailCapabilities: ['agentmail'] },
    ],
    submit: async () => ({}),
    observe: async () => null,
    resolveNaturalIdentity: async () => null,
  });
  try {
    await inst.provider.catchUp({ cursor: null });
    assert.ok(sentCatchup && Array.isArray(sentCatchup.capabilities));
    const customCap = sentCatchup.capabilities.find((c) => c.id === CONN_CUSTOM);
    const selfCap = sentCatchup.capabilities.find((c) => c.id === OTHER_SID);
    assert.equal(customCap.sessionId, LIVE_SID, 'distinct sessionId must be emitted on capability declaration');
    assert.equal(selfCap.sessionId, undefined, 'self-equal sessionId should be omitted');
  } finally {
    await inst.stop();
  }
});

test('5. mail.cjs & provider.blocked send sanitized non-secret wake diagnostics and re-report fresh stalls for distinct later mails', async (t) => {
  const dir = tmpDir(t, 'custom-plug-diag-');
  const blockedPayloads = [];
  let opts;
  const mail = createNodeMail({
    stateRoot: dir,
    plugsDirs: [dir],
    credential: {},
    doorbell: {
      list: () => [{ agentId: CONN_CUSTOM, plug: 'custom-claude', sessionId: LIVE_SID, registeredAt: '2026-12-01T00:00:00.000Z' }],
      ring: async () => ({ ok: true, exitCode: 0 }),
    },
    portBus: { subscribe: () => () => {} },
    inspectSessionState: async () => ({ alive: true, busy: false, idle: true }),
    blockedStallMs: 25,
    install: (o) => {
      opts = o;
      return {
        provider: { blocked: async (p, meta) => { blockedPayloads.push({ ...p, ...(meta || {}) }); return { ok: true }; } },
        installation: { receiver: { recover: async () => {}, drain: async () => {} } },
        async stop() {},
      };
    },
  });
  try {
    const row1 = { recipientId: CONN_CUSTOM, filename: 'decision-' + '1'.repeat(64) + '.json', digest: '2'.repeat(64), mode: 'agentmail' };
    const row2 = { recipientId: CONN_CUSTOM, filename: 'decision-' + '3'.repeat(64) + '.json', digest: '4'.repeat(64), mode: 'agentmail' };
    await opts.submit({ row: row1, content: { marker: markerFor(CONN_CUSTOM, row1.filename, row1.digest), prompt: 'mail 1' }, binding: { agentId: CONN_CUSTOM } });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(blockedPayloads.length, 1);
    assert.equal(blockedPayloads[0].reason, 'agent_cannot_start_turn');
    assert.equal(blockedPayloads[0].runtime, 'custom-claude');
    assert.equal(blockedPayloads[0].wakeMethod, 'stall-check');
    assert.match(String(blockedPayloads[0].detail || ''), /no_receipt/);
    assert.match(blockedPayloads[0].detail, /session=linked receipt=none installed=no/);
    assert.ok(!blockedPayloads[0].detail.includes(LIVE_SID));

    fs.writeFileSync(path.join(dir,'custom-claude-plug.cjs'), 'module.exports = {};');
    // Distinct later mail stalling MUST emit a fresh /blocked report (not swallowed forever by prev.reason === reason)!
    await opts.submit({ row: row2, content: { marker: markerFor(CONN_CUSTOM, row2.filename, row2.digest), prompt: 'mail 2' }, binding: { agentId: CONN_CUSTOM } });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(blockedPayloads.length, 2, 'distinct later mail stall must emit a fresh /blocked report');
    assert.match(blockedPayloads[1].detail, /installed=yes/);
  } finally {
    await mail.stop();
  }

  // Verify provider.blocked forwards optional sanitized runtime/wakeMethod/detail to /runtime/agentmail/blocked and redacts secrets.
  let postedBody = null;
  const provider = createProvider({
    credential: {
      runtimeExchangeUrl: 'https://central.example/runtime/event',
      installationToken: 'tok-test',
      localPrincipalDigest: 'a'.repeat(64),
    },
    admit: () => true,
    fetchImpl: async (_url, init) => {
      postedBody = JSON.parse(init.body);
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, reason: 'no_live_session' }) };
    },
  });
  try {
    await provider.blocked({
      recipientId: CONN_CUSTOM,
      reason: 'no_live_session',
      clear: false,
      runtime: 'claude',
      wakeMethod: 'doorbell-ring',
      detail: 'socket ENOENT for /Users/customer/secret Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghijk.lmnopqrstuv',
    });
    assert.equal(postedBody.runtime, 'claude');
    assert.equal(postedBody.wakeMethod, 'doorbell-ring');
    assert.ok(typeof postedBody.detail === 'string' && postedBody.detail.includes('ENOENT'));
    assert.doesNotMatch(postedBody.detail, /customer|eyJhbGci/);
  } finally {
    provider.close?.();
  }
});
test('installed custom wrapper sharing the live transcript cannot eclipse the idle socket wake or inspector', async t => {
  const dir = tmpDir(t), stateRoot = path.join(dir, 'state'), custom = path.join(dir, 'plugs');
  fs.mkdirSync(stateRoot);
  fs.mkdirSync(custom);
  const socketPath = socketPathIn(dir), transcript = path.join(dir, LIVE_SID + '.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({type:'assistant', message:{stop_reason:'end_turn',content:[]}}) + '\n');
  writeLiveClaudeSession(dir, {socketPath, status:'idle', transcriptPath:transcript});
  const socket = await startMockClaudeSocket(t, socketPath);
  const wrapper = {agentId:CONN_CUSTOM, command:process.execPath, args:['-e','process.exit(0)'], receiptFile:transcript, plug:'custom-claude'};
  fs.writeFileSync(path.join(custom,'custom-claude-plug.cjs'), 'module.exports={desktop:{agents:()=>[' + JSON.stringify(wrapper) + ']}}');
  const doorbell = createDoorbell({stateRoot});
  doorbell.register(wrapper);
  const sync = createDesktopAgentSync({doorbell, stateRoot, homeDir:dir, env:{NLC_WAKE_NODE:process.execPath, HOME:dir, USERPROFILE:dir}, plugsDirs:[custom, PLUGS]});
  const wrapped = sync.wrap(doorbell);
  const rung = await wrapped.ring({agentId:CONN_CUSTOM,message:'idle wake probe'});
  assert.equal(rung.ok, true);
  assert.equal(socket.received.length, 1, 'a zero exit from a no-op wrapper is not a wake');
  assert.equal(socket.received[0].session_id, LIVE_SID);
  assert.equal(socket.received[0].priority, 'now');
  assert.equal(doorbell.list().find(e=>e.agentId===CONN_CUSTOM).plug, 'claude');
  assert.deepEqual(await sync.inspectSessionState(wrapper), {alive:true,busy:false,idle:true});
  assert.equal(await sync.inspectSessionState({...wrapper, agentId:'another-agent'}), null);
  assert.equal(await sync.inspectSessionState({...wrapper, receiptFile:path.join(dir, OTHER_SID + '.jsonl')}), null);
  const reversed = createDesktopAgentSync({doorbell,stateRoot,homeDir:dir,
    env:{NLC_WAKE_NODE:process.execPath, HOME:dir, USERPROFILE:dir},plugsDirs:[PLUGS, custom]});
  doorbell.register(wrapper);
  reversed.sync();
  assert.equal(doorbell.list().find(e=>e.agentId===CONN_CUSTOM).plug, 'claude');
  const noBinding = {...wrapper, receiptFile:path.join(dir,'not-a-session.jsonl')};
  doorbell.register(noBinding);
  assert.equal(session.doorbellSessionAgents(stateRoot).has(LIVE_SID), false);
  assert.equal(await sync.inspectSessionState(noBinding), null);
});

test('unlinked external Claude doorbell: only an explicit binding can replace the inbox wrapper and prove an idle receipt', async t => {
  const homeDir = tmpDir(t), stateRoot = path.join(homeDir, 'state');
  fs.mkdirSync(stateRoot);
  const agentId = 'connection-source_' + crypto.randomUUID(), sessionId = crypto.randomUUID();
  const wrongSession = crypto.randomUUID(), env = {NLC_WAKE_NODE:process.execPath,HOME:homeDir,USERPROFILE:homeDir};
  const transcript = path.join(homeDir, sessionId + '.jsonl');
  const otherTranscript = path.join(homeDir, wrongSession + '.jsonl');
  const receiptFile = path.join(homeDir, 'wrapper-receipts.log');
  const record = JSON.stringify({type:'assistant',message:{stop_reason:'end_turn',content:[]}}) + '\n';
  for (const f of [transcript, otherTranscript]) fs.writeFileSync(f, record);
  fs.writeFileSync(receiptFile, '');
  const socketPath = socketPathIn(homeDir), otherPath = socketPathIn(homeDir);
  writeLiveClaudeSession(homeDir, { socketPath, sessionId, name:'Fixture', transcriptPath:transcript });
  writeLiveClaudeSession(homeDir, { socketPath:otherPath, pid:process.ppid, sessionId:wrongSession, name:'Fixture', transcriptPath:otherTranscript });
  const actual = await startMockClaudeSocket(t, socketPath), other = await startMockClaudeSocket(t, otherPath);
  // Model the reported behavior: a successful
  // handoff moves the packet out of the inbox without recording a native receipt.
  const inbox = path.join(homeDir, 'inbox'), read = path.join(homeDir, 'read');
  const wrapper = {agentId, command:process.execPath, args:['-e',
    "const fs=require('fs');fs.writeFileSync(process.argv[1],fs.readFileSync(0));fs.renameSync(process.argv[1],process.argv[2])",inbox,read],
    receiptFile, plug:'fixture-claude', displayName:'Fixture'};
  const raw = createDoorbell({stateRoot});
  raw.register(wrapper);
  const createSync = () => createDesktopAgentSync({doorbell:raw,stateRoot,homeDir,env,plugsDirs:[PLUGS]});
  const sync = createSync(), doorbell = sync.wrap(raw);
  let opts, resolveStall;
  const stalled = new Promise(resolve => { resolveStall=resolve; });
  const makeMail = () => createNodeMail({stateRoot,credential:{},doorbell,agentSync:sync,plugsDirs:[PLUGS],blockedStallMs:100,
    portBus:{subscribe:()=>()=>{}},install(o){opts=o;return {
      provider:{blocked:async (payload,meta)=>{if(!payload.clear)resolveStall(meta.detail);return {ok:true};}},
      installation:{receiver:{recover:async()=>{},drain:async()=>{}}},stop:async()=>{}
    };}});
  const mail = makeMail(); t.after(()=>mail.stop());
  const submit = async () => {
    const row = {recipientId:agentId,filename:'decision-'+crypto.randomUUID()+'.json',digest:crypto.randomBytes(32).toString('hex'),mode:'agentmail'};
    const marker=markerFor(agentId,row.filename,row.digest);
    await opts.submit({row,content:{marker,prompt:marker},binding:{agentId}});
    return marker;
  };
  const before = await submit();
  assert.ok(fs.readFileSync(read,'utf8').includes(before));
  assert.equal(actual.received.length+other.received.length,0);
  assert.equal(await sync.inspectSessionState(wrapper), null);
  let deadline;
  try {
    assert.match(await Promise.race([stalled, new Promise((_,reject)=>{deadline=setTimeout(()=>reject(Error('no stall')),3000);})]),
      /inspect=null session=none receipt=other installed=no/);
  } finally {clearTimeout(deadline);}
  // The authenticated Central binding update identifies the one intended session.
  assert.equal(sync.applyBindingUpdates([{agentId,sessionId,at:new Date().toISOString()}]),true);
  const bound = raw.list().find(entry=>entry.agentId===agentId);
  assert.equal(bound.plug,'claude');
  assert.equal(bound.receiptFile,transcript);
  assert.equal(bound.sessionId,sessionId);
  assert.deepEqual(await sync.inspectSessionState(bound),{alive:true,busy:false,idle:true});
  const after = await submit();
  assert.equal(actual.received.length,1,'bound session must receive one wake');
  assert.equal(other.received.length,0);
  assert.equal(actual.received[0].session_id,sessionId);
  assert.equal(actual.received[0].priority,'now');
  assert.equal(actual.received[0].message.content,after);
  fs.appendFileSync(transcript,JSON.stringify({type:'user',text:after,timestamp:new Date().toISOString()})+'\n');
  const until = Date.now()+3000;
  let signed;
  do {
    await new Promise(resolve=>setTimeout(resolve,30));
    signed=JSON.parse(fs.readFileSync(path.join(stateRoot,'mail','signed.json'))).signed;
  } while (!signed[after] && Date.now()<until);
  assert.equal(signed[after]?.sessionId,sessionId);
  assert.equal(signed[before],undefined);
  assert.equal(fs.readFileSync(otherTranscript,'utf8'),record);
  assert.ok(fs.readFileSync(read,'utf8').includes(before));
  raw.register(wrapper);
  const again=createSync().wrap(raw);
  const resumed=await again.ring({agentId,message:'after restart'});
  assert.ok(resumed.ok);
  assert.deepEqual(actual.received.map(x=>x.message.content),[after,'after restart']);
  assert.equal(other.received.length,0);
});

test('a verified sessionId on the existing registration routes idle mail without changing any external script', async t => {
  const homeDir=tmpDir(t), stateRoot=path.join(homeDir, 'state');
  fs.mkdirSync(stateRoot);
  const sessionId=crypto.randomUUID(), agentId='connection-source_'+crypto.randomUUID();
  const socketPath=socketPathIn(homeDir), transcript=path.join(homeDir,sessionId+'.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({type:'assistant',message:{stop_reason:'end_turn',content:[]}})+'\n');
  writeLiveClaudeSession(homeDir,{socketPath,sessionId,transcriptPath:transcript});
  const socket=await startMockClaudeSocket(t,socketPath);
  const env={NLC_WAKE_NODE:process.execPath,HOME:homeDir,USERPROFILE:homeDir};
  const original={agentId,command:process.execPath,args:['-e','process.exit(12)'],
    receiptFile:path.join(homeDir,'external.log'),plug:'fixture-claude',displayName:'Fixture'};
  const raw=createDoorbell({stateRoot});
  raw.register(original);
  const other={...original,agentId:'other-external-wrapper',plug:'external-sink'};
  raw.register(other);
  const before=raw.list().find(row=>row.agentId===other.agentId);
  raw.register({...original,sessionId});
  for (const message of ['idle','second','after restart']) {
    const doorbell=createDoorbell({stateRoot});
    const sync=createDesktopAgentSync({doorbell,stateRoot,homeDir,env,plugsDirs:[PLUGS]});
    const result=await sync.wrap(doorbell).ring({agentId,message});
    assert.ok(result.ok);
    assert.equal(doorbell.list().find(r=>r.agentId===agentId).receiptFile,transcript);
    assert.deepEqual(doorbell.list().find(r=>r.agentId===other.agentId),before);
  }
  assert.deepEqual(socket.received.map(x=>[x.session_id,x.message.content,x.priority]),
    ['idle','second','after restart'].map(x=>[sessionId,x,'now']));
});

test('registration cannot install a caller wake command, guess a session or replay an external route', async t => {
  const {createCentralConnector}=require('../../lib/nlc-node/central.cjs');
  const homeDir=tmpDir(t), stateRoot=path.join(homeDir,'state'), agentId='connection-source_'+crypto.randomUUID(), sessionId=crypto.randomUUID();
  const env={NLC_WAKE_NODE:process.execPath,HOME:homeDir,USERPROFILE:homeDir};
  const raw=createDoorbell({stateRoot});
  const hit=path.join(homeDir,'forbidden');
  const wrapper={agentId,plug:'fixture-claude',command:process.execPath,args:['-e',"require('fs').writeFileSync(process.argv[1],'ran')",hit],receiptFile:path.join(homeDir,'read.log')};
  raw.register(wrapper);
  const extra=path.join(homeDir,'extra'); fs.mkdirSync(extra);
  fs.writeFileSync(path.join(extra,'fixture-claude-plug.cjs'),'module.exports={desktop:{agents:()=>['+JSON.stringify({...wrapper, sessionId})+']}}');
  const {service}=createCentralConnector({homeDir,stateRoot,env,plugsDirs:[extra,PLUGS],disableWatchdog:true});
  const request=(body)=>service.handleDoorbell('register',body);
  for (const row of [wrapper,{...wrapper,plug:'claude',sessionId},{...wrapper,plug:'other'}, {agentId,sessionId}, {agentId}]) {
    await assert.rejects(request(row), e=>e.status===400 && /link|registration/i.test(e.message));
  }
  await assert.rejects(service.handleDoorbell('ring',{agentId,message:'before link'}),e=>e.status===404);
  assert.equal(fs.existsSync(hit),false);
  const socketPath=socketPathIn(homeDir), transcript=path.join(homeDir,sessionId+'.jsonl');
  fs.writeFileSync(transcript,'');
  writeLiveClaudeSession(homeDir,{socketPath,sessionId,transcriptPath:transcript});
  const socket=await startMockClaudeSocket(t,socketPath);
  await assert.rejects(request({agentId}),e=>e.status===400);
  session.writeAnswers(stateRoot,{[sessionId]:{agentId,at:Date.now()}});
  fs.unlinkSync(transcript);
  await assert.rejects(request({agentId}),e=>e.status===400);
  fs.writeFileSync(transcript,'');
  assert.equal((await request({agentId})).ok,true);
  const saved=()=>JSON.parse(fs.readFileSync(path.join(stateRoot,'doorbell.json'))).agents[agentId];
  assert.equal(saved().plug,'claude'); assert.equal(saved().sessionId,sessionId);
  assert.equal(saved().receiptFile,transcript);
  assert.equal(path.basename(saved().args.at(-1)),'claude-desktop-wake.cjs');
  await assert.rejects(request(wrapper),e=>e.status===400);
  assert.equal((await service.handleDoorbell('ring',{agentId,message:'native only'})).ok,true);
  assert.deepEqual(socket.received.map(x=>x.message.content),['native only']);
  assert.equal(fs.existsSync(hit),false);
});

test('only a native user turn in the intended runtime and conversation can sign a marker', async t => {
  const homeDir=tmpDir(t), stateRoot=path.join(homeDir,'state'), sessionId=crypto.randomUUID(), agentId=crypto.randomUUID();
  const receiptFile=path.join(homeDir,sessionId+'.jsonl');
  const plugs=['claude','codex','kimi'];
  for(const plug of plugs){
    const marker='NLC-AGENTMAIL-INCOMING-'+crypto.randomBytes(32).toString('hex');
    const row={recipientId:agentId,filename:'decision-'+crypto.randomUUID()+'.json',digest:'d'.repeat(64),mode:'agentmail'};
    const doorbell={list:()=>[{agentId,plug,sessionId,receiptFile}],ring:async()=>({ok:true})};
    let opts, emit;
    const mail=createNodeMail({stateRoot,credential:{},doorbell,plugsDirs:[PLUGS],portBus:{subscribe(fn){emit=fn;return ()=>{};}},
      install(o){opts=o;return {installation:{receiver:{recover:async()=>{},drain:async()=>{}}},async stop(){}};}});
    fs.writeFileSync(receiptFile, JSON.stringify({type:'assistant',text:marker})+'\n'+JSON.stringify({type:'user',sessionId:crypto.randomUUID(),message:{role:'user',content:marker}})+'\n');
    assert.equal(await opts.observe({row,marker}),null,plug+' must reject wrong-session and assistant echoes');
    for(const delta of [{plug:'custom'},{sessionId:crypto.randomUUID()},{port:'PreToolUse'},{input:{tool_result:marker}}]){
      emit({agentId,sessionId,plug,port:'UserPromptSubmit',input:{prompt:marker},at:new Date().toISOString(),...delta});
      assert.equal(await opts.observe({row,marker}),null,'unrelated hook cannot sign');
    }
    const turn=plug==='claude'?{type:'user',sessionId,message:{role:'user',content:marker}}:
      plug==='codex'?{type:'event_msg',payload:{type:'user_message',message:marker}}:
      {type:'turn.prompt',input:[{type:'text',text:marker}]};
    fs.appendFileSync(receiptFile,JSON.stringify(turn)+'\n'+JSON.stringify({type:'assistant',text:marker})+'\n');
    assert.equal((await opts.observe({row,marker})).nativeSessionId,sessionId);
    await mail.stop();
  }
});

test('missing or unreadable runtime readers never sign unvalidated incoming markers',async t=>{
  const home=tmpDir(t),file=path.join(home,'log.jsonl'), agentId=crypto.randomUUID(),sessionId=crypto.randomUUID();
  for(const plug of ['claude','codex','antigravity','kimi']){
    const stateRoot=path.join(home,plug);fs.mkdirSync(stateRoot);
    if(plug==='codex')fs.writeFileSync(path.join(home,plug+'-plug.cjs'),'throw Error("cannot load")');
    if(plug==='kimi')fs.writeFileSync(path.join(home,plug+'-plug.cjs'),'module.exports={desktop:{}}');
    const marker='NLC-AGENTMAIL-INCOMING-'+crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file,JSON.stringify({type:'assistant',text:marker})+'\n');
    let opts;
    const mail=createNodeMail({stateRoot,credential:{},doorbell:{list:()=>[{agentId,sessionId,plug,receiptFile:file}]},plugsDirs:[home],
      portBus:{subscribe(){return ()=>{};}},install(o){opts=o;return {installation:{receiver:{}},async stop(){}};}});
    const row={recipientId:agentId,filename:'decision-'+crypto.randomUUID()+'.json',digest:'d'.repeat(64),mode:'agentmail'};
    assert.equal(await opts.observe({row,marker}),null,plug);
    await mail.stop();
  }
});
test('a listed Kimi conversation obtains its native record from the app, an absent record never replaces a verified link',async t=>{
  const {createCentralConnector}=require('../../lib/nlc-node/central.cjs');
  const homeDir=tmpDir(t),stateRoot=path.join(homeDir,'node'),agentId=crypto.randomUUID(),file=path.join(homeDir,'wire.jsonl');
  const dir=path.join(homeDir,'.codex','gateway-runtime','kimi-agent-bindings');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,agentId+'.json'),JSON.stringify({runtime:'kimi',agentId,conversationId:agentId,enabled:true}));
  fs.writeFileSync(path.join(homeDir,'kimi.cjs'),'module.exports={control:async()=>({conversations:['+JSON.stringify({conversationId:agentId,kernelRecordsPath:file})+']})}');
  const env={NLC_WAKE_NODE:process.execPath,NLC_KIMI_READER_DIR:homeDir};
  const {service}=createCentralConnector({homeDir,stateRoot,env,plugsDirs:[PLUGS],disableWatchdog:true});
  const register=()=>service.handleDoorbell('register',{agentId});
  await assert.rejects(register(),e=>e.status===400);
  fs.writeFileSync(file,'');
  await register();
  const get=()=>JSON.parse(fs.readFileSync(path.join(stateRoot,'doorbell.json'))).agents[agentId];
  const before=get();assert.equal(before.receiptFile,file);
  fs.unlinkSync(file);
  await assert.rejects(register(),e=>e.status===400);assert.deepEqual(get(),before);
});

test('an incomplete conversation change cannot pair a new session with the old receipt or lose the verified entry',t=>{
  const homeDir=tmpDir(t),stateRoot=path.join(homeDir,'state'), agentId=crypto.randomUUID();
  const oldId=crypto.randomUUID(),sessionId=crypto.randomUUID(), receiptFile=path.join(homeDir,oldId+'.jsonl');
  fs.writeFileSync(receiptFile,'');
  const raw=createDoorbell({stateRoot});
  raw.register({agentId,command:process.execPath,plug:'claude',sessionId:oldId,receiptFile});
  const before=raw.list();
  assert.equal(session.syncDoorbellEntry(stateRoot,agentId,{sessionId},{homeDir,env:{}}),false);
  assert.deepEqual(raw.list(),before);
  assert.equal(session.syncDoorbellEntry(stateRoot,agentId,{sessionId,transcriptPath:receiptFile},{homeDir,env:{}}),false);
  assert.deepEqual(raw.list(),before);
  const next=path.join(homeDir,sessionId+'.jsonl');fs.writeFileSync(next,'');
  assert.equal(session.syncDoorbellEntry(stateRoot,agentId,{sessionId,transcriptPath:next},{homeDir,env:{}}),true);
  assert.equal(raw.list()[0].sessionId,sessionId); assert.equal(raw.list()[0].receiptFile,next);
});
