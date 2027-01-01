'use strict';
// Automatic NLC Central MCP setup across all five desktop runtimes:
// verifies discovery, non-destructive MCP upsert preserving existing servers,
// foreign credential and foreign MCP server protection, and legacy wake-conflict cleanup.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCentralConnect, desktopPlugs, findDesktopAgents } = require('../../lib/nlc-node/central-connect.cjs');
const antigravityPlug = require('../../packages/nlc-central-transport/plugs/antigravity-plug.cjs');
const kimiPlug = require('../../packages/nlc-central-transport/plugs/kimi-plug.cjs');

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const EXCHANGE_URL = 'https://central.example.test/runtime/event';
const FOREIGN_URL = 'https://other-central.example.test/runtime/event';

function makeSetup(runtime, overrides = {}) {
  return {
    runtime,
    sourceId: `source_${runtime}_001`,
    installationToken: `tok_${runtime}_valid`,
    localPrincipalDigest: DIGEST_A,
    runtimeExchangeUrl: EXCHANGE_URL,
    ...overrides,
  };
}

test('all five desktop runtimes are discovered and auto-install Central MCP while skipping absent runtimes and preserving existing servers', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-five-rt-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const homeDir = path.join(tmp, 'home');
  const stateRoot = path.join(tmp, 'state');
  const nodeDir = path.join(tmp, 'node');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(path.join(nodeDir, 'central-transport', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(nodeDir, 'central-transport', 'bin', 'mcp.cjs'), '// stub mcp\n');

  const plugs = desktopPlugs();
  const plugNames = plugs.map((p) => p.name).sort();
  for (const required of ['antigravity', 'claude', 'claude-desktop', 'codex', 'kimi']) {
    assert.ok(plugNames.includes(required), `desktopPlugs() must include ${required}`);
  }

  // Create config folders for 4 of the 5 runtimes (omit codex to prove absent runtimes are skipped).
  const claudeDir = path.join(homeDir, '.claude');
  const claudeDesktopDir = path.join(homeDir, 'AppData', 'Roaming', 'Claude');
  const agyConfigDir = path.join(homeDir, '.gemini', 'config');
  const kimiCodeDir = path.join(homeDir, '.kimi-code');
  const kimiHomeDir = path.join(homeDir, '.kimi');
  for (const dir of [claudeDir, claudeDesktopDir, agyConfigDir, kimiCodeDir, kimiHomeDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Seed existing unrelated MCP servers in every config file to prove non-destructive merge.
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({
    mcpServers: { 'existing-tool': { command: 'node', args: ['tool.js'] } },
    theme: 'dark',
  }, null, 2));
  fs.writeFileSync(path.join(claudeDesktopDir, 'claude_desktop_config.json'), JSON.stringify({
    mcpServers: { 'desktop-helper': { command: 'python', args: ['-m', 'helper'] } },
  }, null, 2));
  fs.writeFileSync(path.join(agyConfigDir, 'mcp_config.json'), JSON.stringify({
    mcpServers: { 'nlc-link': { command: 'node', args: ['link.cjs'] }, 'nlc-opensky': { command: 'opensky', args: ['--opensky-mcp'] } },
  }, null, 2));
  fs.writeFileSync(path.join(kimiCodeDir, 'mcp.json'), JSON.stringify({
    mcpServers: { 'kimi-custom': { command: 'node', args: ['custom.cjs'] } },
  }, null, 2));

  const env = {
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
  };
  const found = findDesktopAgents({ homeDir, platform: 'win32', env, plugs });
  assert.equal(found.claude, true);
  assert.equal(found['claude-desktop'], true);
  assert.equal(found.antigravity, true);
  assert.equal(found.kimi, true);
  assert.equal(found.codex, false);

  let enrollCalls = 0;
  const connect = createCentralConnect({
    stateRoot,
    homeDir,
    nodeDir,
    platform: 'win32',
    env,
    plugs,
    identity: { digest: () => DIGEST_A },
    build: () => 'build-001',
    fetchImpl: async (url) => {
      assert.match(String(url), /\/api\/node\/central\/enroll$/);
      enrollCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          setup: {
            claude: makeSetup('claude'),
            'claude-desktop': makeSetup('claude-desktop'),
            codex: makeSetup('codex'),
            antigravity: makeSetup('antigravity'),
            kimi: makeSetup('kimi'),
          },
        }),
      };
    },
  });

  const first = await connect.ensure({ origin: 'https://app.example.test', token: 'node-tok-1' });
  assert.equal(first.status, 'connected');
  assert.equal(enrollCalls, 1);
  assert.deepEqual(first.runtimes, {
    antigravity: 'ok',
    claude: 'ok',
    'claude-desktop': 'ok',
    kimi: 'ok',
  });

  // Verify Claude Code (~/.claude.json + ~/.claude/.claude.json, never settings.json)
  const claudeJson = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
  assert.equal(claudeJson.theme, 'dark');
  assert.deepEqual(claudeJson.mcpServers['existing-tool'], { command: 'node', args: ['tool.js'] });
  assert.equal(claudeJson.mcpServers['nlc-central'].type, 'stdio');
  assert.ok(claudeJson.mcpServers['nlc-central'].args.includes('--runtime'));
  assert.ok(claudeJson.mcpServers['nlc-central'].args.includes('claude'));
  assert.equal(fs.existsSync(path.join(claudeDir, 'settings.json')), false, 'must never write mcpServers into settings.json');
  const dotClaudeJson = JSON.parse(fs.readFileSync(path.join(claudeDir, '.claude.json'), 'utf8'));
  assert.equal(dotClaudeJson.mcpServers['nlc-central'].type, 'stdio');

  // Verify Claude Desktop (no type field, preserves desktop-helper)
  const desktopJson = JSON.parse(fs.readFileSync(path.join(claudeDesktopDir, 'claude_desktop_config.json'), 'utf8'));
  assert.deepEqual(desktopJson.mcpServers['desktop-helper'], { command: 'python', args: ['-m', 'helper'] });
  assert.equal('type' in desktopJson.mcpServers['nlc-central'], false);
  assert.ok(desktopJson.mcpServers['nlc-central'].args.includes('claude-desktop'));

  // Verify Antigravity (no type field, preserves nlc-link and nlc-opensky)
  const agyJson = JSON.parse(fs.readFileSync(path.join(agyConfigDir, 'mcp_config.json'), 'utf8'));
  assert.ok(agyJson.mcpServers['nlc-link']);
  assert.ok(agyJson.mcpServers['nlc-opensky']);
  assert.equal('type' in agyJson.mcpServers['nlc-central'], false);
  assert.ok(agyJson.mcpServers['nlc-central'].args.includes('antigravity'));

  // Verify Kimi (writes both ~/.kimi-code/mcp.json and ~/.kimi/mcp.json, preserves kimi-custom)
  const kimiCodeJson = JSON.parse(fs.readFileSync(path.join(kimiCodeDir, 'mcp.json'), 'utf8'));
  const kimiHomeJson = JSON.parse(fs.readFileSync(path.join(kimiHomeDir, 'mcp.json'), 'utf8'));
  assert.ok(kimiCodeJson.mcpServers['kimi-custom']);
  assert.equal('type' in kimiCodeJson.mcpServers['nlc-central'], false);
  assert.ok(kimiCodeJson.mcpServers['nlc-central'].args.includes('kimi'));
  assert.ok(kimiHomeJson.mcpServers['nlc-central'].args.includes('kimi'));

  // Idempotent second call does not re-enroll.
  const second = await connect.ensure({ origin: 'https://app.example.test', token: 'node-tok-1' });
  assert.equal(second.status, 'current');
  assert.equal(enrollCalls, 1);
});

test('foreign credentials and foreign nlc-central MCP entries are preserved untouched', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-five-foreign-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const homeDir = path.join(tmp, 'home');
  const stateRoot = path.join(tmp, 'state');
  const agyConfigDir = path.join(homeDir, '.gemini', 'config');
  const kimiCodeDir = path.join(homeDir, '.kimi-code');
  fs.mkdirSync(path.join(agyConfigDir, 'nlc-central-v2', 'credentials'), { recursive: true });
  fs.mkdirSync(kimiCodeDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  // Antigravity holds a foreign installation credential (DIGEST_B).
  fs.writeFileSync(
    path.join(agyConfigDir, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'),
    JSON.stringify({
      installationToken: 'foreign-token',
      localPrincipalDigest: DIGEST_B,
      runtimeExchangeUrl: FOREIGN_URL,
    }),
  );
  // Kimi holds a foreign nlc-central MCP server pointing to another Central host.
  const foreignKimiMcp = {
    mcpServers: {
      'nlc-central': {
        command: 'node',
        args: ['foreign-mcp.cjs'],
        env: { NLC_CENTRAL_RUNTIME_EXCHANGE_URL: FOREIGN_URL },
      },
    },
  };
  fs.writeFileSync(path.join(kimiCodeDir, 'mcp.json'), JSON.stringify(foreignKimiMcp, null, 2));

  const plugs = desktopPlugs().filter((p) => ['antigravity', 'kimi'].includes(p.name));
  const connect = createCentralConnect({
    stateRoot,
    homeDir,
    platform: 'win32',
    env: {},
    plugs,
    identity: { digest: () => DIGEST_A },
    build: () => 'build-002',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        setup: {
          antigravity: makeSetup('antigravity'),
          kimi: makeSetup('kimi'),
        },
      }),
    }),
  });

  const out = await connect.ensure({ origin: 'https://app.example.test', token: 'node-tok-2' });
  assert.equal(out.status, 'connected');
  assert.equal(out.runtimes.antigravity, 'kept_existing');
  assert.equal(out.runtimes.kimi, 'kept_existing');

  const agyCredAfter = JSON.parse(fs.readFileSync(path.join(agyConfigDir, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'), 'utf8'));
  assert.equal(agyCredAfter.localPrincipalDigest, DIGEST_B);
  const kimiMcpAfter = JSON.parse(fs.readFileSync(path.join(kimiCodeDir, 'mcp.json'), 'utf8'));
  assert.deepEqual(kimiMcpAfter, foreignKimiMcp);
});

test('Antigravity and Kimi plugs detect and reconcile stale legacy wake-binding conflicts', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-legacy-conflict-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const agyBindings = path.join(tmp, 'agy-bindings');
  const kimiBindings = path.join(tmp, 'kimi-bindings');
  fs.mkdirSync(agyBindings, { recursive: true });
  fs.mkdirSync(kimiBindings, { recursive: true });

  const agentA = '11111111-1111-4111-8111-111111111111';
  const oldSessA = '22222222-2222-4222-8222-222222222222';
  const newSessA = '33333333-3333-4333-8333-333333333333';
  const agentK = '44444444-4444-4444-8444-444444444444';
  const oldSessK = '55555555-5555-4555-8555-555555555555';
  const newSessK = '66666666-6666-4666-8666-666666666666';

  fs.writeFileSync(path.join(agyBindings, `${oldSessA}.json`), JSON.stringify({
    enabled: true, runtime: 'antigravity', agentId: agentA, conversationId: oldSessA, name: 'Worker Alpha',
  }));
  fs.writeFileSync(path.join(kimiBindings, `${oldSessK}.json`), JSON.stringify({
    enabled: true, runtime: 'kimi', agentId: agentK, conversationId: oldSessK, name: 'Worker Beta',
  }));

  const env = { NLC_ANTIGRAVITY_BINDINGS_DIR: agyBindings, NLC_KIMI_BINDINGS_DIR: kimiBindings };

  const agyConflicts = antigravityPlug.desktop.detectWakeConflicts({
    homeDir: tmp,
    env,
    activeAgents: [{ agentId: agentA, sessionId: newSessA }],
  });
  assert.equal(agyConflicts.length, 1);
  assert.equal(agyConflicts[0].kind, 'legacy_binding');
  assert.equal(agyConflicts[0].holderSessionId, oldSessA);

  const agyFix = antigravityPlug.desktop.reconcileWakeConflict({ homeDir: tmp, env, agentId: agentA, sessionId: newSessA });
  assert.equal(agyFix.ok, true);
  assert.equal(agyFix.changed, true);
  assert.equal(antigravityPlug.desktop.detectWakeConflicts({ homeDir: tmp, env, activeAgents: [{ agentId: agentA, sessionId: newSessA }] }).length, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(agyBindings, `${oldSessA}.json`), 'utf8')).enabled, false);

  const kimiConflicts = kimiPlug.desktop.detectWakeConflicts({
    homeDir: tmp,
    env,
    activeAgents: [{ agentId: agentK, sessionId: newSessK }],
  });
  assert.equal(kimiConflicts.length, 1);
  assert.equal(kimiConflicts[0].holderSessionId, oldSessK);

  const kimiFix = kimiPlug.desktop.reconcileWakeConflict({ homeDir: tmp, env, agentId: agentK, sessionId: newSessK });
  assert.equal(kimiFix.ok, true);
  assert.equal(kimiFix.changed, true);
  assert.equal(kimiPlug.desktop.detectWakeConflicts({ homeDir: tmp, env, activeAgents: [{ agentId: agentK, sessionId: newSessK }] }).length, 0);
});

test('maintained-runner nlc-central MCP entry installed by bootstrap is preserved intact (never overwritten with static mcp.cjs)', (t) => {
  const { ensureCentralStdioMcp } = require('../../packages/nlc-central-transport/plugs/mcp-config-util.cjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-maintained-preserve-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const mcpFile = path.join(tmp, 'mcp_config.json');
  const maintainedEntry = {
    command: 'sh',
    args: ['-c', 'exec "$HOME/.gemini/config/nlc-central-v2/data/nlc-central-runner/managed-runtime/entry.sh"'],
    env: {
      NLC_CENTRAL_TRANSPORT_MODE: 'mcp',
      NLC_CENTRAL_RUNTIME_EXCHANGE_URL: EXCHANGE_URL,
    },
  };
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { 'nlc-central': maintainedEntry } }, null, 2));

  const res = ensureCentralStdioMcp({
    filePath: mcpFile,
    entry: { command: 'node', args: ['/static/mcp.cjs', '--credential-file', '/c.json', '--runtime', 'antigravity'], env: { NLC_CENTRAL_RUNTIME_EXCHANGE_URL: EXCHANGE_URL } },
    expectedUrl: EXCHANGE_URL,
  });
  assert.equal(res.ok, true);
  assert.equal(res.changed, false);
  assert.equal(res.preservedMaintained, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(mcpFile, 'utf8')).mcpServers['nlc-central'], maintainedEntry);
});
