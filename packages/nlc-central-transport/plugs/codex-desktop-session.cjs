'use strict';
// Official Codex Desktop session discovery, event-driven binding sync,
// native codex-app-tools IPC wake, and live session inspection for NLC Node.
// Uses Node built-ins only (zero npm dependencies, zero polling timers), staged beside
// codex-desktop-wake.cjs in <stateRoot>/doorbell/ by codex-plug.cjs.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const CODEX_FAMILY_RUNTIMES = new Set(['codex', 'codex-desktop', 'codex_desktop', 'codex-cli']);
const SAFE_CUSTOM_CODEX_RUNTIME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const CODEX_SEGMENT_RE = /(?:^|[-_])codex(?:$|[-_])/;
const ANSWER_FILE = 'codex-session-agents.json';
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_BINDINGS_BYTES = 256 * 1024;
const DEFAULT_RESOLVE_TIMEOUT_MS = 5000;
const DEFAULT_CONNECT_TIMEOUT_MS = 2000;
const DEFAULT_PIPE_PROBE_TIMEOUT_MS = 4000;
const DEFAULT_PRE_SUBMIT_BUDGET_MS = 15000;
const DEFAULT_SEND_TIMEOUT_MS = 25000;
const STATE_DB_CACHE_MAX = 16;

const stateDbCache = new Map();
let stateDbOpenCount = 0;

function isValidAgentId(value) {
  return typeof value === 'string' && AGENT_ID.test(value) && !value.includes('..') && !value.endsWith('.') && !WINDOWS_RESERVED_NAME.test(value);
}

function isCodexFamilyRuntime(value) {
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  if (!norm) return false;
  if (CODEX_FAMILY_RUNTIMES.has(norm)) return true;
  return SAFE_CUSTOM_CODEX_RUNTIME.test(norm) && CODEX_SEGMENT_RE.test(norm);
}

function codexHomeOf({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.CODEX_HOME || path.join(homeDir, '.codex');
}

function enrollmentDirOf(where = {}) {
  const env = where.env || process.env;
  return env.NLC_AGENTMAIL_ENROLLMENT_DIR || path.join(codexHomeOf(where), 'gateway-runtime', 'agentmail-desktop-ingress');
}

function credentialFiles(where = {}) {
  return [path.join(codexHomeOf(where), 'nlc-central-v2', 'credentials', 'nlc-central-installation.json')];
}

function agentRecordFiles(where = {}) {
  const env = where.env || process.env;
  if (typeof env.NLC_CODEX_AGENT_RECORDS_FILE === 'string' && env.NLC_CODEX_AGENT_RECORDS_FILE) {
    return [env.NLC_CODEX_AGENT_RECORDS_FILE];
  }
  return [path.join(codexHomeOf(where), 'nlc-central-v2', 'credentials', 'agent-records.json')];
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function refuse(message) {
  return Object.assign(new Error(message), { notSubmitted: true });
}

function cleanDisplayName(value) {
  if (typeof value !== 'string') return null;
  const single = value.replace(/[\r\n\t]+/g, ' ').trim();
  return single ? single.slice(0, 200) : null;
}

// Codex Desktop on Windows stores extended-length paths (\\?\C:\... or \\?\UNC\server\share) in state_<N>.sqlite.
function stripExtendedPrefix(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.startsWith('\\\\?\\UNC\\')) return '\\\\' + trimmed.slice(8);
  if (trimmed.startsWith('\\\\?\\')) return trimmed.slice(4);
  return trimmed;
}

function normalizeRolloutPath(file) {
  const value = stripExtendedPrefix(file);
  if (!value) return null;
  return path.isAbsolute(value) && value.endsWith('.jsonl') ? value : null;
}

// Verifies the rollout's own session_meta header matches thread id.
function verifiedRollout(file, id) {
  const normalized = normalizeRolloutPath(file);
  if (!normalized || !UUID.test(String(id || ''))) return null;
  let fd;
  try {
    const st = fs.statSync(normalized);
    if (!st.isFile()) return null;
    fd = fs.openSync(normalized, 'r');
    const block = Buffer.alloc(16384);
    let line = '';
    while (line.length < 1024 * 1024) {
      const count = fs.readSync(fd, block, 0, block.length, null);
      if (!count) break;
      const end = block.subarray(0, count).indexOf(10);
      line += block.toString('utf8', 0, end < 0 ? count : end);
      if (end >= 0) break;
    }
    const header = JSON.parse(line);
    const payloadId = header?.payload?.id || header?.payload?.session_id;
    return header?.type === 'session_meta' && payloadId === id ? normalized : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

function stateDbFileOf(where = {}) {
  const env = where.env || process.env;
  if (typeof env.NLC_CODEX_STATE_DB === 'string' && env.NLC_CODEX_STATE_DB) {
    return fs.existsSync(env.NLC_CODEX_STATE_DB) ? env.NLC_CODEX_STATE_DB : null;
  }
  const dir = codexHomeOf(where);
  try {
    const candidates = fs.readdirSync(dir)
      .map((name) => {
        const m = /^state_(\d+)\.sqlite$/.exec(name);
        return m ? { file: path.join(dir, name), num: Number(m[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.num - a.num);
    if (candidates.length) return candidates[0].file;
  } catch { /* fall through */ }
  const fallback = path.join(dir, 'state_5.sqlite');
  return fs.existsSync(fallback) ? fallback : null;
}

function disabledIdsOf(where = {}) {
  const disabled = new Set();
  const dir = enrollmentDirOf(where);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return disabled; }
  for (const name of names) {
    if (!name.endsWith('.json') || name.endsWith('.state.json') || name.endsWith('.latency.json')) continue;
    const named = name.slice(0, -5);
    if (!UUID.test(named)) continue;
    const cfg = readJson(path.join(dir, name));
    if (cfg && cfg.enabled === false) {
      disabled.add(named);
      if (typeof cfg.agentId === 'string' && isValidAgentId(cfg.agentId)) disabled.add(cfg.agentId);
      if (typeof cfg.taskId === 'string' && UUID.test(cfg.taskId)) disabled.add(cfg.taskId);
    }
  }
  return disabled;
}

function statSafe(file) {
  try { return fs.statSync(file); } catch { return null; }
}

function isSqliteBusyError(err) {
  if (!err) return false;
  if (err.errcode === 5 || err.errcode === 6) return true;
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(String(err.message || err));
}

function hydrateDesktopThreads(rawRows) {
  const out = [];
  for (const row of rawRows) {
    if (!row || !UUID.test(String(row.id || ''))) continue;
    if (row.thread_source != null && !['user', 'agent_created_thread', 'automation'].includes(String(row.thread_source))) continue;
    const rolloutPath = verifiedRollout(row.rollout_path, row.id);
    if (!rolloutPath) continue;
    let fileMtimeMs = 0;
    try { fileMtimeMs = fs.statSync(rolloutPath).mtimeMs || 0; } catch { /* ignore */ }
    const sqlUpdatedMs = Number.isFinite(Number(row.updated_at_ms)) && Number(row.updated_at_ms) > 0
      ? Number(row.updated_at_ms)
      : (Number.isFinite(Number(row.updated_at)) && Number(row.updated_at) > 0 ? Number(row.updated_at) * 1000 : 0);
    const cleanedCwd = stripExtendedPrefix(row.cwd);
    out.push({
      sessionId: row.id,
      rolloutPath,
      updatedAtMs: Math.max(sqlUpdatedMs, fileMtimeMs),
      displayName: cleanDisplayName(row.name) || cleanDisplayName(row.title) || null,
      cwd: cleanedCwd || null,
    });
  }
  return out;
}

// Active Codex Desktop threads (archived=0, source='vscode') with header-verified rollout files on disk.
// Stat-gated on (dbPath, db.mtimeMs, db.size, db.ino, wal.mtimeMs, wal.size) and re-statted after db.close()
// so read-only WAL metadata touches never re-trigger fs.watch debounce loops when Codex Desktop is closed.
function liveDesktopThreads(where = {}) {
  const dbPath = stateDbFileOf(where);
  if (!dbPath) return [];
  const dbStat = statSafe(dbPath);
  if (!dbStat || !dbStat.isFile()) {
    stateDbCache.delete(dbPath);
    return [];
  }
  const walStat = statSafe(dbPath + '-wal');
  const dbMtimeMs = Number.isFinite(dbStat.mtimeMs) ? dbStat.mtimeMs : 0;
  const dbSize = Number.isFinite(dbStat.size) ? dbStat.size : 0;
  const dbIno = typeof dbStat.ino === 'number' ? dbStat.ino : 0;
  const walMtimeMs = walStat && Number.isFinite(walStat.mtimeMs) ? walStat.mtimeMs : 0;
  const walSize = walStat && Number.isFinite(walStat.size) ? walStat.size : 0;

  const cached = stateDbCache.get(dbPath);
  if (
    cached &&
    cached.dbMtimeMs === dbMtimeMs &&
    cached.dbSize === dbSize &&
    cached.dbIno === dbIno &&
    cached.walMtimeMs === walMtimeMs &&
    cached.walSize === walSize
  ) {
    return hydrateDesktopThreads(cached.rawRows);
  }

  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { return []; }
  const env = where.env || process.env;
  const busyTimeoutMs = Number.isFinite(Number(env.NLC_CODEX_SQLITE_TIMEOUT_MS)) && Number(env.NLC_CODEX_SQLITE_TIMEOUT_MS) >= 0
    ? Number(env.NLC_CODEX_SQLITE_TIMEOUT_MS)
    : 1000;
  let db;
  let rawRows = [];
  try {
    stateDbOpenCount++;
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: busyTimeoutMs });
    const cols = new Set(db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name));
    if (cols.has('id') && cols.has('rollout_path') && cols.has('source') && cols.has('archived')) {
      const selectCols = [
        'id',
        'rollout_path',
        cols.has('updated_at') ? 'updated_at' : '0 AS updated_at',
        cols.has('updated_at_ms') ? 'updated_at_ms' : 'NULL AS updated_at_ms',
        cols.has('name') ? 'name' : 'NULL AS name',
        cols.has('title') ? 'title' : 'NULL AS title',
        cols.has('cwd') ? 'cwd' : 'NULL AS cwd',
        cols.has('thread_source') ? 'thread_source' : 'NULL AS thread_source',
      ];
      const orderCol = cols.has('updated_at_ms') ? 'COALESCE(updated_at_ms, updated_at * 1000) DESC' : (cols.has('updated_at') ? 'updated_at DESC' : 'id ASC');
      rawRows = db.prepare(`SELECT ${selectCols.join(', ')} FROM threads WHERE archived = 0 AND source = 'vscode' ORDER BY ${orderCol}`).all();
    }
  } catch (err) {
    if (isSqliteBusyError(err)) {
      if (cached) return hydrateDesktopThreads(cached.rawRows);
      throw Object.assign(new Error('Codex Desktop state database is temporarily locked (SQLITE_BUSY).'), { transientBusy: true, cause: err });
    }
    return [];
  } finally {
    if (db) try { db.close(); } catch { /* closed */ }
  }

  // Re-stat after closing read-only handle so WAL cleanup/close metadata changes never trigger a second open.
  const postDbStat = statSafe(dbPath) || dbStat;
  const postWalStat = statSafe(dbPath + '-wal');
  const next = {
    dbMtimeMs: Number.isFinite(postDbStat.mtimeMs) ? postDbStat.mtimeMs : dbMtimeMs,
    dbSize: Number.isFinite(postDbStat.size) ? postDbStat.size : dbSize,
    dbIno: typeof postDbStat.ino === 'number' ? postDbStat.ino : dbIno,
    walMtimeMs: postWalStat && Number.isFinite(postWalStat.mtimeMs) ? postWalStat.mtimeMs : 0,
    walSize: postWalStat && Number.isFinite(postWalStat.size) ? postWalStat.size : 0,
    rawRows,
  };
  if (!stateDbCache.has(dbPath) && stateDbCache.size >= STATE_DB_CACHE_MAX) {
    stateDbCache.delete(stateDbCache.keys().next().value);
  }
  stateDbCache.set(dbPath, next);
  return hydrateDesktopThreads(rawRows);
}

function _getStateDbOpenCount() {
  return stateDbOpenCount;
}

function _resetStateDbCache() {
  stateDbCache.clear();
  stateDbOpenCount = 0;
}

// Fast authoritative local signal written by continue_agent (<codex>/nlc-central-v2/credentials/agent-records.json).
function localSessionAgents(where = {}) {
  const bySession = new Map();
  for (const file of agentRecordFiles(where)) {
    const doc = readJson(file);
    if (!doc || !doc.agents || typeof doc.agents !== 'object' || Array.isArray(doc.agents)) continue;
    for (const [key, entry] of Object.entries(doc.agents)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.runtime && !isCodexFamilyRuntime(entry.runtime)) continue;
      const agentId = isValidAgentId(entry.id) ? entry.id : (isValidAgentId(key) ? key : null);
      const linkedSessionId = typeof entry.linkedSessionId === 'string' && UUID.test(entry.linkedSessionId) ? entry.linkedSessionId : null;
      if (!agentId || !linkedSessionId || agentId === linkedSessionId) continue;
      const parsedTs = typeof entry.updatedAt === 'string' ? Date.parse(entry.updatedAt) : (Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0);
      const updatedAtMs = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : 0;
      const displayName = cleanDisplayName(entry.name);
      const prev = bySession.get(linkedSessionId);
      if (!prev) {
        bySession.set(linkedSessionId, { agentId, updatedAtMs, displayName, ambiguous: false });
      } else if (prev.agentId === agentId) {
        if (updatedAtMs > prev.updatedAtMs) prev.updatedAtMs = updatedAtMs;
        if (!prev.displayName && displayName) prev.displayName = displayName;
      } else if (updatedAtMs > prev.updatedAtMs) {
        bySession.set(linkedSessionId, { agentId, updatedAtMs, displayName, ambiguous: false });
      } else if (updatedAtMs === prev.updatedAtMs) {
        prev.ambiguous = true;
      }
    }
  }
  const out = new Map();
  for (const [sid, info] of bySession) {
    if (!info.ambiguous) out.set(sid, { agentId: info.agentId, updatedAtMs: info.updatedAtMs, ...(info.displayName ? { displayName: info.displayName } : {}) });
  }
  return out;
}

function answersFile(stateRoot) {
  return path.join(stateRoot, 'doorbell', ANSWER_FILE);
}

function readAnswers(stateRoot) {
  if (!stateRoot) return {};
  const value = readJson(answersFile(stateRoot));
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function writeAnswers(stateRoot, value) {
  const file = answersFile(stateRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function resolvedBindingForThread(sessionId, answers, localMap) {
  const cached = answers && answers[sessionId];
  const cachedId = cached && isValidAgentId(cached.agentId) ? cached.agentId : null;
  const cachedName = cleanDisplayName(cached && cached.agentName);
  const cachedBoundAtMs = cached && Number.isFinite(cached.boundAtMs) && cached.boundAtMs > 0 ? cached.boundAtMs : 0;
  const cachedCompareMs = cachedBoundAtMs || (cached && Number.isFinite(cached.at) && cached.at > 0 ? cached.at : 0);
  const local = localMap && localMap.get(sessionId);
  if (local && isValidAgentId(local.agentId)) {
    if (!cachedId || cachedId === sessionId) {
      return { agentId: local.agentId, displayName: local.displayName || cachedName || null, explicit: true, localAuthoritative: true, boundAtMs: local.updatedAtMs || 0 };
    }
    if (cachedId === local.agentId) {
      return { agentId: local.agentId, displayName: local.displayName || cachedName || null, explicit: true, localAuthoritative: true, boundAtMs: Math.max(local.updatedAtMs || 0, cachedBoundAtMs) };
    }
    if (local.updatedAtMs > 0 && (!cachedCompareMs || local.updatedAtMs >= cachedCompareMs)) {
      return { agentId: local.agentId, displayName: local.displayName || null, explicit: true, localAuthoritative: true, boundAtMs: local.updatedAtMs };
    }
  }
  if (cachedId && cachedId !== sessionId) {
    return { agentId: cachedId, displayName: cachedName || (local && local.agentId === cachedId ? local.displayName : null) || null, explicit: true, localAuthoritative: false, boundAtMs: cachedBoundAtMs };
  }
  return { agentId: sessionId, displayName: null, explicit: false, localAuthoritative: false, boundAtMs: 0 };
}

// Pure local sync: copies authoritative local continue_agent records (agent-records.json) into codex-session-agents.json
// and prunes dead sessions older than 24h. Performs 0 network calls, 0 timers, and 0 disk writes when unchanged.
function refreshAnswers({ homeDir = os.homedir(), env = process.env, stateRoot, now = Date.now } = {}) {
  if (!stateRoot) return false;
  const threads = liveDesktopThreads({ homeDir, env });
  const known = readAnswers(stateRoot);
  const localMap = localSessionAgents({ homeDir, env });
  const nowMs = now();
  let changed = false;
  for (const thread of threads) {
    const local = localMap.get(thread.sessionId);
    const prev = known[thread.sessionId];
    const prevId = prev && isValidAgentId(prev.agentId) ? prev.agentId : null;
    const prevCompareMs = prev
      ? ((Number.isFinite(prev.boundAtMs) && prev.boundAtMs > 0) ? prev.boundAtMs : (Number.isFinite(prev.at) ? prev.at : 0))
      : 0;
    if (local) {
      const localSupersedes = !prevId || prevId === thread.sessionId || (prevId !== local.agentId && local.updatedAtMs > 0 && (!prevCompareMs || local.updatedAtMs >= prevCompareMs));
      const localMatches = prevId === local.agentId;
      if (localSupersedes || localMatches) {
        // Evict stale prior threads cached for the same agentId when continue_agent moved the agent to this thread.
        for (const [priorSid, priorEntry] of Object.entries(known)) {
          if (priorSid !== thread.sessionId && priorEntry && priorEntry.agentId === local.agentId) {
            const priorLocal = localMap.get(priorSid);
            if (!priorLocal || priorLocal.agentId !== local.agentId || (local.updatedAtMs || 0) > (priorLocal.updatedAtMs || 0)) {
              delete known[priorSid];
              changed = true;
            }
          }
        }
      }
      if (localSupersedes || (localMatches && ((local.displayName && prev.agentName !== local.displayName) || (local.updatedAtMs > 0 && prev.boundAtMs !== local.updatedAtMs)))) {
        known[thread.sessionId] = {
          agentId: local.agentId,
          ...(local.displayName ? { agentName: local.displayName } : (prev && prev.agentName && prev.agentId === local.agentId ? { agentName: prev.agentName } : {})),
          boundAtMs: local.updatedAtMs || 0,
          at: nowMs,
        };
        changed = true;
      }
    }
  }
  const liveIds = new Set(threads.map((t) => t.sessionId));
  for (const id of Object.keys(known)) {
    if (!liveIds.has(id) && nowMs - ((known[id] && known[id].at) || 0) > 24 * 3600 * 1000) {
      delete known[id];
      changed = true;
    }
  }
  if (changed) {
    try { writeAnswers(stateRoot, known); } catch { /* best-effort */ }
  }
  return changed;
}

function normalizeBindingUpdates(updates, liveIds) {
  const items = [];
  if (!updates || typeof updates !== 'object') return items;
  if (Array.isArray(updates.recipients)) {
    for (const row of updates.recipients) {
      if (!row || typeof row !== 'object' || row.retired === true) continue;
      if (row.runtime && !isCodexFamilyRuntime(row.runtime)) continue;
      const agentId = isValidAgentId(row.id) ? row.id : null;
      if (!agentId) continue;
      const agentName = cleanDisplayName(row.name || row.displayName);
      const explicitSid = typeof row.linkedSessionId === 'string' && UUID.test(row.linkedSessionId)
        ? row.linkedSessionId
        : (typeof row.sessionId === 'string' && UUID.test(row.sessionId) ? row.sessionId : null);
      if (explicitSid && explicitSid !== agentId && (!liveIds || liveIds.has(explicitSid))) {
        items.push({ sessionId: explicitSid, agentId, agentName, unbound: false, at: null });
        continue;
      }
      const handles = new Set();
      if (Array.isArray(row.localHandles)) {
        for (const h of row.localHandles) if (typeof h === 'string' && UUID.test(h) && h !== agentId) handles.add(h);
      }
      if (typeof row.agentHandle === 'string' && UUID.test(row.agentHandle) && row.agentHandle !== agentId) {
        handles.add(row.agentHandle);
      }
      for (const sid of handles) {
        if (!liveIds || liveIds.has(sid)) items.push({ sessionId: sid, agentId, agentName, unbound: false, at: null });
      }
    }
    return items;
  }
  const list = Array.isArray(updates) ? updates : (Array.isArray(updates.bindings) ? updates.bindings : [updates]);
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const sessionId = typeof raw.sessionId === 'string' && UUID.test(raw.sessionId) ? raw.sessionId : null;
    if (!sessionId) continue;
    if (liveIds && !liveIds.has(sessionId)) continue;
    const isUnbind = raw.agentId === null || raw.unbound === true || raw.action === 'unbind' || raw.action === 'removed';
    if (isUnbind) {
      items.push({ sessionId, agentId: null, agentName: null, unbound: true, at: null });
      continue;
    }
    const agentId = isValidAgentId(raw.agentId) ? raw.agentId : null;
    if (!agentId || agentId === sessionId) continue;
    const parsedAt = typeof raw.at === 'string' ? Date.parse(raw.at) : (Number.isFinite(raw.at) ? raw.at : NaN);
    items.push({
      sessionId,
      agentId,
      agentName: cleanDisplayName(raw.agentName || raw.name),
      unbound: false,
      at: Number.isFinite(parsedAt) && parsedAt > 0 ? parsedAt : null,
    });
  }
  return items;
}

function applyNormalizedBindingsToMap(known, items, nowMs) {
  let changed = false;
  const updatedAgentIds = new Set();
  const batchSessionsByAgent = new Map();
  for (const item of items) {
    if (!item.unbound && item.agentId) {
      let set = batchSessionsByAgent.get(item.agentId);
      if (!set) { set = new Set(); batchSessionsByAgent.set(item.agentId, set); }
      set.add(item.sessionId);
    }
  }
  for (const item of items) {
    if (item.unbound) {
      if (Object.prototype.hasOwnProperty.call(known, item.sessionId)) {
        const oldAgent = known[item.sessionId] && known[item.sessionId].agentId;
        if (isValidAgentId(oldAgent)) updatedAgentIds.add(oldAgent);
        delete known[item.sessionId];
        changed = true;
      }
      continue;
    }
    const batchSessions = batchSessionsByAgent.get(item.agentId) || new Set();
    for (const [priorSid, priorEntry] of Object.entries(known)) {
      if (priorSid !== item.sessionId && priorEntry && priorEntry.agentId === item.agentId && !batchSessions.has(priorSid)) {
        delete known[priorSid];
        changed = true;
      }
    }
    const prev = known[item.sessionId];
    const nextBoundAtMs = item.at || (prev && prev.agentId === item.agentId && Number.isFinite(prev.boundAtMs) ? prev.boundAtMs : 0);
    if (!prev || prev.agentId !== item.agentId || (item.agentName && prev.agentName !== item.agentName) || (item.at && prev.boundAtMs !== nextBoundAtMs)) {
      known[item.sessionId] = {
        agentId: item.agentId,
        ...(item.agentName ? { agentName: item.agentName } : (prev && prev.agentName && prev.agentId === item.agentId ? { agentName: prev.agentName } : {})),
        boundAtMs: nextBoundAtMs,
        at: nowMs,
      };
      changed = true;
      updatedAgentIds.add(item.agentId);
    }
  }
  return { changed, updatedAgentIds };
}

function applyBindingUpdates(stateRoot, updates, { now = Date.now, homeDir = os.homedir(), env = process.env } = {}) {
  if (!stateRoot || !updates) return { changed: false, updatedAgentIds: [] };
  let threads;
  try { threads = liveDesktopThreads({ homeDir, env }); } catch { return { changed: false, updatedAgentIds: [] }; }
  const liveIds = new Set(threads.map((t) => t.sessionId));
  const items = normalizeBindingUpdates(updates, liveIds);
  if (!items.length) return { changed: false, updatedAgentIds: [] };
  const known = readAnswers(stateRoot);
  const nowMs = now();
  const { changed, updatedAgentIds } = applyNormalizedBindingsToMap(known, items, nowMs);
  if (changed) {
    try { writeAnswers(stateRoot, known); } catch { /* best-effort */ }
  }
  return { changed, updatedAgentIds: [...updatedAgentIds] };
}

function unboundSessionIds({ homeDir = os.homedir(), env = process.env, stateRoot } = {}) {
  let threads;
  try { threads = liveDesktopThreads({ homeDir, env }); } catch { return []; }
  if (!threads.length) return [];
  const disabled = disabledIdsOf({ homeDir, env });
  const answers = stateRoot ? readAnswers(stateRoot) : {};
  const localMap = localSessionAgents({ homeDir, env });
  const out = [];
  for (const thread of threads) {
    if (disabled.has(thread.sessionId)) continue;
    const binding = resolvedBindingForThread(thread.sessionId, answers, localMap);
    if (!binding.explicit) out.push(thread.sessionId);
  }
  return out;
}

function sessionWatchDirs({ homeDir = os.homedir(), env = process.env } = {}) {
  const codexHome = codexHomeOf({ homeDir, env });
  return [codexHome, path.join(codexHome, 'nlc-central-v2', 'credentials')];
}

// Shared deterministic precedence rule for both sessionAgents() and resolveLiveThread():
// 1) explicit binding beats self-UUID fallback
// 2) authoritative local agent-records.json linkedSessionId beats stale cached thread
// 3) newer real binding timestamp (never wall-clock cache time)
// 4) newer true thread activity (state DB / rollout mtime)
function compareThreadCandidates(a, b) {
  return ((b.explicit ? 1 : 0) - (a.explicit ? 1 : 0))
    || ((b.localAuthoritative ? 1 : 0) - (a.localAuthoritative ? 1 : 0))
    || ((b.boundAtMs || 0) - (a.boundAtMs || 0))
    || ((b.updatedAt || 0) - (a.updatedAt || 0));
}

function pickUniqueCandidate(candidates) {
  if (!candidates.length) return { winner: null, ambiguous: false };
  if (candidates.length === 1) return { winner: candidates[0], ambiguous: false };
  const sorted = [...candidates].sort(compareThreadCandidates);
  if (compareThreadCandidates(sorted[0], sorted[1]) < 0) {
    return { winner: sorted[0], ambiguous: false };
  }
  return { winner: null, ambiguous: true };
}

// Lists Codex Desktop agents discoverable on this machine (one row per agentId).
// Emits updatedAt strictly from true thread activity (state DB / rollout mtime) — never wall-clock cache write time —
// so cross-runtime precedence compares real activity across Codex Desktop, Antigravity, Claude, and Kimi.
function sessionAgents({ homeDir = os.homedir(), env = process.env, stateRoot } = {}) {
  const threads = liveDesktopThreads({ homeDir, env });
  if (!threads.length) return [];
  const disabled = disabledIdsOf({ homeDir, env });
  const answers = stateRoot ? readAnswers(stateRoot) : {};
  const localMap = localSessionAgents({ homeDir, env });
  const byAgent = new Map();
  for (const thread of threads) {
    if (disabled.has(thread.sessionId)) continue;
    const binding = resolvedBindingForThread(thread.sessionId, answers, localMap);
    if (!isValidAgentId(binding.agentId) || disabled.has(binding.agentId)) continue;
    const candidate = {
      agentId: binding.agentId,
      sessionId: thread.sessionId,
      receiptFile: thread.rolloutPath,
      updatedAt: thread.updatedAtMs || 0,
      displayName: binding.displayName || thread.displayName || null,
      explicit: binding.explicit,
      localAuthoritative: !!binding.localAuthoritative,
      boundAtMs: binding.boundAtMs || 0,
    };
    const list = byAgent.get(binding.agentId) || [];
    list.push(candidate);
    byAgent.set(binding.agentId, list);
  }
  const rows = [];
  for (const [agentId, candidates] of byAgent) {
    const { winner } = pickUniqueCandidate(candidates);
    if (!winner) continue;
    rows.push({
      agentId,
      sessionId: winner.sessionId,
      receiptFile: winner.receiptFile,
      ...(winner.updatedAt > 0 ? { updatedAt: winner.updatedAt } : {}),
      ...(winner.displayName ? { displayName: winner.displayName } : {}),
    });
  }
  return rows.sort((a, b) => a.agentId.localeCompare(b.agentId));
}

function readInstallationCredential(where = {}) {
  for (const file of credentialFiles(where)) {
    const cred = readJson(file);
    if (!cred || typeof cred !== 'object') continue;
    const exchangeUrl = cred.runtimeExchangeUrl || cred.NLC_CENTRAL_RUNTIME_EXCHANGE_URL;
    const token = cred.installationToken || cred.runtimeInstallationToken || cred.NLC_CENTRAL_INSTALLATION_TOKEN;
    const digest = cred.localPrincipalDigest || cred.NLC_CENTRAL_INSTALLATION_PRINCIPAL_DIGEST;
    if (typeof exchangeUrl === 'string' && exchangeUrl && typeof token === 'string' && token && typeof digest === 'string' && digest) {
      return { exchangeUrl, token, digest };
    }
  }
  return null;
}

// Strictly read-only one-shot hydration on wake miss (same zero-polling contract as claude-desktop-session.cjs).
async function fetchSessionBindings(sessionIds, where = {}, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_RESOLVE_TIMEOUT_MS) {
  if (typeof fetchImpl !== 'function') return null;
  try {
    const cred = readInstallationCredential(where);
    if (!cred) return null;
    const base = new URL(cred.exchangeUrl);
    if (fetchImpl === globalThis.fetch && base.protocol !== 'https:') return null;
    const bindingsUrl = new URL(base);
    bindingsUrl.pathname = bindingsUrl.pathname.replace(/\/(?:hook|event|mcp)$/, '/agentmail/session-bindings');
    bindingsUrl.search = '';
    if (Array.isArray(sessionIds) && sessionIds.length > 0) {
      const clean = sessionIds.filter((id) => typeof id === 'string' && UUID.test(id)).slice(0, 200);
      if (clean.length) bindingsUrl.searchParams.set('sessionIds', clean.join(','));
    }
    const headers = {
      authorization: 'Bearer ' + cred.token,
      'x-nlc-installation-principal-digest': cred.digest,
      'x-nlc-agentmail-receiver': 'node',
    };
    const response = await fetchImpl(bindingsUrl.toString(), {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      headers,
    });
    if (response && response.ok) {
      const text = await response.text();
      if (Buffer.byteLength(text) > MAX_BINDINGS_BYTES) return null;
      const parsed = JSON.parse(text);
      return parsed && Array.isArray(parsed.bindings) ? { bindings: parsed.bindings } : null;
    }
    if (response && (response.status === 403 || response.status === 404)) {
      try { await response.text(); } catch { /* drain */ }
      const rosterUrl = new URL(base);
      rosterUrl.pathname = rosterUrl.pathname.replace(/\/(?:hook|event|mcp)$/, '/agentmail/roster');
      rosterUrl.search = '';
      const rosterResp = await fetchImpl(rosterUrl.toString(), {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { ...headers, 'content-type': 'application/json' },
        body: '{}',
      });
      if (!rosterResp || !rosterResp.ok) return null;
      const rosterText = await rosterResp.text();
      if (Buffer.byteLength(rosterText) > MAX_BINDINGS_BYTES) return null;
      const roster = JSON.parse(rosterText);
      return roster && Array.isArray(roster.recipients) ? { recipients: roster.recipients } : null;
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveLiveThread(agentId, where = {}, options = {}) {
  if (!isValidAgentId(agentId)) return { thread: null, ambiguous: false };
  const env = where.env || process.env;
  const homeDir = where.homeDir || os.homedir();
  const stateRoot = where.stateRoot !== undefined ? where.stateRoot : env.NLC_NODE_STATE_ROOT;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const resolveTimeoutMs = Number.isFinite(options.resolveTimeoutMs) && options.resolveTimeoutMs > 0 ? options.resolveTimeoutMs : DEFAULT_RESOLVE_TIMEOUT_MS;
  const fetchBindings = typeof options.fetchBindings === 'function'
    ? options.fetchBindings
    : (ids, loc) => fetchSessionBindings(ids, loc, options.fetchImpl || globalThis.fetch, resolveTimeoutMs);

  let threads;
  try { threads = liveDesktopThreads({ homeDir, env }); } catch { return { thread: null, ambiguous: false }; }
  if (!threads.length) return { thread: null, ambiguous: false };
  const disabled = disabledIdsOf({ homeDir, env });
  if (disabled.has(agentId)) return { thread: null, ambiguous: false };

  const answers = stateRoot ? readAnswers(stateRoot) : {};
  const localMap = localSessionAgents({ homeDir, env });
  const candidatesFor = (ans) => {
    const out = [];
    for (const t of threads) {
      if (disabled.has(t.sessionId)) continue;
      const b = resolvedBindingForThread(t.sessionId, ans, localMap);
      if (b.agentId !== agentId && t.sessionId !== agentId) continue;
      out.push({
        thread: t,
        explicit: !!(b.explicit && b.agentId === agentId),
        localAuthoritative: !!(b.localAuthoritative && b.agentId === agentId),
        boundAtMs: b.agentId === agentId ? (b.boundAtMs || 0) : 0,
        updatedAt: t.updatedAtMs || 0,
      });
    }
    return out;
  };

  let picked = pickUniqueCandidate(candidatesFor(answers));
  if (picked.winner) return { thread: picked.winner.thread, ambiguous: false };
  if (picked.ambiguous) return { thread: null, ambiguous: true };

  // Miss: perform at most 1 strictly read-only session-bindings call for unbound threads.
  const unbound = threads.filter((t) => !disabled.has(t.sessionId) && !resolvedBindingForThread(t.sessionId, answers, localMap).explicit);
  if (!unbound.length) return { thread: null, ambiguous: false };

  let fetched = null;
  let timer = null;
  const lookupOnce = Promise.resolve()
    .then(() => fetchBindings(unbound.map((t) => t.sessionId), { homeDir, env }))
    .then((res) => { fetched = res; })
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
      applyBindingUpdates(stateRoot, fetched, { now, homeDir, env });
      next = readAnswers(stateRoot);
    } else {
      const liveIds = new Set(threads.map((t) => t.sessionId));
      const items = normalizeBindingUpdates(fetched, liveIds);
      next = { ...answers };
      applyNormalizedBindingsToMap(next, items, now());
    }
  }
  picked = pickUniqueCandidate(candidatesFor(next));
  if (picked.winner) return { thread: picked.winner.thread, ambiguous: false };
  return { thread: null, ambiguous: picked.ambiguous };
}

// ---- Native Codex Desktop app-tools IPC (4-byte LE length-prefixed JSON-RPC 2.0) ----

function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  if (payload.length > MAX_FRAME_BYTES) throw refuse('Codex Desktop wake packet exceeds frame limit.');
  const frame = Buffer.alloc(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

function discoverAppToolsPipes({ homeDir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  if (typeof env.NLC_CODEX_APP_TOOLS_PIPE === 'string' && env.NLC_CODEX_APP_TOOLS_PIPE.trim()) {
    return [env.NLC_CODEX_APP_TOOLS_PIPE.trim()];
  }
  if (platform === 'win32') {
    try {
      return fs.readdirSync('\\\\.\\pipe\\')
        .filter((name) => /^codex-app-tools-[0-9a-f-]{36}$/i.test(name))
        .sort()
        .map((name) => '\\\\.\\pipe\\' + name);
    } catch {
      return [];
    }
  }
  const dirs = [...new Set([
    typeof env.CODEX_APP_TOOLS_SOCKET_DIR === 'string' ? env.CODEX_APP_TOOLS_SOCKET_DIR : '',
    os.tmpdir(),
    '/tmp',
    path.join(codexHomeOf({ homeDir, env }), 'app-server-daemon'),
  ].filter(Boolean))];
  const found = [];
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names.sort()) {
      if (/^codex-app-tools-[0-9a-f-]{36}(?:\.sock)?$/i.test(name)) {
        found.push(path.join(dir, name));
      }
    }
  }
  return [...new Set(found)];
}

function unpackToolResult(value, depth = 0) {
  if (depth > 6 || value == null) return value;
  if (typeof value === 'string') {
    try { return unpackToolResult(JSON.parse(value), depth + 1); } catch { return value; }
  }
  if (value.isError === true || value.error) {
    const msg = typeof value.error === 'string' ? value.error : (value.error?.message || 'Codex Desktop app tool rejected the request');
    throw new Error(msg);
  }
  if (value.structuredContent !== undefined) return unpackToolResult(value.structuredContent, depth + 1);
  if (Array.isArray(value.contentItems)) {
    const first = value.contentItems.find((item) => item && typeof item.text === 'string');
    if (first) return unpackToolResult(first.text, depth + 1);
  }
  if (Array.isArray(value.content)) {
    const first = value.content.find((item) => item && item.type === 'text' && typeof item.text === 'string');
    if (first) return unpackToolResult(first.text, depth + 1);
  }
  return value;
}

function openPipeClient(pipePath, { connect = net.createConnection, token = undefined, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let nextId = 1;
    let pendingData = Buffer.alloc(4);
    let pendingDataLength = 0;
    let readingHeader = true;
    const pending = new Map();
    const socket = connect(pipePath);

    const failAll = (err) => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      pending.clear();
    };

    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* closed */ }
      reject(Object.assign(new Error('Codex app-tools pipe timed out before connecting.'), { code: 'ETIMEDOUT', notSubmitted: true }));
    }, connectTimeoutMs);
    if (typeof connectTimer.unref === 'function') connectTimer.unref();

    const onActiveError = (err) => {
      failAll(Object.assign(new Error('Codex app-tools pipe error' + (err?.code ? ' (' + err.code + ')' : '') + '.'), { code: err?.code }));
    };

    const onConnectError = (err) => {
      clearTimeout(connectTimer);
      if (!settled) {
        settled = true;
        try { socket.destroy(); } catch { /* closed */ }
        reject(Object.assign(new Error('Codex app-tools pipe unavailable' + (err?.code ? ' (' + err.code + ')' : '') + '.'), { code: err?.code, notSubmitted: true }));
      }
    };

    socket.on('error', onConnectError);

    socket.once('connect', () => {
      clearTimeout(connectTimer);
      socket.removeListener('error', onConnectError);
      socket.on('error', onActiveError);
      if (settled) { try { socket.destroy(); } catch { /* closed */ } return; }
      settled = true;
      socket.on('close', () => failAll(new Error('Codex app-tools pipe closed.')));
      socket.on('data', (chunk) => {
        let offset = 0;
        while (offset < chunk.length) {
          const copied = chunk.copy(pendingData, pendingDataLength, offset);
          pendingDataLength += copied;
          offset += copied;
          if (pendingDataLength < pendingData.length) return;
          pendingDataLength = 0;
          if (readingHeader) {
            const frameLength = pendingData.readUInt32LE(0);
            if (frameLength > MAX_FRAME_BYTES) {
              socket.destroy(new Error('Codex app-tools response exceeded frame limit.'));
              return;
            }
            pendingData = Buffer.allocUnsafe(frameLength);
            readingHeader = false;
            if (frameLength > 0) continue;
          }
          const payload = pendingData;
          pendingData = Buffer.alloc(4);
          readingHeader = true;
          let response;
          try { response = JSON.parse(payload.toString('utf8')); } catch {
            socket.destroy(new Error('Codex app-tools returned invalid JSON.'));
            return;
          }
          const entry = pending.get(Number(response.id));
          if (!entry) continue;
          pending.delete(Number(response.id));
          clearTimeout(entry.timer);
          if (response.error) {
            entry.reject(Object.assign(new Error(String(response.error.message || 'Codex app-tools RPC error')), { code: response.error.code }));
          } else {
            entry.resolve(response.result);
          }
        }
      });

      resolve({
        request(method, params, timeoutMs = DEFAULT_PIPE_PROBE_TIMEOUT_MS) {
          return new Promise((resReq, rejReq) => {
            if (socket.destroyed) return rejReq(new Error('Codex app-tools pipe closed.'));
            const id = nextId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              rejReq(Object.assign(new Error('Codex app-tools request timed out (' + method + ').'), { code: 'ETIMEDOUT' }));
            }, timeoutMs);
            if (typeof timer.unref === 'function') timer.unref();
            pending.set(id, { resolve: resReq, reject: rejReq, timer });
            try {
              const body = { id, jsonrpc: '2.0', ...(token ? { token } : {}), method, ...(params == null ? {} : { params }) };
              socket.write(encodeFrame(body));
            } catch (writeErr) {
              clearTimeout(timer);
              pending.delete(id);
              rejReq(writeErr);
            }
          });
        },
        close() {
          failAll(new Error('Codex app-tools client closed.'));
          try { socket.destroy(); } catch { /* closed */ }
        },
      });
    });
  });
}

async function listToolsOnClient(client, timeoutMs = DEFAULT_PIPE_PROBE_TIMEOUT_MS) {
  let result = await client.request('tools/list', { threadStartKind: 'all' }, timeoutMs);
  let tools = Array.isArray(result?.tools) ? result.tools : [];
  // Match Codex renderer lookup retry once before any submission when catalogue is transiently empty.
  if (tools.length === 0) {
    result = await client.request('tools/list', { threadStartKind: 'all' }, timeoutMs);
    tools = Array.isArray(result?.tools) ? result.tools : [];
  }
  return tools;
}

async function callAppTool(client, { tool, namespace, threadId, args, timeoutMs }) {
  const raw = await client.request('tools/call', {
    arguments: args,
    callerSource: 'codex',
    callId: 'mcp-call-' + crypto.randomUUID(),
    namespace,
    threadId,
    tool,
    turnId: 'mcp-turn-' + crypto.randomUUID().slice(0, 8),
  }, timeoutMs);
  return unpackToolResult(raw);
}

// Delivers one message to a live Codex Desktop thread over Codex's official app-tools IPC pipe.
// Pre-flight tools/list + read_thread run before submission (notSubmitted: true on any failure);
// send_message_to_thread runs at most once (notSubmitted: false on any post-write failure).
async function deliverToThread(threadId, message, where = {}, options = {}) {
  if (!UUID.test(String(threadId || ''))) throw refuse('A valid Codex Desktop thread id is required.');
  if (typeof message !== 'string' || !message) throw refuse('A non-empty wake message is required.');
  const pipes = Array.isArray(options.pipes) ? options.pipes : discoverAppToolsPipes(where);
  if (!pipes.length) throw refuse('Codex Desktop is not running or has no active app-tools pipe.');
  const env = where.env || process.env;
  const token = options.token !== undefined ? options.token : env.CODEX_APP_TOOLS_TOKEN;
  const connectTimeoutMs = Number.isFinite(options.connectTimeoutMs) && options.connectTimeoutMs > 0 ? options.connectTimeoutMs : DEFAULT_CONNECT_TIMEOUT_MS;
  const probeTimeoutMs = Number.isFinite(options.probeTimeoutMs) && options.probeTimeoutMs > 0 ? options.probeTimeoutMs : DEFAULT_PIPE_PROBE_TIMEOUT_MS;
  const preSubmitBudgetMs = Number.isFinite(options.preSubmitBudgetMs) && options.preSubmitBudgetMs > 0 ? options.preSubmitBudgetMs : DEFAULT_PRE_SUBMIT_BUDGET_MS;
  const sendTimeoutMs = Number.isFinite(options.sendTimeoutMs) && options.sendTimeoutMs > 0 ? options.sendTimeoutMs : DEFAULT_SEND_TIMEOUT_MS;
  const preSubmitDeadline = Date.now() + preSubmitBudgetMs;
  const remainingPreSubmit = () => preSubmitDeadline - Date.now();

  let lastPreSubmitError = null;
  for (const pipePath of pipes) {
    const budgetLeft = remainingPreSubmit();
    if (budgetLeft <= 0) {
      throw lastPreSubmitError || refuse('Codex Desktop pre-submission probe exceeded time budget.');
    }
    let client = null;
    let submitted = false;
    try {
      client = await openPipeClient(pipePath, { connect: options.connect, token, connectTimeoutMs: Math.min(connectTimeoutMs, budgetLeft) });
      const listBudget = remainingPreSubmit();
      if (listBudget <= 0) throw refuse('Codex Desktop pre-submission probe exceeded time budget.');
      const tools = await listToolsOnClient(client, Math.min(probeTimeoutMs, listBudget));
      const readTool = tools.find((t) => t && t.name === 'read_thread' && typeof t.namespace === 'string');
      const sendTool = tools.find((t) => t && t.name === 'send_message_to_thread' && typeof t.namespace === 'string');
      if (!readTool || !sendTool) {
        lastPreSubmitError = refuse('Codex Desktop app tools (read_thread/send_message_to_thread) unavailable on pipe.');
        continue;
      }
      const readBudget = remainingPreSubmit();
      if (readBudget <= 0) throw refuse('Codex Desktop pre-submission probe exceeded time budget.');
      const snapshot = await callAppTool(client, {
        tool: 'read_thread',
        namespace: readTool.namespace,
        threadId,
        args: { threadId, turnLimit: 1, includeOutputs: false },
        timeoutMs: Math.min(probeTimeoutMs, readBudget),
      });
      if (snapshot?.thread?.id !== threadId || (snapshot?.thread?.hostId && snapshot.thread.hostId !== 'local')) {
        lastPreSubmitError = refuse('Codex Desktop thread is not hosted locally on this pipe.');
        continue;
      }

      // Submission boundary: once send_message_to_thread is written, any error is uncertain (never blindly replayed).
      submitted = true;
      const result = await callAppTool(client, {
        tool: 'send_message_to_thread',
        namespace: sendTool.namespace,
        threadId,
        args: { threadId, prompt: message },
        timeoutMs: sendTimeoutMs,
      });
      if (result && typeof result === 'object') {
        if (result.ok === false) throw Object.assign(new Error(String(result.error || 'Codex Desktop rejected send_message_to_thread')), { notSubmitted: false });
        if (result.threadId && result.threadId !== threadId) throw Object.assign(new Error('Codex Desktop confirmed a different threadId.'), { notSubmitted: false });
      }
      return { submitted: true, threadId };
    } catch (error) {
      if (submitted) {
        if (error && error.notSubmitted === undefined) error.notSubmitted = false;
        throw error;
      }
      lastPreSubmitError = Object.assign(error instanceof Error ? error : new Error(String(error)), { notSubmitted: true });
    } finally {
      if (client) client.close();
    }
  }
  throw lastPreSubmitError || refuse('No live Codex Desktop pipe could reach this thread.');
}

async function wakeAgent({ agentId, message }, where = {}, options = {}) {
  const resolved = await resolveLiveThread(agentId, where, options);
  if (resolved.ambiguous) throw refuse('More than one live Codex Desktop thread is linked to this agent; nothing was sent.');
  if (!resolved.thread) throw refuse('The agent has no live Codex Desktop thread.');
  return deliverToThread(resolved.thread.sessionId, message, where, options);
}

// Live busy/idle inspection for mail.cjs:evaluateStall (prevents false +60s mid-turn blocks) and watchdog telemetry.
async function inspectSessions({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  stateRoot,
  connect,
  pipes: explicitPipes,
  probeTimeoutMs = 2000,
} = {}) {
  const where = { homeDir, env, platform, stateRoot };
  let threads;
  try { threads = liveDesktopThreads(where); } catch { return []; }
  if (!threads.length) return [];
  const pipes = Array.isArray(explicitPipes) ? explicitPipes : discoverAppToolsPipes(where);
  if (!pipes.length) return [];
  const disabled = disabledIdsOf(where);
  const answers = stateRoot ? readAnswers(stateRoot) : {};
  const localMap = localSessionAgents(where);
  const token = env.CODEX_APP_TOOLS_TOKEN;
  const results = [];
  const seen = new Set();

  for (const pipePath of pipes) {
    let client = null;
    try {
      client = await openPipeClient(pipePath, { connect, token, connectTimeoutMs: Math.min(1500, probeTimeoutMs) });
      const tools = await listToolsOnClient(client, probeTimeoutMs);
      const readTool = tools.find((t) => t && t.name === 'read_thread' && typeof t.namespace === 'string');
      if (!readTool) continue;
      for (const thread of threads) {
        if (disabled.has(thread.sessionId) || seen.has(thread.sessionId)) continue;
        let snapshot;
        try {
          snapshot = await callAppTool(client, {
            tool: 'read_thread',
            namespace: readTool.namespace,
            threadId: thread.sessionId,
            args: { threadId: thread.sessionId, turnLimit: 1, includeOutputs: false },
            timeoutMs: probeTimeoutMs,
          });
        } catch {
          continue;
        }
        if (!snapshot || snapshot.thread?.id !== thread.sessionId) continue;
        if (snapshot.thread.hostId && snapshot.thread.hostId !== 'local') continue;
        seen.add(thread.sessionId);
        const binding = resolvedBindingForThread(thread.sessionId, answers, localMap);
        const statusType = String(snapshot.thread?.status?.type || '').toLowerCase();
        const turns = Array.isArray(snapshot.turns) ? snapshot.turns : [];
        const hasInProgressTurn = turns.some((t) => t && t.status === 'inProgress');
        const isBusy = statusType === 'active' || hasInProgressTurn;
        const isIdle = !isBusy;
        results.push({
          runtime: 'codex',
          agentId: binding.agentId,
          sessionId: thread.sessionId,
          parentSessionId: null,
          parentAgentId: null,
          subagentId: null,
          isSubagent: false,
          sessionAlive: true,
          isIdle,
          isBusy,
          sessionStatus: isBusy ? 'busy' : 'idle',
          waitingOnActiveChildSubagent: false,
          workerPid: null,
          workspaceDir: thread.cwd || null,
          outputPath: null,
          lastActionAt: thread.updatedAtMs || null,
          lastToolName: null,
          lastToolAt: null,
          toolCallCount: 0,
          consecutiveSameToolCount: 0,
          activeChildPids: [],
          openToolCall: null,
          recentToolCalls: [],
          matchedChildPids: [],
        });
      }
    } catch {
      continue;
    } finally {
      if (client) client.close();
    }
  }
  return results;
}

module.exports = {
  isValidAgentId,
  isCodexFamilyRuntime,
  codexHomeOf,
  enrollmentDirOf,
  stripExtendedPrefix,
  normalizeRolloutPath,
  verifiedRollout,
  stateDbFileOf,
  liveDesktopThreads,
  _getStateDbOpenCount,
  _resetStateDbCache,
  localSessionAgents,
  readAnswers,
  writeAnswers,
  refreshAnswers,
  applyBindingUpdates,
  unboundSessionIds,
  sessionWatchDirs,
  sessionAgents,
  fetchSessionBindings,
  resolveLiveThread,
  discoverAppToolsPipes,
  openPipeClient,
  deliverToThread,
  wakeAgent,
  inspectSessions,
};
