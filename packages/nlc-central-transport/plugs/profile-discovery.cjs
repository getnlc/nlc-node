'use strict';
// Cross-platform discovery of custom profile roots, credentials, and hook directories
// (including ~/.nlc-* profiles and settings.json hook env under clean LaunchAgent environments).
// Uses Node built-ins only; zero network calls, zero timers.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_NLC_PROFILE_DIRS = 64;
const MAX_SETTINGS_BYTES = 512 * 1024;
const MAX_CREDENTIAL_CANDIDATES = 16;
const MAX_WORKING_CREDENTIALS = 32;
const ENV_KEYS = Object.freeze(['NLC_CENTRAL_CREDENTIAL_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']);
const AUTH_REJECTION_RE = /\b(?:source_credential_invalid|local_principal_mismatch|not_entitled|entitlement_inactive|unauthorized|invalid_token|installation_revoked|revoked)\b/i;

const workingCredentialKeys = new Set();

function credentialKey(cred) {
  if (!cred || typeof cred !== 'object') return null;
  if (typeof cred.exchangeUrl !== 'string' || !cred.exchangeUrl) return null;
  if (typeof cred.token !== 'string' || !cred.token) return null;
  if (typeof cred.digest !== 'string' || !cred.digest) return null;
  return cred.exchangeUrl + '\0' + cred.token + '\0' + cred.digest;
}

function rememberWorkingCredential(cred) {
  const key = credentialKey(cred);
  if (!key) return;
  workingCredentialKeys.delete(key);
  workingCredentialKeys.add(key);
  while (workingCredentialKeys.size > MAX_WORKING_CREDENTIALS) {
    workingCredentialKeys.delete(workingCredentialKeys.values().next().value);
  }
}

function forgetWorkingCredential(cred) {
  const key = credentialKey(cred);
  if (!key) return;
  workingCredentialKeys.delete(key);
}

function _resetWorkingCredentialCache() {
  workingCredentialKeys.clear();
}

function isAuthRejection(status, bodyText) {
  if (status === 401) return true;
  if (status !== 403) return false;
  if (typeof bodyText !== 'string' || !bodyText.trim()) return false;
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === 'object') {
      const fields = [parsed.error, parsed.reason, parsed.code, parsed.message].filter((v) => typeof v === 'string');
      if (fields.some((f) => AUTH_REJECTION_RE.test(f))) return true;
      return false;
    }
  } catch { /* inspect raw text below */ }
  return AUTH_REJECTION_RE.test(bodyText);
}

function normalizeDirPath(raw, homeDir) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!value || value.length > 512 || /[\r\n\0]/.test(value)) return null;
  if (value === '~') value = homeDir;
  else if (value.startsWith('~/') || value.startsWith('~\\')) value = path.join(homeDir, value.slice(2));
  if (!path.isAbsolute(value)) return null;
  const resolved = path.resolve(value);
  // Reject explicit parent-traversal segments from untrusted strings.
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value)) return null;
  return resolved;
}

function safeIsDir(dirPath) {
  try { return fs.statSync(dirPath).isDirectory(); } catch { return false; }
}

function safeIsFile(filePath) {
  try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

function addUniquePath(list, seen, candidate) {
  if (!candidate) return;
  const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  if (seen.has(key)) return;
  seen.add(key);
  list.push(candidate);
}

function scanNlcHomeDirs(homeDir) {
  const found = [];
  if (!homeDir || !safeIsDir(homeDir)) return found;
  let entries;
  try { entries = fs.readdirSync(homeDir, { withFileTypes: true }); } catch { return found; }
  const names = entries
    .filter((entry) => entry && typeof entry.name === 'string' && entry.name.startsWith('.nlc-') && entry.name.length > 5)
    .map((entry) => entry.name)
    .sort();
  for (const name of names) {
    if (found.length >= MAX_NLC_PROFILE_DIRS) break;
    const full = path.join(homeDir, name);
    try {
      const lstat = fs.lstatSync(full);
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) continue;
      found.push(full);
    } catch { /* skip unreadable */ }
  }
  return found;
}

function extractEnvFromString(text, homeDir, out) {
  if (typeof text !== 'string' || !text) return;
  const pattern = /\b(NLC_CENTRAL_CREDENTIAL_DIR|CLAUDE_CONFIG_DIR|CODEX_HOME)\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'`;|&]+))/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const key = match[1];
    const rawVal = match[2] || match[3] || match[4] || '';
    const norm = normalizeDirPath(rawVal, homeDir);
    if (norm) out[key].push(norm);
  }
}

function walkSettingsValue(value, homeDir, out, depth = 0) {
  if (depth > 8 || value == null) return;
  if (typeof value === 'string') {
    extractEnvFromString(value, homeDir, out);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walkSettingsValue(item, homeDir, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (ENV_KEYS.includes(k) && typeof v === 'string') {
        const norm = normalizeDirPath(v, homeDir);
        if (norm) out[k].push(norm);
      } else {
        walkSettingsValue(v, homeDir, out, depth + 1);
      }
    }
  }
}

function extractEnvDirsFromSettingsFile(filePath, { homeDir = os.homedir() } = {}) {
  const out = { NLC_CENTRAL_CREDENTIAL_DIR: [], CLAUDE_CONFIG_DIR: [], CODEX_HOME: [] };
  if (!filePath || !safeIsFile(filePath)) return out;
  try {
    const st = fs.statSync(filePath);
    if (st.size > MAX_SETTINGS_BYTES) return out;
    const doc = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    walkSettingsValue(doc, homeDir, out, 0);
  } catch { /* ignore malformed or unreadable settings */ }
  return out;
}

function rootFromCredentialDir(credDir) {
  if (!credDir) return null;
  const base = path.basename(credDir).toLowerCase();
  if (base === 'credentials') {
    const parent = path.dirname(credDir);
    if (path.basename(parent).toLowerCase() === 'nlc-central-v2') return path.dirname(parent);
    return parent;
  }
  return credDir;
}

function discoverSettingsHints({ homeDir = os.homedir(), env = process.env, nlcDirs = null } = {}) {
  const combined = { NLC_CENTRAL_CREDENTIAL_DIR: [], CLAUDE_CONFIG_DIR: [], CODEX_HOME: [] };
  const candidateFiles = [];
  const seenFiles = new Set();
  const addFile = (f) => addUniquePath(candidateFiles, seenFiles, f);

  if (env.CLAUDE_CONFIG_DIR) {
    const norm = normalizeDirPath(env.CLAUDE_CONFIG_DIR, homeDir);
    if (norm) addFile(path.join(norm, 'settings.json'));
  }
  addFile(path.join(homeDir, '.claude', 'settings.json'));
  if (env.CODEX_HOME) {
    const norm = normalizeDirPath(env.CODEX_HOME, homeDir);
    if (norm) addFile(path.join(norm, 'hooks.json'));
  }
  addFile(path.join(homeDir, '.codex', 'hooks.json'));
  for (const dir of (nlcDirs || scanNlcHomeDirs(homeDir))) {
    addFile(path.join(dir, 'settings.json'));
  }

  for (const file of candidateFiles) {
    const found = extractEnvDirsFromSettingsFile(file, { homeDir });
    for (const key of ENV_KEYS) combined[key].push(...found[key]);
  }
  return combined;
}

function discoverProfileRoots({ homeDir = os.homedir(), env = process.env } = {}) {
  const roots = [];
  const seen = new Set();
  const nlcDirs = scanNlcHomeDirs(homeDir);
  const hints = discoverSettingsHints({ homeDir, env, nlcDirs });

  // 1. Explicit environment variables
  if (env.CLAUDE_CONFIG_DIR) addUniquePath(roots, seen, normalizeDirPath(env.CLAUDE_CONFIG_DIR, homeDir));
  if (env.CODEX_HOME) addUniquePath(roots, seen, normalizeDirPath(env.CODEX_HOME, homeDir));
  if (env.NLC_CENTRAL_CREDENTIAL_DIR) {
    const norm = normalizeDirPath(env.NLC_CENTRAL_CREDENTIAL_DIR, homeDir);
    if (norm) addUniquePath(roots, seen, rootFromCredentialDir(norm));
  }

  // 2. Standard home roots
  addUniquePath(roots, seen, path.join(homeDir, '.claude'));
  addUniquePath(roots, seen, path.join(homeDir, '.codex'));
  addUniquePath(roots, seen, path.join(homeDir, '.gemini', 'config'));

  // 3. Settings hook env hints
  for (const dir of hints.CLAUDE_CONFIG_DIR) addUniquePath(roots, seen, dir);
  for (const dir of hints.CODEX_HOME) addUniquePath(roots, seen, dir);
  for (const dir of hints.NLC_CENTRAL_CREDENTIAL_DIR) addUniquePath(roots, seen, rootFromCredentialDir(dir));

  // 4. Custom ~/.nlc-* profile directories
  for (const dir of nlcDirs) addUniquePath(roots, seen, dir);

  return roots;
}

function discoverCredentialDirs({ homeDir = os.homedir(), env = process.env } = {}) {
  const dirs = [];
  const seen = new Set();
  const nlcDirs = scanNlcHomeDirs(homeDir);
  const hints = discoverSettingsHints({ homeDir, env, nlcDirs });

  // Direct credential dirs from env or settings.json first
  if (env.NLC_CENTRAL_CREDENTIAL_DIR) {
    const norm = normalizeDirPath(env.NLC_CENTRAL_CREDENTIAL_DIR, homeDir);
    if (norm) {
      addUniquePath(dirs, seen, norm);
      addUniquePath(dirs, seen, path.join(norm, 'nlc-central-v2', 'credentials'));
    }
  }
  for (const dir of hints.NLC_CENTRAL_CREDENTIAL_DIR) {
    addUniquePath(dirs, seen, dir);
    addUniquePath(dirs, seen, path.join(dir, 'nlc-central-v2', 'credentials'));
  }

  // Standard and discovered profile roots -> <root>/nlc-central-v2/credentials
  for (const root of discoverProfileRoots({ homeDir, env })) {
    addUniquePath(dirs, seen, path.join(root, 'nlc-central-v2', 'credentials'));
  }
  return dirs;
}

function discoverAgentRecordFiles({ homeDir = os.homedir(), env = process.env, extraFiles = [] } = {}) {
  const files = [];
  const seen = new Set();
  for (const extra of extraFiles) {
    const norm = normalizeDirPath(extra, homeDir);
    if (norm) addUniquePath(files, seen, norm);
  }
  for (const dir of discoverCredentialDirs({ homeDir, env })) {
    addUniquePath(files, seen, path.join(dir, 'agent-records.json'));
  }
  return files;
}

function discoverInstallationCredentialFiles({ homeDir = os.homedir(), env = process.env, extraFiles = [] } = {}) {
  const files = [];
  const seen = new Set();
  for (const extra of extraFiles) {
    const norm = normalizeDirPath(extra, homeDir);
    if (norm) addUniquePath(files, seen, norm);
  }
  for (const dir of discoverCredentialDirs({ homeDir, env })) {
    addUniquePath(files, seen, path.join(dir, 'nlc-central-installation.json'));
  }
  return files;
}

function discoverClaudeConfigDirs({ homeDir = os.homedir(), env = process.env } = {}) {
  const dirs = [];
  const seen = new Set();
  const nlcDirs = scanNlcHomeDirs(homeDir);
  const hints = discoverSettingsHints({ homeDir, env, nlcDirs });

  if (env.CLAUDE_CONFIG_DIR) addUniquePath(dirs, seen, normalizeDirPath(env.CLAUDE_CONFIG_DIR, homeDir));
  addUniquePath(dirs, seen, path.join(homeDir, '.claude'));
  for (const dir of hints.CLAUDE_CONFIG_DIR) addUniquePath(dirs, seen, dir);
  for (const dir of nlcDirs) {
    if (
      safeIsDir(path.join(dir, 'sessions')) ||
      safeIsDir(path.join(dir, 'projects')) ||
      safeIsFile(path.join(dir, 'settings.json')) ||
      safeIsDir(path.join(dir, 'nlc-central-v2', 'credentials'))
    ) {
      addUniquePath(dirs, seen, dir);
    }
  }
  return dirs;
}

function explicitEnvCredentialFiles({ homeDir = os.homedir(), env = process.env } = {}) {
  const explicit = new Set();
  const addFile = (file) => {
    if (!file) return;
    explicit.add(process.platform === 'win32' ? file.toLowerCase() : file);
  };
  if (env.NLC_CENTRAL_CREDENTIAL_DIR) {
    const norm = normalizeDirPath(env.NLC_CENTRAL_CREDENTIAL_DIR, homeDir);
    if (norm) {
      addFile(path.join(norm, 'nlc-central-installation.json'));
      addFile(path.join(norm, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'));
    }
  }
  if (env.CLAUDE_CONFIG_DIR) {
    const norm = normalizeDirPath(env.CLAUDE_CONFIG_DIR, homeDir);
    if (norm) addFile(path.join(norm, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'));
  }
  if (env.CODEX_HOME) {
    const norm = normalizeDirPath(env.CODEX_HOME, homeDir);
    if (norm) addFile(path.join(norm, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'));
  }
  return explicit;
}

function readInstallationCredentials(where = {}) {
  const homeDir = where.homeDir || os.homedir();
  const env = where.env || process.env;
  const files = discoverInstallationCredentialFiles({ ...where, homeDir, env });
  const explicitFiles = explicitEnvCredentialFiles({ homeDir, env });
  const seenKeys = new Set();
  const explicitGroup = [];
  const fallbackGroup = [];

  for (const file of files) {
    if (explicitGroup.length + fallbackGroup.length >= MAX_CREDENTIAL_CANDIDATES) break;
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!doc || typeof doc !== 'object') continue;
    const exchangeUrl = doc.runtimeExchangeUrl || doc.NLC_CENTRAL_RUNTIME_EXCHANGE_URL;
    const token = doc.installationToken || doc.runtimeInstallationToken || doc.NLC_CENTRAL_INSTALLATION_TOKEN;
    const digest = doc.localPrincipalDigest || doc.NLC_CENTRAL_INSTALLATION_PRINCIPAL_DIGEST;
    if (typeof exchangeUrl !== 'string' || !exchangeUrl || typeof token !== 'string' || !token || typeof digest !== 'string' || !digest) {
      continue;
    }
    const entry = { exchangeUrl, token, digest };
    const key = credentialKey(entry);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const fileKey = process.platform === 'win32' ? file.toLowerCase() : file;
    if (explicitFiles.has(fileKey)) explicitGroup.push({ entry, key });
    else fallbackGroup.push({ entry, key });
  }

  let orderedFallback = fallbackGroup;
  if (workingCredentialKeys.size > 0 && fallbackGroup.length > 1) {
    const recency = [...workingCredentialKeys];
    const promoted = [];
    const rest = [];
    for (const item of fallbackGroup) {
      const rank = recency.indexOf(item.key);
      if (rank >= 0) promoted.push({ item, rank });
      else rest.push(item);
    }
    if (promoted.length > 0) {
      promoted.sort((a, b) => b.rank - a.rank);
      orderedFallback = [...promoted.map((p) => p.item), ...rest];
    }
  }

  return [...explicitGroup, ...orderedFallback].map((item) => item.entry);
}

module.exports = {
  discoverProfileRoots,
  discoverCredentialDirs,
  discoverAgentRecordFiles,
  discoverInstallationCredentialFiles,
  discoverClaudeConfigDirs,
  extractEnvDirsFromSettingsFile,
  scanNlcHomeDirs,
  readInstallationCredentials,
  rememberWorkingCredential,
  forgetWorkingCredential,
  _resetWorkingCredentialCache,
  isAuthRejection,
};
