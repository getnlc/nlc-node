'use strict';
// BUIL-2026-11-29-10 P3b-1 (the owner, 27 Nov 2026 ~10:25 AM SGT: "NLC Node stays runtime-agnostic with six universal ports
// (five lifecycle ports plus a doorbell); every runtime plugs itself in externally").
// The six fixed ports, and the in-process bus that announces each hook-port event the moment it arrives,
// so a waiting reader (the mail receipt) acts on the event itself; nothing here polls.
const { EventEmitter } = require('node:events');

const HOOK_PORTS = Object.freeze(['UserPromptSubmit', 'PreToolUse', 'PostCompaction', 'Stop', 'SessionStart']);
const PORTS = Object.freeze([...HOOK_PORTS, 'doorbell']);
const ALIASES = Object.freeze({ PostCompact: 'PostCompaction' });
const PLUG_NAME = /^[a-z][a-z0-9-]{0,39}$/;

function hookPort(name) {
  const text = String(name || '').trim();
  const port = ALIASES[text] || text;
  return HOOK_PORTS.includes(port) ? port : null;
}

function describePorts() {
  return { ports: PORTS.map((name) => ({ name, kind: name === 'doorbell' ? 'doorbell' : 'hook' })), aliases: ALIASES };
}

function createPortBus() {
  const events = new EventEmitter();
  events.setMaxListeners(0);
  return Object.freeze({
    emit(event) { events.emit('port', Object.freeze({ ...event })); },
    // Hears every hook-port event as it arrives; returns the call that stops listening.
    subscribe(listener) { const onPort = (event) => { try { listener(event); } catch { /* a listener's fault never stops the port */ } }; events.on('port', onPort); return () => events.off('port', onPort); },
    // Resolves with the first port event that matches, or null when the caller's own signal aborts. No timer lives here.
    waitFor(match, { signal } = {}) {
      return new Promise((resolve) => {
        if (signal?.aborted) return resolve(null);
        const finish = (value) => { events.off('port', onPort); signal?.removeEventListener('abort', onAbort); resolve(value); };
        const onPort = (event) => { let matched = false; try { matched = match(event) === true; } catch { matched = false; } if (matched) finish(event); };
        const onAbort = () => finish(null);
        events.on('port', onPort);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
}

module.exports = { HOOK_PORTS, PORTS, ALIASES, PLUG_NAME, hookPort, describePorts, createPortBus };
