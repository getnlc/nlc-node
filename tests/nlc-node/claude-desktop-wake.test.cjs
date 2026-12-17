'use strict';
// BUIL-2026-11-29-10 P3 (the PC): the Claude desktop plug lists the computer's Claude desktop agents and gives the Doorbell the command that wakes one:
// the desktop host's own submit (claude-desktop-agentmail deliver) on the session the agent is linked to now.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const wakeModule = require('../../packages/nlc-central-transport/plugs/claude-desktop-wake.cjs');
const plug = require('../../packages/nlc-central-transport/plugs/claude-plug.cjs');
const A = '11111111-1111-4111-8111-111111111111', S = '33333333-3333-4333-8333-333333333333';
function home(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-wake-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }
function bindings(dir, rows) {
  const root = path.join(dir, '.codex', 'gateway-runtime', 'claude-agent-bindings'); fs.mkdirSync(root, { recursive: true });
  for (const row of rows) fs.writeFileSync(path.join(root, row.sessionId + '.json'), JSON.stringify(row));
}
test('listAgents names each enabled Claude desktop agent once, with its session and name', t => {
  const dir = home(t);
  bindings(dir, [{ provider: 'claude-desktop', sessionId: S, agentId: A, name: 'Alpha', enabled: true }, { sessionId: 'not-a-uuid', agentId: A, enabled: true },
    { sessionId: '44444444-4444-4444-8444-444444444444', agentId: '55555555-5555-4555-8555-555555555555', enabled: false }]);
  assert.deepEqual(wakeModule.listAgents({ homeDir: dir, env: {} }), [{ agentId: A, sessionId: S, displayName: 'Alpha' }]);
});
test('wake submits the message to the session the agent is linked to now, through the desktop host adapter', async t => {
  const dir = home(t), hooks = path.join(dir, 'hooks'); fs.mkdirSync(hooks); const log = path.join(dir, 'log.json');
  fs.writeFileSync(path.join(hooks, 'claude-agent-link.cjs'), 'module.exports={resolve:id=>({agentId:id,sessionId:' + JSON.stringify(S) + ',enabled:true})};');
  fs.writeFileSync(path.join(hooks, 'claude-desktop-agentmail.cjs'), 'const fs=require("node:fs");module.exports={deliver:async(b,m)=>{fs.writeFileSync(' + JSON.stringify(log) + ',JSON.stringify({b,m}));return {submitted:true};}};');
  const done = await wakeModule.wake({ packet: { agentId: A, message: 'hello' }, hooksDir: hooks });
  assert.equal(done.submitted, true);
  const seen = JSON.parse(fs.readFileSync(log, 'utf8')); assert.equal(seen.m, 'hello'); assert.equal(seen.b.sessionId, S);
});
test('wake refuses, with nothing submitted, an agent with no live binding or a computer with no desktop host adapter', async t => {
  const dir = home(t), hooks = path.join(dir, 'hooks'); fs.mkdirSync(hooks);
  await assert.rejects(wakeModule.wake({ packet: { agentId: A, message: 'x' }, hooksDir: hooks }), error => error.notSubmitted === true);
  fs.writeFileSync(path.join(hooks, 'claude-agent-link.cjs'), 'module.exports={resolve:()=>null};');
  fs.writeFileSync(path.join(hooks, 'claude-desktop-agentmail.cjs'), 'module.exports={deliver:async()=>{throw new Error("must not run")}};');
  await assert.rejects(wakeModule.wake({ packet: { agentId: A, message: 'x' }, hooksDir: hooks }), error => error.notSubmitted === true);
});
test('the plug hands the Doorbell a wake command: a real node program running a script it has written to disk', t => {
  const dir = home(t), state = path.join(dir, 'state'); bindings(dir, [{ sessionId: S, agentId: A, name: 'Alpha', enabled: true }]);
  const rows = plug.desktop.agents({ homeDir: dir, env: { NLC_WAKE_NODE: process.execPath }, stateRoot: state });
  assert.equal(rows.length, 1); assert.equal(rows[0].agentId, A); assert.equal(rows[0].command, process.execPath);
  assert.ok(path.isAbsolute(rows[0].args[0]) && fs.existsSync(rows[0].args[0]), 'the script is on disk');
  assert.equal(plug.desktop.agents({ homeDir: dir, env: { NLC_WAKE_NODE: '', PATH: '', NLC_WAKE_NODE_PLACES: '' }, stateRoot: state }).length, 0, 'no node program: nothing registered');
});
test('while the old mail lane still serves this computer, only the agents named in the allow file are on the Doorbell; with the old lane off, all are', t => {
  const dir = home(t), state = path.join(dir, 'state'), B = '66666666-6666-4666-8666-666666666666', T = '77777777-7777-4777-8777-777777777777';
  bindings(dir, [{ sessionId: S, agentId: A, name: 'Alpha', enabled: true }, { sessionId: T, agentId: B, name: 'Beta', enabled: true }]);
  const flag = (value) => { const env = path.join(dir, '.codex', 'hooks', 'nlc-central-runtime'); fs.mkdirSync(env, { recursive: true }); fs.writeFileSync(path.join(env, 'runtime-env.json'), JSON.stringify(value === null ? {} : { NLC_AGENTMAIL_PHASE1_ENABLED: value })); };
  const ids = () => plug.desktop.agents({ homeDir: dir, env: { NLC_WAKE_NODE: process.execPath }, stateRoot: state }).map(row => row.agentId).sort();
  flag('1'); assert.deepEqual(ids(), [], 'the old lane is on and nobody is named: nobody is on the Doorbell, so no mail is delivered twice');
  fs.mkdirSync(path.join(state, 'doorbell'), { recursive: true }); fs.writeFileSync(path.join(state, 'doorbell', 'allow.json'), JSON.stringify({ agents: [B] }));
  assert.deepEqual(ids(), [B], 'only the named agent');
  flag('0'); assert.deepEqual(ids(), [A, B].sort(), 'old lane off: every agent');
  flag(null); assert.deepEqual(ids(), [A, B].sort(), 'no old lane at all: every agent');
});
test('an agent whose binding file is named by its permanent agent id (and holds the live session) is listed once, by that id', t => {
  const dir = home(t), P = '88888888-8888-4888-8888-888888888888';
  const root = path.join(dir, '.codex', 'gateway-runtime', 'claude-agent-bindings'); fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, P + '.json'), JSON.stringify({ sessionId: S, agentId: P, name: 'Lead', enabled: true }));
  fs.writeFileSync(path.join(root, P + '.state.json'), JSON.stringify({ anything: true }));
  fs.writeFileSync(path.join(root, S + '.json'), JSON.stringify({ sessionId: S, agentId: S, name: 'Claude Lead', enabled: true }));
  assert.deepEqual(wakeModule.listAgents({ homeDir: dir, env: {} }).map(row => row.agentId).sort(), [P, S].sort());
});

// Lead 30 Nov 2026: turning the old lane off for Claude is a per-runtime setting in the same file as the global flag; the global flag stays on for Codex.
test('with the old lane still on globally but off for Claude, every Claude agent is on the Doorbell', t => {
  const dir = home(t), state = path.join(dir, 'state'), B = '66666666-6666-4666-8666-666666666666', T = '77777777-7777-4777-8777-777777777777';
  bindings(dir, [{ sessionId: S, agentId: A, name: 'Alpha', enabled: true }, { sessionId: T, agentId: B, name: 'Beta', enabled: true }]);
  const env = path.join(dir, '.codex', 'hooks', 'nlc-central-runtime'); fs.mkdirSync(env, { recursive: true });
  const write = (value) => fs.writeFileSync(path.join(env, 'runtime-env.json'), JSON.stringify(value));
  const ids = () => plug.desktop.agents({ homeDir: dir, env: { NLC_WAKE_NODE: process.execPath }, stateRoot: state }).map(row => row.agentId).sort();
  write({ NLC_AGENTMAIL_PHASE1_ENABLED: '1' }); assert.deepEqual(ids(), [], 'old lane on for everyone and nobody named');
  write({ NLC_AGENTMAIL_PHASE1_ENABLED: '1', NLC_AGENTMAIL_PHASE1_CLAUDE_ENABLED: '0' }); assert.deepEqual(ids(), [A, B].sort(), 'off for Claude: every Claude agent');
  write({ NLC_AGENTMAIL_PHASE1_ENABLED: '1', NLC_AGENTMAIL_PHASE1_CLAUDE_ENABLED: '1' }); assert.deepEqual(ids(), [], 'explicitly on for Claude');
});
