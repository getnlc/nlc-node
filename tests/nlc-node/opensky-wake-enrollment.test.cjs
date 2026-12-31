'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createNodeApp } = require('../../lib/nlc-node/app.cjs');
const { createWindow } = require('../../lib/nlc-node/window.cjs');
const { skydiveDescriptor } = require('../../lib/nlc-node/modules/skydive.cjs');
const { writeSkydiveConfig } = require('../../lib/nlc-node/skydive-config.cjs');
const { normalizeVoice } = require('../../lib/nlc-node/opensky-voice.cjs');
const wizard = require('../../lib/nlc-node/ui/wizard.js');

const noopProtector = {
  protect: async (buf) => buf,
  unprotect: async (buf) => buf,
};

function until(check, label, ms = 3000) {
  const end = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const step = () => {
      if (check()) return resolve();
      if (Date.now() > end) return reject(new Error(`timed out waiting for ${label}`));
      setTimeout(step, 15);
    };
    step();
  });
}

function makeFakeSidecar(t, { answer = {}, voice = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-wake-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'skydive', 'current');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'OpenSky.exe'), 'stub');
  writeSkydiveConfig(dir, voice ? { enabled: true, voice } : { enabled: true });

  const seen = [];
  const sseClients = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/voice/events') {
      seen.push({ method: req.method, url: req.url, body: null });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const body = text ? JSON.parse(text) : null;
      seen.push({ method: req.method, url: req.url, body });
      const handler = answer[req.url];
      if (typeof handler === 'function') {
        const [status, json] = handler(body, req);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
        return;
      }
      if (req.url === '/v1/voice' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, microphone: 'ready', speech: 'ready', state: 'away', choices: [] }));
        return;
      }
      if (req.url === '/v1/voice/voices') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, voices: [{ id: 'default', name: 'Standard', default: true }] }));
        return;
      }
      if (req.url === '/v1/voice/microphones') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, microphones: [{ id: 'usb-1', name: 'USB Mic' }] }));
        return;
      }
      if (req.url === '/v1/voice/wake' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ callSign: 'Hey OpenSky', enrolled: false, sampleCount: 0, requiredSamples: 3, recording: false, profile: null, lastMatch: null }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  let readyPort = 0;
  const listening = new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      readyPort = server.address().port;
      resolve();
    });
  });
  t.after(() => new Promise((resolve) => {
    for (const c of sseClients) { try { c.end(); } catch {} }
    server.close(resolve);
  }));

  const spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 51515;
    child.exitCode = null;
    child.killed = false;
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
    child.kill = () => {
      child.killed = true;
      child.exitCode = 0;
      process.nextTick(() => child.emit('exit', 0, null));
    };
    listening.then(() => {
      process.nextTick(() => {
        if (!child.killed) child.stdout.emit('data', `NLC_SKYDIVE_READY ${JSON.stringify({ port: readyPort })}\n`);
      });
    });
    return child;
  };

  function emitVoiceEvent(evt) {
    const payload = `data: ${JSON.stringify(evt)}\n\n`;
    for (const c of sseClients) {
      try { c.write(payload); } catch {}
    }
  }

  return {
    dir,
    seen,
    sseClients,
    emitVoiceEvent,
    spawnImpl,
    listening,
    posts: (url) => seen.filter((s) => s.method === 'POST' && s.url === url).map((s) => s.body),
  };
}

test('opensky-wake-profile atomically persists, matches normalized call signs, validates sample count, and clears safely', (t) => {
  const wakeStore = require('../../lib/nlc-node/opensky-wake-profile.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-wake-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(wakeStore.normalizeCallSign('  Hey   OpenSky  '), 'hey opensky');
  assert.equal(wakeStore.wakeProfilePath(dir), path.join(dir, 'opensky-wake-profile.json'));

  const missing = wakeStore.readWakeProfile(dir, 'Hey OpenSky');
  assert.equal(missing.enrolled, false);
  assert.equal(missing.sampleCount, 0);
  assert.equal(missing.requiredSamples, 3);
  assert.equal(missing.profile, null);

  const sampleProfile = { format: 'mfcc-dtw-v1', callSign: 'Hey OpenSky', templates: [[0.1, 0.2], [0.3, 0.4], [0.5, 0.6]] };
  wakeStore.writeWakeProfile(dir, {
    callSign: 'Hey OpenSky',
    sampleCount: 3,
    trainedAt: '2026-12-27T00:00:00.000Z',
    profile: sampleProfile,
  });

  assert.equal(fs.existsSync(wakeStore.wakeProfilePath(dir)), true);

  // Case/whitespace-insensitive call sign match
  const matched = wakeStore.readWakeProfile(dir, '  hey   opensky ');
  assert.equal(matched.enrolled, true);
  assert.equal(matched.matchesCallSign, true);
  assert.equal(matched.sampleCount, 3);
  assert.equal(matched.requiredSamples, 3);
  assert.equal(matched.trainedAt, '2026-12-27T00:00:00.000Z');
  assert.deepEqual(matched.profile, sampleProfile);

  // Different call sign -> enrolled: false, matchesCallSign: false
  const mismatch = wakeStore.readWakeProfile(dir, 'Jarvis');
  assert.equal(mismatch.enrolled, false);
  assert.equal(mismatch.matchesCallSign, false);

  // Fewer than 3 samples -> enrolled: false
  wakeStore.writeWakeProfile(dir, {
    callSign: 'Hey OpenSky',
    sampleCount: 2,
    trainedAt: '2026-12-27T00:00:00.000Z',
    profile: sampleProfile,
  });
  const partial = wakeStore.readWakeProfile(dir, 'Hey OpenSky');
  assert.equal(partial.enrolled, false);
  assert.equal(partial.sampleCount, 2);
  assert.equal(partial.matchesCallSign, true);

  // Clear removes file and is idempotent
  wakeStore.clearWakeProfile(dir);
  assert.equal(fs.existsSync(wakeStore.wakeProfilePath(dir)), false);
  assert.doesNotThrow(() => wakeStore.clearWakeProfile(dir));

  // Corrupted JSON degrades cleanly
  fs.writeFileSync(wakeStore.wakeProfilePath(dir), '{not-valid-json', 'utf8');
  assert.equal(wakeStore.readWakeProfile(dir, 'Hey OpenSky').enrolled, false);
});

test('skydive wakeRecord / micTest call ensureReady + voiceLink.listen even when voice.setUp is false, route level events to onAudioEvent without onVoiceChange, persist on 3rd sample, and clear on call-sign change', async (t) => {
  const wakeStore = require('../../lib/nlc-node/opensky-wake-profile.cjs');
  let sampleSeq = 0;
  const fakeProfile = { format: 'mfcc-dtw-v1', callSign: 'Hey OpenSky', templates: [[1], [2], [3]] };
  const sidecar = makeFakeSidecar(t, {
    voice: { setUp: false, on: false, callSign: 'Hey OpenSky', microphone: 'usb-1' },
    answer: {
      '/v1/voice/wake/record': (body) => {
        sampleSeq += 1;
        return [200, {
          ok: true,
          callSign: body.callSign,
          sampleIndex: sampleSeq,
          sampleCount: sampleSeq,
          requiredSamples: 3,
          completed: sampleSeq >= 3,
          durationMs: 640,
          profile: sampleSeq >= 3 ? fakeProfile : null,
        }];
      },
      '/v1/voice/wake/cancel': () => [200, { ok: true }],
      '/v1/voice/wake/reset': () => [200, { ok: true, enrolled: false }],
      '/v1/voice/wake/import': () => [200, { ok: true }],
      '/v1/voice/mic-test': (body) => [200, { ok: true, active: Boolean(body && body.active) }],
    },
  });
  await sidecar.listening;

  const audioEvents = [];
  let voiceChanges = 0;
  const desc = skydiveDescriptor({
    stateRoot: sidecar.dir,
    platform: 'win32',
    spawnImpl: sidecar.spawnImpl,
    onAudioEvent: (e) => audioEvents.push(e),
    onVoiceChange: () => { voiceChanges += 1; },
  });
  const inst = desc.create({});
  t.after(() => inst.stop().catch(() => {}));

  // Local-only helpers must NEVER be exposed as agent tools
  for (const forbidden of ['wakeStatus', 'wakeRecord', 'wakeCancel', 'wakeReset', 'micTest']) {
    assert.equal(forbidden in inst.tools, false, `${forbidden} must not be exposed in inst.tools`);
    assert.equal(typeof inst[forbidden], 'function', `${forbidden} must exist on controller`);
  }

  // First-run: voice.setUp === false, sidecar not even started yet.
  const r1 = await inst.wakeRecord({ timeoutMs: 8000 });
  assert.equal(r1.ok, true);
  assert.equal(r1.sampleCount, 1);
  assert.equal(r1.completed, false);
  await until(() => sidecar.sseClients.size === 1, 'SSE stream connected during first-run wakeRecord');

  // Emit 16 Hz level event -> goes to onAudioEvent, NEVER triggers onVoiceChange
  const changesBeforeLevel = voiceChanges;
  sidecar.emitVoiceEvent({ type: 'level', level: 0.72, rms: 0.68, bars: [0.1, 0.4, 0.8, 0.9], speaking: true });
  await until(() => audioEvents.length >= 1, 'audio level event received');
  assert.equal(voiceChanges, changesBeforeLevel, 'level events must not trigger onVoiceChange');
  assert.equal(audioEvents[0].type, 'level');
  assert.equal(audioEvents[0].speaking, true);
  assert.equal(audioEvents[0].level, 0.72);
  assert.deepEqual(audioEvents[0].bars, [0.1, 0.4, 0.8, 0.9]);

  // Complete samples 2 and 3 -> persists opensky-wake-profile.json and notifies onVoiceChange once
  const r2 = await inst.wakeRecord();
  assert.equal(r2.sampleCount, 2);
  assert.equal(wakeStore.readWakeProfile(sidecar.dir, 'Hey OpenSky').enrolled, false);

  const changesBeforeComplete = voiceChanges;
  const r3 = await inst.wakeRecord();
  assert.equal(r3.ok, true);
  assert.equal(r3.completed, true);
  assert.equal(r3.sampleCount, 3);
  assert.equal(voiceChanges, changesBeforeComplete + 1, 'completion must trigger onVoiceChange once');

  const persisted = wakeStore.readWakeProfile(sidecar.dir, 'Hey OpenSky');
  assert.equal(persisted.enrolled, true);
  assert.deepEqual(persisted.profile, fakeProfile);

  // voiceSnapshot surfaces lightweight wakeProfile without raw templates
  const snap = await inst.voiceSnapshot();
  assert.equal(snap.wakeProfile.enrolled, true);
  assert.equal(snap.wakeProfile.sampleCount, 3);
  assert.equal(snap.wakeProfile.requiredSamples, 3);
  assert.equal(snap.wakeProfile.matchesCallSign, true);
  assert.equal('profile' in snap.wakeProfile, false);
  assert.equal('templates' in snap.wakeProfile, false);

  // Mic test start/stop + settingsClosed cleanup
  const mtOn = await inst.micTest({ active: true });
  assert.deepEqual(mtOn, { ok: true, active: true });
  assert.equal((await inst.voiceSnapshot()).wakeProfile.micTesting, true);
  inst.settingsClosed();
  await until(() => sidecar.posts('/v1/voice/mic-test').some((b) => b.active === false), 'settingsClosed stops micTest');
  assert.equal((await inst.voiceSnapshot()).wakeProfile.micTesting, false);

  // Restart with voice.setUp === false still imports enrolled disk profile on NLC_SKYDIVE_READY
  await inst.stopSidecar();
  await inst.startSidecar();
  await until(() => sidecar.posts('/v1/voice/wake/import').length >= 1, 'wake/import on ready when enrolled before setUp');
  assert.deepEqual(sidecar.posts('/v1/voice/wake/import').at(-1).profile, fakeProfile);

  // Changing call sign clears disk profile and resets sidecar
  const ch = await inst.changeVoice({ callSign: 'Jarvis' });
  assert.equal(ch.ok, true);
  assert.equal(fs.existsSync(wakeStore.wakeProfilePath(sidecar.dir)), false, 'call sign change must clear disk wake profile');
  await until(() => sidecar.posts('/v1/voice/wake/reset').length >= 1, 'wake/reset sent on call sign change');
  assert.equal(sidecar.posts('/v1/voice').at(-1).wakeProfile, null);

  // Explicit wakeCancel and wakeReset
  assert.deepEqual(await inst.wakeCancel(), { ok: true });
  assert.ok(sidecar.posts('/v1/voice/wake/cancel').length >= 1);
  assert.deepEqual(await inst.wakeReset(), { ok: true, enrolled: false });
});

test('skydive wakeRecord and micTest degrade cleanly on 404/501 from older sidecars', async (t) => {
  const sidecar = makeFakeSidecar(t, {
    answer: {
      '/v1/voice/wake/record': () => [404, { ok: false }],
      '/v1/voice/mic-test': () => [501, { ok: false }],
    },
  });
  await sidecar.listening;
  const inst = skydiveDescriptor({
    stateRoot: sidecar.dir,
    platform: 'win32',
    spawnImpl: sidecar.spawnImpl,
  }).create({});
  t.after(() => inst.stop().catch(() => {}));

  const rec = await inst.wakeRecord();
  assert.equal(rec.ok, false);
  assert.equal(rec.reason, 'unsupported');
  assert.match(rec.message, /Update OpenSky/i);

  const mic = await inst.micTest({ active: true });
  assert.equal(mic.ok, false);
  assert.equal(mic.reason, 'unsupported');
});

test('app.cjs routes event: audio over /v1/window/events SSE without emitting event: update, and skips window update for active mic-test / wake-record / wake-cancel POSTs', async (t) => {
  const sidecar = makeFakeSidecar(t, {
    voice: { setUp: true, on: true, callSign: 'Hey OpenSky' },
    answer: {
      '/v1/voice/mic-test': (body) => [200, { ok: true, active: Boolean(body && body.active) }],
      '/v1/voice/wake/record': () => [200, { ok: true, callSign: 'Hey OpenSky', sampleIndex: 1, sampleCount: 1, requiredSamples: 3, completed: false, durationMs: 500, profile: null }],
      '/v1/voice/wake/cancel': () => [200, { ok: true }],
      '/v1/voice/wake/reset': () => [200, { ok: true, enrolled: false }],
    },
  });
  await sidecar.listening;

  // Entitle OpenSky locally so voiceAllowed() is true
  fs.writeFileSync(path.join(sidecar.dir, 'opensky-entitlement.json'), JSON.stringify({ entitled: true }), 'utf8');
  const homeDir = path.join(sidecar.dir, 'home');
  fs.mkdirSync(homeDir, { recursive: true });

  const app = createNodeApp({
    stateRoot: sidecar.dir,
    homeDir,
    env: {},
    platform: 'win32',
    protector: noopProtector,
    installRaeaImpl: async () => {},
    installSkydiveImpl: async () => {},
    registerOpenskyMcpImpl: async () => {},
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    skydiveOptions: { spawnImpl: sidecar.spawnImpl },
  });
  await app.start();
  t.after(() => app.stop().catch(() => {}));

  await until(() => sidecar.sseClients.size === 1, 'sidecar voice SSE connected');

  const ep = app.localEndpoint();
  const tok = app.controller.localToken();
  const ac = new AbortController();
  const sseRes = await fetch(`http://${ep.host}:${ep.port}/v1/window/events`, {
    headers: { authorization: `Bearer ${tok}`, accept: 'text/event-stream' },
    signal: ac.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(decoder.decode(value, { stream: true }));
      }
    } catch {}
  })();

  await until(() => chunks.join('').includes('event: ready'), 'window SSE ready');
  chunks.length = 0;

  // 1. Level event -> event: audio ONLY (no event: update!)
  sidecar.emitVoiceEvent({ type: 'level', level: 0.85, rms: 0.8, bars: [0.2, 0.6, 0.9], speaking: true });
  await until(() => chunks.join('').includes('event: audio'), 'window SSE event: audio');
  const afterAudio = chunks.join('');
  assert.match(afterAudio, /event: audio\ndata: \{.*"speaking":true/);
  assert.equal(afterAudio.includes('event: update'), false, 'audio event must never emit event: update');

  // 2. High-frequency/drawer POSTs must NOT emit event: update
  chunks.length = 0;
  for (const [url, body] of [
    ['/v1/window/skydive/mic-test', { active: true }],
    ['/v1/window/skydive/wake/record', { timeoutMs: 5000 }],
    ['/v1/window/skydive/wake/cancel', {}],
    ['/v1/window/skydive/mic-test', { active: false }],
  ]) {
    const res = await fetch(`http://${ep.host}:${ep.port}${url}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true, `${url} should return ok:true`);
  }
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(chunks.join('').includes('event: update'), false, 'mic-test/wake-record/wake-cancel must not trigger event: update');

  // 3. GET /v1/window/skydive/wake works
  const wakeRes = await fetch(`http://${ep.host}:${ep.port}/v1/window/skydive/wake`, {
    headers: { authorization: `Bearer ${tok}` },
  });
  assert.equal(wakeRes.status, 200);
  const wakeJson = await wakeRes.json();
  assert.equal(wakeJson.ok, true);
  assert.equal(wakeJson.requiredSamples, 3);

  ac.abort();
  await pump;
});

test('window.cjs Settings Voice tab renders Test mic + waveform drawer and Wake word row + drawer while preserving #os-microphone regex', async () => {
  async function renderWith(wakeProfile) {
    const win = createWindow({
      grants: { list: () => [], isPaused: () => false },
      actionLog: { tools: {} },
      connectionState: { getState: () => 'connected' },
      platform: 'win32',
      skydiveState: {
        hasAccess: () => true,
        getStatus: async () => ({ enabled: true, running: true, installed: true }),
        voice: async () => ({
          offered: true,
          voices: [{ id: 'default', name: 'Standard', default: true }],
          microphones: [{ id: 'usb-1', name: 'USB Mic' }],
          settings: normalizeVoice({ setUp: true, on: true, callSign: 'Hey OpenSky', microphone: 'usb-1' }),
          wakeProfile,
        }),
      },
    });
    return win.renderView();
  }

  const untrained = await renderWith({ enrolled: false, sampleCount: 0, requiredSamples: 3, callSign: 'Hey OpenSky', trainedAt: '', matchesCallSign: false, recording: false, micTesting: false });
  // Preserve exact Microphone row regex from opensky-voice.test.cjs:L658-661
  const micRow = /<div class="os-row[^"]*"><label for="os-microphone">Microphone<\/label>[\s\S]*?<\/div>/.exec(untrained);
  assert.ok(micRow, 'Microphone row must match existing regex');
  assert.match(micRow[0], /id="os-microphone" data-opensky="microphone"/);
  assert.match(micRow[0], /data-action="opensky-mic-test">Test mic<\/button>/);
  assert.match(micRow[0], /data-action="open-microphone" data-page="sound">Open sound settings<\/button>/);
  // Mic drawer with 12 symmetric bars
  const micDrawer = /<div class="os-mic-drawer" id="os-mic-drawer" hidden>[\s\S]*?<\/div>\s*<div class="os-row/.exec(untrained);
  assert.ok(micDrawer, '#os-mic-drawer must appear right after Microphone row');
  assert.equal((untrained.match(/data-wave="mic"/g) || []).length, 1);

  // Untrained wake word row
  assert.match(untrained, /Not trained/);
  assert.match(untrained, /data-action="opensky-wake-rerecord">Train wake word<\/button>/);
  assert.doesNotMatch(untrained, /data-action="opensky-wake-reset"/);
  assert.match(untrained, /id="os-wake-drawer" hidden/);

  // Trained wake word row
  const trained = await renderWith({ enrolled: true, sampleCount: 3, requiredSamples: 3, callSign: 'Hey OpenSky', trainedAt: '2026-12-27T00:00:00.000Z', matchesCallSign: true, recording: false, micTesting: false });
  assert.match(trained, /Trained \(3 samples\)/);
  assert.match(trained, /data-action="opensky-wake-rerecord">Re-record wake word<\/button>/);
  assert.match(trained, /data-action="opensky-wake-reset">Clear<\/button>/);
});

test('wizard Train wake word step runs 3-sample enrollment, retries on too_quiet, skips cleanly, cancels on Back, and animates waveform on nlc-node-audio', async () => {
  const winListeners = {};
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevCustomEvent = globalThis.CustomEvent;

  const waveBars = Array.from({ length: 12 }, () => ({ style: { height: '' } }));
  const waveEl = {
    classes: new Set(),
    classList: {
      toggle(name, on) { if (on) waveEl.classes.add(name); else waveEl.classes.delete(name); },
      contains(name) { return waveEl.classes.has(name); },
    },
    querySelectorAll: (sel) => (sel === '.os-wave-bar' ? waveBars : []),
  };

  const listeners = {};
  const root = {
    innerHTML: '',
    className: '',
    contains: () => false,
    querySelector: (sel) => (sel === '.os-wave' || sel === '[data-wave="wizard"]' ? waveEl : null),
    querySelectorAll: (sel) => (sel === '.os-wave-bar' ? waveBars : []),
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  globalThis.document = { createElement: () => root, getElementById: () => null, activeElement: null };
  globalThis.window = {
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => { winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn); },
    dispatchEvent: (ev) => { for (const fn of (winListeners[ev.type] || [])) fn(ev); },
  };
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };

  try {
    const sent = [];
    let attempt = 0;
    let enrolled = false;
    let sampleCount = 0;
    const sky = {
      enabled: true,
      autoAllow: false,
      voice: {
        wizard: { done: false, step: 'train' },
        speech: { have: true },
        signin: null,
        usable: [],
        needsKey: false,
        setUp: false,
        voices: [],
        microphones: [],
        models: [],
        model: '',
        wakeProfile: { enrolled: false, sampleCount: 0, requiredSamples: 3, callSign: 'Hey OpenSky', trainedAt: '', matchesCallSign: false, recording: false, micTesting: false },
        ais: [{ id: 'subscription:nlc', label: 'My NLC subscription' }, { id: 'none', label: 'None' }],
        settings: { callSign: 'Hey OpenSky', voice: 'default', microphone: 'default', ai: { kind: 'none' }, look: { theme: 'system', size: 132, place: 'br' } },
      },
    };
    const ctx = {
      close: () => {},
      act: async (method, url, body) => {
        if (method === 'GET') {
          sky.voice.wakeProfile.enrolled = enrolled;
          sky.voice.wakeProfile.sampleCount = sampleCount;
          return { status: 'connected', skydive: JSON.parse(JSON.stringify(sky)) };
        }
        sent.push([url, body]);
        if (url === '/v1/window/skydive/wake/record') {
          attempt += 1;
          if (attempt === 1) return { ok: false, reason: 'too_quiet', message: 'Could not hear you clearly. Speak a little louder.' };
          sampleCount += 1;
          enrolled = sampleCount >= 3;
          return { ok: true, callSign: 'Hey OpenSky', sampleIndex: sampleCount, sampleCount, requiredSamples: 3, completed: enrolled, durationMs: 520 };
        }
        return { ok: true };
      },
    };

    const one = wizard.create({ appendChild() {}, isConnected: true }, ctx);
    await one.ready;

    assert.match(root.innerHTML, /<h4>Train wake word<\/h4>/);
    assert.match(root.innerHTML, /class="os-wave/);
    assert.match(root.innerHTML, /data-w="wake-start"/);
    assert.doesNotMatch(root.innerHTML, /data-w="wake-skip"/, 'inline duplicate Skip button must not be rendered');
    assert.equal((root.innerHTML.match(/Skip for now/g) || []).length, 1, 'Train wake word must render exactly 1 Skip for now button (in footer)');
    assert.match(root.innerHTML, /<div class="w-foot">[\s\S]*data-w="next"[^>]*>Skip for now<\/button>/);

    // Quiet-room FFT hum -> ALL 12 bars rest flat & identical (<= 10%, zero left-side bass tilt)
    globalThis.window.dispatchEvent(new globalThis.CustomEvent('nlc-node-audio', {
      detail: {
        type: 'level',
        level: 0.002,
        rms: 0.002,
        speaking: false,
        bars: [0.45, 0.42, 0.36, 0.29, 0.14, 0.12, 0.10, 0.09, 0.08, 0.07, 0.06, 0.05, 0.05, 0.04, 0.04, 0.04],
      },
    }));
    assert.equal(waveEl.classList.contains('speaking'), false);
    const quietHeights = waveBars.map((b) => parseFloat(b.style.height));
    assert.ok(quietHeights.every((h) => h <= 10 && h === quietHeights[0]), `quiet room bars must be flat & equal <= 10%, got ${quietHeights.join(',')}`);

    // Dispatch live speaking audio level event -> updates waveform bar heights symmetrically & .speaking class
    globalThis.window.dispatchEvent(new globalThis.CustomEvent('nlc-node-audio', {
      detail: {
        type: 'level',
        level: 0.75,
        rms: 0.68,
        speaking: true,
        bars: [0.9, 0.85, 0.78, 0.7, 0.62, 0.55, 0.48, 0.4, 0.34, 0.28, 0.22, 0.18, 0.15, 0.12, 0.10, 0.08],
      },
    }));
    assert.equal(waveEl.classList.contains('speaking'), true);
    const speakHeights = waveBars.map((b) => parseFloat(b.style.height));
    for (let i = 0; i < 6; i += 1) {
      assert.equal(speakHeights[i], speakHeights[11 - i], `wizard waveform bar[${i}] must mirror bar[${11 - i}]`);
    }
    assert.ok(speakHeights[5] > speakHeights[0] * 1.8, `center bar (${speakHeights[5]}%) must exceed edge (${speakHeights[0]}%) * 1.8`);

    // Start recording: 1st attempt returns too_quiet -> shows retry prompt
    listeners.click({ target: { closest: () => ({ disabled: false, getAttribute: (n) => (n === 'data-w' ? 'wake-start' : null) }) } });
    await new Promise((r) => setTimeout(r, 30));
    assert.match(root.innerHTML, /Could not hear you clearly/);

    // Retry -> automatically captures samples 1, 2, 3 and marks enrolled, switching footer button from Skip for now to Next
    listeners.click({ target: { closest: () => ({ disabled: false, getAttribute: (n) => (n === 'data-w' ? 'wake-start' : null) }) } });
    await until(() => enrolled && /All 3 samples trained/i.test(root.innerHTML), 'all 3 samples trained');
    assert.equal(sent.filter(([u]) => u === '/v1/window/skydive/wake/record').length, 4);
    assert.equal((root.innerHTML.match(/Skip for now/g) || []).length, 0, 'Skip for now switches to Next once 3/3 complete');
    assert.match(root.innerHTML, /<div class="w-foot">[\s\S]*data-w="next"[^>]*>Next<\/button>/);

    // Advance to Ready -> shows Wake word summary row
    listeners.click({ target: { closest: () => ({ disabled: false, getAttribute: (n) => (n === 'data-w' ? 'next' : null) }) } });
    await new Promise((r) => setTimeout(r, 30));
    listeners.click({ target: { closest: () => ({ disabled: false, getAttribute: (n) => (n === 'data-w' ? 'next' : null) }) } });
    await new Promise((r) => setTimeout(r, 30));
    assert.match(root.innerHTML, /<h4>Ready<\/h4>/);
    assert.match(root.innerHTML, /<dt>Wake word<\/dt><dd>Trained \(3 samples\)<\/dd>/);
    assert.match(root.innerHTML, /data-w="go" data-v="train"/);

    one.destroy();
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.CustomEvent = prevCustomEvent;
  }
});

test('wizard Train wake word step cancels recording on Back/Skip and derives symmetric bars from level when bars is missing', async () => {
  const winListeners = {};
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevCustomEvent = globalThis.CustomEvent;

  const waveBars = Array.from({ length: 12 }, () => ({ style: { height: '' } }));
  const waveEl = {
    classes: new Set(),
    classList: {
      toggle(name, on) { if (on) waveEl.classes.add(name); else waveEl.classes.delete(name); },
      contains(name) { return waveEl.classes.has(name); },
    },
    querySelectorAll: (sel) => (sel === '.os-wave-bar' ? waveBars : []),
  };
  const listeners = {};
  const root = {
    innerHTML: '',
    className: '',
    contains: () => false,
    querySelector: (sel) => (sel === '.os-wave' ? waveEl : null),
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  globalThis.document = { createElement: () => root, getElementById: () => null, activeElement: null };
  globalThis.window = {
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => { winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn); },
    dispatchEvent: (ev) => { for (const fn of (winListeners[ev.type] || [])) fn(ev); },
  };
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };

  try {
    const sent = [];
    const sky = {
      enabled: true,
      autoAllow: false,
      voice: {
        wizard: { done: false, step: 'train' },
        speech: { have: true },
        signin: null,
        usable: [],
        needsKey: false,
        setUp: false,
        voices: [],
        microphones: [],
        models: [],
        model: '',
        wakeProfile: { enrolled: false, sampleCount: 0, requiredSamples: 3, callSign: 'Hey OpenSky', trainedAt: '', matchesCallSign: false, recording: false, micTesting: false },
        ais: [{ id: 'none', label: 'None' }],
        settings: { callSign: 'Hey OpenSky', voice: 'default', microphone: 'default', ai: { kind: 'none' }, look: { theme: 'system', size: 132, place: 'br' } },
      },
    };
    let resolvePendingRecord = null;
    const ctx = {
      close: () => {},
      act: async (method, url, body) => {
        if (method === 'GET') return { status: 'connected', skydive: JSON.parse(JSON.stringify(sky)) };
        sent.push([url, body]);
        if (url === '/v1/window/skydive/wake/record') {
          return new Promise((resolve) => { resolvePendingRecord = resolve; });
        }
        return { ok: true };
      },
    };

    const one = wizard.create({ appendChild() {}, isConnected: true }, ctx);
    await one.ready;

    // Fallback when bars is omitted -> derives symmetric bar heights from level
    globalThis.window.dispatchEvent(new globalThis.CustomEvent('nlc-node-audio', {
      detail: { type: 'level', level: 0.9, rms: 0.9, bars: null, speaking: true },
    }));
    const outerLeft = parseFloat(waveBars[0].style.height);
    const outerRight = parseFloat(waveBars[11].style.height);
    const centerLeft = parseFloat(waveBars[5].style.height);
    const centerRight = parseFloat(waveBars[6].style.height);
    assert.equal(outerLeft, outerRight, 'derived waveform must be symmetric on outer bars');
    assert.equal(centerLeft, centerRight, 'derived waveform must be symmetric on center bars');
    assert.ok(centerLeft > outerLeft, 'derived waveform envelope peaks in center');

    // Start recording (stays pending), then click Back -> must send wake/cancel
    listeners.click({ target: { closest: () => ({ disabled: false, getAttribute: (n) => (n === 'data-w' ? 'wake-start' : null) }) } });
    await new Promise((r) => setTimeout(r, 20));
    listeners.click({ target: { closest: () => ({ disabled: false, getAttribute: (n) => (n === 'data-w' ? 'back' : null) }) } });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(sent.some(([u]) => u === '/v1/window/skydive/wake/cancel'), 'Back while recording must cancel wake capture');
    assert.match(root.innerHTML, /<h4>Voice &amp; Placement<\/h4>/);

    // Return to train, start recording, then click single footer Skip for now (data-w="next") -> cancels capture & advances to Agent actions
    listeners.click({ target: { closest: () => ({ disabled: false, getAttribute: (n) => (n === 'data-w' ? 'next' : null) }) } });
    await new Promise((r) => setTimeout(r, 30));
    assert.match(root.innerHTML, /<h4>Train wake word<\/h4>/);
    assert.equal((root.innerHTML.match(/Skip for now/g) || []).length, 1);
    const cancelsBeforeSkip = sent.filter(([u]) => u === '/v1/window/skydive/wake/cancel').length;
    listeners.click({ target: { closest: () => ({ disabled: false, getAttribute: (n) => (n === 'data-w' ? 'wake-start' : null) }) } });
    await new Promise((r) => setTimeout(r, 20));
    listeners.click({ target: { closest: () => ({ disabled: false, getAttribute: (n) => (n === 'data-w' ? 'next' : null) }) } });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(sent.filter(([u]) => u === '/v1/window/skydive/wake/cancel').length > cancelsBeforeSkip, 'footer Skip while recording must cancel wake capture');
    assert.match(root.innerHTML, /Should it ask before it sends/);

    if (resolvePendingRecord) resolvePendingRecord({ ok: false, reason: 'cancelled' });
    one.destroy();
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.CustomEvent = prevCustomEvent;
  }
});

test('opensky-wake-profile enforces 512 KiB size cap, rejects prototype-pollution keys, and bounds nesting depth', (t) => {
  const wakeStore = require('../../lib/nlc-node/opensky-wake-profile.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-wake-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Oversized write rejected before hitting disk
  const hugeProfile = { format: 'mfcc-dtw-v1', blob: 'x'.repeat(wakeStore.MAX_WAKE_PROFILE_BYTES + 1024) };
  assert.throws(() => wakeStore.writeWakeProfile(dir, { callSign: 'Hey OpenSky', sampleCount: 3, profile: hugeProfile }), /maximum allowed size/i);
  assert.equal(fs.existsSync(wakeStore.wakeProfilePath(dir)), false);

  // 2. Oversized file on disk ignored cleanly by readWakeProfile
  fs.writeFileSync(wakeStore.wakeProfilePath(dir), ' '.repeat(wakeStore.MAX_WAKE_PROFILE_BYTES + 256), 'utf8');
  assert.equal(wakeStore.readWakeProfile(dir, 'Hey OpenSky').enrolled, false);
  fs.unlinkSync(wakeStore.wakeProfilePath(dir));

  // 3. Prototype-pollution keys (__proto__, constructor, prototype) rejected on write & read
  const polluted = JSON.parse('{"format":"v1","nested":{"__proto__":{"polluted":true}}}');
  assert.throws(() => wakeStore.writeWakeProfile(dir, { callSign: 'Hey OpenSky', sampleCount: 3, profile: polluted }), /invalid/i);
  const ctorPolluted = { format: 'v1', constructor: { evil: 1 } };
  assert.throws(() => wakeStore.writeWakeProfile(dir, { callSign: 'Hey OpenSky', sampleCount: 3, profile: ctorPolluted }), /invalid/i);
  const protoPolluted = { format: 'v1', prototype: { evil: 1 } };
  assert.throws(() => wakeStore.writeWakeProfile(dir, { callSign: 'Hey OpenSky', sampleCount: 3, profile: protoPolluted }), /invalid/i);

  fs.writeFileSync(
    wakeStore.wakeProfilePath(dir),
    '{"callSign":"Hey OpenSky","sampleCount":3,"profile":{"format":"v1","__proto__":{"p":1}}}',
    'utf8',
  );
  assert.equal(wakeStore.readWakeProfile(dir, 'Hey OpenSky').enrolled, false);

  // 4. Deep nesting (> 8 levels) rejected
  let deep = { leaf: 1 };
  for (let i = 0; i < 10; i += 1) deep = { child: deep };
  assert.throws(() => wakeStore.writeWakeProfile(dir, { callSign: 'Hey OpenSky', sampleCount: 3, profile: deep }), /invalid/i);
});

test('skydive wakeRecord reset:true resets before sample 1, wakeCancel re-imports prior disk profile, wakeEpoch blocks stale late sample-3 writes, single-flight rejects concurrent calls, and visiting() stays true', async (t) => {
  const wakeStore = require('../../lib/nlc-node/opensky-wake-profile.cjs');
  const priorProfile = { format: 'mfcc-dtw-v1', callSign: 'Hey OpenSky', templates: [[9, 9], [8, 8], [7, 7]] };
  const newProfile = { format: 'mfcc-dtw-v1', callSign: 'Hey OpenSky', templates: [[1, 2], [3, 4], [5, 6]] };

  let releaseSlowRecord = null;
  const order = [];
  const sidecar = makeFakeSidecar(t, {
    voice: { setUp: true, on: true, callSign: 'Hey OpenSky' },
    answer: {
      '/v1/voice/wake/reset': (body) => { order.push(['reset', body.callSign]); return [200, { ok: true, enrolled: false }]; },
      '/v1/voice/wake/import': (body) => { order.push(['import', body.profile]); return [200, { ok: true }]; },
      '/v1/voice/wake/cancel': () => { order.push(['cancel']); return [200, { ok: true }]; },
      '/v1/voice/wake/record': (body) => {
        order.push(['record', body.callSign]);
        return [200, { ok: true, callSign: body.callSign, sampleIndex: 1, sampleCount: 1, requiredSamples: 3, completed: false, profile: null }];
      },
    },
  });
  await sidecar.listening;
  wakeStore.writeWakeProfile(sidecar.dir, { callSign: 'Hey OpenSky', sampleCount: 3, profile: priorProfile });

  const inst = skydiveDescriptor({
    stateRoot: sidecar.dir,
    platform: 'win32',
    spawnImpl: sidecar.spawnImpl,
  }).create({});
  t.after(() => inst.stop().catch(() => {}));

  // 1. reset: true calls /v1/voice/wake/reset BEFORE /v1/voice/wake/record
  const r1 = await inst.wakeRecord({ reset: true });
  assert.equal(r1.ok, true);
  assert.equal(order[0][0], 'reset');
  assert.equal(order[1][0], 'record');

  // 2. wakeCancel() re-imports prior enrolled disk profile so cancelling a re-record does not wipe it
  order.length = 0;
  await inst.wakeCancel();
  assert.equal(order[0][0], 'cancel');
  assert.equal(order[1][0], 'import');
  assert.deepEqual(order[1][1], priorProfile);

  // 3. Delayed server for single-flight busy guard, visiting() === true, and stale wakeEpoch protection
  const slowServer = http.createServer((req, res) => {
    if (req.url === '/v1/voice/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': ok\n\n');
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/voice/wake/record') {
        releaseSlowRecord = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, callSign: 'Hey OpenSky', sampleIndex: 3, sampleCount: 3, requiredSamples: 3, completed: true, profile: newProfile }));
        };
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, state: 'away' }));
    });
  });
  await new Promise((r) => slowServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { slowServer.closeAllConnections?.(); slowServer.close(r); }));

  const slowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-wake-epoch-'));
  t.after(() => fs.rmSync(slowDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(slowDir, 'skydive', 'current'), { recursive: true });
  fs.writeFileSync(path.join(slowDir, 'skydive', 'current', 'OpenSky.exe'), 'stub');
  writeSkydiveConfig(slowDir, { enabled: true });

  const slowInst = skydiveDescriptor({
    stateRoot: slowDir,
    platform: 'win32',
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 52525;
      child.exitCode = null;
      child.killed = false;
      child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
      child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
      child.kill = () => { child.killed = true; child.exitCode = 0; process.nextTick(() => child.emit('exit', 0, null)); };
      process.nextTick(() => child.stdout.emit('data', `NLC_SKYDIVE_READY ${JSON.stringify({ port: slowServer.address().port })}\n`));
      return child;
    },
  }).create({});
  t.after(() => slowInst.stop().catch(() => {}));

  const inFlight = slowInst.wakeRecord();
  await until(() => typeof releaseSlowRecord === 'function', 'slow wake/record reached sidecar');

  // Single-flight rejects concurrent call cleanly
  const overlap = await slowInst.wakeRecord();
  assert.equal(overlap.ok, false);
  assert.equal(overlap.reason, 'busy');

  // visiting() MUST return true while wakeRecord is active
  assert.equal(await slowInst.visiting(), true);

  // Cancel bumps wakeEpoch while sample 3 is still in-flight; releasing late sample 3 must NOT write disk!
  await slowInst.wakeCancel();
  releaseSlowRecord();
  const lateResult = await inFlight;
  assert.equal(lateResult.ok, false);
  assert.equal(lateResult.reason, 'cancelled');
  assert.equal(fs.existsSync(wakeStore.wakeProfilePath(slowDir)), false, 'stale late sample-3 response must never write disk profile');
  assert.equal(await slowInst.visiting(), false);
});

test('skydive micTest epoch stops superseded in-flight start, rejects non-2xx without ok:false, supports wake/export fallback, catches invalid profile, and marks visiting()', async (t) => {
  const wakeStore = require('../../lib/nlc-node/opensky-wake-profile.cjs');
  let releaseMicStart = null;
  const micCalls = [];
  let recordMode = 'http500';
  const exportedProfile = { format: 'mfcc-dtw-v1', callSign: 'Hey OpenSky', templates: [[4], [5], [6]] };

  const server = http.createServer((req, res) => {
    if (req.url === '/v1/voice/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': ok\n\n');
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.url === '/v1/voice/mic-test') {
        micCalls.push(body);
        if (body.active === true && micCalls.length === 1) {
          releaseMicStart = () => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, active: true }));
          };
          return;
        }
        if (body.active === true && body.microphone === 'bad-500') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'audio device crashed' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, active: Boolean(body.active) }));
        return;
      }
      if (req.url === '/v1/voice/wake/record') {
        if (recordMode === 'http500') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'capture failed' }));
          return;
        }
        if (recordMode === 'export_fallback') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, callSign: 'Hey OpenSky', sampleIndex: 3, sampleCount: 3, requiredSamples: 3, completed: true, profile: null }));
          return;
        }
        if (recordMode === 'bad_profile') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, callSign: 'Hey OpenSky', sampleIndex: 3, sampleCount: 3, requiredSamples: 3, completed: true, profile: { format: 'v1', templates: ['z'.repeat(wakeStore.MAX_WAKE_PROFILE_BYTES + 1024)] } }));
          return;
        }
      }
      if (req.url.startsWith('/v1/voice/wake/export')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, profile: exportedProfile }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, state: 'away' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-mic-epoch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'skydive', 'current'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'skydive', 'current', 'OpenSky.exe'), 'stub');
  writeSkydiveConfig(dir, { enabled: true });

  const inst = skydiveDescriptor({
    stateRoot: dir,
    platform: 'win32',
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 53535;
      child.exitCode = null;
      child.killed = false;
      child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
      child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
      child.kill = () => { child.killed = true; child.exitCode = 0; process.nextTick(() => child.emit('exit', 0, null)); };
      process.nextTick(() => child.stdout.emit('data', `NLC_SKYDIVE_READY ${JSON.stringify({ port: server.address().port })}\n`));
      return child;
    },
  }).create({});
  t.after(() => inst.stop().catch(() => {}));

  // 1. In-flight micTest({ active: true }) superseded by micTest({ active: false }) immediately stops sidecar on resolve
  const startPromise = inst.micTest({ active: true });
  await until(() => typeof releaseMicStart === 'function', 'micTest start reached sidecar');
  await inst.micTest({ active: false });
  releaseMicStart();
  const superseded = await startPromise;
  assert.equal(superseded.ok, false);
  assert.equal(superseded.reason, 'cancelled');
  assert.equal((await inst.voiceSnapshot()).wakeProfile.micTesting, false);
  assert.equal(micCalls.at(-1).active, false, 'superseded micTest must follow up with active:false');

  // 2. Active micTest sets visiting() === true
  const onRes = await inst.micTest({ active: true });
  assert.equal(onRes.ok, true);
  assert.equal(await inst.visiting(), true);
  await inst.micTest({ active: false });
  assert.equal(await inst.visiting(), false);

  // 3. Non-2xx without ok:false rejected on micTest and wakeRecord
  const badMic = await inst.micTest({ active: true, microphone: 'bad-500' });
  assert.equal(badMic.ok, false);
  assert.match(badMic.message, /audio device crashed/);

  const badRec = await inst.wakeRecord();
  assert.equal(badRec.ok, false);
  assert.match(badRec.message, /capture failed/);

  // 4. wake/export fallback when sample-3 returns completed:true without inline profile
  recordMode = 'export_fallback';
  const exported = await inst.wakeRecord();
  assert.equal(exported.ok, true);
  assert.equal(exported.completed, true);
  assert.deepEqual(wakeStore.readWakeProfile(dir, 'Hey OpenSky').profile, exportedProfile);

  // 5. Invalid/oversized profile from sidecar caught cleanly without throwing
  recordMode = 'bad_profile';
  const invalidRes = await inst.wakeRecord();
  assert.equal(invalidRes.ok, false);
  assert.equal(invalidRes.reason, 'invalid_profile');

  // 6. Verify app.js uses keepalive: true on beforeunload and cleans up on wizard/replay/update/toggle-off/name changes
  const appSrc = fs.readFileSync(path.join(__dirname, '../../lib/nlc-node/ui/app.js'), 'utf8');
  assert.match(appSrc, /keepalive:\s*true/);
  assert.match(appSrc, /action === 'opensky-wizard'[\s\S]{0,120}stopMicTest\(\);[\s\S]{0,40}cancelWakeEnroll\(\);/);
  assert.match(appSrc, /if \(what === 'name'\) \{ cancelWakeEnroll\(\); \}/);
});

test('skydive v0.2.9 wire alignment: accepted:false fails cleanly, summary profile triggers wake/export?callSign, first-run syncs mic before record, statusSnapshot forwards acoustic telemetry, and 16-bar bands map evenly across 12 UI bars', async (t) => {
  const wakeStore = require('../../lib/nlc-node/opensky-wake-profile.cjs');
  const fullProfile = { format: 'mfcc-dtw-v1', callSign: 'Hey OpenSky', templates: [[0.11, 0.22], [0.33, 0.44], [0.55, 0.66]] };
  const requests = [];
  let callNum = 0;

  const server = http.createServer((req, res) => {
    if (req.url === '/v1/voice/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': ok\n\n');
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      requests.push({ method: req.method, url: req.url, body });
      if (req.url === '/v1/voice/wake/record') {
        callNum += 1;
        if (callNum === 1) {
          // Skydive v0.2.9 host.js returns HTTP 200 with ok:true, accepted:false on timeout/too_quiet
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, accepted: false, code: 'TIMEOUT', message: 'Did not hear anything. Speak a bit closer.' }));
          return;
        }
        // Skydive v0.2.9 host.js returns enrolled:true + summary profile (without templates)
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, accepted: true, enrolled: true, sampleCount: 3, requiredSamples: 3, callSign: 'Hey OpenSky', profile: { enrolled: true, sampleCount: 3 } }));
        return;
      }
      if (req.url.startsWith('/v1/voice/wake/export')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, profile: fullProfile }));
        return;
      }
      if (req.url === '/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          voice: {
            state: 'listening',
            lastTranscript: 'hey opensky',
            lastWakeMatch: true,
            lastWakeSource: 'acoustic',
            lastAcousticScore: 0.91,
            wakeEnrollment: { enrolled: true, sampleCount: 3 },
          },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-v029-wire-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'skydive', 'current'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'skydive', 'current', 'OpenSky.exe'), 'stub');
  writeSkydiveConfig(dir, { enabled: true });
  writeSkydiveConfig(dir, { enabled: true, voice: { setUp: false, on: false, callSign: 'Hey OpenSky', microphone: 'usb-step4-mic' } });

  const inst = skydiveDescriptor({
    stateRoot: dir,
    platform: 'win32',
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 54545;
      child.exitCode = null;
      child.killed = false;
      child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
      child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
      child.kill = () => { child.killed = true; child.exitCode = 0; process.nextTick(() => child.emit('exit', 0, null)); };
      process.nextTick(() => child.stdout.emit('data', `NLC_SKYDIVE_READY ${JSON.stringify({ port: server.address().port })}\n`));
      return child;
    },
  }).create({});
  t.after(() => inst.stop().catch(() => {}));

  // (a) accepted:false returns ok:false with normalized reason + message, sends fresh:true on reset, and syncs mic first!
  const first = await inst.wakeRecord({ reset: true });
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'timeout');
  assert.equal(first.message, 'Did not hear anything. Speak a bit closer.');
  const voiceSyncIdx = requests.findIndex((r) => r.method === 'POST' && r.url === '/v1/voice');
  const recordIdx = requests.findIndex((r) => r.method === 'POST' && r.url === '/v1/voice/wake/record');
  assert.ok(voiceSyncIdx >= 0 && voiceSyncIdx < recordIdx, 'must sync microphone to /v1/voice before wake/record during first-run');
  assert.deepEqual(requests[voiceSyncIdx].body, { microphone: 'usb-step4-mic', callSign: 'Hey OpenSky' });
  assert.equal(requests[recordIdx].body.fresh, true);

  // (b) enrolled:true with summary profile (no templates) triggers GET /v1/voice/wake/export?callSign=Hey%20OpenSky and persists full templates
  const second = await inst.wakeRecord();
  assert.equal(second.ok, true);
  assert.equal(second.completed, true);
  assert.ok(requests.some((r) => r.method === 'GET' && r.url === '/v1/voice/wake/export?callSign=Hey%20OpenSky'), 'must fetch full profile from wake/export?callSign=');
  assert.deepEqual(wakeStore.readWakeProfile(dir, 'Hey OpenSky').profile, fullProfile);

  // (c) statusSnapshot forwards lastWakeSource, lastAcousticScore, wakeEnrollment
  const status = await inst.tools.skydive_status();
  assert.equal(status.lastWakeSource, 'acoustic');
  assert.equal(status.lastAcousticScore, 0.91);
  assert.deepEqual(status.wakeEnrollment, { enrolled: true, sampleCount: 3 });

  // (d) 16-element bands array maps evenly across 12 rendered waveform bars from index 0 to index 15
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevCE = globalThis.CustomEvent;
  const winListeners = {};
  const waveBars = Array.from({ length: 12 }, () => ({ style: { height: '' } }));
  const waveEl = { classList: { toggle() {} }, querySelectorAll: () => waveBars };
  const root = { innerHTML: '', className: '', contains: () => false, querySelector: () => waveEl, addEventListener() {} };
  globalThis.document = { createElement: () => root, getElementById: () => null, activeElement: null };
  globalThis.window = {
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); },
    removeEventListener: () => {},
    dispatchEvent: (ev) => { for (const fn of (winListeners[ev.type] || [])) fn(ev); },
  };
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  try {
    const one = wizard.create({ appendChild() {}, isConnected: true }, {
      close: () => {},
      act: async () => ({
        status: 'connected',
        skydive: {
          enabled: true, autoAllow: false,
          voice: {
            wizard: { done: false, step: 'train' }, speech: { have: true }, usable: [], needsKey: false, setUp: false,
            voices: [], microphones: [], models: [], model: '', ais: [{ id: 'none', label: 'None' }],
            wakeProfile: { enrolled: false, sampleCount: 0, requiredSamples: 3, callSign: 'Hey OpenSky' },
            settings: { callSign: 'Hey OpenSky', voice: 'default', microphone: 'default', ai: { kind: 'none' }, look: { theme: 'system', size: 132, place: 'br' } },
          },
        },
      }),
    });
    await one.ready;
    const quietHum = [0.45, 0.42, 0.36, 0.29, 0.14, 0.12, 0.10, 0.09, 0.08, 0.07, 0.06, 0.05, 0.05, 0.04, 0.04, 0.04];
    globalThis.window.dispatchEvent(new globalThis.CustomEvent('nlc-node-audio', {
      detail: { type: 'level', level: 0.002, rms: 0.002, bars: quietHum, speaking: false },
    }));
    const quietWizardHeights = waveBars.map((b) => parseFloat(b.style.height));
    assert.ok(quietWizardHeights.every((h) => h <= 10 && h === quietWizardHeights[0]), `16-bar quiet room hum must stay flat <= 10%, got ${quietWizardHeights.join(',')}`);

    const activeSpeech = [0.9, 0.85, 0.78, 0.7, 0.62, 0.55, 0.48, 0.4, 0.34, 0.28, 0.22, 0.18, 0.15, 0.12, 0.10, 0.08];
    globalThis.window.dispatchEvent(new globalThis.CustomEvent('nlc-node-audio', {
      detail: { type: 'level', level: 0.75, rms: 0.68, bars: activeSpeech, speaking: true },
    }));
    const activeWizardHeights = waveBars.map((b) => parseFloat(b.style.height));
    for (let i = 0; i < 6; i += 1) {
      assert.equal(activeWizardHeights[i], activeWizardHeights[11 - i], `16-bar speech must mirror symmetrically at index ${i}`);
    }
    assert.ok(activeWizardHeights[5] > activeWizardHeights[0] * 1.8, `center (${activeWizardHeights[5]}%) must exceed edge (${activeWizardHeights[0]}%) * 1.8`);
    one.destroy();
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.CustomEvent = prevCE;
  }
});

test('app.js Settings waveform gates quiet-room FFT hum flat and expands speaking bars symmetrically center-outward', async () => {
  const appSrc = fs.readFileSync(path.join(__dirname, '../../lib/nlc-node/ui/app.js'), 'utf8');
  const winListeners = {};
  const appListeners = {};
  const micBars = Array.from({ length: 12 }, () => ({ style: { height: '' } }));
  const micWave = {
    classes: new Set(),
    classList: {
      toggle(name, on) { if (on) micWave.classes.add(name); else micWave.classes.delete(name); },
      contains(name) { return micWave.classes.has(name); },
    },
    querySelectorAll: (sel) => (sel === '.os-wave-bar' ? micBars : []),
  };
  const micDrawer = {
    hidden: true,
    querySelector: (sel) => (sel === '[data-wave="mic"]' ? micWave : null),
  };
  const micStatus = { textContent: '' };
  const micBtn = { textContent: 'Test mic' };
  const appEl = {
    innerHTML: '',
    classList: { add() {}, remove() {}, toggle() {} },
    contains: () => false,
    querySelector: (sel) => (sel === '[data-action="opensky-mic-test"]' ? micBtn : null),
    addEventListener: (type, fn) => { (appListeners[type] ||= []).push(fn); },
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    Array,
    Boolean,
    String,
    Object,
    Promise,
    JSON,
    location: { hash: '', pathname: '/window' },
    history: { replaceState() {} },
    sessionStorage: { getItem: () => '', setItem() {} },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    fetch: async (url) => {
      if (url === '/v1/window/view') return { ok: true, text: async () => '' };
      if (url === '/v1/window/skydive/mic-test') return { ok: true, json: async () => ({ ok: true, active: true }) };
      return { ok: true, json: async () => ({ ok: true }) };
    },
    document: {
      body: { classList: { add() {} } },
      visibilityState: 'visible',
      activeElement: null,
      hasFocus: () => true,
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: (id) => {
        if (id === 'app') return appEl;
        if (id === 'toast') return { classList: { add() {}, remove() {} } };
        if (id === 'toast-text') return { textContent: '' };
        if (id === 'toast-undo') return { hidden: true, addEventListener() {} };
        if (id === 'os-mic-drawer') return micDrawer;
        if (id === 'os-mic-status') return micStatus;
        if (id === 'os-microphone') return { value: 'default' };
        return null;
      },
      addEventListener() {},
    },
    window: null,
  };
  let webviewListener = null;
  sandbox.window = {
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); },
    removeEventListener() {},
    dispatchEvent: (ev) => { for (const fn of (winListeners[ev.type] || [])) fn(ev); },
    chrome: { webview: { addEventListener: (_, fn) => { webviewListener = fn; }, postMessage: (msg) => { if (msg === 'key' && webviewListener) webviewListener({ data: 'key:test-key' }); } } },
  };
  vm.runInNewContext(appSrc, sandbox);

  // Click Test mic to open drawer and activate micTesting
  for (const fn of (appListeners.click || [])) {
    fn({ target: { closest: () => ({ getAttribute: (n) => (n === 'data-action' ? 'opensky-mic-test' : null) }) } });
  }
  await until(() => micDrawer.hidden === false, 'settings mic drawer opened');

  // Quiet-room FFT hum -> ALL 12 bars flat & equal <= 10%
  sandbox.window.dispatchEvent(new sandbox.CustomEvent('nlc-node-audio', {
    detail: {
      type: 'level',
      level: 0.002,
      rms: 0.002,
      speaking: false,
      bars: [0.45, 0.42, 0.36, 0.29, 0.14, 0.12, 0.10, 0.09, 0.08, 0.07, 0.06, 0.05, 0.05, 0.04, 0.04, 0.04],
    },
  }));
  const quietSettings = micBars.map((b) => parseFloat(b.style.height));
  assert.ok(quietSettings.every((h) => h <= 10 && h === quietSettings[0]), `Settings quiet room bars must be flat & equal <= 10%, got ${quietSettings.join(',')}`);
  assert.equal(micWave.classList.contains('speaking'), false);

  // Active speaking -> symmetric center-outward expansion
  sandbox.window.dispatchEvent(new sandbox.CustomEvent('nlc-node-audio', {
    detail: {
      type: 'level',
      level: 0.75,
      rms: 0.68,
      speaking: true,
      bars: [0.9, 0.85, 0.78, 0.7, 0.62, 0.55, 0.48, 0.4, 0.34, 0.28, 0.22, 0.18, 0.15, 0.12, 0.10, 0.08],
    },
  }));
  const speakSettings = micBars.map((b) => parseFloat(b.style.height));
  assert.equal(micWave.classList.contains('speaking'), true);
  for (let i = 0; i < 6; i += 1) {
    assert.equal(speakSettings[i], speakSettings[11 - i], `Settings waveform bar[${i}] must mirror bar[${11 - i}]`);
  }
  assert.ok(speakSettings[5] > speakSettings[0] * 1.8, `Settings center (${speakSettings[5]}%) must exceed edge (${speakSettings[0]}%) * 1.8`);
});
