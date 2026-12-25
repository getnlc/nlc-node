'use strict';
// 7-Scenario Cross-Runtime AgentMail Conformance Gate:
// 1. Unified 4-method driver contract across all shipped plugs + dynamic runtime plug
// 2. Single canonical session-bindings.json + legacy migration + SSE agent_session_lease_updated (zero polling)
// 3. Custom profile credential & hook directory discovery (~/.nlc-* + settings.json hook env under clean LaunchAgent env)
// 4. Explicit delivery-ack (with sessionId + runtime lease renewal) & sanitized delivery-nack + 404 fallback
// 5. Multi-surface precedence & re-continue live session switch + fail-closed ambiguity
// 6. Offline vs busy stall differentiation across runtimes (busy rearms without false NACK; offline reports no_live_session)
// 7. Official-wake-only /v1/doorbell/register guard + macOS com.nlc.node.plist KeepAlive & SIGTERM exit contract

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..', '..');
const PLUGS = path.join(ROOT, 'packages', 'nlc-central-transport', 'plugs');

const { validateDriver, REQUIRED_METHODS } = require(path.join(PLUGS, 'runtime-driver-contract.cjs'));
const sessionBindings = require(path.join(PLUGS, 'session-bindings.cjs'));
const profileDiscovery = require(path.join(PLUGS, 'profile-discovery.cjs'));
const claudePlug = require(path.join(PLUGS, 'claude-plug.cjs'));
const codexPlug = require(path.join(PLUGS, 'codex-plug.cjs'));
const kimiPlug = require(path.join(PLUGS, 'kimi-plug.cjs'));
const claudeSession = require(path.join(PLUGS, 'claude-desktop-session.cjs'));
const codexSession = require(path.join(PLUGS, 'codex-desktop-session.cjs'));

const { listPlugs, loadPlug } = require(path.join(ROOT, 'lib', 'nlc-node', 'plug-registry.cjs'));
const { createDoorbell } = require(path.join(ROOT, 'lib', 'nlc-node', 'doorbell.cjs'));
const { createDesktopAgentSync } = require(path.join(ROOT, 'lib', 'nlc-node', 'desktop-agents.cjs'));
const { createCentralConnector } = require(path.join(ROOT, 'lib', 'nlc-node', 'central.cjs'));
const { createNodeMail } = require(path.join(ROOT, 'lib', 'nlc-node', 'mail.cjs'));
const { findMailCredential } = require(path.join(ROOT, 'lib', 'nlc-node', 'mail-credential.cjs'));
const { signalExitCode } = require(path.join(ROOT, 'lib', 'nlc-node', 'runtime.cjs'));
const { markUserStopped, requestStop } = require(path.join(ROOT, 'lib', 'nlc-node', 'local-state.cjs'));
const { createProvider } = require(path.join(ROOT, 'lib', 'carrier-receiver-provider.cjs'));
const { createNodeInstallation } = require(path.join(ROOT, 'lib', 'carrier-receiver-node.cjs'));
const { markerFor } = require(path.join(ROOT, 'lib', 'agent-mail-memo-delivery.cjs'));

const AGENT_A = '11111111-1111-4111-8111-111111111111';
const AGENT_B = '22222222-2222-4222-8222-222222222222';
const SESSION_1 = '33333333-3333-4333-8333-333333333333';
const SESSION_2 = '44444444-4444-4444-8444-444444444444';
const SESSION_3 = '55555555-5555-4555-8555-555555555555';
const HOST_ID = 'local_7bde83f3-9420-4bde-9adf-8c8b12c10ae7';
const PEER_TOKEN = 'peer-token-0123456789abcdef';
const hex = (n) => n.toString(16).padStart(64, '0');

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRow(n, recipientId = AGENT_A) {
  return {
    version: 1,
    eventId: 'ev-' + n,
    cursor: 'cur-' + n,
    recipientId,
    filename: 'decision-' + hex(n) + '.json',
    digest: hex(n + 9000),
    mode: 'agentmail',
    expiresAt: null,
  };
}

function writeClaudeLiveSession(configDir, { pid = process.pid, sessionId = SESSION_1, cwd = configDir, name = 'Worker' } = {}) {
  const sessions = path.join(configDir, 'sessions');
  const projects = path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(projects, { recursive: true });
  const socketPath = process.platform === 'win32'
    ? '\\\\.\\pipe\\LOCAL\\cc-conf-' + crypto.randomBytes(8).toString('hex')
    : path.join(configDir, 'cc-conf-' + crypto.randomBytes(4).toString('hex') + '.sock');
  const procStart = '134419391583791121';
  const pidDomain = process.platform + ':conformance';
  fs.writeFileSync(path.join(sessions, pid + '.json'), JSON.stringify({
    pid,
    sessionId,
    cwd,
    startedAt: Date.now(),
    procStart,
    version: '2.1.355',
    peerProtocol: 1,
    kind: 'interactive',
    entrypoint: 'claude-desktop',
    hostSessionId: HOST_ID,
    pidDomain,
    messagingSocketPath: socketPath,
    name,
    status: 'idle',
  }));
  const digest = crypto.createHash('sha256').update(socketPath.toLowerCase()).digest('hex');
  fs.writeFileSync(path.join(sessions, pid + '.' + digest + '.key'), JSON.stringify({
    peerToken: PEER_TOKEN,
    procStartFt: procStart,
    pidDomain,
  }));
  const transcriptPath = path.join(projects, sessionId + '.jsonl');
  fs.writeFileSync(transcriptPath, '');
  return { socketPath, transcriptPath };
}

test('Scenario 1: all shipped plugs and a dynamic custom plug conform to the unified 4-method driver contract (discover, inspect, wake, verifyReceipt)', async (t) => {
  const shipped = listPlugs({ plugsDirs: [PLUGS] });
  const names = shipped.map((p) => p.name).sort();
  assert.deepEqual(names, ['antigravity', 'claude', 'codex', 'kimi']);

  for (const plug of shipped) {
    const mod = loadPlug(plug.file);
    assert.ok(mod && mod.desktop && mod.desktop.driver, `${plug.name} must export desktop.driver`);
    const result = validateDriver(mod.desktop.driver);
    assert.equal(result.ok, true, `${plug.name} driver contract errors: ${result.errors.join(', ')}`);
    assert.equal(result.runtime, plug.name);
    assert.deepEqual(result.methods, [...REQUIRED_METHODS]);
  }

  // Dynamic runtime plug implementing ONLY desktop.driver (no legacy desktop.agents / inspectSessions / receivedInput).
  const dir = tmpDir(t, 'nlc-conf-dyn-');
  const dynPlugsDir = path.join(dir, 'plugs');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(dynPlugsDir, { recursive: true });
  const transcript = path.join(dir, SESSION_1 + '.jsonl');
  const wakeScript = path.join(dir, 'dyn-wake.cjs');
  fs.writeFileSync(wakeScript, 'process.exit(0);\n');
  fs.writeFileSync(transcript, '');
  fs.writeFileSync(path.join(dynPlugsDir, 'sample-plug.cjs'), `
'use strict';
const { createRuntimeDriver } = require(${JSON.stringify(path.join(PLUGS, 'runtime-driver-contract.cjs'))});
const driver = createRuntimeDriver({
  runtime: 'sample',
  discover() {
    return [{
      agentId: ${JSON.stringify(AGENT_A)},
      sessionId: ${JSON.stringify(SESSION_1)},
      runtime: 'sample',
      command: ${JSON.stringify(process.execPath)},
      args: [${JSON.stringify(wakeScript)}],
      receiptFile: ${JSON.stringify(transcript)},
      displayName: 'Sample Agent',
    }];
  },
  async inspect() {
    return { alive: true, busy: false, idle: true, status: 'idle' };
  },
  async wake() {
    return { ok: true, submitted: true };
  },
  verifyReceipt({ row, marker }) {
    if (row && row.kind === 'sample_user' && typeof row.body === 'string' && row.body.includes(marker)) {
      return { verified: true, at: row.timestamp || new Date().toISOString() };
    }
    return null;
  },
});
module.exports = { desktop: Object.freeze({ driver }) };
`);

  const rawDoorbell = createDoorbell({ stateRoot });
  const sync = createDesktopAgentSync({ doorbell: rawDoorbell, homeDir: dir, env: {}, plugsDirs: [dynPlugsDir], stateRoot, requireDiscovery: true });
  sync.sync();
  const wrapped = sync.wrap(rawDoorbell);
  const listed = wrapped.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].agentId, AGENT_A);
  assert.equal(listed[0].plug, 'sample');
  const inspected = await sync.inspectSessionState({ agentId: AGENT_A, sessionId: SESSION_1, plug: 'sample', receiptFile: transcript });
  assert.deepEqual(inspected, { alive: true, busy: false, idle: true });

  // Verify mail.cjs signs receipt via dynamic driver.verifyReceipt!
  let opts;
  const mail = createNodeMail({
    stateRoot,
    credential: {},
    doorbell: wrapped,
    portBus: { subscribe: () => () => {} },
    agentSync: sync,
    plugsDirs: [dynPlugsDir],
    install: (o) => { opts = o; return { installation: { receiver: { recover: async () => {}, drain: async () => {} } }, async stop() {} }; },
  });
  try {
    const row = makeRow(1, AGENT_A);
    const marker = markerFor(AGENT_A, row.filename, row.digest);
    const ts = '2026-12-25T18:00:00.000Z';
    fs.writeFileSync(transcript, JSON.stringify({ kind: 'sample_user', body: 'hello ' + marker, timestamp: ts }) + '\n');
    const proof = await opts.observe({ row, marker });
    assert.ok(proof, 'dynamic driver.verifyReceipt must sign native receipt');
    assert.equal(proof.receivedAt, ts);
  } finally {
    await mail.stop();
  }

  // Regression: driver.verifyReceipt() on Claude, Codex, and Kimi uses bounded tail reading (no full-file readFileSync OOM)
  // and cleanly discards any split leading line across the tail boundary.
  const oldMarker = 'NLC-OLD-HEAD-MARKER-001';
  const tailMarker = 'NLC-TAIL-MARKER-002';
  const filler = 'x'.repeat(2048);
  const tailTs = '2026-12-25T18:12:00.000Z';

  const claudeBig = path.join(dir, 'claude-big.jsonl');
  const claudeLines = [
    JSON.stringify({ type: 'user', sessionId: SESSION_1, message: { role: 'user', content: oldMarker }, timestamp: '2026-12-25T17:00:00.000Z' }),
    ...Array.from({ length: 10 }, (_, i) => JSON.stringify({ type: 'assistant', pad: filler, seq: i })),
    JSON.stringify({ type: 'user', sessionId: SESSION_1, message: { role: 'user', content: tailMarker }, timestamp: tailTs }),
  ];
  fs.writeFileSync(claudeBig, claudeLines.join('\n') + '\n');
  assert.equal(claudePlug.desktop.driver.verifyReceipt({ file: claudeBig, marker: oldMarker, sessionId: SESSION_1, maxBytes: 4096 }), null, 'head marker outside bounded tail must not trigger full-file read');
  const claudeVerified = claudePlug.desktop.driver.verifyReceipt({ file: claudeBig, marker: tailMarker, sessionId: SESSION_1, maxBytes: 4096 });
  assert.equal(claudeVerified?.verified, true);
  assert.equal(claudeVerified?.at, tailTs);

  const codexBig = path.join(dir, 'codex-big.jsonl');
  const codexLines = [
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: oldMarker }, timestamp: '2026-12-25T17:00:00.000Z' }),
    ...Array.from({ length: 10 }, (_, i) => JSON.stringify({ type: 'event_msg', pad: filler, seq: i })),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: tailMarker }, timestamp: tailTs }),
  ];
  fs.writeFileSync(codexBig, codexLines.join('\n') + '\n');
  assert.equal(codexPlug.desktop.driver.verifyReceipt({ file: codexBig, marker: oldMarker, maxBytes: 4096 }), null);
  assert.equal(codexPlug.desktop.driver.verifyReceipt({ file: codexBig, marker: tailMarker, maxBytes: 4096 })?.at, tailTs);

  const kimiBig = path.join(dir, 'kimi-big.jsonl');
  const kimiLines = [
    JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: oldMarker }], timestamp: '2026-12-25T17:00:00.000Z' }),
    ...Array.from({ length: 10 }, (_, i) => JSON.stringify({ type: 'turn.delta', pad: filler, seq: i })),
    JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: tailMarker }], timestamp: tailTs }),
  ];
  fs.writeFileSync(kimiBig, kimiLines.join('\n') + '\n');
  assert.equal(kimiPlug.desktop.driver.verifyReceipt({ file: kimiBig, marker: oldMarker, maxBytes: 4096 }), null);
  assert.equal(kimiPlug.desktop.driver.verifyReceipt({ file: kimiBig, marker: tailMarker, maxBytes: 4096 })?.at, tailTs);
});

test('Scenario 2: single canonical session-bindings.json migrates legacy caches and applies SSE agent_session_lease_updated with epoch monotonicity and zero polling', async (t) => {
  const dir = tmpDir(t, 'nlc-conf-bindings-');
  const stateRoot = path.join(dir, 'state');
  const claudeDir = path.join(dir, '.claude');
  writeClaudeLiveSession(claudeDir, { pid: process.pid, sessionId: SESSION_1 });

  // Seed legacy per-runtime files BEFORE session-bindings.json exists (recent timestamps within 24h).
  const nowSeed = Date.now();
  const doorbellDir = path.join(stateRoot, 'doorbell');
  fs.mkdirSync(doorbellDir, { recursive: true });
  fs.writeFileSync(path.join(doorbellDir, 'claude-session-agents.json'), JSON.stringify({
    [SESSION_1]: { agentId: AGENT_A, at: nowSeed },
  }));
  fs.writeFileSync(path.join(doorbellDir, 'codex-session-agents.json'), JSON.stringify({
    [SESSION_2]: { agentId: AGENT_B, at: nowSeed },
  }));

  // Backward-compatible read sees both legacy caches seamlessly.
  assert.equal(claudeSession.readAnswers(stateRoot)[SESSION_1]?.agentId, AGENT_A);
  assert.equal(codexSession.readAnswers(stateRoot)[SESSION_2]?.agentId, AGENT_B);

  // Trigger SSE agent_session_lease_updated through createProvider + createNodeMail (0 /runtime/mcp calls).
  const env = { NLC_WAKE_NODE: process.execPath };
  const rawDoorbell = createDoorbell({ stateRoot });
  const agentSync = createDesktopAgentSync({ doorbell: rawDoorbell, homeDir: dir, env, plugsDirs: [PLUGS], stateRoot, windowMs: 0 });
  const doorbell = agentSync.wrap(rawDoorbell);
  const requestedUrls = [];
  let streamFinished = false;

  const mail = createNodeMail({
    stateRoot,
    credential: {
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: 'tok-test',
      localPrincipalDigest: 'a'.repeat(64),
    },
    doorbell,
    portBus: { subscribe: () => () => {} },
    agentSync,
    plugsDirs: [PLUGS],
    refreshDebounceMs: 10,
    install: (opts) => {
      const provider = createProvider({
        credential: opts.credential,
        admit: () => true,
        receiver: 'node',
        onStreamEvent: opts.onStreamEvent,
        onSessionBindings: opts.onSessionBindings,
        onRoster: opts.onRoster,
        unboundSessionIds: opts.unboundSessionIds,
        fetchImpl: async (url) => {
          const u = String(url);
          requestedUrls.push(u);
          if (u.endsWith('/runtime/agentmail/stream')) {
            const enc = new TextEncoder();
            const frames = [
              // Lease epoch 2 acquires SESSION_1 for AGENT_A on claude
              'event: agent_session_lease_updated\ndata: ' + JSON.stringify({
                agentId: AGENT_A,
                sessionId: SESSION_1,
                runtime: 'claude',
                leaseEpoch: 2,
                expiresAt: Date.now() + 60_000,
                action: 'acquire',
                released: false,
                at: '2026-12-25T18:01:00.000Z',
              }) + '\n\n',
              // Stale epoch 1 trying to hijack AGENT_A to SESSION_3 MUST be ignored!
              'event: agent_session_lease_updated\ndata: ' + JSON.stringify({
                agentId: AGENT_A,
                sessionId: SESSION_3,
                runtime: 'claude',
                leaseEpoch: 1,
                expiresAt: Date.now() + 60_000,
                action: 'acquire',
                released: false,
                at: '2026-12-25T18:00:00.000Z',
              }) + '\n\n',
              'event: mail\nid: cur-1\ndata: {"cursor":"cur-1","events":[]}\n\n',
            ];
            return {
              ok: true,
              status: 200,
              body: {
                async *[Symbol.asyncIterator]() {
                  for (const f of frames) yield enc.encode(f);
                  streamFinished = true;
                },
              },
            };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
        },
      });
      return {
        provider,
        installation: { receiver: { recover: async () => {}, drain: async () => {}, refresh: () => {} } },
        async start() {
          for await (const _p of provider.stream({ cursor: null, signal: new AbortController().signal })) { /* consume */ }
        },
        async stop() {},
      };
    },
  });

  try {
    await mail.start();
    assert.equal(streamFinished, true);
    assert.equal(requestedUrls.some((u) => u.includes('/runtime/mcp')), false, 'zero /runtime/mcp polling');

    // Canonical session-bindings.json exists, holds epoch 2 for SESSION_1, rejected stale epoch 1, and preserved Codex AGENT_B!
    const canonicalPath = sessionBindings.bindingsFile(stateRoot);
    assert.equal(fs.existsSync(canonicalPath), true, 'canonical session-bindings.json must be written');
    const canonical = JSON.parse(fs.readFileSync(canonicalPath, 'utf8'));
    assert.equal(canonical.version, 2);
    assert.equal(canonical.sessions[SESSION_1]?.agentId, AGENT_A);
    assert.equal(canonical.sessions[SESSION_1]?.leaseEpoch, 2);
    assert.equal(canonical.sessions[SESSION_3], undefined, 'stale leaseEpoch=1 must be rejected');
    assert.equal(canonical.sessions[SESSION_2]?.agentId, AGENT_B, 'legacy codex binding must be preserved in canonical store');

    // Cross-runtime lease handoff: epoch 3 moves AGENT_A to codex -> claude evicts SESSION_1!
    const handoff = claudeSession.applyBindingUpdates(stateRoot, {
      agentId: AGENT_A,
      sessionId: SESSION_2,
      runtime: 'codex',
      leaseEpoch: 3,
      action: 'acquire',
      released: false,
      at: '2026-12-25T18:02:00.000Z',
    }, { homeDir: dir, env });
    assert.equal(handoff.changed, true);
    assert.equal(claudeSession.readAnswers(stateRoot)[SESSION_1], undefined, 'old runtime must evict binding after cross-runtime lease handoff');

    // Regression: writeCanonicalDoc retries transient Windows EPERM/EBUSY lock errors and cleans up .tmp on permanent failure.
    let renameCalls = 0;
    const transientFs = {
      mkdirSync: (...a) => fs.mkdirSync(...a),
      writeFileSync: (...a) => fs.writeFileSync(...a),
      unlinkSync: (...a) => fs.unlinkSync(...a),
      renameSync(from, to) {
        renameCalls++;
        if (renameCalls < 3) {
          throw Object.assign(new Error('transient lock'), { code: renameCalls === 1 ? 'EPERM' : 'EBUSY' });
        }
        return fs.renameSync(from, to);
      },
    };
    sessionBindings.writeCanonicalDoc(stateRoot, { sessions: { [SESSION_2]: { agentId: AGENT_B, runtime: 'codex', leaseEpoch: 4, at: Date.now() } } }, { fsImpl: transientFs });
    assert.equal(renameCalls, 3, 'writeCanonicalDoc must retry transient EPERM/EBUSY rename errors');
    assert.equal(fs.readdirSync(doorbellDir).some((n) => n.endsWith('.tmp')), false, 'zero leftover .tmp files after retry success');

    const failingFs = {
      mkdirSync: (...a) => fs.mkdirSync(...a),
      writeFileSync: (...a) => fs.writeFileSync(...a),
      unlinkSync: (...a) => fs.unlinkSync(...a),
      renameSync() { throw Object.assign(new Error('persistent lock'), { code: 'EPERM' }); },
    };
    assert.throws(
      () => sessionBindings.writeCanonicalDoc(stateRoot, { sessions: {} }, { fsImpl: failingFs, maxRenameAttempts: 2 }),
      (err) => err && err.code === 'EPERM',
    );
    assert.equal(fs.readdirSync(doorbellDir).some((n) => n.endsWith('.tmp')), false, 'zero leftover .tmp files after permanent rename failure');
  } finally {
    await mail.stop();
  }
});

test('Scenario 3: custom profile credential & hook directory discovery (~/.nlc-* and settings.json hook env) works under clean LaunchAgent env', async (t) => {
  const dir = tmpDir(t, 'nlc-conf-profiles-');
  const stateRoot = path.join(dir, 'state');

  // Custom ~/.nlc-workspace profile with credentials + agent-records.json + live session (no CLAUDE_CONFIG_DIR in env!).
  const customProfile = path.join(dir, '.nlc-workspace');
  const customCredDir = path.join(customProfile, 'nlc-central-v2', 'credentials');
  fs.mkdirSync(customCredDir, { recursive: true });
  const digest = 'b'.repeat(64);
  fs.writeFileSync(path.join(customCredDir, 'nlc-central-installation.json'), JSON.stringify({
    runtimeExchangeUrl: 'https://central.fixture/runtime/event',
    runtimeInstallationToken: 'tok-custom-profile',
    localPrincipalDigest: digest,
  }));
  fs.writeFileSync(path.join(customCredDir, 'agent-records.json'), JSON.stringify({
    agents: {
      [AGENT_A]: {
        id: AGENT_A,
        name: 'Custom Profile Agent',
        runtime: 'claude-code-nlc-link',
        linkedSessionId: SESSION_1,
        updatedAt: '2026-12-25T18:05:00.000Z',
      },
    },
  }));
  writeClaudeLiveSession(customProfile, { pid: process.pid, sessionId: SESSION_1, cwd: customProfile, name: 'Custom Profile Agent' });

  // Secondary profile referenced ONLY through ~/.claude/settings.json hook env (NLC_CENTRAL_CREDENTIAL_DIR).
  const hookProfileCredDir = path.join(dir, 'alt-profile', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(hookProfileCredDir, { recursive: true });
  fs.writeFileSync(path.join(hookProfileCredDir, 'agent-records.json'), JSON.stringify({
    agents: {
      [AGENT_B]: {
        id: AGENT_B,
        name: 'Hook Env Agent',
        runtime: 'claude',
        linkedSessionId: SESSION_2,
        updatedAt: '2026-12-25T18:06:00.000Z',
      },
    },
  }));
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
    env: { NLC_CENTRAL_CREDENTIAL_DIR: hookProfileCredDir },
    hooks: {},
  }));

  // Clean LaunchAgent environment (no CLAUDE_CONFIG_DIR, no CODEX_HOME, no NLC_CENTRAL_CREDENTIAL_DIR).
  const cleanEnv = {};
  const cred = findMailCredential({ homeDir: dir, plugsDirs: [PLUGS], env: cleanEnv });
  assert.ok(cred, 'findMailCredential must discover credential under ~/.nlc-* with clean env');
  assert.equal(cred.installationToken, 'tok-custom-profile');
  assert.equal(cred.localPrincipalDigest, digest);

  const recordFiles = profileDiscovery.discoverAgentRecordFiles({ homeDir: dir, env: cleanEnv });
  assert.ok(recordFiles.includes(path.join(customCredDir, 'agent-records.json')), 'must include ~/.nlc-* agent-records.json');
  assert.ok(recordFiles.includes(path.join(hookProfileCredDir, 'agent-records.json')), 'must include settings.json hook env agent-records.json');

  const discovered = claudeSession.sessionAgents({ homeDir: dir, env: cleanEnv, stateRoot });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].agentId, AGENT_A);
  assert.equal(discovered[0].sessionId, SESSION_1);
  assert.ok(discovered[0].receiptFile && discovered[0].receiptFile.endsWith(SESSION_1 + '.jsonl'));

  // Regression: claudePlug.desktop.driver.inspect() must also discover live sessions under ~/.nlc-* in clean LaunchAgent env.
  const inspected = await claudePlug.desktop.driver.inspect({ homeDir: dir, env: cleanEnv, stateRoot, agentId: AGENT_A, sessionId: SESSION_1 });
  assert.ok(inspected, 'claude driver.inspect() must detect custom-profile session under clean env');
  assert.equal(inspected.alive, true);
});

test('Scenario 4: explicit delivery-ack (carrying sessionId + runtime) and sanitized delivery-nack with clean HTTP 404 fallback', async (t) => {
  const dir = tmpDir(t, 'nlc-conf-acknack-');
  const calls = [];
  let mode = 'phase1';

  const makeFetch = () => async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    const body = init && init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ pathname, body });
    if (mode === 'legacy' && (pathname.endsWith('/delivery-ack') || pathname.endsWith('/delivery-nack'))) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: 'Not found' }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, acked: true }) };
  };

  // 4A. Phase 1 Central: carrier-receiver-node sends /delivery-ack with sessionId & runtime!
  const row1 = makeRow(41, AGENT_A);
  const marker1 = markerFor(AGENT_A, row1.filename, row1.digest);
  const providerP1 = createProvider({
    credential: {
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: 'tok-p1',
      localPrincipalDigest: 'c'.repeat(64),
    },
    admit: () => true,
    receiver: 'node',
    fetchImpl: makeFetch(),
  });
  const node = createNodeInstallation({
    root: path.join(dir, 'node-p1'),
    credential: {},
    provider: {
      ...providerP1,
      stream: async function* () { await new Promise(() => {}); },
      catchUp: async () => ({ events: [], cursor: 'cur-41', hasMore: false }),
      content: async (r) => ({ recipientId: r.recipientId, filename: r.filename, digest: r.digest, marker: marker1, prompt: 'ping' }),
    },
    directory: () => [{ agentId: AGENT_A, sessionId: SESSION_1, runtime: 'claude', mailCapabilities: ['agentmail'] }],
    submit: async () => ({ sessionId: SESSION_1, nativeSessionId: SESSION_1 }),
    observe: async () => ({ agentId: AGENT_A, filename: row1.filename, digest: row1.digest, marker: marker1, receivedAt: '2026-12-25T18:10:00.000Z', nativeSessionId: SESSION_1 }),
    resolveNaturalIdentity: async () => null,
  });
  try {
    const key = JSON.stringify([row1.recipientId, row1.filename, row1.digest]);
    node.installation.state.save({
      ...node.installation.state.load(),
      owner: 'push',
      generation: 1,
      rows: { [key]: { row: row1, status: 'staged', attemptedAt: null } },
    });
    await node.native.dispatch(row1, { owner: 'push', generation: 1, signal: new AbortController().signal });
    const ackCall = calls.find((c) => c.pathname === '/runtime/agentmail/delivery-ack');
    assert.ok(ackCall, 'Phase 1 Central must receive POST /runtime/agentmail/delivery-ack');
    assert.equal(ackCall.body.sessionId, SESSION_1);
    assert.equal(ackCall.body.runtime, 'claude');
    assert.equal(ackCall.body.source, 'native-history');
  } finally {
    await node.stop();
  }

  // 4B. Phase 1 Central: deliveryNack sanitizes secrets & user paths!
  await providerP1.deliveryNack({
    recipientId: AGENT_A,
    filename: row1.filename,
    digest: row1.digest,
    reason: 'no_live_session',
    runtime: 'claude',
    wakeMethod: 'doorbell-ring',
    detail: 'Failed Bearer secretTok123 sk-abcdefghijklmnop /Users/someone/private/key.json',
  });
  const nackCall = calls.find((c) => c.pathname === '/runtime/agentmail/delivery-nack');
  assert.ok(nackCall, 'Phase 1 Central must receive POST /runtime/agentmail/delivery-nack');
  assert.equal(nackCall.body.reason, 'no_live_session');
  assert.equal(nackCall.body.detail.includes('secretTok123'), false, 'Bearer secret must be redacted');
  assert.equal(nackCall.body.detail.includes('sk-abcdefghijklmnop'), false, 'API key must be redacted');
  assert.equal(nackCall.body.detail.includes('/Users/someone'), false, 'user path prefix must be redacted');
  assert.equal(nackCall.body.detail.includes('private/key.json'), false, 'trailing user path segments must be redacted');

  // 4C. Pre-Phase-1 Central (HTTP 404): deliveryAck -> /delivery-receipt and deliveryNack -> /blocked!
  calls.length = 0;
  mode = 'legacy';
  const providerLegacy = createProvider({
    credential: {
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: 'tok-legacy',
      localPrincipalDigest: 'd'.repeat(64),
    },
    admit: () => true,
    receiver: 'node',
    fetchImpl: makeFetch(),
  });
  await providerLegacy.deliveryAck({ ...row1, agentId: AGENT_A, marker: marker1, receivedAt: '2026-12-25T18:10:00.000Z', sessionId: SESSION_1, runtime: 'claude', state: 'received' });
  assert.ok(calls.some((c) => c.pathname === '/runtime/agentmail/delivery-receipt'), '404 on /delivery-ack must fall back to /delivery-receipt');

  await providerLegacy.deliveryNack({ recipientId: AGENT_A, filename: row1.filename, digest: row1.digest, reason: 'no_live_session', detail: 'session closed' });
  assert.ok(calls.some((c) => c.pathname === '/runtime/agentmail/blocked'), '404 on /delivery-nack must fall back to /blocked');
});

test('Scenario 5: re-continue live session switch supersedes prior session cleanly while simultaneous live ambiguity fails closed', async (t) => {
  const dir = tmpDir(t, 'nlc-conf-switch-');
  const stateRoot = path.join(dir, 'state');
  const claudeDir = path.join(dir, '.claude');
  writeClaudeLiveSession(claudeDir, { pid: process.pid, sessionId: SESSION_1 });
  writeClaudeLiveSession(claudeDir, { pid: process.ppid, sessionId: SESSION_2 });

  // Bind AGENT_A to SESSION_1 -> single live session discovered.
  claudeSession.applyBindingUpdates(stateRoot, { agentId: AGENT_A, sessionId: SESSION_1, runtime: 'claude', leaseEpoch: 1, at: '2026-12-25T18:00:00.000Z' }, { homeDir: dir, env: {} });
  let listed = claudeSession.sessionAgents({ homeDir: dir, env: {}, stateRoot });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionId, SESSION_1);

  // Re-continue AGENT_A on SESSION_2 (epoch 2) -> SESSION_1 evicted, SESSION_2 wins cleanly without ambiguity.
  claudeSession.applyBindingUpdates(stateRoot, { agentId: AGENT_A, sessionId: SESSION_2, runtime: 'claude', leaseEpoch: 2, at: '2026-12-25T18:05:00.000Z' }, { homeDir: dir, env: {} });
  listed = claudeSession.sessionAgents({ homeDir: dir, env: {}, stateRoot });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionId, SESSION_2);

  // Two live sessions simultaneously mapped to the same agentId without a unique winner -> fails closed (ambiguous).
  claudeSession.writeAnswers(stateRoot, {
    [SESSION_1]: { agentId: AGENT_A, at: Date.now() },
    [SESSION_2]: { agentId: AGENT_A, at: Date.now() },
  });
  const amb = await claudeSession.resolveLiveSession(AGENT_A, { homeDir: dir, env: {}, stateRoot });
  assert.equal(amb.ambiguous, true, 'simultaneous conflicting live sessions must fail closed');
  assert.equal(amb.record, null);

  // Regression: codexSession.refreshAnswers preserves stored leaseEpoch & expiresAt on local agent-records metadata refresh.
  const codexHome = path.join(dir, '.codex');
  const codexRollout = path.join(codexHome, 'rollout-' + SESSION_3 + '.jsonl');
  fs.mkdirSync(path.join(codexHome, 'nlc-central-v2', 'credentials'), { recursive: true });
  fs.writeFileSync(codexRollout, JSON.stringify({ type: 'session_meta', payload: { id: SESSION_3 } }) + '\n');
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, source TEXT, archived INTEGER, updated_at INTEGER, name TEXT)');
  db.prepare("INSERT INTO threads (id, rollout_path, source, archived, updated_at, name) VALUES (?, ?, 'vscode', 0, ?, 'Lease Thread')").run(SESSION_3, codexRollout, Math.floor(Date.now() / 1000));
  db.close();
  codexSession._resetStateDbCache();
  const leaseExpires = Date.now() + 300_000;
  codexSession.writeAnswers(stateRoot, { [SESSION_3]: { agentId: AGENT_B, runtime: 'codex', agentName: 'Old Name', leaseEpoch: 7, expiresAt: leaseExpires, boundAtMs: 1_000_000, at: Date.now() } });
  fs.writeFileSync(path.join(codexHome, 'nlc-central-v2', 'credentials', 'agent-records.json'), JSON.stringify({
    agents: { [AGENT_B]: { id: AGENT_B, name: 'Updated Name', runtime: 'codex', linkedSessionId: SESSION_3, updatedAt: new Date(2_000_000).toISOString() } },
  }));
  const refreshed = codexSession.refreshAnswers({ homeDir: dir, env: { CODEX_HOME: codexHome }, stateRoot });
  assert.equal(refreshed, true);
  const afterCodex = codexSession.readAnswers(stateRoot)[SESSION_3];
  assert.equal(afterCodex.agentName, 'Updated Name');
  assert.equal(afterCodex.leaseEpoch, 7, 'codex refreshAnswers must preserve leaseEpoch');
  assert.equal(afterCodex.expiresAt, leaseExpires, 'codex refreshAnswers must preserve expiresAt');
});

test('Scenario 6: offline vs busy stall differentiation rearms busy sessions without false NACK and reports offline sessions as no_live_session', async (t) => {
  const dir = tmpDir(t, 'nlc-conf-busy-offline-');
  const nacks = [];
  const blockeds = [];
  let inspectedState = { alive: true, busy: true, idle: false };
  let nowMs = 1_000_000;
  let opts;

  const doorbell = {
    list: () => [{ agentId: AGENT_A, plug: 'claude', sessionId: SESSION_1, registeredAt: '2026-12-01T00:00:00.000Z' }],
    listCached: () => [{ agentId: AGENT_A, plug: 'claude', sessionId: SESSION_1, registeredAt: '2026-12-01T00:00:00.000Z' }],
    ring: async () => ({ ok: true }),
  };

  const mail = createNodeMail({
    stateRoot: dir,
    credential: {},
    doorbell,
    portBus: { subscribe: () => () => {} },
    blockedStallMs: 50,
    now: () => nowMs,
    inspectSessionState: async () => inspectedState,
    install: (o) => {
      opts = o;
      return {
        provider: {
          blocked: async (payload) => { blockeds.push(payload); return { ok: true }; },
          deliveryNack: async (payload) => { nacks.push(payload); return { ok: true }; },
        },
        installation: { receiver: { recover: async () => {}, drain: async () => {} } },
        async stop() {},
      };
    },
  });

  try {
    const row = makeRow(61, AGENT_A);
    const marker = markerFor(AGENT_A, row.filename, row.digest);
    await opts.submit({ row, content: { marker, prompt: 'check status' }, binding: { agentId: AGENT_A } });

    // Advance past stall threshold while session is BUSY -> MUST NOT send false NACK or blocked!
    nowMs += 100;
    const obsBusy = await opts.observe({ row, marker });
    assert.equal(obsBusy, null);
    assert.equal(nacks.length, 0, 'busy session must not emit false delivery-nack');
    assert.equal(blockeds.length, 0, 'busy session must not emit false blocked');

    // Now session goes OFFLINE -> advancing past stall threshold MUST emit no_live_session NACK & blocked!
    inspectedState = { alive: false, busy: false, idle: false };
    nowMs += 100;
    await opts.observe({ row, marker });
    assert.equal(nacks.length, 1, 'offline session must emit delivery-nack');
    assert.equal(nacks[0].reason, 'no_live_session');
    assert.equal(blockeds.length, 1);
    assert.equal(blockeds[0].reason, 'no_live_session');
  } finally {
    await mail.stop();
  }
});

test('Scenario 7: official-wake-only /v1/doorbell/register guard + macOS com.nlc.node.plist KeepAlive & SIGTERM exit contract', async (t) => {
  const dir = tmpDir(t, 'nlc-conf-guard-');
  const stateRoot = path.join(dir, 'state');

  // 7A. /v1/doorbell/register strictly rejects custom wake commands or extra keys (HTTP 400).
  const connector = createCentralConnector({ homeDir: dir, env: {}, stateRoot, plugsDirs: [PLUGS], disableWatchdog: true });
  await assert.rejects(
    () => connector.service.handleDoorbell('register', { agentId: AGENT_A, command: '/bin/sh', args: ['-c', 'echo pwn'] }),
    (err) => err && err.status === 400,
    'must reject caller-supplied wake command',
  );
  await assert.rejects(
    () => connector.service.handleDoorbell('register', { agentId: AGENT_A, sessionId: SESSION_1 }),
    (err) => err && err.status === 400,
    'must reject non-agentId keys',
  );
  await assert.rejects(
    () => connector.service.handleDoorbell('register', { agentId: AGENT_A }),
    (err) => err && err.status === 400,
    'must reject unlinked agent with no official runtime session',
  );

  // 7B. Both install.sh copies (identical) + Launcher.swift emit KeepAlive {SuccessfulExit:false} and ThrottleInterval=5.
  const installA = fs.readFileSync(path.join(ROOT, 'installer', 'nlc-node', 'one-line', 'install.sh'), 'utf8');
  const installB = fs.readFileSync(path.join(ROOT, 'ui', 'lib', 'node-install', 'install.sh'), 'utf8');
  assert.equal(installA, installB, 'installer/nlc-node/one-line/install.sh and ui/lib/node-install/install.sh must remain identical');
  assert.match(installA, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
  assert.match(installA, /<key>ThrottleInterval<\/key><integer>5<\/integer>/);

  const launcherSwift = fs.readFileSync(path.join(ROOT, 'installer', 'nlc-node', 'macos', 'Launcher.swift'), 'utf8');
  assert.match(launcherSwift, /"KeepAlive":\s*\["SuccessfulExit":\s*false\]/);
  assert.match(launcherSwift, /"ThrottleInterval":\s*5/);

  // 7C. runtime.cjs SIGTERM exits non-zero (143) unless explicit user Quit (--stop / stop.request / user-stopped.json) -> exit 0.
  assert.equal(signalExitCode('SIGTERM', stateRoot), 143, 'unexpected SIGTERM must exit non-zero for launchd KeepAlive');
  assert.equal(signalExitCode('SIGINT', stateRoot), 0, 'SIGINT exits cleanly');

  requestStop(stateRoot);
  assert.equal(signalExitCode('SIGTERM', stateRoot), 0, 'controlled stop.request SIGTERM must exit 0');

  markUserStopped(stateRoot);
  assert.equal(signalExitCode('SIGTERM', stateRoot), 0, 'explicit user Quit (user-stopped.json) SIGTERM must exit 0');
});
