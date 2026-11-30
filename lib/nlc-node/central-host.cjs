'use strict';
// BUIL-2026-11-29-10 P3b-3: Node attaches Central callers by asking each plug in the plugs folder to attach its own runtime's hooks.
// Which runtimes exist, where their settings live and how their hooks are patched is each plug's business, never Node's.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listPlugs, loadPlug } = require('./plug-registry.cjs');
const MARKER = 'nlc-node-central-client:v1';

// Plugs that can attach hooks to their runtime's existing Central caller.
function attachablePlugs({ plugsDirs } = {}) {
  const out = [];
  for (const plug of listPlugs({ plugsDirs })) {
    let mod;
    try { mod = loadPlug(plug.file); } catch { continue; }
    if (typeof mod?.attach === 'function') out.push({ name: plug.name, attach: mod.attach });
  }
  return out;
}

function configureCentralClients({
  homeDir = os.homedir(), stateRoot, programDir = path.dirname(process.execPath),
  coreExecutable = path.join(programDir, 'NLC Node Host.exe'), corePrefixArguments = [], plugsDirs,
} = {}) {
  if (!stateRoot) throw Error('Use the existing Node state directory.');
  const counts = {}, changedFiles = [];
  for (const plug of attachablePlugs({ plugsDirs })) {
    const result = plug.attach({ homeDir, stateRoot, programDir, coreExecutable, corePrefixArguments });
    // A refusal that carries no caller count means the plug found unreadable settings and left them unchanged: stop, change nothing more.
    if (result?.ok === false && result.count === undefined) return { ok: false, message: result.message, counts };
    counts[plug.name] = result?.count || 0;
    for (const file of result?.changedFiles || []) changedFiles.push(file);
  }
  if (!Object.values(counts).some(count => count > 0)) return { ok: false, message: 'No supported existing Central caller was found. The existing bridge remains selected.', counts };
  return { ok: true, counts, changedFiles, message: 'Existing Central callers are attached. The shared node/legacy switch selects their path.' };
}
module.exports = { configureCentralClients, attachablePlugs, MARKER };
