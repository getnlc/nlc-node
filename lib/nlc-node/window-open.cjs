'use strict';
// Opens the Node window the proper way for a page that arrived without a working key: through this copy's own launcher, and if that
// cannot help, in the browser. The key itself is never in an address, a file made here or a command line: the browser gets a code that
// works once, within a minute.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { readLocalEndpoint } = require('./local-endpoint.cjs');
const { restrictToOwner } = require('./local-state.cjs');

const HANDOFF_FILE = 'open-window.html';
const LAUNCHER_FILE = 'launcher.json'; // written by a launcher that hands over the key: {"window":2,"pid":123}
const SAME_PAGE_MS = 30000;  // who asks this soon after a browser page opened gets no second one
const SAME_SHOW_MS = 3000;   // and a running launcher that was just brought forward is not brought forward again
const SAME_TRY_MS = 120000;  // asked again within this time: the launcher did not help, so use the browser
const CODE_MS = 60000;
const LAUNCH_MS = 15000;     // a new launcher has reported itself long before this, also on a busy computer
const BROWSER_EVERY_MS = 600000;
const BROWSER_TIMES = 3;     // pages can make the browser open this often in ten minutes, and no more

function launcherPath(nodeDir, platform) {
  if (platform === 'win32') return path.join(nodeDir, 'NLC Node.exe');
  if (platform === 'darwin') return path.join(nodeDir, 'NLC Node');
  return '';
}

// By its full path, so that no program of the same name in another folder is started instead.
function inSystem(...names) { return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...names); }

function run(file, args, env, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout, env: { ...process.env, ...env } }, (error, stdout) => resolve(error ? '' : String(stdout || '')));
  });
}

// Each looks at one running program, holds it, checks it and ends that same one. On Windows its number cannot be given out again while
// its handle is open. On a Mac the system's own object stands for this one run of the program; its user is asked for by number, and that
// answer counts only if the program is still running afterwards. It has to be this installation's exact file, run by this same user.
// They say: none | ended | unsure (a copy that could not be checked was left alone) | left (ours, and it did not go).
const STOP_WINDOWS = `
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $order = 'none', 'ended', 'unsure', 'left'; $said = 0
foreach ($p in @(Get-Process -Name 'NLC Node' -ErrorAction SilentlyContinue)) {
  if ($p.Path -and $p.Path -ne $env:NLC_LAUNCHER) { continue }
  try {
    if (-not $p.Handle) { throw 'not held' }
    if ($p.HasExited) { continue }
    $seen = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)" -ErrorAction Stop
    if (-not $seen.ExecutablePath) { throw 'no path' }
    if ($seen.ExecutablePath -ne $env:NLC_LAUNCHER) { continue }
    $owner = (Invoke-CimMethod -InputObject $seen -MethodName GetOwnerSid -ErrorAction Stop).Sid
    if (-not $owner) { throw 'no user' }
    if ($owner -ne $me) { continue }
    try { $p.Kill() } catch { }
    if ($p.WaitForExit(3000)) { $said = [Math]::Max($said, 1) } else { $said = 3 }
  } catch { $said = [Math]::Max($said, 2) }
}
$order[$said]`;
const STOP_MAC = `ObjC.import("AppKit");
function run(args) {
  var shell = Application.currentApplication(), order = ["none", "ended", "unsure", "left"], said = 0;
  shell.includeStandardAdditions = true;
  function note(word) { said = Math.max(said, order.indexOf(word)); }
  function gone(app, times) {
    for (var n = 0; n < times && !app.terminated; n++) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
    return app.terminated;
  }
  var me = shell.doShellScript("/usr/bin/id -u").trim(), all = $.NSWorkspace.sharedWorkspace.runningApplications;
  for (var i = 0; i < all.count; i++) {
    var app = all.objectAtIndex(i), url = app.executableURL;
    if (url.isNil()) { if (ObjC.unwrap(app.bundleIdentifier) === "com.nlc.node") note("unsure"); continue; }
    if (ObjC.unwrap(url.path) !== args[0]) continue;
    try {
      var owner = shell.doShellScript("/bin/ps -o uid= -p " + app.processIdentifier).trim();
      if (gone(app, 1)) continue;
      if (owner !== me) continue;
      app.terminate;
      if (!gone(app, 30)) { app.forceTerminate; gone(app, 30); }
      note(app.terminated ? "ended" : "left");
    } catch (error) { note("unsure"); }
  }
  return order[said];
}`;

// '' when the answer did not come in time. Whether the person has a window is decided by the new launcher's own report, not by this.
async function stopLauncher(launcher, platform) {
  const said = platform === 'win32'
    ? await run(inSystem('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', STOP_WINDOWS], { NLC_LAUNCHER: launcher })
    : await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', STOP_MAC, launcher]);
  return said.trim();
}

function launch(file) {
  const child = spawn(file, [], { detached: true, stdio: 'ignore', windowsHide: true });
  const exited = new Promise((resolve) => { child.on('error', resolve); child.on('exit', resolve); });
  child.unref();
  return { pid: child.pid, exited, end: () => child.kill() };
}

// False when the program could not be started or gave up at once, as xdg-open does on a computer without a browser. One that is still
// running after three seconds is taken to have worked. What rundll32 reports on Windows says nothing about the browser, so it is not used.
function start(file, args) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => resolve(false));
    child.on('exit', (status) => resolve(status === 0 || process.platform === 'win32'));
    child.unref();
    setTimeout(() => resolve(true), 3000);
  });
}

function createWindowOpener({
  stateRoot, nodeDir, platform = process.platform, port, now = () => Date.now(),
  exists = fs.existsSync, stop = stopLauncher, startImpl = start, launchImpl = launch, launchMs = LAUNCH_MS, codeMs = CODE_MS,
}) {
  const file = path.join(stateRoot, HANDOFF_FILE);
  let browserOpenedAt = -Infinity;
  let shown = { pid: 0, at: -Infinity }; // the launcher that came forward last
  let beyondAt = -Infinity;
  let launchedAt = -Infinity;
  let opening = null; // the asking that is going on now
  let restarted = false; // a launcher is restarted once in the life of this Node
  let browserAt = [];
  let code = null;

  const clean = () => { try { fs.rmSync(file, { force: true }); } catch { /* the next start removes it */ } };

  async function openInBrowser() {
    const at = port();
    if (!at) return false;
    try {
      clean();
      fs.writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
      restrictToOwner(file, platform);
      const made = { value: crypto.randomBytes(32).toString('base64url'), until: now() + codeMs };
      fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>NLC Node</title><script>location.replace(${JSON.stringify(`http://127.0.0.1:${at}/#c=${made.value}`)})</script>\n`);
      code = made;
      const timer = setTimeout(() => { if (code === made) { code = null; clean(); } }, codeMs);
      if (timer.unref) timer.unref();
      const [program, args] = platform === 'win32' ? [inSystem('rundll32.exe'), ['url.dll,FileProtocolHandler', file]] : [platform === 'darwin' ? 'open' : 'xdg-open', [file]];
      if (await startImpl(program, args) !== false) return true;
      if (code === made) { code = null; clean(); }
      return false;
    } catch { return false; }
  }

  // Three times in ten minutes, and beyond that at most once in two minutes: pages cannot open it without end, and nobody stays without
  // a way in.
  async function browserForPage() {
    browserAt = browserAt.filter((at) => now() - at < BROWSER_EVERY_MS);
    if (browserAt.length >= BROWSER_TIMES) {
      if (now() - beyondAt < SAME_TRY_MS) return '';
      beyondAt = now();
    }
    browserAt.push(now());
    return (await openInBrowser()) ? 'browser' : '';
  }

  // The number of the running launcher that knows how to hand over the key, or 0.
  function currentLauncher() {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(stateRoot, LAUNCHER_FILE), 'utf8'));
      if (!(record.window >= 2) || !Number.isInteger(record.pid) || record.pid <= 0) return 0;
      process.kill(record.pid, 0);
      return record.pid;
    } catch { return 0; }
  }

  // True when the person now has the launcher's window: the new launcher says that it runs, or it found a current one, which shows its own
  // window. One that says nothing is ended by the handle it was started with, so it cannot turn up later beside the browser page.
  async function bringUp(launcher) {
    const child = launchImpl(launcher);
    let ended = false;
    let code;
    child.exited.then((given) => { ended = true; code = given; });
    for (const until = Date.now() + launchMs; Date.now() < until;) {
      if (ended) return code === 0 && currentLauncher() !== 0; // any other code: it could not help, or the running copy does not answer
      if (currentLauncher() === child.pid) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!ended && currentLauncher() === child.pid) return true;
    child.end();
    return false;
  }

  // Says what opened. An older launcher is replaced by the one on disk, once; one that reported itself and still runs shows its window
  // again. Whatever goes wrong with a launcher, also when the system refuses to start it, the browser is next.
  async function openSomething(inLauncher, current) {
    const launcher = launcherPath(nodeDir, platform);
    const worthTrying = inLauncher ? !restarted && !current : current || now() - launchedAt >= SAME_TRY_MS;
    if (!launcher || !exists(launcher) || !worthTrying) return browserForPage();
    launchedAt = now();
    try {
      const replace = !current && !restarted;
      if (replace) restarted = true;
      if (!(replace && await stop(launcher, platform) === 'left') && await bringUp(launcher)) return 'launcher';
    } catch { /* the browser */ }
    return browserForPage();
  }

  return {
    // inLauncher: the page is showing inside a launcher that did not hand over a key. again: that same page asked before, 16 seconds ago.
    // Pages that ask together share one answer. That a launcher opened does not help its own window: that one is probably only slow, so it
    // waits until it asks again, and then gets the browser. A launcher that came in the meantime starts this anew.
    async open({ inLauncher = false, again = false } = {}) {
      const before = currentLauncher();
      while (opening) {
        const by = await opening;
        if (!(inLauncher && by === 'launcher')) return { ok: by !== '' };
      }
      if (now() - browserOpenedAt < SAME_PAGE_MS) return { ok: true };
      const current = currentLauncher();
      if (inLauncher && current && !(again && current === before)) return { ok: false };
      if (!inLauncher && current && current === shown.pid && now() - shown.at < SAME_SHOW_MS) return { ok: true };
      opening = openSomething(inLauncher, current).catch(() => '').then((by) => { if (by === 'browser') browserOpenedAt = now(); if (by === 'launcher') shown = { pid: currentLauncher(), at: now() }; opening = null; return by; });
      return { ok: (await opening) !== '' };
    },
    openInBrowser,
    // True once for the code in the page this Node just opened, then never again.
    redeem(given) {
      const held = code;
      if (!held || typeof given !== 'string') return false;
      const a = Buffer.from(given, 'utf8');
      const b = Buffer.from(held.value, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
      code = null;
      clean();
      return now() < held.until;
    },
    clean, // what an earlier run may have left behind
  };
}

// From another process of the same person: asks the running Node to open its window in the browser. The key before the port, as everywhere.
async function askRunningNode(stateRoot) {
  try {
    const key = fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim();
    const { port } = readLocalEndpoint(stateRoot);
    const answer = await fetch(`http://127.0.0.1:${port}/v1/window/open-in-browser`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5000) });
    return (await answer.json()).ok === true;
  } catch { return false; }
}

module.exports = { askRunningNode, createWindowOpener, stopLauncher, launch, STOP_WINDOWS, STOP_MAC, launcherPath, HANDOFF_FILE, LAUNCHER_FILE };
