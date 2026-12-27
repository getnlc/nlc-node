'use strict';
// OpenSky's voice settings: kept by NLC Node, shown in its window, carried to the OpenSky app. The app here is a stand-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { skydiveDescriptor: descriptor } = require('../../lib/nlc-node/modules/skydive.cjs');
const { createWindow } = require('../../lib/nlc-node/window.cjs');
const { createAiKeyStore, mergeVoice, normalizeVoice, voicePatchFromWindow } = require('../../lib/nlc-node/opensky-voice.cjs');
const { readSkydiveConfig, writeSkydiveConfig } = require('../../lib/nlc-node/skydive-config.cjs');

const until = async (check, what) => { for (let i = 0; i < 150; i += 1) { const got = await check(); if (got) return got; await new Promise((r) => setTimeout(r, 20)); } throw new Error(`never happened: ${what}`); };
const flip = { protect: async (b) => Buffer.from(b).map((x) => x ^ 0x5a), unprotect: async (b) => Buffer.from(b).map((x) => x ^ 0x5a) };

function setup(t, { voice, config = {}, allowed = () => true, hasVoice = true, answer = {}, besideMs, modelFetch, hasProgram = async () => true, nodeEndpoint, agentLink, env } = {}) {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'os-voice-'));
  writeSkydiveConfig(stateRoot, { enabled: true, ...config, ...(voice ? { voice } : {}) });
  const seen = [];
  const starts = [];
  const streams = new Set();
  const live = { state: 'away', microphone: 'ready', speech: 'ready', ai: {} };
  let app = null;
  let shown = 0;
  const inst = descriptor({
    stateRoot, platform: 'win32', resolveBinary: () => 'opensky', voiceAllowed: allowed, restartDelaysMs: [10, 20], besideMs, modelFetch, hasProgram, nodeEndpoint, agentLink, env, onShowSettings: () => { shown += 1; },
    aiKeyStore: createAiKeyStore({ stateRoot, protector: flip }),
    spawnImpl: (_bin, _args, options) => {
      const child = Object.assign(new EventEmitter(), { pid: 999999, exitCode: null, killed: false, stdout: Object.assign(new EventEmitter(), { setEncoding() {} }), stderr: null });
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
          seen.push({ at: `${req.method} ${req.url}`, body });
          const send = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
          if (req.url.startsWith('/v1/voice') && !hasVoice) return send(404, {});
          if (req.url === '/v1/voice/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(':\n\n'); streams.add(res); return undefined; }
          if (answer[req.url]) { const [status, json] = answer[req.url](body); return send(status, json); }
          if (req.url === '/v1/voice/voices') return send(200, { ok: true, voices: [{ id: 'everly', name: 'Everly' }, { id: 'hadley', name: 'Hadley', default: true }] });
          return send(200, { ok: true, ...live });
        });
      });
      const end = () => { if (child.exitCode !== null) return; child.exitCode = 1; for (const s of streams) s.destroy(); streams.clear(); server.close(); server.closeAllConnections(); child.emit('exit', 1); };
      child.kill = () => { child.killed = true; end(); };
      server.listen(0, '127.0.0.1', () => child.stdout.emit('data', `NLC_SKYDIVE_READY ${JSON.stringify({ port: server.address().port, version: '9', pid: 1 })}\n`));
      starts.push(options.env);
      app = { end };
      return child;
    },
  }).create({});
  t.after(async () => { await inst.stop(); fs.rmSync(stateRoot, { recursive: true, force: true }); });
  return {
    inst, seen, starts, live, stateRoot, crash: () => app.end(), shown: () => shown,
    say: (event) => { for (const s of streams) s.write(`data: ${JSON.stringify(event)}\n\n`); },
    listening: () => until(() => streams.size > 0, 'listening'),
    voice: () => readSkydiveConfig(stateRoot).voice,
    posts: (at) => seen.filter((one) => one.at === `POST ${at}`).map((one) => one.body),
  };
}
const READY = { on: true, setUp: true };

test('nobody\'s microphone opens by an update: voice starts off, and "on" without setup counts for nothing', () => {
  assert.deepEqual([normalizeVoice(undefined).on, normalizeVoice(undefined).setUp], [false, false]);
  assert.equal(normalizeVoice({ on: true }).on, false);
  assert.deepEqual(voicePatchFromWindow({ setUp: true, usual: -3, ai: 'local' }), { ai: { kind: 'local' } });
});

test('before voice is set up OpenSky is started with voice off and hears nothing more about it', async (t) => {
  const one = setup(t);
  await one.inst.start();
  await one.inst.tools.skydive_act({ action: 'click', x: 1, y: 1 });
  assert.deepEqual([JSON.parse(one.starts[0].NLC_OPENSKY_VOICE).on, JSON.parse(one.starts[0].NLC_OPENSKY_VOICE).setUp], [false, false]);
  assert.deepEqual(one.seen.filter(({ at }) => at.includes('/v1/voice')), []);
});

test('the walkthrough leaves voice on, also after silence, but not when the microphone is off; it opens the settings where it shows them', async (t) => {
  const one = setup(t);
  await one.inst.start();
  assert.equal((await one.inst.startTour()).ok, true);
  await one.listening();
  one.say({ type: 'tour', done: true, heard: false, missing: true }); // this OpenSky has no walkthrough
  await until(async () => !(await one.inst.voiceSnapshot()).touring, 'the end');
  await one.inst.startTour();
  one.say({ type: 'tour', step: 'deaf' });
  await until(() => one.shown() === 1, 'the window, while it still speaks');
  one.say({ type: 'tour', done: true, heard: false });
  await until(async () => (await one.inst.voiceSnapshot()).deaf === 'silent', 'the notice');
  assert.equal(one.shown(), 1);
  await one.inst.startTour();
  one.live.microphone = 'refused';
  one.say({ type: 'tour', step: 'deaf' });
  one.say({ type: 'tour', done: true, heard: false });
  await until(async () => { const { deaf, touring } = await one.inst.voiceSnapshot(); return !touring && deaf === 'refused'; }, 'the cause');
  one.live.microphone = 'ready';
  assert.equal(one.voice().setUp, false);
  await one.inst.startTour();
  one.say({ type: 'tour', done: true, heard: true, usual: -31 });
  await until(() => one.voice().on && one.voice().setUp, 'voice on');
  assert.equal(one.voice().usual, -31);
  assert.equal((await one.inst.voiceSnapshot()).deaf, '');
  const bare = setup(t);
  await bare.inst.start();
  await bare.inst.startTour();
  await bare.listening();
  bare.say({ type: 'tour', step: 'nomic' });
  bare.say({ type: 'tour', done: true, heard: false });
  await until(async () => (await bare.inst.voiceSnapshot()).deaf === 'missing', 'no microphone');
  assert.equal(bare.voice().setUp, false);
  const quiet = setup(t);
  await quiet.inst.start();
  await quiet.inst.startTour();
  await quiet.listening();
  quiet.say({ type: 'tour', step: 'hello' });
  quiet.say({ type: 'tour', step: 'where' });
  await until(() => quiet.shown() === 1, 'settings shown');
  assert.equal((await quiet.inst.voiceSnapshot()).settingsLeftAt, 0);
  quiet.say({ type: 'tour', done: true, heard: false });
  await until(() => quiet.voice().on && quiet.voice().setUp, 'voice on after silence');
  const now = await quiet.inst.voiceSnapshot();
  assert.ok(now.settingsLeftAt > 0, 'the window it opened leaves with it');
  assert.deepEqual([now.deaf, now.settingsAskedAt, now.touring], ['', 0, false]);
});

test('OpenSky gets its hearing ready while "Set up voice" is in sight, only until voice is set up', async (t) => {
  const soon = (one) => one.posts('/v1/voice/tour').filter((body) => body.soon === true).length;
  const one = setup(t);
  one.inst.tourSoon();
  assert.equal(one.starts.length, 0, 'it starts no OpenSky');
  await one.inst.start();
  await until(async () => (await one.inst.voiceSnapshot()).offered, 'running');
  one.inst.tourSoon();
  await until(() => soon(one) === 1, 'the word');
  assert.deepEqual(one.posts('/v1/voice/tour'), [{ soon: true }]);
  assert.deepEqual([one.voice().on, one.voice().setUp, (await one.inst.voiceSnapshot()).touring], [false, false, false]);
  for (const other of [setup(t, { voice: READY }), setup(t, { allowed: () => false })]) {
    await other.inst.start();
    await until(async () => (await other.inst.voiceSnapshot()).offered, 'running');
    other.inst.tourSoon();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(soon(other), 0);
  }
});

test('when nobody could call it, OpenSky stays beside its settings until they close or are left alone', async (t) => {
  const stops = (one) => one.posts('/v1/voice/tour').filter((body) => body.stop === true).length;
  const one = setup(t);
  await one.inst.start();
  await one.inst.startTour();
  await one.listening();
  one.inst.settingsClosed();
  assert.equal(stops(one), 0, 'closing settings the person opened ends nothing');
  one.say({ type: 'tour', step: 'nocall' });
  await until(() => one.shown() === 1, 'settings shown');
  assert.equal((await one.inst.voiceSnapshot()).settingsRow, 'name');
  await one.inst.changeVoice(voicePatchFromWindow({ callSign: 'Hello Jarvis' }));
  assert.equal((await one.inst.voiceSnapshot()).settingsRow, '', 'the mark goes once something was chosen');
  assert.equal(stops(one), 0);
  one.inst.settingsClosed();
  await until(() => stops(one) === 1, 'it leaves when they close');
  assert.ok((await one.inst.voiceSnapshot()).settingsLeftAt > 0);
  const alone = setup(t, { voice: READY, besideMs: 60 });
  await alone.inst.start();
  await until(() => alone.posts('/v1/voice').length === 1, 'ready');
  await alone.listening();
  alone.say({ type: 'settings', row: 'ai' });
  await until(() => alone.shown() === 1, 'settings shown');
  await until(() => stops(alone) === 1, 'it leaves when nothing changes');
});

test('the green dot is for hearing only, and the microphone notice for a microphone that fails, not for one that is starting', async (t) => {
  const one = setup(t, { voice: READY });
  await one.inst.start();
  await until(() => one.posts('/v1/voice').length === 1, 'the settings after the start');
  for (const [microphone, speech, hears, deaf] of [['off', 'starting', false, ''], ['ready', 'starting', false, ''], ['ready', 'ready', true, ''], ['off', 'failed', false, ''], ['refused', 'ready', false, 'refused'], ['missing', 'ready', false, 'missing']]) {
    Object.assign(one.live, { microphone, speech });
    const now = await one.inst.voiceSnapshot();
    assert.deepEqual([now.hears, now.deaf], [hears, deaf], `${microphone}, ${speech}`);
  }
});

test('each choice reaches the running app at once and is there again at the next start', async (t) => {
  const one = setup(t, { voice: READY });
  await one.inst.start();
  await until(() => one.posts('/v1/voice').length === 1, 'the settings after the start');
  assert.deepEqual((await one.inst.voiceSnapshot()).voices.at(-1), { id: 'hadley', name: 'Hadley', default: true });
  for (const change of [{ callSign: 'Good morning Sky' }, { voice: 'hadley' }, { size: 'large' }, { place: 'tl' }, { theme: 'dark' }]) assert.equal((await one.inst.changeVoice(voicePatchFromWindow(change))).ok, true);
  const last = one.posts('/v1/voice').at(-1);
  assert.deepEqual([last.callSign, last.voice, last.look], ['Good morning Sky', 'hadley', { theme: 'dark', size: 172, place: 'tl' }]);
  assert.deepEqual(one.posts('/v1/voice/say'), [{ text: 'This is how I sound.' }]);
  await one.inst.changeVoice(voicePatchFromWindow({ voice: 'off' }));
  assert.deepEqual([one.posts('/v1/voice').at(-1).on, one.posts('/v1/voice').at(-1).setUp], [false, true]);
  await one.inst.stop();
  await one.inst.start();
  const again = JSON.parse(one.starts.at(-1).NLC_OPENSKY_VOICE);
  assert.deepEqual([again.on, again.setUp, again.callSign, again.look.place], [false, true, 'Good morning Sky', 'tl']);
});

test('a name OpenSky cannot use is refused in its own words, and the earlier one stays', async (t) => {
  const one = setup(t, { voice: READY, answer: { '/v1/voice': (body) => (body && body.callSign === 'Nobodyland' ? [200, { ok: false, code: 'CALL_SIGN', say: 'That is too short.' }] : [200, { ok: true, state: 'away' }]) } });
  await one.inst.start();
  await until(() => one.posts('/v1/voice').length === 1, 'ready');
  assert.deepEqual(await one.inst.changeVoice({ callSign: 'Nobodyland' }), { ok: false, message: 'That is too short.' });
  assert.equal(one.voice().callSign, 'Hey OpenSky');
});

test('an OpenRouter API key is stored encrypted, auto-selects the fast model, never leaks into start settings, and Jev is refused', async (t) => {
  const { OPENSKY_DEFAULT_OPENROUTER_MODEL } = require('../../lib/nlc-node/opensky-voice.cjs');
  const one = setup(t, { voice: READY });
  await one.inst.start();
  await until(() => one.posts('/v1/voice').length === 1, 'ready');
  assert.equal((await one.inst.changeVoice({ ai: { kind: 'jev' } }, { aiKey: 'test-key-123456' })).ok, false);
  assert.equal((await one.inst.changeVoice({ ai: { kind: 'key', provider: 'openrouter' } }, { aiKey: 'short' })).ok, false);
  assert.equal(one.voice().ai.kind, 'none');
  assert.equal((await one.inst.changeVoice({ ai: { kind: 'key', provider: 'openrouter' } }, { aiKey: 'sk-or-test-123456' })).ok, true);
  const sent = one.posts('/v1/voice').at(-1).ai;
  assert.equal(sent.provider, 'openrouter');
  assert.equal(sent.key, 'sk-or-test-123456');
  assert.equal(sent.model, OPENSKY_DEFAULT_OPENROUTER_MODEL);
  const everything = fs.readdirSync(one.stateRoot).map((name) => fs.readFileSync(path.join(one.stateRoot, name), 'latin1')).join();
  assert.equal(everything.includes('sk-or-test-123456'), false);
  assert.equal(JSON.stringify(await one.inst.voiceSnapshot()).includes('sk-or-test-123456'), false);
  await one.inst.stop();
  await one.inst.start();
  assert.equal(one.starts.at(-1).NLC_OPENSKY_VOICE.includes('sk-or-test'), false);
  await until(() => one.posts('/v1/voice').at(-1).ai.key === 'sk-or-test-123456', 'the key after the start');
  await one.inst.changeVoice({ ai: { kind: 'none' } });
  assert.equal(fs.existsSync(path.join(one.stateRoot, 'opensky-ai-key.bin')), false);
});

test('NLC subscription drives OpenSky via dedicated /v1/voice/drive relay (separate from Choice 1 Agent/Doorbell)', async (t) => {
  let agentAddressCalled = 0;
  const one = setup(t, {
    voice: READY,
    nodeEndpoint: () => ({ url: 'http://127.0.0.1:41234', token: 'node-loopback-secret' }),
    agentLink: {
      agents: () => [{ id: 'nex', name: 'Nex' }],
      address: async () => { agentAddressCalled += 1; return { url: 'http://127.0.0.1:9999/ask', key: 'doorbell' }; },
      close() {},
    },
  });
  await one.inst.start();
  await one.listening();
  assert.equal((await one.inst.changeVoice({ ai: { kind: 'subscription', provider: 'nlc' } })).ok, true);
  assert.deepEqual(one.posts('/v1/voice').at(-1).ai, {
    kind: 'subscription',
    provider: 'nlc',
    url: 'http://127.0.0.1:41234/v1/voice/drive',
    key: 'node-loopback-secret',
  });
  assert.equal(agentAddressCalled, 0, 'Choice 2 must NEVER invoke Choice 1 agentLink / Doorbell');
  const snap = await one.inst.voiceSnapshot();
  assert.equal(snap.signin, null);
  assert.deepEqual(snap.models, []);
  const settings = createWindow({ grants: { list: () => [], isPaused: () => false }, actionLog: { tools: {} }, connectionState: { getState: () => 'connected' }, platform: 'win32',
    skydiveState: { changeVoice: (patch, extra) => one.inst.changeVoice(patch, extra) } });
  const post = async (body) => (await settings.windowApi('POST', '/v1/window/skydive/voice', body)).json;
  assert.equal((await post({ ai: 'subscription:nlc' })).ok, true);
  const html = await page({}, { settings: { ...READY, ai: { kind: 'subscription', provider: 'nlc' } } });
  assert.match(html, /id="os-nlc">Uses your NLC subscription directly/);
  assert.doesNotMatch(html, /os-signin|os-model|os-jev/);
});

test('in Prompt mode with voice on OpenSky asks by itself: Node adds no question, and the reason comes back unchanged', async (t) => {
  const answers = [[409, { ok: false, code: 'DECLINED', reason: 'Nobody answered.', stepsExecuted: 1 }], [409, { ok: false, code: 'PERSON_FIRST', error: 'They called me.', stepsExecuted: 0 }]];
  const one = setup(t, { voice: READY, answer: { '/v1/act': () => answers.shift() || [200, { ok: true }] } });
  await one.inst.start();
  assert.equal(one.starts[0].NLC_SKYDIVE_AUTO_ALLOW, '0');
  const act = () => one.inst.tools.skydive_act({ steps: [{ action: 'click', x: 1, y: 1, label: 'Send', risk: 'send' }] });
  await assert.rejects(act, (e) => e.message === 'Nobody answered.' && JSON.stringify({ ...e }).includes('"stepsExecuted":1'));
  await assert.rejects(act, (e) => e.message === 'They called me.');
  await act();
  assert.deepEqual(one.posts('/v1/confirm'), []);
  assert.equal(one.posts('/v1/act').length, 3);
  for (const body of one.posts('/v1/act')) {
    assert.deepEqual([body.steps[0].risk, body.steps[0].label], ['send', 'Send']);
    assert.equal('approved' in body || 'localApprovalToken' in body, false);
  }
});

test('when OpenSky cannot ask aloud (no microphone), the yes given in its window lets that step through', async (t) => {
  const answers = [[409, { ok: false, code: 'PAUSED', paused: true, reason: 'send control', riskCategory: 'send' }]];
  const one = setup(t, { voice: READY, answer: {
    '/v1/act': () => answers.shift() || [200, { ok: true }],
    '/v1/confirm': () => [200, { ok: true, approved: true, localApprovalToken: 'token-from-the-window' }],
  } });
  await one.inst.start();
  const step = { action: 'click', x: 1, y: 1, label: 'Send' };
  const refused = await one.inst.tools.skydive_act(step).catch((e) => e);
  assert.equal(refused.code, 'PAUSED');
  await until(() => one.posts('/v1/confirm').length === 1, 'the window asked');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await one.inst.tools.skydive_act({ ...step, localApprovalToken: refused.details.approvalId })).ok, true);
  const last = one.posts('/v1/act').at(-1);
  assert.deepEqual([last.approved, last.localApprovalToken], [true, 'token-from-the-window']);
});

test('OpenSky comes back after a crash while voice is on, and stays away when it was switched off', async (t) => {
  const one = setup(t, { voice: READY });
  await one.inst.start();
  await one.listening();
  one.crash();
  await until(() => one.starts.length === 2, 'back after a crash');
  await one.listening();
  await one.inst.setEnabled(false);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(one.starts.length, 2);
});

test('while a person is with OpenSky it counts as in use, so no update stops it', async (t) => {
  const one = setup(t, { voice: READY });
  await one.inst.start();
  await until(() => one.posts('/v1/voice').length === 1, 'ready');
  assert.equal(await one.inst.visiting(), false);
  one.live.state = 'listen';
  assert.equal(await one.inst.visiting(), true);
});

test('losing access closes the microphone; an OpenSky from before voice is simply not offered it', async (t) => {
  let access = true;
  const one = setup(t, { voice: READY, allowed: () => access });
  await one.inst.start();
  await until(() => one.posts('/v1/voice').at(-1)?.on === true, 'on');
  access = false;
  await one.inst.syncVoice();
  assert.equal(one.posts('/v1/voice').at(-1).on, false);
  assert.equal((await one.inst.changeVoice({ on: true })).ok, false);
  const older = setup(t, { hasVoice: false });
  await older.inst.start();
  await until(async () => (await older.inst.voiceSnapshot()).offered === false, 'not offered');
});

const page = async (sky, voice, access = true, platform = 'win32') => (await createWindow({
  grants: { list: () => [], isPaused: () => false }, actionLog: { tools: {} }, connectionState: { getState: () => 'connected' }, platform,
  skydiveState: { getStatus: async () => ({ enabled: true, running: true, installed: true, ...sky }), hasAccess: () => access, voice: async () => ({ offered: true, voices: [{ id: 'everly', name: 'Everly' }], notOffered: [], ...voice, settings: normalizeVoice(voice && voice.settings) }) },
}).windowApi('GET', '/v1/window/view')).text;

test('the window says what is true in each state', async () => {
  const fresh = await page();
  // Nobody has to read to see that nothing listens: a crossed microphone, and a switch that says whom it is on for.
  assert.match(fresh, /class="sky-mute"[\s\S]*>For your assistant<\/small><button[^>]*aria-label="OpenSky for your assistant"/);
  assert.doesNotMatch(fresh, /sky-dot|Microphone is off/);
  assert.match(fresh, /data-action="open-skydive"[\s\S]*class="view skydive"[\s\S]*data-action="opensky-replay"/, 'the settings are there before setup');
  const ready = await page({}, { hears: true, settings: { ...READY, callSign: '<b>Sky</b>' } });
  assert.match(ready, /class="sky-dot on"/);
  assert.doesNotMatch(ready, /sky-mute|>For your assistant</);
  assert.match(ready, /data-action="open-skydive"/);
  assert.doesNotMatch(ready, /opensky-setup|<b>Sky/);
  assert.deepEqual([...ready.matchAll(/data-opensky="(\w+)"/g)].map((m) => m[1]), ['name', 'voice', 'microphone', 'ai', 'size', 'place', 'theme']);
  const voices = [{ id: 'everly', name: 'Everly' }, { id: 'hadley', name: 'Hadley', default: true }];
  assert.match(await page({}, { settings: READY, voices }), /value="hadley" selected>Hadley/, 'the standard voice is the one the voice package names');
  assert.match(await page({}, { settings: { ...READY, voice: 'everly' }, voices }), /value="everly" selected>Everly/);
  const silent = await page({}, { settings: { setUp: true, on: false } });
  assert.doesNotMatch(silent, /With voice off/, 'voice off takes nothing from the assistant');
  assert.match(silent, /sky-mute[\s\S]*open-skydive[\s\S]*>For your assistant</);
  const off = await page({ enabled: false });
  assert.match(off, /Off\. Nobody can use your screen, and it cannot hear you\./);
  assert.doesNotMatch(off, /sky-mute|>For your assistant<|opensky-setup/);
  assert.match(await page({}, { deaf: 'refused' }), /The microphone is off for all apps[\s\S]*data-page="privacy">Open Windows settings/);
  const none = await page({}, { deaf: 'missing' });
  const noneNotice = /<section class="notice mic"[^>]*>[\s\S]*?<\/section>/.exec(none)[0];
  assert.match(noneNotice, /No microphone found<[\s\S]*Connect one, then say hello</);
  assert.doesNotMatch(noneNotice, /open-microphone/);
  assert.match(await page({}, { deaf: 'silent' }), /OpenSky hears nothing<[\s\S]*data-page="sound">Open sound settings/);
  const first = await page({}, { touring: true, voices: [{ id: 'hadley', name: 'Hadley', default: true }] });
  assert.match(first, /class="view skydive"[\s\S]*value="hadley" selected/, 'the walkthrough points at the settings before setup is done');
  assert.doesNotMatch(first, /opensky-setup|<p class="os-note" id="os-none">/, 'and only its own question stands there');
  assert.match(await page({}, { settings: READY, settingsRow: 'name' }), /os-row os-point"><label for="os-name"/);
  const choose = await page({}, { settings: READY, settingsRow: 'ai' });
  assert.match(choose, /os-row os-point"><label for="os-ai"[\s\S]*Choose the one you want to use\.<[\s\S]*id="os-none" hidden/);
  assert.match(await page({}, { deaf: 'refused' }, true, 'darwin'), /OpenSky may not use the microphone<[\s\S]*Allow it, then say hello<[\s\S]*Open System Settings/);
  const auto = await page({ autoAllow: true }, { deaf: 'silent' });
  assert.match(auto, /OpenSky hears nothing/);
  assert.doesNotMatch(auto, /OpenSky acts without asking you/, 'one thing at a time: the microphone first');
  const allowed = await page({ autoAllow: true });
  assert.match(allowed, /OpenSky acts without asking you/);
  assert.match(silent, /id="os-nlc" hidden[\s\S]*id="os-none" hidden/);
  assert.match(ready, /id="os-nlc" hidden[\s\S]*id="os-none" hidden>Scrolling, windows, volume and music work without it\./, 'the page shows it only when None is chosen there');
  assert.doesNotMatch(ready, /os-jev|os-model/);
  assert.match(await page({}, { settings: { ...READY, ai: { kind: 'key', provider: 'openrouter' } } }), /id="os-online">Paste your OpenRouter API key\. NLC chooses the fast model automatically\./);
  const without = await page({ running: false }, {}, false);
  assert.match(without, /NLC App or the OpenSky add-on from NLC Central/);
  assert.doesNotMatch(without, /toggle-skydive|opensky-setup/);
  assert.match(await page({ running: true }, {}, false), /toggle-skydive/, 'still running: it can be switched off');
});

test('Mode 2 offers only NLC subscription, OpenRouter API key, and None (no Jev, no extra providers)', async () => {
  assert.deepEqual(normalizeVoice({ ai: { kind: 'subscription' } }).ai, { kind: 'subscription', provider: 'nlc' });
  assert.deepEqual(normalizeVoice({ ai: { kind: 'jev' } }).ai, { kind: 'none' });
  assert.deepEqual(normalizeVoice({ ai: { kind: 'key' } }).ai, { kind: 'none' });
  assert.deepEqual(voicePatchFromWindow({ ai: 'key:openrouter' }), { ai: { kind: 'key', provider: 'openrouter' } });
  assert.deepEqual(voicePatchFromWindow({ ai: 'key:<b>' }), {});
  const old = mergeVoice({ ai: { kind: 'local', provider: 'ollama', model: 'm:1b' } }, {});
  assert.deepEqual(old.ai, { kind: 'local', provider: 'ollama', model: 'm:1b' });
  assert.deepEqual(mergeVoice(old, { ai: { kind: 'local' } }).ai, { kind: 'local' });
  const list = await page({}, { settings: { ...READY, ai: { kind: 'key', provider: 'openrouter' } } });
  const offered = [.../id="os-ai"[^>]*>(.*?)<\/select>/.exec(list)[1].matchAll(/value="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(offered, ['subscription:nlc', 'key:openrouter', 'none']);
  assert.match(list, /id="os-online">/);
});

test('an address is kept only where it may be used: this computer for a local program, https or the person\u2019s network for their own service', () => {
  const ai = (raw) => normalizeVoice({ ai: raw }).ai;
  assert.deepEqual(ai({ kind: 'local', provider: 'lmstudio' }), { kind: 'local', provider: 'lmstudio', url: 'http://127.0.0.1:1234' });
  assert.deepEqual(ai({ kind: 'local', provider: 'ollama' }), { kind: 'local', provider: 'ollama' });
  assert.equal(ai({ kind: 'local', provider: 'ollama', url: 'http://localhost:11500/' }).url, 'http://localhost:11500');
  for (const url of ['http://example.com', 'https://127.0.0.1', 'http://a:b@127.0.0.1', 'file:///c', 'http://10.example.com']) assert.equal(ai({ kind: 'local', provider: 'ollama', url }).url, undefined, url);
  for (const url of ['https://ai.example.com/v1', 'http://192.168.1.5:8000/v1']) assert.equal(ai({ kind: 'key', provider: 'custom', url }).url, url);
  for (const url of ['http://ai.example.com', 'http://10.example.com', 'https://key@ai.example.com', 'https://ai.example.com/v1?k=1']) assert.equal(ai({ kind: 'key', provider: 'custom', url }).url, undefined, url);
});

test('OpenRouter uses NLC\u2019s automatic fast model with zero model picker', async (t) => {
  const { OPENSKY_DEFAULT_OPENROUTER_MODEL } = require('../../lib/nlc-node/opensky-voice.cjs');
  const one = setup(t, { voice: READY });
  await one.inst.start();
  await one.listening();
  await one.inst.changeVoice({ ai: { kind: 'key', provider: 'openrouter' } }, { aiKey: 'sk-or-auto-123456' });
  const now = await one.inst.voiceSnapshot();
  assert.deepEqual(now.models, []);
  assert.deepEqual(one.posts('/v1/voice').at(-1).ai, { kind: 'key', provider: 'openrouter', model: OPENSKY_DEFAULT_OPENROUTER_MODEL, key: 'sk-or-auto-123456' });
  const html = await page({}, { ...now, settings: now.settings });
  assert.doesNotMatch(html, /id="os-model"|id="os-url"/);
});

test('a key for an OpenAI-compatible address goes to that address only', async (t) => {
  const one = setup(t, { voice: { ...READY, ai: { kind: 'key', provider: 'custom', url: 'https://one.example.com/v1' } } });
  await one.inst.start();
  await one.listening();
  assert.equal((await one.inst.voiceSnapshot()).needsKey, true);
  await one.inst.changeVoice({ ai: { kind: 'key', provider: 'custom' } }, { aiKey: 'test-key-123456' });
  assert.equal(one.posts('/v1/voice').at(-1).ai.key, 'test-key-123456');
  await one.inst.changeVoice({ url: 'https://two.example.com/v1' });
  assert.deepEqual(one.posts('/v1/voice').at(-1).ai, { kind: 'key', provider: 'custom', url: 'https://two.example.com/v1' });
});

test('Auto-Allow is its own setting: it holds with voice set up, and voice off keeps no action back', async (t) => {
  for (const [voice, autoAllow] of [[READY, true], [{ setUp: true, on: false }, true]]) {
    const one = setup(t, { voice, config: { autoAllow } });
    await one.inst.start();
    assert.equal(one.starts[0].NLC_SKYDIVE_AUTO_ALLOW, '1');
    assert.equal((await one.inst.tools.skydive_act({ action: 'click', x: 1, y: 1, label: 'Send', risk: 'send' })).ok, true);
  }
  const prompt = setup(t, { voice: { setUp: true, on: false } });
  await prompt.inst.start();
  await assert.rejects(() => prompt.inst.tools.skydive_act({ action: 'click', x: 1, y: 1, label: 'Send', risk: 'send' }), (e) => e.code === 'PAUSED');
});

test('a key typed for any service is stored encrypted and reaches that service only', async (t) => {
  const one = setup(t, { voice: READY });
  await one.inst.start();
  await until(() => one.posts('/v1/voice').length === 1, 'ready');
  assert.equal((await one.inst.changeVoice({ ai: { kind: 'key', provider: 'google' } }, { aiKey: 'test-key-123456' })).ok, true);
  assert.deepEqual(one.posts('/v1/voice').at(-1).ai, { kind: 'key', provider: 'google', key: 'test-key-123456' });
  const store = createAiKeyStore({ stateRoot: one.stateRoot, protector: flip });
  assert.equal(await store.load('key:google'), 'test-key-123456');
  for (const other of ['key:vercel', 'jev', 'local']) assert.equal(await store.load(other), '', other);
  // A key typed for the next service never travels with the one chosen before.
  await one.inst.changeVoice({ ai: { kind: 'key', provider: 'vercel' } }, { aiKey: 'test-key-abcdef' });
  for (const sent of one.posts('/v1/voice')) {
    if (sent.ai.key === 'test-key-abcdef') assert.equal(sent.ai.provider, 'vercel');
    if (sent.ai.key === 'test-key-123456') assert.equal(sent.ai.provider, 'google');
  }
  // A service OpenSky already holds a key for, by a click or a spoken yes: no key travels, and the typed one is gone.
  assert.equal((await one.inst.changeVoice({ ai: { kind: 'key', provider: 'openai' } })).ok, true);
  assert.equal(one.posts('/v1/voice').at(-1).ai.key, undefined);
  assert.equal(fs.existsSync(path.join(one.stateRoot, 'opensky-ai-key.bin')), false);
  one.say({ type: 'tour', step: 'brain', ai: { kind: 'key', provider: 'vercel' } });
  await until(() => one.posts('/v1/voice').at(-1).ai.provider === 'vercel', 'the choice');
  assert.equal(one.posts('/v1/voice').at(-1).ai.key, undefined);
});

test('the window asks for an OpenRouter API key only when none is held, and shows zero model picker', async () => {
  const chosen = { ...READY, ai: { kind: 'key', provider: 'openrouter' } };
  assert.match(await page({}, { settings: chosen }), /<input id="os-key"[^>]* hidden>/);
  const needs = await page({}, { settings: chosen, needsKey: true });
  assert.match(needs, /<input data-ai="key:openrouter" id="os-key"(?![^>]* hidden)[^>]*>/);
  assert.match(needs, /NLC chooses the fast model automatically\./);
  assert.doesNotMatch(needs, /id="os-model"/);
  const name = 'Qwen4 VL (10 GB)';
  assert.equal(normalizeVoice({ ai: { kind: 'local', provider: 'studio', model: name } }).ai.model, name);
  assert.equal(normalizeVoice({ ai: { kind: 'local', provider: 'studio', model: 'a\u0007b' } }).ai.model, undefined);
});

test('the setup wizard keeps its place, counts voice already set up as done, and can be run again', async (t) => {
  const fresh = setup(t);
  await fresh.inst.start();
  assert.deepEqual((await fresh.inst.voiceSnapshot()).wizard, { done: false, step: '' });
  fresh.inst.saveWizard({ step: 'ai' });
  assert.deepEqual(readSkydiveConfig(fresh.stateRoot).wizard, { done: false, step: 'ai', again: false });
  assert.deepEqual(fresh.inst.saveWizard({ done: true }).wizard, { done: true, step: 'ai' });
  const before = setup(t, { voice: READY });
  await before.inst.start();
  assert.equal((await before.inst.voiceSnapshot()).wizard.done, true);
  assert.equal(before.inst.saveWizard({ done: false, step: '' }).wizard.done, false);
  assert.equal(before.inst.saveWizard({ step: 'name' }).wizard.done, false);
  assert.equal(before.inst.saveWizard({ done: true }).wizard.done, true);
});

test('a name that cannot be listened for is refused in plain words and not kept', async (t) => {
  const one = setup(t);
  await one.inst.start();
  for (const [name, why] of [['Bo', /too short/], ['hello', /everyday word/], ['R2 D2 unit', /letters only/], ['one two three four five', /too long/]]) {
    const out = await one.inst.changeVoice({ callSign: name });
    assert.equal(out.ok, false, name);
    assert.match(out.message, why);
  }
  assert.equal(one.voice().callSign, 'Hey OpenSky');
  for (const name of ['OpenSky', 'Hey Jasmine']) assert.equal((await one.inst.changeVoice({ callSign: name })).ok, true, name);
});

test('the wizard starts the walkthrough as its own, hears a sample voice, and lists only the 3-choice Mode 2 options', async (t) => {
  const one = setup(t);
  await one.inst.start();
  assert.equal((await one.inst.startTour('wizard')).ok, true);
  assert.deepEqual(one.posts('/v1/voice/tour'), [{ from: 'wizard' }]);
  assert.equal((await one.inst.sampleVoice()).ok, true);
  assert.equal(one.posts('/v1/voice/say').length, 1);
  const { ais } = await one.inst.voiceSnapshot();
  assert.deepEqual(ais, [
    { id: 'subscription:nlc', label: 'My NLC subscription' },
    { id: 'key:openrouter', label: 'My OpenRouter API key' },
    { id: 'none', label: 'None' },
  ]);
});

test('the Gemini plan says at once when its program is not on this computer', async (t) => {
  const without = setup(t, { hasProgram: async () => false });
  await without.inst.start();
  const out = await without.inst.changeVoice({ ai: { kind: 'subscription', provider: 'gemini' } });
  assert.equal(out.ok, false);
  assert.match(out.message, /Gemini CLI is not on this computer/);
  assert.equal(without.voice().ai.kind, 'none');
});

test('the settings are NLC\u2019s modal: a title, a close, the sections on the left, and nothing said for its own sake', async () => {
  const out = await page({ version: '0.2.5' }, { settings: READY });
  assert.match(out, /class="view skydive"[\s\S]*class="se-inner" role="dialog"[\s\S]*aria-label="Close"[\s\S]*<h3 id="os-title">OpenSky<\/h3>/);
  assert.deepEqual([...out.matchAll(/class="se-tab[^"]*"[^>]*data-tab="(\w+)">([^<]+)</g)].map((m) => m[2]), ['Voice', 'AI', 'Appearance', 'Updates']);
  assert.doesNotMatch(out, /starting points|data-action="opensky-setup"|os-intro/);
  assert.match(out, /Version 0\.2\.5<\/label><button[^>]*data-action="opensky-update">Check for update</);
  assert.match(out, /data-action="opensky-replay"/);
  assert.match(out, /data-tip="OpenSky settings"/);
});

test('who does the work comes first, then which AI, then whether it asks', async () => {
  const choices = [{ kind: 'agent', agent: 'nex', name: 'Nex', label: 'My NLC agent, Nex' }];
  const self = await page({}, { settings: { ...READY, ai: { kind: 'key', provider: 'openai' } }, choices });
  assert.match(self, /data-panel="ai">[\s\S]*data-opensky="who"[\s\S]*data-opensky="ai"[\s\S]*id="os-key"[\s\S]*id="os-agents"/);
  const which = /<select id="os-ai"[\s\S]*?<\/select>/.exec(self)[0];
  assert.doesNotMatch(which, /agent:/);
  assert.match(which, /value="key:openai" selected/);
  const agent = await page({}, { settings: { ...READY, ai: { kind: 'agent', agent: 'nex', name: 'Nex' } }, choices });
  assert.match(agent, /value="agent:nex" selected>My NLC agent, Nex</);
  assert.doesNotMatch(agent, /data-opensky="ai"/);
});

test('a key or a name of your own has a field of its own below the choice, which stays in sight without a model picker', async () => {
  const out = await page({}, { settings: { ...READY, callSign: 'Blue Bird', ai: { kind: 'key', provider: 'openrouter' } }, needsKey: true });
  assert.doesNotMatch(out, /class="bare"|id="os-url"|id="os-model"/);
  assert.match(out, /<select id="os-name"[\s\S]*?<\/select><\/div><div class="os-row"><label>Your own name<\/label><input id="os-own"/);
  assert.match(out, /<select id="os-ai"[\s\S]*?<\/select><\/div><div class="os-row"><label>OpenRouter API key<\/label><input[^>]*id="os-key"/);
});

test('setting up shows the wizard in the same modal, and the settings give way to it', async () => {
  const out = await page({}, { wizard: { done: false, step: '' } });
  assert.match(out, /data-wizard="true"[\s\S]*class="se-inner"[\s\S]*<div class="os-wizard"><\/div>/);
  assert.doesNotMatch(out, /se-columns|data-opensky=/);
  assert.match(await page({}, { settings: READY, wizard: { done: true, step: '' } }), /data-action="opensky-wizard">Run setup again</);
});

test('both launchers give the modal a window of its own, only one, with a place of its own on the taskbar', () => {
  const root = path.join(__dirname, '../..');
  const windows = fs.readFileSync(path.join(root, 'installer/nlc-node/windows/launcher.cpp'), 'utf8');
  const mac = fs.readFileSync(path.join(root, 'installer/nlc-node/macos/Launcher.swift'), 'utf8');
  assert.match(windows, /wcscmp\(message, L"opensky"\) == 0\) \{\s+openSettingsWindow\(\);/);
  assert.match(windows, /if \(settingsWindow != nullptr\) \{\s+if \(IsIconic\(settingsWindow\)\)[^\n]*\s+SetForegroundWindow\(settingsWindow\);\s+return;/);
  assert.match(windows, /CreateWindowExW\(WS_EX_APPWINDOW, SETTINGS_WINDOW_CLASS, L"OpenSky", WS_POPUP \| WS_CLIPCHILDREN \| WS_SYSMENU \| WS_MINIMIZEBOX/);
  assert.match(mac, /if text == "opensky" && !inSettings \{\s+openSettings\(\)/);
  assert.match(mac, /if let window = settingsWindow \{/);
});

test('a single ordinary name is his to use, and no local Ollama probe is run', async (t) => {
  const one = setup(t);
  await one.inst.start();
  assert.equal((await one.inst.changeVoice({ callSign: 'Jarvis' })).ok, true);
  assert.deepEqual((await one.inst.voiceSnapshot()).usable, []);
});

test('the window can be taken by its whole top, as a program\u2019s title bar is', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../lib/nlc-node/ui/window.css'), 'utf8');
  assert.match(css, /\.modal-page \.se-inner h3 \{ app-region: drag; margin: calc\(-1 \* var\(--space-5\)\)[^}]*padding: var\(--space-5\) 0 0/);
});

test('a button under a note does not take the note\u2019s faint color, which reads as switched off', () => {
  const css = fs.readFileSync(path.join(__dirname, '../../lib/nlc-node/ui/window.css'), 'utf8');
  assert.match(css, /\.se-inner \.os-signin \.btn \{[^}]*color: var\(--fg\)/);
});

test('microphone selection parses, persists, enumerates from /v1/voice/microphones, and renders in Settings Voice tab', async (t) => {
  assert.deepEqual(voicePatchFromWindow({ microphone: '  usb-mic-1  ' }), { microphone: 'usb-mic-1' });
  assert.deepEqual(voicePatchFromWindow({ microphone: '   ' }), {});
  assert.equal(voicePatchFromWindow({ microphone: 'm'.repeat(250) }).microphone.length, 200);

  const one = setup(t, {
    voice: READY,
    answer: {
      '/v1/voice/microphones': () => [200, {
        ok: true,
        microphones: [
          { id: 'default', name: 'Ignored Duplicate Default' },
          { id: 'usb-studio-1', name: 'USB Studio Microphone' },
          { id: 'usb-audio-2', name: 'USB Audio Device' },
          { id: 'usb-studio-1', name: 'Duplicate Entry' },
          { id: '  ', name: 'Blank Id' },
          null,
        ],
      }],
    },
  });
  // Before start, sidecar is stopped: microphones degrades cleanly to []
  assert.deepEqual((await one.inst.voiceSnapshot()).microphones, []);

  await one.inst.start();
  await until(() => one.posts('/v1/voice').length === 1, 'ready');
  const snap = await one.inst.voiceSnapshot();
  assert.deepEqual(snap.microphones, [
    { id: 'default', name: 'Ignored Duplicate Default' },
    { id: 'usb-studio-1', name: 'USB Studio Microphone' },
    { id: 'usb-audio-2', name: 'USB Audio Device' },
    { id: 'usb-studio-1', name: 'Duplicate Entry' },
  ]);

  assert.equal((await one.inst.changeVoice(voicePatchFromWindow({ microphone: 'usb-studio-1' }))).ok, true);
  assert.equal(one.posts('/v1/voice').at(-1).microphone, 'usb-studio-1');
  assert.equal(one.voice().microphone, 'usb-studio-1');

  // Sidecar error / 404 on /v1/voice/microphones degrades safely to []
  const failing = setup(t, {
    voice: READY,
    answer: { '/v1/voice/microphones': () => [404, { ok: false }] },
  });
  await failing.inst.start();
  await until(() => failing.posts('/v1/voice').length === 1, 'failing ready');
  assert.deepEqual((await failing.inst.voiceSnapshot()).microphones, []);

  // Settings Voice tab renders #os-microphone with System default, deduplicated live devices, and inline Open sound settings button
  const html = await page({}, {
    settings: { ...READY, microphone: 'usb-studio-1' },
    microphones: [
      { id: 'default', name: 'Default Alias' },
      { id: 'usb-studio-1', name: 'USB Studio Microphone' },
      { id: 'usb-audio-2', name: 'USB Audio Device' },
      { id: 'usb-studio-1', name: 'Duplicate Studio' },
    ],
  });
  const micRow = /<div class="os-row[^"]*"><label for="os-microphone">Microphone<\/label>[\s\S]*?<\/div>/.exec(html);
  assert.ok(micRow, 'Microphone row must render in Settings Voice tab');
  assert.match(micRow[0], /id="os-microphone" data-opensky="microphone"/);
  assert.match(micRow[0], /data-action="open-microphone" data-page="sound">Open sound settings<\/button>/);
  const micOpts = [...micRow[0].matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)<\/option>/g)].map((m) => [m[1], m[2].includes('selected'), m[3]]);
  assert.deepEqual(micOpts, [
    ['default', false, 'System default'],
    ['usb-studio-1', true, 'USB Studio Microphone'],
    ['usb-audio-2', false, 'USB Audio Device'],
  ]);

  // Unplugged saved microphone stays preserved in the select
  const unplugged = await page({}, {
    settings: { ...READY, microphone: 'Unplugged USB Mic' },
    microphones: [{ id: 'usb-audio-2', name: 'USB Audio Device' }],
  });
  const unpluggedSelect = /<select id="os-microphone"[\s\S]*?<\/select>/.exec(unplugged)[0];
  const unpluggedOpts = [...unpluggedSelect.matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)<\/option>/g)].map((m) => [m[1], m[2].includes('selected'), m[3]]);
  assert.deepEqual(unpluggedOpts, [
    ['default', false, 'System default'],
    ['usb-audio-2', false, 'USB Audio Device'],
    ['Unplugged USB Mic', true, 'Unplugged USB Mic'],
  ]);

  // Window API routes POST /v1/window/skydive/voice { microphone } and exposes default microphones: [] in state
  let micOpenedSound = null;
  const win = createWindow({
    grants: { list: () => [], isPaused: () => false },
    actionLog: { tools: {} },
    connectionState: { getState: () => 'connected' },
    platform: 'win32',
    openPrivacySettings: async (pageUrl) => { micOpenedSound = pageUrl; return true; },
    skydiveState: {
      getStatus: async () => ({ enabled: true, running: true, installed: true, voice: { state: 'ready', lastError: '' } }),
      voice: async () => ({ offered: true, voices: [], settings: one.voice() }),
      changeVoice: (patch, extra) => one.inst.changeVoice(patch, extra),
    },
  });
  assert.equal((await win.windowApi('POST', '/v1/window/skydive/voice', { microphone: 'usb-audio-2' })).json.ok, true);
  assert.equal(one.voice().microphone, 'usb-audio-2');
  const st = (await win.windowApi('GET', '/v1/window/state')).json;
  assert.deepEqual(st.skydive.voice.microphones, []);
  assert.equal(st.skydive.voice.settings.microphone, 'usb-audio-2');
  assert.equal((await win.windowApi('POST', '/v1/window/skydive/microphone', { page: 'sound' })).json.ok, true);
  assert.equal(micOpenedSound, 'ms-settings:sound');
});

test('skydive_status propagates /v1/health lastError and voice while degrading cleanly when stopped or health fails', async (t) => {
  const healthReply = { status: 200, json: { ok: true, lastError: 'Audio device disconnected', voice: { state: 'error', microphone: 'missing', lastError: 'No input signal' } } };
  const one = setup(t, {
    voice: READY,
    answer: { '/v1/health': () => [healthReply.status, healthReply.json] },
  });

  // Stopped sidecar degrades cleanly without voice field
  const stopped = await one.inst.tools.skydive_status();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.running, false);
  assert.equal(stopped.lastError, '');
  assert.equal('voice' in stopped, false);

  await one.inst.start();
  await until(() => one.posts('/v1/voice').length === 1, 'ready');

  // Top-level health.lastError and voice object are propagated
  const topErr = await one.inst.tools.skydive_status();
  assert.equal(topErr.running, true);
  assert.equal(topErr.lastError, 'Audio device disconnected');
  assert.deepEqual(topErr.voice, { state: 'error', microphone: 'missing', lastError: 'No input signal' });

  // Nested health.voice.lastError propagates when top-level health.lastError is empty
  healthReply.json = { ok: true, lastError: '', voice: { state: 'degraded', microphone: 'silent', lastError: 'Microphone stream stalled' } };
  const nestedErr = await one.inst.tools.skydive_status();
  assert.equal(nestedErr.lastError, 'Microphone stream stalled');
  assert.deepEqual(nestedErr.voice, { state: 'degraded', microphone: 'silent', lastError: 'Microphone stream stalled' });

  // Wake telemetry fields (lastTranscript, lastWakeMatch) forward from nested voice or top-level /v1/health
  healthReply.json = {
    ok: true,
    lastError: '',
    voice: { state: 'listening', microphone: 'ready', lastTranscript: 'hey open sky', lastWakeMatch: true },
  };
  const nestedWake = await one.inst.tools.skydive_status();
  assert.equal(nestedWake.lastTranscript, 'hey open sky');
  assert.equal(nestedWake.lastWakeMatch, true);
  assert.equal(nestedWake.voice.lastTranscript, 'hey open sky');
  assert.equal(nestedWake.voice.lastWakeMatch, true);

  healthReply.json = {
    ok: true,
    lastError: '',
    lastTranscript: 'check the weather',
    lastWakeMatch: false,
    voice: { state: 'listening', microphone: 'ready' },
  };
  const topWake = await one.inst.tools.skydive_status();
  assert.equal(topWake.lastTranscript, 'check the weather');
  assert.equal(topWake.lastWakeMatch, false);
  assert.equal(topWake.voice.lastTranscript, 'check the weather');
  assert.equal(topWake.voice.lastWakeMatch, false);

  // Health HTTP 500 degrades cleanly without throwing
  healthReply.status = 500;
  healthReply.json = { ok: false };
  const degraded = await one.inst.tools.skydive_status();
  assert.equal(degraded.ok, true);
  assert.equal(degraded.running, true);
  assert.equal(degraded.lastError, '');
  assert.equal('voice' in degraded, false);
});

test('switching OpenRouter -> My NLC subscription -> OpenRouter preserves and reuses saved key and surfaces hasOpenRouterKey', async (t) => {
  const { OPENSKY_DEFAULT_OPENROUTER_MODEL } = require('../../lib/nlc-node/opensky-voice.cjs');
  const one = setup(t, {
    voice: READY,
    env: {},
    nodeEndpoint: () => ({ url: 'http://127.0.0.1:41234', token: 'node-loopback-secret' }),
  });
  await one.inst.start();
  await until(() => one.posts('/v1/voice').length === 1, 'ready');

  assert.equal((await one.inst.voiceSnapshot()).hasOpenRouterKey, false);

  assert.equal((await one.inst.changeVoice({ ai: { kind: 'key', provider: 'openrouter' } }, { aiKey: 'sk-or-saved-123456' })).ok, true);
  assert.equal((await one.inst.voiceSnapshot()).hasOpenRouterKey, true);
  assert.equal((await one.inst.voiceSnapshot()).needsKey, false);

  // Switch to My NLC subscription: must NOT wipe the saved OpenRouter key
  assert.equal((await one.inst.changeVoice({ ai: { kind: 'subscription', provider: 'nlc' } })).ok, true);
  assert.equal(fs.existsSync(path.join(one.stateRoot, 'opensky-ai-key.bin')), true, 'switching to NLC subscription must preserve saved OpenRouter key');
  assert.equal(one.posts('/v1/voice').at(-1).ai.provider, 'nlc');
  assert.equal((await one.inst.voiceSnapshot()).hasOpenRouterKey, true);

  // Switch back to OpenRouter without sending a new aiKey: must reuse saved key
  assert.equal((await one.inst.changeVoice({ ai: { kind: 'key', provider: 'openrouter' } })).ok, true);
  assert.deepEqual(one.posts('/v1/voice').at(-1).ai, {
    kind: 'key',
    provider: 'openrouter',
    model: OPENSKY_DEFAULT_OPENROUTER_MODEL,
    key: 'sk-or-saved-123456',
  });
  assert.equal((await one.inst.voiceSnapshot()).hasOpenRouterKey, true);
  assert.equal((await one.inst.voiceSnapshot()).needsKey, false);

  // Environment-provided OpenRouter key also reports hasOpenRouterKey: true while on NLC subscription
  const envOne = setup(t, {
    voice: { ...READY, ai: { kind: 'subscription', provider: 'nlc' } },
    env: { OPENROUTER_API_KEY: 'sk-' + 'or-env-987654' },
  });
  await envOne.inst.start();
  await until(() => envOne.posts('/v1/voice').length === 1, 'env ready');
  assert.equal((await envOne.inst.voiceSnapshot()).hasOpenRouterKey, true);

  // Sidecar listing OpenRouter in live.choices without hasKey: true must NOT falsely report hasOpenRouterKey: true
  const noKeyChoices = setup(t, {
    voice: { ...READY, ai: { kind: 'subscription', provider: 'nlc' } },
    env: {},
  });
  noKeyChoices.live.choices = [{ kind: 'key', provider: 'openrouter', label: 'OpenRouter API key' }];
  await noKeyChoices.inst.start();
  await until(() => noKeyChoices.posts('/v1/voice').length === 1, 'noKeyChoices ready');
  const noKeySnap = await noKeyChoices.inst.voiceSnapshot();
  assert.equal(noKeySnap.hasOpenRouterKey, false, 'live.choices entry without hasKey: true must not imply key exists');
  const noKeyHtml = await page({}, noKeySnap);
  assert.match(noKeyHtml, /<select id="os-ai"[^>]*data-has-openrouter-key="false"/);
});

test('Settings AI switcher saves key:openrouter immediately when key exists, keeps Change key accessible, and prompts when no key exists', async () => {
  const vm = require('node:vm');
  const appSource = fs.readFileSync(path.join(__dirname, '../../lib/nlc-node/ui/app.js'), 'utf8');

  // Verify rendered HTML exposes data-has-openrouter-key and Change key button in the right states
  const activeWithKey = await page({}, { settings: { ...READY, ai: { kind: 'key', provider: 'openrouter' } }, needsKey: false, hasOpenRouterKey: true });
  assert.match(activeWithKey, /<select id="os-ai"[^>]*data-has-openrouter-key="true"/);
  assert.match(activeWithKey, /data-action="opensky-change-key">Change key<\/button>/);

  const nlcWithKey = await page({}, { settings: { ...READY, ai: { kind: 'subscription', provider: 'nlc' } }, needsKey: false, hasOpenRouterKey: true });
  assert.match(nlcWithKey, /<select id="os-ai"[^>]*data-has-openrouter-key="true"/);
  assert.doesNotMatch(nlcWithKey, /data-action="opensky-change-key"/);

  const nlcWithoutKey = await page({}, { settings: { ...READY, ai: { kind: 'subscription', provider: 'nlc' } }, needsKey: false, hasOpenRouterKey: false });
  assert.match(nlcWithoutKey, /<select id="os-ai"[^>]*data-has-openrouter-key="false"/);
  assert.doesNotMatch(nlcWithoutKey, /data-action="opensky-change-key"/);

  // Fallback without explicit hasOpenRouterKey: NLC subscription with live.choices (no hasKey) and needsKey: false must stay false
  const nlcFallbackNoKey = await page({}, {
    settings: { ...READY, ai: { kind: 'subscription', provider: 'nlc' } },
    needsKey: false,
    choices: [{ kind: 'key', provider: 'openrouter', label: 'OpenRouter API key' }],
  });
  assert.match(nlcFallbackNoKey, /<select id="os-ai"[^>]*data-has-openrouter-key="false"/);

  const activeMissingKey = await page({}, { settings: { ...READY, ai: { kind: 'key', provider: 'openrouter' } }, needsKey: true, hasOpenRouterKey: false });
  assert.match(activeMissingKey, /<select id="os-ai"[^>]*data-has-openrouter-key="false"/);
  assert.doesNotMatch(activeMissingKey, /data-action="opensky-change-key"/);

  // Execute real app.js in a minimal DOM harness to verify live event handling
  function runAppHarness({ hasOpenRouterKey, initialAi }) {
    const listeners = {};
    const posts = [];
    let currentAi = initialAi;
    let keyExists = hasOpenRouterKey;

    function makeNode(id, tag, attrs = {}) {
      const node = {
        id,
        tagName: tag,
        value: '',
        hidden: false,
        focused: false,
        parentElement: null,
        attrs: { ...attrs },
        getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
        setAttribute(name, val) { this.attrs[name] = String(val); },
        focus() { this.focused = true; document.activeElement = this; },
        blur() { this.focused = false; if (document.activeElement === this) document.activeElement = null; },
        closest(sel) {
          if (sel === '[data-action]' && this.attrs['data-action']) return this;
          return null;
        },
        classList: { add() {}, remove() {}, toggle() {} },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        contains() { return false; },
      };
      return node;
    }

    const keyRow = makeNode('os-key-row', 'DIV');
    keyRow.hidden = true;
    const osKey = makeNode('os-key', 'INPUT');
    osKey.hidden = true;
    osKey.parentElement = keyRow;

    const osOnline = makeNode('os-online', 'P');
    osOnline.hidden = initialAi !== 'key:openrouter';
    const osNone = makeNode('os-none', 'P');
    osNone.hidden = true;

    const osAi = makeNode('os-ai', 'SELECT', {
      'data-opensky': 'ai',
      'data-has-openrouter-key': keyExists ? 'true' : 'false',
    });
    osAi.value = currentAi;

    const changeKeyBtn = makeNode('os-change-key', 'BUTTON', { 'data-action': 'opensky-change-key' });

    const appEl = makeNode('app', 'MAIN');
    appEl.addEventListener = (type, fn) => {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    };
    const toastEl = makeNode('toast', 'DIV');
    const toastTextEl = makeNode('toast-text', 'SPAN');
    const toastUndoEl = makeNode('toast-undo', 'BUTTON');
    toastUndoEl.addEventListener = () => {};

    const byId = {
      app: appEl,
      toast: toastEl,
      'toast-text': toastTextEl,
      'toast-undo': toastUndoEl,
      'os-ai': osAi,
      'os-key': osKey,
      'os-online': osOnline,
      'os-none': osNone,
    };

    const document = {
      activeElement: null,
      visibilityState: 'visible',
      body: { classList: { add() {}, remove() {} } },
      hasFocus: () => true,
      querySelector: () => null,
      getElementById: (id) => byId[id] || null,
      addEventListener: () => {},
      createElement: () => ({ content: { querySelector: () => null }, getContext: () => ({ measureText: () => ({}) }) }),
    };

    let webviewListener = null;
    const windowObj = {
      addEventListener: () => {},
      dispatchEvent: () => {},
      chrome: { webview: { addEventListener: (_, fn) => { webviewListener = fn; }, postMessage: (msg) => { if (msg === 'key' && webviewListener) webviewListener({ data: 'key:test-key' }); } } },
      webkit: null,
    };

    const fetchFn = async (url, opts = {}) => {
      if (opts.method === 'POST' && url === '/v1/window/skydive/voice') {
        const body = JSON.parse(opts.body);
        posts.push(body);
        if (body.ai) currentAi = body.ai;
        if (body.aiKey) keyExists = true;
        osAi.value = currentAi;
        osAi.setAttribute('data-has-openrouter-key', keyExists ? 'true' : 'false');
        osKey.hidden = true;
        keyRow.hidden = true;
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (url === '/v1/window/view') {
        return { ok: true, text: async () => `<div data-ai="${currentAi}" data-has-key="${keyExists}"></div>` };
      }
      return { ok: true, json: async () => ({ ok: true }), text: async () => '' };
    };

    const sandbox = {
      window: windowObj,
      document,
      location: { hash: '', pathname: '/window' },
      history: { replaceState: () => {} },
      sessionStorage: { getItem: () => '', setItem: () => {} },
      fetch: fetchFn,
      setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(ms, 5)); if (t.unref) t.unref(); return t; },
      clearTimeout,
      Date,
      Number,
      String,
      Promise,
      CustomEvent: function CustomEvent(name) { this.type = name; },
    };
    vm.runInNewContext(appSource, sandbox);

    const emitChange = (target) => {
      for (const fn of listeners.change || []) fn({ target });
    };
    const emitClick = (target) => {
      for (const fn of listeners.click || []) fn({ target });
    };
    return { posts, osAi, osKey, keyRow, osOnline, changeKeyBtn, emitChange, emitClick };
  }

  // 1a: Key already exists -> switch key:openrouter -> subscription:nlc -> key:openrouter saves immediately without prompting
  const withKey = runAppHarness({ hasOpenRouterKey: true, initialAi: 'key:openrouter' });
  await new Promise((r) => setTimeout(r, 20));
  withKey.osAi.value = 'subscription:nlc';
  withKey.emitChange(withKey.osAi);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(withKey.posts, [{ ai: 'subscription:nlc' }]);

  withKey.osAi.value = 'key:openrouter';
  withKey.emitChange(withKey.osAi);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(withKey.posts, [{ ai: 'subscription:nlc' }, { ai: 'key:openrouter' }], 'must immediately save key:openrouter when key already exists');
  assert.equal(withKey.osKey.hidden, true, 'key input must remain hidden when reusing existing key');

  // Clicking Change key opens the key input and allows replacing the key
  withKey.emitClick(withKey.changeKeyBtn);
  assert.equal(withKey.keyRow.hidden, false, 'Change key must unhide the key row');
  assert.equal(withKey.osKey.hidden, false, 'Change key must unhide the key input');
  assert.equal(withKey.osKey.focused, true, 'Change key must focus the key input');
  assert.equal(withKey.osKey.getAttribute('data-ai'), 'key:openrouter');
  withKey.osKey.value = 'sk-or-replaced-999999';
  withKey.emitChange(withKey.osKey);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(withKey.posts.at(-1), { ai: 'key:openrouter', aiKey: 'sk-or-replaced-999999' });

  // 1b: No key exists -> selecting key:openrouter opens the key input and does NOT blindly save without a key
  const noKey = runAppHarness({ hasOpenRouterKey: false, initialAi: 'subscription:nlc' });
  await new Promise((r) => setTimeout(r, 20));
  noKey.osAi.value = 'key:openrouter';
  noKey.emitChange(noKey.osAi);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(noKey.posts, [], 'must not save key:openrouter without a key when none is configured');
  assert.equal(noKey.osOnline.hidden, false);
  assert.equal(noKey.keyRow.hidden, false);
  assert.equal(noKey.osKey.hidden, false);
  assert.equal(noKey.osKey.focused, true);
});
