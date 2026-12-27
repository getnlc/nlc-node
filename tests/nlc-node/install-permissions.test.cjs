'use strict';
// A file moved out of a temporary folder keeps that folder's permissions. What NLC Node installs must carry only those of the folder it lands in.
// Everything here runs in throwaway folders. "BU" (the computer's Users group) stands for whatever else the temporary folder lets write.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { restrictStateFolder } = require('../../lib/nlc-node/local-state.cjs');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPTS = ['installer/nlc-node/one-line', 'ui/lib/node-install'];
const windows = { skip: process.platform !== 'win32' };
const system32 = (name) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
const tmp = (t, name) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), name)); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const icacls = (...args) => execFileSync(system32('icacls.exe'), args, { stdio: 'ignore', windowsHide: true });
const openToUsers = (dir) => icacls(dir, '/grant', '*S-1-5-32-545:(OI)(CI)M');
function access(t, target) {
  const list = path.join(tmp(t, 'acl-'), 'list');
  icacls(target, '/save', list, '/T', '/C');
  return fs.readFileSync(list, 'utf16le');
}

for (const from of SCRIPTS) {
  test(`${from}/install.ps1: a new installation and an update take no permission from the temporary folder`, windows, (t) => {
    const temp = tmp(t, 'perm-temp-');
    openToUsers(temp);
    const local = tmp(t, 'perm-local-');
    const me = /S-1-[0-9-]+/.exec(execFileSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }))[0];
    icacls(local, '/inheritance:r', '/grant:r', `*${me}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F');
    const server = tmp(t, 'perm-server-');
    const published = path.join(server, 'downloads', 'nlc-node', 'payload');
    const source = tmp(t, 'perm-payload-');
    fs.mkdirSync(path.join(source, 'tools'));
    for (const file of ['NLC Node.exe', 'NLC Node Host.exe', 'tools/tool.exe']) fs.writeFileSync(path.join(source, file), 'not a program');
    fs.mkdirSync(published, { recursive: true });
    const zip = path.join(published, 'win-x64.zip');
    execFileSync(system32('tar.exe'), ['-a', '-cf', zip, '-C', source, 'NLC Node.exe', 'NLC Node Host.exe', 'tools']);
    fs.writeFileSync(`${zip}.sha256`, `${crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex')}  win-x64.zip\n`);

    const script = path.join(server, 'install.ps1');
    fs.writeFileSync(script, fs.readFileSync(path.join(ROOT, from, 'install.ps1'), 'utf8').replaceAll('__NLC_ORIGIN__', pathToFileURL(server).href));
    // Nothing is started, stopped or written to the registry: the run ends where the installer would set up the start at sign-in.
    const run = "function Start-Process {}; function Get-Process {}; function New-ItemProperty { throw 'files-are-in-place' }; "
      + "try { Invoke-Expression (Get-Content -Raw -LiteralPath $env:T_SCRIPT) } catch { if ($_ -notmatch 'files-are-in-place') { throw } }; exit 0";
    const env = { ...process.env, TEMP: temp, TMP: temp, LOCALAPPDATA: local, APPDATA: local, T_SCRIPT: script, NLC_NODE_UNINSTALL: '', NLC_NODE_EXPECT_SHA: '' };
    for (const name of Object.keys(env)) if (name.toUpperCase() === 'PSMODULEPATH') delete env[name];
    const installed = path.join(local, 'Programs', 'NLC Node');
    for (const which of ['new installation', 'update']) {
      const done = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', run], { env, encoding: 'utf8', windowsHide: true, timeout: 90000 });
      assert.equal(done.status, 0, `${which}: ${done.stdout}${done.stderr}`);
      assert.ok(fs.existsSync(path.join(installed, 'tools', 'tool.exe')), which);
      assert.doesNotMatch(access(t, installed), /;;;BU\)/, `${which}: the program folder is open to whoever may write to Temp`);
      assert.deepEqual(fs.readdirSync(path.dirname(installed)), ['NLC Node'], 'nothing is left beside it');
    }
  });

  for (const kind of ['Mac', 'Linux']) {
    test(`${from}/install.sh on ${kind}: what is moved into place was not unpacked in the temporary folder`, { skip: spawnSync('sh', ['-c', 'exit 0']).status !== 0 }, (t) => {
      const dir = tmp(t, 'perm-sh-');
      const posix = (file) => file.replaceAll('\\', '/');
      for (const sub of ['stubs', 'temp', 'home', 'pack/NLC Node.app/Contents/MacOS', 'pack/NLC Node']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
      fs.writeFileSync(path.join(dir, 'pack', 'NLC Node', 'NLC Node Host'), 'x');
      const stub = (name, body) => fs.writeFileSync(path.join(dir, 'stubs', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      stub('uname', kind === 'Mac' ? 'echo Darwin' : '[ "$1" = "-m" ] && echo x86_64 || echo Linux');
      stub('curl', 'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; http*|__*) url="$1" ;; esac; shift; done\n'
        + 'case "$url" in *.sha256) (sha256sum "$T_DIR/payload.tar.gz" 2>/dev/null || shasum -a 256 "$T_DIR/payload.tar.gz") > "$out" ;; *) cp "$T_DIR/payload.tar.gz" "$out" ;; esac');
      // Ends the run at the move, so nothing is set up or started.
      stub('mv', 'echo "$1" > "$T_DIR/moved-from"; exit 1');
      const env = { ...process.env, T_DIR: posix(dir), HOME: posix(path.join(dir, 'home')), TMPDIR: posix(path.join(dir, 'temp')), XDG_DATA_HOME: '',
        NLC_NODE_FORCE_ARCH: 'arm64', NLC_NODE_UNINSTALL: '', NLC_NODE_EXPECT_SHA: '' };
      const script = posix(path.join(ROOT, from, 'install.sh'));
      const done = spawnSync('sh', ['-c', 'cd "$T_DIR" && (cd pack && tar -czf ../payload.tar.gz .) && PATH="$(cd stubs && pwd):$PATH" sh "$1"', 'sh', script], { env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
      const moved = path.join(dir, 'moved-from');
      assert.ok(fs.existsSync(moved), `the move was not reached: ${done.stdout}${done.stderr}`);
      const source_ = fs.readFileSync(moved, 'utf8').trim();
      assert.ok(source_.includes(`/${path.basename(dir)}/home/`), `unpacked outside the folder it is installed in: ${source_}`);
    });
  }
}

test('a file that reached the private state folder from a temporary folder loses that folder\'s permissions at the next start', windows, (t) => {
  const state = tmp(t, 'perm-state-');
  assert.equal(restrictStateFolder(state), true);
  const inside = path.join(state, 'webview2', 'component');
  fs.mkdirSync(inside, { recursive: true });
  icacls(path.join(state, 'webview2'), '/grant', '*S-1-15-2-1:(OI)(CI)RX'); // an app container's own access, as the window's browser gives
  const temp = tmp(t, 'perm-temp-');
  openToUsers(temp);
  fs.writeFileSync(path.join(temp, 'rules.pb'), 'x');
  fs.renameSync(path.join(temp, 'rules.pb'), path.join(inside, 'rules.pb'));
  assert.match(access(t, state), /;;;BU\)/, 'the move brought the permission along');
  assert.equal(restrictStateFolder(state), true);
  assert.doesNotMatch(access(t, state), /;;;BU\)/);
  assert.match(access(t, path.join(state, 'webview2')), /;;;AC\)/, 'access given on purpose stays');
});

// The window's browser unpacks its own updates in the temporary folder and moves them into its data folder. The order of the launcher's
// own steps is read here; that the browser really gets the folder is shown on a Windows build machine.
test('the window\'s browser is started with a temporary folder inside the private folder, and nothing else is', () => {
  const launcher = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/windows/launcher.cpp'), 'utf8').replaceAll('\r\n', '\n');
  assert.match(launcher, /stateDirectory \+ L"\\\\webview2-temp"/);
  assert.match(launcher, /L"TMP", L"TEMP"/);
  const start = launcher.slice(launcher.indexOf('static void startWebView()'), launcher.indexOf('static LRESULT CALLBACK nodeWindowProc'));
  assert.ok(start.indexOf('useOwnTemp(stateDirectory)') > 0, 'the browser gets its own temporary folder');
  assert.ok(start.indexOf('useOwnTemp(stateDirectory)') < start.indexOf('CreateCoreWebView2EnvironmentWithOptions('), 'before the browser can start');
  assert.match(start, /\(HRESULT controllerResult, ICoreWebView2Controller\* controller\) -> HRESULT \{\n\s+restoreTemp\(\);/, 'given back once the browser runs');
  assert.match(start, /if \(FAILED\(result\) \|\| environment == nullptr\) \{ restoreTemp\(\);/);
  assert.match(start, /if \(FAILED\(started\)\) \{\s*restoreTemp\(\);/);
});
