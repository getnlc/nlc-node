'use strict';
// Unified 4-method runtime driver contract shared by every local/desktop plug.
// Uses Node built-ins only so plugs can stage this file beside standalone wake scripts.
const fs = require('node:fs');

const DRIVER_CONTRACT_VERSION = 1;
const REQUIRED_METHODS = Object.freeze(['discover', 'inspect', 'wake', 'verifyReceipt']);
const RUNTIME_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const DEFAULT_RECEIPT_TAIL_BYTES = 512 * 1024;

function readTranscriptTailLines(file, { maxBytes = DEFAULT_RECEIPT_TAIL_BYTES } = {}) {
  if (typeof file !== 'string' || !file) return null;
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_RECEIPT_TAIL_BYTES;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const size = Number.isFinite(st.size) ? st.size : 0;
    const start = Math.max(0, size - cap);
    const len = size - start;
    const buf = Buffer.alloc(len);
    if (len > 0) fs.readSync(fd, buf, 0, len, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return { lines: text ? text.split(/\r?\n/) : [], mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : Date.now() };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

function isValidRuntimeId(value) {
  return typeof value === 'string' && RUNTIME_ID_RE.test(value.trim());
}

function normalizeInspectResult(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string') {
    const token = raw.trim().toLowerCase();
    if (token === 'busy') return Object.freeze({ alive: true, busy: true, idle: false, status: 'busy' });
    if (token === 'idle') return Object.freeze({ alive: true, busy: false, idle: true, status: 'idle' });
    if (token === 'offline' || token === 'gone' || token === 'no_live_session') {
      return Object.freeze({ alive: false, busy: false, idle: false, status: 'offline' });
    }
    return Object.freeze({ alive: true, busy: false, idle: false, status: 'unknown' });
  }
  if (typeof raw === 'object') {
    const alive = raw.alive !== undefined ? Boolean(raw.alive) : raw.sessionAlive !== false;
    const busy = alive && (
      raw.busy === true ||
      raw.status === 'busy' ||
      raw.sessionStatus === 'busy' ||
      (Boolean(raw.isBusy) && raw.isIdle !== true)
    );
    const idle = alive && !busy && (
      raw.idle === true ||
      raw.status === 'idle' ||
      raw.sessionStatus === 'idle' ||
      raw.isIdle === true ||
      raw.busy === false
    );
    const status = !alive ? 'offline' : (busy ? 'busy' : (idle ? 'idle' : 'unknown'));
    return Object.freeze({ alive, busy, idle, status });
  }
  return null;
}

function validateDriver(driver) {
  const errors = [];
  if (!driver || typeof driver !== 'object') {
    return Object.freeze({ ok: false, runtime: null, methods: [], errors: ['driver must be an object'] });
  }
  const runtime = typeof driver.runtime === 'string' ? driver.runtime.trim() : '';
  if (!isValidRuntimeId(runtime)) errors.push('driver.runtime must be a valid runtime identifier');
  const methods = [];
  for (const name of REQUIRED_METHODS) {
    if (typeof driver[name] !== 'function') errors.push(`driver.${name} must be a function`);
    else methods.push(name);
  }
  return Object.freeze({ ok: errors.length === 0, runtime: runtime || null, methods, errors });
}

function createRuntimeDriver({
  runtime,
  discover,
  inspect,
  wake,
  verifyReceipt,
  claimsWake = null,
  completeWake = null,
} = {}) {
  const candidate = {
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: typeof runtime === 'string' ? runtime.trim() : '',
    discover,
    inspect,
    wake,
    verifyReceipt,
    ...(typeof claimsWake === 'function' ? { claimsWake } : {}),
    ...(typeof completeWake === 'function' ? { completeWake } : {}),
  };
  const check = validateDriver(candidate);
  if (!check.ok) {
    throw new Error('Invalid runtime driver contract: ' + check.errors.join('; '));
  }
  return Object.freeze(candidate);
}

module.exports = {
  DRIVER_CONTRACT_VERSION,
  REQUIRED_METHODS,
  DEFAULT_RECEIPT_TAIL_BYTES,
  isValidRuntimeId,
  normalizeInspectResult,
  validateDriver,
  createRuntimeDriver,
  readTranscriptTailLines,
};
