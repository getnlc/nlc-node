'use strict';
// NN2-2026-12-21-01: TDD suite for the Automatic 15-Minute Telemetry-Driven Dead-Loop Watchdog.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const {
  createDeadLoopWatchdog,
  isSafeToKillProcess,
  defaultKillProcessTree,
} = require('../../lib/nlc-node/dead-loop-watchdog.cjs');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
const { startLoopbackServer } = require('../../lib/nlc-node/loopback-server.cjs');
const { renderBundle } = require('../../scripts/nlc-node/bundle-core.cjs');
const claudePlug = require('../../packages/nlc-central-transport/plugs/claude-plug.cjs');
const agyPlug = require('../../packages/nlc-central-transport/plugs/antigravity-plug.cjs');
const agyWake = require('../../packages/nlc-central-transport/plugs/antigravity-desktop-wake.cjs');

const PLUGS_DIR = path.resolve(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
const MIN = 60 * 1000;
const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';
const DIGEST_CLAUDE = 'a'.repeat(64);
const DIGEST_AGY = 'b'.repeat(64);

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return Boolean(err && err.code === 'EPERM'); }
}

async function waitPidDead(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

function writeClaudeSessionFixture({ homeDir, pid = process.pid, sessionId = UUID_1, status = 'busy', cwd, lines = [], subagents = [] }) {
  const claudeDir = path.join(homeDir, '.claude');
  const sessionsDir = path.join(claudeDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const workspace = cwd || path.join(homeDir, 'workspace-claude');
  fs.mkdirSync(workspace, { recursive: true });
  const slug = workspace.replace(/[^a-zA-Z0-9]/g, '-');
  const projDir = path.join(claudeDir, 'projects', slug);
  fs.mkdirSync(projDir, { recursive: true });
  const transcriptPath = path.join(projDir, sessionId + '.jsonl');
  fs.writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''));
  const record = {
    pid,
    sessionId,
    cwd: workspace,
    entrypoint: 'claude-desktop',
    peerProtocol: 1,
    hostSessionId: 'local_' + sessionId,
    messagingSocketPath: '\\\\.\\pipe\\LOCAL\\cc-msg-test-' + pid,
    status,
    transcriptPath,
  };
  fs.writeFileSync(path.join(sessionsDir, pid + '.json'), JSON.stringify(record));
  for (const sub of subagents) {
    const subDir = path.join(projDir, sessionId, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const subFile = path.join(subDir, `agent-${sub.id}.jsonl`);
    fs.writeFileSync(subFile, sub.lines.map((l) => JSON.stringify(l)).join('\n') + (sub.lines.length ? '\n' : ''));
    if (sub.mtimeMs) {
      const dt = new Date(sub.mtimeMs);
      fs.utimesSync(subFile, dt, dt);
    }
  }
  return { workspace, transcriptPath };
}

function writeAntigravityFixture({ homeDir, lsPid = process.pid, conversationId = UUID_2, steps = [], transcriptLines = [], dbMtimeMs = null }) {
  const agyDir = path.join(homeDir, '.gemini', 'antigravity');
  const daemonDir = path.join(agyDir, 'daemon');
  const convDir = path.join(agyDir, 'conversations');
  const logsDir = path.join(agyDir, 'brain', conversationId, '.system_generated', 'logs');
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  if (lsPid) {
    fs.writeFileSync(path.join(daemonDir, 'hub_49999.json'), JSON.stringify({ pid: lsPid, httpPort: 49999, httpsPort: 49998 }));
  }
  const dbPath = path.join(convDir, conversationId + '.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, error_details BLOB, metadata BLOB, step_payload BLOB);');
    const ins = db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, error_details, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?)');
    for (const s of steps) {
      ins.run(
        s.idx,
        s.step_type ?? 0,
        s.status ?? 3,
        s.error_details ? Buffer.from(String(s.error_details), 'utf8') : null,
        s.metadata ? Buffer.from(String(s.metadata), 'utf8') : null,
        s.step_payload ? Buffer.from(String(s.step_payload), 'utf8') : null,
      );
    }
  } finally {
    db.close();
  }
  if (dbMtimeMs) {
    const dt = new Date(dbMtimeMs);
    fs.utimesSync(dbPath, dt, dt);
  }
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');
  if (transcriptLines.length > 0) {
    fs.writeFileSync(transcriptPath, transcriptLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
  return { dbPath, transcriptPath };
}

function writeCredential({ file, url, token, digest }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    runtimeExchangeUrl: url,
    runtimeInstallationToken: token,
    installationToken: token,
    localPrincipalDigest: digest,
  }));
}

async function startMockCentral(t) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch {}
      let decodedHost = null;
      try {
        if (req.headers['x-nlc-host']) {
          decodedHost = JSON.parse(Buffer.from(String(req.headers['x-nlc-host']), 'base64url').toString('utf8'));
        }
      } catch {}
      received.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization || '',
        xNlcHostRaw: req.headers['x-nlc-host'] || '',
        xNlcHost: decodedHost,
        body: parsed,
      });
      res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
      res.end(JSON.stringify({ ok: true, accepted: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return { port: server.address().port, received };
}

// ============================================================================
// 1. NO BLIND SILENCE TIMERS (the owner's ruling, Dec 2-3 / REPA-2026-12-02-18)
// ============================================================================

test('1a. Idle Claude session silent for 45 min -> 0 kills, 0 events, 0 getProcesses calls', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-idle-claude-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const oldIso = new Date(nowMs - 45 * MIN).toISOString();

  writeClaudeSessionFixture({
    homeDir,
    status: 'idle',
    lines: [
      { type: 'assistant', timestamp: oldIso, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done!' }] } },
    ],
  });

  let procCalls = 0;
  let killCalls = 0;
  const events = [];
  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'claude', desktop: claudePlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => { procCalls++; return []; },
    killProcessTree: () => { killCalls++; return { killed: true }; },
    onEvent: (ev) => events.push(ev),
  });

  const res = await wd.tick();
  assert.equal(events.length, 0, 'idle Claude session must emit 0 events');
  assert.equal(res.events.length, 0);
  assert.equal(killCalls, 0, 'idle Claude session must perform 0 kills');
  assert.equal(procCalls, 0, 'idle Claude session must perform 0 OS process-list spawns');
  await wd.stop();
});

test('1b. Idle Antigravity conversation (steps.status = 8) silent for 45 min -> 0 kills, 0 events, 0 getProcesses calls', async (t) => {
  agyWake._clearInspectCache();
  const homeDir = tmpDir(t, 'nlc-wd-idle-agy-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const oldIso = new Date(nowMs - 45 * MIN).toISOString();

  writeAntigravityFixture({
    homeDir,
    conversationId: UUID_2,
    steps: [
      { idx: 1, step_type: 132, status: 3 },
      { idx: 2, step_type: 15, status: 8 },
    ],
    transcriptLines: [
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: oldIso, content: 'All set.' },
    ],
  });

  let procCalls = 0;
  let killCalls = 0;
  const events = [];
  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'antigravity', desktop: agyPlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => { procCalls++; return []; },
    killProcessTree: () => { killCalls++; return { killed: true }; },
    onEvent: (ev) => events.push(ev),
  });

  const res = await wd.tick();
  assert.equal(events.length, 0, 'idle Antigravity conversation must emit 0 events');
  assert.equal(res.events.length, 0);
  assert.equal(killCalls, 0);
  assert.equal(procCalls, 0, 'idle Antigravity conversation must perform 0 OS process-list spawns');
  await wd.stop();
});

test('1c. Parent waiting 20 min on a healthy progressing child subagent (Claude & Antigravity) -> 0 kills, 0 events', async (t) => {
  agyWake._clearInspectCache();
  const homeDir = tmpDir(t, 'nlc-wd-parent-wait-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const twentyMinAgo = new Date(nowMs - 20 * MIN).toISOString();
  const twoMinAgo = new Date(nowMs - 2 * MIN).toISOString();

  // Claude parent waiting on Agent tool, child subagent actively editing 2 min ago
  writeClaudeSessionFixture({
    homeDir,
    sessionId: UUID_1,
    status: 'busy',
    lines: [
      { type: 'assistant', timestamp: twentyMinAgo, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-agent-1', name: 'Agent', input: { prompt: 'do work' } }] } },
    ],
    subagents: [
      {
        id: 'child-healthy',
        mtimeMs: nowMs - 2 * MIN,
        lines: [
          { type: 'assistant', timestamp: twoMinAgo, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'sub-tu-1', name: 'Edit', input: { file_path: 'a.cjs' } }] } },
          { type: 'user', timestamp: twoMinAgo, message: { content: [{ type: 'tool_result', tool_use_id: 'sub-tu-1', content: 'ok' }] } },
        ],
      },
    ],
  });

  // Antigravity parent waiting on invoke_subagent, child conversation active 2 min ago
  writeAntigravityFixture({
    homeDir,
    conversationId: UUID_2,
    steps: [
      { idx: 10, step_type: 132, status: 2 },
    ],
    transcriptLines: [
      { step_index: 9, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: twentyMinAgo, tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Worker' } }] },
      { step_index: 10, type: 'GENERIC', status: 'DONE', created_at: twentyMinAgo, content: JSON.stringify({ conversationId: UUID_3 }) },
    ],
  });
  writeAntigravityFixture({
    homeDir,
    conversationId: UUID_3,
    steps: [
      { idx: 5, step_type: 132, status: 2 },
    ],
    transcriptLines: [
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: twentyMinAgo, content: `sender=${UUID_2}` },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: twoMinAgo, tool_calls: [{ name: 'edit_file', args: { Path: 'x.cjs' } }] },
    ],
  });

  let killCalls = 0;
  const events = [];
  const wd = createDeadLoopWatchdog({
    plugs: [
      { name: 'claude', desktop: claudePlug.desktop },
      { name: 'antigravity', desktop: agyPlug.desktop },
    ],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => [],
    killProcessTree: () => { killCalls++; return { killed: true }; },
    onEvent: (ev) => events.push(ev),
  });

  await wd.tick();
  assert.equal(events.length, 0, 'parent waiting on healthy progressing child subagent must NOT be flagged');
  assert.equal(killCalls, 0);
  await wd.stop();
});

test('1d. Long-running active command (20 min) with workspace file/git HEAD update OR distinct output growth 2 min ago -> 0 kills, 0 events', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-progress-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const twentyMinAgo = nowMs - 20 * MIN;
  const twoMinAgo = nowMs - 2 * MIN;

  // Case A: Workspace .git/index updated 2 min ago
  const wsDir = path.join(homeDir, 'repo');
  fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
  const gitIndex = path.join(wsDir, '.git', 'index');
  fs.writeFileSync(gitIndex, 'updated-index');
  fs.utimesSync(gitIndex, new Date(twoMinAgo), new Date(twoMinAgo));

  // Case B: Output file grew with distinct lines 2 min ago
  const outFile = path.join(homeDir, 'build.log');
  fs.writeFileSync(outFile, 'step 1 compiled module A\nstep 2 compiled module B\nstep 3 running tests\n');
  fs.utimesSync(outFile, new Date(twoMinAgo), new Date(twoMinAgo));

  const syntheticPlug = {
    name: 'synth',
    desktop: {
      inspectSessions() {
        return [
          {
            runtime: 'synth',
            agentId: UUID_1,
            sessionId: UUID_1,
            isSubagent: false,
            isIdle: false,
            isBusy: true,
            waitingOnActiveChildSubagent: false,
            workerPid: 1000,
            workspaceDir: wsDir,
            outputPath: null,
            lastActionAt: twentyMinAgo,
            openToolCall: { id: 't1', name: 'Bash', commandLine: 'npm run build', startedAt: twentyMinAgo },
            recentToolCalls: [],
            matchedChildPids: [{ pid: 1001, ppid: 1000, name: 'bash.exe', commandLine: 'bash -c "npm run build"', creationTimeMs: twentyMinAgo }],
          },
          {
            runtime: 'synth',
            agentId: UUID_2,
            sessionId: UUID_2,
            isSubagent: false,
            isIdle: false,
            isBusy: true,
            waitingOnActiveChildSubagent: false,
            workerPid: 2000,
            workspaceDir: null,
            outputPath: outFile,
            lastActionAt: twentyMinAgo,
            openToolCall: { id: 't2', name: 'Bash', commandLine: 'npm test', startedAt: twentyMinAgo },
            recentToolCalls: [],
            matchedChildPids: [{ pid: 2001, ppid: 2000, name: 'bash.exe', commandLine: 'bash -c "npm test"', creationTimeMs: twentyMinAgo }],
          },
        ];
      },
    },
  };

  let killCalls = 0;
  const events = [];
  const wd = createDeadLoopWatchdog({
    plugs: [syntheticPlug],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => [
      { pid: 1000, ppid: 1, name: 'worker.exe', commandLine: 'worker', creationTimeMs: twentyMinAgo - 10000 },
      { pid: 1001, ppid: 1000, name: 'bash.exe', commandLine: 'bash -c "npm run build"', creationTimeMs: twentyMinAgo },
      { pid: 2000, ppid: 1, name: 'worker.exe', commandLine: 'worker', creationTimeMs: twentyMinAgo - 10000 },
      { pid: 2001, ppid: 2000, name: 'bash.exe', commandLine: 'bash -c "npm test"', creationTimeMs: twentyMinAgo },
    ],
    killProcessTree: () => { killCalls++; return { killed: true }; },
    onEvent: (ev) => events.push(ev),
  });

  await wd.tick();
  assert.equal(events.length, 0, 'legitimately progressing long-running commands must NOT be flagged or killed');
  assert.equal(killCalls, 0);
  await wd.stop();
});

// ============================================================================
// 2. GENUINE DEAD-LOOP DETECTION + SAFE TERMINATION + STRUCTURED EVENT
// ============================================================================

test('2a. Real spawned stuck child wait-loop (Claude): actually kills child PID, emits structured event with raw lastActionAt to mock Central & local audit log', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-real-claude-');
  const stateRoot = path.join(homeDir, 'state');
  const central = await startMockCentral(t);

  writeCredential({
    file: path.join(homeDir, '.claude', 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'),
    url: `http://127.0.0.1:${central.port}/runtime/event`,
    token: 'claude-secret-token-123',
    digest: DIGEST_CLAUDE,
  });

  // Spawn a REAL harmless sleeping Node child process!
  const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  assert.ok(child.pid > 0 && isPidAlive(child.pid), 'real test child process must be alive before watchdog tick');

  const realNow = Date.now();
  const stuckStartedMs = realNow - 16 * MIN;
  const stuckStartedIso = new Date(stuckStartedMs).toISOString();

  // Backdate workspace mtime so workspace shows no recent progress
  const wsDir = path.join(homeDir, 'ws-stale');
  fs.mkdirSync(wsDir, { recursive: true });
  const staleFile = path.join(wsDir, 'README.md');
  fs.writeFileSync(staleFile, 'stale');
  const staleDt = new Date(realNow - 30 * MIN);
  fs.utimesSync(staleFile, staleDt, staleDt);
  fs.utimesSync(wsDir, staleDt, staleDt);

  writeClaudeSessionFixture({
    homeDir,
    pid: process.pid,
    sessionId: UUID_1,
    status: 'busy',
    cwd: wsDir,
    lines: [
      {
        type: 'assistant',
        timestamp: stuckStartedIso,
        message: {
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'tu-stuck-1', name: 'Bash', input: { command: 'node -e "setTimeout(() => {}, 60000)"' } }],
        },
      },
    ],
  });

  const events = [];
  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'claude', desktop: claudePlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    now: () => realNow,
    getProcesses: () => [
      { pid: process.pid, ppid: 1, name: 'claude.exe', commandLine: 'claude.exe', creationTimeMs: realNow - 60 * MIN },
      { pid: child.pid, ppid: process.pid, name: process.platform === 'win32' ? 'node.exe' : 'node', commandLine: 'node -e "setTimeout(() => {}, 60000)"', creationTimeMs: stuckStartedMs },
    ],
    killProcessTree: defaultKillProcessTree,
    onEvent: (ev) => events.push(ev),
  });

  const res = await wd.tick();
  assert.equal(res.events.length, 1);
  assert.equal(events.length, 1);
  const ev = events[0];
  assert.equal(ev.eventType, 'dead_loop');
  assert.equal(ev.runtime, 'claude');
  assert.equal(ev.sessionId, UUID_1);
  assert.equal(ev.isSubagent, false);
  assert.equal(ev.lastActionAt, stuckStartedIso, 'lastActionAt must be exact raw timestamp');
  assert.equal(ev.reason, 'stuck_tool_child_pid');
  assert.deepEqual(ev.evidence.matchedChildPids, [child.pid]);
  assert.deepEqual(ev.evidence.terminatedPids, [child.pid]);
  assert.equal(ev.evidence.terminationOutcome, 'killed_stuck_child');
  assert.equal(ev.evidence.workspaceChanged, false);
  assert.ok(ev.hostBootId && typeof ev.hostBootId === 'string');

  // Verify the REAL child process was actually killed on the OS!
  assert.equal(await waitPidDead(child.pid), true, `stuck child PID ${child.pid} must actually be killed on the OS`);

  // Verify Central received authenticated keep-alive POST to /runtime/mcp (watchdog_event + delta host_reconcile)!
  const wdReqs = central.received.filter((r) => r.body?.params?.arguments?.arguments?.view === 'watchdog_event');
  assert.equal(wdReqs.length, 1);
  const req = wdReqs[0];
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/runtime/mcp');
  assert.equal(req.authorization, 'Bearer claude-secret-token-123');
  assert.deepEqual(req.xNlcHost, {
    NLC_CENTRAL_INSTALLATION_PRINCIPAL_DIGEST: DIGEST_CLAUDE,
    NLC_RUNTIME_ID: 'claude',
  });
  assert.equal(req.body.method, 'tools/call');
  assert.equal(req.body.params.name, 'central');
  assert.equal(req.body.params.arguments.product, 'agent-flow');
  assert.equal(req.body.params.arguments.action, 'job_board');
  assert.equal(req.body.params.arguments.arguments.view, 'watchdog_event');
  assert.equal(req.body.params.arguments.arguments.event.eventId, ev.eventId);
  assert.equal(ev.lastToolName, 'Bash');
  assert.equal(ev.lastToolAt, stuckStartedIso);
  assert.equal(ev.toolCallCount, 1);
  assert.equal(ev.consecutiveSameToolCount, 1);
  assert.deepEqual(ev.activeChildPids, [child.pid]);

  // Verify local audit log wrote the record with centralDelivered: true
  const auditLines = fs.readFileSync(path.join(stateRoot, 'watchdog-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(auditLines.length, 1);
  assert.equal(auditLines[0].eventId, ev.eventId);
  assert.equal(auditLines[0].centralDelivered, true);
  assert.equal(auditLines[0].centralStatus, 200);
  await wd.stop();
});

test('2b. Real spawned stuck child wait-loop (Antigravity subagent): actually kills child PID, emits stalled_subagent to Antigravity Central', async (t) => {
  agyWake._clearInspectCache();
  const homeDir = tmpDir(t, 'nlc-wd-real-agy-');
  const stateRoot = path.join(homeDir, 'state');
  const central = await startMockCentral(t);

  writeCredential({
    file: path.join(homeDir, '.gemini', 'config', 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'),
    url: `http://127.0.0.1:${central.port}/runtime/event`,
    token: 'agy-secret-token-456',
    digest: DIGEST_AGY,
  });

  const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  assert.ok(child.pid > 0 && isPidAlive(child.pid));

  const realNow = Date.now();
  const stuckStartedMs = realNow - 16 * MIN;
  const stuckStartedIso = new Date(stuckStartedMs).toISOString();

  writeAntigravityFixture({
    homeDir,
    lsPid: process.pid,
    conversationId: UUID_3,
    steps: [
      { idx: 1, step_type: 101, status: 3 },
      { idx: 2, step_type: 132, status: 2, step_payload: 'node -e "setTimeout(() => {}, 60000)"' },
    ],
    transcriptLines: [
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: stuckStartedIso, content: `caller agent (name: "parent", id: "${UUID_2}")` },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: stuckStartedIso, tool_calls: [{ name: 'run_command', args: { CommandLine: 'node -e "setTimeout(() => {}, 60000)"' } }] },
    ],
  });

  const events = [];
  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'antigravity', desktop: agyPlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    now: () => realNow,
    getProcesses: () => [
      { pid: process.pid, ppid: 1, name: 'language_server.exe', commandLine: 'language_server.exe', creationTimeMs: realNow - 60 * MIN },
      { pid: child.pid, ppid: process.pid, name: process.platform === 'win32' ? 'node.exe' : 'node', commandLine: 'node -e "setTimeout(() => {}, 60000)"', creationTimeMs: stuckStartedMs },
    ],
    killProcessTree: defaultKillProcessTree,
    onEvent: (ev) => events.push(ev),
  });

  await wd.tick();
  assert.equal(events.length, 1);
  const ev = events[0];
  assert.equal(ev.eventType, 'stalled_subagent');
  assert.equal(ev.runtime, 'antigravity');
  assert.equal(ev.sessionId, UUID_3);
  assert.equal(ev.parentSessionId, UUID_2);
  assert.equal(ev.subagentId, UUID_3);
  assert.equal(ev.isSubagent, true);
  assert.equal(ev.lastActionAt, stuckStartedIso);
  assert.equal(ev.reason, 'stuck_tool_child_pid');
  assert.deepEqual(ev.evidence.terminatedPids, [child.pid]);
  assert.equal(ev.evidence.terminationOutcome, 'killed_stuck_child');

  assert.equal(await waitPidDead(child.pid), true, `stuck Antigravity child PID ${child.pid} must actually be killed`);
  const wdReqs = central.received.filter((r) => r.body?.params?.arguments?.arguments?.view === 'watchdog_event');
  assert.equal(wdReqs.length, 1);
  assert.equal(wdReqs[0].authorization, 'Bearer agy-secret-token-456');
  assert.equal(wdReqs[0].xNlcHost.NLC_RUNTIME_ID, 'antigravity');
  assert.equal(wdReqs[0].xNlcHost.NLC_CENTRAL_INSTALLATION_PRINCIPAL_DIGEST, DIGEST_AGY);
  await wd.stop();
});

test('2c. Repeated identical polling loop (6 identical calls over 16 min, 0 workspace changes) -> emits stalled_subagent report_only, never kills language_server/claude', async (t) => {
  agyWake._clearInspectCache();
  const homeDir = tmpDir(t, 'nlc-wd-poll-loop-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const startMs = nowMs - 16 * MIN;

  const transcriptLines = [
    { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date(startMs - 1000).toISOString(), content: `sender=${UUID_1}` },
  ];
  for (let i = 0; i < 6; i++) {
    const ts = new Date(startMs + i * 3 * MIN).toISOString();
    transcriptLines.push({
      step_index: 1 + i * 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts,
      tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'nlc-link', ToolName: 'central', Arguments: { product: 'pipelines', action: 'poll' } } }],
    });
    transcriptLines.push({
      step_index: 2 + i * 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: ts,
      content: '{"status":"pending"}',
    });
  }

  writeAntigravityFixture({
    homeDir,
    lsPid: process.pid,
    conversationId: UUID_4,
    steps: [{ idx: 13, step_type: 15, status: 2 }],
    transcriptLines,
  });

  let killCalls = 0;
  const events = [];
  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'antigravity', desktop: agyPlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => [
      { pid: process.pid, ppid: 1, name: 'language_server.exe', commandLine: 'language_server.exe', creationTimeMs: startMs - 60000 },
    ],
    killProcessTree: () => { killCalls++; return { killed: true }; },
    onEvent: (ev) => events.push(ev),
  });

  await wd.tick();
  assert.equal(events.length, 1);
  assert.equal(killCalls, 0, 'polling loop without stuck child PID must NEVER kill language_server.exe');
  assert.equal(events[0].eventType, 'stalled_subagent');
  assert.equal(events[0].reason, 'repeated_identical_poll_loop');
  assert.equal(events[0].lastActionAt, new Date(startMs).toISOString());
  assert.equal(events[0].evidence.terminationOutcome, 'report_only');
  assert.equal(events[0].evidence.repeatCount, 6);
  assert.deepEqual(events[0].evidence.terminatedPids, []);
  await wd.stop();
});

test('2d. Repeated error loop (6 consecutive is_error: true results over 16 min) -> emits dead_loop report_only', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-error-loop-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const startMs = nowMs - 16 * MIN;

  const wsDir = path.join(homeDir, 'ws-err');
  fs.mkdirSync(wsDir, { recursive: true });
  const staleDt = new Date(nowMs - 40 * MIN);
  fs.utimesSync(wsDir, staleDt, staleDt);

  const lines = [];
  for (let i = 0; i < 6; i++) {
    const ts = new Date(startMs + i * 3 * MIN).toISOString();
    const tuId = 'tu-err-' + i;
    lines.push({
      type: 'assistant',
      timestamp: ts,
      message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: tuId, name: 'Read', input: { file_path: `/missing-${i}.txt` } }] },
    });
    lines.push({
      type: 'user',
      timestamp: ts,
      message: { content: [{ type: 'tool_result', tool_use_id: tuId, is_error: true, content: 'ENOENT: no such file or directory' }] },
    });
  }

  writeClaudeSessionFixture({
    homeDir,
    pid: process.pid,
    sessionId: UUID_1,
    status: 'busy',
    cwd: wsDir,
    lines,
  });

  let killCalls = 0;
  const events = [];
  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'claude', desktop: claudePlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => [],
    killProcessTree: () => { killCalls++; return { killed: true }; },
    onEvent: (ev) => events.push(ev),
  });

  await wd.tick();
  assert.equal(events.length, 1);
  assert.equal(killCalls, 0);
  assert.equal(events[0].eventType, 'dead_loop');
  assert.equal(events[0].reason, 'repeated_error_loop');
  assert.equal(events[0].lastActionAt, new Date(startMs).toISOString());
  assert.equal(events[0].evidence.terminationOutcome, 'report_only');
  assert.equal(events[0].evidence.repeatCount, 6);
  await wd.stop();
});

// ============================================================================
// 3. HARD SAFETY DENYLIST
// ============================================================================

test('3. Hard denylist refuses to kill browsers, desktop apps, NLC services, MCP stdio daemons, and non-descendant processes', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-denylist-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const oldMs = nowMs - 20 * MIN;

  const rootPid = 5000;
  const deniedProcs = [
    { pid: 5001, ppid: rootPid, name: 'chrome.exe', commandLine: 'chrome.exe', creationTimeMs: oldMs },
    { pid: 5002, ppid: rootPid, name: 'msedge.exe', commandLine: 'msedge.exe', creationTimeMs: oldMs },
    { pid: 5003, ppid: rootPid, name: 'firefox.exe', commandLine: 'firefox.exe', creationTimeMs: oldMs },
    { pid: 5004, ppid: rootPid, name: 'explorer.exe', commandLine: 'explorer.exe', creationTimeMs: oldMs },
    { pid: 5005, ppid: rootPid, name: 'Antigravity.exe', commandLine: 'Antigravity.exe', creationTimeMs: oldMs },
    { pid: 5006, ppid: rootPid, name: 'language_server.exe', commandLine: 'language_server.exe', creationTimeMs: oldMs },
    { pid: 5007, ppid: rootPid, name: 'Claude.exe', commandLine: 'Claude.exe', creationTimeMs: oldMs },
    { pid: 5008, ppid: rootPid, name: 'NLC Node Host.exe', commandLine: 'NLC Node Host.exe', creationTimeMs: oldMs },
    { pid: 5009, ppid: rootPid, name: 'Skydive.exe', commandLine: 'Skydive.exe', creationTimeMs: oldMs },
    { pid: 5010, ppid: rootPid, name: 'node.exe', commandLine: 'node.exe C:\\Users\\User\\.claude\\claude-gateway-stdio.cjs', creationTimeMs: oldMs },
    { pid: 5011, ppid: rootPid, name: 'node.exe', commandLine: 'node.exe claude-agentmail-stdio.cjs', creationTimeMs: oldMs },
    { pid: 5012, ppid: rootPid, name: 'node.exe', commandLine: 'node.exe local-agentmail/server.cjs', creationTimeMs: oldMs },
    { pid: 5013, ppid: rootPid, name: 'node.exe', commandLine: 'node.exe operator-pc-antigravity/index.js', creationTimeMs: oldMs },
    { pid: 5014, ppid: rootPid, name: 'rg.exe', commandLine: 'rg.exe --ant-search-server', creationTimeMs: oldMs },
    { pid: 5015, ppid: rootPid, name: 'node.exe', commandLine: 'node.exe afm-wake-runner.cjs', creationTimeMs: oldMs },
    { pid: 5016, ppid: rootPid, name: 'node.exe', commandLine: 'node.exe nlc-remote-operations-service.cjs', creationTimeMs: oldMs },
    { pid: 5017, ppid: rootPid, name: 'node.exe', commandLine: 'node.exe resident-maintenance.cjs', creationTimeMs: oldMs },
    { pid: 5018, ppid: rootPid, name: 'node.exe', commandLine: 'node.exe stall-watch.cjs', creationTimeMs: oldMs },
    { pid: 5019, ppid: rootPid, name: 'node.exe', commandLine: 'node.exe turbo-watch.cjs', creationTimeMs: oldMs },
    // Unrelated PID whose PPID does NOT trace back to rootPid
    { pid: 9999, ppid: 8888, name: 'powershell.exe', commandLine: 'powershell.exe -Command Start-Sleep 999', creationTimeMs: oldMs },
  ];

  const allProcs = [{ pid: rootPid, ppid: 1, name: 'claude.exe', commandLine: 'claude.exe', creationTimeMs: oldMs - 10000 }, ...deniedProcs];
  const procMap = new Map(allProcs.map((p) => [p.pid, p]));

  for (const proc of deniedProcs) {
    assert.equal(
      isSafeToKillProcess(proc, {
        rootPids: [rootPid],
        runtime: 'claude',
        extraDeniedNames: ['claude', 'claude.exe', 'antigravity', 'antigravity.exe', 'codex', 'codex.exe'],
        extraDeniedCmdPatterns: [/claude-gateway-stdio/i, /claude-agentmail-stdio/i, /operator-pc-antigravity/i],
        processMap: procMap,
      }),
      false,
      `DENYLIST MUST REJECT ${proc.name} (${proc.commandLine})`,
    );
  }

  // Also test end-to-end through watchdog when a rogue plug falsely passes deniedProcs in matchedChildPids
  const killedPids = [];
  const wd = createDeadLoopWatchdog({
    plugs: [
      {
        name: 'claude',
        desktop: {
          protectedProcesses: claudePlug.desktop.protectedProcesses,
          inspectSessions: () => [{
            runtime: 'claude',
            agentId: UUID_1,
            sessionId: UUID_1,
            isSubagent: false,
            isIdle: false,
            isBusy: true,
            waitingOnActiveChildSubagent: false,
            workerPid: rootPid,
            lastActionAt: oldMs,
            openToolCall: { id: 't1', name: 'Bash', startedAt: oldMs },
            recentToolCalls: [],
            matchedChildPids: deniedProcs,
            protectedProcessNames: ['antigravity', 'antigravity.exe', 'codex', 'codex.exe'],
            protectedCmdPatterns: [/operator-pc-antigravity/i],
          }],
        },
      },
    ],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => allProcs,
    killProcessTree: (pid) => { killedPids.push(pid); return { killed: true }; },
  });

  await wd.tick();
  assert.deepEqual(killedPids, [], 'watchdog MUST refuse to kill any denylisted or non-descendant process');
  await wd.stop();
});

// ============================================================================
// 4. DEDUPLICATION & RESTART PERSISTENCE
// ============================================================================

test('4. Deduplication & restart persistence: 3 ticks + fresh watchdog from disk emits the same stall episode exactly once', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-dedup-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const startMs = nowMs - 16 * MIN;

  const makePlug = () => ({
    name: 'synth',
    desktop: {
      inspectSessions: () => [{
        runtime: 'synth',
        agentId: UUID_1,
        sessionId: UUID_1,
        isSubagent: false,
        isIdle: false,
        isBusy: true,
        waitingOnActiveChildSubagent: false,
        workerPid: 1000,
        lastActionAt: startMs,
        openToolCall: null,
        recentToolCalls: Array.from({ length: 6 }, (_, i) => ({
          name: 'poll_status',
          argsSignature: '{"id":"1"}',
          timestamp: startMs + i * 3 * MIN,
          isError: false,
          mutating: false,
        })),
      }],
    },
  });

  const emitted1 = [];
  const wd1 = createDeadLoopWatchdog({
    plugs: [makePlug()],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => [],
    onEvent: (ev) => emitted1.push(ev),
  });
  await wd1.tick();
  await wd1.tick();
  await wd1.tick();
  assert.equal(emitted1.length, 1, '3 consecutive ticks for same stall episode must emit once');
  await wd1.stop();

  // Recreate a brand-new watchdog instance pointing at the same stateRoot (simulating Node restart)
  const emitted2 = [];
  const wd2 = createDeadLoopWatchdog({
    plugs: [makePlug()],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs + 60_000,
    getProcesses: () => [],
    onEvent: (ev) => emitted2.push(ev),
  });
  await wd2.tick();
  assert.equal(emitted2.length, 0, 'restarted watchdog must reload emitted eventIds from watchdog-events.jsonl and not re-emit');
  await wd2.stop();
});

// ============================================================================
// 5. ZERO-CHURN STAT-GATE & BOUNDED AUDIT LOG
// ============================================================================

test('5. Zero-churn stat-gate (0 SQLite re-opens on unchanged DB) and bounded watchdog-events.jsonl compaction', async (t) => {
  agyWake._clearInspectCache();
  const homeDir = tmpDir(t, 'nlc-wd-churn-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);

  writeAntigravityFixture({
    homeDir,
    conversationId: UUID_2,
    steps: [{ idx: 1, step_type: 15, status: 8 }],
    transcriptLines: [{ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(nowMs - 5 * MIN).toISOString(), content: 'hi' }],
  });

  const beforeOpens = agyWake._getInspectDbOpenCount();
  let procCalls = 0;
  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'antigravity', desktop: agyPlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => { procCalls++; return []; },
  });

  await wd.tick();
  const afterTick1 = agyWake._getInspectDbOpenCount();
  assert.equal(afterTick1 - beforeOpens, 1, 'tick 1 opens DB once');

  await wd.tick();
  await wd.tick();
  assert.equal(agyWake._getInspectDbOpenCount(), afterTick1, 'ticks 2 & 3 on unchanged DB must do 0 SQLite re-opens');
  assert.equal(procCalls, 0, 'idle ticks must do 0 getProcesses() spawns');
  await wd.stop();

  // Bounded audit log compaction test (maxEventLines = 10 -> trims once exceeding 12)
  let episode = 0;
  const wdCap = createDeadLoopWatchdog({
    plugs: [{
      name: 'synth',
      desktop: {
        inspectSessions: () => {
          episode++;
          const base = nowMs - 20 * MIN - episode * 1000;
          return [{
            runtime: 'synth',
            agentId: UUID_1,
            sessionId: UUID_1,
            isSubagent: false,
            isIdle: false,
            isBusy: true,
            waitingOnActiveChildSubagent: false,
            lastActionAt: base,
            openToolCall: null,
            recentToolCalls: Array.from({ length: 5 }, (_, i) => ({
              name: 'poll',
              argsSignature: '{}',
              timestamp: base + i * 4 * MIN,
              isError: false,
              mutating: false,
            })),
          }];
        },
      },
    }],
    stateRoot: path.join(homeDir, 'state-cap'),
    homeDir,
    env: {},
    maxEventLines: 10,
    now: () => nowMs,
    getProcesses: () => [],
  });

  for (let i = 0; i < 18; i++) await wdCap.tick();
  const logLines = fs.readFileSync(path.join(homeDir, 'state-cap', 'watchdog-events.jsonl'), 'utf8').trim().split('\n');
  assert.ok(logLines.length <= 12, `watchdog-events.jsonl must stay capped near maxEventLines (10), got ${logLines.length}`);
  await wdCap.stop();
});

// ============================================================================
// 6. PER-RUNTIME CREDENTIAL ROUTING
// ============================================================================

test('6. Per-runtime credential routing: Claude posts to Claude runtimeExchangeUrl, Antigravity posts to Antigravity runtimeExchangeUrl', async (t) => {
  agyWake._clearInspectCache();
  const homeDir = tmpDir(t, 'nlc-wd-routing-');
  const stateRoot = path.join(homeDir, 'state');
  const claudeCentral = await startMockCentral(t);
  const agyCentral = await startMockCentral(t);

  writeCredential({
    file: path.join(homeDir, '.claude', 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'),
    url: `http://127.0.0.1:${claudeCentral.port}/runtime/event`,
    token: 'tok-claude-only',
    digest: DIGEST_CLAUDE,
  });
  writeCredential({
    file: path.join(homeDir, '.gemini', 'config', 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'),
    url: `http://127.0.0.1:${agyCentral.port}/runtime/event`,
    token: 'tok-agy-only',
    digest: DIGEST_AGY,
  });

  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const startMs = nowMs - 16 * MIN;

  const wsDir = path.join(homeDir, 'ws-route');
  fs.mkdirSync(wsDir, { recursive: true });
  const staleDt = new Date(nowMs - 40 * MIN);
  fs.utimesSync(wsDir, staleDt, staleDt);

  // Stalled Claude polling loop
  const claudeLines = [];
  for (let i = 0; i < 5; i++) {
    const ts = new Date(startMs + i * 4 * MIN).toISOString();
    claudeLines.push({ type: 'assistant', timestamp: ts, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'c-' + i, name: 'Read', input: { file_path: 'same.txt' } }] } });
    claudeLines.push({ type: 'user', timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: 'c-' + i, content: 'same' }] } });
  }
  writeClaudeSessionFixture({ homeDir, pid: process.pid, sessionId: UUID_1, status: 'busy', cwd: wsDir, lines: claudeLines });

  // Stalled Antigravity polling loop
  const agyLines = [];
  for (let i = 0; i < 5; i++) {
    const ts = new Date(startMs + i * 4 * MIN).toISOString();
    agyLines.push({ step_index: i * 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts, tool_calls: [{ name: 'read_file', args: { Path: 'same.txt' } }] });
    agyLines.push({ step_index: i * 2 + 1, type: 'GENERIC', status: 'DONE', created_at: ts, content: 'same' });
  }
  writeAntigravityFixture({ homeDir, lsPid: process.pid, conversationId: UUID_2, steps: [{ idx: 10, step_type: 15, status: 2 }], transcriptLines: agyLines });

  const wd = createDeadLoopWatchdog({
    plugs: [
      { name: 'claude', desktop: claudePlug.desktop },
      { name: 'antigravity', desktop: agyPlug.desktop },
    ],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => [],
  });

  await wd.tick();
  const claudeWd = claudeCentral.received.filter((r) => r.body?.params?.arguments?.arguments?.view === 'watchdog_event');
  assert.equal(claudeWd.length, 1, 'Claude event must route to Claude Central URL');
  assert.equal(claudeWd[0].authorization, 'Bearer tok-claude-only');
  assert.equal(claudeWd[0].xNlcHost.NLC_RUNTIME_ID, 'claude');

  const agyWd = agyCentral.received.filter((r) => r.body?.params?.arguments?.arguments?.view === 'watchdog_event');
  assert.equal(agyWd.length, 1, 'Antigravity event must route to Antigravity Central URL');
  assert.equal(agyWd[0].authorization, 'Bearer tok-agy-only');
  assert.equal(agyWd[0].xNlcHost.NLC_RUNTIME_ID, 'antigravity');
  await wd.stop();
});

// ============================================================================
// 7. LOOPBACK ENDPOINTS (/v1/watchdog/status, /v1/watchdog/tick) & SEA BUNDLE
// ============================================================================

test('7a. Loopback server exposes Bearer-authenticated GET /v1/watchdog/status and POST /v1/watchdog/tick', async (t) => {
  const dir = tmpDir(t, 'nlc-wd-http-');
  const stateRoot = path.join(dir, 'state');
  const token = 't'.repeat(40);
  const connector = createCentralConnector({
    homeDir: dir,
    stateRoot,
    plugsDirs: [path.join(dir, 'empty-plugs')],
    watchdogOptions: { intervalMs: 600_000, getProcesses: () => [] },
  });
  const mod = connector.descriptor.create();
  await mod.start();
  const server = await startLoopbackServer({
    token,
    getIdentity: () => ({ ok: true }),
    getModules: () => [],
    getReadiness: () => ({ state: 'ready' }),
    getWatchdogStatus: connector.service.getWatchdogStatus,
    runWatchdogTick: connector.service.runWatchdogTick,
  });
  t.after(async () => {
    await server.close();
    await mod.stop();
  });

  const base = `http://127.0.0.1:${server.port}`;
  const unauth = await fetch(base + '/v1/watchdog/status');
  assert.equal(unauth.status, 401);

  const stRes = await fetch(base + '/v1/watchdog/status', { headers: { authorization: 'Bearer ' + token } });
  assert.equal(stRes.status, 200);
  const st = await stRes.json();
  assert.equal(st.running, true);
  assert.ok(Array.isArray(st.recentEvents));

  const tickRes = await fetch(base + '/v1/watchdog/tick', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(tickRes.status, 200);
  const tickBody = await tickRes.json();
  assert.equal(typeof tickBody.inspected, 'number');
  assert.ok(Array.isArray(tickBody.events));
});

test('7b. bundle-core.cjs cleanly bundles dead-loop-watchdog.cjs and compiles in vm.Script', () => {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const updatePublicKey = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const bundle = renderBundle({ updatePublicKey });
  assert.ok(bundle.includes('"dead-loop-watchdog.cjs"'), 'SEA bundle must include dead-loop-watchdog.cjs');
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'nlc-node-bundle.cjs' }), 'SEA bundle must parse cleanly in vm.Script');
});

// ============================================================================
// 8. CENTRAL CONTRACT ALIGNMENT: parentAgentId, sessionAlive, eventId <= 256, non-fatal HTTP 400
// ============================================================================

test('8a. Emitted event includes parentAgentId, sessionAlive, lowercase runtime, and clamps eventId <= 256 chars', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-contract-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const startMs = nowMs - 16 * MIN;
  const longSubagentId = 'subagent-' + 'x'.repeat(320);

  const emitted = [];
  const wd = createDeadLoopWatchdog({
    plugs: [{
      name: 'claude',
      desktop: {
        inspectSessions: () => [{
          runtime: 'CLAUDE',
          agentId: UUID_1,
          sessionId: UUID_1,
          parentSessionId: UUID_1,
          parentAgentId: UUID_2,
          subagentId: longSubagentId,
          isSubagent: true,
          sessionAlive: true,
          isIdle: false,
          isBusy: true,
          waitingOnActiveChildSubagent: false,
          lastActionAt: startMs,
          openToolCall: null,
          recentToolCalls: Array.from({ length: 5 }, (_, i) => ({
            name: 'poll_status',
            argsSignature: '{}',
            timestamp: startMs + i * 4 * MIN,
            isError: false,
            mutating: false,
          })),
        }],
      },
    }],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => [],
    onEvent: (ev) => emitted.push(ev),
  });

  await wd.tick();
  assert.equal(emitted.length, 1);
  const ev = emitted[0];
  assert.equal(ev.runtime, 'claude', 'runtime must be normalized to lowercase');
  assert.equal(ev.parentSessionId, UUID_1);
  assert.equal(ev.parentAgentId, UUID_2, 'parentAgentId must be forwarded on subagent events');
  assert.equal(ev.sessionAlive, true, 'sessionAlive must be boolean true when session process is alive');
  assert.ok(ev.eventId.length <= 256, `eventId must be <= 256 chars, got ${ev.eventId.length}`);
  assert.ok(ev.eventId.startsWith('watchdog:claude:'));
  await wd.stop();
});

test('8b. Non-fatal pre-Central HTTP 400 (mcp_invalid_call) records centralUnsupported: true, logs audit, never crashes or tight-loop retries', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-http400-');
  const stateRoot = path.join(homeDir, 'state');
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'mcp_invalid_call', message: 'additionalProperties: view watchdog_event not supported yet' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  writeCredential({
    file: path.join(homeDir, '.claude', 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'),
    url: `http://127.0.0.1:${server.address().port}/runtime/event`,
    token: 'tok-400-test',
    digest: DIGEST_CLAUDE,
  });

  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  let episode = 0;
  const deliveries = [];
  const wd = createDeadLoopWatchdog({
    plugs: [{
      name: 'claude',
      desktop: {
        configRoot: claudePlug.desktop.configRoot,
        inspectSessions: () => {
          episode++;
          const base = nowMs - 20 * MIN - episode * 1000;
          return [{
            runtime: 'claude',
            agentId: UUID_1,
            sessionId: UUID_1,
            isSubagent: false,
            sessionAlive: true,
            isIdle: false,
            isBusy: true,
            waitingOnActiveChildSubagent: false,
            lastActionAt: base,
            openToolCall: null,
            recentToolCalls: Array.from({ length: 5 }, (_, i) => ({
              name: 'poll',
              argsSignature: '{}',
              timestamp: base + i * 4 * MIN,
              isError: false,
              mutating: false,
            })),
          }];
        },
      },
    }],
    stateRoot,
    homeDir,
    env: {},
    emitReconcile: false,
    now: () => nowMs,
    getProcesses: () => [],
    onEvent: (_ev, delivery) => deliveries.push(delivery),
  });

  // Episode 1 hits Central -> HTTP 400 -> non-fatal, logged with centralUnsupported: true
  await wd.tick();
  // Episode 2 within cooldown -> skips network spam, still logs locally with centralUnsupported: true
  await wd.tick();

  assert.equal(hits, 1, 'unsupported cooldown must prevent hammering pre-upgrade Central');
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].centralDelivered, false);
  assert.equal(deliveries[0].centralStatus, 400);
  assert.equal(deliveries[0].centralUnsupported, true);
  assert.equal(deliveries[1].centralUnsupported, true);

  const auditLines = fs.readFileSync(path.join(stateRoot, 'watchdog-events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(auditLines.length, 2);
  assert.equal(auditLines[0].centralUnsupported, true);
  assert.equal(auditLines[0].centralDelivered, false);
  assert.equal(auditLines[0].centralStatus, 400);
  await wd.stop();
});

// ============================================================================
// 9. ZERO-REGEX 5-FIELD STRUCTURED TELEMETRY & DELTA-GATED host_reconcile
// ============================================================================

test('9a. Pure JSON non-regex extraction of 5 progress fields for Claude (main + subagent) and Antigravity (main + subagent), ignoring assistant prose', async (t) => {
  agyWake._clearInspectCache();
  const homeDir = tmpDir(t, 'nlc-wd-5fields-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const t1 = new Date(nowMs - 5 * MIN).toISOString();
  const t2 = new Date(nowMs - 4 * MIN).toISOString();
  const t3 = new Date(nowMs - 3 * MIN).toISOString();
  const t4 = new Date(nowMs - 2 * MIN).toISOString();

  // Claude main session + subagent (includes misleading prose mentioning fake tools that MUST be ignored!)
  writeClaudeSessionFixture({
    homeDir,
    pid: process.pid,
    sessionId: UUID_1,
    status: 'busy',
    lines: [
      { type: 'assistant', timestamp: t1, message: { stop_reason: 'tool_use', content: [{ type: 'text', text: 'I might call FakeTool(123) or run_command next' }, { type: 'tool_use', id: 'm1', name: 'Read', input: { file_path: 'a.cjs' } }] } },
      { type: 'user', timestamp: t1, message: { content: [{ type: 'tool_result', tool_use_id: 'm1', content: 'ok' }] } },
      { type: 'assistant', timestamp: t2, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'm2', name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'user', timestamp: t2, message: { content: [{ type: 'tool_result', tool_use_id: 'm2', content: 'ok' }] } },
      { type: 'assistant', timestamp: t3, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'm3', name: 'Bash', input: { command: 'npm test' } }] } },
    ],
    subagents: [
      {
        id: 'worker-sub',
        mtimeMs: nowMs - 2 * MIN,
        lines: [
          { type: 'assistant', timestamp: t3, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 's1', name: 'Edit', input: { file_path: 'x.cjs' } }] } },
          { type: 'user', timestamp: t3, message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: 'ok' }] } },
          { type: 'assistant', timestamp: t4, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 's2', name: 'Read', input: { file_path: 'y.cjs' } }] } },
          { type: 'user', timestamp: t4, message: { content: [{ type: 'tool_result', tool_use_id: 's2', content: 'ok' }] } },
          { type: 'assistant', timestamp: t4, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 's3', name: 'Read', input: { file_path: 'y.cjs' } }] } },
          { type: 'user', timestamp: t4, message: { content: [{ type: 'tool_result', tool_use_id: 's3', content: 'ok' }] } },
          { type: 'assistant', timestamp: t4, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 's4', name: 'Read', input: { file_path: 'y.cjs' } }] } },
        ],
      },
    ],
  });

  // Antigravity main + subagent (SQLite integer columns only + pure JSON transcript.jsonl; prose mentions fake tool)
  writeAntigravityFixture({
    homeDir,
    lsPid: process.pid,
    conversationId: UUID_2,
    steps: [{ idx: 5, step_type: 15, status: 2 }],
    transcriptLines: [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: t1, thinking: 'Calling FakeProseTool("nope")', tool_calls: [{ name: 'read_file', args: { Path: 'p.cjs' } }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: t2, tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Builder' } }] },
      { step_index: 3, type: 'GENERIC', status: 'DONE', created_at: t2, content: JSON.stringify({ conversationId: UUID_3 }) },
    ],
  });
  writeAntigravityFixture({
    homeDir,
    lsPid: process.pid,
    conversationId: UUID_3,
    steps: [{ idx: 4, step_type: 132, status: 2 }],
    transcriptLines: [
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: t2, content: `sender=${UUID_2}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: t3, tool_calls: [{ name: 'run_command', args: { CommandLine: 'node build.js' } }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: t4, tool_calls: [{ name: 'run_command', args: { CommandLine: 'node build.js' } }] },
    ],
  });

  const wd = createDeadLoopWatchdog({
    plugs: [
      { name: 'claude', desktop: claudePlug.desktop },
      { name: 'antigravity', desktop: agyPlug.desktop },
    ],
    stateRoot,
    homeDir,
    env: {},
    emitReconcile: false,
    now: () => nowMs,
    getProcesses: () => [
      { pid: process.pid, ppid: 1, name: 'worker.exe', commandLine: 'worker', creationTimeMs: nowMs - 60 * MIN },
      { pid: 7771, ppid: process.pid, name: 'bash.exe', commandLine: 'bash -c "npm test"', creationTimeMs: nowMs - 3 * MIN },
      { pid: 7772, ppid: process.pid, name: 'node.exe', commandLine: 'node build.js', creationTimeMs: nowMs - 2 * MIN },
    ],
  });

  await wd.tick();
  const st = wd.status();
  assert.equal(st.sessions.length, 4, 'must inspect Claude main+subagent and Antigravity main+subagent');

  const claudeMain = st.sessions.find((s) => s.runtime === 'claude' && !s.isSubagent);
  assert.equal(claudeMain.lastToolName, 'Bash');
  assert.equal(claudeMain.lastToolAt, t3);
  assert.equal(claudeMain.toolCallCount, 3);
  assert.equal(claudeMain.consecutiveSameToolCount, 2);
  assert.deepEqual(claudeMain.activeChildPids, [7771, 7772]);

  const claudeSub = st.sessions.find((s) => s.runtime === 'claude' && s.isSubagent);
  assert.equal(claudeSub.subagentId, 'worker-sub');
  assert.equal(claudeSub.lastToolName, 'Read');
  assert.equal(claudeSub.lastToolAt, t4);
  assert.equal(claudeSub.toolCallCount, 4);
  assert.equal(claudeSub.consecutiveSameToolCount, 3);
  assert.ok(Array.isArray(claudeSub.activeChildPids));

  const agyMain = st.sessions.find((s) => s.runtime === 'antigravity' && !s.isSubagent);
  assert.equal(agyMain.lastToolName, 'invoke_subagent');
  assert.equal(agyMain.lastToolAt, t2);
  assert.equal(agyMain.toolCallCount, 2);
  assert.equal(agyMain.consecutiveSameToolCount, 1);
  assert.deepEqual(agyMain.activeChildPids, []);

  const agySub = st.sessions.find((s) => s.runtime === 'antigravity' && s.isSubagent);
  assert.equal(agySub.parentSessionId, UUID_2);
  assert.equal(agySub.lastToolName, 'run_command');
  assert.equal(agySub.lastToolAt, t4);
  assert.equal(agySub.toolCallCount, 2);
  assert.equal(agySub.consecutiveSameToolCount, 2);
  assert.deepEqual(agySub.activeChildPids, [7772]);

  await wd.stop();
});

test('9b. Delta-gated host_reconcile emits 5 structured fields once per change, matches boot- hostBootId, never regresses behind .host-witness gen, and sends 0 requests when unchanged', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-reconcile-');
  const stateRoot = path.join(homeDir, 'state');
  const central = await startMockCentral(t);
  const credDir = path.join(homeDir, '.claude', 'nlc-central-v2', 'credentials');
  writeCredential({
    file: path.join(credDir, 'nlc-central-installation.json'),
    url: `http://127.0.0.1:${central.port}/runtime/event`,
    token: 'tok-rec-1',
    digest: DIGEST_CLAUDE,
  });
  // Seed an existing nlc-node-witness state file at gen: 41 -> watchdog MUST emit Math.max(prev + 1, now())!
  fs.writeFileSync(path.join(credDir, '.host-witness-claude.json'), JSON.stringify({ sig: 'old', gen: 41, at: Date.now() }));

  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const t1 = new Date(nowMs - 2 * MIN).toISOString();
  const t2 = new Date(nowMs - 1 * MIN).toISOString();

  const { transcriptPath } = writeClaudeSessionFixture({
    homeDir,
    pid: process.pid,
    sessionId: UUID_1,
    status: 'busy',
    lines: [
      { type: 'assistant', timestamp: t1, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'a.js' } }] } },
      { type: 'user', timestamp: t1, message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'ok' }] } },
    ],
  });

  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'claude', desktop: claudePlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => [],
  });

  // Tick 1: emits host_reconcile with Math.max(prev + 1, nowMs), pidOrSessionId, and all 5 fields
  await wd.tick();
  assert.equal(central.received.length, 1);
  const args1 = central.received[0].body.params.arguments.arguments;
  assert.equal(args1.view, 'host_reconcile');
  assert.ok(args1.hostBootId.startsWith('boot-'), `hostBootId must match witness boot- prefix, got ${args1.hostBootId}`);
  assert.equal(args1.hostGeneration, nowMs, 'hostGeneration must be Math.max(prev + 1, nowMs)');
  assert.deepEqual(args1.reportedRuntimes, ['claude']);
  assert.equal(args1.authoritativeEmpty, false);
  assert.equal(args1.activeSessions.length, 1);
  assert.equal(args1.activeSessions[0].sessionId, UUID_1);
  assert.equal(args1.activeSessions[0].pidOrSessionId, UUID_1, 'pidOrSessionId must be populated on every activeSessions[] row');
  assert.equal(args1.activeSessions[0].lastToolName, 'Read');
  assert.equal(args1.activeSessions[0].lastToolAt, t1);
  assert.equal(args1.activeSessions[0].toolCallCount, 1);
  assert.equal(args1.activeSessions[0].consecutiveSameToolCount, 1);
  assert.deepEqual(args1.activeSessions[0].activeChildPids, []);

  // Tick 2 (unchanged): MUST send 0 network requests!
  await wd.tick();
  assert.equal(central.received.length, 1, 'unchanged session telemetry must emit 0 host_reconcile requests');

  // Tick 3 (append a second tool call at same nowMs): MUST monotonically advance to nowMs + 1!
  fs.appendFileSync(transcriptPath, JSON.stringify({
    type: 'assistant',
    timestamp: t2,
    message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'r2', name: 'Edit', input: { file_path: 'a.js' } }] },
  }) + '\n');
  await wd.tick();
  assert.equal(central.received.length, 2, 'changed toolCallCount must emit delta host_reconcile');
  const args2 = central.received[1].body.params.arguments.arguments;
  assert.equal(args2.hostGeneration, nowMs + 1, 'hostGeneration must monotonically advance via Math.max(prev + 1, now())');
  assert.equal(args2.activeSessions[0].pidOrSessionId, UUID_1);
  assert.equal(args2.activeSessions[0].lastToolName, 'Edit');
  assert.equal(args2.activeSessions[0].lastToolAt, t2);
  assert.equal(args2.activeSessions[0].toolCallCount, 2);
  assert.equal(args2.activeSessions[0].consecutiveSameToolCount, 1);

  // Tick 4 (witness file bumped ahead of nowMs): MUST still never regress behind external witness gen!
  fs.writeFileSync(path.join(credDir, '.host-witness-claude.json'), JSON.stringify({ sig: 'newer', gen: nowMs + 500, at: nowMs }));
  fs.appendFileSync(transcriptPath, JSON.stringify({
    type: 'assistant',
    timestamp: t2,
    message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'r3', name: 'Read', input: { file_path: 'b.js' } }] },
  }) + '\n');
  await wd.tick();
  assert.equal(central.received.length, 3);
  assert.equal(central.received[2].body.params.arguments.arguments.hostGeneration, nowMs + 501);
  await wd.stop();
});

test('9c. Non-fatal HTTP 400 (additionalProperties) on host_reconcile enters cooldown without crashing or tight-looping', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-rec400-');
  const stateRoot = path.join(homeDir, 'state');
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'mcp_invalid_call', message: 'additionalProperties not allowed on activeSessions' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  writeCredential({
    file: path.join(homeDir, '.claude', 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'),
    url: `http://127.0.0.1:${server.address().port}/runtime/event`,
    token: 'tok-rec-400',
    digest: DIGEST_CLAUDE,
  });

  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  writeClaudeSessionFixture({
    homeDir,
    pid: process.pid,
    sessionId: UUID_1,
    status: 'busy',
    lines: [{ type: 'assistant', timestamp: new Date(nowMs - MIN).toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'x1', name: 'Read', input: {} }] } }],
  });

  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'claude', desktop: claudePlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => [],
  });

  const r1 = await wd.tick();
  const r2 = await wd.tick();
  assert.equal(hits, 1, 'HTTP 400 on host_reconcile must enter cooldown and not tight-loop');
  assert.equal(r1.reconcile.claude.unsupported, true);
  assert.equal(r2.reconcile.claude.unsupported, true);
  await wd.stop();
});

test('9d. Antigravity call_mcp_tool (no commandLine) NEVER matches or kills sibling conversations child PIDs under shared language_server', async (t) => {
  agyWake._clearInspectCache();
  const homeDir = tmpDir(t, 'nlc-wd-agy-nomatch-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const twentyMinAgo = new Date(nowMs - 20 * MIN).toISOString();

  writeAntigravityFixture({
    homeDir,
    lsPid: process.pid,
    conversationId: UUID_2,
    steps: [{ idx: 8, step_type: 132, status: 2 }],
    transcriptLines: [
      { step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: twentyMinAgo, tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'master-key', ToolName: 'master_command' } }] },
    ],
  });

  let killed = 0;
  let procCalls = 0;
  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'antigravity', desktop: agyPlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    emitReconcile: false,
    now: () => nowMs,
    getProcesses: () => {
      procCalls++;
      return [
        { pid: process.pid, ppid: 1, name: 'language_server_windows_x64.exe', commandLine: 'language_server', creationTimeMs: nowMs - 60 * MIN },
        { pid: 88801, ppid: process.pid, name: 'node.exe', commandLine: 'node sibling-healthy-job.js', creationTimeMs: nowMs - 20 * MIN },
      ];
    },
    killProcessTree: () => { killed++; return { killed: true }; },
  });

  const res = await wd.tick();
  assert.equal(killed, 0, 'MUST NEVER kill sibling conversation processes on non-command tool call');
  assert.equal(procCalls, 0, 'should not even scan OS processes when openToolCall has no commandLine');
  assert.equal(res.events.length, 0);
  assert.deepEqual(res.sessions[0].activeChildPids, []);
  await wd.stop();
});

test('9e. Antigravity large transcript (>256KB) ignores sender=<self>/task-N background notifications, preserves real parent from head, and never marks USER_INPUT main conversation as subagent', async (t) => {
  agyWake._clearInspectCache();
  const homeDir = tmpDir(t, 'nlc-wd-agy-selfparent-');
  const stateRoot = path.join(homeDir, 'state');
  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const t0 = new Date(nowMs - 10 * MIN).toISOString();
  const t1 = new Date(nowMs - 1 * MIN).toISOString();
  const padding = 'x'.repeat(280 * 1024);

  // Main conversation (starts with USER_INPUT) that later receives a subagent reply (sender=UUID_3)
  writeAntigravityFixture({
    homeDir,
    lsPid: process.pid,
    conversationId: UUID_2,
    steps: [{ idx: 3, step_type: 15, status: 3 }],
    transcriptLines: [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: t0, content: 'Start main job' },
      { step_index: 1, type: 'GENERIC', status: 'DONE', created_at: t0, content: padding },
      { step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: t1, content: `[Message] timestamp=${t1} sender=${UUID_3} content=done` },
    ],
  });

  // Subagent conversation (UUID_3) with >256KB transcript whose tail has sender=UUID_3/task-19
  writeAntigravityFixture({
    homeDir,
    lsPid: process.pid,
    conversationId: UUID_3,
    steps: [{ idx: 4, step_type: 15, status: 2 }],
    transcriptLines: [
      { step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: t0, content: `[Message] timestamp=${t0} sender=${UUID_2} content=do audit` },
      { step_index: 1, type: 'GENERIC', status: 'DONE', created_at: t0, content: padding },
      { step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: t1, content: `[Message] timestamp=${t1} sender=${UUID_3}/task-19 content=Task completed` },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: t1, tool_calls: [{ name: 'read_file', args: { Path: 'a.cjs' } }] },
    ],
  });

  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'antigravity', desktop: agyPlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    emitReconcile: false,
    now: () => nowMs,
    getProcesses: () => [],
  });

  const res = await wd.tick();
  const main = res.sessions.find((s) => s.sessionId === UUID_2);
  const sub = res.sessions.find((s) => s.sessionId === UUID_3);
  assert.equal(main.isSubagent, false, 'USER_INPUT main conversation must NOT be marked subagent');
  assert.equal(main.parentSessionId, null);
  assert.equal(sub.isSubagent, true, 'subagent with >256KB transcript must preserve parent from head');
  assert.equal(sub.parentSessionId, UUID_2, 'subagent parentSessionId must be UUID_2, NEVER self (UUID_3)');
  await wd.stop();
});

test('9f. host_reconcile gives active Claude subagents unique pidOrSessionId (no parent collision) and omits finished idle subagents', async (t) => {
  const homeDir = tmpDir(t, 'nlc-wd-rec-sub-');
  const stateRoot = path.join(homeDir, 'state');
  const central = await startMockCentral(t);
  writeCredential({
    file: path.join(homeDir, '.claude', 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'),
    url: `http://127.0.0.1:${central.port}/runtime/event`,
    token: 'tok-rec-sub',
    digest: DIGEST_CLAUDE,
  });

  const nowMs = Date.UTC(2026, 11, 21, 10, 0, 0);
  const t1 = new Date(nowMs - 2 * MIN).toISOString();
  writeClaudeSessionFixture({
    homeDir,
    pid: process.pid,
    sessionId: UUID_1,
    status: 'busy',
    lines: [
      { type: 'assistant', timestamp: t1, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'm1', name: 'Agent', input: {} }] } },
    ],
    subagents: [
      {
        id: 'busy-sub-1',
        mtimeMs: nowMs - MIN,
        lines: [
          { type: 'assistant', timestamp: t1, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 's1', name: 'Read', input: { file_path: 'a.js' } }] } },
        ],
      },
      {
        id: 'done-sub-2',
        mtimeMs: nowMs - 10 * MIN,
        lines: [
          { type: 'assistant', timestamp: t1, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'finished' }] } },
        ],
      },
    ],
  });

  const wd = createDeadLoopWatchdog({
    plugs: [{ name: 'claude', desktop: claudePlug.desktop }],
    stateRoot,
    homeDir,
    env: {},
    now: () => nowMs,
    getProcesses: () => [],
  });

  await wd.tick();
  assert.equal(central.received.length, 1);
  const sessions = central.received[0].body.params.arguments.arguments.activeSessions;
  assert.equal(sessions.length, 2, 'must include main + active subagent, and exclude finished idle subagent');
  const mainRow = sessions.find((s) => !s.isSubagent);
  const subRow = sessions.find((s) => s.isSubagent);
  assert.equal(mainRow.pidOrSessionId, UUID_1);
  assert.equal(mainRow.sessionId, UUID_1);
  assert.equal(subRow.pidOrSessionId, 'busy-sub-1', 'subagent pidOrSessionId must be unique and not collide with parent');
  assert.equal(subRow.sessionId, 'busy-sub-1');
  assert.equal(subRow.parentSessionId, UUID_1);
  await wd.stop();
});

