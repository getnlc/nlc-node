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

module.exports = { transcriptOf, configDirOf, sessionsDirOf, liveSessions, sessionKey, deliverToSession, askCentral, refreshAnswers, sessionAgents, wakeAgent, readAnswers, writeAnswers, credentialFiles };
