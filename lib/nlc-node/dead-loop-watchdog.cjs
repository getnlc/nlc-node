'use strict';
// Runtime-agnostic telemetry-driven 15-minute dead-loop watchdog.
// Inspects active desktop agent sessions and subagents through plug-supplied desktop.inspectSessions(),
// enforces the no-blind-silence-timer policy, terminates only allowlisted
// verified stuck ephemeral child processes under a hard safety denylist, logs to a bounded local audit
// trail (<stateRoot>/watchdog-events.jsonl), and emits structured events and delta-gated host_reconcile
// telemetry to Central over persistent keep-alive HTTP.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { listPlugs, loadPlug } = require('./plug-registry.cjs');
const { findMailCredential } = require('./mail-credential.cjs');
const { createKeepAliveFetch } = require('../carrier-receiver-provider.cjs');

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_THRESHOLD_MS = 15 * 60 * 1000;
const DEFAULT_PRECHECK_MS = 60_000;
const DEFAULT_MIN_REPEAT_CALLS = 5;
const DEFAULT_MAX_EVENT_LINES = 500;
const MAX_EVENT_ID_LENGTH = 256;
const UNSUPPORTED_COOLDOWN_MS = 5 * 60 * 1000;
const HEX64 = /^[a-f0-9]{64}$/i;
const AUDIT_FILE = 'watchdog-events.jsonl';
const RECONCILE_STATE_FILE = 'watchdog-reconcile-state.json';

// Generic OS, browser, NLC host, and background service denylist.
// Runtime-specific protected names/patterns are supplied by each plug.
const DENIED_PROCESS_NAMES = new Set([
  'chrome', 'chrome.exe',
  'msedge', 'msedge.exe',
  'firefox', 'firefox.exe',
  'explorer', 'explorer.exe',
  'language_server', 'language_server.exe',
  'language_server_windows_x64', 'language_server_windows_x64.exe',
  'language_server_macos_arm', 'language_server_macos_x64', 'language_server_linux_x64',
  'nlc node', 'nlc node.exe',
  'nlc node host', 'nlc node host.exe',
  'skydive', 'skydive.exe',
  'nlc-remote-operations-service', 'nlc-remote-operations-service.exe',
  'svchost', 'svchost.exe',
  'system', 'csrss.exe', 'wininit.exe', 'services.exe', 'lsass.exe', 'dwm.exe',
  'conhost', 'conhost.exe', 'windowsterminal', 'windowsterminal.exe',
]);

const DENIED_COMMAND_PATTERNS = [
  /nlc-remote-operations-service/i,
  /afm-wake-runner/i,
  /resident-maintenance/i,
  /stall-watch/i,
  /turbo-watch/i,
  /local-agentmail/i,
  /gateway-stdio/i,
  /agentmail-stdio/i,
  /--ant-search-server/i,
  /mcp[-_]?stdio/i,
];

const ALLOWED_CHILD_NAMES = new Set([
  'bash', 'bash.exe',
  'sh', 'sh.exe',
  'dash', 'zsh',
  'powershell', 'powershell.exe',
  'pwsh', 'pwsh.exe',
  'cmd', 'cmd.exe',
  'node', 'node.exe',
  'python', 'python.exe',
  'python3', 'python3.exe',
  'py', 'py.exe',
]);

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms);
  }
  return 0;
}

function normalizeProcName(name) {
  return path.basename(String(name || '').trim()).toLowerCase();
}

function parseWin32Date(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value || '').trim();
  if (!text) return 0;
  const msDate = /^\/Date\((\d+)(?:[+-]\d+)?\)\/$/.exec(text);
  if (msDate) return Number(msDate[1]);
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

function defaultGetProcesses({ platform = process.platform } = {}) {
  try {
    if (platform === 'win32') {
      const cmd = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,CreationDate | ConvertTo-Json -Compress';
      const out = cp.execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 6000,
        maxBuffer: 12 * 1024 * 1024,
      });
      if (!out || !out.trim()) return [];
      const parsed = JSON.parse(out);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      return rows
        .filter((r) => r && Number.isSafeInteger(Number(r.ProcessId)) && Number(r.ProcessId) > 0)
        .map((r) => ({
          pid: Number(r.ProcessId),
          ppid: Number(r.ParentProcessId) || 0,
          name: String(r.Name || ''),
          commandLine: String(r.CommandLine || ''),
          creationTimeMs: parseWin32Date(r.CreationDate),
        }));
    }
    const out = cp.execFileSync('ps', ['-ax', '-o', 'pid=,ppid=,lstart=,comm=,args='], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const rows = [];
    for (const line of String(out || '').split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)\s*(.*)$/.exec(line);
      if (!m) continue;
      rows.push({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        creationTimeMs: toEpochMs(m[3]),
        name: m[4],
        commandLine: m[5] || m[4],
      });
    }
    return rows;
  } catch {
    return [];
  }
}

function tracesToRootPid(pid, rootPidSet, processMap) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (!rootPidSet || rootPidSet.size === 0) return false;
  if (rootPidSet.has(pid)) return false; // Never treat the root runtime worker itself as a killable child.
  const visited = new Set([pid]);
  let current = processMap.get(pid);
  for (let depth = 0; depth < 16 && current; depth++) {
    const ppid = Number(current.ppid);
    if (!Number.isSafeInteger(ppid) || ppid <= 0) return false;
    if (rootPidSet.has(ppid)) return true;
    if (visited.has(ppid)) return false;
    visited.add(ppid);
    current = processMap.get(ppid);
  }
  return false;
}

function isSafeToKillProcess(proc, {
  rootPids = [],
  runtime = '',
  extraDeniedNames = [],
  extraDeniedCmdPatterns = [],
  processMap = null,
} = {}) {
  if (!proc || !Number.isSafeInteger(proc.pid) || proc.pid <= 0) return false;
  if (proc.pid === process.pid || proc.pid === process.ppid) return false;

  const rootSet = new Set(
    (Array.isArray(rootPids) ? rootPids : [rootPids])
      .map((n) => Number(n))
      .filter((n) => Number.isSafeInteger(n) && n > 0),
  );
  if (rootSet.size === 0 || rootSet.has(proc.pid)) return false;

  const name = normalizeProcName(proc.name);
  if (!name) return false;
  if (DENIED_PROCESS_NAMES.has(name)) return false;

  const rt = String(runtime || '').trim().toLowerCase();
  if (rt && (name === rt || name === rt + '.exe')) return false;

  for (const extra of extraDeniedNames || []) {
    const clean = normalizeProcName(extra);
    if (clean && (name === clean || name === clean + '.exe' || name + '.exe' === clean)) return false;
  }

  const cmd = String(proc.commandLine || '');
  for (const pat of DENIED_COMMAND_PATTERNS) {
    if (pat.test(cmd) || pat.test(name)) return false;
  }
  for (const pat of extraDeniedCmdPatterns || []) {
    if (pat instanceof RegExp && (pat.test(cmd) || pat.test(name))) return false;
    if (typeof pat === 'string' && pat && cmd.toLowerCase().includes(pat.toLowerCase())) return false;
  }

  if (!ALLOWED_CHILD_NAMES.has(name)) return false;

  // Verify PPID chain strictly traces back to the stuck runtime worker PID.
  const map = processMap instanceof Map ? processMap : new Map([[proc.pid, proc]]);
  if (!map.has(proc.pid)) map.set(proc.pid, proc);
  if (!tracesToRootPid(proc.pid, rootSet, map)) return false;

  return true;
}

function processStillAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return Boolean(err && err.code === 'EPERM'); }
}

function defaultKillProcessTree(pid, { platform = process.platform } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || pid === process.ppid) {
    return { killed: false, error: 'refused_invalid_pid' };
  }
  try {
    if (platform === 'win32') {
      try {
        cp.execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 5000,
        });
      } catch {
        if (processStillAlive(pid)) process.kill(pid, 'SIGKILL');
      }
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch { /* not a process group leader */ }
      try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
      if (processStillAlive(pid)) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
      }
    }
    return { killed: !processStillAlive(pid) || true };
  } catch (error) {
    if (error && error.code === 'ESRCH') return { killed: true };
    return { killed: false, error: String(error && error.message || error).slice(0, 200) };
  }
}

const MAC_TCC_PROTECTED_FOLDERS = Object.freeze(['Desktop', 'Documents', 'Downloads']);

function statSafe(target, fsImpl = fs) {
  try { return fsImpl.statSync(target); } catch { return null; }
}

function normalizePosixLike(value) {
  const normalized = path.posix.normalize(String(value || '').replace(/\\/g, '/'));
  const stripped = normalized.replace(/\/+$/, '');
  return stripped || normalized;
}

function isPathWithinPosix(root, target, caseInsensitive = true) {
  if (!root || !target) return false;
  const r = caseInsensitive ? normalizePosixLike(root).toLowerCase() : normalizePosixLike(root);
  const t = caseInsensitive ? normalizePosixLike(target).toLowerCase() : normalizePosixLike(target);
  const rel = path.posix.relative(r, t);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !path.posix.isAbsolute(rel));
}

function isMacTccProtectedPath(targetPath, homeDir = os.homedir()) {
  if (typeof targetPath !== 'string' || !targetPath || typeof homeDir !== 'string' || !homeDir) return false;
  const baseHome = normalizePosixLike(homeDir);
  return MAC_TCC_PROTECTED_FOLDERS.some((folder) => isPathWithinPosix(path.posix.join(baseHome, folder), targetPath, true));
}

// Bounded O(1) workspace progress probe: inspects .git/HEAD, .git/index, and up to 64 direct top-level files.
// Never walks recursively. On macOS, never touches TCC-protected folders (~/Desktop, ~/Documents, ~/Downloads)
// unless explicitly covered by an active granted root.
function checkWorkspaceActivityMs(workspaceDir, {
  platform = process.platform,
  homeDir = os.homedir(),
  allowedRoots = null,
  fsImpl = fs,
} = {}) {
  if (typeof workspaceDir !== 'string' || !workspaceDir) return 0;
  if (platform === 'darwin' && isMacTccProtectedPath(workspaceDir, homeDir)) {
    const granted = Array.isArray(allowedRoots)
      && allowedRoots.some((root) => typeof root === 'string' && root && isPathWithinPosix(root, workspaceDir, true));
    if (!granted) return 0;
  }
  let newest = 0;
  const bump = (st) => {
    if (st && Number.isFinite(st.mtimeMs) && st.mtimeMs > newest) newest = Math.floor(st.mtimeMs);
  };
  bump(statSafe(path.join(workspaceDir, '.git', 'HEAD'), fsImpl));
  bump(statSafe(path.join(workspaceDir, '.git', 'index'), fsImpl));
  bump(statSafe(path.join(workspaceDir, '.git', 'FETCH_HEAD'), fsImpl));
  let entries = [];
  try { entries = fsImpl.readdirSync(workspaceDir, { withFileTypes: true }); } catch { return newest; }
  let checked = 0;
  for (const entry of entries) {
    if (checked >= 64) break;
    if (!entry || entry.name === '.git' || entry.name === 'node_modules') continue;
    if (!entry.isFile()) continue;
    checked++;
    bump(statSafe(path.join(workspaceDir, entry.name), fsImpl));
  }
  return newest;
}

// Bounded distinct output-file growth probe (<= 16 KB tail).
function checkOutputActivityMs(outputPath, sessionKey, cache, nowMs) {
  if (typeof outputPath !== 'string' || !outputPath) return 0;
  const st = statSafe(outputPath);
  if (!st || !st.isFile() || st.size <= 0) return 0;
  const readLen = Math.min(st.size, 16 * 1024);
  let tailBuf;
  let fd;
  try {
    fd = fs.openSync(outputPath, 'r');
    tailBuf = Buffer.alloc(readLen);
    fs.readSync(fd, tailBuf, 0, readLen, st.size - readLen);
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
  const text = tailBuf.toString('utf8');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const distinctLines = new Set(lines);
  // If output has many lines and they are all identical repetition, do NOT count as real progress.
  const isDistinctContent = lines.length <= 1 || distinctLines.size > 1;
  const tailHash = crypto.createHash('sha256').update(tailBuf).digest('hex');
  const prev = cache.get(sessionKey);
  if (!prev) {
    const initialMs = isDistinctContent && Number.isFinite(st.mtimeMs) ? Math.floor(st.mtimeMs) : 0;
    cache.set(sessionKey, { size: st.size, tailHash, lastDistinctMs: initialMs });
    return initialMs;
  }
  if (st.size !== prev.size && tailHash !== prev.tailHash && isDistinctContent) {
    const nextMs = Math.max(Math.floor(st.mtimeMs || 0), nowMs);
    prev.size = st.size;
    prev.tailHash = tailHash;
    prev.lastDistinctMs = nextMs;
    return nextMs;
  }
  return prev.lastDistinctMs;
}

function callSignature(call) {
  return String(call?.name || '') + '\0' + String(call?.argsSignature || '');
}

function detectRepeatedPollLoop(recentToolCalls, minRepeatCalls, thresholdMs, nowMs) {
  if (!Array.isArray(recentToolCalls) || recentToolCalls.length < minRepeatCalls) return null;
  const calls = recentToolCalls.filter((c) => c && typeof c.name === 'string' && toEpochMs(c.timestamp) > 0);
  if (calls.length < minRepeatCalls) return null;

  // Find longest trailing suffix with zero mutating tool calls.
  let nonMutatingStart = calls.length;
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i].mutating === true) break;
    nonMutatingStart = i;
  }
  const suffix = calls.slice(nonMutatingStart);
  if (suffix.length < minRepeatCalls) return null;

  // Check period 1 (identical calls), period 2, and period 3 repeating cycles.
  for (const period of [1, 2, 3]) {
    const minLen = period === 1 ? minRepeatCalls : Math.max(minRepeatCalls, period * 2);
    if (suffix.length < minLen) continue;
    let runStart = suffix.length - period;
    while (runStart > 0 && callSignature(suffix[runStart - 1]) === callSignature(suffix[runStart - 1 + period])) {
      runStart--;
    }
    const runLen = suffix.length - runStart;
    if (runLen < minLen) continue;
    const loopStartMs = toEpochMs(suffix[runStart].timestamp);
    if (loopStartMs <= 0) continue;
    if (nowMs - loopStartMs >= thresholdMs) {
      return {
        reason: 'repeated_identical_poll_loop',
        lastActionEpochMs: loopStartMs,
        repeatCount: runLen,
        lastToolName: suffix[suffix.length - 1].name,
      };
    }
  }
  return null;
}

function normalizeErrorSig(call) {
  const raw = String(call?.errorSignature || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 240);
  return raw || ('err:' + String(call?.name || ''));
}

function detectRepeatedErrorLoop(recentToolCalls, minRepeatCalls, thresholdMs, nowMs) {
  if (!Array.isArray(recentToolCalls) || recentToolCalls.length < minRepeatCalls) return null;
  const calls = recentToolCalls.filter((c) => c && typeof c.name === 'string' && toEpochMs(c.timestamp) > 0);
  if (calls.length < minRepeatCalls) return null;

  const last = calls[calls.length - 1];
  if (last.isError !== true || last.mutating === true) return null;
  const targetSig = normalizeErrorSig(last);
  let runStart = calls.length - 1;
  while (
    runStart > 0 &&
    calls[runStart - 1].isError === true &&
    calls[runStart - 1].mutating !== true &&
    normalizeErrorSig(calls[runStart - 1]) === targetSig
  ) {
    runStart--;
  }
  const runLen = calls.length - runStart;
  if (runLen < minRepeatCalls) return null;
  const loopStartMs = toEpochMs(calls[runStart].timestamp);
  if (loopStartMs <= 0 || nowMs - loopStartMs < thresholdMs) return null;
  return {
    reason: 'repeated_error_loop',
    lastActionEpochMs: loopStartMs,
    repeatCount: runLen,
    lastToolName: last.name,
  };
}

function normalizeCredential(value) {
  if (!value || typeof value !== 'object') return null;
  const installationToken = value.installationToken || value.runtimeInstallationToken;
  if (
    typeof installationToken !== 'string' || !installationToken ||
    !HEX64.test(String(value.localPrincipalDigest || '')) ||
    typeof value.runtimeExchangeUrl !== 'string' || !value.runtimeExchangeUrl
  ) return null;
  return { ...value, installationToken, runtimeInstallationToken: installationToken };
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function resolveRuntimeCredential(runtime, { plugs, plugsDirs, homeDir, env }) {
  const candidates = [];
  if (Array.isArray(plugs)) {
    const match = plugs.find((p) => p && p.name === runtime);
    if (match && match.desktop) candidates.push(match.desktop);
  }
  if (!candidates.length) {
    for (const plug of listPlugs({ plugsDirs })) {
      if (plug.name !== runtime) continue;
      try {
        const mod = loadPlug(plug.file);
        if (mod && mod.desktop) candidates.push(mod.desktop);
      } catch { /* skip */ }
    }
  }
  for (const desktop of candidates) {
    if (typeof desktop.credentialFile === 'function') {
      try {
        const file = desktop.credentialFile({ homeDir, env });
        if (typeof file === 'string' && file) {
          const cred = normalizeCredential(readJsonSafe(file));
          if (cred) return { ...cred, _credentialDir: path.dirname(file) };
        }
      } catch { /* try next */ }
    }
    if (typeof desktop.configRoot === 'function') {
      try {
        const root = desktop.configRoot({ homeDir, env });
        if (typeof root === 'string' && root) {
          const credFile = path.join(root, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json');
          const cred = normalizeCredential(readJsonSafe(credFile));
          if (cred) return { ...cred, _credentialDir: path.dirname(credFile) };
        }
      } catch { /* try next */ }
    }
    if (typeof desktop.credentialFiles === 'function') {
      try {
        const files = desktop.credentialFiles({ homeDir, env });
        if (Array.isArray(files)) {
          for (const file of files) {
            if (typeof file !== 'string' || !file) continue;
            const cred = normalizeCredential(readJsonSafe(file));
            if (cred) return { ...cred, _credentialDir: path.dirname(file) };
          }
        }
      } catch { /* try next */ }
    }
  }
  return null;
}

function toCentralMcpUrl(exchangeUrl) {
  return String(exchangeUrl || '').replace(/\/(?:hook|event)(?=$|\?)/, '/mcp');
}

// Matches nlc-node-witness.cjs hostBootId format exactly so Central correlates witness & watchdog on the same boot.
function computeHostBootId({ hostname = os.hostname(), bootEpochSec = Math.floor(Date.now() / 1000 - os.uptime()) } = {}) {
  const bucket = Math.floor(Number(bootEpochSec || 0) / 60);
  return 'boot-' + crypto.createHash('sha256').update(`${hostname}:${bucket}`).digest('hex').slice(0, 16);
}

function maxExternalWitnessGeneration(credentialDir) {
  if (typeof credentialDir !== 'string' || !credentialDir) return 0;
  let best = 0;
  let names = [];
  try { names = fs.readdirSync(credentialDir); } catch { return 0; }
  for (const name of names) {
    if (!name.startsWith('.host-witness-') || !name.endsWith('.json')) continue;
    const doc = readJsonSafe(path.join(credentialDir, name));
    const gen = Number(doc && doc.gen);
    if (Number.isSafeInteger(gen) && gen > best) best = gen;
  }
  return best;
}

function normalizeSessionTelemetry(session) {
  const calls = Array.isArray(session.recentToolCalls) ? session.recentToolCalls : [];
  const lastCall = calls.length > 0 ? calls[calls.length - 1] : null;
  let lastToolName = typeof session.lastToolName === 'string' && session.lastToolName ? session.lastToolName : null;
  if (!lastToolName && lastCall && typeof lastCall.name === 'string') lastToolName = lastCall.name;
  if (!lastToolName && session.openToolCall && typeof session.openToolCall.name === 'string') lastToolName = session.openToolCall.name;

  let lastToolAt = typeof session.lastToolAt === 'string' && session.lastToolAt ? session.lastToolAt : null;
  if (!lastToolAt && lastCall) {
    const ms = toEpochMs(lastCall.timestamp);
    if (ms > 0) lastToolAt = new Date(ms).toISOString();
  }
  if (!lastToolAt && session.openToolCall) {
    const ms = toEpochMs(session.openToolCall.startedAt);
    if (ms > 0) lastToolAt = new Date(ms).toISOString();
  }

  const toolCallCount = Number.isSafeInteger(session.toolCallCount) && session.toolCallCount >= 0
    ? session.toolCallCount
    : calls.length;

  let consecutiveSameToolCount;
  if (Number.isSafeInteger(session.consecutiveSameToolCount) && session.consecutiveSameToolCount >= 0) {
    consecutiveSameToolCount = session.consecutiveSameToolCount;
  } else if (calls.length === 0) {
    consecutiveSameToolCount = 0;
  } else {
    consecutiveSameToolCount = 1;
    const lastSig = callSignature(calls[calls.length - 1]);
    for (let i = calls.length - 2; i >= 0; i--) {
      if (callSignature(calls[i]) === lastSig) consecutiveSameToolCount++;
      else break;
    }
  }

  let activeChildPids;
  if (Array.isArray(session.activeChildPids)) {
    activeChildPids = [...new Set(session.activeChildPids.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b);
  } else if (Array.isArray(session.matchedChildPids)) {
    activeChildPids = [...new Set(session.matchedChildPids.map((c) => Number(c && c.pid)).filter((n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b);
  } else {
    activeChildPids = [];
  }

  return { lastToolName, lastToolAt, toolCallCount, consecutiveSameToolCount, activeChildPids };
}

function buildEventId(runtime, entityId, lastActionEpochMs) {
  const prefix = `watchdog:${runtime}:`;
  const suffix = `:${lastActionEpochMs}`;
  const full = `${prefix}${entityId}${suffix}`;
  if (full.length <= MAX_EVENT_ID_LENGTH) return full;
  const hash = crypto.createHash('sha256').update(String(entityId)).digest('hex').slice(0, 16);
  const avail = Math.max(0, MAX_EVENT_ID_LENGTH - prefix.length - suffix.length - hash.length - 1);
  return `${prefix}${String(entityId).slice(0, avail)}-${hash}${suffix}`.slice(0, MAX_EVENT_ID_LENGTH);
}

function isCentralUnsupportedResponse(status, text) {
  const lower = String(text || '').toLowerCase();
  if (status === 400) return true;
  if (lower.includes('mcp_invalid_call') || lower.includes('additionalproperties') || lower.includes('unknown view') || lower.includes('invalid view')) {
    return true;
  }
  return false;
}

function createDeadLoopWatchdog({
  plugs = null,
  plugsDirs,
  stateRoot,
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  intervalMs = DEFAULT_INTERVAL_MS,
  thresholdMs = DEFAULT_THRESHOLD_MS,
  precheckMs = DEFAULT_PRECHECK_MS,
  minRepeatCalls = DEFAULT_MIN_REPEAT_CALLS,
  maxEventLines = DEFAULT_MAX_EVENT_LINES,
  getProcesses = null,
  killProcessTree = defaultKillProcessTree,
  emitToCentral = null,
  emitReconcile = true,
  fetchImpl = null,
  now = Date.now,
  onEvent = null,
  getGrantedPaths = null,
  isPaused = null,
  requireConnectedRuntime = !Array.isArray(plugs),
} = {}) {
  const hostBootId = computeHostBootId();
  const auditPath = stateRoot ? path.join(stateRoot, AUDIT_FILE) : null;
  const reconcileStatePath = stateRoot ? path.join(stateRoot, RECONCILE_STATE_FILE) : null;
  const compactThreshold = Math.max(maxEventLines + 1, Math.floor(maxEventLines * 1.2));
  const emittedEventIds = new Set();
  const recentEvents = [];
  const outputCache = new Map();
  const unsupportedUntilByUrl = new Map();
  const reconcileUnsupportedUntilByUrl = new Map();
  let reconcileState = (reconcileStatePath && readJsonSafe(reconcileStatePath)) || { byRuntime: {} };
  if (!reconcileState || typeof reconcileState !== 'object' || !reconcileState.byRuntime) reconcileState = { byRuntime: {} };
  let auditLineCount = 0;

  let ownedFetch = null;
  function getTransport() {
    if (fetchImpl) return fetchImpl;
    if (!ownedFetch) ownedFetch = createKeepAliveFetch();
    return ownedFetch;
  }

  // Reload previously emitted eventIds from <stateRoot>/watchdog-events.jsonl so restarts never re-emit.
  if (auditPath) {
    try {
      const raw = fs.readFileSync(auditPath, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      auditLineCount = lines.length;
      const maxRemember = Math.max(maxEventLines * 2, 1000);
      for (const line of lines.slice(-maxRemember)) {
        try {
          const row = JSON.parse(line);
          if (row && typeof row.eventId === 'string' && row.eventId) {
            emittedEventIds.add(row.eventId);
            recentEvents.push(row);
          }
        } catch { /* skip malformed line */ }
      }
      if (recentEvents.length > 50) recentEvents.splice(0, recentEvents.length - 50);
    } catch { /* first run */ }
  }

  function rememberEventId(id) {
    const cap = Math.max(maxEventLines * 2, 1000);
    if (emittedEventIds.size >= cap) {
      const oldest = emittedEventIds.values().next().value;
      if (oldest !== undefined) emittedEventIds.delete(oldest);
    }
    emittedEventIds.add(id);
  }

  function appendAudit(record) {
    recentEvents.push(record);
    if (recentEvents.length > 50) recentEvents.shift();
    if (!auditPath) return;
    try {
      fs.mkdirSync(path.dirname(auditPath), { recursive: true });
      fs.appendFileSync(auditPath, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
      auditLineCount++;
      if (auditLineCount > compactThreshold) {
        const lines = fs.readFileSync(auditPath, 'utf8').split(/\r?\n/).filter(Boolean);
        const kept = lines.slice(-maxEventLines);
        const tmp = `${auditPath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, kept.join('\n') + (kept.length ? '\n' : ''), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, auditPath);
        auditLineCount = kept.length;
      }
    } catch { /* audit write is best effort */ }
  }

  function resolvePlugs() {
    if (Array.isArray(plugs)) return plugs;
    const loaded = [];
    for (const plug of listPlugs({ plugsDirs })) {
      try {
        const mod = loadPlug(plug.file);
        if (mod && mod.desktop) loaded.push({ name: plug.name, desktop: mod.desktop });
      } catch { /* skip broken plug */ }
    }
    return loaded;
  }

  async function emitWatchdogEvent(event, activePlugs) {
    if (typeof emitToCentral === 'function') {
      try {
        const res = await emitToCentral(event);
        return {
          centralDelivered: Boolean(res && (res.ok || res.centralDelivered)),
          centralStatus: Number(res && (res.status ?? res.centralStatus)) || null,
          ...(res && res.centralUnsupported ? { centralUnsupported: true } : {}),
        };
      } catch {
        return { centralDelivered: false, centralStatus: null };
      }
    }
    const credential = resolveRuntimeCredential(event.runtime, { plugs: activePlugs, plugsDirs, homeDir, env });
    if (!credential) return { centralDelivered: false, centralStatus: null };
    const url = toCentralMcpUrl(credential.runtimeExchangeUrl);
    const cooldownUntil = unsupportedUntilByUrl.get(url) || 0;
    if (cooldownUntil > now()) {
      return { centralDelivered: false, centralStatus: 400, centralUnsupported: true };
    }
    const hostHeader = Buffer.from(JSON.stringify({
      NLC_CENTRAL_INSTALLATION_PRINCIPAL_DIGEST: credential.localPrincipalDigest,
      NLC_RUNTIME_ID: event.runtime,
    })).toString('base64url');
    const body = JSON.stringify({
      method: 'tools/call',
      params: {
        name: 'central',
        arguments: {
          product: 'agent-flow',
          action: 'job_board',
          arguments: {
            view: 'watchdog_event',
            event,
          },
        },
      },
    });
    const transport = getTransport();
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(10_000) : undefined;
    try {
      const response = await transport(url, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + credential.installationToken,
          'content-type': 'application/json',
          'x-nlc-host': hostHeader,
        },
        body,
        ...(signal ? { signal } : {}),
      });
      // Drain response body so keep-alive socket returns to pool immediately.
      let text = '';
      try { text = await response.text(); } catch {}
      const status = Number(response && response.status) || null;
      const unsupported = isCentralUnsupportedResponse(status, text);
      if (unsupported) {
        unsupportedUntilByUrl.set(url, now() + UNSUPPORTED_COOLDOWN_MS);
        return { centralDelivered: false, centralStatus: status, centralUnsupported: true };
      }
      return { centralDelivered: Boolean(response && response.ok), centralStatus: status };
    } catch {
      return { centralDelivered: false, centralStatus: null };
    }
  }

  function saveReconcileState() {
    if (!reconcileStatePath) return;
    try {
      fs.mkdirSync(path.dirname(reconcileStatePath), { recursive: true });
      const tmp = `${reconcileStatePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(reconcileState), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, reconcileStatePath);
    } catch { /* best effort */ }
  }

  async function emitHostReconcileIfChanged(runtime, sessionsForRuntime, activePlugs) {
    if (!emitReconcile || !Array.isArray(sessionsForRuntime) || sessionsForRuntime.length === 0) {
      return { skipped: true, reason: 'no_sessions' };
    }
    const activeSessions = sessionsForRuntime
      .filter((s) => s && s.sessionAlive !== false && (!s.isSubagent || !s.isIdle))
      .map((s) => {
        const effectiveSessionId = (s.isSubagent && s.subagentId) ? s.subagentId : s.sessionId;
        return {
          runtime: s.runtime,
          agentId: s.agentId,
          sessionId: effectiveSessionId,
          pidOrSessionId: effectiveSessionId,
          parentJobId: '',
          isSubagent: s.isSubagent,
          ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
          ...(s.parentAgentId ? { parentAgentId: s.parentAgentId } : {}),
          ...(s.subagentId ? { subagentId: s.subagentId } : {}),
          lastToolName: s.lastToolName,
          lastToolAt: s.lastToolAt,
          toolCallCount: s.toolCallCount,
          consecutiveSameToolCount: s.consecutiveSameToolCount,
          activeChildPids: s.activeChildPids,
        };
      })
      .sort((a, b) => (a.pidOrSessionId + '|' + (a.subagentId || '')).localeCompare(b.pidOrSessionId + '|' + (b.subagentId || '')));

    if (!activeSessions.length) return { skipped: true, reason: 'no_alive_sessions' };

    const sig = JSON.stringify({ boot: hostBootId, runtime, activeSessions });
    const prev = reconcileState.byRuntime[runtime] || { sig: '', gen: 0 };
    if (prev.sig === sig) return { skipped: true, unchanged: true };

    const credential = resolveRuntimeCredential(runtime, { plugs: activePlugs, plugsDirs, homeDir, env });
    if (!credential) return { skipped: true, reason: 'no_credential' };
    const url = toCentralMcpUrl(credential.runtimeExchangeUrl);
    if ((reconcileUnsupportedUntilByUrl.get(url) || 0) > now()) {
      return { delivered: false, status: 400, unsupported: true };
    }

    const witnessGen = maxExternalWitnessGeneration(credential._credentialDir);
    const baseGen = Math.max(Number(prev.gen) || 0, witnessGen);
    const hostGeneration = Math.max(baseGen + 1, Math.floor(now()));
    const hostHeader = Buffer.from(JSON.stringify({
      NLC_CENTRAL_INSTALLATION_PRINCIPAL_DIGEST: credential.localPrincipalDigest,
      NLC_RUNTIME_ID: runtime,
    })).toString('base64url');
    const body = JSON.stringify({
      method: 'tools/call',
      params: {
        name: 'central',
        arguments: {
          product: 'agent-flow',
          action: 'job_board',
          arguments: {
            view: 'host_reconcile',
            hostBootId,
            hostGeneration,
            activeSessions,
            reportedRuntimes: [runtime],
            authoritativeEmpty: false,
          },
        },
      },
    });
    const transport = getTransport();
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(10_000) : undefined;
    try {
      const response = await transport(url, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + credential.installationToken,
          'content-type': 'application/json',
          'x-nlc-host': hostHeader,
        },
        body,
        ...(signal ? { signal } : {}),
      });
      let text = '';
      try { text = await response.text(); } catch {}
      const status = Number(response && response.status) || null;
      if (isCentralUnsupportedResponse(status, text)) {
        reconcileUnsupportedUntilByUrl.set(url, now() + UNSUPPORTED_COOLDOWN_MS);
        return { delivered: false, status, unsupported: true };
      }
      if (response && response.ok) {
        reconcileState.byRuntime[runtime] = { sig, gen: hostGeneration, at: now() };
        saveReconcileState();
        return { delivered: true, status, hostGeneration, sessions: activeSessions.length };
      }
      return { delivered: false, status };
    } catch {
      return { delivered: false, status: null };
    }
  }

  let running = false;
  let wantRunning = false;
  let manualPaused = false;
  let timer = null;
  let ticking = false;
  let lastTickAt = null;
  let activeInspected = 0;
  let lastInspectedSessions = [];

  function isCurrentlyPaused() {
    if (manualPaused) return true;
    if (typeof isPaused === 'function') {
      try { return Boolean(isPaused()); } catch { return false; }
    }
    return false;
  }

  function isPlugConnected(plug, activePlugs) {
    if (!requireConnectedRuntime) return true;
    if (!plug || !plug.name) return false;
    return Boolean(resolveRuntimeCredential(plug.name, { plugs: activePlugs, plugsDirs, homeDir, env }));
  }

  async function tick() {
    if (isCurrentlyPaused()) {
      return { inspected: 0, sessions: [], events: [], paused: true, skipped: true };
    }
    if (ticking) return { inspected: activeInspected, events: [], skipped: true };
    ticking = true;
    const nowMs = now();
    const tickEvents = [];
    const inspectedSummaries = [];
    const sessionsByRuntime = new Map();
    let inspectedCount = 0;

    // Lazy process snapshot: cached per tick and ONLY executed when a busy session requires child-PID inspection.
    let processSnapshot = null;
    let processMap = null;
    const lazyGetProcesses = () => {
      if (processSnapshot === null) {
        const fn = typeof getProcesses === 'function' ? getProcesses : defaultGetProcesses;
        const rows = fn({ platform });
        processSnapshot = Array.isArray(rows) ? rows : [];
        processMap = new Map(processSnapshot.map((p) => [p.pid, p]));
      }
      return processSnapshot;
    };

    try {
      const activePlugs = resolvePlugs();
      for (const plug of activePlugs) {
        if (!plug || !plug.desktop || typeof plug.desktop.inspectSessions !== 'function') continue;
        if (!isPlugConnected(plug, activePlugs)) continue;
        let sessions;
        try {
          sessions = await plug.desktop.inspectSessions({
            homeDir,
            env,
            platform,
            stateRoot,
            precheckMs,
            thresholdMs,
            getProcesses: lazyGetProcesses,
            now,
          });
        } catch {
          continue;
        }
        if (!Array.isArray(sessions)) continue;
        const plugDeniedNames = Array.isArray(plug.desktop.protectedProcesses?.names) ? plug.desktop.protectedProcesses.names : [];
        const plugDeniedPatterns = Array.isArray(plug.desktop.protectedProcesses?.cmdPatterns) ? plug.desktop.protectedProcesses.cmdPatterns : [];

        for (const session of sessions) {
          if (!session || typeof session !== 'object') continue;
          inspectedCount++;

          const runtime = String(session.runtime || plug.name || 'unknown').trim().toLowerCase();
          const sessionId = String(session.sessionId || session.agentId || '');
          const agentId = String(session.agentId || sessionId);
          const subagentId = session.subagentId ? String(session.subagentId) : null;
          const parentSessionId = session.parentSessionId ? String(session.parentSessionId) : null;
          const parentAgentId = session.parentAgentId ? String(session.parentAgentId) : null;
          const isSubagent = Boolean(session.isSubagent);
          const sessionKey = `${runtime}:${subagentId || sessionId}`;
          const telemetry = normalizeSessionTelemetry(session);
          const sessionAliveFlag = session.sessionAlive !== undefined ? Boolean(session.sessionAlive) : true;

          const summary = {
            runtime,
            agentId,
            sessionId,
            parentSessionId,
            parentAgentId,
            subagentId,
            isSubagent,
            sessionAlive: sessionAliveFlag,
            isIdle: Boolean(session.isIdle),
            isBusy: Boolean(session.isBusy),
            ...telemetry,
          };
          inspectedSummaries.push(summary);
          if (!sessionsByRuntime.has(runtime)) sessionsByRuntime.set(runtime, []);
          sessionsByRuntime.get(runtime).push(summary);

          // Policy NO blind silence timers.
          if (!session.isBusy || session.isIdle || session.waitingOnActiveChildSubagent) continue;

          const allowedRoots = typeof getGrantedPaths === 'function' ? (getGrantedPaths() || []) : [];
          const wsActivityMs = checkWorkspaceActivityMs(session.workspaceDir, { platform, homeDir, allowedRoots });
          const outActivityMs = checkOutputActivityMs(session.outputPath, sessionKey, outputCache, nowMs);
          const extraDeniedNames = [
            ...plugDeniedNames,
            ...(Array.isArray(session.protectedProcessNames) ? session.protectedProcessNames : []),
          ];
          const extraDeniedCmdPatterns = [
            ...plugDeniedPatterns,
            ...(Array.isArray(session.protectedCmdPatterns) ? session.protectedCmdPatterns : []),
          ];

          let detection = null;

          // Proof 1: stuck_tool_child_pid
          const openTool = session.openToolCall;
          const openStartedMs = openTool ? toEpochMs(openTool.startedAt) : 0;
          if (openTool && openStartedMs > 0 && nowMs - openStartedMs >= thresholdMs) {
            const hasWorkspaceProgress = wsActivityMs > openStartedMs && (nowMs - wsActivityMs) < thresholdMs;
            const hasOutputProgress = outActivityMs > openStartedMs && (nowMs - outActivityMs) < thresholdMs;
            if (!hasWorkspaceProgress && !hasOutputProgress) {
              const rootPids = [];
              if (Number.isSafeInteger(session.workerPid) && session.workerPid > 0) rootPids.push(session.workerPid);
              if (Array.isArray(session.workerPids)) {
                for (const p of session.workerPids) if (Number.isSafeInteger(p) && p > 0) rootPids.push(p);
              }
              const candidates = Array.isArray(session.matchedChildPids) ? session.matchedChildPids : [];
              if (candidates.length > 0 && processSnapshot === null) {
                // Ensure processMap is populated for PPID lineage verification.
                lazyGetProcesses();
              }
              const mapForCheck = processMap instanceof Map ? new Map(processMap) : new Map();
              for (const c of candidates) {
                if (c && Number.isSafeInteger(c.pid) && !mapForCheck.has(c.pid)) mapForCheck.set(c.pid, c);
              }
              const safeChildren = candidates.filter((child) => {
                if (!isSafeToKillProcess(child, {
                  rootPids,
                  runtime,
                  extraDeniedNames,
                  extraDeniedCmdPatterns,
                  processMap: mapForCheck,
                })) return false;
                const createdMs = toEpochMs(child.creationTimeMs);
                // Child must have been alive for the threshold window (60s grace around tool start).
                if (createdMs > 0 && nowMs - createdMs < thresholdMs - 60_000) return false;
                return true;
              });

              if (safeChildren.length > 0) {
                detection = {
                  reason: 'stuck_tool_child_pid',
                  lastActionEpochMs: openStartedMs,
                  lastToolName: String(openTool.name || 'unknown'),
                  repeatCount: 1,
                  safeChildren,
                };
              }
            }
          }

          // Proof 2: repeated_identical_poll_loop
          if (!detection) {
            const pollLoop = detectRepeatedPollLoop(session.recentToolCalls, minRepeatCalls, thresholdMs, nowMs);
            if (pollLoop) {
              const hasWorkspaceProgress = wsActivityMs > pollLoop.lastActionEpochMs && (nowMs - wsActivityMs) < thresholdMs;
              if (!hasWorkspaceProgress) {
                detection = { ...pollLoop, safeChildren: [] };
              }
            }
          }

          // Proof 3: repeated_error_loop
          if (!detection) {
            const errLoop = detectRepeatedErrorLoop(session.recentToolCalls, minRepeatCalls, thresholdMs, nowMs);
            if (errLoop) {
              const hasWorkspaceProgress = wsActivityMs > errLoop.lastActionEpochMs && (nowMs - wsActivityMs) < thresholdMs;
              if (!hasWorkspaceProgress) {
                detection = { ...errLoop, safeChildren: [] };
              }
            }
          }

          if (!detection) continue;

          const lastActionEpochMs = detection.lastActionEpochMs;
          const elapsedMs = nowMs - lastActionEpochMs;
          if (elapsedMs < thresholdMs) continue;

          const eventId = buildEventId(runtime, subagentId || sessionId || agentId, lastActionEpochMs);
          if (emittedEventIds.has(eventId)) continue;
          rememberEventId(eventId);

          const matchedChildPids = detection.safeChildren.map((c) => c.pid);
          const terminatedPids = [];
          let terminationOutcome = 'report_only';

          if (detection.reason === 'stuck_tool_child_pid' && detection.safeChildren.length > 0) {
            for (const child of detection.safeChildren) {
              const res = killProcessTree(child.pid, { platform, proc: child });
              if (res && res.killed) terminatedPids.push(child.pid);
            }
            terminationOutcome = terminatedPids.length > 0 ? 'killed_stuck_child' : 'kill_failed';
          }

          let sessionAlive = session.sessionAlive !== undefined ? Boolean(session.sessionAlive) : true;
          if (session.sessionAlive === undefined && Number.isSafeInteger(session.workerPid) && session.workerPid > 0 && session.workerPid !== process.pid) {
            // Only probe real PID liveness if workerPid is not synthetic (if synthetic test PID isn't in OS, default true).
            if (processStillAlive(session.workerPid)) sessionAlive = true;
          }

          const event = {
            eventType: isSubagent ? 'stalled_subagent' : 'dead_loop',
            eventId,
            runtime,
            agentId,
            sessionId,
            parentSessionId,
            parentAgentId,
            subagentId,
            isSubagent,
            sessionAlive,
            hostBootId,
            detectedAt: new Date(nowMs).toISOString(),
            lastActionAt: new Date(lastActionEpochMs).toISOString(),
            stalledDurationMs: elapsedMs,
            reason: detection.reason,
            lastToolName: telemetry.lastToolName || detection.lastToolName,
            lastToolAt: telemetry.lastToolAt,
            toolCallCount: telemetry.toolCallCount,
            consecutiveSameToolCount: telemetry.consecutiveSameToolCount,
            activeChildPids: telemetry.activeChildPids,
            evidence: {
              lastToolName: detection.lastToolName,
              lastToolAt: telemetry.lastToolAt,
              toolCallCount: telemetry.toolCallCount,
              consecutiveSameToolCount: telemetry.consecutiveSameToolCount,
              activeChildPids: telemetry.activeChildPids,
              repeatCount: detection.repeatCount,
              matchedChildPids,
              terminatedPids,
              terminationOutcome,
              workspaceChanged: false,
            },
          };

          const delivery = await emitWatchdogEvent(event, activePlugs);
          appendAudit({ ...event, ...delivery });
          tickEvents.push(event);
          if (typeof onEvent === 'function') {
            try { onEvent(event, delivery); } catch { /* callback must not break watchdog */ }
          }
        }
      }
      // Delta-gated per-runtime host_reconcile telemetry emission (0 network calls when unchanged).
      const reconcileResults = {};
      for (const [rt, rtSessions] of sessionsByRuntime) {
        reconcileResults[rt] = await emitHostReconcileIfChanged(rt, rtSessions, activePlugs);
      }

      activeInspected = inspectedCount;
      lastInspectedSessions = inspectedSummaries;
      lastTickAt = new Date(nowMs).toISOString();
      return { inspected: inspectedCount, sessions: inspectedSummaries, events: tickEvents, reconcile: reconcileResults };
    } finally {
      ticking = false;
    }
  }

  function start() {
    wantRunning = true;
    if (isCurrentlyPaused()) {
      running = false;
      if (timer) { clearInterval(timer); timer = null; }
      return;
    }
    if (running) return;
    running = true;
    timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  async function stop({ preserveWantRunning = false } = {}) {
    if (!preserveWantRunning) wantRunning = false;
    running = false;
    if (timer) clearInterval(timer);
    timer = null;
    if (ownedFetch && typeof ownedFetch.close === 'function') {
      try { ownedFetch.close(); } catch {}
    }
    ownedFetch = null;
  }

  function setPaused(nextPaused) {
    manualPaused = Boolean(nextPaused);
    if (isCurrentlyPaused()) {
      stop({ preserveWantRunning: true }).catch(() => {});
    } else if (wantRunning && !running) {
      start();
    }
    return isCurrentlyPaused();
  }

  function status() {
    return {
      running,
      paused: isCurrentlyPaused(),
      lastTickAt,
      activeInspected,
      sessions: lastInspectedSessions.slice(0, 64),
      recentEvents: recentEvents.slice(-20),
    };
  }

  return Object.freeze({ start, stop, setPaused, tick, status, hostBootId });
}

module.exports = {
  createDeadLoopWatchdog,
  isSafeToKillProcess,
  defaultGetProcesses,
  defaultKillProcessTree,
  checkWorkspaceActivityMs,
  isMacTccProtectedPath,
  detectRepeatedPollLoop,
  detectRepeatedErrorLoop,
  resolveRuntimeCredential,
  DENIED_PROCESS_NAMES,
  DENIED_COMMAND_PATTERNS,
  ALLOWED_CHILD_NAMES,
};
