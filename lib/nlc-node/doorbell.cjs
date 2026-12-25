'use strict';
// BUIL-2026-11-29-10 P3b-1: NLC Node's sixth port, the Doorbell. A runtime's plug registers the command that wakes one of
// its idle agents; ringing runs that command once with the wake packet {agentId, message, metadata?, payload?} on its stdin.
// Node holds no runtime names: what the command does is the plug's own business (packages/nlc-central-transport/plugs).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const PLUG_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const MAIL_MODES = new Set(['agentmail', 'memo']);
const shortText = (value) => typeof value === 'string' && value.trim() && value.length <= 200 ? value.trim() : null;
function bad(message, status = 400) { return Object.assign(new Error(message), { status }); }

function createDoorbell({ stateRoot, spawnImpl = spawn, maxTimeoutMs = 60000, now = Date.now, staleGraceMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  if (typeof stateRoot !== 'string' || !stateRoot) throw new Error('NLC Node state root required for the doorbell.');
  const file = path.join(stateRoot, 'doorbell.json');
  function load() {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      return value && value.agents && typeof value.agents === 'object' && !Array.isArray(value.agents) ? value : { agents: {} };
    } catch (error) {
      if (error.code === 'ENOENT') return { agents: {} };
      throw error;
    }
  }
  // Read-only asks (list, registered, ring) are answered from the last read while the file is unchanged (size and modified time), not re-parsed per ask.
  let cache = null;
  function loadShared() {
    let key;
    try { const stat = fs.statSync(file); key = stat.ino + ':' + stat.size + ':' + stat.mtimeMs; } catch { cache = null; return load(); }
    if (cache && cache.key === key) return cache.value;
    const value = load(); cache = { key, value }; return value;
  }
  function save(value) {
    cache = null;
    fs.mkdirSync(stateRoot, { recursive: true });
    const temporary = file + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temporary, file);
  }
  function entryFingerprint(entry) {
    if (!entry || typeof entry !== 'object') return '';
    const { updatedAt: _ignored, ...rest } = entry;
    return JSON.stringify(rest);
  }
  const registeredHere = new Map();
  function matchesRegistration(agentId) {
    const entry = loadShared().agents[agentId];
    return Boolean(entry && registeredHere.get(agentId) === entryFingerprint(entry));
  }
  function register({ agentId, command, args = [], cwd, env, timeoutMs, plug, sessionId, displayName, receiptFile, mailCapabilities } = {}) {
    if (!AGENT_ID.test(String(agentId || ''))) throw bad('The doorbell needs the agent id.');
    if (typeof command !== 'string' || !path.isAbsolute(command)) throw bad('The doorbell needs the wake command as an absolute path.');
    if (!Array.isArray(args) || args.some((argument) => typeof argument !== 'string')) throw bad('Doorbell args must be a list of strings.');
    if (cwd != null && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) throw bad('Doorbell cwd must be an absolute path.');
    if (plug != null && !PLUG_NAME.test(String(plug))) throw bad('Name the plug: lowercase letters, digits and dashes.');
    if (receiptFile != null && (typeof receiptFile !== 'string' || !path.isAbsolute(receiptFile))) throw bad('The record file of an agent must be an absolute path.');
    let cleanModes = null;
    if (mailCapabilities != null) {
      if (!Array.isArray(mailCapabilities) || !mailCapabilities.length || mailCapabilities.some((mode) => typeof mode !== 'string' || !MAIL_MODES.has(mode))) {
        throw bad('Doorbell mailCapabilities must be a non-empty list of agentmail or memo.');
      }
      cleanModes = [...new Set(mailCapabilities)];
    }
    const cleanEnv = {};
    if (env != null) {
      if (typeof env !== 'object' || Array.isArray(env)) throw bad('Doorbell env must be an object of NAME: text pairs.');
      for (const [name, value] of Object.entries(env)) {
        if (!ENV_NAME.test(name) || typeof value !== 'string') throw bad('Doorbell env must be an object of NAME: text pairs.');
        cleanEnv[name] = value;
      }
    }
    const limit = timeoutMs == null ? 30000 : Number(timeoutMs);
    if (!Number.isInteger(limit) || limit < 1000 || limit > maxTimeoutMs) throw bad('Doorbell timeoutMs must be between 1000 and ' + maxTimeoutMs + '.');
    const state = load();
    const existing = state.agents[agentId];
    const nowIso = new Date(now()).toISOString();
    const registeredAt = existing && typeof existing.registeredAt === 'string' && existing.registeredAt ? existing.registeredAt : nowIso;
    const nextEntry = { command, args, ...(cwd ? { cwd } : {}), env: cleanEnv, timeoutMs: limit, ...(plug ? { plug } : {}), ...(shortText(sessionId) ? { sessionId: shortText(sessionId) } : {}), ...(shortText(displayName) ? { displayName: shortText(displayName) } : {}), ...(receiptFile ? { receiptFile } : {}), ...(cleanModes ? { mailCapabilities: cleanModes } : {}), registeredAt };
    if (existing && entryFingerprint(existing) === entryFingerprint(nextEntry)) {
      registeredHere.set(agentId, entryFingerprint(existing));
      return { ok: true, agentId, unchanged: true };
    }
    state.agents[agentId] = { ...nextEntry, updatedAt: nowIso };
    save(state);
    registeredHere.set(agentId, entryFingerprint(nextEntry));
    return { ok: true, agentId };
  }
  // Safely prune stale entries whose receiptFile is missing on disk AND older than maxAgeMs (default 7 days).
  // Never drops active agents, recently registered entries, or entries without a receiptFile.
  function pruneStale({ maxAgeMs = staleGraceMs } = {}) {
    const state = load();
    const cutoff = now() - maxAgeMs;
    const pruned = [];
    for (const [agentId, entry] of Object.entries(state.agents)) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.receiptFile !== 'string' || !entry.receiptFile) continue;
      const updatedMs = Date.parse(String(entry.updatedAt || ''));
      const regMs = Date.parse(String(entry.registeredAt || ''));
      const stampMs = Math.max(Number.isFinite(updatedMs) ? updatedMs : -Infinity, Number.isFinite(regMs) ? regMs : -Infinity);
      if (!Number.isFinite(stampMs) || stampMs > cutoff) continue;
      if (fs.existsSync(entry.receiptFile)) continue;
      delete state.agents[agentId];
      pruned.push(agentId);
    }
    if (pruned.length) save(state);
    return { ok: true, pruned };
  }
  function unregister({ agentId } = {}) {
    const state = load();
    const removed = Object.prototype.hasOwnProperty.call(state.agents, String(agentId || ''));
    if (removed) { delete state.agents[agentId]; save(state); }
    registeredHere.delete(agentId);
    return { ok: true, agentId, removed };
  }
  function registered(agentId) { return Object.prototype.hasOwnProperty.call(loadShared().agents, String(agentId || '')); }
  // The agents this computer can wake, with the plug and session each registered (never the command or its env).
  function list({ verifiedOnly = false } = {}) {
    return Object.entries(loadShared().agents).filter(([id,entry]) =>
      !verifiedOnly || registeredHere.get(id) === entryFingerprint(entry)).map(([agentId, entry]) => ({ agentId, plug: entry.plug || null, sessionId: entry.sessionId || null, displayName: entry.displayName || null, ...(entry.receiptFile ? { receiptFile: entry.receiptFile } : {}), ...(Array.isArray(entry.mailCapabilities) && entry.mailCapabilities.length ? { mailCapabilities: entry.mailCapabilities } : {}), registeredAt: entry.registeredAt || null })); }
  function ring({ agentId, message, metadata, payload } = {}) {
    const entry = loadShared().agents[String(agentId || '')];
    if (!entry) throw bad('No doorbell is registered for this agent.', 404);
    if (typeof message !== 'string' || !message.trim()) throw bad('Ringing the doorbell needs the message to deliver.');
    const packet = JSON.stringify({ agentId, message, ...(metadata !== undefined ? { metadata } : {}), ...(payload !== undefined ? { payload } : {}) });
    return new Promise((resolve) => {
      let child;
      try {
        child = spawnImpl(entry.command, entry.args, { cwd: entry.cwd, env: { ...process.env, ...entry.env }, stdio: ['pipe', 'ignore', 'pipe'], shell: false, windowsHide: true, timeout: entry.timeoutMs });
      } catch (error) {
        return resolve({ ok: false, agentId, error: String(error?.message || error) });
      }
      let stderr = '';
      child.stderr?.on('data', (chunk) => { if (stderr.length < 2000) stderr += chunk; });
      child.on('error', (error) => resolve({ ok: false, agentId, error: String(error?.message || error) }));
      child.on('close', (code, signal) => resolve({ ok: code === 0, agentId, exitCode: code, ...(signal ? { signal } : {}), ...(code !== 0 && stderr ? { error: stderr.slice(0, 500) } : {}) }));
      child.stdin.on('error', () => {});
      child.stdin.end(packet);
    });
  }
  return Object.freeze({ register, unregister, ring, registered, matchesRegistration, list, pruneStale });
}

module.exports = { createDoorbell };
