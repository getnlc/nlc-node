'use strict';
// the kimi plug lists this computer's switched-on Kimi registrations
// (desktop.agents) with mailCapabilities: ['agentmail'], so Node puts them on its Doorbell and declares agentmail (without memo, since
// Kimi has no natural hook in Node) to Central. Waking one hands the message to the Kimi app through the local registration reader (kimi.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const wakeModule = require('../../packages/nlc-central-transport/plugs/kimi-desktop-wake.cjs');
const plug = require('../../packages/nlc-central-transport/plugs/kimi-plug.cjs');
const { listPlugs, loadPlug } = require('../../lib/nlc-node/plug-registry.cjs');
const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
const { createDesktopAgentSync } = require('../../lib/nlc-node/desktop-agents.cjs');
const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const { createPortBus } = require('../../lib/nlc-node/ports.cjs');

const PLUGS = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
const WAKE_FILE = path.join(PLUGS, 'kimi-desktop-wake.cjs');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';
const E = '55555555-5555-4555-8555-555555555555';

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-wake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function registrations(dir, rows) {
  const root = path.join(dir, '.codex', 'gateway-runtime', 'kimi-agent-bindings');
  fs.mkdirSync(root, { recursive: true });
  for (const [file, row] of rows) {
    const body = typeof row === 'string' ? row : JSON.stringify(row);
    fs.writeFileSync(path.join(root, file + '.json'), body);
  }
}

const reg = (id, extra = {}) => ({
  schema: 1,
  runtime: 'kimi',
  agentId: id,
  conversationId: id,
  name: 'Kimi Worker ' + id.slice(0, 1),
  enabled: true,
  registeredAt: '2026-11-26T00:00:00.000Z',
  ...extra,
});

test('listAgents names each switched-on Kimi registration once and excludes disabled, mismatched, wrong-runtime, malformed, or non-UUID files', (t) => {
  const dir = home(t);
  const wire = path.join(dir, 'wire.jsonl');
  registrations(dir, [
    [A, reg(A, { kernelRecordsPath: wire })],
    [B, reg(B, { enabled: false })],
    [C, reg(C, { runtime: 'codex' })],
    [D, reg(C)],
    [E, '{not-json'],
    ['not-a-uuid', reg(A)],
  ]);
  assert.deepEqual(wakeModule.listAgents({ homeDir: dir, env: {} }), [
    { agentId: A, sessionId: A, receiptFile: wire, displayName: 'Kimi Worker 1' },
  ]);
});

test('a computer with no Kimi registrations lists no agent', (t) => {
  assert.deepEqual(wakeModule.listAgents({ homeDir: home(t), env: {} }), []);
});

test('the plug offers each switched-on Kimi worker with mailCapabilities ["agentmail"], and none without a node program or state folder', (t) => {
  const dir = home(t);
  const stateRoot = path.join(dir, 'state');
  registrations(dir, [[A, reg(A)], [B, reg(B, { enabled: false })]]);
  const env = { PATH: path.dirname(process.execPath) };
  assert.deepEqual(plug.desktop.agents({ homeDir: dir, env: { PATH: '', NLC_WAKE_NODE_PLACES: '' }, stateRoot }), []);
  assert.deepEqual(plug.desktop.agents({ homeDir: dir, env }), []);
  const rows = plug.desktop.agents({ homeDir: dir, env, stateRoot });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agentId, A);
  assert.equal(rows[0].command, process.execPath);
  assert.deepEqual(rows[0].mailCapabilities, ['agentmail']);
  assert.ok(fs.existsSync(rows[0].args[0]) && rows[0].args[0].startsWith(stateRoot));
});

test('the plug declares desktop places, config root, and Central MCP setup with no attach hook', () => {
  assert.equal(typeof plug.desktop.agents, 'function');
  for (const name of ['places', 'configRoot', 'installerArgs', 'ensureCentralMcp']) assert.equal(typeof plug.desktop[name], 'function');
  assert.equal(plug.attach, undefined);
});

test('the plug is found and loaded from the plugs folder like any other', () => {
  assert.ok(listPlugs({ plugsDirs: [PLUGS] }).map((p) => p.name).includes('kimi'));
  assert.equal(typeof loadPlug(path.join(PLUGS, 'kimi-plug.cjs')).desktop.agents, 'function');
});

test('doorbell rejects invalid mailCapabilities values with status 400', (t) => {
  const dir = home(t);
  const doorbell = createDoorbell({ stateRoot: path.join(dir, 'state') });
  for (const bad of [[], ['sms'], ['agentmail', 'other'], 'agentmail', [123]]) {
    assert.throws(
      () => doorbell.register({ agentId: A, command: process.execPath, plug: 'kimi', mailCapabilities: bad }),
      (err) => err && err.status === 400,
    );
  }
});

test('end-to-end: Node puts enabled Kimi workers on Doorbell, declares modes ["agentmail"] (not memo) to Central, keeps default ["agentmail","memo"] for other plugs, and removes disabled workers', async (t) => {
  const dir = home(t);
  const stateRoot = path.join(dir, 'state');
  registrations(dir, [[A, reg(A)], [B, reg(B)]]);
  // Regression control: a real Claude binding discovered by claude-plug.cjs (no explicit mailCapabilities) keeps ['agentmail', 'memo'].
  const claudeDir = path.join(dir, '.codex', 'gateway-runtime', 'claude-agent-bindings');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, C + '.json'), JSON.stringify({ enabled: true, agentId: C, sessionId: C, name: 'Claude Control' }));
  const rawDoorbell = createDoorbell({ stateRoot });

  const sync = createDesktopAgentSync({
    doorbell: rawDoorbell,
    homeDir: dir,
    env: { PATH: path.dirname(process.execPath) },
    plugsDirs: [PLUGS],
    stateRoot,
  });
  const doorbell = sync.wrap(rawDoorbell);
  const listed = doorbell.list();
  const kimiRows = listed.filter((r) => r.plug === 'kimi').sort((x, y) => x.agentId.localeCompare(y.agentId));
  assert.deepEqual(kimiRows.map((r) => ({ id: r.agentId, modes: r.mailCapabilities })), [
    { id: A, modes: ['agentmail'] },
    { id: B, modes: ['agentmail'] },
  ]);
  const claudeRow = listed.find((r) => r.agentId === C);
  assert.equal(claudeRow.mailCapabilities, undefined);

  // Capture capabilities sent by real createNodeMail -> createNodeInstallation -> createProvider on catchup.
  let postedCapabilities = null;
  const fetchImpl = async (url, opts = {}) => {
    const pathname = new URL(String(url)).pathname;
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (pathname.endsWith('/runtime/agentmail/roster')) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            recipients: [
              { id: A, agentHandle: A, localHandles: [] },
              { id: B, agentHandle: B, localHandles: [] },
              { id: C, agentHandle: C, localHandles: [] },
            ],
          });
        },
      };
    }
    if (pathname.endsWith('/runtime/agentmail/catchup')) {
      postedCapabilities = body.capabilities;
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ cursor: 'c1', events: [], hasMore: false, scanned: 0 });
        },
      };
    }
    throw new Error('Unexpected fetch: ' + pathname);
  };

  const mail = createNodeMail({
    stateRoot,
    doorbell,
    portBus: createPortBus(),
    credential: {
      runtimeExchangeUrl: 'https://central.fixture/runtime/event',
      runtimeInstallationToken: 'tok',
      localPrincipalDigest: 'a'.repeat(64),
    },
    fetchImpl,
  });
  t.after(() => mail.stop());

  await mail.provider.catchUp({ cursor: null });
  const byId = new Map((postedCapabilities || []).map((row) => [row.id, row]));
  assert.deepEqual(byId.get(A), { id: A, runtime: 'kimi', modes: ['agentmail'], displayName: 'Kimi Worker 1' });
  assert.deepEqual(byId.get(B), { id: B, runtime: 'kimi', modes: ['agentmail'], displayName: 'Kimi Worker 2' });
  assert.deepEqual(byId.get(C), { id: C, runtime: 'claude', modes: ['agentmail', 'memo'], displayName: 'Claude Control' });

  // Admission check: Kimi admits agentmail and refuses memo; Claude control admits both.
  const nowFile = '20990101T000000_test.json';
  assert.equal(mail.native.admit(A, { recipientId: A, filename: nowFile, mode: 'agentmail' }), true);
  assert.equal(mail.native.admit(A, { recipientId: A, filename: nowFile, mode: 'memo' }), false);
  assert.equal(mail.native.admit(C, { recipientId: C, filename: nowFile, mode: 'memo' }), true);

  // Disabling B removes it from Doorbell on next sync.
  registrations(dir, [[B, reg(B, { enabled: false })]]);
  sync.sync();
  assert.deepEqual(rawDoorbell.list().filter((r) => r.plug === 'kimi').map((r) => r.agentId), [A]);
});

test('wake hands the message and idempotency key to the Kimi conversation through its registration, and refuses invalid packets', async () => {
  const seen = [];
  const reader = {
    binding: async (id) => ({ agentId: id, conversationId: id, conversationKey: 'conv-1' }),
    deliver: async (b, text, opts) => { seen.push([b.conversationId, text, opts]); return { ok: true }; },
  };
  assert.deepEqual(
    await wakeModule.wake({ packet: { agentId: A, message: 'hello kimi', metadata: { marker: 'mk-1', filename: 'f.json' } }, reader }),
    { ok: true },
  );
  assert.deepEqual(seen, [[A, 'hello kimi', { id: 'mk-1' }]]);
  await assert.rejects(() => wakeModule.wake({ packet: { agentId: A }, reader }), (e) => e.notSubmitted === true);
  await assert.rejects(() => wakeModule.wake({ packet: { message: 'x' }, reader }), (e) => e.notSubmitted === true);
});

test('wake preserves notSubmitted: true on refusal or missing reader, and marks uncertain errors notSubmitted: false', async () => {
  const refusing = {
    binding: async (id) => ({ conversationId: id }),
    deliver: async () => { throw Object.assign(new Error('The Kimi app is not running'), { notSubmitted: true }); },
  };
  await assert.rejects(
    () => wakeModule.wake({ packet: { agentId: A, message: 'x' }, reader: refusing }),
    (e) => e.notSubmitted === true && /not running/.test(e.message),
  );
  await assert.rejects(
    () => wakeModule.wake({ packet: { agentId: A, message: 'x' }, readerDir: path.join(os.tmpdir(), 'no-such-kimi-reader') }),
    (e) => e.notSubmitted === true,
  );
  const uncertain = {
    binding: async (id) => ({ conversationId: id }),
    deliver: async () => { throw Object.assign(new Error('Kimi control request timed out'), { code: 'KIMI_CONTROL_TIMEOUT' }); },
  };
  await assert.rejects(
    () => wakeModule.wake({ packet: { agentId: A, message: 'x' }, reader: uncertain }),
    (e) => e.notSubmitted === false && /timed out/.test(e.message),
  );
});

test('CLI execution of kimi-desktop-wake.cjs exits 0 on acceptance, 1 on refusal, 2 on bad JSON, and 3 on uncertain failure', (t) => {
  const dir = home(t);
  const readerDir = path.join(dir, 'reader');
  fs.mkdirSync(readerDir, { recursive: true });
  fs.writeFileSync(
    path.join(readerDir, 'kimi.cjs'),
    `'use strict';
module.exports = {
  async binding(id) {
    if (id === 'refuse-bind') throw Object.assign(new Error('no binding'), { notSubmitted: true });
    return { agentId: id, conversationId: id };
  },
  async deliver(b, text) {
    if (text === 'uncertain') throw Object.assign(new Error('Kimi control closed'), { code: 'KIMI_CONTROL_CLOSED' });
    if (text === 'refuse') throw Object.assign(new Error('Kimi not running'), { notSubmitted: true });
    return { ok: true };
  },
};
`,
  );
  const run = (input) => spawnSync(process.execPath, [WAKE_FILE], {
    input,
    encoding: 'utf8',
    env: { ...process.env, NLC_KIMI_READER_DIR: readerDir },
  });
  assert.equal(run(JSON.stringify({ agentId: A, message: 'hi' })).status, 0);
  assert.equal(run(JSON.stringify({ agentId: A, message: 'refuse' })).status, 1);
  assert.equal(run(JSON.stringify({ agentId: 'refuse-bind', message: 'hi' })).status, 1);
  assert.equal(run('not-json').status, 2);
  assert.equal(run(JSON.stringify({ agentId: A, message: 'uncertain' })).status, 3);
});

test('kimi driver.inspect reports live activeTurn/activeKernelTurns busy, idle, stopped/LOCAL_NO_ROUTE offline, and indeterminate null on timeout or missing reader', async (t) => {
  const dir = home(t);
  const wire = path.join(dir, 'wire.jsonl');
  fs.writeFileSync(wire, '');
  registrations(dir, [[A, reg(A, { kernelRecordsPath: wire })]]);

  // 1) Active turn via activeKernelTurns matching kernelSessionId -> busy: true, idle: false!
  const busyByState = await plug.desktop.driver.inspect({
    homeDir: dir,
    env: {},
    agentId: A,
    reader: {
      readState: () => ({ state: { lifecycleStatus: 'running', activeKernelTurns: [{ kernelSessionId: 'ks-1' }] } }),
      binding: async () => ({ agentId: A, conversationId: A, kernelSessionId: 'ks-1' }),
    },
  });
  assert.deepEqual(busyByState, { alive: true, busy: true, idle: false, status: 'busy' });

  // 2) Active turn via reader.activeTurn(conv) -> busy: true, idle: false!
  const busyByFn = await plug.desktop.driver.inspect({
    homeDir: dir,
    env: {},
    agentId: A,
    reader: {
      readState: () => ({ state: { lifecycleStatus: 'running', activeKernelTurns: [] } }),
      binding: async () => ({ agentId: A, conversationId: A, kernelSessionId: 'ks-2' }),
      activeTurn: (conv) => conv.kernelSessionId === 'ks-2',
    },
  });
  assert.deepEqual(busyByFn, { alive: true, busy: true, idle: false, status: 'busy' });

  // 3) Idle live conversation -> busy: false, idle: true!
  const idleLive = await plug.desktop.driver.inspect({
    homeDir: dir,
    env: {},
    agentId: A,
    reader: {
      readState: () => ({ state: { lifecycleStatus: 'running', activeKernelTurns: [] } }),
      binding: async () => ({ agentId: A, conversationId: A, kernelSessionId: 'ks-3' }),
      activeTurn: () => false,
    },
  });
  assert.deepEqual(idleLive, { alive: true, busy: false, idle: true, status: 'idle' });

  // 4) Stopped app / LOCAL_NO_ROUTE -> alive: false (offline)!
  const stoppedState = await plug.desktop.driver.inspect({
    homeDir: dir,
    env: {},
    agentId: A,
    reader: {
      readState: () => ({ state: { lifecycleStatus: 'stopped' } }),
      binding: async () => { throw new Error('should not query binding when stopped'); },
    },
  });
  assert.deepEqual(stoppedState, { alive: false, busy: false, idle: false, status: 'offline' });

  const noRouteState = await plug.desktop.driver.inspect({
    homeDir: dir,
    env: {},
    agentId: A,
    reader: {
      readState: () => { throw Object.assign(new Error('not running'), { code: 'LOCAL_NO_ROUTE' }); },
    },
  });
  assert.deepEqual(noRouteState, { alive: false, busy: false, idle: false, status: 'offline' });

  const noRouteBinding = await plug.desktop.driver.inspect({
    homeDir: dir,
    env: {},
    agentId: A,
    reader: {
      readState: () => ({ state: { lifecycleStatus: 'running' } }),
      binding: async () => { throw Object.assign(new Error('gone'), { code: 'LOCAL_NO_ROUTE' }); },
    },
  });
  assert.deepEqual(noRouteBinding, { alive: false, busy: false, idle: false, status: 'offline' });

  // 5) Transient control timeout -> null (indeterminate, never false idle or offline)!
  const transientTimeout = await plug.desktop.driver.inspect({
    homeDir: dir,
    env: {},
    agentId: A,
    reader: {
      readState: () => ({ state: { lifecycleStatus: 'running' } }),
      binding: async () => { throw Object.assign(new Error('control timeout'), { code: 'KIMI_CONTROL_TIMEOUT' }); },
    },
  });
  assert.equal(transientTimeout, null);

  // 6) Reader absent: existing receipt file returns null (indeterminate), missing explicit receipt file returns offline.
  const noReaderExisting = await plug.desktop.driver.inspect({
    homeDir: dir,
    env: { NLC_KIMI_READER_DIR: path.join(dir, 'no-reader') },
    agentId: A,
    receiptFile: wire,
  });
  assert.equal(noReaderExisting, null);

  const noReaderMissing = await plug.desktop.driver.inspect({
    homeDir: dir,
    env: { NLC_KIMI_READER_DIR: path.join(dir, 'no-reader') },
    agentId: A,
    receiptFile: path.join(dir, 'missing-wire.jsonl'),
  });
  assert.deepEqual(noReaderMissing, { alive: false, busy: false, idle: false, status: 'offline' });
});
