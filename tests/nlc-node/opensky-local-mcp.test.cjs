'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');

const { createNodeApp, checkOpenskyEntitlement } = require('../../lib/nlc-node/app.cjs');
const { writeLocalEndpoint } = require('../../lib/nlc-node/local-endpoint.cjs');
const { serverKey } = require('../../lib/nlc-node/server-pairings.cjs');
const { skydiveDescriptor } = require('../../lib/nlc-node/modules/skydive.cjs');
const { writeSkydiveConfig } = require('../../lib/nlc-node/skydive-config.cjs');
const { runOpenskyMcp, OPENSKY_TOOLS, formatToolResult } = require('../../lib/nlc-node/opensky-mcp.cjs');
const { invocationShouldExit } = require('../../lib/nlc-node/runtime.cjs');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeSidecar(dir, name, handlerSource) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `
    'use strict';
    const http = require('node:http');
    const token = process.env.NLC_SKYDIVE_TOKEN;
    const handler = ${handlerSource};
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer ' + token) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        handler(req.url, body, res);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      process.stdout.write('NLC_SKYDIVE_READY ' + JSON.stringify({ port: server.address().port, version: '0.2.0', pid: process.pid }) + '\\n');
    });
  `);
  return file;
}

function writeEntitlement(stateRoot, payload) {
  fs.writeFileSync(path.join(stateRoot, 'opensky-entitlement.json'), JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

function createMcpHarness(options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  let buf = '';
  const pending = new Map();
  const messages = [];
  let errText = '';

  stderr.on('data', (chunk) => { errText += chunk.toString('utf8'); });
  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      messages.push(msg);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const done = runOpenskyMcp({ ...options, input, output, stderr });

  function send(msg) {
    input.write(JSON.stringify(msg) + '\n');
  }

  function request(id, method, params) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for JSON-RPC response id=${id} method=${method}`));
      }, 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  async function close() {
    input.end();
    await done;
  }

  return { send, request, close, messages, getStderr: () => errText };
}

test('skydive_capture clamps quality (30..95) and skydive_controls clamps maxControls (1..96)', async () => {
  const stateRoot = tmpDir('sky-clamp-');
  writeSkydiveConfig(stateRoot, { enabled: true });
  const seen = [];
  const inst = skydiveDescriptor({
    stateRoot,
    platform: 'win32',
    resolveBinary: () => '',
    requestImpl: async (ep, payload) => {
      seen.push({ ep, payload });
      return { ok: true };
    },
  }).create({});

  await inst.tools.skydive_capture({ quality: 10 });
  await inst.tools.skydive_capture({ quality: 999 });
  await inst.tools.skydive_capture({ quality: 75 });
  await inst.tools.skydive_capture({});
  await inst.tools.skydive_controls({ maxControls: 0 });
  await inst.tools.skydive_controls({ maxControls: 500 });
  await inst.tools.skydive_controls({ maxControls: 42 });
  await inst.tools.skydive_controls({});

  assert.equal(seen[0].payload.quality, 30);
  assert.equal(seen[1].payload.quality, 95);
  assert.equal(seen[2].payload.quality, 75);
  assert.equal('quality' in seen[3].payload, false);
  assert.equal(seen[4].payload.maxControls, 1);
  assert.equal(seen[5].payload.maxControls, 96);
  assert.equal(seen[6].payload.maxControls, 42);
  assert.equal('maxControls' in seen[7].payload, false);
  await inst.stop();
});

test('checkOpenskyEntitlement enforces owner 19 Dec ruling (paired server token, active entitlement, fail-closed otherwise)', () => {
  const root = tmpDir('sky-ent-');

  // Unpaired + no entitlement -> false
  assert.equal(checkOpenskyEntitlement({ stateRoot: root, servers: { list: () => [] }, status: () => 'unpaired' }), false);

  // Server listed without token and unpaired/asking -> false
  assert.equal(checkOpenskyEntitlement({ stateRoot: root, servers: { list: () => [{ origin: 'https://demo.nlc.app' }] }, status: () => 'unpaired' }), false);
  assert.equal(checkOpenskyEntitlement({ stateRoot: root, servers: { list: () => [{ origin: 'https://demo.nlc.app' }] }, status: () => 'asking' }), false);

  // Expired or false entitlement -> false
  writeEntitlement(root, { entitled: false, expiresAt: '2099-01-01T00:00:00Z' });
  assert.equal(checkOpenskyEntitlement({ stateRoot: root, servers: { list: () => [] }, status: () => 'unpaired' }), false);
  writeEntitlement(root, { entitled: true, expiresAt: '2020-01-01T00:00:00Z' });
  assert.equal(checkOpenskyEntitlement({ stateRoot: root, servers: { list: () => [] }, status: () => 'unpaired' }), false);
  writeEntitlement(root, { entitled: true, expiresAt: 'not-a-date' });
  assert.equal(checkOpenskyEntitlement({ stateRoot: root, servers: { list: () => [] }, status: () => 'unpaired' }), false);

  // Active non-expired entitlement -> true
  writeEntitlement(root, { entitled: true, expiresAt: '2099-01-01T00:00:00Z' });
  assert.equal(checkOpenskyEntitlement({ stateRoot: root, servers: { list: () => [] }, status: () => 'unpaired' }), true);
  fs.unlinkSync(path.join(root, 'opensky-entitlement.json'));

  // Paired server with node-token.bin in stateRoot/servers/<key>/ -> true
  const origin = 'https://customer.nlc.app';
  const keyDir = path.join(root, 'servers', serverKey(origin));
  fs.mkdirSync(keyDir, { recursive: true });
  fs.writeFileSync(path.join(keyDir, 'node-token.bin'), Buffer.from('sealed-token'));
  assert.equal(checkOpenskyEntitlement({ stateRoot: root, servers: { list: () => [{ origin }] }, status: () => 'unpaired' }), true);

  // Paired server via status() !== 'unpaired' (connected) -> true
  const root2 = tmpDir('sky-ent2-');
  assert.equal(checkOpenskyEntitlement({ stateRoot: root2, servers: { list: () => [{ origin }] }, status: () => 'connected' }), true);
});

test('/v1/skydive/local-call enforces entitlement, local pause, strips approved/confirmed, audits safely, and preserves guard details', async () => {
  const stateRoot = tmpDir('sky-local-state-');
  writeSkydiveConfig(stateRoot, { enabled: true });
  const nodeDir = tmpDir('sky-local-node-');
  const homeDir = tmpDir('sky-local-home-');

  const script = writeFakeSidecar(stateRoot, 'local-sidecar.cjs', `(url, body, res) => {
    if (url === '/v1/capture') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        dataUrl: 'data:image/jpeg;base64,SUPERSECRETIMAGEBASE64PAYLOAD',
        mimeType: 'image/jpeg',
        width: body.maxWidth || 1280,
        height: 720,
        quality: body.quality,
        frontApp: 'Editor',
        frontWindow: 'Notes.txt',
      }));
    }
    if (url === '/v1/act') {
      if (body.expectedApp === 'notepad') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: false,
          code: 'FOCUS_CHANGED',
          paused: true,
          error: 'Foreground app "browser.exe" does not match expectedApp "notepad".',
          expectedApp: 'notepad',
          actualApp: 'browser.exe',
          expectedWindow: 'Notes',
          actualWindow: 'Tabs',
        }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, receivedApproved: body.approved, receivedConfirmed: body.confirmed }));
    }
    if (url === '/v1/stop') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, stopped: true }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }`);

  const app = createNodeApp({
    stateRoot,
    nodeDir,
    homeDir,
    env: {},
    platform: 'win32',
    installRaeaImpl: null,
    installSkydiveImpl: null,
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    skydiveOptions: {
      resolveBinary: () => script,
      spawnImpl: (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts),
      readyTimeoutMs: 5000,
    },
  });

  await app.start();
  try {
    const ep = app.localEndpoint();
    const token = fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim();
    const localUrl = `http://${ep.host}:${ep.port}/v1/skydive/local-call`;

    // 1. Unauthenticated -> 401
    const noAuth = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'skydive_status', args: {} }),
    });
    assert.equal(noAuth.status, 401);

    // 2. Non-loopback Host header -> 403 NOT_GRANTED
    const nonLoopback = await new Promise((resolve, reject) => {
      const bodyStr = JSON.stringify({ tool: 'skydive_status', args: {} });
      const req = http.request({
        hostname: '127.0.0.1',
        port: ep.port,
        path: '/v1/skydive/local-call',
        method: 'POST',
        headers: {
          Host: 'evil.example:80',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.write(bodyStr);
      req.end();
    });
    assert.equal(nonLoopback.status, 403);
    assert.equal(nonLoopback.json.code, 'NOT_GRANTED');

    // 3. Unentitled (free Central-only) -> 403 NOT_GRANTED + audited
    const denied = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'skydive_capture', args: {}, caller: 'local-mcp' }),
    });
    assert.equal(denied.status, 403);
    const deniedJson = await denied.json();
    assert.equal(deniedJson.ok, false);
    assert.equal(deniedJson.code, 'NOT_GRANTED');

    // 4. Grant active entitlement -> succeeds
    writeEntitlement(stateRoot, { entitled: true, expiresAt: '2099-01-01T00:00:00Z' });
    const capRes = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'skydive_capture', args: { maxWidth: 800, quality: 82 }, caller: 'local-mcp' }),
    });
    assert.equal(capRes.status, 200);
    const capJson = await capRes.json();
    assert.equal(capJson.ok, true);
    assert.equal(capJson.result.quality, 82);

    // 5. Caller-supplied approved/confirmed MUST be stripped; risky action still returns 409 PAUSED with approvalId
    const riskyRes = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        tool: 'skydive_act',
        args: { action: 'click', x: 100, y: 100, label: 'Delete database', approved: true, confirmed: true },
        caller: 'local-mcp',
      }),
    });
    assert.equal(riskyRes.status, 409);
    const riskyJson = await riskyRes.json();
    assert.equal(riskyJson.ok, false);
    assert.equal(riskyJson.code, 'PAUSED');
    assert.ok(riskyJson.details && riskyJson.details.approvalId);
    assert.equal(riskyJson.details.riskCategory, 'delete');

    // 6. Typed text must never leak into audit log
    const typeRes = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        tool: 'skydive_act',
        args: { action: 'type', text: 'MY_SUPER_SECRET_TYPED_TEXT_12345', approved: true, confirmed: true },
        caller: 'local-mcp',
      }),
    });
    assert.equal(typeRes.status, 200);
    const typeJson = await typeRes.json();
    assert.equal(typeJson.result.receivedApproved, undefined);
    assert.equal(typeJson.result.receivedConfirmed, undefined);

    // 7. FOCUS_CHANGED preserves full details
    const focusRes = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'skydive_act', args: { action: 'press', text: 'ctrl+s', expectedApp: 'notepad' }, caller: 'local-mcp' }),
    });
    assert.equal(focusRes.status, 409);
    const focusJson = await focusRes.json();
    assert.equal(focusJson.code, 'PAUSED');
    assert.equal(focusJson.details.sidecarCode, 'FOCUS_CHANGED');
    assert.equal(focusJson.details.expectedApp, 'notepad');
    assert.equal(focusJson.details.actualApp, 'browser.exe');

    // 8. Global pause blocks capture/act with 409 PAUSED, allows skydive_status and skydive_stop
    app.grants.setPaused(true);
    const pausedCap = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'skydive_capture', args: {}, caller: 'local-mcp' }),
    });
    assert.equal(pausedCap.status, 409);
    const pausedCapJson = await pausedCap.json();
    assert.equal(pausedCapJson.code, 'PAUSED');

    const statusWhilePaused = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'skydive_status', args: {}, caller: 'local-mcp' }),
    });
    assert.equal(statusWhilePaused.status, 200);

    const stopWhilePaused = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'skydive_stop', args: {}, caller: 'local-mcp' }),
    });
    assert.equal(stopWhilePaused.status, 200);

    // 9. Unknown tool -> 400
    const badTool = await fetch(localUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ tool: 'read_text', args: {} }),
    });
    assert.equal(badTool.status, 400);

    // 10. Audit log contains sanitized entries and NEVER base64 image, typed secret, or token
    const auditRaw = fs.readFileSync(path.join(stateRoot, 'actions.jsonl'), 'utf8');
    assert.equal(auditRaw.includes('SUPERSECRETIMAGEBASE64PAYLOAD'), false);
    assert.equal(auditRaw.includes('MY_SUPER_SECRET_TYPED_TEXT_12345'), false);
    assert.equal(auditRaw.includes(token), false);
    const auditEntries = auditRaw.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(auditEntries.some((e) => e.tool === 'skydive_capture' && e.ok === false && e.code === 'NOT_GRANTED' && e.machineId === 'local-mcp'));
    assert.ok(auditEntries.some((e) => e.tool === 'skydive_capture' && e.ok === true && e.machineId === 'local-mcp'));
    assert.ok(auditEntries.some((e) => e.tool === 'skydive_capture' && e.ok === false && e.code === 'PAUSED'));
  } finally {
    await app.stop();
  }
});

test('opensky-mcp.cjs handles JSON-RPC lifecycle, tools/list, image content formatting, offline errors, and restart survival', async () => {
  const stateRoot = tmpDir('sky-mcp-bridge-');

  // Verify formatToolResult extracts image from both { data, mimeType } and { dataUrl }
  const fromData = formatToolResult('skydive_capture', { ok: true, mimeType: 'image/png', data: 'QUJDRA==', width: 640 });
  assert.equal(fromData.content.length, 2);
  assert.equal(fromData.content[1].type, 'image');
  assert.equal(fromData.content[1].mimeType, 'image/png');
  assert.equal(fromData.content[1].data, 'QUJDRA==');
  const fromDataMeta = JSON.parse(fromData.content[0].text);
  assert.equal(fromDataMeta.width, 640);
  assert.equal('data' in fromDataMeta, false);
  assert.match(fromDataMeta.image, /image block/i);

  const fromDataUrl = formatToolResult('skydive_capture', { ok: true, dataUrl: 'data:image/jpeg;base64,/9j/4AAQ', frontApp: 'App' });
  assert.equal(fromDataUrl.content.length, 2);
  assert.equal(fromDataUrl.content[1].type, 'image');
  assert.equal(fromDataUrl.content[1].mimeType, 'image/jpeg');
  assert.equal(fromDataUrl.content[1].data, '/9j/4AAQ');
  const fromDataUrlMeta = JSON.parse(fromDataUrl.content[0].text);
  assert.equal('dataUrl' in fromDataUrlMeta, false);
  assert.equal(fromDataUrlMeta.frontApp, 'App');

  // Start MCP harness while Node is offline (no endpoint.json)
  const harness = createMcpHarness({ stateRoot, retryDelayMs: 30 });
  try {
    const init = await harness.request(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'nlc-opensky');

    // Notification must produce no response
    harness.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const ping = await harness.request(2, 'ping');
    assert.deepEqual(ping.result, {});

    const list = await harness.request(3, 'tools/list');
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, ['skydive_voice', 'skydive_status', 'skydive_capture', 'skydive_controls', 'skydive_draw', 'skydive_act', 'skydive_stop']);
    for (const tool of list.result.tools) {
      assert.equal('machine' in (tool.inputSchema.properties || {}), false, `${tool.name} must not require machine arg`);
    }

    // Offline call -> clean MCP isError with OFFLINE
    const offline = await harness.request(4, 'tools/call', { name: 'skydive_status', arguments: {} });
    assert.equal(offline.result.isError, true);
    const offlineBody = JSON.parse(offline.result.content[0].text);
    assert.equal(offlineBody.code, 'OFFLINE');

    // Start mock loopback server #1
    let token = 'a'.repeat(40);
    fs.writeFileSync(path.join(stateRoot, 'token'), token + '\n', 'utf8');

    const startMockServer = (expectedToken, customHandler) => new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        if (req.headers.authorization !== `Bearer ${expectedToken}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'unauthorized' }));
        }
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          customHandler(body, req, res);
        });
      });
      srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
    });

    const srv1 = await startMockServer(token, (body, _req, res) => {
      if (body.tool === 'skydive_capture') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: true,
          result: { ok: true, dataUrl: 'data:image/jpeg;base64,ZmFrZWpwZWc=', width: 1280, height: 720, frontApp: 'TestWin' },
          sidecarPid: 1234,
        }));
      }
      if (body.tool === 'skydive_act' && body.args.action === 'click') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: false,
          code: 'PAUSED',
          error: 'Confirm required',
          message: 'Confirm required',
          details: { approvalId: 'appr-123', sidecarCode: 'PAUSED' },
        }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, from: 'srv1' } }));
    });
    writeLocalEndpoint(stateRoot, { port: srv1.port });

    // Capture returns text + image blocks
    const cap = await harness.request(5, 'tools/call', { name: 'skydive_capture', arguments: { maxWidth: 1280 } });
    assert.equal(cap.result.isError, undefined);
    assert.equal(cap.result.content.length, 2);
    assert.equal(cap.result.content[1].type, 'image');
    assert.equal(cap.result.content[1].mimeType, 'image/jpeg');
    assert.equal(cap.result.content[1].data, 'ZmFrZWpwZWc=');

    // Error details preserved through MCP
    const paused = await harness.request(6, 'tools/call', { name: 'skydive_act', arguments: { action: 'click', x: 10, y: 10 } });
    assert.equal(paused.result.isError, true);
    const pausedPayload = JSON.parse(paused.result.content[0].text);
    assert.equal(pausedPayload.code, 'PAUSED');
    assert.equal(pausedPayload.details.approvalId, 'appr-123');

    // Dynamic-port restart survival: close srv1 (leaving stale port briefly), then start srv2 on a new port + new token
    const deadPort = srv1.port;
    await new Promise((r) => srv1.server.close(r));
    writeLocalEndpoint(stateRoot, { port: deadPort });

    let srv2Calls = 0;
    const token2 = 'b'.repeat(40);
    const srv2 = await startMockServer(token2, (body, _req, res) => {
      srv2Calls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, from: 'srv2', tool: body.tool } }));
    });

    // Update endpoint + token right as retry waits (simulating daemon restart)
    setTimeout(() => {
      fs.writeFileSync(path.join(stateRoot, 'token'), token2 + '\n', 'utf8');
      writeLocalEndpoint(stateRoot, { port: srv2.port });
    }, 10);

    const recovered = await harness.request(7, 'tools/call', { name: 'skydive_act', arguments: { action: 'move', x: 50, y: 50 } });
    assert.equal(recovered.result.isError, undefined);
    const recoveredBody = JSON.parse(recovered.result.content[0].text);
    assert.equal(recoveredBody.from, 'srv2');
    assert.equal(srv2Calls, 1);

    // Token rotation (HTTP 401): non-act tool re-reads token and retries once
    const token3 = 'c'.repeat(40);
    await new Promise((r) => srv2.server.close(r));
    const srv3 = await startMockServer(token3, (_body, _req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true, from: 'srv3' } }));
    });
    writeLocalEndpoint(stateRoot, { port: srv3.port });
    // Token file still has token2 on first attempt; update to token3 during retry delay
    setTimeout(() => {
      fs.writeFileSync(path.join(stateRoot, 'token'), token3 + '\n', 'utf8');
    }, 10);

    const rotated = await harness.request(8, 'tools/call', { name: 'skydive_status', arguments: {} });
    assert.equal(rotated.result.isError, undefined);
    assert.equal(JSON.parse(rotated.result.content[0].text).from, 'srv3');
    await new Promise((r) => srv3.server.close(r));

    // skydive_act MUST NEVER retry after connection accepted & reset mid-request (no double-click!)
    let actHits = 0;
    const resetSrv = await new Promise((resolve) => {
      const srv = http.createServer((req, _res) => {
        actHits += 1;
        req.on('data', () => {});
        req.on('end', () => {
          req.socket.destroy();
        });
      });
      srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
    });
    writeLocalEndpoint(stateRoot, { port: resetSrv.port });
    const resetRes = await harness.request(9, 'tools/call', { name: 'skydive_act', arguments: { action: 'click', x: 100, y: 100 } });
    assert.equal(resetRes.result.isError, true);
    assert.equal(actHits, 1, 'skydive_act must NEVER retry after bytes written / mid-request ECONNRESET');
    await new Promise((r) => resetSrv.server.close(r));
  } finally {
    await harness.close();
  }
});

test('runtime.cjs CLI wires --opensky-mcp, --register-opensky-mcp, --unregister-opensky-mcp with clean stdio exit', async () => {
  assert.equal(invocationShouldExit(['--opensky-mcp']), true);
  assert.equal(invocationShouldExit(['--register-opensky-mcp']), true);
  assert.equal(invocationShouldExit(['--unregister-opensky-mcp']), true);

  const stateRoot = tmpDir('sky-cli-mcp-');
  const runtimePath = path.join(__dirname, '..', '..', 'lib', 'nlc-node', 'runtime.cjs');
  const child = spawn(process.execPath, [runtimePath, '--opensky-mcp', '--state-dir', stateRoot], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
  child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  child.stdin.end();

  const exitCode = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(exitCode, 0, `expected exit 0, stderr=${stderr}`);
  const lines = stdout.trim().split('\n');
  assert.equal(lines.length, 2, 'stdout must contain ONLY exact JSON-RPC responses (no banner/noise)');
  const r1 = JSON.parse(lines[0]);
  const r2 = JSON.parse(lines[1]);
  assert.equal(r1.result.serverInfo.name, 'nlc-opensky');
  assert.equal(r2.result.tools.length, 7);
});
