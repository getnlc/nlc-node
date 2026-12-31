'use strict';
// a computer with only NLC Node (a Mac, a Linux desktop, a Windows PC without the older Desktop Gateway)
// wakes a Claude desktop agent from the live session records Claude writes (<claude>/sessions/<pid>.json and its .key), delivering over the socket
// the record names. Binding resolution is event-driven (local agent-records.json, SSE agent_binding_updated, and read-only session-bindings hydration).
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), crypto = require('node:crypto'), cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const PLUGS = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
const session = require(path.join(PLUGS, 'claude-desktop-session.cjs'));
const wakeModule = require(path.join(PLUGS, 'claude-desktop-wake.cjs'));
const plug = require(path.join(PLUGS, 'claude-plug.cjs'));
const AGENT = '11111111-1111-4111-8111-111111111111', SESSION = '33333333-3333-4333-8333-333333333333', HOST = 'local_88888888-8888-4888-8888-888888888888';
const SESSION2 = '44444444-4444-4444-8444-444444444444';
const TOKEN = 'peer-token-0123456789abcdef';

function workspace(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-session-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
function socketPathIn(dir) { return process.platform === 'win32' ? '\\\\.\\pipe\\LOCAL\\cc-msg-' + crypto.randomBytes(8).toString('hex') : path.join(dir, 'cc-msg-' + crypto.randomBytes(4).toString('hex') + '.sock'); }

// What Claude Code writes on this computer for one live desktop session, in the shape its real records have.
function liveSession(dir, { socketPath, pid = process.pid, sessionId = SESSION, status = 'idle', lowerCaseDigest = true, keyField = 'procStartFt' } = {}) {
  const sessions = path.join(dir, '.claude', 'sessions'); fs.mkdirSync(sessions, { recursive: true });
  const procStart = '134419391583791121', pidDomain = (process.platform === 'win32' ? 'win32' : process.platform) + ':desktop-test';
  fs.writeFileSync(path.join(sessions, pid + '.json'), JSON.stringify({ pid, sessionId, cwd: dir, startedAt: 1797465558889, procStart, version: '2.1.345', peerProtocol: 1, kind: 'interactive', entrypoint: 'claude-desktop', hostSessionId: HOST, pidDomain, messagingSocketPath: socketPath, name: 'Atlas', status }));
  const digest = crypto.createHash('sha256').update(lowerCaseDigest ? socketPath.toLowerCase() : socketPath).digest('hex');
  fs.writeFileSync(path.join(sessions, pid + '.' + digest + '.key'), JSON.stringify({ peerToken: TOKEN, [keyField]: procStart, pidDomain }));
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

test('a live Claude desktop session is found from its record alone, and its key from the file Claude wrote beside it (procStartFt or procStart)', (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const rows = session.liveSessions({ homeDir: dir, env: {} });
  assert.equal(rows.length, 1); assert.equal(rows[0].sessionId, SESSION); assert.equal(rows[0].messagingSocketPath, socketPath);
  assert.equal(session.sessionKey(rows[0], { homeDir: dir, env: {} }), TOKEN);
  assert.deepEqual(session.sessionKeyDiagnostic(rows[0], { homeDir: dir, env: {} }), { token: TOKEN, reason: 'ok' });

  const other = workspace(t); liveSession(other, { socketPath: socketPathIn(other), lowerCaseDigest: false, keyField: 'procStart' });
  const mixed = session.liveSessions({ homeDir: other, env: {} });
  assert.equal(session.sessionKey(mixed[0], { homeDir: other, env: {} }), TOKEN, 'a key named by the path as written and using procStart is found as well');
});

test('sessionKeyDiagnostic is strictly fail-closed: missing record identity, undefined === undefined, mismatches, and zero secret leaks', (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir);
  const { sessions } = liveSession(dir, { socketPath });
  const record = JSON.parse(fs.readFileSync(path.join(sessions, process.pid + '.json'), 'utf8'));

  // Missing record identity (must NEVER match undefined === undefined even if key also omits procStartFt/pidDomain).
  const keyFile = fs.readdirSync(sessions).find((n) => n.endsWith('.key'));
  fs.writeFileSync(path.join(sessions, keyFile), JSON.stringify({ peerToken: TOKEN }));
  assert.deepEqual(session.sessionKeyDiagnostic({ ...record, procStart: undefined }, { homeDir: dir, env: {} }), { token: null, reason: 'missing_record_identity' });
  assert.deepEqual(session.sessionKeyDiagnostic({ ...record, pidDomain: '' }, { homeDir: dir, env: {} }), { token: null, reason: 'missing_record_identity' });
  assert.deepEqual(session.sessionKeyDiagnostic(record, { homeDir: dir, env: {} }), { token: null, reason: 'proc_start_mismatch' });

  // pidDomain mismatch
  fs.writeFileSync(path.join(sessions, keyFile), JSON.stringify({ peerToken: TOKEN, procStartFt: record.procStart, pidDomain: 'other:domain' }));
  assert.deepEqual(session.sessionKeyDiagnostic(record, { homeDir: dir, env: {} }), { token: null, reason: 'pid_domain_mismatch' });

  // invalid key JSON
  fs.writeFileSync(path.join(sessions, keyFile), '{not-json');
  assert.deepEqual(session.sessionKeyDiagnostic(record, { homeDir: dir, env: {} }), { token: null, reason: 'invalid_key_json' });

  // no key files
  fs.rmSync(path.join(sessions, keyFile));
  const diag = session.sessionKeyDiagnostic(record, { homeDir: dir, env: {} });
  assert.deepEqual(diag, { token: null, reason: 'no_key_files' });
  assert.equal(JSON.stringify(diag).includes(TOKEN), false, 'diagnostic never leaks peerToken');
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

test('deliverToSession writes auth + user frame, preserves diagnostic reasons & err.code, distinguishes pre/post-connect timeout, and handles half-open Unix sockets', async (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const claude = await claudeSocket(t, socketPath);
  const record = session.liveSessions({ homeDir: dir, env: {} })[0];
  const done = await session.deliverToSession(record, 'hello Atlas', { homeDir: dir, env: {} });
  assert.equal(done.submitted, true);
  const frame = await claude.next;
  assert.equal(frame.type, 'user'); assert.equal(frame.session_id, SESSION); assert.equal(frame.message.role, 'user'); assert.equal(frame.message.content, 'hello Atlas'); assert.equal(frame.priority, 'now');

  // Key mismatch includes fixed non-secret diagnostic reason and never leaks peerToken.
  await assert.rejects(
    session.deliverToSession({ ...record, procStart: '2' }, 'x', { homeDir: dir, env: {} }),
    (error) => error.notSubmitted === true && /proc_start_mismatch/.test(error.message) && !error.message.includes(TOKEN),
  );

  // Missing socket preserves error code (ENOENT/ECONNREFUSED) and sets notSubmitted: true.
  await assert.rejects(
    session.deliverToSession({ ...record, messagingSocketPath: socketPathIn(dir) }, 'x', { homeDir: dir, env: {} }),
    (error) => error.notSubmitted === true && Boolean(error.code) && error.message.includes(error.code),
  );

  // Pre-connect error preserves EACCES/EPERM/ECONNREFUSED with notSubmitted: true.
  await assert.rejects(
    session.deliverToSession(record, 'x', { homeDir: dir, env: {} }, {
      connect: () => {
        const s = new EventEmitter();
        s.setTimeout = () => {};
        s.destroy = () => {};
        process.nextTick(() => s.emit('error', Object.assign(new Error('denied'), { code: 'EACCES' })));
        return s;
      },
    }),
    (error) => error.notSubmitted === true && error.code === 'EACCES' && error.message.includes('EACCES'),
  );

  // Post-connect EPIPE sets notSubmitted: false and preserves EPIPE.
  await assert.rejects(
    session.deliverToSession(record, 'x', { homeDir: dir, env: {} }, {
      connect: () => {
        const s = new EventEmitter();
        s.setTimeout = () => {};
        s.destroy = () => {};
        s.end = () => { process.nextTick(() => s.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }))); };
        process.nextTick(() => s.emit('connect'));
        return s;
      },
    }),
    (error) => error.notSubmitted === false && error.code === 'EPIPE' && error.message.includes('EPIPE'),
  );

  // Pre-connect timeout -> notSubmitted: true, code: ETIMEDOUT.
  await assert.rejects(
    session.deliverToSession(record, 'x', { homeDir: dir, env: {} }, {
      timeoutMs: 25,
      connect: () => {
        const s = new EventEmitter();
        s.destroy = () => {};
        s.setTimeout = (_ms, fn) => { setTimeout(fn, 10); };
        return s;
      },
    }),
    (error) => error.notSubmitted === true && error.code === 'ETIMEDOUT',
  );

  // Post-connect timeout -> notSubmitted: false, code: ETIMEDOUT.
  await assert.rejects(
    session.deliverToSession(record, 'x', { homeDir: dir, env: {} }, {
      timeoutMs: 25,
      connect: () => {
        const s = new EventEmitter();
        s.destroy = () => {};
        s.end = () => {};
        s.setTimeout = (_ms, fn) => { setTimeout(fn, 15); };
        process.nextTick(() => s.emit('connect'));
        return s;
      },
    }),
    (error) => error.notSubmitted === false && error.code === 'ETIMEDOUT',
  );

  // macOS half-open Unix socket: server reads to EOF and never sends FIN back; resolves cleanly after halfOpenGraceMs.
  let destroyed = false;
  const startMs = Date.now();
  const halfOpen = await session.deliverToSession(record, 'half-open-msg', { homeDir: dir, env: {} }, {
    timeoutMs: 5000,
    halfOpenGraceMs: 40,
    connect: () => {
      const s = new EventEmitter();
      s.setTimeout = () => {};
      s.destroy = () => { destroyed = true; };
      s.end = () => { process.nextTick(() => s.emit('finish')); };
      process.nextTick(() => s.emit('connect'));
      return s;
    },
  });
  assert.equal(halfOpen.submitted, true);
  assert.equal(destroyed, true);
  assert.ok(Date.now() - startMs < 1500, 'half-open socket must resolve after brief grace window, not wait 5s timeout');
});

test('the Node-only wake: the agent Central names for a live session is listed, and wake delivers to that session without any older desktop hooks', async (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath, status: 'busy' });
  const claude = await claudeSocket(t, socketPath);
  const state = answers(dir, { [SESSION]: AGENT });
  const rows = wakeModule.listAgents({ homeDir: dir, env: {}, stateRoot: state });
  assert.deepEqual(rows, [{ agentId: AGENT, sessionId: SESSION, displayName: 'Atlas' }]);
  assert.equal((await wakeModule.wake({ packet: { agentId: AGENT, message: 'a real mail' }, hooksDir: path.join(dir, 'no-hooks'), homeDir: dir, env: {} }).catch((error) => error)).notSubmitted, true, 'without the state the bundled link cannot know the agent');
  process.env.NLC_NODE_STATE_ROOT = state; t.after(() => { delete process.env.NLC_NODE_STATE_ROOT; });
  const savedHome = process.env.HOME, savedProfile = process.env.USERPROFILE; process.env.HOME = dir; process.env.USERPROFILE = dir; t.after(() => { process.env.HOME = savedHome; if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile; });
  const done = await wakeModule.wake({ packet: { agentId: AGENT, message: 'a real mail' }, hooksDir: path.join(dir, 'no-hooks') });
  assert.equal(done.submitted, true);
  const frame = await claude.next; assert.equal(frame.message.content, 'a real mail'); assert.equal(frame.priority, 'next', 'a busy session takes it at the next turn');
});

test('two live sessions for one agent are ambiguous: the agent is not offered and nothing is sent', (t) => {
  const dir = workspace(t), A = socketPathIn(dir); liveSession(dir, { socketPath: A });
  const second = path.join(dir, '.claude', 'sessions');
  fs.writeFileSync(path.join(second, process.ppid + '.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(second, process.pid + '.json'), 'utf8')), pid: process.ppid, sessionId: SESSION2 }));
  const state = answers(dir, { [SESSION]: AGENT, [SESSION2]: AGENT });
  assert.deepEqual(session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state }), []);
});

test('applyBindingUpdates handles single pushes, rebind superseding without false ambiguity, unbind, roster fallback filtering, and 0 writes when unchanged', (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir);
  liveSession(dir, { socketPath, sessionId: SESSION });
  const state = path.join(dir, 'state');

  // Seed initial binding S1 -> AGENT.
  const first = session.applyBindingUpdates(state, { sessionId: SESSION, agentId: AGENT, agentName: 'Atlas', at: '2026-12-24T00:00:00.000Z' }, { homeDir: dir, env: {} });
  assert.equal(first.changed, true);
  assert.deepEqual(first.updatedAgentIds, [AGENT]);
  assert.equal(session.readAnswers(state)[SESSION].agentId, AGENT);

  // Applying the exact same binding again does 0 disk writes!
  const answerPath = path.join(state, 'doorbell', 'session-bindings.json');
  const oldDate = new Date('2026-12-20T00:00:00.000Z');
  fs.utimesSync(answerPath, oldDate, oldDate);
  const noop = session.applyBindingUpdates(state, { sessionId: SESSION, agentId: AGENT }, { homeDir: dir, env: {} });
  assert.equal(noop.changed, false);
  assert.equal(fs.statSync(answerPath).mtimeMs, oldDate.getTime(), '0 disk writes when unchanged');

  // Self-UUIDs and invalid UUIDs are ignored.
  const ignored = session.applyBindingUpdates(state, [{ sessionId: SESSION2, agentId: SESSION2 }, { sessionId: 'bad', agentId: AGENT }], { homeDir: dir, env: {} });
  assert.equal(ignored.changed, false);

  // Rebind AGENT from SESSION -> SESSION2 supersedes stale SESSION entry so 2-session ambiguity does not occur!
  const second = path.join(dir, '.claude', 'sessions');
  fs.writeFileSync(path.join(second, process.ppid + '.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(second, process.pid + '.json'), 'utf8')), pid: process.ppid, sessionId: SESSION2 }));
  const rebind = session.applyBindingUpdates(state, { sessionId: SESSION2, agentId: AGENT }, { homeDir: dir, env: {} });
  assert.equal(rebind.changed, true);
  assert.equal(session.readAnswers(state)[SESSION], undefined, 'prior stale session superseded on single-session rebind');
  assert.equal(session.readAnswers(state)[SESSION2].agentId, AGENT);
  assert.equal(session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state }).length, 1);
  assert.equal(session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state })[0].sessionId, SESSION2);

  // Explicit unbind deletes entry cleanly.
  const unbind = session.applyBindingUpdates(state, { sessionId: SESSION2, agentId: null, action: 'unbind' }, { homeDir: dir, env: {} });
  assert.equal(unbind.changed, true);
  assert.equal(session.readAnswers(state)[SESSION2], undefined);

  // Roster fallback skips non-claude runtimes and intersects localHandles with liveSessions (ignoring dead handles).
  const DEAD_HANDLE = '99999999-9999-4999-8999-999999999999';
  const CODEX_AGENT = '22222222-2222-4222-8222-222222222222';
  const fromRoster = session.applyBindingUpdates(state, {
    recipients: [
      { id: CODEX_AGENT, runtime: 'codex', localHandles: [SESSION] },
      { id: AGENT, runtime: 'claude', localHandles: [DEAD_HANDLE, SESSION] },
    ],
  }, { homeDir: dir, env: {} });
  assert.equal(fromRoster.changed, true);
  assert.equal(session.readAnswers(state)[SESSION].agentId, AGENT);
  assert.equal(session.readAnswers(state)[DEAD_HANDLE], undefined, 'dead historical handles must never be written');
});

test('fetchSessionBindings calls GET /runtime/agentmail/session-bindings once and falls back to POST /runtime/agentmail/roster on 404 (0 /runtime/mcp calls)', async (t) => {
  const dir = workspace(t);
  const creds = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(creds, { recursive: true });
  fs.writeFileSync(path.join(creds, 'nlc-central-installation.json'), JSON.stringify({
    runtimeExchangeUrl: 'https://central.example/runtime/event',
    installationToken: 'tok',
    localPrincipalDigest: 'a'.repeat(64),
  }));

  const seen = [];
  const fetchBindingsOk = async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, at: '2026-12-24T00:00:00.000Z', bindings: [{ sessionId: SESSION, agentId: AGENT, agentName: 'Atlas' }] }),
    };
  };
  const res = await session.fetchSessionBindings([SESSION], { homeDir: dir, env: {} }, fetchBindingsOk);
  assert.deepEqual(res, { bindings: [{ sessionId: SESSION, agentId: AGENT, agentName: 'Atlas' }] });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].url, 'https://central.example/runtime/agentmail/session-bindings?sessionIds=' + SESSION);
  assert.equal(seen[0].headers['x-nlc-agentmail-receiver'], 'node');
  assert.equal(seen[0].headers.authorization, 'Bearer tok');
  assert.equal(seen[0].headers['x-nlc-installation-principal-digest'], 'a'.repeat(64));

  // 404 fallback -> ONE POST /runtime/agentmail/roster
  const fallbackSeen = [];
  const fetch404 = async (url, init) => {
    fallbackSeen.push({ url, method: init.method });
    if (url.includes('/session-bindings')) return { ok: false, status: 404, text: async () => '{}' };
    return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [{ id: AGENT, localHandles: [SESSION] }] }) };
  };
  const fb = await session.fetchSessionBindings([SESSION], { homeDir: dir, env: {} }, fetch404);
  assert.deepEqual(fb, { recipients: [{ id: AGENT, localHandles: [SESSION] }] });
  assert.deepEqual(fallbackSeen.map((x) => x.method + ' ' + new URL(x.url).pathname), [
    'GET /runtime/agentmail/session-bindings',
    'POST /runtime/agentmail/roster',
  ]);
  assert.equal(await session.fetchSessionBindings([SESSION], { homeDir: workspace(t), env: {} }, fetchBindingsOk), null, 'no credential: no call');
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

test('refreshAnswers is strictly pure-local: syncs agent-records.json, prunes >24h dead sessions, and does 0 writes when unchanged', (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const DEAD = '99999999-9999-4999-8999-999999999999';
  const state = path.join(dir, 'state');
  session.writeAnswers(state, { [SESSION]: { agentId: SESSION, at: 1_000_000 }, [DEAD]: { agentId: AGENT, at: 1_000_000 } });
  const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credsDir, { recursive: true });
  fs.writeFileSync(path.join(credsDir, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: {
      [AGENT]: { id: AGENT, name: 'Overseer', runtime: 'claude', linkedSessionId: SESSION, updatedAt: new Date(2_000_000).toISOString() },
    },
  }));
  // Sync local record (within 24h, dead session kept)
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, now: () => 2_000_000 }), true);
  assert.equal(session.readAnswers(state)[SESSION].agentId, AGENT);
  assert.ok(session.readAnswers(state)[DEAD], 'dead session within 24h retained');
  // Unchanged call does 0 disk writes
  const answerPath = path.join(state, 'doorbell', 'session-bindings.json');
  const fixed = new Date('2026-12-20T00:00:00.000Z');
  fs.utimesSync(answerPath, fixed, fixed);
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, now: () => 2_500_000 }), false);
  assert.equal(fs.statSync(answerPath).mtimeMs, fixed.getTime(), '0 disk writes when unchanged');
  // After >24h, dead session is pruned
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, now: () => 1_000_000 + 25 * 3600 * 1000 }), true);
  assert.equal(session.readAnswers(state)[DEAD], undefined, 'dead session >24h pruned');
});

test('wakeAgent performs at most 1 read-only session-bindings lookup on a stale self-UUID cache and delivers to the live session on the first attempt', async (t) => {
  const dir = workspace(t), socketPath = socketPathIn(dir); liveSession(dir, { socketPath });
  const claude = await claudeSocket(t, socketPath);
  const state = answers(dir, { [SESSION]: SESSION });
  fs.mkdirSync(path.join(dir,'.claude','projects','linked'),{recursive:true});
  fs.writeFileSync(path.join(dir,'.claude','projects','linked',SESSION+'.jsonl'),'');
  fs.writeFileSync(path.join(state, 'doorbell.json'), JSON.stringify({
    agents: {
      [AGENT]: { command: process.execPath, args: ['wake'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: '99999999-9999-4999-8999-999999999999', registeredAt: '2026-12-20T00:00:00.000Z' },
    },
  }));
  let fetched = 0;
  const done = await session.wakeAgent(
    { agentId: AGENT, message: 'wake after continue_agent' },
    { homeDir: dir, env: {}, stateRoot: state },
    { fetchBindings: async (ids) => { fetched++; assert.deepEqual(ids, [SESSION]); await new Promise((r) => setTimeout(r, 20)); return { bindings: [{ sessionId: SESSION, agentId: AGENT, agentName: 'Atlas' }] }; } },
  );
  assert.equal(done.submitted, true);
  assert.equal(fetched, 1);
  assert.equal((await claude.next).message.content, 'wake after continue_agent');
  assert.equal(session.readAnswers(state)[SESSION].agentId, AGENT, 'answer cache healed');
  const doorbell = JSON.parse(fs.readFileSync(path.join(state, 'doorbell.json'), 'utf8'));
  assert.equal(doorbell.agents[AGENT].sessionId, SESSION, 'doorbell.json healed to live session');
});

test('non-UUID connection-source_<uuid> agentId resolves across agent-records, SSE, session-bindings, roster, doorbell sync, and wakes idle session with priority now', async (t) => {
  const CONN_AGENT = 'connection-source_aaaa4444-4444-4444-8444-444444444444';
  const dir = workspace(t);
  const socketPath = socketPathIn(dir);
  liveSession(dir, { socketPath, sessionId: SESSION, status: 'idle' });
  const claude = await claudeSocket(t, socketPath);
  const state = path.join(dir, 'state');

  // 1) Local agent-records.json resolution + refreshAnswers + sessionAgents
  const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credsDir, { recursive: true });
  fs.writeFileSync(path.join(credsDir, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: {
      [CONN_AGENT]: { id: CONN_AGENT, name: 'Connected Claude', runtime: 'claude', linkedSessionId: SESSION, updatedAt: new Date(2_000_000).toISOString() },
    },
  }));
  const localMap = session.localSessionAgents({ homeDir: dir, env: {} });
  assert.equal(localMap.get(SESSION)?.agentId, CONN_AGENT, 'localSessionAgents resolves connection-source_*');
  assert.equal(session.refreshAnswers({ homeDir: dir, env: {}, stateRoot: state, now: () => 2_000_000 }), true);
  assert.equal(session.readAnswers(state)[SESSION]?.agentId, CONN_AGENT, 'refreshAnswers stores connection-source_*');
  const listedLocal = session.sessionAgents({ homeDir: dir, env: {}, stateRoot: state });
  assert.equal(listedLocal.length, 1);
  assert.equal(listedLocal[0].agentId, CONN_AGENT);
  assert.equal(listedLocal[0].sessionId, SESSION);

  // Remove agent-records.json and clear cache to verify SSE, /roster, and session-bindings independently.
  fs.rmSync(path.join(credsDir, 'agent-records.json'));
  session.writeAnswers(state, {});

  // 2) SSE agent_binding_updated + doorbell.json sync + unbind
  fs.mkdirSync(path.join(dir,'.claude','projects','linked'),{recursive:true});
  fs.writeFileSync(path.join(dir,'.claude','projects','linked',SESSION+'.jsonl'),'');
  fs.writeFileSync(path.join(state, 'doorbell.json'), JSON.stringify({
    agents: {
      [CONN_AGENT]: { command: process.execPath, args: ['wake'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: '99999999-9999-4999-8999-999999999999', registeredAt: '2026-12-20T00:00:00.000Z' },
    },
  }));
  const sseRes = session.applyBindingUpdates(state, { sessionId: SESSION, agentId: CONN_AGENT, agentName: 'Connected Claude' }, { homeDir: dir, env: {} });
  assert.equal(sseRes.changed, true);
  assert.deepEqual(sseRes.updatedAgentIds, [CONN_AGENT]);
  assert.equal(session.readAnswers(state)[SESSION]?.agentId, CONN_AGENT);
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'doorbell.json'), 'utf8')).agents[CONN_AGENT].sessionId, SESSION, 'syncDoorbellEntry heals connection-source_* entry');

  const unbindRes = session.applyBindingUpdates(state, { sessionId: SESSION, agentId: null, action: 'unbind' }, { homeDir: dir, env: {} });
  assert.equal(unbindRes.changed, true);
  assert.deepEqual(unbindRes.updatedAgentIds, [CONN_AGENT], 'unbind reports connection-source_* in updatedAgentIds');
  assert.equal(session.readAnswers(state)[SESSION], undefined);

  // 3) /roster fallback
  const rosterRes = session.applyBindingUpdates(state, {
    recipients: [{ id: CONN_AGENT, runtime: 'claude', localHandles: [SESSION] }],
  }, { homeDir: dir, env: {} });
  assert.equal(rosterRes.changed, true);
  assert.equal(session.readAnswers(state)[SESSION]?.agentId, CONN_AGENT);

  // 4) GET /runtime/agentmail/session-bindings via wakeAgent on cache miss -> wakes idle socket with priority: 'now'
  session.writeAnswers(state, {});
  fs.mkdirSync(path.join(dir,'.claude','projects','linked'),{recursive:true});
  fs.writeFileSync(path.join(dir,'.claude','projects','linked',SESSION+'.jsonl'),'');
  fs.writeFileSync(path.join(state, 'doorbell.json'), JSON.stringify({
    agents: {
      [CONN_AGENT]: { command: process.execPath, args: ['wake'], env: {}, timeoutMs: 30000, plug: 'claude', sessionId: '99999999-9999-4999-8999-999999999999', registeredAt: '2026-12-20T00:00:00.000Z' },
    },
  }));
  let fetched = 0;
  const done = await session.wakeAgent(
    { agentId: CONN_AGENT, message: 'wake connection-source agent' },
    { homeDir: dir, env: {}, stateRoot: state },
    { fetchBindings: async (ids) => { fetched++; assert.deepEqual(ids, [SESSION]); return { bindings: [{ sessionId: SESSION, agentId: CONN_AGENT }] }; } },
  );
  assert.equal(done.submitted, true);
  assert.equal(fetched, 1);
  const frame = await claude.next;
  assert.equal(frame.message.content, 'wake connection-source agent');
  assert.equal(frame.priority, 'now');
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'doorbell.json'), 'utf8')).agents[CONN_AGENT].sessionId, SESSION);
});

test('still rejects non-UUID sessionId and invalid/path-traversal agentIds', (t) => {
  const dir = workspace(t);
  const socketPath = socketPathIn(dir);
  liveSession(dir, { socketPath, sessionId: SESSION });
  const state = path.join(dir, 'state');

  const badAgents = ['../bad', 'a/b', 'a\\b', 'foo..bar', '', '.hidden', '-dash', 'has space', 'trailing.', 'CON', 'con', 'prn', 'aux', 'nul', 'NUL.txt', 'com1', 'COM9.json', 'lpt1'];
  const updates = [
    ...badAgents.map((agentId) => ({ sessionId: SESSION, agentId })),
    { sessionId: 'not-a-uuid-session', agentId: 'connection-source_aaaa4444-4444-4444-8444-444444444444' },
  ];
  const res = session.applyBindingUpdates(state, updates, { homeDir: dir, env: {} });
  assert.equal(res.changed, false);
  assert.deepEqual(res.updatedAgentIds, []);
  assert.deepEqual(session.readAnswers(state), {});

  // Also rejected in localSessionAgents and syncDoorbellEntry
  const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credsDir, { recursive: true });
  fs.writeFileSync(path.join(credsDir, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: {
      '../bad': { id: '../bad', runtime: 'claude', linkedSessionId: SESSION },
      'a/b': { id: 'a/b', runtime: 'claude', linkedSessionId: SESSION },
      'connection-source_aaaa4444-4444-4444-8444-444444444444': { id: 'connection-source_aaaa4444-4444-4444-8444-444444444444', runtime: 'claude', linkedSessionId: 'not-a-uuid' },
    },
  }));
  assert.equal(session.localSessionAgents({ homeDir: dir, env: {} }).size, 0);
  const record = session.liveSessions({ homeDir: dir, env: {} })[0];
  for (const bad of badAgents) {
    assert.equal(session.syncDoorbellEntry(state, bad, record, { homeDir: dir, env: {} }), false);
  }
  assert.equal(session.syncDoorbellEntry(state, 'connection-source_aaaa4444-4444-4444-8444-444444444444', { ...record, sessionId: 'not-a-uuid' }, { homeDir: dir, env: {} }), false);
});

test('localSessionAgents and normalizeBindingUpdates accept Claude-family runtimes for connection-source_* while still rejecting non-Claude runtimes', async (t) => {
  const CONN_AGENT = 'connection-source_aaaa4444-4444-4444-8444-444444444444';
  const claudeFamily = ['claude', 'claude-desktop', 'claude_desktop', 'claude-code', 'claude-code-nlc-link', 'Claude-Code-NLC-Link'];
  const nonClaude = ['codex', 'kimi', 'hermes', 'openclaw', 'chatgpt'];

  // 1) localSessionAgents + refreshAnswers + wakeAgent accept every Claude-family runtime and reject non-Claude runtimes.
  for (const rt of claudeFamily) {
    const dir = workspace(t);
    const socketPath = socketPathIn(dir);
    liveSession(dir, { socketPath, sessionId: SESSION, status: 'idle' });
    const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
    fs.mkdirSync(credsDir, { recursive: true });
    fs.writeFileSync(path.join(credsDir, 'agent-records.json'), JSON.stringify({
      version: 1,
      agents: {
        [CONN_AGENT]: { id: CONN_AGENT, name: 'Atlas', runtime: rt, linkedSessionId: SESSION, updatedAt: new Date(3_000_000).toISOString() },
        'codex-agent': { id: 'codex-agent', name: 'Codex', runtime: 'codex', linkedSessionId: '22222222-2222-4222-8222-222222222222', updatedAt: new Date(3_000_000).toISOString() },
      },
    }));
    const localMap = session.localSessionAgents({ homeDir: dir, env: {} });
    assert.equal(localMap.get(SESSION)?.agentId, CONN_AGENT, `localSessionAgents must accept runtime=${rt}`);
    assert.equal(localMap.has('22222222-2222-4222-8222-222222222222'), false, 'localSessionAgents must still reject codex');
  }

  for (const rt of nonClaude) {
    const dir = workspace(t);
    const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
    fs.mkdirSync(credsDir, { recursive: true });
    fs.writeFileSync(path.join(credsDir, 'agent-records.json'), JSON.stringify({
      version: 1,
      agents: {
        [CONN_AGENT]: { id: CONN_AGENT, name: 'Other', runtime: rt, linkedSessionId: SESSION, updatedAt: new Date(3_000_000).toISOString() },
      },
    }));
    const localMap = session.localSessionAgents({ homeDir: dir, env: {} });
    assert.equal(localMap.size, 0, `localSessionAgents must reject non-Claude runtime=${rt}`);
  }

  // 2) normalizeBindingUpdates / applyBindingUpdates (/roster fallback) accept Claude-family runtimes and reject non-Claude runtimes.
  for (const rt of claudeFamily) {
    const dir = workspace(t);
    const socketPath = socketPathIn(dir);
    liveSession(dir, { socketPath, sessionId: SESSION, status: 'idle' });
    const state = path.join(dir, 'state');
    const rosterRes = session.applyBindingUpdates(state, {
      recipients: [
        { id: CONN_AGENT, runtime: rt, localHandles: [SESSION] },
        { id: 'other-codex', runtime: 'codex', linkedSessionId: '44444444-4444-4444-8444-444444444444' },
      ],
    }, { homeDir: dir, env: {} });
    assert.equal(rosterRes.changed, true, `/roster fallback must accept runtime=${rt}`);
    assert.equal(session.readAnswers(state)[SESSION]?.agentId, CONN_AGENT, `answers must bind ${CONN_AGENT} for runtime=${rt}`);
    assert.equal(session.readAnswers(state)['44444444-4444-4444-8444-444444444444'], undefined, '/roster fallback must reject codex');
  }

  for (const rt of nonClaude) {
    const dir = workspace(t);
    const socketPath = socketPathIn(dir);
    liveSession(dir, { socketPath, sessionId: SESSION, status: 'idle' });
    const state = path.join(dir, 'state');
    const rosterRes = session.applyBindingUpdates(state, {
      recipients: [{ id: CONN_AGENT, runtime: rt, localHandles: [SESSION] }],
    }, { homeDir: dir, env: {} });
    assert.equal(rosterRes.changed, false, `/roster fallback must reject non-Claude runtime=${rt}`);
    assert.equal(session.readAnswers(state)[SESSION], undefined);
  }

  // 3) End-to-end wakeAgent succeeds for connection-source_* with runtime 'claude-code-nlc-link' from local agent-records.json (0 network calls).
  const dir = workspace(t);
  const socketPath = socketPathIn(dir);
  liveSession(dir, { socketPath, sessionId: SESSION, status: 'idle' });
  const claude = await claudeSocket(t, socketPath);
  const state = path.join(dir, 'state');
  const credsDir = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(credsDir, { recursive: true });
  fs.writeFileSync(path.join(credsDir, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: {
      [CONN_AGENT]: { id: CONN_AGENT, name: 'Atlas', runtime: 'claude-code-nlc-link', linkedSessionId: SESSION, updatedAt: new Date(4_000_000).toISOString() },
    },
  }));
  let fetched = 0;
  const done = await session.wakeAgent(
    { agentId: CONN_AGENT, message: 'wake atlas claude-code-nlc-link' },
    { homeDir: dir, env: {}, stateRoot: state },
    { fetchBindings: async () => { fetched++; return null; } },
  );
  assert.equal(done.submitted, true);
  assert.equal(fetched, 0, 'resolved directly from local agent-records.json with 0 Central fetches');
  const frame = await claude.next;
  assert.equal(frame.message.content, 'wake atlas claude-code-nlc-link');
  assert.equal(frame.priority, 'now');
});

test('fetchSessionBindings multi-profile 401 fallback, working-cred memory, 403 auth vs route_disabled, rotation recovery, deduplication, and explicit env priority', async (t) => {
  const writeCred = (credDir, { url = 'https://central.example/runtime/event', token, digest }) => {
    fs.mkdirSync(credDir, { recursive: true });
    fs.writeFileSync(path.join(credDir, 'nlc-central-installation.json'), JSON.stringify({
      runtimeExchangeUrl: url,
      runtimeInstallationToken: token,
      localPrincipalDigest: digest,
    }));
  };
  const resetCache = () => {
    if (typeof session._resetWorkingCredentialCache === 'function') session._resetWorkingCredentialCache();
  };
  t.after(resetCache);

  // 1) Multi-profile 401 fallback + working-cred memory (0 /roster calls on 401 cred; next call hits working cred directly)
  {
    resetCache();
    const dir = workspace(t);
    writeCred(path.join(dir, '.claude', 'nlc-central-v2', 'credentials'), { token: 'stale-tok', digest: '1'.repeat(64) });
    writeCred(path.join(dir, '.nlc-work', 'nlc-central-v2', 'credentials'), { token: 'work-tok', digest: '2'.repeat(64) });

    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ path: new URL(url).pathname, method: init.method, auth: init.headers.authorization });
      if (init.headers.authorization === 'Bearer stale-tok') {
        return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) };
      }
      if (init.headers.authorization === 'Bearer work-tok') {
        return { ok: true, status: 200, text: async () => JSON.stringify({ bindings: [{ sessionId: SESSION, agentId: AGENT }] }) };
      }
      return { ok: false, status: 500, text: async () => '{}' };
    };

    const first = await session.fetchSessionBindings([SESSION], { homeDir: dir, env: {} }, fetchImpl);
    assert.deepEqual(first, { bindings: [{ sessionId: SESSION, agentId: AGENT }] });
    assert.deepEqual(calls, [
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer stale-tok' },
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer work-tok' },
    ], '401 must skip /roster and fall back to ~/.nlc-work');

    calls.length = 0;
    const second = await session.fetchSessionBindings([SESSION], { homeDir: dir, env: {} }, fetchImpl);
    assert.deepEqual(second, { bindings: [{ sessionId: SESSION, agentId: AGENT }] });
    assert.deepEqual(calls, [
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer work-tok' },
    ], 'subsequent call must hit remembered working cred directly with 0 hits to stale cred');

    // 4) Credential rotation recovery: remembered working cred later returns 401 -> invalidates & falls back to newly valid cred
    calls.length = 0;
    const rotatedFetch = async (url, init) => {
      calls.push({ path: new URL(url).pathname, method: init.method, auth: init.headers.authorization });
      if (init.headers.authorization === 'Bearer work-tok') {
        return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) };
      }
      if (init.headers.authorization === 'Bearer stale-tok') {
        return { ok: true, status: 200, text: async () => JSON.stringify({ bindings: [{ sessionId: SESSION, agentId: AGENT }] }) };
      }
      return { ok: false, status: 500, text: async () => '{}' };
    };
    const rotated = await session.fetchSessionBindings([SESSION], { homeDir: dir, env: {} }, rotatedFetch);
    assert.deepEqual(rotated, { bindings: [{ sessionId: SESSION, agentId: AGENT }] });
    assert.deepEqual(calls, [
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer work-tok' },
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer stale-tok' },
    ], 'rotation recovery must invalidate stale cached cred and fall back');

    calls.length = 0;
    const afterRotate = await session.fetchSessionBindings([SESSION], { homeDir: dir, env: {} }, rotatedFetch);
    assert.deepEqual(afterRotate, { bindings: [{ sessionId: SESSION, agentId: AGENT }] });
    assert.deepEqual(calls, [
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer stale-tok' },
    ], 'newly valid cred is now remembered');
  }

  // 2) Multi-profile 403 source_credential_invalid fallback (skips /roster on auth-rejected 403)
  {
    resetCache();
    const dir = workspace(t);
    writeCred(path.join(dir, '.claude', 'nlc-central-v2', 'credentials'), { token: 'revoked-tok', digest: '3'.repeat(64) });
    writeCred(path.join(dir, '.nlc-work', 'nlc-central-v2', 'credentials'), { token: 'good-tok', digest: '4'.repeat(64) });

    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ path: new URL(url).pathname, method: init.method, auth: init.headers.authorization });
      if (init.headers.authorization === 'Bearer revoked-tok') {
        return { ok: false, status: 403, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ bindings: [{ sessionId: SESSION, agentId: AGENT }] }) };
    };
    const res = await session.fetchSessionBindings([SESSION], { homeDir: dir, env: {} }, fetchImpl);
    assert.deepEqual(res, { bindings: [{ sessionId: SESSION, agentId: AGENT }] });
    assert.deepEqual(calls, [
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer revoked-tok' },
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer good-tok' },
    ], '403 source_credential_invalid must skip /roster and advance to next profile');
  }

  // 3) Legacy route-unsupported 403 preserved: falls back to /roster on same cred; if /roster also returns 401/403, advances to next profile
  {
    resetCache();
    const dir = workspace(t);
    writeCred(path.join(dir, '.claude', 'nlc-central-v2', 'credentials'), { token: 'legacy-tok', digest: '5'.repeat(64) });
    writeCred(path.join(dir, '.nlc-work', 'nlc-central-v2', 'credentials'), { token: 'backup-tok', digest: '6'.repeat(64) });

    const callsA = [];
    const resA = await session.fetchSessionBindings([SESSION], { homeDir: dir, env: {} }, async (url, init) => {
      const p = new URL(url).pathname;
      callsA.push({ path: p, method: init.method, auth: init.headers.authorization });
      if (p.endsWith('/session-bindings')) {
        return { ok: false, status: 403, text: async () => JSON.stringify({ error: 'route_disabled' }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [{ id: AGENT, localHandles: [SESSION] }] }) };
    });
    assert.deepEqual(resA, { recipients: [{ id: AGENT, localHandles: [SESSION] }] });
    assert.deepEqual(callsA, [
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer legacy-tok' },
      { path: '/runtime/agentmail/roster', method: 'POST', auth: 'Bearer legacy-tok' },
    ], 'legacy route_disabled 403 must fall back to /roster on the same credential');

    resetCache();
    const callsB = [];
    const resB = await session.fetchSessionBindings([SESSION], { homeDir: dir, env: {} }, async (url, init) => {
      const p = new URL(url).pathname;
      callsB.push({ path: p, method: init.method, auth: init.headers.authorization });
      if (init.headers.authorization === 'Bearer legacy-tok') {
        if (p.endsWith('/session-bindings')) return { ok: false, status: 403, text: async () => JSON.stringify({ error: 'route_disabled' }) };
        return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ bindings: [{ sessionId: SESSION, agentId: AGENT }] }) };
    });
    assert.deepEqual(resB, { bindings: [{ sessionId: SESSION, agentId: AGENT }] });
    assert.deepEqual(callsB, [
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer legacy-tok' },
      { path: '/runtime/agentmail/roster', method: 'POST', auth: 'Bearer legacy-tok' },
      { path: '/runtime/agentmail/session-bindings', method: 'GET', auth: 'Bearer backup-tok' },
    ], 'when /roster on first cred returns 401/403, advance to next profile');
  }

  // 5) Deduplication: two profile files with identical (exchangeUrl, token, digest) -> only ONE HTTP attempt
  {
    resetCache();
    const dir = workspace(t);
    writeCred(path.join(dir, '.claude', 'nlc-central-v2', 'credentials'), { token: 'dup-tok', digest: '7'.repeat(64) });
    writeCred(path.join(dir, '.nlc-dup', 'nlc-central-v2', 'credentials'), { token: 'dup-tok', digest: '7'.repeat(64) });

    let attempts = 0;
    const res = await session.fetchSessionBindings([SESSION], { homeDir: dir, env: {} }, async () => {
      attempts++;
      return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'source_credential_invalid' }) };
    });
    assert.equal(res, null);
    assert.equal(attempts, 1, 'identical credentials across multiple profile files must be attempted only once');
  }

  // 6) Explicit env priority: CLAUDE_CONFIG_DIR or NLC_CENTRAL_CREDENTIAL_DIR tried FIRST ahead of cached/auto-discovered profile
  {
    resetCache();
    const dir = workspace(t);
    const explicitClaude = path.join(dir, 'explicit-claude');
    const explicitCredDir = path.join(dir, 'explicit-cred-dir');
    writeCred(path.join(dir, '.nlc-work', 'nlc-central-v2', 'credentials'), { token: 'cached-work-tok', digest: '8'.repeat(64) });
    writeCred(path.join(explicitClaude, 'nlc-central-v2', 'credentials'), { token: 'explicit-claude-tok', digest: '9'.repeat(64) });
    writeCred(explicitCredDir, { token: 'explicit-env-tok', digest: 'a'.repeat(64) });

    // First prime cache with cached-work-tok
    await session.fetchSessionBindings([SESSION], { homeDir: dir, env: {} }, async () => ({
      ok: true, status: 200, text: async () => JSON.stringify({ bindings: [{ sessionId: SESSION, agentId: AGENT }] }),
    }));

    const seenClaudeEnv = [];
    await session.fetchSessionBindings([SESSION], { homeDir: dir, env: { CLAUDE_CONFIG_DIR: explicitClaude } }, async (_url, init) => {
      seenClaudeEnv.push(init.headers.authorization);
      return { ok: true, status: 200, text: async () => JSON.stringify({ bindings: [{ sessionId: SESSION, agentId: AGENT }] }) };
    });
    assert.deepEqual(seenClaudeEnv, ['Bearer explicit-claude-tok'], 'explicit CLAUDE_CONFIG_DIR must take priority over cached auto-discovered profile');

    const seenCredEnv = [];
    await session.fetchSessionBindings([SESSION], { homeDir: dir, env: { NLC_CENTRAL_CREDENTIAL_DIR: explicitCredDir } }, async (_url, init) => {
      seenCredEnv.push(init.headers.authorization);
      return { ok: true, status: 200, text: async () => JSON.stringify({ bindings: [{ sessionId: SESSION, agentId: AGENT }] }) };
    });
    assert.deepEqual(seenCredEnv, ['Bearer explicit-env-tok'], 'explicit NLC_CENTRAL_CREDENTIAL_DIR must take priority over cached auto-discovered profile');
  }
});

test('inspectSessions clears stale lastStopReason on user/tool_result rows and does not let stale end_turn override record.status === busy', (t) => {
  session._clearInspectCache();
  const dir = workspace(t);
  const socketPath = socketPathIn(dir);
  const projDir = path.join(dir, '.claude', 'projects', 'busy-reset-test');
  const subDir = path.join(projDir, SESSION, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const mainTranscript = path.join(projDir, SESSION + '.jsonl');
  const subTranscript = path.join(subDir, 'agent-worker-1.jsonl');
  const t1 = '2026-12-28T10:00:00.000Z';
  const t2 = '2026-12-28T10:01:00.000Z';
  const t3 = '2026-12-28T10:02:00.000Z';

  const writeSession = (status) => {
    const sessionsDir = path.join(dir, '.claude', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, process.pid + '.json'), JSON.stringify({
      pid: process.pid,
      sessionId: SESSION,
      cwd: dir,
      startedAt: Date.now(),
      entrypoint: 'claude-desktop',
      messagingSocketPath: socketPath,
      transcriptPath: mainTranscript,
      ...(status !== undefined ? { status } : {}),
    }));
  };

  // 1) Turn 1 assistant (end_turn) -> Turn 2 user prompt -> busy on both main (no explicit status) and subagent!
  writeSession(undefined);
  fs.writeFileSync(mainTranscript, [
    JSON.stringify({ type: 'assistant', timestamp: t1, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done turn 1' }] } }),
    JSON.stringify({ type: 'user', timestamp: t2, message: { content: 'Start turn 2' } }),
  ].join('\n') + '\n');
  fs.writeFileSync(subTranscript, [
    JSON.stringify({ type: 'assistant', timestamp: t1, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sub turn 1' }] } }),
    JSON.stringify({ type: 'user', timestamp: t2, message: { content: 'Sub turn 2' } }),
  ].join('\n') + '\n');
  session._clearInspectCache();
  let rows = session.inspectSessions({ homeDir: dir, env: {}, now: () => Date.parse(t3), isAlive: () => true });
  let main = rows.find((r) => !r.isSubagent);
  let sub = rows.find((r) => r.isSubagent);
  assert.equal(main.isBusy, true, 'main session with Turn 2 user prompt after Turn 1 end_turn must be busy');
  assert.equal(main.isIdle, false);
  assert.equal(sub.isBusy, true, 'subagent with Turn 2 user prompt after Turn 1 end_turn must be busy');
  assert.equal(sub.isIdle, false);

  // 2) assistant (tool_use) -> user (tool_result) with no follow-up assistant yet -> busy!
  fs.writeFileSync(mainTranscript, [
    JSON.stringify({ type: 'assistant', timestamp: t1, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Earlier turn' }] } }),
    JSON.stringify({ type: 'assistant', timestamp: t2, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'a.js' } }] } }),
    JSON.stringify({ type: 'user', timestamp: t2, message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }] } }),
  ].join('\n') + '\n');
  session._clearInspectCache();
  rows = session.inspectSessions({ homeDir: dir, env: {}, now: () => Date.parse(t3), isAlive: () => true });
  main = rows.find((r) => !r.isSubagent);
  assert.equal(main.isBusy, true, 'tool_result awaiting assistant reply must be busy');
  assert.equal(main.isIdle, false);

  // 3) record.status === 'busy' with prior Turn 1 end_turn transcript -> MUST remain busy!
  writeSession('busy');
  fs.writeFileSync(mainTranscript, [
    JSON.stringify({ type: 'assistant', timestamp: t1, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Turn 1 done' }] } }),
  ].join('\n') + '\n');
  session._clearInspectCache();
  rows = session.inspectSessions({ homeDir: dir, env: {}, now: () => Date.parse(t3), isAlive: () => true });
  main = rows.find((r) => !r.isSubagent);
  assert.equal(main.isBusy, true, 'explicit record.status === busy must NOT be overridden by stale transcript end_turn');
  assert.equal(main.isIdle, false);

  // 4) Turn 2 completes with assistant (stop_reason: 'end_turn') and status is no longer busy -> returns to idle!
  writeSession(undefined);
  fs.writeFileSync(mainTranscript, [
    JSON.stringify({ type: 'assistant', timestamp: t1, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Turn 1 done' }] } }),
    JSON.stringify({ type: 'user', timestamp: t2, message: { content: 'Turn 2 prompt' } }),
    JSON.stringify({ type: 'assistant', timestamp: t3, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Turn 2 done' }] } }),
  ].join('\n') + '\n');
  session._clearInspectCache();
  rows = session.inspectSessions({ homeDir: dir, env: {}, now: () => Date.parse(t3), isAlive: () => true });
  main = rows.find((r) => !r.isSubagent);
  assert.equal(main.isIdle, true, 'completed Turn 2 with end_turn must return to idle');
  assert.equal(main.isBusy, false);

  // 5) Meta user entry ({ type: 'user', isMeta: true }) after end_turn MUST NOT clear lastStopReason (stays idle)!
  fs.writeFileSync(mainTranscript, [
    JSON.stringify({ type: 'assistant', timestamp: t1, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Turn 2 done' }] } }),
    JSON.stringify({ type: 'user', isMeta: true, timestamp: t2, message: { content: 'system metadata note' } }),
  ].join('\n') + '\n');
  session._clearInspectCache();
  rows = session.inspectSessions({ homeDir: dir, env: {}, now: () => Date.parse(t3), isAlive: () => true });
  main = rows.find((r) => !r.isSubagent);
  assert.equal(main.isIdle, true, 'isMeta: true user row after end_turn must keep session idle');
  assert.equal(main.isBusy, false);
});
