'use strict';
// Finds the installation's Central connection credential across plugs and custom profile roots.
// Node core names no runtime here: plugs declare their roots/credential files, and generic ~/.nlc-* profiles are scanned as fallback.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { listPlugs, loadPlug } = require('./plug-registry.cjs');
const HEX64 = /^[a-f0-9]{64}$/;
const MAX_PROFILE_DIRS = 64;
const MAX_CREDENTIAL_CANDIDATES = 16;

function normalize(value) {
  if (!value || typeof value !== 'object') return null;
  const installationToken = value.installationToken || value.runtimeInstallationToken;
  if (typeof installationToken !== 'string' || !installationToken || !HEX64.test(String(value.localPrincipalDigest || '')) || typeof value.runtimeExchangeUrl !== 'string' || !value.runtimeExchangeUrl) return null;
  return { ...value, installationToken, runtimeInstallationToken: installationToken };
}

function tryReadCredential(file) {
  if (typeof file !== 'string' || !file) return null;
  try {
    return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

function customProfileCredentialFiles({ homeDir = os.homedir(), env = process.env } = {}) {
  const candidates = [];
  const seen = new Set();
  const add = (file) => {
    if (typeof file !== 'string' || !file || !path.isAbsolute(file)) return;
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(file);
  };
  if (typeof env.NLC_CENTRAL_CREDENTIAL_DIR === 'string' && env.NLC_CENTRAL_CREDENTIAL_DIR.trim()) {
    const dir = env.NLC_CENTRAL_CREDENTIAL_DIR.trim();
    add(path.join(dir, 'nlc-central-installation.json'));
    add(path.join(dir, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'));
  }
  try {
    const entries = fs.readdirSync(homeDir, { withFileTypes: true })
      .filter((entry) => entry && typeof entry.name === 'string' && entry.name.startsWith('.nlc-') && entry.name.length > 5)
      .map((entry) => entry.name)
      .sort()
      .slice(0, MAX_PROFILE_DIRS);
    for (const name of entries) {
      const full = path.join(homeDir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        add(path.join(full, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'));
      } catch { /* skip unreadable */ }
    }
  } catch { /* home unreadable */ }
  return candidates;
}

function explicitEnvCredentialFiles({ env = process.env } = {}) {
  const candidates = [];
  const seen = new Set();
  const add = (file) => {
    if (typeof file !== 'string' || !file || !path.isAbsolute(file)) return;
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(file);
  };
  if (typeof env.NLC_CENTRAL_CREDENTIAL_DIR === 'string' && env.NLC_CENTRAL_CREDENTIAL_DIR.trim()) {
    const dir = env.NLC_CENTRAL_CREDENTIAL_DIR.trim();
    add(path.join(dir, 'nlc-central-installation.json'));
    add(path.join(dir, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'));
  }
  return candidates;
}

function findMailCredentials({ homeDir = os.homedir(), plugsDirs, env = process.env, platform = process.platform } = {}) {
  const triedFiles = new Set();
  const seenCreds = new Set();
  const results = [];
  const attempt = (file) => {
    if (results.length >= MAX_CREDENTIAL_CANDIDATES) return;
    if (typeof file !== 'string' || !file) return;
    const fileKey = process.platform === 'win32' ? file.toLowerCase() : file;
    if (triedFiles.has(fileKey)) return;
    triedFiles.add(fileKey);
    const found = tryReadCredential(file);
    if (!found) return;
    const credKey = found.runtimeExchangeUrl + '\0' + found.installationToken + '\0' + found.localPrincipalDigest;
    if (seenCreds.has(credKey)) return;
    seenCreds.add(credKey);
    results.push(found);
  };

  for (const file of explicitEnvCredentialFiles({ env })) {
    attempt(file);
  }
  for (const plug of listPlugs({ plugsDirs })) {
    if (results.length >= MAX_CREDENTIAL_CANDIDATES) break;
    let mod;
    try { mod = loadPlug(plug.file); } catch { continue; }
    if (!mod || !mod.desktop) continue;
    if (typeof mod.desktop.configRoot === 'function') {
      try {
        const root = mod.desktop.configRoot({ homeDir, platform, env });
        if (typeof root === 'string' && root) {
          attempt(path.join(root, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'));
        }
      } catch { /* ignore */ }
    }
    if (Array.isArray(mod.desktop.companions)) {
      for (const companion of mod.desktop.companions) {
        if (!companion || typeof companion.configRoot !== 'function') continue;
        try {
          const root = companion.configRoot({ homeDir, platform, env });
          if (typeof root === 'string' && root) {
            attempt(path.join(root, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'));
          }
        } catch { /* ignore */ }
      }
    }
    if (typeof mod.desktop.credentialFile === 'function') {
      try {
        attempt(mod.desktop.credentialFile({ homeDir, env }));
      } catch { /* ignore */ }
    }
    if (typeof mod.desktop.credentialFiles === 'function') {
      try {
        const list = mod.desktop.credentialFiles({ homeDir, env });
        if (Array.isArray(list)) {
          for (const file of list) attempt(file);
        }
      } catch { /* ignore */ }
    }
  }
  for (const file of customProfileCredentialFiles({ homeDir, env })) {
    attempt(file);
  }
  return results;
}

function findMailCredential(options = {}) {
  return findMailCredentials(options)[0] || null;
}

module.exports = { findMailCredential, findMailCredentials, customProfileCredentialFiles };
