'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

let accountId = '';
const systemTool = (name) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
function windowsAccount() {
  if (!accountId) accountId = (/S-1-[0-9-]+/.exec(execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })) || [''])[0];
  return accountId;
}

// Only this person's own account and the system may open the file. On Windows it otherwise inherits whatever its folder allows.
function restrictToOwner(file, platform = process.platform) {
  try {
    if (platform !== 'win32' || process.platform !== 'win32') { fs.chmodSync(file, 0o600); return true; }
    const account = windowsAccount();
    if (!account) return false;
    execFileSync(systemTool('icacls.exe'), [file, '/inheritance:r', '/grant:r', `*${account}:F`, '*S-1-5-18:F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    return true;
  } catch { return false; }
}

// True when the folder's written access list names this account and the system, in full, and nobody else. Windows writes the built-in
// Administrator (its number ends in 500) as LA.
function namesOnlyOwner(access, account) {
  const entries = access.match(/\([^)]*\)/g) || [];
  const mine = [account, ...(/-500$/.test(account) ? ['LA'] : [])].map((name) => `(A;OICI;FA;;;${name})`);
  return /D:P/.test(access) && entries.length === 2 && entries.includes('(A;OICI;FA;;;SY)') && entries.some((entry) => mine.includes(entry));
}

// True when an entry that a folder handed down names someone else than this account and the system. A file moved in from another
// folder keeps what that one handed down, although this folder no longer gives it. Access given on purpose (not handed down) and an
// app container's own (the window's browser) do not count.
function hasStrayAccess(saved, account) {
  const own = [account, 'SY', 'S-1-5-18', ...(/-500$/.test(account) ? ['LA'] : [])];
  return (saved.match(/\([AD];[^;()]*ID[^;()]*;[^()]*\)/g) || [])
    .map((entry) => entry.slice(1, -1).split(';')[5])
    .some((who) => !own.includes(who) && who !== 'AC' && !who.startsWith('S-1-15-'));
}

// Everything the Node keeps is private, not only the key: its installation key and the window's own data are in this folder too.
// The folder's whole access list is written in one step, so access another program gave to the folder does not stay. Access given to one
// single file inside does. A folder that is already right is left alone, because setting it walks through every file inside; it is
// set again when something inside still carries what another folder handed down, which setting it takes away.
// Every step has a time limit; together they stay under the minute that the launcher waits.
function restrictStateFolder(stateRoot) {
  if (process.platform !== 'win32') { try { fs.chmodSync(stateRoot, 0o700); return true; } catch { return false; } }
  const list = path.join(stateRoot, 'access.tmp');
  const icacls = (...args) => execFileSync(systemTool('icacls.exe'), args, { stdio: 'ignore', windowsHide: true, timeout: 10000 });
  const isPrivate = () => {
    icacls(stateRoot, '/save', list);
    return namesOnlyOwner(fs.readFileSync(list, 'utf16le'), account);
  };
  const isClean = () => {
    try { execFileSync(systemTool('icacls.exe'), [stateRoot, '/save', list, '/T', '/C'], { stdio: 'ignore', windowsHide: true, timeout: 2000 }); } catch { /* a file that cannot be read now; the rest was listed */ }
    try { return !hasStrayAccess(fs.readFileSync(list, 'utf16le'), account); } catch { return true; }
  };
  let account;
  try {
    account = windowsAccount();
    if (!account) return false;
    if (isPrivate() && isClean()) return true;
    try {
      execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
        "$a = New-Object Security.AccessControl.DirectorySecurity; $a.SetSecurityDescriptorSddlForm($env:NLC_ACCESS, 'Access'); [IO.Directory]::SetAccessControl($env:NLC_FOLDER, $a)"],
      { stdio: 'ignore', windowsHide: true, timeout: 20000, env: { ...process.env, NLC_ACCESS: `D:P(A;OICI;FA;;;${account})(A;OICI;FA;;;SY)`, NLC_FOLDER: stateRoot } });
    } catch { icacls(stateRoot, '/inheritance:r', '/grant:r', `*${account}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'); }
    return isPrivate();
  } catch { return false; } finally { try { fs.rmSync(list, { force: true }); } catch { /* harmless */ } }
}

function resolveStateRoot({ platform = process.platform, home = os.homedir(), localAppData = process.env.LOCALAPPDATA } = {}) {
  if (platform === 'win32') return path.win32.join(localAppData || path.join(home, 'AppData', 'Local'), 'NLC Node');
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'NLC Node');
  // Linux: the same folder the runtime plugs look in (packages/nlc-central-transport/plugs/plug-client.cjs), so a plug finds the Node's endpoint.
  return path.posix.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'nlc-node');
}

function ensureStateRoot(stateRoot = resolveStateRoot()) {
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  return stateRoot;
}

// A new key at every start, so one that was seen before is worth nothing afterwards. Everything that uses it reads the file each time,
// and reads it before the port: an older key is dead, and a new one is only ever next to the port of the Node that made it.
function renewPrivateToken(stateRoot) {
  const tokenPath = path.join(ensureStateRoot(stateRoot), 'token');
  const token = crypto.randomBytes(36).toString('base64url');
  const fresh = `${tokenPath}.new`;
  fs.rmSync(fresh, { force: true });
  fs.writeFileSync(fresh, '', { mode: 0o600, flag: 'wx' });
  restrictToOwner(fresh);
  fs.writeFileSync(fresh, `${token}\n`);
  for (let attempt = 1; ; attempt += 1) {
    try { fs.renameSync(fresh, tokenPath); break; } catch (error) {
      if (attempt >= 20) throw error; // Windows refuses while another program is reading the old one
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  return token;
}

// A record written before this boot belongs to a process that no longer exists. Windows hands process ids out again after a
// restart, so a leftover record whose id now belongs to another live process must never count as a running Node.
function predatesBoot(written, { now = Date.now(), uptimeSeconds = os.uptime() } = {}) {
  const at = typeof written === 'number' ? written : Date.parse(String(written || ''));
  if (!Number.isFinite(at)) return true;
  return at < now - uptimeSeconds * 1000 - 5000;
}

function acquireInstanceLock(stateRoot) {
  const lockPath = path.join(ensureStateRoot(stateRoot), 'instance.lock');
  try {
    const descriptor = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), 'utf8');
    return Object.freeze({
      acquired: true,
      release() {
        try { fs.closeSync(descriptor); } catch {}
        try { fs.unlinkSync(lockPath); } catch {}
      },
    });
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      try {
        const record = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (!Number.isInteger(record.pid) || record.pid <= 0) throw new Error('invalid lock pid');
        if (predatesBoot(record.createdAt)) throw new Error('lock written before this boot');
        process.kill(record.pid, 0);
        return Object.freeze({ acquired: false, release() {} });
      } catch (lockError) {
        if (lockError && lockError.code === 'EPERM') return Object.freeze({ acquired: false, release() {} });
        fs.unlinkSync(lockPath);
        return acquireInstanceLock(stateRoot);
      }
    }
    throw error;
  }
}

function readInstanceLock(stateRoot) {
  const lockPath = path.join(ensureStateRoot(stateRoot), 'instance.lock');
  try {
    const record = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return null;
    return Object.freeze({ pid: record.pid, createdAt: typeof record.createdAt === 'string' ? record.createdAt : '' });
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function stopRequestPath(stateRoot) {
  return path.join(ensureStateRoot(stateRoot), 'stop.request');
}

function requestStop(stateRoot) {
  fs.writeFileSync(stopRequestPath(stateRoot), `${new Date().toISOString()}\n`, { encoding: 'utf8', mode: 0o600 });
}

function consumeStopRequest(stateRoot) {
  const requestPath = stopRequestPath(stateRoot);
  try {
    fs.unlinkSync(requestPath);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

// A person's own Quit (the tray's Quit, or `--stop`) is remembered so the restart supervisor leaves the Node off until
// someone opens it again (any normal start clears it) or the computer signs in again (the sign-in entry starts it normally).
function userStoppedPath(stateRoot) {
  return path.join(ensureStateRoot(stateRoot), 'user-stopped.json');
}

function markUserStopped(stateRoot) {
  fs.writeFileSync(userStoppedPath(stateRoot), `${JSON.stringify({ at: new Date().toISOString() })}\n`, { encoding: 'utf8', mode: 0o600 });
}

function isUserStopped(stateRoot) {
  return fs.existsSync(userStoppedPath(stateRoot));
}

function clearUserStopped(stateRoot) {
  try { fs.unlinkSync(userStoppedPath(stateRoot)); } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
}

// What a start does about a person's earlier Quit: a normal start always clears it; the restart supervisor keeps only a Quit made since this boot.
function resolveStoppedState(stateRoot, { supervised = false, now = Date.now(), uptimeSeconds = os.uptime() } = {}) {
  const file = userStoppedPath(stateRoot);
  if (!fs.existsSync(file)) return Object.freeze({ was: false, cleared: false, hold: false });
  let at = '';
  try { at = JSON.parse(fs.readFileSync(file, 'utf8')).at || ''; } catch { at = ''; }
  if (!supervised || predatesBoot(at, { now, uptimeSeconds })) { clearUserStopped(stateRoot); return Object.freeze({ was: true, cleared: true, hold: false }); }
  return Object.freeze({ was: true, cleared: false, hold: true });
}

module.exports = { predatesBoot, resolveStoppedState, acquireInstanceLock, clearUserStopped, consumeStopRequest, renewPrivateToken, ensureStateRoot, isUserStopped, markUserStopped, namesOnlyOwner, readInstanceLock, requestStop, resolveStateRoot, restrictStateFolder, restrictToOwner, stopRequestPath, userStoppedPath };
