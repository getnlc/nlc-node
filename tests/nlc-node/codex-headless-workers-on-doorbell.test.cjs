'use strict';
// after Carrier B4 removes the PC admission, an enrolled durable headless Codex worker (placement cli, source exec,
// a valid worker selection) gets mail only if it is on the Node's Doorbell. The codex plug lists such workers, each with its own wake command, using the
// one shared rule (lib/agentmail-worker-selection.cjs). Built the way the Node builds it: the real plugs folder, no injected admission.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');
const PLUGS = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
const W = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', X = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', Y = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', HEAD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const selection = (id) => ({ agentId: id, roleKey: 'worker', jobScopeStatus: 'active', teamStatus: 'active', jobScopeLifecycle: 'durable', teamLifecycle: 'durable', headAgentId: HEAD,
  appointmentId: 'appt', teamConcept: 'concept', teamId: 'team', jobScopeRevision: 'a'.repeat(64), teamRevision: 'b'.repeat(64) });
const config = (id, over = {}) => ({ taskId: id, agentId: id, name: 'Worker ' + id.slice(0, 4), enabled: true, runtime: 'codex', source: 'exec', placement: 'cli', home: '/h', rolloutPath: '/r.log', workerSelection: selection(id), ...over });
function fixture(t, files) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-headless-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, '.codex', 'gateway-runtime', 'agentmail-desktop-ingress'), stateRoot = path.join(base, 'state');
  fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(stateRoot);
  for (const [id, body] of Object.entries(files)) {
    const rolloutPath=path.join(base,'rollout-'+id+'.jsonl');
    fs.writeFileSync(rolloutPath,JSON.stringify({type:'session_meta',payload:{id}})+'\n');
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({...body,rolloutPath}));
  }
  const credDir = path.join(base, '.codex', 'nlc-central-v2', 'credentials'); fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'nlc-central-installation.json'), JSON.stringify({ runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'tok', localPrincipalDigest: 'a'.repeat(64), sourceId: 's', transport: 'x' }));
  const started = [];
  const connector = createCentralConnector({ stateRoot, homeDir: base, plugsDirs: [PLUGS], env: { NLC_WAKE_NODE: process.execPath }, agentWindowMs: 0,
    createMail: (args) => { started.push(args); return { async start() {}, async stop() {} }; }, execute: async () => ({ stdout: '{}', exitCode: 0 }) });
  return { connector, started, dir };
}
test('an enrolled headless worker is on the Doorbell under the codex plug, with a command that wakes it', async (t) => {
  const f = fixture(t, { [W]: config(W) });
  await f.connector.descriptor.create().start();
  const row = f.started[0].doorbell.list().find((entry) => entry.agentId === W);
  assert.ok(row, 'the worker is on the Doorbell');
  assert.equal(row.plug, 'codex'); assert.equal(row.displayName, 'Worker aaaa'); assert.ok(row.sessionId);
});
test('a worker that is switched off, not headless, not exec, or has an invalid selection is not on the Doorbell', async (t) => {
  const bad = selection(Y); bad.jobScopeLifecycle = 'temporary';
  const f = fixture(t, { [W]: config(W), [X]: config(X, { enabled: false }), [Y]: config(Y, { workerSelection: bad }),
    [HEAD]: config(HEAD, { placement: 'app', pipe: 'p', plugin: 'q' }) });
  await f.connector.descriptor.create().start();
  assert.deepEqual(f.started[0].doorbell.list().map((entry) => entry.agentId), [W]);
});
test('the plug uses the one shared rule file, not a rewritten copy', () => {
  const rule = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'agentmail-worker-selection.cjs'), 'utf8');
  assert.match(rule, /validWorkerSelection/);
  const { planExtras } = require('../../scripts/nlc-node/build-payload.cjs');
  const staged = planExtras({ target: 'windows-x64', ffmpegDir: '', whisperDir: '', raeaDir: '', centralTransportDir: '', centralRuntimePath: '' }).find((e) => e.rel === 'central-transport/plugs/agentmail-worker-selection.cjs');
  assert.ok(staged && fs.readFileSync(staged.from, 'utf8') === rule, 'the build stages the lib file itself beside the plugs');
});
test('the dead createNativeAdmission copy is gone from the Node', () => {
  assert.equal(require('../../lib/carrier-receiver.cjs').createNativeAdmission, undefined);
});
test('the wake command hands the message to the installed desktop ingress and exits 0 only when it accepted', async (t) => {
  const hooks = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-hooks-')); t.after(() => fs.rmSync(hooks, { recursive: true, force: true }));
  fs.writeFileSync(path.join(hooks, 'nlc-agentmail-desktop-ingress.cjs'), 'module.exports={async launchHeadless(c,p){if(p==="no")throw Object.assign(Error("busy"),{notSubmitted:true});require("node:fs").writeFileSync(__dirname+"/got.json",JSON.stringify([c,p]));}};');
  const { wake } = require(path.join(PLUGS, 'codex-headless-wake.cjs'));
  await wake({ packet: { agentId: W, message: 'hello' }, hooksDir: hooks });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(hooks, 'got.json'), 'utf8')), [{ taskId: W, agentId: W, placement: 'cli' }, 'hello']);
  await assert.rejects(wake({ packet: { agentId: W, message: 'no' }, hooksDir: hooks }), (e) => e.notSubmitted === true);
  await assert.rejects(wake({ packet: { agentId: W, message: 'x' }, hooksDir: path.join(hooks, 'none') }), (e) => e.notSubmitted === true);
});

test('registration only accepts a rollout belonging to the enrolled worker and preserves a prior verified mapping',async t=>{
  const f=fixture(t,{[W]:config(W)});
  const request=()=>f.connector.service.handleDoorbell('register',{agentId:W});
  assert.ok((await request()).ok);
  const file=path.join(f.dir,W+'.json');
  const rolloutPath=JSON.parse(fs.readFileSync(file)).rolloutPath;
  const saved=()=>JSON.parse(fs.readFileSync(path.join(path.dirname(rolloutPath),'state','doorbell.json'))).agents[W];
  assert.equal(saved().receiptFile,rolloutPath);
  fs.writeFileSync(rolloutPath,JSON.stringify({type:'session_meta',payload:{id:X}})+'\n');
  await assert.rejects(request(),error=>error.status===400);
  assert.equal(saved().sessionId,W);
});

test('codex-headless-wake exits with BUSY_EXIT_CODE (4) and NATIVE_WRITER_BUSY when worker is busy', async (t) => {
  const { spawnSync } = require('node:child_process');
  const wakeMod = require(path.join(PLUGS, 'codex-headless-wake.cjs'));
  assert.equal(wakeMod.BUSY_EXIT_CODE, 4);

  const hooks = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-hooks-busy-'));
  t.after(() => fs.rmSync(hooks, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(hooks, 'nlc-agentmail-desktop-ingress.cjs'),
    'module.exports={async launchHeadless(){throw Object.assign(new Error("worker already running; mail remains queued"),{code:"NATIVE_WRITER_BUSY"});}};',
  );

  await assert.rejects(
    wakeMod.wake({ packet: { agentId: W, message: 'queued work' }, hooksDir: hooks }),
    (err) => err.code === 'NATIVE_WRITER_BUSY' && err.notSubmitted === true && err.busy === true,
  );

  const res = spawnSync(process.execPath, [path.join(PLUGS, 'codex-headless-wake.cjs')], {
    input: JSON.stringify({ agentId: W, message: 'queued work' }),
    encoding: 'utf8',
    env: { ...process.env, NLC_DESKTOP_HOOKS_DIR: hooks },
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(res.status, 4, 'CLI exit code must be 4 (BUSY_EXIT_CODE)');
  assert.match(res.stderr, /NATIVE_WRITER_BUSY/);
});