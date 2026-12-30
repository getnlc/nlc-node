'use strict';
// Regression test for Windows locked-binary updates and payload installer handoff:
// On Windows, an IDE (Antigravity/Claude/Codex) runs `NLC Node Host.exe --opensky-mcp` as a persistent stdio child
// and auto-respawns it if killed. Previously install.ps1 ran `Remove-Item $InstallDir -Recurse -Force` during updates,
// which wiped `central-transport\plugs\*` before failing on the locked `NLC Node Host.exe` — stranding all desktop
// agents offline in Central. These tests prove install.ps1 swaps cleanly even while `NLC Node Host.exe` is actively
// executing, preserves all plugs, cleans up stale `.old.*` files on later updates, and never kills `--opensky-mcp`
// during `-ForUpdate`.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPTS = ['installer/nlc-node/one-line/install.ps1', 'ui/lib/node-install/install.ps1'];
const windows = { skip: process.platform !== 'win32' };
const system32 = (name) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildPayloadZip(t, serverDir, { versionTag, copyNodeExe = false }) {
  const src = tmp(t, `payload-${versionTag}-`);
  fs.mkdirSync(path.join(src, 'central-transport', 'plugs'), { recursive: true });
  fs.mkdirSync(path.join(src, 'node-install'), { recursive: true });
  fs.writeFileSync(path.join(src, 'NLC Node.exe'), `launcher-${versionTag}`);
  if (copyNodeExe) {
    fs.copyFileSync(process.execPath, path.join(src, 'NLC Node Host.exe'));
  } else {
    fs.writeFileSync(path.join(src, 'NLC Node Host.exe'), `host-${versionTag}`);
  }
  fs.writeFileSync(path.join(src, 'central-transport', 'plugs', 'antigravity-plug.cjs'), `// ag-${versionTag}\n`);
  fs.writeFileSync(path.join(src, 'central-transport', 'plugs', 'claude-plug.cjs'), `// claude-${versionTag}\n`);
  fs.writeFileSync(path.join(src, 'node-install', 'install.ps1'), `# installer-${versionTag}\n`);

  const published = path.join(serverDir, 'downloads', 'nlc-node', 'payload');
  fs.mkdirSync(published, { recursive: true });
  const zip = path.join(published, 'win-x64.zip');
  if (fs.existsSync(zip)) fs.rmSync(zip, { force: true });
  execFileSync(system32('tar.exe'), ['-a', '-cf', zip, '-C', src, 'NLC Node.exe', 'NLC Node Host.exe', 'central-transport', 'node-install'], { windowsHide: true });
  const sha = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  fs.writeFileSync(`${zip}.sha256`, `${sha}  win-x64.zip\n`);
  return sha;
}

function runInstallUpToRegistry(scriptPath, localAppData) {
  const run = "function Start-Process {}; function Get-Process {}; function New-ItemProperty { throw 'files-are-in-place' }; "
    + "try { Invoke-Expression (Get-Content -Raw -LiteralPath $env:T_SCRIPT) } catch { if ($_ -notmatch 'files-are-in-place') { throw } }; exit 0";
  const env = {
    ...process.env,
    LOCALAPPDATA: localAppData,
    APPDATA: localAppData,
    T_SCRIPT: scriptPath,
    NLC_NODE_UNINSTALL: '',
    NLC_NODE_EXPECT_SHA: '',
  };
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'PSMODULEPATH') delete env[name];
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', run], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90000,
  });
}

test('both copies of install.ps1 are identical and contain no destructive InstallDir Remove-Item during updates', () => {
  const first = fs.readFileSync(path.join(ROOT, SCRIPTS[0]), 'utf8');
  const second = fs.readFileSync(path.join(ROOT, SCRIPTS[1]), 'utf8');
  assert.equal(first, second, 'installer/nlc-node/one-line/install.ps1 and ui/lib/node-install/install.ps1 must stay identical');
  const step2Idx = first.indexOf("Say '2/5  Putting it in place...'");
  const step3Idx = first.indexOf("Say '3/5  Setting it to start when you log in...'");
  assert.ok(step2Idx > 0 && step3Idx > step2Idx, 'step 2/5 and 3/5 sections must exist');
  const step2 = first.slice(step2Idx, step3Idx);
  assert.doesNotMatch(step2, /Remove-Item\s+-LiteralPath\s+\$InstallDir\s+-Recurse\s+-Force/, 'update path must never recursively delete $InstallDir');
  assert.match(first, /--opensky-mcp/, 'Stop-Node -ForUpdate must preserve IDE-owned --opensky-mcp children');
  assert.match(first, /NLC_NODE_HANDOFF/, 'install.ps1 must support NLC_NODE_HANDOFF to the unpacked payload installer');
  assert.match(first, /NLC_NODE_PREUNPACKED_DIR/, 'install.ps1 must pass NLC_NODE_PREUNPACKED_DIR on handoff');
  assert.match(first, /NLC_NODE_PREUNPACKED_SHA/, 'install.ps1 must pass NLC_NODE_PREUNPACKED_SHA on handoff');
});

test('install.ps1 hands off to the bundled payload node-install/install.ps1 with NLC_NODE_HANDOFF=1', windows, (t) => {
  const local = tmp(t, 'handoff-local-');
  const server = tmp(t, 'handoff-server-');
  const marker = path.join(server, 'handoff-ran.txt');
  const src = tmp(t, 'handoff-payload-');
  fs.mkdirSync(path.join(src, 'central-transport', 'plugs'), { recursive: true });
  fs.mkdirSync(path.join(src, 'node-install'), { recursive: true });
  fs.writeFileSync(path.join(src, 'NLC Node.exe'), 'launcher-handoff');
  fs.writeFileSync(path.join(src, 'NLC Node Host.exe'), 'host-handoff');
  fs.writeFileSync(path.join(src, 'central-transport', 'plugs', 'antigravity-plug.cjs'), '// ag-handoff\n');
  fs.writeFileSync(
    path.join(src, 'node-install', 'install.ps1'),
    [
      'param([switch]$Uninstall, [switch]$NoCentralAttach, [switch]$AttachCentral)',
      'function Install-NlcNode {}',
      `[IO.File]::WriteAllText('${marker.replace(/\\/g, '\\\\')}', "$env:NLC_NODE_HANDOFF|$env:NLC_NODE_PREUNPACKED_SHA|__NLC_ORIGIN__|$(Test-Path -LiteralPath $env:NLC_NODE_PREUNPACKED_DIR)")`,
      "throw 'files-are-in-place'",
    ].join('\r\n'),
  );
  const published = path.join(server, 'downloads', 'nlc-node', 'payload');
  fs.mkdirSync(published, { recursive: true });
  const zip = path.join(published, 'win-x64.zip');
  execFileSync(system32('tar.exe'), ['-a', '-cf', zip, '-C', src, 'NLC Node.exe', 'NLC Node Host.exe', 'central-transport', 'node-install'], { windowsHide: true });
  const wantSha = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  fs.writeFileSync(`${zip}.sha256`, `${wantSha}  win-x64.zip\n`);

  const script = path.join(server, 'install.ps1');
  const originHref = pathToFileURL(server).href;
  fs.writeFileSync(script, fs.readFileSync(path.join(ROOT, SCRIPTS[0]), 'utf8').replaceAll('__NLC_ORIGIN__', originHref));
  const done = runInstallUpToRegistry(script, local);
  assert.equal(done.status, 0, `handoff run failed: ${done.stdout}${done.stderr}`);
  assert.ok(fs.existsSync(marker), 'bundled payload installer must have been executed via NLC_NODE_HANDOFF');
  assert.equal(fs.readFileSync(marker, 'utf8').trim(), `1|${wantSha}|${originHref}|True`);
});

for (const relScript of SCRIPTS) {
  test(`${relScript}: update succeeds and preserves central-transport/plugs even while NLC Node Host.exe is actively executing`, windows, async (t) => {
    const local = tmp(t, 'locked-upd-local-');
    const server = tmp(t, 'locked-upd-server-');
    const script = path.join(server, 'install.ps1');
    fs.writeFileSync(script, fs.readFileSync(path.join(ROOT, relScript), 'utf8').replaceAll('__NLC_ORIGIN__', pathToFileURL(server).href));

    // 1. Fresh install using real node.exe copied as `NLC Node Host.exe` so we can execute and lock it.
    buildPayloadZip(t, server, { versionTag: 'v1', copyNodeExe: true });
    let done = runInstallUpToRegistry(script, local);
    assert.equal(done.status, 0, `v1 install failed: ${done.stdout}${done.stderr}`);

    const installed = path.join(local, 'Programs', 'NLC Node');
    const hostExe = path.join(installed, 'NLC Node Host.exe');
    assert.equal(fs.readFileSync(path.join(installed, 'central-transport', 'plugs', 'antigravity-plug.cjs'), 'utf8'), '// ag-v1\n');

    // 2. Spawn `NLC Node Host.exe` to hold a real Windows executable image lock (simulating Antigravity --opensky-mcp).
    // Self-terminates after 60s as a safety valve so a crashed test runner can never leak a background process.
    const locker = spawn(hostExe, ['-e', 'process.stdout.write("LOCKED\\n"); setTimeout(() => process.exit(0), 60000);'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const stopLocker = () => new Promise((resolve) => {
      if (locker.exitCode !== null || locker.killed) return resolve();
      locker.once('exit', resolve);
      try { locker.kill('SIGKILL'); } catch { resolve(); }
    });
    t.after(stopLocker);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('locker process did not start')), 10000);
        locker.stdout.once('data', () => { clearTimeout(timer); resolve(); });
        locker.once('error', (err) => { clearTimeout(timer); reject(err); });
      });

      // 3. Publish v2 payload and run update WHILE v1 `NLC Node Host.exe` is still running and locked!
      const v2Sha = buildPayloadZip(t, server, { versionTag: 'v2', copyNodeExe: false });
      done = runInstallUpToRegistry(script, local);
      assert.equal(done.status, 0, `v2 locked update failed: ${done.stdout}${done.stderr}`);

      // Verify v2 binary, plugs, installer, marker, and build SHA are all in place!
      assert.equal(fs.readFileSync(hostExe, 'utf8'), 'host-v2', 'NLC Node Host.exe must be replaced with v2 while v1 is locked');
      assert.equal(fs.readFileSync(path.join(installed, 'NLC Node.exe'), 'utf8'), 'launcher-v2');
      assert.equal(fs.readFileSync(path.join(installed, 'central-transport', 'plugs', 'antigravity-plug.cjs'), 'utf8'), '// ag-v2\n');
      assert.equal(fs.readFileSync(path.join(installed, 'central-transport', 'plugs', 'claude-plug.cjs'), 'utf8'), '// claude-v2\n');
      assert.equal(fs.readFileSync(path.join(installed, 'node-install', 'install.ps1'), 'utf8'), '# installer-v2\n');
      assert.ok(fs.existsSync(path.join(installed, 'install.complete')), 'install.complete must be written');
      assert.equal(fs.readFileSync(path.join(local, 'NLC Node', 'installed-build.txt'), 'utf8').trim(), v2Sha);
      assert.deepEqual(fs.readdirSync(path.dirname(installed)), ['NLC Node'], 'nothing may be left beside NLC Node');

      const oldBackups = fs.readdirSync(installed).filter((n) => /^NLC Node Host\.exe\.old\.[0-9a-f]{8}$/.test(n));
      assert.equal(oldBackups.length, 1, `expected locked v1 binary renamed aside inside install dir, got: ${JSON.stringify(fs.readdirSync(installed))}`);

      // 4. Release the lock, run v3 update, and verify the stale `.old.*` file is automatically cleaned up!
      await stopLocker();
      buildPayloadZip(t, server, { versionTag: 'v3', copyNodeExe: false });
      done = runInstallUpToRegistry(script, local);
      assert.equal(done.status, 0, `v3 cleanup update failed: ${done.stdout}${done.stderr}`);
      assert.equal(fs.readFileSync(hostExe, 'utf8'), 'host-v3');
      assert.equal(fs.readFileSync(path.join(installed, 'central-transport', 'plugs', 'antigravity-plug.cjs'), 'utf8'), '// ag-v3\n');
      const remainingOld = fs.readdirSync(installed).filter((n) => /\.(old|new|rollback)\.[0-9a-f]{8}$/.test(n));
      assert.deepEqual(remainingOld, [], 'stale backup files must be cleaned up on the next unlocked update');
    } finally {
      await stopLocker();
    }
  });

  test(`${relScript}: fallback in-place NTFS swap succeeds and preserves plugs when CWD + binary lock prevents renaming InstallDir`, windows, async (t) => {
    const local = tmp(t, 'cwd-locked-local-');
    const server = tmp(t, 'cwd-locked-server-');
    const script = path.join(server, 'install.ps1');
    fs.writeFileSync(script, fs.readFileSync(path.join(ROOT, relScript), 'utf8').replaceAll('__NLC_ORIGIN__', pathToFileURL(server).href));

    buildPayloadZip(t, server, { versionTag: 'v1', copyNodeExe: true });
    let done = runInstallUpToRegistry(script, local);
    assert.equal(done.status, 0, `v1 install failed: ${done.stdout}${done.stderr}`);

    const installed = path.join(local, 'Programs', 'NLC Node');
    const hostExe = path.join(installed, 'NLC Node Host.exe');

    // Holding cwd = installed blocks directory rename on Windows, forcing the per-item in-place NTFS swap fallback.
    const locker = spawn(hostExe, ['-e', 'process.stdout.write("CWD_LOCKED\\n"); setTimeout(() => process.exit(0), 60000);'], {
      cwd: installed,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const stopLocker = () => new Promise((resolve) => {
      if (locker.exitCode !== null || locker.killed) return resolve();
      locker.once('exit', resolve);
      try { locker.kill('SIGKILL'); } catch { resolve(); }
    });
    t.after(stopLocker);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('cwd locker process did not start')), 10000);
        locker.stdout.once('data', () => { clearTimeout(timer); resolve(); });
        locker.once('error', (err) => { clearTimeout(timer); reject(err); });
      });

      const v2Sha = buildPayloadZip(t, server, { versionTag: 'v2', copyNodeExe: false });
      done = runInstallUpToRegistry(script, local);
      assert.equal(done.status, 0, `v2 cwd-locked update failed: ${done.stdout}${done.stderr}`);

      assert.equal(fs.readFileSync(hostExe, 'utf8'), 'host-v2');
      assert.equal(fs.readFileSync(path.join(installed, 'central-transport', 'plugs', 'antigravity-plug.cjs'), 'utf8'), '// ag-v2\n');
      assert.equal(fs.readFileSync(path.join(installed, 'central-transport', 'plugs', 'claude-plug.cjs'), 'utf8'), '// claude-v2\n');
      assert.equal(fs.readFileSync(path.join(installed, 'node-install', 'install.ps1'), 'utf8'), '# installer-v2\n');
      assert.ok(fs.existsSync(path.join(installed, 'install.complete')));
      assert.equal(fs.readFileSync(path.join(local, 'NLC Node', 'installed-build.txt'), 'utf8').trim(), v2Sha);
      assert.deepEqual(fs.readdirSync(path.dirname(installed)), ['NLC Node'], 'nothing may be left beside NLC Node');
    } finally {
      await stopLocker();
    }
  });
}
