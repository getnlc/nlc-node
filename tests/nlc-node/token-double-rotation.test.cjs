'use strict';
// REPA-2026-11-23-09: two renewals inside one grace (an answer that never reached the computer, asked again) must not strand
// a computer that still holds the first token: every token handed out in the last grace stays good.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '../..');
test('a token rotated twice inside one grace still signs in until its own grace ends', { skip: require('./old-server-copy.cjs') }, async () => {
  const { createNodeBackend, PREVIOUS_TOKEN_GRACE_MS } = await import(pathToFileURL(path.join(root, 'ui/lib/node-backend.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-rot-'));
  let t = 1_800_000_000_000;
  const backend = createNodeBackend({ dataFile: path.join(dir, 'node-machines.json'), now: () => t });
  const made = backend.createPairingCode('owner');
  const code = typeof made === 'string' ? made : made.code;
  const first = backend.exchangeCode({ code, machineName: 'PC', os: 'win32', version: '0.1.0' });
  const T0 = first.token;
  const r1 = backend.refreshToken(T0);
  t += 5 * 60 * 1000; // the answer never arrived; five minutes later the Node asks again with T0
  const r2 = backend.refreshToken(T0);
  assert.ok(r1 && r2 && r1.token !== r2.token);
  t += 60 * 1000;
  assert.equal(backend.hasMachine(first.machineId), true, 'the NLC still holds this computer');
  assert.equal(backend.hasMachine('not-a-machine'), false, 'and does not hold one it never paired');
  assert.ok(backend.authenticate(first.machineId, r2.token), 'the newest token signs in');
  assert.ok(backend.authenticate(first.machineId, r1.token), 'the token before the newest signs in');
  assert.ok(backend.authenticate(first.machineId, T0), 'the original token is still inside its grace and signs in');
  t += PREVIOUS_TOKEN_GRACE_MS;
  assert.equal(backend.authenticate(first.machineId, T0), null, 'after its grace the original token is refused');
  assert.ok(backend.authenticate(first.machineId, r2.token), 'the newest token still signs in');
});
