'use strict';
// antigravity-plug toNodeEvent forwards transcript_path across lifecycle events
// and stop_hook_active + last_assistant_message on Stop so Node hooks receive Antigravity's Stop state.
const test = require('node:test');
const assert = require('node:assert/strict');
const plug = require('../../packages/nlc-central-transport/plugs/antigravity-plug.cjs');

const CONV_ID = '11111111-1111-4111-8111-111111111111';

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

test('fromNodeOutput stashes PreToolUse additionalContext and drains it on PreInvocation (invocationNum 0 and >0), while preserving deny and empty follow-up', (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plug-ctx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(typeof plug.stashPendingContext, 'function');
  assert.equal(typeof plug.drainPendingContext, 'function');

  // 1) PreToolUse deny returns deny without stashing.
  const denied = plug.fromNodeOutput(
    'PreToolUse',
    { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'policy blocked', additionalContext: 'do not stash' } },
    { conversationId: CONV_ID },
    { pendingContextDir: dir },
  );
  assert.deepEqual(denied, { decision: 'deny', reason: 'policy blocked' });
  assert.equal(plug.drainPendingContext(CONV_ID, { pendingContextDir: dir }), '');

  // 2) PreToolUse allow with additionalContext stashes cleanly and returns schema-valid { decision: 'allow' }.
  const allowed = plug.fromNodeOutput(
    'PreToolUse',
    { hookSpecificOutput: { permissionDecision: 'allow', additionalContext: 'Mid-turn memo from PreToolUse' } },
    { conversationId: CONV_ID },
    { pendingContextDir: dir },
  );
  assert.deepEqual(allowed, { decision: 'allow' });

  // 3) PreInvocation invocationNum: 1 drains and injects stashed PreToolUse context!
  const drainedOnFollowUp = plug.fromNodeOutput(
    'PreInvocation',
    { hookSpecificOutput: { additionalContext: 'Turn-0 bootstrap that should not repeat' } },
    { conversationId: CONV_ID, invocationNum: 1 },
    { pendingContextDir: dir },
  );
  assert.deepEqual(drainedOnFollowUp, {
    injectSteps: [{ systemMessage: { systemMessage: 'Mid-turn memo from PreToolUse' } }],
  });

  // 4) Subsequent PreInvocation invocationNum: 1 with no stashed context and no midTurn flag returns {}.
  const emptyFollowUp = plug.fromNodeOutput(
    'PreInvocation',
    { hookSpecificOutput: { additionalContext: 'Turn-0 bootstrap that should not repeat' } },
    { conversationId: CONV_ID, invocationNum: 1 },
    { pendingContextDir: dir },
  );
  assert.deepEqual(emptyFollowUp, {});

  // 5) Explicit midTurn: true on PreInvocation invocationNum: 2 injects mid-turn context.
  const explicitMidTurn = plug.fromNodeOutput(
    'PreInvocation',
    { midTurn: true, additionalContext: 'Direct mid-turn alert' },
    { conversationId: CONV_ID, invocationNum: 2 },
    { pendingContextDir: dir },
  );
  assert.deepEqual(explicitMidTurn, {
    injectSteps: [{ systemMessage: { systemMessage: 'Direct mid-turn alert' } }],
  });

  // 6) PreInvocation invocationNum: 0 merges stashed PreToolUse context with Central additionalContext via artifactDirectoryPath.
  const artDir = path.join(dir, 'artifacts');
  fs.mkdirSync(artDir, { recursive: true });
  plug.fromNodeOutput(
    'PreToolUse',
    { additionalContext: 'Stashed before turn 0' },
    { conversationId: CONV_ID, artifactDirectoryPath: artDir },
  );
  const mergedTurn0 = plug.fromNodeOutput(
    'PreInvocation',
    { hookSpecificOutput: { additionalContext: 'Central turn-0 context' } },
    { conversationId: CONV_ID, invocationNum: 0, artifactDirectoryPath: artDir },
  );
  assert.deepEqual(mergedTurn0, {
    injectSteps: [{ systemMessage: { systemMessage: 'Stashed before turn 0\n\nCentral turn-0 context' } }],
  });

  // 7) Consume-once atomic drain: second drain returns '' and leaves zero leftover .claim/.tmp files.
  const atomicDir = path.join(dir, 'atomic');
  assert.equal(plug.stashPendingContext(CONV_ID, 'once-only-payload', { pendingContextDir: atomicDir }), true);
  assert.equal(plug.drainPendingContext(CONV_ID, { pendingContextDir: atomicDir }), 'once-only-payload');
  assert.equal(plug.drainPendingContext(CONV_ID, { pendingContextDir: atomicDir }), '');
  assert.deepEqual(fs.readdirSync(atomicDir), [], 'atomic drain must clean up claim/tmp files');

  // 8) UTF-8 boundary-safe tail clamping never splits multi-byte CJK/emoji into U+FFFD.
  const cjk = '你好世界🚀'.repeat(20);
  assert.equal(plug.stashPendingContext(CONV_ID, cjk, { pendingContextDir: dir, maxBytes: 17 }), true);
  const clamped = plug.drainPendingContext(CONV_ID, { pendingContextDir: dir });
  assert.ok(clamped.length > 0 && Buffer.byteLength(clamped, 'utf8') <= 17);
  assert.equal(clamped.includes('\uFFFD'), false, 'clamped UTF-8 tail must not contain replacement character U+FFFD');

  // 9) Symlink / non-file safety: refuse symlinked directory and non-regular target file without following or deleting.
  const realTargetDir = path.join(dir, 'real-target');
  fs.mkdirSync(realTargetDir, { recursive: true });
  const symlinkDir = path.join(dir, 'link-dir');
  fs.symlinkSync(realTargetDir, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(plug.stashPendingContext(CONV_ID, 'must refuse dir symlink', { pendingContextDir: symlinkDir }), false);
  assert.equal(plug.drainPendingContext(CONV_ID, { pendingContextDir: symlinkDir }), '');
  assert.deepEqual(fs.readdirSync(realTargetDir), [], 'symlinked dir target must remain untouched');

  // Non-regular target path at <convId>.json (e.g. directory) is refused cleanly with no orphan .tmp files.
  const nonFileDir = path.join(dir, 'non-file-dir');
  fs.mkdirSync(path.join(nonFileDir, CONV_ID + '.json'), { recursive: true });
  assert.equal(plug.stashPendingContext(CONV_ID, 'must refuse non-file target', { pendingContextDir: nonFileDir }), false);
  assert.equal(plug.drainPendingContext(CONV_ID, { pendingContextDir: nonFileDir }), '');
  assert.deepEqual(fs.readdirSync(nonFileDir), [CONV_ID + '.json'], 'must not leave orphan .tmp files');

  // File symlink check (when OS permits creating file symlinks).
  const fileLinkDir = path.join(dir, 'file-link-dir');
  fs.mkdirSync(fileLinkDir, { recursive: true });
  const secretFile = path.join(dir, 'outside.json');
  fs.writeFileSync(secretFile, JSON.stringify({ text: 'secret', updatedAt: Date.now() }));
  const fileLinkPath = path.join(fileLinkDir, CONV_ID + '.json');
  let createdFileSymlink = false;
  try {
    fs.symlinkSync(secretFile, fileLinkPath, 'file');
    createdFileSymlink = true;
  } catch { /* Windows without Developer Mode may disallow file symlinks */ }
  if (createdFileSymlink) {
    assert.equal(plug.stashPendingContext(CONV_ID, 'must refuse file symlink', { pendingContextDir: fileLinkDir }), false);
    assert.equal(plug.drainPendingContext(CONV_ID, { pendingContextDir: fileLinkDir }), '');
    assert.equal(JSON.parse(fs.readFileSync(secretFile, 'utf8')).text, 'secret', 'symlink target file must stay untouched');
  }
});
