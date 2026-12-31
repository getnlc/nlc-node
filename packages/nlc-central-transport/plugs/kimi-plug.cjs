'use strict';

// External Kimi runtime plug for NLC Node's Doorbell.
// Lists the Kimi conversations this computer has switched on (desktop.agents) with mailCapabilities: ['agentmail'] (no memo,
// because Kimi has no natural hook in Node). Declares no desktop place, config root, installer, or attach hook: Node never
// connects Central to a Kimi app by itself.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ringDoorbell } = require('./plug-client.cjs');
const { createRuntimeDriver, normalizeInspectResult, readTranscriptTailLines } = require('./runtime-driver-contract.cjs');

function findNodeProgram({ env = process.env, platform = process.platform } = {}) {
  if (typeof env.NLC_WAKE_NODE === 'string' && env.NLC_WAKE_NODE) return path.isAbsolute(env.NLC_WAKE_NODE) && fs.existsSync(env.NLC_WAKE_NODE) ? env.NLC_WAKE_NODE : null;
  const name = platform === 'win32' ? 'node.exe' : 'node';
  const folders = String(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const programFiles = env.ProgramFiles || env.PROGRAMFILES;
  if (platform === 'win32' && programFiles) folders.push(path.join(programFiles, 'nodejs'));
  for (const folder of folders) { const file = path.join(folder, name); try { if (path.isAbsolute(file) && fs.statSync(file).isFile()) return file; } catch { /* not here */ } }
  return null;
}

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

// The Kimi conversations this computer can wake, each with the command the Doorbell runs to wake it: a real node program (or NLC Node Host --run-wake-script) running
// kimi-desktop-wake.cjs (written beside Node's own state, so it exists as a file wherever Node runs). With no runner, none is offered.
function desktopAgents({ homeDir = os.homedir(), env = process.env, platform = process.platform, stateRoot, resolved } = {}) {
  const wake = require('./kimi-desktop-wake.cjs');
  const runner = findWakeRunner({ env, platform });
  if (!runner || !stateRoot) return [];
  const agents = wake.listAgents({ homeDir, env });
  if (!agents.length) return [];
  const script = path.join(stateRoot, 'doorbell', 'kimi-desktop-wake.cjs');
  try {
    const source = fs.readFileSync(path.join(__dirname, 'kimi-desktop-wake.cjs'), 'utf8');
    let current = null; try { current = fs.readFileSync(script, 'utf8'); } catch { /* first time */ }
    if (current !== source) {
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script + '.tmp', source, { mode: 0o600 });
      fs.renameSync(script + '.tmp', script);
    }
  } catch { return []; }
  const wakeEnv = {};
  for (const name of ['NLC_KIMI_READER_DIR', 'NLC_KIMI_BINDINGS_DIR', 'HOME', 'USERPROFILE']) if (typeof env[name] === 'string' && env[name]) wakeEnv[name] = env[name];
  return agents.map((agent) => ({
    ...agent,
    ...(resolved ? {receiptFile:resolved.get(agent.agentId)} : {}),
    command: runner.file,
    args: [...runner.prefix, script],
    env: wakeEnv,
    timeoutMs: 30000,
    mailCapabilities: ['agentmail'],
  }));
}

function kimiReceivedInput(row, marker) {
  if (!['turn.prompt', 'turn.steer', 'prompt.steered'].includes(row?.type)) return false;
  const parts = Array.isArray(row.input) ? row.input : row.content;
  return Array.isArray(parts) && parts.some(part => part?.type === 'text' && part.text?.includes(marker));
}

function kimiCompleteWake(row) {
  return Boolean(row.receiptFile && fs.existsSync(row.receiptFile));
}

const driver = createRuntimeDriver({
  runtime: 'kimi',
  discover(ctx = {}) {
    return desktopAgents(ctx).map((row) => ({ ...row, runtime: 'kimi' }));
  },
  async inspect({ homeDir = os.homedir(), env = process.env, agentId, sessionId, receiptFile, reader, stateFile } = {}) {
    const wakeMod = require('./kimi-desktop-wake.cjs');
    const listed = wakeMod.listAgents({ homeDir, env });
    const matched = listed.find((row) => (agentId && row.agentId === agentId) || (sessionId && row.sessionId === sessionId)) || null;
    if (!matched) return null;
    const targetFile = receiptFile || matched.receiptFile || null;
    let resolvedReader = reader || null;
    if (!resolvedReader) {
      try { resolvedReader = require(path.join(wakeMod.readerDirOf({ homeDir, env }), 'kimi.cjs')); }
      catch { resolvedReader = null; }
    }
    if (!resolvedReader) {
      if (targetFile && !fs.existsSync(targetFile)) {
        return normalizeInspectResult({ alive: false, busy: false, idle: false });
      }
      return null;
    }
    if (typeof resolvedReader.readState === 'function') {
      try {
        const st = resolvedReader.readState(stateFile);
        const lifecycle = st && (st.state ? st.state.lifecycleStatus : st.lifecycleStatus);
        if (lifecycle === 'stopped') {
          return normalizeInspectResult({ alive: false, busy: false, idle: false });
        }
      } catch (err) {
        if (err && err.code === 'LOCAL_NO_ROUTE') {
          return normalizeInspectResult({ alive: false, busy: false, idle: false });
        }
        return null;
      }
    }
    let conv = null;
    if (typeof resolvedReader.binding === 'function') {
      try {
        conv = await resolvedReader.binding(matched.agentId, {
          registrations: wakeMod.bindingsDir({ homeDir, env }),
          ...(stateFile ? { stateFile } : {}),
        });
      } catch (err) {
        const code = err && err.code;
        if (code === 'LOCAL_NO_ROUTE' || code === 'LOCAL_RECIPIENT_DISABLED') {
          return normalizeInspectResult({ alive: false, busy: false, idle: false });
        }
        return null;
      }
    }
    if (!conv) return null;
    let busy = false;
    if (typeof resolvedReader.activeTurn === 'function') {
      try {
        busy = Boolean(resolvedReader.activeTurn(conv, stateFile ? { stateFile } : {}));
      } catch (err) {
        if (err && err.code === 'LOCAL_NO_ROUTE') {
          return normalizeInspectResult({ alive: false, busy: false, idle: false });
        }
        return null;
      }
    } else if (typeof resolvedReader.readState === 'function') {
      try {
        const st = resolvedReader.readState(stateFile);
        const turns = (st && st.state && Array.isArray(st.state.activeKernelTurns))
          ? st.state.activeKernelTurns
          : (st && Array.isArray(st.activeKernelTurns) ? st.activeKernelTurns : []);
        busy = Boolean(turns.some((t) => t && conv.kernelSessionId && t.kernelSessionId === conv.kernelSessionId));
      } catch (err) {
        if (err && err.code === 'LOCAL_NO_ROUTE') {
          return normalizeInspectResult({ alive: false, busy: false, idle: false });
        }
        return null;
      }
    }
    return normalizeInspectResult({ alive: true, busy, idle: !busy });
  },
  async wake(packet, ctx = {}) {
    return require('./kimi-desktop-wake.cjs').wake({ packet, ...ctx });
  },
  verifyReceipt({ row, marker, file, maxBytes } = {}) {
    if (!marker) return null;
    if (row) {
      if (!kimiReceivedInput(row, marker)) return null;
      const stamp = Date.parse(row.timestamp);
      return { verified: true, at: new Date(Number.isFinite(stamp) ? stamp : Date.now()).toISOString() };
    }
    if (typeof file === 'string' && file) {
      const tail = readTranscriptTailLines(file, maxBytes !== undefined ? { maxBytes } : undefined);
      if (tail) {
        for (const line of tail.lines) {
          if (!line.includes(marker)) continue;
          try {
            const parsed = JSON.parse(line);
            if (kimiReceivedInput(parsed, marker)) {
              const stamp = Date.parse(parsed.timestamp);
              return { verified: true, at: new Date(Number.isFinite(stamp) ? stamp : tail.mtimeMs).toISOString() };
            }
          } catch { /* ignore partial line */ }
        }
      }
    }
    return null;
  },
  completeWake: kimiCompleteWake,
});

const desktop = Object.freeze({
  driver,
  receivedInput: kimiReceivedInput,
  completeWake: kimiCompleteWake,
  async resolveRegistrations({homeDir,env,id}) {
    const wake = require('./kimi-desktop-wake.cjs');
    const agents = wake.listAgents({homeDir,env});
    if (!agents.length || (id && !agents.some(row => row.agentId === id))) return null;
    const reader = require(path.join(wake.readerDirOf({homeDir,env}),'kimi.cjs'));
    const result = await reader.control('conversations.list', {}, {timeoutMs:5000});
    const found = new Map();
    for (const row of agents) {
      const matches = result.conversations.filter(c => c.conversationId === row.agentId);
      const file = matches.length === 1 && matches[0].kernelRecordsPath;
      if (typeof file === 'string' && path.isAbsolute(file) && file.endsWith('.jsonl') && fs.existsSync(file)) found.set(row.agentId,file);
    }
    return found;
  },
  agents(options) { return desktopAgents(options); },
});

module.exports = {
  desktop,
  RUNTIME: 'kimi',
  ringDoorbell,
};
