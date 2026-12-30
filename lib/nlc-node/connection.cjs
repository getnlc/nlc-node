'use strict';
// Piece G: the Node's outbound connection to the customer's NLC server (CONTRACT 1.1).
// Pair with a one-time code, keep one authenticated WebSocket alive, run commands through the dispatcher.
// No inbound ports. The machine token is only ever kept in the OS user store and never logged.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ensureStateRoot } = require('./local-state.cjs');

const BAD_CODE_MESSAGE = 'That code did not work. Ask your assistant for a new one.';
const NETWORK_MESSAGE = 'Could not reach NLC. Check your internet connection and try again.';
const BUSY_MESSAGE = 'Something went wrong on this computer. Try again.';
const AUTH_TIMEOUT_MS = 10000;
const CONNECT_TIMEOUT_MS = 15000;
const WAKE_GAP_MS = 15000;
const KEEPALIVE_MS = 20000;
const ACK_TIMEOUT_MS = 12000;
const BACKOFF_START_MS = 1000;
const BACKOFF_CAP_MS = 5000;
const JITTER_MS = 250;
const HOLD_MS = 15000;
const REFRESH_BEFORE_MS = 24 * 3600 * 1000;
const REFRESH_RETRY_MS = 5 * 60 * 1000;
const REFUSED_RETRY_MS = 60 * 1000; // a refused pairing is tried again this slowly while the owner is asked
const REFUSED_GIVE_UP_MS = 30 * 60 * 1000; // refused this long without one good sign-in: a computer the NLC no longer knows forgets its pairing; one the NLC still holds keeps it
const REFUSED_SLOW_RETRY_MS = 5 * 60 * 1000; // after half an hour of refusals a pairing the NLC still holds is tried this often
const REPLACED_RETRY_MS = 5 * 60 * 1000; // after another copy took the line, this Node tries again this often
const STOP_LOG_FILENAME = 'connection-stops.jsonl';
const MAX_TIMER_MS = 2147483647;
const TOKEN_FILENAME = 'node-token.bin';

function normalizeGrantedScopes(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return Object.freeze({
    wireHooks: src.wireHooks === true,
    opensky: src.opensky === true,
  });
}

// Sealed machine-token file in the Node state folder (DPAPI / Keychain protector from platform-adapters).
function createTokenStore({ stateRoot, protector } = {}) {
  if (!protector || typeof protector.protect !== 'function' || typeof protector.unprotect !== 'function') {
    throw new TypeError('credential protector is required');
  }
  const destination = path.join(ensureStateRoot(stateRoot), TOKEN_FILENAME);
  return Object.freeze({
    path: destination,
    async save(value) {
      const record = {
        machineId: String(value.machineId),
        token: String(value.token),
        expiresAt: String(value.expiresAt),
        ...(value.grantedScopes && typeof value.grantedScopes === 'object'
          ? { grantedScopes: normalizeGrantedScopes(value.grantedScopes) }
          : {}),
      };
      const sealed = Buffer.from(await protector.protect(Buffer.from(JSON.stringify(record), 'utf8')));
      if (!sealed.length) throw new Error('credential_protection_failed');
      const temporary = `${destination}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, sealed, { mode: 0o600 });
      fs.renameSync(temporary, destination);
    },
    async load() {
      let sealed;
      try { sealed = fs.readFileSync(destination); } catch (error) {
        if (error && error.code === 'ENOENT') return null;
        throw error;
      }
      try {
        const record = JSON.parse(Buffer.from(await protector.unprotect(sealed)).toString('utf8'));
        return record && record.token && record.machineId ? record : null;
      } catch { return null; }
    },
    async clear() {
      try { fs.unlinkSync(destination); } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
      if (typeof protector.clear === 'function') await protector.clear();
    },
  });
}

function normalizeCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function createConnection({
  origin, tokenStore, dispatcher, machineName = os.hostname(), os: osName = process.platform, version = '0.0.0',
  setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now(), random = Math.random,
  WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch, events = null, keepaliveMs = KEEPALIVE_MS, onStatus = () => {}, log = () => {},
  stateProvider = null, autoRequest = false, askEveryMs = 3000, askRetryMs = 15000,
  arch = process.arch, buildProvider = () => '', onUpdateNotice = null, startupProvider = () => null, onConnected = null, onWake = null,
} = {}) {
  if (!origin) throw new TypeError('origin is required');
  if (!tokenStore) throw new TypeError('tokenStore is required');
  if (!dispatcher || typeof dispatcher.handle !== 'function') throw new TypeError('dispatcher is required');
  const base = String(origin).replace(/\/+$/, '');
  const wsUrl = base.replace(/^http/i, 'ws') + '/node-ws';

  let status = 'unpaired';
  let cred = null;
  let ws = null;
  let gen = 0;
  let stopped = true;
  let attempt = 0;
  let authed = false;
  const timers = { reconnect: null, auth: null, keepalive: null, ack: null, refresh: null, ask: null };
  let lastTickAt = 0;
  let asking = null; // { requestId, secret } while this computer waits for the owner's Allow
  let refused = false; // the NLC refused the saved pairing; it is kept (a refusal alone never wipes it) and tried again while the owner is asked
  let refusedSince = 0;
  const held = new Map();
  let slowRefused = false; // half an hour of refusals passed on a pairing the NLC still holds: it is tried at the slow pace
  let keepPairing = false; // the NLC still holds this computer and only refused its token: half an hour of refusals does not end the pairing
  let pendingFreshPair = false; // true once right after pair/request/status or pair/exchange so initial scopes are applied once

  // Why the Node stopped connecting quickly is kept in one small file beside the pairing (never a token), so the next
  // time a computer sits offline the reason is on that computer.
  function recordStop(reason, detail) {
    try { log('connection: ' + reason + (detail ? ' ' + detail : '')); } catch { /* a logger must not break the link */ }
    try {
      if (!tokenStore.path) return;
      const file = path.join(path.dirname(tokenStore.path), STOP_LOG_FILENAME);
      let size = 0;
      try { size = fs.statSync(file).size; } catch { /* the first line */ }
      if (size > 65536) { try { fs.renameSync(file, file + '.1'); } catch { /* keep appending */ } }
      fs.appendFileSync(file, JSON.stringify({ at: new Date(now()).toISOString(), reason, detail: detail || undefined, status }) + '\n', { mode: 0o600 });
    } catch { /* the record is best effort */ }
  }

  const clearT = (name) => { if (timers[name] != null) { clearTimer(timers[name]); timers[name] = null; } };
  const setStatus = (next) => {
    if (status === next) return;
    status = next;
    log('status: ' + next);
    try { onStatus(next); } catch { /* a UI listener must not break the link */ }
  };

  async function post(route, body, bearer, timeoutMs = 15000) {
    const headers = { 'content-type': 'application/json' };
    if (bearer) headers.authorization = 'Bearer ' + bearer;
    return fetchImpl(base + route, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  }

  function send(obj) {
    try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  function dropSocket() {
    gen += 1;
    authed = false;
    clearT('auth'); clearT('keepalive'); clearT('ack');
    const old = ws; ws = null;
    if (old) { old.onopen = old.onmessage = old.onclose = old.onerror = null; try { old.close(); } catch { /* already closed */ } }
  }

  function goOffline() {
    dropSocket();
    if (stopped) return;
    if (refused) { scheduleRefusedRetry(); return; }
    if (status === 'replaced') { scheduleReplacedRetry(); return; }
    if (status === 'disconnected') return;
    setStatus('offline');
    scheduleReconnect();
  }

  function notifyWake(reason) {
    if (stopped) return;
    if (typeof onWake === 'function') {
      try { Promise.resolve(onWake({ reason })).catch(() => {}); } catch { /* a listener must not break the link */ }
    }
  }

  function scheduleReconnect() {
    if (stopped || !cred) return;
    clearT('reconnect');
    const delay = Math.min(BACKOFF_START_MS * (2 ** attempt), BACKOFF_CAP_MS) + Math.floor(random() * JITTER_MS);
    attempt += 1;
    const scheduledAt = now();
    timers.reconnect = setTimer(() => {
      timers.reconnect = null;
      if (now() - scheduledAt > Math.max(WAKE_GAP_MS, delay * 1.5)) {
        log('computer woke up');
        attempt = 0;
        notifyWake('clock-jump');
      }
      connect();
    }, delay);
  }

  // Tell the server which folders are shared and whether file access is paused (the dashboard shows it).
  function publishState() {
    if (!authed || !ws || typeof stateProvider !== 'function') return false;
    let snapshot;
    try { snapshot = stateProvider() || {}; } catch { return false; }
    const folders = Array.isArray(snapshot.folders) ? snapshot.folders.map((f) => ({ label: String(f.label), path: String(f.path) })) : [];
    return send({ type: 'node-state', paused: !!snapshot.paused, folders });
  }

  // Another copy of NLC Node signed in with the same pairing and took the line: stand down, do not fight for it. The other
  // copy may be gone a minute later (22 Nov: this Node stayed offline for good), so it tries again, slowly, by itself.
  function replaced() {
    dropSocket();
    clearT('reconnect');
    setStatus('replaced');
    recordStop('replaced', 'another copy took the line; trying again in ' + (REPLACED_RETRY_MS / 1000) + ' s');
    scheduleReplacedRetry();
  }
  function scheduleReplacedRetry() {
    clearT('reconnect');
    if (stopped || !cred) return;
    timers.reconnect = setTimer(() => { timers.reconnect = null; if (stopped || !cred) return; attempt = 0; connect(); }, REPLACED_RETRY_MS);
  }

  // A refused sign-in never wipes the saved pairing by itself: the NLC may still hold it (a rotation race,
  // a restart, a token that works a minute later). The window says Disconnected, the owner is asked to Allow in the
  // background, and the saved pairing is tried again slowly; a working sign-in cancels the ask. Only half an hour of
  // refusals with no good sign-in ends the pairing (the NLC has let this computer go).
  function revoked(reason) {
    keepPairing = reason === 'stale-token';
    dropSocket();
    clearT('reconnect'); clearT('refresh');
    if (!refused) { refusedSince = now(); recordStop('refused', 'the NLC did not accept the saved pairing; the owner is asked' + (keepPairing ? ' and the pairing is kept' : '')); }
    refused = true;
    setStatus('disconnected');
    if (autoRequest) requestLink().catch(() => {});
    scheduleRefusedRetry();
  }
  function scheduleRefusedRetry() {
    clearT('reconnect');
    if (stopped || !cred || !refused) return;
    timers.reconnect = setTimer(() => {
      timers.reconnect = null;
      if (stopped || !cred || !refused) return;
      if (now() - refusedSince >= REFUSED_GIVE_UP_MS) { gaveUp(); return; }
      attempt = 0; connect();
    }, slowRefused ? REFUSED_SLOW_RETRY_MS : REFUSED_RETRY_MS);
  }
  // Half an hour of refusals. A computer the NLC no longer knows (removed from the dashboard) forgets its pairing, as before.
  // A computer the NLC still holds, which only had its token refused, keeps the pairing and the owner's pending Allow and
  // tries again every few minutes (22 Nov: such a Node deleted its pairing and sat offline until opened by hand).
  function gaveUp() {
    if (!keepPairing) {
      dropSocket();
      clearT('reconnect'); clearT('refresh');
      refused = false; refusedSince = 0;
      cred = null;
      tokenStore.clear().catch(() => {});
      setStatus('disconnected');
      recordStop('refused-30-minutes', 'the NLC no longer knows this computer; the pairing is forgotten and the owner must allow it again');
      return;
    }
    dropSocket();
    clearT('reconnect');
    slowRefused = true;
    refusedSince = now();
    setStatus('disconnected');
    recordStop('refused-30-minutes', 'pairing kept; trying again every ' + (REFUSED_SLOW_RETRY_MS / 1000) + ' s');
    scheduleRefusedRetry();
  }

  function scheduleKeepalive() {
    clearT('keepalive');
    lastTickAt = now();
    timers.keepalive = setTimer(() => { timers.keepalive = null; keepaliveTick(); }, keepaliveMs);
  }
  // Sleep is invisible to a running program except as a jump in the clock: a keepalive that fires far later than it was
  // due means the computer slept. The old socket is dead even if it does not know it, so drop it, reset backoff and
  // reconnect right away instead of waiting for keepalive/backoff timers.
  function keepaliveTick() {
    const current = now();
    const wakeThreshold = Math.max(WAKE_GAP_MS, keepaliveMs * 1.5);
    const jumped = lastTickAt > 0 && (current - lastTickAt > wakeThreshold);
    lastTickAt = current;
    if (jumped) {
      log('computer woke up');
      attempt = 0;
      clearT('reconnect');
      notifyWake('clock-jump');
      if (!stopped && cred) connect();
      return;
    }
    if (!authed || !ws) return;
    sendKeepalive();
    scheduleKeepalive();
  }
  function sendKeepalive() {
    if (!authed || !ws) return;
    send({ type: 'keepalive' });
    if (timers.ack == null) timers.ack = setTimer(() => { timers.ack = null; log('link stopped answering'); goOffline(); }, ACK_TIMEOUT_MS);
  }

  function connect() {
    if (stopped || !cred) return;
    clearT('reconnect');
    dropSocket();
    const myGen = gen;
    let socket;
    try { socket = new WebSocketImpl(wsUrl); } catch { goOffline(); return; }
    ws = socket;
    // A connect that never answers (a network that changed under us, a half-open link after sleep) must not wait forever.
    timers.auth = setTimer(() => { timers.auth = null; if (gen === myGen && !authed) { log('connect did not finish'); goOffline(); } }, CONNECT_TIMEOUT_MS);
    socket.onopen = () => {
      if (gen !== myGen) return;
      clearT('auth');
      timers.auth = setTimer(() => { timers.auth = null; if (gen === myGen && !authed) { log('server did not finish the handshake'); goOffline(); } }, AUTH_TIMEOUT_MS);
    };
    socket.onmessage = (event) => { if (gen === myGen) onMessage(event.data); };
    // Node's built-in WebSocket reports a refused or dropped handshake as an error only (no close event).
    socket.onerror = () => { if (gen === myGen) goOffline(); };
    socket.onclose = () => { if (gen === myGen) goOffline(); };
  }

  let sentToken = '';
  function onMessage(raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'node-auth-challenge':
        if (cred) sentToken = cred.token;
        if (cred) send({
          type: 'node-auth', token: cred.token, machineId: cred.machineId, version,
          platform: osName, arch, build: buildProvider(), startup: startupProvider(),
          tools: typeof dispatcher.describeTools === 'function' ? dispatcher.describeTools() : undefined,
        });
        break;
      case 'node-auth-ok':
        authed = true; attempt = 0;
        clearT('auth');
        if (refused) { refused = false; refusedSince = 0; asking = null; clearT('ask'); }
        slowRefused = false;
        if (timers.refresh == null) scheduleRefresh(); // a refusal clears the renewal timer; a good sign-in brings it back
        setStatus('connected');
        publishState();
        scheduleKeepalive();
        flushHeld();
        // The line is up with a token the server just accepted: whatever this computer does once it is linked (connecting its agents to Central) starts here.
        if (typeof onConnected === 'function' && cred) {
          const freshPair = pendingFreshPair;
          pendingFreshPair = false;
          const grantedScopes = normalizeGrantedScopes(cred.grantedScopes);
          try {
            Promise.resolve(onConnected({ token: cred.token, machineId: cred.machineId, grantedScopes, freshPair })).catch(() => {});
          } catch { /* a listener must not break the link */ }
        }
        break;
      case 'node-auth-error':
        log('server did not accept this computer');
        // The token rotates every few minutes. A handshake that carried the previous token (wake from sleep, a second copy)
        // is not a revocation: take the newest saved token and sign in again. Only a refused newest token ends the pairing.
        tokenStore.load().then((saved) => {
          if (saved && saved.token !== sentToken) { cred = saved; attempt = 0; connect(); } else revoked(msg.reason);
        }).catch(() => revoked(msg.reason));
        break;
      case 'node-replaced':
        log('another copy of NLC Node took over');
        replaced();
        break;
      case 'keepalive':
        send({ type: 'keepalive-ack' });
        break;
      case 'keepalive-ack':
        clearT('ack');
        break;
      case 'cmd':
        runCommand(msg);
        break;
      case 'node-update-notice':
        // The server says a different published build of this computer's payload exists; the updater decides what to do.
        if (typeof onUpdateNotice === 'function') { try { onUpdateNotice(msg.notice); } catch { /* an updater fault must not break the link */ } }
        break;
      default:
        break; // anything newer is ignored
    }
  }

  function runCommand(msg) {
    const id = msg.id;
    if (typeof id !== 'string' && typeof id !== 'number') return;
    if (typeof msg.tool !== 'string') {
      reply({ type: 'res', id, ok: false, error: { code: 'BAD_ARGUMENT', message: 'That request had no tool name.' } });
      return;
    }
    const machineId = cred && cred.machineId;
    Promise.resolve()
      .then(() => dispatcher.handle(msg.tool, msg.args || {}, { machineId, requestId: id }))
      .catch(() => ({ ok: false, error: { code: 'BUSY', message: BUSY_MESSAGE } }))
      .then((out) => {
        if (out && out.ok) reply({ type: 'res', id, ok: true, result: out.result });
        else reply({ type: 'res', id, ok: false, error: (out && out.error) || { code: 'BUSY', message: BUSY_MESSAGE } });
      });
  }

  function reply(message) {
    if (authed && ws && send(message)) return;
    const key = String(message.id);
    const timer = setTimer(() => held.delete(key), HOLD_MS);
    const previous = held.get(key);
    if (previous) clearTimer(previous.timer);
    held.set(key, { message, timer });
  }
  function flushHeld() {
    for (const [key, entry] of [...held]) {
      clearTimer(entry.timer);
      held.delete(key);
      if (!(authed && ws && send(entry.message))) { reply(entry.message); break; }
    }
  }

  function parseExpiryMs(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
    const text = String(value == null ? '' : value).trim();
    if (!text) return NaN;
    if (/^\d+$/.test(text)) return Number(text);
    return Date.parse(text);
  }

  function scheduleRefresh() {
    clearT('refresh');
    if (!cred || stopped) return;
    const wait = Math.min(Math.max(0, parseExpiryMs(cred.expiresAt) - REFRESH_BEFORE_MS - now()), MAX_TIMER_MS);
    timers.refresh = setTimer(() => { timers.refresh = null; refreshNow(); }, Number.isFinite(wait) ? wait : REFRESH_RETRY_MS);
  }
  function retryRefresh() {
    clearT('refresh');
    if (!stopped && cred) timers.refresh = setTimer(() => { timers.refresh = null; refreshNow(); }, REFRESH_RETRY_MS);
  }
  async function refreshNow() {
    if (!cred) return;
    const mine = cred;
    try {
      const res = await post('/api/node/refresh', { machineId: mine.machineId, token: mine.token }, mine.token);
      if (res.status >= 500) throw new Error('server');
      if (!res.ok) { retryRefresh(); return; } // refused: the next login says so; the renewal is asked again later
      const data = await res.json();
      if (!data || !data.token) { retryRefresh(); return; }
      // The server has already rotated: this answer holds the only copy of the new token. It is kept and saved first, and a
      // failed save is tried again (22 Nov: a renewal that was not kept left the Node holding an older token).
      const next = {
        machineId: mine.machineId,
        token: data.token,
        expiresAt: data.expiresAt,
        ...(mine.grantedScopes ? { grantedScopes: normalizeGrantedScopes(mine.grantedScopes) } : {}),
      };
      if (cred === mine || (cred && cred.token === mine.token)) cred = next;
      await tokenStore.save(next);
      scheduleRefresh();
    } catch {
      retryRefresh();
    }
  }

  async function pair(code) {
    const clean = normalizeCode(code);
    let res;
    try {
      res = await post('/api/node/pair/exchange', { code: clean, machineName, os: osName, version });
    } catch { throw Object.assign(new Error(NETWORK_MESSAGE), { code: 'OFFLINE' }); }
    if (res.status === 429) throw Object.assign(new Error('Too many tries. Wait a minute and try again.'), { code: 'RATE_LIMIT' });
    if (res.status >= 500) throw Object.assign(new Error(NETWORK_MESSAGE), { code: 'OFFLINE' });
    let data = null;
    try { data = await res.json(); } catch { /* handled below */ }
    if (!res.ok || !data || !data.token || !data.machineId) throw new Error(BAD_CODE_MESSAGE);
    dropSocket();
    const grantedScopes = normalizeGrantedScopes(data.grantedScopes);
    cred = { machineId: data.machineId, token: data.token, expiresAt: data.expiresAt, grantedScopes };
    pendingFreshPair = true;
    await tokenStore.save(cred);
    stopped = false; attempt = 0;
    setStatus('connecting');
    scheduleRefresh();
    connect();
    return { machineId: cred.machineId, grantedScopes };
  }

  // No code: ask the NLC named in the download to link this computer. The NLC keeps the request as a pending
  // computer; the owner presses Allow in NLC Central; the answer (credentials, once) comes back here.
  async function requestLink() {
    if ((cred && !refused) || asking) return { state: asking ? 'asking' : 'linked' };
    clearT('ask');
    stopped = false;
    // After a refusal the window already says Disconnected (with its Allow hint): ask in the background, show nothing new.
    const quiet = status === 'disconnected';
    let res;
    try { res = await post('/api/node/pair/request', { machineName, os: osName, version }); } catch { if (!quiet) setStatus('unpaired'); retryAsk(); return { state: 'offline' }; }
    let data = null;
    try { data = await res.json(); } catch { /* handled below */ }
    if (!res.ok || !data || !data.requestId || !data.secret) { if (!quiet) setStatus('unpaired'); retryAsk(); return { state: 'refused' }; }
    asking = { requestId: data.requestId, secret: data.secret };
    if (!quiet) setStatus('asking');
    scheduleAsk();
    return { state: 'asking' };
  }
  // An NLC that did not answer is asked again on its own, so a computer opened while its NLC was briefly unreachable still links.
  function retryAsk() {
    if (!autoRequest || stopped || (cred && !refused) || asking) return;
    clearT('ask');
    timers.ask = setTimer(() => { timers.ask = null; if (!stopped && !(cred && !refused) && !asking) requestLink().catch(() => {}); }, askRetryMs);
  }
  function scheduleAsk() {
    clearT('ask');
    if (!asking || stopped) return;
    timers.ask = setTimer(() => { timers.ask = null; pollAsk(); }, askEveryMs);
  }
  async function pollAsk() {
    const mine = asking;
    if (!mine) return;
    let data = null;
    try {
      const res = await post('/api/node/pair/request/status', mine);
      if (res.status >= 500 || res.status === 429) throw new Error('server');
      data = await res.json();
    } catch { if (asking === mine) scheduleAsk(); return; }
    if (asking !== mine) return;
    const state = data && data.state;
    if (state === 'pending') { scheduleAsk(); return; }
    asking = null;
    if (state === 'allowed' && data.token && data.machineId) {
      dropSocket();
      const grantedScopes = normalizeGrantedScopes(data.grantedScopes);
      cred = { machineId: data.machineId, token: data.token, expiresAt: data.expiresAt, grantedScopes };
      pendingFreshPair = true;
      refused = false; refusedSince = 0; clearT('reconnect');
      await tokenStore.save(cred);
      stopped = false; attempt = 0;
      setStatus('connecting');
      scheduleRefresh();
      connect();
      return;
    }
    setStatus(state === 'denied' ? 'denied' : 'expired');
    // A request nobody answered in time is not the end: ask again by itself so an Allow is always there to press.
    if (state !== 'denied') retryAsk();
  }

  async function start() {
    stopped = false;
    if (!cred) cred = await tokenStore.load();
    if (!cred) { setStatus('unpaired'); if (autoRequest) await requestLink(); return; }
    attempt = 0;
    if (status === 'unpaired' || status === 'disconnected') setStatus('connecting');
    scheduleRefresh();
    connect();
  }

  async function stop() {
    recordStop('stop', 'NLC Node asked this connection to stop');
    stopped = true;
    asking = null;
    for (const name of Object.keys(timers)) clearT(name);
    for (const entry of held.values()) clearTimer(entry.timer);
    held.clear();
    dropSocket();
    if (status !== 'disconnected' && status !== 'unpaired') setStatus('offline');
  }

  async function disconnect() {
    const mine = cred || await tokenStore.load();
    if (mine) { try { await post('/api/node/disconnect', { machineId: mine.machineId, token: mine.token }, mine.token); } catch { /* the server also drops it when the token expires */ } }
    recordStop('disconnect', 'the owner disconnected this computer');
    stopped = true;
    for (const name of Object.keys(timers)) clearT(name);
    dropSocket();
    cred = null;
    await tokenStore.clear();
    setStatus('disconnected');
  }

  function nudge() {
    if (stopped || !cred) return;
    if (status === 'offline' || status === 'connecting') { attempt = 0; connect(); } else if (authed) sendKeepalive();
  }
  function onSystemEvent(reason) {
    notifyWake(reason);
    nudge();
  }
  if (events && typeof events.on === 'function') { events.on('online', () => onSystemEvent('online')); events.on('wake', () => onSystemEvent('wake')); }

  async function transcribeVoice({ audioBase64, mimeType = 'audio/wav', language, purpose } = {}) {
    const mine = cred || await tokenStore.load();
    if (!mine || !mine.token) {
      return { status: 503, json: { ok: false, error: 'This computer is not connected to an NLC server yet.' } };
    }
    try {
      const cleanPurpose = typeof purpose === 'string' ? purpose.trim().toLowerCase() : '';
      const payload = {
        audioBase64,
        mimeType,
        ...(language ? { language } : {}),
        ...(cleanPurpose === 'command' || cleanPurpose === 'wake' ? { purpose: cleanPurpose } : {}),
      };
      const res = await post('/api/node/voice/transcribe', payload, mine.token, 25000);
      let json = null;
      try { json = await res.json(); } catch { json = { ok: false, error: 'The NLC server returned an unreadable voice response.' }; }
      return { status: res.status, json };
    } catch {
      return { status: 503, json: { ok: false, error: NETWORK_MESSAGE } };
    }
  }

  async function driveOpenSky(payload = {}) {
    const mine = cred || await tokenStore.load();
    if (!mine || !mine.token) {
      return { status: 503, json: { ok: false, error: 'This computer is not connected to an NLC server yet.' } };
    }
    try {
      const res = await post('/api/node/opensky/drive', payload, mine.token, 95000);
      let json = null;
      try { json = await res.json(); } catch { json = { ok: false, error: 'The NLC server returned an unreadable OpenSky response.' }; }
      return { status: res.status, json };
    } catch {
      return { status: 503, json: { ok: false, error: NETWORK_MESSAGE } };
    }
  }

  return Object.freeze({
    pair, requestLink, start, stop, disconnect, publishState, retry: nudge, transcribeVoice, driveOpenSky,
    status: () => status,
    diagnostics: () => ({ status, machineId: cred ? cred.machineId : null, origin: base, heldAnswers: held.size }),
  });
}

module.exports = { createConnection, createTokenStore, normalizeGrantedScopes, BAD_CODE_MESSAGE, NETWORK_MESSAGE };
