'use strict';
// NN2-2026-12-17-02: antigravity-plug toNodeEvent forwards transcript_path across lifecycle events
// and stop_hook_active + last_assistant_message on Stop so Node hooks receive Antigravity's Stop state.
const test = require('node:test');
const assert = require('node:assert/strict');
const plug = require('../../packages/nlc-central-transport/plugs/antigravity-plug.cjs');

const CONV_ID = '370a1d51-3a9f-47b6-8600-c4ec9920a645';

test('Stop with native Antigravity payload maps transcript_path and stop_hook_active: true', () => {
  const res = plug.toNodeEvent('Stop', {
    conversationId: CONV_ID,
    cwd: 'C:\\workspace\\proj',
    modelName: 'gemini-3-pro',
    transcriptPath: 'C:\\Users\\User\\.gemini\\antigravity\\brain\\conv\\transcript.jsonl',
    continuationActive: true,
  });
  assert.equal(res.port, 'Stop');
  assert.equal(res.input.hook_event_name, 'Stop');
  assert.equal(res.input.session_id, CONV_ID);
  assert.equal(res.input.cwd, 'C:\\workspace\\proj');
  assert.equal(res.input.model, 'gemini-3-pro');
  assert.equal(res.input.transcript_path, 'C:\\Users\\User\\.gemini\\antigravity\\brain\\conv\\transcript.jsonl');
  assert.equal(res.input.stop_hook_active, true);
  assert.equal('last_assistant_message' in res.input, false);
  assert.deepEqual(res.host, { NLC_AGENT_ID: CONV_ID, NLC_SESSION_ID: CONV_ID });
});

test('Stop with transcript_path, continuationActive: false, and camelCase lastAssistantMessage maps all fields', () => {
  const res = plug.toNodeEvent('Stop', {
    conversationId: CONV_ID,
    transcript_path: '/tmp/transcript.jsonl',
    continuationActive: false,
    lastAssistantMessage: 'final reply',
  });
  assert.equal(res.port, 'Stop');
  assert.equal(res.input.transcript_path, '/tmp/transcript.jsonl');
  assert.equal(res.input.stop_hook_active, false);
  assert.equal(res.input.last_assistant_message, 'final reply');
});

test('Stop preserves snake_case last_assistant_message and stop_hook_active: true verbatim', () => {
  const res = plug.toNodeEvent('Stop', {
    session_id: CONV_ID,
    stop_hook_active: true,
    last_assistant_message: '  exact reply text\n',
  });
  assert.equal(res.port, 'Stop');
  assert.equal(res.input.session_id, CONV_ID);
  assert.equal(res.input.stop_hook_active, true);
  assert.equal(res.input.last_assistant_message, '  exact reply text\n');
  assert.equal('transcript_path' in res.input, false);
});

test('Stop supports camelCase stopHookActive and ignores empty or non-string last_assistant_message / transcriptPath', () => {
  const res = plug.toNodeEvent('Stop', {
    conversationId: CONV_ID,
    stopHookActive: true,
    transcriptPath: '',
    lastAssistantMessage: '',
    last_assistant_message: 42,
  });
  assert.equal(res.input.stop_hook_active, true);
  assert.equal('transcript_path' in res.input, false);
  assert.equal('last_assistant_message' in res.input, false);
});

test('PreInvocation and PostCompaction preserve transcript_path without breaking prompt or other fields', () => {
  const pre = plug.toNodeEvent('PreInvocation', {
    conversationId: CONV_ID,
    cwd: '/repo',
    modelName: 'claude-opus',
    invocationNum: 2,
    lastUserInput: 'hello world',
    transcriptPath: '/tmp/pre.jsonl',
  });
  assert.equal(pre.port, 'UserPromptSubmit');
  assert.equal(pre.input.hook_event_name, 'UserPromptSubmit');
  assert.equal(pre.input.session_id, CONV_ID);
  assert.equal(pre.input.cwd, '/repo');
  assert.equal(pre.input.model, 'claude-opus');
  assert.equal(pre.input.invocationNum, 2);
  assert.equal(pre.input.prompt, 'hello world');
  assert.equal(pre.input.transcript_path, '/tmp/pre.jsonl');
  assert.equal('stop_hook_active' in pre.input, false);

  const post = plug.toNodeEvent('PostCompaction', {
    conversationId: CONV_ID,
    transcriptPath: '/tmp/post.jsonl',
  });
  assert.equal(post.port, 'PostCompaction');
  assert.equal(post.input.hook_event_name, 'PostCompaction');
  assert.equal(post.input.session_id, CONV_ID);
  assert.equal(post.input.transcript_path, '/tmp/post.jsonl');
  assert.equal('stop_hook_active' in post.input, false);
});
