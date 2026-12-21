'use strict';
// REPA-2026-12-17-77: the Claude desktop wake that needs nothing installed beside NLC Node. A computer that has only NLC Node (a Mac, a Linux
// desktop, or a Windows PC without the older Desktop Gateway) wakes a Claude desktop agent with this file alone. It uses Node's own modules only,
// because the Doorbell writes it to disk beside the wake script for a real node program to run.
//
// What it reads is what Claude itself writes for every live desktop session, the same on every system:
//   <claude config>/sessions/<pid>.json                    { pid, sessionId, procStart, pidDomain, hostSessionId, messagingSocketPath, entrypoint, status, name }
//   <claude config>/sessions/<pid>.<sha256(path)>.key      { peerToken, procStartFt, pidDomain }
// messagingSocketPath is a Windows named pipe on Windows and a Unix socket path on macOS and Linux; net.connect takes either as it is.
// Which permanent agent a session is comes from Central (the task binding), asked in the background and remembered in a small file.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ANSWER_FILE = 'claude-session-agents.json';
const ASK_EVERY_MS = 10000;

function configDirOf({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude');
}
function sessionsDirOf(where = {}) {
  const env = where.env || process.env;
  return env.NLC_CLAUDE_SESSIONS_DIR || path.join(configDirOf(where), 'sessions');
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function alive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return Boolean(error) && error.code === 'EPERM'; } }

// The live Claude desktop sessions on this computer, one row per session record that is complete and whose process is running.
function liveSessions(where = {}, { isAlive = alive } = {}) {
  const dir = sessionsDirOf(where);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const rows = [];
  for (const name of names.sort()) {
    if (!/^\d+\.json$/.test(name)) continue;
    const record = readJson(path.join(dir, name));
    if (!record || record.entrypoint !== 'claude-desktop' || !UUID.test(String(record.sessionId || ''))) continue;
    if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || name !== record.pid + '.json' || !isAlive(record.pid)) continue;
    if (record.peerProtocol !== 1 || typeof record.messagingSocketPath !== 'string' || !record.messagingSocketPath || record.messagingSocketPath.length > 400) continue;
    if (!/^local_[a-f0-9-]{36}$/i.test(String(record.hostSessionId || ''))) continue;
    rows.push(record);
  }
  return rows;
}

// The peer key of one session record. Claude names the file by the pid and a digest of the socket path; the digest is tried as Claude writes it
// (lower-cased on Windows) and as is, and any key file of that pid is accepted only when it names this very process start and domain.
function sessionKey(record, where = {}) {
  const dir = sessionsDirOf(where);
  const digests = new Set([
    crypto.createHash('sha256').update(record.messagingSocketPath.toLowerCase()).digest('hex'),
    crypto.createHash('sha256').update(record.messagingSocketPath).digest('hex'),
  ]);
  const candidates = [...digests].map((digest) => record.pid + '.' + digest + '.key');
  try { for (const name of fs.readdirSync(dir)) if (name.startsWith(record.pid + '.') && name.endsWith('.key') && !candidates.includes(name)) candidates.push(name); } catch { /* none */ }
  for (const name of candidates) {
    const key = readJson(path.join(dir, name));
    if (!key || typeof key.peerToken !== 'string' || key.peerToken.length < 16 || key.peerToken.length > 1024) continue;
    if (String(key.procStartFt) !== String(record.procStart) || key.pidDomain !== record.pidDomain) continue;
    return key.peerToken;
  }
  return null;
}

function refuse(message) { return Object.assign(new Error(message), { notSubmitted: true }); }

// Writes the message to the live session: the auth line, then one user frame, to the socket the record names. Resolves only when the whole
// write was handed to the socket and it closed cleanly; a failure before that point says notSubmitted so nothing is believed sent.
function deliverToSession(record, message, where = {}, { connect = net.connect, timeoutMs = 5000 } = {}) {
  let token;
  try { token = sessionKey(record, where); } catch { token = null; }
  if (!token) return Promise.reject(refuse('The Claude session has no readable messaging key.'));
  const frame = { msgV: 1, msg_id: crypto.randomUUID(), session_id: record.sessionId, type: 'user', message: { role: 'user', content: message }, priority: record.status === 'idle' ? 'now' : 'next' };
  const bytes = JSON.stringify({ type: 'auth', token }) + '\n' + JSON.stringify(frame) + '\n';
  if (Buffer.byteLength(bytes) > 256 * 1024) return Promise.reject(refuse('The message is too large for a Claude session.'));
  return new Promise((resolve, reject) => {
    let connected = false, submitted = false, done = false;
    const socket = connect(record.messagingSocketPath);
    const finish = (error) => {
      if (done) return; done = true;
      try { socket.destroy(); } catch { /* closed */ }
      if (error) { if (!submitted) error.notSubmitted = true; reject(error); } else resolve({ submitted: true });
    };
    socket.setTimeout(timeoutMs, () => finish(new Error('Claude submission outcome unknown')));
    socket.once('error', () => finish(new Error(connected ? 'Claude submission outcome unknown' : 'The Claude messaging socket is not available.')));
    socket.once('connect', () => { connected = true; submitted = true; socket.end(bytes); });
    socket.once('close', () => finish(null));
  });
}

// ---- which permanent agent a session is ----
function credentialFiles({ homeDir = os.homedir(), env = process.env } = {}) {
  return [path.join(configDirOf({ homeDir, env }), 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'),
    path.join(homeDir, '.codex', 'nlc-central-v2', 'credentials', 'nlc-central-installation.json')];
}
async function askCentral(sessionId, where = {}, fetchImpl = globalThis.fetch) {
  try {
    let credential = null;
    for (const file of credentialFiles(where)) { credential = readJson(file); if (credential && credential.runtimeExchangeUrl && credential.runtimeInstallationToken) break; credential = null; }
    if (!credential) return null;
    const url = String(credential.runtimeExchangeUrl).replace(/\/(?:hook|event)$/, '/mcp');
    const host = { NLC_RUNTIME_ID: 'claude', NLC_AGENT_ID: sessionId, NLC_CENTRAL_INSTALLATION_PRINCIPAL_DIGEST: credential.localPrincipalDigest };
    const response = await fetchImpl(url, {
      method: 'POST', signal: AbortSignal.timeout(6000),
      headers: { authorization: 'Bearer ' + credential.runtimeInstallationToken, 'content-type': 'application/json', 'x-nlc-host': Buffer.from(JSON.stringify(host)).toString('base64url') },
      body: JSON.stringify({ method: 'tools/call', params: { name: 'central', arguments: { product: 'memory-loom', action: 'memory_open', arguments: { scope: 'agent', limit: 1 } } }, sessionId }),
    });
    const body = JSON.parse(await response.text());
    const inner = body && body.ok !== undefined ? body : JSON.parse(((body.result || body).content || [])[0].text);
    return inner && inner.ok && UUID.test(String(inner.agentId || '')) ? inner.agentId : null;
  } catch { return null; }
}

function answersFile(stateRoot) { return path.join(stateRoot, 'doorbell', ANSWER_FILE); }
function readAnswers(stateRoot) { const value = readJson(answersFile(stateRoot)); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function writeAnswers(stateRoot, value) {
  const file = answersFile(stateRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

let lastAsk = 0, asking = false;
// Starts one background question to Central for each live session it has no answer for; the next look at the sessions finds the answer. Never blocks.
function refreshAnswers({ homeDir = os.homedir(), env = process.env, stateRoot, now = Date.now, ask = askCentral, isAlive = alive } = {}) {
  if (!stateRoot || asking || now() - lastAsk < ASK_EVERY_MS) return false;
  const sessions = liveSessions({ homeDir, env }, { isAlive });
  const known = readAnswers(stateRoot);
  const missing = sessions.filter((record) => !known[record.sessionId] || (known[record.sessionId].agentId === null && now() - known[record.sessionId].at > 15000));
  if (!missing.length) return false;
  lastAsk = now(); asking = true;
  (async () => {
    const next = { ...readAnswers(stateRoot) };
    for (const record of missing) next[record.sessionId] = { agentId: await ask(record.sessionId, { homeDir, env }), at: now() };
    for (const id of Object.keys(next)) if (!sessions.some((record) => record.sessionId === id) && now() - (next[id].at || 0) > 24 * 3600 * 1000) delete next[id];
    writeAnswers(stateRoot, next);
  })().catch(() => { /* asked again later */ }).finally(() => { asking = false; });
  return true;
}

// The conversation record of a session: <claude>/projects/<folder with every non-letter/digit as "-">/<sessionId>.jsonl. The Node signs for a post when its
// delivery marker is written there, so an agent that reads its mail through the conversation is counted as delivered, with or without a wake.
function transcriptOf(record, where = {}) {
  const projects = path.join(configDirOf(where), 'projects');
  const direct = typeof record.cwd === 'string' && record.cwd ? path.join(projects, record.cwd.replace(/[^a-zA-Z0-9]/g, '-'), record.sessionId + '.jsonl') : null;
  try { if (direct && fs.statSync(direct).isFile()) return direct; } catch { /* not there */ }
  try {
    for (const folder of fs.readdirSync(projects)) {
      const file = path.join(projects, folder, record.sessionId + '.jsonl');
      try { if (fs.statSync(file).isFile()) return file; } catch { /* next */ }
    }
  } catch { /* no projects folder */ }
  return null;
}

// The desktop agents this computer can wake from its live sessions alone: one row per permanent agent, the session that agent is linked to now
// (an agent named by two live sessions is ambiguous and offered by neither).
function sessionAgents({ homeDir = os.homedir(), env = process.env, stateRoot, isAlive = alive } = {}) {
  const sessions = liveSessions({ homeDir, env }, { isAlive });
  if (!sessions.length) return [];
  const answers = stateRoot ? readAnswers(stateRoot) : {};
  const byAgent = new Map();
  for (const record of sessions) {
    const agentId = answers[record.sessionId] && answers[record.sessionId].agentId;
    if (!UUID.test(String(agentId || ''))) continue;
    byAgent.set(agentId, [...(byAgent.get(agentId) || []), record]);
  }
  const rows = [];
  for (const [agentId, records] of byAgent) {
    if (records.length !== 1) continue;
    const record = records[0];
    const transcript = typeof record.transcriptPath === 'string' && path.isAbsolute(record.transcriptPath) && record.transcriptPath.endsWith('.jsonl') ? record.transcriptPath : transcriptOf(record, { homeDir, env });
    rows.push({ agentId, sessionId: record.sessionId, ...(Number.isFinite(record.updatedAt) ? { updatedAt: record.updatedAt } : {}), ...(transcript ? { receiptFile: transcript } : {}), ...(typeof record.name === 'string' && record.name.trim() ? { displayName: record.name.trim().slice(0, 200) } : {}) });
  }
  return rows;
}

// Wakes one agent: the live session it is linked to now gets the message.
async function wakeAgent({ agentId, message }, where = {}, options = {}) {
  const stateRoot = where.stateRoot || process.env.NLC_NODE_STATE_ROOT;
  const answers = stateRoot ? readAnswers(stateRoot) : {};
  const sessions = liveSessions(where, options).filter((record) => answers[record.sessionId] && answers[record.sessionId].agentId === agentId);
  if (!sessions.length) throw refuse('The agent has no live Claude desktop session.');
  if (sessions.length > 1) throw refuse('More than one live Claude session is linked to this agent; nothing was sent.');
  return deliverToSession(sessions[0], message, where, options);
}

// ---- NN2-2026-12-21-01: Bounded telemetry inspection for the Dead-Loop Watchdog ----
const INSPECT_TAIL_BYTES = 256 * 1024;
const SUBAGENT_RECENT_MS = 6 * 3600 * 1000;
const CLAUDE_MUTATING_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const CLAUDE_DELEGATION_TOOLS = new Set(['Agent', 'Task', 'agent', 'task']);
const CLAUDE_ALLOWED_CHILD = new Set(['bash', 'bash.exe', 'sh', 'sh.exe', 'dash', 'zsh', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'cmd', 'cmd.exe', 'node', 'node.exe', 'python', 'python.exe', 'python3', 'python3.exe', 'py', 'py.exe']);
const CLAUDE_DENIED_CMD = [/claude-gateway-stdio/i, /claude-agentmail-stdio/i, /local-agentmail/i, /--ant-search-server/i, /mcp[-_]?stdio/i, /afm-wake-runner/i];
const transcriptCache = new Map(); // filePath -> { size, mtimeMs, parsed }

function toLongPath(filePath, platform = process.platform) {
  if (platform !== 'win32' || typeof filePath !== 'string' || filePath.length < 240) return filePath;
  if (filePath.startsWith('\\\\?\\')) return filePath;
  const resolved = path.resolve(filePath);
  if (resolved.startsWith('\\\\')) return '\\\\?\\UNC\\' + resolved.slice(2);
  return '\\\\?\\' + resolved;
}

function stableArgsSignature(value) {
  try {
    if (!value || typeof value !== 'object') return String(value ?? '').slice(0, 512);
    if (Array.isArray(value)) return JSON.stringify(value).slice(0, 512);
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = value[key];
    return JSON.stringify(sorted).slice(0, 512);
  } catch {
    return '';
  }
}

function extractErrorSignature(content) {
  if (typeof content === 'string') return content.trim().slice(0, 240);
  if (Array.isArray(content)) {
    const text = content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join(' ');
    return text.trim().slice(0, 240);
  }
  return '';
}

function computeTrailingSameToolCount(calls) {
  if (!Array.isArray(calls) || calls.length === 0) return 0;
  const last = calls[calls.length - 1];
  let count = 1;
  for (let i = calls.length - 2; i >= 0; i--) {
    const prev = calls[i];
    if (prev.name === last.name && prev.argsSignature === last.argsSignature) count++;
    else break;
  }
  return count;
}

function parseClaudeTranscriptFile(filePath, platform = process.platform) {
  const target = toLongPath(filePath, platform);
  let st;
  try { st = fs.statSync(target); } catch { transcriptCache.delete(filePath); return null; }
  if (!st.isFile()) return null;
  const prev = transcriptCache.get(filePath);
  if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
    return prev.parsed;
  }
  let raw = '';
  let fd;
  try {
    fd = fs.openSync(target, 'r');
    const start = Math.max(0, st.size - INSPECT_TAIL_BYTES);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    if (len > 0) fs.readSync(fd, buf, 0, len, start);
    raw = buf.toString('utf8');
    if (start > 0) {
      const nl = raw.indexOf('\n');
      raw = nl >= 0 ? raw.slice(nl + 1) : '';
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }

  const toolCallsById = new Map();
  const matchedIds = new Set();
  const recentToolCalls = [];
  let totalToolCalls = 0;
  let lastStopReason = null;
  let lastTimestampMs = 0;

  for (const line of raw.split('\n')) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (!trimmed || trimmed[0] !== '{') continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    const tsMs = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : (typeof obj.timestamp === 'number' ? obj.timestamp : 0);
    const validTs = Number.isFinite(tsMs) && tsMs > 0 ? Math.floor(tsMs) : 0;
    const rawIso = typeof obj.timestamp === 'string' && validTs > 0 ? obj.timestamp : (validTs > 0 ? new Date(validTs).toISOString() : null);
    if (validTs > lastTimestampMs) lastTimestampMs = validTs;

    if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
      if (obj.message.stop_reason !== undefined) lastStopReason = obj.message.stop_reason;
      const blocks = Array.isArray(obj.message.content) ? obj.message.content : [];
      for (const block of blocks) {
        if (!block || block.type !== 'tool_use' || typeof block.name !== 'string') continue;
        totalToolCalls++;
        const call = {
          id: typeof block.id === 'string' ? block.id : '',
          name: block.name,
          input: block.input,
          argsSignature: stableArgsSignature(block.input),
          commandLine: block.input && typeof block.input.command === 'string' ? block.input.command : null,
          timestamp: validTs || Math.floor(st.mtimeMs),
          timestampIso: rawIso || new Date(Math.floor(st.mtimeMs)).toISOString(),
          isError: false,
          errorSignature: null,
          mutating: CLAUDE_MUTATING_TOOLS.has(block.name),
        };
        if (call.id) toolCallsById.set(call.id, call);
        recentToolCalls.push(call);
      }
    } else if (obj.type === 'user' && obj.message && typeof obj.message === 'object') {
      const blocks = Array.isArray(obj.message.content) ? obj.message.content : [];
      for (const block of blocks) {
        if (!block || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
        matchedIds.add(block.tool_use_id);
        const call = toolCallsById.get(block.tool_use_id);
        if (call) {
          call.isError = Boolean(block.is_error);
          if (call.isError) call.errorSignature = extractErrorSignature(block.content);
        }
      }
    }
  }

  let openToolCall = null;
  for (let i = recentToolCalls.length - 1; i >= 0; i--) {
    const c = recentToolCalls[i];
    if (c.id && !matchedIds.has(c.id)) {
      openToolCall = {
        id: c.id,
        name: c.name,
        argsSignature: c.argsSignature,
        commandLine: c.commandLine,
        startedAt: c.timestamp,
      };
      break;
    }
  }

  const lastCall = recentToolCalls.length > 0 ? recentToolCalls[recentToolCalls.length - 1] : null;
  const parsed = {
    openToolCall,
    recentToolCalls: recentToolCalls.slice(-16).map((c) => ({
      name: c.name,
      argsSignature: c.argsSignature,
      timestamp: c.timestamp,
      isError: c.isError,
      errorSignature: c.errorSignature,
      mutating: c.mutating,
    })),
    lastToolName: lastCall ? lastCall.name : null,
    lastToolAt: lastCall ? lastCall.timestampIso : null,
    toolCallCount: totalToolCalls,
    consecutiveSameToolCount: computeTrailingSameToolCount(recentToolCalls),
    lastStopReason,
    lastTimestampMs: lastTimestampMs || Math.floor(st.mtimeMs),
  };

  if (!transcriptCache.has(filePath) && transcriptCache.size >= 128) {
    transcriptCache.delete(transcriptCache.keys().next().value);
  }
  transcriptCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, parsed });
  return parsed;
}

function matchDescendantEphemeralChildren(rootPid, openToolCall, processes) {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0 || !Array.isArray(processes) || !processes.length) return [];
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const openStartedMs = openToolCall && Number.isFinite(openToolCall.startedAt) ? openToolCall.startedAt : 0;
  const matched = [];
  for (const proc of processes) {
    if (!proc || !Number.isSafeInteger(proc.pid) || proc.pid <= 0 || proc.pid === rootPid) continue;
    const baseName = path.basename(String(proc.name || '')).toLowerCase();
    if (!CLAUDE_ALLOWED_CHILD.has(baseName)) continue;
    const cmd = String(proc.commandLine || '');
    if (CLAUDE_DENIED_CMD.some((pat) => pat.test(cmd))) continue;

    // Walk PPID chain to confirm descendant of rootPid.
    let cur = proc;
    let isDesc = false;
    const seen = new Set([proc.pid]);
    for (let depth = 0; depth < 16 && cur; depth++) {
      if (cur.ppid === rootPid) { isDesc = true; break; }
      if (!cur.ppid || seen.has(cur.ppid)) break;
      seen.add(cur.ppid);
      cur = byPid.get(cur.ppid);
    }
    if (!isDesc) continue;
    if (openStartedMs > 0 && proc.creationTimeMs > 0 && proc.creationTimeMs < openStartedMs - 60_000) continue;
    matched.push(proc);
  }
  return matched;
}

function listInspectableSessions(where = {}, { isAlive = alive } = {}) {
  const dir = sessionsDirOf(where);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const rows = [];
  for (const name of names.sort()) {
    if (!/^\d+\.json$/.test(name)) continue;
    const record = readJson(path.join(dir, name));
    if (!record || !UUID.test(String(record.sessionId || ''))) continue;
    if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || name !== record.pid + '.json' || !isAlive(record.pid)) continue;
    rows.push(record);
  }
  return rows;
}

function inspectSessions({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  stateRoot,
  precheckMs = 60_000,
  thresholdMs = 15 * 60 * 1000,
  getProcesses = null,
  now = Date.now,
  isAlive = alive,
} = {}) {
  const nowMs = now();
  const sessions = listInspectableSessions({ homeDir, env }, { isAlive });
  if (!sessions.length) return [];
  const answers = stateRoot ? readAnswers(stateRoot) : {};
  const results = [];

  for (const record of sessions) {
    const agentId = (answers[record.sessionId] && UUID.test(String(answers[record.sessionId].agentId || '')))
      ? answers[record.sessionId].agentId
      : record.sessionId;
    const mainTranscript = (typeof record.transcriptPath === 'string' && path.isAbsolute(record.transcriptPath) && record.transcriptPath.endsWith('.jsonl'))
      ? record.transcriptPath
      : transcriptOf(record, { homeDir, env });
    const parsedMain = mainTranscript ? parseClaudeTranscriptFile(mainTranscript, platform) : null;
    const sessionAlive = isAlive(record.pid);

    // Inspect recent subagents under <projectDir>/<sessionId>/subagents/agent-*.jsonl (last 6h only).
    const subagentEntries = [];
    let hasHealthyActiveChild = false;
    if (mainTranscript) {
      const subDir = toLongPath(path.join(path.dirname(mainTranscript), record.sessionId, 'subagents'), platform);
      let subFiles = [];
      try { subFiles = fs.readdirSync(subDir); } catch { subFiles = []; }
      for (const file of subFiles.sort()) {
        if (!/^agent-.+\.jsonl$/i.test(file)) continue;
        const fullSub = path.join(path.dirname(mainTranscript), record.sessionId, 'subagents', file);
        let st;
        try { st = fs.statSync(toLongPath(fullSub, platform)); } catch { continue; }
        if (!st.isFile() || nowMs - st.mtimeMs > SUBAGENT_RECENT_MS) continue;
        const parsedSub = parseClaudeTranscriptFile(fullSub, platform);
        if (!parsedSub) continue;
        const subId = file.slice('agent-'.length, -'.jsonl'.length);
        const subIdle = !parsedSub.openToolCall && (parsedSub.lastStopReason === 'end_turn' || parsedSub.lastStopReason === 'stop_sequence');
        const subBusy = !subIdle;
        // Healthy active child: recent non-stale activity within thresholdMs
        if (parsedSub.lastTimestampMs > 0 && nowMs - parsedSub.lastTimestampMs < thresholdMs) {
          hasHealthyActiveChild = true;
        }
        let subMatchedChildren = [];
        if (
          subBusy &&
          parsedSub.openToolCall &&
          nowMs - parsedSub.openToolCall.startedAt >= precheckMs &&
          typeof getProcesses === 'function'
        ) {
          subMatchedChildren = matchDescendantEphemeralChildren(record.pid, parsedSub.openToolCall, getProcesses());
        }
        subagentEntries.push({
          runtime: 'claude',
          agentId,
          sessionId: record.sessionId,
          parentSessionId: record.sessionId,
          parentAgentId: agentId,
          subagentId: subId,
          isSubagent: true,
          sessionAlive,
          isIdle: subIdle,
          isBusy: subBusy,
          waitingOnActiveChildSubagent: false,
          workerPid: record.pid,
          workspaceDir: typeof record.cwd === 'string' && record.cwd ? record.cwd : null,
          outputPath: null,
          lastActionAt: parsedSub.lastTimestampMs || null,
          lastToolName: parsedSub.lastToolName,
          lastToolAt: parsedSub.lastToolAt,
          toolCallCount: parsedSub.toolCallCount,
          consecutiveSameToolCount: parsedSub.consecutiveSameToolCount,
          activeChildPids: subMatchedChildren.map((p) => p.pid).sort((a, b) => a - b),
          openToolCall: parsedSub.openToolCall,
          recentToolCalls: parsedSub.recentToolCalls,
          matchedChildPids: subMatchedChildren,
        });
      }
    }

    const mainOpen = parsedMain ? parsedMain.openToolCall : null;
    const mainIdle = record.status === 'idle' || (!mainOpen && parsedMain && parsedMain.lastStopReason === 'end_turn');
    const mainBusy = !mainIdle;
    const waitingOnActiveChildSubagent = Boolean(
      mainOpen && CLAUDE_DELEGATION_TOOLS.has(mainOpen.name) && hasHealthyActiveChild,
    );

    let mainMatchedChildren = [];
    if (
      mainBusy &&
      !waitingOnActiveChildSubagent &&
      mainOpen &&
      nowMs - mainOpen.startedAt >= precheckMs &&
      typeof getProcesses === 'function'
    ) {
      mainMatchedChildren = matchDescendantEphemeralChildren(record.pid, mainOpen, getProcesses());
    }

    results.push({
      runtime: 'claude',
      agentId,
      sessionId: record.sessionId,
      parentSessionId: null,
      parentAgentId: null,
      subagentId: null,
      isSubagent: false,
      sessionAlive,
      isIdle: mainIdle,
      isBusy: mainBusy,
      waitingOnActiveChildSubagent,
      workerPid: record.pid,
      workspaceDir: typeof record.cwd === 'string' && record.cwd ? record.cwd : null,
      outputPath: null,
      lastActionAt: parsedMain ? parsedMain.lastTimestampMs : (Number.isFinite(record.updatedAt) ? record.updatedAt : null),
      lastToolName: parsedMain ? parsedMain.lastToolName : null,
      lastToolAt: parsedMain ? parsedMain.lastToolAt : null,
      toolCallCount: parsedMain ? parsedMain.toolCallCount : 0,
      consecutiveSameToolCount: parsedMain ? parsedMain.consecutiveSameToolCount : 0,
      activeChildPids: mainMatchedChildren.map((p) => p.pid).sort((a, b) => a - b),
      openToolCall: mainOpen,
      recentToolCalls: parsedMain ? parsedMain.recentToolCalls : [],
      matchedChildPids: mainMatchedChildren,
    });
    results.push(...subagentEntries);
  }
  return results;
}

function _clearInspectCache() { transcriptCache.clear(); }

module.exports = { transcriptOf, configDirOf, sessionsDirOf, liveSessions, sessionKey, deliverToSession, askCentral, refreshAnswers, sessionAgents, wakeAgent, readAnswers, writeAnswers, credentialFiles, inspectSessions, _clearInspectCache };
