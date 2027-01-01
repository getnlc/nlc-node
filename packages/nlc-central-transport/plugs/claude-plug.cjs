'use strict';

// External claude runtime plug for NLC Node's six fixed ports (moved out of lib/nlc-node/central-host.cjs).
// Connects claude's native hooks and wake command into Node's five hook ports plus doorbell.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { deliverPort, registerDoorbell, ringDoorbell } = require('./plug-client.cjs');
const { upsertJsonMcpServer, removeJsonMcpServer, installCentralMcpFiles } = require('./mcp-config-util.cjs');
const { createRuntimeDriver, normalizeInspectResult, readTranscriptTailLines } = require('./runtime-driver-contract.cjs');
const { discoverInstallationCredentialFiles } = require('./profile-discovery.cjs');

const MARKER = 'nlc-node-central-client:v1';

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
  // NLC_WAKE_NODE_PLACES (folders, path-delimited) replaces the usual places; set empty, it names none (a test seam).
  const usual = typeof env.NLC_WAKE_NODE_PLACES === 'string' ? env.NLC_WAKE_NODE_PLACES.split(path.delimiter).filter(Boolean).map((folder) => path.join(folder, name)) : (platform === 'win32' ? [] : ['/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node']);
  const places = [path.join(programDir, 'central-runtime', name), ...usual];
  for (const file of places) { try { if (fs.statSync(file).isFile()) return { file, prefix: [] }; } catch { /* not here */ } }
  const host = typeof env.NLC_NODE_HOST === 'string' && env.NLC_NODE_HOST ? env.NLC_NODE_HOST : path.join(programDir, platform === 'win32' ? 'NLC Node Host.exe' : 'NLC Node Host');
  try { if (path.isAbsolute(host) && fs.statSync(host).isFile()) return { file: host, prefix: ['--run-wake-script'] }; } catch { /* not the Node app */ }
  return null;
}

function desktopAgents({ homeDir = os.homedir(), env = process.env, platform = process.platform, programDir = path.dirname(process.execPath), stateRoot } = {}) {
  const wake = require('./claude-desktop-wake.cjs');
  try { require('./claude-desktop-session.cjs').ensureCrossSessionInboundForActiveConfigs({ homeDir, env }); } catch { /* best-effort */ }
  const runner = findWakeRunner({ env, platform, programDir });
  if (!runner || !stateRoot) return [];
  let agents = wake.listAgents({ homeDir, env, stateRoot });
  // While this computer's older mail lane still serves its agents, an agent on the Doorbell would be delivered to twice, so only the agents named in
  // <state>/doorbell/allow.json are offered. Once that lane is off (or never existed), every agent is.
  let olderLane = false;
  try {
    const flags = JSON.parse(fs.readFileSync(path.join(homeDir, '.codex', 'hooks', 'nlc-central-runtime', 'runtime-env.json'), 'utf8'));
    // The older lane serves Claude agents only while its global flag is on AND its Claude setting is not '0' (Codex agents keep it on).
    olderLane = String(flags.NLC_AGENTMAIL_PHASE1_ENABLED) === '1' && String(flags.NLC_AGENTMAIL_PHASE1_CLAUDE_ENABLED) !== '0';
  } catch { /* no older lane */ }
  if (olderLane) {
    let allowed = [];
    try { const value = JSON.parse(fs.readFileSync(path.join(stateRoot, 'doorbell', 'allow.json'), 'utf8')); if (value && Array.isArray(value.agents)) allowed = value.agents.filter((id) => typeof id === 'string'); } catch { /* nobody named */ }
    agents = agents.filter((agent) => allowed.includes(agent.agentId));
  }
  if (!agents.length) return [];
  const script = path.join(stateRoot, 'doorbell', 'claude-desktop-wake.cjs');
  try {
    // The wake script and its built-in-only helpers are written side by side, so the script finds them wherever Node runs it.
    for (const file of ['claude-desktop-wake.cjs', 'claude-desktop-session.cjs', 'session-bindings.cjs', 'profile-discovery.cjs', 'runtime-driver-contract.cjs']) {
      const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
      const target = path.join(path.dirname(script), file);
      let current = null; try { current = fs.readFileSync(target, 'utf8'); } catch { /* first time */ }
      if (current !== source) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target + '.tmp', source, { mode: 0o600 }); fs.renameSync(target + '.tmp', target); }
    }
  } catch { return []; }
  const wakeEnv = { NLC_NODE_STATE_ROOT: stateRoot };
  for (const name of ['NLC_DESKTOP_HOOKS_DIR', 'NLC_CLAUDE_BINDINGS_DIR', 'NLC_CLAUDE_SESSIONS_DIR', 'CLAUDE_CONFIG_DIR', 'NLC_CENTRAL_CREDENTIAL_DIR', 'HOME', 'USERPROFILE']) if (typeof env[name] === 'string' && env[name]) wakeEnv[name] = env[name];
  return agents.map((agent) => ({ ...agent, command: runner.file, args: [...runner.prefix, script], env: wakeEnv, timeoutMs: 30000 }));
}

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

function attachClaudeHooks({
  homeDir = os.homedir(),
  env = process.env,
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
  const options = { stateRoot, executable: coreExecutable, prefix: corePrefixArguments, runtime: 'claude', extra: ['--settings-file', path.join(homeDir, '.claude/settings.json')] };
  const expression = '(' + callNodeCore.toString() + ')(' + JSON.stringify(options) + ',input)';

  function patchInline(source) {
    if (!source.includes('nlc-central-warm-launch:v1')) return null;
    attached++;
    if (source.includes(MARKER)) return source;
    const anchor = 'startRefresh();';
    if (!source.includes(anchor)) return null;
    return source.replace(anchor, '/*' + MARKER + '*/{const nodeReply=' + expression + ';if(nodeReply!==null){process.stdout.write(nodeReply);return;}}' + anchor);
  }

  const settingsFile = path.join(homeDir, '.claude/settings.json');
  if (fs.existsSync(settingsFile)) {
    const before = fs.readFileSync(settingsFile, 'utf8');
    let config;
    try { config = JSON.parse(before); }
    catch { return { ok: false, message: 'The existing claude hook settings are not valid JSON. Their contents were left unchanged.' }; }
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
              originals.push({ file: settingsFile, runtime: 'claude', before: argument });
              return updated;
            }
            return argument;
          });
        }
      }
    }
    if (changed) writes.push({ file: settingsFile, body: JSON.stringify(config, null, 2) + '\n' });
  }

  if (!attached) return { ok: false, message: 'No claude Central caller was found.', count: 0 };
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
  const changedFiles = writes.map((w) => w.file);
  try {
    const ensured = require('./claude-desktop-session.cjs').ensureCrossSessionInboundForActiveConfigs({ homeDir, env });
    for (const r of (ensured && ensured.results) || []) {
      if (r && r.changed && r.settingsFile && !changedFiles.includes(r.settingsFile)) changedFiles.push(r.settingsFile);
    }
  } catch { /* best-effort */ }
  return { ok: true, runtime: 'claude', count: attached, changedFiles };
}

function stripNodeCoreWrapper(source) {
  if (typeof source !== 'string' || !source.includes(MARKER)) return source;
  const tag = '/*' + MARKER + '*/';
  const start = source.indexOf(tag);
  if (start < 0) return source;
  const anchor = 'startRefresh();';
  const anchorIdx = source.indexOf(anchor, start);
  if (anchorIdx < 0) return source;
  return source.slice(0, start) + source.slice(anchorIdx);
}

function isNlcManagedHookEntry(entry) {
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

function detachClaudeHooks({ homeDir = os.homedir(), env = process.env } = {}) {
  const configDir = env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude');
  const settingsFile = path.join(configDir, 'settings.json');
  const changedFiles = [];
  let removed = 0;
  if (!fs.existsSync(settingsFile)) {
    return { ok: true, runtime: 'claude', removed: 0, changedFiles };
  }
  const before = fs.readFileSync(settingsFile, 'utf8');
  let config;
  try { config = JSON.parse(before); } catch {
    return { ok: false, runtime: 'claude', removed: 0, changedFiles, reason: 'invalid_json' };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config) || !config.hooks || typeof config.hooks !== 'object') {
    return { ok: true, runtime: 'claude', removed: 0, changedFiles };
  }
  let changed = false;
  for (const [eventName, entries] of Object.entries(config.hooks)) {
    if (!Array.isArray(entries)) continue;
    const kept = [];
    for (const entry of entries) {
      if (isNlcManagedHookEntry(entry)) {
        removed += 1;
        changed = true;
        continue;
      }
      if (entry && Array.isArray(entry.hooks)) {
        for (const hook of entry.hooks) {
          if (!Array.isArray(hook.args)) continue;
          hook.args = hook.args.map((arg) => {
            const stripped = stripNodeCoreWrapper(arg);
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
  return { ok: true, runtime: 'claude', removed, changedFiles };
}

function findClaudeDesktopConfigDirs({ homeDir = os.homedir(), platform = process.platform, env = process.env } = {}) {
  const candidates = [];
  if (platform === 'win32') {
    const roaming = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    const local = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    candidates.push(path.join(roaming, 'Claude'));
    const packagesDir = path.join(local, 'Packages');
    try {
      for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^Claude_/i.test(entry.name)) continue;
        candidates.push(path.join(packagesDir, entry.name, 'LocalCache', 'Roaming', 'Claude'));
      }
    } catch { /* no MSIX Packages dir */ }
  } else if (platform === 'darwin') {
    candidates.push(path.join(homeDir, 'Library', 'Application Support', 'Claude'));
  } else {
    candidates.push(path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'Claude'));
  }
  const seen = new Set();
  const existing = [];
  for (const dir of candidates) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) existing.push(dir);
    } catch { /* ignore */ }
  }
  return existing;
}

function registerOpenskyMcp({ executablePath, stateRoot = '', homeDir = os.homedir(), platform = process.platform, env = process.env } = {}) {
  try { require('./claude-desktop-session.cjs').ensureCrossSessionInboundForActiveConfigs({ homeDir, env }); } catch { /* best-effort */ }
  const targets = [];
  const claudeCodeFile = path.join(homeDir, '.claude.json');
  const claudeConfigDir = env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude');
  if (fs.existsSync(claudeCodeFile) || fs.existsSync(claudeConfigDir)) {
    targets.push({
      kind: 'claude-code',
      ...upsertJsonMcpServer({
        filePath: claudeCodeFile,
        serverName: 'nlc-opensky',
        entry: { type: 'stdio', command: executablePath, args: ['--opensky-mcp'] },
        stateRoot,
      }),
    });
  }
  for (const dir of findClaudeDesktopConfigDirs({ homeDir, platform, env })) {
    targets.push({
      kind: 'claude-desktop',
      ...upsertJsonMcpServer({
        filePath: path.join(dir, 'claude_desktop_config.json'),
        serverName: 'nlc-opensky',
        entry: { command: executablePath, args: ['--opensky-mcp'] },
        stateRoot,
      }),
    });
  }
  if (targets.length === 0) {
    return { ok: true, skipped: true, changed: false, reason: 'not_installed', targets: [] };
  }
  return {
    ok: targets.every((t) => t.ok !== false),
    skipped: false,
    changed: targets.some((t) => t.changed === true),
    targets,
  };
}

function unregisterOpenskyMcp({ stateRoot = '', homeDir = os.homedir(), platform = process.platform, env = process.env } = {}) {
  const targets = [];
  const claudeCodeFile = path.join(homeDir, '.claude.json');
  if (fs.existsSync(claudeCodeFile)) {
    targets.push({
      kind: 'claude-code',
      ...removeJsonMcpServer({ filePath: claudeCodeFile, serverName: 'nlc-opensky', stateRoot }),
    });
  }
  for (const dir of findClaudeDesktopConfigDirs({ homeDir, platform, env })) {
    const filePath = path.join(dir, 'claude_desktop_config.json');
    if (fs.existsSync(filePath)) {
      targets.push({
        kind: 'claude-desktop',
        ...removeJsonMcpServer({ filePath, serverName: 'nlc-opensky', stateRoot }),
      });
    }
  }
  return {
    ok: targets.every((t) => t.ok !== false),
    changed: targets.some((t) => t.changed === true),
    targets,
  };
}

function claudeReceivedInput(row, marker, sessionId) {
  if (row?.type !== 'user' || row.isSidechain || (row.sessionId && row.sessionId !== sessionId) ||
      (row.message?.role != null && row.message.role !== 'user')) return false;
  const content = row.message?.content ?? row.text;
  return typeof content === 'string' ? content.includes(marker) :
    Array.isArray(content) && content.some(part => part?.type === 'text' && part.text?.includes(marker));
}

function claudeCompleteWake(row) {
  if (!row.receiptFile || path.basename(row.receiptFile) !== row.sessionId + '.jsonl') return false;
  try { return fs.statSync(row.receiptFile).isFile(); } catch { return false; }
}

const driver = createRuntimeDriver({
  runtime: 'claude',
  discover(ctx = {}) {
    return desktopAgents(ctx).map((row) => ({ ...row, runtime: 'claude' }));
  },
  async inspect(ctx = {}) {
    const rows = await require('./claude-desktop-session.cjs').inspectSessions(ctx);
    if (!Array.isArray(rows)) return null;
    const nonSub = rows.filter((row) => row && !row.isSubagent);
    const matched = (ctx.agentId ? nonSub.find((row) => row.agentId === ctx.agentId) : null)
      || (ctx.sessionId ? nonSub.find((row) => row.sessionId === ctx.sessionId) : null)
      || null;
    return matched ? normalizeInspectResult(matched) : null;
  },
  async wake(packet, ctx = {}) {
    return require('./claude-desktop-wake.cjs').wake({ packet, ...ctx });
  },
  verifyReceipt({ row, marker, sessionId, file, maxBytes } = {}) {
    if (!marker) return null;
    if (row) {
      if (!claudeReceivedInput(row, marker, sessionId)) return null;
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
            if (claudeReceivedInput(parsed, marker, sessionId)) {
              const stamp = Date.parse(parsed.timestamp);
              return { verified: true, at: new Date(Number.isFinite(stamp) ? stamp : tail.mtimeMs).toISOString() };
            }
          } catch { /* ignore partial line */ }
        }
      }
    }
    return null;
  },
  claimsWake(name) { return require('./claude-desktop-session.cjs').isClaudeFamilyRuntime(name); },
  completeWake: claudeCompleteWake,
});

// how NLC Node's Central connection finds this runtime's desktop agent on a computer (Node itself names no runtime).
const desktop = Object.freeze({
  label: 'Claude Code',
  driver,
  // Imported registrations are lookup hints only. A sibling plug may not replace this runtime.
  receivedInput: claudeReceivedInput,
  completeWake: claudeCompleteWake,
  claimsWake(name) { return require('./claude-desktop-session.cjs').isClaudeFamilyRuntime(name); },
  credentialFiles(where) { return discoverInstallationCredentialFiles(where); },
  places({ homeDir, platform, env }) {
    const local = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    const roaming = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return [env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude'), ...(platform === 'darwin'
      ? ['/Applications/Claude.app', path.join(homeDir, 'Applications', 'Claude.app'), path.join(homeDir, 'Library', 'Application Support', 'Claude')]
      : platform === 'win32' ? [path.join(local, 'AnthropicClaude'), path.join(local, 'Programs', 'Claude'), path.join(roaming, 'Claude')] : [])];
  },
  configRoot({ homeDir, env }) { return env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude'); },
  installerArgs(where) { return []; },
  ensureCentralMcp({ setup, homeDir = os.homedir(), platform = process.platform, env = process.env, stateRoot = '', nodeDir = path.dirname(process.execPath), runner = null, gapFillOnly = false } = {}) {
    const root = env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude');
    const targetFiles = [path.join(root, '.claude.json')];
    const homeClaudeJson = path.join(homeDir, '.claude.json');
    if (!env.CLAUDE_CONFIG_DIR && path.resolve(homeClaudeJson) !== path.resolve(targetFiles[0])) {
      targetFiles.push(homeClaudeJson);
    }
    return installCentralMcpFiles({
      runtime: 'claude',
      configRoot: root,
      targetFiles,
      setup,
      includeType: true,
      stateRoot,
      nodeDir,
      platform,
      runner,
      createDir: true,
      gapFillOnly,
    });
  },
  companions: Object.freeze([
    Object.freeze({
      name: 'claude-desktop',
      label: 'Claude Desktop',
      places({ homeDir = os.homedir(), platform = process.platform, env = process.env } = {}) {
        const local = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
        const roaming = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
        const existing = findClaudeDesktopConfigDirs({ homeDir, platform, env });
        const defaults = platform === 'darwin'
          ? [path.join(homeDir, 'Library', 'Application Support', 'Claude'), '/Applications/Claude.app', path.join(homeDir, 'Applications', 'Claude.app')]
          : platform === 'win32'
            ? [path.join(roaming, 'Claude'), path.join(local, 'AnthropicClaude'), path.join(local, 'Programs', 'Claude')]
            : [path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'Claude')];
        return [...new Set([...existing, ...defaults])];
      },
      configRoot({ homeDir = os.homedir(), platform = process.platform, env = process.env } = {}) {
        if (typeof env.NLC_CLAUDE_DESKTOP_CONFIG_DIR === 'string' && env.NLC_CLAUDE_DESKTOP_CONFIG_DIR.trim()) {
          return env.NLC_CLAUDE_DESKTOP_CONFIG_DIR.trim();
        }
        const existing = findClaudeDesktopConfigDirs({ homeDir, platform, env });
        if (existing.length) return existing[0];
        if (platform === 'win32') return path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Claude');
        if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'Claude');
        return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'Claude');
      },
      installerArgs() { return []; },
      ensureCentralMcp({ setup, homeDir = os.homedir(), platform = process.platform, env = process.env, stateRoot = '', nodeDir = path.dirname(process.execPath), runner = null, gapFillOnly = false } = {}) {
        const explicit = typeof env.NLC_CLAUDE_DESKTOP_CONFIG_DIR === 'string' && env.NLC_CLAUDE_DESKTOP_CONFIG_DIR.trim()
          ? env.NLC_CLAUDE_DESKTOP_CONFIG_DIR.trim()
          : '';
        const existing = findClaudeDesktopConfigDirs({ homeDir, platform, env });
        const fallbackDir = platform === 'win32'
          ? path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Claude')
          : platform === 'darwin'
            ? path.join(homeDir, 'Library', 'Application Support', 'Claude')
            : path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'Claude');
        const root = explicit || existing[0] || fallbackDir;
        const dirs = explicit ? [root] : (existing.length ? existing : [root]);
        return installCentralMcpFiles({
          runtime: 'claude-desktop',
          configRoot: root,
          targetFiles: dirs.map((dir) => path.join(dir, 'claude_desktop_config.json')),
          setup,
          includeType: false,
          stateRoot,
          nodeDir,
          platform,
          runner,
          createDir: true,
          gapFillOnly,
        });
      },
    }),
  ]),
  // the Claude desktop agents this computer can wake, each with the command the Doorbell runs to wake it: a real node program
  // running claude-desktop-wake.cjs (written beside Node's own state, so it exists as a file wherever Node runs). With no node program, no agent is offered.
  agents({ homeDir, env, platform, programDir, stateRoot }) { return desktopAgents({ homeDir, env, platform, programDir, stateRoot }); },
  applyBindingUpdates({ homeDir, env, stateRoot, updates, now }) { return require('./claude-desktop-session.cjs').applyBindingUpdates(stateRoot, updates, { homeDir, env, now }); },
  unboundSessionIds({ homeDir, env, stateRoot }) { return require('./claude-desktop-session.cjs').unboundSessionIds({ homeDir, env, stateRoot }); },
  sessionWatchDirs({ homeDir, env }) { return require('./claude-desktop-session.cjs').sessionWatchDirs({ homeDir, env }); },
  inspectSessions(args) { return require('./claude-desktop-session.cjs').inspectSessions(args); },
  registerOpenskyMcp,
  unregisterOpenskyMcp,
  protectedProcesses: Object.freeze({
    names: ['claude', 'claude.exe'],
    cmdPatterns: [/claude-gateway-stdio/i, /claude-agentmail-stdio/i, /local-agentmail/i, /--ant-search-server/i],
  }),
});

module.exports = {
  desktop,
  RUNTIME: 'claude',
  MARKER,
  attachClaudeHooks,
  attach: attachClaudeHooks,
  detachClaudeHooks,
  detach: detachClaudeHooks,
  deliverPort: (opts) => deliverPort({ settingsFile: path.join(os.homedir(), '.claude', 'settings.json'), ...opts, plug: 'claude' }),
  registerDoorbell,
  ringDoorbell,
};
