'use strict';
// NLC Node's letterbox. The one shared receiver (createNodeInstallation in ../carrier-receiver-node.cjs,
// the same code the NLC app runs) runs inside Node. A post is handed to the agent by ringing its Doorbell with the post; it is signed
// for when the agent's own next hook event carries the post's marker, at that event's time. Node holds no runtime names.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createNodeInstallation } = require('../carrier-receiver-node.cjs');
const { markerFor } = require('../agent-mail-memo-delivery.cjs');
const { memoHookInput } = require('../carrier-memo-facade.cjs');
const { listPlugs, loadPlug } = require('./plug-registry.cjs');

function createNodeMail({ stateRoot, credential, credentials, getCredentials, doorbell, portBus, agentSync = null, onUpdateAvailable = null, onAgentsChanged = null, plugsDirs, fetchImpl, provider, onSigned = () => {}, onRunning = () => {}, maxKept = 500, watchDebounceMs = 200, refreshDebounceMs = 250, watchTtlMs = 15 * 60 * 1000, blockedStallMs = 60_000, maxUnknownInspectMs = null, inspectSessionState = null, maxFileWatchers = 64, wakeCoalesceMs = 500, receiverOptions = {}, now = Date.now, install = createNodeInstallation } = {}) {
  if (!stateRoot || !doorbell || !portBus) throw new Error('Node mail needs its state root, doorbell and port bus.');
  const root = path.join(stateRoot, 'mail');
  const ledgerFile = path.join(root, 'signed.json');
  let ledger = load();
  function load() {
    try {
      const value = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
      return { pending: value.pending && typeof value.pending === 'object' ? value.pending : {}, signed: value.signed && typeof value.signed === 'object' ? value.signed : {} };
    } catch { return { pending: {}, signed: {} }; }
  }
  function save() {
    for (const part of ['pending', 'signed']) {
      const keys = Object.keys(ledger[part]);
      if (keys.length > maxKept) for (const key of keys.slice(0, keys.length - maxKept)) delete ledger[part][key];
    }
    fs.mkdirSync(root, { recursive: true });
    const temporary = ledgerFile + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(ledger), { mode: 0o600 });
    fs.renameSync(temporary, ledgerFile);
  }
  // Hot paths (receipt lookup, proof checks) read the cached Doorbell snapshot without forcing a plug scan.
  const listDoorbell = () => (typeof doorbell.listCached === 'function' ? doorbell.listCached() : doorbell.list());
  // Central addresses a post to the channel an agent is live on; for a desktop agent that is its session id. The Doorbell knows the agent by its own id.
  const agentOf = (id) => { const entry = listDoorbell().find((item) => item.agentId === id || (item.sessionId && item.sessionId === id)); return entry ? entry.agentId : null; };
  // The agent's own record. A plug that knows where an agent's conversation is kept names that file when it registers the agent; the post is signed for when
  // its marker is written there, at the time of the line that holds it. Read incrementally by byte offset so unchanged files do 0 disk I/O and appends read only the delta.
  const INITIAL_TAIL_BYTES = 512 * 1024;
  const MAX_DELTA_READ_BYTES = 4 * 1024 * 1024;
  const RECORD_CURSOR_MAX_FILES = 64;
  const recordCursors = new Map(); // file -> { size, mtimeMs, offset, recentBuf, recentText }
  const recordFileOf = (id) => { const entry = listDoorbell().find((item) => item.agentId === id || (item.sessionId && item.sessionId === id)); return entry && entry.receiptFile ? entry.receiptFile : null; };
  function refreshRecordCursor(file) {
    let st;
    try { st = fs.statSync(file); } catch { recordCursors.delete(file); return null; }
    const size = Number.isFinite(st.size) ? st.size : 0;
    const mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0;
    const prev = recordCursors.get(file);
    if (prev && prev.size === size && prev.mtimeMs === mtimeMs) {
      recordCursors.delete(file);
      recordCursors.set(file, prev);
      return prev;
    }
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      let recentBuf;
      if (!prev || size < prev.size || (size === prev.size && mtimeMs !== prev.mtimeMs)) {
        const start = Math.max(0, size - INITIAL_TAIL_BYTES);
        const len = size - start;
        recentBuf = Buffer.alloc(len);
        if (len > 0) fs.readSync(fd, recentBuf, 0, len, start);
      } else {
        const delta = size - prev.offset;
        if (delta > MAX_DELTA_READ_BYTES) {
          const start = Math.max(0, size - INITIAL_TAIL_BYTES);
          const len = size - start;
          recentBuf = Buffer.alloc(len);
          if (len > 0) fs.readSync(fd, recentBuf, 0, len, start);
        } else if (delta > 0) {
          const deltaBuf = Buffer.alloc(delta);
          fs.readSync(fd, deltaBuf, 0, delta, prev.offset);
          const combined = Buffer.concat([prev.recentBuf, deltaBuf]);
          recentBuf = combined.length > INITIAL_TAIL_BYTES ? combined.subarray(combined.length - INITIAL_TAIL_BYTES) : combined;
        } else {
          recentBuf = prev.recentBuf;
        }
      }
      const next = { size, mtimeMs, offset: size, recentBuf, recentText: recentBuf.toString('utf8') };
      if (!recordCursors.has(file) && recordCursors.size >= RECORD_CURSOR_MAX_FILES) {
        recordCursors.delete(recordCursors.keys().next().value);
      }
      recordCursors.set(file, next);
      return next;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
    }
  }
  // A marker can be quoted by a tool or an assistant. The runtime identifies native incoming rows.
  function findInRecord(file, marker, runtime, sessionId) {
    const hasRowMatcher = typeof runtime?.receivedInput === 'function';
    const hasDriverVerify = typeof runtime?.driver?.verifyReceipt === 'function';
    if (!hasRowMatcher && !hasDriverVerify) return null;
    const cursor = refreshRecordCursor(file);
    if (!cursor) return null;
    const text = cursor.recentText;
    for (let start = text.indexOf(marker); start >= 0;) {
      const from = text.lastIndexOf('\n', start) + 1, end = text.indexOf('\n', start);
      try {
        const row = JSON.parse(text.slice(from, end < 0 ? text.length : end));
        if (hasRowMatcher) {
          if (runtime.receivedInput(row, marker, sessionId)) {
            const stamp = Date.parse(row.timestamp);
            return { at: new Date(Number.isFinite(stamp) ? stamp : (cursor.mtimeMs || now())).toISOString() };
          }
        } else {
          const verified = runtime.driver.verifyReceipt({ row, file, marker, sessionId });
          if (verified && Number.isFinite(Date.parse(verified.at))) {
            return { at: verified.at };
          }
        }
      } catch { /* incomplete or unrelated record */ }
      if (end < 0) break;
      start = text.indexOf(marker, end + 1);
    }
    return null;
  }
  const plugReaders = new Map();
  function receiptRuntime(plugName) {
    if (!plugName) return null;
    if (plugReaders.has(plugName)) return plugReaders.get(plugName);
    try {
      const plug = listPlugs({ plugsDirs }).find(item => item.name === plugName);
      if (!plug) return null;
      const runtime = loadPlug(plug.file).desktop;
      plugReaders.set(plugName, runtime);
      return runtime;
    } catch { return null; }
  }
  const ephemeralPending = new Map(); // marker -> recipientId (in-memory only for observe() calls; never rewrites signed.json)
  function rememberEphemeral(marker, recipientId) {
    if (!marker || !recipientId || ledger.signed[marker] || ledger.pending[marker] === recipientId) return;
    if (ephemeralPending.has(marker)) {
      if (ephemeralPending.get(marker) === recipientId) return;
      ephemeralPending.delete(marker);
    }
    ephemeralPending.set(marker, recipientId);
    if (ephemeralPending.size > maxKept) ephemeralPending.delete(ephemeralPending.keys().next().value);
  }
  function signFromRecord(marker, recipientId) {
    if (ledger.signed[marker]) return true;
    const entry = listDoorbell().find((item) => item.agentId === recipientId || (item.sessionId && item.sessionId === recipientId));
    const file = entry && entry.receiptFile ? entry.receiptFile : null;
    if (!file) return false;
    const runtime = receiptRuntime(entry.plug);
    const reader = runtime?.findReceipt;
    const driverVerify = typeof runtime?.driver?.verifyReceipt === 'function' ? runtime.driver.verifyReceipt : null;
    let found = null;
    if (reader) {
      try { found = reader({ file, marker, agentId: entry.agentId, sessionId: entry.sessionId }); } catch { found = null; }
    } else if (typeof runtime?.receivedInput === 'function') {
      found = findInRecord(file, marker, runtime, entry.sessionId);
    } else if (driverVerify) {
      try {
        found = file.endsWith('.jsonl')
          ? (findInRecord(file, marker, runtime, entry.sessionId) || driverVerify({ file, marker, agentId: entry.agentId, sessionId: entry.sessionId }))
          : driverVerify({ file, marker, agentId: entry.agentId, sessionId: entry.sessionId });
      } catch { found = null; }
    }
    if (!found || !Number.isFinite(Date.parse(found.at))) return false;
    ledger.signed[marker] = { agentId: entry ? entry.agentId : recipientId, at: found.at, port: 'record-file', plug: entry?.plug || null, sessionId: entry?.sessionId || null };
    delete ledger.pending[marker];
    ephemeralPending.delete(marker);
    save();
    return true;
  }
  function watchRecordPath(file, onChange, onError) {
    const base = path.basename(file);
    const active = new Map();
    const statWatchers = [];
    const probeTimers = [];
    let closed = false;
    const closeAll = () => {
      if (closed) return;
      closed = true;
      for (const w of active.values()) { try { w.close(); } catch { /* closed */ } }
      active.clear();
      for (const { target, listener } of statWatchers) { try { fs.unwatchFile(target, listener); } catch { /* closed */ } }
      statWatchers.length = 0;
      for (const timer of probeTimers) { try { clearTimeout(timer); } catch { /* closed */ } }
      probeTimers.length = 0;
    };
    const attach = (target, filter) => {
      if (closed || active.has(target)) return;
      try {
        const w = fs.watch(target, { persistent: false }, (_event, name) => {
          if (closed) return;
          if (!filter || (name ? filter(String(name)) : !file.endsWith('.db'))) {
            const wal = file + '-wal';
            if (!active.has(wal) && fs.existsSync(wal)) attach(wal, null);
            onChange();
          }
        });
        w.on('error', () => {
          active.delete(target);
          try { w.close(); } catch { /* closed */ }
          if (!closed && active.size === 0 && statWatchers.length === 0) onError();
        });
        active.set(target, w);
      } catch { /* target may not exist yet */ }
    };
    attach(file, null);
    if (fs.existsSync(file + '-wal')) attach(file + '-wal', null);
    // Strictly match only the target file and its -wal companion (never -shm or -journal, which read-only SQLite opens mutate).
    attach(path.dirname(file), (name) => name === base || name === base + '-wal');
    // On macOS, FSEvents does not reliably emit modification events for pwrite() calls on an already-open SQLite -wal fd until close,
    // and can delay append notifications on open .jsonl transcript files.
    // Capture a synchronous baseline stat before fs.watchFile attaches: Node's fs.watchFile takes its first internal stat asynchronously,
    // so a WAL write arriving immediately after watchRecordPath() returns would otherwise become watchFile's baseline and never fire.
    const attachStatWatch = (target, interval) => {
      let baseline = null;
      try { const st = fs.statSync(target); baseline = { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs, ino: st.ino }; } catch { baseline = null; }
      const listener = (curr, prev) => {
        if (!closed && (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size || curr.ctimeMs !== prev.ctimeMs || curr.ino !== prev.ino)) {
          baseline = { mtimeMs: curr.mtimeMs, size: curr.size, ctimeMs: curr.ctimeMs, ino: curr.ino };
          onChange();
        }
      };
      try {
        fs.watchFile(target, { persistent: false, interval }, listener);
        statWatchers.push({ target, listener });
        const probe = setTimeout(() => {
          if (closed) return;
          let st = null;
          try { st = fs.statSync(target); } catch { return; }
          if (!baseline || st.mtimeMs !== baseline.mtimeMs || st.size !== baseline.size || st.ctimeMs !== baseline.ctimeMs || st.ino !== baseline.ino) {
            baseline = { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs, ino: st.ino };
            onChange();
          }
        }, interval);
        if (typeof probe.unref === 'function') probe.unref();
        probeTimers.push(probe);
      } catch { /* unavailable */ }
    };
    if (process.platform === 'darwin' && (file.endsWith('.db') || fs.existsSync(file + '-wal'))) {
      for (const target of [file + '-wal', file]) attachStatWatch(target, 250);
    } else if (process.platform === 'darwin' && file.endsWith('.jsonl')) {
      attachStatWatch(file, 500);
    }
    if (active.size === 0 && statWatchers.length === 0) throw new Error('Unable to watch record path');
    return { close: closeAll };
  }
  // Coalesced per-file watchers: multiple pending markers on the same agent record share ONE watcher and ONE debounced scan.
  const fileWatchers = new Map(); // file -> { file, watcher, debounceTimer, ttlTimer, markers: Map, memos: Map, runningMemo, againMemo }
  const pendingRows = new Map(); // marker -> row: lets a newly signed receipt jump ahead of any old uncertain backlog
  function rememberRow(marker, row) {
    if (!marker || !row) return;
    pendingRows.set(marker, row);
    if (pendingRows.size > maxKept) pendingRows.delete(pendingRows.keys().next().value);
  }
  function prioritizeMarker(marker) {
    const rx = node && node.installation && node.installation.receiver;
    if (!rx || typeof rx.prioritize !== 'function') return false;
    let target = pendingRows.get(marker) || null;
    if (target) pendingRows.delete(marker);
    if (!target) {
      const st = node && node.installation && node.installation.state;
      const rows = st && typeof st.load === 'function' ? (st.load() && st.load().rows) || {} : {};
      for (const entry of Object.values(rows)) {
        if (!entry || !entry.row || entry.row.mode === 'memo' || !['submitting', 'uncertain'].includes(entry.status)) continue;
        if (markerFor(entry.row.recipientId, entry.row.filename, entry.row.digest) === marker) { target = entry.row; break; }
      }
    }
    if (!target) return false;
    try { rx.prioritize(target, { front: true }); return true; } catch { return false; }
  }
  function prioritizeSigned() {
    const st = node && node.installation && node.installation.state;
    const rx = node && node.installation && node.installation.receiver;
    if (!st || !rx || typeof rx.prioritize !== 'function' || typeof st.load !== 'function') return 0;
    const rows = (st.load() && st.load().rows) || {};
    const ready = [];
    for (const entry of Object.values(rows)) {
      if (!entry || !entry.row || entry.row.mode === 'memo' || !['submitting', 'uncertain'].includes(entry.status)) continue;
      const signed = ledger.signed[markerFor(entry.row.recipientId, entry.row.filename, entry.row.digest)];
      if (!signed) continue;
      const at = Date.parse(String(signed.at || ''));
      ready.push({ row: entry.row, at: Number.isFinite(at) ? at : 0 });
    }
    ready.sort((a, b) => b.at - a.at);
    let queued = 0;
    for (const item of ready) {
      try { rx.prioritize(item.row); queued++; } catch { /* skip malformed row */ }
    }
    return queued;
  }
  function closeFileWatcher(file) {
    const entry = fileWatchers.get(file);
    if (!entry) return;
    fileWatchers.delete(file);
    if (entry.debounceTimer) { clearTimeout(entry.debounceTimer); entry.debounceTimer = null; }
    if (entry.ttlTimer) { clearTimeout(entry.ttlTimer); entry.ttlTimer = null; }
    try { entry.watcher && entry.watcher.close(); } catch { /* closed */ }
    entry.markers.clear();
    entry.memos.clear();
  }
  function armTtlTimer(entry) {
    if (entry.ttlTimer) { clearTimeout(entry.ttlTimer); entry.ttlTimer = null; }
    let earliest = Infinity;
    for (const item of entry.markers.values()) if (item.expiresAt < earliest) earliest = item.expiresAt;
    for (const item of entry.memos.values()) if (item.expiresAt < earliest) earliest = item.expiresAt;
    if (!Number.isFinite(earliest)) { closeFileWatcher(entry.file); return; }
    const delay = Math.max(10, earliest - now());
    entry.ttlTimer = setTimeout(() => {
      entry.ttlTimer = null;
      evictExpiredOn(entry);
    }, delay);
    if (typeof entry.ttlTimer.unref === 'function') entry.ttlTimer.unref();
  }
  function evictExpiredOn(entry) {
    if (!fileWatchers.has(entry.file)) return;
    const cutoff = now();
    for (const [marker, item] of entry.markers) if (item.expiresAt <= cutoff) entry.markers.delete(marker);
    for (const [marker, item] of entry.memos) if (item.expiresAt <= cutoff) entry.memos.delete(marker);
    if (entry.markers.size === 0 && entry.memos.size === 0) { closeFileWatcher(entry.file); return; }
    armTtlTimer(entry);
  }
  async function flushMemos(entry) {
    if (!entry.memos.size || !node || typeof node.reconcileMemos !== 'function') return;
    if (entry.runningMemo) { entry.againMemo = true; return; }
    entry.runningMemo = true;
    try {
      do {
        entry.againMemo = false;
        const recipients = new Set([...entry.memos.values()].map((item) => item.recipientId));
        for (const recipientId of recipients) {
          const result = await node.reconcileMemos(recipientId);
          if (result && result.confirmed) {
            const done = [];
            for (const [marker, item] of entry.memos) {
              if (item.recipientId === recipientId) { entry.memos.delete(marker); done.push(marker); }
            }
            for (const marker of done) onSigned(marker);
          }
        }
      } while (entry.againMemo && entry.memos.size > 0 && fileWatchers.has(entry.file));
    } catch { /* the next change of the record asks again */ } finally {
      entry.runningMemo = false;
      if (fileWatchers.has(entry.file) && entry.markers.size === 0 && entry.memos.size === 0) closeFileWatcher(entry.file);
    }
  }
  function flushFileWatcher(entry) {
    if (!fileWatchers.has(entry.file)) return;
    evictExpiredOn(entry);
    if (!fileWatchers.has(entry.file)) return;
    const signedNow = [];
    for (const [marker, item] of [...entry.markers]) {
      if (ledger.signed[marker]) {
        clearStall(marker);
        entry.markers.delete(marker);
        continue;
      }
      if (!signFromRecord(marker, item.recipientId)) continue;
      clearStall(marker);
      clearBlocked(item.recipientId);
      entry.markers.delete(marker);
      prioritizeMarker(marker);
      signedNow.push(marker);
    }
    if (signedNow.length && node) {
      Promise.resolve()
        .then(() => node.installation.receiver.recover())
        .then(() => node.installation.receiver.drain())
        .then(() => { for (const marker of signedNow) onSigned(marker); }, () => { /* the next event or start reconciles it */ });
    }
    if (entry.memos.size > 0) void flushMemos(entry);
    if (fileWatchers.has(entry.file) && entry.markers.size === 0 && entry.memos.size === 0) {
      closeFileWatcher(entry.file);
    }
  }
  function scheduleFileFlush(entry) {
    if (!fileWatchers.has(entry.file) || entry.debounceTimer) return;
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = null;
      flushFileWatcher(entry);
    }, watchDebounceMs);
    if (typeof entry.debounceTimer.unref === 'function') entry.debounceTimer.unref();
  }
  function ensureFileWatcher(file) {
    let entry = fileWatchers.get(file);
    if (entry) return entry;
    const cutoff = now();
    for (const existing of [...fileWatchers.values()]) {
      for (const [m, item] of existing.markers) if (item.expiresAt <= cutoff) existing.markers.delete(m);
      for (const [m, item] of existing.memos) if (item.expiresAt <= cutoff) existing.memos.delete(m);
      if (existing.markers.size === 0 && existing.memos.size === 0) closeFileWatcher(existing.file);
    }
    while (fileWatchers.size >= maxFileWatchers) {
      closeFileWatcher(fileWatchers.keys().next().value);
    }
    entry = { file, watcher: null, debounceTimer: null, ttlTimer: null, markers: new Map(), memos: new Map(), runningMemo: false, againMemo: false };
    try {
      entry.watcher = watchRecordPath(file, () => scheduleFileFlush(entry), () => closeFileWatcher(file));
    } catch {
      return null;
    }
    fileWatchers.set(file, entry);
    return entry;
  }
  function watchRecord(marker, recipientId) {
    const file = recordFileOf(recipientId);
    if (!file) return;
    if (signFromRecord(marker, recipientId)) {
      clearStall(marker);
      clearBlocked(recipientId);
      prioritizeMarker(marker);
      if (node) Promise.resolve().then(() => node.installation.receiver.recover()).then(() => node.installation.receiver.drain()).then(() => onSigned(marker), () => { /* the next event or start reconciles it */ });
      return;
    }
    const entry = ensureFileWatcher(file);
    if (!entry) return;
    entry.markers.set(marker, { recipientId, expiresAt: now() + watchTtlMs });
    armTtlTimer(entry);
  }
  function expect(marker, recipientId) { if (!ledger.signed[marker] && ledger.pending[marker] !== recipientId) { ledger.pending[marker] = recipientId; save(); } }
  let node = null;
  let refreshTimer = null;
  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      try { node?.installation?.receiver?.refresh?.(); } catch { /* best-effort */ }
    }, refreshDebounceMs);
    if (typeof refreshTimer.unref === 'function') refreshTimer.unref();
  }
  const reportedBlocked = new Map(); // recipientId -> { reason, source: 'ring' | 'stall' } (bounded to 256)
  const reportedNacks = new Map(); // filename|digest|reason -> at (bounded to 256)
  const pendingStalls = new Map(); // marker -> { agentId, blockedKey, row, firstSubmittedAt, submittedAt, timer }
  const evaluatedStalls = new Set(); // markers already stall-evaluated after restart recovery (bounded to maxKept)
  const effectiveBlockedStallMs = Number.isFinite(blockedStallMs) ? Math.max(10, Math.floor(blockedStallMs)) : 60_000;
  const effectiveMaxUnknownWaitMs = Number.isFinite(maxUnknownInspectMs) ? Math.max(10, Math.floor(maxUnknownInspectMs)) : watchTtlMs;
  let stopped = false;
  let blockedUnsupported = false;
  let nackUnsupported = false;
  function canonicalBlockedId(recipientId, fallbackId = null) {
    return (recipientId ? (agentOf(recipientId) || recipientId) : null) || (fallbackId ? (agentOf(fallbackId) || fallbackId) : null);
  }
  function classifyBlockedReason(message) {
    const text = String(message || '');
    if (/ambiguous|cannot start|permission|EACCES|EPERM|unusable/i.test(text)) return 'agent_cannot_start_turn';
    if (/no[ _]live(?:_session)?|session.*gone|not running|no readable messaging key|socket is not available|ENOENT|ECONNREFUSED/i.test(text)) return 'no_live_session';
    if (/sign.?in|auth|expired|login/i.test(text)) return 'sign_in_expired';
    if (/payment|billing|quota|credit/i.test(text)) return 'payment_required';
    return 'other';
  }
  function sanitizeDiagText(raw, max = 160) {
    if (typeof raw !== 'string') return null;
    const cleaned = raw
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
      .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{6,}){0,2})\b/g, '[redacted]')
      .replace(/\b(?:token|secret|password|passwd|api[_-]?key)\s*[:=]\s*[^\s"',;}]+/gi, '[redacted]')
      .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\\/\s"',;]+(?:[\\/][^\s"',;]+)*/gi, '[user-path]')
      .replace(/[^\x20-\x7E]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned ? cleaned.slice(0, max) : null;
  }
  let permanentSettleChain = Promise.resolve();
  function permanentNackReason(err) {
    if (!err || typeof err !== 'object') return null;
    const status = Number(err.status);
    const reason = typeof err.reason === 'string' ? err.reason.trim().toLowerCase() : '';
    if (reason === 'recipient_refused' && (status === 403 || status === 410)) return 'recipient_refused';
    if (status === 403 && /\bmail recipient refused\b/i.test(String(err.message || ''))) return 'recipient_refused';
    if (reason === 'mail_gone' && (status === 403 || status === 404 || status === 410)) return 'mail_gone';
    if (status === 410) return 'http_410';
    return null;
  }
  function isRouteUnsupportedError(err) {
    return Boolean(err && ((err.status === 404 && err.reason !== 'mail_gone') || err.status === 405 || (err.status === 403 && err.reason === 'route_unavailable')));
  }
  function settlePermanentNack(row, permReason) {
    if (!row || !row.recipientId || !row.filename || !row.digest) return;
    const settleGone = node?.installation?.settleGone;
    const state = node?.installation?.state;
    const reasonTag = 'delivery_nack_' + permReason;
    const marker = markerFor(row.recipientId, row.filename, row.digest);
    clearStall(marker);
    pendingRows.delete(marker);
    if (typeof settleGone !== 'function') return;
    permanentSettleChain = permanentSettleChain.then(async () => {
      if (stopped) return;
      const targets = [row];
      if (permReason === 'recipient_refused' && typeof state?.listRows === 'function') {
        try {
          const siblingRows = state.listRows({ recipientId: row.recipientId, includeUnsettled: true }) || [];
          for (const candidate of siblingRows) {
            if (!candidate || !candidate.filename || !candidate.digest) continue;
            if (candidate.filename === row.filename && candidate.digest === row.digest) continue;
            targets.push(candidate);
          }
        } catch { /* best-effort sibling settlement */ }
      }
      for (const target of targets) {
        if (stopped) return;
        const targetMarker = markerFor(target.recipientId, target.filename, target.digest);
        clearStall(targetMarker);
        pendingRows.delete(targetMarker);
        try { await settleGone(target, reasonTag); } catch { /* best-effort */ }
      }
    }).catch(() => {});
  }
  function reportDeliveryNack(row, blockedKey, errorMessage, explicitReason = null, source = 'ring', meta = null) {
    if (!row || !row.recipientId || !row.filename || !row.digest) return;
    if (stopped || nackUnsupported || typeof node?.provider?.deliveryNack !== 'function') return;
    const reason = explicitReason || classifyBlockedReason(errorMessage);
    const dedupeKey = row.filename + '|' + row.digest + '|' + reason;
    if (reportedNacks.has(dedupeKey)) return;
    if (reportedNacks.size >= 256) reportedNacks.delete(reportedNacks.keys().next().value);
    reportedNacks.set(dedupeKey, now());
    const doorEntry = listDoorbell().find((item) => item.agentId === blockedKey || (item.sessionId && item.sessionId === blockedKey)) || null;
    const runtime = (meta && typeof meta.runtime === 'string' && meta.runtime) || (doorEntry && doorEntry.plug) || null;
    const wakeMethod = (meta && typeof meta.wakeMethod === 'string' && meta.wakeMethod) || (source === 'stall' ? 'stall-check' : 'doorbell-ring');
    const detail = sanitizeDiagText((meta && meta.detail) || errorMessage || null, 160);
    Promise.resolve(node.provider.deliveryNack({
      recipientId: row.recipientId,
      filename: row.filename,
      digest: row.digest,
      reason,
      ...(runtime ? { runtime } : {}),
      wakeMethod,
      ...(detail ? { detail } : {}),
    }, { fallbackToBlocked: false })).catch((err) => {
      const perm = permanentNackReason(err);
      if (perm) {
        settlePermanentNack(row, perm);
      } else if (isRouteUnsupportedError(err)) {
        nackUnsupported = true;
      } else {
        reportedNacks.delete(dedupeKey);
      }
    });
  }
  function reportBlocked(recipientId, errorMessage, explicitReason = null, source = 'ring', meta = null) {
    const key = canonicalBlockedId(recipientId);
    if (!key || stopped || blockedUnsupported || typeof node?.provider?.blocked !== 'function') return;
    const reason = explicitReason || classifyBlockedReason(errorMessage);
    const markerKey = meta && typeof meta.marker === 'string' && meta.marker ? meta.marker : null;
    const submittedAt = meta && typeof meta.firstSubmittedAt === 'number' ? meta.firstSubmittedAt : null;
    const prev = reportedBlocked.get(key);
    const isFreshPerMailStall = source === 'stall'
      && reason === 'agent_cannot_start_turn'
      && Boolean(markerKey)
      && (!prev || prev.marker !== markerKey)
      && (!prev || submittedAt === null || submittedAt > prev.at);
    if (prev && prev.reason === reason && !isFreshPerMailStall) {
      if (source === 'stall' && prev.source !== 'stall') prev.source = 'stall';
      return;
    }
    if (!reportedBlocked.has(key) && reportedBlocked.size >= 256) {
      reportedBlocked.delete(reportedBlocked.keys().next().value);
    }
    const entry = { reason, source, at: now(), ...(markerKey ? { marker: markerKey } : {}) };
    reportedBlocked.set(key, entry);
    const doorEntry = listDoorbell().find((item) => item.agentId === key || (item.sessionId && item.sessionId === key)) || null;
    const runtime = (meta && typeof meta.runtime === 'string' && meta.runtime) || (doorEntry && doorEntry.plug) || null;
    const wakeMethod = (meta && typeof meta.wakeMethod === 'string' && meta.wakeMethod) || (source === 'stall' ? 'stall-check' : 'doorbell-ring');
    const detail = sanitizeDiagText((meta && meta.detail) || errorMessage || null, 160);
    const diagMeta = { ...(runtime ? { runtime } : {}), wakeMethod, ...(detail ? { detail } : {}) };
    Promise.resolve(node.provider.blocked({ recipientId: key, reason, clear: false }, diagMeta)).catch((err) => {
      if (permanentNackReason(err)) {
        return;
      }
      if (isRouteUnsupportedError(err)) {
        blockedUnsupported = true;
      } else if (reportedBlocked.get(key) === entry) {
        reportedBlocked.delete(key);
      }
    });
  }
  function clearBlocked(recipientId, fallbackId = null, { onlySource = null } = {}) {
    const key = canonicalBlockedId(recipientId, fallbackId);
    const targets = new Set();
    if (key) targets.add(key);
    if (recipientId) targets.add(recipientId);
    if (fallbackId) targets.add(fallbackId);
    for (const target of targets) {
      if (!target) continue;
      const existing = reportedBlocked.get(target);
      if (!existing) continue;
      if (onlySource && existing.source !== onlySource) continue;
      reportedBlocked.delete(target);
      if (stopped || blockedUnsupported || typeof node?.provider?.blocked !== 'function') continue;
      Promise.resolve(node.provider.blocked({ recipientId: target, reason: 'other', clear: true })).catch((err) => {
        if (permanentNackReason(err)) {
          return;
        }
        if (isRouteUnsupportedError(err)) {
          blockedUnsupported = true;
        } else if (!stopped && !reportedBlocked.has(target)) {
          reportedBlocked.set(target, existing);
        }
      });
    }
  }
  function clearStall(marker) {
    const item = pendingStalls.get(marker);
    if (!item) return;
    pendingStalls.delete(marker);
    if (item.timer) { clearTimeout(item.timer); item.timer = null; }
  }
  function rearmIfBusy(marker, item) {
    if (stopped || ledger.signed[marker]) return;
    if (now() - item.firstSubmittedAt < watchTtlMs) {
      armStall(marker, item.agentId, item.blockedKey, item.firstSubmittedAt, item.row || null);
    }
  }
  async function evaluateStall(marker) {
    const item = pendingStalls.get(marker);
    if (!item) return;
    clearStall(marker);
    if (stopped) return;
    if (ledger.signed[marker]) {
      clearBlocked(item.blockedKey, item.agentId);
      return;
    }
    if (signFromRecord(marker, item.agentId)) {
      clearBlocked(item.blockedKey, item.agentId);
      prioritizeMarker(marker);
      if (node) {
        Promise.resolve()
          .then(() => node.installation.receiver.recover())
          .then(() => node.installation.receiver.drain())
          .then(() => onSigned(marker), () => { /* the next event or start reconciles it */ });
      }
      return;
    }
    const liveEntries = doorbell.list();
    const entry = liveEntries.find((e) => e.agentId === item.agentId || (e.sessionId && e.sessionId === item.agentId)) || null;
    if (!entry) {
      reportBlocked(item.blockedKey, null, 'no_live_session', 'stall', { marker, detail: 'doorbell_entry_missing' });
      reportDeliveryNack(item.row || pendingRows.get(marker), item.blockedKey, null, 'no_live_session', 'stall', { marker, detail: 'doorbell_entry_missing' });
      return;
    }
    const entryStatus = typeof entry.status === 'string' ? entry.status : (typeof entry.sessionStatus === 'string' ? entry.sessionStatus : null);
    if (entry.isBusy === true || entryStatus === 'busy') {
      rearmIfBusy(marker, item);
      return;
    }
    const isInstalledOrSelf = entry.selfRegistered === true || listPlugs({ plugsDirs }).some((plug) => plug.name === entry.plug);
    const hasLinkedSession = Boolean(entry.sessionId && entry.sessionId !== entry.agentId);
    const inspectFn = typeof inspectSessionState === 'function'
      ? inspectSessionState
      : (typeof agentSync?.inspectSessionState === 'function' ? agentSync.inspectSessionState : null);
    let inspectSummary = 'none';
    if (inspectFn) {
      let state = null;
      try {
        state = await inspectFn({ agentId: entry.agentId, sessionId: entry.sessionId || null, plug: entry.plug || null, receiptFile: entry.receiptFile || null });
      } catch { state = null; }
      if (stopped || ledger.signed[marker]) return;
      if (state === 'busy' || (state && typeof state === 'object' && state.busy === true)) {
        rearmIfBusy(marker, item);
        return;
      }
      if (state === 'no_live_session' || state === 'gone' || (state && typeof state === 'object' && state.alive === false)) {
        reportBlocked(item.blockedKey, null, 'no_live_session', 'stall', { marker, runtime: entry.plug || null, detail: 'no_receipt_session_gone' });
        reportDeliveryNack(item.row || pendingRows.get(marker), item.blockedKey, null, 'no_live_session', 'stall', { marker, runtime: entry.plug || null, detail: 'no_receipt_session_gone' });
        return;
      }
      const isIndeterminate = state === null
        || state === 'unknown'
        || (state && typeof state === 'object' && state.alive !== false && state.busy !== true && state.idle !== true);
      if (isIndeterminate && (isInstalledOrSelf || hasLinkedSession)) {
        const elapsed = now() - item.firstSubmittedAt;
        if (elapsed < effectiveMaxUnknownWaitMs) {
          const remaining = effectiveMaxUnknownWaitMs - elapsed;
          armStall(marker, item.agentId, item.blockedKey, item.firstSubmittedAt, item.row || null, {
            delayMs: Math.min(effectiveBlockedStallMs, remaining),
          });
          return;
        }
      }
      inspectSummary = state === null ? 'null' : (typeof state === 'string' ? state : (state.idle ? 'idle' : 'unknown'));
    }
    const stallDetail = 'no_receipt_after_' + effectiveBlockedStallMs + 'ms inspect=' + inspectSummary +
      ' session=' + (hasLinkedSession ? 'linked' : 'none') +
      ' receipt=' + (!entry.receiptFile ? 'none' :
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.jsonl$/i.test(path.basename(entry.receiptFile)) ? 'uuid' : 'other') +
      ' installed=' + (entry.selfRegistered === true ? 'self' : (isInstalledOrSelf ? 'yes' : 'no'));
    reportBlocked(item.blockedKey, null, 'agent_cannot_start_turn', 'stall', {
      marker,
      firstSubmittedAt: item.firstSubmittedAt,
      runtime: entry.plug || null,
      // Only report binding shape. Session IDs, paths and commands stay local.
      detail: stallDetail,
    });
    reportDeliveryNack(item.row || pendingRows.get(marker), item.blockedKey, null, 'agent_cannot_start_turn', 'stall', {
      marker,
      runtime: entry.plug || null,
      detail: stallDetail,
    });
  }
  function armStall(marker, agentId, blockedKey, firstSubmittedAt = now(), row = null, { delayMs = effectiveBlockedStallMs, submittedAt = now() } = {}) {
    if (stopped || !marker || ledger.signed[marker]) return;
    clearStall(marker);
    while (pendingStalls.size >= maxKept) {
      clearStall(pendingStalls.keys().next().value);
    }
    const effectiveDelay = Number.isFinite(delayMs) ? Math.max(10, Math.floor(delayMs)) : effectiveBlockedStallMs;
    const item = { agentId, blockedKey, row: row || pendingRows.get(marker) || null, firstSubmittedAt, submittedAt, timer: null };
    item.timer = setTimeout(() => {
      item.timer = null;
      void evaluateStall(marker);
    }, effectiveDelay);
    if (typeof item.timer.unref === 'function') item.timer.unref();
    pendingStalls.set(marker, item);
  }
  // The agent's own hook event is the signature: it is recorded the moment it arrives, and that same event asks the receiver
  // to reconcile, so the post moves from uncertain to accepted with the event's time. Nothing waits on a timer.
  const unsubscribe = portBus.subscribe((event) => {
    if (!event.agentId || event.port !== 'UserPromptSubmit' || typeof event.input?.prompt !== 'string') return;
    const target = listDoorbell().find(row => row.agentId === event.agentId);
    const rt = target ? receiptRuntime(target.plug) : null;
    if (!target || !target.sessionId || target.sessionId !== event.sessionId || target.plug !== event.plug ||
        (typeof rt?.receivedInput !== 'function' && typeof rt?.driver?.verifyReceipt !== 'function') ||
        (event.input.session_id && event.input.session_id !== event.sessionId) || event.input.agent_id) return;
    const text = event.input.prompt;
    const signedNow = [];
    const candidates = new Map([...Object.entries(ledger.pending), ...ephemeralPending.entries()]);
    for (const [marker, recipientId] of candidates) {
      if (recipientId !== event.agentId || !text.includes(marker)) continue;
      ledger.signed[marker] = { agentId: event.agentId, at: event.at, port: event.port, plug: event.plug || null, sessionId: event.sessionId || null };
      delete ledger.pending[marker];
      ephemeralPending.delete(marker);
      signedNow.push(marker);
    }
    if (!signedNow.length) return;
    save();
    for (const marker of signedNow) clearStall(marker);
    clearBlocked(event.agentId, event.sessionId);
    if (event.sessionId) clearBlocked(event.sessionId, event.agentId);
    for (const marker of signedNow) prioritizeMarker(marker);
    if (node) Promise.resolve().then(() => node.installation.receiver.recover()).then(() => node.installation.receiver.drain())
      .then(() => { for (const marker of signedNow) onSigned(marker); }, () => { /* the next event or start reconciles it */ });
  });
  const proofOf = (row, marker) => {
    const signed = ledger.signed[marker];
    return signed && signed.agentId === (agentOf(row.recipientId) || row.recipientId)
      ? { agentId: row.recipientId, filename: row.filename, digest: row.digest, marker, receivedAt: signed.at, ...(signed.sessionId ? { nativeSessionId: signed.sessionId } : {}) }
      : null;
  };
  // an agent is offered Memos exactly when the Node's Memo route would accept its hook; the Carrier's one check (memoHookInput) answers, no runtime list is copied here.
  const servesMemo = (entry) => { try { memoHookInput({ event: 'UserPromptSubmit', runtime: entry.plug, runtimeAgentHandle: entry.agentId, naturalTurnId: 'capability' }); return true; } catch { return false; } };
  const directory = () => doorbell.list().flatMap((entry) => {
    const capabilities = Array.isArray(entry.mailCapabilities) && entry.mailCapabilities.length
      ? entry.mailCapabilities.filter((m) => m !== 'memo' || servesMemo(entry))
      : (servesMemo(entry) ? ['agentmail', 'memo'] : ['agentmail']);
    const sessionId = entry.sessionId || entry.agentId;
    const row = {
      agentId: entry.agentId,
      sessionId,
      runtime: entry.plug || 'plug',
      mailCapabilities: capabilities.length ? capabilities : ['agentmail'],
      ...(entry.displayName ? { displayName: entry.displayName } : {}),
      ...(entry.receiptFile ? { nativeSessionId: sessionId, nativeTranscriptPath: entry.receiptFile } : {}),
    };
    // The session the agent is live on is a second name for it: a post addressed there is the same agent's.
    return entry.sessionId && entry.sessionId !== entry.agentId ? [row, { ...row, agentId: entry.sessionId }] : [row];
  });
  // A receiver that starts on a computer with a long mail history must not replay it: a post is rung only when it was accepted after its agent was put on
  // the Doorbell (two minutes of grace). A post whose accepted time cannot be read is not rung. The rest stay unrung where they are.
  const acceptedAt = (filename) => { const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)_/.exec(String(filename || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN; };
  // Most of Central's own posts (decision-<hash>.json) carry no time in their name. On a fresh install (no saved cursor),
  // such a post is live only once the receiver finishes its first catch-up and opens its stream; on restart with a persisted
  // cursor, catch-up returns only post-cursor live events so caughtUp starts true.
  let caughtUp = false;
  let streamOpened = false;
  const deliverable = (row) => {
    const findIn = (items) => items.find((item) => item.agentId === row?.recipientId || (item.sessionId && item.sessionId === row?.recipientId));
    const entry = findIn(listDoorbell()) || findIn(doorbell.list());
    const since = Date.parse(entry?.registeredAt || '');
    if (!Number.isFinite(since)) return false;
    const at = acceptedAt(row?.filename);
    return Number.isFinite(at) ? at >= since - 120000 : caughtUp;
  };
  const onSkipped = (row, { stage } = {}) => {
    if (!row || stopped) return;
    if ((row.mode || 'agentmail') === 'memo') return;
    if (row.expiresAt != null) {
      const exp = Date.parse(row.expiresAt);
      if (Number.isFinite(exp) && exp <= now()) return;
    }
    if (stage === 'ingest' && !caughtUp) return;
    // Only NACK no_live_session when the recipient is genuinely absent from the Doorbell (not when deliverable() filtered backlog).
    const onDoorbell = Boolean(
      agentOf(row.recipientId) ||
      doorbell.list().find((item) => item.agentId === row.recipientId || (item.sessionId && item.sessionId === row.recipientId)) ||
      (node && typeof node.resolveBinding === 'function' && node.resolveBinding(row.recipientId)),
    );
    if (onDoorbell) return;
    reportDeliveryNack(row, row.recipientId, null, 'no_live_session', 'unadmitted', {
      wakeMethod: 'doorbell-admission',
      detail: 'recipient_not_on_doorbell_' + (stage || 'ingest'),
    });
  };
  let lastWakeAt = 0;
  function prepareWakeRefresh() {
    if (stopped) return;
    lastWakeAt = now();
    if (typeof agentSync?.sync === 'function') { try { agentSync.sync(); } catch { /* best-effort */ } }
    try { node?.provider?.invalidateRoster?.(); } catch { /* best-effort */ }
    if (typeof receiverOptions?.onWakeRefresh === 'function') {
      try { Promise.resolve(receiverOptions.onWakeRefresh()).catch(() => {}); } catch { /* best-effort */ }
    }
  }
  const activeLeases = new Map(); // agentId -> { agentId, sessionId, runtime, updatedAt }
  function recordLease(lease) {
    if (!lease || typeof lease !== 'object') return false;
    const agentId = typeof lease.agentId === 'string' ? lease.agentId.trim() : '';
    const sessionId = typeof lease.sessionId === 'string' ? lease.sessionId.trim() : '';
    if (!agentId) return false;
    if (!sessionId || lease.released === true || lease.action === 'release') {
      return activeLeases.delete(agentId);
    }
    const prev = activeLeases.get(agentId);
    const next = {
      agentId,
      sessionId,
      runtime: typeof lease.runtime === 'string' && lease.runtime.trim() ? lease.runtime.trim() : (prev?.runtime || null),
      updatedAt: typeof lease.updatedAt === 'string' && lease.updatedAt ? lease.updatedAt : new Date(now()).toISOString(),
    };
    const changed = !prev || prev.sessionId !== next.sessionId || prev.runtime !== next.runtime;
    activeLeases.set(agentId, next);
    return changed;
  }
  async function refreshLeases(signal) {
    if (stopped || typeof node?.provider?.sessionLeases !== 'function') return [...activeLeases.values()];
    try {
      const res = await node.provider.sessionLeases(signal);
      if (res && res.ok && Array.isArray(res.leases)) {
        let changed = false;
        const seenAgents = new Set();
        for (const lease of res.leases) {
          const agentId = lease && typeof lease.agentId === 'string' ? lease.agentId.trim() : '';
          if (agentId && lease.released !== true && lease.action !== 'release' && typeof lease.sessionId === 'string' && lease.sessionId.trim()) {
            seenAgents.add(agentId);
          }
          if (recordLease(lease)) changed = true;
        }
        for (const existingAgentId of [...activeLeases.keys()]) {
          if (!seenAgents.has(existingAgentId)) {
            activeLeases.delete(existingAgentId);
            changed = true;
          }
        }
        if (changed && typeof onAgentsChanged === 'function') {
          try { onAgentsChanged('lease'); } catch { /* isolate */ }
        }
      }
    } catch { /* best-effort */ }
    return [...activeLeases.values()];
  }
  function getLeases() {
    return [...activeLeases.values()].map((item) => ({ ...item }));
  }
  async function getRoster(signal) {
    const cached = typeof node?.provider?.getCachedRoster === 'function' ? node.provider.getCachedRoster() : [];
    if (cached.length > 0) return cached;
    if (typeof node?.provider?.fetchRoster === 'function') {
      try {
        await node.provider.fetchRoster(signal);
        return typeof node?.provider?.getCachedRoster === 'function' ? node.provider.getCachedRoster() : [];
      } catch { /* best-effort */ }
    }
    return cached;
  }
  async function bindSession({ sessionId, agentId, runtime, switchWake = true } = {}, signal) {
    if (typeof node?.provider?.bindSession !== 'function') {
      throw Object.assign(new Error('bind_session_unavailable'), { status: 503 });
    }
    const res = await node.provider.bindSession({ sessionId, agentId, runtime, switchWake }, signal);
    if (agentSync && typeof agentSync.applyBindingUpdates === 'function') {
      agentSync.applyBindingUpdates({
        bindings: [{
          sessionId,
          agentId: res?.agentId || agentId,
          ...(runtime ? { runtime } : {}),
          ...(res?.agentName ? { displayName: res.agentName } : {}),
        }],
      }, { now });
    }
    if (switchWake) {
      recordLease({ agentId: res?.agentId || agentId, sessionId, runtime });
    }
    node?.provider?.invalidateRoster?.();
    scheduleRefresh();
    if (typeof onAgentsChanged === 'function') {
      try { onAgentsChanged('bind'); } catch { /* isolate */ }
    }
    return res;
  }
  async function switchWakeLease({ agentId, sessionId, runtime } = {}, signal) {
    if (typeof node?.provider?.switchWakeLease !== 'function') {
      throw Object.assign(new Error('switch_wake_unavailable'), { status: 503 });
    }
    const res = await node.provider.switchWakeLease({ agentId, sessionId, runtime }, signal);
    recordLease({ agentId, sessionId, runtime });
    if (typeof onAgentsChanged === 'function') {
      try { onAgentsChanged('lease'); } catch { /* isolate */ }
    }
    return res;
  }
  node = install({
    root, credential, credentials, getCredentials, fetchImpl, provider, directory, deliverable, onSkipped,
    // Only agents on this Doorbell are this receiver's business: other posts are passed over, never staged, refused or published (the PC's own history).
    receiverOptions: { ...receiverOptions, registeredOnly: true, onWakeRefresh: prepareWakeRefresh }, onStreamStart: () => { const firstStream = !streamOpened; streamOpened = true; caughtUp = true; if (firstStream && prioritizeSigned() > 0 && node) Promise.resolve().then(() => node.installation.receiver.drain()).catch(() => {}); void refreshLeases(); try { onRunning(); } catch { /* a status write never stops the receiver */ } },
    ...(agentSync || typeof onUpdateAvailable === 'function' || typeof onAgentsChanged === 'function' ? {
      onStreamEvent: (frame) => {
        if (frame?.event === 'node_update_available') {
          if (typeof onUpdateAvailable === 'function') {
            try { Promise.resolve(onUpdateAvailable(frame.data, frame)).catch(() => {}); } catch { /* update push must not affect mail */ }
          }
          return;
        }
        const { event, data } = frame || {};
        if (event === 'agent_session_lease_updated') {
          let leaseChanged = false;
          if (data && Array.isArray(data.leases)) {
            for (const item of data.leases) if (recordLease(item)) leaseChanged = true;
          } else if (data) {
            leaseChanged = recordLease(data);
          }
          if (leaseChanged && typeof onAgentsChanged === 'function') {
            try { onAgentsChanged('lease'); } catch { /* isolate */ }
          }
          if (!agentSync) return;
        }
        if (!agentSync) return;
        if (event === 'roster_updated' || !data) {
          node?.provider?.invalidateRoster?.();
          scheduleRefresh();
          if (typeof onAgentsChanged === 'function') {
            try { onAgentsChanged('roster'); } catch { /* isolate */ }
          }
          return;
        }
        const beforeIds = new Set(listDoorbell().map((item) => item.agentId));
        const changed = agentSync.applyBindingUpdates(data, { now });
        if (!changed) agentSync.sync();
        const afterIds = new Set(listDoorbell().map((item) => item.agentId));
        const membershipChanged = beforeIds.size !== afterIds.size || [...afterIds].some((id) => !beforeIds.has(id));
        if (changed || membershipChanged || (data && typeof data.agentId === 'string' && afterIds.has(data.agentId))) {
          node?.provider?.invalidateRoster?.();
          scheduleRefresh();
        }
        if (typeof onAgentsChanged === 'function') {
          try { onAgentsChanged('binding'); } catch { /* isolate */ }
        }
      },
    } : {}),
    ...(agentSync ? {
      onSessionBindings: (bindings) => {
        if (!Array.isArray(bindings) || !bindings.length) return false;
        return agentSync.applyBindingUpdates({ bindings }, { now });
      },
      onRoster: (live, meta) => {
        if (meta && meta.sessionBindingsApplied) return false;
        if (!Array.isArray(live) || !live.length) return false;
        return agentSync.applyBindingUpdates({ recipients: live }, { now });
      },
      unboundSessionIds: () => agentSync.unboundSessionIds(),
    } : {}),
    resolveNaturalIdentity: async (input) => input?.trustedBinding || null,
    async submit({ row, content, binding }) {
      const agentId = agentOf(binding.agentId) || binding.agentId;
      const blockedKey = agentOf(row?.recipientId) || row?.recipientId || agentId;
      expect(content.marker, agentId);
      rememberRow(content.marker, row);
      let rung;
      try {
        rung = await doorbell.ring({ agentId, message: content.prompt, metadata: { filename: row.filename, digest: row.digest, marker: content.marker, mode: row.mode || 'agentmail' } });
      } catch (error) {
        reportBlocked(blockedKey, error?.message || error, null, 'ring', { marker: content.marker });
        reportDeliveryNack(row, blockedKey, error?.message || error, null, 'ring', { marker: content.marker });
        throw Object.assign(new Error('The doorbell could not ring: ' + (error?.message || error)), { notSubmitted: true });
      }
      if (!rung.ok) {
        const errMsg = rung.error || (rung.signal ? 'signal ' + rung.signal : 'exit ' + rung.exitCode);
        const isBusy = rung.busy === true
          || (rung.signal == null && rung.exitCode === 4)
          || /\bNATIVE_WRITER_BUSY\b|already running;\s*mail remains queued/i.test(errMsg);
        if (isBusy) {
          throw Object.assign(new Error('The doorbell recipient is busy: ' + errMsg), { notSubmitted: true, busy: true, code: 'NATIVE_WRITER_BUSY' });
        }
        const notSubmitted = rung.notSubmitted === true || (rung.signal == null && (rung.exitCode == null || rung.exitCode === 1 || rung.exitCode === 2));
        const wakeMethod = rung.mode ? 'doorbell-' + rung.mode : 'doorbell-ring';
        reportBlocked(blockedKey, errMsg, null, 'ring', { marker: content.marker, wakeMethod });
        if (notSubmitted) {
          reportDeliveryNack(row, blockedKey, errMsg, null, 'ring', { marker: content.marker, wakeMethod });
        } else {
          evaluatedStalls.delete(content.marker);
          if (typeof agentSync?.sync === 'function') { try { agentSync.sync(); } catch { /* best-effort post-ring sync */ } }
          watchRecord(content.marker, agentId);
          if (!ledger.signed[content.marker]) {
            armStall(content.marker, agentId, blockedKey, now(), row);
          }
        }
        throw Object.assign(new Error('The doorbell did not deliver: ' + errMsg), { notSubmitted });
      }
      clearBlocked(blockedKey, agentId, { onlySource: 'ring' });
      evaluatedStalls.delete(content.marker);
      if (typeof agentSync?.sync === 'function') { try { agentSync.sync(); } catch { /* best-effort post-ring sync */ } }
      const latestEntry = listDoorbell().find((item) => item.agentId === agentId || (item.sessionId && item.sessionId === agentId)) || null;
      watchRecord(content.marker, agentId);
      if (!ledger.signed[content.marker]) {
        armStall(content.marker, agentId, blockedKey, now(), row);
      }
      return {
        sessionId: latestEntry?.sessionId || null,
        nativeSessionId: latestEntry?.sessionId || null,
        nativeTranscriptPath: latestEntry?.receiptFile || null,
      };
    },
    // Answers at once: signed for, or not yet (the receiver keeps the post uncertain until the agent's hook signs for it).
    // Never mutates signed.json on reconcile polls; only writes signed.json if a receipt is actually signed.
    async observe({ row, marker, attemptedAt }) {
      const targetId = agentOf(row.recipientId) || row.recipientId;
      const known = proofOf(row, marker);
      if (known) { clearStall(marker); evaluatedStalls.delete(marker); clearBlocked(row?.recipientId, ledger.signed[marker]?.agentId || targetId); return known; }
      rememberEphemeral(marker, targetId);
      if (signFromRecord(marker, targetId)) { clearStall(marker); evaluatedStalls.delete(marker); clearBlocked(row?.recipientId, ledger.signed[marker]?.agentId || targetId); return proofOf(row, marker); }
      const stall = pendingStalls.get(marker);
      if (stall) {
        if (now() - stall.submittedAt >= effectiveBlockedStallMs) {
          await evaluateStall(marker);
          if (ledger.signed[marker]) return proofOf(row, marker);
        }
        return null;
      }
      if (typeof attemptedAt === 'number' && Number.isFinite(attemptedAt) && !evaluatedStalls.has(marker)) {
        rememberRow(marker, row);
        watchRecord(marker, targetId);
        if (ledger.signed[marker]) return proofOf(row, marker);
        const blockedKey = agentOf(row?.recipientId) || row?.recipientId || targetId;
        const elapsed = now() - attemptedAt;
        if (elapsed >= effectiveBlockedStallMs) {
          if (evaluatedStalls.size >= maxKept) evaluatedStalls.delete(evaluatedStalls.values().next().value);
          evaluatedStalls.add(marker);
          pendingStalls.set(marker, { agentId: targetId, blockedKey, row, firstSubmittedAt: attemptedAt, submittedAt: attemptedAt, timer: null });
          await evaluateStall(marker);
          if (ledger.signed[marker]) return proofOf(row, marker);
        } else {
          armStall(marker, targetId, blockedKey, attemptedAt, row, { delayMs: Math.max(10, effectiveBlockedStallMs - elapsed), submittedAt: attemptedAt });
        }
      }
      return null;
    },
  });
  try {
    const savedCursor = node?.installation?.state && typeof node.installation.state.loadMetadata === 'function'
      ? node.installation.state.loadMetadata()?.cursor
      : null;
    if (typeof savedCursor === 'string' && savedCursor.length > 0) caughtUp = true;
  } catch { /* fresh or custom installation without persisted cursor */ }
  // A Memo is shown by the agent's own hook; it is signed for when its marker is in the agent's own record. The Node asks the receiver to confirm it when that
  // record changes (a file change, never a timer), and once at start for any Memo left uncertain by an earlier run.
  function watchMemo(marker, recipientId) {
    const file = recordFileOf(recipientId);
    if (!file || typeof node.reconcileMemos !== 'function') return;
    const entry = ensureFileWatcher(file);
    if (!entry) return;
    entry.memos.set(marker, { recipientId, expiresAt: now() + watchTtlMs });
    armTtlTimer(entry);
    void flushMemos(entry);
  }
  const naturalHook = async (input) => {
    const result = await node.naturalHook(input);
    const recipientId = input && input.trustedBinding && input.trustedBinding.recipientId;
    for (const receipt of (result && result.receipts) || []) if (receipt && receipt.marker && recipientId) watchMemo(receipt.marker, recipientId);
    return result;
  };
  function notifyDoorbellChanged() {
    if (stopped) return;
    node?.provider?.invalidateRoster?.();
    scheduleRefresh();
  }
  function notifyWake() {
    if (stopped) return false;
    const at = now();
    if (lastWakeAt > 0 && at >= lastWakeAt && at - lastWakeAt < wakeCoalesceMs) return false;
    lastWakeAt = at;
    prepareWakeRefresh();
    try { node?.provider?.resetTransport?.(); } catch { /* best-effort */ }
    const rx = node?.installation?.receiver;
    if (rx && typeof rx.wake === 'function') return rx.wake({ skipOnWakeRefresh: true });
    if (rx && typeof rx.refresh === 'function') return rx.refresh();
    return false;
  }
  function isRowUnsettled(canonicalAgentId, marker) {
    const st = node && node.installation && node.installation.state;
    const rows = st && typeof st.load === 'function' ? (st.load() && st.load().rows) || {} : {};
    for (const item of Object.values(rows)) {
      if (!item || !item.row || item.row.mode === 'memo' || !['submitting', 'uncertain'].includes(item.status)) continue;
      const targetId = agentOf(item.row.recipientId) || item.row.recipientId;
      if (targetId !== canonicalAgentId) continue;
      if (markerFor(item.row.recipientId, item.row.filename, item.row.digest) === marker) return true;
    }
    return false;
  }
  async function acknowledgeDoorbell({ agentId, marker, filename, digest, sessionId, receivedAt, entry } = {}) {
    const doorEntry = entry || listDoorbell().find((item) => item.agentId === agentId || (item.sessionId && item.sessionId === agentId)) || null;
    const canonicalAgentId = doorEntry ? doorEntry.agentId : (agentOf(agentId) || agentId);
    const candidateMarkers = [];
    if (typeof marker === 'string' && marker.trim()) {
      candidateMarkers.push(marker.trim());
    } else if (typeof filename === 'string' && filename && typeof digest === 'string' && digest) {
      candidateMarkers.push(markerFor(canonicalAgentId, filename, digest));
      if (doorEntry?.sessionId && doorEntry.sessionId !== canonicalAgentId) {
        candidateMarkers.push(markerFor(doorEntry.sessionId, filename, digest));
      }
      if (agentId && agentId !== canonicalAgentId && agentId !== doorEntry?.sessionId) {
        candidateMarkers.push(markerFor(agentId, filename, digest));
      }
    }
    if (!candidateMarkers.length) {
      throw Object.assign(new Error('marker_required'), {
        status: 400,
        body: { ok: false, error: 'marker_required', hint: 'Provide marker or both filename and digest.' },
      });
    }
    for (const candidate of candidateMarkers) {
      const existing = ledger.signed[candidate];
      if (existing && existing.agentId === canonicalAgentId) {
        return { ok: true, agentId: canonicalAgentId, marker: candidate, settled: true, duplicate: true, selfTest: false };
      }
    }
    let matchedMarker = null;
    const matchesOwner = (ownerId) => ownerId === canonicalAgentId || (doorEntry?.sessionId && ownerId === doorEntry.sessionId);
    for (const candidate of candidateMarkers) {
      if (matchesOwner(ledger.pending[candidate]) || matchesOwner(ephemeralPending.get(candidate)) || isRowUnsettled(canonicalAgentId, candidate)) {
        matchedMarker = candidate;
        break;
      }
    }
    if (!matchedMarker) {
      throw Object.assign(new Error('unknown_marker'), {
        status: 404,
        body: { ok: false, error: 'unknown_marker', hint: 'No active pending or unsettled AgentMail matches this marker for the agent.' },
      });
    }
    let verifiedIso;
    if (receivedAt != null) {
      const parsed = Date.parse(String(receivedAt));
      if (!Number.isFinite(parsed)) {
        throw Object.assign(new Error('invalid_received_at'), {
          status: 400,
          body: { ok: false, error: 'invalid_received_at', hint: 'receivedAt must be a valid ISO-8601 timestamp.' },
        });
      }
      verifiedIso = new Date(parsed).toISOString();
    } else {
      verifiedIso = new Date(now()).toISOString();
    }
    const ackSessionId = typeof sessionId === 'string' && sessionId.trim() && sessionId.length <= 200 ? sessionId.trim() : null;
    ledger.signed[matchedMarker] = {
      agentId: canonicalAgentId,
      at: verifiedIso,
      port: 'doorbell-ack',
      plug: doorEntry?.plug || doorEntry?.runtime || null,
      sessionId: ackSessionId || doorEntry?.sessionId || null,
    };
    delete ledger.pending[matchedMarker];
    ephemeralPending.delete(matchedMarker);
    save();
    clearStall(matchedMarker);
    evaluatedStalls.delete(matchedMarker);
    clearBlocked(canonicalAgentId, doorEntry?.sessionId || null);
    if (doorEntry?.sessionId) clearBlocked(doorEntry.sessionId, canonicalAgentId);
    prioritizeMarker(matchedMarker);
    if (node) {
      try {
        await node.installation.receiver.recover();
        await node.installation.receiver.drain();
        if (isRowUnsettled(canonicalAgentId, matchedMarker)) {
          prioritizeMarker(matchedMarker);
          await node.installation.receiver.drain();
        }
        onSigned(matchedMarker);
      } catch { /* signed.json preserves the receipt for the next reconcile pass */ }
    }
    return { ok: true, agentId: canonicalAgentId, marker: matchedMarker, settled: true, selfTest: false };
  }
  try { for (const entry of Object.values((node.installation.memoState && node.installation.memoState.load().memos) || {})) if (entry && entry.status === 'surface_uncertain' && entry.row && entry.row.marker) watchMemo(entry.row.marker, entry.row.recipientId); } catch { /* nothing left uncertain */ }
  return Object.freeze({ ...node, naturalHook, prioritizeSigned, notifyDoorbellChanged, notifyWake, acknowledgeDoorbell, getLeases, refreshLeases, getRoster, bindSession, switchWakeLease, async stop() { stopped = true; unsubscribe(); if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; } for (const marker of [...pendingStalls.keys()]) clearStall(marker); evaluatedStalls.clear(); for (const file of [...fileWatchers.keys()]) closeFileWatcher(file); recordCursors.clear(); ephemeralPending.clear(); pendingRows.clear(); reportedBlocked.clear(); reportedNacks.clear(); activeLeases.clear(); await node.stop(); } });
}

module.exports = { createNodeMail };
