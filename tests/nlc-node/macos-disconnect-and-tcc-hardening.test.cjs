'use strict';
// Regression tests for macOS disconnect & TCC prompt hardening:
// 1. --stop --for-update never writes user-stopped.json; bundled installer decouples self-update from stale server install.sh.
// 2. macOS Keychain wrapping key never overwrites com.nlc.node.token on lookup failure/denial (and Linux sibling file-key guard).
// 3. macOS TCC guard prevents unsolicited readdir/stat scans of ~/Documents, ~/Desktop, ~/Downloads in watchdog & grants.heal.
// 4. Persistent <stateRoot>/tools/ fallback for ffmpeg/whisper and --core-only payload build capability.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const { run: runRuntime, hasForUpdateArgument } = require(path.join(ROOT, 'lib', 'nlc-node', 'runtime.cjs'));
const { resolveStoppedState, userStoppedPath } = require(path.join(ROOT, 'lib', 'nlc-node', 'local-state.cjs'));
const { createSelfUpdater } = require(path.join(ROOT, 'lib', 'nlc-node', 'self-update.cjs'));
const { createMacosPlatformAdapter, createLinuxPlatformAdapter } = require(path.join(ROOT, 'lib', 'nlc-node', 'platform-adapters.cjs'));
const { checkWorkspaceActivityMs, createDeadLoopWatchdog } = require(path.join(ROOT, 'lib', 'nlc-node', 'dead-loop-watchdog.cjs'));
const { createGrants } = require(path.join(ROOT, 'lib', 'nlc-node', 'grants.cjs'));
const { resolveFfmpeg } = require(path.join(ROOT, 'lib', 'nlc-node', 'ffmpeg-path.cjs'));
const { resolveWhisper } = require(path.join(ROOT, 'lib', 'nlc-node', 'whisper-path.cjs'));
const { buildPayload, planExtras } = require(path.join(ROOT, 'scripts', 'nlc-node', 'build-payload.cjs'));

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ============================================================================
// 1. Self-update --stop --for-update & release-matched bundled installer
// ============================================================================

test('1a. --stop --for-update never writes user-stopped.json while genuine --stop still holds --supervised', async (t) => {
  assert.equal(typeof hasForUpdateArgument, 'function', 'runtime.cjs must export hasForUpdateArgument');
  assert.equal(hasForUpdateArgument(['--stop', '--for-update']), true);
  assert.equal(hasForUpdateArgument(['--stop']), false);

  const stateRoot = tmpDir(t, 'nlc-stop-for-update-');
  await runRuntime({ argumentsList: ['--stop', '--for-update'], stateRoot });
  assert.equal(fs.existsSync(userStoppedPath(stateRoot)), false, '--stop --for-update must NOT write user-stopped.json');
  assert.deepEqual({ ...resolveStoppedState(stateRoot, { supervised: true }) }, { was: false, cleared: false, hold: false });

  // Genuine user Quit (--stop without --for-update) still writes user-stopped.json and holds --supervised.
  await runRuntime({ argumentsList: ['--stop'], stateRoot });
  assert.equal(fs.existsSync(userStoppedPath(stateRoot)), true, 'plain --stop must still write user-stopped.json');
  assert.deepEqual({ ...resolveStoppedState(stateRoot, { supervised: true }) }, { was: true, cleared: false, hold: true });
});

test('1b. install.sh, install.ps1, and nlc-node.nsi pass --stop --for-update on update and keep --stop on uninstall', () => {
  const shOneLine = fs.readFileSync(path.join(ROOT, 'installer', 'nlc-node', 'one-line', 'install.sh'), 'utf8');
  const shUi = fs.readFileSync(path.join(ROOT, 'ui', 'lib', 'node-install', 'install.sh'), 'utf8');
  assert.equal(shOneLine, shUi, 'install.sh copies must be byte-for-byte identical');

  const macUninstall = shOneLine.slice(shOneLine.indexOf('if [ "$UNINSTALL" = "1" ]; then'), shOneLine.indexOf('say "Installing NLC Node for this Mac'));
  const macInstall = shOneLine.slice(shOneLine.indexOf('say "Installing NLC Node for this Mac'), shOneLine.indexOf('linux_main() {'));
  assert.match(macUninstall, /"\$HOST_BIN" --stop(?! --for-update)/, 'macOS uninstall keeps plain --stop');
  assert.match(macInstall, /"\$HOST_BIN" --stop --for-update/, 'macOS install/update uses --stop --for-update');
  assert.match(macInstall, /rm -f "\$BASE\/user-stopped\.json"/, 'macOS install/update clears user-stopped.json');
  assert.match(macInstall, /NLC_NODE_HANDOFF/, 'macOS install.sh supports release-matched payload installer handoff');

  const linuxInstall = shOneLine.slice(shOneLine.indexOf('say "Installing NLC Node for this Linux'), shOneLine.indexOf('wait_ready() {'));
  assert.match(linuxInstall, /"\$HOST_BIN" --stop --for-update/, 'Linux install/update uses --stop --for-update');

  const psOneLine = fs.readFileSync(path.join(ROOT, 'installer', 'nlc-node', 'one-line', 'install.ps1'), 'utf8');
  const psUi = fs.readFileSync(path.join(ROOT, 'ui', 'lib', 'node-install', 'install.ps1'), 'utf8');
  assert.equal(psOneLine, psUi, 'install.ps1 copies must be byte-for-byte identical');
  assert.match(psOneLine, /--for-update/, 'install.ps1 supports --for-update stop on install/update');

  const nsi = fs.readFileSync(path.join(ROOT, 'installer', 'nlc-node', 'windows', 'nlc-node.nsi'), 'utf8');
  const installSec = nsi.slice(nsi.indexOf('Section "Install NLC Node"'), nsi.indexOf('Section "Uninstall"'));
  assert.match(installSec, /--stop --for-update/, 'nlc-node.nsi install section uses --stop --for-update');
});

test('1c. self-update prefers bundled release installer in nodeDir over fetching stale server install.sh', async (t) => {
  const dir = tmpDir(t, 'nlc-self-update-bundled-');
  const stateRoot = path.join(dir, 'state');
  const appContents = path.join(dir, 'NLC Node.app', 'Contents');
  const nodeDir = path.join(appContents, 'MacOS');
  const bundledDir = path.join(appContents, 'Resources', 'node-install');
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.mkdirSync(bundledDir, { recursive: true });
  fs.writeFileSync(
    path.join(bundledDir, 'install.sh'),
    "#!/bin/sh\n# NLC Node bundled installer\nORIGIN='__NLC_ORIGIN__'\nLINK_DEFAULT='__NLC_LINK__'\n",
    'utf8',
  );

  let serverFetches = 0;
  const launched = [];
  const updater = createSelfUpdater({
    stateRoot,
    origin: 'https://paired.example',
    platform: 'darwin',
    arch: 'arm64',
    nodeDir,
    fetchImpl: async () => {
      serverFetches += 1;
      throw new Error('should not fetch stale server install.sh when bundled installer exists');
    },
    launch: async (details) => { launched.push(details); },
  });

  const sha = 'c'.repeat(64);
  const res = await updater.handleNotice({ payload: 'mac-arm64.tar.gz', sha256: sha });
  assert.equal(res.status, 'started');
  assert.equal(serverFetches, 0, 'bundled installer avoids fetching stale server install.sh');
  assert.equal(launched.length, 1);
  const rendered = fs.readFileSync(launched[0].scriptPath, 'utf8');
  assert.match(rendered, /ORIGIN='https:\/\/paired\.example'/);
  assert.match(rendered, /LINK_DEFAULT=''/);
  assert.doesNotMatch(rendered, /__NLC_ORIGIN__|__NLC_LINK__/);
});

test('1d. build-payload stages release-matched installer inside macOS, Linux, and Windows payloads', () => {
  const macExtras = planExtras({ target: 'macos-arm64' });
  const macInst = macExtras.find((e) => e.rel === 'node-install/install.sh');
  assert.ok(macInst && macInst.resource === true, 'macOS payload stages node-install/install.sh as resource in Contents/Resources');

  const linuxExtras = planExtras({ target: 'linux-x64' });
  const linuxInst = linuxExtras.find((e) => e.rel === 'node-install/install.sh');
  assert.ok(linuxInst && !linuxInst.resource, 'Linux payload stages node-install/install.sh beside Host');

  const winExtras = planExtras({ target: 'windows-x64' });
  const winInst = winExtras.find((e) => e.rel === 'node-install/install.ps1');
  assert.ok(winInst && !winInst.resource, 'Windows payload stages node-install/install.ps1 beside Host');
});

test('1e. macOS install.sh hands off to newly unpacked payload installer without re-downloading', { skip: spawnSync('sh', ['-c', 'exit 0']).status !== 0 }, (t) => {
  const dir = tmpDir(t, 'nlc-handoff-sh-');
  const posix = (p) => p.replaceAll('\\', '/');
  const packRes = path.join(dir, 'pack', 'NLC Node.app', 'Contents', 'Resources', 'node-install');
  fs.mkdirSync(path.join(dir, 'stubs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'pack', 'NLC Node.app', 'Contents', 'MacOS'), { recursive: true });
  fs.mkdirSync(packRes, { recursive: true });
  fs.writeFileSync(
    path.join(packRes, 'install.sh'),
    "#!/bin/sh\nprintf 'HANDOFF=%s DIR=%s SHA=%s ORIGIN=%s\\n' \"$NLC_NODE_HANDOFF\" \"$NLC_NODE_PREUNPACKED_DIR\" \"$NLC_NODE_PREUNPACKED_SHA\" '__NLC_ORIGIN__' > \"$T_DIR/handoff-ran\"\nexit 0\n",
    { mode: 0o755 },
  );
  const stub = (name, body) => fs.writeFileSync(path.join(dir, 'stubs', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('uname', 'echo Darwin');
  stub('curl', 'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; http*|__*) url="$1" ;; esac; shift; done\n'
    + 'case "$url" in *.sha256) (sha256sum "$T_DIR/payload.tar.gz" 2>/dev/null || shasum -a 256 "$T_DIR/payload.tar.gz") > "$out" ;; *) cp "$T_DIR/payload.tar.gz" "$out" ;; esac');

  const renderedScript = path.join(dir, 'install.sh');
  fs.writeFileSync(
    renderedScript,
    fs.readFileSync(path.join(ROOT, 'ui', 'lib', 'node-install', 'install.sh'), 'utf8')
      .replaceAll('__NLC_ORIGIN__', 'https://paired.example')
      .replaceAll('__NLC_LINK__', ''),
    'utf8',
  );
  const env = { ...process.env, T_DIR: posix(dir), HOME: posix(path.join(dir, 'home')), NLC_NODE_FORCE_ARCH: 'arm64', NLC_NODE_UNINSTALL: '', NLC_NODE_EXPECT_SHA: '' };
  const done = spawnSync('sh', ['-c', 'cd "$T_DIR" && (cd pack && tar -czf ../payload.tar.gz .) && PATH="$(cd stubs && pwd):$PATH" sh "$1"', 'sh', posix(renderedScript)], { env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(done.status, 0, done.stdout + done.stderr);
  const marker = path.join(dir, 'handoff-ran');
  assert.ok(fs.existsSync(marker), 'unpacked payload installer must have been handed off to');
  const text = fs.readFileSync(marker, 'utf8');
  assert.match(text, /HANDOFF=1/);
  assert.match(text, /ORIGIN=https:\/\/paired\.example/);
  assert.match(text, /SHA=[0-9a-f]{64}/);
});

// ============================================================================
// 2. Keychain unpair bug (platform-adapters.cjs macWrappingKey & linuxFileKey)
// ============================================================================

test('2a. macOS Keychain lookup failure/denial NEVER overwrites com.nlc.node.token and NEVER passes -U', async () => {
  const errCases = [
    { label: 'Keychain locked (status 36)', err: Object.assign(new Error('interaction not allowed'), { status: 36, stderr: 'security: SecKeychainSearchCopyNext: User interaction is not allowed.' }) },
    { label: 'User denied ACL prompt (status 128)', err: Object.assign(new Error('user canceled'), { status: 128, stderr: 'security: SecKeychainItemCopyContent: User canceled the operation.' }) },
    { label: 'Auth failed (status 51)', err: Object.assign(new Error('auth failed'), { status: 51, stderr: 'security: SecKeychainItemCopyContent: The user name or passphrase you entered is not correct.' }) },
  ];

  for (const { label, err } of errCases) {
    const calls = [];
    const mac = createMacosPlatformAdapter({
      execFileSyncImpl(cmd, args) {
        calls.push({ cmd, args });
        if (args.includes('find-generic-password')) throw err;
        throw new Error('add-generic-password must NEVER be called on ' + label);
      },
    });
    await assert.rejects(() => mac.credentialProtector.protect(Buffer.from('tok')), /macos_keychain_lookup_failed/, `protect refuses on ${label}`);
    await assert.rejects(() => mac.credentialProtector.unprotect(Buffer.alloc(40)), /macos_keychain_lookup_failed/, `unprotect refuses on ${label}`);
    assert.equal(calls.some((c) => c.args.includes('add-generic-password')), false, `never writes key on ${label}`);
  }

  // unprotect() must NEVER create a key even on errSecItemNotFound (status 44) or empty output!
  const unprotectCalls = [];
  const macNotFound = createMacosPlatformAdapter({
    execFileSyncImpl(cmd, args) {
      unprotectCalls.push({ cmd, args });
      if (args.includes('find-generic-password')) {
        throw Object.assign(new Error('not found'), { status: 44, stderr: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' });
      }
      throw new Error('add-generic-password must NEVER be called during unprotect');
    },
  });
  await assert.rejects(() => macNotFound.credentialProtector.unprotect(Buffer.alloc(40)), /macos_keychain_lookup_failed/);
  assert.equal(unprotectCalls.some((c) => c.args.includes('add-generic-password')), false);

  // protect() on explicit errSecItemNotFound creates a key WITHOUT -U!
  const createCalls = [];
  let stored = '';
  const macFresh = createMacosPlatformAdapter({
    execFileSyncImpl(cmd, args) {
      createCalls.push({ cmd, args });
      if (args.includes('find-generic-password')) {
        if (!stored) throw Object.assign(new Error('not found'), { status: 44, stderr: 'The specified item could not be found in the keychain.' });
        return Buffer.from(stored);
      }
      if (args.includes('add-generic-password')) {
        assert.equal(args.includes('-U'), false, 'add-generic-password must NEVER pass -U overwrite flag');
        stored = args.at(-1);
        return Buffer.alloc(0);
      }
      return Buffer.alloc(0);
    },
  });
  const sealed = await macFresh.credentialProtector.protect(Buffer.from('my-node-token'));
  assert.equal((await macFresh.credentialProtector.unprotect(sealed)).toString(), 'my-node-token');
  assert.equal(createCalls.filter((c) => c.args.includes('add-generic-password')).length, 1);
});

test('2b. Linux sibling file-key protector never overwrites credential.key during unprotect or non-ENOENT error', async (t) => {
  const stateRoot = tmpDir(t, 'nlc-linux-key-guard-');
  const keyPath = path.join(stateRoot, 'credential.key');
  const calls = [];
  const fakeFs = Object.create(fs);
  fakeFs.readFileSync = (p, enc) => {
    if (p === keyPath) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return fs.readFileSync(p, enc);
  };
  fakeFs.writeFileSync = (...args) => {
    calls.push(args[0]);
    return fs.writeFileSync(...args);
  };
  const linux = createLinuxPlatformAdapter({
    stateRoot,
    fsImpl: fakeFs,
    execFileSyncImpl() { throw Object.assign(new Error('no secret-tool'), { code: 'ENOENT' }); },
  });
  await assert.rejects(() => linux.credentialProtector.protect(Buffer.from('secret')));
  await assert.rejects(() => linux.credentialProtector.unprotect(Buffer.concat([Buffer.from('file-key:v1:'), Buffer.alloc(40)])));
  assert.equal(calls.includes(keyPath), false, 'must never overwrite credential.key on read error or unprotect');
});

// ============================================================================
// 3. macOS unsolicited TCC folder probes (dead-loop-watchdog & grants.heal)
// ============================================================================

test('3a. macOS dead-loop-watchdog checkWorkspaceActivityMs never touches ungranted ~/Documents, ~/Desktop, or ~/Downloads', (t) => {
  const fakeHome = tmpDir(t, 'nlc-mac-tcc-wd-');
  const docsProject = path.join(fakeHome, 'Documents', 'ClientWork');
  const deskProject = path.join(fakeHome, 'Desktop', 'Scratch');
  const dlProject = path.join(fakeHome, 'Downloads', 'Drops');
  const safeProject = path.join(fakeHome, 'Projects', 'SafeRepo');
  for (const d of [docsProject, deskProject, dlProject, safeProject]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'file.txt'), 'hello');
  }

  // On darwin with NO granted roots: Documents, Desktop, Downloads must be skipped (return 0, zero FS reads).
  for (const tccDir of [docsProject, deskProject, dlProject, path.join(fakeHome, 'Documents')]) {
    const probed = [];
    const origReaddir = fs.readdirSync;
    const origStat = fs.statSync;
    const fakeFs = {
      readdirSync(p, opts) { probed.push(['readdir', p]); return origReaddir(p, opts); },
      statSync(p) { probed.push(['stat', p]); return origStat(p); },
    };
    const ms = checkWorkspaceActivityMs(tccDir, { platform: 'darwin', homeDir: fakeHome, allowedRoots: [], fsImpl: fakeFs });
    assert.equal(ms, 0, `darwin must skip ungranted TCC dir ${tccDir}`);
    assert.deepEqual(probed, [], `darwin must perform ZERO fs calls on ungranted TCC dir ${tccDir}`);
  }

  // On darwin when explicitly granted: allowed!
  const grantedMs = checkWorkspaceActivityMs(docsProject, { platform: 'darwin', homeDir: fakeHome, allowedRoots: [docsProject] });
  assert.ok(grantedMs > 0, 'darwin allows workspace probe inside explicitly granted folder');

  // On darwin outside TCC folders (~/Projects/SafeRepo): allowed!
  const safeMs = checkWorkspaceActivityMs(safeProject, { platform: 'darwin', homeDir: fakeHome, allowedRoots: [] });
  assert.ok(safeMs > 0, 'darwin allows workspace probe outside TCC folders');
});

test('3b. macOS grants.heal never scans ungranted ~/Documents, ~/Desktop, or ~/Downloads (neither directly nor via homeDir recursion)', async (t) => {
  const stateDir = tmpDir(t, 'nlc-mac-tcc-heal-');
  const home = '/Users/alice';
  const tree = new Map([
    ['/Users/alice', { ino: 1, children: ['Documents', 'Desktop', 'Downloads', 'Projects'] }],
    ['/Users/alice/Documents', { ino: 2, children: ['SecretDoc'] }],
    ['/Users/alice/Documents/SecretDoc', { ino: 3, children: [] }],
    ['/Users/alice/Desktop', { ino: 4, children: ['DeskNote'] }],
    ['/Users/alice/Desktop/DeskNote', { ino: 5, children: [] }],
    ['/Users/alice/Downloads', { ino: 6, children: ['Drop'] }],
    ['/Users/alice/Downloads/Drop', { ino: 7, children: [] }],
    ['/Users/alice/Projects', { ino: 8, children: ['Alpha', 'Beta'] }],
    ['/Users/alice/Projects/Alpha', { ino: 9, children: [] }],
    ['/Users/alice/Projects/Beta', { ino: 10, children: [] }],
  ]);
  const readdirPaths = [];
  const fakeFsImpl = {
    async realpath(p) {
      if (!tree.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return p;
    },
    async stat(p) {
      const node = tree.get(p);
      if (!node) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { dev: 1, ino: node.ino, isDirectory: () => true };
    },
  };
  const spyPromises = Object.create(fs.promises);
  spyPromises.readdir = async (dir) => {
    readdirPaths.push(String(dir));
    const node = tree.get(String(dir));
    if (!node) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return node.children.map((name) => ({ name, isDirectory: () => true }));
  };
  const spyFs = Object.create(fs);
  Object.defineProperty(spyFs, 'promises', { value: spyPromises, configurable: true });

  const grants = createGrants({ stateDir, platform: 'darwin', homeDir: home, fsImpl: fakeFsImpl, fsApi: spyFs });
  await grants.add('/Users/alice/Projects/Alpha');
  // Delete Alpha completely so heal() exhausts every search root it would normally inspect.
  tree.delete('/Users/alice/Projects/Alpha');
  tree.get('/Users/alice/Projects').children = ['Beta'];

  const notFound = await grants.heal('Alpha');
  assert.equal(notFound, null);
  const touchedTcc = readdirPaths.filter((p) => /^\/Users\/alice\/(Documents|Desktop|Downloads)(\/|$)/i.test(p));
  assert.deepEqual(touchedTcc, [], `macOS heal() must NEVER readdir ungranted TCC folders; touched: ${JSON.stringify(touchedTcc)}`);

  // Healing a genuinely moved folder inside ~/Projects still works on macOS without touching TCC!
  readdirPaths.length = 0;
  await grants.add('/Users/alice/Projects/Beta');
  tree.delete('/Users/alice/Projects/Beta');
  tree.set('/Users/alice/Projects/BetaMoved', { ino: 10, children: [] });
  tree.get('/Users/alice/Projects').children = ['BetaMoved'];
  const healed = await grants.heal('Beta');
  assert.ok(healed && healed.path === '/Users/alice/Projects/BetaMoved', 'macOS heal() still locates moved folder inside non-TCC directory');
  const touchedTcc2 = readdirPaths.filter((p) => /^\/Users\/alice\/(Documents|Desktop|Downloads)(\/|$)/i.test(p));
  assert.deepEqual(touchedTcc2, [], 'macOS heal() located ~/Projects/Beta without touching TCC folders');

  // When a folder INSIDE ~/Documents IS explicitly granted and moved within ~/Documents, ~/Documents is allowed while Desktop/Downloads stay untouched!
  readdirPaths.length = 0;
  await grants.add('/Users/alice/Documents/SecretDoc');
  tree.delete('/Users/alice/Documents/SecretDoc');
  tree.set('/Users/alice/Documents/SecretDocRenamed', { ino: 3, children: [] });
  tree.get('/Users/alice/Documents').children = ['SecretDocRenamed'];
  const healedDoc = await grants.heal('SecretDoc');
  assert.ok(healedDoc && healedDoc.path === '/Users/alice/Documents/SecretDocRenamed', 'macOS heal() locates moved folder inside explicitly granted Documents');
  const touchedOtherTcc = readdirPaths.filter((p) => /^\/Users\/alice\/(Desktop|Downloads)(\/|$)/i.test(p));
  assert.deepEqual(touchedOtherTcc, [], 'macOS heal() must still NEVER touch ungranted Desktop or Downloads');
});

// ============================================================================
// 4. Media tool persistence (<stateRoot>/tools/) & --core-only payload build
// ============================================================================

test('4a. ffmpeg-path and whisper-path fall back to <stateRoot>/tools when not bundled in nodeDir', (t) => {
  const dir = tmpDir(t, 'nlc-tools-fallback-');
  const nodeDir = path.join(dir, 'app');
  const stateRoot = path.join(dir, 'state');
  const ffDir = path.join(stateRoot, 'tools', 'ffmpeg', 'darwin-arm64');
  const whDir = path.join(stateRoot, 'tools', 'whisper', 'darwin-arm64');
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.mkdirSync(ffDir, { recursive: true });
  fs.mkdirSync(whDir, { recursive: true });
  fs.writeFileSync(path.join(ffDir, 'ffmpeg'), 'FF', { mode: 0o755 });
  fs.writeFileSync(path.join(ffDir, 'ffprobe'), 'FP', { mode: 0o755 });
  fs.writeFileSync(path.join(whDir, 'whisper-cli'), 'WH', { mode: 0o755 });

  const fakeRun = () => 'ffmpeg version 8.1.3\nconfiguration: --disable-gpl --disable-nonfree\n';
  const ff = resolveFfmpeg({ platform: 'darwin', arch: 'arm64', nodeDir, stateRoot, run: fakeRun });
  assert.equal(ff.ffmpeg, path.posix.join(stateRoot.replaceAll('\\', '/'), 'tools', 'ffmpeg', 'darwin-arm64', 'ffmpeg'));
  const wh = resolveWhisper({ platform: 'darwin', arch: 'arm64', nodeDir, stateRoot });
  assert.equal(wh.whisper, path.posix.join(stateRoot.replaceAll('\\', '/'), 'tools', 'whisper', 'darwin-arm64', 'whisper-cli'));
});

test('4b. buildPayload coreOnly:true omits static media tools while keeping Host, Launcher, plugs, and bundled installer', (t) => {
  const dir = tmpDir(t, 'nlc-core-payload-');
  fs.writeFileSync(path.join(dir, 'launcher.exe'), 'L');
  fs.writeFileSync(path.join(dir, 'host.exe'), 'H');
  const ff = path.join(dir, 'ff'); fs.mkdirSync(ff);
  fs.writeFileSync(path.join(ff, 'ffmpeg.exe'), 'BIG-FFMPEG');
  fs.writeFileSync(path.join(ff, 'ffprobe.exe'), 'BIG-FFPROBE');
  const wh = path.join(dir, 'wh'); fs.mkdirSync(wh);
  fs.writeFileSync(path.join(wh, 'whisper-cli.exe'), 'BIG-WHISPER');

  const core = buildPayload({
    target: 'windows-x64',
    outputDir: path.join(dir, 'out'),
    launcherPath: path.join(dir, 'launcher.exe'),
    hostPath: path.join(dir, 'host.exe'),
    ffmpegDir: ff,
    whisperDir: wh,
    coreOnly: true,
  });
  assert.equal(path.basename(core.file), 'payload-core-win-x64.zip');
  const raw = fs.readFileSync(core.file);
  assert.equal(raw.includes(Buffer.from('BIG-FFMPEG')), false, 'core payload must omit ffmpeg');
  assert.equal(raw.includes(Buffer.from('BIG-WHISPER')), false, 'core payload must omit whisper');
  assert.equal(fs.existsSync(`${core.file}.sha256`), true);
});
