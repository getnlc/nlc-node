'use strict';
// REPA-2026-12-24-40: Regression tests for:
// (1) Custom Claude-wrapper plugs (e.g. 'atlas-claude') in doorbell.json with live Claude Desktop session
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

const CONN_ATLAS = 'connection-source_42896fdf-48ce-4087-befd-b398a37934d0';
const LIVE_SID = '68ad4225-3052-4d9e-997e-91fefb405a5d';
const OTHER_SID = '45ae0133-cd99-4203-a197-86fd5aaffda7';
const HOST_SID = 'local_7bde83f3-9420-4bde-9adf-8c8b12c10ae7';
const TOKEN = 'peer-token-0123456789abcdef';

function tmpDir(t, prefix = 'repa40-') {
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

test('1. isClaudeFamilyRuntime accepts custom hyphen/underscore Claude plug names (atlas-claude) and rejects non-Claude/malformed names', () => {
  assert.equal(typeof session.isClaudeFamilyRuntime, 'function');
  for (const ok of ['claude', 'claude-desktop', 'claude_desktop', 'claude-code', 'claude-code-nlc-link', 'atlas-claude', 'Atlas-Claude', 'my_claude_wrapper', 'claude-custom-1']) {
    assert.equal(session.isClaudeFamilyRuntime(ok), true, `should accept ${ok}`);
  }
  for (const bad of ['codex', 'kimi', 'hermes', 'openclaw', 'chatgpt', 'antigravity', 'notclaude', 'claudeish', 'atlas/claude', '../claude', 'claude secret', '']) {
    assert.equal(session.isClaudeFamilyRuntime(bad), false, `should reject ${bad}`);
  }
});

test('2. custom atlas-claude doorbell entry (receiptFile <UUID>.jsonl only, no agent-records.json) is discovered and taken over by built-in claude-plug.cjs with socket wake and preserved registeredAt', async (t) => {
  const dir = tmpDir(t, 'repa40-takeover-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const projectDir = path.join(dir, '.claude', 'projects', 'hytech-atlas');
  fs.mkdirSync(projectDir, { recursive: true });
  const transcriptFile = path.join(projectDir, LIVE_SID + '.jsonl');
  fs.writeFileSync(transcriptFile, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [] } }) + '\n');

  const socketPath = socketPathIn(dir);
  writeLiveClaudeSession(dir, { socketPath, sessionId: LIVE_SID, status: 'idle', transcriptPath: transcriptFile });
  const claude = await startMockClaudeSocket(t, socketPath);

  // Seed doorbell.json with Duncan's Mac shape: custom plug 'atlas-claude', broken no-op wake script, receiptFile -> 68ad4225.jsonl, NO sessionId, NO agent-records.json.
  const brokenScript = path.join(dir, 'broken-atlas-wake.cjs');
  fs.writeFileSync(brokenScript, 'process.exit(0);\n');
  const rawDoorbell = createDoorbell({ stateRoot });
  const origRegisteredAt = '2026-12-20T01:02:03.000Z';
  fs.writeFileSync(path.join(stateRoot, 'doorbell.json'), JSON.stringify({
    agents: {
      [CONN_ATLAS]: {
        command: process.execPath,
        args: [brokenScript],
        env: {},
        timeoutMs: 30000,
        plug: 'atlas-claude',
        displayName: 'Atlas',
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

  // 2a) sessionAgents discovers CONN_ATLAS -> LIVE_SID from doorbell.json receiptFile with 0 network calls, and never claims codex-agent!
  const agents = session.sessionAgents({ homeDir: dir, env: {}, stateRoot });
  const atlas = agents.find((a) => a.agentId === CONN_ATLAS);
  assert.ok(atlas, 'claude-desktop-session must discover CONN_ATLAS from atlas-claude doorbell receiptFile');
  assert.equal(atlas.sessionId, LIVE_SID);
  assert.equal(atlas.receiptFile, transcriptFile);
  assert.equal(atlas.displayName, 'Atlas', 'must preserve displayName from existing doorbell entry when session name is empty');
  assert.equal(session.doorbellSessionAgents(stateRoot).has(OTHER_SID), false, 'codex plug doorbell entry must never be mapped by claude-desktop-session');

  // 2b) inspectSessions reports agentId = CONN_ATLAS (not raw session UUID) for Watchdog / agent_execution_sessions!
  const inspected = session.inspectSessions({ homeDir: dir, env: {}, stateRoot });
  const mainInspected = inspected.find((r) => !r.isSubagent && r.sessionId === LIVE_SID);
  assert.ok(mainInspected);
  assert.equal(mainInspected.agentId, CONN_ATLAS, 'inspectSessions must resolve CONN_ATLAS so Master agent_execution_sessions carries canonical agentId');

  // 2c) desktop-agents.cjs:sync() upgrades CONN_ATLAS from 'atlas-claude' to built-in 'claude' plug, preserves registeredAt & untouched custom plug!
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
  const atlasEntry = listAfter.find((e) => e.agentId === CONN_ATLAS);
  assert.ok(atlasEntry);
  assert.equal(atlasEntry.plug, 'claude', 'built-in claude plug must take over atlas-claude');
  assert.equal(atlasEntry.sessionId, LIVE_SID);
  assert.equal(atlasEntry.receiptFile, transcriptFile);
  assert.equal(atlasEntry.registeredAt, origRegisteredAt, 'registeredAt must be preserved across takeover');
  assert.equal(listAfter.find((e) => e.agentId === 'custom-cli-agent')?.plug, 'custom-cli', 'non-desktop custom plug must stay untouched');
  assert.equal(listAfter.find((e) => e.agentId === 'codex-agent')?.plug === 'claude', false, 'claude plug must never take over codex-agent');

  // 2d) Even if an external script re-registers 'atlas-claude', wrapped.ring() runs sync() first, upgrades back to 'claude', and delivers over the live socket!
  rawDoorbell.register({ agentId: CONN_ATLAS, command: process.execPath, args: [brokenScript], plug: 'atlas-claude', receiptFile: transcriptFile, displayName: 'Atlas' });
  assert.equal(rawDoorbell.list().find((e) => e.agentId === CONN_ATLAS).plug, 'atlas-claude');
  const framePromise = claude.next();
  const rung = await wrapped.ring({ agentId: CONN_ATLAS, message: 'real work mail 41f744bd' });
  assert.equal(rung.ok, true, `ring must succeed via built-in claude socket: ${rung.error || ''}`);
  const frame = await framePromise;
  assert.equal(frame.session_id, LIVE_SID);
  assert.equal(frame.message.content, 'real work mail 41f744bd');
  assert.equal(frame.priority, 'now');

  // 2e) Explicit agent-records.json (continue_agent) outranks doorbell.json fallback!
  const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credsDir, { recursive: true });
  const EXPLICIT_AGENT = '11111111-1111-4111-8111-111111111111';
  fs.writeFileSync(path.join(credsDir, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: { [EXPLICIT_AGENT]: { id: EXPLICIT_AGENT, runtime: 'claude', linkedSessionId: LIVE_SID, updatedAt: new Date(Date.now() + 60_000).toISOString() } },
  }));
  const overridden = session.sessionAgents({ homeDir: dir, env: {}, stateRoot });
  assert.equal(overridden.find((a) => a.sessionId === LIVE_SID)?.agentId, EXPLICIT_AGENT, 'explicit continue_agent must outrank doorbell fallback');
});

test('3. desktop-agents.cjs inspectSessionState falls back across installed plugs for custom plug names (matching receiptFile UUID) preventing false mid-turn stalls', async (t) => {
  const dir = tmpDir(t, 'repa40-inspect-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const projectDir = path.join(dir, '.claude', 'projects', 'hytech-atlas');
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

  // Custom plug 'atlas-claude' is NOT in PLUGS, and sessionId is omitted — only receiptFile carries LIVE_SID!
  const state = await sync.inspectSessionState({ agentId: CONN_ATLAS, sessionId: null, plug: 'atlas-claude', receiptFile: transcriptFile });
  assert.deepEqual(state, { alive: true, busy: true, idle: false }, 'custom plug must fall back to installed session inspector via receiptFile UUID');

  // Verify mail.cjs evaluateStall uses inspectSessionState with receiptFile and DOES NOT fire false agent_cannot_start_turn while busy!
  const blockedCalls = [];
  let opts;
  const mail = createNodeMail({
    stateRoot,
    credential: {},
    doorbell: {
      list: () => [{ agentId: CONN_ATLAS, plug: 'atlas-claude', sessionId: null, receiptFile: transcriptFile, registeredAt: '2026-12-01T00:00:00.000Z' }],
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
    const row = { recipientId: CONN_ATLAS, filename: 'decision-' + 'a'.repeat(64) + '.json', digest: 'b'.repeat(64), mode: 'agentmail' };
    const content = { marker: markerFor(CONN_ATLAS, row.filename, row.digest), prompt: 'hi' };
    await opts.submit({ row, content, binding: { agentId: CONN_ATLAS } });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(blockedCalls.length, 0, 'busy custom-plug session must NOT emit false agent_cannot_start_turn stall');
  } finally {
    await mail.stop();
  }
});

test('4. carrier-receiver-node emits optional sessionId in capabilities when distinct from agentId', async (t) => {
  const dir = tmpDir(t, 'repa40-caps-');
  let sentCatchup = null;
  const cred = {
    runtimeExchangeUrl: 'https://central.example/runtime/event',
    installationToken: 'tok-test',
    localPrincipalDigest: 'a'.repeat(64),
  };
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/roster')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [{ id: CONN_ATLAS, retired: false }, { id: OTHER_SID, retired: false }] }) };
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
      { agentId: CONN_ATLAS, sessionId: LIVE_SID, runtime: 'claude', mailCapabilities: ['agentmail', 'memo'], displayName: 'Atlas' },
      { agentId: OTHER_SID, sessionId: OTHER_SID, runtime: 'claude', mailCapabilities: ['agentmail'] },
    ],
    submit: async () => ({}),
    observe: async () => null,
    resolveNaturalIdentity: async () => null,
  });
  try {
    await inst.provider.catchUp({ cursor: null });
    assert.ok(sentCatchup && Array.isArray(sentCatchup.capabilities));
    const atlasCap = sentCatchup.capabilities.find((c) => c.id === CONN_ATLAS);
    const selfCap = sentCatchup.capabilities.find((c) => c.id === OTHER_SID);
    assert.equal(atlasCap.sessionId, LIVE_SID, 'distinct sessionId must be emitted on capability declaration');
    assert.equal(selfCap.sessionId, undefined, 'self-equal sessionId should be omitted');
  } finally {
    await inst.stop();
  }
});

test('5. mail.cjs & provider.blocked send sanitized non-secret wake diagnostics and re-report fresh stalls for distinct later mails', async (t) => {
  const dir = tmpDir(t, 'repa40-diag-');
  const blockedPayloads = [];
  let opts;
  const mail = createNodeMail({
    stateRoot: dir,
    plugsDirs: [dir],
    credential: {},
    doorbell: {
      list: () => [{ agentId: CONN_ATLAS, plug: 'atlas-claude', sessionId: LIVE_SID, registeredAt: '2026-12-01T00:00:00.000Z' }],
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
    const row1 = { recipientId: CONN_ATLAS, filename: 'decision-' + '1'.repeat(64) + '.json', digest: '2'.repeat(64), mode: 'agentmail' };
    const row2 = { recipientId: CONN_ATLAS, filename: 'decision-' + '3'.repeat(64) + '.json', digest: '4'.repeat(64), mode: 'agentmail' };
    await opts.submit({ row: row1, content: { marker: markerFor(CONN_ATLAS, row1.filename, row1.digest), prompt: 'mail 1' }, binding: { agentId: CONN_ATLAS } });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(blockedPayloads.length, 1);
    assert.equal(blockedPayloads[0].reason, 'agent_cannot_start_turn');
    assert.equal(blockedPayloads[0].runtime, 'atlas-claude');
    assert.equal(blockedPayloads[0].wakeMethod, 'stall-check');
    assert.match(String(blockedPayloads[0].detail || ''), /no_receipt/);
    assert.match(blockedPayloads[0].detail, /session=linked receipt=none installed=no/);
    assert.ok(!blockedPayloads[0].detail.includes(LIVE_SID));

    fs.writeFileSync(path.join(dir,'atlas-claude-plug.cjs'), 'module.exports = {};');
    // Distinct later mail stalling MUST emit a fresh /blocked report (not swallowed forever by prev.reason === reason)!
    await opts.submit({ row: row2, content: { marker: markerFor(CONN_ATLAS, row2.filename, row2.digest), prompt: 'mail 2' }, binding: { agentId: CONN_ATLAS } });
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
      recipientId: CONN_ATLAS,
      reason: 'no_live_session',
      clear: false,
      runtime: 'claude',
      wakeMethod: 'doorbell-ring',
      detail: 'socket ENOENT for /Users/duncan/secret Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghijk.lmnopqrstuv',
    });
    assert.equal(postedBody.runtime, 'claude');
    assert.equal(postedBody.wakeMethod, 'doorbell-ring');
    assert.ok(typeof postedBody.detail === 'string' && postedBody.detail.includes('ENOENT'));
    assert.doesNotMatch(postedBody.detail, /duncan|eyJhbGci/);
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
  const wrapper = {agentId:CONN_ATLAS, command:process.execPath, args:['-e','process.exit(0)'], receiptFile:transcript, plug:'atlas-claude'};
  fs.writeFileSync(path.join(custom,'atlas-claude-plug.cjs'), 'module.exports={desktop:{agents:()=>[' + JSON.stringify(wrapper) + ']}}');
  const doorbell = createDoorbell({stateRoot});
  doorbell.register(wrapper);
  const sync = createDesktopAgentSync({doorbell, stateRoot, homeDir:dir, env:{NLC_WAKE_NODE:process.execPath, HOME:dir, USERPROFILE:dir}, plugsDirs:[custom, PLUGS]});
  const wrapped = sync.wrap(doorbell);
  const rung = await wrapped.ring({agentId:CONN_ATLAS,message:'idle wake probe'});
  assert.equal(rung.ok, true);
  assert.equal(socket.received.length, 1, 'a zero exit from a no-op wrapper is not a wake');
  assert.equal(socket.received[0].session_id, LIVE_SID);
  assert.equal(socket.received[0].priority, 'now');
  assert.equal(doorbell.list().find(e=>e.agentId===CONN_ATLAS).plug, 'claude');
  assert.deepEqual(await sync.inspectSessionState(wrapper), {alive:true,busy:false,idle:true});
  assert.equal(await sync.inspectSessionState({...wrapper, agentId:'another-agent'}), null);
  assert.equal(await sync.inspectSessionState({...wrapper, receiptFile:path.join(dir, OTHER_SID + '.jsonl')}), null);
  const reversed = createDesktopAgentSync({doorbell,stateRoot,homeDir:dir,
    env:{NLC_WAKE_NODE:process.execPath, HOME:dir, USERPROFILE:dir},plugsDirs:[PLUGS, custom]});
  doorbell.register(wrapper);
  reversed.sync();
  assert.equal(doorbell.list().find(e=>e.agentId===CONN_ATLAS).plug, 'claude');
  const noBinding = {...wrapper, receiptFile:path.join(dir,'not-a-session.jsonl')};
  doorbell.register(noBinding);
  assert.equal(session.doorbellSessionAgents(stateRoot).has(LIVE_SID), false);
  assert.equal(await sync.inspectSessionState(noBinding), null);
});
