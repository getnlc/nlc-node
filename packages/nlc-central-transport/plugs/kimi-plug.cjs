'use strict';

// External Kimi runtime plug for NLC Node's Doorbell (NN2-2026-12-05-01 / REPA-2026-12-05-41 plan v15, gates G1 and G3).
// Lists the Kimi conversations this computer has switched on (desktop.agents) with mailCapabilities: ['agentmail'] (no memo,
// because Kimi has no natural hook in Node). Declares no desktop place, config root, installer, or attach hook: Node never
// connects Central to a Kimi app by itself.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ringDoorbell } = require('./plug-client.cjs');

function findNodeProgram({ env = process.env, platform = process.platform } = {}) {
  if (typeof env.NLC_WAKE_NODE === 'string' && env.NLC_WAKE_NODE) return path.isAbsolute(env.NLC_WAKE_NODE) && fs.existsSync(env.NLC_WAKE_NODE) ? env.NLC_WAKE_NODE : null;
  const name = platform === 'win32' ? 'node.exe' : 'node';
  const folders = String(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  if (platform === 'win32' && env.ProgramFiles) folders.push(path.join(env.ProgramFiles, 'nodejs'));
  for (const folder of folders) { const file = path.join(folder, name); try { if (path.isAbsolute(file) && fs.statSync(file).isFile()) return file; } catch { /* not here */ } }
  return null;
}

// The Kimi conversations this computer can wake, each with the command the Doorbell runs to wake it: a real node program running
// kimi-desktop-wake.cjs (written beside Node's own state, so it exists as a file wherever Node runs). With no node program, none is offered.
function desktopAgents({ homeDir = os.homedir(), env = process.env, stateRoot, resolved } = {}) {
  const wake = require('./kimi-desktop-wake.cjs');
  const node = findNodeProgram({ env });
  if (!node || !stateRoot) return [];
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
  for (const name of ['NLC_KIMI_READER_DIR', 'NLC_KIMI_BINDINGS_DIR']) if (typeof env[name] === 'string' && env[name]) wakeEnv[name] = env[name];
  return agents.map((agent) => ({
    ...agent,
    ...(resolved ? {receiptFile:resolved.get(agent.agentId)} : {}),
    command: node,
    args: [script],
    env: wakeEnv,
    timeoutMs: 30000,
    mailCapabilities: ['agentmail'],
  }));
}

const desktop = Object.freeze({
  receivedInput(row, marker) {
    if (!['turn.prompt','turn.steer','prompt.steered'].includes(row?.type)) return false;
    const parts = Array.isArray(row.input) ? row.input : row.content;
    return Array.isArray(parts) && parts.some(part => part?.type === 'text' && part.text?.includes(marker));
  },
  completeWake(row) { return Boolean(row.receiptFile && fs.existsSync(row.receiptFile)); },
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
