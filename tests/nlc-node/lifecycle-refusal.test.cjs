'use strict';
// BUIL-2026-11-29-10: a caller that sends the Node a wrong event gets a plain refusal, and nothing is run.
// The Node names no runtime, so the refusal names the five hook ports a plug may use.
const assert = require('node:assert/strict');
const test = require('node:test');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');

async function runningConnector() {
  const ran = [];
  const connector = createCentralConnector({ plugNames: [], execute: async (event) => { ran.push(event); return { exitCode: 0, stdout: '{}' }; } });
  await connector.descriptor.create().start();
  return { connector, ran };
}

test('a plug that sends an event no port takes is refused in plain words and nothing runs', async () => {
  const { connector, ran } = await runningConnector();
  await assert.rejects(connector.service.handleLifecycle({ plug: 'other', input: {} }),
    (error) => error.status === 400 && /five hook ports.*UserPromptSubmit/i.test(error.message));
  assert.equal(ran.length, 0);
});

test('a malformed plug name is refused and nothing runs', async () => {
  const { connector, ran } = await runningConnector();
  await assert.rejects(connector.service.handleLifecycle({ plug: 'Bad Name', input: { hook_event_name: 'Stop' } }), (error) => error.status === 400);
  assert.equal(ran.length, 0);
});
