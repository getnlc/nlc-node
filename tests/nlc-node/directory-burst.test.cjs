'use strict';
// The owner's PC, 30 Nov 2026: with 35 agents the receiver asked the Doorbell for its list once per post and per agent check, and every ask re-read the plug's agents
// (35 binding files), so a history pass of thousands of posts burned a core. A burst of asks is answered from one read of the plug. No timer: the first ask after the
// short window reads again, and a register or ring always sees fresh data.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createDesktopAgentSync } = require('../../lib/nlc-node/desktop-agents.cjs');
const { createDoorbell } = require('../../lib/nlc-node/doorbell.cjs');
const A = '11111111-1111-4111-8111-111111111111';

test('a burst of list asks reads the plug\'s agents once; ring and a later ask read again', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-burst-')); t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs'); fs.mkdirSync(plugs);
  const counter = path.join(base, 'reads.txt'); fs.writeFileSync(counter, '0');
  fs.writeFileSync(path.join(plugs, 'fake-plug.cjs'), 'const fs=require("node:fs");module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(path.join(base, 'cfg')) + ',installerArgs:()=>[],agents:()=>{fs.writeFileSync(' + JSON.stringify(counter) + ',String(Number(fs.readFileSync(' + JSON.stringify(counter) + ',"utf8"))+1));return [{agentId:"' + A + '",command:process.execPath,args:["wake"]}];}}};');
  const stateRoot = path.join(base, 'state'); fs.mkdirSync(stateRoot);
  const raw = createDoorbell({ stateRoot });
  let now = 1000;
  const sync = createDesktopAgentSync({ doorbell: raw, homeDir: base, plugsDirs: [plugs], stateRoot, now: () => now });
  const bell = sync.wrap(raw);
  const reads = () => Number(fs.readFileSync(counter, 'utf8'));
  for (let i = 0; i < 200; i++) assert.equal(bell.list().length, 1);
  assert.equal(reads(), 1, 'one read of the plug for 200 asks');
  now += 5000;
  bell.list(); assert.equal(reads(), 2, 'a later ask reads again');
  bell.ring({ agentId: A, message: 'x' }).catch(() => {}); assert.equal(reads(), 3, 'a ring reads fresh');
});
