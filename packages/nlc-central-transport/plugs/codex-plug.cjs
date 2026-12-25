'use strict';

// External codex runtime plug for NLC Node's six fixed ports (moved out of lib/nlc-node/central-host.cjs).
// Connects codex's native hooks and wake command into Node's five hook ports plus doorbell.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deliverPort, registerDoorbell, ringDoorbell } = require('./plug-client.cjs');
const { upsertTomlMcpServer, removeTomlMcpServer } = require('./mcp-config-util.cjs');

const MARKER = 'nlc-node-central-client:v1';

function callNodeCore(options, input) {
  const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
  if (process.env.NLC_NODE_CORE_CLIENT_BYPASS === '1') return null;
  let mode;
  try { mode = JSON.parse(fs.readFileSync(path.join(options.stateRoot, 'central-bridge.json'), 'utf8')).mode; } catch { return null; }
  if (mode !== 'node' || !fs.existsSync(options.executable)) return null;
  const result = cp.spawnSync(options.executable, [...options.prefix, '--central-event', '--runtime', options.runtime, ...(options.extra || [])], {
    input, encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
  });
  if (result.error || result.status !== 0 || !result.stdout) return null;
  try { const packet = JSON.parse(result.stdout); if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return null; } catch { return null; }
  return result.stdout;
}

function attachCodexHooks({
  homeDir = os.homedir(),
  stateRoot,
  programDir = path.dirname(process.execPath),
  coreExecutable = path.join(programDir, 'NLC Node Host.exe'),
  corePrefixArguments = [],
} = {}) {
  if (!stateRoot) throw Error('Use the existing Node state directory.');
  let attached = 0;
  const writes = [];
  const originals = [];
  const options = { stateRoot, executable: coreExecutable, prefix: corePrefixArguments, runtime: 'codex' };
  const expression = '(' + callNodeCore.toString() + ')(' + JSON.stringify(options) + ',input)';

  function patchInline(source) {
    if (!source.includes('nlc-central-warm-launch:v1')) return null;
    attached++;
    if (source.includes(MARKER)) return source;
    const anchor = 'startRefresh();';
    if (!source.includes(anchor)) return null;
    return source.replace(anchor, '/*' + MARKER + '*/{const nodeReply=' + expression + ';if(nodeReply!==null){process.stdout.write(nodeReply);return;}}' + anchor);
  }

  const settingsFile = path.join(homeDir, '.codex/hooks.json');
  if (fs.existsSync(settingsFile)) {
    const before = fs.readFileSync(settingsFile, 'utf8');
    let config;
    try { config = JSON.parse(before); }
    catch { return { ok: false, message: 'The existing codex hook settings are not valid JSON. Their contents were left unchanged.' }; }
    let changed = false;
    for (const entries of Object.values(config.hooks || {})) {
      for (const entry of entries || []) {
        for (const hook of entry.hooks || []) {
          if (!Array.isArray(hook.args)) continue;
          hook.args = hook.args.map((argument) => {
            if (typeof argument !== 'string') return argument;
            const updated = patchInline(argument);
            if (updated !== null && updated !== argument) {
              changed = true;
              originals.push({ file: settingsFile, runtime: 'codex', before: argument });
              return updated;
            }
            return argument;
          });
        }
      }
    }
    if (changed) writes.push({ file: settingsFile, body: JSON.stringify(config, null, 2) + '\n' });
  }

  const warmFiles = new Set([path.join(homeDir, '.codex', 'hooks', 'nlc-central-warm-launch.cjs')]);
  const childrenFile = path.join(homeDir, '.codex', 'hooks', 'nlc-userprompt-dispatch.children.json');
  try {
    const children = JSON.parse(fs.readFileSync(childrenFile, 'utf8')).children;
    for (const child of children || []) {
      if (child.name === 'central-context-producer' && child.role !== 'catchup' && Array.isArray(child.args)) {
        const file = child.args[0];
        if (typeof file === 'string' && path.isAbsolute(file) && path.basename(file) === 'nlc-central-warm-launch.cjs') warmFiles.add(file);
      }
    }
  } catch {}
  for (const warm of warmFiles) {
    if (!fs.existsSync(warm)) continue;
    const before = fs.readFileSync(warm, 'utf8');
    const inline = patchInline(before);
    if (inline !== null) {
      if (inline !== before) { originals.push({ file: warm, runtime: 'codex', before }); writes.push({ file: warm, body: inline }); }
      continue;
    }
    if (before.includes('Warm launcher for Central') || before.includes(MARKER)) {
      attached++;
      if (!before.includes(MARKER)) {
        const prefix = '/*' + MARKER + '*/\n(function(){const fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process");if(process.env.NLC_NODE_CORE_CLIENT_BYPASS==="1")return;const cfg=' + JSON.stringify(options) + ';let mode;try{mode=JSON.parse(fs.readFileSync(path.join(cfg.stateRoot,"central-bridge.json"),"utf8")).mode;}catch{return;}if(mode!=="node"||!fs.existsSync(cfg.executable))return;const input=fs.readFileSync(0);const reply=' + expression + ';if(reply!==null){process.stdout.write(reply);process.exit(0);}const old=cp.spawnSync(process.execPath,[__filename],{input,encoding:"utf8",timeout:30000,maxBuffer:4*1024*1024,windowsHide:true,env:{...process.env,NLC_NODE_CORE_CLIENT_BYPASS:"1"}});if(old.stdout)process.stdout.write(old.stdout);process.exit(old.status===null?1:old.status);})();\n';
        originals.push({ file: warm, runtime: 'codex', before });
        writes.push({ file: warm, body: before.replace("'use strict';", "'use strict';\n" + prefix) });
      }
    }
  }

  if (!attached) return { ok: false, message: 'No codex Central caller was found.', count: 0 };
  fs.mkdirSync(stateRoot, { recursive: true });
  if (originals.length) {
    const backup = path.join(stateRoot, 'central-caller-before.json');
    let saved = []; try { saved = JSON.parse(fs.readFileSync(backup, 'utf8')); } catch {}
    fs.writeFileSync(backup, JSON.stringify([...saved, ...originals], null, 2), { mode: 0o600 });
  }
  for (const write of writes) {
    const temporary = write.file + '.node-core.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, write.body, { mode: 0o600 });
    fs.renameSync(temporary, write.file);
  }
  return { ok: true, runtime: 'codex', count: attached, changedFiles: writes.map((w) => w.file) };
}

// The Codex app carries its own command line tool; the installer needs it to write Codex's settings the supported way. A clean
// computer has the app but no `codex` on its PATH, so the tool is found inside the app (REPA-2026-11-22-21). Returns '' when none.
function findCodexExecutable({ homeDir = os.homedir(), platform = process.platform, env = process.env, exists = fs.existsSync, list = fs.readdirSync, stat = fs.statSync } = {}) {
  if (env.NLC_CODEX_EXECUTABLE) return env.NLC_CODEX_EXECUTABLE;
  const ok = (candidate) => { try { return exists(candidate); } catch { return false; } };
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    // The app keeps one folder per version under OpenAI\Codexin; newest first, so an old leftover is never chosen.
    const versions = [];
    for (const bin of [path.join(local, 'OpenAI', 'Codex', 'bin'), path.join(local, 'Programs', 'Codex', 'bin')]) {
      let names = [];
      try { names = list(bin); } catch { /* no such folder */ }
      for (const name of names) {
        const candidate = path.join(bin, String(name), 'codex.exe');
        if (!ok(candidate)) continue;
        let at = 0; try { at = stat(candidate).mtimeMs || 0; } catch { /* keep 0 */ }
        versions.push({ candidate, at });
      }
    }
    versions.sort((a, b) => b.at - a.at);
    if (versions.length) return versions[0].candidate;
    for (const candidate of [path.join(local, 'OpenAI', 'Codex', 'bin', 'codex.exe'), path.join(local, 'Programs', 'Codex', 'codex.exe'), path.join(local, 'Programs', 'Codex', 'resources', 'codex.exe')]) if (ok(candidate)) return candidate;
    return '';
  }
  if (platform === 'darwin') {
    for (const root of ['/Applications/Codex.app', path.join(homeDir, 'Applications', 'Codex.app')])
      for (const folder of ['Contents/Resources', 'Contents/MacOS', 'Contents/Resources/bin'])
        if (ok(path.join(root, folder, 'codex'))) return path.join(root, folder, 'codex');
  }
  return '';
}


// NN2-2026-12-04-02: the enrolled durable headless workers on this computer, one row each, with the command that wakes them (a real node program running
// codex-headless-wake.cjs, written beside Node's own state). Whether a worker is enrolled is the one shared rule (lib/agentmail-worker-selection.cjs; a build stages
// that same file beside the plugs). With no node program, no worker is offered.
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function workerRule() {
  try { return require('./agentmail-worker-selection.cjs').validWorkerSelection; } catch { /* run from the source tree */ }
  return require('../../../lib/agentmail-worker-selection.cjs').validWorkerSelection;
}
function findNodeProgram({ env = process.env, platform = process.platform } = {}) {
  if (typeof env.NLC_WAKE_NODE === 'string' && env.NLC_WAKE_NODE) return path.isAbsolute(env.NLC_WAKE_NODE) && fs.existsSync(env.NLC_WAKE_NODE) ? env.NLC_WAKE_NODE : null;
  const name = platform === 'win32' ? 'node.exe' : 'node';
  const folders = String(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  if (platform === 'win32' && env.ProgramFiles) folders.push(path.join(env.ProgramFiles, 'nodejs'));
  for (const folder of folders) { const file = path.join(folder, name); try { if (path.isAbsolute(file) && fs.statSync(file).isFile()) return file; } catch { /* not here */ } }
  return null;
}
function enrollmentDir({ homeDir, env }) {
  return env.NLC_AGENTMAIL_ENROLLMENT_DIR || path.join(env.CODEX_HOME || path.join(homeDir, '.codex'), 'gateway-runtime', 'agentmail-desktop-ingress');
}
// A moved rollout can have a different filename. Use its own session header.
function verifiedRollout(file, id) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !file.endsWith('.jsonl')) return null;
  let fd;
  try {
    fd = fs.openSync(file,'r');
    const block = Buffer.alloc(16384);
    let line = '';
    while (line.length < 1024 * 1024) {
      const count = fs.readSync(fd,block,0,block.length,null);
      if (!count) break;
      const end = block.subarray(0,count).indexOf(10);
      line += block.toString('utf8',0,end < 0 ? count : end);
      if (end >= 0) break;
    }
    const header = JSON.parse(line);
    return header.type === 'session_meta' && header.payload?.id === id ? file : null;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function headlessWorkers({ homeDir = os.homedir(), env = process.env, stateRoot } = {}) {
  const node = findNodeProgram({ env });
  if (!node || !stateRoot) return [];
  const dir = enrollmentDir({ homeDir, env });
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const valid = workerRule();
  const rows = [];
  for (const name of names.sort()) {
    const id = name.slice(0, -5);
    if (!name.endsWith('.json') || !UUID.test(id)) continue;
    let config; try { config = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (!config || config.enabled !== true || config.taskId !== id || config.agentId !== id || (config.runtime && config.runtime !== 'codex')) continue;
    if (config.placement !== 'cli' || config.source !== 'exec' || !valid(config.workerSelection, id)) continue;
    const receiptFile = verifiedRollout(config.rolloutPath, id);
    rows.push({ agentId: id, sessionId: id, ...(receiptFile ? {receiptFile} : {}), ...(typeof config.name === 'string' && config.name.trim() ? { displayName: config.name.trim().slice(0, 200) } : {}) });
  }
  if (!rows.length) return [];
  const script = path.join(stateRoot, 'doorbell', 'codex-headless-wake.cjs');
  try {
    const source = fs.readFileSync(path.join(__dirname, 'codex-headless-wake.cjs'), 'utf8');
    let current = null; try { current = fs.readFileSync(script, 'utf8'); } catch { /* first time */ }
    if (current !== source) { fs.mkdirSync(path.dirname(script), { recursive: true }); fs.writeFileSync(script + '.tmp', source, { mode: 0o600 }); fs.renameSync(script + '.tmp', script); }
  } catch { return []; }
  const wakeEnv = {};
  for (const key of ['NLC_DESKTOP_HOOKS_DIR', 'CODEX_HOME']) if (typeof env[key] === 'string' && env[key]) wakeEnv[key] = env[key];
  return rows.map((row) => ({ ...row, command: node, args: [script], env: wakeEnv, timeoutMs: 30000 }));
}

function registerOpenskyMcp({ executablePath, stateRoot = '', homeDir = os.homedir(), env = process.env } = {}) {
  const codexDir = env.CODEX_HOME || path.join(homeDir, '.codex');
  if (!fs.existsSync(codexDir)) {
    return { ok: true, skipped: true, changed: false, reason: 'not_installed' };
  }
  const filePath = path.join(codexDir, 'config.toml');
  return upsertTomlMcpServer({
    filePath,
    serverName: 'nlc-opensky',
    config: {
      command: executablePath,
      args: ['--opensky-mcp'],
      startup_timeout_sec: 30,
      tool_timeout_sec: 120,
    },
    stateRoot,
  });
}

function unregisterOpenskyMcp({ stateRoot = '', homeDir = os.homedir(), env = process.env } = {}) {
  const codexDir = env.CODEX_HOME || path.join(homeDir, '.codex');
  const filePath = path.join(codexDir, 'config.toml');
  return removeTomlMcpServer({
    filePath,
    serverName: 'nlc-opensky',
    stateRoot,
  });
}

// BUIL-2026-11-29-10 P3b-4: how NLC Node's Central connection finds this runtime's desktop agent on a computer (Node itself names no runtime).
const desktop = Object.freeze({
  places({ homeDir, platform, env }) {
    const local = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    const roaming = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return [env.CODEX_HOME || path.join(homeDir, '.codex'), ...(platform === 'darwin'
      ? ['/Applications/Codex.app', path.join(homeDir, 'Applications', 'Codex.app')]
      : platform === 'win32' ? [path.join(local, 'OpenAI', 'Codex'), path.join(local, 'Programs', 'Codex'), path.join(local, 'Codex')] : [])];
  },
  configRoot({ homeDir, env }) { return env.CODEX_HOME || path.join(homeDir, '.codex'); },
  installerArgs(where) { const codex = findCodexExecutable(where); return codex ? ['--codex-executable', codex] : []; },
  receivedInput(row, marker) {
    const p = row?.payload;
    if (row?.type === 'event_msg' && p?.type === 'user_message') return typeof p.message === 'string' && p.message.includes(marker);
    return row?.type === 'response_item' && p?.type === 'message' && p.role === 'user' &&
      Array.isArray(p.content) && p.content.some(part => part?.type === 'input_text' && part.text?.includes(marker));
  },
  completeWake(row) { return Boolean(row.receiptFile); },
  agents({ homeDir, env, stateRoot }) { return headlessWorkers({ homeDir, env, stateRoot }); },
  registerOpenskyMcp,
  unregisterOpenskyMcp,
});

module.exports = {
  findCodexExecutable,
  desktop,
  RUNTIME: 'codex',
  MARKER,
  attachCodexHooks,
  attach: attachCodexHooks,
  deliverPort: (opts) => deliverPort({ ...opts, plug: 'codex' }),
  registerDoorbell,
  ringDoorbell,
};
