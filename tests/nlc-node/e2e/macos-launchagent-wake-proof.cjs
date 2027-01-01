'use strict';
// Verifies a packaged macOS NLC Node bundle (payload-macos-<arch>.tar.gz or NLC Node.app) under a real
// stripped LaunchAgent PATH (/usr/bin:/bin:/usr/sbin:/sbin) with no system Node available:
//   1. Unpacks payload-macos-<arch>.tar.gz (or inspects --app <NLC Node.app>) and checks all expected
//      packaged binaries, installer script, and every plug file in Contents/Resources/central-transport/plugs/.
//   2. Loads every packaged *-plug.cjs through the Node plug loader and fails closed if any macOS
//      desktop agent command, args, env, or hook-attachment default contains a Windows-only path.
//   3. Unless --structure-only is passed, exercises packaged Antigravity and Claude Desktop plug discovery
//      and spawns the actual packaged "NLC Node Host" (--run-wake-script) under a strictly stripped
//      LaunchAgent environment (PATH=/usr/bin:/bin:/usr/sbin:/sbin, NLC_WAKE_NODE_PLACES='') to prove
//      both wake drivers execute end-to-end and deliver their wake payloads cleanly.
//
// Usage:
//   node tests/nlc-node/e2e/macos-launchagent-wake-proof.cjs --artifacts <dir> [--target macos-arm64|macos-x64] [--transcript <file>]
//   node tests/nlc-node/e2e/macos-launchagent-wake-proof.cjs --app <path/to/NLC Node.app> [--structure-only] [--transcript <file>]

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const { tarProgram } = require('../../../lib/nlc-node/archive-tool.cjs');
const { listPlugs, loadPlug } = require('../../../lib/nlc-node/plug-registry.cjs');

const STRIPPED_LAUNCHAGENT_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const WINDOWS_ONLY_PATTERNS = [
  { name: 'windows executable suffix (.exe)', re: /\.exe(?:$|\s|["'])/i },
  { name: 'windows drive-letter path', re: /(?:^|[\s"'=])[A-Za-z]:\\/ },
  { name: 'windows named pipe path', re: /\\\\\.\\pipe\\/i },
  { name: 'windows backslash path separator', re: /(?:^|[\s"'=])(?:[A-Za-z0-9._-]+\\){1,}[A-Za-z0-9._-]+/ },
];

const AGY_AGENT = '11111111-1111-4111-8111-111111111111';
const AGY_CONV = '22222222-2222-4222-8222-222222222222';
const CLAUDE_AGENT = '33333333-3333-4333-8333-333333333333';
const CLAUDE_SESSION = '44444444-4444-4444-8444-444444444444';
const CLAUDE_HOST_SESSION = 'local_55555555-5555-4555-8555-555555555555';
const CLAUDE_PEER_TOKEN = 'peer-token-0123456789abcdef';
const AGY_CSRF_FIXTURE = 'csrf-fixture-0001';

function expectedBundledPlugFiles(repoRoot = REPO_ROOT) {
  const sourceDir = path.join(repoRoot, 'packages', 'nlc-central-transport', 'plugs');
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Expected source plugs directory was not found: ${sourceDir}`);
  }
  const files = fs.readdirSync(sourceDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.cjs'))
    .map((entry) => entry.name)
    .sort();
  const workerRule = path.join(repoRoot, 'lib', 'agentmail-worker-selection.cjs');
  if (fs.existsSync(workerRule) && !files.includes('agentmail-worker-selection.cjs')) {
    files.push('agentmail-worker-selection.cjs');
    files.sort();
  }
  return files;
}

function findWindowsOnlyPathIssues(value, label = 'value') {
  const issues = [];
  const visit = (node, loc) => {
    if (typeof node === 'string') {
      for (const rule of WINDOWS_ONLY_PATTERNS) {
        if (rule.re.test(node)) {
          issues.push(`${loc}: contains ${rule.name} (${node})`);
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, idx) => visit(item, `${loc}[${idx}]`));
      return;
    }
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        visit(v, `${loc}.${k}`);
      }
    }
  };
  visit(value, label);
  return issues;
}

function assertNoWindowsOnlyPaths(value, label = 'value') {
  const issues = findWindowsOnlyPathIssues(value, label);
  if (issues.length) {
    throw new Error(`Windows-only path detected in macOS ${label}: ${issues.join('; ')}`);
  }
}

function verifyPackagedAppStructure({ appDir, repoRoot = REPO_ROOT } = {}) {
  const resolvedApp = path.resolve(appDir);
  const macosDir = path.join(resolvedApp, 'Contents', 'MacOS');
  const resourcesDir = path.join(resolvedApp, 'Contents', 'Resources');
  const plugsDir = path.join(resourcesDir, 'central-transport', 'plugs');
  const hostBin = path.join(macosDir, 'NLC Node Host');
  const launcherBin = path.join(macosDir, 'NLC Node');
  const installScript = path.join(resourcesDir, 'node-install', 'install.sh');

  const requiredFiles = [
    { label: 'NLC Node launcher binary', file: launcherBin },
    { label: 'NLC Node Host binary', file: hostBin },
    { label: 'bundled install.sh', file: installScript },
  ];
  for (const item of requiredFiles) {
    if (!fs.existsSync(item.file) || !fs.statSync(item.file).isFile()) {
      throw new Error(`Missing required packaged macOS file (${item.label}): ${item.file}`);
    }
  }
  if (!fs.existsSync(plugsDir) || !fs.statSync(plugsDir).isDirectory()) {
    throw new Error(`Missing packaged plugs directory: ${plugsDir}`);
  }

  const expectedFiles = expectedBundledPlugFiles(repoRoot);
  const missing = [];
  for (const name of expectedFiles) {
    const target = path.join(plugsDir, name);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile() || fs.statSync(target).size === 0) {
      missing.push(name);
    }
  }
  if (missing.length) {
    throw new Error(`Packaged macOS bundle is missing ${missing.length} plug file(s): ${missing.join(', ')}`);
  }

  const discoveredPlugs = listPlugs({ plugsDirs: [plugsDir] });
  const names = discoveredPlugs.map((p) => p.name);
  for (const requiredPlug of ['antigravity', 'claude', 'codex']) {
    if (!names.includes(requiredPlug)) {
      throw new Error(`Packaged macOS plugs directory did not expose required plug "${requiredPlug}" (found: ${names.join(', ')})`);
    }
  }

  const loaded = new Map();
  for (const entry of discoveredPlugs) {
    loaded.set(entry.name, loadPlug(entry.file));
  }

  for (const name of expectedFiles) {
    if (!/^[a-z][a-z0-9-]{0,39}-desktop-wake\.cjs$/.test(name)) continue;
    const mod = loadPlug(path.join(plugsDir, name));
    if (!mod || typeof mod.main !== 'function') {
      throw new Error(`Packaged wake script ${name} does not export main() required by NLC Node Host --run-wake-script`);
    }
  }

  return { appDir: resolvedApp, macosDir, resourcesDir, plugsDir, hostBin, launcherBin, expectedFiles, discoveredPlugs, loaded };
}

function verifyMacOsHookDefaults({ loadedPlugs, macosDir, workDir }) {
  const hookHome = path.join(workDir, 'hook-audit-home');
  const hookState = path.join(workDir, 'hook-audit-state');
  fs.mkdirSync(path.join(hookHome, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(hookHome, '.codex'), { recursive: true });
  fs.mkdirSync(hookState, { recursive: true });

  const warmStub = '/* nlc-central-warm-launch:v1 */ function run(){ startRefresh(); }';
  const claudeSettings = path.join(hookHome, '.claude', 'settings.json');
  fs.writeFileSync(claudeSettings, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ args: [warmStub] }] }] } }, null, 2));
  const codexHooks = path.join(hookHome, '.codex', 'hooks.json');
  fs.writeFileSync(codexHooks, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ args: [warmStub] }] }] } }, null, 2));

  const claudePlug = loadedPlugs.get('claude');
  if (claudePlug && typeof claudePlug.attachClaudeHooks === 'function') {
    const res = claudePlug.attachClaudeHooks({ homeDir: hookHome, env: { HOME: hookHome, PATH: STRIPPED_LAUNCHAGENT_PATH }, stateRoot: hookState, programDir: macosDir, platform: 'darwin' });
    if (!res || res.ok !== true) throw new Error(`claude-plug attachClaudeHooks failed during macOS audit: ${JSON.stringify(res)}`);
    const written = fs.readFileSync(claudeSettings, 'utf8');
    if (/NLC Node Host\.exe/i.test(written)) {
      throw new Error('claude-plug attachClaudeHooks wrote Windows-only "NLC Node Host.exe" on darwin');
    }
    if (!written.includes('NLC Node Host')) {
      throw new Error('claude-plug attachClaudeHooks did not embed NLC Node Host path on darwin');
    }
  }

  const codexPlug = loadedPlugs.get('codex');
  if (codexPlug && typeof codexPlug.attachCodexHooks === 'function') {
    const res = codexPlug.attachCodexHooks({ homeDir: hookHome, stateRoot: hookState, programDir: macosDir, platform: 'darwin' });
    if (!res || res.ok !== true) throw new Error(`codex-plug attachCodexHooks failed during macOS audit: ${JSON.stringify(res)}`);
    const written = fs.readFileSync(codexHooks, 'utf8');
    if (/NLC Node Host\.exe/i.test(written)) {
      throw new Error('codex-plug attachCodexHooks wrote Windows-only "NLC Node Host.exe" on darwin');
    }
    if (!written.includes('NLC Node Host')) {
      throw new Error('codex-plug attachCodexHooks did not embed NLC Node Host path on darwin');
    }
  }
}

function spawnWithStdin(command, args, { env, input, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`Timed out after ${timeoutMs}ms running ${command} ${args.join(' ')} (stderr=${stderr.slice(0, 300)})`));
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    if (typeof input === 'string') child.stdin.end(input);
    else child.stdin.end();
  });
}

async function runPackagedAntigravityWakeProof({ plug, hostBin, macosDir, workDir, say }) {
  const homeDir = path.join(workDir, 'agy-home');
  const stateRoot = path.join(workDir, 'agy-state');
  const bindingsDir = path.join(homeDir, '.codex', 'gateway-runtime', 'antigravity-agent-bindings');
  const convDir = path.join(homeDir, '.gemini', 'antigravity', 'conversations');
  const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  const binDir = path.join(workDir, 'agy-mock-bin');
  const captureFile = path.join(workDir, 'agy-capture.txt');

  fs.mkdirSync(bindingsDir, { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  fs.writeFileSync(path.join(convDir, `${AGY_CONV}.db`), 'mock-sqlite-placeholder\n');
  fs.writeFileSync(path.join(bindingsDir, `${AGY_AGENT}.json`), JSON.stringify({
    schema: 1,
    runtime: 'antigravity',
    agentId: AGY_AGENT,
    conversationId: AGY_CONV,
    name: 'Packaged Antigravity Proof',
    enabled: true,
    updatedAt: '2027-01-01T00:00:00.000Z',
  }, null, 2));
  fs.writeFileSync(path.join(daemonDir, 'hub_1.json'), JSON.stringify({
    pid: process.pid,
    httpPort: 54321,
    csrfToken: AGY_CSRF_FIXTURE,
  }));

  // Pure POSIX /bin/sh mock language_server so it works strictly under /usr/bin:/bin:/usr/sbin:/sbin.
  const mockLs = path.join(binDir, 'language_server_macos_mock');
  fs.writeFileSync(mockLs, [
    '#!/bin/sh',
    'set -eu',
    `OUT=${JSON.stringify(captureFile)}`,
    'printf "PATH=%s\\nADDR=%s\\nCSRF=%s\\nARGS=%s\\n" "$PATH" "${ANTIGRAVITY_LS_ADDRESS:-}" "${ANTIGRAVITY_CSRF_TOKEN:-}" "$*" > "$OUT"',
    'printf \'{"sendMessage":{"ok":true}}\\n\'',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.chmodSync(mockLs, 0o755);

  const strippedEnv = {
    PATH: STRIPPED_LAUNCHAGENT_PATH,
    HOME: homeDir,
    TMPDIR: workDir,
    NLC_WAKE_NODE_PLACES: '',
    NLC_ANTIGRAVITY_LS_BIN: mockLs,
  };

  const entries = plug.desktop.agents({
    homeDir,
    env: strippedEnv,
    platform: 'darwin',
    programDir: macosDir,
    stateRoot,
  });
  if (!Array.isArray(entries) || entries.length !== 1) {
    throw new Error(`Expected 1 packaged Antigravity desktop agent under stripped LaunchAgent PATH, got ${JSON.stringify(entries)}`);
  }
  const entry = entries[0];
  assertNoWindowsOnlyPaths({ command: entry.command, args: entry.args, env: entry.env }, 'antigravity desktop.agents');
  if (entry.command !== hostBin) {
    throw new Error(`Expected packaged Antigravity wake command to fall back to packaged NLC Node Host (${hostBin}), got ${entry.command}`);
  }
  if (!Array.isArray(entry.args) || entry.args[0] !== '--run-wake-script' || path.basename(entry.args[1] || '') !== 'antigravity-desktop-wake.cjs') {
    throw new Error(`Expected [--run-wake-script, .../antigravity-desktop-wake.cjs], got ${JSON.stringify(entry.args)}`);
  }

  for (const staged of ['antigravity-desktop-wake.cjs', 'session-bindings.cjs', 'profile-discovery.cjs']) {
    const file = path.join(stateRoot, 'doorbell', staged);
    if (!fs.existsSync(file)) throw new Error(`Missing staged Antigravity wake helper: ${file}`);
  }

  const wakeMessage = 'launchagent-proof-antigravity-wake-ok';
  const childEnv = {
    PATH: STRIPPED_LAUNCHAGENT_PATH,
    HOME: homeDir,
    TMPDIR: workDir,
    ...entry.env,
  };
  const result = await spawnWithStdin(entry.command, entry.args, {
    env: childEnv,
    input: JSON.stringify({ agentId: AGY_AGENT, message: wakeMessage }),
    timeoutMs: 30000,
  });
  if (result.code !== 0) {
    throw new Error(`Packaged Antigravity wake exited ${result.code} (signal=${result.signal}): stderr=${result.stderr} stdout=${result.stdout}`);
  }
  if (!fs.existsSync(captureFile)) {
    throw new Error('Packaged Antigravity wake exited 0 but mock language_server was never invoked');
  }
  const captured = fs.readFileSync(captureFile, 'utf8');
  if (!captured.includes(`PATH=${STRIPPED_LAUNCHAGENT_PATH}`)) {
    throw new Error(`Mock language_server did not observe stripped LaunchAgent PATH: ${captured}`);
  }
  if (!captured.includes('ADDR=127.0.0.1:54321') || !captured.includes(`CSRF=${AGY_CSRF_FIXTURE}`)) {
    throw new Error(`Mock language_server did not receive hub address/CSRF: ${captured}`);
  }
  if (!captured.includes(`agentapi send-message ${AGY_CONV} ${wakeMessage}`)) {
    throw new Error(`Mock language_server did not receive expected send-message args: ${captured}`);
  }
  say(`PASS antigravity packaged wake via ${path.basename(entry.command)} ${entry.args[0]} under PATH=${STRIPPED_LAUNCHAGENT_PATH}`);
}

async function runPackagedClaudeWakeProof({ plug, hostBin, macosDir, workDir, say }) {
  const homeDir = path.join(workDir, 'claude-home');
  const stateRoot = path.join(workDir, 'claude-state');
  const claudeDir = path.join(homeDir, '.claude');
  const sessionsDir = path.join(claudeDir, 'sessions');
  const projectsDir = path.join(claudeDir, 'projects', 'proof');
  const credsDir = path.join(claudeDir, 'nlc-central-v2', 'credentials');
  const bindingsDir = path.join(homeDir, '.codex', 'gateway-runtime', 'claude-agent-bindings');
  // Keep Unix domain socket path strictly short (< 80 bytes) for macOS 104-byte sun_path limit.
  const sockDir = fs.mkdtempSync(path.join('/tmp', 'nlc-la-'));
  const socketPath = path.join(sockDir, 'cc.sock');

  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(credsDir, { recursive: true });
  fs.mkdirSync(bindingsDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  const transcriptPath = path.join(projectsDir, `${CLAUDE_SESSION}.jsonl`);
  fs.writeFileSync(transcriptPath, '');
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ crossSessionInbound: 'accept' }, null, 2));

  const procStart = '134424937293696417';
  const pidDomain = 'darwin:launchagent-proof';
  fs.writeFileSync(path.join(sessionsDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId: CLAUDE_SESSION,
    cwd: homeDir,
    startedAt: Date.now(),
    procStart,
    version: '2.1.355',
    peerProtocol: 1,
    kind: 'interactive',
    entrypoint: 'claude-desktop',
    hostSessionId: CLAUDE_HOST_SESSION,
    pidDomain,
    messagingSocketPath: socketPath,
    name: 'Packaged Claude Proof',
    status: 'idle',
  }));
  const sockDigest = crypto.createHash('sha256').update(socketPath.toLowerCase()).digest('hex');
  fs.writeFileSync(path.join(sessionsDir, `${process.pid}.${sockDigest}.key`), JSON.stringify({
    peerToken: CLAUDE_PEER_TOKEN,
    procStartFt: procStart,
    pidDomain,
  }));
  fs.writeFileSync(path.join(credsDir, 'agent-records.json'), JSON.stringify({
    version: 1,
    agents: {
      [CLAUDE_AGENT]: {
        id: CLAUDE_AGENT,
        name: 'Packaged Claude Proof',
        runtime: 'claude',
        linkedSessionId: CLAUDE_SESSION,
        updatedAt: '2027-01-01T00:00:00.000Z',
      },
    },
  }, null, 2));
  fs.writeFileSync(path.join(bindingsDir, `${CLAUDE_AGENT}.json`), JSON.stringify({
    provider: 'claude-desktop',
    agentId: CLAUDE_AGENT,
    sessionId: CLAUDE_SESSION,
    hostSessionId: CLAUDE_HOST_SESSION,
    transcriptPath,
    name: 'Packaged Claude Proof',
    enabled: true,
  }, null, 2));

  const receivedFrames = [];
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => { buf += chunk.toString('utf8'); });
    sock.on('end', () => {
      for (const line of buf.split('\n').map((l) => l.trim()).filter(Boolean)) {
        try { receivedFrames.push(JSON.parse(line)); } catch { receivedFrames.push({ raw: line }); }
      }
      sock.end();
    });
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });

    const strippedEnv = {
      PATH: STRIPPED_LAUNCHAGENT_PATH,
      HOME: homeDir,
      TMPDIR: workDir,
      NLC_WAKE_NODE_PLACES: '',
      CLAUDE_CONFIG_DIR: claudeDir,
    };

    const entries = plug.desktop.agents({
      homeDir,
      env: strippedEnv,
      platform: 'darwin',
      programDir: macosDir,
      stateRoot,
    });
    const entry = Array.isArray(entries) ? entries.find((item) => item.agentId === CLAUDE_AGENT) : null;
    if (!entry) {
      throw new Error(`Expected packaged Claude desktop agent ${CLAUDE_AGENT} under stripped LaunchAgent PATH, got ${JSON.stringify(entries)}`);
    }
    assertNoWindowsOnlyPaths({ command: entry.command, args: entry.args, env: entry.env }, 'claude desktop.agents');
    if (entry.command !== hostBin) {
      throw new Error(`Expected packaged Claude wake command to fall back to packaged NLC Node Host (${hostBin}), got ${entry.command}`);
    }
    if (!Array.isArray(entry.args) || entry.args[0] !== '--run-wake-script' || path.basename(entry.args[1] || '') !== 'claude-desktop-wake.cjs') {
      throw new Error(`Expected [--run-wake-script, .../claude-desktop-wake.cjs], got ${JSON.stringify(entry.args)}`);
    }

    for (const staged of ['claude-desktop-wake.cjs', 'claude-desktop-session.cjs', 'session-bindings.cjs', 'profile-discovery.cjs', 'runtime-driver-contract.cjs']) {
      const file = path.join(stateRoot, 'doorbell', staged);
      if (!fs.existsSync(file)) throw new Error(`Missing staged Claude wake helper: ${file}`);
    }

    const wakeMessage = 'launchagent-proof-claude-wake-ok';
    const childEnv = {
      PATH: STRIPPED_LAUNCHAGENT_PATH,
      HOME: homeDir,
      TMPDIR: workDir,
      ...entry.env,
    };
    const result = await spawnWithStdin(entry.command, entry.args, {
      env: childEnv,
      input: JSON.stringify({ agentId: CLAUDE_AGENT, message: wakeMessage }),
      timeoutMs: 30000,
    });
    if (result.code !== 0) {
      throw new Error(`Packaged Claude wake exited ${result.code} (signal=${result.signal}): stderr=${result.stderr} stdout=${result.stdout}`);
    }

    const authFrame = receivedFrames.find((f) => f && f.type === 'auth');
    const userFrame = receivedFrames.find((f) => f && f.type === 'user');
    if (!authFrame || authFrame.token !== CLAUDE_PEER_TOKEN) {
      throw new Error(`Claude UDS listener did not receive expected auth frame: ${JSON.stringify(receivedFrames)}`);
    }
    if (!userFrame || userFrame.session_id !== CLAUDE_SESSION || userFrame.message?.content !== wakeMessage) {
      throw new Error(`Claude UDS listener did not receive expected wake message frame: ${JSON.stringify(receivedFrames)}`);
    }
    say(`PASS claude packaged wake via ${path.basename(entry.command)} ${entry.args[0]} over UDS under PATH=${STRIPPED_LAUNCHAGENT_PATH}`);
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
    fs.rmSync(sockDir, { recursive: true, force: true });
  }
}

async function runProof({ artifactsDir = '', appDir = '', target = '', structureOnly = false, repoRoot = REPO_ROOT, say = (line) => process.stdout.write(`${line}\n`) } = {}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-launchagent-proof-'));
  try {
    let resolvedAppDir = appDir ? path.resolve(appDir) : '';
    if (!resolvedAppDir) {
      if (!artifactsDir) throw new Error('Pass either --artifacts <dir> or --app <path/to/NLC Node.app>.');
      const resolvedArtifacts = path.resolve(artifactsDir);
      const pattern = target
        ? new RegExp(`^payload-${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.tar\\.gz$`)
        : /^payload-macos-(?:arm64|x64)\.tar\.gz$/;
      const payloadName = fs.readdirSync(resolvedArtifacts).find((name) => pattern.test(name));
      if (!payloadName) {
        throw new Error(`No matching macOS payload archive found in ${resolvedArtifacts} for target ${target || 'any'}`);
      }
      const payloadPath = path.join(resolvedArtifacts, payloadName);
      const unpacked = path.join(workDir, 'unpacked');
      fs.mkdirSync(unpacked, { recursive: true });
      execFileSync(tarProgram(process.platform), ['-xzf', payloadPath, '-C', unpacked], { stdio: 'pipe' });
      resolvedAppDir = path.join(unpacked, 'NLC Node.app');
      say(`payload: ${payloadName} (${fs.statSync(payloadPath).size} bytes)`);
    } else {
      say(`app: ${resolvedAppDir}`);
    }

    const structure = verifyPackagedAppStructure({ appDir: resolvedAppDir, repoRoot });
    say(`PASS bundle structure: ${structure.expectedFiles.length} plug files, ${structure.discoveredPlugs.length} plugs loaded cleanly`);

    verifyMacOsHookDefaults({ loadedPlugs: structure.loaded, macosDir: structure.macosDir, workDir });
    say('PASS macOS hook-attachment defaults contain zero Windows-only executable paths');

    if (structureOnly) {
      say('SKIP live wake execution (--structure-only)');
      return { ok: true, structureOnly: true, plugCount: structure.expectedFiles.length };
    }

    if (process.platform !== 'darwin') {
      throw new Error('Live packaged macOS LaunchAgent wake proof must run on macOS (darwin); pass --structure-only for non-macOS inspection.');
    }

    await runPackagedAntigravityWakeProof({
      plug: structure.loaded.get('antigravity'),
      hostBin: structure.hostBin,
      macosDir: structure.macosDir,
      workDir,
      say,
    });
    await runPackagedClaudeWakeProof({
      plug: structure.loaded.get('claude'),
      hostBin: structure.hostBin,
      macosDir: structure.macosDir,
      workDir,
      say,
    });

    say('PASS macOS packaged bundle & stripped LaunchAgent PATH wake proof complete');
    return { ok: true, structureOnly: false, plugCount: structure.expectedFiles.length };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (name, fallback = '') => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const lines = [];
  const say = (text) => { lines.push(text); process.stdout.write(`${text}\n`); };
  runProof({
    artifactsDir: opt('--artifacts'),
    appDir: opt('--app'),
    target: opt('--target'),
    structureOnly: args.includes('--structure-only'),
    say,
  }).catch((error) => {
    say(`FAIL ${error && error.message ? error.message : String(error)}`);
    process.exitCode = 1;
  }).finally(() => {
    const transcript = opt('--transcript');
    if (transcript) fs.writeFileSync(transcript, `${lines.join('\n')}\n`);
  });
}

module.exports = {
  STRIPPED_LAUNCHAGENT_PATH,
  expectedBundledPlugFiles,
  findWindowsOnlyPathIssues,
  assertNoWindowsOnlyPaths,
  verifyPackagedAppStructure,
  verifyMacOsHookDefaults,
  runProof,
};
