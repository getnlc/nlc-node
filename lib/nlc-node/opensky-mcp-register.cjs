'use strict';
// Runtime-agnostic local OpenSky MCP registrar.
// Discovers installed runtime plugs via plug-registry.cjs and delegates MCP registration/unregistration
// to each plug's desktop.registerOpenskyMcp / desktop.unregisterOpenskyMcp hook.
// Holds zero runtime names or runtime-specific paths.

const os = require('node:os');
const path = require('node:path');
const { resolveStateRoot } = require('./local-state.cjs');
const { listPlugs, defaultPlugsDirs, loadPlug } = require('./plug-registry.cjs');

const PACKAGED_HOST_PATTERN = /^NLC Node Host(\.exe)?$/i;

function isPackagedHostExecutable(executablePath = process.execPath) {
  if (typeof executablePath !== 'string' || !executablePath.trim()) return false;
  const normalized = executablePath.trim().replace(/\\/g, '/');
  const base = path.posix.basename(normalized);
  return PACKAGED_HOST_PATTERN.test(base);
}

function resolveHostExecutable({ executablePath = '', allowNonPackaged = false } = {}) {
  const explicit = typeof executablePath === 'string' ? executablePath.trim() : '';
  if (explicit) {
    return (allowNonPackaged || isPackagedHostExecutable(explicit)) ? explicit : '';
  }
  if (isPackagedHostExecutable(process.execPath)) {
    return process.execPath;
  }
  return '';
}

function registerLocalOpenskyMcp({
  stateRoot = resolveStateRoot(),
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  nodeDir = '',
  plugsDirs = null,
  executablePath = '',
  allowNonPackaged = Boolean(executablePath),
} = {}) {
  const resolvedExecutable = resolveHostExecutable({ executablePath, allowNonPackaged });
  if (!resolvedExecutable) {
    return {
      ok: true,
      skipped: true,
      reason: 'not_packaged_host',
      executablePath: '',
      results: [],
    };
  }

  const effectiveNodeDir = nodeDir || path.dirname(resolvedExecutable || process.execPath);
  const dirs = plugsDirs || defaultPlugsDirs({ nodeDir: effectiveNodeDir });
  const results = [];
  for (const plug of listPlugs({ plugsDirs: dirs })) {
    let mod;
    try {
      mod = loadPlug(plug.file);
    } catch (err) {
      results.push({ plug: plug.name, ok: false, skipped: true, reason: 'load_failed', error: err && err.message ? String(err.message) : 'load_failed' });
      continue;
    }
    if (!mod || !mod.desktop || typeof mod.desktop.registerOpenskyMcp !== 'function') continue;
    try {
      const outcome = mod.desktop.registerOpenskyMcp({
        executablePath: resolvedExecutable,
        stateRoot,
        homeDir,
        env,
        platform,
      });
      results.push({ plug: plug.name, ...(outcome && typeof outcome === 'object' ? outcome : { ok: true }) });
    } catch (err) {
      results.push({ plug: plug.name, ok: false, error: err && err.message ? String(err.message) : 'register_failed' });
    }
  }

  return {
    ok: true,
    skipped: false,
    executablePath: resolvedExecutable,
    results,
  };
}

function unregisterLocalOpenskyMcp({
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
  const results = [];
  for (const plug of listPlugs({ plugsDirs: dirs })) {
    let mod;
    try {
      mod = loadPlug(plug.file);
    } catch (err) {
      results.push({ plug: plug.name, ok: false, skipped: true, reason: 'load_failed', error: err && err.message ? String(err.message) : 'load_failed' });
      continue;
    }
    if (!mod || !mod.desktop || typeof mod.desktop.unregisterOpenskyMcp !== 'function') continue;
    try {
      const outcome = mod.desktop.unregisterOpenskyMcp({
        stateRoot,
        homeDir,
        env,
        platform,
      });
      results.push({ plug: plug.name, ...(outcome && typeof outcome === 'object' ? outcome : { ok: true }) });
    } catch (err) {
      results.push({ plug: plug.name, ok: false, error: err && err.message ? String(err.message) : 'unregister_failed' });
    }
  }

  return {
    ok: true,
    results,
  };
}

module.exports = {
  isPackagedHostExecutable,
  resolveHostExecutable,
  registerLocalOpenskyMcp,
  unregisterLocalOpenskyMcp,
};
