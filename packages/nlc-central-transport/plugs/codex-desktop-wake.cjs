'use strict';
// How a Codex Desktop chat is woken by NLC Node's Doorbell.
// The Doorbell runs this file with the wake packet on stdin ({agentId, message, metadata}).
// It delegates to codex-desktop-session.cjs (written beside it by codex-plug.cjs), using
// Codex Desktop's official app-tools IPC pipe with zero npm dependencies.
// Exit 0 = accepted, exit 1 = pre-submission refusal (notSubmitted: true),
// exit 2 = invalid packet JSON, exit 3 = post-submission uncertain outcome (notSubmitted: false).
const os = require('node:os');

function sessionModule() {
  return require('./codex-desktop-session.cjs');
}

function listAgents({ homeDir = os.homedir(), env = process.env, stateRoot } = {}) {
  const session = sessionModule();
  if (stateRoot) {
    try { session.refreshAnswers({ homeDir, env, stateRoot }); } catch (err) { if (err && err.transientBusy) throw err; }
  }
  return session.sessionAgents({ homeDir, env, stateRoot });
}

function refuse(message) {
  return Object.assign(new Error(message), { notSubmitted: true });
}

async function wake({ packet, homeDir = os.homedir(), env = process.env, stateRoot, platform = process.platform, fetchBindings, fetchImpl, connect, pipes, probeTimeoutMs, sendTimeoutMs, resolveTimeoutMs } = {}) {
  if (!packet || typeof packet.agentId !== 'string' || !packet.agentId || typeof packet.message !== 'string' || !packet.message) {
    throw refuse('The wake packet needs the agent id and the message.');
  }
  const session = sessionModule();
  const where = { homeDir, env, platform, stateRoot: stateRoot !== undefined ? stateRoot : env.NLC_NODE_STATE_ROOT };
  const options = {
    ...(fetchBindings ? { fetchBindings } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(connect ? { connect } : {}),
    ...(pipes ? { pipes } : {}),
    ...(probeTimeoutMs !== undefined ? { probeTimeoutMs } : {}),
    ...(sendTimeoutMs !== undefined ? { sendTimeoutMs } : {}),
    ...(resolveTimeoutMs !== undefined ? { resolveTimeoutMs } : {}),
  };
  return session.wakeAgent({ agentId: packet.agentId, message: packet.message }, where, options);
}

async function main() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  let packet;
  try { packet = JSON.parse(text); } catch {
    process.stderr.write('The wake packet is not JSON.\n');
    process.exit(2);
  }
  try {
    await wake({ packet });
    process.exit(0);
  } catch (error) {
    process.stderr.write(String(error && error.message || error).slice(0, 400) + '\n');
    process.exit(error && error.notSubmitted === false ? 3 : 1);
  }
}

module.exports = { listAgents, wake, main };
if (require.main === module) main();
