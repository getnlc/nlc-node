'use strict';
// how an Antigravity worker is found and woken by NLC Node's Doorbell. A worker is one Antigravity conversation; this
// computer's registration for it (gateway-runtime/antigravity-agent-bindings/<conversation id>.json) says it is switched on. The Doorbell runs this file with
// the wake packet on stdin ({agentId, message, metadata}). It hands the message to the Antigravity app's own send-message, through the registration reader
// that sits beside this computer's local mail files (local-agentmail/antigravity.cjs: it finds the running app, wakes an idle conversation and queues into a
// busy one). It has no requires beyond Node's own, so the plug can write it to disk for a real node program to run. It exits 0 only when the app accepted
// the message; any other exit means nothing was submitted.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const ANTIGRAVITY_FAMILY_RUNTIMES = new Set(['antigravity', 'antigravity-desktop', 'antigravity_desktop', 'antigravity-cli']);
const SAFE_CUSTOM_ANTIGRAVITY_RUNTIME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ANTIGRAVITY_SEGMENT_RE = /(?:^|[-_])antigravity(?:$|[-_])/;
const INCOMING_STEP = 101;
const MAX_ARG = 24000;
const RECEIPT_SCAN_LIMIT = 50;
const RECEIPT_CACHE_MAX_FILES = 256;
const receiptCache = new Map(); // file -> { dbMtimeMs, dbSize, dbIno, walMtimeMs, walSize, lastScannedIdx, recentPayloads: [{ idx, buf }], activityMs }
let receiptOpenCount = 0;

function profileDiscoveryModule() { try { return require('./profile-discovery.cjs'); } catch { return null; } }
function sessionBindingsModule() { try { return require('./session-bindings.cjs'); } catch { return null; } }
function isValidAgentId(value) {
  return typeof value === 'string' && AGENT_ID.test(value) && !value.includes('..') && !value.endsWith('.') && !WINDOWS_RESERVED_NAME.test(value);
}
function isAntigravityFamilyRuntime(value) {
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  if (!norm) return false;
  if (ANTIGRAVITY_FAMILY_RUNTIMES.has(norm)) return true;
  return SAFE_CUSTOM_ANTIGRAVITY_RUNTIME.test(norm) && ANTIGRAVITY_SEGMENT_RE.test(norm);
}

function bindingsDir({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_BINDINGS_DIR || path.join(homeDir, '.codex', 'gateway-runtime', 'antigravity-agent-bindings');
}
function readerDirOf({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_READER_DIR || path.join(homeDir, '.codex', 'local-agentmail');
}
function conversationsDir({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_CONVERSATIONS_DIR || path.join(homeDir, '.gemini', 'antigravity', 'conversations');
}
function agentRecordsFile({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_AGENT_RECORDS_FILE || path.join(homeDir, '.gemini', 'config', 'nlc-central-v2', 'credentials', 'agent-records.json');
}
function parseIsoMs(value) {
  if (typeof value !== 'string' || !value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}
function conversationActivityMs(dbPath) {
  let best = 0;
  try {
    const st = fs.statSync(dbPath);
    if (Number.isFinite(st.mtimeMs)) best = Math.max(best, st.mtimeMs);
  } catch { /* absent */ }
  try {
    const wal = fs.statSync(dbPath + '-wal');
    if (wal.size > 0 && Number.isFinite(wal.mtimeMs)) best = Math.max(best, wal.mtimeMs);
  } catch { /* absent */ }
  return best;
}

function agentRecordFiles({ homeDir = os.homedir(), env = process.env } = {}) {
  const primary = agentRecordsFile({ homeDir, env });
  const extraFiles = [primary];
  if (typeof env.GEMINI_CONFIG_DIR === 'string' && env.GEMINI_CONFIG_DIR.trim()) {
    extraFiles.push(path.join(env.GEMINI_CONFIG_DIR.trim(), 'nlc-central-v2', 'credentials', 'agent-records.json'));
  }
  const pd = profileDiscoveryModule();
  if (pd && typeof pd.discoverAgentRecordFiles === 'function') {
    return pd.discoverAgentRecordFiles({ homeDir, env, extraFiles });
  }
  return [...new Set(extraFiles)];
}
function readDisabledAndExplicitBindings({ homeDir = os.homedir(), env = process.env } = {}) {
  const dir = bindingsDir({ homeDir, env });
  const disabled = new Set();
  const rawExplicit = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { names = []; }
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const named = name.slice(0, -5);
    if (!isValidAgentId(named)) continue;
    let binding;
    try { binding = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (binding && binding.enabled === false) {
      disabled.add(named);
      if (isValidAgentId(binding.agentId)) disabled.add(binding.agentId);
      if (typeof binding.conversationId === 'string' && UUID.test(binding.conversationId)) disabled.add(binding.conversationId);
      continue;
    }
    if (!binding || !isAntigravityFamilyRuntime(binding.runtime) || binding.enabled !== true) continue;
    const agentId = isValidAgentId(binding.agentId) ? binding.agentId : '';
    const conversationId = typeof binding.conversationId === 'string' ? binding.conversationId : '';
    if (!agentId || !UUID.test(conversationId) || (agentId !== named && conversationId !== named)) continue;
    rawExplicit.push({
      agentId,
      conversationId,
      displayName: typeof binding.name === 'string' && binding.name.trim() ? binding.name.trim().slice(0, 200) : null,
      fallbackStampMs: Math.max(parseIsoMs(binding.updatedAt), parseIsoMs(binding.registeredAt)),
    });
  }
  return { disabled, rawExplicit };
}
function existingConversationIds({ homeDir = os.homedir(), env = process.env } = {}) {
  const convDir = conversationsDir({ homeDir, env });
  const ids = new Set();
  let names = [];
  try { names = fs.readdirSync(convDir); } catch { return ids; }
  for (const name of names) {
    if (!name.endsWith('.db')) continue;
    const cid = name.slice(0, -3);
    if (UUID.test(cid)) ids.add(cid);
  }
  return ids;
}
function applyBindingUpdates(stateRoot, updates, { now = Date.now, homeDir = os.homedir(), env = process.env } = {}) {
  const sb = sessionBindingsModule();
  if (!sb || !stateRoot || !updates) return { changed: false, updatedAgentIds: [] };
  const liveIds = existingConversationIds({ homeDir, env });
  const items = sb.normalizeUpdates(updates, { liveIds, matchesRuntime: isAntigravityFamilyRuntime });
  if (!items.length) return { changed: false, updatedAgentIds: [] };
  const known = sb.readRuntimeAnswers(stateRoot, { runtime: 'antigravity', matchesRuntime: isAntigravityFamilyRuntime });
  const nowMs = typeof now === 'function' ? now() : Date.now();
  const { changed, updatedAgentIds } = sb.applyNormalizedBindingsToMap(known, items, nowMs, { defaultRuntime: 'antigravity' });
  if (changed) {
    try { sb.writeRuntimeAnswers(stateRoot, known, { runtime: 'antigravity', matchesRuntime: isAntigravityFamilyRuntime }); } catch { /* best-effort */ }
  }
  return { changed, updatedAgentIds: [...updatedAgentIds] };
}
function unboundSessionIds({ homeDir = os.homedir(), env = process.env, stateRoot } = {}) {
  const convDir = conversationsDir({ homeDir, env });
  const { disabled } = readDisabledAndExplicitBindings({ homeDir, env });
  const listed = listAgents({ homeDir, env, stateRoot });
  const boundSessions = new Set(listed.map((row) => row.sessionId));
  const nowMs = Date.now();
  const out = [];
  let names = [];
  try { names = fs.readdirSync(convDir); } catch { return out; }
  for (const name of names.sort()) {
    if (!name.endsWith('.db')) continue;
    const cid = name.slice(0, -3);
    if (!UUID.test(cid) || disabled.has(cid) || boundSessions.has(cid)) continue;
    const activityMs = conversationActivityMs(path.join(convDir, name));
    if (activityMs > 0 && nowMs - activityMs <= INSPECT_RECENT_DB_MS) out.push(cid);
  }
  return out;
}
function sessionWatchDirs({ homeDir = os.homedir(), env = process.env } = {}) {
  const dirs = [conversationsDir({ homeDir, env }), daemonDir({ homeDir, env })];
  const pd = profileDiscoveryModule();
  if (pd && typeof pd.discoverCredentialDirs === 'function') {
    dirs.push(...pd.discoverCredentialDirs({ homeDir, env }));
  } else {
    dirs.push(path.dirname(agentRecordsFile({ homeDir, env })));
  }
  return [...new Set(dirs.filter(Boolean))];
}

// The Antigravity workers switched on on this computer, one row per worker. Includes:
// 1. Switched-on registrations in gateway-runtime/antigravity-agent-bindings/*.json (named by agentId or conversationId; supports continue_agent-bound agentId !== conversationId).
// 2. Active continue_agent-bound Antigravity agents in discovered agent-records.json files (linkedSessionId and previousSessionIds) whose conversation store exists on this computer and is not disabled.
// 3. Canonical session-bindings.json entries pushed by Central SSE (agent_binding_updated / session-bindings) whose conversation store exists on this computer and is not disabled.
// Among all non-disabled candidate windows for an agent, the one with the freshest live disk activity (.db or non-empty -wal) wins.
function listAgents({ homeDir = os.homedir(), env = process.env, stateRoot } = {}) {
  const convDir = conversationsDir({ homeDir, env });
  const { disabled, rawExplicit } = readDisabledAndExplicitBindings({ homeDir, env });
  const candidateMap = new Map();
  const explicitBoundAgents = new Set();
  function addCandidate({ agentId, conversationId, dbPath, hasDb, displayName, explicitDisplayName, sourcePriority, fallbackStampMs }) {
    const key = agentId + '\0' + conversationId;
    const existing = candidateMap.get(key);
    if (!existing) {
      candidateMap.set(key, {
        agentId,
        conversationId,
        dbPath: dbPath || null,
        hasDb: Boolean(hasDb),
        displayName: displayName || null,
        explicitDisplayName: explicitDisplayName || null,
        sourcePriority,
        fallbackStampMs,
      });
      return;
    }
    existing.hasDb = existing.hasDb || Boolean(hasDb);
    existing.dbPath = existing.dbPath || dbPath || null;
    if (explicitDisplayName && !existing.explicitDisplayName) existing.explicitDisplayName = explicitDisplayName;
    if (displayName && !existing.displayName) existing.displayName = displayName;
    existing.sourcePriority = Math.max(existing.sourcePriority, sourcePriority);
    existing.fallbackStampMs = Math.max(existing.fallbackStampMs, fallbackStampMs);
  }
  for (const item of rawExplicit) {
    if (disabled.has(item.agentId) || disabled.has(item.conversationId)) continue;
    explicitBoundAgents.add(item.agentId);
    const candidateDb = path.join(convDir, item.conversationId + '.db');
    const dbPath = fs.existsSync(candidateDb) ? candidateDb : null;
    addCandidate({
      agentId: item.agentId,
      conversationId: item.conversationId,
      dbPath,
      hasDb: Boolean(dbPath),
      displayName: item.displayName,
      explicitDisplayName: item.displayName,
      sourcePriority: 2,
      fallbackStampMs: item.fallbackStampMs,
    });
  }
  for (const recordPath of agentRecordFiles({ homeDir, env })) {
    let records = null;
    try { records = JSON.parse(fs.readFileSync(recordPath, 'utf8')); } catch { records = null; }
    const agentMap = records && records.agents && typeof records.agents === 'object' && !Array.isArray(records.agents) ? records.agents : null;
    if (!agentMap) continue;
    for (const [key, entry] of Object.entries(agentMap)) {
      if (!entry || typeof entry !== 'object' || !isAntigravityFamilyRuntime(entry.runtime)) continue;
      const agentId = typeof entry.id === 'string' ? entry.id : key;
      if (!isValidAgentId(agentId) || disabled.has(agentId)) continue;
      const displayName = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 200) : null;
      const sessionPairs = [];
      if (typeof entry.linkedSessionId === 'string') {
        sessionPairs.push([entry.linkedSessionId, 1, parseIsoMs(entry.updatedAt)]);
      }
      if (Array.isArray(entry.previousSessionIds)) {
        for (const prevId of entry.previousSessionIds) {
          if (typeof prevId === 'string') sessionPairs.push([prevId, 0, 0]);
        }
      }
      for (const [conversationId, sourcePriority, fallbackStampMs] of sessionPairs) {
        if (!UUID.test(conversationId) || disabled.has(conversationId)) continue;
        if (conversationId === agentId && !explicitBoundAgents.has(agentId)) continue;
        const dbPath = path.join(convDir, conversationId + '.db');
        if (!fs.existsSync(dbPath)) continue;
        addCandidate({
          agentId,
          conversationId,
          dbPath,
          hasDb: true,
          displayName,
          explicitDisplayName: null,
          sourcePriority,
          fallbackStampMs,
        });
      }
    }
  }
  const effectiveStateRoot = stateRoot || (typeof env.NLC_NODE_STATE_ROOT === 'string' && env.NLC_NODE_STATE_ROOT ? env.NLC_NODE_STATE_ROOT : '');
  const sb = sessionBindingsModule();
  if (effectiveStateRoot && sb && typeof sb.readRuntimeAnswers === 'function') {
    const answers = sb.readRuntimeAnswers(effectiveStateRoot, { runtime: 'antigravity', matchesRuntime: isAntigravityFamilyRuntime });
    for (const [conversationId, entry] of Object.entries(answers)) {
      if (!UUID.test(conversationId) || !entry || !isValidAgentId(entry.agentId)) continue;
      if (disabled.has(entry.agentId) || disabled.has(conversationId)) continue;
      if (conversationId === entry.agentId && !explicitBoundAgents.has(entry.agentId)) continue;
      const dbPath = path.join(convDir, conversationId + '.db');
      if (!fs.existsSync(dbPath)) continue;
      addCandidate({
        agentId: entry.agentId,
        conversationId,
        dbPath,
        hasDb: true,
        displayName: typeof entry.agentName === 'string' && entry.agentName.trim() ? entry.agentName.trim().slice(0, 200) : null,
        explicitDisplayName: null,
        sourcePriority: 1,
        fallbackStampMs: Number(entry.boundAtMs || entry.at || 0),
      });
    }
  }
  const merged = [...candidateMap.values()].map((c) => {
    const diskActivityMs = c.hasDb ? conversationActivityMs(c.dbPath) : 0;
    const activityMs = diskActivityMs > 0 ? diskActivityMs : c.fallbackStampMs;
    return {
      ...c,
      displayName: c.explicitDisplayName || c.displayName || null,
      activityMs,
    };
  });
  merged.sort((a, b) =>
    ((b.hasDb ? 1 : 0) - (a.hasDb ? 1 : 0)) ||
    (b.activityMs - a.activityMs) ||
    (b.fallbackStampMs - a.fallbackStampMs) ||
    (b.sourcePriority - a.sourcePriority) ||
    a.agentId.localeCompare(b.agentId) ||
    a.conversationId.localeCompare(b.conversationId)
  );
  const rows = new Map();
  const claimedConversations = new Set();
  for (const c of merged) {
    if (rows.has(c.agentId) || claimedConversations.has(c.conversationId)) continue;
    claimedConversations.add(c.conversationId);
    rows.set(c.agentId, {
      agentId: c.agentId,
      sessionId: c.conversationId,
      ...(c.hasDb ? { receiptFile: c.dbPath } : {}),
      ...(c.displayName ? { displayName: c.displayName } : {}),
    });
  }
  return [...rows.values()].sort((a, b) => a.agentId.localeCompare(b.agentId));
}

function statSafe(target) {
  try { return fs.statSync(target); } catch { return null; }
}

// Arrival receipt from the worker's own SQLite conversation store (read-only; SQLite reads both <id>.db and <id>.db-wal).
// Stat-gated and incremental: skips reopening SQLite completely when neither .db nor -wal changed since the last scan,
// and caches the most recent incoming step payloads in memory so checking multiple markers takes 0 extra SQLite opens.
function findReceipt({ file, marker } = {}) {
  if (typeof file !== 'string' || !file || typeof marker !== 'string' || !marker) return null;
  const dbStat = statSafe(file);
  if (!dbStat || !dbStat.isFile()) {
    receiptCache.delete(file);
    return null;
  }
  const walStat = statSafe(file + '-wal');
  const dbMtimeMs = Number.isFinite(dbStat.mtimeMs) ? dbStat.mtimeMs : 0;
  const dbSize = Number.isFinite(dbStat.size) ? dbStat.size : 0;
  const dbIno = typeof dbStat.ino === 'number' ? dbStat.ino : 0;
  const walMtimeMs = walStat && Number.isFinite(walStat.mtimeMs) ? walStat.mtimeMs : 0;
  const walSize = walStat && Number.isFinite(walStat.size) ? walStat.size : 0;
  const activityMs = Math.max(dbMtimeMs, walSize > 0 ? walMtimeMs : 0);
  const needle = Buffer.from(marker, 'utf8');

  let cached = receiptCache.get(file);
  const unchanged = Boolean(
    cached &&
    cached.dbMtimeMs === dbMtimeMs &&
    cached.dbSize === dbSize &&
    cached.dbIno === dbIno &&
    cached.walMtimeMs === walMtimeMs &&
    cached.walSize === walSize,
  );

  if (!unchanged) {
    // Detect DB shrink or file replacement (new inode) and reset the incremental cursor cleanly.
    const reset = !cached || dbSize < cached.dbSize || (dbIno && cached.dbIno && dbIno !== cached.dbIno);
    const prevIdx = reset ? 0 : cached.lastScannedIdx;
    const prevPayloads = reset ? [] : cached.recentPayloads;

    let db;
    try {
      const { DatabaseSync } = require('node:sqlite');
      receiptOpenCount++;
      db = new DatabaseSync(file, { readOnly: true });
      let rows = prevIdx > 0
        ? db.prepare('SELECT idx, step_payload FROM steps WHERE step_type = ? AND idx > ? ORDER BY idx DESC LIMIT ?').all(INCOMING_STEP, prevIdx, RECEIPT_SCAN_LIMIT)
        : db.prepare('SELECT idx, step_payload FROM steps WHERE step_type = ? ORDER BY idx DESC LIMIT ?').all(INCOMING_STEP, RECEIPT_SCAN_LIMIT);
      let effectivePrevIdx = prevIdx;
      let effectivePrevPayloads = prevPayloads;
      if (prevIdx > 0 && rows.length === 0) {
        const meta = db.prepare('SELECT MAX(idx) AS maxIdx FROM steps WHERE step_type = ?').get(INCOMING_STEP);
        const currentMax = meta && typeof meta.maxIdx === 'number' ? meta.maxIdx : 0;
        if (currentMax < prevIdx) {
          effectivePrevIdx = 0;
          effectivePrevPayloads = [];
          rows = db.prepare('SELECT idx, step_payload FROM steps WHERE step_type = ? ORDER BY idx DESC LIMIT ?').all(INCOMING_STEP, RECEIPT_SCAN_LIMIT);
        }
      }
      let maxIdx = effectivePrevIdx;
      const incoming = [];
      for (const row of rows) {
        if (!row) continue;
        const idx = typeof row.idx === 'number' && Number.isFinite(row.idx) ? row.idx : 0;
        if (idx > maxIdx) maxIdx = idx;
        if (row.step_payload) incoming.push({ idx, buf: Buffer.from(row.step_payload) });
      }
      const combined = incoming.length
        ? [...incoming, ...effectivePrevPayloads].sort((a, b) => b.idx - a.idx).slice(0, RECEIPT_SCAN_LIMIT)
        : effectivePrevPayloads;
      cached = { dbMtimeMs, dbSize, dbIno, walMtimeMs, walSize, lastScannedIdx: maxIdx, recentPayloads: combined, activityMs };
      if (!receiptCache.has(file) && receiptCache.size >= RECEIPT_CACHE_MAX_FILES) {
        receiptCache.delete(receiptCache.keys().next().value);
      }
      receiptCache.set(file, cached);
    } catch {
      return null;
    } finally {
      if (db) try { db.close(); } catch { /* closed */ }
    }
  } else {
    // Refresh LRU order on hit.
    receiptCache.delete(file);
    receiptCache.set(file, cached);
  }

  const matched = cached.recentPayloads.some((item) => item && item.buf && item.buf.includes(needle));
  if (!matched) return null;
  const stampMs = cached.activityMs > 0 ? cached.activityMs : Date.now();
  return { at: new Date(stampMs).toISOString() };
}

function _getReceiptOpenCount() { return receiptOpenCount; }
function _clearReceiptCache() { receiptCache.clear(); }

// ---- Stat-gated Antigravity telemetry inspection for the Dead-Loop Watchdog ----
const INSPECT_RECENT_DB_MS = 24 * 3600 * 1000;
const INSPECT_TAIL_BYTES = 256 * 1024;
const INSPECT_CACHE_MAX = 256;
const AGY_MUTATING_TOOLS = new Set(['write_to_file', 'replace_file_content', 'multi_replace_file_content', 'edit_file', 'write_file']);
const AGY_ALLOWED_CHILD = new Set(['bash', 'bash.exe', 'sh', 'sh.exe', 'dash', 'zsh', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'cmd', 'cmd.exe', 'node', 'node.exe', 'python', 'python.exe', 'python3', 'python3.exe', 'py', 'py.exe']);
const AGY_DENIED_CMD = [/operator-pc-antigravity/i, /--ant-search-server/i, /local-agentmail/i, /mcp[-_]?stdio/i, /afm-wake-runner/i];
const inspectDbCache = new Map(); // dbPath -> { dbMtimeMs, dbSize, dbIno, walMtimeMs, walSize, activityMs, latestSteps }
const inspectTranscriptCache = new Map(); // filePath -> { size, mtimeMs, parsed }
let inspectDbOpenCount = 0;

function daemonDir({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_DAEMON_DIR || path.join(homeDir, '.gemini', 'antigravity', 'daemon');
}
function brainDir({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_BRAIN_DIR || path.join(homeDir, '.gemini', 'antigravity', 'brain');
}
function credentialFile({ homeDir = os.homedir(), env = process.env } = {}) {
  if (typeof env.NLC_ANTIGRAVITY_CREDENTIAL_FILE === 'string' && env.NLC_ANTIGRAVITY_CREDENTIAL_FILE) {
    return env.NLC_ANTIGRAVITY_CREDENTIAL_FILE;
  }
  const cfgDir = env.GEMINI_CONFIG_DIR || path.join(homeDir, '.gemini', 'config');
  return path.join(cfgDir, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json');
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return Boolean(err && err.code === 'EPERM'); }
}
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

function discoverLiveLanguageServerPids({ homeDir, env, isAlive = pidAlive }) {
  const dir = daemonDir({ homeDir, env });
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const pids = new Set();
  for (const name of names) {
    if (!/^hub_.*\.json$/i.test(name)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const pid = Number(data && data.pid);
      if (Number.isSafeInteger(pid) && pid > 0 && isAlive(pid)) pids.add(pid);
    } catch { /* skip */ }
  }
  return [...pids];
}

function classifyTrajectoryStatus(status) {
  if (status === 1 || status === 2) return 'busy';
  if (status === 3 || status === 5) return 'idle';
  if (typeof status !== 'string') return null;
  const norm = status.trim().toUpperCase();
  if (!norm) return null;
  if (norm === 'BUSY') return 'busy';
  if (norm === 'IDLE') return 'idle';
  if (
    norm === 'CASCADE_RUN_STATUS_RUNNING' ||
    /RUNNING|GENERATING|IN_PROGRESS|PENDING|EXECUTING/.test(norm)
  ) {
    return 'busy';
  }
  if (
    norm === 'CASCADE_RUN_STATUS_IDLE' ||
    norm === 'CASCADE_RUN_STATUS_COMPLETED' ||
    norm === 'CASCADE_RUN_STATUS_WAITING_FOR_USER' ||
    norm === 'CASCADE_RUN_STATUS_CANCELLED' ||
    norm === 'CASCADE_RUN_STATUS_ERROR' ||
    /IDLE|COMPLETED|WAITING_FOR_USER|CANCELLED|CANCELED|ERROR|FAILED|DONE/.test(norm)
  ) {
    return 'idle';
  }
  return null;
}

function discoverLiveRpcHubs({ homeDir = os.homedir(), env = process.env, isAlive = pidAlive } = {}) {
  const dir = daemonDir({ homeDir, env });
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const live = [];
  for (const name of names) {
    if (!/^hub_.*\.json$/i.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const h = JSON.parse(fs.readFileSync(full, 'utf8'));
      const pid = Number(h && h.pid);
      const httpPort = Number(h && h.httpPort);
      const csrfToken = typeof (h && h.csrfToken) === 'string' ? h.csrfToken.trim() : '';
      if (!Number.isSafeInteger(pid) || pid <= 0 || !isAlive(pid)) continue;
      if (!Number.isSafeInteger(httpPort) || httpPort <= 0 || httpPort > 65535) continue;
      if (!csrfToken) continue;
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(full).mtimeMs || 0; } catch { /* ignore */ }
      live.push({ hub: { ...h, pid, httpPort, csrfToken }, mtimeMs, name });
    } catch { /* skip stale or malformed hub file */ }
  }
  // Oldest first so merging into a Map lets the newest live hub win on duplicate conversation IDs.
  live.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));
  return live;
}

const RPC_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

function postGetAllCascadeTrajectories(hub, rpcTimeoutMs = 1500) {
  return new Promise((resolve) => {
    const effectiveTimeout = Number.isFinite(rpcTimeoutMs) && rpcTimeoutMs > 0 ? Math.floor(rpcTimeoutMs) : 1500;
    const payload = '{}';
    let settled = false;
    let timer = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(val);
    };
    let req;
    try {
      req = http.request({
        hostname: '127.0.0.1',
        port: hub.httpPort,
        path: '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
          'connect-protocol-version': '1',
          'x-codeium-csrf-token': hub.csrfToken,
        },
      }, (res) => {
        if (!res || res.statusCode < 200 || res.statusCode >= 300) {
          try { res && res.resume(); } catch { /* ignore */ }
          finish(null);
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > RPC_MAX_RESPONSE_BYTES) {
            try { res.destroy(); } catch { /* ignore */ }
            finish(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(parsed && typeof parsed === 'object' ? parsed : null);
          } catch {
            finish(null);
          }
        });
        res.on('error', () => finish(null));
      });
    } catch {
      finish(null);
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      try { req.destroy(); } catch { /* ignore */ }
      finish(null);
    }, effectiveTimeout);
    if (typeof timer.unref === 'function') timer.unref();
    req.on('error', () => finish(null));
    req.on('close', () => finish(null));
    try {
      req.end(payload);
    } catch {
      finish(null);
    }
  });
}

function mergeTrajectorySummariesInto(target, raw) {
  if (!raw) return;
  if (raw instanceof Map) {
    for (const [convId, val] of raw.entries()) {
      if (typeof convId !== 'string' || !convId) continue;
      const status = (val && typeof val === 'object') ? val.status : val;
      const state = classifyTrajectoryStatus(status);
      if (state) target.set(convId, state);
    }
    return;
  }
  if (typeof raw !== 'object') return;
  const summaries = (raw.trajectorySummaries && typeof raw.trajectorySummaries === 'object' && !Array.isArray(raw.trajectorySummaries))
    ? raw.trajectorySummaries
    : raw;
  for (const [convId, val] of Object.entries(summaries)) {
    if (typeof convId !== 'string' || !convId) continue;
    const status = (val && typeof val === 'object') ? val.status : val;
    const state = classifyTrajectoryStatus(status);
    if (state) target.set(convId, state);
  }
}

async function queryCascadeTrajectoryStatuses({
  homeDir = os.homedir(),
  env = process.env,
  isAlive = pidAlive,
  rpcTimeoutMs = 1500,
  queryTrajectories = null,
} = {}) {
  const merged = new Map();
  const liveHubs = discoverLiveRpcHubs({ homeDir, env, isAlive });
  if (typeof queryTrajectories === 'function') {
    try {
      const raw = await queryTrajectories({ hubs: liveHubs.map((item) => item.hub), homeDir, env });
      mergeTrajectorySummariesInto(merged, raw);
    } catch { /* fall back gracefully */ }
    return merged;
  }
  if (!liveHubs.length) return merged;
  const responses = await Promise.all(liveHubs.map((item) => postGetAllCascadeTrajectories(item.hub, rpcTimeoutMs)));
  for (const body of responses) {
    if (body && typeof body === 'object' && body.trajectorySummaries && typeof body.trajectorySummaries === 'object') {
      mergeTrajectorySummariesInto(merged, body.trajectorySummaries);
    }
  }
  return merged;
}

function readLatestStepsStatGated(dbPath) {
  const dbStat = statSafe(dbPath);
  if (!dbStat || !dbStat.isFile()) {
    inspectDbCache.delete(dbPath);
    return null;
  }
  const walStat = statSafe(dbPath + '-wal');
  const dbMtimeMs = Number.isFinite(dbStat.mtimeMs) ? dbStat.mtimeMs : 0;
  const dbSize = Number.isFinite(dbStat.size) ? dbStat.size : 0;
  const dbIno = typeof dbStat.ino === 'number' ? dbStat.ino : 0;
  const walMtimeMs = walStat && Number.isFinite(walStat.mtimeMs) ? walStat.mtimeMs : 0;
  const walSize = walStat && Number.isFinite(walStat.size) ? walStat.size : 0;
  const activityMs = Math.max(dbMtimeMs, walSize > 0 ? walMtimeMs : 0);

  const cached = inspectDbCache.get(dbPath);
  if (
    cached &&
    cached.dbMtimeMs === dbMtimeMs &&
    cached.dbSize === dbSize &&
    cached.dbIno === dbIno &&
    cached.walMtimeMs === walMtimeMs &&
    cached.walSize === walSize
  ) {
    return cached;
  }

  let db;
  let latestSteps = null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    inspectDbOpenCount++;
    db = new DatabaseSync(dbPath, { readOnly: true });
    // Read integer columns only — never scrape protobuf BLOBs.
    const rows = db.prepare('SELECT idx, step_type, status FROM steps ORDER BY idx DESC LIMIT 3').all();
    latestSteps = rows.map((row) => ({
      idx: Number(row.idx) || 0,
      stepType: Number(row.step_type) || 0,
      status: Number(row.status) || 0,
    }));
  } catch {
    return null;
  } finally {
    if (db) try { db.close(); } catch { /* closed */ }
  }
  // Re-stat after closing read-only handle so WAL cleanup/close metadata changes never trigger a redundant second open.
  const postDbStat = statSafe(dbPath) || dbStat;
  const postWalStat = statSafe(dbPath + '-wal');
  const nextDbMtimeMs = Number.isFinite(postDbStat.mtimeMs) ? postDbStat.mtimeMs : dbMtimeMs;
  const nextDbSize = Number.isFinite(postDbStat.size) ? postDbStat.size : dbSize;
  const nextDbIno = typeof postDbStat.ino === 'number' ? postDbStat.ino : dbIno;
  const nextWalMtimeMs = postWalStat && Number.isFinite(postWalStat.mtimeMs) ? postWalStat.mtimeMs : 0;
  const nextWalSize = postWalStat && Number.isFinite(postWalStat.size) ? postWalStat.size : 0;
  const nextActivityMs = Math.max(nextDbMtimeMs, nextWalSize > 0 ? nextWalMtimeMs : 0);
  const next = {
    dbMtimeMs: nextDbMtimeMs,
    dbSize: nextDbSize,
    dbIno: nextDbIno,
    walMtimeMs: nextWalMtimeMs,
    walSize: nextWalSize,
    activityMs: nextActivityMs,
    latestSteps,
  };
  if (!inspectDbCache.has(dbPath) && inspectDbCache.size >= INSPECT_CACHE_MAX) {
    inspectDbCache.delete(inspectDbCache.keys().next().value);
  }
  inspectDbCache.set(dbPath, next);
  return next;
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

function extractUuidAt(text, startIdx, { rejectSlashAfter = false } = {}) {
  if (startIdx < 0 || startIdx + 36 > text.length) return null;
  if (rejectSlashAfter && text[startIdx + 36] === '/') return null;
  const candidate = text.slice(startIdx, startIdx + 36);
  return UUID.test(candidate) ? candidate : null;
}

function extractParentFromSystemMessage(obj, selfConvId) {
  if (!obj || obj.type !== 'SYSTEM_MESSAGE') return null;
  if (typeof obj.parent_conversation_id === 'string' && UUID.test(obj.parent_conversation_id) && obj.parent_conversation_id !== selfConvId) {
    return obj.parent_conversation_id;
  }
  if (typeof obj.content !== 'string' || !obj.content) return null;
  // Pure string-offset extraction of sender=<uuid> (rejecting sender=<uuid>/task-N background task notifications)
  // or caller id: "<uuid>" (zero regex).
  const sIdx = obj.content.indexOf('sender=');
  const bySender = sIdx >= 0 ? extractUuidAt(obj.content, sIdx + 7, { rejectSlashAfter: true }) : null;
  if (bySender && bySender !== selfConvId) return bySender;
  const idIdx = obj.content.indexOf('id: "');
  const byCaller = idIdx >= 0 ? extractUuidAt(obj.content, idIdx + 5) : null;
  if (byCaller && byCaller !== selfConvId) return byCaller;
  return null;
}

function parseAntigravityTranscript(filePath, platform = process.platform, selfConvId = '') {
  const target = toLongPath(filePath, platform);
  const st = statSafe(target);
  if (!st || !st.isFile()) {
    inspectTranscriptCache.delete(filePath);
    return null;
  }
  const prev = inspectTranscriptCache.get(filePath);
  if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return prev.parsed;

  let headRaw = '';
  let raw = '';
  let fd;
  try {
    fd = fs.openSync(target, 'r');
    const start = Math.max(0, st.size - INSPECT_TAIL_BYTES);
    if (start > 0) {
      // Read the first 16KB head so subagent parent identity at step 0..3 is preserved even on large transcripts.
      const headLen = Math.min(st.size, 16 * 1024);
      const headBuf = Buffer.alloc(headLen);
      fs.readSync(fd, headBuf, 0, headLen, 0);
      headRaw = headBuf.toString('utf8');
      const lastNl = headRaw.lastIndexOf('\n');
      if (lastNl >= 0) headRaw = headRaw.slice(0, lastNl);
    }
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

  const recentToolCalls = [];
  const childConversationIds = new Set();
  let totalToolCalls = 0;
  let parentSessionId = null;
  let startedWithUserInput = false;
  let sawAnyHeadStep = false;
  let lastTimestampMs = 0;
  let lastToolCall = null;
  let sawInvokeSubagent = false;

  if (headRaw) {
    for (const line of headRaw.split('\n')) {
      const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (!trimmed || trimmed[0] !== '{') continue;
      let obj;
      try { obj = JSON.parse(trimmed); } catch { continue; }
      sawAnyHeadStep = true;
      if (obj.type === 'USER_INPUT' && !parentSessionId) {
        startedWithUserInput = true;
        break;
      }
      if (!parentSessionId && obj.type === 'SYSTEM_MESSAGE') {
        const found = extractParentFromSystemMessage(obj, selfConvId);
        if (found) { parentSessionId = found; break; }
      }
      if (obj.type === 'PLANNER_RESPONSE') break;
    }
  }

  for (const line of raw.split('\n')) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (!trimmed || trimmed[0] !== '{') continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    const tsMs = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : 0;
    const validTs = Number.isFinite(tsMs) && tsMs > 0 ? Math.floor(tsMs) : 0;
    const rawIso = typeof obj.created_at === 'string' && validTs > 0 ? obj.created_at : (validTs > 0 ? new Date(validTs).toISOString() : null);
    if (validTs > lastTimestampMs) lastTimestampMs = validTs;

    if (obj.type === 'USER_INPUT' && !parentSessionId && !sawAnyHeadStep) {
      startedWithUserInput = true;
    } else if (obj.type === 'SYSTEM_MESSAGE') {
      if (!parentSessionId && !startedWithUserInput && !sawAnyHeadStep) {
        const found = extractParentFromSystemMessage(obj, selfConvId);
        if (found) parentSessionId = found;
      }
    } else if (obj.type === 'PLANNER_RESPONSE' && Array.isArray(obj.tool_calls)) {
      for (const tc of obj.tool_calls) {
        if (!tc || typeof tc.name !== 'string') continue;
        totalToolCalls++;
        const call = {
          name: tc.name,
          argsSignature: stableArgsSignature(tc.args),
          commandLine: tc.args && typeof tc.args.CommandLine === 'string' ? tc.args.CommandLine : null,
          timestamp: validTs || Math.floor(st.mtimeMs),
          timestampIso: rawIso || new Date(Math.floor(st.mtimeMs)).toISOString(),
          isError: false,
          errorSignature: null,
          mutating: AGY_MUTATING_TOOLS.has(tc.name),
        };
        recentToolCalls.push(call);
        lastToolCall = call;
        if (tc.name === 'invoke_subagent') sawInvokeSubagent = true;
      }
    } else if (obj.type === 'GENERIC') {
      const content = typeof obj.content === 'string' ? obj.content : '';
      if (obj.status === 'ERROR' && recentToolCalls.length > 0) {
        const targetCall = recentToolCalls[recentToolCalls.length - 1];
        targetCall.isError = true;
        targetCall.errorSignature = content.trim().slice(0, 240) || 'error';
      }
      if (sawInvokeSubagent && content) {
        // Structured JSON parse first (zero regex); fallback to JSON slice if wrapped with Created At headers.
        let parsedContent = null;
        try { parsedContent = JSON.parse(content); } catch {
          const brace = content.indexOf('{');
          const lastBrace = content.lastIndexOf('}');
          if (brace >= 0 && lastBrace > brace) {
            try { parsedContent = JSON.parse(content.slice(brace, lastBrace + 1)); } catch {}
          }
        }
        if (parsedContent && typeof parsedContent === 'object') {
          const cid = parsedContent.conversationId || parsedContent.conversation_id;
          if (typeof cid === 'string' && UUID.test(cid)) childConversationIds.add(cid);
        }
      }
    }
  }

  if (parentSessionId && (parentSessionId === selfConvId || childConversationIds.has(parentSessionId))) {
    parentSessionId = null;
  }

  const parsed = {
    parentSessionId,
    childConversationIds: [...childConversationIds],
    recentToolCalls: recentToolCalls.slice(-16).map((c) => ({
      name: c.name,
      argsSignature: c.argsSignature,
      timestamp: c.timestamp,
      isError: c.isError,
      errorSignature: c.errorSignature,
      mutating: c.mutating,
    })),
    lastToolCall,
    lastToolName: lastToolCall ? lastToolCall.name : null,
    lastToolAt: lastToolCall ? lastToolCall.timestampIso : null,
    toolCallCount: totalToolCalls,
    consecutiveSameToolCount: computeTrailingSameToolCount(recentToolCalls),
    lastTimestampMs: lastTimestampMs || Math.floor(st.mtimeMs),
  };

  if (!inspectTranscriptCache.has(filePath) && inspectTranscriptCache.size >= INSPECT_CACHE_MAX) {
    inspectTranscriptCache.delete(inspectTranscriptCache.keys().next().value);
  }
  inspectTranscriptCache.set(filePath, { size: st.size, mtimeMs: st.mtimeMs, parsed });
  return parsed;
}

function matchLanguageServerChildren(lsPids, openToolCall, processes) {
  if (!lsPids.length || !Array.isArray(processes) || !processes.length) return [];
  const expectedCmd = String(openToolCall && openToolCall.commandLine || '').trim();
  // Antigravity conversations share one language_server PID: NEVER match arbitrary children when commandLine is absent
  // (e.g. call_mcp_tool), or sibling conversations' healthy child processes would be falsely matched/killed.
  if (!expectedCmd) return [];
  const rootSet = new Set(lsPids);
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const openStartedMs = openToolCall && Number.isFinite(openToolCall.startedAt) ? openToolCall.startedAt : 0;
  const cmdNeedle = expectedCmd.slice(0, 64).toLowerCase();

  const candidates = [];
  for (const proc of processes) {
    if (!proc || !Number.isSafeInteger(proc.pid) || proc.pid <= 0 || rootSet.has(proc.pid)) continue;
    const baseName = path.basename(String(proc.name || '')).toLowerCase();
    if (!AGY_ALLOWED_CHILD.has(baseName)) continue;
    const cmd = String(proc.commandLine || '');
    if (AGY_DENIED_CMD.some((pat) => pat.test(cmd))) continue;

    let cur = proc;
    let isDesc = false;
    const seen = new Set([proc.pid]);
    for (let depth = 0; depth < 16 && cur; depth++) {
      if (rootSet.has(cur.ppid)) { isDesc = true; break; }
      if (!cur.ppid || seen.has(cur.ppid)) break;
      seen.add(cur.ppid);
      cur = byPid.get(cur.ppid);
    }
    if (!isDesc) continue;
    if (openStartedMs > 0 && proc.creationTimeMs > 0 && proc.creationTimeMs < openStartedMs - 60_000) continue;
    if (!cmd.toLowerCase().includes(cmdNeedle)) continue;
    candidates.push(proc);
  }
  return candidates;
}

async function inspectSessions({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  precheckMs = 60_000,
  thresholdMs = 15 * 60 * 1000,
  getProcesses = null,
  now = Date.now,
  isAlive = pidAlive,
  rpcTimeoutMs = 1500,
  queryTrajectories = null,
} = {}) {
  const nowMs = now();
  const lsPids = discoverLiveLanguageServerPids({ homeDir, env, isAlive });
  const rpcStatuses = await queryCascadeTrajectoryStatuses({ homeDir, env, isAlive, rpcTimeoutMs, queryTrajectories });
  const convDir = conversationsDir({ homeDir, env });
  let names = [];
  try { names = fs.readdirSync(convDir); } catch { return []; }

  // Map conversationId -> permanent agentId from active registrations.
  const convToAgent = new Map();
  try {
    for (const row of listAgents({ homeDir, env })) {
      if (row && row.sessionId && row.agentId) convToAgent.set(row.sessionId, row.agentId);
    }
  } catch { /* best effort */ }

  const activeByConv = new Map();
  const parentLinks = new Map(); // childConvId -> parentConvId

  for (const name of names.sort()) {
    if (!name.endsWith('.db')) continue;
    const convId = name.slice(0, -3);
    if (!UUID.test(convId)) continue;
    const dbPath = path.join(convDir, name);
    const rpcState = rpcStatuses.get(convId) || null;
    const activityMs = conversationActivityMs(dbPath);
    if (rpcState !== 'busy' && activityMs > 0 && nowMs - activityMs > INSPECT_RECENT_DB_MS) continue;

    const dbInfo = readLatestStepsStatGated(dbPath);
    if (!dbInfo && !rpcState) continue;
    const latestSteps = dbInfo && Array.isArray(dbInfo.latestSteps) ? dbInfo.latestSteps : [];
    const latestStep = latestSteps[0] || null;
    const sqliteBusy = Boolean(latestSteps.some((s) => s && (s.status === 1 || s.status === 2)));
    const sqliteIdle = !sqliteBusy && (!latestStep || latestStep.status === 3 || latestStep.status === 5 || latestStep.status === 8);
    let isBusy;
    let isIdle;
    if (rpcState === 'busy') {
      isBusy = true;
      isIdle = false;
    } else if (rpcState === 'idle') {
      isBusy = false;
      isIdle = true;
    } else {
      isBusy = sqliteBusy;
      isIdle = sqliteIdle;
    }
    const dbActivityMs = dbInfo ? dbInfo.activityMs : activityMs;

    const transcriptPath = path.join(brainDir({ homeDir, env }), convId, '.system_generated', 'logs', 'transcript.jsonl');
    const transcript = parseAntigravityTranscript(transcriptPath, platform, convId);
    if (transcript && transcript.parentSessionId && transcript.parentSessionId !== convId) {
      parentLinks.set(convId, transcript.parentSessionId);
    }
    if (transcript && Array.isArray(transcript.childConversationIds)) {
      for (const childId of transcript.childConversationIds) {
        if (childId !== convId && !parentLinks.has(childId)) parentLinks.set(childId, convId);
      }
    }

    let openToolCall = null;
    if (latestStep && latestStep.stepType === 132 && (latestStep.status === 1 || latestStep.status === 2)) {
      const lastTc = transcript && transcript.lastToolCall;
      const startedAt = (lastTc && lastTc.timestamp) || (transcript && transcript.lastTimestampMs) || dbActivityMs || nowMs;
      openToolCall = {
        name: (lastTc && lastTc.name) || 'run_command',
        argsSignature: (lastTc && lastTc.argsSignature) || '',
        commandLine: (lastTc && lastTc.commandLine) || null,
        startedAt,
      };
    }

    activeByConv.set(convId, {
      convId,
      agentId: convToAgent.get(convId) || convId,
      isIdle,
      isBusy,
      latestStep,
      dbActivityMs,
      transcript,
      openToolCall,
    });
  }

  // Build parent -> children index to detect parents waiting on healthy progressing child subagents.
  const childrenByParent = new Map();
  for (const [childId, parentId] of parentLinks) {
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
    childrenByParent.get(parentId).push(childId);
  }

  const results = [];
  for (const [convId, info] of activeByConv) {
    const parentSessionId = parentLinks.get(convId) || null;
    const parentAgentId = parentSessionId ? (convToAgent.get(parentSessionId) || parentSessionId) : null;
    const isSubagent = Boolean(parentSessionId);
    const childIds = childrenByParent.get(convId) || [];
    let waitingOnActiveChildSubagent = false;
    if (childIds.length > 0 && info.isBusy) {
      for (const childId of childIds) {
        const child = activeByConv.get(childId);
        if (!child || child.isIdle) continue;
        const childLastMs = (child.transcript && child.transcript.lastTimestampMs) || child.dbActivityMs || 0;
        if (childLastMs > 0 && nowMs - childLastMs < thresholdMs) {
          waitingOnActiveChildSubagent = true;
          break;
        }
      }
    }

    let matchedChildPids = [];
    if (
      info.isBusy &&
      !info.isIdle &&
      !waitingOnActiveChildSubagent &&
      info.openToolCall &&
      typeof info.openToolCall.commandLine === 'string' &&
      info.openToolCall.commandLine.trim().length > 0 &&
      lsPids.length > 0 &&
      nowMs - info.openToolCall.startedAt >= precheckMs &&
      typeof getProcesses === 'function'
    ) {
      matchedChildPids = matchLanguageServerChildren(lsPids, info.openToolCall, getProcesses());
    }

    results.push({
      runtime: 'antigravity',
      agentId: info.agentId,
      sessionId: convId,
      parentSessionId,
      parentAgentId,
      subagentId: isSubagent ? convId : null,
      isSubagent,
      sessionAlive: lsPids.length > 0,
      sessionStatus: info.isBusy ? 'busy' : (info.isIdle ? 'idle' : null),
      isIdle: info.isIdle,
      isBusy: info.isBusy,
      waitingOnActiveChildSubagent,
      workerPid: lsPids[0] || null,
      workerPids: lsPids,
      workspaceDir: null,
      outputPath: null,
      lastActionAt: (info.transcript && info.transcript.lastTimestampMs) || info.dbActivityMs || null,
      lastToolName: info.transcript ? info.transcript.lastToolName : null,
      lastToolAt: info.transcript ? info.transcript.lastToolAt : null,
      toolCallCount: info.transcript ? info.transcript.toolCallCount : 0,
      consecutiveSameToolCount: info.transcript ? info.transcript.consecutiveSameToolCount : 0,
      activeChildPids: matchedChildPids.map((p) => p.pid).sort((a, b) => a - b),
      openToolCall: info.openToolCall,
      recentToolCalls: info.transcript ? info.transcript.recentToolCalls : [],
      matchedChildPids,
    });
  }
  return results;
}

function _getInspectDbOpenCount() { return inspectDbOpenCount; }
function _clearInspectCache() { inspectDbCache.clear(); inspectTranscriptCache.clear(); }

function refuse(message, code) {
  return Object.assign(new Error(message), { notSubmitted: true, ...(code ? { code } : {}) });
}

function findLiveHub({ homeDir = os.homedir(), env = process.env, daemonPath, isAlive = pidAlive } = {}) {
  const dir = daemonPath || daemonDir({ homeDir, env });
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^hub_\d+\.json$/i.test(f)); } catch { files = []; }
  const live = [];
  for (const name of files) {
    const full = path.join(dir, name);
    try {
      const h = JSON.parse(fs.readFileSync(full, 'utf8'));
      const pid = Number(h && h.pid);
      if (!Number.isSafeInteger(pid) || pid <= 0 || !isAlive(pid)) continue;
      if (!h.httpPort || !h.csrfToken) continue;
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(full).mtimeMs || 0; } catch { /* ignore */ }
      live.push({ hub: h, mtimeMs, name });
    } catch { /* skip stale or malformed hub file */ }
  }
  live.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
  if (live.length) return live[0].hub;
  throw refuse('The Antigravity app is not running on this computer (no live hub), so AgentMail cannot deliver to it (nothing was stored).', 'LOCAL_NO_ROUTE');
}

function defaultResolvePidExecutable(pid, { platform = process.platform } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (platform === 'darwin') {
    for (const psBin of ['/bin/ps', 'ps']) {
      try {
        const res = cp.spawnSync(psBin, ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 3000 });
        if (res && res.status === 0 && typeof res.stdout === 'string') {
          const exe = res.stdout.trim();
          if (exe && path.isAbsolute(exe) && /^language_server/i.test(path.basename(exe))) {
            try { if (fs.statSync(exe).isFile()) return exe; } catch { /* not a file */ }
          }
          break;
        }
      } catch { /* try next ps path */ }
    }
  } else if (platform === 'linux') {
    try {
      const exe = fs.readlinkSync('/proc/' + pid + '/exe');
      if (exe && path.isAbsolute(exe) && /^language_server/i.test(path.basename(exe))) {
        if (fs.statSync(exe).isFile()) return exe;
      }
    } catch { /* best-effort */ }
  }
  return null;
}

function scanLanguageServerBinDir(dir, isFile) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const name of names.sort()) {
    if (!/^language_server(?:_[a-z0-9_]+)?(?:\.exe)?$/i.test(name)) continue;
    const candidate = path.join(dir, name);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

function resolveLanguageServerBinary({
  hub = null,
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  resolvePidExecutable = defaultResolvePidExecutable,
  statSync = fs.statSync,
} = {}) {
  const isFile = (candidate) => {
    if (typeof candidate !== 'string' || !candidate || !path.isAbsolute(candidate)) return false;
    try { return statSync(candidate).isFile(); } catch { return false; }
  };
  if (typeof env.NLC_ANTIGRAVITY_LS_BIN === 'string' && env.NLC_ANTIGRAVITY_LS_BIN) {
    return isFile(env.NLC_ANTIGRAVITY_LS_BIN) ? env.NLC_ANTIGRAVITY_LS_BIN : null;
  }
  if (hub && Number.isSafeInteger(Number(hub.pid)) && Number(hub.pid) > 0 && typeof resolvePidExecutable === 'function') {
    const fromPid = resolvePidExecutable(Number(hub.pid), { platform });
    if (fromPid && isFile(fromPid)) return fromPid;
  }
  const candidates = [];
  const scanDirs = [];
  if (platform === 'darwin') {
    const appRoots = ['/Applications/Antigravity.app', path.join(homeDir, 'Applications', 'Antigravity.app')];
    for (const appRoot of appRoots) {
      const binA = path.join(appRoot, 'Contents', 'Resources', 'bin');
      const binB = path.join(appRoot, 'Contents', 'Resources', 'app', 'extensions', 'antigravity', 'bin');
      candidates.push(
        path.join(binA, 'language_server'),
        path.join(binB, 'language_server_macos_arm'),
        path.join(binB, 'language_server_macos_arm64'),
        path.join(binB, 'language_server_macos_x64'),
        path.join(binB, 'language_server'),
      );
      scanDirs.push(binA, binB);
    }
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    candidates.push(
      path.join(local, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe'),
      path.join(local, 'Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe'),
    );
    const programFiles = env.ProgramFiles || env.PROGRAMFILES;
    if (programFiles) {
      candidates.push(path.join(programFiles, 'Antigravity', 'resources', 'bin', 'language_server.exe'));
    }
  } else {
    candidates.push(
      '/usr/share/antigravity/resources/bin/language_server',
      '/opt/antigravity/resources/bin/language_server',
      path.join(homeDir, '.local', 'share', 'antigravity', 'resources', 'bin', 'language_server'),
    );
    scanDirs.push(
      '/usr/share/antigravity/resources/bin',
      '/opt/antigravity/resources/bin',
      path.join(homeDir, '.local', 'share', 'antigravity', 'resources', 'bin'),
    );
  }
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  for (const dir of scanDirs) {
    const found = scanLanguageServerBinDir(dir, isFile);
    if (found) return found;
  }
  return null;
}

function defaultSpawnAgentApi(bin, args, runEnv, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(bin, args, { env: runEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(Object.assign(new Error('Antigravity delivery timed out'), { code: 'ANTIGRAVITY_TIMEOUT', notSubmitted: false }));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(Object.assign(error, { notSubmitted: true }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

async function deliverNative(binding, message, {
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  daemonPath,
  isAlive = pidAlive,
  resolvePidExecutable = defaultResolvePidExecutable,
  run,
  timeoutMs = 30000,
} = {}) {
  if (message.length > MAX_ARG) {
    throw refuse('Mail too long for the Antigravity delivery call (' + message.length + ' characters, limit ' + MAX_ARG + '); nothing was submitted.', 'ANTIGRAVITY_MAIL_TOO_LONG');
  }
  const hub = findLiveHub({ homeDir, env, daemonPath, isAlive });
  const lsBin = resolveLanguageServerBinary({ hub, homeDir, env, platform, resolvePidExecutable });
  if (!lsBin && typeof run !== 'function') {
    throw refuse('The Antigravity language server binary could not be found on this computer; nothing was submitted.', 'ANTIGRAVITY_BINARY_MISSING');
  }
  const args = ['agentapi', 'send-message', binding.conversationId, message];
  const runEnv = {
    ...process.env,
    ...env,
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:' + hub.httpPort,
    ANTIGRAVITY_CSRF_TOKEN: hub.csrfToken,
  };
  let result;
  try {
    result = typeof run === 'function'
      ? await run(lsBin, args, runEnv)
      : await defaultSpawnAgentApi(lsBin, args, runEnv, timeoutMs);
  } catch (error) {
    if (error && (error.code === 'ANTIGRAVITY_TIMEOUT' || error.notSubmitted === false)) {
      error.notSubmitted = false;
      throw error;
    }
    throw Object.assign(error, { notSubmitted: true });
  }
  if (!result || result.code !== 0 || !/"sendMessage"/.test(String(result.out || ''))) {
    throw refuse('Antigravity refused the delivery: ' + String((result && (result.err || result.out)) || 'unknown error').slice(0, 160), 'ANTIGRAVITY_SEND_REFUSED');
  }
  return { sent: true, conversationId: binding.conversationId };
}

async function wake({
  packet,
  reader,
  readerDir,
  homeDir = os.homedir(),
  env = process.env,
  stateRoot,
  platform = process.platform,
  daemonPath,
  isAlive = pidAlive,
  resolvePidExecutable = defaultResolvePidExecutable,
  run,
  timeoutMs = 30000,
} = {}) {
  if (!packet || typeof packet.agentId !== 'string' || typeof packet.message !== 'string' || !packet.message) throw refuse('The wake packet needs the agent id and the message.');
  const { disabled } = readDisabledAndExplicitBindings({ homeDir, env });
  if (disabled.has(packet.agentId)) {
    throw refuse('The worker is disabled.');
  }
  const resolvedReaderDir = readerDir || readerDirOf({ homeDir, env });
  if (!reader) {
    try { reader = require(path.join(resolvedReaderDir, 'antigravity.cjs')); } catch { reader = null; }
  }
  let binding = null;
  const effectiveStateRoot = stateRoot !== undefined ? stateRoot : env.NLC_NODE_STATE_ROOT;
  const listed = listAgents({ homeDir, env, stateRoot: effectiveStateRoot }).find((row) => row.agentId === packet.agentId);
  if (listed && listed.sessionId && listed.receiptFile) {
    binding = {
      schema: 1,
      runtime: 'antigravity',
      agentId: listed.agentId,
      conversationId: listed.sessionId,
      name: listed.displayName || listed.agentId,
      enabled: true,
      dbPath: listed.receiptFile,
    };
  }
  if (!binding) {
    let bindingError = null;
    if (reader && typeof reader.binding === 'function') {
      try { binding = await reader.binding(packet.agentId); } catch (error) { bindingError = error; }
    }
    if (!binding) {
      if (bindingError && bindingError.code === 'LOCAL_RECIPIENT_DISABLED') {
        throw refuse(String(bindingError.message || 'The worker is disabled.').slice(0, 300));
      }
      throw refuse(String((bindingError && bindingError.message) || 'The worker has no usable Antigravity registration.').slice(0, 300));
    }
    if (binding.enabled === false) {
      throw refuse('The worker is disabled.');
    }
  }
  if (reader && typeof reader.deliver === 'function') {
    try { return await reader.deliver(binding, packet.message); }
    catch (error) { if (error && error.notSubmitted === undefined) error.notSubmitted = false; throw error; }
  }
  return deliverNative(binding, packet.message, { homeDir, env, platform, daemonPath, isAlive, resolvePidExecutable, run, timeoutMs });
}

async function main() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  let packet;
  try { packet = JSON.parse(text); } catch { process.stderr.write('The wake packet is not JSON.\n'); process.exit(2); }
  try { await wake({ packet }); process.exit(0); }
  catch (error) { process.stderr.write(String(error && error.message || error).slice(0, 400) + '\n'); process.exit(error && error.notSubmitted === false ? 3 : 1); }
}

module.exports = {
  listAgents,
  wake,
  main,
  deliverNative,
  findLiveHub,
  resolveLanguageServerBinary,
  findReceipt,
  applyBindingUpdates,
  unboundSessionIds,
  sessionWatchDirs,
  isAntigravityFamilyRuntime,
  isValidAgentId,
  bindingsDir,
  readerDirOf,
  conversationsDir,
  agentRecordsFile,
  agentRecordFiles,
  daemonDir,
  brainDir,
  credentialFile,
  classifyTrajectoryStatus,
  queryCascadeTrajectoryStatuses,
  inspectSessions,
  _getReceiptOpenCount,
  _clearReceiptCache,
  _getInspectDbOpenCount,
  _clearInspectCache,
};
if (require.main === module) main();
