'use strict';
// Automated regression tests proving Codex Desktop chats automatically
// register complete official AgentMail wake entries on NLC Node Doorbell under the universal
// official-wake-only policy, wake over Codex Desktop's official codex-app-tools
// 4-byte-framed JSON-RPC pipe, verify native <codex_delegation> rollout receipts, support
// SSE agent_binding_updated & read-only session-bindings hydration with zero polling, and
// report live busy/idle state via inspectSessions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..', '..');
const PLUGS = path.join(ROOT, 'packages', 'nlc-central-transport', 'plugs');
const codexPlug = require(path.join(PLUGS, 'codex-plug.cjs'));
const { createDoorbell } = require(path.join(ROOT, 'lib', 'nlc-node', 'doorbell.cjs'));
const { createDesktopAgentSync } = require(path.join(ROOT, 'lib', 'nlc-node', 'desktop-agents.cjs'));
const { createCentralConnector } = require(path.join(ROOT, 'lib', 'nlc-node', 'central.cjs'));
const { createNodeMail } = require(path.join(ROOT, 'lib', 'nlc-node', 'mail.cjs'));
const { createProvider } = require(path.join(ROOT, 'lib', 'carrier-receiver-provider.cjs'));
const { markerFor } = require(path.join(ROOT, 'lib', 'agent-mail-memo-delivery.cjs'));

const SAMPLE_AGENT = '11111111-1111-4111-8111-111111111111';
const PRIMARY_THREAD = '22222222-2222-4222-8222-222222222222';
const FRESH_THREAD = '33333333-3333-4333-8333-333333333333';
const ARCHIVED_THREAD = '44444444-4444-4444-8444-444444444444';
const SUBAGENT_THREAD = '55555555-5555-4555-8555-555555555555';
const VSCODE_SUBAGENT_THREAD = '66666666-6666-4666-8666-666666666666';
const DISABLED_THREAD = '77777777-7777-4777-8777-777777777777';
const SECOND_THREAD = '88888888-8888-4888-8888-888888888888';
const HEADLESS_WORKER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HEAD_AGENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OLD_AG_CONV = '99999999-9999-4999-8999-999999999999';

function tmpDir(t, prefix = 'codex-wake-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pipePathIn(dir) {
  const id = crypto.randomUUID();
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\codex-app-tools-' + id
    : path.join(dir, 'codex-app-tools-' + id + '.sock');
}

function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const frame = Buffer.alloc(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

function startMockCodexPipe(t, pipePath, {
  tools = [
    { name: 'read_thread', namespace: 'codex_app' },
    { name: 'send_message_to_thread', namespace: 'codex_app' },
  ],
  onReadThread = (args) => ({
    schemaVersion: 1,
    thread: { id: args.threadId, kind: 'codex', hostId: 'local', title: 'Sample Agent', status: { type: 'idle' } },
    turns: [{ id: 'turn-1', status: 'completed' }],
  }),
  onSendMessage = (args) => ({ threadId: args.threadId, ok: true }),
} = {}) {
  const calls = [];
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length < 4 + len) break;
        const req = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
        buf = buf.subarray(4 + len);
        calls.push(req);
        if (req.method === 'tools/list') {
          sock.write(encodeFrame({ id: req.id, jsonrpc: '2.0', result: { tools } }));
        } else if (req.method === 'tools/call') {
          const tool = req.params?.tool;
          try {
            const payload = tool === 'read_thread'
              ? onReadThread(req.params.arguments, req.params)
              : tool === 'send_message_to_thread'
                ? onSendMessage(req.params.arguments, req.params)
                : null;
            if (payload && payload.__rpcError) {
              sock.write(encodeFrame({ id: req.id, jsonrpc: '2.0', error: payload.__rpcError }));
            } else {
              sock.write(encodeFrame({
                id: req.id,
                jsonrpc: '2.0',
                result: { contentItems: [{ text: JSON.stringify(payload) }] },
              }));
            }
          } catch (err) {
            sock.write(encodeFrame({ id: req.id, jsonrpc: '2.0', error: { code: -32000, message: err.message } }));
          }
        }
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(pipePath, () => {
      t.after(() => new Promise((done) => server.close(done)));
      resolve({ calls, pipePath });
    });
  });
}

function writeRollout(dir, id, { headerId = id, extraLines = [], mtimeMs = null, codexDir = path.join(dir, '.codex') } = {}) {
  const sessionsDir = path.join(codexDir, 'sessions', '2026', '01', '15');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const file = path.join(sessionsDir, `rollout-2026-01-15T10-00-00-${id}.jsonl`);
  const lines = [JSON.stringify({ timestamp: '2026-01-15T10:00:00.000Z', type: 'session_meta', payload: { id: headerId, session_id: headerId, source: 'vscode', originator: 'Codex Desktop' } }), ...extraLines];
  fs.writeFileSync(file, lines.join('\n') + '\n');
  if (mtimeMs != null) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(file, dt, dt);
  }
  return file;
}

function writeCodexStateDb(dir, threads, { filename = 'state_5.sqlite', wal = false, codexDir = path.join(dir, '.codex') } = {}) {
  fs.mkdirSync(codexDir, { recursive: true });
  const dbPath = path.join(codexDir, filename);
  const db = new DatabaseSync(dbPath);
  if (wal) db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_at_ms INTEGER,
      source TEXT NOT NULL,
      thread_source TEXT DEFAULT 'user',
      title TEXT DEFAULT '',
      name TEXT,
      cwd TEXT DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0
    );
  `);
  const stmt = db.prepare('INSERT INTO threads (id, rollout_path, created_at, updated_at, updated_at_ms, source, thread_source, title, name, cwd, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const row of threads) {
    const updatedMs = row.updated_at_ms ?? (row.updated_at ? row.updated_at * 1000 : Date.now());
    stmt.run(
      row.id,
      row.rollout_path,
      row.created_at ?? Math.floor(updatedMs / 1000),
      row.updated_at ?? Math.floor(updatedMs / 1000),
      updatedMs,
      row.source ?? 'vscode',
      row.thread_source ?? 'user',
      row.title ?? '',
      row.name ?? null,
      row.cwd ?? dir,
      row.archived ?? 0,
    );
  }
  db.close();
  return dbPath;
}

function writeCodexAgentRecords(dir, agents) {
  const credDir = path.join(dir, '.codex', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'agent-records.json'), JSON.stringify({ version: 1, agents }, null, 2));
}

function writeInstallationCred(dir) {
  const credDir = path.join(dir, '.codex', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'nlc-central-installation.json'), JSON.stringify({
    runtimeExchangeUrl: 'https://central.fixture/runtime/event',
    runtimeInstallationToken: 'tok',
    localPrincipalDigest: 'a'.repeat(64),
    sourceId: 'source_test',
  }));
}

function writeHeadlessWorker(dir, id) {
  const enrollDir = path.join(dir, '.codex', 'gateway-runtime', 'agentmail-desktop-ingress');
  fs.mkdirSync(enrollDir, { recursive: true });
  const rolloutPath = writeRollout(dir, id);
  fs.writeFileSync(path.join(enrollDir, id + '.json'), JSON.stringify({
    taskId: id,
    agentId: id,
    name: 'Headless Worker',
    enabled: true,
    runtime: 'codex',
    source: 'exec',
    placement: 'cli',
    home: dir,
    rolloutPath,
    workerSelection: {
      agentId: id,
      roleKey: 'worker',
      jobScopeStatus: 'active',
      teamStatus: 'active',
      jobScopeLifecycle: 'durable',
      teamLifecycle: 'durable',
      headAgentId: HEAD_AGENT,
      appointmentId: 'appt',
      teamConcept: 'concept',
      teamId: 'team',
      jobScopeRevision: 'a'.repeat(64),
      teamRevision: 'b'.repeat(64),
    },
  }));
  return rolloutPath;
}

test('1. Codex Desktop chats auto-register on Doorbell alongside headless workers (with \\\\?\\ rollout normalization, continue_agent binding, and strict filtering)', async (t) => {
  const dir = tmpDir(t, 'codex-wake-disc-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  writeInstallationCred(dir);

  const primaryRollout = writeRollout(dir, PRIMARY_THREAD);
  const freshRollout = writeRollout(dir, FRESH_THREAD);
  const archivedRollout = writeRollout(dir, ARCHIVED_THREAD);
  const subagentRollout = writeRollout(dir, SUBAGENT_THREAD);
  const vscodeSubagentRollout = writeRollout(dir, VSCODE_SUBAGENT_THREAD);
  const disabledRollout = writeRollout(dir, DISABLED_THREAD);
  const headlessRollout = writeHeadlessWorker(dir, HEADLESS_WORKER);

  // Explicit opt-out for DISABLED_THREAD
  const enrollDir = path.join(dir, '.codex', 'gateway-runtime', 'agentmail-desktop-ingress');
  fs.writeFileSync(path.join(enrollDir, DISABLED_THREAD + '.json'), JSON.stringify({
    taskId: DISABLED_THREAD, agentId: DISABLED_THREAD, enabled: false,
  }));

  // Simulate Windows extended-length path prefix stored by Codex Desktop in state_5.sqlite
  const winPrefixedRollout = process.platform === 'win32' ? '\\\\?\\' + primaryRollout : primaryRollout;
  writeCodexStateDb(dir, [
    { id: PRIMARY_THREAD, rollout_path: winPrefixedRollout, source: 'vscode', name: 'Sample Agent', title: 'Continue as Sample Agent', cwd: '\\\\?\\C:\\Users\\example\\repo', archived: 0 },
    { id: FRESH_THREAD, rollout_path: freshRollout, source: 'vscode', title: 'Fresh Codex Chat', cwd: '\\\\?\\UNC\\fileserver\\share\\repo', archived: 0 },
    { id: ARCHIVED_THREAD, rollout_path: archivedRollout, source: 'vscode', title: 'Archived', archived: 1 },
    { id: SUBAGENT_THREAD, rollout_path: subagentRollout, source: '{"subagent":{"thread_spawn":{"depth":1}}}', title: 'Subagent', archived: 0 },
    { id: VSCODE_SUBAGENT_THREAD, rollout_path: vscodeSubagentRollout, source: 'vscode', thread_source: 'subagent', title: 'VSCode Subagent', archived: 0 },
    { id: DISABLED_THREAD, rollout_path: disabledRollout, source: 'vscode', title: 'Opted Out', archived: 0 },
    { id: HEADLESS_WORKER, rollout_path: headlessRollout, source: 'exec', title: 'Headless', archived: 0 },
  ]);
  const codexSession = require(path.join(PLUGS, 'codex-desktop-session.cjs'));
  assert.equal(codexSession.stripExtendedPrefix('\\\\?\\C:\\Users\\example\\repo'), 'C:\\Users\\example\\repo');
  assert.equal(codexSession.stripExtendedPrefix('\\\\?\\UNC\\fileserver\\share\\repo'), '\\\\fileserver\\share\\repo');
  writeCodexAgentRecords(dir, {
    [SAMPLE_AGENT]: { id: SAMPLE_AGENT, name: 'Sample Agent', runtime: 'codex', linkedSessionId: PRIMARY_THREAD, updatedAt: '2026-01-14T13:38:51.961Z' },
  });

  const started = [];
  const connector = createCentralConnector({
    stateRoot,
    homeDir: dir,
    plugsDirs: [PLUGS],
    env: { NLC_WAKE_NODE: process.execPath, HOME: dir, USERPROFILE: dir },
    agentWindowMs: 0,
    disableWatchdog: true,
    createMail: (args) => { started.push(args); return { async start() {}, async stop() {} }; },
    execute: async () => ({ stdout: '{}', exitCode: 0 }),
  });
  await connector.descriptor.create().start();

  const entries = started[0].doorbell.list();
  const ids = entries.map((e) => e.agentId).sort();
  assert.deepEqual(ids, [SAMPLE_AGENT, FRESH_THREAD, HEADLESS_WORKER].sort(), 'must register continued Codex Desktop chat, fresh Codex Desktop chat, and headless worker — excluding archived/subagent/disabled');

  const primaryEntry = entries.find((e) => e.agentId === SAMPLE_AGENT);
  assert.equal(primaryEntry.plug, 'codex');
  assert.equal(primaryEntry.sessionId, PRIMARY_THREAD);
  assert.equal(primaryEntry.receiptFile, primaryRollout, 'must normalize extended path prefix and bind verified rollout');
  assert.equal(primaryEntry.displayName, 'Sample Agent');

  const savedDoorbell = JSON.parse(fs.readFileSync(path.join(stateRoot, 'doorbell.json'), 'utf8')).agents;
  assert.equal(path.basename(savedDoorbell[SAMPLE_AGENT].args.at(-1)), 'codex-desktop-wake.cjs');
  assert.equal(path.basename(savedDoorbell[FRESH_THREAD].args.at(-1)), 'codex-desktop-wake.cjs');
  assert.equal(path.basename(savedDoorbell[HEADLESS_WORKER].args.at(-1)), 'codex-headless-wake.cjs');
});

test('2. Active Codex Desktop session supersedes stale Antigravity binding for the same permanent agentId', async (t) => {
  const dir = tmpDir(t, 'codex-wake-crossrt-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });

  // Stale Antigravity conversation
  const agConvDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(agConvDir, { recursive: true });
  const agDb = path.join(agConvDir, OLD_AG_CONV + '.db');
  fs.writeFileSync(agDb, 'old');
  const oldMs = Date.parse('2026-01-10T01:39:17.000Z');
  fs.utimesSync(agDb, new Date(oldMs), new Date(oldMs));
  const agCreds = path.join(dir, '.gemini', 'config', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(agCreds, { recursive: true });
  fs.writeFileSync(path.join(agCreds, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: { [SAMPLE_AGENT]: { id: SAMPLE_AGENT, name: 'Sample Agent', runtime: 'antigravity', linkedSessionId: OLD_AG_CONV, updatedAt: '2026-01-05T01:23:09.409Z' } },
  }));

  // Active Codex Desktop session
  const freshMs = Date.parse('2026-01-15T16:05:10.000Z');
  const primaryRollout = writeRollout(dir, PRIMARY_THREAD, { mtimeMs: freshMs });
  writeCodexStateDb(dir, [{ id: PRIMARY_THREAD, rollout_path: primaryRollout, source: 'vscode', name: 'Sample Agent', updated_at_ms: freshMs }]);
  writeCodexAgentRecords(dir, {
    [SAMPLE_AGENT]: { id: SAMPLE_AGENT, name: 'Sample Agent', runtime: 'codex', linkedSessionId: PRIMARY_THREAD, updatedAt: '2026-01-14T13:38:51.961Z' },
  });

  const rawDoorbell = createDoorbell({ stateRoot });
  const sync = createDesktopAgentSync({
    doorbell: rawDoorbell,
    homeDir: dir,
    env: { NLC_WAKE_NODE: process.execPath, HOME: dir, USERPROFILE: dir },
    plugsDirs: [PLUGS],
    stateRoot,
    windowMs: 0,
    requireDiscovery: true,
  });
  sync.sync();
  const row = rawDoorbell.list().find((e) => e.agentId === SAMPLE_AGENT);
  assert.ok(row, 'Sample Agent must be registered on Doorbell');
  assert.equal(row.plug, 'codex', 'fresher active Codex Desktop chat must supersede stale Antigravity session');
  assert.equal(row.sessionId, PRIMARY_THREAD);
  assert.equal(row.receiptFile, primaryRollout);
});

test('3. Doorbell ring wakes idle Codex Desktop chat over native codex-app-tools pipe with strict pre/post-submission exit semantics', async (t) => {
  const dir = tmpDir(t, 'codex-wake-ring-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const primaryRollout = writeRollout(dir, PRIMARY_THREAD);
  writeCodexStateDb(dir, [{ id: PRIMARY_THREAD, rollout_path: primaryRollout, source: 'vscode', name: 'Sample Agent' }]);
  writeCodexAgentRecords(dir, {
    [SAMPLE_AGENT]: { id: SAMPLE_AGENT, name: 'Sample Agent', runtime: 'codex', linkedSessionId: PRIMARY_THREAD, updatedAt: '2026-01-14T13:38:51.961Z' },
  });

  const pipePath = pipePathIn(dir);
  const mock = await startMockCodexPipe(t, pipePath);
  const env = { NLC_WAKE_NODE: process.execPath, HOME: dir, USERPROFILE: dir, CODEX_HOME: path.join(dir, '.codex'), NLC_CODEX_APP_TOOLS_PIPE: pipePath };

  const rawDoorbell = createDoorbell({ stateRoot });
  const sync = createDesktopAgentSync({ doorbell: rawDoorbell, homeDir: dir, env, plugsDirs: [PLUGS], stateRoot, windowMs: 0, requireDiscovery: true });
  const wrapped = sync.wrap(rawDoorbell);
  sync.sync();

  const rung = await wrapped.ring({ agentId: SAMPLE_AGENT, message: 'Sample incoming mail test' });
  assert.equal(rung.ok, true, `ring must wake Codex Desktop via native pipe: ${rung.error || ''}`);

  const sendCall = mock.calls.find((c) => c.method === 'tools/call' && c.params?.tool === 'send_message_to_thread');
  assert.ok(sendCall, 'must call send_message_to_thread');
  assert.equal(sendCall.params.namespace, 'codex_app');
  assert.equal(sendCall.params.threadId, PRIMARY_THREAD);
  assert.deepEqual(sendCall.params.arguments, { threadId: PRIMARY_THREAD, prompt: 'Sample incoming mail test' });

  const readCall = mock.calls.find((c) => c.method === 'tools/call' && c.params?.tool === 'read_thread');
  assert.ok(readCall, 'must pre-verify thread ownership via read_thread before sending');
  assert.equal(readCall.params.arguments.threadId, PRIMARY_THREAD);

  // Pre-submission failure: missing pipe -> exit code 1 (notSubmitted=true)
  const deadEnv = { ...env, NLC_CODEX_APP_TOOLS_PIPE: pipePathIn(dir) };
  const deadState = path.join(dir, 's-dead');
  fs.mkdirSync(deadState, { recursive: true });
  const deadDoorbell = createDoorbell({ stateRoot: deadState });
  const syncDead = createDesktopAgentSync({ doorbell: deadDoorbell, homeDir: dir, env: deadEnv, plugsDirs: [PLUGS], stateRoot: deadState, windowMs: 0, requireDiscovery: true });
  syncDead.sync();
  const deadRing = await syncDead.wrap(deadDoorbell).ring({ agentId: SAMPLE_AGENT, message: 'offline' });
  assert.equal(deadRing.ok, false);
  assert.equal(deadRing.exitCode, 1, 'missing pipe must exit 1 (notSubmitted=true)');

  // Post-submission failure: send_message_to_thread returns RPC error -> exit code 3 (notSubmitted=false, uncertain)
  const errPipe = pipePathIn(dir);
  await startMockCodexPipe(t, errPipe, {
    onSendMessage: () => ({ __rpcError: { code: -32000, message: 'downstream timeout after submit' } }),
  });
  const errState = path.join(dir, 's-err');
  fs.mkdirSync(errState, { recursive: true });
  const errDoorbell = createDoorbell({ stateRoot: errState });
  const syncErr = createDesktopAgentSync({ doorbell: errDoorbell, homeDir: dir, env: { ...env, NLC_CODEX_APP_TOOLS_PIPE: errPipe }, plugsDirs: [PLUGS], stateRoot: errState, windowMs: 0, requireDiscovery: true });
  syncErr.sync();
  const errRing = await syncErr.wrap(errDoorbell).ring({ agentId: SAMPLE_AGENT, message: 'uncertain' });
  assert.equal(errRing.ok, false);
  assert.equal(errRing.exitCode, 3, 'post-submission failure must exit 3 (uncertain, never blindly replayed)');
});

test('4. codex-plug receivedInput signs authentic send_message_to_thread <codex_delegation> rows and rejects echoes/arbitrary tools', async (t) => {
  const dir = tmpDir(t, 'codex-wake-rcpt-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const receiptFile = writeRollout(dir, PRIMARY_THREAD);
  const marker = 'NLC-AGENTMAIL-INCOMING-' + crypto.randomBytes(32).toString('hex');
  const row = { recipientId: SAMPLE_AGENT, filename: 'decision-' + crypto.randomUUID() + '.json', digest: 'd'.repeat(64), mode: 'agentmail' };
  const doorbell = { list: () => [{ agentId: SAMPLE_AGENT, plug: 'codex', sessionId: PRIMARY_THREAD, receiptFile }], ring: async () => ({ ok: true }) };
  let opts;
  const mail = createNodeMail({
    stateRoot,
    credential: {},
    doorbell,
    plugsDirs: [PLUGS],
    portBus: { subscribe: () => () => {} },
    install(o) { opts = o; return { installation: { receiver: { recover: async () => {}, drain: async () => {} } }, async stop() {} }; },
  });
  t.after(() => mail.stop());

  // Spoofed/non-authentic rows (including <codex_delegation> without a valid <source_thread_id> UUID) MUST be rejected
  fs.appendFileSync(receiptFile, [
    JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'function_call_output', namespace: 'other_ns', name: 'send_message_to_thread', output: `<codex_delegation><source_thread_id>${PRIMARY_THREAD}</source_thread_id><input>${marker}</input></codex_delegation>` } }),
    JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'function_call_output', namespace: 'codex_app', name: 'read_thread', output: `<codex_delegation><source_thread_id>${PRIMARY_THREAD}</source_thread_id><input>${marker}</input></codex_delegation>` } }),
    JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'function_call_output', namespace: 'codex_app', name: 'send_message_to_thread', output: `<codex_delegation><input>${marker}</input></codex_delegation>` } }),
    JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'function_call_output', namespace: 'codex_app', name: 'send_message_to_thread', output: `<codex_delegation><source_thread_id>not-a-uuid</source_thread_id><input>${marker}</input></codex_delegation>` } }),
    JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'function_call_output', namespace: 'codex_app', name: 'send_message_to_thread', output: `plain output without delegation ${marker}` } }),
    JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: marker }] } }),
  ].join('\n') + '\n');
  assert.equal(await opts.observe({ row, marker }), null, 'non-codex_app tool outputs and assistant echoes must never sign a receipt');

  // Authentic Codex Desktop send_message_to_thread <codex_delegation> row MUST sign!
  const delegationOutput = `<codex_delegation>\n  <source_thread_id>${PRIMARY_THREAD}</source_thread_id>\n  <input>\n[You Got Mail!] &lt;test&gt;\n\n${marker}\n</input>\n</codex_delegation>`;
  fs.appendFileSync(receiptFile, JSON.stringify({
    timestamp: new Date().toISOString(),
    type: 'response_item',
    payload: { type: 'function_call_output', namespace: 'codex_app', name: 'send_message_to_thread', output: delegationOutput },
  }) + '\n');
  const proof = await opts.observe({ row, marker });
  assert.ok(proof, 'authentic send_message_to_thread <codex_delegation> row must sign the receipt');
  assert.equal(proof.nativeSessionId, PRIMARY_THREAD);
});

test('5. SSE agent_binding_updated rebinds a Codex Desktop thread immediately with zero Central polling, and inspectSessions reports live busy/idle state', async (t) => {
  const dir = tmpDir(t, 'codex-wake-sse-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const freshRollout = writeRollout(dir, FRESH_THREAD);
  writeCodexStateDb(dir, [{ id: FRESH_THREAD, rollout_path: freshRollout, source: 'vscode', title: 'New Chat' }]);

  const pipePath = pipePathIn(dir);
  let busyState = true;
  await startMockCodexPipe(t, pipePath, {
    onReadThread: (args) => ({
      schemaVersion: 1,
      thread: { id: args.threadId, kind: 'codex', hostId: 'local', status: { type: busyState ? 'active' : 'idle' } },
      turns: [{ id: 'turn-live', status: busyState ? 'inProgress' : 'completed' }],
    }),
  });
  const env = { NLC_WAKE_NODE: process.execPath, HOME: dir, USERPROFILE: dir, CODEX_HOME: path.join(dir, '.codex'), NLC_CODEX_APP_TOOLS_PIPE: pipePath };

  const rawDoorbell = createDoorbell({ stateRoot });
  const sync = createDesktopAgentSync({ doorbell: rawDoorbell, homeDir: dir, env, plugsDirs: [PLUGS], stateRoot, windowMs: 0, requireDiscovery: true });
  sync.sync();
  assert.ok(sync.unboundSessionIds().includes(FRESH_THREAD), 'un-continued Codex Desktop thread must appear in unboundSessionIds for one-shot hydration');

  // SSE push binds FRESH_THREAD -> SAMPLE_AGENT with zero polling
  assert.equal(sync.applyBindingUpdates([{ sessionId: FRESH_THREAD, agentId: SAMPLE_AGENT, agentName: 'Sample Agent', at: new Date().toISOString() }]), true);
  const bound = rawDoorbell.list().find((e) => e.agentId === SAMPLE_AGENT);
  assert.ok(bound, 'SSE binding update must immediately register permanent agentId on Doorbell');
  assert.equal(bound.plug, 'codex');
  assert.equal(bound.sessionId, FRESH_THREAD);
  assert.equal(bound.receiptFile, freshRollout);
  assert.equal(sync.unboundSessionIds().includes(FRESH_THREAD), false, 'bound Codex Desktop thread must leave unboundSessionIds');

  // inspectSessionState reports live busy then idle accurately
  assert.deepEqual(await sync.inspectSessionState(bound), { alive: true, busy: true, idle: false });
  busyState = false;
  assert.deepEqual(await sync.inspectSessionState(bound), { alive: true, busy: false, idle: true });
});

test('6. handleDoorbell register enforces official-wake-only policy for Codex Desktop chats and preserves verified mapping on rollout mismatch', async (t) => {
  const dir = tmpDir(t, 'codex-wake-official-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const primaryRollout = writeRollout(dir, PRIMARY_THREAD);
  writeCodexStateDb(dir, [{ id: PRIMARY_THREAD, rollout_path: primaryRollout, source: 'vscode', name: 'Sample Agent' }]);
  writeCodexAgentRecords(dir, {
    [SAMPLE_AGENT]: { id: SAMPLE_AGENT, name: 'Sample Agent', runtime: 'codex', linkedSessionId: PRIMARY_THREAD, updatedAt: '2026-01-14T13:38:51.961Z' },
  });
  const env = { NLC_WAKE_NODE: process.execPath, HOME: dir, USERPROFILE: dir };
  const { service } = createCentralConnector({ homeDir: dir, stateRoot, env, plugsDirs: [PLUGS], disableWatchdog: true });

  // Caller-supplied custom wake command MUST be refused
  await assert.rejects(
    service.handleDoorbell('register', { agentId: SAMPLE_AGENT, command: process.execPath, args: ['-e', 'process.exit(0)'], plug: 'custom-codex' }),
    (e) => e.status === 400 && /only agentId/i.test(e.message),
  );

  // Official registration with { agentId } succeeds and writes codex-desktop-wake.cjs
  assert.deepEqual(await service.handleDoorbell('register', { agentId: SAMPLE_AGENT }), { ok: true, agentId: SAMPLE_AGENT });
  const saved = () => JSON.parse(fs.readFileSync(path.join(stateRoot, 'doorbell.json'), 'utf8')).agents[SAMPLE_AGENT];
  assert.equal(saved().plug, 'codex');
  assert.equal(saved().sessionId, PRIMARY_THREAD);
  assert.equal(saved().receiptFile, primaryRollout);
  assert.equal(path.basename(saved().args.at(-1)), 'codex-desktop-wake.cjs');

  // If rollout header is tampered/mismatched to a different thread, re-register refuses and prior verified entry is NOT corrupted with a foreign rollout
  const foreignId = crypto.randomUUID();
  fs.writeFileSync(primaryRollout, JSON.stringify({ type: 'session_meta', payload: { id: foreignId } }) + '\n');
  await assert.rejects(service.handleDoorbell('register', { agentId: SAMPLE_AGENT }), (e) => e.status === 400);
});

test('7. repeated Codex Desktop discovery/refresh makes 0 Central HTTP calls and supports NLC_NODE_HOST --run-wake-script fallback', async (t) => {
  const dir = tmpDir(t, 'codex-wake-nopoll-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  writeInstallationCred(dir);
  const freshRollout = writeRollout(dir, FRESH_THREAD);
  writeCodexStateDb(dir, [{ id: FRESH_THREAD, rollout_path: freshRollout, source: 'vscode', title: 'New Chat' }]);

  const codexSession = require(path.join(PLUGS, 'codex-desktop-session.cjs'));
  const codexWake = require(path.join(PLUGS, 'codex-desktop-wake.cjs'));

  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls++; throw new Error('Unexpected Central HTTP call'); };
  t.after(() => { globalThis.fetch = origFetch; });

  const baseNow = 2_000_000;
  for (const offsetSec of [0, 15, 30, 60, 300]) {
    const now = () => baseNow + offsetSec * 1000;
    codexSession.refreshAnswers({ homeDir: dir, env: {}, stateRoot, now });
    codexSession.sessionAgents({ homeDir: dir, env: {}, stateRoot });
    codexWake.listAgents({ homeDir: dir, env: {}, stateRoot });
  }
  assert.equal(fetchCalls, 0, 'Codex Desktop discovery/refresh must make 0 Central HTTP calls');

  // Fallback to NLC_NODE_HOST --run-wake-script when node is absent from PATH
  writeHeadlessWorker(dir, HEADLESS_WORKER);
  const fakeHost = path.join(dir, process.platform === 'win32' ? 'NLC Node Host.exe' : 'NLC Node Host');
  fs.writeFileSync(fakeHost, '');
  const noNodeEnv = { PATH: '', Path: '', NLC_WAKE_NODE_PLACES: '', NLC_NODE_HOST: fakeHost, HOME: dir, USERPROFILE: dir };
  const rows = codexPlug.desktop.agents({ homeDir: dir, env: noNodeEnv, stateRoot });
  const row = rows.find((r) => r.agentId === FRESH_THREAD);
  assert.ok(row, 'Codex Desktop chat must still register using NLC Node Host fallback');
  assert.equal(row.command, fakeHost);
  assert.equal(row.args[0], '--run-wake-script');
  assert.equal(path.basename(row.args[1]), 'codex-desktop-wake.cjs');
  assert.equal(row.timeoutMs, 45000, 'desktop wake Doorbell timeout must exceed pre-submit + send budgets');
  assert.equal(rows.some((r) => r.agentId === HEADLESS_WORKER), false, 'headlessWorkers must never emit --run-wake-script codex-headless-wake.cjs when node is absent');

  // Verify codex-desktop-wake.cjs exports main() AND runs cleanly via central-adapter --run-wake-script!
  assert.equal(typeof codexWake.main, 'function', 'codex-desktop-wake.cjs MUST export main for --run-wake-script');
  const pipePath = pipePathIn(dir);
  const mock = await startMockCodexPipe(t, pipePath);
  const stagedScript = path.join(stateRoot, 'doorbell', 'codex-desktop-wake.cjs');
  const { spawn } = require('node:child_process');
  const adapterBootstrap = `const { runAdapterMode } = require(${JSON.stringify(path.join(ROOT, 'lib', 'nlc-node', 'central-adapter.cjs'))}); runAdapterMode(['--run-wake-script', ${JSON.stringify(stagedScript)}]);`;
  const run = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', adapterBootstrap], {
      env: { ...process.env, HOME: dir, USERPROFILE: dir, CODEX_HOME: path.join(dir, '.codex'), NLC_NODE_STATE_ROOT: stateRoot, NLC_CODEX_APP_TOOLS_PIPE: pipePath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stderr }));
    child.stdin.end(JSON.stringify({ agentId: FRESH_THREAD, message: 'host-fallback wake check' }));
  });
  assert.equal(run.status, 0, `central-adapter --run-wake-script must exit 0: ${run.stderr}`);
  assert.ok(mock.calls.some((c) => c.method === 'tools/call' && c.params?.tool === 'send_message_to_thread' && c.params?.arguments?.prompt === 'host-fallback wake check'));
});

test('8. Reverse cross-runtime precedence: active Antigravity beats older/idle Codex Desktop both on cold first sync() and after applyBindingUpdates()', (t) => {
  const dir = tmpDir(t, 'codex-wake-revrt-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });

  // Idle Codex Desktop session from 16:05Z
  const idleCodexMs = Date.parse('2026-01-15T16:05:10.000Z');
  const primaryRollout = writeRollout(dir, PRIMARY_THREAD, { mtimeMs: idleCodexMs });
  writeCodexStateDb(dir, [{ id: PRIMARY_THREAD, rollout_path: primaryRollout, source: 'vscode', name: 'Sample Agent', updated_at_ms: idleCodexMs }]);
  writeCodexAgentRecords(dir, {
    [SAMPLE_AGENT]: { id: SAMPLE_AGENT, name: 'Sample Agent', runtime: 'codex', linkedSessionId: PRIMARY_THREAD, updatedAt: '2026-01-14T13:38:51.961Z' },
  });

  // Actively running Antigravity session at 16:26Z (newer .db-wal)
  const activeAgMs = Date.parse('2026-01-15T16:26:00.000Z');
  const agConvDir = path.join(dir, '.gemini', 'antigravity', 'conversations');
  fs.mkdirSync(agConvDir, { recursive: true });
  const agDb = path.join(agConvDir, OLD_AG_CONV + '.db');
  const agWal = agDb + '-wal';
  fs.writeFileSync(agDb, 'active-ag');
  fs.writeFileSync(agWal, 'active-wal-bytes');
  fs.utimesSync(agDb, new Date(activeAgMs), new Date(activeAgMs));
  fs.utimesSync(agWal, new Date(activeAgMs), new Date(activeAgMs));
  const agCreds = path.join(dir, '.gemini', 'config', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(agCreds, { recursive: true });
  fs.writeFileSync(path.join(agCreds, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: { [SAMPLE_AGENT]: { id: SAMPLE_AGENT, name: 'Sample Agent', runtime: 'antigravity', linkedSessionId: OLD_AG_CONV, updatedAt: '2026-01-15T16:20:00.000Z' } },
  }));

  const rawDoorbell = createDoorbell({ stateRoot });
  const sync = createDesktopAgentSync({
    doorbell: rawDoorbell,
    homeDir: dir,
    env: { NLC_WAKE_NODE: process.execPath, HOME: dir, USERPROFILE: dir },
    plugsDirs: [PLUGS],
    stateRoot,
    windowMs: 0,
    requireDiscovery: true,
  });

  // Cold first sync() (refreshAnswers writes codex-session-agents.json with wall-clock nowMs)
  sync.sync();
  let row = rawDoorbell.list().find((e) => e.agentId === SAMPLE_AGENT);
  assert.ok(row, 'Sample Agent must be registered');
  assert.equal(row.plug, 'antigravity', 'active Antigravity session MUST beat older/idle Codex Desktop thread on cold sync');
  assert.equal(row.sessionId, OLD_AG_CONV);

  // Verify codex sessionAgents() emits strictly true thread activity, NEVER wall-clock nowMs
  const codexSession = require(path.join(PLUGS, 'codex-desktop-session.cjs'));
  const codexRows = codexSession.sessionAgents({ homeDir: dir, env: {}, stateRoot });
  assert.equal(codexRows[0].updatedAt, idleCodexMs, 'sessionAgents updatedAt must equal true thread activity, never nowMs');

  // After applyBindingUpdates() with a fresh SSE push, active Antigravity must STILL beat idle Codex Desktop
  sync.applyBindingUpdates([{ sessionId: PRIMARY_THREAD, agentId: SAMPLE_AGENT, agentName: 'Sample Agent', at: '2026-01-15T16:25:00.000Z' }]);
  row = rawDoorbell.list().find((e) => e.agentId === SAMPLE_AGENT);
  assert.equal(row.plug, 'antigravity', 'active Antigravity session MUST still beat idle Codex Desktop after SSE applyBindingUpdates');
});

test('9. Re-continuing an agent in a second unarchived Codex Desktop thread evicts stale cache and wakes Thread 2 deterministically (never ambiguous)', async (t) => {
  const dir = tmpDir(t, 'codex-wake-recont-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const codexSession = require(path.join(PLUGS, 'codex-desktop-session.cjs'));

  const t1Ms = Date.parse('2026-01-15T10:00:00.000Z');
  const t2Ms = Date.parse('2026-01-15T12:00:00.000Z');
  const r1 = writeRollout(dir, PRIMARY_THREAD, { mtimeMs: t1Ms });
  const r2 = writeRollout(dir, SECOND_THREAD, { mtimeMs: t2Ms });
  writeCodexStateDb(dir, [
    { id: PRIMARY_THREAD, rollout_path: r1, source: 'vscode', name: 'Agent Old', updated_at_ms: t1Ms },
    { id: SECOND_THREAD, rollout_path: r2, source: 'vscode', name: 'Agent New', updated_at_ms: t2Ms },
  ]);

  // Step 1: Thread 1 was originally continued & cached in codex-session-agents.json
  writeCodexAgentRecords(dir, {
    [SAMPLE_AGENT]: { id: SAMPLE_AGENT, name: 'Sample Agent', runtime: 'codex', linkedSessionId: PRIMARY_THREAD, updatedAt: '2026-01-15T10:00:00.000Z' },
  });
  codexSession.refreshAnswers({ homeDir: dir, env: {}, stateRoot });
  assert.equal(codexSession.readAnswers(stateRoot)[PRIMARY_THREAD].agentId, SAMPLE_AGENT);

  // Step 2: User continues SAMPLE_AGENT in unarchived Thread 2 (Thread 1 remains unarchived in state_5.sqlite)
  writeCodexAgentRecords(dir, {
    [SAMPLE_AGENT]: { id: SAMPLE_AGENT, name: 'Sample Agent', runtime: 'codex', linkedSessionId: SECOND_THREAD, updatedAt: '2026-01-15T12:00:00.000Z' },
  });

  // Even BEFORE refreshAnswers runs, resolveLiveThread must deterministically pick Thread 2 (not ambiguous: true)
  const resolvedBeforeRefresh = await codexSession.resolveLiveThread(SAMPLE_AGENT, { homeDir: dir, env: {}, stateRoot });
  assert.equal(resolvedBeforeRefresh.ambiguous, false);
  assert.equal(resolvedBeforeRefresh.thread?.sessionId, SECOND_THREAD);

  // refreshAnswers must evict stale Thread 1 from codex-session-agents.json
  assert.equal(codexSession.refreshAnswers({ homeDir: dir, env: {}, stateRoot }), true);
  const afterCache = codexSession.readAnswers(stateRoot);
  assert.equal(afterCache[PRIMARY_THREAD], undefined, 'stale Thread 1 must be evicted from cache when Thread 2 takes over');
  assert.equal(afterCache[SECOND_THREAD].agentId, SAMPLE_AGENT);

  // Full wakeAgent routes deterministically to Thread 2
  const pipePath = pipePathIn(dir);
  const mock = await startMockCodexPipe(t, pipePath);
  const wakeRes = await codexSession.wakeAgent({ agentId: SAMPLE_AGENT, message: 'hello thread 2' }, { homeDir: dir, env: { NLC_CODEX_APP_TOOLS_PIPE: pipePath }, stateRoot });
  assert.deepEqual(wakeRes, { submitted: true, threadId: SECOND_THREAD });
  assert.ok(mock.calls.some((c) => c.method === 'tools/call' && c.params?.tool === 'send_message_to_thread' && c.params?.threadId === SECOND_THREAD));
});

test('10. openPipeClient attaches persistent error listener after connect so post-connect socket errors never crash the host process', async (t) => {
  const codexSession = require(path.join(PLUGS, 'codex-desktop-session.cjs'));
  const { EventEmitter } = require('node:events');
  let fakeSocket;
  const client = await codexSession.openPipeClient('fake-pipe', {
    connect() {
      fakeSocket = new EventEmitter();
      fakeSocket.destroyed = false;
      fakeSocket.write = () => true;
      fakeSocket.destroy = () => { fakeSocket.destroyed = true; };
      process.nextTick(() => fakeSocket.emit('connect'));
      return fakeSocket;
    },
  });

  let uncaught = null;
  const onUncaught = (err) => { uncaught = err; };
  process.once('uncaughtException', onUncaught);
  t.after(() => process.removeListener('uncaughtException', onUncaught));

  const pendingReq = client.request('tools/list', { threadStartKind: 'all' }, 5000);
  fakeSocket.emit('error', Object.assign(new Error('EPIPE first'), { code: 'EPIPE' }));
  // Second post-connect error MUST NOT throw uncaughtException!
  fakeSocket.emit('error', Object.assign(new Error('ECONNRESET second'), { code: 'ECONNRESET' }));
  await assert.rejects(pendingReq, /EPIPE/);
  assert.equal(uncaught, null, 'second post-connect socket error must never escape as uncaughtException');
  client.close();
});

test('11. liveDesktopThreads stat-gates WAL SQLite DB and re-stats after close so repeated calls skip reopening SQLite', (t) => {
  const dir = tmpDir(t, 'codex-wake-statgate-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const codexSession = require(path.join(PLUGS, 'codex-desktop-session.cjs'));
  codexSession._resetStateDbCache();

  const rollout = writeRollout(dir, PRIMARY_THREAD);
  const dbPath = writeCodexStateDb(dir, [{ id: PRIMARY_THREAD, rollout_path: rollout, source: 'vscode', name: 'Sample Agent' }], { wal: true });

  const first = codexSession.liveDesktopThreads({ homeDir: dir, env: {} });
  assert.equal(first.length, 1);
  assert.equal(codexSession._getStateDbOpenCount(), 1, 'first call opens SQLite once');

  // Repeated liveDesktopThreads / sessionAgents / refreshAnswers on unchanged WAL DB must NOT reopen SQLite
  for (let i = 0; i < 10; i++) {
    codexSession.liveDesktopThreads({ homeDir: dir, env: {} });
    codexSession.sessionAgents({ homeDir: dir, env: {}, stateRoot });
    codexSession.refreshAnswers({ homeDir: dir, env: {}, stateRoot });
  }
  assert.equal(codexSession._getStateDbOpenCount(), 1, 'unchanged WAL DB must remain at 1 SQLite open across repeated scans');

  // Modifying the DB invalidates the stat gate and re-opens once
  const db = new DatabaseSync(dbPath);
  const r2 = writeRollout(dir, FRESH_THREAD);
  db.prepare('INSERT INTO threads (id, rollout_path, created_at, updated_at, updated_at_ms, source, thread_source, title, name, cwd, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    FRESH_THREAD, r2, 1700000000, 1700000000, 1700000000000, 'vscode', 'user', 'Second', 'Second', dir, 0,
  );
  db.close();
  const after = codexSession.liveDesktopThreads({ homeDir: dir, env: {} });
  assert.equal(after.length, 2);
  assert.equal(codexSession._getStateDbOpenCount(), 2, 'mutated DB triggers exactly one fresh open');
});

test('12. state_6.sqlite supersedes state_5.sqlite on schema upgrade, and SQLITE_BUSY preserves existing Doorbell registrations', (t) => {
  const dir = tmpDir(t, 'codex-wake-upgrade-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const codexSession = require(path.join(PLUGS, 'codex-desktop-session.cjs'));
  codexSession._resetStateDbCache();

  const r5 = writeRollout(dir, PRIMARY_THREAD);
  const r6 = writeRollout(dir, FRESH_THREAD);
  writeCodexStateDb(dir, [{ id: PRIMARY_THREAD, rollout_path: r5, source: 'vscode', name: 'Old Schema 5' }], { filename: 'state_5.sqlite' });
  const db6Path = writeCodexStateDb(dir, [{ id: FRESH_THREAD, rollout_path: r6, source: 'vscode', name: 'New Schema 6' }], { filename: 'state_6.sqlite' });

  assert.equal(codexSession.stateDbFileOf({ homeDir: dir, env: {} }), db6Path, 'highest state_<N>.sqlite must beat state_5.sqlite');
  const env = { NLC_WAKE_NODE: process.execPath, HOME: dir, USERPROFILE: dir, NLC_CODEX_SQLITE_TIMEOUT_MS: '0' };
  const rawDoorbell = createDoorbell({ stateRoot });
  const sync = createDesktopAgentSync({ doorbell: rawDoorbell, homeDir: dir, env, plugsDirs: [PLUGS], stateRoot, windowMs: 0, requireDiscovery: true });
  sync.sync();
  assert.ok(rawDoorbell.list().some((e) => e.agentId === FRESH_THREAD && e.plug === 'codex'), 'state_6.sqlite thread must register on Doorbell');

  // Simulate cold SQLITE_BUSY lock: reset cache so liveDesktopThreads must open SQLite while another writer holds EXCLUSIVE lock
  codexSession._resetStateDbCache();
  const locker = new DatabaseSync(db6Path);
  try {
    locker.exec('BEGIN EXCLUSIVE;');
    sync.sync();
    assert.ok(rawDoorbell.list().some((e) => e.agentId === FRESH_THREAD && e.plug === 'codex'), 'SQLITE_BUSY must preserve existing Doorbell registrations rather than wiping them');
  } finally {
    try { locker.exec('ROLLBACK;'); } catch {}
    try { locker.close(); } catch {}
  }
});

test('13. Pre-submission timeout budget exits with notSubmitted=true and legacy Desktop Gateway Broker parity guard respects allow.json and CODEX_HOME', async (t) => {
  const dir = tmpDir(t, 'codex-wake-budget-');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  const codexSession = require(path.join(PLUGS, 'codex-desktop-session.cjs'));

  // Part A: hung pipe that accepts connection but never replies to tools/list hits preSubmitBudgetMs -> notSubmitted: true
  const hungPipe = pipePathIn(dir);
  const sockets = [];
  const hungServer = net.createServer((sock) => { sockets.push(sock); sock.on('error', () => {}); });
  await new Promise((resolve) => hungServer.listen(hungPipe, resolve));
  t.after(() => { for (const s of sockets) try { s.destroy(); } catch {} return new Promise((done) => hungServer.close(done)); });

  const startedAt = Date.now();
  await assert.rejects(
    codexSession.deliverToThread(PRIMARY_THREAD, 'bounded probe', {}, { pipes: [hungPipe, hungPipe], connectTimeoutMs: 150, probeTimeoutMs: 150, preSubmitBudgetMs: 250, sendTimeoutMs: 1000 }),
    (err) => err.notSubmitted === true,
  );
  assert.ok(Date.now() - startedAt < 2000, 'pre-submission probe must finish well inside Doorbell kill budget');

  // Part B: legacy Desktop Gateway Broker parity guard (honoring CODEX_HOME override)
  const customCodexHome = path.join(dir, 'custom-codex-home');
  const r1 = writeRollout(dir, PRIMARY_THREAD, { codexDir: customCodexHome });
  const r2 = writeRollout(dir, FRESH_THREAD, { codexDir: customCodexHome });
  writeCodexStateDb(dir, [
    { id: PRIMARY_THREAD, rollout_path: r1, source: 'vscode', name: 'Sample Agent' },
    { id: FRESH_THREAD, rollout_path: r2, source: 'vscode', name: 'Fresh' },
  ], { codexDir: customCodexHome });
  const hooksRuntimeDir = path.join(customCodexHome, 'hooks', 'nlc-central-runtime');
  fs.mkdirSync(hooksRuntimeDir, { recursive: true });
  const envFile = path.join(hooksRuntimeDir, 'runtime-env.json');
  fs.writeFileSync(envFile, JSON.stringify({ NLC_AGENTMAIL_PHASE1_ENABLED: '1', NLC_AGENTMAIL_PHASE1_CODEX_ENABLED: '1' }));
  fs.mkdirSync(path.join(stateRoot, 'doorbell'), { recursive: true });
  fs.writeFileSync(path.join(stateRoot, 'doorbell', 'allow.json'), JSON.stringify({ agents: [PRIMARY_THREAD] }));

  const env = { NLC_WAKE_NODE: process.execPath, HOME: dir, USERPROFILE: dir, CODEX_HOME: customCodexHome };
  let rows = codexPlug.desktop.agents({ homeDir: dir, env, stateRoot });
  assert.deepEqual(rows.map((r) => r.agentId), [PRIMARY_THREAD], 'when legacy Codex lane is active under CODEX_HOME, only doorbell/allow.json agents are offered');

  // When NLC_AGENTMAIL_PHASE1_CODEX_ENABLED="0", all Codex Desktop chats auto-register
  fs.writeFileSync(envFile, JSON.stringify({ NLC_AGENTMAIL_PHASE1_ENABLED: '1', NLC_AGENTMAIL_PHASE1_CODEX_ENABLED: '0' }));
  rows = codexPlug.desktop.agents({ homeDir: dir, env, stateRoot });
  assert.deepEqual(rows.map((r) => r.agentId).sort(), [PRIMARY_THREAD, FRESH_THREAD].sort(), 'when legacy Codex lane is disabled (0), all Codex Desktop chats auto-register');
});

test('14. codex fetchSessionBindings multi-profile 401 & auth-403 fallback + working-credential memory', async (t) => {
  const codexSession = require(path.join(PLUGS, 'codex-desktop-session.cjs'));
  const resetCache = () => {
    if (typeof codexSession._resetWorkingCredentialCache === 'function') codexSession._resetWorkingCredentialCache();
  };
  t.after(resetCache);
  const writeCred = (credDir, { token, digest }) => {
    fs.mkdirSync(credDir, { recursive: true });
    fs.writeFileSync(path.join(credDir, 'nlc-central-installation.json'), JSON.stringify({
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: token,
      localPrincipalDigest: digest,
    }));
  };

  // 401 fallback + working-credential memory
  {
    resetCache();
    const dir = tmpDir(t, 'codex-cred-401-');
    writeCred(path.join(dir, '.codex', 'nlc-central-v2', 'credentials'), { token: 'stale-codex-tok', digest: '1'.repeat(64) });
    writeCred(path.join(dir, '.nlc-work', 'nlc-central-v2', 'credentials'), { token: 'valid-work-tok', digest: '2'.repeat(64) });

    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ path: new URL(url).pathname, method: init.method, auth: init.headers.authorization });
      if (init.headers.authorization === 'Bearer stale-codex-tok') {
        return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ bindings: [{ sessionId: PRIMARY_THREAD, agentId: SAMPLE_AGENT }] }) };
    };

    const first = await codexSession.fetchSessionBindings([PRIMARY_THREAD], { homeDir: dir, env: {} }, fetchImpl);
    assert.deepEqual(first, { bindings: [{ sessionId: PRIMARY_THREAD, agentId: SAMPLE_AGENT }] });
    assert.deepEqual(calls, [
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer stale-codex-tok' },
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer valid-work-tok' },
    ], '401 must skip /roster and fall back to ~/.nlc-work');

    calls.length = 0;
    const second = await codexSession.fetchSessionBindings([PRIMARY_THREAD], { homeDir: dir, env: {} }, fetchImpl);
    assert.deepEqual(second, { bindings: [{ sessionId: PRIMARY_THREAD, agentId: SAMPLE_AGENT }] });
    assert.deepEqual(calls, [
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer valid-work-tok' },
    ], 'second call must use remembered working cred directly with 0 stale hits');
  }

  // Auth-403 fallback (skips /roster on source_credential_invalid)
  {
    resetCache();
    const dir = tmpDir(t, 'codex-cred-403-');
    writeCred(path.join(dir, '.codex', 'nlc-central-v2', 'credentials'), { token: 'revoked-codex-tok', digest: '3'.repeat(64) });
    writeCred(path.join(dir, '.nlc-work', 'nlc-central-v2', 'credentials'), { token: 'good-work-tok', digest: '4'.repeat(64) });

    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ path: new URL(url).pathname, method: init.method, auth: init.headers.authorization });
      if (init.headers.authorization === 'Bearer revoked-codex-tok') {
        return { ok: false, status: 403, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ bindings: [{ sessionId: PRIMARY_THREAD, agentId: SAMPLE_AGENT }] }) };
    };
    const res = await codexSession.fetchSessionBindings([PRIMARY_THREAD], { homeDir: dir, env: {} }, fetchImpl);
    assert.deepEqual(res, { bindings: [{ sessionId: PRIMARY_THREAD, agentId: SAMPLE_AGENT }] });
    assert.deepEqual(calls, [
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer revoked-codex-tok' },
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer good-work-tok' },
    ], 'auth-rejected 403 must skip /roster and fall back to ~/.nlc-work');
  }
});
