'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');

const { createNodeApp } = require('../../lib/nlc-node/app.cjs');
const { writeLocalEndpoint } = require('../../lib/nlc-node/local-endpoint.cjs');
const { skydiveDescriptor, ALLOWED_ACTIONS } = require('../../lib/nlc-node/modules/skydive.cjs');
const { writeSkydiveConfig } = require('../../lib/nlc-node/skydive-config.cjs');
const { OPENSKY_TOOLS, runOpenskyMcp } = require('../../lib/nlc-node/opensky-mcp.cjs');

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

test('option-a: OPENSKY_TOOLS schema exposes background UIA controls & act options (window, background, mode, controlRef, fallbackToInput, invoke/toggle/select/set_value)', () => {
  const controls = OPENSKY_TOOLS.find((t) => t.name === 'skydive_controls');
  assert.ok(controls.inputSchema.properties.window);

  const act = OPENSKY_TOOLS.find((t) => t.name === 'skydive_act');
  for (const verb of ['invoke', 'toggle', 'select', 'set_value']) {
    assert.ok(act.inputSchema.properties.action.enum.includes(verb), `action enum should include ${verb}`);
    assert.ok(act.inputSchema.properties.steps.items.properties.action.enum.includes(verb));
    assert.equal(ALLOWED_ACTIONS.has(verb), true);
  }
  assert.ok(act.inputSchema.properties.background);
  assert.ok(act.inputSchema.properties.mode);
  assert.deepEqual(act.inputSchema.properties.mode.enum, ['auto', 'uia', 'input']);
  assert.ok(act.inputSchema.properties.controlRef);
  assert.ok(act.inputSchema.properties.window);
  assert.ok(act.inputSchema.properties.fallbackToInput);
  assert.ok(act.inputSchema.properties.steps.items.properties.controlRef);
});

test('option-a: skydive module validates and forwards background UIA args while keeping all PAUSED/safety guards 100% intact', async () => {
  const stateRoot = tmpDir('sky-uia-mod-');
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

  await inst.tools.skydive_controls({ window: 'Notepad', maxControls: 48 });
  assert.equal(seen[0].ep, '/v1/controls');
  assert.equal(seen[0].payload.window, 'Notepad');

  await inst.tools.skydive_act({
    action: 'set_value',
    controlRef: 'ctl_2',
    text: 'hello background',
    window: 'Notepad',
    background: true,
    mode: 'uia',
    fallbackToInput: false,
    includeScreenshot: true,
    captureOptions: { window: 'Notepad', maxWidth: 1000 },
  });
  assert.equal(seen[1].ep, '/v1/act');
  assert.equal(seen[1].payload.action, 'set_value');
  assert.equal(seen[1].payload.controlRef, 'ctl_2');
  assert.equal(seen[1].payload.window, 'Notepad');
  assert.equal(seen[1].payload.background, true);
  assert.equal(seen[1].payload.mode, 'uia');
  assert.equal(seen[1].payload.fallbackToInput, false);
  assert.equal(seen[1].payload.includeScreenshot, true);

  // Invalid mode rejected with BAD_ARGUMENT
  await assert.rejects(
    () => inst.tools.skydive_act({ action: 'invoke', controlRef: 'ctl_1', mode: 'magic' }),
    (err) => err.code === 'BAD_ARGUMENT',
  );

  // Risky background UIA invoke with spoofed approved:true MUST still trigger PAUSED before sidecar!
  const before = seen.length;
  await assert.rejects(
    () => inst.tools.skydive_act({
      action: 'invoke',
      controlRef: 'ctl_9',
      background: true,
      effect: 'delete',
      approved: true,
      confirmed: true,
    }),
    (err) => err.code === 'PAUSED' && Boolean(err.details?.approvalId),
  );
  assert.equal(seen.length, before);

  await inst.stop();
});

test('option-a: MCP tools/call returns background UIA result + post-action screenshot image block without leaking secrets to audit log', async () => {
  const stateRoot = tmpDir('sky-uia-e2e-');
  writeSkydiveConfig(stateRoot, { enabled: true });
  const nodeDir = tmpDir('sky-uia-node-');
  const homeDir = tmpDir('sky-uia-home-');

  const script = writeFakeSidecar(stateRoot, 'uia-sidecar.cjs', `(url, body, res) => {
    if (url === '/v1/act') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        stepsExecuted: 1,
        changed: true,
        executionMode: 'uia',
        background: true,
        cursorMoved: false,
        focusStolen: false,
        uiaResults: [{ stepIndex: 0, ref: body.controlRef, pattern: 'ValuePattern', controlName: 'Editor', role: 'textbox' }],
        captureBounds: { x: 1000, y: 100, width: 900, height: 700 },
        screenshot: body.includeScreenshot ? {
          dataUrl: 'data:image/jpeg;base64,UIABACKGROUNDSECRETIMAGE',
          mimeType: 'image/jpeg',
          width: 900,
          height: 700,
          imageWidth: 900,
          imageHeight: 700,
          scaleX: 1,
          scaleY: 1,
          captureBounds: { x: 1000, y: 100, width: 900, height: 700 },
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
        action: 'set_value',
        controlRef: 'ctl_2',
        text: 'SECRET_UIA_TYPED_VALUE_999',
        background: true,
        includeScreenshot: true,
        captureOptions: { window: 'Notepad' },
      },
    });
    assert.equal(res.result.isError, undefined);
    assert.equal(res.result.content.length, 2);
    assert.equal(res.result.content[1].type, 'image');
    assert.equal(res.result.content[1].data, 'UIABACKGROUNDSECRETIMAGE');
    const out = JSON.parse(res.result.content[0].text);
    assert.equal(out.executionMode, 'uia');
    assert.equal(out.cursorMoved, false);
    assert.equal(out.focusStolen, false);
    assert.equal(out.uiaResults[0].pattern, 'ValuePattern');

    const auditRaw = fs.readFileSync(path.join(stateRoot, 'actions.jsonl'), 'utf8');
    assert.equal(auditRaw.includes('UIABACKGROUNDSECRETIMAGE'), false);
    assert.equal(auditRaw.includes('SECRET_UIA_TYPED_VALUE_999'), false);
  } finally {
    await harness.close();
    await app.stop();
  }
});
