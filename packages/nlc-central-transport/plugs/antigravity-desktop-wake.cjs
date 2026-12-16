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
const INCOMING_STEP = 101;
const RECEIPT_SCAN_LIMIT = 50;

function bindingsDir({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_BINDINGS_DIR || path.join(homeDir, '.codex', 'gateway-runtime', 'antigravity-agent-bindings');
}
function readerDirOf({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_READER_DIR || path.join(homeDir, '.codex', 'local-agentmail');
}
function conversationsDir({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_CONVERSATIONS_DIR || path.join(homeDir, '.gemini', 'antigravity', 'conversations');
}
function agentRecordsFile({ homeDir = os.homedir(), env = process.env } = {}) {
  return env.NLC_ANTIGRAVITY_AGENT_RECORDS_FILE || path.join(homeDir, '.gemini', 'config', 'nlc-central-v2', 'credentials', 'agent-records.json');
}
function parseIsoMs(value) {
  if (typeof value !== 'string' || !value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}
function conversationActivityMs(dbPath) {
  let best = 0;
  try {
    const st = fs.statSync(dbPath);
    if (Number.isFinite(st.mtimeMs)) best = Math.max(best, st.mtimeMs);
  } catch { /* absent */ }
  try {
    const wal = fs.statSync(dbPath + '-wal');
    if (wal.size > 0 && Number.isFinite(wal.mtimeMs)) best = Math.max(best, wal.mtimeMs);
  } catch { /* absent */ }
  return best;
}

// The Antigravity workers switched on on this computer, one row per worker. Includes:
// 1. Switched-on registrations in gateway-runtime/antigravity-agent-bindings/*.json (named by agentId or conversationId; supports continue_agent-bound agentId !== conversationId).
// 2. Active continue_agent-bound Antigravity agents in agent-records.json (linkedSessionId and previousSessionIds) whose conversation store exists on this computer and is not disabled.
// Among all non-disabled candidate windows for an agent, the one with the freshest live disk activity (.db or non-empty -wal) wins.
function listAgents({ homeDir = os.homedir(), env = process.env } = {}) {
  const dir = bindingsDir({ homeDir, env });
  const convDir = conversationsDir({ homeDir, env });
  const disabled = new Set();
  const rawExplicit = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { names = []; }
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || !UUID.test(name.slice(0, -5))) continue;
    let binding;
    try { binding = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    const named = name.slice(0, -5);
    if (binding && binding.enabled === false) {
      disabled.add(named);
      if (typeof binding.agentId === 'string' && UUID.test(binding.agentId)) disabled.add(binding.agentId);
      if (typeof binding.conversationId === 'string' && UUID.test(binding.conversationId)) disabled.add(binding.conversationId);
      continue;
    }
    if (!binding || binding.runtime !== 'antigravity' || binding.enabled !== true) continue;
    const agentId = typeof binding.agentId === 'string' ? binding.agentId : '';
    const conversationId = typeof binding.conversationId === 'string' ? binding.conversationId : '';
    if (!UUID.test(agentId) || !UUID.test(conversationId) || (agentId !== named && conversationId !== named)) continue;
    rawExplicit.push({
      agentId,
      conversationId,
      displayName: typeof binding.name === 'string' && binding.name.trim() ? binding.name.trim().slice(0, 200) : null,
      fallbackStampMs: Math.max(parseIsoMs(binding.updatedAt), parseIsoMs(binding.registeredAt)),
    });
  }
  const candidateMap = new Map();
  const explicitBoundAgents = new Set();
  function addCandidate({ agentId, conversationId, dbPath, hasDb, displayName, explicitDisplayName, sourcePriority, fallbackStampMs }) {
    const key = agentId + '\0' + conversationId;
    const existing = candidateMap.get(key);
    if (!existing) {
      candidateMap.set(key, {
        agentId,
        conversationId,
        dbPath: dbPath || null,
        hasDb: Boolean(hasDb),
        displayName: displayName || null,
        explicitDisplayName: explicitDisplayName || null,
        sourcePriority,
        fallbackStampMs,
      });
      return;
    }
    existing.hasDb = existing.hasDb || Boolean(hasDb);
    existing.dbPath = existing.dbPath || dbPath || null;
    if (explicitDisplayName && !existing.explicitDisplayName) existing.explicitDisplayName = explicitDisplayName;
    if (displayName && !existing.displayName) existing.displayName = displayName;
    existing.sourcePriority = Math.max(existing.sourcePriority, sourcePriority);
    existing.fallbackStampMs = Math.max(existing.fallbackStampMs, fallbackStampMs);
  }
  for (const item of rawExplicit) {
    if (disabled.has(item.agentId) || disabled.has(item.conversationId)) continue;
    explicitBoundAgents.add(item.agentId);
    const candidateDb = path.join(convDir, item.conversationId + '.db');
    const dbPath = fs.existsSync(candidateDb) ? candidateDb : null;
    addCandidate({
      agentId: item.agentId,
      conversationId: item.conversationId,
      dbPath,
      hasDb: Boolean(dbPath),
      displayName: item.displayName,
      explicitDisplayName: item.displayName,
      sourcePriority: 2,
      fallbackStampMs: item.fallbackStampMs,
    });
  }
  let records = null;
  try { records = JSON.parse(fs.readFileSync(agentRecordsFile({ homeDir, env }), 'utf8')); } catch { records = null; }
  const agentMap = records && records.agents && typeof records.agents === 'object' && !Array.isArray(records.agents) ? records.agents : null;
  if (agentMap) {
    for (const [key, entry] of Object.entries(agentMap)) {
      if (!entry || typeof entry !== 'object' || entry.runtime !== 'antigravity') continue;
      const agentId = typeof entry.id === 'string' ? entry.id : key;
      if (!UUID.test(agentId) || disabled.has(agentId)) continue;
      const displayName = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 200) : null;
      const sessionPairs = [];
      if (typeof entry.linkedSessionId === 'string') {
        sessionPairs.push([entry.linkedSessionId, 1, parseIsoMs(entry.updatedAt)]);
      }
      if (Array.isArray(entry.previousSessionIds)) {
        for (const prevId of entry.previousSessionIds) {
          if (typeof prevId === 'string') sessionPairs.push([prevId, 0, 0]);
        }
      }
      for (const [conversationId, sourcePriority, fallbackStampMs] of sessionPairs) {
        if (!UUID.test(conversationId) || disabled.has(conversationId)) continue;
        if (conversationId === agentId && !explicitBoundAgents.has(agentId)) continue;
        const dbPath = path.join(convDir, conversationId + '.db');
        if (!fs.existsSync(dbPath)) continue;
        addCandidate({
          agentId,
          conversationId,
          dbPath,
          hasDb: true,
          displayName,
          explicitDisplayName: null,
          sourcePriority,
          fallbackStampMs,
        });
      }
    }
  }
  const merged = [...candidateMap.values()].map((c) => {
    const diskActivityMs = c.hasDb ? conversationActivityMs(c.dbPath) : 0;
    const activityMs = diskActivityMs > 0 ? diskActivityMs : c.fallbackStampMs;
    return {
      ...c,
      displayName: c.explicitDisplayName || c.displayName || null,
      activityMs,
    };
  });
  merged.sort((a, b) =>
    ((b.hasDb ? 1 : 0) - (a.hasDb ? 1 : 0)) ||
    (b.activityMs - a.activityMs) ||
    (b.fallbackStampMs - a.fallbackStampMs) ||
    (b.sourcePriority - a.sourcePriority) ||
    a.agentId.localeCompare(b.agentId) ||
    a.conversationId.localeCompare(b.conversationId)
  );
  const rows = new Map();
  const claimedConversations = new Set();
  for (const c of merged) {
    if (rows.has(c.agentId) || claimedConversations.has(c.conversationId)) continue;
    claimedConversations.add(c.conversationId);
    rows.set(c.agentId, {
      agentId: c.agentId,
      sessionId: c.conversationId,
      ...(c.hasDb ? { receiptFile: c.dbPath } : {}),
      ...(c.displayName ? { displayName: c.displayName } : {}),
    });
  }
  return [...rows.values()].sort((a, b) => a.agentId.localeCompare(b.agentId));
}

// Arrival receipt from the worker's own SQLite conversation store (read-only; SQLite reads both <id>.db and <id>.db-wal).
function findReceipt({ file, marker } = {}) {
  if (typeof file !== 'string' || !file || typeof marker !== 'string' || !marker || !fs.existsSync(file)) return null;
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare('SELECT step_payload FROM steps WHERE step_type = ? ORDER BY idx DESC LIMIT ?').all(INCOMING_STEP, RECEIPT_SCAN_LIMIT);
    const needle = Buffer.from(marker, 'utf8');
    const matched = rows.some((row) => row && row.step_payload && Buffer.from(row.step_payload).includes(needle));
    if (!matched) return null;
    const mtimeMs = conversationActivityMs(file);
    return { at: new Date(mtimeMs > 0 ? mtimeMs : Date.now()).toISOString() };
  } catch {
    return null;
  } finally {
    if (db) try { db.close(); } catch { /* closed */ }
  }
}

function refuse(message) { return Object.assign(new Error(message), { notSubmitted: true }); }

async function wake({ packet, reader, readerDir, homeDir = os.homedir(), env = process.env } = {}) {
  if (!packet || typeof packet.agentId !== 'string' || typeof packet.message !== 'string' || !packet.message) throw refuse('The wake packet needs the agent id and the message.');
  const resolvedReaderDir = readerDir || readerDirOf({ homeDir, env });
  if (!reader) {
    try { reader = require(path.join(resolvedReaderDir, 'antigravity.cjs')); } catch { throw refuse('This computer has no Antigravity registration reader to wake the worker with.'); }
  }
  let binding = null;
  const listed = listAgents({ homeDir, env }).find((row) => row.agentId === packet.agentId);
  if (listed && listed.sessionId && listed.receiptFile) {
    binding = {
      schema: 1,
      runtime: 'antigravity',
      agentId: listed.agentId,
      conversationId: listed.sessionId,
      name: listed.displayName || listed.agentId,
      enabled: true,
      dbPath: listed.receiptFile,
    };
  }
  if (!binding) {
    let bindingError = null;
    if (typeof reader.binding === 'function') {
      try { binding = await reader.binding(packet.agentId); } catch (error) { bindingError = error; }
    }
    if (!binding) {
      if (bindingError && bindingError.code === 'LOCAL_RECIPIENT_DISABLED') {
        throw refuse(String(bindingError.message || 'The worker is disabled.').slice(0, 300));
      }
      throw refuse(String((bindingError && bindingError.message) || 'The worker has no usable Antigravity registration.').slice(0, 300));
    }
    if (binding.enabled === false) {
      throw refuse('The worker is disabled.');
    }
  }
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

module.exports = { listAgents, wake, findReceipt, bindingsDir, readerDirOf, conversationsDir, agentRecordsFile };
if (require.main === module) main();
