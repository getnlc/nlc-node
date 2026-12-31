'use strict';
// NLC Node's sixth port, the Doorbell. A runtime's plug registers the command that wakes one of
// its idle agents; ringing runs that command once with the wake packet {agentId, message, metadata?, payload?} on its stdin.
// Node holds no runtime names: what the command does is the plug's own business (packages/nlc-central-transport/plugs).
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RUNTIME_SLUG = /^[a-z][a-z0-9._-]{0,63}$/;
const CHAT_ANCHOR = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PLUG_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const MAIL_MODES = new Set(['agentmail', 'memo']);
const FORBIDDEN_SELF_KEYS = new Set(['command', 'args', 'cwd', 'env', 'shell']);
const ALLOWED_SELF_KEYS = new Set([
  'agentId',
  'runtime',
  'chatAnchor',
  'mode',
  'transport',
  'webhookUrl',
  'webhookSecret',
  'sessionId',
  'displayName',
  'mailCapabilities',
  'receiptFile',
  'timeoutMs',
]);
const RAW_LOOPBACK_URL = /^http:\/\/((?:127\.0\.0\.1|localhost|\[::1\])):([1-9]\d{0,4})(\/[^\r\n#]*)?$/i;
const MAX_SSE_STREAMS = 256;
const MAX_WEBHOOK_RESPONSE_BYTES = 16 * 1024;
const DEFAULT_SSE_KEEPALIVE_MS = 25000;
const CHAT_ANCHOR_HINT = 'Provide chatAnchor: the permanent sidebar, chat, or thread identifier in your desktop app that identifies this conversation and survives worker restarts. Inspect your app workspace or chat metadata, confirm the identifier stays identical after restarting the worker, and send it as chatAnchor.';
const shortText = (value) => typeof value === 'string' && value.trim() && value.length <= 200 ? value.trim() : null;
function bad(message, status = 400, extra = null) {
  const err = Object.assign(new Error(message), { status });
  if (extra && typeof extra === 'object') {
    if (typeof extra.hint === 'string') err.hint = extra.hint;
    err.body = { ok: false, error: message, ...extra };
  }
  return err;
}

function validateLoopbackWebhookUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 2048 || /[\s\x00-\x1f\x7f\\]/.test(raw)) {
    return {
      ok: false,
      error: 'invalid_webhook_url',
      hint: 'webhookUrl must be an http:// loopback URL using 127.0.0.1, localhost, or [::1] with an explicit port (1..65535).',
    };
  }
  const match = RAW_LOOPBACK_URL.exec(raw);
  if (!match) {
    return {
      ok: false,
      error: 'invalid_webhook_url',
      hint: 'webhookUrl must use http:// with host 127.0.0.1, localhost, or [::1] and an explicit port (1..65535), with no credentials.',
    };
  }
  const rawHost = match[1].toLowerCase();
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      error: 'invalid_webhook_url',
      hint: 'webhookUrl port must be an integer between 1 and 65535.',
    };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      ok: false,
      error: 'invalid_webhook_url',
      hint: 'webhookUrl must be a valid http:// loopback URL.',
    };
  }
  if (
    parsed.protocol !== 'http:'
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.port !== String(port)
    || parsed.hostname.toLowerCase() !== rawHost
  ) {
    return {
      ok: false,
      error: 'invalid_webhook_url',
      hint: 'webhookUrl must be a strict http:// loopback URL with 127.0.0.1, localhost, or [::1] and an explicit port.',
    };
  }
  const isV6 = rawHost === '[::1]';
  return {
    ok: true,
    url: parsed,
    rawHost,
    port,
    family: isV6 ? 6 : 4,
    address: isV6 ? '::1' : '127.0.0.1',
  };
}

function normalizeMode(mode, transport) {
  let normalizedMode = null;
  if (mode != null) {
    if (mode !== 'stream' && mode !== 'webhook') {
      throw bad('invalid_mode', 400, { hint: 'mode must be "stream" or "webhook".' });
    }
    normalizedMode = mode;
  }
  let normalizedTransport = null;
  if (transport != null) {
    if (transport === 'sse' || transport === 'stream') normalizedTransport = 'stream';
    else if (transport === 'webhook') normalizedTransport = 'webhook';
    else throw bad('invalid_transport', 400, { hint: 'transport must be "sse", "stream", or "webhook".' });
  }
  if (normalizedMode && normalizedTransport && normalizedMode !== normalizedTransport) {
    throw bad('mode_transport_mismatch', 400, { hint: 'mode and transport both specify the delivery channel and must agree.' });
  }
  const resolved = normalizedMode || normalizedTransport;
  if (!resolved) {
    throw bad('mode_required', 400, { hint: 'Specify mode ("stream" or "webhook") or transport ("sse", "stream", or "webhook").' });
  }
  return resolved;
}

function createDoorbell({ stateRoot, spawnImpl = spawn, maxTimeoutMs = 60000, now = Date.now, staleGraceMs = 7 * 24 * 60 * 60 * 1000, streamKeepaliveMs = DEFAULT_SSE_KEEPALIVE_MS } = {}) {
  if (typeof stateRoot !== 'string' || !stateRoot) throw new Error('NLC Node state root required for the doorbell.');
  const file = path.join(stateRoot, 'doorbell.json');
  function load() {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      return value && value.agents && typeof value.agents === 'object' && !Array.isArray(value.agents) ? value : { agents: {} };
    } catch (error) {
      if (error.code === 'ENOENT') return { agents: {} };
      throw error;
    }
  }
  // Read-only asks (list, registered, ring) are answered from the last read while the file is unchanged (size and modified time), not re-parsed per ask.
  let cache = null;
  function loadShared() {
    let key;
    try { const stat = fs.statSync(file); key = stat.ino + ':' + stat.size + ':' + stat.mtimeMs; } catch { cache = null; return load(); }
    if (cache && cache.key === key) return cache.value;
    const value = load(); cache = { key, value }; return value;
  }
  function save(value) {
    cache = null;
    fs.mkdirSync(stateRoot, { recursive: true });
    const temporary = file + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temporary, file);
  }
  function entryFingerprint(entry) {
    if (!entry || typeof entry !== 'object') return '';
    const { updatedAt: _ignored, ...rest } = entry;
    return JSON.stringify(rest);
  }
  const registeredHere = new Map();
  const activeStreams = new Map(); // agentId -> { response, chatAnchor, closed, close(), send(text) }
  const pendingSelfTests = new Map(); // marker -> { agentId, chatAnchor, settled, resolve(val), timer }

  // Safe restart re-admission: Mode B webhook entries with no command and a strict loopback URL
  // are re-admitted into registeredHere on load; command entries always require in-process plug discovery.
  try {
    const initial = load();
    for (const [agentId, entry] of Object.entries(initial.agents)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.selfRegistered !== true || entry.mode !== 'webhook' || entry.command != null) continue;
      if (!AGENT_ID.test(agentId)) continue;
      const runtime = typeof entry.runtime === 'string' ? entry.runtime : '';
      if (!RUNTIME_SLUG.test(runtime) || runtime.includes('..')) continue;
      if (!CHAT_ANCHOR.test(String(entry.chatAnchor || ''))) continue;
      if (!validateLoopbackWebhookUrl(entry.webhookUrl).ok) continue;
      registeredHere.set(agentId, entryFingerprint(entry));
    }
  } catch { /* ignore unreadable initial state until explicit access */ }

  function matchesRegistration(agentId) {
    const entry = loadShared().agents[agentId];
    return Boolean(entry && registeredHere.get(agentId) === entryFingerprint(entry));
  }

  function closeStreamFor(agentId) {
    const handle = activeStreams.get(agentId);
    if (handle) handle.close();
  }

  function cancelSelfTestsFor(agentId) {
    for (const [marker, st] of [...pendingSelfTests.entries()]) {
      if (st.agentId !== agentId) continue;
      pendingSelfTests.delete(marker);
      if (st.timer) { clearTimeout(st.timer); st.timer = null; }
      if (!st.settled) { st.settled = true; st.resolve({ acked: false, reason: 'unregistered' }); }
    }
  }

  function register({ agentId, command, args = [], cwd, env, timeoutMs, plug, sessionId, displayName, receiptFile, mailCapabilities } = {}) {
    if (!AGENT_ID.test(String(agentId || ''))) throw bad('The doorbell needs the agent id.');
    if (typeof command !== 'string' || !path.isAbsolute(command)) throw bad('The doorbell needs the wake command as an absolute path.');
    if (!Array.isArray(args) || args.some((argument) => typeof argument !== 'string')) throw bad('Doorbell args must be a list of strings.');
    if (cwd != null && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) throw bad('Doorbell cwd must be an absolute path.');
    if (plug != null && !PLUG_NAME.test(String(plug))) throw bad('Name the plug: lowercase letters, digits and dashes.');
    if (receiptFile != null && (typeof receiptFile !== 'string' || !path.isAbsolute(receiptFile))) throw bad('The record file of an agent must be an absolute path.');
    let cleanModes = null;
    if (mailCapabilities != null) {
      if (!Array.isArray(mailCapabilities) || !mailCapabilities.length || mailCapabilities.some((mode) => typeof mode !== 'string' || !MAIL_MODES.has(mode))) {
        throw bad('Doorbell mailCapabilities must be a non-empty list of agentmail or memo.');
      }
      cleanModes = [...new Set(mailCapabilities)];
    }
    const cleanEnv = Object.create(null);
    if (env != null) {
      if (typeof env !== 'object' || Array.isArray(env)) throw bad('Doorbell env must be an object of NAME: text pairs.');
      for (const [name, value] of Object.entries(env)) {
        if (
          !ENV_NAME.test(name)
          || FORBIDDEN_ENV_KEYS.has(name)
          || Object.prototype.hasOwnProperty.call(Object.prototype, name)
          || typeof value !== 'string'
        ) {
          throw bad('Doorbell env must be an object of NAME: text pairs.');
        }
        cleanEnv[name] = value;
      }
    }
    const limit = timeoutMs == null ? 30000 : Number(timeoutMs);
    if (!Number.isInteger(limit) || limit < 1000 || limit > maxTimeoutMs) throw bad('Doorbell timeoutMs must be between 1000 and ' + maxTimeoutMs + '.');
    const state = load();
    const existing = state.agents[agentId];
    const nowIso = new Date(now()).toISOString();
    const registeredAt = existing && typeof existing.registeredAt === 'string' && existing.registeredAt ? existing.registeredAt : nowIso;
    const nextEntry = { command, args, ...(cwd ? { cwd } : {}), env: cleanEnv, timeoutMs: limit, ...(plug ? { plug } : {}), ...(shortText(sessionId) ? { sessionId: shortText(sessionId) } : {}), ...(shortText(displayName) ? { displayName: shortText(displayName) } : {}), ...(receiptFile ? { receiptFile } : {}), ...(cleanModes ? { mailCapabilities: cleanModes } : {}), registeredAt };
    if (existing && entryFingerprint(existing) === entryFingerprint(nextEntry)) {
      registeredHere.set(agentId, entryFingerprint(existing));
      return { ok: true, agentId, unchanged: true };
    }
    state.agents[agentId] = { ...nextEntry, updatedAt: nowIso };
    save(state);
    registeredHere.set(agentId, entryFingerprint(nextEntry));
    return { ok: true, agentId };
  }

  function registerSelf(body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw bad('invalid_request', 400, { hint: 'Send a JSON object to register a doorbell.' });
    }
    for (const key of Object.keys(body)) {
      if (FORBIDDEN_SELF_KEYS.has(key)) {
        throw bad('forbidden_registration_field', 400, { hint: 'Self-registration does not accept command, args, cwd, env, or shell fields.' });
      }
      if (!ALLOWED_SELF_KEYS.has(key)) {
        throw bad('unknown_registration_field', 400, { hint: 'Unexpected registration field: ' + key });
      }
    }
    const agentId = typeof body.agentId === 'string' ? body.agentId : '';
    if (!AGENT_ID.test(agentId)) {
      throw bad('invalid_agent_id', 400, { hint: 'Provide a valid agentId matching /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.' });
    }
    const runtime = typeof body.runtime === 'string' ? body.runtime : '';
    if (!RUNTIME_SLUG.test(runtime) || runtime.includes('..')) {
      throw bad('invalid_runtime', 400, { hint: 'Provide runtime as a lowercase slug matching /^[a-z][a-z0-9._-]{0,63}$/ without "..".' });
    }
    const chatAnchor = typeof body.chatAnchor === 'string' ? body.chatAnchor : '';
    if (!chatAnchor || !CHAT_ANCHOR.test(chatAnchor)) {
      throw bad(chatAnchor ? 'invalid_chat_anchor' : 'chat_anchor_required', 400, { hint: CHAT_ANCHOR_HINT });
    }
    const mode = normalizeMode(body.mode, body.transport);

    let webhookUrl = null;
    let webhookSecret = null;
    if (mode === 'stream') {
      if (body.webhookUrl != null) {
        throw bad('webhook_url_forbidden_for_stream', 400, { hint: 'Do not provide webhookUrl when registering in stream mode.' });
      }
      if (body.webhookSecret != null) {
        throw bad('webhook_secret_forbidden_for_stream', 400, { hint: 'Do not provide webhookSecret when registering in stream mode.' });
      }
    } else {
      if (body.webhookUrl == null) {
        throw bad('webhook_url_required', 400, { hint: 'Provide a loopback webhookUrl (http://127.0.0.1:<port>/..., http://localhost:<port>/..., or http://[::1]:<port>/...) when mode is "webhook".' });
      }
      const checked = validateLoopbackWebhookUrl(body.webhookUrl);
      if (!checked.ok) {
        throw bad(checked.error, 400, { hint: checked.hint });
      }
      webhookUrl = body.webhookUrl;
      if (body.webhookSecret != null) {
        if (typeof body.webhookSecret !== 'string' || !body.webhookSecret || body.webhookSecret.length > 256) {
          throw bad('invalid_webhook_secret', 400, { hint: 'webhookSecret must be a non-empty string up to 256 characters.' });
        }
        webhookSecret = body.webhookSecret;
      }
    }

    let cleanSessionId = null;
    if (body.sessionId != null) {
      if (typeof body.sessionId !== 'string' || !body.sessionId.trim() || body.sessionId.length > 200) {
        throw bad('invalid_session_id', 400, { hint: 'sessionId must be a non-empty string up to 200 characters.' });
      }
      cleanSessionId = body.sessionId.trim();
    }
    let cleanDisplayName = null;
    if (body.displayName != null) {
      if (typeof body.displayName !== 'string' || !body.displayName.trim() || body.displayName.length > 200) {
        throw bad('invalid_display_name', 400, { hint: 'displayName must be a non-empty string up to 200 characters.' });
      }
      cleanDisplayName = body.displayName.trim();
    }
    let cleanModes = ['agentmail'];
    if (body.mailCapabilities != null) {
      if (!Array.isArray(body.mailCapabilities) || !body.mailCapabilities.length || body.mailCapabilities.some((m) => typeof m !== 'string' || !MAIL_MODES.has(m))) {
        throw bad('invalid_mail_capabilities', 400, { hint: 'mailCapabilities must be a non-empty subset of ["agentmail", "memo"].' });
      }
      cleanModes = [...new Set(body.mailCapabilities)];
    }
    let cleanReceiptFile = null;
    if (body.receiptFile != null) {
      if (typeof body.receiptFile !== 'string' || !path.isAbsolute(body.receiptFile)) {
        throw bad('invalid_receipt_file', 400, { hint: 'receiptFile must be an absolute path.' });
      }
      cleanReceiptFile = body.receiptFile;
    }
    const limit = body.timeoutMs == null ? 10000 : Number(body.timeoutMs);
    if (!Number.isInteger(limit) || limit < 500 || limit > 30000) {
      throw bad('invalid_timeout_ms', 400, { hint: 'timeoutMs must be an integer between 500 and 30000.' });
    }

    const state = load();
    for (const [otherId, otherEntry] of Object.entries(state.agents)) {
      if (otherId === agentId || !otherEntry || typeof otherEntry !== 'object') continue;
      if (otherEntry.selfRegistered === true && otherEntry.runtime === runtime && otherEntry.chatAnchor === chatAnchor) {
        throw bad('chat_anchor_conflict', 409, {
          hint: 'Another agent is already registered for this (runtime, chatAnchor) pair. Unregister the existing agent first or use a distinct chatAnchor for each chat or thread.',
        });
      }
    }

    const existing = state.agents[agentId];
    const nowIso = new Date(now()).toISOString();
    const registeredAt = existing && typeof existing.registeredAt === 'string' && existing.registeredAt ? existing.registeredAt : nowIso;

    if (mode !== 'stream') {
      closeStreamFor(agentId);
    } else if (existing && existing.chatAnchor && existing.chatAnchor !== chatAnchor) {
      closeStreamFor(agentId);
    }

    const nextEntry = {
      selfRegistered: true,
      mode,
      runtime,
      plug: runtime,
      chatAnchor,
      ...(mode === 'webhook' ? { webhookUrl } : {}),
      ...(mode === 'webhook' && webhookSecret ? { webhookSecret } : {}),
      timeoutMs: limit,
      ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
      ...(cleanDisplayName ? { displayName: cleanDisplayName } : {}),
      ...(cleanReceiptFile ? { receiptFile: cleanReceiptFile } : {}),
      mailCapabilities: cleanModes,
      registeredAt,
    };

    if (existing && entryFingerprint(existing) === entryFingerprint(nextEntry)) {
      registeredHere.set(agentId, entryFingerprint(existing));
    } else {
      state.agents[agentId] = { ...nextEntry, updatedAt: nowIso };
      save(state);
      registeredHere.set(agentId, entryFingerprint(nextEntry));
    }

    return {
      ok: true,
      agentId,
      runtime,
      chatAnchor,
      mode,
      sessionId: cleanSessionId,
      streamUrl: mode === 'stream' ? '/v1/doorbell/stream?agentId=' + encodeURIComponent(agentId) + '&chatAnchor=' + encodeURIComponent(chatAnchor) : null,
      ackUrl: '/v1/doorbell/ack',
      selfTestUrl: '/v1/doorbell/self-test',
    };
  }

  // Safely prune stale entries whose receiptFile is missing on disk AND older than maxAgeMs (default 7 days).
  // Never drops active agents, recently registered entries, or entries without a receiptFile.
  function pruneStale({ maxAgeMs = staleGraceMs } = {}) {
    const state = load();
    const cutoff = now() - maxAgeMs;
    const pruned = [];
    for (const [agentId, entry] of Object.entries(state.agents)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.selfRegistered === true) continue;
      if (typeof entry.receiptFile !== 'string' || !entry.receiptFile) continue;
      const updatedMs = Date.parse(String(entry.updatedAt || ''));
      const regMs = Date.parse(String(entry.registeredAt || ''));
      const stampMs = Math.max(Number.isFinite(updatedMs) ? updatedMs : -Infinity, Number.isFinite(regMs) ? regMs : -Infinity);
      if (!Number.isFinite(stampMs) || stampMs > cutoff) continue;
      if (fs.existsSync(entry.receiptFile)) continue;
      delete state.agents[agentId];
      pruned.push(agentId);
    }
    if (pruned.length) save(state);
    return { ok: true, pruned };
  }

  function unregister({ agentId } = {}) {
    const id = String(agentId || '');
    closeStreamFor(id);
    cancelSelfTestsFor(id);
    const state = load();
    const removed = Object.prototype.hasOwnProperty.call(state.agents, id);
    if (removed) { delete state.agents[id]; save(state); }
    registeredHere.delete(id);
    return { ok: true, agentId: id, removed };
  }

  function registered(agentId) { return Object.prototype.hasOwnProperty.call(loadShared().agents, String(agentId || '')); }

  function sanitizeEntry(agentId, entry) {
    return {
      agentId,
      plug: entry.plug || null,
      ...(entry.runtime ? { runtime: entry.runtime } : {}),
      ...(entry.chatAnchor ? { chatAnchor: entry.chatAnchor } : {}),
      ...(entry.mode ? { mode: entry.mode } : {}),
      ...(entry.selfRegistered === true ? { selfRegistered: true } : {}),
      sessionId: entry.sessionId || null,
      displayName: entry.displayName || null,
      ...(entry.receiptFile ? { receiptFile: entry.receiptFile } : {}),
      ...(Array.isArray(entry.mailCapabilities) && entry.mailCapabilities.length ? { mailCapabilities: entry.mailCapabilities } : {}),
      registeredAt: entry.registeredAt || null,
    };
  }

  function getEntry(agentId) {
    const id = String(agentId || '');
    const entry = loadShared().agents[id];
    return entry ? sanitizeEntry(id, entry) : null;
  }

  // The agents this computer can wake, with the plug and session each registered (never the command, env, or webhookSecret).
  function list({ verifiedOnly = false } = {}) {
    return Object.entries(loadShared().agents).filter(([id, entry]) =>
      !verifiedOnly || registeredHere.get(id) === entryFingerprint(entry)).map(([agentId, entry]) => sanitizeEntry(agentId, entry));
  }

  function openStream(request, response, { agentId, chatAnchor } = {}) {
    const id = typeof agentId === 'string' ? agentId.trim() : '';
    if (!id || !AGENT_ID.test(id)) {
      throw bad('agent_id_required', 400, { hint: 'Pass ?agentId=<id> to connect to the doorbell stream.' });
    }
    const entry = loadShared().agents[id];
    if (!entry) {
      throw bad('agent_not_registered', 404, { hint: 'Register the agent with POST /v1/doorbell/register before opening its stream.' });
    }
    if (entry.selfRegistered !== true || entry.mode !== 'stream') {
      throw bad('agent_not_stream_mode', 409, { hint: 'This agent is not registered with mode "stream".' });
    }
    if (typeof chatAnchor === 'string' && chatAnchor.length > 0 && chatAnchor !== entry.chatAnchor) {
      throw bad('chat_anchor_mismatch', 409, { hint: 'The chatAnchor query parameter does not match the registered chatAnchor for this agent.' });
    }
    if (!activeStreams.has(id) && activeStreams.size >= MAX_SSE_STREAMS) {
      throw bad('too_many_streams', 503, { hint: 'Maximum active doorbell SSE streams reached.' });
    }
    closeStreamFor(id);

    if (request && request.socket && typeof request.socket.setTimeout === 'function') {
      request.socket.setTimeout(0);
    }
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    if (typeof response.flushHeaders === 'function') response.flushHeaders();

    let keepaliveTimer = null;
    const handle = {
      agentId: id,
      chatAnchor: entry.chatAnchor,
      response,
      closed: false,
      close() {
        if (handle.closed) return;
        handle.closed = true;
        if (keepaliveTimer) { clearTimeout(keepaliveTimer); keepaliveTimer = null; }
        if (activeStreams.get(id) === handle) activeStreams.delete(id);
        try {
          if (!response.writableEnded && !response.destroyed) response.end();
        } catch { /* already closed */ }
      },
      send(frame) {
        if (handle.closed || response.writableEnded || response.destroyed) {
          handle.close();
          return false;
        }
        try {
          response.write(frame);
          return true;
        } catch {
          handle.close();
          return false;
        }
      },
    };

    const scheduleKeepalive = () => {
      if (handle.closed) return;
      const delay = Number.isFinite(streamKeepaliveMs) && streamKeepaliveMs >= 50 ? Math.floor(streamKeepaliveMs) : DEFAULT_SSE_KEEPALIVE_MS;
      keepaliveTimer = setTimeout(() => {
        keepaliveTimer = null;
        if (handle.closed) return;
        if (!handle.send(': keepalive\n\n')) return;
        scheduleKeepalive();
      }, delay);
      if (typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();
    };

    activeStreams.set(id, handle);
    if (request && typeof request.on === 'function') request.on('close', () => handle.close());
    if (typeof response.on === 'function') {
      response.on('close', () => handle.close());
      response.on('error', () => handle.close());
    }

    const readyPayload = JSON.stringify({ ok: true, agentId: id, chatAnchor: entry.chatAnchor, protocolVersion: 1 });
    if (handle.send('event: ready\ndata: ' + readyPayload + '\n\n')) {
      scheduleKeepalive();
    }
    return handle;
  }

  function ringStream(agentId, entry, { message, metadata, payload }) {
    const wakeId = (metadata && typeof metadata.wakeId === 'string' && metadata.wakeId) ? metadata.wakeId : ('wake_' + crypto.randomUUID());
    const handle = activeStreams.get(agentId);
    if (!handle || handle.closed || handle.response.writableEnded || handle.response.destroyed) {
      if (handle) handle.close();
      return {
        ok: false,
        mode: 'stream',
        notSubmitted: true,
        error: 'no_live_session',
        hint: 'Connect GET /v1/doorbell/stream?agentId=' + encodeURIComponent(agentId) + ' before receiving wakes.',
      };
    }
    const data = {
      wakeId,
      agentId,
      chatAnchor: entry.chatAnchor,
      sessionId: entry.sessionId || null,
      message,
      metadata: metadata !== undefined ? metadata : {},
      ...(payload !== undefined ? { payload } : {}),
      at: new Date(now()).toISOString(),
    };
    const frame = 'id: ' + wakeId + '\nevent: wake\ndata: ' + JSON.stringify(data) + '\n\n';
    if (!handle.send(frame)) {
      return {
        ok: false,
        mode: 'stream',
        notSubmitted: true,
        error: 'no_live_session',
        hint: 'Connect GET /v1/doorbell/stream?agentId=' + encodeURIComponent(agentId) + ' before receiving wakes.',
      };
    }
    return { ok: true, mode: 'stream', delivered: true, wakeId };
  }

  function ringWebhook(agentId, entry, { message, metadata, payload }) {
    const validated = validateLoopbackWebhookUrl(entry.webhookUrl);
    if (!validated.ok) {
      return Promise.resolve({
        ok: false,
        mode: 'webhook',
        notSubmitted: true,
        status: null,
        error: validated.error,
      });
    }
    const wakeId = (metadata && typeof metadata.wakeId === 'string' && metadata.wakeId) ? metadata.wakeId : ('wake_' + crypto.randomUUID());
    const bodyText = JSON.stringify({
      wakeId,
      agentId,
      chatAnchor: entry.chatAnchor,
      sessionId: entry.sessionId || null,
      message,
      metadata: metadata !== undefined ? metadata : {},
      ...(payload !== undefined ? { payload } : {}),
      at: new Date(now()).toISOString(),
    });
    const bodyBuf = Buffer.from(bodyText, 'utf8');
    const timeoutMs = Number.isInteger(entry.timeoutMs) && entry.timeoutMs >= 500 && entry.timeoutMs <= 30000 ? entry.timeoutMs : 10000;
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(bodyBuf.length),
      'X-NLC-Doorbell-Version': '1',
      'X-NLC-Doorbell-Agent-Id': agentId,
      ...(entry.webhookSecret ? { 'X-NLC-Doorbell-Secret': entry.webhookSecret } : {}),
    };
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const req = http.request({
        hostname: validated.rawHost === '[::1]' ? '::1' : validated.rawHost,
        port: validated.port,
        path: validated.url.pathname + validated.url.search,
        method: 'POST',
        family: validated.family,
        lookup: (_host, options, callback) => {
          const cb = typeof options === 'function' ? options : callback;
          const all = typeof options === 'object' && options && options.all === true;
          if (all) return cb(null, [{ address: validated.address, family: validated.family }]);
          return cb(null, validated.address, validated.family);
        },
        headers,
      }, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          return finish({ ok: false, mode: 'webhook', notSubmitted: true, status, error: 'webhook_redirect_refused' });
        }
        let receivedBytes = 0;
        res.on('data', (chunk) => {
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_WEBHOOK_RESPONSE_BYTES) {
            res.destroy();
          }
        });
        const done = () => {
          if (status >= 200 && status < 300) {
            return finish({ ok: true, mode: 'webhook', status, wakeId });
          }
          return finish({ ok: false, mode: 'webhook', notSubmitted: true, status, error: 'no_live_session: webhook returned HTTP ' + status });
        };
        res.once('end', done);
        res.once('close', done);
        res.once('error', (err) => {
          if (status >= 200 && status < 300) return finish({ ok: true, mode: 'webhook', status, wakeId });
          finish({ ok: false, mode: 'webhook', notSubmitted: true, status: status || null, error: 'no_live_session: ' + String(err?.code || err?.message || 'webhook_error') });
        });
      });
      req.setTimeout(timeoutMs, () => {
        req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
      });
      req.once('error', (err) => {
        finish({ ok: false, mode: 'webhook', notSubmitted: true, status: null, error: 'no_live_session: ' + String(err?.code || err?.message || 'webhook_failed') });
      });
      req.end(bodyBuf);
    });
  }

  function ring({ agentId, message, metadata, payload } = {}) {
    const id = String(agentId || '');
    const entry = loadShared().agents[id];
    if (!entry) throw bad('No doorbell is registered for this agent.', 404);
    if (typeof message !== 'string' || !message.trim()) throw bad('Ringing the doorbell needs the message to deliver.');
    if (entry.selfRegistered === true && entry.mode === 'stream') {
      return Promise.resolve(ringStream(id, entry, { message, metadata, payload }));
    }
    if (entry.selfRegistered === true && entry.mode === 'webhook') {
      return ringWebhook(id, entry, { message, metadata, payload });
    }
    const packet = JSON.stringify({ agentId: id, message, ...(metadata !== undefined ? { metadata } : {}), ...(payload !== undefined ? { payload } : {}) });
    return new Promise((resolve) => {
      let child;
      try {
        child = spawnImpl(entry.command, entry.args, { cwd: entry.cwd, env: { ...process.env, ...entry.env }, stdio: ['pipe', 'ignore', 'pipe'], shell: false, windowsHide: true, timeout: entry.timeoutMs });
      } catch (error) {
        return resolve({ ok: false, agentId: id, error: String(error?.message || error) });
      }
      let stderr = '';
      child.stderr?.on('data', (chunk) => { if (stderr.length < 2000) stderr += chunk; });
      child.on('error', (error) => resolve({ ok: false, agentId: id, error: String(error?.message || error) }));
      child.on('close', (code, signal) => resolve({ ok: code === 0, agentId: id, exitCode: code, ...(signal ? { signal } : {}), ...(code !== 0 && stderr ? { error: stderr.slice(0, 500) } : {}) }));
      child.stdin.on('error', () => {});
      child.stdin.end(packet);
    });
  }

  function resolveSelfTestAck({ agentId, marker, chatAnchor } = {}) {
    if (typeof marker !== 'string' || !marker) return null;
    const pending = pendingSelfTests.get(marker);
    if (!pending || pending.agentId !== agentId) return null;
    if (typeof chatAnchor === 'string' && chatAnchor.length > 0 && pending.chatAnchor && chatAnchor !== pending.chatAnchor) {
      throw bad('chat_anchor_mismatch', 409, { hint: 'The chatAnchor in the ack does not match the registered chatAnchor for this agent.' });
    }
    pendingSelfTests.delete(marker);
    if (pending.timer) { clearTimeout(pending.timer); pending.timer = null; }
    if (!pending.settled) {
      pending.settled = true;
      pending.resolve({ acked: true });
    }
    return { ok: true, agentId, marker, settled: true, selfTest: true };
  }

  async function selfTest({ agentId, timeoutMs } = {}) {
    const id = typeof agentId === 'string' ? agentId.trim() : '';
    if (!id || !AGENT_ID.test(id)) {
      throw bad('invalid_agent_id', 400, { hint: 'Provide a valid agentId for self-test.' });
    }
    const entry = loadShared().agents[id];
    if (!entry) {
      throw bad('agent_not_registered', 404, { hint: 'Register the agent before running a doorbell self-test.' });
    }
    if (entry.selfRegistered !== true || (entry.mode !== 'stream' && entry.mode !== 'webhook')) {
      throw bad('self_test_unsupported', 409, { hint: 'Self-test is supported for self-registered stream and webhook agents.' });
    }
    const waitMs = timeoutMs == null ? 5000 : Number(timeoutMs);
    if (!Number.isInteger(waitMs) || waitMs < 50 || waitMs > 15000) {
      throw bad('invalid_timeout_ms', 400, { hint: 'self-test timeoutMs must be an integer between 50 and 15000.' });
    }

    const startedAt = now();
    const marker = 'NLC-DOORBELL-SELFTEST-' + crypto.randomBytes(16).toString('hex');
    const wakeId = 'selftest_' + crypto.randomUUID();
    let resolveAck;
    const ackPromise = new Promise((resolve) => { resolveAck = resolve; });
    const record = { agentId: id, chatAnchor: entry.chatAnchor, settled: false, resolve: resolveAck, timer: null };
    pendingSelfTests.set(marker, record);

    const rung = await ring({
      agentId: id,
      message: 'NLC Doorbell self-test ping. Acknowledge with POST /v1/doorbell/ack using marker ' + marker + '.',
      metadata: { selfTest: true, marker, wakeId },
    });

    if (!rung || !rung.ok) {
      pendingSelfTests.delete(marker);
      if (record.timer) { clearTimeout(record.timer); record.timer = null; }
      return {
        ok: false,
        agentId: id,
        mode: entry.mode,
        chatAnchor: entry.chatAnchor,
        delivered: false,
        acked: false,
        error: rung?.error || 'delivery_failed',
        hint: rung?.hint || (entry.mode === 'stream'
          ? 'Connect GET /v1/doorbell/stream?agentId=' + encodeURIComponent(id) + ' before running self-test.'
          : 'Ensure the local loopback webhook listener is running and returns HTTP 2xx.'),
        latencyMs: Math.max(0, now() - startedAt),
        marker,
      };
    }

    if (!record.settled) {
      record.timer = setTimeout(() => {
        record.timer = null;
        pendingSelfTests.delete(marker);
        if (!record.settled) {
          record.settled = true;
          record.resolve({ acked: false, reason: 'timeout' });
        }
      }, waitMs);
      if (typeof record.timer.unref === 'function') record.timer.unref();
    }

    const outcome = await ackPromise;
    const latencyMs = Math.max(0, now() - startedAt);
    if (outcome && outcome.acked === true) {
      return {
        ok: true,
        agentId: id,
        mode: entry.mode,
        chatAnchor: entry.chatAnchor,
        delivered: true,
        acked: true,
        latencyMs,
        marker,
      };
    }
    return {
      ok: false,
      agentId: id,
      mode: entry.mode,
      chatAnchor: entry.chatAnchor,
      delivered: true,
      acked: false,
      error: 'self_test_ack_timeout',
      hint: 'Wake was delivered, but no POST /v1/doorbell/ack arrived for this marker before timeoutMs. Acknowledge wakes by posting { agentId, marker } to /v1/doorbell/ack.',
      latencyMs,
      marker,
    };
  }

  function close() {
    for (const handle of [...activeStreams.values()]) handle.close();
    activeStreams.clear();
    for (const [marker, st] of [...pendingSelfTests.entries()]) {
      pendingSelfTests.delete(marker);
      if (st.timer) { clearTimeout(st.timer); st.timer = null; }
      if (!st.settled) { st.settled = true; st.resolve({ acked: false, reason: 'closed' }); }
    }
  }

  return Object.freeze({
    register,
    registerSelf,
    unregister,
    ring,
    openStream,
    selfTest,
    resolveSelfTestAck,
    getEntry,
    registered,
    matchesRegistration,
    list,
    pruneStale,
    close,
  });
}

module.exports = { createDoorbell, validateLoopbackWebhookUrl };
