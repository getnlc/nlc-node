'use strict';
// Multi-chat Claude Desktop wake resolution via persistent hostSessionId across sessionId rotations.
// Verifies 3+ simultaneous open sidebar chats, fail-closed guards, 0-write idempotency, >24h rotation
// survival, incomplete transcript safety, and end-to-end Doorbell + mail receipt verification.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const PLUGS = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
const session = require(path.join(PLUGS, 'claude-desktop-session.cjs'));
const sessionBindings = require(path.join(PLUGS, 'session-bindings.cjs'));
const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
const { createDesktopAgentSync } = require('../../lib/nlc-node/desktop-agents.cjs');
const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const { createState } = require('../../lib/carrier-receiver-state.cjs');
const { markerFor, identity } = require('../../lib/agent-mail-memo-delivery.cjs');

const AGENT_A = '11111111-1111-4111-8111-111111111111';
const AGENT_B = '22222222-2222-4222-8222-222222222222';
const AGENT_C = '33333333-3333-4333-8333-333333333333';
const AGENT_D = '44444444-4444-4444-8444-444444444444';
const AGENT_Z = '55555555-5555-4555-8555-555555555555';
const SOURCE_ID = 'source_66666666-6666-4666-8666-666666666666';
const CONN_AGENT = 'connection-' + SOURCE_ID;

const S1_OLD = 'a1111111-1111-4111-8111-111111111111';
const S1_NEW = 'a2222222-2222-4222-8222-222222222222';
const S1_DUP = 'a3333333-3333-4333-8333-333333333333';
const S2 = 'b2222222-2222-4222-8222-222222222222';
const S3 = 'c3333333-3333-4333-8333-333333333333';
const S_B_LIVE = 'd4444444-4444-4444-8444-444444444444';
const S_DEAD_ORPHAN = 'e5555555-5555-4555-8555-555555555555';

const H1 = 'local_11111111-aaaa-4111-8111-111111111111';
const H2 = 'local_22222222-bbbb-4222-8222-222222222222';
const H3 = 'local_33333333-cccc-4333-8333-333333333333';
const H_B = 'local_44444444-dddd-4444-8444-444444444444';
const H_GONE = 'local_55555555-eeee-4555-8555-555555555555';

const TOKEN = 'peer-token-0123456789abcdef';
const hex = (n) => n.toString(16).padStart(64, '0');

function workspace(t, prefix = 'claude-multi-chat-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function socketPathIn(dir, tag) {
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\LOCAL\\cc-mc-' + tag + '-' + crypto.randomBytes(6).toString('hex')
    : path.join(dir, 'cc-mc-' + tag + '-' + crypto.randomBytes(4).toString('hex') + '.sock');
}

function writeLiveSession(dir, { pid, sessionId, hostSessionId, socketPath, name = 'Chat', status = 'idle', cwd = dir }) {
  const sessionsDir = path.join(dir, '.claude', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const procStart = '134419391583791121';
  const pidDomain = process.platform + ':multi-chat-test';
  fs.writeFileSync(path.join(sessionsDir, pid + '.json'), JSON.stringify({
    pid,
    sessionId,
    cwd,
    startedAt: 1797465558889,
    procStart,
    version: '2.1.355',
    peerProtocol: 1,
    kind: 'interactive',
    entrypoint: 'claude-desktop',
    hostSessionId,
    pidDomain,
    messagingSocketPath: socketPath,
    name,
    status,
  }));
  const digest = crypto.createHash('sha256').update(socketPath.toLowerCase()).digest('hex');
  fs.writeFileSync(path.join(sessionsDir, pid + '.' + digest + '.key'), JSON.stringify({
    peerToken: TOKEN,
    procStartFt: procStart,
    pidDomain,
  }));
}

function writeTranscript(dir, sessionId, initialLine = null) {
  const projectDir = path.join(dir, '.claude', 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(projectDir, { recursive: true });
  const file = path.join(projectDir, sessionId + '.jsonl');
  fs.writeFileSync(file, initialLine ? JSON.stringify(initialLine) + '\n' : '');
  return file;
}

function listenSocket(t, socketPath, { onFrame = null } = {}) {
  const received = [];
  let resolveNext;
  const next = new Promise((resolve) => { resolveNext = resolve; });
  const server = net.createServer((socket) => {
    let text = '';
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('end', () => {
      const [auth, rawFrame] = text.split('\n');
      let ok = false;
      try { ok = JSON.parse(auth).type === 'auth' && JSON.parse(auth).token === TOKEN; } catch { /* ignore */ }
      if (ok && rawFrame) {
        const frame = JSON.parse(rawFrame);
        received.push(frame);
        if (onFrame) onFrame(frame);
        resolveNext(frame);
      }
      socket.end();
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(socketPath, () => {
    t.after(() => new Promise((done) => server.close(done)));
    resolve({ received, next });
  }));
}

function writeCanonicalBindings(stateRoot, sessionsMap) {
  const file = path.join(stateRoot, 'doorbell', 'session-bindings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    version: 2,
    migratedLegacy: ['claude-session-agents.json', 'codex-session-agents.json'],
    sessions: sessionsMap,
  }));
  return file;
}

function writeDoorbellFile(stateRoot, agentsMap) {
  const file = path.join(stateRoot, 'doorbell.json');
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ agents: agentsMap }));
  return file;
}

function writeAgentRecords(dir, agentsMap) {
  const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credsDir, { recursive: true });
  const file = path.join(credsDir, 'agent-records.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, agents: agentsMap }));
  return file;
}

function writeInstallCred(dir, sourceId = SOURCE_ID) {
  const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credsDir, { recursive: true });
  fs.writeFileSync(path.join(credsDir, 'nlc-central-installation.json'), JSON.stringify({
    runtimeExchangeUrl: 'https://central.example/runtime/event',
    runtimeInstallationToken: 'tok-test',
    localPrincipalDigest: 'a'.repeat(64),
    sourceId,
  }));
}

function spawnAliveHelper(t) {
  const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { child.kill(); } catch { /* exited */ } });
  return child.pid;
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

// Scenario 1: 3-chat rotation heal (permanent agent)
test('Scenario 1: 3 simultaneous open chats heal rotated permanent agent via hostSessionId with 0 HTTP calls and 0-write idempotency', async (t) => {
  const dir = workspace(t);
  const state = path.join(dir, 'state');
  const sock1 = socketPathIn(dir, 's1');
  const sock2 = socketPathIn(dir, 's2');
  const sock3 = socketPathIn(dir, 's3');
  const srv1 = await listenSocket(t, sock1);
  const srv2 = await listenSocket(t, sock2);
  const srv3 = await listenSocket(t, sock3);

  writeLiveSession(dir, { pid: 10001, sessionId: S1_NEW, hostSessionId: H1, socketPath: sock1, name: 'Chat 1' });
  writeLiveSession(dir, { pid: 10002, sessionId: S2, hostSessionId: H2, socketPath: sock2, name: 'Chat 2' });
  writeLiveSession(dir, { pid: 10003, sessionId: S3, hostSessionId: H3, socketPath: sock3, name: 'Chat 3' });
  const t1Old = writeTranscript(dir, S1_OLD);
  const t1New = writeTranscript(dir, S1_NEW);
  writeTranscript(dir, S2);
  writeTranscript(dir, S3);

  const nowMs = 5_000_000;
  const bindingsPath = writeCanonicalBindings(state, {
    [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', agentName: 'Alpha', hostSessionId: H1, at: nowMs - 10_000 },
    [S2]: { agentId: AGENT_B, runtime: 'claude', agentName: 'Beta', hostSessionId: H2, at: nowMs - 10_000 },
    [S3]: { agentId: AGENT_C, runtime: 'claude', agentName: 'Gamma', hostSessionId: H3, at: nowMs - 10_000 },
  });
  writeDoorbellFile(state, {
    [AGENT_A]: { command: process.execPath, args: ['wake'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: S1_OLD, receiptFile: t1Old, registeredAt: '2026-12-20T00:00:00.000Z' },
  });

  // 1a) sessionAgents() resolves all 3 chats cleanly with zero multi-chat ambiguity.
  const listed = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true });
  const byAgent = new Map(listed.map((r) => [r.agentId, r]));
  assert.equal(listed.length, 3);
  assert.equal(byAgent.get(AGENT_A)?.sessionId, S1_NEW);
  assert.equal(byAgent.get(AGENT_A)?.receiptFile, t1New);
  assert.equal(byAgent.get(AGENT_B)?.sessionId, S2);
  assert.equal(byAgent.get(AGENT_C)?.sessionId, S3);

  // unboundSessionIds() and inspectSessions() agree with healed mapping.
  assert.deepEqual(session.unboundSessionIds({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true }), []);
  const inspected = session.inspectSessions({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true, now: () => nowMs });
  assert.equal(inspected.find((r) => r.sessionId === S1_NEW)?.agentId, AGENT_A);

  // 1b) refreshAnswers() auto-heals session-bindings.json in place and evicts dead S1_OLD; second call does 0 disk writes.
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true, now: () => nowMs }), true);
  const healed = session.readAnswers(state);
  assert.equal(healed[S1_OLD], undefined, 'stale dead S1_OLD must be evicted on hostSessionId heal');
  assert.equal(healed[S1_NEW]?.agentId, AGENT_A);
  assert.equal(healed[S1_NEW]?.hostSessionId, H1);
  assert.equal(healed[S1_NEW]?.agentName, 'Alpha');

  const fixedDate = new Date('2026-12-20T00:00:00.000Z');
  fs.utimesSync(bindingsPath, fixedDate, fixedDate);
  const mtimeBefore = fs.statSync(bindingsPath).mtimeMs;
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true, now: () => nowMs + 60_000 }), false);
  assert.equal(fs.statSync(bindingsPath).mtimeMs, mtimeBefore, 'subsequent refreshAnswers must perform 0 disk writes');

  // 1c) Reset session-bindings.json to pre-heal state and prove wakeAgent() wakes S1_NEW with 0 Central HTTP calls,
  //     heals both session-bindings.json and doorbell.json, and leaves Chat2/Chat3 untouched.
  writeCanonicalBindings(state, {
    [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', agentName: 'Alpha', hostSessionId: H1, at: nowMs - 10_000 },
    [S2]: { agentId: AGENT_B, runtime: 'claude', agentName: 'Beta', hostSessionId: H2, at: nowMs - 10_000 },
    [S3]: { agentId: AGENT_C, runtime: 'claude', agentName: 'Gamma', hostSessionId: H3, at: nowMs - 10_000 },
  });
  let httpCalls = 0;
  const woke = await session.wakeAgent(
    { agentId: AGENT_A, message: 'wake chat1 after rotation' },
    { homeDir: dir, env: {}, stateRoot: state },
    { isAlive: () => true, now: () => nowMs, fetchBindings: async () => { httpCalls++; return null; } },
  );
  assert.equal(woke.submitted, true);
  assert.equal(httpCalls, 0, 'wakeAgent must resolve via hostSessionId with 0 Central HTTP calls');
  const frame1 = await srv1.next;
  assert.equal(frame1.session_id, S1_NEW);
  assert.equal(frame1.message.content, 'wake chat1 after rotation');
  assert.equal(srv2.received.length, 0, 'Chat 2 must receive 0 socket frames');
  assert.equal(srv3.received.length, 0, 'Chat 3 must receive 0 socket frames');

  const afterWakeBindings = session.readAnswers(state);
  assert.equal(afterWakeBindings[S1_OLD], undefined);
  assert.equal(afterWakeBindings[S1_NEW]?.agentId, AGENT_A);
  assert.equal(afterWakeBindings[S1_NEW]?.hostSessionId, H1);
  const doorbellAfter = JSON.parse(fs.readFileSync(path.join(state, 'doorbell.json'), 'utf8'));
  assert.equal(doorbellAfter.agents[AGENT_A].sessionId, S1_NEW);
  assert.equal(doorbellAfter.agents[AGENT_A].receiptFile, t1New);
});

// Scenario 2: 3-chat rotation heal (connection-<thisSourceId>)
test('Scenario 2: 3 simultaneous open chats heal rotated connection-<sourceId> via hostSessionId even with sessions.length === 3', async (t) => {
  const dir = workspace(t);
  const state = path.join(dir, 'state');
  writeInstallCred(dir, SOURCE_ID);
  const sock1 = socketPathIn(dir, 'c1');
  const sock2 = socketPathIn(dir, 'c2');
  const sock3 = socketPathIn(dir, 'c3');
  const srv1 = await listenSocket(t, sock1);
  const srv2 = await listenSocket(t, sock2);
  const srv3 = await listenSocket(t, sock3);

  writeLiveSession(dir, { pid: 10011, sessionId: S1_NEW, hostSessionId: H1, socketPath: sock1, name: 'Connected Card' });
  writeLiveSession(dir, { pid: 10012, sessionId: S2, hostSessionId: H2, socketPath: sock2, name: 'Bound Card' });
  writeLiveSession(dir, { pid: 10013, sessionId: S3, hostSessionId: H3, socketPath: sock3, name: 'Unbound Card' });

  writeCanonicalBindings(state, {
    [S1_OLD]: { agentId: CONN_AGENT, runtime: 'claude', hostSessionId: H1, at: 5_000_000 },
    [S2]: { agentId: AGENT_B, runtime: 'claude', hostSessionId: H2, at: 5_000_000 },
  });

  const listed = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true });
  const byAgent = new Map(listed.map((r) => [r.agentId, r]));
  assert.equal(byAgent.get(CONN_AGENT)?.sessionId, S1_NEW, 'connection-<sourceId> resolves via hostSessionId with 3 open chats');
  assert.equal(byAgent.get(AGENT_B)?.sessionId, S2);
  assert.equal(listed.length, 2, 'Chat 3 remains unbound');
  assert.deepEqual(session.unboundSessionIds({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true }), [S3]);

  let httpCalls = 0;
  const woke = await session.wakeAgent(
    { agentId: CONN_AGENT, message: 'wake connection agent in 3-chat' },
    { homeDir: dir, env: {}, stateRoot: state },
    { isAlive: () => true, fetchBindings: async () => { httpCalls++; return null; } },
  );
  assert.equal(woke.submitted, true);
  assert.equal(httpCalls, 0);
  const frame1 = await srv1.next;
  assert.equal(frame1.session_id, S1_NEW);
  assert.equal(frame1.message.content, 'wake connection agent in 3-chat');
  assert.equal(srv2.received.length, 0);
  assert.equal(srv3.received.length, 0);
});

// Scenario 3: Fail-closed when >1 live <pid>.json share the same hostSessionId
test('Scenario 3: fail-closed when >1 live sessions share hostSessionId while explicit sessionId binding still works', async (t) => {
  const dir = workspace(t);
  const state = path.join(dir, 'state');
  const sock1a = socketPathIn(dir, 'd1a');
  const sock1b = socketPathIn(dir, 'd1b');
  const sock2 = socketPathIn(dir, 'd2');
  const srv1a = await listenSocket(t, sock1a);
  const srv1b = await listenSocket(t, sock1b);
  await listenSocket(t, sock2);

  writeLiveSession(dir, { pid: 10021, sessionId: S1_NEW, hostSessionId: H1, socketPath: sock1a, name: 'Dup A' });
  writeLiveSession(dir, { pid: 10022, sessionId: S1_DUP, hostSessionId: H1, socketPath: sock1b, name: 'Dup B' });
  writeLiveSession(dir, { pid: 10023, sessionId: S2, hostSessionId: H2, socketPath: sock2, name: 'Chat 3' });

  writeCanonicalBindings(state, {
    [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H1, at: 5_000_000 },
    [S2]: { agentId: AGENT_B, runtime: 'claude', hostSessionId: H2, at: 5_000_000 },
  });

  const listed = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true });
  assert.deepEqual(listed.map((r) => r.agentId), [AGENT_B], 'neither duplicate H1 session may match AgentA');
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true, now: () => 5_001_000 }), false, 'nothing auto-healed when >1 live share H1');
  assert.equal(session.readAnswers(state)[S1_NEW], undefined);
  assert.equal(session.readAnswers(state)[S1_DUP], undefined);

  await assert.rejects(
    session.wakeAgent({ agentId: AGENT_A, message: 'must fail closed' }, { homeDir: dir, env: {}, stateRoot: state }, { isAlive: () => true, fetchBindings: async () => null }),
    (err) => err.notSubmitted === true,
  );
  assert.equal(srv1a.received.length, 0);
  assert.equal(srv1b.received.length, 0);

  // Explicit sessionId binding on one of the duplicate-H1 sessions still resolves and wakes cleanly.
  writeAgentRecords(dir, {
    [AGENT_D]: { id: AGENT_D, runtime: 'claude', linkedSessionId: S1_NEW, updatedAt: new Date(5_002_000).toISOString() },
  });
  const wokeExplicit = await session.wakeAgent(
    { agentId: AGENT_D, message: 'explicit binding still wins' },
    { homeDir: dir, env: {}, stateRoot: state },
    { isAlive: () => true, fetchBindings: async () => null },
  );
  assert.equal(wokeExplicit.submitted, true);
  // Also fail closed when stored session-bindings.json has conflicting permanent agentIds for the same hostSessionId,
  // or when two distinct live hostSessionIds map to the same agentId with no explicit live session.
  const dirConflict = workspace(t, 'claude-s3-conflict-');
  const stateConflict = path.join(dirConflict, 'state');
  writeLiveSession(dirConflict, { pid: 10024, sessionId: S1_NEW, hostSessionId: H1, socketPath: socketPathIn(dirConflict, 'cf1') });
  writeLiveSession(dirConflict, { pid: 10025, sessionId: S2, hostSessionId: H2, socketPath: socketPathIn(dirConflict, 'cf2') });
  writeLiveSession(dirConflict, { pid: 10026, sessionId: S3, hostSessionId: H3, socketPath: socketPathIn(dirConflict, 'cf3') });
  writeCanonicalBindings(stateConflict, {
    [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H1, at: 5_000_000 },
    [S_DEAD_ORPHAN]: { agentId: AGENT_D, runtime: 'claude', hostSessionId: H1, at: 5_000_000 },
    [S3]: { agentId: AGENT_C, runtime: 'claude', hostSessionId: H3, at: 5_000_000 },
  });
  assert.deepEqual(session.sessionAgents({ homeDir: dirConflict, env: {}, stateRoot: stateConflict, isAlive: () => true }).map((r) => r.agentId), [AGENT_C]);

  // Two distinct live hostSessionIds (H1 and H2) both stored for AGENT_A -> ambiguous: true, excluded, no auto-heal.
  writeCanonicalBindings(stateConflict, {
    [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H1, at: 5_000_000 },
    [S_DEAD_ORPHAN]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H2, at: 5_000_000 },
    [S3]: { agentId: AGENT_C, runtime: 'claude', hostSessionId: H3, at: 5_000_000 },
  });
  const ambigRes = await session.resolveLiveSession(AGENT_A, { homeDir: dirConflict, env: {}, stateRoot: stateConflict }, { isAlive: () => true, fetchBindings: async () => null });
  assert.equal(ambigRes.ambiguous, true);
  assert.equal(ambigRes.record, null);
  assert.deepEqual(session.sessionAgents({ homeDir: dirConflict, env: {}, stateRoot: stateConflict, isAlive: () => true }).map((r) => r.agentId), [AGENT_C]);
  assert.equal(session.refreshAnswers({ homeDir: dirConflict, env: {}, stateRoot: stateConflict, isAlive: () => true, now: () => 5_001_000 }), false);
});

// Scenario 4: Fail-closed when rotated live sessionId is already explicitly bound to a DIFFERENT permanent agent
test('Scenario 4: explicit binding to another permanent agent wins across agent-records.json, session-bindings.json, and doorbell.json', async (t) => {
  const setupThreeChats = async (tag) => {
    const dir = workspace(t, 'claude-s4-' + tag + '-');
    const state = path.join(dir, 'state');
    const sock1 = socketPathIn(dir, tag + '1');
    const sock2 = socketPathIn(dir, tag + '2');
    const sock3 = socketPathIn(dir, tag + '3');
    const srv1 = await listenSocket(t, sock1);
    await listenSocket(t, sock2);
    await listenSocket(t, sock3);
    writeLiveSession(dir, { pid: 10031, sessionId: S1_NEW, hostSessionId: H1, socketPath: sock1 });
    writeLiveSession(dir, { pid: 10032, sessionId: S2, hostSessionId: H2, socketPath: sock2 });
    writeLiveSession(dir, { pid: 10033, sessionId: S3, hostSessionId: H3, socketPath: sock3 });
    return { dir, state, srv1 };
  };

  // 4a) agent-records.json binds S1_NEW -> AGENT_D
  {
    const { dir, state, srv1 } = await setupThreeChats('ar');
    writeCanonicalBindings(state, {
      [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H1, at: 5_000_000 },
      [S2]: { agentId: AGENT_B, runtime: 'claude', hostSessionId: H2, at: 5_000_000 },
      [S3]: { agentId: AGENT_C, runtime: 'claude', hostSessionId: H3, at: 5_000_000 },
    });
    writeAgentRecords(dir, {
      [AGENT_D]: { id: AGENT_D, runtime: 'claude', linkedSessionId: S1_NEW, updatedAt: new Date(5_001_000).toISOString() },
    });
    const listed = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true });
    assert.equal(listed.some((r) => r.agentId === AGENT_A), false, 'hostSessionId must not steal S1_NEW from agent-records.json');
    assert.equal(listed.find((r) => r.agentId === AGENT_D)?.sessionId, S1_NEW);
    await assert.rejects(
      session.wakeAgent({ agentId: AGENT_A, message: 'no steal' }, { homeDir: dir, env: {}, stateRoot: state }, { isAlive: () => true, fetchBindings: async () => null }),
      (err) => err.notSubmitted === true,
    );
    assert.equal(srv1.received.length, 0);
  }

  // 4b) session-bindings.json binds S1_NEW -> AGENT_D (Claude runtime AND foreign non-Claude runtime)
  for (const rt of ['claude', 'codex']) {
    const { dir, state, srv1 } = await setupThreeChats('sb-' + rt);
    writeCanonicalBindings(state, {
      [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H1, at: 5_000_000 },
      [S1_NEW]: { agentId: AGENT_D, runtime: rt, at: 5_001_000 },
      [S2]: { agentId: AGENT_B, runtime: 'claude', hostSessionId: H2, at: 5_000_000 },
      [S3]: { agentId: AGENT_C, runtime: 'claude', hostSessionId: H3, at: 5_000_000 },
    });
    const listed = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true });
    assert.equal(listed.some((r) => r.agentId === AGENT_A), false, `hostSessionId must not steal S1_NEW from ${rt} session-bindings.json`);
    if (rt === 'claude') assert.equal(listed.find((r) => r.agentId === AGENT_D)?.sessionId, S1_NEW);
    await assert.rejects(
      session.wakeAgent({ agentId: AGENT_A, message: 'no steal' }, { homeDir: dir, env: {}, stateRoot: state }, { isAlive: () => true, fetchBindings: async () => null }),
      (err) => err.notSubmitted === true,
    );
    assert.equal(srv1.received.length, 0);
  }

  // 4c) doorbell.json binds S1_NEW -> AGENT_D
  {
    const { dir, state, srv1 } = await setupThreeChats('db');
    writeCanonicalBindings(state, {
      [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H1, at: 5_000_000 },
      [S2]: { agentId: AGENT_B, runtime: 'claude', hostSessionId: H2, at: 5_000_000 },
      [S3]: { agentId: AGENT_C, runtime: 'claude', hostSessionId: H3, at: 5_000_000 },
    });
    writeDoorbellFile(state, {
      [AGENT_D]: { command: process.execPath, args: ['wake'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: S1_NEW, registeredAt: '2026-12-20T00:00:00.000Z' },
    });
    const listed = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true });
    assert.equal(listed.some((r) => r.agentId === AGENT_A), false, 'hostSessionId must not steal S1_NEW from doorbell.json');
    assert.equal(listed.find((r) => r.agentId === AGENT_D)?.sessionId, S1_NEW);
    await assert.rejects(
      session.wakeAgent({ agentId: AGENT_A, message: 'no steal' }, { homeDir: dir, env: {}, stateRoot: state }, { isAlive: () => true, fetchBindings: async () => null }),
      (err) => err.notSubmitted === true,
    );
    assert.equal(srv1.received.length, 0);
  }

  // 4d) agent-records.json binds S1_NEW to a non-Claude runtime (e.g. codex) -> hostSessionId MUST NOT steal S1_NEW
  {
    const { dir, state, srv1 } = await setupThreeChats('ar-codex');
    writeCanonicalBindings(state, {
      [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H1, at: 5_000_000 },
      [S2]: { agentId: AGENT_B, runtime: 'claude', hostSessionId: H2, at: 5_000_000 },
      [S3]: { agentId: AGENT_C, runtime: 'claude', hostSessionId: H3, at: 5_000_000 },
    });
    writeAgentRecords(dir, {
      [AGENT_D]: { id: AGENT_D, runtime: 'codex', linkedSessionId: S1_NEW, updatedAt: new Date(5_001_000).toISOString() },
    });
    const listed = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true });
    assert.equal(listed.some((r) => r.agentId === AGENT_A), false, 'hostSessionId must not steal S1_NEW from non-Claude agent-records.json entry');
    assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true, now: () => 5_002_000 }), false);
    await assert.rejects(
      session.wakeAgent({ agentId: AGENT_A, message: 'no steal codex' }, { homeDir: dir, env: {}, stateRoot: state }, { isAlive: () => true, fetchBindings: async () => null }),
      (err) => err.notSubmitted === true,
    );
    assert.equal(srv1.received.length, 0);
  }
});

// Scenario 5: Target agentId already explicitly bound to live S_B/H_B while unbound live session carries old H1
test('Scenario 5: explicit live session S_B wins cleanly without false ambiguity when unbound live session carries agent old hostSessionId', async (t) => {
  const dir = workspace(t);
  const state = path.join(dir, 'state');
  const sockA = socketPathIn(dir, 'oldh');
  const sockB = socketPathIn(dir, 'explicitb');
  const sockC = socketPathIn(dir, 'chatc');
  const srvA = await listenSocket(t, sockA);
  const srvB = await listenSocket(t, sockB);
  const srvC = await listenSocket(t, sockC);

  writeLiveSession(dir, { pid: 10041, sessionId: S1_NEW, hostSessionId: H1, socketPath: sockA, name: 'Old Host Card' });
  writeLiveSession(dir, { pid: 10042, sessionId: S_B_LIVE, hostSessionId: H_B, socketPath: sockB, name: 'Explicit Live Card' });
  writeLiveSession(dir, { pid: 10043, sessionId: S3, hostSessionId: H3, socketPath: sockC, name: 'Chat C' });

  writeCanonicalBindings(state, {
    [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H1, at: 4_000_000 },
    [S_B_LIVE]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H_B, at: 5_000_000 },
    [S3]: { agentId: AGENT_C, runtime: 'claude', hostSessionId: H3, at: 5_000_000 },
  });

  const listed = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true });
  const rowA = listed.find((r) => r.agentId === AGENT_A);
  assert.ok(rowA, 'AgentA must resolve cleanly without false ambiguity');
  assert.equal(rowA.sessionId, S_B_LIVE);

  const resolved = await session.resolveLiveSession(AGENT_A, { homeDir: dir, env: {}, stateRoot: state }, { isAlive: () => true, fetchBindings: async () => null });
  assert.equal(resolved.ambiguous, false);
  assert.equal(resolved.record?.sessionId, S_B_LIVE);

  const woke = await session.wakeAgent(
    { agentId: AGENT_A, message: 'explicit live wins' },
    { homeDir: dir, env: {}, stateRoot: state },
    { isAlive: () => true, fetchBindings: async () => null },
  );
  assert.equal(woke.submitted, true);
  assert.equal((await srvB.next).message.content, 'explicit live wins');
  assert.equal(srvA.received.length, 0);
  assert.equal(srvC.received.length, 0);
});

// Scenario 6: Backfill + 0-write idempotency + >24h rotation survival
test('Scenario 6: backfills missing hostSessionId with 0-write idempotency and heals >24h dead entry before pruning', async (t) => {
  // 6a) Backfill from pre-existing session-bindings.json (no hostSessionId) and doorbell.json, then 0 disk writes
  const dir = workspace(t);
  const state = path.join(dir, 'state');
  writeLiveSession(dir, { pid: 10051, sessionId: S1_NEW, hostSessionId: H1, socketPath: socketPathIn(dir, 'bf1') });
  writeLiveSession(dir, { pid: 10052, sessionId: S2, hostSessionId: H2, socketPath: socketPathIn(dir, 'bf2') });
  writeLiveSession(dir, { pid: 10053, sessionId: S3, hostSessionId: H3, socketPath: socketPathIn(dir, 'bf3') });

  const nowMs = 10_000_000;
  const bindingsPath = writeCanonicalBindings(state, {
    [S1_NEW]: { agentId: AGENT_A, runtime: 'claude', at: nowMs - 1000 },
    [S3]: { agentId: AGENT_C, runtime: 'claude', hostSessionId: H3, at: nowMs - 1000 },
  });
  writeDoorbellFile(state, {
    [AGENT_B]: { command: process.execPath, args: ['wake'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: S2, registeredAt: '2026-12-20T00:00:00.000Z' },
  });

  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true, now: () => nowMs }), true);
  const afterBackfill = session.readAnswers(state);
  assert.equal(afterBackfill[S1_NEW]?.hostSessionId, H1, 'session-bindings.json entry backfilled with hostSessionId');
  assert.equal(afterBackfill[S2]?.agentId, AGENT_B);
  assert.equal(afterBackfill[S2]?.hostSessionId, H2, 'doorbell.json entry backfilled with hostSessionId');

  const fixed = new Date('2026-12-20T00:00:00.000Z');
  fs.utimesSync(bindingsPath, fixed, fixed);
  const mtimeBefore = fs.statSync(bindingsPath).mtimeMs;
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true, now: () => nowMs + 10_000 }), false);
  assert.equal(fs.statSync(bindingsPath).mtimeMs, mtimeBefore, 'second refreshAnswers performs 0 disk writes');

  // 6b) resolveLiveSession also backfills missing hostSessionId once and then performs 0 disk writes
  const dir2 = workspace(t);
  const state2 = path.join(dir2, 'state');
  writeLiveSession(dir2, { pid: 10054, sessionId: S1_NEW, hostSessionId: H1, socketPath: socketPathIn(dir2, 'r1') });
  writeLiveSession(dir2, { pid: 10055, sessionId: S2, hostSessionId: H2, socketPath: socketPathIn(dir2, 'r2') });
  writeLiveSession(dir2, { pid: 10056, sessionId: S3, hostSessionId: H3, socketPath: socketPathIn(dir2, 'r3') });
  const bindingsPath2 = writeCanonicalBindings(state2, {
    [S1_NEW]: { agentId: AGENT_A, runtime: 'claude', at: nowMs - 1000 },
  });
  const r1 = await session.resolveLiveSession(AGENT_A, { homeDir: dir2, env: {}, stateRoot: state2 }, { isAlive: () => true, now: () => nowMs });
  assert.equal(r1.record?.sessionId, S1_NEW);
  assert.equal(session.readAnswers(state2)[S1_NEW]?.hostSessionId, H1, 'resolveLiveSession backfills hostSessionId');
  fs.utimesSync(bindingsPath2, fixed, fixed);
  const mtimeBefore2 = fs.statSync(bindingsPath2).mtimeMs;
  const r2 = await session.resolveLiveSession(AGENT_A, { homeDir: dir2, env: {}, stateRoot: state2 }, { isAlive: () => true, now: () => nowMs + 10_000 });
  assert.equal(r2.record?.sessionId, S1_NEW);
  assert.equal(fs.statSync(bindingsPath2).mtimeMs, mtimeBefore2, 'second resolveLiveSession performs 0 disk writes');

  // 6c) >24h-old dead entry heals via hostSessionId BEFORE >24h dead-session pruning deletes it
  const dir3 = workspace(t);
  const state3 = path.join(dir3, 'state');
  writeLiveSession(dir3, { pid: 10057, sessionId: S1_NEW, hostSessionId: H1, socketPath: socketPathIn(dir3, 'old1') });
  writeLiveSession(dir3, { pid: 10058, sessionId: S2, hostSessionId: H2, socketPath: socketPathIn(dir3, 'old2') });
  writeLiveSession(dir3, { pid: 10059, sessionId: S3, hostSessionId: H3, socketPath: socketPathIn(dir3, 'old3') });
  const staleAt = 1_000_000;
  const futureNow = staleAt + 48 * 3600 * 1000;
  writeCanonicalBindings(state3, {
    [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H1, at: staleAt },
    [S_DEAD_ORPHAN]: { agentId: AGENT_Z, runtime: 'claude', hostSessionId: H_GONE, at: staleAt },
    [S2]: { agentId: AGENT_B, runtime: 'claude', hostSessionId: H2, at: staleAt },
    [S3]: { agentId: AGENT_C, runtime: 'claude', hostSessionId: H3, at: staleAt },
  });
  assert.equal(session.refreshAnswers({ homeDir: dir3, env: {}, stateRoot: state3, isAlive: () => true, now: () => futureNow }), true);
  const survived = session.readAnswers(state3);
  assert.equal(survived[S1_NEW]?.agentId, AGENT_A, '>24h dead entry must heal via hostSessionId before pruning');
  assert.equal(survived[S1_NEW]?.hostSessionId, H1);
  assert.equal(survived[S1_OLD], undefined, 'old rotated S1_OLD evicted');
  assert.equal(survived[S_DEAD_ORPHAN], undefined, 'unmatched >24h dead orphan pruned');

  // 6d) applyBindingUpdates attaches hostSessionId from matching unique live session and clears stale dead entries sharing that hostSessionId for another agentId.
  const dir4 = workspace(t);
  const state4 = path.join(dir4, 'state');
  writeLiveSession(dir4, { pid: 10060, sessionId: S1_NEW, hostSessionId: H1, socketPath: socketPathIn(dir4, 'ab1') });
  writeCanonicalBindings(state4, {
    [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H1, at: 4_000_000 },
  });
  const applied = session.applyBindingUpdates(state4, { sessionId: S1_NEW, agentId: AGENT_D, agentName: 'Delta' }, { homeDir: dir4, env: {}, isAlive: () => true, now: () => 5_000_000 });
  assert.equal(applied.changed, true);
  const afterApply = session.readAnswers(state4);
  assert.equal(afterApply[S1_NEW]?.agentId, AGENT_D);
  assert.equal(afterApply[S1_NEW]?.hostSessionId, H1, 'applyBindingUpdates attaches hostSessionId from live session');
  assert.equal(afterApply[S1_OLD], undefined, 'stale dead entry sharing H1 for another agentId cleared');
});

// Scenario 7: Incomplete transcript safety
test('Scenario 7: incomplete transcript heals session-bindings and delivers over socket while refusing mismatched doorbell pair until new jsonl exists', async (t) => {
  const dir = workspace(t);
  const state = path.join(dir, 'state');
  const sock1 = socketPathIn(dir, 't1');
  const sock2 = socketPathIn(dir, 't2');
  const sock3 = socketPathIn(dir, 't3');
  const srv1 = await listenSocket(t, sock1);
  await listenSocket(t, sock2);
  await listenSocket(t, sock3);

  writeLiveSession(dir, { pid: 10061, sessionId: S1_NEW, hostSessionId: H1, socketPath: sock1 });
  writeLiveSession(dir, { pid: 10062, sessionId: S2, hostSessionId: H2, socketPath: sock2 });
  writeLiveSession(dir, { pid: 10063, sessionId: S3, hostSessionId: H3, socketPath: sock3 });
  const t1Old = writeTranscript(dir, S1_OLD);
  // Intentionally do NOT create <S1_NEW>.jsonl yet!

  writeCanonicalBindings(state, {
    [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', hostSessionId: H1, at: 5_000_000 },
    [S2]: { agentId: AGENT_B, runtime: 'claude', hostSessionId: H2, at: 5_000_000 },
    [S3]: { agentId: AGENT_C, runtime: 'claude', hostSessionId: H3, at: 5_000_000 },
  });
  writeDoorbellFile(state, {
    [AGENT_A]: { command: process.execPath, args: ['wake'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: S1_OLD, receiptFile: t1Old, registeredAt: '2026-12-20T00:00:00.000Z' },
  });

  let httpCalls = 0;
  const woke = await session.wakeAgent(
    { agentId: AGENT_A, message: 'deliver before jsonl exists' },
    { homeDir: dir, env: {}, stateRoot: state },
    { isAlive: () => true, fetchBindings: async () => { httpCalls++; return null; } },
  );
  assert.equal(woke.submitted, true);
  assert.equal(httpCalls, 0);
  assert.equal((await srv1.next).message.content, 'deliver before jsonl exists');

  // session-bindings.json IS healed to S1_NEW, while doorbell.json MUST NOT pair S1_NEW with <S1_OLD>.jsonl.
  assert.equal(session.readAnswers(state)[S1_NEW]?.agentId, AGENT_A);
  assert.equal(session.readAnswers(state)[S1_NEW]?.hostSessionId, H1);
  const dbBefore = JSON.parse(fs.readFileSync(path.join(state, 'doorbell.json'), 'utf8'));
  assert.equal(dbBefore.agents[AGENT_A].sessionId, S1_OLD, 'doorbell must not pair S1_NEW with old transcript');
  assert.equal(dbBefore.agents[AGENT_A].receiptFile, t1Old);

  // Once <S1_NEW>.jsonl exists on disk, syncDoorbellEntry updates both sessionId and receiptFile atomically.
  const t1New = writeTranscript(dir, S1_NEW);
  const liveRec1 = session.liveSessions({ homeDir: dir, env: {} }, { isAlive: () => true }).find((r) => r.sessionId === S1_NEW);
  assert.equal(session.syncDoorbellEntry(state, AGENT_A, liveRec1, { homeDir: dir, env: {} }), true);
  const dbAfter = JSON.parse(fs.readFileSync(path.join(state, 'doorbell.json'), 'utf8'));
  assert.equal(dbAfter.agents[AGENT_A].sessionId, S1_NEW);
  assert.equal(dbAfter.agents[AGENT_A].receiptFile, t1New);

  // Also ensure session-bindings.cjs leaves non-hostSessionId entries (e.g. codex) byte-for-byte without hostSessionId.
  const codexMap = {};
  sessionBindings.applyNormalizedBindingsToMap(codexMap, [{ sessionId: S2, agentId: AGENT_B, runtime: 'codex', unbound: false, foreignRuntime: false, at: 5_000_000, leaseEpoch: null, expiresAt: null }], 5_000_000);
  assert.equal(Object.prototype.hasOwnProperty.call(codexMap[S2], 'hostSessionId'), false);
});

// Scenario 8: End-to-end desktop-agents (requireDiscovery: true) + mail.cjs receipt verification across 3 simultaneous chats
test('Scenario 8: end-to-end desktop-agents (requireDiscovery: true) + mail.cjs wakes rotated Chat 1 among 3 live chats, signs marker in new jsonl, and updates delivery.json', async (t) => {
  const dir = workspace(t, 'claude-e2e-3chat-');
  const state = path.join(dir, 'state');
  const pid1 = process.pid;
  const pid2 = spawnAliveHelper(t);
  const pid3 = spawnAliveHelper(t);

  const sock1 = socketPathIn(dir, 'e2e1');
  const sock2 = socketPathIn(dir, 'e2e2');
  const sock3 = socketPathIn(dir, 'e2e3');

  const t1Old = writeTranscript(dir, S1_OLD);
  const t1New = writeTranscript(dir, S1_NEW);
  const t2 = writeTranscript(dir, S2);
  const t3 = writeTranscript(dir, S3);

  // When Chat 1 socket receives the wake frame, append the native Claude user transcript row to <S1_NEW>.jsonl.
  const srv1 = await listenSocket(t, sock1, {
    onFrame: (frame) => {
      const text = frame?.message?.content || '';
      fs.appendFileSync(t1New, JSON.stringify({
        type: 'user',
        sessionId: S1_NEW,
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: text },
      }) + '\n');
    },
  });
  const srv2 = await listenSocket(t, sock2);
  const srv3 = await listenSocket(t, sock3);

  writeLiveSession(dir, { pid: pid1, sessionId: S1_NEW, hostSessionId: H1, socketPath: sock1, name: 'Alpha Chat' });
  writeLiveSession(dir, { pid: pid2, sessionId: S2, hostSessionId: H2, socketPath: sock2, name: 'Beta Chat' });
  writeLiveSession(dir, { pid: pid3, sessionId: S3, hostSessionId: H3, socketPath: sock3, name: 'Gamma Chat' });

  // Seed stale session-bindings.json (S1_OLD -> AGENT_A with H1) + stale doorbell.json (S1_OLD, t1Old).
  writeCanonicalBindings(state, {
    [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', agentName: 'Alpha', hostSessionId: H1, at: Date.now() - 5000 },
    [S2]: { agentId: AGENT_B, runtime: 'claude', agentName: 'Beta', hostSessionId: H2, at: Date.now() - 5000 },
    [S3]: { agentId: AGENT_C, runtime: 'claude', agentName: 'Gamma', hostSessionId: H3, at: Date.now() - 5000 },
  });
  writeDoorbellFile(state, {
    [AGENT_A]: { command: process.execPath, args: ['stale'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: S1_OLD, receiptFile: t1Old, registeredAt: '2026-12-20T00:00:00.000Z' },
    [AGENT_B]: { command: process.execPath, args: ['stale'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: S2, receiptFile: t2, registeredAt: '2026-12-20T00:00:00.000Z' },
    [AGENT_C]: { command: process.execPath, args: ['stale'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: S3, receiptFile: t3, registeredAt: '2026-12-20T00:00:00.000Z' },
  });

  // Restrict wake providers to claude plug in this isolated test.
  const prevProviders = globalThis.__NLC_NODE_WAKE_PROVIDERS__;
  globalThis.__NLC_NODE_WAKE_PROVIDERS__ = ['claude'];
  t.after(() => {
    if (prevProviders === undefined) delete globalThis.__NLC_NODE_WAKE_PROVIDERS__;
    else globalThis.__NLC_NODE_WAKE_PROVIDERS__ = prevProviders;
  });

  const testEnv = {
    NLC_WAKE_NODE: process.execPath,
    NLC_DESKTOP_HOOKS_DIR: path.join(dir, 'no-hooks'),
    NLC_CLAUDE_BINDINGS_DIR: path.join(dir, 'no-bindings'),
    HOME: dir,
    USERPROFILE: dir,
  };

  const rawDoorbell = createDoorbell({ stateRoot: state });
  const agentSync = createDesktopAgentSync({
    doorbell: rawDoorbell,
    homeDir: dir,
    env: testEnv,
    plugsDirs: [PLUGS],
    stateRoot: state,
    requireDiscovery: true,
    windowMs: 5000,
  });
  const doorbell = agentSync.wrap(rawDoorbell);
  agentSync.sync();

  const mailRow = {
    version: 1,
    eventId: 'ev-801',
    cursor: 'cur-801',
    recipientId: AGENT_A,
    filename: `decision-${hex(801)}.json`,
    digest: hex(5801),
    mode: 'agentmail',
    expiresAt: null,
  };
  const expectedMarker = markerFor(mailRow.recipientId, mailRow.filename, mailRow.digest);
  const acks = [];
  const nacks = [];
  const provider = {
    admit: () => true,
    admitNotification: () => true,
    catchUp: async ({ cursor }) => ({ events: [], cursor: cursor || 'cur-0', hasMore: false, mailReconcile: { hasMore: false, cursor: null } }),
    stream: async function* ({ signal }) {
      yield { events: [mailRow], cursor: 'cur-801' };
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', resolve, { once: true });
      });
    },
    content: async (row) => ({
      recipientId: row.recipientId,
      filename: row.filename,
      digest: row.digest,
      marker: markerFor(row.recipientId, row.filename, row.digest),
      prompt: `Please handle ${markerFor(row.recipientId, row.filename, row.digest)}`,
    }),
    deliveryAck: async (payload) => { acks.push(payload); return { ok: true }; },
    received: async (payload) => { acks.push(payload); return { ok: true }; },
    deliveryNack: async (payload) => { nacks.push(payload); return { ok: true }; },
    blocked: async () => ({ ok: true }),
  };

  const mail = createNodeMail({
    stateRoot: state,
    credential: {},
    provider,
    doorbell,
    agentSync,
    plugsDirs: [PLUGS],
    portBus: { subscribe: () => () => {} },
    watchDebounceMs: 30,
  });
  t.after(() => mail.stop().catch(() => {}));

  mail.start();
  const settled = await waitFor(() => acks.length >= 1, 6000);
  assert.equal(settled, true, `expected receipt ack from <S1_NEW>.jsonl; acks=${JSON.stringify(acks)}, nacks=${JSON.stringify(nacks)}`);
  assert.equal(nacks.length, 0);
  assert.equal(srv1.received.length, 1, 'Chat 1 socket must receive exactly 1 wake frame');
  assert.ok(srv1.received[0].message.content.includes(expectedMarker));
  assert.equal(srv2.received.length, 0, 'Chat 2 socket must receive 0 frames');
  assert.equal(srv3.received.length, 0, 'Chat 3 socket must receive 0 frames');

  // Verify Doorbell updated (sessionId, receiptFile) to S1_NEW
  const dbFinal = JSON.parse(fs.readFileSync(path.join(state, 'doorbell.json'), 'utf8'));
  assert.equal(dbFinal.agents[AGENT_A].sessionId, S1_NEW);
  assert.equal(dbFinal.agents[AGENT_A].receiptFile, t1New);

  // Verify signed.json recorded the marker on S1_NEW
  const signed = JSON.parse(fs.readFileSync(path.join(state, 'mail', 'signed.json'), 'utf8'));
  assert.ok(signed.signed[expectedMarker], 'marker must be signed in signed.json');
  assert.equal(signed.signed[expectedMarker].sessionId, S1_NEW);

  // Verify delivery.json updated nativeSessionId and nativeTranscriptPath to S1_NEW
  const deliveryStore = createState(path.join(state, 'mail', 'delivery.json'), { owner: 'push', generation: 1, rows: {}, memos: {} }, { journal: true, sharedSnapshots: true });
  const delivery = deliveryStore.load();
  const entry = delivery.rows[identity(mailRow)];
  assert.ok(entry, 'delivery.json must contain the row');
  assert.equal(entry.nativeBinding?.nativeSessionId, S1_NEW);
  assert.equal(entry.nativeBinding?.nativeTranscriptPath, t1New);
});

// Regression 1: Moving chats evicts stale dead hostSessionId so abandoned Chat 1 is never hijacked and Chat 2 rotation never hits false ambiguity
test('Regression 1: moving an agent (permanent or connection-<sourceId>) to a new chat evicts stale dead hostSessionId preventing hijacking and false ambiguity', async (t) => {
  for (const targetAgent of [AGENT_A, CONN_AGENT]) {
    const dir = workspace(t, 'claude-move-');
    const state = path.join(dir, 'state');
    if (targetAgent === CONN_AGENT) writeInstallCred(dir, SOURCE_ID);
    const sock1New = socketPathIn(dir, 'm1n');
    const sock2 = socketPathIn(dir, 'm2');
    const sock2New = socketPathIn(dir, 'm2n');
    const sock3 = socketPathIn(dir, 'm3');
    const srv1New = await listenSocket(t, sock1New);
    await listenSocket(t, sock2);
    const srv2New = await listenSocket(t, sock2New);
    await listenSocket(t, sock3);

    // Step A: Agent was on Chat 1 (S1_OLD, H1), then Chat 1 closed and agent explicitly moved to Chat 2 (S2, H2).
    writeLiveSession(dir, { pid: 10102, sessionId: S2, hostSessionId: H2, socketPath: sock2, name: 'Chat 2' });
    writeLiveSession(dir, { pid: 10103, sessionId: S3, hostSessionId: H3, socketPath: sock3, name: 'Chat 3' });
    writeCanonicalBindings(state, {
      [S1_OLD]: { agentId: targetAgent, runtime: 'claude', hostSessionId: H1, at: 4_000_000 },
      [S3]: { agentId: AGENT_C, runtime: 'claude', hostSessionId: H3, at: 4_000_000 },
    });
    writeAgentRecords(dir, {
      [targetAgent]: { id: targetAgent, runtime: 'claude', linkedSessionId: S2, updatedAt: new Date(5_000_000).toISOString() },
    });
    assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true, now: () => 5_000_000 }), true);
    const afterMove = session.readAnswers(state);
    assert.equal(afterMove[S2]?.agentId, targetAgent);
    assert.equal(afterMove[S2]?.hostSessionId, H2);
    assert.equal(afterMove[S1_OLD], undefined, 'stale dead hostSessionId entry from abandoned Chat 1 must be evicted on move');

    // Step B: Chat 2 closes and abandoned Chat 1 reopens (S1_NEW, H1) -> must NOT wake abandoned Chat 1.
    fs.rmSync(path.join(dir, '.claude', 'sessions', '10102.json'), { force: true });
    writeLiveSession(dir, { pid: 10101, sessionId: S1_NEW, hostSessionId: H1, socketPath: sock1New, name: 'Reopened Chat 1' });
    await assert.rejects(
      session.wakeAgent({ agentId: targetAgent, message: 'must not hijack chat 1' }, { homeDir: dir, env: {}, stateRoot: state }, { isAlive: () => true, fetchBindings: async () => null }),
      (err) => err.notSubmitted === true,
    );
    assert.equal(srv1New.received.length, 0, 'abandoned Chat 1 must never be woken');

    // Step C: Chat 2 also rotates/reopens (S_B_LIVE, H2) while Chat 1 (S1_NEW, H1) is still open -> cleanly wakes Chat 2 with ZERO false ambiguity!
    writeLiveSession(dir, { pid: 10104, sessionId: S_B_LIVE, hostSessionId: H2, socketPath: sock2New, name: 'Rotated Chat 2' });
    const wokeChat2 = await session.wakeAgent(
      { agentId: targetAgent, message: 'wake rotated chat 2 cleanly' },
      { homeDir: dir, env: {}, stateRoot: state },
      { isAlive: () => true, fetchBindings: async () => null },
    );
    assert.equal(wokeChat2.submitted, true);
    assert.equal((await srv2New.next).message.content, 'wake rotated chat 2 cleanly');
    assert.equal(srv1New.received.length, 0);
  }
});

// Regression 2: Stale timestamp tie in lowest-priority doorbell.json must never block authoritative agent-records.json / session-bindings.json in Pass 1
test('Regression 2: stale timestamp tie in doorbell.json does not block authoritative agent-records.json or session-bindings.json in Pass 1', async (t) => {
  const dir = workspace(t, 'claude-db-tie-');
  const state = path.join(dir, 'state');
  const sock2 = socketPathIn(dir, 'tie2');
  const sock3 = socketPathIn(dir, 'tie3');
  const srv2 = await listenSocket(t, sock2);
  await listenSocket(t, sock3);

  writeLiveSession(dir, { pid: 10112, sessionId: S2, hostSessionId: H2, socketPath: sock2 });
  writeLiveSession(dir, { pid: 10113, sessionId: S3, hostSessionId: H3, socketPath: sock3 });
  const tiedTs = '2026-12-20T00:00:00.000Z';
  writeDoorbellFile(state, {
    [AGENT_B]: { command: process.execPath, args: ['wake'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: S2, updatedAt: tiedTs, registeredAt: tiedTs },
    [AGENT_D]: { command: process.execPath, args: ['wake'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: S2, updatedAt: tiedTs, registeredAt: tiedTs },
  });
  writeAgentRecords(dir, {
    [AGENT_A]: { id: AGENT_A, runtime: 'claude', linkedSessionId: S2, updatedAt: new Date(5_000_000).toISOString() },
  });

  const listed = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true });
  assert.equal(listed.find((r) => r.agentId === AGENT_A)?.sessionId, S2, 'authoritative agent-records.json wins despite doorbell.json tie');
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true, now: () => 5_001_000 }), true);
  assert.equal(session.readAnswers(state)[S2]?.agentId, AGENT_A);
  const woke = await session.wakeAgent(
    { agentId: AGENT_A, message: 'doorbell tie ignored for authoritative pass 1' },
    { homeDir: dir, env: {}, stateRoot: state },
    { isAlive: () => true, fetchBindings: async () => null },
  );
  assert.equal(woke.submitted, true);
  assert.equal((await srv2.next).message.content, 'doorbell tie ignored for authoritative pass 1');
});

// Regression 3: Self-UUID session resolution (agentId === record.sessionId) stays working after the 1 read-only Central lookup
test('Regression 3: self-UUID session in multi-chat host resolves and wakes cleanly after attempting 1 Central lookup without persisting hostSessionId', async (t) => {
  const dir = workspace(t, 'claude-self-uuid-');
  const state = path.join(dir, 'state');
  const sock1 = socketPathIn(dir, 'su1');
  const sock2 = socketPathIn(dir, 'su2');
  const srv1 = await listenSocket(t, sock1);
  const srv2 = await listenSocket(t, sock2);

  writeLiveSession(dir, { pid: 10121, sessionId: S1_NEW, hostSessionId: H1, socketPath: sock1 });
  writeLiveSession(dir, { pid: 10122, sessionId: S2, hostSessionId: H2, socketPath: sock2 });
  writeCanonicalBindings(state, {
    [S1_NEW]: { agentId: S1_NEW, runtime: 'claude', at: 5_000_000 },
    [S2]: { agentId: AGENT_B, runtime: 'claude', hostSessionId: H2, at: 5_000_000 },
  });

  const listed = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state, isAlive: () => true });
  assert.equal(listed.find((r) => r.agentId === S1_NEW)?.sessionId, S1_NEW, 'sessionAgents lists self-UUID session');

  let fetchCount = 0;
  const woke = await session.wakeAgent(
    { agentId: S1_NEW, message: 'wake self-uuid session' },
    { homeDir: dir, env: {}, stateRoot: state },
    { isAlive: () => true, fetchBindings: async () => { fetchCount++; return null; } },
  );
  assert.equal(woke.submitted, true);
  assert.equal(fetchCount, 1, 'still attempts 1 Central lookup before falling back to self-UUID');
  assert.equal((await srv1.next).message.content, 'wake self-uuid session');
  assert.equal(srv2.received.length, 0);
  assert.equal(session.readAnswers(state)[S1_NEW]?.hostSessionId, undefined, 'must not persist hostSessionId on self-UUID entry');
});

// Regression 4 (Scenario 8b): Rotation + new transcript healed DURING doorbell.ring() after pre-mail agentSync.sync()
test('Scenario 8b: rotation healed during doorbell.ring() restores requireDiscovery visibility, receipt signing, and delivery.json nativeBinding via post-ring sync', async (t) => {
  const dir = workspace(t, 'claude-e2e-postring-');
  const state = path.join(dir, 'state');
  const pid1 = process.pid;
  const pid2 = spawnAliveHelper(t);
  const pid3 = spawnAliveHelper(t);

  const sock1Old = socketPathIn(dir, 'pr1old');
  const sock1New = socketPathIn(dir, 'pr1new');
  const sock2 = socketPathIn(dir, 'pr2');
  const sock3 = socketPathIn(dir, 'pr3');

  const t1Old = writeTranscript(dir, S1_OLD);
  const t2 = writeTranscript(dir, S2);
  const t3 = writeTranscript(dir, S3);
  const t1NewPath = path.join(dir, '.claude', 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'), S1_NEW + '.jsonl');

  const srv1Old = await listenSocket(t, sock1Old);
  const srv1New = await listenSocket(t, sock1New, {
    onFrame: (frame) => {
      fs.appendFileSync(t1NewPath, JSON.stringify({
        type: 'user',
        sessionId: S1_NEW,
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: frame?.message?.content || '' },
      }) + '\n');
    },
  });
  const srv2 = await listenSocket(t, sock2);
  const srv3 = await listenSocket(t, sock3);

  // Initially Chat 1 is live on S1_OLD (pre-rotation) alongside Chat 2 and Chat 3.
  writeLiveSession(dir, { pid: pid1, sessionId: S1_OLD, hostSessionId: H1, socketPath: sock1Old, name: 'Alpha Chat' });
  writeLiveSession(dir, { pid: pid2, sessionId: S2, hostSessionId: H2, socketPath: sock2, name: 'Beta Chat' });
  writeLiveSession(dir, { pid: pid3, sessionId: S3, hostSessionId: H3, socketPath: sock3, name: 'Gamma Chat' });
  writeCanonicalBindings(state, {
    [S1_OLD]: { agentId: AGENT_A, runtime: 'claude', agentName: 'Alpha', hostSessionId: H1, at: Date.now() - 5000 },
    [S2]: { agentId: AGENT_B, runtime: 'claude', agentName: 'Beta', hostSessionId: H2, at: Date.now() - 5000 },
    [S3]: { agentId: AGENT_C, runtime: 'claude', agentName: 'Gamma', hostSessionId: H3, at: Date.now() - 5000 },
  });

  const prevProviders = globalThis.__NLC_NODE_WAKE_PROVIDERS__;
  globalThis.__NLC_NODE_WAKE_PROVIDERS__ = ['claude'];
  t.after(() => {
    if (prevProviders === undefined) delete globalThis.__NLC_NODE_WAKE_PROVIDERS__;
    else globalThis.__NLC_NODE_WAKE_PROVIDERS__ = prevProviders;
  });

  const testEnv = {
    NLC_WAKE_NODE: process.execPath,
    NLC_DESKTOP_HOOKS_DIR: path.join(dir, 'no-hooks'),
    NLC_CLAUDE_BINDINGS_DIR: path.join(dir, 'no-bindings'),
    HOME: dir,
    USERPROFILE: dir,
  };

  // Rotate Chat 1 from S1_OLD -> S1_NEW and create <S1_NEW>.jsonl right inside rawDoorbell.ring()
  // AFTER desktop-agents.cjs ran its pre-ring agentSync.sync() (so registeredHere is still pinned to S1_OLD).
  let rotatedDuringRing = false;
  const rawDoorbell = createDoorbell({
    stateRoot: state,
    spawnImpl: (cmd, args, opts) => {
      if (!rotatedDuringRing) {
        rotatedDuringRing = true;
        writeLiveSession(dir, { pid: pid1, sessionId: S1_NEW, hostSessionId: H1, socketPath: sock1New, name: 'Alpha Chat' });
        writeTranscript(dir, S1_NEW);
      }
      return cp.spawn(cmd, args, opts);
    },
  });
  const agentSync = createDesktopAgentSync({
    doorbell: rawDoorbell,
    homeDir: dir,
    env: testEnv,
    plugsDirs: [PLUGS],
    stateRoot: state,
    requireDiscovery: true,
    windowMs: 5000,
  });
  const doorbell = agentSync.wrap(rawDoorbell);
  agentSync.sync();

  // Confirm pre-mail doorbell is still pinned to S1_OLD.
  assert.equal(doorbell.listCached().find((r) => r.agentId === AGENT_A)?.sessionId, S1_OLD);
  assert.equal(doorbell.listCached().find((r) => r.agentId === AGENT_A)?.receiptFile, t1Old);

  const mailRow = {
    version: 1,
    eventId: 'ev-802',
    cursor: 'cur-802',
    recipientId: AGENT_A,
    filename: `decision-${hex(802)}.json`,
    digest: hex(5802),
    mode: 'agentmail',
    expiresAt: null,
  };
  const expectedMarker = markerFor(mailRow.recipientId, mailRow.filename, mailRow.digest);
  const acks = [];
  const nacks = [];
  const provider = {
    admit: () => true,
    admitNotification: () => true,
    catchUp: async ({ cursor }) => ({ events: [], cursor: cursor || 'cur-0', hasMore: false, mailReconcile: { hasMore: false, cursor: null } }),
    stream: async function* ({ signal }) {
      yield { events: [mailRow], cursor: 'cur-802' };
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', resolve, { once: true });
      });
    },
    content: async (row) => ({
      recipientId: row.recipientId,
      filename: row.filename,
      digest: row.digest,
      marker: markerFor(row.recipientId, row.filename, row.digest),
      prompt: `Handle post-ring rotation ${markerFor(row.recipientId, row.filename, row.digest)}`,
    }),
    deliveryAck: async (payload) => { acks.push(payload); return { ok: true }; },
    received: async (payload) => { acks.push(payload); return { ok: true }; },
    deliveryNack: async (payload) => { nacks.push(payload); return { ok: true }; },
    blocked: async () => ({ ok: true }),
  };

  const mail = createNodeMail({
    stateRoot: state,
    credential: {},
    provider,
    doorbell,
    agentSync,
    plugsDirs: [PLUGS],
    portBus: { subscribe: () => () => {} },
    watchDebounceMs: 30,
  });
  t.after(() => mail.stop().catch(() => {}));

  mail.start();
  const settled = await waitFor(() => acks.length >= 1, 6000);
  assert.equal(settled, true, `post-ring sync must restore visibility and sign marker; acks=${JSON.stringify(acks)}, nacks=${JSON.stringify(nacks)}`);
  assert.equal(rotatedDuringRing, true);
  assert.equal(nacks.length, 0);
  assert.equal(srv1Old.received.length, 0, 'stale S1_OLD socket must receive 0 frames');
  assert.equal(srv1New.received.length, 1, 'rotated S1_NEW socket must receive the wake frame');
  assert.ok(srv1New.received[0].message.content.includes(expectedMarker));
  assert.equal(srv2.received.length, 0);
  assert.equal(srv3.received.length, 0);

  // Post-ring sync restored verified listDoorbell() visibility on S1_NEW + t1NewPath.
  const visibleA = doorbell.listCached().find((r) => r.agentId === AGENT_A);
  assert.equal(visibleA?.sessionId, S1_NEW);
  assert.equal(visibleA?.receiptFile, t1NewPath);

  const signed = JSON.parse(fs.readFileSync(path.join(state, 'mail', 'signed.json'), 'utf8'));
  assert.equal(signed.signed[expectedMarker]?.sessionId, S1_NEW);

  const deliveryStore = createState(path.join(state, 'mail', 'delivery.json'), { owner: 'push', generation: 1, rows: {}, memos: {} }, { journal: true, sharedSnapshots: true });
  const delivery = deliveryStore.load();
  const entry = delivery.rows[identity(mailRow)];
  assert.equal(entry?.nativeBinding?.nativeSessionId, S1_NEW);
  assert.equal(entry?.nativeBinding?.nativeTranscriptPath, t1NewPath);
});
