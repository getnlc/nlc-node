'use strict';
// BUIL-2026-11-29-10 P3: the one Central connection the receiver speaks with. central-connect writes each desktop agent's Central installation credential
// under that agent's own config root (<root>/nlc-central-v2/credentials/nlc-central-installation.json); the plug names its root (desktop.configRoot).
// The first usable credential on this computer is the connection. Node names no runtime here: the plugs found in the plugs folder say where to look.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { listPlugs, loadPlug } = require('./plug-registry.cjs');
const HEX64 = /^[a-f0-9]{64}$/;
function normalize(value) {
  if (!value || typeof value !== 'object') return null;
  const installationToken = value.installationToken || value.runtimeInstallationToken;
  if (typeof installationToken !== 'string' || !installationToken || !HEX64.test(String(value.localPrincipalDigest || '')) || typeof value.runtimeExchangeUrl !== 'string' || !value.runtimeExchangeUrl) return null;
  return { ...value, installationToken, runtimeInstallationToken: installationToken };
}
function findMailCredential({ homeDir = os.homedir(), plugsDirs, env = process.env } = {}) {
  for (const plug of listPlugs({ plugsDirs })) {
    let root;
    try { const mod = loadPlug(plug.file); if (!mod || !mod.desktop || typeof mod.desktop.configRoot !== 'function') continue; root = mod.desktop.configRoot({ homeDir, env }); } catch { continue; }
    if (typeof root !== 'string' || !root) continue;
    try {
      const found = normalize(JSON.parse(fs.readFileSync(path.join(root, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'), 'utf8')));
      if (found) return found;
    } catch { /* this plug has no connection yet */ }
  }
  return null;
}
module.exports = { findMailCredential };
