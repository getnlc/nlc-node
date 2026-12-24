'use strict';
// BUIL-2026-11-29-10 P3: the desktop agents a computer can wake. Node holds no runtime names: each plug in the plugs folder may list its own agents
// (desktop.agents) with the command that wakes each one, and Node puts them on the Doorbell under that plug's name. Nothing here runs on a timer: it
// runs when the receiver starts and whenever the receiver asks for its directory or rings an agent (that is, when a post arrives).
const fs = require('node:fs');
const path = require('node:path');
const { listPlugs, loadPlug } = require('./plug-registry.cjs');
const SESSION_UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function sessionIdFromReceiptFile(receiptFile) {
  if (typeof receiptFile !== 'string' || !receiptFile.endsWith('.jsonl')) return null;
  const base = path.basename(receiptFile, '.jsonl');
  return SESSION_UUID_RE.test(base) ? base : null;
}

// A live session and a compatibility wrapper can advertise the very same
// transcript. Only prefer a native session when both records identify it.
function sameTranscriptSession(native, wrapper) {
  return Boolean(native.sessionId && !wrapper.sessionId && native.receiptFile &&
    native.receiptFile === wrapper.receiptFile &&
    sessionIdFromReceiptFile(wrapper.receiptFile) === native.sessionId);
}

function activityRank(row) {
  let best = 0;
  if (typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt)) best = Math.max(best, row.updatedAt);
  else if (typeof row.updatedAt === 'string' && row.updatedAt) {
    const parsed = Date.parse(row.updatedAt);
    if (Number.isFinite(parsed)) best = Math.max(best, parsed);
  }
  if (typeof row.receiptFile === 'string' && row.receiptFile) {
    try {
      const mtime = fs.statSync(row.receiptFile).mtimeMs;
      if (Number.isFinite(mtime)) best = Math.max(best, mtime);
    } catch { /* absent */ }
    try {
      const wal = fs.statSync(row.receiptFile + '-wal');
      if (wal.size > 0 && Number.isFinite(wal.mtimeMs)) best = Math.max(best, wal.mtimeMs);
    } catch { /* absent */ }
  }
  return best;
}

function createDesktopAgentSync({ doorbell, homeDir, env = process.env, plugsDirs, stateRoot, platform = process.platform, now = Date.now, windowMs = 5000 } = {}) {
  if (!doorbell) {
    return Object.freeze({
      sync() {},
      wrap: (value) => value,
      applyBindingUpdates: () => false,
      unboundSessionIds: () => [],
      hasUnboundSessions: () => false,
      sessionWatchDirs: () => [],
      inspectSessionState: async () => null,
    });
  }
  const signatures = new Map(); // plug name -> agentId -> signature of what was registered
  function agentsOf(plug) {
    let mod;
    try { mod = loadPlug(plug.file); } catch { return null; }
    if (!mod || !mod.desktop || typeof mod.desktop.agents !== 'function') return null;
    try {
      const rows = mod.desktop.agents({ homeDir, env, platform, stateRoot });
      return Array.isArray(rows) ? rows.filter((row) => row && typeof row.agentId === 'string' && typeof row.command === 'string') : null;
    } catch { return null; /* a plug that fails keeps what it had on the Doorbell */ }
  }
  function sync() {
    const currentByAgent = new Map(doorbell.list().map((entry) => [entry.agentId, entry]));
    const succeededPlugs = new Set();
    const winners = new Map(); // agentId -> { plugName, row, rankMs }
    for (const plug of listPlugs({ plugsDirs })) {
      const rows = agentsOf(plug);
      if (!rows) continue;
      succeededPlugs.add(plug.name);
      for (const row of rows) {
        const rankMs = activityRank(row);
        const existing = winners.get(row.agentId);
        if (!existing) {
          winners.set(row.agentId, { plugName: plug.name, row, rankMs });
          continue;
        }
        const currentOwner = currentByAgent.get(row.agentId)?.plug || null;
        const preferBound = sameTranscriptSession(row, existing.row);
        const keepBound = sameTranscriptSession(existing.row, row);
        const preferCurrent = currentOwner === plug.name && currentOwner !== existing.plugName;
        if (rankMs > existing.rankMs || (rankMs === existing.rankMs && (preferBound || (!keepBound && preferCurrent)))) {
          winners.set(row.agentId, { plugName: plug.name, row, rankMs });
        }
      }
    }
    const nextSignatures = new Map();
    for (const plugName of succeededPlugs) nextSignatures.set(plugName, new Map());
    for (const [agentId, { plugName, row }] of winners) {
      const known = signatures.get(plugName) || new Map();
      const nowMap = nextSignatures.get(plugName);
      const signature = JSON.stringify([row.command, row.args || [], row.env || null, row.sessionId || null, row.displayName || null, row.receiptFile || null, row.mailCapabilities || null]);
      nowMap.set(agentId, signature);
      const current = currentByAgent.get(agentId);
      if (known.get(agentId) === signature && current && current.plug === plugName && doorbell.registered(agentId)) continue;
      try {
        doorbell.register({ agentId: row.agentId, command: row.command, args: row.args || [], cwd: row.cwd, env: row.env, timeoutMs: row.timeoutMs, plug: plugName, sessionId: row.sessionId, displayName: row.displayName, receiptFile: row.receiptFile, mailCapabilities: row.mailCapabilities });
      } catch { nowMap.delete(agentId); }
    }
    // What a succeeded plug registered before and no longer owns (including entries left from an earlier run) goes off the Doorbell.
    for (const entry of doorbell.list()) {
      if (succeededPlugs.has(entry.plug) && !winners.has(entry.agentId)) doorbell.unregister({ agentId: entry.agentId });
    }
    for (const [plugName, nowMap] of nextSignatures) signatures.set(plugName, nowMap);
    if (typeof doorbell.pruneStale === 'function') {
      try { doorbell.pruneStale(); } catch { /* best effort */ }
    }
  }
  let lastAt = null;
  function applyBindingUpdates(updates, { now: nowFn = now } = {}) {
    if (!updates) return false;
    let anyChanged = false;
    for (const plug of listPlugs({ plugsDirs })) {
      let mod;
      try { mod = loadPlug(plug.file); } catch { continue; }
      if (!mod || !mod.desktop || typeof mod.desktop.applyBindingUpdates !== 'function') continue;
      try {
        const res = mod.desktop.applyBindingUpdates({ homeDir, env, platform, stateRoot, updates, now: nowFn });
        if (res === true || (res && res.changed === true)) anyChanged = true;
      } catch { /* isolate plug errors */ }
    }
    if (anyChanged) {
      sync();
      lastAt = now();
    }
    return anyChanged;
  }
  function unboundSessionIds() {
    const ids = [];
    for (const plug of listPlugs({ plugsDirs })) {
      let mod;
      try { mod = loadPlug(plug.file); } catch { continue; }
      if (!mod || !mod.desktop || typeof mod.desktop.unboundSessionIds !== 'function') continue;
      try {
        const found = mod.desktop.unboundSessionIds({ homeDir, env, platform, stateRoot });
        if (Array.isArray(found)) {
          for (const id of found) if (typeof id === 'string' && id) ids.push(id);
        }
      } catch { /* isolate plug errors */ }
    }
    return [...new Set(ids)];
  }
  function hasUnboundSessions() {
    return unboundSessionIds().length > 0;
  }
  function sessionWatchDirs() {
    const dirs = [];
    for (const plug of listPlugs({ plugsDirs })) {
      let mod;
      try { mod = loadPlug(plug.file); } catch { continue; }
      if (!mod || !mod.desktop || typeof mod.desktop.sessionWatchDirs !== 'function') continue;
      try {
        const found = mod.desktop.sessionWatchDirs({ homeDir, env, platform, stateRoot });
        if (Array.isArray(found)) {
          for (const dir of found) if (typeof dir === 'string' && dir) dirs.push(dir);
        }
      } catch { /* isolate plug errors */ }
    }
    return [...new Set(dirs)];
  }
  async function inspectSessionState({ agentId, sessionId, plug: plugName, receiptFile } = {}) {
    const effectiveSessionId = (typeof sessionId === 'string' && sessionId) ? sessionId : sessionIdFromReceiptFile(receiptFile);
    const installed = listPlugs({ plugsDirs });
    const exact = plugName ? installed.find((item) => item.name === plugName) : null;
    // The wrapper may have no inspector. Consult only the plug that now
    // owns its exact agent and transcript, never an unrelated session.
    const current = exact && agentId && receiptFile && effectiveSessionId
      ? doorbell.list().find(row => row.agentId === agentId && row.receiptFile === receiptFile &&
          row.sessionId === effectiveSessionId && row.plug !== plugName)
      : null;
    const owner = current && installed.find(item => item.name === current.plug);
    const candidates = exact ? (owner ? [exact, owner] : [exact]) : installed;
    for (const plug of candidates) {
      let mod;
      try { mod = loadPlug(plug.file); } catch { continue; }
      if (!mod || !mod.desktop || typeof mod.desktop.inspectSessions !== 'function') continue;
      try {
        const rows = await mod.desktop.inspectSessions({ homeDir, env, platform, stateRoot });
        if (!Array.isArray(rows)) continue;
        const nonSub = rows.filter((row) => row && !row.isSubagent);
        const matched = (agentId ? nonSub.find((row) => row.agentId === agentId) : null)
          || (effectiveSessionId ? nonSub.find((row) => row.sessionId === effectiveSessionId) : null)
          || null;
        if (!matched) continue;
        const alive = matched.sessionAlive !== false;
        const busy = alive && (matched.sessionStatus === 'busy' || (Boolean(matched.isBusy) && matched.isIdle !== true));
        const idle = alive && !busy;
        return { alive, busy, idle };
      } catch {
        continue;
      }
    }
    return null;
  }
  function wrap(raw) {
    return Object.freeze({
      ...raw,
      // Hot paths (receipt lookup, proof checks) read the cached Doorbell snapshot without forcing a plug scan.
      listCached() { return raw.list(); },
      // A burst of asks (one per post and per agent check) is answered from one read of the plug; the first ask after the window reads again.
      list() { if (lastAt === null || now() - lastAt >= windowMs) { sync(); lastAt = now(); } return raw.list(); },
      ring(body) { sync(); lastAt = now(); return raw.ring(body); },
    });
  }
  return Object.freeze({ sync, wrap, applyBindingUpdates, unboundSessionIds, hasUnboundSessions, sessionWatchDirs, inspectSessionState });
}

module.exports = { createDesktopAgentSync };
