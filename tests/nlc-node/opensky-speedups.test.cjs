'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');

const { createNodeApp } = require('../../lib/nlc-node/app.cjs');
const { writeLocalEndpoint } = require('../../lib/nlc-node/local-endpoint.cjs');
const { skydiveDescriptor } = require('../../lib/nlc-node/modules/skydive.cjs');
const { writeSkydiveConfig } = require('../../lib/nlc-node/skydive-config.cjs');
const {
  OPENSKY_TOOLS,
  formatToolResult,
  runOpenskyMcp,
} = require('../../lib/nlc-node/opensky-mcp.cjs');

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
      process.stdout.write('NLC_SKYDIVE_READY ' + JSON.stringify({ port: server.address().port, version: '0.2.3', pid: process.pid }) + '\\n');
    });
  `);
  return file;
}

function createMcpHarness(options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  let buf = '';
  const pending = new Map();

  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const done = runOpenskyMcp({ ...options, input, output, stderr });
  function request(id, method, params) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for id=${id}`));
      }, 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) + '\n');
    });
  }
  async function close() {
    input.end();
    await done;
  }
  return { request, close };
}

test('OPENSKY_TOOLS schema exposes window/crop on skydive_capture and coordSpace/captureBounds/includeScreenshot/captureOptions on skydive_act', () => {
  const cap = OPENSKY_TOOLS.find((t) => t.name === 'skydive_capture');
  assert.ok(cap.inputSchema.properties.window);
  assert.ok(cap.inputSchema.properties.crop);
  assert.equal(cap.inputSchema.properties.crop.type, 'object');

  const act = OPENSKY_TOOLS.find((t) => t.name === 'skydive_act');
  assert.ok(act.inputSchema.properties.coordSpace);
  assert.deepEqual(act.inputSchema.properties.coordSpace.enum, ['display', 'capture']);
  assert.ok(act.inputSchema.properties.captureBounds);
  assert.ok(act.inputSchema.properties.includeScreenshot);
  assert.ok(act.inputSchema.properties.captureOptions);
  assert.ok(act.inputSchema.properties.captureOptions.properties.window);
  assert.ok(act.inputSchema.properties.captureOptions.properties.crop);
  assert.ok(act.inputSchema.properties.captureOptions.properties.maxWidth);
  assert.ok(act.inputSchema.properties.captureOptions.properties.quality);
  assert.ok(act.inputSchema.properties.captureOptions.properties.includeControls);
});

test('skydive module validates and forwards window/crop on skydive_capture and coordSpace/includeScreenshot/captureOptions on skydive_act while keeping all safety gates intact', async () => {
  const stateRoot = tmpDir('sky-spd-mod-');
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

  // Valid window & crop capture
  await inst.tools.skydive_capture({ window: 'active', maxWidth: 1280, quality: 84 });
  await inst.tools.skydive_capture({ crop: { x: 100, y: 200, width: 800, height: 600 }, display: 0 });
  assert.equal(seen[0].ep, '/v1/capture');
  assert.equal(seen[0].payload.window, 'active');
  assert.equal(seen[0].payload.quality, 84);
  assert.equal('display' in seen[0].payload, false, 'omitted display with window lets sidecar auto-pick display');
  assert.deepEqual(seen[1].payload.crop, { x: 100, y: 200, width: 800, height: 600 });

  // Invalid crop rejected with BAD_ARGUMENT
  await assert.rejects(
    () => inst.tools.skydive_capture({ crop: { x: 0, y: 0, width: -10, height: 100 } }),
    (err) => err.code === 'BAD_ARGUMENT',
  );

  // Valid act with coordSpace + captureBounds + includeScreenshot + captureOptions
  await inst.tools.skydive_act({
    action: 'click',
    x: 500,
    y: 400,
    coordSpace: 'capture',
    captureBounds: { x: 1200, y: 100, width: 1000, height: 800 },
    includeScreenshot: true,
    captureOptions: { window: 'Chrome', maxWidth: 5000, quality: 99, includeControls: true, settleDelayMs: 120 },
  });
  const actPayload = seen[2].payload;
  assert.equal(seen[2].ep, '/v1/act');
  assert.equal(actPayload.coordSpace, 'capture');
  assert.deepEqual(actPayload.captureBounds, { x: 1200, y: 100, width: 1000, height: 800 });
  assert.equal(actPayload.includeScreenshot, true);
  assert.deepEqual(actPayload.captureOptions, {
    window: 'Chrome',
    maxWidth: 3840,
    quality: 95,
    includeControls: true,
    settleDelayMs: 120,
  });

  // Invalid coordSpace rejected with BAD_ARGUMENT
  await assert.rejects(
    () => inst.tools.skydive_act({ action: 'click', x: 100, y: 100, coordSpace: 'bogus' }),
    (err) => err.code === 'BAD_ARGUMENT',
  );

  // Safety gate: risky action with includeScreenshot: true & spoofed approved: true STILL pauses before calling sidecar!
  const beforeCount = seen.length;
  await assert.rejects(
    () => inst.tools.skydive_act({
      action: 'click',
      x: 500,
      y: 500,
      label: 'Pay $99',
      sensitive: true,
      approved: true,
      confirmed: true,
      includeScreenshot: true,
      captureOptions: { window: 'active' },
    }),
    (err) => err.code === 'PAUSED' && Boolean(err.details?.approvalId),
  );
  assert.equal(seen.length, beforeCount, 'risky action must never reach sidecar');

  await inst.stop();
});

test('opensky-mcp formatToolResult + stdio tools/call returns image block for skydive_act includeScreenshot and never leaks base64 into actions.jsonl', async () => {
  // 1. Unit test formatToolResult for nested screenshot on skydive_act
  const formatted = formatToolResult('skydive_act', {
    ok: true,
    stepsExecuted: 1,
    changed: true,
    frontApp: 'chrome.exe',
    frontWindow: 'Inbox - Chrome',
    captureBounds: { x: 1800, y: 120, width: 1100, height: 900 },
    screenshot: {
      dataUrl: 'data:image/jpeg;base64,ACTPOSTSCREENSHOTBASE64',
      mimeType: 'image/jpeg',
      width: 1100,
      height: 900,
      imageWidth: 1100,
      imageHeight: 900,
      scaleX: 1,
      scaleY: 1,
      captureBounds: { x: 1800, y: 120, width: 1100, height: 900 },
      cropped: true,
    },
  });
  assert.equal(formatted.content.length, 2);
  assert.equal(formatted.content[1].type, 'image');
  assert.equal(formatted.content[1].mimeType, 'image/jpeg');
  assert.equal(formatted.content[1].data, 'ACTPOSTSCREENSHOTBASE64');
  const meta = JSON.parse(formatted.content[0].text);
  assert.equal(meta.stepsExecuted, 1);
  assert.deepEqual(meta.captureBounds, { x: 1800, y: 120, width: 1100, height: 900 });
  assert.equal('dataUrl' in meta.screenshot, false);
  assert.equal(meta.screenshot.imageWidth, 1100);
  assert.match(meta.screenshot.image, /image block/i);

  // 2. End-to-end local-call + MCP stdio + audit log non-leakage check
  const stateRoot = tmpDir('sky-spd-e2e-');
  writeSkydiveConfig(stateRoot, { enabled: true });
  const nodeDir = tmpDir('sky-spd-node-');
  const homeDir = tmpDir('sky-spd-home-');

  const script = writeFakeSidecar(stateRoot, 'spd-sidecar.cjs', `(url, body, res) => {
    if (url === '/v1/act') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        stepsExecuted: 1,
        changed: true,
        frontApp: 'chrome.exe',
        frontWindow: 'Dashboard',
        captureBounds: { x: 1000, y: 100, width: 1200, height: 800 },
        screenshot: body.includeScreenshot ? {
          dataUrl: 'data:image/jpeg;base64,SECRETPOSTACTBASE64PAYLOAD',
          mimeType: 'image/jpeg',
          width: 1200,
          height: 800,
          imageWidth: 1200,
          imageHeight: 800,
          scaleX: 1,
          scaleY: 1,
          captureBounds: { x: 1000, y: 100, width: 1200, height: 800 },
          cropped: true,
        } : undefined,
      }));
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
  const harness = createMcpHarness({ stateRoot, retryDelayMs: 30 });
  try {
    fs.writeFileSync(
      path.join(stateRoot, 'opensky-entitlement.json'),
      JSON.stringify({ entitled: true, expiresAt: '2099-01-01T00:00:00Z' }),
      'utf8',
    );
    const ep = app.localEndpoint();
    writeLocalEndpoint(stateRoot, { port: ep.port });

    const res = await harness.request(1, 'tools/call', {
      name: 'skydive_act',
      arguments: {
        action: 'click',
        x: 500,
        y: 500,
        includeScreenshot: true,
        captureOptions: { window: 'active', maxWidth: 1280 },
      },
    });
    assert.equal(res.result.isError, undefined);
    assert.equal(res.result.content.length, 2);
    assert.equal(res.result.content[1].type, 'image');
    assert.equal(res.result.content[1].data, 'SECRETPOSTACTBASE64PAYLOAD');
    const outMeta = JSON.parse(res.result.content[0].text);
    assert.deepEqual(outMeta.captureBounds, { x: 1000, y: 100, width: 1200, height: 800 });

    const auditRaw = fs.readFileSync(path.join(stateRoot, 'actions.jsonl'), 'utf8');
    assert.equal(auditRaw.includes('SECRETPOSTACTBASE64PAYLOAD'), false);
  } finally {
    await harness.close();
    await app.stop();
  }
});
