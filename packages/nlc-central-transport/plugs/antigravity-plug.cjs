'use strict';

// External Antigravity runtime plug for NLC Node's six fixed ports:
// maps Antigravity's native hook events <-> Node's five hook ports and lists the Antigravity workers the Doorbell can wake (desktop.agents).
// It declares no desktop place, config root or installer: Node never connects Central to an Antigravity app by itself, it only offers the workers
// this computer has switched on, so Central holds a mail capability for them (REPA-2026-12-06-18, NN2-2026-12-06-01).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deliverPort, ringDoorbell } = require('./plug-client.cjs');
const { upsertJsonMcpServer, removeJsonMcpServer } = require('./mcp-config-util.cjs');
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

function fromNodeOutput(nativeEventName, shared = {}, nativeInput = {}) {
  const port = NATIVE_TO_PORT[String(nativeEventName || '').trim()];
  const out = shared && typeof shared === 'object' ? shared : {};
  const specific = out.hookSpecificOutput && typeof out.hookSpecificOutput === 'object' ? out.hookSpecificOutput : {};
  if (port === 'PreToolUse') {
    if (specific.permissionDecision === 'deny') {
      return { decision: 'deny', ...(specific.permissionDecisionReason ? { reason: specific.permissionDecisionReason } : {}) };
    }
    return { decision: 'allow' };
  }
  if (port === 'Stop') {
    if (out.decision === 'block') return { decision: 'continue', ...(out.reason ? { reason: out.reason } : {}) };
    return { decision: 'allow' };
  }
  if (port === 'UserPromptSubmit' && typeof nativeInput.invocationNum === 'number' && nativeInput.invocationNum !== 0) {
    return {};
  }
  const text = String(specific.additionalContext || out.additionalContext || '').trim();
  return text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {};
}

function findNodeProgram({ env = process.env, platform = process.platform } = {}) {
  if (typeof env.NLC_WAKE_NODE === 'string' && env.NLC_WAKE_NODE) return path.isAbsolute(env.NLC_WAKE_NODE) && fs.existsSync(env.NLC_WAKE_NODE) ? env.NLC_WAKE_NODE : null;
  const name = platform === 'win32' ? 'node.exe' : 'node';
  const folders = String(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  if (platform === 'win32' && env.ProgramFiles) folders.push(path.join(env.ProgramFiles, 'nodejs'));
  for (const folder of folders) { const file = path.join(folder, name); try { if (path.isAbsolute(file) && fs.statSync(file).isFile()) return file; } catch { /* not here */ } }
  return null;
}

// The Antigravity workers this computer can wake, each with the command the Doorbell runs to wake it: a real node program running antigravity-desktop-wake.cjs
// (written beside Node's own state, so it exists as a file wherever Node runs). With no node program, no worker is offered.
function desktopAgents({ homeDir = os.homedir(), env = process.env, stateRoot } = {}) {
  const wake = require('./antigravity-desktop-wake.cjs');
  const node = findNodeProgram({ env });
  if (!node || !stateRoot) return [];
  const agents = wake.listAgents({ homeDir, env });
  if (!agents.length) return [];
  const script = path.join(stateRoot, 'doorbell', 'antigravity-desktop-wake.cjs');
  try {
    const source = fs.readFileSync(path.join(__dirname, 'antigravity-desktop-wake.cjs'), 'utf8');
    let current = null; try { current = fs.readFileSync(script, 'utf8'); } catch { /* first time */ }
    if (current !== source) { fs.mkdirSync(path.dirname(script), { recursive: true }); fs.writeFileSync(script + '.tmp', source, { mode: 0o600 }); fs.renameSync(script + '.tmp', script); }
  } catch { return []; }
  const wakeEnv = {};
  for (const name of ['NLC_ANTIGRAVITY_READER_DIR', 'NLC_ANTIGRAVITY_BINDINGS_DIR', 'NLC_ANTIGRAVITY_CONVERSATIONS_DIR', 'NLC_ANTIGRAVITY_AGENT_RECORDS_FILE']) {
    if (typeof env[name] === 'string' && env[name]) wakeEnv[name] = env[name];
  }
  return agents.map((agent) => ({ ...agent, command: node, args: [script], env: wakeEnv, timeoutMs: 30000 }));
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
  completeWake: antigravityCompleteWake,
});

const desktop = Object.freeze({
  driver,
  agents({ homeDir, env, stateRoot }) { return desktopAgents({ homeDir, env, stateRoot }); },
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
    names: ['antigravity', 'antigravity.exe', 'language_server', 'language_server.exe'],
    cmdPatterns: [/operator-pc-antigravity/i, /--ant-search-server/i, /local-agentmail/i],
  }),
});

module.exports = {
  desktop,
  RUNTIME: 'antigravity',
  NATIVE_TO_PORT,
  toNodeEvent,
  fromNodeOutput,
  deliverPort: (opts) => deliverPort({ ...opts, plug: 'antigravity' }),
  ringDoorbell,
};
