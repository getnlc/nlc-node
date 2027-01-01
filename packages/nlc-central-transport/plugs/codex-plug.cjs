'use strict';

// External codex runtime plug for NLC Node's six fixed ports (moved out of lib/nlc-node/central-host.cjs).
// Connects codex's native hooks and wake command into Node's five hook ports plus doorbell.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deliverPort, registerDoorbell, ringDoorbell } = require('./plug-client.cjs');
const { upsertTomlMcpServer, removeTomlMcpServer } = require('./mcp-config-util.cjs');
const { createRuntimeDriver, normalizeInspectResult, readTranscriptTailLines } = require('./runtime-driver-contract.cjs');
const { discoverInstallationCredentialFiles } = require('./profile-discovery.cjs');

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
  platform = process.platform,
  programDir = path.dirname(process.execPath),
  coreExecutable = path.join(programDir, platform === 'win32' ? 'NLC Node Host.exe' : 'NLC Node Host'),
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

function stripCodexNodeCoreWrapper(source) {
  if (typeof source !== 'string' || !source.includes(MARKER)) return source;
  const tag = '/*' + MARKER + '*/';
  const start = source.indexOf(tag);
  if (start < 0) return source;
  const anchor = 'startRefresh();';
  const anchorIdx = source.indexOf(anchor, start);
  if (anchorIdx >= 0) return source.slice(0, start) + source.slice(anchorIdx);
  // Standalone file prefix form: /*nlc-node-central-client:v1*/\n(function(){...})();\n
  const iifeEnd = source.indexOf('})();\n', start);
  if (iifeEnd >= 0) return source.slice(0, start) + source.slice(iifeEnd + 6);
  return source;
}

function isCodexNlcManagedHookEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const hooks = Array.isArray(entry.hooks) ? entry.hooks : [];
  if (!hooks.length) return false;
  return hooks.every((hook) => {
    const cmd = String(hook && hook.command || '');
    const args = Array.isArray(hook && hook.args) ? hook.args.map(String).join(' ') : '';
    const joined = `${cmd} ${args}`;
    return joined.includes(MARKER)
      || joined.includes('nlc-central-warm-launch')
      || joined.includes('nlc-central-v2')
      || joined.includes('nlc-central-runtime')
      || joined.includes('NLC Node Host');
  });
}

function detachCodexHooks({ homeDir = os.homedir(), env = process.env } = {}) {
  const codexHome = env.CODEX_HOME || path.join(homeDir, '.codex');
  const changedFiles = [];
  let removed = 0;

  const settingsFile = path.join(codexHome, 'hooks.json');
  if (fs.existsSync(settingsFile)) {
    const before = fs.readFileSync(settingsFile, 'utf8');
    let config;
    try { config = JSON.parse(before); } catch {
      return { ok: false, runtime: 'codex', removed: 0, changedFiles, reason: 'invalid_json' };
    }
    if (config && typeof config === 'object' && !Array.isArray(config) && config.hooks && typeof config.hooks === 'object') {
      let changed = false;
      for (const [eventName, entries] of Object.entries(config.hooks)) {
        if (!Array.isArray(entries)) continue;
        const kept = [];
        for (const entry of entries) {
          if (isCodexNlcManagedHookEntry(entry)) {
            removed += 1;
            changed = true;
            continue;
          }
          if (entry && Array.isArray(entry.hooks)) {
            for (const hook of entry.hooks) {
              if (!Array.isArray(hook.args)) continue;
              hook.args = hook.args.map((arg) => {
                const stripped = stripCodexNodeCoreWrapper(arg);
                if (stripped !== arg) {
                  removed += 1;
                  changed = true;
                }
                return stripped;
              });
            }
          }
          kept.push(entry);
        }
        if (kept.length === 0) delete config.hooks[eventName];
        else config.hooks[eventName] = kept;
      }
      if (changed) {
        const tmp = `${settingsFile}.node-detach.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
        fs.renameSync(tmp, settingsFile);
        changedFiles.push(settingsFile);
      }
    }
  }

  const warmFile = path.join(codexHome, 'hooks', 'nlc-central-warm-launch.cjs');
  if (fs.existsSync(warmFile)) {
    try {
      const before = fs.readFileSync(warmFile, 'utf8');
      const stripped = stripCodexNodeCoreWrapper(before);
      if (stripped !== before) {
        const tmp = `${warmFile}.node-detach.${process.pid}.tmp`;
        fs.writeFileSync(tmp, stripped, { mode: 0o600 });
        fs.renameSync(tmp, warmFile);
        changedFiles.push(warmFile);
        removed += 1;
      }
    } catch { /* ignore unreadable warm file */ }
  }

  return { ok: true, runtime: 'codex', removed, changedFiles };
}

// The Codex app carries its own command line tool; the installer needs it to write Codex's settings the supported way. A clean
// computer has the app but no `codex` on its PATH, so the tool is found inside the app. Returns '' when none.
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


// the enrolled durable headless workers on this computer, one row each, with the command that wakes them (a real node program running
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
function stageDoorbellFiles(stateRoot, filenames) {
  const targetDir = path.join(stateRoot, 'doorbell');
  for (const file of filenames) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const target = path.join(targetDir, file);
    let current = null;
    try { current = fs.readFileSync(target, 'utf8'); } catch { /* first time */ }
    if (current !== source) {
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(target + '.tmp', source, { mode: 0o600 });
      fs.renameSync(target + '.tmp', target);
    }
  }
  return targetDir;
}
function enrollmentDir({ homeDir, env }) {
  return env.NLC_AGENTMAIL_ENROLLMENT_DIR || path.join(env.CODEX_HOME || path.join(homeDir, '.codex'), 'gateway-runtime', 'agentmail-desktop-ingress');
}
// A moved rollout can have a different filename. Use its own session header.
function verifiedRollout(file, id) {
  return require('./codex-desktop-session.cjs').verifiedRollout(file, id);
}
function headlessWorkers({ homeDir = os.homedir(), env = process.env, platform = process.platform, stateRoot } = {}) {
  const node = findNodeProgram({ env, platform });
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
  let targetDir;
  try { targetDir = stageDoorbellFiles(stateRoot, ['codex-headless-wake.cjs']); } catch { return []; }
  const script = path.join(targetDir, 'codex-headless-wake.cjs');
  const wakeEnv = {};
  for (const key of ['NLC_DESKTOP_HOOKS_DIR', 'CODEX_HOME']) if (typeof env[key] === 'string' && env[key]) wakeEnv[key] = env[key];
  return rows.map((row) => ({ ...row, command: node, args: [script], env: wakeEnv, timeoutMs: 30000 }));
}
// Active Codex Desktop chats (state_<N>.sqlite source='vscode') auto-register on Doorbell
// alongside headless Codex workers, waking over Codex Desktop's official codex-app-tools IPC pipe.
function desktopChats({ homeDir = os.homedir(), env = process.env, platform = process.platform, stateRoot } = {}) {
  const runner = findWakeRunner({ env, platform });
  if (!runner || !stateRoot) return [];
  const wake = require('./codex-desktop-wake.cjs');
  let rows = wake.listAgents({ homeDir, env, stateRoot });
  // Parity guard with claude-plug.cjs: while the legacy Desktop Gateway Broker lane still serves Codex agents
  // on this machine, only agents explicitly named in <state>/doorbell/allow.json are offered to avoid double delivery.
  let olderLane = false;
  try {
    const codexHome = (typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim()) ? env.CODEX_HOME.trim() : path.join(homeDir, '.codex');
    const flags = JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks', 'nlc-central-runtime', 'runtime-env.json'), 'utf8'));
    olderLane = String(flags.NLC_AGENTMAIL_PHASE1_ENABLED) === '1' && String(flags.NLC_AGENTMAIL_PHASE1_CODEX_ENABLED) !== '0';
  } catch { /* no older lane */ }
  if (olderLane) {
    let allowed = [];
    try {
      const value = JSON.parse(fs.readFileSync(path.join(stateRoot, 'doorbell', 'allow.json'), 'utf8'));
      if (value && Array.isArray(value.agents)) allowed = value.agents.filter((id) => typeof id === 'string');
    } catch { /* nobody named */ }
    rows = rows.filter((row) => allowed.includes(row.agentId));
  }
  if (!rows.length) return [];
  let targetDir;
  try { targetDir = stageDoorbellFiles(stateRoot, ['codex-desktop-wake.cjs', 'codex-desktop-session.cjs', 'session-bindings.cjs', 'profile-discovery.cjs', 'runtime-driver-contract.cjs']); } catch { return []; }
  const script = path.join(targetDir, 'codex-desktop-wake.cjs');
  const wakeEnv = { NLC_NODE_STATE_ROOT: stateRoot };
  for (const key of ['CODEX_HOME', 'NLC_CENTRAL_CREDENTIAL_DIR', 'HOME', 'USERPROFILE', 'NLC_CODEX_STATE_DB', 'NLC_CODEX_AGENT_RECORDS_FILE', 'NLC_CODEX_APP_TOOLS_PIPE', 'CODEX_APP_TOOLS_SOCKET_DIR', 'CODEX_APP_TOOLS_TOKEN', 'NLC_AGENTMAIL_ENROLLMENT_DIR']) {
    if (typeof env[key] === 'string' && env[key]) wakeEnv[key] = env[key];
  }
  return rows.map((row) => ({ ...row, command: runner.file, args: [...runner.prefix, script], env: wakeEnv, timeoutMs: 45000 }));
}
function allCodexAgents(options = {}) {
  const byAgent = new Map();
  for (const row of headlessWorkers(options)) byAgent.set(row.agentId, row);
  for (const row of desktopChats(options)) {
    const prev = byAgent.get(row.agentId);
    if (!prev || (Number(row.updatedAt || 0) >= Number(prev.updatedAt || 0))) byAgent.set(row.agentId, row);
  }
  return [...byAgent.values()];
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

function codexReceivedInput(row, marker) {
  const p = row?.payload;
  if (row?.type === 'event_msg' && p?.type === 'user_message') return typeof p.message === 'string' && p.message.includes(marker);
  if (row?.type === 'response_item' && p?.type === 'message' && p.role === 'user' &&
    Array.isArray(p.content) && p.content.some(part => part?.type === 'input_text' && typeof part.text === 'string' && part.text.includes(marker))) {
    return true;
  }
  if (row?.type === 'response_item' && p?.type === 'function_call_output' &&
    p.namespace === 'codex_app' && p.name === 'send_message_to_thread' &&
    typeof p.output === 'string' && p.output.startsWith('<codex_delegation>') &&
    /<source_thread_id>[0-9a-f-]{36}<\/source_thread_id>/i.test(p.output)) {
    const start = p.output.indexOf('<input>');
    const end = p.output.lastIndexOf('</input>');
    if (start >= 0 && end > start) {
      const body = p.output.slice(start + 7, end).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      return body.includes(marker);
    }
  }
  return false;
}

function codexCompleteWake(row) {
  if (!row.receiptFile) return false;
  try { return fs.statSync(row.receiptFile).isFile(); } catch { return false; }
}

const driver = createRuntimeDriver({
  runtime: 'codex',
  discover(ctx = {}) {
    return allCodexAgents(ctx).map((row) => ({ ...row, runtime: 'codex' }));
  },
  async inspect(ctx = {}) {
    const rows = await require('./codex-desktop-session.cjs').inspectSessions(ctx);
    if (!Array.isArray(rows)) return null;
    const nonSub = rows.filter((row) => row && !row.isSubagent);
    const matched = (ctx.agentId ? nonSub.find((row) => row.agentId === ctx.agentId) : null)
      || (ctx.sessionId ? nonSub.find((row) => row.sessionId === ctx.sessionId) : null)
      || null;
    return matched ? normalizeInspectResult(matched) : null;
  },
  async wake(packet, ctx = {}) {
    if (ctx && ctx.headless === true) {
      return require('./codex-headless-wake.cjs').wake({ packet, ...ctx });
    }
    const headless = headlessWorkers(ctx).some((row) => row.agentId === packet?.agentId);
    if (headless && !desktopChats(ctx).some((row) => row.agentId === packet?.agentId)) {
      return require('./codex-headless-wake.cjs').wake({ packet, ...ctx });
    }
    return require('./codex-desktop-wake.cjs').wake({ packet, ...ctx });
  },
  verifyReceipt({ row, marker, file, maxBytes } = {}) {
    if (!marker) return null;
    if (row) {
      if (!codexReceivedInput(row, marker)) return null;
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
            if (codexReceivedInput(parsed, marker)) {
              const stamp = Date.parse(parsed.timestamp);
              return { verified: true, at: new Date(Number.isFinite(stamp) ? stamp : tail.mtimeMs).toISOString() };
            }
          } catch { /* ignore partial line */ }
        }
      }
    }
    return null;
  },
  claimsWake(name) { return require('./codex-desktop-session.cjs').isCodexFamilyRuntime(name); },
  completeWake: codexCompleteWake,
});

// how NLC Node's Central connection finds this runtime's desktop agent on a computer (Node itself names no runtime).
const desktop = Object.freeze({
  label: 'Codex',
  driver,
  places({ homeDir, platform, env }) {
    const local = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    const roaming = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return [env.CODEX_HOME || path.join(homeDir, '.codex'), ...(platform === 'darwin'
      ? ['/Applications/Codex.app', path.join(homeDir, 'Applications', 'Codex.app')]
      : platform === 'win32' ? [path.join(local, 'OpenAI', 'Codex'), path.join(local, 'Programs', 'Codex'), path.join(local, 'Codex')] : [])];
  },
  configRoot({ homeDir, env }) { return env.CODEX_HOME || path.join(homeDir, '.codex'); },
  credentialFiles(where) { return discoverInstallationCredentialFiles(where); },
  installerArgs(where) { const codex = findCodexExecutable(where); return codex ? ['--codex-executable', codex] : []; },
  receivedInput: codexReceivedInput,
  completeWake: codexCompleteWake,
  claimsWake(name) { return require('./codex-desktop-session.cjs').isCodexFamilyRuntime(name); },
  agents({ homeDir, env, platform, stateRoot }) { return allCodexAgents({ homeDir, env, platform, stateRoot }); },
  applyBindingUpdates({ homeDir, env, stateRoot, updates, now }) { return require('./codex-desktop-session.cjs').applyBindingUpdates(stateRoot, updates, { homeDir, env, now }); },
  unboundSessionIds({ homeDir, env, stateRoot }) { return require('./codex-desktop-session.cjs').unboundSessionIds({ homeDir, env, stateRoot }); },
  sessionWatchDirs({ homeDir, env }) { return require('./codex-desktop-session.cjs').sessionWatchDirs({ homeDir, env }); },
  inspectSessions(args) { return require('./codex-desktop-session.cjs').inspectSessions(args); },
  registerOpenskyMcp,
  unregisterOpenskyMcp,
  protectedProcesses: Object.freeze({
    names: ['codex', 'codex.exe'],
    cmdPatterns: [/nlc-desktop-gateway-broker/i, /local-agentmail/i, /codex-app-tools/i],
  }),
});

module.exports = {
  findCodexExecutable,
  desktop,
  RUNTIME: 'codex',
  MARKER,
  attachCodexHooks,
  attach: attachCodexHooks,
  detachCodexHooks,
  detach: detachCodexHooks,
  deliverPort: (opts) => deliverPort({ ...opts, plug: 'codex' }),
  registerDoorbell,
  ringDoorbell,
};
