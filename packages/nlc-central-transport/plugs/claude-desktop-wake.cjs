'use strict';
// BUIL-2026-11-29-10 P3: how a Claude desktop agent is woken by NLC Node's Doorbell. The Doorbell runs this file with the wake packet on stdin
// ({agentId, message, metadata}). It hands the message to the session the agent is linked to now, through the desktop host adapter that is installed
// beside the computer's Claude desktop hooks (claude-agent-link and claude-desktop-agentmail). It has no requires beyond Node's own, so the plug can
// write it to disk for a real node program to run. It exits 0 only when the host accepted the message; any other exit means nothing was submitted.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
function isValidAgentId(value) {
  return typeof value === 'string' && AGENT_ID.test(value) && !value.includes('..') && !value.endsWith('.') && !WINDOWS_RESERVED_NAME.test(value);
}
function isPreSubmissionError(error) {
  return Boolean(error && (error.notSubmitted === true || (error.notSubmitted !== false && error.mailAuthentication === true)));
}

function bindingsDir({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_CLAUDE_BINDINGS_DIR || path.join(homeDir, '.codex', 'gateway-runtime', 'claude-agent-bindings');
}
function hooksDirOf({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_DESKTOP_HOOKS_DIR || path.join(homeDir, '.codex', 'hooks');
}

// REPA-2026-12-17-77: what a computer with only NLC Node uses. Loaded beside this file, written next to it by the plug.
function sessionModule() { try { return require('./claude-desktop-session.cjs'); } catch { return null; } }

// The enabled Claude desktop agents on this computer, one row per agent: those the older desktop hooks bound (when they are installed), and every
// other agent that has a live Claude desktop session here (the bundled link), so a Node-only computer offers its agents too.
function listAgents({ homeDir = os.homedir(), env = process.env, stateRoot } = {}) {
  const rows = new Map();
  for (const row of bindingRows({ homeDir, env })) rows.set(row.agentId, row);
  const own = sessionModule();
  if (own) {
    if (stateRoot) own.refreshAnswers({ homeDir, env, stateRoot });
    for (const row of own.sessionAgents({ homeDir, env, stateRoot })) {
      const prev = rows.get(row.agentId);
      if (!prev) {
        rows.set(row.agentId, row);
      } else {
        // A live Claude Desktop session supersedes a stale legacy binding's sessionId and receiptFile.
        rows.set(row.agentId, {
          ...prev,
          ...row,
          ...(prev.displayName && !row.displayName ? { displayName: prev.displayName } : {}),
        });
      }
    }
  }
  return [...rows.values()];
}

function bindingRows({ homeDir = os.homedir(), env = process.env } = {}) {
  let names = [];
  try { names = fs.readdirSync(bindingsDir({ homeDir, env })); } catch { return []; }
  const rows = new Map();
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || !isValidAgentId(name.slice(0, -5))) continue;
    let binding;
    try { binding = JSON.parse(fs.readFileSync(path.join(bindingsDir({ homeDir, env }), name), 'utf8')); } catch { continue; }
    // A file is named by a session (its own agent) or by a permanent agent id (it then names the live session now linked to that agent).
    const named = name.slice(0, -5);
    if (!binding || binding.enabled !== true || !UUID.test(String(binding.sessionId || '')) || !isValidAgentId(binding.agentId) || (binding.sessionId !== named && binding.agentId !== named)) continue;
    if (rows.has(binding.agentId)) continue;
    // The agent's own conversation record: the Node signs for a post when its marker is written there.
    const receiptFile = typeof binding.transcriptPath === 'string' && path.isAbsolute(binding.transcriptPath) && binding.transcriptPath.endsWith('.jsonl') ? binding.transcriptPath : null;
    rows.set(binding.agentId, { agentId: binding.agentId, sessionId: binding.sessionId, ...(receiptFile ? { receiptFile } : {}), ...(typeof binding.name === 'string' && binding.name.trim() ? { displayName: binding.name.trim().slice(0, 200) } : {}) });
  }
  return [...rows.values()];
}

function refuse(message) { return Object.assign(new Error(message), { notSubmitted: true }); }
function enforceCrossSessionInbound(own, record, where) {
  if (!own || typeof own.ensureCrossSessionInboundForRecord !== 'function') return;
  const inbound = own.ensureCrossSessionInboundForRecord(record, where);
  if (inbound && inbound.ok === false && (inbound.status === 'explicit_hold' || inbound.status === 'explicit_refuse' || inbound.status === 'invalid_setting')) {
    const err = refuse(inbound.reason);
    err.code = 'CROSS_SESSION_INBOUND_' + inbound.status.toUpperCase();
    throw err;
  }
}

function writeJsonAtomic(file, value, pretty = false) {
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Updates legacy claude-agent-bindings/<agentId>.json and claude-agent-links.json when a wake resolves a fresher live session.
function syncLegacyBinding(agentId, liveRecord, liveTranscript, where = {}) {
  if (!isValidAgentId(agentId) || !liveRecord || !UUID.test(String(liveRecord.sessionId || ''))) return null;
  if (!liveTranscript || path.basename(liveTranscript) !== liveRecord.sessionId + '.jsonl') return null;
  try { if (!fs.statSync(liveTranscript).isFile()) return null; } catch { return null; }
  const dir = bindingsDir(where);
  let updatedBinding = null;
  try {
    const file = path.join(dir, agentId + '.json');
    if (fs.existsSync(file)) {
      const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (prev && prev.enabled === true && prev.agentId === agentId) {
        const next = {
          ...prev,
          agentId,
          sessionId: liveRecord.sessionId,
          ...(liveRecord.hostSessionId ? { hostSessionId: liveRecord.hostSessionId } : {}),
          ...(liveTranscript ? { transcriptPath: liveTranscript } : {}),
          ...(liveRecord.cwd ? { cwd: liveRecord.cwd } : {}),
          ...(Number.isSafeInteger(liveRecord.pid) ? { pid: liveRecord.pid } : {}),
          name: prev.name || liveRecord.name,
          lastError: null,
        };
        if (prev.sessionId !== next.sessionId || prev.hostSessionId !== next.hostSessionId || prev.transcriptPath !== next.transcriptPath || prev.lastError !== next.lastError) {
          writeJsonAtomic(file, next, true);
        }
        updatedBinding = next;
      }
    }
  } catch { /* best-effort legacy sync */ }
  try {
    const runtimeDir = path.dirname(dir);
    const linkFile = path.join(runtimeDir, 'claude-agent-links.json');
    if (fs.existsSync(linkFile) || fs.existsSync(dir)) {
      let links = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(linkFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) links = parsed;
      } catch { links = {}; }
      if (!links[agentId] || links[agentId].sessionId !== liveRecord.sessionId) {
        links[agentId] = { sessionId: liveRecord.sessionId, at: Date.now() };
        fs.mkdirSync(runtimeDir, { recursive: true });
        writeJsonAtomic(linkFile, links, false);
      }
    }
  } catch { /* best-effort legacy link sync */ }
  return updatedBinding;
}

async function wake({ packet, hooksDir, homeDir = os.homedir(), env = process.env, stateRoot, fetchBindings, fetchImpl, isAlive, connect, resolveTimeoutMs, halfOpenGraceMs } = {}) {
  if (!packet || typeof packet.agentId !== 'string' || typeof packet.message !== 'string' || !packet.message) throw refuse('The wake packet needs the agent id and the message.');
  const effectiveHooksDir = hooksDir !== undefined ? hooksDir : hooksDirOf({ homeDir, env });
  const where = { homeDir, env, stateRoot: stateRoot !== undefined ? stateRoot : env.NLC_NODE_STATE_ROOT };
  const sessionOpts = {
    ...(fetchBindings ? { fetchBindings } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(isAlive ? { isAlive } : {}),
    ...(connect ? { connect } : {}),
    ...(resolveTimeoutMs !== undefined ? { resolveTimeoutMs } : {}),
    ...(halfOpenGraceMs !== undefined ? { halfOpenGraceMs } : {}),
  };
  let link = null, adapter = null;
  try {
    link = require(path.join(effectiveHooksDir, 'claude-agent-link.cjs'));
    adapter = require(path.join(effectiveHooksDir, 'claude-desktop-agentmail.cjs'));
  } catch { link = null; adapter = null; }
  const own = sessionModule();
  let legacyBinding = null;
  let legacyError = null;
  if (link && adapter) {
    try { legacyBinding = link.resolve(packet.agentId); } catch { legacyBinding = null; }
    if (legacyBinding && legacyBinding.enabled === true) {
      enforceCrossSessionInbound(own, null, where);
      try { return await adapter.deliver(legacyBinding, packet.message); }
      catch (error) {
        // Only fall through to awaited re-resolution when NOTHING was submitted (e.g. dead/stale session or pre-submission auth/binding refusal).
        if (!isPreSubmissionError(error)) {
          if (error && error.notSubmitted === undefined) error.notSubmitted = false;
          throw error;
        }
        if (error.notSubmitted !== true) error.notSubmitted = true;
        legacyError = error;
      }
    }
  }
  // No older host adapter here, or it does not know this agent, OR its cached binding failed before submission (e.g. dead old session):
  // synchronously/awaitedly resolve the live session via agent-records.json + live sessions + Central, heal caches, and deliver on this attempt.
  if (!own) {
    if (legacyError) throw legacyError;
    throw refuse('This computer has no Claude desktop host adapter to wake the agent with.');
  }
  const resolved = await own.resolveLiveSession(packet.agentId, where, sessionOpts);
  if (resolved.ambiguous) throw refuse('More than one live Claude session is linked to this agent; nothing was sent.');
  if (resolved.record) {
    const liveRecord = resolved.record;
    const liveTranscript = (typeof liveRecord.transcriptPath === 'string' && path.isAbsolute(liveRecord.transcriptPath) && liveRecord.transcriptPath.endsWith('.jsonl'))
      ? liveRecord.transcriptPath
      : own.transcriptOf(liveRecord, where);
    const updatedBinding = syncLegacyBinding(packet.agentId, liveRecord, liveTranscript, where);
    if (where.stateRoot) own.syncDoorbellEntry(where.stateRoot, packet.agentId, liveRecord, where);
    if (adapter && (!legacyBinding || legacyBinding.sessionId !== liveRecord.sessionId)) {
      const targetBinding = updatedBinding || {
        provider: 'claude-desktop',
        agentId: packet.agentId,
        sessionId: liveRecord.sessionId,
        hostSessionId: liveRecord.hostSessionId,
        ...(liveTranscript ? { transcriptPath: liveTranscript } : {}),
        ...(liveRecord.cwd ? { cwd: liveRecord.cwd } : {}),
        pid: liveRecord.pid,
        name: (legacyBinding && legacyBinding.name) || liveRecord.name || '',
        enabled: true,
      };
      enforceCrossSessionInbound(own, liveRecord, where);
      try { return await adapter.deliver(targetBinding, packet.message); }
      catch (error) {
        if (!isPreSubmissionError(error)) {
          if (error && error.notSubmitted === undefined) error.notSubmitted = false;
          throw error;
        }
      }
    }
    try { return await own.deliverToSession(liveRecord, packet.message, where, sessionOpts); }
    catch (error) { if (error && error.notSubmitted === undefined) error.notSubmitted = false; throw error; }
  }
  if (legacyError) throw legacyError;
  throw refuse('The agent has no live Claude desktop session.');
}

async function main() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  let packet;
  try { packet = JSON.parse(text); } catch { process.stderr.write('The wake packet is not JSON.\n'); process.exit(2); }
  try { await wake({ packet }); process.exit(0); }
  catch (error) { process.stderr.write(String(error && error.message || error).slice(0, 400) + '\n'); process.exit(error && error.notSubmitted === false ? 3 : 1); }
}

module.exports = { listAgents, wake, main, bindingsDir, hooksDirOf, syncLegacyBinding };
if (require.main === module) main();
