'use strict';
// how an enrolled headless Codex worker is woken by NLC Node's Doorbell. The Doorbell runs this file with the wake packet on stdin
// ({agentId, message, metadata}). It hands the message to the computer's installed desktop ingress, which launches the worker's own session
// (launchHeadless: placement checked, one launch at a time, nothing submitted while the worker is busy). It has no requires beyond Node's own, so the plug can
// write it to disk for a real node program to run. It exits 0 only when the worker accepted the message; any other exit means nothing was submitted.
const os = require('node:os');
const path = require('node:path');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const BUSY_EXIT_CODE = 4;

function hooksDirOf({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_DESKTOP_HOOKS_DIR || path.join(homeDir, '.codex', 'hooks');
}
function refuse(message) { return Object.assign(new Error(message), { notSubmitted: true }); }

async function wake({ packet, hooksDir = hooksDirOf() } = {}) {
  if (!packet || !UUID.test(String(packet.agentId || '')) || typeof packet.message !== 'string' || !packet.message) throw refuse('The wake packet needs the agent id and the message.');
  let ingress;
  try { ingress = require(path.join(hooksDir, 'nlc-agentmail-desktop-ingress.cjs')); } catch { throw refuse('This computer has no desktop ingress to wake the worker with.'); }
  try { return await ingress.launchHeadless({ taskId: packet.agentId, agentId: packet.agentId, placement: 'cli' }, packet.message); }
  catch (error) {
    if (error && error.code === 'NATIVE_WRITER_BUSY') {
      error.notSubmitted = true;
      error.busy = true;
    } else if (error && error.notSubmitted === undefined) {
      error.notSubmitted = false;
    }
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
    const isBusy = Boolean(error && (error.code === 'NATIVE_WRITER_BUSY' || error.busy === true));
    let message = String(error && error.message || error);
    if (isBusy && !/\bNATIVE_WRITER_BUSY\b/.test(message)) message = 'NATIVE_WRITER_BUSY: ' + message;
    process.stderr.write(message.slice(0, 400) + '\n');
    process.exit(isBusy ? BUSY_EXIT_CODE : (error && error.notSubmitted === false ? 3 : 1));
  }
}

module.exports = { wake, hooksDirOf, BUSY_EXIT_CODE };
if (require.main === module) main();
