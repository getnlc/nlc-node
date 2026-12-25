'use strict';
// REPA-2026-12-24-02: Permanent CI guard against Central polling and /runtime/mcp memory_open loops.
// Ensures binding resolution is strictly event-driven (local agent-records.json + SSE agent_binding_updated + one-shot read-only hydration).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..', '..');
const PLUGS = path.join(ROOT, 'packages', 'nlc-central-transport', 'plugs');
const session = require(path.join(PLUGS, 'claude-desktop-session.cjs'));
const wakeModule = require(path.join(PLUGS, 'claude-desktop-wake.cjs'));
const { createProvider } = require(path.join(ROOT, 'lib', 'carrier-receiver-provider.cjs'));
const { createDoorbell } = require(path.join(ROOT, 'lib', 'nlc-node', 'doorbell.cjs'));
const { createDesktopAgentSync } = require(path.join(ROOT, 'lib', 'nlc-node', 'desktop-agents.cjs'));
const { createNodeMail } = require(path.join(ROOT, 'lib', 'nlc-node', 'mail.cjs'));

const AGENT = '11111111-1111-4111-8111-111111111111';
const SESSION = '33333333-3333-4333-8333-333333333333';
const HOST = 'local_7bde83f3-9420-4bde-9adf-8c8b12c10ae7';
const TOKEN = 'peer-token-0123456789abcdef';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeLiveSession(dir, { pid = process.pid, sessionId = SESSION } = {}) {
  const sessions = path.join(dir, '.claude', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const socketPath = process.platform === 'win32'
    ? '\\\\.\\pipe\\LOCAL\\cc-msg-' + crypto.randomBytes(8).toString('hex')
    : path.join(dir, 'cc-msg-' + crypto.randomBytes(4).toString('hex') + '.sock');
  const procStart = '134419391583791121';
  const pidDomain = process.platform + ':no-poll-test';
  fs.writeFileSync(path.join(sessions, pid + '.json'), JSON.stringify({
    pid,
    sessionId,
    cwd: dir,
    startedAt: Date.now(),
    procStart,
    version: '2.1.355',
    peerProtocol: 1,
    kind: 'interactive',
    entrypoint: 'claude-desktop',
    hostSessionId: HOST,
    pidDomain,
    messagingSocketPath: socketPath,
    name: 'Atlas',
    status: 'idle',
  }));
  const digest = crypto.createHash('sha256').update(socketPath.toLowerCase()).digest('hex');
  fs.writeFileSync(path.join(sessions, pid + '.' + digest + '.key'), JSON.stringify({
    peerToken: TOKEN,
    procStartFt: procStart,
    pidDomain,
  }));
}

test('static guard: claude-desktop-session and claude-desktop-wake contain zero Central polling or /runtime/mcp memory_open symbols', () => {
  const bannedPatterns = [
    /\bSELF_UUID_TTL_MS\b/,
    /\bASK_EVERY_MS\b/,
    /\bNEGATIVE_TTL_MS\b/,
    /\/runtime\/mcp\b/,
    /\bmemory_open\b/,
    /\baskCentral\b/,
  ];
  const sessionFiles = [
    path.join(PLUGS, 'claude-desktop-session.cjs'),
    path.join(PLUGS, 'claude-desktop-wake.cjs'),
    path.join(PLUGS, 'codex-desktop-session.cjs'),
    path.join(PLUGS, 'codex-desktop-wake.cjs'),
    path.join(PLUGS, 'session-bindings.cjs'),
    path.join(PLUGS, 'profile-discovery.cjs'),
    path.join(PLUGS, 'runtime-driver-contract.cjs'),
  ];
  for (const file of sessionFiles) {
    const src = fs.readFileSync(file, 'utf8');
    for (const pat of bannedPatterns) {
      assert.equal(pat.test(src), false, `${path.basename(file)} must not match banned pattern ${pat}`);
    }
  }
});

test('static guard: plugs, mail.cjs, and carrier-receiver-provider.cjs have no setInterval polling timers', () => {
  const checkedFiles = [
    path.join(PLUGS, 'claude-desktop-session.cjs'),
    path.join(PLUGS, 'claude-desktop-wake.cjs'),
    path.join(PLUGS, 'claude-plug.cjs'),
    path.join(PLUGS, 'codex-desktop-session.cjs'),
    path.join(PLUGS, 'codex-desktop-wake.cjs'),
    path.join(PLUGS, 'codex-plug.cjs'),
    path.join(PLUGS, 'session-bindings.cjs'),
    path.join(PLUGS, 'profile-discovery.cjs'),
    path.join(PLUGS, 'runtime-driver-contract.cjs'),
    path.join(ROOT, 'lib', 'nlc-node', 'mail.cjs'),
    path.join(ROOT, 'lib', 'carrier-receiver-provider.cjs'),
  ];
  for (const file of checkedFiles) {
    const src = fs.readFileSync(file, 'utf8');
    assert.equal(/\bsetInterval\s*\(/.test(src), false, `${path.relative(ROOT, file)} must not use setInterval polling`);
  }
});

test('runtime guard: repeated listAgents, sessionAgents, and refreshAnswers across clock jumps make 0 Central HTTP calls', (t) => {
  const dir = tmpDir(t, 'nlc-nopoll-rt-');
  const stateRoot = path.join(dir, 'state');
  writeLiveSession(dir);
  // Seed a valid installation credential to prove it is NEVER used by listing or refreshAnswers.
  const creds = path.join(dir, '.claude', 'nlc-central-v2', 'credentials');
  fs.mkdirSync(creds, { recursive: true });
  fs.writeFileSync(path.join(creds, 'nlc-central-installation.json'), JSON.stringify({
    runtimeExchangeUrl: 'https://central.fixture/runtime/event',
    runtimeInstallationToken: 'tok',
    localPrincipalDigest: 'a'.repeat(64),
  }));
  // Seed a raw self-UUID in claude-session-agents.json (the exact old polling trigger).
  session.writeAnswers(stateRoot, { [SESSION]: { agentId: SESSION, at: 1_000_000 } });

  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error('Unexpected Central HTTP call during listing/refresh');
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const baseNow = 1_000_000;
  for (const offsetSec of [0, 15, 30, 60, 300]) {
    const now = () => baseNow + offsetSec * 1000;
    session.refreshAnswers({ homeDir: dir, env: {}, stateRoot, now });
    session.sessionAgents({ homeDir: dir, env: {}, stateRoot });
    wakeModule.listAgents({ homeDir: dir, env: {}, stateRoot });
  }
  assert.equal(fetchCalls, 0, 'listing and refreshAnswers must make 0 Central HTTP calls across clock jumps');
});

test('runtime guard: SSE event agent_binding_updated (no id line) updates claude-session-agents.json and doorbell.json immediately with 0 /runtime/mcp calls', async (t) => {
  const dir = tmpDir(t, 'nlc-nopoll-sse-');
  const stateRoot = path.join(dir, 'state');
  writeLiveSession(dir);
  const env = { NLC_WAKE_NODE: process.execPath };
  const rawDoorbell = createDoorbell({ stateRoot });
  const agentSync = createDesktopAgentSync({
    doorbell: rawDoorbell,
    homeDir: dir,
    env,
    plugsDirs: [PLUGS],
    stateRoot,
    windowMs: 0,
  });
  const doorbell = agentSync.wrap(rawDoorbell);

  const requestedUrls = [];
  let refreshCount = 0;
  let capturedInstallOpts = null;

  const mail = createNodeMail({
    stateRoot,
    credential: {
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: 'tok',
      localPrincipalDigest: 'a'.repeat(64),
    },
    doorbell,
    portBus: { subscribe: () => () => {} },
    agentSync,
    plugsDirs: [PLUGS],
    refreshDebounceMs: 10,
    install: (opts) => {
      capturedInstallOpts = opts;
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
            const encoder = new TextEncoder();
            const frames = [
              'event: agent_binding_updated\ndata: ' + JSON.stringify({
                sessionId: SESSION,
                agentId: AGENT,
                agentName: 'Atlas',
                at: '2026-12-24T00:00:00.000Z',
              }) + '\n\n',
              'event: mail\nid: cur-1\ndata: {"cursor":"cur-1","events":[]}\n\n',
            ];
            return {
              ok: true,
              status: 200,
              body: {
                async *[Symbol.asyncIterator]() {
                  for (const f of frames) yield encoder.encode(f);
                },
              },
            };
          }
          throw new Error('Unexpected fetch: ' + u);
        },
      });
      return {
        provider,
        installation: {
          receiver: {
            recover: async () => {},
            drain: async () => {},
            refresh: () => { refreshCount++; },
          },
        },
        async stop() {},
      };
    },
  });

  try {
    assert.ok(capturedInstallOpts, 'createNodeMail passed options to install');
    const pages = [];
    for await (const page of mail.provider.stream({ cursor: 'cur-0' })) {
      pages.push(page);
    }
    assert.deepEqual(pages.map((p) => p.cursor), ['cur-1'], 'stream continued cleanly after out-of-band agent_binding_updated');
    assert.equal(session.readAnswers(stateRoot)[SESSION].agentId, AGENT, 'claude-session-agents.json updated immediately');
    const bellEntry = rawDoorbell.list().find((e) => e.agentId === AGENT);
    assert.ok(bellEntry, 'doorbell.json updated immediately with bound agent');
    assert.equal(bellEntry.sessionId, SESSION);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(refreshCount, 1, 'debounced capability refresh triggered');
    assert.equal(requestedUrls.some((u) => u.includes('/runtime/mcp')), false, 'zero /runtime/mcp calls');
  } finally {
    await mail.stop();
  }
});
