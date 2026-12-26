'use strict';
// Single canonical session-bindings.json store converging per-runtime binding caches
// with safe backward-compatible read migration from legacy per-runtime files and
// event-driven SSE agent_session_lease_updated / agent_binding_updated synchronization.
// Uses Node built-ins only; zero network calls, zero polling timers.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CANONICAL_FILE = 'session-bindings.json';
const LEGACY_FILES = Object.freeze({
  claude: 'claude-session-agents.json',
  codex: 'codex-session-agents.json',
});
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HOST_SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function isValidAgentId(value) {
  return typeof value === 'string' && AGENT_ID.test(value) && !value.includes('..') && !value.endsWith('.') && !WINDOWS_RESERVED_NAME.test(value);
}

function cleanHostSessionId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return HOST_SESSION_ID.test(trimmed) ? trimmed : null;
}

function cleanName(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\r\n\t]+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, 200) : null;
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function bindingsFile(stateRoot) {
  return path.join(stateRoot, 'doorbell', CANONICAL_FILE);
}

function legacyFileOf(stateRoot, legacyFilename) {
  return path.join(stateRoot, 'doorbell', legacyFilename);
}

function normalizeStoredEntry(raw, fallbackRuntime = null) {
  if (!raw || typeof raw !== 'object') return null;
  const agentId = isValidAgentId(raw.agentId) ? raw.agentId : null;
  if (!agentId) return null;
  const runtime = typeof raw.runtime === 'string' && raw.runtime.trim()
    ? raw.runtime.trim().toLowerCase()
    : (fallbackRuntime || null);
  const agentName = cleanName(raw.agentName);
  const hostSessionId = cleanHostSessionId(raw.hostSessionId);
  const at = Number.isFinite(raw.at) && raw.at > 0 ? raw.at : 0;
  const boundAtMs = Number.isFinite(raw.boundAtMs) && raw.boundAtMs > 0 ? raw.boundAtMs : 0;
  const leaseEpoch = Number.isFinite(Number(raw.leaseEpoch)) && Number(raw.leaseEpoch) >= 0 ? Number(raw.leaseEpoch) : null;
  const expiresAt = Number.isFinite(Number(raw.expiresAt)) && Number(raw.expiresAt) > 0 ? Number(raw.expiresAt) : null;
  return {
    agentId,
    ...(runtime ? { runtime } : {}),
    ...(agentName ? { agentName } : {}),
    ...(hostSessionId ? { hostSessionId } : {}),
    ...(boundAtMs > 0 ? { boundAtMs } : {}),
    ...(leaseEpoch !== null ? { leaseEpoch } : {}),
    ...(expiresAt !== null ? { expiresAt } : {}),
    at,
  };
}

function readCanonicalDoc(stateRoot) {
  const sessions = {};
  const migratedLegacy = new Set();
  if (!stateRoot) return { version: 2, sessions, migratedLegacy: [] };
  const canonical = readJsonSafe(bindingsFile(stateRoot));
  const hasCanonical = Boolean(canonical && typeof canonical === 'object' && !Array.isArray(canonical));
  if (hasCanonical && Array.isArray(canonical.migratedLegacy)) {
    for (const name of canonical.migratedLegacy) if (typeof name === 'string' && name) migratedLegacy.add(name);
  }
  const rawSessions = hasCanonical && canonical.sessions && typeof canonical.sessions === 'object' && !Array.isArray(canonical.sessions)
    ? canonical.sessions
    : (hasCanonical && !canonical.sessions ? canonical : {});
  for (const [sid, raw] of Object.entries(rawSessions)) {
    if (!UUID.test(sid)) continue;
    const norm = normalizeStoredEntry(raw, null);
    if (norm) sessions[sid] = norm;
  }
  // Safe backward-compatible read fallback from legacy per-runtime cache files.
  // Once a legacy file has been migrated into canonical session-bindings.json, it is never re-merged
  // so unbinds/deletions in session-bindings.json cannot be resurrected by stale legacy files.
  for (const [rt, legacyName] of Object.entries(LEGACY_FILES)) {
    if (migratedLegacy.has(legacyName)) continue;
    const legacy = readJsonSafe(legacyFileOf(stateRoot, legacyName));
    if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) continue;
    for (const [sid, raw] of Object.entries(legacy)) {
      if (!UUID.test(sid) || Object.prototype.hasOwnProperty.call(sessions, sid)) continue;
      const norm = normalizeStoredEntry(raw, rt);
      if (norm) sessions[sid] = norm;
    }
    migratedLegacy.add(legacyName);
  }
  return { version: 2, sessions, migratedLegacy: [...migratedLegacy].sort() };
}

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function writeCanonicalDoc(stateRoot, doc, { fsImpl = fs, maxRenameAttempts = 4 } = {}) {
  if (!stateRoot) return;
  const file = bindingsFile(stateRoot);
  fsImpl.mkdirSync(path.dirname(file), { recursive: true });
  const migrated = new Set(Array.isArray(doc?.migratedLegacy) ? doc.migratedLegacy : []);
  for (const legacyName of Object.values(LEGACY_FILES)) migrated.add(legacyName);
  const payload = {
    version: 2,
    migratedLegacy: [...migrated].sort(),
    sessions: doc && doc.sessions && typeof doc.sessions === 'object' ? doc.sessions : {},
  };
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  const attempts = Number.isInteger(maxRenameAttempts) && maxRenameAttempts >= 1 ? maxRenameAttempts : 4;
  let renamed = false;
  try {
    fsImpl.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    let lastErr = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        fsImpl.renameSync(tmp, file);
        renamed = true;
        break;
      } catch (err) {
        lastErr = err;
        if (!err || !RETRYABLE_RENAME_CODES.has(err.code) || attempt + 1 >= attempts) break;
      }
    }
    if (!renamed) throw lastErr;
  } finally {
    if (!renamed) {
      try { fsImpl.unlinkSync(tmp); } catch { /* already removed */ }
    }
  }
}

function entryMatchesRuntime(entry, runtime, matchesRuntime) {
  if (!entry) return false;
  if (!entry.runtime) return true;
  if (typeof matchesRuntime === 'function') return matchesRuntime(entry.runtime);
  return !runtime || entry.runtime === runtime;
}

function readRuntimeAnswers(stateRoot, { runtime = null, matchesRuntime = null } = {}) {
  if (!stateRoot) return {};
  const doc = readCanonicalDoc(stateRoot);
  const out = {};
  for (const [sid, entry] of Object.entries(doc.sessions)) {
    if (entryMatchesRuntime(entry, runtime, matchesRuntime)) {
      out[sid] = { ...entry };
    }
  }
  return out;
}

function writeRuntimeAnswers(stateRoot, flatMap, { runtime = null, matchesRuntime = null } = {}) {
  if (!stateRoot) return;
  const doc = readCanonicalDoc(stateRoot);
  const nextSessions = {};
  // Preserve sessions owned by other runtimes untouched.
  for (const [sid, entry] of Object.entries(doc.sessions)) {
    if (!entryMatchesRuntime(entry, runtime, matchesRuntime)) {
      nextSessions[sid] = entry;
    }
  }
  // Write current runtime's sessions into the canonical store.
  if (flatMap && typeof flatMap === 'object' && !Array.isArray(flatMap)) {
    for (const [sid, raw] of Object.entries(flatMap)) {
      if (!UUID.test(sid)) continue;
      const norm = normalizeStoredEntry(raw, runtime);
      if (norm) nextSessions[sid] = norm;
    }
  }
  writeCanonicalDoc(stateRoot, { version: 2, sessions: nextSessions });
}

function parseTimestampMs(raw) {
  if (typeof raw === 'string' && raw) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  return null;
}

// Normalizes SSE agent_binding_updated, agent_session_lease_updated, GET /session-bindings, or /roster payloads.
function normalizeUpdates(updates, { liveIds = new Set(), matchesRuntime = null } = {}) {
  const items = [];
  if (!updates || typeof updates !== 'object') return items;

  if (Array.isArray(updates.recipients)) {
    for (const row of updates.recipients) {
      if (!row || typeof row !== 'object' || row.retired === true) continue;
      if (row.runtime && typeof matchesRuntime === 'function' && !matchesRuntime(row.runtime)) continue;
      const agentId = isValidAgentId(row.id) ? row.id : null;
      if (!agentId) continue;
      const explicitSid = typeof row.linkedSessionId === 'string' && UUID.test(row.linkedSessionId)
        ? row.linkedSessionId
        : (typeof row.sessionId === 'string' && UUID.test(row.sessionId) ? row.sessionId : null);
      const agentName = cleanName(row.name || row.displayName || row.agentName);
      const hostSessionId = cleanHostSessionId(row.hostSessionId || row.linkedHostSessionId);
      if (explicitSid && explicitSid !== agentId) {
        items.push({ sessionId: explicitSid, agentId, agentName, hostSessionId, runtime: row.runtime || null, unbound: false, at: null, leaseEpoch: null, expiresAt: null, foreignRuntime: false });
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
        if (liveIds.has(sid)) {
          items.push({ sessionId: sid, agentId, agentName, hostSessionId, runtime: row.runtime || null, unbound: false, at: null, leaseEpoch: null, expiresAt: null, foreignRuntime: false });
        }
      }
    }
    return items;
  }

  const list = Array.isArray(updates)
    ? updates
    : (Array.isArray(updates.bindings)
      ? updates.bindings
      : (Array.isArray(updates.leases) ? updates.leases : [updates]));

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const rawRuntime = typeof raw.runtime === 'string' && raw.runtime.trim() ? raw.runtime.trim().toLowerCase() : null;
    const foreignRuntime = Boolean(rawRuntime && typeof matchesRuntime === 'function' && !matchesRuntime(rawRuntime));
    const sessionId = typeof raw.sessionId === 'string' && UUID.test(raw.sessionId) ? raw.sessionId : null;
    const agentId = isValidAgentId(raw.agentId) ? raw.agentId : null;
    const hostSessionId = cleanHostSessionId(raw.hostSessionId || raw.linkedHostSessionId);
    const leaseEpoch = raw.leaseEpoch != null && Number.isFinite(Number(raw.leaseEpoch)) ? Number(raw.leaseEpoch) : null;
    const expiresAt = raw.expiresAt != null && Number.isFinite(Number(raw.expiresAt)) && Number(raw.expiresAt) > 0 ? Number(raw.expiresAt) : null;
    const at = parseTimestampMs(raw.at);
    const isUnbind = raw.released === true || raw.agentId === null || raw.unbound === true || raw.action === 'unbind' || raw.action === 'removed' || raw.action === 'release';

    if (isUnbind) {
      if (sessionId || agentId) {
        items.push({ sessionId, agentId, agentName: null, hostSessionId: null, runtime: rawRuntime, unbound: true, at, leaseEpoch, expiresAt, foreignRuntime });
      }
      continue;
    }

    if (foreignRuntime) {
      // Another runtime acquired the active session lease for this agentId: evict any stale binding owned by this runtime.
      if (agentId) {
        items.push({ sessionId, agentId, agentName: cleanName(raw.agentName), hostSessionId, runtime: rawRuntime, unbound: false, at, leaseEpoch, expiresAt, foreignRuntime: true });
      }
      continue;
    }

    if (!sessionId || !agentId || agentId === sessionId) continue;
    items.push({
      sessionId,
      agentId,
      agentName: cleanName(raw.agentName),
      hostSessionId,
      runtime: rawRuntime,
      unbound: false,
      at,
      leaseEpoch,
      expiresAt,
      foreignRuntime: false,
    });
  }
  return items;
}

function highestEpochForAgent(known, agentId) {
  let max = -1;
  for (const entry of Object.values(known)) {
    if (entry && entry.agentId === agentId && Number.isFinite(entry.leaseEpoch) && entry.leaseEpoch > max) {
      max = entry.leaseEpoch;
    }
  }
  return max;
}

function applyNormalizedBindingsToMap(known, items, nowMs, { defaultRuntime = null } = {}) {
  let changed = false;
  const updatedAgentIds = new Set();
  const batchSessionsByAgent = new Map();
  for (const item of items) {
    if (!item.unbound && !item.foreignRuntime && item.agentId && item.sessionId) {
      let set = batchSessionsByAgent.get(item.agentId);
      if (!set) { set = new Set(); batchSessionsByAgent.set(item.agentId, set); }
      set.add(item.sessionId);
    }
  }

  for (const item of items) {
    // Reject stale lease epochs when a newer leaseEpoch is already stored for the same agent.
    if (item.leaseEpoch !== null && item.agentId) {
      const currentMax = highestEpochForAgent(known, item.agentId);
      if (currentMax >= 0 && item.leaseEpoch < currentMax) continue;
    }

    if (item.unbound) {
      if (item.sessionId && Object.prototype.hasOwnProperty.call(known, item.sessionId)) {
        const oldEntry = known[item.sessionId];
        if (item.leaseEpoch !== null && Number.isFinite(oldEntry?.leaseEpoch) && item.leaseEpoch < oldEntry.leaseEpoch) continue;
        if (isValidAgentId(oldEntry?.agentId)) updatedAgentIds.add(oldEntry.agentId);
        delete known[item.sessionId];
        changed = true;
      } else if (!item.sessionId && item.agentId) {
        for (const [sid, entry] of Object.entries(known)) {
          if (entry && entry.agentId === item.agentId) {
            if (item.leaseEpoch !== null && Number.isFinite(entry.leaseEpoch) && item.leaseEpoch < entry.leaseEpoch) continue;
            delete known[sid];
            updatedAgentIds.add(item.agentId);
            changed = true;
          }
        }
      }
      continue;
    }

    if (item.foreignRuntime) {
      // Cross-runtime lease handoff: evict this runtime's stale session(s) for agentId.
      for (const [priorSid, priorEntry] of Object.entries(known)) {
        if (priorEntry && priorEntry.agentId === item.agentId) {
          delete known[priorSid];
          updatedAgentIds.add(item.agentId);
          changed = true;
        }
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
    const nextName = item.agentName || (prev && prev.agentId === item.agentId ? cleanName(prev.agentName) : null);
    const nextRuntime = item.runtime || (prev && prev.agentId === item.agentId ? prev.runtime : null) || defaultRuntime || null;
    const nextHostSessionId = cleanHostSessionId(item.hostSessionId) || (prev && prev.agentId === item.agentId ? cleanHostSessionId(prev.hostSessionId) : null);
    const nextBoundAt = item.at || (prev && prev.agentId === item.agentId && Number.isFinite(prev.boundAtMs) ? prev.boundAtMs : 0);
    const nextEpoch = item.leaseEpoch !== null ? item.leaseEpoch : (prev && prev.agentId === item.agentId && Number.isFinite(prev.leaseEpoch) ? prev.leaseEpoch : null);
    const nextExpires = item.expiresAt !== null ? item.expiresAt : (prev && prev.agentId === item.agentId && Number.isFinite(prev.expiresAt) ? prev.expiresAt : null);

    const sameAgent = prev && prev.agentId === item.agentId;
    const sameName = !nextName || prev?.agentName === nextName;
    const sameHostSessionId = !nextHostSessionId || prev?.hostSessionId === nextHostSessionId;
    const sameEpoch = nextEpoch === null || prev?.leaseEpoch === nextEpoch;
    const sameExpires = nextExpires === null || prev?.expiresAt === nextExpires;
    const sameBoundAt = !item.at || prev?.boundAtMs === nextBoundAt;
    const sameRuntime = !nextRuntime || prev?.runtime === nextRuntime;

    if (!sameAgent || !sameName || !sameHostSessionId || !sameEpoch || !sameExpires || !sameBoundAt || !sameRuntime) {
      known[item.sessionId] = {
        agentId: item.agentId,
        ...(nextRuntime ? { runtime: nextRuntime } : {}),
        ...(nextName ? { agentName: nextName } : {}),
        ...(nextHostSessionId ? { hostSessionId: nextHostSessionId } : {}),
        ...(nextBoundAt > 0 ? { boundAtMs: nextBoundAt } : {}),
        ...(nextEpoch !== null ? { leaseEpoch: nextEpoch } : {}),
        ...(nextExpires !== null ? { expiresAt: nextExpires } : {}),
        at: Math.max(nowMs, item.at || 0),
      };
      changed = true;
      updatedAgentIds.add(item.agentId);
    }
  }
  return { changed, updatedAgentIds };
}

module.exports = {
  CANONICAL_FILE,
  LEGACY_FILES,
  bindingsFile,
  readCanonicalDoc,
  writeCanonicalDoc,
  readRuntimeAnswers,
  writeRuntimeAnswers,
  normalizeUpdates,
  applyNormalizedBindingsToMap,
  isValidAgentId,
  cleanHostSessionId,
};
