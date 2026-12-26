'use strict';
// OpenSky's voice files come only when somebody sets up voice. A real little HTTP server and a real zip; the OpenSky app is a stand-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createSpeechFetch, readSpeechPin, speechDir } = require('../../lib/nlc-node/opensky-speech.cjs');
const { skydiveDescriptor } = require('../../lib/nlc-node/modules/skydive.cjs');
const { createWindow } = require('../../lib/nlc-node/window.cjs');
const { normalizeVoice } = require('../../lib/nlc-node/opensky-voice.cjs');
const { writeSkydiveConfig } = require('../../lib/nlc-node/skydive-config.cjs');
const { tarProgram } = require('../../lib/nlc-node/archive-tool.cjs');
const { fetchSkydive } = require('../../scripts/nlc-node/fetch-skydive.cjs');
const { checkAndUpdateSkydive, readInstalledMarker } = require('../../lib/nlc-node/skydive-install.cjs');

const temp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'os-speech-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 })); return d; };
const until = async (check, what) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error(`never happened: ${what}`); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// A small package in a real zip, and the pin that names it.
function pack(t, mark = 'one') {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'in', 'models'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'in', 'index.cjs'), `module.exports = '${mark}';\n`);
  fs.writeFileSync(path.join(dir, 'in', 'models', 'model.bin'), crypto.randomBytes(400000));
  execFileSync(tarProgram(process.platform), process.platform === 'win32' ? ['-a', '-cf', path.join(dir, 'p.zip'), '-C', path.join(dir, 'in'), 'index.cjs', 'models'] : ['--format=zip', '-cf', path.join(dir, 'p.zip'), '-C', path.join(dir, 'in'), 'index.cjs', 'models'], { windowsHide: true });
  const bytes = fs.readFileSync(path.join(dir, 'p.zip'));
  return { bytes, pin: { file: `speech-${mark}.zip`, size: bytes.length, sha256: sha(bytes) } };
}

// `plan` says what each request in turn gets: 'ok', 'cut' (half, then the line drops), 'whole' (ignores Range), 'gone', 'hang'.
async function server(t, bytes, plan = []) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const how = plan.shift() || 'ok';
    const from = Number((/bytes=(\d+)-/.exec(req.headers.range || '') || [])[1] || 0);
    seen.push({ url: req.url, from });
    if (how === 'gone') { res.writeHead(404); return res.end(); }
    const start = how === 'whole' ? 0 : from;
    const body = bytes.subarray(start);
    res.writeHead(start ? 206 : 200, { 'content-length': body.length });
    if (how === 'cut' || how === 'hang') { res.write(body.subarray(0, Math.floor(body.length / 2)), () => { if (how === 'cut') setTimeout(() => res.destroy(), 30); }); return undefined; }
    return res.end(body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { seen, origin: `http://127.0.0.1:${srv.address().port}` };
}
const quick = (t, pin, origins, more = {}) => { const stateRoot = temp(t); return { stateRoot, speech: createSpeechFetch({ stateRoot, pin, platform: process.platform, origins: () => origins, waitsMs: [5, 5, 5], swapReleaseDelayMs: 0, ...more }) }; };
const partSize = (stateRoot) => { const d = path.join(stateRoot, 'opensky-speech'); const f = fs.readdirSync(d).find((n) => n.endsWith('.part')); return f ? fs.statSync(path.join(d, f)).size : 0; };

test('fetched, checked and unpacked once; nothing is left over', async (t) => {
  const { bytes, pin } = pack(t);
  const s = await server(t, bytes);
  const { stateRoot, speech } = quick(t, pin, [s.origin]);
  assert.equal(speech.ready(), false);
  assert.equal(await speech.start(), true);
  assert.equal(speech.ready(), true);
  assert.equal(speech.status(), null);
  assert.ok(fs.existsSync(path.join(speechDir(stateRoot), 'models', 'model.bin')));
  assert.deepEqual(fs.readdirSync(path.join(stateRoot, 'opensky-speech')).sort(), ['current', 'installed.json']);
  assert.equal(s.seen[0].url, `/downloads/nlc-skydive/current/${pin.file}`);
  assert.equal(await speech.start(), true);
  assert.equal(s.seen.length, 1);
});

test('a broken connection goes on from what arrived; a server that ignores that starts again', async (t) => {
  const { bytes, pin } = pack(t);
  for (const plan of [['cut'], ['cut', 'whole']]) {
    const s = await server(t, bytes, [...plan]);
    const { speech } = quick(t, pin, [s.origin]);
    assert.equal(await speech.start(), true, plan.join());
    assert.equal(s.seen[0].from, 0);
    assert.ok(s.seen[1].from > 0 && s.seen[1].from < pin.size, 'asked for the rest only');
  }
});

test('a line that goes quiet is dropped and taken up again', async (t) => {
  const { bytes, pin } = pack(t);
  const s = await server(t, bytes, ['hang']);
  const { speech } = quick(t, pin, [s.origin], { stallMs: 150 });
  assert.equal(await speech.start(), true);
  assert.equal(s.seen.length, 2);
});

test('with no connection it says so, keeps what arrived, and the next press goes on', async (t) => {
  const { bytes, pin } = pack(t);
  let online = true;
  const s = await server(t, bytes, ['cut']);
  const fetchImpl = async (url, options) => { if (!online) throw new TypeError('fetch failed'); const res = await fetch(url, options); online = false; return res; };
  const { stateRoot, speech } = quick(t, pin, [s.origin], { fetchImpl });
  assert.equal(await speech.start(), false);
  assert.match(speech.status().say, /connection broke/);
  assert.ok(partSize(stateRoot) > 0);
  online = true;
  assert.equal(await speech.start(), true);
  assert.ok(s.seen.at(-1).from > 0);
});

test('a damaged download is removed and never unpacked', async (t) => {
  const { bytes, pin } = pack(t);
  const s = await server(t, bytes);
  const { stateRoot, speech } = quick(t, { ...pin, sha256: 'a'.repeat(64) }, [s.origin]);
  assert.equal(await speech.start(), false);
  assert.match(speech.status().say, /damaged/);
  assert.equal(s.seen.length, 2, 'tried once more, then stopped');
  assert.deepEqual(fs.readdirSync(path.join(stateRoot, 'opensky-speech')), []);
});

test('a server without the file is passed over; when none has it, it says so; a full disk too', async (t) => {
  const { bytes, pin } = pack(t);
  const none = await server(t, bytes, ['gone']);
  const has = await server(t, bytes);
  assert.equal(await quick(t, pin, [none.origin, has.origin]).speech.start(), true);
  const gone = await server(t, bytes, ['gone']);
  const missing = quick(t, pin, [gone.origin]).speech;
  assert.equal(await missing.start(), false);
  assert.match(missing.status().say, /does not have it yet/);
  const full = quick(t, pin, [has.origin], { free: () => 10 }).speech;
  assert.equal(await full.start(), false);
  assert.match(full.status().say, /free disk space/);
});

test('Stop stops, and keeps what arrived', async (t) => {
  const { bytes, pin } = pack(t);
  const s = await server(t, bytes, ['hang']);
  const { stateRoot, speech } = quick(t, pin, [s.origin]);
  const work = speech.start();
  await until(() => speech.status()?.progress > 0, 'progress');
  speech.stop();
  assert.equal(speech.status(), null);
  assert.equal(await work, false);
  assert.ok(partSize(stateRoot) > 0);
  assert.equal(await speech.start(), true);
});

function stand(t, { pin, origins, voice, speechOptions = {}, stateRoot = temp(t) }) {
  writeSkydiveConfig(stateRoot, { enabled: true, ...(voice ? { voice } : {}) });
  const seen = []; const starts = [];
  const inst = skydiveDescriptor({
    stateRoot, platform: 'win32', resolveBinary: () => 'opensky', restartDelaysMs: [10], speechPin: pin, speechOrigins: () => origins,
    speechOptions: { platform: process.platform, waitsMs: [5, 5], swapReleaseDelayMs: 0, ...speechOptions },
    spawnImpl: (_b, _a, options) => {
      const child = Object.assign(new EventEmitter(), { pid: 999999, exitCode: null, killed: false, stdout: Object.assign(new EventEmitter(), { setEncoding() {} }), stderr: null });
      const srv = http.createServer((req, res) => {
        seen.push(`${req.method} ${req.url}`);
        if (req.url === '/v1/voice/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(':\n\n'); }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, state: 'away' }));
      });
      const end = () => { if (child.exitCode !== null) return; child.exitCode = 1; srv.closeAllConnections(); srv.close(); child.emit('exit', 1); };
      child.kill = () => { child.killed = true; end(); };
      srv.listen(0, '127.0.0.1', () => child.stdout.emit('data', `NLC_SKYDIVE_READY ${JSON.stringify({ port: srv.address().port })}\n`));
      starts.push(options.env);
      return child;
    },
  }).create({});
  t.after(() => inst.stop());
  return { inst, seen, starts, stateRoot };
}

test('nothing is fetched until "Set up voice"; then the files, then the walkthrough', async (t) => {
  const { bytes, pin } = pack(t);
  const s = await server(t, bytes);
  const one = stand(t, { pin, origins: [s.origin] });
  await one.inst.start();
  assert.equal(one.starts[0].NLC_OPENSKY_SPEECH, speechDir(one.stateRoot));
  await until(async () => (await one.inst.voiceSnapshot()).offered, 'running');
  one.inst.tourSoon();
  assert.equal(s.seen.length, 0);
  assert.deepEqual(await one.inst.startTour(), { ok: true, fetching: true });
  await until(async () => (await one.inst.voiceSnapshot()).speech.arrived, 'arrived');
  assert.equal(one.seen.filter((x) => x === 'POST /v1/voice/tour').length, 0, 'no microphone opens by itself');
  assert.equal(one.starts.length, 1, 'OpenSky did not have to be restarted');
  assert.deepEqual(await one.inst.startTour(), { ok: true });
  assert.equal(one.seen.filter((x) => x === 'POST /v1/voice/tour').length, 1);
  assert.equal((await one.inst.voiceSnapshot()).speech.arrived, false);
});

test('voice set up before: the files are fetched at start, and newer ones replace them', async (t) => {
  const old = pack(t, 'one');
  const next = pack(t, 'two');
  const first = await server(t, old.bytes);
  const one = stand(t, { pin: old.pin, origins: [first.origin], voice: { on: true, setUp: true } });
  await one.inst.start();
  await until(async () => (await one.inst.voiceSnapshot()).speech.have, 'fetched at start');
  await one.inst.stop();
  const second = await server(t, next.bytes);
  const two = stand(t, { pin: next.pin, origins: [second.origin], voice: { on: true, setUp: true }, stateRoot: one.stateRoot });
  await two.inst.start();
  await until(() => fs.readFileSync(path.join(speechDir(one.stateRoot), 'index.cjs'), 'utf8').includes('two'), 'newer files');
  await until(() => two.starts.length === 2, 'OpenSky started again with them');
});

test('the window says how far it is and, plainly, when it cannot', async () => {
  const view = async (speech, voice = {}) => (await createWindow({
    grants: { list: () => [], isPaused: () => false }, actionLog: { tools: {} }, connectionState: { getState: () => 'connected' }, platform: 'win32',
    skydiveState: { getStatus: async () => ({ enabled: true, running: true, installed: true }), hasAccess: () => true, voice: async () => ({ offered: true, voices: [], notOffered: [], speech, settings: normalizeVoice(voice) }) },
  }).windowApi('GET', '/v1/window/view')).text;
  const before = await view({ have: false, size: 450045493 });
  assert.doesNotMatch(before, /data-action="opensky-setup"|opensky-speech-retry/, 'the first download is the setup wizard\u2019s');
  const going = await view({ have: false, size: 9, step: 'fetching', progress: 0.428 });
  assert.match(going, /Getting voice, 42%/);
  assert.match(going, /data-action="opensky-speech-stop"/);
  assert.doesNotMatch(going, /data-action="opensky-setup"/);
  assert.match(await view({ have: false, size: 9, step: 'waiting', progress: 0.1 }), /Waiting for internet, 10%/);
  const failed = await view({ have: false, size: 9, step: 'failed', say: 'Voice cannot be downloaded: this computer needs more free disk space.' });
  assert.match(failed, /needs more free disk space/);
  assert.doesNotMatch(await view({ have: true, arrived: true, size: 9 }), /Press Set up voice/);
  assert.match(await view({ have: false, size: 9000000 }, { on: true, setUp: true }), /data-action="opensky-speech-retry"[^>]*data-tip="Downloads 9 MB\."[^>]*>Download voice</, 'set up before, files gone: a way to get them');
  assert.doesNotMatch(await view({ have: true, size: 9 }, { on: true, setUp: true }), /Download voice/);
});

test('the pin travels with the bundled OpenSky, for Windows only, and an unfinished one stops the build', async (t) => {
  const speech = { file: 'opensky-speech-17-win32-x64.zip', size: 5, sha256: 'b'.repeat(64) };
  const nodeDir = temp(t);
  fs.mkdirSync(path.join(nodeDir, 'skydive'));
  const zip = Buffer.from('zip');
  let published = { assets: {}, speech };
  let beside = speech.size;
  const fetchImpl = async (url, options) => {
    if (options?.method === 'HEAD') return new Response(null, { headers: { 'content-length': String(beside) } });
    if (url.endsWith('manifest.json')) return new Response(JSON.stringify(published));
    return url.endsWith('.sha256') ? new Response(sha(zip)) : new Response(zip);
  };
  const pin = { version: '0.2.5', assets: { 'win32-x64': 'skydive-0.2.5-win32-x64.zip' }, speech };
  await assert.rejects(fetchSkydive('win32-x64', temp(t), { fetchImpl, pin, baseUrl: 'http://x.invalid' }), /must be an https address/);
  await fetchSkydive('win32-x64', path.join(nodeDir, 'skydive'), { fetchImpl, pin, baseUrl: 'http://127.0.0.1:9' }); // a test build
  assert.equal(readSpeechPin({ platform: 'win32', arch: 'x64', nodeDir }).file, speech.file);
  assert.equal(readSpeechPin({ platform: 'win32', arch: 'x64', nodeDir }).url, `http://127.0.0.1:9/${speech.file}`);
  const secure = temp(t);
  fs.mkdirSync(path.join(secure, 'skydive'));
  await fetchSkydive('win32-x64', path.join(secure, 'skydive'), { fetchImpl, pin, baseUrl: 'https://x.invalid/release' });
  assert.equal(readSpeechPin({ platform: 'win32', arch: 'x64', nodeDir: secure }).url, `https://x.invalid/release/${speech.file}`);
  const build = () => fetchSkydive('win32-x64', temp(t), { fetchImpl, pin, baseUrl: 'https://x.invalid/release' });
  beside = 4;
  await assert.rejects(build(), /not beside the published OpenSky release/);
  beside = speech.size;
  published = { assets: {}, speech: { ...speech, sha256: 'c'.repeat(64) } };
  await assert.rejects(build(), /not the ones/);
  published = { assets: {} };
  await assert.rejects(build(), /not the ones/);
  for (const unreadable of [{}, null]) { // no pin and nothing to compare with: a forgotten pin must not pass
    published = unreadable;
    await assert.rejects(fetchSkydive('win32-x64', temp(t), { fetchImpl, pin: { ...pin, speech: undefined }, baseUrl: 'https://x.invalid/release' }), /could not be read/);
  }
  published = { assets: {}, speech };
  await assert.rejects(fetchSkydive('win32-x64', temp(t), { fetchImpl, pin: { ...pin, speech: undefined }, baseUrl: 'https://x.invalid/release' }), /not the ones/);
  assert.equal(readSpeechPin({ platform: 'darwin', arch: 'arm64', nodeDir }), null);
  await assert.rejects(fetchSkydive('win32-x64', temp(t), { fetchImpl, pin: { ...pin, speech: { ...speech, sha256: '__SHA__' } }, baseUrl: 'http://x.invalid' }), /incomplete/);
  assert.equal(createSpeechFetch({ stateRoot: nodeDir, pin: null }), null);
});

test('a customer\'s paired server has no file: the release the build named is asked first', async (t) => {
  const { bytes, pin } = pack(t);
  const release = await server(t, bytes);
  const paired = await server(t, bytes, ['gone']);
  const { speech } = quick(t, { ...pin, url: `${release.origin}/downloads/nlc-skydive/current/${pin.file}` }, [paired.origin]);
  assert.equal(await speech.start(), true);
  assert.equal(paired.seen.length, 0);
});

test('an address that cannot be reached, breaks off or answers with a page makes way for the next', async (t) => {
  const { bytes, pin } = pack(t);
  const has = await server(t, bytes);
  const page = await server(t, Buffer.from('<html>not it</html>'));
  for (const first of ['http://127.0.0.1:1', page.origin]) {
    const { speech } = quick(t, pin, [first, has.origin]);
    assert.equal(await speech.start(), true, first);
  }
  const cut = await server(t, bytes, ['cut']);
  const quiet = await server(t, bytes, ['hang']);
  for (const first of [cut.origin, quiet.origin]) {
    const before = has.seen.length;
    const { speech } = quick(t, pin, [first, has.origin], { stallMs: 150 });
    assert.equal(await speech.start(), true);
    assert.ok(has.seen[before].from > 0, 'the next one is asked for the rest only');
  }
});

test('a failed unpacking keeps the download, and the next try does not fetch it again', async (t) => {
  const { bytes, pin } = pack(t);
  const s = await server(t, bytes);
  let broken = true;
  const runImpl = async (file, args) => { if (broken) throw new Error('no room'); execFileSync(file, args, { windowsHide: true }); };
  const { stateRoot, speech } = quick(t, pin, [s.origin], { runImpl });
  assert.equal(await speech.start(), false);
  assert.match(speech.status().say, /The download is kept/);
  assert.equal(fs.readdirSync(path.join(stateRoot, 'opensky-speech')).filter((f) => f.endsWith('.zip')).length, 1);
  broken = false;
  assert.equal(await speech.start(), true);
  assert.equal(s.seen.length, 1);
});

test('failed newer files leave the old ones, and there is a button that asks again', async (t) => {
  const page = async (speech) => (await createWindow({
    grants: { list: () => [], isPaused: () => false }, actionLog: { tools: {} }, connectionState: { getState: () => 'connected' }, platform: 'win32',
    skydiveState: { getStatus: async () => ({ enabled: true, running: true, installed: true }), hasAccess: () => true, voice: async () => ({ offered: true, voices: [], notOffered: [], speech, settings: normalizeVoice({ on: true, setUp: true }) }) },
  }).windowApi('GET', '/v1/window/view')).text;
  const shown = await page({ have: true, size: 9, step: 'failed', say: 'Voice is not downloaded yet.' });
  assert.match(shown, /data-action="opensky-speech-retry"[^>]*>Update voice</);
  assert.doesNotMatch(shown, /data-action="opensky-setup"/, 'the walkthrough is not started again for this');
  const old = pack(t, 'one');
  const next = pack(t, 'two');
  const first = await server(t, old.bytes);
  const one = stand(t, { pin: old.pin, origins: [first.origin], voice: { on: true, setUp: true } });
  await one.inst.start();
  await until(async () => (await one.inst.voiceSnapshot()).speech.have, 'first');
  await one.inst.stop();
  const second = await server(t, next.bytes, ['gone']);
  const two = stand(t, { pin: next.pin, origins: [second.origin], voice: { on: true, setUp: true }, stateRoot: one.stateRoot });
  await two.inst.start();
  await until(async () => (await two.inst.voiceSnapshot()).speech.step === 'failed', 'failed');
  assert.equal((await two.inst.voiceSnapshot()).speech.have, true);
  assert.equal(two.inst.retrySpeech().ok, true);
  await until(() => fs.readFileSync(path.join(speechDir(one.stateRoot), 'index.cjs'), 'utf8').includes('two'), 'newer files');
});

test('OpenSky updating itself brings the names of its voice files, or is not installed', async (t) => {
  const bundled = pack(t, 'one');
  const newer = pack(t, 'two');
  const app = temp(t);
  fs.writeFileSync(path.join(app, 'Skydive.exe'), 'x');
  execFileSync(tarProgram(process.platform), process.platform === 'win32' ? ['-a', '-cf', path.join(app, '..', `${path.basename(app)}.zip`), '-C', app, 'Skydive.exe'] : ['--format=zip', '-cf', path.join(app, '..', `${path.basename(app)}.zip`), '-C', app, 'Skydive.exe'], { windowsHide: true });
  const zipFile = path.join(app, '..', `${path.basename(app)}.zip`);
  t.after(() => fs.rmSync(zipFile, { force: true }));
  const zip = fs.readFileSync(zipFile);
  const manifest = { version: '0.2.6', assets: { 'win32-x64': { url: 'skydive.zip', sha256: sha(zip) } } };
  const fetchImpl = async (url) => (url.endsWith('manifest.json') ? new Response(JSON.stringify(manifest)) : new Response(zip));
  const stateRoot = temp(t);
  const update = () => checkAndUpdateSkydive({ stateRoot, manifestUrl: 'https://x.invalid/manifest.json', platform: 'win32', arch: 'x64', fetchImpl, requireSpeech: true, swapReleaseDelayMs: 0, runImpl: async (file, args) => { execFileSync(file, args, { windowsHide: true }); } });
  assert.equal((await update()).status, 'no-voice-files');
  assert.equal(readInstalledMarker(stateRoot), null);
  manifest.speech = newer.pin;
  assert.equal((await update()).status, 'updated');
  assert.deepEqual(readInstalledMarker(stateRoot).speech, newer.pin);
  const s = await server(t, newer.bytes);
  const one = stand(t, { pin: bundled.pin, origins: [s.origin], voice: { on: true, setUp: true }, stateRoot });
  await one.inst.start();
  await until(async () => (await one.inst.voiceSnapshot()).speech.have, 'the files of the newer OpenSky');
  assert.equal(s.seen[0].url, `/downloads/nlc-skydive/current/${newer.pin.file}`);
  assert.match(fs.readFileSync(path.join(speechDir(stateRoot), 'index.cjs'), 'utf8'), /two/);
});
