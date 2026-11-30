'use strict';
// BUIL-2026-11-29-10 P3: how a Claude desktop agent is woken by NLC Node's Doorbell. The Doorbell runs this file with the wake packet on stdin
// ({agentId, message, metadata}). It hands the message to the session the agent is linked to now, through the desktop host adapter that is installed
// beside the computer's Claude desktop hooks (claude-agent-link and claude-desktop-agentmail). It has no requires beyond Node's own, so the plug can
// write it to disk for a real node program to run. It exits 0 only when the host accepted the message; any other exit means nothing was submitted.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function bindingsDir({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_CLAUDE_BINDINGS_DIR || path.join(homeDir, '.codex', 'gateway-runtime', 'claude-agent-bindings');
}
function hooksDirOf({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_DESKTOP_HOOKS_DIR || path.join(homeDir, '.codex', 'hooks');
}

// The enabled Claude desktop agents on this computer, one row per agent.
function listAgents({ homeDir = os.homedir(), env = process.env } = {}) {
  let names = [];
  try { names = fs.readdirSync(bindingsDir({ homeDir, env })); } catch { return []; }
  const rows = new Map();
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || !UUID.test(name.slice(0, -5))) continue;
    let binding;
    try { binding = JSON.parse(fs.readFileSync(path.join(bindingsDir({ homeDir, env }), name), 'utf8')); } catch { continue; }
    // A file is named by a session (its own agent) or by a permanent agent id (it then names the live session now linked to that agent).
    const named = name.slice(0, -5);
    if (!binding || binding.enabled !== true || !UUID.test(String(binding.sessionId || '')) || !UUID.test(String(binding.agentId || '')) || (binding.sessionId !== named && binding.agentId !== named)) continue;
    if (rows.has(binding.agentId)) continue;
    // The agent's own conversation record: the Node signs for a post when its marker is written there.
    const receiptFile = typeof binding.transcriptPath === 'string' && path.isAbsolute(binding.transcriptPath) && binding.transcriptPath.endsWith('.jsonl') ? binding.transcriptPath : null;
    rows.set(binding.agentId, { agentId: binding.agentId, sessionId: binding.sessionId, ...(receiptFile ? { receiptFile } : {}), ...(typeof binding.name === 'string' && binding.name.trim() ? { displayName: binding.name.trim().slice(0, 200) } : {}) });
  }
  return [...rows.values()];
}

function refuse(message) { return Object.assign(new Error(message), { notSubmitted: true }); }

async function wake({ packet, hooksDir = hooksDirOf() } = {}) {
  if (!packet || typeof packet.agentId !== 'string' || typeof packet.message !== 'string' || !packet.message) throw refuse('The wake packet needs the agent id and the message.');
  let link, adapter;
  try {
    link = require(path.join(hooksDir, 'claude-agent-link.cjs'));
    adapter = require(path.join(hooksDir, 'claude-desktop-agentmail.cjs'));
  } catch { throw refuse('This computer has no Claude desktop host adapter to wake the agent with.'); }
  let binding;
  try { binding = link.resolve(packet.agentId); } catch { binding = null; }
  if (!binding || binding.enabled !== true) throw refuse('The agent has no live Claude desktop session.');
  try { return await adapter.deliver(binding, packet.message); }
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

module.exports = { listAgents, wake, bindingsDir, hooksDirOf };
if (require.main === module) main();
