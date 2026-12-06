'use strict';
// REPA-2026-12-06-18 / NN2-2026-12-06-01: how an Antigravity worker is found and woken by NLC Node's Doorbell. A worker is one Antigravity conversation; this
// computer's registration for it (gateway-runtime/antigravity-agent-bindings/<conversation id>.json) says it is switched on. The Doorbell runs this file with
// the wake packet on stdin ({agentId, message, metadata}). It hands the message to the Antigravity app's own send-message, through the registration reader
// that sits beside this computer's local mail files (local-agentmail/antigravity.cjs: it finds the running app, wakes an idle conversation and queues into a
// busy one). It has no requires beyond Node's own, so the plug can write it to disk for a real node program to run. It exits 0 only when the app accepted
// the message; any other exit means nothing was submitted.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function bindingsDir({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_BINDINGS_DIR || path.join(homeDir, '.codex', 'gateway-runtime', 'antigravity-agent-bindings');
}
function readerDirOf({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_READER_DIR || path.join(homeDir, '.codex', 'local-agentmail');
}

// The Antigravity workers switched on on this computer, one row per worker. A registration that is off, names another runtime or another conversation than
// its own file, or is not a conversation id is not offered, so Central never holds a mail capability for a worker that cannot be woken.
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
    if (!binding || binding.runtime !== 'antigravity' || binding.enabled !== true || binding.agentId !== id || binding.conversationId !== id) continue;
    rows.push({ agentId: id, sessionId: id, ...(typeof binding.name === 'string' && binding.name.trim() ? { displayName: binding.name.trim().slice(0, 200) } : {}) });
  }
  return rows;
}

function refuse(message) { return Object.assign(new Error(message), { notSubmitted: true }); }

async function wake({ packet, reader, readerDir = readerDirOf() } = {}) {
  if (!packet || typeof packet.agentId !== 'string' || typeof packet.message !== 'string' || !packet.message) throw refuse('The wake packet needs the agent id and the message.');
  if (!reader) {
    try { reader = require(path.join(readerDir, 'antigravity.cjs')); } catch { throw refuse('This computer has no Antigravity registration reader to wake the worker with.'); }
  }
  let binding;
  try { binding = await reader.binding(packet.agentId); } catch (error) { throw refuse(String(error && error.message || 'The worker has no usable Antigravity registration.').slice(0, 300)); }
  try { return await reader.deliver(binding, packet.message); }
  catch (error) { if (error && error.notSubmitted === undefined) error.notSubmitted = false; throw error; }
}

async function main() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  let packet;
  try { packet = JSON.parse(text); } catch { process.stderr.write('The wake packet is not JSON.\n'); process.exit(2); }
  try { await wake({ packet }); process.exit(0); }
  catch (error) { process.stderr.write(String(error && error.message || error).slice(0, 400) + '\n'); process.exit(error && error.notSubmitted === false ? 3 : 1); }
}

module.exports = { listAgents, wake, bindingsDir, readerDirOf };
if (require.main === module) main();
