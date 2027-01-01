'use strict';

// External Antigravity runtime plug for NLC Node's six fixed ports:
// maps Antigravity's native hook events <-> Node's five hook ports, auto-configures NLC Central MCP
// non-destructively when Antigravity is present, and lists the Antigravity workers the Doorbell can wake (desktop.agents).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deliverPort, ringDoorbell } = require('./plug-client.cjs');
const { upsertJsonMcpServer, removeJsonMcpServer, installCentralMcpFiles } = require('./mcp-config-util.cjs');
const { createRuntimeDriver, normalizeInspectResult } = require('./runtime-driver-contract.cjs');
const { discoverInstallationCredentialFiles } = require('./profile-discovery.cjs');

const NATIVE_TO_PORT = Object.freeze({
  PreInvocation: 'UserPromptSubmit',
  UserPromptSubmit: 'UserPromptSubmit',
  PreToolUse: 'PreToolUse',
  PostCompaction: 'PostCompaction',
  PostCompact: 'PostCompaction',
  Stop: 'Stop',
  SessionStart: 'SessionStart',
});

function toNodeEvent(nativeEventName, nativeInput = {}) {
  const port = NATIVE_TO_PORT[String(nativeEventName || '').trim()];
  if (!port) throw Object.assign(new Error('Unsupported Antigravity hook event: ' + nativeEventName), { status: 400 });
  const conversationId = String(nativeInput.conversationId || nativeInput.session_id || '').trim();
  const base = {
    hook_event_name: port,
    session_id: conversationId,
    ...(typeof nativeInput.cwd === 'string' ? { cwd: nativeInput.cwd } : {}),
    ...(typeof nativeInput.modelName === 'string' ? { model: nativeInput.modelName } : {}),
    ...(typeof nativeInput.invocationNum === 'number' ? { invocationNum: nativeInput.invocationNum } : {}),
  };
  const transcriptPath = typeof nativeInput.transcriptPath === 'string' && nativeInput.transcriptPath
    ? nativeInput.transcriptPath
    : (typeof nativeInput.transcript_path === 'string' && nativeInput.transcript_path ? nativeInput.transcript_path : '');
  if (transcriptPath) base.transcript_path = transcriptPath;
  if (port === 'UserPromptSubmit') {
    base.prompt = typeof nativeInput.lastUserInput === 'string' ? nativeInput.lastUserInput : String(nativeInput.prompt || '');
  }
  if (port === 'PreToolUse' && nativeInput.toolCall && typeof nativeInput.toolCall === 'object') {
    base.tool_name = nativeInput.toolCall.name || '';
    base.tool_input = nativeInput.toolCall.args || {};
  }
  if (port === 'Stop') {
    base.stop_hook_active = nativeInput.continuationActive === true || nativeInput.stop_hook_active === true || nativeInput.stopHookActive === true;
    const reply = typeof nativeInput.last_assistant_message === 'string' && nativeInput.last_assistant_message
      ? nativeInput.last_assistant_message
      : (typeof nativeInput.lastAssistantMessage === 'string' && nativeInput.lastAssistantMessage ? nativeInput.lastAssistantMessage : '');
    if (reply) base.last_assistant_message = reply;
  }
  return { port, input: base, host: conversationId ? { NLC_AGENT_ID: conversationId, NLC_SESSION_ID: conversationId } : {} };
}

const PENDING_CONTEXT_TTL_MS = 5 * 60 * 1000;
const PENDING_CONTEXT_MAX_BYTES = 32 * 1024;
const PENDING_CONTEXT_MAX_MEM = 256;
const SAFE_CONV_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const inMemoryPendingContext = new Map();

function safeConvKey(conversationId) {
  if (typeof conversationId !== 'string') return '';
  const trimmed = conversationId.trim();
  if (!trimmed || trimmed.includes('..') || !SAFE_CONV_KEY.test(trimmed)) return '';
  return trimmed;
}

function clampContextBytes(text, maxBytes = PENDING_CONTEXT_MAX_BYTES) {
  const str = String(text || '').trim();
  if (!str) return '';
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  let slice = buf.subarray(buf.length - maxBytes);
  let offset = 0;
  // Skip leading UTF-8 continuation bytes (10xxxxxx) so multi-byte characters are never split into U+FFFD.
  while (offset < slice.length && (slice[offset] & 0xc0) === 0x80) offset++;
  if (offset > 0) slice = slice.subarray(offset);
  return slice.toString('utf8').trim();
}

function resolvePendingContextDir(options = {}) {
  if (options && typeof options.pendingContextDir === 'string' && options.pendingContextDir.trim()) {
    return options.pendingContextDir.trim();
  }
  if (options && typeof options.artifactDirectoryPath === 'string' && options.artifactDirectoryPath.trim()) {
    return path.join(options.artifactDirectoryPath.trim(), '.nlc-pending-context');
  }
  return null;
}

function isSafePendingDir(dir) {
  try {
    const st = fs.lstatSync(dir);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    return Boolean(err && err.code === 'ENOENT');
  }
}

function isSafePendingFile(filePath, { allowMissing = false } = {}) {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch (err) {
    return allowMissing && Boolean(err && err.code === 'ENOENT');
  }
}

function stashPendingContext(conversationId, text, options = {}) {
  const key = safeConvKey(conversationId);
  const clean = typeof text === 'string' ? text.trim() : '';
  if (!key || !clean) return false;
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : PENDING_CONTEXT_TTL_MS;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : PENDING_CONTEXT_MAX_BYTES;
  if (options.pendingContextStore && typeof options.pendingContextStore.stash === 'function') {
    options.pendingContextStore.stash(key, clampContextBytes(clean, maxBytes));
    return true;
  }
  const dir = resolvePendingContextDir(options);
  if (dir) {
    if (!isSafePendingDir(dir)) return false;
    const filePath = path.join(dir, key + '.json');
    if (!isSafePendingFile(filePath, { allowMissing: true })) return false;
    let existing = '';
    try {
      const prev = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (prev && typeof prev.text === 'string' && Number.isFinite(prev.updatedAt) && nowMs - prev.updatedAt <= ttlMs) {
        existing = prev.text.trim();
      }
    } catch { /* absent or expired */ }
    const combined = existing && existing !== clean ? existing + '\n\n' + clean : clean;
    const bounded = clampContextBytes(combined, maxBytes);
    let tmp = null;
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (!isSafePendingDir(dir) || !isSafePendingFile(filePath, { allowMissing: true })) return false;
      tmp = filePath + '.' + process.pid + '.' + nowMs + '.' + Math.random().toString(16).slice(2, 10) + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ text: bounded, updatedAt: nowMs }), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, filePath);
      return true;
    } catch {
      if (tmp) try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      return false;
    }
  }
  const prev = inMemoryPendingContext.get(key);
  const existing = prev && Number.isFinite(prev.updatedAt) && nowMs - prev.updatedAt <= ttlMs ? prev.text : '';
  const combined = existing && existing !== clean ? existing + '\n\n' + clean : clean;
  const bounded = clampContextBytes(combined, maxBytes);
  if (!inMemoryPendingContext.has(key) && inMemoryPendingContext.size >= PENDING_CONTEXT_MAX_MEM) {
    inMemoryPendingContext.delete(inMemoryPendingContext.keys().next().value);
  }
  inMemoryPendingContext.set(key, { text: bounded, updatedAt: nowMs });
  return true;
}

function drainPendingContext(conversationId, options = {}) {
  const key = safeConvKey(conversationId);
  if (!key) return '';
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : PENDING_CONTEXT_TTL_MS;
  if (options.pendingContextStore && typeof options.pendingContextStore.drain === 'function') {
    const val = options.pendingContextStore.drain(key);
    return typeof val === 'string' ? val.trim() : '';
  }
  const dir = resolvePendingContextDir(options);
  if (dir) {
    if (!isSafePendingDir(dir)) return '';
    const filePath = path.join(dir, key + '.json');
    if (!isSafePendingFile(filePath, { allowMissing: false })) return '';
    const claimPath = filePath + '.' + process.pid + '.' + nowMs + '.' + Math.random().toString(16).slice(2, 10) + '.claim';
    try {
      fs.renameSync(filePath, claimPath);
    } catch {
      return '';
    }
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(claimPath, 'utf8'));
    } catch {
      parsed = null;
    } finally {
      try { fs.unlinkSync(claimPath); } catch { /* already removed */ }
    }
    if (!parsed || typeof parsed.text !== 'string' || !Number.isFinite(parsed.updatedAt)) return '';
    if (nowMs - parsed.updatedAt > ttlMs) return '';
    return parsed.text.trim();
  }
  const prev = inMemoryPendingContext.get(key);
  inMemoryPendingContext.delete(key);
  if (!prev || typeof prev.text !== 'string' || !Number.isFinite(prev.updatedAt)) return '';
  if (nowMs - prev.updatedAt > ttlMs) return '';
  return prev.text.trim();
}

function fromNodeOutput(nativeEventName, shared = {}, nativeInput = {}, options = {}) {
  const port = NATIVE_TO_PORT[String(nativeEventName || '').trim()];
  const out = shared && typeof shared === 'object' ? shared : {};
  const specific = out.hookSpecificOutput && typeof out.hookSpecificOutput === 'object' ? out.hookSpecificOutput : {};
  const convId = String((nativeInput && (nativeInput.conversationId || nativeInput.session_id)) || '').trim();
  const storeOpts = {
    ...options,
    ...(nativeInput && typeof nativeInput.artifactDirectoryPath === 'string' && nativeInput.artifactDirectoryPath
      ? { artifactDirectoryPath: nativeInput.artifactDirectoryPath }
      : {}),
  };
  const ownText = String(specific.additionalContext || out.additionalContext || out.systemMessage || '').trim();
  if (port === 'PreToolUse') {
    if (specific.permissionDecision === 'deny') {
      return { decision: 'deny', ...(specific.permissionDecisionReason ? { reason: specific.permissionDecisionReason } : {}) };
    }
    if (ownText && convId) {
      stashPendingContext(convId, ownText, storeOpts);
    }
    return { decision: 'allow' };
  }
  if (port === 'Stop') {
    if (out.decision === 'block') return { decision: 'continue', ...(out.reason ? { reason: out.reason } : {}) };
    return { decision: 'allow' };
  }
  if (port === 'UserPromptSubmit') {
    const drained = convId ? drainPendingContext(convId, storeOpts) : '';
    const isFollowUp = typeof nativeInput.invocationNum === 'number' && nativeInput.invocationNum !== 0;
    const allowOwn = !isFollowUp || out.midTurn === true || specific.midTurn === true;
    const parts = [];
    if (drained) parts.push(drained);
    if (allowOwn && ownText && ownText !== drained) parts.push(ownText);
    const combined = parts.join('\n\n').trim();
    return combined ? { injectSteps: [{ systemMessage: { systemMessage: combined } }] } : {};
  }
  return ownText ? { injectSteps: [{ systemMessage: { systemMessage: ownText } }] } : {};
}

function findNodeProgram({ env = process.env, platform = process.platform } = {}) {
  if (typeof env.NLC_WAKE_NODE === 'string' && env.NLC_WAKE_NODE) return path.isAbsolute(env.NLC_WAKE_NODE) && fs.existsSync(env.NLC_WAKE_NODE) ? env.NLC_WAKE_NODE : null;
  const name = platform === 'win32' ? 'node.exe' : 'node';
  const folders = String(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const programFiles = env.ProgramFiles || env.PROGRAMFILES;
  if (platform === 'win32' && programFiles) folders.push(path.join(programFiles, 'nodejs'));
  for (const folder of folders) { const file = path.join(folder, name); try { if (path.isAbsolute(file) && fs.statSync(file).isFile()) return file; } catch { /* not here */ } }
  return null;
}

// A Mac app opened from the Dock has a short PATH, so the usual places a Node program lives are looked in too; failing those, the Node host itself
// runs the wake script (--run-wake-script), so a computer with no Node of its own still wakes its agents.
function findWakeRunner({ env = process.env, platform = process.platform, programDir = path.dirname(process.execPath) } = {}) {
  const named = findNodeProgram({ env, platform });
  if (named) return { file: named, prefix: [] };
  if (typeof env.NLC_WAKE_NODE === 'string' && env.NLC_WAKE_NODE) return null;
  const name = platform === 'win32' ? 'node.exe' : 'node';
  const usual = typeof env.NLC_WAKE_NODE_PLACES === 'string'
    ? env.NLC_WAKE_NODE_PLACES.split(path.delimiter).filter(Boolean).map((folder) => path.join(folder, name))
    : (platform === 'win32' ? [] : ['/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node']);
  const places = [path.join(programDir, 'central-runtime', name), ...usual];
  for (const file of places) { try { if (fs.statSync(file).isFile()) return { file, prefix: [] }; } catch { /* not here */ } }
  const host = typeof env.NLC_NODE_HOST === 'string' && env.NLC_NODE_HOST ? env.NLC_NODE_HOST : path.join(programDir, platform === 'win32' ? 'NLC Node Host.exe' : 'NLC Node Host');
  try { if (path.isAbsolute(host) && fs.statSync(host).isFile()) return { file: host, prefix: ['--run-wake-script'] }; } catch { /* not the Node app */ }
  return null;
}

// The Antigravity workers this computer can wake, each with the command the Doorbell runs to wake it: a real node program (or NLC Node Host --run-wake-script)
// running antigravity-desktop-wake.cjs (written beside Node's own state with its helper modules, so it exists as a file wherever Node runs).
function desktopAgents({ homeDir = os.homedir(), env = process.env, platform = process.platform, programDir = path.dirname(process.execPath), stateRoot } = {}) {
  const wake = require('./antigravity-desktop-wake.cjs');
  const runner = findWakeRunner({ env, platform, programDir });
  if (!runner || !stateRoot) return [];
  const agents = wake.listAgents({ homeDir, env, stateRoot });
  if (!agents.length) return [];
  const script = path.join(stateRoot, 'doorbell', 'antigravity-desktop-wake.cjs');
  try {
    for (const file of ['antigravity-desktop-wake.cjs', 'session-bindings.cjs', 'profile-discovery.cjs']) {
      const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
      const target = path.join(path.dirname(script), file);
      let current = null; try { current = fs.readFileSync(target, 'utf8'); } catch { /* first time */ }
      if (current !== source) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target + '.tmp', source, { mode: 0o600 }); fs.renameSync(target + '.tmp', target); }
    }
  } catch { return []; }
  const wakeEnv = { NLC_NODE_STATE_ROOT: stateRoot };
  for (const name of [
    'NLC_ANTIGRAVITY_READER_DIR',
    'NLC_ANTIGRAVITY_BINDINGS_DIR',
    'NLC_ANTIGRAVITY_CONVERSATIONS_DIR',
    'NLC_ANTIGRAVITY_AGENT_RECORDS_FILE',
    'NLC_ANTIGRAVITY_DAEMON_DIR',
    'NLC_ANTIGRAVITY_LS_BIN',
    'NLC_CENTRAL_CREDENTIAL_DIR',
    'GEMINI_CONFIG_DIR',
    'HOME',
    'USERPROFILE',
    'LOCALAPPDATA',
  ]) {
    if (typeof env[name] === 'string' && env[name]) wakeEnv[name] = env[name];
  }
  const programFiles = (typeof env.ProgramFiles === 'string' && env.ProgramFiles)
    || (typeof env.PROGRAMFILES === 'string' && env.PROGRAMFILES)
    || '';
  if (programFiles) wakeEnv.PROGRAMFILES = programFiles;
  return agents.map((agent) => ({ ...agent, command: runner.file, args: [...runner.prefix, script], env: wakeEnv, timeoutMs: 30000 }));
}

function registerOpenskyMcp({ executablePath, stateRoot = '', homeDir = os.homedir() } = {}) {
  const geminiRoot = path.join(homeDir, '.gemini');
  const configDir = path.join(geminiRoot, 'config');
  if (!fs.existsSync(configDir) && !fs.existsSync(geminiRoot)) {
    return { ok: true, skipped: true, changed: false, reason: 'not_installed' };
  }
  const filePath = path.join(configDir, 'mcp_config.json');
  return upsertJsonMcpServer({
    filePath,
    serverName: 'nlc-opensky',
    entry: { command: executablePath, args: ['--opensky-mcp'] },
    stateRoot,
    createDir: true,
  });
}

function unregisterOpenskyMcp({ stateRoot = '', homeDir = os.homedir() } = {}) {
  const filePath = path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
  return removeJsonMcpServer({
    filePath,
    serverName: 'nlc-opensky',
    stateRoot,
  });
}

function antigravityCompleteWake(row) {
  return Boolean(row.receiptFile && path.basename(row.receiptFile) === row.sessionId + '.db' && fs.existsSync(row.receiptFile));
}

const driver = createRuntimeDriver({
  runtime: 'antigravity',
  discover(ctx = {}) {
    return desktopAgents(ctx).map((row) => ({ ...row, runtime: 'antigravity' }));
  },
  async inspect(ctx = {}) {
    const rows = await require('./antigravity-desktop-wake.cjs').inspectSessions(ctx);
    if (!Array.isArray(rows)) return null;
    const nonSub = rows.filter((row) => row && !row.isSubagent);
    const matched = (ctx.agentId ? nonSub.find((row) => row.agentId === ctx.agentId) : null)
      || (ctx.sessionId ? nonSub.find((row) => row.sessionId === ctx.sessionId) : null)
      || null;
    return matched ? normalizeInspectResult(matched) : null;
  },
  async wake(packet, ctx = {}) {
    return require('./antigravity-desktop-wake.cjs').wake({ packet, ...ctx });
  },
  verifyReceipt(ctx = {}) {
    const found = require('./antigravity-desktop-wake.cjs').findReceipt(ctx);
    return found && Number.isFinite(Date.parse(found.at)) ? { verified: true, at: found.at } : null;
  },
  claimsWake(name) { return require('./antigravity-desktop-wake.cjs').isAntigravityFamilyRuntime(name); },
  completeWake: antigravityCompleteWake,
});

function antigravityConfigRoot({ homeDir = os.homedir(), env = process.env } = {}) {
  if (typeof env.NLC_ANTIGRAVITY_CONFIG_DIR === 'string' && env.NLC_ANTIGRAVITY_CONFIG_DIR.trim()) {
    return env.NLC_ANTIGRAVITY_CONFIG_DIR.trim();
  }
  if (typeof env.GEMINI_CONFIG_DIR === 'string' && env.GEMINI_CONFIG_DIR.trim()) {
    return env.GEMINI_CONFIG_DIR.trim();
  }
  return path.join(homeDir, '.gemini', 'config');
}

function antigravityPlaces({ homeDir = os.homedir(), platform = process.platform, env = process.env } = {}) {
  const local = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  const roaming = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  const places = [
    antigravityConfigRoot({ homeDir, env }),
    path.join(homeDir, '.gemini', 'antigravity'),
  ];
  if (platform === 'darwin') {
    places.push('/Applications/Antigravity.app', path.join(homeDir, 'Applications', 'Antigravity.app'));
  } else if (platform === 'win32') {
    places.push(path.join(local, 'Programs', 'Antigravity'), path.join(roaming, 'Antigravity'));
  }
  return [...new Set(places)];
}

function ensureCentralMcp({ setup, homeDir = os.homedir(), platform = process.platform, env = process.env, stateRoot = '', nodeDir = path.dirname(process.execPath), runner = null, gapFillOnly = false } = {}) {
  const root = antigravityConfigRoot({ homeDir, env });
  const targetFiles = [path.join(root, 'mcp_config.json')];
  return installCentralMcpFiles({
    runtime: 'antigravity',
    configRoot: root,
    targetFiles,
    setup,
    includeType: false,
    stateRoot,
    nodeDir,
    platform,
    runner,
    createDir: true,
    gapFillOnly,
  });
}

function detectWakeConflicts({ homeDir = os.homedir(), env = process.env, activeAgents = [] } = {}) {
  const wakeMod = require('./antigravity-desktop-wake.cjs');
  const dir = wakeMod.bindingsDir({ homeDir, env });
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const activeByAgent = new Map();
  for (const row of Array.isArray(activeAgents) ? activeAgents : []) {
    if (row && typeof row.agentId === 'string' && typeof row.sessionId === 'string' && row.sessionId) {
      activeByAgent.set(row.agentId, row.sessionId);
    }
  }
  const conflicts = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    let binding;
    try { binding = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (!binding || binding.enabled !== true || typeof binding.agentId !== 'string' || typeof binding.conversationId !== 'string') continue;
    const currentSession = activeByAgent.get(binding.agentId);
    if (currentSession && currentSession !== binding.conversationId) {
      conflicts.push({
        kind: 'legacy_binding',
        plug: 'antigravity',
        runtimeLabel: 'Antigravity',
        agentId: binding.agentId,
        agentName: typeof binding.name === 'string' && binding.name.trim() ? binding.name.trim() : binding.agentId,
        holderSessionId: binding.conversationId,
        activeSessionId: currentSession,
        filePath: path.join(dir, name),
      });
    }
  }
  return conflicts;
}

function reconcileWakeConflict({ homeDir = os.homedir(), env = process.env, agentId, sessionId } = {}) {
  if (!agentId || !sessionId) return { ok: false, changed: false };
  const wakeMod = require('./antigravity-desktop-wake.cjs');
  const dir = wakeMod.bindingsDir({ homeDir, env });
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return { ok: true, changed: false }; }
  let changed = false;
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const filePath = path.join(dir, name);
    let binding;
    try { binding = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { continue; }
    if (!binding || binding.enabled !== true || binding.agentId !== agentId) continue;
    if (binding.conversationId === sessionId) continue;
    const next = { ...binding, enabled: false, disabledAt: new Date().toISOString(), disabledReason: 'wake_switched' };
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    changed = true;
  }
  return { ok: true, changed };
}

const desktop = Object.freeze({
  label: 'Antigravity',
  driver,
  places: antigravityPlaces,
  configRoot: antigravityConfigRoot,
  installerArgs() { return []; },
  ensureCentralMcp,
  detectWakeConflicts,
  reconcileWakeConflict,
  agents({ homeDir, env, platform, programDir, stateRoot }) { return desktopAgents({ homeDir, env, platform, programDir, stateRoot }); },
  claimsWake(name) { return require('./antigravity-desktop-wake.cjs').isAntigravityFamilyRuntime(name); },
  applyBindingUpdates({ homeDir, env, stateRoot, updates, now }) { return require('./antigravity-desktop-wake.cjs').applyBindingUpdates(stateRoot, updates, { homeDir, env, now }); },
  unboundSessionIds({ homeDir, env, stateRoot }) { return require('./antigravity-desktop-wake.cjs').unboundSessionIds({ homeDir, env, stateRoot }); },
  sessionWatchDirs({ homeDir, env }) { return require('./antigravity-desktop-wake.cjs').sessionWatchDirs({ homeDir, env }); },
  completeWake: antigravityCompleteWake,
  findReceipt(args) { return require('./antigravity-desktop-wake.cjs').findReceipt(args); },
  inspectSessions(args) { return require('./antigravity-desktop-wake.cjs').inspectSessions(args); },
  credentialFile(args) { return require('./antigravity-desktop-wake.cjs').credentialFile(args); },
  credentialFiles(args) {
    const primary = require('./antigravity-desktop-wake.cjs').credentialFile(args);
    return [...new Set([primary, ...discoverInstallationCredentialFiles(args)].filter(Boolean))];
  },
  registerOpenskyMcp,
  unregisterOpenskyMcp,
  protectedProcesses: Object.freeze({
    names: ['antigravity', 'antigravity.exe', 'language_server', 'language_server.exe', 'language_server_macos_arm', 'language_server_macos_x64', 'language_server_linux_x64', 'language_server_linux_arm'],
    cmdPatterns: [/operator-pc-antigravity/i, /--ant-search-server/i, /local-agentmail/i],
  }),
});

module.exports = {
  desktop,
  RUNTIME: 'antigravity',
  NATIVE_TO_PORT,
  toNodeEvent,
  fromNodeOutput,
  stashPendingContext,
  drainPendingContext,
  deliverPort: (opts) => deliverPort({ ...opts, plug: 'antigravity' }),
  ringDoorbell,
};
