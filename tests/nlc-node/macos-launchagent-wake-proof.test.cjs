'use strict';
// Verifies the packaged macOS LaunchAgent proof harness, fail-closed bundle checks,
// zero Windows-only paths on darwin, stripped LaunchAgent PATH wake-runner fallback,
// and GitHub Actions macOS workflow wiring.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const proof = require('./e2e/macos-launchagent-wake-proof.cjs');
const antigravityPlug = require('../../packages/nlc-central-transport/plugs/antigravity-plug.cjs');
const claudePlug = require('../../packages/nlc-central-transport/plugs/claude-plug.cjs');
const codexPlug = require('../../packages/nlc-central-transport/plugs/codex-plug.cjs');

const AGENT_1 = '11111111-1111-4111-8111-111111111111';
const SESSION_1 = '22222222-2222-4222-8222-222222222222';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeAppBundle(rootDir) {
  const appDir = path.join(rootDir, 'NLC Node.app');
  const macosDir = path.join(appDir, 'Contents', 'MacOS');
  const plugsDir = path.join(appDir, 'Contents', 'Resources', 'central-transport', 'plugs');
  const installDir = path.join(appDir, 'Contents', 'Resources', 'node-install');
  fs.mkdirSync(macosDir, { recursive: true });
  fs.mkdirSync(plugsDir, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(macosDir, 'NLC Node'), '#!/bin/sh\nexit 0\n');
  fs.writeFileSync(path.join(macosDir, 'NLC Node Host'), '#!/bin/sh\nexit 0\n');
  fs.writeFileSync(path.join(installDir, 'install.sh'), '#!/bin/sh\nexit 0\n');

  const sourcePlugsDir = path.join(REPO_ROOT, 'packages', 'nlc-central-transport', 'plugs');
  for (const name of fs.readdirSync(sourcePlugsDir)) {
    if (!name.endsWith('.cjs')) continue;
    fs.copyFileSync(path.join(sourcePlugsDir, name), path.join(plugsDir, name));
  }
  const workerRule = path.join(REPO_ROOT, 'lib', 'agentmail-worker-selection.cjs');
  if (fs.existsSync(workerRule)) {
    fs.copyFileSync(workerRule, path.join(plugsDir, 'agentmail-worker-selection.cjs'));
  }
  return { appDir, macosDir, plugsDir };
}

test('verifyPackagedAppStructure passes on a complete macOS bundle and fails closed when any bundled plug file is missing', (t) => {
  const work = makeTempDir(t, 'nlc-la-bundle-');
  const { appDir, plugsDir } = makeFakeAppBundle(work);

  const ok = proof.verifyPackagedAppStructure({ appDir, repoRoot: REPO_ROOT });
  assert.ok(ok.expectedFiles.length >= 10, 'expected full plug bundle file list');
  assert.ok(ok.loaded.has('antigravity'));
  assert.ok(ok.loaded.has('claude'));
  assert.ok(ok.loaded.has('codex'));

  // A desktop wake script missing module.exports.main fails --run-wake-script verification.
  const brokenWake = path.join(plugsDir, 'antigravity-desktop-wake.cjs');
  const savedWake = fs.readFileSync(brokenWake, 'utf8');
  fs.writeFileSync(brokenWake, 'module.exports = { listAgents: () => [] };\n');
  delete require.cache[require.resolve(brokenWake)];
  assert.throws(
    () => proof.verifyPackagedAppStructure({ appDir, repoRoot: REPO_ROOT }),
    /does not export main\(\)/i,
  );
  fs.writeFileSync(brokenWake, savedWake);
  delete require.cache[require.resolve(brokenWake)];

  // Remove one required helper file and confirm fail-closed detection.
  fs.unlinkSync(path.join(plugsDir, 'session-bindings.cjs'));
  assert.throws(
    () => proof.verifyPackagedAppStructure({ appDir, repoRoot: REPO_ROOT }),
    /missing 1 plug file\(s\): session-bindings\.cjs/i,
  );
});

test('assertNoWindowsOnlyPaths catches .exe, Windows drive-letter paths, and named pipes while allowing POSIX macOS paths', () => {
  proof.assertNoWindowsOnlyPaths({
    command: '/Applications/NLC Node.app/Contents/MacOS/NLC Node Host',
    args: ['--run-wake-script', '/Users/example/Library/Application Support/NLC Node/doorbell/claude-desktop-wake.cjs'],
    env: { PATH: proof.STRIPPED_LAUNCHAGENT_PATH, HOME: '/Users/example' },
  }, 'posix-sample');

  assert.throws(
    () => proof.assertNoWindowsOnlyPaths({ command: '/Applications/NLC Node.app/Contents/MacOS/NLC Node Host.exe' }, 'exe-sample'),
    /Windows-only path detected/i,
  );
  assert.throws(
    () => proof.assertNoWindowsOnlyPaths({ env: { NLC_NODE_HOST: 'C:\\Program Files\\NLC Node\\NLC Node Host.exe' } }, 'drive-sample'),
    /Windows-only path detected/i,
  );
  assert.throws(
    () => proof.assertNoWindowsOnlyPaths({ socket: '\\\\.\\pipe\\LOCAL\\cc-msg-1234' }, 'pipe-sample'),
    /Windows-only path detected/i,
  );
});

test('claude-plug and codex-plug hook attachment defaults on darwin use NLC Node Host (never NLC Node Host.exe)', (t) => {
  const work = makeTempDir(t, 'nlc-la-hooks-');
  const { appDir, macosDir } = makeFakeAppBundle(work);
  const structure = proof.verifyPackagedAppStructure({ appDir, repoRoot: REPO_ROOT });
  proof.verifyMacOsHookDefaults({ loadedPlugs: structure.loaded, macosDir, workDir: work });

  // Also verify direct exports from source plugs with platform: 'darwin'.
  const homeDir = path.join(work, 'direct-home');
  const stateRoot = path.join(work, 'direct-state');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const warmStub = '/* nlc-central-warm-launch:v1 */ function run(){ startRefresh(); }';
  const claudeSettings = path.join(homeDir, '.claude', 'settings.json');
  const codexHooks = path.join(homeDir, '.codex', 'hooks.json');
  fs.writeFileSync(claudeSettings, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ args: [warmStub] }] }] } }));
  fs.writeFileSync(codexHooks, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ args: [warmStub] }] }] } }));

  const cRes = claudePlug.attachClaudeHooks({ homeDir, env: { HOME: homeDir }, stateRoot, programDir: macosDir, platform: 'darwin' });
  assert.equal(cRes.ok, true);
  assert.doesNotMatch(fs.readFileSync(claudeSettings, 'utf8'), /NLC Node Host\.exe/i);

  const xRes = codexPlug.attachCodexHooks({ homeDir, stateRoot, programDir: macosDir, platform: 'darwin' });
  assert.equal(xRes.ok, true);
  assert.doesNotMatch(fs.readFileSync(codexHooks, 'utf8'), /NLC Node Host\.exe/i);
});

test('under stripped LaunchAgent PATH with no system node, Antigravity and Claude desktop.agents resolve to packaged NLC Node Host --run-wake-script with zero Windows-only paths', (t) => {
  const work = makeTempDir(t, 'nlc-la-stripped-');
  const { macosDir } = makeFakeAppBundle(work);
  const hostBin = path.join(macosDir, 'NLC Node Host');
  const homeDir = path.join(work, 'home');
  const stateRoot = path.join(work, 'state');
  fs.mkdirSync(path.join(homeDir, '.codex', 'gateway-runtime', 'antigravity-agent-bindings'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity', 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex', 'gateway-runtime', 'claude-agent-bindings'), { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  fs.writeFileSync(path.join(homeDir, '.gemini', 'antigravity', 'conversations', `${SESSION_1}.db`), 'db');
  fs.writeFileSync(
    path.join(homeDir, '.codex', 'gateway-runtime', 'antigravity-agent-bindings', `${AGENT_1}.json`),
    JSON.stringify({ runtime: 'antigravity', agentId: AGENT_1, conversationId: SESSION_1, enabled: true }),
  );
  fs.writeFileSync(
    path.join(homeDir, '.codex', 'gateway-runtime', 'claude-agent-bindings', `${SESSION_1}.json`),
    JSON.stringify({ provider: 'claude-desktop', agentId: AGENT_1, sessionId: SESSION_1, enabled: true }),
  );

  const strippedEnv = {
    PATH: proof.STRIPPED_LAUNCHAGENT_PATH,
    NLC_WAKE_NODE_PLACES: '',
    HOME: homeDir,
  };

  const agyEntries = antigravityPlug.desktop.agents({
    homeDir,
    env: strippedEnv,
    platform: 'darwin',
    programDir: macosDir,
    stateRoot,
  });
  assert.equal(agyEntries.length, 1, 'Antigravity plug must discover agent under stripped LaunchAgent PATH');
  assert.equal(agyEntries[0].command, hostBin, 'Antigravity plug must fall back to packaged NLC Node Host');
  assert.equal(agyEntries[0].args[0], '--run-wake-script');
  assert.equal(path.basename(agyEntries[0].args[1]), 'antigravity-desktop-wake.cjs');
  assert.doesNotMatch(agyEntries[0].command, /\.exe$/i);

  const claudeEntries = claudePlug.desktop.agents({
    homeDir,
    env: strippedEnv,
    platform: 'darwin',
    programDir: macosDir,
    stateRoot,
  });
  assert.equal(claudeEntries.length, 1, 'Claude plug must discover agent under stripped LaunchAgent PATH');
  assert.equal(claudeEntries[0].command, hostBin, 'Claude plug must fall back to packaged NLC Node Host');
  assert.equal(claudeEntries[0].args[0], '--run-wake-script');
  assert.equal(path.basename(claudeEntries[0].args[1]), 'claude-desktop-wake.cjs');
  assert.doesNotMatch(claudeEntries[0].command, /\.exe$/i);
});

test('GitHub Actions macOS workflows run macos-launchagent-wake-proof.cjs before archive upload/release', () => {
  const unifiedYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'nlc-node-unified.yml'), 'utf8');
  const proofMatches = [...unifiedYml.matchAll(/tests\/nlc-node\/e2e\/macos-launchagent-wake-proof\.cjs/g)];
  const proofIdx = proofMatches[0] ? proofMatches[0].index : -1;
  const uploadIdx = unifiedYml.indexOf('Upload built archives to staged GitHub Release');
  const windowsJobIdx = unifiedYml.search(/\r?\n  windows:\r?\n/);
  assert.equal(proofMatches.length, 1, 'nlc-node-unified.yml must invoke macos-launchagent-wake-proof.cjs only in the macOS job');
  assert.ok(proofIdx > 0, 'nlc-node-unified.yml must invoke tests/nlc-node/e2e/macos-launchagent-wake-proof.cjs');
  assert.ok(uploadIdx > proofIdx, 'nlc-node-unified.yml must run macOS LaunchAgent wake proof BEFORE uploading release archives');
  assert.ok(windowsJobIdx > proofIdx, 'nlc-node-unified.yml must keep macOS LaunchAgent wake proof strictly inside the macOS job');
  assert.match(unifiedYml, /macos-launchagent-wake-proof\.test\.cjs/, 'nlc-node-unified.yml must run macos-launchagent-wake-proof.test.cjs');

  const macosYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'nlc-node-macos.yml'), 'utf8');
  const macProofIdx = macosYml.indexOf('tests/nlc-node/e2e/macos-launchagent-wake-proof.cjs');
  const macUploadIdx = macosYml.indexOf('Upload seven-day macOS test dmg');
  assert.ok(macProofIdx > 0, 'nlc-node-macos.yml must invoke tests/nlc-node/e2e/macos-launchagent-wake-proof.cjs');
  assert.ok(macUploadIdx > macProofIdx, 'nlc-node-macos.yml must run macOS LaunchAgent wake proof BEFORE uploading dmg');
});
