'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createNodeApp } = require('../../lib/nlc-node/app.cjs');
const { createWindow } = require('../../lib/nlc-node/window.cjs');
const { resolveSkydiveBinary } = require('../../lib/nlc-node/skydive-install.cjs');
const { normalizeVoice } = require('../../lib/nlc-node/opensky-voice.cjs');

const ROOT = path.resolve(__dirname, '../..');
const noopProtector = {
  protect: async (buf) => buf,
  unprotect: async (buf) => buf,
};

test('NLC Node relays POST /v1/voice/transcribe to paired NLC server /api/node/voice/transcribe and serves SSE /v1/window/events', async (t) => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-voice-relay-'));
  let app = null;
  let fakeNlc = null;
  t.after(async () => {
    if (app) await app.stop().catch(() => {});
    if (fakeNlc) await new Promise((resolve) => fakeNlc.close(resolve));
    fs.rmSync(stateRoot, { recursive: true, force: true });
  });

  const serverCalls = [];
  fakeNlc = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      serverCalls.push({ url: req.url, auth: req.headers.authorization, body });
      if (req.url === '/api/node/pair/exchange') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ machineId: 'm-voice-1', token: 'machine-secret-tok', expiresAt: new Date(Date.now() + 86400_000).toISOString() }));
        return;
      }
      if (req.url === '/api/node/voice/transcribe') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, text: 'Hey OpenSky open calendar', engine: 'moonshine', language: 'en' }));
        return;
      }
      if (req.url === '/api/node/opensky/drive') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          provider: 'openai',
          model: 'gpt-6-luna',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Calendar opened.' } }],
        }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    });
  });
  await new Promise((resolve) => fakeNlc.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${fakeNlc.address().port}`;

  const homeDir = path.join(stateRoot, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  app = createNodeApp({
    stateRoot,
    homeDir,
    env: {},
    origin,
    platform: 'win32',
    protector: noopProtector,
    installRaeaImpl: async () => {},
    installSkydiveImpl: async () => {},
    registerOpenskyMcpImpl: async () => {},
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    WebSocketImpl: class FakeWs {
      close() {}
      send() {}
    },
  });
  await app.start();

  // Pair so connection holds a real machine bearer token
  await app.connection.pair('ABCD1234');
  const ep = app.localEndpoint();
  const tok = app.controller.localToken();
  assert.ok(ep && ep.port > 0);
  assert.ok(tok && tok.length >= 32);

  // 1. Relay voice clip (default omitted purpose -> omitted on server payload so server fails closed to local STT)
  const res = await fetch(`http://${ep.host}:${ep.port}/v1/voice/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ audioBase64: Buffer.from('RIFFclip').toString('base64'), mimeType: 'audio/wav', language: 'en' }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.deepEqual(json, { ok: true, text: 'Hey OpenSky open calendar', engine: 'moonshine', language: 'en' });
  const transcribeCall = serverCalls.find((c) => c.url === '/api/node/voice/transcribe');
  assert.ok(transcribeCall, 'expected relay call to NLC server /api/node/voice/transcribe');
  assert.equal(transcribeCall.auth, 'Bearer machine-secret-tok');
  assert.equal(Object.prototype.hasOwnProperty.call(transcribeCall.body, 'purpose'), false);

  // 1b. Relay voice clip with explicit purpose="command" -> forwarded verbatim
  const cmdRes = await fetch(`http://${ep.host}:${ep.port}/v1/voice/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ audioBase64: Buffer.from('RIFFcmd').toString('base64'), mimeType: 'audio/wav', language: 'en', purpose: 'command' }),
  });
  assert.equal(cmdRes.status, 200);
  const cmdCall = serverCalls.filter((c) => c.url === '/api/node/voice/transcribe').at(-1);
  assert.equal(cmdCall.body.purpose, 'command');

  // 1c. Relay voice clip with explicit purpose="wake" -> forwarded verbatim (normalized lowercase)
  const wakeRes = await fetch(`http://${ep.host}:${ep.port}/v1/voice/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ audioBase64: Buffer.from('RIFFwake').toString('base64'), mimeType: 'audio/wav', purpose: ' WAKE ' }),
  });
  assert.equal(wakeRes.status, 200);
  const wakeCall = serverCalls.filter((c) => c.url === '/api/node/voice/transcribe').at(-1);
  assert.equal(wakeCall.body.purpose, 'wake');

  // 1d. Relay voice clip with unknown/malformed purpose -> dropped so server fails closed to local STT
  for (const badPurpose of ['arbitrary', 123, { purpose: 'command' }, '']) {
    const invRes = await fetch(`http://${ep.host}:${ep.port}/v1/voice/transcribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
      body: JSON.stringify({ audioBase64: Buffer.from('RIFFbad').toString('base64'), mimeType: 'audio/wav', purpose: badPurpose }),
    });
    assert.equal(invRes.status, 200);
    const invCall = serverCalls.filter((c) => c.url === '/api/node/voice/transcribe').at(-1);
    assert.equal(Object.prototype.hasOwnProperty.call(invCall.body, 'purpose'), false);
  }

  // 2. Reject missing audio with 400
  const bad = await fetch(`http://${ep.host}:${ep.port}/v1/voice/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: JSON.stringify({}),
  });
  assert.equal(bad.status, 400);

  // 2b. Relay Choice 2 (My NLC subscription) drive call to /api/node/opensky/drive
  const driveRes = await fetch(`http://${ep.host}:${ep.port}/v1/voice/drive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Open calendar' }] }),
  });
  assert.equal(driveRes.status, 200);
  const driveJson = await driveRes.json();
  assert.equal(driveJson.ok, true);
  assert.equal(driveJson.model, 'gpt-6-luna');
  assert.equal(driveJson.choices[0].message.content, 'Calendar opened.');
  const driveCall = serverCalls.find((c) => c.url === '/api/node/opensky/drive');
  assert.ok(driveCall, 'expected relay call to NLC server /api/node/opensky/drive');
  assert.equal(driveCall.auth, 'Bearer machine-secret-tok');

  // 3. Verify SSE /v1/window/events pushes event: ready and event: update
  const ac = new AbortController();
  const sseRes = await fetch(`http://${ep.host}:${ep.port}/v1/window/events`, {
    headers: { authorization: `Bearer ${tok}`, accept: 'text/event-stream' },
    signal: ac.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  assert.match(decoder.decode(first.value), /event: ready/);
  // Trigger a state change via grants pause toggle
  app.grants.setPaused(true);
  const second = await reader.read();
  assert.match(decoder.decode(second.value), /event: update/);
  ac.abort();
});

test('window offers OpenSky voice on both Windows and macOS', async () => {
  for (const platform of ['win32', 'darwin']) {
    const win = createWindow({
      platform,
      grants: { list: () => [], isPaused: () => false, setPaused() {}, remove() {} },
      actionLog: { tools: { log_recent: async () => ({ entries: [] }) } },
      connectionState: { getState: () => 'connected' },
      machineName: 'Test-PC',
      skydiveState: {
        hasAccess: () => true,
        getStatus: async () => ({ enabled: true, running: true, installed: true }),
        voice: async () => ({ offered: true, voices: [{ id: 'default', name: 'System Default', default: true }], settings: normalizeVoice({}) }),
      },
    });
    const out = await win.windowApi('GET', '/v1/window/state', {});
    assert.equal(out.json.skydive.voice.offered, true, `expected voice.offered=true on ${platform}`);
  }
});

test('resolveSkydiveBinary prefers OpenSky.exe / OpenSky.app and falls back to legacy Skydive binaries', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-bin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cur = path.join(dir, 'skydive', 'current');
  fs.mkdirSync(path.join(cur, 'OpenSky.app', 'Contents', 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(cur, 'Skydive.app', 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(cur, 'Skydive.exe'), 'old');
  assert.equal(path.basename(resolveSkydiveBinary({ stateRoot: dir, platform: 'win32' })), 'Skydive.exe');
  fs.writeFileSync(path.join(cur, 'OpenSky.exe'), 'new');
  assert.equal(path.basename(resolveSkydiveBinary({ stateRoot: dir, platform: 'win32' })), 'OpenSky.exe');
  fs.writeFileSync(path.join(cur, 'Skydive.app', 'Contents', 'MacOS', 'Skydive'), 'old');
  assert.equal(path.basename(resolveSkydiveBinary({ stateRoot: dir, platform: 'darwin' })), 'Skydive');
  fs.writeFileSync(path.join(cur, 'OpenSky.app', 'Contents', 'MacOS', 'OpenSky'), 'new');
  assert.equal(path.basename(resolveSkydiveBinary({ stateRoot: dir, platform: 'darwin' })), 'OpenSky');
});

test('zero setInterval polling remains in NLC Node UI and try runner; version pin is 0.2.9; NSIS stops cleanly and cleans temp WAVs', () => {
  for (const rel of [
    'lib/nlc-node/ui/app.js',
    'lib/nlc-node/ui/wizard.js',
    'scripts/nlc-node/opensky-try/try.cjs',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/\bsetInterval\s*\(/.test(src), false, `${rel} must not contain setInterval polling`);
  }
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'installer/nlc-node/skydive-version.json'), 'utf8'));
  assert.equal(pin.version, '0.2.9');
  assert.equal(pin.tag, 'v0.2.9');
  assert.equal(pin.assets['win32-x64'], 'skydive-0.2.9-win32-x64.zip');
  assert.equal(pin.assets['darwin-arm64'], 'skydive-0.2.9-darwin-arm64.zip');
  assert.equal(pin.assets['darwin-x64'], 'skydive-0.2.9-darwin-x64.zip');
  const nsi = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/windows/nlc-node.nsi'), 'utf8');
  assert.match(nsi, /--stop/);
  assert.doesNotMatch(nsi, /taskkill \/F \/IM "(?:OpenSky|Skydive)\.exe"/);
  assert.match(nsi, /Delete "\$TEMP\\opensky-voice-\*\.wav"/);
  assert.match(nsi, /remove_state:/);
});
