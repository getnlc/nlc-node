'use strict';
// Runtime-agnostic uninstall cleanup for NLC Node.
// Removes local OpenSky MCP registrations and delegates hook removal to each plug's detach() routine.
// Holds zero runtime names or runtime-specific paths.

const os = require('node:os');
const path = require('node:path');
const { resolveStateRoot } = require('./local-state.cjs');
const { listPlugs, defaultPlugsDirs, loadPlug } = require('./plug-registry.cjs');
const { unregisterLocalOpenskyMcp } = require('./opensky-mcp-register.cjs');

function cleanupWiredHooks({
  stateRoot = resolveStateRoot(),
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  nodeDir = '',
  plugsDirs = null,
  executablePath = '',
} = {}) {
  const effectiveNodeDir = nodeDir || (executablePath ? path.dirname(executablePath) : path.dirname(process.execPath));
  const dirs = plugsDirs || defaultPlugsDirs({ nodeDir: effectiveNodeDir });

  const openskyMcp = unregisterLocalOpenskyMcp({
    stateRoot,
    homeDir,
    env,
    platform,
    nodeDir: effectiveNodeDir,
    plugsDirs: dirs,
    executablePath,
  });

  const hooks = [];
  for (const plug of listPlugs({ plugsDirs: dirs })) {
    let mod;
    try {
      mod = loadPlug(plug.file);
    } catch (err) {
      hooks.push({ plug: plug.name, ok: false, skipped: true, reason: 'load_failed', error: err && err.message ? String(err.message) : 'load_failed' });
      continue;
    }
    const detachFn = typeof mod?.detach === 'function'
      ? mod.detach
      : (typeof mod?.desktop?.detach === 'function' ? mod.desktop.detach : null);
    if (!detachFn) continue;
    try {
      const outcome = detachFn({ stateRoot, homeDir, env, platform });
      hooks.push({ plug: plug.name, ...(outcome && typeof outcome === 'object' ? outcome : { ok: true }) });
    } catch (err) {
      hooks.push({ plug: plug.name, ok: false, error: err && err.message ? String(err.message) : 'detach_failed' });
    }
  }

  const ok = Boolean(openskyMcp && openskyMcp.ok !== false) && hooks.every((h) => h.ok !== false);
  return { ok, openskyMcp, hooks };
}

module.exports = { cleanupWiredHooks };
