'use strict';
// REPA-2026-12-17-77: a computer with only NLC Node (a Mac, a Linux desktop, a Windows PC without the older Desktop Gateway) wakes a Claude desktop
// agent from the live session records Claude writes (<claude>/sessions/<pid>.json and its .key), delivering over the socket the record names.
// The "Claude" here is a real socket server speaking the peer protocol the records describe: an auth line, then one user frame.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), crypto = require('node:crypto'), cp = require('node:child_process');
const PLUGS = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
const session = require(path.join(PLUGS, 'claude-desktop-session.cjs'));
const wakeModule = require(path.join(PLUGS, 'claude-desktop-wake.cjs'));
const plug = require(path.join(PLUGS, 'claude-plug.cjs'));
const AGENT = '11111111-1111-4111-8111-111111111111', SESSION = '33333333-3333-4333-8333-333333333333', HOST = 'local_7bde83f3-9420-4bde-9adf-8c8b12c10ae7';
const TOKEN = 'peer-token-0123456789abcdef';

function workspace(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-session-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
function socketPathIn(dir) { return process.platform === 'win32' ? '\\\\.\\pipe\\LOCAL\\cc-msg-' + crypto.randomBytes(8).toString('hex') : path.join(dir, 'cc-msg-' + crypto.randomBytes(4).toString('hex') + '.sock'); }

// What Claude Code writes on this computer for one live desktop session, in the shape its real records have.
function liveSession(dir, { socketPath, pid = process.pid, sessionId = SESSION, status = 'idle', lowerCaseDigest = true } = {}) {
  const sessions = path.join(dir, '.claude', 'sessions'); fs.mkdirSync(sessions, { recursive: true });
  const procStart = '134419391583791121', pidDomain = (process.platform === 'win32' ? 'win32' : process.platform) + ':desktop-test';
  fs.writeFileSync(path.join(sessions, pid + '.json'), JSON.stringify({ pid, sessionId, cwd: dir, startedAt: 1797465558889, procStart, version: '2.1.345', peerProtocol: 1, kind: 'interactive', entrypoint: 'claude-desktop', hostSessionId: HOST, pidDomain, messagingSocketPath: socketPath, name: 'Atlas', status }));
  const digest = crypto.createHash('sha256').update(lowerCaseDigest ? socketPath.toLowerCase() : socketPath).digest('hex');
  fs.writeFileSync(path.join(sessions, pid + '.' + digest + '.key'), JSON.stringify({ peerToken: TOKEN, procStartFt: procStart, pidDomain }));
  return { sessions, procStart, pidDomain };
}
// A stand-in for Claude's messaging socket: it accepts only the auth line carrying the key, then records the frame it was sent.
function claudeSocket(t, socketPath) {
  const received = []; let waiting;
  const next = new Promise((resolve) => { waiting = resolve; });
  const server = net.createServer((socket) => {
    let text = '';
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('end', () => {
      const [auth, frame] = text.split('\n');
      let ok = false; try { ok = JSON.parse(auth).type === 'auth' && JSON.parse(auth).token === TOKEN; } catch { /* refused */ }
      if (ok) { received.push(JSON.parse(frame)); waiting(JSON.parse(frame)); }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(socketPath, () => { t.after(() => new Promise((done) => server.close(done))); resolve({ received, next }); }));
}
function answers(dir, rows) {
  const state = path.join(dir, 'state'); session.writeAnswers(state, Object.fromEntries(Object.entries(rows).map(([id, agentId]) => [id, { agentId, at: Date.now() }])));
  return state;
}

test('a live Claude desktop session is found from its record alone, and its key from the file Claude wrote beside it', (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const rows = session.liveSessions({ homeDir: dir, env: {} });
  assert.equal(rows.length, 1); assert.equal(rows[0].sessionId, SESSION); assert.equal(rows[0].messagingSocketPath, socketPath);
  assert.equal(session.sessionKey(rows[0], { homeDir: dir, env: {} }), TOKEN);
  const other = workspace(t); liveSession(other, { socketPath: socketPathIn(other), lowerCaseDigest: false });
  const mixed = session.liveSessions({ homeDir: other, env: {} });
  assert.equal(session.sessionKey(mixed[0], { homeDir: other, env: {} }), TOKEN, 'a key named by the path as written is found as well');
});

test('records that are not a live desktop session are ignored: another entrypoint, a dead process, a key for another process start', (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); const { sessions } = liveSession(dir, { socketPath });
  const record = JSON.parse(fs.readFileSync(path.join(sessions, process.pid + '.json'), 'utf8'));
  assert.equal(session.liveSessions({ homeDir: dir, env: {} }, { isAlive: () => false }).length, 0, 'process gone');
  fs.writeFileSync(path.join(sessions, process.pid + '.json'), JSON.stringify({ ...record, entrypoint: 'cli' }));
  assert.equal(session.liveSessions({ homeDir: dir, env: {} }).length, 0, 'not the desktop app');
  fs.writeFileSync(path.join(sessions, process.pid + '.json'), JSON.stringify({ ...record, procStart: '1' }));
  assert.equal(session.sessionKey(session.liveSessions({ homeDir: dir, env: {} })[0], { homeDir: dir, env: {} }), null, 'the key names another process start');
});

test('deliverToSession writes the auth line and one user frame to the socket in the record, and refuses without sending when the key is missing', async (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const claude = await claudeSocket(t, socketPath);
  const record = session.liveSessions({ homeDir: dir, env: {} })[0];
  const done = await session.deliverToSession(record, 'hello Atlas', { homeDir: dir, env: {} });
  assert.equal(done.submitted, true);
  const frame = await claude.next;
  assert.equal(frame.type, 'user'); assert.equal(frame.session_id, SESSION); assert.equal(frame.message.role, 'user'); assert.equal(frame.message.content, 'hello Atlas'); assert.equal(frame.priority, 'now');
  await assert.rejects(session.deliverToSession({ ...record, procStart: '2' }, 'x', { homeDir: dir, env: {} }), (error) => error.notSubmitted === true);
  await assert.rejects(session.deliverToSession({ ...record, messagingSocketPath: socketPathIn(dir) }, 'x', { homeDir: dir, env: {} }), (error) => error.notSubmitted === true, 'no socket: nothing was submitted');
});

test('the Node-only wake: the agent Central names for a live session is listed, and wake delivers to that session without any older desktop hooks', async (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath, status: 'busy' });
  const claude = await claudeSocket(t, socketPath);
  const state = answers(dir, { [SESSION]: AGENT });
  const rows = wakeModule.listAgents({ homeDir: dir, env: {}, stateRoot: state });
  assert.deepEqual(rows, [{ agentId: AGENT, sessionId: SESSION, displayName: 'Atlas' }]);
  assert.equal((await wakeModule.wake({ packet: { agentId: AGENT, message: 'a real mail' }, hooksDir: path.join(dir, 'no-hooks') }).catch((error) => error)).notSubmitted, true, 'without the state the bundled link cannot know the agent');
  process.env.NLC_NODE_STATE_ROOT = state; t.after(() => { delete process.env.NLC_NODE_STATE_ROOT; });
  const savedHome = process.env.HOME, savedProfile = process.env.USERPROFILE; process.env.HOME = dir; process.env.USERPROFILE = dir; t.after(() => { process.env.HOME = savedHome; if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile; });
  const done = await wakeModule.wake({ packet: { agentId: AGENT, message: 'a real mail' }, hooksDir: path.join(dir, 'no-hooks') });
  assert.equal(done.submitted, true);
  const frame = await claude.next; assert.equal(frame.message.content, 'a real mail'); assert.equal(frame.priority, 'next', 'a busy session takes it at the next turn');
});

test('two live sessions for one agent are ambiguous: the agent is not offered and nothing is sent', (t) => {
  const dir = workspace(t), A = socketPathIn(dir); liveSession(dir, { socketPath: A });
  const second = path.join(dir, '.claude', 'sessions'), id2 = '44444444-4444-4444-8444-444444444444';
  fs.writeFileSync(path.join(second, process.ppid + '.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(second, process.pid + '.json'), 'utf8')), pid: process.ppid, sessionId: id2 }));
  const state = answers(dir, { [SESSION]: AGENT, [id2]: AGENT });
  assert.deepEqual(session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state }), []);
});

test('the answers about which agent a session is come from Central in the background and are remembered, without blocking the listing', async (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const state = path.join(dir, 'state'); let asked = 0;
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, now: () => 1e12, ask: async (id) => { asked++; return id === SESSION ? AGENT : null; } }), true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(asked, 1); assert.equal(session.readAnswers(state)[SESSION].agentId, AGENT);
  assert.deepEqual(session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state }).map((row) => row.agentId), [AGENT]);
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, now: () => 1e12 + 20000, ask: async () => { asked++; return null; } }), false, 'a session already answered is not asked again');
});

test('Central is asked with the installation credential Claude\'s config folder holds, naming the session, and its agent id is taken from the answer', async (t) => {
  const dir = workspace(t), credentials = path.join(dir, '.claude', 'nlc-central-v2', 'credentials'); fs.mkdirSync(credentials, { recursive: true });
  fs.writeFileSync(path.join(credentials, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.example/runtime/hook', runtimeInstallationToken: 'tok', localPrincipalDigest: 'dig' }));
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init }; return { text: async () => JSON.stringify({ ok: true, agentId: AGENT }) }; };
  assert.equal(await session.askCentral(SESSION, { homeDir: dir, env: {} }, fetchImpl), AGENT);
  assert.equal(seen.url, 'https://central.example/runtime/mcp'); assert.equal(JSON.parse(Buffer.from(seen.init.headers['x-nlc-host'], 'base64url').toString()).NLC_AGENT_ID, SESSION);
  assert.equal(await session.askCentral(SESSION, { homeDir: workspace(t), env: {} }, fetchImpl), null, 'no credential: no answer');
});

test('the plug offers the agent with a runner even when no Node program is on the PATH: the shipped node, else the host itself', (t) => {
  const dir = workspace(t), state = path.join(dir, 'state'), socketPath = socketPathIn(dir); liveSession(dir, { socketPath }); const answered = answers(dir, { [SESSION]: AGENT });
  assert.equal(answered, state);
  const programDir = path.join(dir, 'app'); fs.mkdirSync(path.join(programDir, 'central-runtime'), { recursive: true });
  const exe = process.platform === 'win32' ? '.exe' : '';
  assert.equal(plug.desktop.agents({ homeDir: dir, env: { PATH: '', NLC_WAKE_NODE_PLACES: '' }, stateRoot: state }).length, 0, 'no node, no host: nothing can run the wake');
  fs.writeFileSync(path.join(programDir, 'NLC Node Host' + exe), '');
  const viaHost = plug.desktop.agents({ homeDir: dir, env: { PATH: '', NLC_WAKE_NODE_PLACES: '', NLC_NODE_HOST: path.join(programDir, 'NLC Node Host' + exe) }, stateRoot: state });
  assert.equal(viaHost.length, 1); assert.equal(viaHost[0].command, path.join(programDir, 'NLC Node Host' + exe));
  assert.equal(viaHost[0].args[0], '--run-wake-script'); assert.equal(path.basename(viaHost[0].args[1]), 'claude-desktop-wake.cjs');
  assert.equal(viaHost[0].env.NLC_NODE_STATE_ROOT, state);
  for (const file of ['claude-desktop-wake.cjs', 'claude-desktop-session.cjs']) assert.ok(fs.existsSync(path.join(state, 'doorbell', file)), file + ' is written beside the script');
});

test('the Doorbell command end to end: the written script, run as its own program with the wake packet on stdin, wakes the live session and exits 0', async (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const claude = await claudeSocket(t, socketPath); const state = answers(dir, { [SESSION]: AGENT });
  const rows = plug.desktop.agents({ homeDir: dir, env: { NLC_WAKE_NODE: process.execPath }, stateRoot: state });
  assert.equal(rows.length, 1);
  const child = cp.spawn(rows[0].command, rows[0].args, { env: { ...process.env, ...rows[0].env, HOME: dir, USERPROFILE: dir }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ agentId: AGENT, message: 'test mail', metadata: {} }));
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, stderr);
  assert.equal((await claude.next).message.content, 'test mail');
  const refused = cp.spawnSync(rows[0].command, rows[0].args, { input: JSON.stringify({ agentId: '99999999-9999-4999-8999-999999999999', message: 'x' }), env: { ...process.env, ...rows[0].env, HOME: dir, USERPROFILE: dir }, encoding: 'utf8' });
  assert.equal(refused.status, 1, 'an agent with no live session exits 1: nothing was submitted');
});

test('the agent is offered with its conversation record, so mail the agent reads through its conversation is signed for as delivered', (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const state = answers(dir, { [SESSION]: AGENT });
  assert.equal(session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state })[0].receiptFile, undefined, 'no conversation file yet');
  const folder = path.join(dir, '.claude', 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-')); fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, SESSION + '.jsonl'), '');
  assert.equal(session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state })[0].receiptFile, path.join(folder, SESSION + '.jsonl'));
  const elsewhere = path.join(dir, '.claude', 'projects', 'some-other-folder'); fs.mkdirSync(elsewhere, { recursive: true }); fs.renameSync(path.join(folder, SESSION + '.jsonl'), path.join(elsewhere, SESSION + '.jsonl'));
  assert.equal(session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state })[0].receiptFile, path.join(elsewhere, SESSION + '.jsonl'), 'found by its session id when the folder name differs');
});

test('a raw self-UUID cached before continue_agent is never permanent: refreshAnswers re-queries Central and upgrades to the permanent agent id', async (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const state = path.join(dir, 'state');
  let clock = 2e12;
  let asked = 0;
  // First poll before continue_agent: Central returns the session's own raw UUID.
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, now: () => clock, ask: async () => { asked++; return SESSION; } }), true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(asked, 1);
  assert.equal(session.readAnswers(state)[SESSION].agentId, SESSION);
  // Immediately after (within 15s TTL), do not spam Central.
  clock += 11000;
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, now: () => clock, ask: async () => { asked++; return AGENT; } }), false);
  // Once past the self-UUID TTL, refreshAnswers re-queries Central and picks up the continue_agent binding.
  clock += 10000;
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, now: () => clock, ask: async () => { asked++; return AGENT; } }), true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(asked, 2);
  assert.equal(session.readAnswers(state)[SESSION].agentId, AGENT);
  assert.deepEqual(session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state }).map((row) => row.agentId), [AGENT]);
});

test('agent-records.json linkedSessionId immediately overrides a stale self-UUID cache without waiting for Central', (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const state = answers(dir, { [SESSION]: SESSION });
  const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credsDir, { recursive: true });
  fs.writeFileSync(path.join(credsDir, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: {
      [AGENT]: { id: AGENT, name: 'Overseer', runtime: 'claude', linkedSessionId: SESSION, updatedAt: new Date().toISOString() },
    },
  }));
  const rows = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agentId, AGENT);
  assert.equal(rows[0].sessionId, SESSION);
  // refreshAnswers syncs the local record into claude-session-agents.json without needing Central.
  let asked = 0;
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, now: () => 3e12, ask: async () => { asked++; return null; } }), false);
  assert.equal(asked, 0);
  assert.equal(session.readAnswers(state)[SESSION].agentId, AGENT);
});

test('wakeAgent awaits fresh Central resolution on a stale self-UUID cache and delivers to the live session on the first attempt', async (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const claude = await claudeSocket(t, socketPath);
  const state = answers(dir, { [SESSION]: SESSION });
  fs.writeFileSync(path.join(state, 'doorbell.json'), JSON.stringify({
    agents: {
      [AGENT]: { command: process.execPath, args: ['wake'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: '99999999-9999-4999-8999-999999999999', registeredAt: '2026-12-20T00:00:00.000Z' },
    },
  }));
  let asked = 0;
  const done = await session.wakeAgent(
    { agentId: AGENT, message: 'wake after continue_agent' },
    { homeDir: dir, env: {}, stateRoot: state },
    { ask: async (sid) => { asked++; await new Promise((r) => setTimeout(r, 25)); return sid === SESSION ? AGENT : null; } },
  );
  assert.equal(done.submitted, true);
  assert.equal(asked, 1);
  assert.equal((await claude.next).message.content, 'wake after continue_agent');
  assert.equal(session.readAnswers(state)[SESSION].agentId, AGENT, 'answer cache healed');
  const doorbell = JSON.parse(fs.readFileSync(path.join(state, 'doorbell.json'), 'utf8'));
  assert.equal(doorbell.agents[AGENT].sessionId, SESSION, 'doorbell.json healed to live session');
});
