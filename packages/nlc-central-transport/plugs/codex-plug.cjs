'use strict';

// External codex runtime plug for NLC Node's six fixed ports (moved out of lib/nlc-node/central-host.cjs).
// Connects codex's native hooks and wake command into Node's five hook ports plus doorbell.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deliverPort, registerDoorbell, ringDoorbell } = require('./plug-client.cjs');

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
