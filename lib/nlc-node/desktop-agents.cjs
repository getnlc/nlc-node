'use strict';
// the desktop agents a computer can wake. Node holds no runtime names: each plug in the plugs folder may list its own agents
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

function createDesktopAgentSync({ doorbell, homeDir, env = process.env, plugsDirs, stateRoot, platform = process.platform, now = Date.now, windowMs = 5000, requireDiscovery = false, onRegisterError } = {}) {
  if (!doorbell) {
    return Object.freeze({
      sync() {},
      wrap: (value) => value,
      refreshRegistrations: async () => {},
      applyBindingUpdates: () => false,
      unboundSessionIds: () => [],
      unboundSessions: () => [],
      hasUnboundSessions: () => false,
      plugLabel: (name) => String(name || 'Runtime'),
      detectLocalWakeConflicts: () => [],
      reconcileWakeConflict: () => ({ ok: true, changed: false }),
      sessionWatchDirs: () => [],
      inspectSessionState: async () => null,
      registrationErrors: () => [],
    });
  }
  const MAX_REGISTER_ERRORS = 256;
  const signatures = new Map(); // plug name -> agentId -> signature of what was registered
  const resolved = new Map();
  const registerErrors = new Map(); // agentId -> { agentId, plug, message, at }
  const wakePlugs = () => {
    const shipped = globalThis.__NLC_NODE_WAKE_PROVIDERS__;
    return listPlugs({plugsDirs}).filter(plug => !shipped || shipped.includes(plug.name));
  };
  async function refreshRegistrations(id) {
    let updated = false;
    for (const plug of wakePlugs()) {
      try {
        const runtime = loadPlug(plug.file).desktop;
        if (!runtime?.resolveRegistrations) continue;
        const rows = await runtime.resolveRegistrations({homeDir,env,stateRoot,id});
        if (rows) { resolved.set(plug.name, rows); updated = true; }
      } catch { /* an offline provider cannot supply a new registration */ }
    }
    return updated;
  }
  function agentsOf(plug) {
    let mod;
    try { mod = loadPlug(plug.file); } catch { return null; }
    if (!mod || !mod.desktop) return null;
    const discoverFn = typeof mod.desktop.driver?.discover === 'function'
      ? mod.desktop.driver.discover
      : (typeof mod.desktop.agents === 'function' ? mod.desktop.agents : null);
    if (!discoverFn) return null;
    try {
      const rows = discoverFn({ homeDir, env, platform, stateRoot, resolved: resolved.get(plug.name) });
      return Array.isArray(rows) ? rows.filter((row) => row && typeof row.agentId === 'string' && typeof row.command === 'string') : null;
    } catch { return null; /* a plug that fails keeps what it had on the Doorbell */ }
  }
  // Saved records are migration inputs. Only an installed runtime can supply an executable.
  const active = new Map();
  const selfRegistered = new Map(); // agentId -> runtime (admitted independently of plug discovery; never pruned by plug sync)
  if (typeof doorbell.list === 'function') {
    for (const entry of doorbell.list({ verifiedOnly: true })) {
      if (entry && entry.selfRegistered === true && entry.mode === 'webhook') {
        selfRegistered.set(entry.agentId, entry.runtime || entry.plug || 'self');
      }
    }
  }
  const FORBIDDEN_REGISTER_KEYS = new Set(['command', 'args', 'cwd', 'env', 'shell']);
  async function registerDiscovered(body) {
    const id = body.agentId;
    if (typeof id !== 'string' || !id.trim() || Object.keys(body).some(k => k !== 'agentId')) {
      throw Object.assign(new Error('For registration send only agentId. Link the conversation in its runtime first.'), {status:400});
    }
    await refreshRegistrations(id);
    sync();
    if (!active.has(id)) throw Object.assign(new Error('Link the agent to its conversation in the installed runtime, then retry registration.'), {status:400});
    return {ok:true, agentId:id};
  }
  function registerSelf(body) {
    if (typeof doorbell.registerSelf !== 'function') {
      throw Object.assign(new Error('self_register_unavailable'), { status: 503 });
    }
    const result = doorbell.registerSelf(body);
    selfRegistered.set(result.agentId, result.runtime);
    active.delete(result.agentId);
    registerErrors.delete(result.agentId);
    return result;
  }
  async function registerDoorbell(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw Object.assign(new Error('invalid_request'), { status: 400 });
    }
    const keys = Object.keys(body);
    for (const key of keys) {
      if (FORBIDDEN_REGISTER_KEYS.has(key)) {
        throw Object.assign(new Error('For registration send only agentId (discovered) or runtime, chatAnchor, and mode/transport (self-register); command, args, cwd, env, and shell are forbidden.'), {
          status: 400,
          body: { ok: false, error: 'forbidden_registration_field', hint: 'Registration does not accept command, args, cwd, env, or shell fields.' },
        });
      }
    }
    if (keys.length === 0 || (keys.length === 1 && keys[0] === 'agentId')) {
      return registerDiscovered(body);
    }
    const hasSelfIntent = body.runtime !== undefined && (body.mode !== undefined || body.transport !== undefined);
    if (!hasSelfIntent) {
      throw Object.assign(new Error('For registration send only agentId (discovered) or runtime, chatAnchor, and mode/transport (self-register).'), {
        status: 400,
        body: { ok: false, error: 'invalid_registration_payload', hint: 'Send only { agentId } for discovered runtimes, or { agentId, runtime, chatAnchor, mode } for universal self-registration.' },
      });
    }
    return registerSelf(body);
  }
  function sync() {
    const currentByAgent = new Map(doorbell.list().map((entry) => [entry.agentId, entry]));
    const succeededPlugs = new Set();
    const winners = new Map(); // agentId -> { plugName, row, rankMs }
    const plugs = wakePlugs();
    const pending = new Set();
    const owners = [];
    if (requireDiscovery) {
      for (const plug of plugs) {
        try {
          const { desktop } = loadPlug(plug.file);
          const claims = typeof desktop?.driver?.claimsWake === 'function'
            ? desktop.driver.claimsWake
            : (typeof desktop?.claimsWake === 'function' ? desktop.claimsWake : null);
          if (claims) owners.push({ plug, claims });
        } catch { /* unavailable runtimes supply no new registrations */ }
      }
    }
    for (const plug of plugs) {
      if (owners.some(owner => owner.plug.name !== plug.name && owner.claims(plug.name))) continue;
      const rows = agentsOf(plug);
      if (!rows) continue;
      succeededPlugs.add(plug.name);
      const runtime = requireDiscovery ? loadPlug(plug.file).desktop : null;
      const completeCheck = runtime && (typeof runtime.driver?.completeWake === 'function'
        ? runtime.driver.completeWake
        : (typeof runtime.completeWake === 'function' ? runtime.completeWake : null));
      for (const row of rows) {
        if (requireDiscovery && (typeof row.sessionId !== 'string' || !row.sessionId.trim() ||
          row.sessionId.length > 200 || row.sessionId !== row.sessionId.trim() ||
          (completeCheck && !completeCheck(row)))) {
          pending.add(row.agentId);
          continue;
        }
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
    for (const [id, name] of active) {
      if (succeededPlugs.has(name) || !plugs.some(p=>p.name===name) || !doorbell.matchesRegistration(id)) active.delete(id);
    }
    for (const id of [...selfRegistered.keys()]) {
      if (!doorbell.matchesRegistration(id)) selfRegistered.delete(id);
    }
    const nextSignatures = new Map();
    for (const plugName of succeededPlugs) nextSignatures.set(plugName, new Map());
    for (const [agentId, { plugName, row }] of winners) {
      if (selfRegistered.has(agentId)) {
        registerErrors.delete(agentId);
        continue;
      }
      const known = signatures.get(plugName) || new Map();
      const nowMap = nextSignatures.get(plugName);
      const signature = JSON.stringify([row.command, row.args || [], row.env || null, row.cwd, row.timeoutMs, row.sessionId || null, row.displayName || null, row.receiptFile || null, row.mailCapabilities || null]);
      nowMap.set(agentId, signature);
      const current = currentByAgent.get(agentId);
      if (known.get(agentId) === signature && current && current.plug === plugName &&
          (requireDiscovery ? doorbell.matchesRegistration(agentId) : doorbell.registered(agentId))) {
        active.set(agentId, plugName);
        registerErrors.delete(agentId);
        continue;
      }
      try {
        doorbell.register({ agentId: row.agentId, command: row.command, args: row.args || [], cwd: row.cwd, env: row.env, timeoutMs: row.timeoutMs, plug: plugName, sessionId: row.sessionId, displayName: row.displayName, receiptFile: row.receiptFile, mailCapabilities: row.mailCapabilities });
        active.set(agentId, plugName);
        registerErrors.delete(agentId);
      } catch (err) {
        nowMap.delete(agentId);
        const message = err && typeof err.message === 'string' && err.message ? err.message : String(err);
        const prev = registerErrors.get(agentId);
        const record = { agentId, plug: plugName, message, at: now() };
        if (!prev && registerErrors.size >= MAX_REGISTER_ERRORS) {
          const oldestKey = registerErrors.keys().next().value;
          if (oldestKey !== undefined) registerErrors.delete(oldestKey);
        }
        registerErrors.set(agentId, record);
        if (!prev || prev.plug !== plugName || prev.message !== message) {
          console.error('[nlc-node] doorbell.register failed for ' + agentId + ' (plug=' + plugName + '): ' + message);
        }
        if (typeof onRegisterError === 'function') {
          try { onRegisterError({ ...record }); } catch { /* isolate callback errors */ }
        }
      }
    }
    for (const [agentId, rec] of [...registerErrors.entries()]) {
      if (selfRegistered.has(agentId) || !plugs.some((p) => p.name === rec.plug) || (succeededPlugs.has(rec.plug) && !winners.has(agentId))) {
        registerErrors.delete(agentId);
      }
    }
    // What a succeeded plug registered before and no longer owns (including entries left from an earlier run) goes off the Doorbell.
    // Self-registered entries are never pruned by plug discovery sync.
    for (const entry of doorbell.list()) {
      if (entry.selfRegistered === true || selfRegistered.has(entry.agentId)) continue;
      if (succeededPlugs.has(entry.plug) && !pending.has(entry.agentId) && !winners.has(entry.agentId)) doorbell.unregister({ agentId: entry.agentId });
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
  function plugLabel(plugName) {
    const clean = typeof plugName === 'string' ? plugName.trim() : '';
    if (!clean) return 'Runtime';
    for (const plug of listPlugs({ plugsDirs })) {
      if (plug.name !== clean) continue;
      try {
        const mod = loadPlug(plug.file);
        if (mod && mod.desktop && typeof mod.desktop.label === 'string' && mod.desktop.label.trim()) {
          return mod.desktop.label.trim();
        }
      } catch { /* fallback below */ }
    }
    return clean.split(/[-_]+/).filter(Boolean).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
  }
  function unboundSessions() {
    const out = [];
    const seen = new Set();
    for (const plug of listPlugs({ plugsDirs })) {
      let mod;
      try { mod = loadPlug(plug.file); } catch { continue; }
      if (!mod || !mod.desktop || typeof mod.desktop.unboundSessionIds !== 'function') continue;
      const runtimeLabel = typeof mod.desktop.label === 'string' && mod.desktop.label.trim()
        ? mod.desktop.label.trim()
        : plugLabel(plug.name);
      try {
        const found = mod.desktop.unboundSessionIds({ homeDir, env, platform, stateRoot });
        if (Array.isArray(found)) {
          for (const id of found) {
            if (typeof id !== 'string' || !id) continue;
            const key = plug.name + '\0' + id;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ sessionId: id, plug: plug.name, runtimeLabel });
          }
        }
      } catch { /* isolate plug errors */ }
    }
    return out;
  }
  function unboundSessionIds() {
    return [...new Set(unboundSessions().map((item) => item.sessionId))];
  }
  function detectLocalWakeConflicts({ activeAgents = [] } = {}) {
    const conflicts = [];
    for (const plug of listPlugs({ plugsDirs })) {
      let mod;
      try { mod = loadPlug(plug.file); } catch { continue; }
      if (!mod || !mod.desktop || typeof mod.desktop.detectWakeConflicts !== 'function') continue;
      try {
        const found = mod.desktop.detectWakeConflicts({ homeDir, env, platform, stateRoot, activeAgents });
        if (Array.isArray(found)) {
          for (const item of found) if (item && typeof item === 'object') conflicts.push(item);
        }
      } catch { /* isolate plug errors */ }
    }
    return conflicts;
  }
  function reconcileWakeConflict({ plug: targetPlug = '', agentId, sessionId } = {}) {
    let anyChanged = false;
    for (const plug of listPlugs({ plugsDirs })) {
      if (targetPlug && plug.name !== targetPlug) continue;
      let mod;
      try { mod = loadPlug(plug.file); } catch { continue; }
      if (!mod || !mod.desktop || typeof mod.desktop.reconcileWakeConflict !== 'function') continue;
      try {
        const res = mod.desktop.reconcileWakeConflict({ homeDir, env, platform, stateRoot, agentId, sessionId });
        if (res && res.changed === true) anyChanged = true;
      } catch { /* isolate plug errors */ }
    }
    if (anyChanged) {
      sync();
      lastAt = now();
    }
    return { ok: true, changed: anyChanged };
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
      if (!mod || !mod.desktop) continue;
      if (typeof mod.desktop.driver?.inspect === 'function') {
        try {
          const inspected = await mod.desktop.driver.inspect({ homeDir, env, platform, stateRoot, agentId, sessionId: effectiveSessionId, receiptFile });
          if (inspected && typeof inspected === 'object') {
            const alive = inspected.alive !== undefined ? Boolean(inspected.alive) : inspected.sessionAlive !== false;
            const busy = alive && (inspected.busy === true || inspected.status === 'busy' || inspected.sessionStatus === 'busy' || (Boolean(inspected.isBusy) && inspected.isIdle !== true));
            const idle = alive && !busy && inspected.idle !== false && inspected.status !== 'unknown';
            return { alive, busy, idle };
          }
        } catch { /* fall through to legacy inspector */ }
      }
      if (typeof mod.desktop.inspectSessions !== 'function') continue;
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
        const idle = alive && !busy && matched.isIdle !== false && matched.idle !== false && matched.status !== 'unknown' && matched.sessionStatus !== 'unknown';
        return { alive, busy, idle };
      } catch {
        continue;
      }
    }
    return null;
  }
  function wrap(raw) {
    const visible = () => raw.list({ verifiedOnly: requireDiscovery }).filter(row => {
      if (!requireDiscovery) return true;
      if (row.selfRegistered === true && selfRegistered.has(row.agentId)) return true;
      return active.get(row.agentId) === row.plug;
    });
    const isAdmitted = (agentId) => {
      if (!requireDiscovery) return raw.registered(agentId);
      return (selfRegistered.has(agentId) || active.has(agentId)) && raw.matchesRegistration(agentId);
    };
    return Object.freeze({
      ...raw,
      ...(requireDiscovery ? { register: registerDoorbell } : {}),
      registerSelf,
      unregister(body) {
        const id = String(body?.agentId || '');
        selfRegistered.delete(id);
        active.delete(id);
        registerErrors.delete(id);
        return raw.unregister(body);
      },
      // Hot paths (receipt lookup, proof checks) read the cached Doorbell snapshot without forcing a plug scan.
      listCached() { return visible(); },
      // A burst of asks (one per post and per agent check) is answered from one read of the plug; the first ask after the window reads again.
      list() { if (lastAt === null || now() - lastAt >= windowMs) { sync(); lastAt = now(); } return visible(); },
      ring(body) {
        if (!selfRegistered.has(body?.agentId)) {
          sync(); lastAt = now();
        }
        if (requireDiscovery && !isAdmitted(body?.agentId)) {
          throw Object.assign(new Error('Link this agent to its conversation in the installed runtime before waking it.'), {status:404});
        }
        return raw.ring(body);
      },
      openStream(request, response, params) {
        const id = typeof params?.agentId === 'string' ? params.agentId.trim() : '';
        if (requireDiscovery && id && !isAdmitted(id)) {
          throw Object.assign(new Error('agent_not_registered'), {
            status: 404,
            body: { ok: false, error: 'agent_not_registered', hint: 'Register the agent with POST /v1/doorbell/register before opening its stream.' },
          });
        }
        return raw.openStream(request, response, params);
      },
      selfTest(body) {
        const id = typeof body?.agentId === 'string' ? body.agentId.trim() : '';
        if (requireDiscovery && id && !isAdmitted(id)) {
          throw Object.assign(new Error('agent_not_registered'), {
            status: 404,
            body: { ok: false, error: 'agent_not_registered', hint: 'Register the agent before running a doorbell self-test.' },
          });
        }
        return raw.selfTest(body);
      },
    });
  }
  return Object.freeze({ sync, wrap, refreshRegistrations, registerDiscovered, registerSelf, registerDoorbell, applyBindingUpdates, unboundSessionIds, unboundSessions, hasUnboundSessions, plugLabel, detectLocalWakeConflicts, reconcileWakeConflict, sessionWatchDirs, inspectSessionState, registrationErrors: () => [...registerErrors.values()].map((record) => ({ ...record })) });
}

module.exports = { createDesktopAgentSync };
