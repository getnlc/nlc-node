'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startTry, onlyOne, stillRunning, edgeWindow } = require('../../scripts/nlc-node/opensky-try/try.cjs');
const { VOICE_DEFAULTS } = require('../../lib/nlc-node/opensky-voice.cjs');
const { readSkydiveConfig } = require('../../lib/nlc-node/skydive-config.cjs');

const until = async (check, what) => { for (let i = 0; i < 200; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error(`never happened: ${what}`); };

async function begin(t, { stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'os-try-')), leftMark = false } = {}) {
  const copy = path.join(stateRoot, 'copy');
  const mark = path.join(copy, 'resources', 'microphone-allowed');
  fs.mkdirSync(path.dirname(mark), { recursive: true });
  if (leftMark) fs.writeFileSync(mark, '');
  const starts = [];
  const seen = [];
  const spawnImpl = (file, args, options) => {
    const child = Object.assign(new EventEmitter(), { pid: 999999, exitCode: null, killed: false, stdout: Object.assign(new EventEmitter(), { setEncoding() {} }), stderr: null });
    const app = http.createServer((req, res) => {
      let text = '';
      req.on('data', (c) => { text += c; });
      req.on('end', () => {
        seen.push([`${req.method} ${req.url}`, text && JSON.parse(text), fs.existsSync(mark), Date.now()]);
        if (child.silent) return;
        if (req.url === '/v1/voice/tour' && JSON.parse(text).stop) child.say({ type: 'tour', done: true, heard: false }); // as the real one does
        if (req.url === '/v1/voice/events') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(':\n\n'); child.say = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, state: 'away', microphone: 'ready', speech: 'ready', ai: {}, voices: [], choices: [{ kind: 'local', label: 'On this computer' }, { kind: 'subscription', provider: 'chatgpt', label: 'My ChatGPT plan' }, { kind: 'none', label: 'None' }] }));
      });
    });
    child.fall = () => { if (child.exitCode !== null) return; child.exitCode = 1; app.close(); app.closeAllConnections(); child.emit('exit', 1); };
    child.kill = () => { child.killed = true; child.fall(); };
    app.listen(0, '127.0.0.1', () => child.stdout.emit('data', `NLC_SKYDIVE_READY ${JSON.stringify({ port: app.address().port })}\n`));
    starts.push({ file, args, env: options.env, child, marked: fs.existsSync(mark) });
    return child;
  };
  let address = '';
  let close;
  const running = await startTry({
    stateRoot, opensky: path.join(copy, 'OpenSky.exe'), speech: 'C:\\try\\speech', spawnImpl, platform: 'win32',
    exitMs: 300, env: { PATH: 'x', NLC_SKYDIVE_TOKEN: 'installed', NLC_ANYTHING: '1', OPENSKY_X: '1', CODEX_HOME: 'C:\\Users\\me\\own' },
    showWindow: (to) => { address = to; return new Promise((resolve) => { close = resolve; }); },
  });
  t.after(async () => { await running.end(); });
  const base = address.replace(/\/$/, '').split('/#')[0];
  const ask = (method, url, body, key) => fetch(base + url, { method, headers: { origin: base, 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const here = () => new Promise((resolve) => { const request = http.request(`${base}/window/here`, { method: 'POST', headers: { origin: base } }, (response) => { response.on('error', () => {}); response.resume(); resolve(request); }); request.on('error', () => {}); request.end(); });
  const redeem = async () => {
    const html = await (await ask('GET', '/')).text();
    assert.equal(/nlc-key/.test(html), false, 'page must never embed nlc-key');
    const code = (address.match(/#c=([^&]+)/) || [])[1] || '';
    if (!code) return '';
    const res = await ask('POST', '/window/key', { code });
    const data = await res.json();
    return data.key || '';
  };
  return { running, mark, starts, seen, stateRoot, address, ask, redeem, here, close: () => close() };
}

test('the try shows only OpenSky, starts it apart from the installed one, and nothing else of NLC Node answers', async (t) => {
  const one = await begin(t);
  assert.deepEqual(one.starts[0].args, ['--nlc-managed', '--no-self-update', `--user-data-dir=${path.join(one.stateRoot, 'OpenSky')}`]);
  const { env } = one.starts[0];
  assert.deepEqual([env.NLC_ANYTHING, env.OPENSKY_X, env.NLC_OPENSKY_SPEECH, env.PATH], [undefined, undefined, 'C:\\try\\speech', 'x']);
  assert.notEqual(env.NLC_SKYDIVE_TOKEN, 'installed');
  const holder = Number(env.NLC_OPENSKY_STARTER);
  assert.doesNotThrow(() => process.kill(holder, 0), 'the program it watches is there');
  t.after(async () => until(() => { try { process.kill(holder, 0); return false; } catch { return true; } }, 'the end of the program OpenSky watches'));
  assert.equal(env.NLC_OPENSKY_NO_SIGNIN, '1', 'it never starts a login');
  assert.equal(JSON.parse(env.NLC_OPENSKY_VOICE).on, false, 'the microphone stays closed until voice is set up');
  const key = await one.redeem();
  assert.ok(key);
  await until(async () => (await (await one.ask('GET', '/v1/window/view', null, key)).text()).includes('Set up voice'), 'the button');
  const view = await (await one.ask('GET', '/v1/window/view', null, key)).text();
  assert.match(view, /OpenSky with voice<\/span>/);
  assert.match(view, /\u201cSet up voice\u201d turns on your microphone\.<br>Close this window to end\./);
  assert.doesNotMatch(view, /installed OpenSky/);
  assert.doesNotMatch(view, /class="notice/);
  assert.match(await (await one.ask('GET', '/')).text(), /<title>Try OpenSky with voice<\/title>/);
  assert.match(await (await one.ask('GET', '/window/window.css')).text(), /\.folders-section, .*display: none/);
  for (const [method, url] of [['POST', '/v1/window/folders/add'], ['POST', '/v1/window/pair'], ['POST', '/v1/window/skydive/update'], ['POST', '/v1/window/skydive/toggle'], ['POST', '/v1/window/skydive/settings'], ['POST', '/v1/window/skydive/key'], ['GET', '/v1/window/state'], ['POST', '/v1/skydive/local-call'], ['POST', '/mcp']]) {
    assert.equal((await one.ask(method, url, method === 'POST' ? {} : null, key)).status, 404, url);
  }
  const written = fs.readdirSync(one.stateRoot, { recursive: true }).map((name) => path.join(one.stateRoot, name)).filter((file) => fs.statSync(file).isFile());
  for (const file of written) for (const secret of [key, env.NLC_SKYDIVE_TOKEN]) assert.equal(fs.readFileSync(file, 'utf8').includes(secret), false, file);
});

test('"Set up voice" begins the walkthrough, a fallen OpenSky comes back, and the microphone mark is there only for those moments', async (t) => {
  const one = await begin(t, { leftMark: true });
  const none = () => assert.equal(fs.existsSync(one.mark), false);
  assert.equal(one.starts[0].marked, false, 'a mark left behind is taken away before OpenSky starts');
  none();
  const key = await one.redeem();
  await until(async () => (await (await one.ask('POST', '/v1/window/skydive/setup', {}, key)).json()).ok, 'the walkthrough');
  assert.ok(one.seen.some(([at, body]) => at === 'POST /v1/voice/tour' && body.from === 'hello'));
  assert.ok(one.seen.filter(([at, body]) => at === 'POST /v1/voice/tour' && body.from).every(([, , marked]) => marked));
  assert.ok(one.seen.filter(([at, body]) => at !== 'POST /v1/voice/tour' && at.startsWith('POST')).every(([, , marked]) => !marked));
  none();
  const during = await (await one.ask('GET', '/v1/window/view', null, key)).text();
  assert.equal(during.includes('turns on your microphone'), during.includes('data-action="opensky-setup"'), 'the line is there only with its button');
  assert.doesNotMatch(during, /to start\./, 'the walkthrough tells the name itself');
  assert.equal((await (await one.ask('POST', '/v1/window/skydive/voice', { size: 'large' }, key)).json()).ok, true);
  // The ChatGPT plan is not to be had by a click before it was agreed to aloud.
  const view = async (from, its) => (await from.ask('GET', '/v1/window/view', null, its)).text();
  assert.equal((await (await one.ask('POST', '/v1/window/skydive/voice', { ai: 'subscription' }, key)).json()).ok, false);
  await one.running.inst.updateSettings({ voice: { on: true, setUp: true } });
  assert.doesNotMatch(await view(one, key), /My ChatGPT|Turn on voice|turns on your microphone/);
  one.starts.at(-1).child.say({ type: 'tour', done: true, heard: true });
  await until(async () => /Say \u201cHey OpenSky\u201d to start\.<br>Close this window to end\./.test(await view(one, key)), 'what to say');
  assert.equal((await (await one.ask('POST', '/v1/window/skydive/voice', { callSign: 'Hello <b>you' }, key)).json()).ok, false, 'a name that cannot be said aloud');
  assert.equal((await (await one.ask('POST', '/v1/window/skydive/voice', { callSign: 'Hey Jasmine' }, key)).json()).ok, true);
  assert.match(await view(one, key), /Say \u201cHey Jasmine\u201d to start/, 'the chosen name');
  await until(() => one.starts.at(-1).child.exitCode === null, 'running');
  const before = one.starts.length;
  one.starts.at(-1).child.fall();
  await until(() => one.starts.length > before, 'its return');
  assert.equal(one.starts.at(-1).marked, true, 'someone who turned voice on in this try is heard again');
  await until(() => !fs.existsSync(one.mark), 'the end of the mark');
  await one.ask('POST', '/v1/window/skydive/voice', { voice: 'off' }, key);
  none();
  await one.ask('POST', '/v1/window/skydive/voice', { voice: 'hadley' }, key);
  assert.ok(one.seen.some(([at, body, marked]) => at === 'POST /v1/voice' && body.on === true && marked), 'switching voice on counts too');
  none();
  await one.running.inst.changeVoice({ ai: { kind: 'subscription' } }); // what the walkthrough does after a spoken yes
  assert.match(await view(one, key), /My NLC subscription/);
  const kept = readSkydiveConfig(one.stateRoot).voice;
  assert.notDeepEqual(kept.look, VOICE_DEFAULTS.look, 'the size was kept');
  const last = one.starts.at(-1).child;
  const count = one.starts.length;
  one.close();
  await one.running.closed;
  assert.notEqual(last.exitCode, null, 'an OpenSky that does not go by itself is ended by its handle');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(one.starts.length, count, 'and does not come back');
  await assert.rejects(one.ask('GET', '/'));
  const again = await begin(t, { stateRoot: one.stateRoot });
  assert.deepEqual(readSkydiveConfig(again.stateRoot).voice, { ...kept, on: false }, 'the settings are there again, but no microphone opens by itself');
  assert.deepEqual(JSON.parse(again.starts[0].env.NLC_OPENSKY_VOICE), { ...kept, on: false }, 'and reach OpenSky');
  assert.equal(again.starts[0].marked, false);
  const next = await again.redeem();
  assert.match(await view(again, next), /data-action="opensky-setup"[^>]*>Turn on voice<[\s\S]*\u201cTurn on voice\u201d turns on your microphone/);
  assert.equal((await (await again.ask('POST', '/v1/window/skydive/setup', {}, next)).json()).ok, true);
  assert.ok(again.seen.some(([at, body, marked]) => at === 'POST /v1/voice' && body.on === true && marked));
  assert.ok(!again.seen.some(([at, body]) => at === 'POST /v1/voice/tour' && body.from), 'no second walkthrough');
  assert.equal(fs.existsSync(again.mark), false);
});

test('a second double-click starts no second copy', { skip: process.platform !== 'win32' }, async () => {
  const name = `os-try-test-${process.pid}`;
  const first = await onlyOne(name);
  assert.ok(first);
  assert.equal(await onlyOne(name), null);
  await new Promise((resolve) => first.close(resolve));
  const next = await onlyOne(name);
  assert.ok(next, 'after the first has ended it starts again');
  setTimeout(() => next.close(), 500);
  const waited = await onlyOne(name, 'ending');
  assert.equal(waited, null, 'an open try is not waited for');
  const ending = await onlyOne(name, 'ending') || await new Promise((resolve) => setTimeout(async () => resolve(await onlyOne(name, 'ending')), 700));
  setTimeout(() => ending.close(), 500);
  const after = await onlyOne(name);
  assert.ok(after, 'one that is being cleared away is waited for');
  after.close();
});

test('what still runs from the try after its end is found and left alone', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "os try 'sweep-"));
  const own = path.join(dir, 'node.exe');
  fs.copyFileSync(process.execPath, own);
  const start = (file) => { const child = spawn(file, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true }); child.gone = new Promise((resolve) => child.on('exit', resolve)); return child; };
  const mine = start(own);
  const other = start(process.execPath);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(stillRunning(dir), [mine.pid]);
  assert.equal(mine.exitCode, null);
  mine.kill();
  other.kill();
  await mine.gone;
  assert.deepEqual(stillRunning(dir), []);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('the window counts as open while an Edge with its folder runs, also after Edge started itself anew', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'os-try-window-'));
  const lock = path.join(dir, 'lockfile');
  const first = new EventEmitter();
  let closed = false;
  const window = edgeWindow('edge', dir, [], () => first)('http://127.0.0.1:1/').then(() => { closed = true; });
  fs.writeFileSync(lock, '');
  await new Promise((resolve) => setTimeout(resolve, 100));
  fs.rmSync(lock); // the first one goes, and the second one comes a second later
  first.emit('exit', 0);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  fs.writeFileSync(lock, '');
  await new Promise((resolve) => setTimeout(resolve, 3500));
  assert.equal(closed, false);
  fs.rmSync(lock);
  await window;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('listening ends the moment the window goes, long before the rest, and nothing brings it back', async (t) => {
  // In the middle of the walkthrough: its end would otherwise switch voice on.
  const one = await begin(t);
  const key = await one.redeem();
  const window = await one.here();
  await one.ask('POST', '/v1/window/skydive/setup', {}, key);
  one.starts[0].child.say({ type: 'tour', step: 'call' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const gone = Date.now();
  window.destroy();
  const told = (from, what) => from.seen.find(([at, body, , when]) => at === what && when >= gone && (what !== 'POST /v1/voice' || body.on === false));
  await until(() => ['POST /v1/voice', 'POST /v1/voice/tour', 'POST /v1/stop'].every((what) => told(one, what)), 'the word to stop');
  assert.ok(told(one, 'POST /v1/voice')[3] - gone < 700, 'Edge has not even ended yet');
  assert.equal(told(one, 'POST /v1/voice/tour')[1].stop, true);
  await until(() => one.starts[0].child.killed, 'its end by the handle');
  assert.ok(Date.now() - gone < 1000);
  await one.running.end();
  assert.ok(!one.seen.some(([at, body, , when]) => at === 'POST /v1/voice' && body.on === true && when >= gone), 'and it is not switched on again');
  assert.deepEqual([readSkydiveConfig(one.stateRoot).voice.on, readSkydiveConfig(one.stateRoot).voice.setUp], [false, false], 'a walkthrough that was cut off comes again');
  // One that does not answer is ended by its handle.
  const deaf = await begin(t);
  const its = await deaf.redeem();
  const open = await deaf.here();
  await deaf.ask('POST', '/v1/window/skydive/setup', {}, its);
  deaf.starts[0].child.silent = true;
  const at = Date.now();
  open.destroy();
  await until(() => deaf.starts[0].child.killed, 'its end');
  assert.ok(Date.now() - at < 1000);
  // Before anybody turned the microphone on, Edge may start itself anew, and a page may come back at once.
  const calm = await begin(t);
  (await calm.here()).destroy();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await calm.ask('GET', '/')).status, 200);
  const mine = await calm.redeem();
  const first = await calm.here();
  await calm.ask('POST', '/v1/window/skydive/setup', {}, mine);
  first.destroy();
  await calm.here();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await calm.ask('GET', '/')).status, 200);
  assert.equal((await fetch(`${calm.address.replace(/\/$/, '').split('/#')[0]}/window/here`, { method: 'POST', headers: { origin: 'https://example.com' } })).status, 403);
});
