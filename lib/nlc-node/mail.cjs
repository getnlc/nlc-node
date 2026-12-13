'use strict';
// BUIL-2026-11-29-10 P3b-2: NLC Node's letterbox. The one shared receiver (createNodeInstallation in ../carrier-receiver-node.cjs,
// the same code the NLC app runs) runs inside Node. A post is handed to the agent by ringing its Doorbell with the post; it is signed
// for when the agent's own next hook event carries the post's marker, at that event's time. Node holds no runtime names.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createNodeInstallation } = require('../carrier-receiver-node.cjs');
const { markerFor } = require('../agent-mail-memo-delivery.cjs');
const { memoHookInput } = require('../carrier-memo-facade.cjs');
const { listPlugs, loadPlug } = require('./plug-registry.cjs');

function createNodeMail({ stateRoot, credential, doorbell, portBus, plugsDirs, fetchImpl, provider, onSigned = () => {}, onRunning = () => {}, maxKept = 500, install = createNodeInstallation } = {}) {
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
  // Central addresses a post to the channel an agent is live on; for a desktop agent that is its session id. The Doorbell knows the agent by its own id.
  const agentOf = (id) => { const entry = doorbell.list().find((item) => item.agentId === id || (item.sessionId && item.sessionId === id)); return entry ? entry.agentId : null; };
  // The agent's own record. A plug that knows where an agent's conversation is kept names that file when it registers the agent; the post is signed for when
  // its marker is written there, at the time of the line that holds it. Only the end of the file is read (records are very large).
  const RECORD_TAIL = 8 * 1024 * 1024;
  const recordFileOf = (id) => { const entry = doorbell.list().find((item) => item.agentId === id || (item.sessionId && item.sessionId === id)); return entry && entry.receiptFile ? entry.receiptFile : null; };
  function findInRecord(file, marker) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size, start = Math.max(0, size - RECORD_TAIL), buffer = Buffer.alloc(size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      const text = buffer.toString('utf8'), at = text.lastIndexOf(marker);
      if (at < 0) return null;
      const NL = String.fromCharCode(10), from = text.lastIndexOf(NL, at) + 1, to = text.indexOf(NL, at), lineText = text.slice(from, to < 0 ? text.length : to);
      let stamp = null; try { const value = JSON.parse(lineText); stamp = Date.parse(value && value.timestamp); } catch { /* a partial first line */ }
      return { at: Number.isFinite(stamp) ? new Date(stamp).toISOString() : new Date(fs.fstatSync(fd).mtimeMs).toISOString() };
    } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
  }
  const plugReaders = new Map();
  function plugReceiptReader(plugName) {
    if (!plugName) return null;
    if (plugReaders.has(plugName)) return plugReaders.get(plugName);
    let reader = null;
    try {
      const plug = listPlugs({ plugsDirs }).find((item) => item.name === plugName);
      const mod = plug ? loadPlug(plug.file) : null;
      if (mod && mod.desktop && typeof mod.desktop.findReceipt === 'function') reader = mod.desktop.findReceipt;
    } catch { /* fall back to built-in record scan */ }
    plugReaders.set(plugName, reader);
    return reader;
  }
  function signFromRecord(marker, recipientId) {
    if (ledger.signed[marker]) return true;
    const entry = doorbell.list().find((item) => item.agentId === recipientId || (item.sessionId && item.sessionId === recipientId));
    const file = entry && entry.receiptFile ? entry.receiptFile : null;
    if (!file) return false;
    const reader = plugReceiptReader(entry.plug);
    let found = null;
    if (reader) {
      try { found = reader({ file, marker, agentId: entry.agentId, sessionId: entry.sessionId }); } catch { found = null; }
    } else {
      found = findInRecord(file, marker);
    }
    if (!found || !Number.isFinite(Date.parse(found.at))) return false;
    ledger.signed[marker] = { agentId: entry ? entry.agentId : recipientId, at: found.at, port: 'record-file', plug: entry?.plug || null, sessionId: entry?.sessionId || null };
    delete ledger.pending[marker]; save();
    return true;
  }
  function watchRecordPath(file, onChange, onError) {
    const base = path.basename(file);
    const active = new Map();
    const statWatchers = [];
    let closed = false;
    const closeAll = () => {
      if (closed) return;
      closed = true;
      for (const w of active.values()) { try { w.close(); } catch { /* closed */ } }
      active.clear();
      for (const { target, listener } of statWatchers) { try { fs.unwatchFile(target, listener); } catch { /* closed */ } }
      statWatchers.length = 0;
    };
    const attach = (target, filter) => {
      if (closed || active.has(target)) return;
      try {
        const w = fs.watch(target, { persistent: false }, (_event, name) => {
          if (closed) return;
          if (!filter || !name || filter(String(name))) {
            attach(file + '-wal', null);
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
    attach(file + '-wal', null);
    attach(path.dirname(file), (name) => name.startsWith(base));
    // On macOS, FSEvents does not reliably emit modification events for pwrite() calls on an already-open SQLite -wal fd until close.
    if (process.platform === 'darwin' && (file.endsWith('.db') || fs.existsSync(file + '-wal'))) {
      for (const target of [file + '-wal', file]) {
        const listener = (curr, prev) => {
          if (!closed && (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size || curr.ctimeMs !== prev.ctimeMs)) onChange();
        };
        try { fs.watchFile(target, { persistent: false, interval: 250 }, listener); statWatchers.push({ target, listener }); } catch { /* unavailable */ }
      }
    }
    if (active.size === 0 && statWatchers.length === 0) throw new Error('Unable to watch record path');
    return { close: closeAll };
  }
  const watchers = new Map(); // marker -> fs.FSWatcher: one per post waiting to be written into its agent's record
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
  function watchRecord(marker, recipientId) {
    const file = recordFileOf(recipientId);
    if (!file || watchers.has(marker)) return;
    const settle = () => {
      if (!signFromRecord(marker, recipientId)) return false;
      const watcher = watchers.get(marker); watchers.delete(marker); try { watcher && watcher.close(); } catch { /* closed */ }
      prioritizeMarker(marker);
      if (node) Promise.resolve().then(() => node.installation.receiver.recover()).then(() => node.installation.receiver.drain()).then(() => onSigned(marker), () => { /* the next event or start reconciles it */ });
      return true;
    };
    if (settle()) return;
    try { const watcher = watchRecordPath(file, () => { settle(); }, () => { watchers.delete(marker); }); watchers.set(marker, watcher); } catch { /* an unreadable record is signed for by the agent's own hook event or the next reconcile */ }
  }
  function expect(marker, recipientId) { if (!ledger.signed[marker] && ledger.pending[marker] !== recipientId) { ledger.pending[marker] = recipientId; save(); } }
  let node = null;
  // The agent's own hook event is the signature: it is recorded the moment it arrives, and that same event asks the receiver
  // to reconcile, so the post moves from uncertain to accepted with the event's time. Nothing waits on a timer.
  const unsubscribe = portBus.subscribe((event) => {
    if (!event.agentId) return;
    const text = JSON.stringify(event.input || {});
    const signedNow = [];
    for (const [marker, recipientId] of Object.entries(ledger.pending)) {
      if (recipientId !== event.agentId || !text.includes(marker)) continue;
      ledger.signed[marker] = { agentId: event.agentId, at: event.at, port: event.port, plug: event.plug || null, sessionId: event.sessionId || null };
      delete ledger.pending[marker];
      signedNow.push(marker);
    }
    if (!signedNow.length) return;
    save();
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
  // NN2-2026-12-04-01: an agent is offered Memos exactly when the Node's Memo route would accept its hook; the Carrier's one check (memoHookInput) answers, no runtime list is copied here.
  const servesMemo = (entry) => { try { memoHookInput({ event: 'UserPromptSubmit', runtime: entry.plug, runtimeAgentHandle: entry.agentId, naturalTurnId: 'capability' }); return true; } catch { return false; } };
  const directory = () => doorbell.list().flatMap((entry) => {
    const capabilities = Array.isArray(entry.mailCapabilities) && entry.mailCapabilities.length
      ? entry.mailCapabilities.filter((m) => m !== 'memo' || servesMemo(entry))
      : (servesMemo(entry) ? ['agentmail', 'memo'] : ['agentmail']);
    const row = { agentId: entry.agentId, sessionId: entry.sessionId || entry.agentId, runtime: entry.plug || 'plug', mailCapabilities: capabilities.length ? capabilities : ['agentmail'], ...(entry.displayName ? { displayName: entry.displayName } : {}) };
    // The session the agent is live on is a second name for it: a post addressed there is the same agent's.
    return entry.sessionId && entry.sessionId !== entry.agentId ? [row, { ...row, agentId: entry.sessionId }] : [row];
  });
  // A receiver that starts on a computer with a long mail history must not replay it: a post is rung only when it was accepted after its agent was put on
  // the Doorbell (two minutes of grace). A post whose accepted time cannot be read is not rung. The rest stay unrung where they are.
  const acceptedAt = (filename) => { const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)_/.exec(String(filename || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN; };
  // Most of Central's own posts (decision-<hash>.json) carry no time in their name. Such a post is live only once the receiver has finished its first
  // catch-up and opened its stream: whatever it reads before that is the installation's history, and a post that arrives after is new.
  let caughtUp = false;
  const deliverable = (row) => {
    const entry = doorbell.list().find((item) => item.agentId === row?.recipientId || (item.sessionId && item.sessionId === row?.recipientId));
    const since = Date.parse(entry?.registeredAt || '');
    if (!Number.isFinite(since)) return false;
    const at = acceptedAt(row?.filename);
    return Number.isFinite(at) ? at >= since - 120000 : caughtUp;
  };
  node = install({
    root, credential, fetchImpl, provider, directory, deliverable,
    // Only agents on this Doorbell are this receiver's business: other posts are passed over, never staged, refused or published (the PC's own history).
    receiverOptions: { registeredOnly: true }, onStreamStart: () => { const firstStream = !caughtUp; caughtUp = true; if (firstStream && prioritizeSigned() > 0 && node) Promise.resolve().then(() => node.installation.receiver.drain()).catch(() => {}); try { onRunning(); } catch { /* a status write never stops the receiver */ } },
    resolveNaturalIdentity: async (input) => input?.trustedBinding || null,
    async submit({ row, content, binding }) {
      const agentId = agentOf(binding.agentId) || binding.agentId;
      expect(content.marker, agentId);
      rememberRow(content.marker, row);
      let rung;
      try {
        rung = await doorbell.ring({ agentId, message: content.prompt, metadata: { filename: row.filename, digest: row.digest, marker: content.marker, mode: row.mode || 'agentmail' } });
      } catch (error) {
        throw Object.assign(new Error('The doorbell could not ring: ' + (error?.message || error)), { notSubmitted: true });
      }
      if (!rung.ok) throw Object.assign(new Error('The doorbell did not deliver: ' + (rung.error || 'exit ' + rung.exitCode)), { notSubmitted: rung.exitCode == null });
      watchRecord(content.marker, agentId);
    },
    // Answers at once: signed for, or not yet (the receiver keeps the post uncertain until the agent's hook signs for it).
    async observe({ row, marker }) {
      const known = proofOf(row, marker);
      if (known) return known;
      expect(marker, agentOf(row.recipientId) || row.recipientId);
      if (signFromRecord(marker, agentOf(row.recipientId) || row.recipientId)) return proofOf(row, marker);
      return null;
    },
  });
  // A Memo is shown by the agent's own hook; it is signed for when its marker is in the agent's own record. The Node asks the receiver to confirm it when that
  // record changes (a file change, never a timer), and once at start for any Memo left uncertain by an earlier run.
  function watchMemo(marker, recipientId) {
    const key = 'memo:' + marker, file = recordFileOf(recipientId);
    if (!file || watchers.has(key) || typeof node.reconcileMemos !== 'function') return;
    let running = false, again = false;
    const settle = async () => {
      if (running) { again = true; return; }
      running = true;
      try {
        do {
          again = false;
          const result = await node.reconcileMemos(recipientId);
          if (result && result.confirmed) { const watcher = watchers.get(key); watchers.delete(key); try { watcher && watcher.close(); } catch { /* closed */ } onSigned(marker); return; }
        } while (again);
      } catch { /* the next change of the record asks again */ } finally { running = false; }
    };
    try { const watcher = watchRecordPath(file, () => { settle(); }, () => { watchers.delete(key); }); watchers.set(key, watcher); } catch { /* an unreadable record is confirmed at the next start */ }
    settle();
  }
  const naturalHook = async (input) => {
    const result = await node.naturalHook(input);
    const recipientId = input && input.trustedBinding && input.trustedBinding.recipientId;
    for (const receipt of (result && result.receipts) || []) if (receipt && receipt.marker && recipientId) watchMemo(receipt.marker, recipientId);
    return result;
  };
  try { for (const entry of Object.values((node.installation.memoState && node.installation.memoState.load().memos) || {})) if (entry && entry.status === 'surface_uncertain' && entry.row && entry.row.marker) watchMemo(entry.row.marker, entry.row.recipientId); } catch { /* nothing left uncertain */ }
  return Object.freeze({ ...node, naturalHook, prioritizeSigned, async stop() { unsubscribe(); for (const watcher of watchers.values()) try { watcher.close(); } catch { /* closed */ } watchers.clear(); pendingRows.clear(); await node.stop(); } });
}

module.exports = { createNodeMail };
