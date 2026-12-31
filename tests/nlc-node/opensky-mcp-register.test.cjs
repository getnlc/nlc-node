'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  upsertJsonMcpServer,
  removeJsonMcpServer,
  upsertTomlMcpServer,
  removeTomlMcpServer,
} = require('../../packages/nlc-central-transport/plugs/mcp-config-util.cjs');
const {
  isPackagedHostExecutable,
  registerLocalOpenskyMcp,
  unregisterLocalOpenskyMcp,
} = require('../../lib/nlc-node/opensky-mcp-register.cjs');
const { createNodeApp } = require('../../lib/nlc-node/app.cjs');
const { collectModules, renderBundle } = require('../../scripts/nlc-node/bundle-core.cjs');

const PLUGS_DIR = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('mcp-config-util JSON upsert is non-destructive, idempotent, snapshotted, and refuses invalid JSON', () => {
  const dir = tmpDir('sky-json-util-');
  const stateRoot = tmpDir('sky-json-state-');
  const file = path.join(dir, 'mcp_config.json');

  // 1. Existing config with unrelated keys & servers is preserved
  const initial = {
    theme: 'dark',
    mcpServers: {
      existing: { command: 'existing-bin', args: ['--serve'] },
    },
  };
  fs.writeFileSync(file, JSON.stringify(initial, null, 2) + '\n', 'utf8');

  const entry = { command: 'C:\\Program Files\\NLC Node\\NLC Node Host.exe', args: ['--opensky-mcp'] };
  const r1 = upsertJsonMcpServer({ filePath: file, serverName: 'nlc-opensky', entry, stateRoot });
  assert.equal(r1.ok, true);
  assert.equal(r1.changed, true);

  const after1 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after1.theme, 'dark');
  assert.deepEqual(after1.mcpServers.existing, initial.mcpServers.existing);
  assert.deepEqual(after1.mcpServers['nlc-opensky'], entry);

  // Backup snapshot written
  const backupPath = path.join(stateRoot, 'opensky-mcp-before.json');
  assert.equal(fs.existsSync(backupPath), true);
  const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  assert.ok(backup[file]);

  // 2. Idempotent: second call does 0 disk writes
  const mtimeBefore = fs.statSync(file).mtimeMs;
  const r2 = upsertJsonMcpServer({ filePath: file, serverName: 'nlc-opensky', entry, stateRoot });
  assert.equal(r2.ok, true);
  assert.equal(r2.changed, false);
  assert.equal(fs.statSync(file).mtimeMs, mtimeBefore);

  // 3. Remove only nlc-opensky, keep everything else
  const rem = removeJsonMcpServer({ filePath: file, serverName: 'nlc-opensky', stateRoot });
  assert.equal(rem.ok, true);
  assert.equal(rem.changed, true);
  const afterRem = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(afterRem.theme, 'dark');
  assert.deepEqual(afterRem.mcpServers.existing, initial.mcpServers.existing);
  assert.equal('nlc-opensky' in afterRem.mcpServers, false);

  // 4. Invalid JSON is never touched
  const brokenFile = path.join(dir, 'broken.json');
  const brokenText = '{ not valid json,,,';
  fs.writeFileSync(brokenFile, brokenText, 'utf8');
  const rBroken = upsertJsonMcpServer({ filePath: brokenFile, serverName: 'nlc-opensky', entry, stateRoot });
  assert.equal(rBroken.ok, false);
  assert.equal(rBroken.skipped, true);
  assert.equal(rBroken.reason, 'invalid_json');
  assert.equal(fs.readFileSync(brokenFile, 'utf8'), brokenText);
});

test('mcp-config-util TOML upsert surgically edits [mcp_servers.nlc-opensky], preserves bytes, formats Windows paths, and refuses malformed TOML', () => {
  const dir = tmpDir('sky-toml-util-');
  const stateRoot = tmpDir('sky-toml-state-');
  const file = path.join(dir, 'config.toml');

  const original = [
    '# User config comment',
    'model = "o4-mini"',
    '',
    '[mcp_servers.other]',
    'url = "https://example.test/mcp"',
    'http_headers = { Authorization = "Bearer secret" }',
    '',
    '[projects."C:\\Work\\Demo"]',
    'trust_level = "trusted"',
    '',
  ].join('\n');
  fs.writeFileSync(file, original, 'utf8');

  const winExe = 'C:\\Users\\Alice\\AppData\\Local\\NLC Node\\NLC Node Host.exe';
  const cfg = {
    command: winExe,
    args: ['--opensky-mcp'],
    startup_timeout_sec: 30,
    tool_timeout_sec: 120,
  };

  const r1 = upsertTomlMcpServer({ filePath: file, serverName: 'nlc-opensky', config: cfg, stateRoot });
  assert.equal(r1.ok, true);
  assert.equal(r1.changed, true);

  const after1 = fs.readFileSync(file, 'utf8');
  assert.ok(after1.startsWith(original.trimEnd()), 'existing TOML lines must be preserved byte-for-byte');
  assert.ok(after1.includes('[mcp_servers.nlc-opensky]\n'));
  assert.ok(after1.includes(`command = '${winExe}'\n`), 'Windows path formatted as single-quoted TOML literal string');
  assert.ok(after1.includes('args = ["--opensky-mcp"]\n'));
  assert.ok(after1.includes('startup_timeout_sec = 30\n'));
  assert.ok(after1.includes('tool_timeout_sec = 120\n'));

  // Idempotent: 0 writes on repeat
  const mtimeBefore = fs.statSync(file).mtimeMs;
  const r2 = upsertTomlMcpServer({ filePath: file, serverName: 'nlc-opensky', config: cfg, stateRoot });
  assert.equal(r2.ok, true);
  assert.equal(r2.changed, false);
  assert.equal(fs.statSync(file).mtimeMs, mtimeBefore);

  // Update existing section in place (e.g. path with single quote falls back safely to double-quoted string)
  const apostropheExe = "C:\\Users\\O'Brien\\NLC Node\\NLC Node Host.exe";
  const r3 = upsertTomlMcpServer({
    filePath: file,
    serverName: 'nlc-opensky',
    config: { ...cfg, command: apostropheExe },
    stateRoot,
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.changed, true);
  const after3 = fs.readFileSync(file, 'utf8');
  assert.equal(after3.match(/\[mcp_servers\.nlc-opensky\]/g).length, 1, 'must update in place, never duplicate section');
  assert.ok(after3.includes('command = "C:\\\\Users\\\\O\'Brien\\\\NLC Node\\\\NLC Node Host.exe"\n'));
  assert.ok(after3.includes('[projects."C:\\Work\\Demo"]'));

  // Remove section cleanly, leaving original intact
  const rem = removeTomlMcpServer({ filePath: file, serverName: 'nlc-opensky', stateRoot });
  assert.equal(rem.ok, true);
  assert.equal(rem.changed, true);
  const afterRem = fs.readFileSync(file, 'utf8');
  assert.equal(afterRem.includes('nlc-opensky'), false);
  assert.ok(afterRem.includes('# User config comment'));
  assert.ok(afterRem.includes('http_headers = { Authorization = "Bearer secret" }'));
  assert.ok(afterRem.includes('[projects."C:\\Work\\Demo"]'));

  // Malformed TOML is refused without touching file
  const broken = path.join(dir, 'broken.toml');
  const brokenText = '[mcp_servers.unclosed\ncommand = "x"\n';
  fs.writeFileSync(broken, brokenText, 'utf8');
  const rBroken = upsertTomlMcpServer({ filePath: broken, serverName: 'nlc-opensky', config: cfg, stateRoot });
  assert.equal(rBroken.ok, false);
  assert.equal(rBroken.skipped, true);
  assert.equal(rBroken.reason, 'invalid_toml');
  assert.equal(fs.readFileSync(broken, 'utf8'), brokenText);
});

test('registerLocalOpenskyMcp & unregisterLocalOpenskyMcp patch Antigravity, Claude Code/Desktop (incl. MSIX), and Codex in isolated temp dirs only', () => {
  const homeDir = tmpDir('sky-reg-home-');
  const stateRoot = tmpDir('sky-reg-state-');
  const roaming = path.join(homeDir, 'AppData', 'Roaming');
  const local = path.join(homeDir, 'AppData', 'Local');
  const env = { APPDATA: roaming, LOCALAPPDATA: local };
  const fakeHost = 'C:\\Program Files\\NLC Node\\NLC Node Host.exe';

  // 1. When NO tools are installed in homeDir, 0 config files are created
  const emptyRes = registerLocalOpenskyMcp({
    stateRoot,
    homeDir,
    env,
    platform: 'win32',
    plugsDirs: [PLUGS_DIR],
    executablePath: fakeHost,
  });
  assert.equal(emptyRes.ok, true);
  assert.equal(fs.existsSync(path.join(homeDir, '.gemini')), false);
  assert.equal(fs.existsSync(path.join(homeDir, '.claude.json')), false);
  assert.equal(fs.existsSync(path.join(homeDir, '.codex')), false);

  // 2. Create installed directories for Antigravity, Claude Code, Claude Desktop (Roaming + MSIX), and Codex
  fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
    JSON.stringify({ mcpServers: { keepMe: { command: 'keep' } } }, null, 2) + '\n',
  );
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.claude.json'),
    JSON.stringify({ projects: { demo: true }, mcpServers: { other: { type: 'stdio', command: 'foo' } } }, null, 2) + '\n',
  );
  const desktopRoamingDir = path.join(roaming, 'Claude');
  fs.mkdirSync(desktopRoamingDir, { recursive: true });
  const desktopMsixDir = path.join(local, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude');
  fs.mkdirSync(desktopMsixDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.codex', 'config.toml'),
    '# keep comment\n[mcp_servers.existing]\ncommand = "foo"\n',
  );

  const reg = registerLocalOpenskyMcp({
    stateRoot,
    homeDir,
    env,
    platform: 'win32',
    plugsDirs: [PLUGS_DIR],
    executablePath: fakeHost,
  });
  assert.equal(reg.ok, true);

  // Verify Antigravity config
  const agCfg = JSON.parse(fs.readFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.deepEqual(agCfg.mcpServers.keepMe, { command: 'keep' });
  assert.deepEqual(agCfg.mcpServers['nlc-opensky'], { command: fakeHost, args: ['--opensky-mcp'] });

  // Verify Claude Code config
  const claudeCode = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
  assert.deepEqual(claudeCode.projects, { demo: true });
  assert.deepEqual(claudeCode.mcpServers.other, { type: 'stdio', command: 'foo' });
  assert.deepEqual(claudeCode.mcpServers['nlc-opensky'], { type: 'stdio', command: fakeHost, args: ['--opensky-mcp'] });

  // Verify Claude Desktop configs (Roaming + MSIX)
  for (const dir of [desktopRoamingDir, desktopMsixDir]) {
    const desk = JSON.parse(fs.readFileSync(path.join(dir, 'claude_desktop_config.json'), 'utf8'));
    assert.deepEqual(desk.mcpServers['nlc-opensky'], { command: fakeHost, args: ['--opensky-mcp'] });
  }

  // Verify Codex TOML config
  const codexToml = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
  assert.ok(codexToml.includes('# keep comment'));
  assert.ok(codexToml.includes('[mcp_servers.existing]'));
  assert.ok(codexToml.includes('[mcp_servers.nlc-opensky]'));
  assert.ok(codexToml.includes(`command = '${fakeHost}'`));
  assert.ok(codexToml.includes('args = ["--opensky-mcp"]'));
  assert.ok(codexToml.includes('startup_timeout_sec = 30'));
  assert.ok(codexToml.includes('tool_timeout_sec = 120'));

  // 3. Idempotent re-run reports changed: false across all plugs
  const reg2 = registerLocalOpenskyMcp({
    stateRoot,
    homeDir,
    env,
    platform: 'win32',
    plugsDirs: [PLUGS_DIR],
    executablePath: fakeHost,
  });
  assert.equal(reg2.ok, true);
  assert.equal(reg2.results.some((r) => r.changed), false);

  // 4. Unregister removes nlc-opensky cleanly from all configs while preserving unrelated entries
  const unreg = unregisterLocalOpenskyMcp({
    stateRoot,
    homeDir,
    env,
    platform: 'win32',
    plugsDirs: [PLUGS_DIR],
  });
  assert.equal(unreg.ok, true);
  assert.equal('nlc-opensky' in JSON.parse(fs.readFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers, false);
  assert.equal('keepMe' in JSON.parse(fs.readFileSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers, true);
  assert.equal('nlc-opensky' in JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8')).mcpServers, false);
  assert.equal('nlc-opensky' in JSON.parse(fs.readFileSync(path.join(desktopRoamingDir, 'claude_desktop_config.json'), 'utf8')).mcpServers, false);
  assert.equal('nlc-opensky' in JSON.parse(fs.readFileSync(path.join(desktopMsixDir, 'claude_desktop_config.json'), 'utf8')).mcpServers, false);
  assert.equal(fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8').includes('nlc-opensky'), false);
  assert.ok(fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8').includes('[mcp_servers.existing]'));
});

test('packaged-host guard skips dev node binary and app.cjs auto-registration respects entitlement + enabled flags', async () => {
  assert.equal(isPackagedHostExecutable('C:\\Program Files\\NLC Node\\NLC Node Host.exe'), true);
  assert.equal(isPackagedHostExecutable('/Applications/NLC Node.app/Contents/MacOS/NLC Node Host'), true);
  assert.equal(isPackagedHostExecutable(process.execPath), false);

  // Without explicit executablePath, running under node.exe skips cleanly with 0 writes
  const stateRoot = tmpDir('sky-guard-state-');
  const homeDir = tmpDir('sky-guard-home-');
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  const skip = registerLocalOpenskyMcp({ stateRoot, homeDir, plugsDirs: [PLUGS_DIR] });
  assert.equal(skip.ok, true);
  assert.equal(skip.skipped, true);
  assert.equal(fs.existsSync(path.join(homeDir, '.codex', 'config.toml')), false);

  // app.cjs auto-registration: skipped when unentitled, runs when entitled + enabled
  let regCalls = 0;
  const appUnentitled = createNodeApp({
    stateRoot: tmpDir('sky-auto-no-'),
    nodeDir: tmpDir('sky-auto-node-'),
    homeDir: tmpDir('sky-auto-home-'),
    env: {},
    installRaeaImpl: null,
    installSkydiveImpl: null,
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    registerOpenskyMcpImpl: () => { regCalls += 1; return { ok: true, results: [] }; },
  });
  await appUnentitled.start();
  await appUnentitled.stop();
  assert.equal(regCalls, 0, 'unentitled app must skip OpenSky MCP auto-registration');

  const entitledState = tmpDir('sky-auto-yes-');
  fs.writeFileSync(path.join(entitledState, 'opensky-entitlement.json'), JSON.stringify({ entitled: true, expiresAt: '2099-01-01T00:00:00Z' }));
  fs.writeFileSync(path.join(entitledState, 'skydive-config.json'), JSON.stringify({ enabled: true }));
  const appEntitled = createNodeApp({
    stateRoot: entitledState,
    nodeDir: tmpDir('sky-auto-node2-'),
    homeDir: tmpDir('sky-auto-home2-'),
    env: {},
    installRaeaImpl: null,
    installSkydiveImpl: null,
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    registerOpenskyMcpImpl: () => { regCalls += 1; return { ok: true, results: [] }; },
  });
  await appEntitled.start();
  await appEntitled.stop();
  assert.equal(regCalls, 1, 'entitled app with skydive enabled triggers OpenSky MCP registration');
});

test('strict invariants: zero runtime names in new/modified lib/nlc-node files and SEA bundle-core collects & compiles cleanly', () => {
  const CORE = path.join(__dirname, '..', '..', 'lib', 'nlc-node');
  const NAMES = /\b(claude|codex|antigravity|kimi|hermes|openclaw)\b/i;
  const checkedFiles = [
    'app.cjs',
    'loopback-server.cjs',
    'launch-protocol.cjs',
    'runtime.cjs',
    'opensky-mcp.cjs',
    'opensky-mcp-register.cjs',
    path.join('modules', 'skydive.cjs'),
  ];
  const hits = [];
  for (const rel of checkedFiles) {
    const content = fs.readFileSync(path.join(CORE, rel), 'utf8');
    content.split('\n').forEach((line, idx) => {
      if (NAMES.test(line)) hits.push(`${rel}:${idx + 1} ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, []);

  // Verify SEA bundler collects opensky-mcp.cjs and opensky-mcp-register.cjs and produces valid JS
  const modules = collectModules(path.join(CORE, 'runtime.cjs'), CORE);
  assert.equal(modules.has('opensky-mcp.cjs'), true, 'bundle-core must collect opensky-mcp.cjs');
  assert.equal(modules.has('opensky-mcp-register.cjs'), true, 'bundle-core must collect opensky-mcp-register.cjs');

  const key = crypto.generateKeyPairSync('ed25519');
  const pubB64 = key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const bundle = renderBundle({ updatePublicKey: pubB64 });
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'nlc-node-bundle.cjs' }));

  // Verify bundled SEA host placed outside the repo discovers staged central-transport/plugs next to its executable
  const { spawnSync } = require('node:child_process');
  const stagedRoot = tmpDir('sky-sea-layout-');
  const stagedPlugs = path.join(stagedRoot, 'central-transport', 'plugs');
  fs.mkdirSync(stagedPlugs, { recursive: true });
  for (const name of fs.readdirSync(PLUGS_DIR).filter((n) => n.endsWith('.cjs'))) {
    fs.copyFileSync(path.join(PLUGS_DIR, name), path.join(stagedPlugs, name));
  }
  const bundlePath = path.join(stagedRoot, 'host.bundle.cjs');
  fs.writeFileSync(bundlePath, bundle, 'utf8');
  const isoHome = tmpDir('sky-sea-home-');
  const isoState = tmpDir('sky-sea-state-');
  fs.mkdirSync(path.join(isoHome, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(isoHome, '.gemini', 'config', 'mcp_config.json'), '{"mcpServers":{"existing":{"command":"x"}}}\n');
  fs.mkdirSync(path.join(isoHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(isoHome, '.codex', 'config.toml'), 'model = "gpt-5"\n');
  const fakeHostExe = path.join(stagedRoot, process.platform === 'win32' ? 'NLC Node Host.exe' : 'NLC Node Host');
  const isoEnv = {
    ...process.env,
    HOME: isoHome,
    USERPROFILE: isoHome,
    APPDATA: path.join(isoHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(isoHome, 'AppData', 'Local'),
  };
  delete isoEnv.CODEX_HOME;
  delete isoEnv.CLAUDE_CONFIG_DIR;

  const regOut = spawnSync(
    process.execPath,
    [bundlePath, '--register-opensky-mcp', '--state-dir', isoState, '--executable', fakeHostExe],
    { encoding: 'utf8', timeout: 15000, windowsHide: true, env: isoEnv },
  );
  assert.equal(regOut.status, 0, `bundled register failed: ${regOut.stderr}`);
  const regJson = JSON.parse(regOut.stdout.trim());
  assert.equal(regJson.ok, true);
  assert.equal(regJson.skipped, false);
  const byPlug = Object.fromEntries(regJson.results.map((r) => [r.plug, r]));
  assert.equal(byPlug.antigravity.changed, true);
  assert.equal(byPlug.codex.changed, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(isoHome, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers['nlc-opensky'].command, fakeHostExe);

  const unregOut = spawnSync(
    process.execPath,
    [bundlePath, '--unregister-opensky-mcp', '--state-dir', isoState, '--executable', fakeHostExe],
    { encoding: 'utf8', timeout: 15000, windowsHide: true, env: isoEnv },
  );
  assert.equal(unregOut.status, 0, `bundled unregister failed: ${unregOut.stderr}`);
  const unregJson = JSON.parse(unregOut.stdout.trim());
  assert.equal(unregJson.ok, true);
  assert.equal('nlc-opensky' in JSON.parse(fs.readFileSync(path.join(isoHome, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers, false);
});
