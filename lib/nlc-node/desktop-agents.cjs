'use strict';
// BUIL-2026-11-29-10 P3: the desktop agents a computer can wake. Node holds no runtime names: each plug in the plugs folder may list its own agents
// (desktop.agents) with the command that wakes each one, and Node puts them on the Doorbell under that plug's name. Nothing here runs on a timer: it
// runs when the receiver starts and whenever the receiver asks for its directory or rings an agent (that is, when a post arrives).
const { listPlugs, loadPlug } = require('./plug-registry.cjs');

function createDesktopAgentSync({ doorbell, homeDir, env = process.env, plugsDirs, stateRoot, platform = process.platform, now = Date.now, windowMs = 2000 } = {}) {
  if (!doorbell) return Object.freeze({ sync() {}, wrap: (value) => value });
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
    for (const plug of listPlugs({ plugsDirs })) {
      const rows = agentsOf(plug);
      if (!rows) continue;
      const known = signatures.get(plug.name) || new Map();
      const now = new Map();
      for (const row of rows) {
        const signature = JSON.stringify([row.command, row.args || [], row.env || null, row.sessionId || null, row.displayName || null, row.receiptFile || null, row.mailCapabilities || null]);
        now.set(row.agentId, signature);
        if (known.get(row.agentId) === signature && doorbell.registered(row.agentId)) continue;
        try {
          doorbell.register({ agentId: row.agentId, command: row.command, args: row.args || [], cwd: row.cwd, env: row.env, timeoutMs: row.timeoutMs, plug: plug.name, sessionId: row.sessionId, displayName: row.displayName, receiptFile: row.receiptFile, mailCapabilities: row.mailCapabilities });
        } catch { now.delete(row.agentId); }
      }
      // What this plug registered before and no longer lists (including entries left from an earlier run) goes off the Doorbell.
      for (const entry of doorbell.list()) if (entry.plug === plug.name && !now.has(entry.agentId)) doorbell.unregister({ agentId: entry.agentId });
      signatures.set(plug.name, now);
    }
  }
  let lastAt = null;
  function wrap(raw) {
    return Object.freeze({
      ...raw,
      // A burst of asks (one per post and per agent check) is answered from one read of the plug; the first ask after the window reads again.
      list() { if (lastAt === null || now() - lastAt >= windowMs) { sync(); lastAt = now(); } return raw.list(); },
      ring(body) { sync(); lastAt = now(); return raw.ring(body); },
    });
  }
  return Object.freeze({ sync, wrap });
}

module.exports = { createDesktopAgentSync };
