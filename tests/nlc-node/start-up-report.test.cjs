'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

// HF-2026-11-14-07: the server keeps how a Node says it started when it signs in.
test('the start-up report a Node sends at sign-in is kept on its machine record', { skip: require('./old-server-copy.cjs') }, async () => {
  const { createNodeBackend } = await import('../../ui/lib/node-backend.js');
  const dataFile = path.join(os.tmpdir(), `node-startup-${process.pid}-${Date.now()}.json`);
  const backend = createNodeBackend({ dataFile });
  const { code } = backend.createPairingCode('owner');
  const paired = backend.exchangeCode({ code, machineName: 'PC', os: 'win32', version: '1' });
  const ws = { readyState: 1, send() {}, close() {} };
  backend.attach(paired.machineId, ws, { version: '1', startup: { how: 'supervised', userStoppedWas: true, userStoppedCleared: true, task: 'registered', at: '2026-11-15T00:00:00.000Z', bootAt: '2026-11-14T23:59:00.000Z', junk: 'x'.repeat(500) } });
  const machine = backend.authenticate(paired.machineId, paired.token);
  assert.equal(machine.startup.how, 'supervised');
  assert.equal(machine.startup.userStoppedCleared, true);
  assert.equal(machine.startup.task, 'registered');
  assert.equal(machine.startup.junk, undefined);
});
