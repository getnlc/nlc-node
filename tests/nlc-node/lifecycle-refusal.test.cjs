'use strict';
// a caller that sends the Node a wrong event gets a plain refusal, and nothing is run.
// The Node names no runtime, so the refusal names the five hook ports a plug may use.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');

async function runningConnector(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-lifecycle-refusal-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const ran = [];
  const connector = createCentralConnector({
    homeDir,
    env: {},
    plugNames: [],
    disableMail: true,
    disableWatchdog: true,
    execute: async (event) => { ran.push(event); return { exitCode: 0, stdout: '{}' }; },
  });
  await connector.descriptor.create().start();
  return { connector, ran };
}

test('a plug that sends an event no port takes is refused in plain words and nothing runs', async (t) => {
  const { connector, ran } = await runningConnector(t);
  await assert.rejects(connector.service.handleLifecycle({ plug: 'other', input: {} }),
    (error) => error.status === 400 && /five hook ports.*UserPromptSubmit/i.test(error.message));
  assert.equal(ran.length, 0);
});

test('a malformed plug name is refused and nothing runs', async (t) => {
  const { connector, ran } = await runningConnector(t);
  await assert.rejects(connector.service.handleLifecycle({ plug: 'Bad Name', input: { hook_event_name: 'Stop' } }), (error) => error.status === 400);
  assert.equal(ran.length, 0);
});
