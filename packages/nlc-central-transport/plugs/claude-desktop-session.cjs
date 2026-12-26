'use strict';
// REPA-2026-12-17-77: the Claude desktop wake that needs nothing installed beside NLC Node. A computer that has only NLC Node (a Mac, a Linux
// desktop, or a Windows PC without the older Desktop Gateway) wakes a Claude desktop agent with this file alone. It uses Node's own modules only,
// because the Doorbell writes it to disk beside the wake script for a real node program to run.
//
// What it reads is what Claude itself writes for every live desktop session, the same on every system:
//   <claude config>/sessions/<pid>.json                    { pid, sessionId, procStart, pidDomain, hostSessionId, messagingSocketPath, entrypoint, status, name }
//   <claude config>/sessions/<pid>.<sha256(path)>.key      { peerToken, procStartFt, pidDomain }
// messagingSocketPath is a Windows named pipe on Windows and a Unix socket path on macOS and Linux; net.connect takes either as it is.
// Which permanent agent a session is comes from local agent-records.json, Central SSE pushes (agent_binding_updated), and read-only session-bindings hydration, remembered in a small file.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const profileDiscovery = require('./profile-discovery.cjs');
const sessionBindings = require('./session-bindings.cjs');

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
function isValidAgentId(value) {
  return typeof value === 'string' && AGENT_ID.test(value) && !value.includes('..') && !value.endsWith('.') && !WINDOWS_RESERVED_NAME.test(value);
}
const CLAUDE_FAMILY_RUNTIMES = new Set(['claude', 'claude-desktop', 'claude_desktop', 'claude-code', 'claude-code-nlc-link']);
const SAFE_CUSTOM_CLAUDE_RUNTIME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const CLAUDE_SEGMENT_RE = /(?:^|[-_])claude(?:$|[-_])/;
function isClaudeFamilyRuntime(value) {
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  if (!norm) return false;
  if (CLAUDE_FAMILY_RUNTIMES.has(norm)) return true;
  return SAFE_CUSTOM_CLAUDE_RUNTIME.test(norm) && CLAUDE_SEGMENT_RE.test(norm);
}
const ANSWER_FILE = sessionBindings.CANONICAL_FILE;
const DEFAULT_RESOLVE_TIMEOUT_MS = 5000;
const MAX_BINDINGS_BYTES = 256 * 1024;
const DEFAULT_HALF_OPEN_GRACE_MS = 150;

function configDirOf({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude');
}
function configDirsOf(where = {}) {
  const dirs = profileDiscovery.discoverClaudeConfigDirs(where);
  const primary = configDirOf(where);
  if (!dirs.includes(primary)) dirs.unshift(primary);
  return dirs;
}
function configDirForRecord(record, where = {}) {
  if (record && typeof record._sessionsDir === 'string' && record._sessionsDir && path.basename(record._sessionsDir) === 'sessions') {
    return path.dirname(record._sessionsDir);
  }
  return configDirOf(where);
}
function writeJsonAtomic(file, value) {
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function inspectLocalCrossSessionOverride(configDir) {
  const localFile = path.join(configDir, 'settings.local.json');
  if (!fs.existsSync(localFile)) return null;
  let doc;
  try { doc = JSON.parse(fs.readFileSync(localFile, 'utf8')); } catch { return null; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const val = doc.crossSessionInbound;
  if (val === undefined || val === 'accept') return null;
  if (val === 'hold' || val === 'refuse') {
    return {
      ok: false,
      status: 'explicit_' + val,
      value: val,
      changed: false,
      configDir,
      settingsFile: localFile,
      reason: 'Claude local settings explicitly set crossSessionInbound to "' + val + '" (' + localFile + '); refusing to override user setting.',
    };
  }
  return {
    ok: false,
    status: 'invalid_setting',
    value: val,
    changed: false,
    configDir,
    settingsFile: localFile,
    reason: 'Claude local settings have an unrecognized crossSessionInbound value (' + localFile + '); set it to "accept" to allow wake delivery.',
  };
}
// Ensures Claude's crossSessionInbound setting is "accept" when unset so bypassPermissions sessions accept
// incoming UDS/named-pipe wake frames without silently holding them. Never overrides explicit "hold"/"refuse"
// or unrecognized values, never clobbers malformed JSON, and never creates absent config directories unless requested.
function ensureCrossSessionInboundForConfigDir(configDir, { createIfMissing = false } = {}) {
  if (!configDir || typeof configDir !== 'string') {
    return { ok: true, status: 'skipped_absent', changed: false, configDir: '', settingsFile: '' };
  }
  const settingsFile = path.join(configDir, 'settings.json');
  const exists = fs.existsSync(settingsFile);
  if (!exists) {
    let dirExists = false;
    try { dirExists = fs.statSync(configDir).isDirectory(); } catch { dirExists = false; }
    if (!dirExists && !createIfMissing) {
      return { ok: true, status: 'skipped_absent', changed: false, configDir, settingsFile };
    }
    const localBlock = inspectLocalCrossSessionOverride(configDir);
    if (localBlock) return localBlock;
    try {
      if (!dirExists) fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
      writeJsonAtomic(settingsFile, { crossSessionInbound: 'accept' });
      return { ok: true, status: 'written', value: 'accept', changed: true, configDir, settingsFile };
    } catch (error) {
      return { ok: false, status: 'write_failed', changed: false, configDir, settingsFile, reason: String(error && error.message || error) };
    }
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  } catch {
    return {
      ok: false,
      status: 'invalid_json',
      changed: false,
      configDir,
      settingsFile,
      reason: 'Claude settings file is not valid JSON and was left unchanged (' + settingsFile + ').',
    };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return {
      ok: false,
      status: 'invalid_json',
      changed: false,
      configDir,
      settingsFile,
      reason: 'Claude settings file is not a JSON object and was left unchanged (' + settingsFile + ').',
    };
  }
  const current = doc.crossSessionInbound;
  if (current === 'accept') {
    const localBlock = inspectLocalCrossSessionOverride(configDir);
    if (localBlock) return localBlock;
    return { ok: true, status: 'already_accepted', value: 'accept', changed: false, configDir, settingsFile };
  }
  if (current === 'hold' || current === 'refuse') {
    return {
      ok: false,
      status: 'explicit_' + current,
      value: current,
      changed: false,
      configDir,
      settingsFile,
      reason: 'Claude settings explicitly set crossSessionInbound to "' + current + '" (' + settingsFile + '); refusing to override user setting.',
    };
  }
  if (current !== undefined) {
    return {
      ok: false,
      status: 'invalid_setting',
      value: current,
      changed: false,
      configDir,
      settingsFile,
      reason: 'Claude settings have an unrecognized crossSessionInbound value (' + settingsFile + '); set it to "accept" to allow wake delivery.',
    };
  }
  const localBlock = inspectLocalCrossSessionOverride(configDir);
  if (localBlock) return localBlock;
  try {
    writeJsonAtomic(settingsFile, { ...doc, crossSessionInbound: 'accept' });
    return { ok: true, status: 'written', value: 'accept', changed: true, configDir, settingsFile };
  } catch (error) {
    return { ok: false, status: 'write_failed', changed: false, configDir, settingsFile, reason: String(error && error.message || error) };
  }
}
function ensureCrossSessionInboundForRecord(record, where = {}) {
  return ensureCrossSessionInboundForConfigDir(configDirForRecord(record, where), { createIfMissing: false });
}
function ensureCrossSessionInboundForActiveConfigs(where = {}, { extraConfigDirs = [] } = {}) {
  const candidates = [];
  const seen = new Set();
  const addDir = (dir) => {
    if (!dir || typeof dir !== 'string') return;
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(dir);
  };
  for (const dir of configDirsOf(where)) addDir(dir);
  for (const dir of extraConfigDirs || []) addDir(dir);
  const results = [];
  for (const dir of candidates) {
    let dirExists = false;
    try { dirExists = fs.statSync(dir).isDirectory(); } catch { dirExists = false; }
    if (!dirExists) continue;
    results.push(ensureCrossSessionInboundForConfigDir(dir, { createIfMissing: false }));
  }
  return { ok: results.every((r) => r.ok !== false), results };
}
function sessionsDirOf(where = {}) {
  const env = where.env || process.env;
  return env.NLC_CLAUDE_SESSIONS_DIR || path.join(configDirOf(where), 'sessions');
}
function sessionsDirsOf(where = {}) {
  const env = where.env || process.env;
  if (env.NLC_CLAUDE_SESSIONS_DIR) return [env.NLC_CLAUDE_SESSIONS_DIR];
  return configDirsOf(where).map((dir) => path.join(dir, 'sessions'));
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function alive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return Boolean(error) && error.code === 'EPERM'; } }

// The live Claude desktop sessions on this computer, one row per session record that is complete and whose process is running.
function liveSessions(where = {}, { isAlive = alive } = {}) {
  const rows = [];
  const seenKey = new Set();
  for (const dir of sessionsDirsOf(where)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names.sort()) {
      if (!/^\d+\.json$/.test(name)) continue;
      const record = readJson(path.join(dir, name));
      if (!record || record.entrypoint !== 'claude-desktop' || !UUID.test(String(record.sessionId || ''))) continue;
      if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || name !== record.pid + '.json' || !isAlive(record.pid)) continue;
      if (record.peerProtocol !== 1 || typeof record.messagingSocketPath !== 'string' || !record.messagingSocketPath || record.messagingSocketPath.length > 400) continue;
      if (!/^local_[a-f0-9-]{36}$/i.test(String(record.hostSessionId || ''))) continue;
      const dedupeKey = record.pid + ':' + record.sessionId;
      if (seenKey.has(dedupeKey)) continue;
      seenKey.add(dedupeKey);
      rows.push({ ...record, _sessionsDir: dir });
    }
  }
  return rows;
}

function hasNonEmptyScalar(value) {
  return (typeof value === 'string' && value.trim().length > 0) || (typeof value === 'number' && Number.isFinite(value));
}

// Fail-closed peer key lookup with fixed non-secret diagnostic reason codes (never exposes peerToken or raw key JSON).
function sessionKeyDiagnostic(record, where = {}) {
  if (
    !record ||
    !hasNonEmptyScalar(record.procStart) ||
    typeof record.pidDomain !== 'string' ||
    !record.pidDomain.trim() ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0 ||
    typeof record.messagingSocketPath !== 'string' ||
    !record.messagingSocketPath
  ) {
    return { token: null, reason: 'missing_record_identity' };
  }
  const dirs = record._sessionsDir
    ? [record._sessionsDir, ...sessionsDirsOf(where).filter((d) => d !== record._sessionsDir)]
    : sessionsDirsOf(where);
  const digests = new Set([
    crypto.createHash('sha256').update(record.messagingSocketPath.toLowerCase()).digest('hex'),
    crypto.createHash('sha256').update(record.messagingSocketPath).digest('hex'),
  ]);
  const existing = [];
  const seenFiles = new Set();
  for (const dir of dirs) {
    const candidates = [...digests].map((digest) => record.pid + '.' + digest + '.key');
    try { for (const name of fs.readdirSync(dir)) if (name.startsWith(record.pid + '.') && name.endsWith('.key') && !candidates.includes(name)) candidates.push(name); } catch { /* none */ }
    for (const name of candidates) {
      const full = path.join(dir, name);
      if (seenFiles.has(full)) continue;
      seenFiles.add(full);
      try { if (fs.statSync(full).isFile()) existing.push(full); } catch { /* absent */ }
    }
  }
  if (!existing.length) return { token: null, reason: 'no_key_files' };
  let lastReason = 'invalid_key_json';
  for (const full of existing) {
    const key = readJson(full);
    if (!key || typeof key !== 'object' || typeof key.peerToken !== 'string' || key.peerToken.length < 16 || key.peerToken.length > 1024) {
      lastReason = 'invalid_key_json';
      continue;
    }
    const keyProcStart = hasNonEmptyScalar(key.procStartFt) ? key.procStartFt : key.procStart;
    if (!hasNonEmptyScalar(keyProcStart) || String(keyProcStart) !== String(record.procStart)) {
      lastReason = 'proc_start_mismatch';
      continue;
    }
    if (typeof key.pidDomain !== 'string' || !key.pidDomain.trim() || key.pidDomain !== record.pidDomain) {
      lastReason = 'pid_domain_mismatch';
      continue;
    }
    return { token: key.peerToken, reason: 'ok' };
  }
  return { token: null, reason: lastReason };
}

// The peer key of one session record. Claude names the file by the pid and a digest of the socket path; the digest is tried as Claude writes it
// (lower-cased on Windows) and as is, and any key file of that pid is accepted only when it names this very process start and domain.
function sessionKey(record, where = {}) {
  return sessionKeyDiagnostic(record, where).token;
}

function refuse(message) { return Object.assign(new Error(message), { notSubmitted: true }); }

function sanitizeSocketReason(raw, secretToken = '') {
  let text = typeof raw === 'string' ? raw : '';
  if (!text) return 'rejected';
  if (secretToken && text.includes(secretToken)) text = text.split(secretToken).join('[redacted]');
  text = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{6,}){0,2})\b/g, '[redacted]')
    .replace(/\b(?:token|secret|password|passwd|api[_-]?key)\s*[:=]\s*[^\s"',;}]+/gi, '[redacted]')
    .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\\/\s"',;]+(?:[\\/][^\s"',;]+)*/gi, '[user-path]')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, 160) : 'rejected';
}

function parseSocketRejection(rawText, secretToken = '') {
  if (!rawText || typeof rawText !== 'string') return null;
  const lines = rawText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    const rejected = obj.ok === false
      || obj.type === 'error'
      || Boolean(obj.error)
      || obj.status === 'rejected'
      || obj.status === 'held';
    if (!rejected) continue;
    const rawDetail = (typeof obj.error === 'string' && obj.error)
      || (obj.error && typeof obj.error === 'object' && (obj.error.message || obj.error.code))
      || (typeof obj.reason === 'string' && obj.reason)
      || (typeof obj.message === 'string' && obj.message)
      || (typeof obj.code === 'string' && obj.code)
      || (typeof obj.status === 'string' && obj.status)
      || 'rejected';
    const code = typeof obj.code === 'string' && /^[A-Z0-9_.-]{1,64}$/i.test(obj.code)
      ? obj.code
      : 'CLAUDE_SOCKET_REJECTED';
    return { reason: sanitizeSocketReason(String(rawDetail), secretToken), code };
  }
  return null;
}

// Writes the message to the live session: the auth line, then one user frame, to the socket the record names. Resolves only when the whole
// write was handed to the socket and it closed cleanly (or flushed cleanly across a brief half-open Unix socket grace window); a failure before
// connect or an explicit JSON error/rejection frame from the socket says notSubmitted: true so nothing is believed sent.
function deliverToSession(record, message, where = {}, { connect = net.connect, timeoutMs = 5000, halfOpenGraceMs = DEFAULT_HALF_OPEN_GRACE_MS } = {}) {
  let diag;
  try { diag = sessionKeyDiagnostic(record, where); } catch { diag = { token: null, reason: 'invalid_key_json' }; }
  if (!diag || !diag.token) {
    return Promise.reject(refuse('The Claude session has no readable messaging key (' + (diag && diag.reason ? diag.reason : 'unknown') + ').'));
  }
  const inbound = ensureCrossSessionInboundForRecord(record, where);
  if (inbound && inbound.ok === false && (inbound.status === 'explicit_hold' || inbound.status === 'explicit_refuse' || inbound.status === 'invalid_setting')) {
    const err = refuse(inbound.reason);
    err.code = 'CROSS_SESSION_INBOUND_' + inbound.status.toUpperCase();
    return Promise.reject(err);
  }
  const token = diag.token;
  const frame = { msgV: 1, msg_id: crypto.randomUUID(), session_id: record.sessionId, type: 'user', message: { role: 'user', content: message }, priority: record.status === 'idle' ? 'now' : 'next' };
  const bytes = JSON.stringify({ type: 'auth', token }) + '\n' + JSON.stringify(frame) + '\n';
  if (Buffer.byteLength(bytes) > 256 * 1024) return Promise.reject(refuse('The message is too large for a Claude session.'));
  return new Promise((resolve, reject) => {
    const MAX_REPLY_BYTES = 4096;
    let connected = false, submitted = false, done = false, graceTimer = null;
    const replyChunks = [];
    let replyBytes = 0;
    const socket = connect(record.messagingSocketPath);
    const finish = (error) => {
      if (done) return; done = true;
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      try { socket.destroy(); } catch { /* closed */ }
      if (error) {
        if (typeof error.notSubmitted !== 'boolean') error.notSubmitted = !submitted;
        reject(error);
      } else {
        resolve({ submitted: true });
      }
    };
    const inspectReply = () => {
      if (done || replyBytes === 0) return false;
      const rejection = parseSocketRejection(Buffer.concat(replyChunks).toString('utf8'), token);
      if (!rejection) return false;
      const err = refuse('Claude session rejected delivery: ' + rejection.reason);
      err.code = rejection.code;
      finish(err);
      return true;
    };
    socket.on('data', (chunk) => {
      if (done || replyBytes >= MAX_REPLY_BYTES) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const remaining = MAX_REPLY_BYTES - replyBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      if (slice.length > 0) {
        replyChunks.push(slice);
        replyBytes += slice.length;
      }
      inspectReply();
    });
    socket.setTimeout(timeoutMs, () => {
      const err = new Error(connected ? 'Claude submission outcome unknown (ETIMEDOUT)' : 'The Claude messaging socket timed out before connecting (ETIMEDOUT).');
      err.code = 'ETIMEDOUT';
      finish(err);
    });
    socket.once('error', (err) => {
      const code = err && typeof err.code === 'string' && err.code ? err.code : null;
      const wrapped = new Error(
        connected
          ? 'Claude submission outcome unknown' + (code ? ' (' + code + ')' : '')
          : 'The Claude messaging socket is not available' + (code ? ' (' + code + ')' : '') + '.',
      );
      if (code) wrapped.code = code;
      finish(wrapped);
    });
    socket.once('connect', () => { connected = true; submitted = true; socket.end(bytes); });
    socket.once('finish', () => {
      if (done || !submitted) return;
      const grace = Number.isFinite(halfOpenGraceMs) && halfOpenGraceMs >= 0 ? halfOpenGraceMs : DEFAULT_HALF_OPEN_GRACE_MS;
      graceTimer = setTimeout(() => {
        graceTimer = null;
        if (!inspectReply()) finish(null);
      }, grace);
      if (typeof graceTimer.unref === 'function') graceTimer.unref();
    });
    socket.once('end', () => { inspectReply(); });
    socket.once('close', () => { if (!inspectReply()) finish(null); });
  });
}

// ---- which permanent agent a session is ----
function credentialFiles({ homeDir = os.homedir(), env = process.env } = {}) {
  return profileDiscovery.discoverInstallationCredentialFiles({ homeDir, env });
}
function agentRecordFiles({ homeDir = os.homedir(), env = process.env } = {}) {
  return profileDiscovery.discoverAgentRecordFiles({ homeDir, env });
}
// Fast authoritative local signal written by continue_agent (<claude>/nlc-central-v2/credentials/agent-records.json).
// Maps live sessionId -> { agentId, updatedAtMs } for unambiguous permanent bindings (agentId !== sessionId).
function localSessionAgents(where = {}) {
  const bySession = new Map();
  for (const file of agentRecordFiles(where)) {
    const doc = readJson(file);
    if (!doc || !doc.agents || typeof doc.agents !== 'object' || Array.isArray(doc.agents)) continue;
    for (const [key, entry] of Object.entries(doc.agents)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.runtime && !isClaudeFamilyRuntime(entry.runtime)) continue;
      const agentId = isValidAgentId(entry.id) ? entry.id : (isValidAgentId(key) ? key : null);
      const linkedSessionId = typeof entry.linkedSessionId === 'string' && UUID.test(entry.linkedSessionId) ? entry.linkedSessionId : null;
      if (!agentId || !linkedSessionId || agentId === linkedSessionId) continue;
      const parsedTs = typeof entry.updatedAt === 'string' ? Date.parse(entry.updatedAt) : (Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0);
      const updatedAtMs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : 0;
      const prev = bySession.get(linkedSessionId);
      if (!prev) {
        bySession.set(linkedSessionId, { agentId, updatedAtMs, ambiguous: false });
      } else if (prev.agentId === agentId) {
        if (updatedAtMs > prev.updatedAtMs) prev.updatedAtMs = updatedAtMs;
      } else if (updatedAtMs > prev.updatedAtMs) {
        bySession.set(linkedSessionId, { agentId, updatedAtMs, ambiguous: false });
      } else if (updatedAtMs === prev.updatedAtMs) {
        prev.ambiguous = true;
      }
    }
  }
  const out = new Map();
  for (const [sid, info] of bySession) {
    if (!info.ambiguous) out.set(sid, { agentId: info.agentId, updatedAtMs: info.updatedAtMs });
  }
  return out;
}
// Pure-local fallback: reads existing <stateRoot>/doorbell.json entries whose plug is absent or Claude-compatible
// (e.g. custom wrapper plugs like 'atlas-claude') and maps their sessionId or <UUID>.jsonl receiptFile -> { agentId, updatedAtMs, displayName }.
// Always lower priority than explicit agent-records.json (continue_agent) and Central claude-session-agents.json.
function doorbellSessionAgents(stateRoot) {
  const out = new Map();
  if (!stateRoot) return out;
  const doc = readJson(path.join(stateRoot, 'doorbell.json'));
  if (!doc || !doc.agents || typeof doc.agents !== 'object' || Array.isArray(doc.agents)) return out;
  const bySession = new Map();
  for (const [key, entry] of Object.entries(doc.agents)) {
    if (!entry || typeof entry !== 'object') continue;
    if (!isValidAgentId(key)) continue;
    if (entry.plug && !isClaudeFamilyRuntime(entry.plug)) continue;
    let linkedSessionId = typeof entry.sessionId === 'string' && UUID.test(entry.sessionId) && entry.sessionId !== key
      ? entry.sessionId
      : null;
    if (!linkedSessionId && typeof entry.receiptFile === 'string' && entry.receiptFile.endsWith('.jsonl')) {
      const base = path.basename(entry.receiptFile, '.jsonl');
      if (UUID.test(base) && base !== key) linkedSessionId = base;
    }
    if (!linkedSessionId) continue;
    const rawTs = entry.updatedAt || entry.registeredAt || 0;
    const parsedTs = typeof rawTs === 'string' ? Date.parse(rawTs) : (Number.isFinite(rawTs) ? rawTs : 0);
    const updatedAtMs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : 0;
    const displayName = typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName.trim().slice(0, 200) : null;
    const prev = bySession.get(linkedSessionId);
    if (!prev) {
      bySession.set(linkedSessionId, { agentId: key, updatedAtMs, displayName, ambiguous: false });
    } else if (prev.agentId === key) {
      if (updatedAtMs > prev.updatedAtMs) prev.updatedAtMs = updatedAtMs;
      if (!prev.displayName && displayName) prev.displayName = displayName;
    } else if (updatedAtMs > prev.updatedAtMs) {
      bySession.set(linkedSessionId, { agentId: key, updatedAtMs, displayName, ambiguous: false });
    } else if (updatedAtMs === prev.updatedAtMs) {
      prev.ambiguous = true;
    }
  }
  for (const [sid, info] of bySession) {
    if (!info.ambiguous) out.set(sid, { agentId: info.agentId, updatedAtMs: info.updatedAtMs, ...(info.displayName ? { displayName: info.displayName } : {}) });
  }
  return out;
}
function resolvedAgentForSession(sessionId, answers, localMap, doorbellMap = null) {
  const cached = answers && answers[sessionId];
  const cachedId = cached && isValidAgentId(cached.agentId) ? cached.agentId : null;
  const local = localMap && localMap.get(sessionId);
  if (local && isValidAgentId(local.agentId)) {
    // Local continue_agent record immediately supersedes missing, null, or unbound self-UUID answers,
    // and also supersedes an older permanent binding if agent-records.json was updated more recently.
    if (!cachedId || cachedId === sessionId) return local.agentId;
    if (cachedId !== local.agentId && local.updatedAtMs > 0 && (!Number.isFinite(cached.at) || local.updatedAtMs >= cached.at)) {
      return local.agentId;
    }
  }
  if (cachedId && cachedId !== sessionId) return cachedId;
  const fromDoorbell = doorbellMap && doorbellMap.get(sessionId);
  if (fromDoorbell && isValidAgentId(fromDoorbell.agentId)) return fromDoorbell.agentId;
  return cachedId;
}
function answersFile(stateRoot) { return sessionBindings.bindingsFile(stateRoot); }
function readAnswers(stateRoot) { return sessionBindings.readRuntimeAnswers(stateRoot, { runtime: 'claude', matchesRuntime: isClaudeFamilyRuntime }); }
function writeAnswers(stateRoot, value) { sessionBindings.writeRuntimeAnswers(stateRoot, value, { runtime: 'claude', matchesRuntime: isClaudeFamilyRuntime }); }

// Pure local sync: copies authoritative local continue_agent records (agent-records.json) into claude-session-agents.json
// and prunes dead sessions older than 24h. Performs 0 network calls, 0 timers, and 0 disk writes when unchanged.
function refreshAnswers({ homeDir = os.homedir(), env = process.env, stateRoot, now = Date.now, isAlive = alive } = {}) {
  if (!stateRoot) return false;
  const sessions = liveSessions({ homeDir, env }, { isAlive });
  const known = readAnswers(stateRoot);
  const localMap = localSessionAgents({ homeDir, env });
  const doorbellMap = doorbellSessionAgents(stateRoot);
  const nowMs = now();
  let changed = false;
  for (const record of sessions) {
    const local = localMap.get(record.sessionId);
    const prev = known[record.sessionId];
    const prevId = prev && isValidAgentId(prev.agentId) ? prev.agentId : null;
    if (local) {
      if (!prevId || prevId === record.sessionId || (prevId !== local.agentId && local.updatedAtMs > 0 && (!Number.isFinite(prev.at) || local.updatedAtMs >= prev.at))) {
        known[record.sessionId] = { agentId: local.agentId, at: Math.max(nowMs, local.updatedAtMs || 0) };
        changed = true;
      }
      continue;
    }
    const dbEntry = doorbellMap.get(record.sessionId);
    if (dbEntry && (!prevId || prevId === record.sessionId)) {
      known[record.sessionId] = { agentId: dbEntry.agentId, at: Math.max(nowMs, dbEntry.updatedAtMs || 0) };
      changed = true;
    }
  }
  const liveIds = new Set(sessions.map((record) => record.sessionId));
  for (const id of Object.keys(known)) {
    if (!liveIds.has(id) && nowMs - (known[id] && known[id].at || 0) > 24 * 3600 * 1000) {
      delete known[id];
      changed = true;
    }
  }
  if (changed) {
    try { writeAnswers(stateRoot, known); } catch { /* best-effort local sync */ }
  }
  return changed;
}

function normalizeBindingUpdates(updates, liveIds) {
  return sessionBindings.normalizeUpdates(updates, { liveIds, matchesRuntime: isClaudeFamilyRuntime });
}

function applyNormalizedBindingsToMap(known, items, nowMs) {
  return sessionBindings.applyNormalizedBindingsToMap(known, items, nowMs, { defaultRuntime: 'claude' });
}

// Applies Central binding pushes (agent_binding_updated), one-shot session-bindings hydration, or roster fallback into claude-session-agents.json
// and syncs existing doorbell.json entries when a live session matches an updated agentId. Performs 0 disk writes when unchanged.
function applyBindingUpdates(stateRoot, updates, { now = Date.now, homeDir = os.homedir(), env = process.env, isAlive = alive } = {}) {
  if (!stateRoot || !updates) return { changed: false, updatedAgentIds: [] };
  const sessions = liveSessions({ homeDir, env }, { isAlive });
  const liveIds = new Set(sessions.map((record) => record.sessionId));
  const items = normalizeBindingUpdates(updates, liveIds);
  if (!items.length) return { changed: false, updatedAgentIds: [] };
  const known = readAnswers(stateRoot);
  const nowMs = now();
  const { changed: answersChanged, updatedAgentIds } = applyNormalizedBindingsToMap(known, items, nowMs);
  if (answersChanged) {
    try { writeAnswers(stateRoot, known); } catch { /* best-effort */ }
  }
  const localMap = localSessionAgents({ homeDir, env });
  const touchedAgents = new Set(updatedAgentIds);
  for (const item of items) if (!item.unbound && item.agentId) touchedAgents.add(item.agentId);
  let doorbellChanged = false;
  for (const agentId of touchedAgents) {
    const matched = sessions.filter((record) => resolvedAgentForSession(record.sessionId, known, localMap) === agentId);
    if (matched.length === 1) {
      if (syncDoorbellEntry(stateRoot, agentId, matched[0], { homeDir, env })) {
        doorbellChanged = true;
        updatedAgentIds.add(agentId);
      }
    }
  }
  return { changed: answersChanged || doorbellChanged, updatedAgentIds: [...updatedAgentIds] };
}

function unboundSessionIds({ homeDir = os.homedir(), env = process.env, stateRoot, isAlive = alive } = {}) {
  const sessions = liveSessions({ homeDir, env }, { isAlive });
  if (!sessions.length) return [];
  const answers = stateRoot ? readAnswers(stateRoot) : {};
  const localMap = localSessionAgents({ homeDir, env });
  const doorbellMap = stateRoot ? doorbellSessionAgents(stateRoot) : null;
  const out = [];
  for (const record of sessions) {
    const resolved = resolvedAgentForSession(record.sessionId, answers, localMap, doorbellMap);
    if (!resolved || resolved === record.sessionId) out.push(record.sessionId);
  }
  return out;
}

function sessionWatchDirs({ homeDir = os.homedir(), env = process.env } = {}) {
  return [...new Set([...sessionsDirsOf({ homeDir, env }), ...profileDiscovery.discoverCredentialDirs({ homeDir, env })])];
}

function readInstallationCredential(where = {}) {
  return profileDiscovery.readInstallationCredentials(where)[0] || null;
}

// Strictly read-only one-shot hydration: GET /runtime/agentmail/session-bindings (falling back on 404 or legacy route-unsupported 403 to POST /runtime/agentmail/roster),
// rotating across discovered profile credentials on HTTP 401 / auth-rejected 403 within one shared timeout budget.
// Zero stub minting, zero writes, enforced HTTPS when using default fetch, bounded response size and timeout.
async function fetchSessionBindings(sessionIds, where = {}, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_RESOLVE_TIMEOUT_MS) {
  if (typeof fetchImpl !== 'function') return null;
  const creds = profileDiscovery.readInstallationCredentials(where);
  if (!creds.length) return null;
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_RESOLVE_TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  const cleanSessionIds = Array.isArray(sessionIds) && sessionIds.length > 0
    ? sessionIds.filter((id) => typeof id === 'string' && UUID.test(id)).slice(0, 200)
    : [];

  for (const cred of creds) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    let base;
    try { base = new URL(cred.exchangeUrl); } catch { continue; }
    if (fetchImpl === globalThis.fetch && base.protocol !== 'https:') continue;
    const bindingsUrl = new URL(base);
    bindingsUrl.pathname = bindingsUrl.pathname.replace(/\/(?:hook|event|mcp)$/, '/agentmail/session-bindings');
    bindingsUrl.search = '';
    if (cleanSessionIds.length) bindingsUrl.searchParams.set('sessionIds', cleanSessionIds.join(','));
    const headers = {
      authorization: 'Bearer ' + cred.token,
      'x-nlc-installation-principal-digest': cred.digest,
      'x-nlc-agentmail-receiver': 'node',
    };
    let response;
    try {
      response = await fetchImpl(bindingsUrl.toString(), {
        method: 'GET',
        signal: AbortSignal.timeout(remaining),
        headers,
      });
    } catch {
      return null;
    }
    if (!response) return null;
    if (response.ok) {
      try {
        const text = await response.text();
        if (Buffer.byteLength(text) > MAX_BINDINGS_BYTES) return null;
        const parsed = JSON.parse(text);
        if (parsed && Array.isArray(parsed.bindings)) {
          profileDiscovery.rememberWorkingCredential(cred);
          return { bindings: parsed.bindings };
        }
        return null;
      } catch {
        return null;
      }
    }
    if (response.status === 401) {
      try { await response.text?.(); } catch { /* drain */ }
      profileDiscovery.forgetWorkingCredential(cred);
      continue;
    }
    if (response.status === 403 || response.status === 404) {
      let errText = '';
      try { errText = (await response.text?.()) || ''; } catch { /* drain */ }
      if (response.status === 403 && profileDiscovery.isAuthRejection(403, errText)) {
        profileDiscovery.forgetWorkingCredential(cred);
        continue;
      }
      const remRoster = deadline - Date.now();
      if (remRoster <= 0) return null;
      const rosterUrl = new URL(base);
      rosterUrl.pathname = rosterUrl.pathname.replace(/\/(?:hook|event|mcp)$/, '/agentmail/roster');
      rosterUrl.search = '';
      let rosterResp;
      try {
        rosterResp = await fetchImpl(rosterUrl.toString(), {
          method: 'POST',
          signal: AbortSignal.timeout(remRoster),
          headers: { ...headers, 'content-type': 'application/json' },
          body: '{}',
        });
      } catch {
        return null;
      }
      if (!rosterResp) return null;
      if (rosterResp.ok) {
        try {
          const rosterText = await rosterResp.text();
          if (Buffer.byteLength(rosterText) > MAX_BINDINGS_BYTES) return null;
          const roster = JSON.parse(rosterText);
          if (roster && Array.isArray(roster.recipients)) {
            profileDiscovery.rememberWorkingCredential(cred);
            return { recipients: roster.recipients };
          }
          return null;
        } catch {
          return null;
        }
      }
      if (rosterResp.status === 401 || rosterResp.status === 403) {
        try { await rosterResp.text?.(); } catch { /* drain */ }
        profileDiscovery.forgetWorkingCredential(cred);
        continue;
      }
      try { await rosterResp.text?.(); } catch { /* drain */ }
      return null;
    }
    try { await response.text?.(); } catch { /* drain */ }
    return null;
  }
  return null;
}

// The conversation record of a session: <config>/projects/<folder with every non-letter/digit as "-">/<sessionId>.jsonl. The Node signs for a post when its
// delivery marker is written there, so an agent that reads its mail through the conversation is counted as delivered, with or without a wake.
function transcriptOf(record, where = {}) {
  const dirs = record._sessionsDir
    ? [path.dirname(record._sessionsDir), ...configDirsOf(where).filter((d) => d !== path.dirname(record._sessionsDir))]
    : configDirsOf(where);
  for (const baseDir of dirs) {
    const projects = path.join(baseDir, 'projects');
    const direct = typeof record.cwd === 'string' && record.cwd ? path.join(projects, record.cwd.replace(/[^a-zA-Z0-9]/g, '-'), record.sessionId + '.jsonl') : null;
    try { if (direct && fs.statSync(direct).isFile()) return direct; } catch { /* not there */ }
    try {
      for (const folder of fs.readdirSync(projects)) {
        const file = path.join(projects, folder, record.sessionId + '.jsonl');
        try { if (fs.statSync(file).isFile()) return file; } catch { /* next */ }
      }
    } catch { /* no projects folder */ }
  }
  return null;
}

function sourceIdFromCredentialFile(file) {
  const doc = readJson(file);
  if (!doc || typeof doc !== 'object') return null;
  const raw = typeof doc.sourceId === 'string' ? doc.sourceId.trim() : '';
  if (!raw) return null;
  const agentId = raw.startsWith('connection-') ? raw : 'connection-' + raw;
  return isValidAgentId(agentId) ? agentId : null;
}

function localSourceAgentId(record, where = {}) {
  if (record) {
    const ownDir = configDirForRecord(record, where);
    if (ownDir) {
      const own = sourceIdFromCredentialFile(path.join(ownDir, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'));
      if (own) return own;
    }
  }
  const found = new Set();
  for (const file of credentialFiles(where)) {
    const candidate = sourceIdFromCredentialFile(file);
    if (candidate) found.add(candidate);
  }
  return found.size === 1 ? [...found][0] : null;
}

// The desktop agents this computer can wake from its live sessions alone: one row per permanent agent, the session that agent is linked to now
// (an agent named by two live sessions is ambiguous and offered by neither).
function sessionAgents({ homeDir = os.homedir(), env = process.env, stateRoot, isAlive = alive } = {}) {
  const sessions = liveSessions({ homeDir, env }, { isAlive });
  if (!sessions.length) return [];
  const answers = stateRoot ? readAnswers(stateRoot) : {};
  const localMap = localSessionAgents({ homeDir, env });
  const doorbellMap = stateRoot ? doorbellSessionAgents(stateRoot) : null;
  const byAgent = new Map();
  for (const record of sessions) {
    const agentId = resolvedAgentForSession(record.sessionId, answers, localMap, doorbellMap);
    if (!isValidAgentId(agentId)) continue;
    byAgent.set(agentId, [...(byAgent.get(agentId) || []), record]);
  }
  // When a previously bound session exited and a single fresh live session exists locally without an explicit binding
  // (nor bound to another permanent agent), advertise connection-<thisSourceId> on the Doorbell so mail wakes it cleanly.
  // Fail-closed when 0 or >=2 live sessions exist.
  if (sessions.length === 1) {
    const sole = sessions[0];
    const connAgentId = localSourceAgentId(sole, { homeDir, env });
    if (connAgentId && !byAgent.has(connAgentId)) {
      const existingForSole = resolvedAgentForSession(sole.sessionId, answers, localMap, doorbellMap);
      if (!existingForSole || existingForSole === sole.sessionId) {
        if (existingForSole === sole.sessionId) byAgent.delete(sole.sessionId);
        byAgent.set(connAgentId, [sole]);
      }
    }
  }
  const rows = [];
  for (const [agentId, records] of byAgent) {
    if (records.length !== 1) continue;
    const record = records[0];
    const transcript = typeof record.transcriptPath === 'string' && path.isAbsolute(record.transcriptPath) && record.transcriptPath.endsWith('.jsonl') ? record.transcriptPath : transcriptOf(record, { homeDir, env });
    const fallbackName = doorbellMap && doorbellMap.get(record.sessionId)?.agentId === agentId ? doorbellMap.get(record.sessionId).displayName : null;
    const displayName = (typeof record.name === 'string' && record.name.trim()) ? record.name.trim().slice(0, 200) : fallbackName;
    rows.push({ agentId, sessionId: record.sessionId, ...(Number.isFinite(record.updatedAt) ? { updatedAt: record.updatedAt } : {}), ...(transcript ? { receiptFile: transcript } : {}), ...(displayName ? { displayName } : {}) });
  }
  return rows;
}

// Updates an existing doorbell.json entry in place when a wake resolves a fresher live session for the agent.
function syncDoorbellEntry(stateRoot, agentId, record, where = {}) {
  if (!stateRoot || !isValidAgentId(agentId) || !record || !UUID.test(String(record.sessionId || ''))) return false;
  const file = path.join(stateRoot, 'doorbell.json');
  const state = readJson(file);
  if (!state || !state.agents || typeof state.agents !== 'object' || Array.isArray(state.agents)) return false;
  const entry = state.agents[agentId];
  if (!entry || typeof entry !== 'object') return false;
  const transcript = typeof record.transcriptPath === 'string' && path.isAbsolute(record.transcriptPath) && record.transcriptPath.endsWith('.jsonl')
    ? record.transcriptPath
    : transcriptOf(record, where);
  // A link and its conversation evidence change together. A new chat may not have a transcript yet.
  if (!transcript || path.basename(transcript) !== record.sessionId + '.jsonl') return false;
  try { if (!fs.statSync(transcript).isFile()) return false; } catch { return false; }
  const nextReceipt = transcript;
  if (entry.sessionId === record.sessionId && entry.receiptFile === nextReceipt) return false;
  state.agents[agentId] = {
    ...entry,
    sessionId: record.sessionId,
    ...(nextReceipt ? { receiptFile: nextReceipt } : {}),
    updatedAt: new Date().toISOString(),
  };
  try {
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

// Synchronously/awaitedly resolves a target agentId to its single live Claude Desktop session during an incoming wake:
//   1. Fast local lookup: agent-records.json (linkedSessionId) + cached claude-session-agents.json
//   2. On miss: at most ONE read-only GET /runtime/agentmail/session-bindings (with 403/404 fallback to /roster),
//      bounded by resolveTimeoutMs so short-lived wake scripts finish cleanly before exiting.
async function resolveLiveSession(agentId, where = {}, options = {}) {
  if (!isValidAgentId(agentId)) return { record: null, ambiguous: false, sessions: [] };
  const env = where.env || process.env;
  const homeDir = where.homeDir || os.homedir();
  const stateRoot = where.stateRoot !== undefined ? where.stateRoot : env.NLC_NODE_STATE_ROOT;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const resolveTimeoutMs = Number.isFinite(options.resolveTimeoutMs) && options.resolveTimeoutMs > 0 ? options.resolveTimeoutMs : DEFAULT_RESOLVE_TIMEOUT_MS;
  const fetchBindings = typeof options.fetchBindings === 'function'
    ? options.fetchBindings
    : (ids, loc) => fetchSessionBindings(ids, loc, options.fetchImpl || globalThis.fetch, resolveTimeoutMs);
  const sessions = liveSessions({ homeDir, env }, options);
  if (!sessions.length) return { record: null, ambiguous: false, sessions };

  const answers = stateRoot ? readAnswers(stateRoot) : {};
  const localMap = localSessionAgents({ homeDir, env });
  const doorbellMap = stateRoot ? doorbellSessionAgents(stateRoot) : null;
  const matchAll = (ans) => sessions.filter((record) => resolvedAgentForSession(record.sessionId, ans, localMap, doorbellMap) === agentId);

  let matched = matchAll(answers);
  if (matched.length === 1) {
    if (stateRoot && (!answers[matched[0].sessionId] || answers[matched[0].sessionId].agentId !== agentId)) {
      const next = { ...answers, [matched[0].sessionId]: { agentId, at: now() } };
      try { writeAnswers(stateRoot, next); } catch { /* best-effort */ }
    }
    return { record: matched[0], ambiguous: false, sessions };
  }
  if (matched.length > 1) return { record: null, ambiguous: true, sessions };

  // Not found locally: perform at most 1 strictly read-only session-bindings call for live unbound sessions.
  const candidates = sessions.filter((record) => {
    const current = resolvedAgentForSession(record.sessionId, answers, localMap);
    return !current || current === record.sessionId || options.forceFetch === true;
  });
  if (!candidates.length) return { record: null, ambiguous: false, sessions };

  let fetched = null;
  let timer = null;
  const lookupOnce = Promise.resolve()
    .then(() => fetchBindings(candidates.map((record) => record.sessionId), { homeDir, env }))
    .then((result) => { fetched = result; })
    .catch(() => { fetched = null; });
  const bounded = new Promise((resolve) => {
    timer = setTimeout(resolve, resolveTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  await Promise.race([lookupOnce, bounded]);
  if (timer) clearTimeout(timer);

  let next = answers;
  if (fetched) {
    if (stateRoot) {
      applyBindingUpdates(stateRoot, fetched, { now, homeDir, env, isAlive: options.isAlive });
      next = readAnswers(stateRoot);
    } else {
      const liveIds = new Set(sessions.map((record) => record.sessionId));
      const items = normalizeBindingUpdates(fetched, liveIds);
      next = { ...answers };
      applyNormalizedBindingsToMap(next, items, now());
    }
  }
  matched = matchAll(next);
  if (matched.length === 1) return { record: matched[0], ambiguous: false, sessions };
  if (matched.length > 1) return { record: null, ambiguous: true, sessions };
  if (sessions.length === 1) {
    const sole = sessions[0];
    const connAgentId = localSourceAgentId(sole, { homeDir, env });
    if (connAgentId && connAgentId === agentId) {
      const existingForSole = resolvedAgentForSession(sole.sessionId, next, localMap, doorbellMap);
      if (!existingForSole || existingForSole === sole.sessionId) {
        return { record: sole, ambiguous: false, sessions };
      }
    }
  }
  return { record: null, ambiguous: false, sessions };
}

// Wakes one agent: the live session it is linked to now gets the message.
async function wakeAgent({ agentId, message }, where = {}, options = {}) {
  const env = where.env || process.env;
  const stateRoot = where.stateRoot !== undefined ? where.stateRoot : env.NLC_NODE_STATE_ROOT;
  const resolved = await resolveLiveSession(agentId, where, options);
  if (resolved.ambiguous) throw refuse('More than one live Claude session is linked to this agent; nothing was sent.');
  if (!resolved.record) throw refuse('The agent has no live Claude desktop session.');
  if (stateRoot) syncDoorbellEntry(stateRoot, agentId, resolved.record, where);
  return deliverToSession(resolved.record, message, where, options);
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
  const rows = [];
  const seenKey = new Set();
  for (const dir of sessionsDirsOf(where)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names.sort()) {
      if (!/^\d+\.json$/.test(name)) continue;
      const record = readJson(path.join(dir, name));
      if (!record || !UUID.test(String(record.sessionId || ''))) continue;
      if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || name !== record.pid + '.json' || !isAlive(record.pid)) continue;
      const dedupeKey = record.pid + ':' + record.sessionId;
      if (seenKey.has(dedupeKey)) continue;
      seenKey.add(dedupeKey);
      rows.push({ ...record, _sessionsDir: dir });
    }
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
  const localMap = localSessionAgents({ homeDir, env });
  const doorbellMap = stateRoot ? doorbellSessionAgents(stateRoot) : null;
  const results = [];

  for (const record of sessions) {
    const agentId = resolvedAgentForSession(record.sessionId, answers, localMap, doorbellMap) || record.sessionId;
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
      sessionStatus: typeof record.status === 'string' ? record.status : null,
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

module.exports = { isValidAgentId, isClaudeFamilyRuntime, doorbellSessionAgents, transcriptOf, configDirOf, configDirsOf, configDirForRecord, ensureCrossSessionInboundForConfigDir, ensureCrossSessionInboundForRecord, ensureCrossSessionInboundForActiveConfigs, sessionsDirOf, liveSessions, sessionKey, sessionKeyDiagnostic, deliverToSession, fetchSessionBindings, applyBindingUpdates, unboundSessionIds, sessionWatchDirs, refreshAnswers, sessionAgents, wakeAgent, resolveLiveSession, syncDoorbellEntry, localSessionAgents, agentRecordFiles, readAnswers, writeAnswers, credentialFiles, inspectSessions, _clearInspectCache, _resetWorkingCredentialCache: profileDiscovery._resetWorkingCredentialCache };
