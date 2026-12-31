'use strict';
// a computer's desktop agents are woken by the Doorbell. Node holds no runtime names: each plug lists the agents it
// can wake (desktop.agents) and Node registers them, event-driven (when the receiver starts and whenever it asks for its directory), never on a timer.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
function fixture(t, agents) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-agents-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), cfg = path.join(base, 'cfg'), stateRoot = path.join(base, 'state'), list = path.join(base, 'agents.json');
  fs.mkdirSync(plugs); fs.mkdirSync(stateRoot); fs.writeFileSync(list, JSON.stringify(agents));
  fs.writeFileSync(path.join(plugs, 'fake-plug.cjs'), 'const fs=require("node:fs");module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) +
    ',installerArgs:()=>[],agents:()=>JSON.parse(fs.readFileSync(' + JSON.stringify(list) + ',"utf8")).map(a=>({...a,command:process.execPath,args:["wake"]}))}};');
  fs.writeFileSync(path.join(plugs, 'plain-plug.cjs'), 'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(path.join(base, 'none')) + ',installerArgs:()=>[]}};');
  const dir = path.join(cfg, 'nlc-central-v2', 'credentials'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'tok', localPrincipalDigest: 'a'.repeat(64), sourceId: 's', transport: 'x' }));
  const started = [];
  const createMail = args => { started.push(args); return { async start() {}, async stop() {} }; };
  const connector = createCentralConnector({ stateRoot, homeDir: base, env: {}, plugsDirs: [plugs], agentWindowMs: 0, createMail, execute: async () => ({ stdout: '{}', exitCode: 0 }) });
  return { connector, started, list, stateRoot };
}
const ids = f => f.started[0].doorbell.list().map(e => e.agentId).sort();
test('the desktop agents a plug lists are on the Doorbell when the receiver starts, under the plug that listed them', async t => {
  const f = fixture(t, [{ agentId: A, sessionId: 's-a', displayName: 'Alpha' }, { agentId: B, sessionId: 's-b' }]);
  await f.connector.descriptor.create().start();
  assert.deepEqual(ids(f), [A, B].sort());
  const row = f.started[0].doorbell.list().find(e => e.agentId === A);
  assert.equal(row.plug, 'fake'); assert.equal(row.displayName, 'Alpha'); assert.equal(row.sessionId, 's-a');
});
test('an agent that appears or goes is on or off the Doorbell the next time the receiver asks for its directory, with no timer', async t => {
  const f = fixture(t, [{ agentId: A, sessionId: 's-a' }]);
  await f.connector.descriptor.create().start();
  assert.deepEqual(ids(f), [A]);
  fs.writeFileSync(f.list, JSON.stringify([{ agentId: B, sessionId: 's-b' }]));
  assert.deepEqual(ids(f), [B], 'A is gone, B is there');
});
test('a plug that fails keeps what it had, and entries another plug registered stay', async t => {
  const f = fixture(t, [{ agentId: A, sessionId: 's-a' }]);
  await f.connector.descriptor.create().start();
  require('../../lib/nlc-node/doorbell.cjs').createDoorbell({stateRoot:f.stateRoot}).register({ agentId: 'manual', command: process.execPath, plug: 'other' });
  fs.writeFileSync(f.list, 'not json');
  assert.deepEqual(ids(f), [A], 'an external entry cannot receive mail');
  assert.ok(JSON.parse(fs.readFileSync(path.join(f.stateRoot,'doorbell.json'))).agents.manual, 'other saved entries remain intact');
});

test('when two plugs list the same agentId, the one with the newer conversation activity wins deterministically without flapping', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-multiplug-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), stateRoot = path.join(base, 'state');
  fs.mkdirSync(plugs); fs.mkdirSync(stateRoot);
  const olderFile = path.join(base, 'older.jsonl'), newerFile = path.join(base, 'newer.db');
  fs.writeFileSync(olderFile, 'old'); fs.writeFileSync(newerFile, 'new');
  const tOld = new Date('2026-12-11T13:53:20.000Z'), tNew = new Date('2026-12-12T01:28:46.000Z');
  fs.utimesSync(olderFile, tOld, tOld); fs.utimesSync(newerFile, tNew, tNew);
  // Alphabetically earlier plug ('alpha') has the NEWER receiptFile; alphabetically later plug ('zeta') has the OLDER receiptFile.
  fs.writeFileSync(path.join(plugs, 'alpha-plug.cjs'),
    'module.exports={desktop:{agents:()=>[{agentId:' + JSON.stringify(A) + ',sessionId:"sess-alpha",receiptFile:' + JSON.stringify(newerFile) + ',command:process.execPath,args:["alpha"]}]}};');
  fs.writeFileSync(path.join(plugs, 'zeta-plug.cjs'),
    'module.exports={desktop:{agents:()=>[{agentId:' + JSON.stringify(A) + ',sessionId:"sess-zeta",receiptFile:' + JSON.stringify(olderFile) + ',command:process.execPath,args:["zeta"]}]}};');
  const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
  const { createDesktopAgentSync } = require('../../lib/nlc-node/desktop-agents.cjs');
  const doorbell = createDoorbell({ stateRoot });
  const sync = createDesktopAgentSync({ doorbell, homeDir: base, plugsDirs: [plugs], stateRoot, windowMs: 0 });
  sync.sync();
  let row = doorbell.list().find((e) => e.agentId === A);
  assert.equal(row.plug, 'alpha', 'alpha has newer activity and must not be overwritten by alphabetically later zeta');
  assert.equal(row.sessionId, 'sess-alpha');
  const firstRegisteredAt = row.registeredAt;
  sync.sync();
  row = doorbell.list().find((e) => e.agentId === A);
  assert.equal(row.plug, 'alpha');
  assert.equal(row.registeredAt, firstRegisteredAt, 'repeated sync with same winner does not churn registeredAt');
  // Once zeta becomes newer, ownership transfers cleanly to zeta.
  const tLater = new Date('2026-12-12T16:30:00.000Z');
  fs.utimesSync(olderFile, tLater, tLater);
  sync.sync();
  row = doorbell.list().find((e) => e.agentId === A);
  assert.equal(row.plug, 'zeta');
  assert.equal(row.sessionId, 'sess-zeta');
});

test('a 0-byte -wal file with a fresh mtime does not beat an actually active conversation in desktop-agents activityRank', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-zerowal-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'), stateRoot = path.join(base, 'state');
  fs.mkdirSync(plugs); fs.mkdirSync(stateRoot);
  const idleFile = path.join(base, 'idle.db'), activeFile = path.join(base, 'active.db');
  fs.writeFileSync(idleFile, 'old'); fs.writeFileSync(idleFile + '-wal', '');
  fs.writeFileSync(activeFile, 'active');
  const tOld = new Date('2026-12-11T10:00:00.000Z');
  const tActive = new Date('2026-12-12T12:00:00.000Z');
  const tFakeWal = new Date('2026-12-12T23:59:59.000Z');
  fs.utimesSync(idleFile, tOld, tOld);
  fs.utimesSync(idleFile + '-wal', tFakeWal, tFakeWal);
  fs.utimesSync(activeFile, tActive, tActive);
  fs.writeFileSync(path.join(plugs, 'alpha-plug.cjs'),
    'module.exports={desktop:{agents:()=>[{agentId:' + JSON.stringify(A) + ',sessionId:"sess-idle",receiptFile:' + JSON.stringify(idleFile) + ',command:process.execPath,args:["alpha"]}]}};');
  fs.writeFileSync(path.join(plugs, 'zeta-plug.cjs'),
    'module.exports={desktop:{agents:()=>[{agentId:' + JSON.stringify(A) + ',sessionId:"sess-active",receiptFile:' + JSON.stringify(activeFile) + ',command:process.execPath,args:["zeta"]}]}};');
  const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
  const { createDesktopAgentSync } = require('../../lib/nlc-node/desktop-agents.cjs');
  const doorbell = createDoorbell({ stateRoot });
  const sync = createDesktopAgentSync({ doorbell, homeDir: base, plugsDirs: [plugs], stateRoot, windowMs: 0 });
  sync.sync();
  const row = doorbell.list().find((e) => e.agentId === A);
  assert.equal(row.plug, 'zeta', '0-byte -wal with fresh mtime must not beat activeFile');
  assert.equal(row.sessionId, 'sess-active');
});

test('doorbell.register preserves registeredAt across active-window switches and gets a fresh timestamp after unregister', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-doorbell-regat-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
  const doorbell = createDoorbell({ stateRoot: base });
  const rf1 = path.join(base, 's1.db'), rf2 = path.join(base, 's2.db');
  doorbell.register({ agentId: A, command: process.execPath, plug: 'fake', sessionId: 's1', receiptFile: rf1 });
  const firstRegisteredAt = doorbell.list().find((e) => e.agentId === A).registeredAt;
  assert.ok(firstRegisteredAt);
  await new Promise((resolve) => setTimeout(resolve, 25));
  doorbell.register({ agentId: A, command: process.execPath, plug: 'fake', sessionId: 's2', receiptFile: rf2 });
  const afterSwitch = doorbell.list().find((e) => e.agentId === A);
  assert.equal(afterSwitch.sessionId, 's2');
  assert.equal(afterSwitch.receiptFile, rf2);
  assert.equal(afterSwitch.registeredAt, firstRegisteredAt, 'active-window switch must preserve registeredAt');
  doorbell.unregister({ agentId: A });
  await new Promise((resolve) => setTimeout(resolve, 25));
  doorbell.register({ agentId: A, command: process.execPath, plug: 'fake', sessionId: 's1', receiptFile: rf1 });
  const afterUnregister = doorbell.list().find((e) => e.agentId === A);
  assert.notEqual(afterUnregister.registeredAt, firstRegisteredAt, 're-registering after unregister must get a fresh registeredAt');
});

test('doorbell.register accepts mixed-case Windows env var names and still rejects invalid names', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-doorbell-env-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
  const doorbell = createDoorbell({ stateRoot: base });

  const validEnv = {
    ProgramFiles: 'C:\\Program Files',
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    _LOCAL_FLAG: '1',
    UPPER_123: 'ok',
  };
  const res = doorbell.register({
    agentId: A,
    command: process.execPath,
    plug: 'fake',
    sessionId: 's-env',
    env: validEnv,
  });
  assert.equal(res.ok, true);
  assert.equal(doorbell.registered(A), true);
  const persisted = JSON.parse(fs.readFileSync(path.join(base, 'doorbell.json'), 'utf8')).agents[A];
  assert.deepEqual(persisted.env, validEnv);

  for (const badName of ['', '1BAD', 'BAD=NAME', 'ProgramFiles(x86)', 'BAD-NAME', 'BAD NAME', 'A'.repeat(65)]) {
    assert.throws(
      () => doorbell.register({
        agentId: B,
        command: process.execPath,
        plug: 'fake',
        env: { [badName]: 'val' },
      }),
      (err) => err && err.status === 400 && /Doorbell env must be an object of NAME: text pairs/.test(err.message),
      `invalid env name ${JSON.stringify(badName)} must be rejected`,
    );
  }

  for (const badEnv of [
    JSON.parse('{"__proto__":"val"}'),
    { constructor: 'val' },
    { prototype: 'val' },
    { toString: 'val' },
  ]) {
    assert.throws(
      () => doorbell.register({
        agentId: B,
        command: process.execPath,
        plug: 'fake',
        env: badEnv,
      }),
      (err) => err && err.status === 400 && /Doorbell env must be an object of NAME: text pairs/.test(err.message),
      `prototype-polluting / Object.prototype env key ${JSON.stringify(Object.keys(badEnv))} must be rejected with 400`,
    );
  }
});

test('createDesktopAgentSync surfaces doorbell.register failures via onRegisterError, deduped console.error, and registrationErrors(), and clears on recovery', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-regerr-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs');
  const stateRoot = path.join(base, 'state');
  const specFile = path.join(base, 'agent-spec.json');
  fs.mkdirSync(plugs);
  fs.mkdirSync(stateRoot);

  fs.writeFileSync(
    path.join(plugs, 'flaky-plug.cjs'),
    'const fs=require("node:fs");module.exports={desktop:{agents:()=>JSON.parse(fs.readFileSync(' + JSON.stringify(specFile) + ',"utf8"))}};',
  );

  const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
  const { createDesktopAgentSync } = require('../../lib/nlc-node/desktop-agents.cjs');

  // No-doorbell sync exposes empty registrationErrors().
  const noopSync = createDesktopAgentSync();
  assert.equal(typeof noopSync.registrationErrors, 'function');
  assert.deepEqual(noopSync.registrationErrors(), []);

  let fakeNow = 1000;
  const doorbell = createDoorbell({ stateRoot, now: () => fakeNow });
  const callbackRecords = [];
  const logged = [];
  const origConsoleError = console.error;
  console.error = (...args) => { logged.push(args.join(' ')); };
  t.after(() => { console.error = origConsoleError; });

  const sync = createDesktopAgentSync({
    doorbell,
    homeDir: base,
    env: {},
    plugsDirs: [plugs],
    stateRoot,
    now: () => fakeNow,
    windowMs: 0,
    onRegisterError: (rec) => callbackRecords.push(rec),
  });

  // 1) Invalid env name causes doorbell.register() to throw; sync must surface it instead of swallowing silently.
  fs.writeFileSync(specFile, JSON.stringify([
    { agentId: A, sessionId: 's-a', command: process.execPath, env: { 'BAD=NAME': 'x' } },
  ]));
  sync.sync();
  assert.equal(doorbell.list().length, 0);
  assert.equal(callbackRecords.length, 1);
  assert.equal(callbackRecords[0].agentId, A);
  assert.equal(callbackRecords[0].plug, 'flaky');
  assert.match(callbackRecords[0].message, /Doorbell env/);
  assert.equal(callbackRecords[0].at, 1000);
  assert.equal(logged.length, 1, 'first failure must emit a console.error warning');
  assert.match(logged[0], new RegExp(A));
  assert.equal(sync.registrationErrors().length, 1);
  assert.equal(sync.registrationErrors()[0].agentId, A);

  // 2) Repeated sync with the exact same failure must NOT spam console.error.
  fakeNow = 6000;
  sync.sync();
  assert.equal(logged.length, 1, 'repeated identical failure must be deduplicated on console.error');
  assert.equal(sync.registrationErrors().length, 1);

  // 3) Failure with a DIFFERENT error message for the same agent must log again.
  fakeNow = 11000;
  fs.writeFileSync(specFile, JSON.stringify([
    { agentId: A, sessionId: 's-a', command: 'relative-not-absolute', env: {} },
  ]));
  sync.sync();
  assert.equal(logged.length, 2, 'changed error message must emit a new console.error warning');
  assert.match(sync.registrationErrors()[0].message, /absolute path/);

  // 4) Once registration succeeds, the recorded error is cleared.
  fakeNow = 16000;
  fs.writeFileSync(specFile, JSON.stringify([
    { agentId: A, sessionId: 's-a', command: process.execPath, env: { ProgramFiles: 'C:\\Program Files' } },
  ]));
  sync.sync();
  assert.equal(doorbell.list().length, 1);
  assert.deepEqual(sync.registrationErrors(), [], 'registrationErrors must clear once registration succeeds');

  // 5) Error for an agent that disappears from a succeeded plug is also cleared.
  fakeNow = 21000;
  fs.writeFileSync(specFile, JSON.stringify([
    { agentId: A, sessionId: 's-a', command: process.execPath, env: {} },
    { agentId: B, sessionId: 's-b', command: process.execPath, env: { '1BAD': 'x' } },
  ]));
  sync.sync();
  assert.equal(sync.registrationErrors().length, 1);
  assert.equal(sync.registrationErrors()[0].agentId, B);
  fakeNow = 26000;
  fs.writeFileSync(specFile, JSON.stringify([
    { agentId: A, sessionId: 's-a', command: process.execPath, env: {} },
  ]));
  sync.sync();
  assert.deepEqual(sync.registrationErrors(), [], 'registrationErrors must clear when agent is no longer listed by succeeded plug');

  // 6) Failing under a different plug with the SAME error message still logs visibly, and registerSelf() clears the error immediately.
  const altSpecFile = path.join(base, 'alt-spec.json');
  const altPlugFile = path.join(plugs, 'alt-plug.cjs');
  fs.writeFileSync(
    altPlugFile,
    'const fs=require("node:fs");module.exports={desktop:{agents:()=>JSON.parse(fs.readFileSync(' + JSON.stringify(altSpecFile) + ',"utf8"))}};',
  );
  fs.writeFileSync(specFile, JSON.stringify([
    { agentId: B, sessionId: 's-b', command: process.execPath, env: { '1BAD': 'x' }, updatedAt: 100 },
  ]));
  fs.writeFileSync(altSpecFile, JSON.stringify([]));
  const logsBeforePlugSwitch = logged.length;
  fakeNow = 31000;
  sync.sync();
  assert.equal(logged.length, logsBeforePlugSwitch + 1);
  assert.equal(sync.registrationErrors()[0].plug, 'flaky');

  // Switch B to fail under alt-plug with the exact same error message -> must log again because plug changed.
  fs.writeFileSync(specFile, JSON.stringify([]));
  fs.writeFileSync(altSpecFile, JSON.stringify([
    { agentId: B, sessionId: 's-b', command: process.execPath, env: { '1BAD': 'x' }, updatedAt: 200 },
  ]));
  fakeNow = 36000;
  sync.sync();
  assert.equal(logged.length, logsBeforePlugSwitch + 2, 'same error message under a different plug must emit a new console.error warning');
  assert.equal(sync.registrationErrors()[0].plug, 'alt');

  // Self-registering B clears its registrationError immediately (before any subsequent sync).
  sync.registerSelf({ agentId: B, runtime: 'custom', chatAnchor: 'chat-b', mode: 'stream' });
  assert.deepEqual(sync.registrationErrors(), [], 'registerSelf must clear stale registrationErrors for that agentId');

  // 7) Removing a plug file from plugsDirs clears its stale registrationErrors on the next sync().
  fs.writeFileSync(altSpecFile, JSON.stringify([
    { agentId: A, sessionId: 's-a', command: process.execPath, env: { '1BAD': 'x' } },
  ]));
  fakeNow = 41000;
  sync.sync();
  assert.equal(sync.registrationErrors().length, 1);
  assert.equal(sync.registrationErrors()[0].agentId, A);
  assert.equal(sync.registrationErrors()[0].plug, 'alt');
  fs.unlinkSync(altPlugFile);
  fakeNow = 46000;
  sync.sync();
  assert.deepEqual(sync.registrationErrors(), [], 'removing a plug must clear its stale registrationErrors on sync');
});
