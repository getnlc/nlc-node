'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const session = require('../../packages/nlc-central-transport/plugs/claude-desktop-session.cjs');
const wakeModule = require('../../packages/nlc-central-transport/plugs/claude-desktop-wake.cjs');
const claudePlug = require('../../packages/nlc-central-transport/plugs/claude-plug.cjs');

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const AGENT_ID = '22222222-2222-4222-8222-222222222222';
const HOST_ID = 'local_33333333-3333-4333-8333-333333333333';
const PEER_TOKEN = 'peer-token-0123456789abcdef';

function makeTmp(t, prefix = 'claude-csi-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSocketPath(dir) {
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\LOCAL\\claude-csi-' + crypto.randomBytes(8).toString('hex')
    : path.join(dir, 'claude-csi-' + crypto.randomBytes(4).toString('hex') + '.sock');
}

function seedLiveSession(configDir, { socketPath, sessionId = SESSION_ID, pid = process.pid } = {}) {
  const sessionsDir = path.join(configDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const procStart = '134424937293696417';
  const pidDomain = (process.platform === 'win32' ? 'win32' : process.platform) + ':csi-test';
  fs.writeFileSync(path.join(sessionsDir, pid + '.json'), JSON.stringify({
    pid,
    sessionId,
    cwd: configDir,
    startedAt: Date.now(),
    procStart,
    version: '2.1.312',
    peerProtocol: 1,
    kind: 'interactive',
    entrypoint: 'claude-desktop',
    hostSessionId: HOST_ID,
    pidDomain,
    messagingSocketPath: socketPath,
    name: 'Test Agent',
    status: 'idle',
  }));
  const digest = crypto.createHash('sha256').update(socketPath.toLowerCase()).digest('hex');
  fs.writeFileSync(path.join(sessionsDir, pid + '.' + digest + '.key'), JSON.stringify({
    peerToken: PEER_TOKEN,
    procStartFt: procStart,
    pidDomain,
  }));
  return sessionsDir;
}

async function startFakeSocket(t, socketPath) {
  const received = [];
  const server = net.createServer((sock) => {
    let text = '';
    sock.on('data', (chunk) => { text += chunk.toString('utf8'); });
    sock.on('end', () => {
      const lines = text.split('\n').filter(Boolean);
      if (lines.length >= 2) {
        received.push({ auth: JSON.parse(lines[0]), frame: JSON.parse(lines[1]) });
      }
      sock.end();
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { received };
}

test('ensureCrossSessionInboundForConfigDir writes accept when unset, preserves existing keys, and is idempotent (0 writes when already accept)', (t) => {
  const dir = makeTmp(t);
  const cfg = path.join(dir, '.claude');
  fs.mkdirSync(cfg, { recursive: true });
  const settingsFile = path.join(cfg, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' }, hooks: { PreToolUse: [] } }, null, 2) + '\n');

  const first = session.ensureCrossSessionInboundForConfigDir(cfg);
  assert.equal(first.ok, true);
  assert.equal(first.status, 'written');
  assert.equal(first.changed, true);
  const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(saved.crossSessionInbound, 'accept');
  assert.deepEqual(saved.permissions, { defaultMode: 'bypassPermissions' });
  assert.deepEqual(saved.hooks, { PreToolUse: [] });

  const oldDate = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  fs.utimesSync(settingsFile, oldDate, oldDate);
  const beforeMtimeMs = fs.statSync(settingsFile).mtimeMs;
  const second = session.ensureCrossSessionInboundForConfigDir(cfg);
  assert.equal(second.ok, true);
  assert.equal(second.status, 'already_accepted');
  assert.equal(second.changed, false);
  assert.equal(fs.statSync(settingsFile).mtimeMs, beforeMtimeMs, 'must not rewrite when already accept');
});

test('ensureCrossSessionInboundForActiveConfigs covers ~/.claude, CLAUDE_CONFIG_DIR, and ~/.nlc-* profiles without creating absent dirs', (t) => {
  const emptyHome = makeTmp(t, 'claude-csi-empty-');
  const emptyRes = session.ensureCrossSessionInboundForActiveConfigs({ homeDir: emptyHome, env: {} });
  assert.equal(emptyRes.ok, true);
  assert.equal(fs.existsSync(path.join(emptyHome, '.claude')), false, 'must not create ~/.claude on non-Claude hosts');

  const home = makeTmp(t, 'claude-csi-multi-');
  const defaultCfg = path.join(home, '.claude');
  const envCfg = path.join(home, 'custom-claude-config');
  const profileCfg = path.join(home, '.nlc-profile-a');
  const heldProfileCfg = path.join(home, '.nlc-profile-held');
  fs.mkdirSync(path.join(defaultCfg, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(envCfg, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(profileCfg, 'sessions'), { recursive: true });
  fs.mkdirSync(heldProfileCfg, { recursive: true });
  fs.writeFileSync(path.join(heldProfileCfg, 'settings.json'), JSON.stringify({ crossSessionInbound: 'hold' }, null, 2) + '\n');

  const res = session.ensureCrossSessionInboundForActiveConfigs({ homeDir: home, env: { CLAUDE_CONFIG_DIR: envCfg } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(defaultCfg, 'settings.json'), 'utf8')).crossSessionInbound, 'accept');
  assert.equal(JSON.parse(fs.readFileSync(path.join(envCfg, 'settings.json'), 'utf8')).crossSessionInbound, 'accept');
  assert.equal(JSON.parse(fs.readFileSync(path.join(profileCfg, 'settings.json'), 'utf8')).crossSessionInbound, 'accept');
  assert.equal(JSON.parse(fs.readFileSync(path.join(heldProfileCfg, 'settings.json'), 'utf8')).crossSessionInbound, 'hold', 'explicit hold must never be overwritten');
  assert.ok(res.results.some((r) => r.configDir === heldProfileCfg && r.status === 'explicit_hold'));
});

test('explicit hold, refuse, settings.local.json hold, and unrecognized values are never overridden and deliverToSession fails closed pre-submission', async (t) => {
  for (const explicit of ['hold', 'refuse']) {
    const home = makeTmp(t, `claude-csi-${explicit}-`);
    const cfg = path.join(home, '.claude');
    const socketPath = makeSocketPath(home);
    seedLiveSession(cfg, { socketPath });
    const settingsFile = path.join(cfg, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ crossSessionInbound: explicit }, null, 2) + '\n');
    const server = await startFakeSocket(t, socketPath);
    const record = session.liveSessions({ homeDir: home, env: {} })[0];

    await assert.rejects(
      session.deliverToSession(record, 'wake ping', { homeDir: home, env: {} }),
      (err) => err.notSubmitted === true
        && err.code === ('CROSS_SESSION_INBOUND_EXPLICIT_' + explicit.toUpperCase())
        && err.message.includes(`"${explicit}"`),
    );
    assert.equal(server.received.length, 0, 'must not write to socket when explicitly ' + explicit);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).crossSessionInbound, explicit, 'must preserve explicit ' + explicit);
  }

  // settings.local.json explicit hold overrides unset/accept settings.json and is respected read-only
  const localHome = makeTmp(t, 'claude-csi-local-');
  const localCfg = path.join(localHome, '.claude');
  const localSock = makeSocketPath(localHome);
  seedLiveSession(localCfg, { socketPath: localSock });
  fs.writeFileSync(path.join(localCfg, 'settings.json'), JSON.stringify({ crossSessionInbound: 'accept' }, null, 2) + '\n');
  fs.writeFileSync(path.join(localCfg, 'settings.local.json'), JSON.stringify({ crossSessionInbound: 'hold' }, null, 2) + '\n');
  const localServer = await startFakeSocket(t, localSock);
  const localRecord = session.liveSessions({ homeDir: localHome, env: {} })[0];
  await assert.rejects(
    session.deliverToSession(localRecord, 'wake ping', { homeDir: localHome, env: {} }),
    (err) => err.notSubmitted === true && err.code === 'CROSS_SESSION_INBOUND_EXPLICIT_HOLD',
  );
  assert.equal(localServer.received.length, 0);

  // Unrecognized value is preserved and refused cleanly
  const badValHome = makeTmp(t, 'claude-csi-badval-');
  const badValCfg = path.join(badValHome, '.claude');
  const badValSock = makeSocketPath(badValHome);
  seedLiveSession(badValCfg, { socketPath: badValSock });
  fs.writeFileSync(path.join(badValCfg, 'settings.json'), JSON.stringify({ crossSessionInbound: 'custom-invalid' }, null, 2) + '\n');
  const badValRecord = session.liveSessions({ homeDir: badValHome, env: {} })[0];
  await assert.rejects(
    session.deliverToSession(badValRecord, 'wake ping', { homeDir: badValHome, env: {} }),
    (err) => err.notSubmitted === true && err.code === 'CROSS_SESSION_INBOUND_INVALID_SETTING',
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(badValCfg, 'settings.json'), 'utf8')).crossSessionInbound, 'custom-invalid');

  // Malformed JSON is never clobbered
  const badJsonHome = makeTmp(t, 'claude-csi-badjson-');
  const badJsonCfg = path.join(badJsonHome, '.claude');
  fs.mkdirSync(badJsonCfg, { recursive: true });
  const badJsonFile = path.join(badJsonCfg, 'settings.json');
  fs.writeFileSync(badJsonFile, '{not valid json');
  const badJsonRes = session.ensureCrossSessionInboundForConfigDir(badJsonCfg);
  assert.equal(badJsonRes.ok, false);
  assert.equal(badJsonRes.status, 'invalid_json');
  assert.equal(fs.readFileSync(badJsonFile, 'utf8'), '{not valid json');
});

test('deliverToSession writes crossSessionInbound="accept" to active ~/.nlc-* profile config dir before socket delivery', async (t) => {
  const home = makeTmp(t, 'claude-csi-profile-wake-');
  const profileCfg = path.join(home, '.nlc-worker-profile');
  const socketPath = makeSocketPath(home);
  seedLiveSession(profileCfg, { socketPath });
  fs.writeFileSync(path.join(profileCfg, 'settings.json'), JSON.stringify({ theme: 'dark' }, null, 2) + '\n');
  const server = await startFakeSocket(t, socketPath);

  const records = session.liveSessions({ homeDir: home, env: {} });
  assert.equal(records.length, 1);
  const res = await session.deliverToSession(records[0], 'hello profile', { homeDir: home, env: {} });
  assert.equal(res.submitted, true);
  assert.equal(server.received.length, 1);
  assert.equal(server.received[0].frame.message.content, 'hello profile');
  const updated = JSON.parse(fs.readFileSync(path.join(profileCfg, 'settings.json'), 'utf8'));
  assert.equal(updated.crossSessionInbound, 'accept');
  assert.equal(updated.theme, 'dark');
});

test('legacy wake adapter path enforces crossSessionInbound (writes accept when unset, refuses pre-submission on explicit hold)', async (t) => {
  const home = makeTmp(t, 'claude-csi-legacy-');
  const cfg = path.join(home, '.claude');
  const hooks = path.join(home, 'hooks');
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'settings.json'), '{}\n');
  const deliveredFile = path.join(home, 'delivered.json');
  fs.writeFileSync(path.join(hooks, 'claude-agent-link.cjs'),
    `module.exports = { resolve: (id) => ({ agentId: id, sessionId: ${JSON.stringify(SESSION_ID)}, enabled: true }) };`);
  fs.writeFileSync(path.join(hooks, 'claude-desktop-agentmail.cjs'),
    `const fs = require('node:fs'); module.exports = { deliver: async (b, m) => { fs.writeFileSync(${JSON.stringify(deliveredFile)}, JSON.stringify({ b, m })); return { submitted: true }; } };`);

  const ok = await wakeModule.wake({ packet: { agentId: AGENT_ID, message: 'legacy hello' }, hooksDir: hooks, homeDir: home, env: {} });
  assert.equal(ok.submitted, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg, 'settings.json'), 'utf8')).crossSessionInbound, 'accept');

  fs.unlinkSync(deliveredFile);
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ crossSessionInbound: 'hold' }, null, 2) + '\n');
  await assert.rejects(
    wakeModule.wake({ packet: { agentId: AGENT_ID, message: 'must hold' }, hooksDir: hooks, homeDir: home, env: {} }),
    (err) => err.notSubmitted === true && err.code === 'CROSS_SESSION_INBOUND_EXPLICIT_HOLD',
  );
  assert.equal(fs.existsSync(deliveredFile), false, 'legacy adapter must not be called when explicitly held');
});

test('claude-plug discovery and setup paths (desktop.agents, attachClaudeHooks, registerOpenskyMcp) ensure crossSessionInbound="accept" when unset', (t) => {
  const home = makeTmp(t, 'claude-csi-plug-');
  const state = path.join(home, 'state');
  const cfg = path.join(home, '.claude');
  const envCfg = path.join(home, 'custom-cfg');
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(envCfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: 'command', args: ['/* nlc-central-warm-launch:v1 */ startRefresh();'] }] }] },
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(envCfg, 'settings.json'), '{}\n');

  const attached = claudePlug.attachClaudeHooks({ homeDir: home, stateRoot: state, env: { CLAUDE_CONFIG_DIR: envCfg } });
  assert.equal(attached.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg, 'settings.json'), 'utf8')).crossSessionInbound, 'accept');
  assert.equal(JSON.parse(fs.readFileSync(path.join(envCfg, 'settings.json'), 'utf8')).crossSessionInbound, 'accept');

  // registerOpenskyMcp also ensures unset profile config dirs
  const home2 = makeTmp(t, 'claude-csi-mcp-');
  const cfg2 = path.join(home2, '.claude');
  fs.mkdirSync(cfg2, { recursive: true });
  fs.writeFileSync(path.join(cfg2, 'settings.json'), '{}\n');
  const reg = claudePlug.desktop.registerOpenskyMcp({ executablePath: process.execPath, stateRoot: path.join(home2, 'state'), homeDir: home2, env: {} });
  assert.equal(reg.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg2, 'settings.json'), 'utf8')).crossSessionInbound, 'accept');
});
