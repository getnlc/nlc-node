'use strict';

const crypto = require('node:crypto');
const http = require('node:http');

function constantTimeMatch(actual, expected) {
  const actualBuffer = Buffer.from(actual || '');
  const expectedBuffer = Buffer.from(expected || '');
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(`${JSON.stringify(body)}\n`);
}

function sendRaw(response, status, type, text) {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'" });
  response.end(text);
}

function hostIsLoopback(request) {
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(request.headers.host || '');
}

function authorize(request, token) {
  const header = request.headers.authorization || '';
  return header.startsWith('Bearer ') && constantTimeMatch(header.slice('Bearer '.length), token);
}

function readJsonBody(request, maximumBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    request.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maximumBytes) {
        const error = new Error('request_too_large');
        error.status = 413;
        reject(error);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const error = new Error('invalid_json');
        error.status = 400;
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

async function startLoopbackServer({
  host = '127.0.0.1',
  port = 0,
  token,
  getIdentity,
  getModules,
  getReadiness,
  getHealth = null,
  handleMcp = null,
  handleLifecycle = null,
  getPorts = null,
  handleDoorbell = null,
  handleDoorbellStream = null,
  handleMemoHook = null,
  getWatchdogStatus = null,
  runWatchdogTick = null,
  handleSkydiveEvalCall = null,
  handleSkydiveLocalCall = null,
  handleVoiceTranscribe = null,
  handleVoiceDrive = null,
  subscribeWindowEvents = null,
  windowPage = null,
  windowApi = null,
  onPagePresent = null,
  windowOpener = null,
}) {
  if (host !== '127.0.0.1') throw new Error('NLC Node accepts only the 127.0.0.1 loopback host.');
  if (typeof token !== 'string' || token.length < 32) throw new Error('NLC Node requires a private local token.');
  // The Node's own page, and nothing else: a request that names no origin, "null" or another one is refused.
  const fromOwnPage = (request) => {
    const addr = server.address();
    if (!addr) return false;
    const own = `127.0.0.1:${addr.port}`;
    return request.headers.host === own && request.headers.origin === `http://${own}`;
  };
  const server = http.createServer(async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === '/health') return sendJson(response, 200, { state: getReadiness().state });
      if (request.method === 'GET' && typeof windowPage === 'function') {
        const page = hostIsLoopback(request) ? windowPage(request.url) : null;
        if (page) return sendRaw(response, 200, page.type, page.body);
      }
      // Stays unfinished for as long as the page is there, so its end is noticed the moment the page goes.
      if (onPagePresent && request.method === 'POST' && request.url === '/window/here') {
        if (!fromOwnPage(request)) return sendJson(response, 403, { ok: false });
        response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
        response.write('here\n');
        return onPagePresent(response);
      }
      // A page without a working key may ask for the window to be opened properly, and learns only whether that was tried. A page
      // opened in the browser trades its one-time code for the key.
      if (windowOpener && (request.url === '/window/open' || request.url === '/window/key')) {
        if (request.method !== 'POST' || !fromOwnPage(request)) return sendJson(response, 403, { ok: false });
        const asked = await readJsonBody(request, 1024);
        if (request.url === '/window/open') return sendJson(response, 200, { ok: (await windowOpener.open({ inLauncher: Boolean(asked && asked.inLauncher), again: Boolean(asked && asked.again) })).ok === true });
        const key = windowOpener.redeem(asked && asked.code);
        return key ? sendJson(response, 200, { ok: true, key }) : sendJson(response, 403, { ok: false });
      }
      if (!authorize(request, token)) return sendJson(response, 401, { error: 'unauthorized' });
      if (request.method === 'POST' && request.url === '/v1/window/open-in-browser' && windowOpener) return sendJson(response, 200, { ok: await windowOpener.openInBrowser() });
      if (request.method === 'GET' && request.url === '/v1/health' && getHealth) return sendJson(response, 200, await getHealth());
      if (request.method === 'GET' && request.url === '/v1/identity') return sendJson(response, 200, getIdentity());
      if (request.method === 'GET' && request.url === '/v1/modules') return sendJson(response, 200, { modules: getModules() });
      if (request.method === 'POST' && request.url === '/mcp' && typeof handleMcp === 'function') {
        return sendJson(response, 200, await handleMcp(await readJsonBody(request)));
      }
      if (request.method === 'POST' && request.url === '/v1/lifecycle' && typeof handleLifecycle === 'function') {
        return sendJson(response, 200, await handleLifecycle(await readJsonBody(request)));
      }
      if (request.method === 'GET' && request.url === '/v1/ports' && typeof getPorts === 'function') return sendJson(response, 200, getPorts());
      if (request.url && request.url.startsWith('/v1/doorbell/')) {
        if (!hostIsLoopback(request)) return sendJson(response, 403, { ok: false, error: 'loopback_only' });
        const parsed = new URL(request.url, 'http://127.0.0.1');
        if (request.method === 'GET' && parsed.pathname === '/v1/doorbell/stream' && typeof handleDoorbellStream === 'function') {
          await handleDoorbellStream(request, response, {
            agentId: parsed.searchParams.get('agentId') || '',
            chatAnchor: parsed.searchParams.get('chatAnchor') || '',
          });
          return;
        }
        if (
          request.method === 'POST'
          && typeof handleDoorbell === 'function'
          && /^\/v1\/doorbell\/(?:register|ring|unregister|ack|self-test)$/.test(parsed.pathname)
        ) {
          return sendJson(response, 200, await handleDoorbell(parsed.pathname.slice('/v1/doorbell/'.length), await readJsonBody(request)));
        }
      }
      // The Memo natural-turn hook: a Memo is shown to the agent at its next turn (UserPromptSubmit, PreToolUse). The agent's own hook asks here.
      if (request.method === 'POST' && request.url === '/v1/memo/natural-hook' && typeof handleMemoHook === 'function') {
        return sendJson(response, 200, await handleMemoHook(await readJsonBody(request)));
      }
      if (request.method === 'GET' && request.url === '/v1/watchdog/status' && typeof getWatchdogStatus === 'function') {
        return sendJson(response, 200, await getWatchdogStatus());
      }
      if (request.method === 'POST' && request.url === '/v1/watchdog/tick' && typeof runWatchdogTick === 'function') {
        return sendJson(response, 200, await runWatchdogTick());
      }
      if (
        request.method === 'POST'
        && request.url === '/v1/skydive/eval-call'
        && typeof handleSkydiveEvalCall === 'function'
      ) {
        if (!hostIsLoopback(request)) {
          return sendJson(response, 403, { ok: false, code: 'NOT_GRANTED', error: 'loopback_only', message: 'loopback_only' });
        }
        const out = await handleSkydiveEvalCall(await readJsonBody(request));
        return sendJson(response, Number(out?.status) || 200, out?.json || out || {});
      }
      if (
        request.method === 'POST'
        && request.url === '/v1/skydive/local-call'
        && (typeof handleSkydiveLocalCall === 'function' || typeof handleSkydiveEvalCall === 'function')
      ) {
        if (!hostIsLoopback(request)) {
          return sendJson(response, 403, { ok: false, code: 'NOT_GRANTED', error: 'loopback_only', message: 'loopback_only' });
        }
        const handler = typeof handleSkydiveLocalCall === 'function' ? handleSkydiveLocalCall : handleSkydiveEvalCall;
        const out = await handler(await readJsonBody(request));
        return sendJson(response, Number(out?.status) || 200, out?.json || out || {});
      }
      if (
        request.method === 'POST'
        && request.url === '/v1/voice/transcribe'
        && typeof handleVoiceTranscribe === 'function'
      ) {
        if (!hostIsLoopback(request)) {
          return sendJson(response, 403, { ok: false, error: 'loopback_only' });
        }
        const out = await handleVoiceTranscribe(await readJsonBody(request, 25 * 1024 * 1024));
        return sendJson(response, Number(out?.status) || 200, out?.json || out || {});
      }
      if (
        request.method === 'POST'
        && request.url === '/v1/voice/drive'
        && typeof handleVoiceDrive === 'function'
      ) {
        if (!hostIsLoopback(request)) {
          return sendJson(response, 403, { ok: false, error: 'loopback_only' });
        }
        const out = await handleVoiceDrive(await readJsonBody(request, 25 * 1024 * 1024));
        return sendJson(response, Number(out?.status) || 200, out?.json || out || {});
      }
      if (
        request.method === 'GET'
        && request.url === '/v1/window/events'
        && typeof subscribeWindowEvents === 'function'
      ) {
        if (!hostIsLoopback(request)) return sendJson(response, 403, { ok: false, error: 'loopback_only' });
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        });
        response.write('event: ready\ndata: {}\n\n');
        const unsubscribe = subscribeWindowEvents(response);
        request.on('close', () => { if (typeof unsubscribe === 'function') unsubscribe(); });
        return;
      }
      if (typeof windowApi === 'function' && request.url.startsWith('/v1/window/') && hostIsLoopback(request)) {
        const body = request.method === 'POST' ? await readJsonBody(request) : {};
        const result = await windowApi(request.method, request.url, body);
        if (result) {
          if (typeof result.text === 'string') return sendRaw(response, result.status || 200, result.type || 'text/html; charset=utf-8', result.text);
          return sendJson(response, result.status || 200, result.json || {});
        }
      }
      if (!['GET', 'POST'].includes(request.method)) return sendJson(response, 405, { error: 'method_not_allowed' });
      return sendJson(response, 404, { error: 'not_found' });
    } catch (error) {
      if (response.headersSent) {
        try { response.end(); } catch { /* closed */ }
        return;
      }
      const status = Number(error?.status || 500);
      if (error && error.body && typeof error.body === 'object' && !Array.isArray(error.body)) {
        return sendJson(response, status, error.body);
      }
      return sendJson(response, status, { error: error?.message || 'request_failed' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port }, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  return Object.freeze({
    host,
    port: address.port,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    }),
  });
}

module.exports = { startLoopbackServer };
