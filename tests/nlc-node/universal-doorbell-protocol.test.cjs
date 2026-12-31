'use strict';
// Universal self-registering desktop AgentMail Doorbell protocol test suite:
// - Arbitrary unknown runtimes & concurrent multi-chat chatAnchor isolation (anti-hardcoding gate)
// - Mode A (loopback SSE stream) & Mode B (loopback HTTP webhook) delivery + POST /v1/doorbell/ack
// - POST /v1/doorbell/self-test with zero Central/delivery.json/signed.json side effects
// - Auth + loopback Host guard, SSRF refusal matrix, shell-exec rejection, plug sync coexistence & restart resilience

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..', '..');
const { createDoorbell } = require(path.join(ROOT, 'lib', 'nlc-node', 'doorbell.cjs'));
const { createDesktopAgentSync } = require(path.join(ROOT, 'lib', 'nlc-node', 'desktop-agents.cjs'));
const { createCentralConnector } = require(path.join(ROOT, 'lib', 'nlc-node', 'central.cjs'));
const { startLoopbackServer } = require(path.join(ROOT, 'lib', 'nlc-node', 'loopback-server.cjs'));
const { createProvider } = require(path.join(ROOT, 'lib', 'carrier-receiver-provider.cjs'));
const { createNodeInstallation } = require(path.join(ROOT, 'lib', 'carrier-receiver-node.cjs'));
const { markerFor } = require(path.join(ROOT, 'lib', 'agent-mail-memo-delivery.cjs'));

const AGENT_1 = '11111111-1111-4111-8111-111111111111';
const AGENT_2 = '22222222-2222-4222-8222-222222222222';
const AGENT_3 = '33333333-3333-4333-8333-333333333333';
const AGENT_4 = '44444444-4444-4444-8444-444444444444';
const AGENT_5 = '55555555-5555-4555-8555-555555555555';
const AGENT_6 = '66666666-6666-4666-8666-666666666666';
const SESSION_A = 'aaaa1111-1111-4111-8111-111111111111';
const SESSION_B = 'bbbb2222-2222-4222-8222-222222222222';
const TOKEN = 'test-local-token-0123456789abcdef0123456789abcdef';
const hex64 = (n) => n.toString(16).padStart(64, '0');

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeMailRow(n, recipientId) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  return {
    version: 1,
    eventId: 'ev-univ-' + n,
    cursor: 'cur-univ-' + n,
    recipientId,
    filename: stamp + '_mail-' + n + '.json',
    digest: hex64(n + 5000),
    mode: 'agentmail',
    expiresAt: null,
  };
}

function httpRequest({ host = '127.0.0.1', port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const rawBody = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    if (rawBody !== null && !reqHeaders['content-type'] && !reqHeaders['Content-Type']) {
      reqHeaders['content-type'] = 'application/json; charset=utf-8';
    }
    if (rawBody !== null && !reqHeaders['content-length'] && !reqHeaders['Content-Length']) {
      reqHeaders['content-length'] = String(Buffer.byteLength(rawBody));
    }
    const req = http.request({ host, port, method, path: reqPath, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (rawBody !== null) req.end(rawBody);
    else req.end();
  });
}

function openSseClient({ port, reqPath, token = TOKEN, hostHeader = null }) {
  return new Promise((resolve, reject) => {
    const headers = {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(hostHeader ? { host: hostHeader } : {}),
    };
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: reqPath, headers }, (res) => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* non-json */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json, close: () => req.destroy() });
        });
        return;
      }
      const events = [];
      const waiters = [];
      let buf = '';
      let ended = false;
      const notify = () => {
        for (let i = waiters.length - 1; i >= 0; i--) {
          const w = waiters[i];
          const found = events.find(w.pred);
          if (found) {
            waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(found);
          }
        }
      };
      res.on('data', (chunk) => {
        buf = (buf + chunk.toString('utf8')).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!frame || frame.startsWith(':')) continue;
          const ev = { id: null, event: 'message', dataRaw: '', data: null };
          for (const line of frame.split('\n')) {
            if (line.startsWith('id:')) ev.id = line.slice(3).trim();
            else if (line.startsWith('event:')) ev.event = line.slice(6).trim();
            else if (line.startsWith('data:')) ev.dataRaw += line.slice(5).trim();
          }
          try { ev.data = JSON.parse(ev.dataRaw); } catch { /* raw */ }
          events.push(ev);
          notify();
        }
      });
      const onEnd = () => {
        ended = true;
        for (const w of waiters.splice(0)) {
          clearTimeout(w.timer);
          w.reject(new Error('SSE stream ended before expected event'));
        }
      };
      res.on('end', onEnd);
      res.on('close', onEnd);
      resolve({
        status: res.statusCode,
        headers: res.headers,
        events,
        isEnded: () => ended,
        waitForEvent(pred, timeoutMs = 4000) {
          const existing = events.find(pred);
          if (existing) return Promise.resolve(existing);
          if (ended) return Promise.reject(new Error('SSE stream already ended'));
          return new Promise((resW, rejW) => {
            const timer = setTimeout(() => {
              const pos = waiters.findIndex((x) => x.timer === timer);
              if (pos >= 0) waiters.splice(pos, 1);
              rejW(new Error('Timed out waiting for SSE event'));
            }, timeoutMs);
            if (typeof timer.unref === 'function') timer.unref();
            waiters.push({ pred, resolve: resW, reject: rejW, timer });
          });
        },
        close() {
          ended = true;
          try { req.destroy(); } catch { /* closed */ }
          try { res.destroy(); } catch { /* closed */ }
        },
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function startTestNode(t, { stateRoot, homeDir, env = {}, plugsDirs = [], fetchImpl = null, readMailCredentials = null, createMail = null, disableMail = (!fetchImpl && !createMail && !readMailCredentials) } = {}) {
  const connector = createCentralConnector({
    stateRoot,
    homeDir,
    env,
    plugsDirs,
    disableWatchdog: true,
    ...(disableMail ? { disableMail: true } : {}),
    agentWindowMs: 0,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(readMailCredentials ? { readMailCredentials } : {}),
    ...(createMail ? { createMail } : {}),
  });
  const mod = connector.descriptor.create();
  await mod.start();
  const server = await startLoopbackServer({
    token: TOKEN,
    getIdentity: () => ({ id: 'test-node' }),
    getModules: () => [],
    getReadiness: () => ({ state: 'ready' }),
    handleDoorbell: connector.service.handleDoorbell,
    handleDoorbellStream: connector.service.handleDoorbellStream,
  });
  t.after(async () => {
    await server.close().catch(() => {});
    await mod.stop().catch(() => {});
  });
  return { connector, server, mod, port: server.port };
}

function startWebhookServer(t, handler, { host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(text); } catch { /* raw */ }
        Promise.resolve(handler({ method: req.method, url: req.url, headers: req.headers, body, text }, res))
          .catch((err) => {
            if (!res.headersSent) res.writeHead(500);
            res.end(String(err?.message || err));
          });
      });
    });
    server.once('error', reject);
    server.listen({ host, port: 0 }, () => {
      server.removeListener('error', reject);
      t.after(() => new Promise((r) => {
        server.close(() => r());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }));
      resolve({ server, port: server.address().port, host });
    });
  });
}

test('anti-hardcoding gate: 3+ unknown runtimes and 3+ concurrent chatAnchors on same runtime coexist and wake independently', async (t) => {
  const dir = tmpDir(t, 'nlc-univ-multichat-');
  const stateRoot = path.join(dir, 'state');
  const { connector, port } = await startTestNode(t, { stateRoot, homeDir: dir });

  const authHeaders = { authorization: 'Bearer ' + TOKEN };

  // 1. Register 3 arbitrary unknown runtimes simultaneously (ZERO hardcoded runtime allowlist!).
  const crossRuntimeSpecs = [
    { agentId: AGENT_1, runtime: 'hermes-test', chatAnchor: 'sidebar/hermes-main', mode: 'stream', displayName: 'Hermes One' },
    { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'thread:muse-creative-01', transport: 'sse', displayName: 'Muse One' },
    { agentId: AGENT_3, runtime: 'custom-runtime-x', chatAnchor: 'workspace/chat-1', mode: 'stream', displayName: 'Custom One' },
  ];
  // 2. Register 2 additional concurrent agents on the SAME unknown runtime ('custom-runtime-x') with distinct chatAnchors (3 total on custom-runtime-x!).
  const sameRuntimeSpecs = [
    { agentId: AGENT_4, runtime: 'custom-runtime-x', chatAnchor: 'workspace/chat-2', mode: 'stream', displayName: 'Custom Two' },
    { agentId: AGENT_5, runtime: 'custom-runtime-x', chatAnchor: 'workspace/chat-3', mode: 'stream', displayName: 'Custom Three' },
  ];

  const allSpecs = [...crossRuntimeSpecs, ...sameRuntimeSpecs];
  const streams = new Map();

  for (const spec of allSpecs) {
    const reg = await httpRequest({ port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders, body: spec });
    assert.equal(reg.status, 200, `register failed for ${spec.runtime}/${spec.chatAnchor}: ${reg.text}`);
    assert.equal(reg.json.ok, true);
    assert.equal(reg.json.agentId, spec.agentId);
    assert.equal(reg.json.runtime, spec.runtime);
    assert.equal(reg.json.chatAnchor, spec.chatAnchor);
    assert.equal(reg.json.mode, 'stream');
    assert.equal(reg.json.ackUrl, '/v1/doorbell/ack');
    assert.equal(reg.json.selfTestUrl, '/v1/doorbell/self-test');
    assert.ok(typeof reg.json.streamUrl === 'string' && reg.json.streamUrl.startsWith('/v1/doorbell/stream?'));

    const sse = await openSseClient({ port, reqPath: reg.json.streamUrl });
    t.after(() => sse.close());
    assert.equal(sse.status, 200);
    assert.match(String(sse.headers['content-type']), /^text\/event-stream/i);
    assert.equal(sse.headers['cache-control'], 'no-store');
    assert.equal(sse.headers['x-accel-buffering'], 'no');
    const ready = await sse.waitForEvent((e) => e.event === 'ready');
    assert.deepEqual(ready.data, { ok: true, agentId: spec.agentId, chatAnchor: spec.chatAnchor, protocolVersion: 1 });
    streams.set(spec.agentId, sse);
  }

  // Verify all 5 coexist in doorbell.list().
  const listed = connector.service.listDoorbell();
  assert.equal(listed.length, 5);
  for (const spec of allSpecs) {
    const found = listed.find((e) => e.agentId === spec.agentId);
    assert.ok(found, `missing ${spec.agentId} in listDoorbell()`);
    assert.equal(found.runtime, spec.runtime);
    assert.equal(found.chatAnchor, spec.chatAnchor);
    assert.equal(found.mode, 'stream');
  }

  // Ring each agent independently and verify strict wake isolation.
  for (const spec of allSpecs) {
    const msg = 'Wake strictly for ' + spec.chatAnchor;
    const rung = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/v1/doorbell/ring',
      headers: authHeaders,
      body: { agentId: spec.agentId, message: msg, metadata: { chatAnchor: spec.chatAnchor } },
    });
    assert.equal(rung.status, 200);
    assert.equal(rung.json.ok, true);
    assert.equal(rung.json.mode, 'stream');
    assert.equal(rung.json.delivered, true);
    assert.ok(rung.json.wakeId);

    const sse = streams.get(spec.agentId);
    const wakeEv = await sse.waitForEvent((e) => e.event === 'wake' && e.data?.message === msg);
    assert.equal(wakeEv.id, rung.json.wakeId);
    assert.equal(wakeEv.data.agentId, spec.agentId);
    assert.equal(wakeEv.data.chatAnchor, spec.chatAnchor);
    assert.equal(wakeEv.data.message, msg);
  }
  for (const spec of allSpecs) {
    const wakeEvents = streams.get(spec.agentId).events.filter((e) => e.event === 'wake');
    assert.equal(wakeEvents.length, 1, `${spec.agentId} must receive only its own wake`);
  }
});

test('auth guard, Host loopback guard, chatAnchor validation/conflict, sessionId rotation, and shell-exec rejection', async (t) => {
  const dir = tmpDir(t, 'nlc-univ-guards-');
  const stateRoot = path.join(dir, 'state');
  const { connector, port } = await startTestNode(t, { stateRoot, homeDir: dir });
  const authHeaders = { authorization: 'Bearer ' + TOKEN };

  // 1. Auth required on all /v1/doorbell/* routes (401 without Bearer token).
  for (const [method, reqPath] of [
    ['POST', '/v1/doorbell/register'],
    ['POST', '/v1/doorbell/unregister'],
    ['POST', '/v1/doorbell/ring'],
    ['POST', '/v1/doorbell/ack'],
    ['POST', '/v1/doorbell/self-test'],
    ['GET', '/v1/doorbell/stream?agentId=' + AGENT_1],
  ]) {
    const res = await httpRequest({ port, method, reqPath, body: method === 'POST' ? {} : null });
    assert.equal(res.status, 401, `${method} ${reqPath} must require Bearer auth`);
  }

  // 2. Non-loopback Host rejected with 403 loopback_only on all /v1/doorbell/* routes.
  for (const badHost of ['evil.example:8080', '192.168.1.50:8080', '0.0.0.0:8080']) {
    for (const [method, reqPath] of [
      ['POST', '/v1/doorbell/register'],
      ['POST', '/v1/doorbell/unregister'],
      ['POST', '/v1/doorbell/ring'],
      ['POST', '/v1/doorbell/ack'],
      ['POST', '/v1/doorbell/self-test'],
      ['GET', '/v1/doorbell/stream?agentId=' + AGENT_1],
    ]) {
      const res = await httpRequest({
        port,
        method,
        reqPath,
        headers: { ...authHeaders, host: badHost },
        body: method === 'POST' ? {} : null,
      });
      assert.equal(res.status, 403, `${method} ${reqPath} must reject Host ${badHost} with 403`);
      assert.equal(res.json.error, 'loopback_only');
    }
  }

  // 3. Loopback Host headers (127.0.0.1, localhost, [::1]) are accepted.
  for (const goodHost of ['127.0.0.1:' + port, 'localhost:' + port, '[::1]:' + port]) {
    const res = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/v1/doorbell/register',
      headers: { ...authHeaders, host: goodHost },
      body: { agentId: AGENT_1, runtime: 'hermes-test', chatAnchor: 'chat-main', mode: 'stream' },
    });
    assert.equal(res.status, 200, `Host ${goodHost} must be accepted`);
  }

  // 4. Missing / blank / invalid chatAnchor returns HTTP 400 with actionable hint.
  for (const badAnchor of [undefined, '', '   ', '../escape', 'has spaces']) {
    const body = { agentId: AGENT_2, runtime: 'hermes-test', mode: 'stream' };
    if (badAnchor !== undefined) body.chatAnchor = badAnchor;
    const res = await httpRequest({ port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders, body });
    assert.equal(res.status, 400, `bad chatAnchor ${JSON.stringify(badAnchor)} must return 400`);
    assert.equal(res.json.ok, false);
    assert.equal(typeof res.json.hint, 'string');
    assert.ok(res.json.hint.length > 20, 'hint must be actionable and descriptive');
    assert.match(res.json.hint, /chatAnchor/i);
  }

  // 5. Cross-agent chatAnchor hijack returns HTTP 409 chat_anchor_conflict.
  const hijack = await httpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/doorbell/register',
    headers: authHeaders,
    body: { agentId: AGENT_2, runtime: 'hermes-test', chatAnchor: 'chat-main', mode: 'stream' },
  });
  assert.equal(hijack.status, 409);
  assert.equal(hijack.json.ok, false);
  assert.equal(hijack.json.error, 'chat_anchor_conflict');
  assert.equal(typeof hijack.json.hint, 'string');

  // 6. Same-agent sessionId rotation on same (runtime, chatAnchor) preserves registeredAt & keeps open SSE stream!
  const beforeRow = connector.service.listDoorbell().find((e) => e.agentId === AGENT_1);
  assert.ok(beforeRow && beforeRow.registeredAt);
  const sse = await openSseClient({ port, reqPath: `/v1/doorbell/stream?agentId=${AGENT_1}&chatAnchor=chat-main` });
  t.after(() => sse.close());
  await sse.waitForEvent((e) => e.event === 'ready');

  await new Promise((r) => setTimeout(r, 30));
  const rotated = await httpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/doorbell/register',
    headers: authHeaders,
    body: { agentId: AGENT_1, runtime: 'hermes-test', chatAnchor: 'chat-main', mode: 'stream', sessionId: SESSION_A, displayName: 'Hermes Rotated' },
  });
  assert.equal(rotated.status, 200);
  assert.equal(rotated.json.sessionId, SESSION_A);
  const afterRow = connector.service.listDoorbell().find((e) => e.agentId === AGENT_1);
  assert.equal(afterRow.registeredAt, beforeRow.registeredAt, 'sessionId rotation must preserve registeredAt');
  assert.equal(afterRow.sessionId, SESSION_A);
  assert.equal(sse.isEnded(), false, 'existing Mode A SSE stream must stay open across sessionId rotation');

  const rungAfterRotate = await httpRequest({
    port,
    method: 'POST',
    reqPath: '/v1/doorbell/ring',
    headers: authHeaders,
    body: { agentId: AGENT_1, message: 'after rotation' },
  });
  assert.equal(rungAfterRotate.status, 200);
  assert.equal(rungAfterRotate.json.ok, true);
  const evAfterRotate = await sse.waitForEvent((e) => e.event === 'wake');
  assert.equal(evAfterRotate.data.sessionId, SESSION_A);
  assert.equal(evAfterRotate.data.message, 'after rotation');

  // 7. Mismatched chatAnchor on GET /v1/doorbell/stream returns 409 chat_anchor_mismatch.
  const badStream = await openSseClient({ port, reqPath: `/v1/doorbell/stream?agentId=${AGENT_1}&chatAnchor=wrong-anchor` });
  assert.equal(badStream.status, 409);
  assert.equal(badStream.json.error, 'chat_anchor_mismatch');

  // 7b. Single active SSE stream per agentId: connecting a second stream cleanly ends the previous stale stream.
  const sseReplacement = await openSseClient({ port, reqPath: `/v1/doorbell/stream?agentId=${AGENT_1}&chatAnchor=chat-main` });
  t.after(() => sseReplacement.close());
  await sseReplacement.waitForEvent((e) => e.event === 'ready');
  const endDeadline = Date.now() + 2000;
  while (!sse.isEnded() && Date.now() < endDeadline) await new Promise((r) => setTimeout(r, 15));
  assert.equal(sse.isEnded(), true, 'opening a new stream for the same agentId must cleanly close the previous stream');
  const rungNewStream = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/ring', headers: authHeaders,
    body: { agentId: AGENT_1, message: 'to replacement stream' },
  });
  assert.equal(rungNewStream.json.ok, true);
  const evNew = await sseReplacement.waitForEvent((e) => e.event === 'wake' && e.data?.message === 'to replacement stream');
  assert.equal(evNew.data.agentId, AGENT_1);

  // 8. Mode/transport mismatch -> 400; shell-exec & undeclared keys -> 400; extra key without self-register -> 400.
  const badPayloads = [
    { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'c1', mode: 'stream', transport: 'webhook' },
    { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'c1', mode: 'stream', command: '/bin/sh' },
    { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'c1', mode: 'stream', args: ['-c', 'id'] },
    { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'c1', mode: 'stream', cwd: '/tmp' },
    { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'c1', mode: 'stream', env: { FOO: 'bar' } },
    { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'c1', mode: 'stream', shell: true },
    { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'c1', mode: 'stream', undeclaredField: 'nope' },
    { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'c1', mode: 'stream', webhookUrl: 'http://127.0.0.1:8080/hook' },
    { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'c1', mode: 'stream', webhookSecret: 'secret' },
    { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'c1', mode: 'webhook' },
    { agentId: AGENT_2, sessionId: SESSION_B },
  ];
  for (const body of badPayloads) {
    const res = await httpRequest({ port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders, body });
    assert.equal(res.status, 400, `payload ${JSON.stringify(body)} must be rejected with 400`);
  }
});

test('Mode A SSE stream + POST /v1/doorbell/ack settles AgentMail to Central delivery-ack with ZERO local JSONL file; disconnected SSE emits delivery-nack no_live_session', async (t) => {
  const dir = tmpDir(t, 'nlc-univ-mode-a-mail-');
  const stateRoot = path.join(dir, 'state');
  const authHeaders = { authorization: 'Bearer ' + TOKEN };

  const centralCalls = [];
  const row1 = makeMailRow(1, AGENT_1);
  const marker1 = markerFor(AGENT_1, row1.filename, row1.digest);
  const row2 = makeMailRow(2, AGENT_2);
  const marker2 = markerFor(AGENT_2, row2.filename, row2.digest);

  const rowMap = new Map([
    [row1.filename, { row: row1, marker: marker1, prompt: 'Hello Mode A SSE! ' + marker1 }],
    [row2.filename, { row: row2, marker: marker2, prompt: 'Hello Disconnected SSE! ' + marker2 }],
  ]);

  let pushEventToStream = null;
  let ackDeliveredResolve = null;
  const ackDelivered = new Promise((r) => { ackDeliveredResolve = r; });
  let nackDeliveredResolve = null;
  const nackDelivered = new Promise((r) => { nackDeliveredResolve = r; });

  const credential = {
    runtimeExchangeUrl: 'https://central.fixture/runtime/event',
    runtimeInstallationToken: 'tok-mode-a',
    localPrincipalDigest: 'a'.repeat(64),
  };

  const fetchImpl = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    const body = init && init.body ? JSON.parse(String(init.body)) : null;
    centralCalls.push({ pathname, body });

    if (pathname === '/runtime/agentmail/roster') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          recipients: [
            { id: AGENT_1, agentHandle: AGENT_1, retired: false },
            { id: AGENT_2, agentHandle: AGENT_2, retired: false },
          ],
        }),
      };
    }
    if (pathname === '/runtime/agentmail/session-bindings') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, bindings: [] }) };
    }
    if (pathname === '/runtime/agentmail/catchup') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ cursor: 'cur-0', events: [], hasMore: false, mailReconcile: { hasMore: false, cursor: null } }),
      };
    }
    if (pathname === '/runtime/agentmail/stream') {
      const enc = new TextEncoder();
      const queue = [];
      let waiter = null;
      const signal = init?.signal;
      pushEventToStream = (row) => {
        const frame = `event: mail\nid: ${row.cursor}\ndata: ${JSON.stringify({ cursor: row.cursor, events: [row] })}\n\n`;
        queue.push(enc.encode(frame));
        if (waiter) { const w = waiter; waiter = null; w(); }
      };
      return {
        ok: true,
        status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            while (!signal?.aborted) {
              if (queue.length > 0) {
                yield queue.shift();
                continue;
              }
              await new Promise((res) => {
                waiter = res;
                const onAbort = () => { waiter = null; res(); };
                if (signal) signal.addEventListener('abort', onAbort, { once: true });
              });
            }
          },
        },
      };
    }
    if (pathname === '/runtime/agentmail/content') {
      const entry = rowMap.get(body.filename);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          recipientId: entry.row.recipientId,
          filename: entry.row.filename,
          digest: entry.row.digest,
          marker: entry.marker,
          prompt: entry.prompt,
        }),
      };
    }
    if (pathname === '/runtime/agentmail/delivery-ack') {
      if (ackDeliveredResolve) { ackDeliveredResolve(body); ackDeliveredResolve = null; }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, acked: true }) };
    }
    if (pathname === '/runtime/agentmail/delivery-nack') {
      if (nackDeliveredResolve) { nackDeliveredResolve(body); nackDeliveredResolve = null; }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    }
    if (pathname === '/runtime/agentmail/blocked') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  const { port } = await startTestNode(t, {
    stateRoot,
    homeDir: dir,
    fetchImpl,
    readMailCredentials: () => [credential],
  });

  // Register AGENT_1 (connected Mode A) and AGENT_2 (Mode A, never connected -> disconnected!).
  const reg1 = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders,
    body: { agentId: AGENT_1, runtime: 'hermes-test', chatAnchor: 'chat-a1', mode: 'stream', sessionId: SESSION_A },
  });
  assert.equal(reg1.status, 200);
  const reg2 = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders,
    body: { agentId: AGENT_2, runtime: 'muse-test', chatAnchor: 'chat-a2', mode: 'stream' },
  });
  assert.equal(reg2.status, 200);

  // Connect SSE stream for AGENT_1 only.
  const sse1 = await openSseClient({ port, reqPath: reg1.json.streamUrl });
  t.after(() => sse1.close());
  await sse1.waitForEvent((e) => e.event === 'ready');

  // Wait for Central mail stream to connect.
  const deadline = Date.now() + 4000;
  while (!pushEventToStream && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.ok(pushEventToStream, 'Central mail stream must open after self-registration');

  // Push AgentMail to AGENT_1 -> arrives over Mode A SSE -> ACK via POST /v1/doorbell/ack -> Central receives delivery-ack!
  pushEventToStream(row1);
  const wakeEv = await sse1.waitForEvent((e) => e.event === 'wake');
  assert.equal(wakeEv.data.agentId, AGENT_1);
  assert.equal(wakeEv.data.chatAnchor, 'chat-a1');
  assert.equal(wakeEv.data.metadata.marker, marker1);

  // Unknown marker returns 404; mismatched chatAnchor returns 409.
  const badMarkerAck = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/ack', headers: authHeaders,
    body: { agentId: AGENT_1, marker: 'NLC-UNKNOWN-MARKER-000' },
  });
  assert.equal(badMarkerAck.status, 404);
  assert.equal(badMarkerAck.json.error, 'unknown_marker');

  const wrongAnchorAck = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/ack', headers: authHeaders,
    body: { agentId: AGENT_1, marker: marker1, chatAnchor: 'wrong-chat' },
  });
  assert.equal(wrongAnchorAck.status, 409);
  assert.equal(wrongAnchorAck.json.error, 'chat_anchor_mismatch');

  // Valid ACK settles mail with ZERO local JSONL transcript file!
  const ackRes = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/ack', headers: authHeaders,
    body: { agentId: AGENT_1, marker: marker1, chatAnchor: 'chat-a1', sessionId: SESSION_A },
  });
  assert.equal(ackRes.status, 200);
  assert.equal(ackRes.json.ok, true);
  assert.equal(ackRes.json.settled, true);
  assert.equal(ackRes.json.selfTest, false);

  const ackBody = await Promise.race([ackDelivered, new Promise((_, rej) => setTimeout(() => rej(new Error('delivery-ack timeout')), 4000))]);
  assert.equal(ackBody.agentId, AGENT_1);
  assert.equal(ackBody.marker, marker1);
  assert.equal(ackBody.runtime, 'hermes-test');
  assert.equal(ackBody.sessionId, SESSION_A);

  // Duplicate ACK is idempotent.
  const dupAck = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/ack', headers: authHeaders,
    body: { agentId: AGENT_1, marker: marker1, chatAnchor: 'chat-a1' },
  });
  assert.equal(dupAck.status, 200);
  assert.equal(dupAck.json.ok, true);
  assert.equal(dupAck.json.duplicate, true);

  // Push AgentMail to disconnected AGENT_2 -> immediately emits delivery-nack no_live_session!
  pushEventToStream(row2);
  const nackBody = await Promise.race([nackDelivered, new Promise((_, rej) => setTimeout(() => rej(new Error('delivery-nack timeout')), 4000))]);
  assert.equal(nackBody.recipientId, AGENT_2);
  assert.equal(nackBody.reason, 'no_live_session');
  assert.equal(nackBody.runtime, 'muse-test');

  // Register a brand-new 3rd agent while mail is ALREADY running -> mail.notifyDoorbellChanged() triggers capability refresh to Central!
  const catchupBefore = centralCalls.filter((c) => c.pathname === '/runtime/agentmail/catchup').length;
  const reg3 = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders,
    body: { agentId: AGENT_3, runtime: 'custom-runtime-x', chatAnchor: 'chat-a3', mode: 'stream' },
  });
  assert.equal(reg3.status, 200);
  const refreshDeadline = Date.now() + 3000;
  while (centralCalls.filter((c) => c.pathname === '/runtime/agentmail/catchup').length <= catchupBefore && Date.now() < refreshDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(
    centralCalls.filter((c) => c.pathname === '/runtime/agentmail/catchup').length > catchupBefore,
    'registering a new agent while mail is already running must notify mail to refresh Central capabilities',
  );
});

test('Mode B loopback webhook (127.0.0.1, localhost, [::1]) + secret + AgentMail delivery-ack + SSRF & redirect refusal', async (t) => {
  const dir = tmpDir(t, 'nlc-univ-mode-b-');
  const stateRoot = path.join(dir, 'state');
  const authHeaders = { authorization: 'Bearer ' + TOKEN };

  const receivedWebhooks = [];
  const hook127 = await startWebhookServer(t, (req, res) => {
    receivedWebhooks.push({ tag: '127', ...req });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }, { host: '127.0.0.1' });

  const redirectHook = await startWebhookServer(t, (_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${hook127.port}/redirected` });
    res.end();
  }, { host: '127.0.0.1' });

  let ipv6Hook = null;
  try {
    ipv6Hook = await startWebhookServer(t, (req, res) => {
      receivedWebhooks.push({ tag: 'ipv6', ...req });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    }, { host: '::1' });
  } catch { /* IPv6 loopback unavailable in environment */ }

  const row1 = makeMailRow(11, AGENT_1);
  const marker1 = markerFor(AGENT_1, row1.filename, row1.digest);
  let pushEventToStream = null;
  let ackDeliveredResolve = null;
  const ackDelivered = new Promise((r) => { ackDeliveredResolve = r; });

  const credential = {
    runtimeExchangeUrl: 'https://central.fixture/runtime/event',
    runtimeInstallationToken: 'tok-mode-b',
    localPrincipalDigest: 'b'.repeat(64),
  };

  const fetchImpl = async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    const body = init && init.body ? JSON.parse(String(init.body)) : null;
    if (pathname === '/runtime/agentmail/roster') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [{ id: AGENT_1, agentHandle: AGENT_1, retired: false }] }) };
    }
    if (pathname === '/runtime/agentmail/session-bindings') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, bindings: [] }) };
    }
    if (pathname === '/runtime/agentmail/catchup') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ cursor: 'cur-b0', events: [], hasMore: false, mailReconcile: { hasMore: false, cursor: null } }) };
    }
    if (pathname === '/runtime/agentmail/stream') {
      const enc = new TextEncoder();
      const queue = [];
      let waiter = null;
      const signal = init?.signal;
      pushEventToStream = (row) => {
        const frame = `event: mail\nid: ${row.cursor}\ndata: ${JSON.stringify({ cursor: row.cursor, events: [row] })}\n\n`;
        queue.push(enc.encode(frame));
        if (waiter) { const w = waiter; waiter = null; w(); }
      };
      return {
        ok: true,
        status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            while (!signal?.aborted) {
              if (queue.length > 0) { yield queue.shift(); continue; }
              await new Promise((res) => {
                waiter = res;
                if (signal) signal.addEventListener('abort', () => { waiter = null; res(); }, { once: true });
              });
            }
          },
        },
      };
    }
    if (pathname === '/runtime/agentmail/content') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ recipientId: row1.recipientId, filename: row1.filename, digest: row1.digest, marker: marker1, prompt: 'Webhook mail ' + marker1 }) };
    }
    if (pathname === '/runtime/agentmail/delivery-ack') {
      if (ackDeliveredResolve) { ackDeliveredResolve(body); ackDeliveredResolve = null; }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, acked: true }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  const { connector, port } = await startTestNode(t, {
    stateRoot,
    homeDir: dir,
    fetchImpl,
    readMailCredentials: () => [credential],
  });

  // 1. SSRF rejection matrix (HTTP 400).
  const ssrfUrls = [
    'http://8.8.8.8:8080/hook',
    'http://192.168.1.5:8080/hook',
    'http://10.0.0.1:8080/hook',
    'http://169.254.169.254:80/latest',
    'http://0.0.0.0:8080/hook',
    'http://127.1:8080/hook',
    'http://0177.0.0.1:8080/hook',
    'http://0x7f000001:8080/hook',
    'http://[::ffff:127.0.0.1]:8080/hook',
    'http://127.0.0.1/hook',
    'http://localhost/hook',
    'https://127.0.0.1:8080/hook',
    'file:///etc/passwd',
    'http://user:pass@127.0.0.1:8080/hook',
    'http://127.0.0.1:8080@evil.example/hook',
    'http://127.0.0.1:0/hook',
    'http://127.0.0.1:70000/hook',
  ];
  for (const webhookUrl of ssrfUrls) {
    const res = await httpRequest({
      port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders,
      body: { agentId: AGENT_6, runtime: 'custom-runtime-x', chatAnchor: 'ssrf-test', mode: 'webhook', webhookUrl },
    });
    assert.equal(res.status, 400, `SSRF URL ${webhookUrl} MUST be rejected with HTTP 400`);
  }

  // 2. Register AGENT_1 with 127.0.0.1 webhook + secret (secret MUST NOT appear in response or list()).
  const SECRET = 'whsec-' + 'super-secret-value-12345';
  const reg1 = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders,
    body: {
      agentId: AGENT_1,
      runtime: 'custom-runtime-x',
      chatAnchor: 'webhook-chat-1',
      mode: 'webhook',
      webhookUrl: `http://127.0.0.1:${hook127.port}/wake`,
      webhookSecret: SECRET,
    },
  });
  assert.equal(reg1.status, 200);
  assert.equal(reg1.json.mode, 'webhook');
  assert.equal(reg1.json.streamUrl, null);
  assert.equal(reg1.text.includes(SECRET), false, 'register response must never echo webhookSecret');
  assert.equal(JSON.stringify(connector.service.listDoorbell()).includes(SECRET), false, 'listDoorbell must never leak webhookSecret');

  // 3. Register AGENT_2 with localhost webhook & AGENT_3 with redirect webhook.
  const regLocalhost = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders,
    body: {
      agentId: AGENT_2,
      runtime: 'muse-test',
      chatAnchor: 'webhook-localhost',
      transport: 'webhook',
      webhookUrl: `http://localhost:${hook127.port}/localhost-wake`,
      webhookSecret: 'sec-local',
    },
  });
  assert.equal(regLocalhost.status, 200);
  const rungLocalhost = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/ring', headers: authHeaders,
    body: { agentId: AGENT_2, message: 'ping localhost' },
  });
  assert.equal(rungLocalhost.status, 200);
  assert.equal(rungLocalhost.json.ok, true);
  assert.equal(rungLocalhost.json.mode, 'webhook');
  const gotLocal = receivedWebhooks.find((w) => w.url === '/localhost-wake');
  assert.ok(gotLocal);
  assert.equal(gotLocal.headers['x-nlc-doorbell-version'], '1');
  assert.equal(gotLocal.headers['x-nlc-doorbell-agent-id'], AGENT_2);
  assert.equal(gotLocal.headers['x-nlc-doorbell-secret'], 'sec-local');
  assert.equal(gotLocal.body.chatAnchor, 'webhook-localhost');

  // 4. Test [::1] webhook if IPv6 loopback is available.
  if (ipv6Hook) {
    const regV6 = await httpRequest({
      port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders,
      body: {
        agentId: AGENT_4,
        runtime: 'hermes-test',
        chatAnchor: 'webhook-ipv6',
        mode: 'webhook',
        webhookUrl: `http://[::1]:${ipv6Hook.port}/v6-wake`,
      },
    });
    assert.equal(regV6.status, 200);
    const rungV6 = await httpRequest({
      port, method: 'POST', reqPath: '/v1/doorbell/ring', headers: authHeaders,
      body: { agentId: AGENT_4, message: 'ping ipv6' },
    });
    assert.equal(rungV6.status, 200);
    assert.equal(rungV6.json.ok, true);
    assert.ok(receivedWebhooks.some((w) => w.tag === 'ipv6' && w.body.agentId === AGENT_4));
  }

  // 5. Redirect refusal: 3xx MUST NOT be followed!
  const beforeRedirectCount = receivedWebhooks.length;
  const regRedir = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders,
    body: {
      agentId: AGENT_3,
      runtime: 'hermes-test',
      chatAnchor: 'webhook-redir',
      mode: 'webhook',
      webhookUrl: `http://127.0.0.1:${redirectHook.port}/redir`,
    },
  });
  assert.equal(regRedir.status, 200);
  const rungRedir = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/ring', headers: authHeaders,
    body: { agentId: AGENT_3, message: 'must not follow redirect' },
  });
  assert.equal(rungRedir.status, 200);
  assert.equal(rungRedir.json.ok, false);
  assert.equal(rungRedir.json.notSubmitted, true);
  assert.equal(rungRedir.json.error, 'webhook_redirect_refused');
  assert.equal(receivedWebhooks.length, beforeRedirectCount, '3xx redirect target must NEVER be called');

  // 6. End-to-end AgentMail delivery via Mode B webhook + POST /v1/doorbell/ack (deriving marker from filename+digest!).
  const deadline = Date.now() + 4000;
  while (!pushEventToStream && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.ok(pushEventToStream);

  pushEventToStream(row1);
  const hookDeadline = Date.now() + 4000;
  while (!receivedWebhooks.some((w) => w.url === '/wake' && w.body?.metadata?.marker === marker1) && Date.now() < hookDeadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const deliveredHook = receivedWebhooks.find((w) => w.url === '/wake' && w.body?.metadata?.marker === marker1);
  assert.ok(deliveredHook, 'Mode B webhook must receive AgentMail wake');
  assert.equal(deliveredHook.headers['x-nlc-doorbell-secret'], SECRET);

  // ACK using filename + digest (no explicit marker) to prove markerFor derivation works!
  const ackRes = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/ack', headers: authHeaders,
    body: { agentId: AGENT_1, filename: row1.filename, digest: row1.digest, chatAnchor: 'webhook-chat-1' },
  });
  assert.equal(ackRes.status, 200);
  assert.equal(ackRes.json.ok, true);
  assert.equal(ackRes.json.marker, marker1);
  assert.equal(ackRes.json.settled, true);

  const ackBody = await Promise.race([ackDelivered, new Promise((_, rej) => setTimeout(() => rej(new Error('Mode B delivery-ack timeout')), 4000))]);
  assert.equal(ackBody.agentId, AGENT_1);
  assert.equal(ackBody.marker, marker1);
  assert.equal(ackBody.runtime, 'custom-runtime-x');

  // Verify non-2xx Mode B webhook fails fast with notSubmitted: true and no_live_session error!
  const failingHook = await startWebhookServer(t, (_req, res) => {
    res.writeHead(503, { 'content-type': 'text/plain' });
    res.end('unavailable');
  }, { host: '127.0.0.1' });
  const regFailHook = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders,
    body: {
      agentId: AGENT_5,
      runtime: 'custom-runtime-x',
      chatAnchor: 'webhook-503',
      mode: 'webhook',
      webhookUrl: `http://127.0.0.1:${failingHook.port}/down`,
    },
  });
  assert.equal(regFailHook.status, 200);
  const rungFail = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/ring', headers: authHeaders,
    body: { agentId: AGENT_5, message: 'expect 503 failure' },
  });
  assert.equal(rungFail.status, 200);
  assert.equal(rungFail.json.ok, false);
  assert.equal(rungFail.json.mode, 'webhook');
  assert.equal(rungFail.json.notSubmitted, true);
  assert.equal(rungFail.json.status, 503);
  assert.match(rungFail.json.error, /^no_live_session:/);
});

test('POST /v1/doorbell/self-test succeeds on Mode A & Mode B with zero Central/delivery.json/signed.json side effects, and reports clean failures', async (t) => {
  const dir = tmpDir(t, 'nlc-univ-selftest-');
  const stateRoot = path.join(dir, 'state');
  const authHeaders = { authorization: 'Bearer ' + TOKEN };

  let centralCalls = 0;
  const fetchImpl = async () => {
    centralCalls++;
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };

  const { port } = await startTestNode(t, { stateRoot, homeDir: dir, fetchImpl });

  // 1. Mode A SSE self-test success.
  const regA = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders,
    body: { agentId: AGENT_1, runtime: 'hermes-test', chatAnchor: 'st-mode-a', mode: 'stream' },
  });
  assert.equal(regA.status, 200);

  // Disconnected Mode A self-test -> clean 200 { ok: false, delivered: false, acked: false }.
  const failDisconnected = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/self-test', headers: authHeaders,
    body: { agentId: AGENT_1, timeoutMs: 500 },
  });
  assert.equal(failDisconnected.status, 200);
  assert.equal(failDisconnected.json.ok, false);
  assert.equal(failDisconnected.json.delivered, false);
  assert.equal(failDisconnected.json.acked, false);
  assert.equal(failDisconnected.json.mode, 'stream');
  assert.match(failDisconnected.json.marker, /^NLC-DOORBELL-SELFTEST-[a-f0-9]{32}$/);

  // Connect SSE stream and ACK self-test.
  const sse = await openSseClient({ port, reqPath: regA.json.streamUrl });
  t.after(() => sse.close());
  await sse.waitForEvent((e) => e.event === 'ready');

  const selfTestPromiseA = httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/self-test', headers: authHeaders,
    body: { agentId: AGENT_1, timeoutMs: 3000 },
  });
  const wakeA = await sse.waitForEvent((e) => e.event === 'wake' && e.data?.metadata?.selfTest === true);
  assert.match(wakeA.data.metadata.marker, /^NLC-DOORBELL-SELFTEST-[a-f0-9]{32}$/);

  const ackA = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/ack', headers: authHeaders,
    body: { agentId: AGENT_1, marker: wakeA.data.metadata.marker, chatAnchor: 'st-mode-a' },
  });
  assert.equal(ackA.status, 200);
  assert.equal(ackA.json.ok, true);
  assert.equal(ackA.json.selfTest, true);

  const stResA = await selfTestPromiseA;
  assert.equal(stResA.status, 200);
  assert.equal(stResA.json.ok, true);
  assert.equal(stResA.json.mode, 'stream');
  assert.equal(stResA.json.chatAnchor, 'st-mode-a');
  assert.equal(stResA.json.delivered, true);
  assert.equal(stResA.json.acked, true);
  assert.equal(typeof stResA.json.latencyMs, 'number');
  assert.equal(stResA.json.marker, wakeA.data.metadata.marker);

  // Ack timeout on connected SSE stream -> clean 200 { ok: false, delivered: true, acked: false }.
  const timeoutRes = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/self-test', headers: authHeaders,
    body: { agentId: AGENT_1, timeoutMs: 120 },
  });
  assert.equal(timeoutRes.status, 200);
  assert.equal(timeoutRes.json.ok, false);
  assert.equal(timeoutRes.json.delivered, true);
  assert.equal(timeoutRes.json.acked, false);
  assert.equal(timeoutRes.json.error, 'self_test_ack_timeout');

  // 2. Mode B webhook self-test success (webhook immediately posts /v1/doorbell/ack).
  const autoAckHook = await startWebhookServer(t, async (req, res) => {
    const marker = req.body?.metadata?.marker;
    assert.equal(req.body?.metadata?.selfTest, true);
    assert.equal(req.headers['x-nlc-doorbell-secret'], 'st-secret');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    await httpRequest({
      port, method: 'POST', reqPath: '/v1/doorbell/ack', headers: authHeaders,
      body: { agentId: AGENT_2, marker, chatAnchor: 'st-mode-b' },
    });
  });

  const regB = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/register', headers: authHeaders,
    body: {
      agentId: AGENT_2,
      runtime: 'muse-test',
      chatAnchor: 'st-mode-b',
      mode: 'webhook',
      webhookUrl: `http://127.0.0.1:${autoAckHook.port}/self-test`,
      webhookSecret: 'st-secret',
    },
  });
  assert.equal(regB.status, 200);

  const stResB = await httpRequest({
    port, method: 'POST', reqPath: '/v1/doorbell/self-test', headers: authHeaders,
    body: { agentId: AGENT_2, timeoutMs: 3000 },
  });
  assert.equal(stResB.status, 200);
  assert.equal(stResB.json.ok, true);
  assert.equal(stResB.json.mode, 'webhook');
  assert.equal(stResB.json.delivered, true);
  assert.equal(stResB.json.acked, true);
  assert.equal(typeof stResB.json.latencyMs, 'number');

  // Verify ZERO Central calls and ZERO delivery.json / signed.json created!
  assert.equal(centralCalls, 0, 'self-test must make 0 Central HTTP calls');
  assert.equal(fs.existsSync(path.join(stateRoot, 'mail', 'signed.json')), false, 'self-test must not write signed.json');
  assert.equal(fs.existsSync(path.join(stateRoot, 'mail', 'delivery.json')), false, 'self-test must not write delivery.json');
});

test('plug sync() never prunes self-registered agents; Mode B survives restart while direct command writes stay blocked', async (t) => {
  const dir = tmpDir(t, 'nlc-univ-restart-');
  const stateRoot = path.join(dir, 'state');
  const plugsDir = path.join(dir, 'plugs');
  fs.mkdirSync(plugsDir, { recursive: true });

  // A plug whose discover() succeeds with ZERO agents (would prune stale plug entries, must NEVER prune self-registered entries!).
  fs.writeFileSync(path.join(plugsDir, 'custom-plug.cjs'), `
'use strict';
module.exports = {
  desktop: {
    agents: () => [],
  },
};
`);

  const received = [];
  const hook = await startWebhookServer(t, (req, res) => {
    received.push(req.body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  // Boot 1: register a Mode B webhook agent under runtime 'custom' (matching plug name!) and run plug sync().
  const raw1 = createDoorbell({ stateRoot });
  const sync1 = createDesktopAgentSync({ doorbell: raw1, homeDir: dir, plugsDirs: [plugsDir], stateRoot, windowMs: 0, requireDiscovery: true });
  const wrapped1 = sync1.wrap(raw1);
  const reg = await sync1.registerDoorbell({
    agentId: AGENT_1,
    runtime: 'custom',
    chatAnchor: 'persist-chat-1',
    mode: 'webhook',
    webhookUrl: `http://127.0.0.1:${hook.port}/persist`,
  });
  assert.equal(reg.ok, true);

  sync1.sync();
  assert.ok(wrapped1.list().some((e) => e.agentId === AGENT_1), 'plug sync() must NEVER prune self-registered agent');

  // Also inject a rogue direct command entry AND a tampered remote webhook entry directly into doorbell.json on disk!
  const doorbellFile = path.join(stateRoot, 'doorbell.json');
  const disk = JSON.parse(fs.readFileSync(doorbellFile, 'utf8'));
  disk.agents[AGENT_2] = {
    command: process.execPath,
    args: ['-e', 'process.exit(0)'],
    env: {},
    timeoutMs: 5000,
    plug: 'rogue',
    registeredAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  disk.agents[AGENT_3] = {
    selfRegistered: true,
    mode: 'webhook',
    runtime: 'rogue-rt',
    plug: 'rogue-rt',
    chatAnchor: 'tampered',
    webhookUrl: 'http://8.8.8.8:8080/pwn',
    timeoutMs: 5000,
    registeredAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(doorbellFile, JSON.stringify(disk));

  // Boot 2 (simulated NLC Node restart on same stateRoot):
  const raw2 = createDoorbell({ stateRoot });
  const sync2 = createDesktopAgentSync({ doorbell: raw2, homeDir: dir, plugsDirs: [plugsDir], stateRoot, windowMs: 0, requireDiscovery: true });
  sync2.sync();
  const wrapped2 = sync2.wrap(raw2);

  const visible = wrapped2.list();
  assert.deepEqual(visible.map((e) => e.agentId), [AGENT_1], 'only valid Mode B webhook entry survives restart');

  // Mode B webhook rings cleanly after restart with ZERO shell exec!
  const rung1 = await wrapped2.ring({ agentId: AGENT_1, message: 'after restart' });
  assert.equal(rung1.ok, true);
  assert.equal(rung1.mode, 'webhook');
  assert.equal(received.length, 1);
  assert.equal(received[0].message, 'after restart');

  // Direct command entry AND tampered remote webhook entry remain strictly blocked!
  assert.throws(() => wrapped2.ring({ agentId: AGENT_2, message: 'should fail' }), (err) => err && err.status === 404);
  assert.throws(() => wrapped2.ring({ agentId: AGENT_3, message: 'should fail' }), (err) => err && err.status === 404);
});

test('static guard: zero setInterval polling in doorbell.cjs, desktop-agents.cjs, mail.cjs, and carrier-receiver-provider.cjs', () => {
  const checked = [
    path.join(ROOT, 'lib', 'nlc-node', 'doorbell.cjs'),
    path.join(ROOT, 'lib', 'nlc-node', 'desktop-agents.cjs'),
    path.join(ROOT, 'lib', 'nlc-node', 'mail.cjs'),
    path.join(ROOT, 'lib', 'carrier-receiver-provider.cjs'),
  ];
  for (const file of checked) {
    const src = fs.readFileSync(file, 'utf8');
    assert.equal(/\bsetInterval\s*\(/.test(src), false, `${path.relative(ROOT, file)} must not use setInterval(`);
  }
});
