'use strict';
// NN2-2026-12-05-01 (REPA-2026-12-05-41 plan v15, gates G1 and G3): how a Kimi conversation is found and woken by NLC Node's Doorbell.
// A worker is one Kimi conversation; this computer's registration for it (gateway-runtime/kimi-agent-bindings/<conversation id>.json)
// says it is switched on. The Doorbell runs this file with the wake packet on stdin ({agentId, message, metadata}). It hands the message
// to the Kimi app's own local runner control through the registration reader that sits beside this computer's local mail files
// (local-agentmail/kimi.cjs: conversations.send when idle, conversations.steer while a turn is running). It has no requires beyond
// Node's own, so the plug can write it to disk for a real node program to run. It exits 0 only when the app accepted the message;
// exit 1 means nothing was submitted, exit 3 means submission outcome is uncertain.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function bindingsDir({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_KIMI_BINDINGS_DIR || path.join(homeDir, '.codex', 'gateway-runtime', 'kimi-agent-bindings');
}
function readerDirOf({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_KIMI_READER_DIR || path.join(homeDir, '.codex', 'local-agentmail');
}

// The Kimi conversations switched on on this computer, one row per conversation. A registration that is off, names another runtime or
// another conversation than its own file, or is not a conversation id is not offered, so Central never holds a mail capability for a
// worker that cannot be woken.
function listAgents({ homeDir = os.homedir(), env = process.env } = {}) {
  const dir = bindingsDir({ homeDir, env });
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const rows = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || !UUID.test(name.slice(0, -5))) continue;
    let binding;
    try { binding = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    const id = name.slice(0, -5);
    if (!binding || binding.runtime !== 'kimi' || binding.enabled !== true || binding.agentId !== id || binding.conversationId !== id) continue;
    const rawRecord = typeof binding.kernelRecordsPath === 'string' ? binding.kernelRecordsPath : binding.transcriptPath;
    const receiptFile = typeof rawRecord === 'string' && path.isAbsolute(rawRecord) && rawRecord.endsWith('.jsonl') ? rawRecord : null;
    rows.push({
      agentId: id,
      sessionId: id,
      ...(receiptFile ? { receiptFile } : {}),
      ...(typeof binding.name === 'string' && binding.name.trim() ? { displayName: binding.name.trim().slice(0, 200) } : {}),
    });
  }
  return rows;
}

function refuse(message) { return Object.assign(new Error(message), { notSubmitted: true }); }

async function wake({ packet, reader, readerDir = readerDirOf(), env = process.env } = {}) {
  if (!packet || typeof packet.agentId !== 'string' || !packet.agentId || typeof packet.message !== 'string' || !packet.message) {
    throw refuse('The wake packet needs the agent id and the message.');
  }
  if (!reader) {
    try { reader = require(path.join(readerDir, 'kimi.cjs')); }
    catch { throw refuse('This computer has no Kimi registration reader to wake the worker with.'); }
  }
  let binding;
  try {
    binding = env && typeof env.NLC_KIMI_BINDINGS_DIR === 'string' && env.NLC_KIMI_BINDINGS_DIR
      ? await reader.binding(packet.agentId, { registrations: env.NLC_KIMI_BINDINGS_DIR })
      : await reader.binding(packet.agentId);
  } catch (error) {
    throw refuse(String(error && error.message || 'The worker has no usable Kimi registration.').slice(0, 300));
  }
  const steerId = packet.metadata && typeof packet.metadata === 'object'
    ? (typeof packet.metadata.marker === 'string' && packet.metadata.marker ? packet.metadata.marker
      : typeof packet.metadata.filename === 'string' && packet.metadata.filename ? packet.metadata.filename : null)
    : null;
  try {
    return await reader.deliver(binding, packet.message, steerId ? { id: steerId } : {});
  } catch (error) {
    if (error && error.notSubmitted === undefined) error.notSubmitted = false;
    throw error;
  }
}

async function main() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  let packet;
  try { packet = JSON.parse(text); } catch { process.stderr.write('The wake packet is not JSON.\n'); process.exit(2); }
  try { await wake({ packet }); process.exit(0); }
  catch (error) {
    process.stderr.write(String(error && error.message || error).slice(0, 400) + '\n');
    process.exit(error && error.notSubmitted === false ? 3 : 1);
  }
}

module.exports = { listAgents, wake, bindingsDir, readerDirOf };
if (require.main === module) main();
