'use strict';
// BUIL-2026-11-29-10 P3b-2: NLC Node's letterbox. The one shared receiver (createNodeInstallation in ../carrier-receiver-node.cjs,
// the same code the NLC app runs) runs inside Node. A post is handed to the agent by ringing its Doorbell with the post; it is signed
// for when the agent's own next hook event carries the post's marker, at that event's time. Node holds no runtime names.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createNodeInstallation } = require('../carrier-receiver-node.cjs');

function createNodeMail({ stateRoot, credential, doorbell, portBus, fetchImpl, provider, onSigned = () => {}, maxKept = 500, install = createNodeInstallation } = {}) {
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
    if (node) Promise.resolve().then(() => node.installation.receiver.recover()).then(() => node.installation.receiver.drain())
      .then(() => { for (const marker of signedNow) onSigned(marker); }, () => { /* the next event or start reconciles it */ });
  });
  const proofOf = (row, marker) => {
    const signed = ledger.signed[marker];
    return signed && signed.agentId === (agentOf(row.recipientId) || row.recipientId)
      ? { agentId: row.recipientId, filename: row.filename, digest: row.digest, marker, receivedAt: signed.at, ...(signed.sessionId ? { nativeSessionId: signed.sessionId } : {}) }
      : null;
  };
  const directory = () => doorbell.list().flatMap((entry) => {
    const row = { agentId: entry.agentId, sessionId: entry.sessionId || entry.agentId, runtime: entry.plug || 'plug', mailCapabilities: ['agentmail'], ...(entry.displayName ? { displayName: entry.displayName } : {}) };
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
    receiverOptions: { registeredOnly: true }, onStreamStart: () => { caughtUp = true; },
    resolveNaturalIdentity: async (input) => input?.trustedBinding || null,
    async submit({ row, content, binding }) {
      const agentId = agentOf(binding.agentId) || binding.agentId;
      expect(content.marker, agentId);
      let rung;
      try {
        rung = await doorbell.ring({ agentId, message: content.prompt, metadata: { filename: row.filename, digest: row.digest, marker: content.marker, mode: row.mode || 'agentmail' } });
      } catch (error) {
        throw Object.assign(new Error('The doorbell could not ring: ' + (error?.message || error)), { notSubmitted: true });
      }
      if (!rung.ok) throw Object.assign(new Error('The doorbell did not deliver: ' + (rung.error || 'exit ' + rung.exitCode)), { notSubmitted: rung.exitCode == null });
    },
    // Answers at once: signed for, or not yet (the receiver keeps the post uncertain until the agent's hook signs for it).
    async observe({ row, marker }) {
      const known = proofOf(row, marker);
      if (known) return known;
      expect(marker, agentOf(row.recipientId) || row.recipientId);
      return null;
    },
  });
  return Object.freeze({ ...node, async stop() { unsubscribe(); await node.stop(); } });
}

module.exports = { createNodeMail };
