'use strict';
// The Node window gets its local key from the launcher, and a window without a working key repairs itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { createNodeApp } = require('../../lib/nlc-node/app.cjs');
const { createWindowOpener, HANDOFF_FILE, LAUNCHER_FILE } = require('../../lib/nlc-node/window-open.cjs');
const { renewPrivateToken, restrictStateFolder } = require('../../lib/nlc-node/local-state.cjs');

const ROOT = path.join(__dirname, '..', '..');
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));

test('nothing served without the key contains the key, and without it the window can neither be read nor changed', async () => {
  const stateRoot = tmp('window-key-state-');
  const app = createNodeApp({
    stateRoot, nodeDir: tmp('window-key-node-'), homeDir: tmp('window-key-home-'), env: {}, platform: 'win32',
    installRaeaImpl: null, installSkydiveImpl: async () => ({ status: 'none' }), skydiveOptions: { resolveBinary: () => '' },
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
  });
  await app.start();
  try {
    const base = `http://127.0.0.1:${app.localEndpoint().port}`;
    const key = fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim();
    for (const route of ['/', '/?x=1', '/window', '/window/app.js', '/window/window.css', '/window/tokens.css', '/health', '/v1/window/state']) {
      const res = await fetch(base + route);
      const text = await res.text();
      assert.equal(text.includes(key), false, `${route} must not contain the key`);
      assert.equal(/nlc-key/.test(text), false, `${route} must not name a key`);
    }
    assert.equal((await fetch(`${base}/`)).status, 200);
    const change = (headers) => fetch(`${base}/v1/window/skydive/settings`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"autoAllow":true}' });
    assert.equal((await fetch(`${base}/v1/window/view`)).status, 401);
    assert.equal((await change({})).status, 401);
    assert.equal((await change({ authorization: `Bearer ${key}` })).status, 200, 'the window itself still works with the key');
  } finally {
    await app.stop();
  }
});

test('both launchers give the key as a message, only to the page of the running Node, and read it before the port', () => {
  const windows = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/windows/launcher.cpp'), 'utf8');
  const mac = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/macos/Launcher.swift'), 'utf8');
  for (const source of [windows, mac]) assert.doesNotMatch(source, /#k=/);
  assert.match(windows, /key = windowKey\(\);\s+const std::wstring url = windowUrl\(\);[\s\S]{0,400}ownPage\) sender->PostWebMessageAsString/);
  assert.match(windows, /settingsView->add_WebMessageReceived\([\s\S]{0,500}giveKeyToPage\(sender, args\)[\s\S]{0,200}reopenPage\(sender\)/);
  assert.match(windows, /static std::wstring windowUrl\(\) \{[\s\S]{0,300}recordedNodeIsRunning/);
  assert.match(windows, /if \(!clickedAgain && runHost\(L"--open-window"\)\) \{ browserTriedAt = GetTickCount64\(\);[^\n]*return; \}\s+const int choice = MessageBoxW/, 'a second click soon after offers WebView2');
  assert.match(mac, /let key = windowKey\(\), let url = windowURL\(\) else \{ return \}[\s\S]{0,500}origin\.host == "127\.0\.0\.1", origin\.port == url\.port else[\s\S]{0,250}in: message\.frameInfo/);
  assert.match(mac, /func windowURL\(\) -> URL\? \{[\s\S]{0,200}processIsAlive\(record\.pid\)/);
  assert.match(mac, /let asking = message\.webView[\s\S]{0,120}let inSettings = asking != nil && asking === settingsView[\s\S]{0,1500}asking\?\.evaluateJavaScript\("window\.nlcNode && window\.nlcNode\('key:\\\(key\)'\)"/);
});

// The page's own script, with a stand-in for the launcher around it.
function openPage({ base, launcher = null, hash = '' }) {
  const seen = { sent: [], posted: [], address: `/${hash}` };
  const app = { innerHTML: '', note: '', classList: { toggle() {}, add() {}, remove() {} }, contains: () => false, addEventListener() {},
    querySelector(what) { return what === '.note' ? { set textContent(text) { app.note = text; } } : null; } };
  const other = { addEventListener() {}, classList: { add() {}, remove() {} } };
  const timers = [];
  const winListeners = {};
  let listener = null;
  const window = {
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => { winListeners[type] = (winListeners[type] || []).filter((f) => f !== fn); },
    dispatchEvent: (ev) => { for (const fn of (winListeners[ev.type] || [])) fn(ev); },
  };
  if (launcher) window.chrome = { webview: { addEventListener: (_, fn) => { listener = fn; }, postMessage: (text) => { seen.posted.push(text); launcher(text, (data) => listener({ data })); } } };
  const context = {
    window, navigator: { userAgent: 'Windows Safari/1' }, location: { hash, pathname: '/' }, history: { replaceState: (a, b, to) => { seen.address = to; } },
    document: { body: { classList: { add() {}, remove() {} } }, visibilityState: 'visible', hasFocus: () => true, querySelector: () => null, querySelectorAll: () => [], getElementById: (id) => (id === 'app' ? app : other), addEventListener() {}, activeElement: null },
    AbortController: typeof AbortController !== 'undefined' ? AbortController : undefined,
    TextDecoder: typeof TextDecoder !== 'undefined' ? TextDecoder : undefined,
    setInterval: (fn) => { timers.push(fn); }, clearTimeout, setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 60)),
    fetch: (to, init) => { seen.sent.push([to, (init.headers || {}).Authorization || '']); return fetch(base + to, { ...init, headers: { ...init.headers, ...(init.method === 'POST' ? { origin: base } : {}) } }); },
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'lib/nlc-node/ui/app.js'), 'utf8'), context);
  return { app, seen, tick: () => Promise.all((winListeners['nlc-node-refresh'] || []).map((fn) => fn())) };
}
const until = async (check) => { for (let i = 0; i < 100 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20)); assert.ok(check()); };
// Launchers for the tests. One reports itself, as the real ones do, one goes without a word, and one hangs.
const RUNDLL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'); // by its full path
const reports = (stateRoot, note) => (file) => { note(file); fs.writeFileSync(path.join(stateRoot, LAUNCHER_FILE), JSON.stringify({ window: 2, pid: process.pid })); return { pid: process.pid, exited: new Promise(() => {}), end: () => note('ended') }; };
const goesAway = (note) => (file) => { note(file); return { pid: 999999, exited: Promise.resolve(), end: () => note('ended') }; };
const hangs = (note) => (file) => { note(file); return { pid: 999999, exited: new Promise(() => {}), end: () => note('ended') }; };
async function startNode(stateRoot, started = []) {
  const app = createNodeApp({
    stateRoot, nodeDir: tmp('window-page-node-'), homeDir: tmp('window-page-home-'), env: {}, platform: 'win32',
    installRaeaImpl: null, installSkydiveImpl: async () => ({ status: 'none' }), skydiveOptions: { resolveBinary: () => '' },
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    windowOpenOptions: { exists: () => true, stop: async () => { started.push('stop'); }, startImpl: (file, args) => { started.push([file, ...args].join(' ')); }, launchImpl: reports(stateRoot, (file) => { started.push(file); }) },
  });
  await app.start();
  return { app, base: `http://127.0.0.1:${app.localEndpoint().port}`, key: fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim() };
}

test('the page works with a key from its launcher, and sends nothing more to the port once its Node is gone', async () => {
  const stateRoot = tmp('window-page-');
  const node = await startNode(stateRoot);
  try {
    const page = openPage({ base: node.base, launcher: (text, reply) => { if (text === 'key') reply(`key:${node.key}`); } });
    await until(() => page.app.innerHTML.includes('Shared folders') || page.app.innerHTML.includes('class="view main"'));
    assert.deepEqual(page.seen.sent[0], ['/v1/window/view', `Bearer ${node.key}`]);
    await node.app.stop();
    await page.tick();
    await until(() => /starting again/.test(page.app.note));
    const before = page.seen.sent.length;
    await page.tick();
    await page.tick();
    assert.equal(page.seen.sent.length, before, 'nothing is sent to a port that another program could take');
    assert.ok(page.seen.posted.filter((text) => text === 'reopen').length >= 2, 'the launcher is asked to load the window again');
  } finally {
    await node.app.stop().catch(() => {});
  }
});

test('the OpenSky modal page (#opensky) receives its key over launcher IPC and stays silent without one', async () => {
  const stateRoot = tmp('window-modal-');
  const node = await startNode(stateRoot);
  try {
    const page = openPage({ base: node.base, hash: '#opensky', launcher: (text, reply) => { if (text === 'key') reply(`key:${node.key}`); } });
    await until(() => page.seen.sent.some(([to, auth]) => to === '/v1/window/view' && auth === `Bearer ${node.key}`));
    assert.equal(page.seen.address, '/', 'hash is cleared after modalPage detection');
    assert.equal(page.seen.posted.includes('key'), true, 'modal requests key from launcher');
    const unauth = openPage({ base: node.base, hash: '#opensky', launcher: null });
    await until(() => /opening/i.test(unauth.app.note));
    assert.equal(unauth.seen.sent.some(([to]) => to === '/v1/window/events' || to.startsWith('/v1/window/')), false, 'no authenticated or SSE requests without key');
  } finally {
    await node.app.stop().catch(() => {});
  }
});

test('a page whose launcher has a newer key asks once more; one that keeps getting refused does not go round in circles', async () => {
  const started = [];
  const node = await startNode(tmp('window-renew-'), started);
  try {
    const keys = ['old-key', node.key];
    const page = openPage({ base: node.base, launcher: (text, reply) => { if (text === 'key') reply(`key:${keys.shift()}`); } });
    await until(() => page.seen.sent.filter(([to]) => to === '/v1/window/view').length === 2 && page.app.innerHTML !== '');
    assert.equal(page.app.note, '');
    const wrong = openPage({ base: node.base, launcher: (text, reply) => { if (text === 'key') reply('key:always-wrong'); } });
    await until(() => /own window\. Open NLC Node from its icon near the clock\./.test(wrong.app.note));
    assert.equal(wrong.seen.sent.filter(([to]) => to === '/v1/window/view').length, 1);
    assert.equal(started.length, 2, 'the launcher that could not help was replaced once');
  } finally { await node.app.stop(); }
});

test('a window that got no key at first gets it by itself later, without a restart of the Node or the launcher', async () => {
  const started = [];
  const stateRoot = tmp('window-late-');
  const node = await startNode(stateRoot, started);
  fs.writeFileSync(path.join(stateRoot, LAUNCHER_FILE), JSON.stringify({ window: 2, pid: process.pid }));
  try {
    let asked = 0;
    // The first request is never answered; a later one is.
    const page = openPage({ base: node.base, launcher: (text, reply) => { if (text === 'key' && ++asked > 2) reply(`key:${node.key}`); } });
    await until(() => /Opening/.test(page.app.note));
    await page.tick();
    assert.equal(page.app.innerHTML.includes('Shared folders'), false, 'the second request went unanswered too');
    await page.tick();
    await until(() => page.app.innerHTML.includes('Shared folders'));
    assert.deepEqual(started, [], 'a slow launcher is neither restarted nor replaced by the browser');
    // The first request is answered, but only after the page stopped waiting for it.
    let late = null;
    const slow = openPage({ base: node.base, launcher: (text, reply) => { if (text === 'key' && !late) late = reply; } });
    await until(() => slow.app.note !== '');
    late(`key:${node.key}`);
    await until(() => slow.app.innerHTML.includes('Shared folders'));
    // A key that was refused does not start it all again.
    const wrong = openPage({ base: node.base, launcher: (text, reply) => { if (text === 'key') reply('key:always-wrong'); } });
    await until(() => wrong.app.note !== '');
    const before = wrong.seen.sent.length;
    for (let i = 0; i < 3; i += 1) await wrong.tick();
    assert.equal(wrong.seen.sent.slice(before).filter(([to]) => to !== '/window/open').length, 0);
  } finally { await node.app.stop(); }
});

test('it is never said that a browser opened when none did', async () => {
  const none = opener({ platform: 'linux', startImpl: async () => false });
  assert.equal(await none.made.openInBrowser(), false);
  assert.equal(fs.existsSync(path.join(none.stateRoot, HANDOFF_FILE)), false, 'and the code is taken back');
  const missing = opener({ platform: 'linux', startImpl: undefined });
  if (process.platform === 'win32') assert.equal(await missing.made.openInBrowser(), false, 'there is no xdg-open here');
});

test('in the browser a one-time code opens the window; the key is in no address, no file and no command line', async () => {
  const stateRoot = tmp('window-browser-');
  const started = [];
  const node = await startNode(stateRoot, started);
  try {
    const { run } = require('../../lib/nlc-node/runtime.cjs');
    assert.deepEqual(await run({ argumentsList: ['--open-window'], stateRoot }), { ok: true });
    const file = path.join(stateRoot, HANDOFF_FILE);
    const text = fs.readFileSync(file, 'utf8');
    const code = /#c=([\w-]+)/.exec(text)[1];
    assert.equal(text.includes(node.key), false);
    assert.equal(started.join().includes(node.key) || started.join().includes(code), false);
    const trade = (value, origin) => fetch(`${node.base}/window/key`, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify({ code: value }) });
    for (const origin of ['', 'null', 'https://example.com', node.base.replace('127.0.0.1', 'localhost')]) assert.equal((await trade(code, origin)).status, 403, `origin "${origin}"`);
    assert.equal((await trade('x'.repeat(code.length), node.base)).status, 403);
    const page = openPage({ base: node.base, hash: `#c=${code}` });
    await until(() => page.app.innerHTML !== '');
    assert.equal(page.seen.address, '/', 'the code leaves the address at once');
    assert.equal(page.app.note, '');
    assert.equal(fs.existsSync(file), false, 'the file goes when the code is used');
    assert.equal((await trade(code, node.base)).status, 403, 'and the code never works again');
  } finally { await node.app.stop(); }
  const { askRunningNode } = require('../../lib/nlc-node/window-open.cjs');
  assert.equal(await askRunningNode(stateRoot), false, 'no Node is running');
});

function opener(over = {}) {
  const stateRoot = tmp('window-open-');
  const calls = [];
  let clock = 0;
  const made = createWindowOpener({
    stateRoot, nodeDir: path.join('C:', 'nlc'), platform: 'win32', port: () => 4455, now: () => clock,
    exists: () => true, stop: async (file) => { calls.push(['stop', file]); }, startImpl: (file, args) => { calls.push(['start', file, ...args]); }, launchImpl: reports(stateRoot, (file) => { calls.push(['start', file]); }), launchMs: 300, codeMs: 40, ...over,
  });
  return { made, calls, stateRoot, wait: (ms) => { clock += ms; } };
}
const launcher = path.join('C:', 'nlc', 'NLC Node.exe');

test('a browser tab without a key brings up the launcher; an old launcher is replaced by the one on disk', async () => {
  const tab = opener();
  assert.deepEqual(await tab.made.open({}), { ok: true });
  assert.deepEqual(tab.calls, [['stop', launcher], ['start', launcher]], 'an older one would only show its keyless window');
  const old = opener();
  assert.deepEqual(await old.made.open({ inLauncher: true }), { ok: true });
  assert.deepEqual(old.calls, [['stop', launcher], ['start', launcher]]);
  const beside = opener();
  fs.writeFileSync(path.join(beside.stateRoot, LAUNCHER_FILE), JSON.stringify({ window: 2, pid: process.pid }));
  await beside.made.open({});
  assert.deepEqual(beside.calls, [['start', launcher]], 'a current one is only asked to show itself');
});

test('a launcher is replaced once in the life of the Node, then the browser is used, and not without end', async () => {
  const one = opener({ launchImpl: goesAway(() => {}) });
  assert.deepEqual(await one.made.open({ inLauncher: true }), { ok: true }, 'the new launcher found another one and went, so the browser opens');
  one.wait(16000);
  assert.deepEqual(await one.made.open({ inLauncher: true }), { ok: true }, 'asked again at once: the same answer');
  assert.equal(one.calls.filter(([, what]) => what === RUNDLL).length, 1, 'and no second page');
  const answers = [];
  for (let i = 0; i < 6; i += 1) { one.wait(31000); answers.push((await one.made.open({ inLauncher: true })).ok); }
  assert.deepEqual(answers, [true, true, true, false, false, false], 'three, then one more, and after that one in two minutes');
  one.wait(31000);
  assert.equal((await one.made.open({ inLauncher: true })).ok, true);
  assert.equal(one.calls.filter(([what]) => what === 'stop').length, 1);
  assert.deepEqual(one.calls.at(-1), ['start', RUNDLL, 'url.dll,FileProtocolHandler', path.join(one.stateRoot, HANDOFF_FILE)]);
});

test('a launcher that already knows how to hand over the key is not restarted; a computer without one gets the browser', async () => {
  const current = opener();
  fs.writeFileSync(path.join(current.stateRoot, LAUNCHER_FILE), JSON.stringify({ window: 2, pid: process.pid }));
  assert.deepEqual(await current.made.open({ inLauncher: true }), { ok: false }, 'it may only be slow');
  assert.equal(current.calls.length, 0);
  current.wait(16000);
  assert.deepEqual(await current.made.open({ inLauncher: true, again: true }), { ok: true });
  assert.equal(current.calls[0][1], RUNDLL);
  const none = opener({ exists: () => false });
  assert.deepEqual(await none.made.open({}), { ok: true });
  assert.equal(none.calls[0][1], RUNDLL);
  const file = path.join(none.stateRoot, HANDOFF_FILE);
  const code = /#c=([\w-]+)/.exec(fs.readFileSync(file, 'utf8'))[1];
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(fs.existsSync(file), false, 'the file goes when its time is over');
  assert.equal(none.made.redeem(code), false, 'and so does the code');
});

test('asking for the window gives back only yes or no, and web sites are refused', async () => {
  const stateRoot = tmp('window-ask-');
  const started = [];
  const app = createNodeApp({
    stateRoot, nodeDir: tmp('window-ask-node-'), homeDir: tmp('window-ask-home-'), env: {}, platform: 'win32',
    installRaeaImpl: null, installSkydiveImpl: async () => ({ status: 'none' }), skydiveOptions: { resolveBinary: () => '' },
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    windowOpenOptions: { exists: () => true, stop: async () => {}, startImpl: () => {}, launchImpl: reports(stateRoot, (file) => { started.push(file); }) },
  });
  await app.start();
  try {
    const base = `http://127.0.0.1:${app.localEndpoint().port}`;
    const ask = (headers) => fetch(`${base}/window/open`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
    assert.equal((await ask({})).status, 403);
    assert.equal((await ask({ origin: 'null' })).status, 403);
    assert.equal((await ask({ origin: 'https://example.com' })).status, 403);
    assert.equal((await fetch(`${base}/window/open`)).status, 403, 'only POST');
    assert.equal(started.length, 0);
    const res = await ask({ origin: base });
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(started.length, 1);
  } finally {
    await app.stop();
  }
});

const access = (target) => {
  const rules = execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-Item -LiteralPath $env:F -Force).GetAccessControl("Access").GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }; [Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8', env: { ...process.env, F: target } }).trim().split(/\r?\n/);
  const me = rules.pop();
  return rules.map((who) => (who === me ? 'me' : who)).sort();
};

test('only this person can open the Node folder, with everything already in it, and every start makes a new key', () => {
  const stateRoot = tmp('window-token-');
  fs.mkdirSync(path.join(stateRoot, 'webview2'));
  const earlier = path.join(stateRoot, 'webview2', 'Session Storage');
  fs.writeFileSync(earlier, 'x');
  if (process.platform === 'win32') execFileSync('icacls.exe', [stateRoot, '/grant', '*S-1-5-32-545:(OI)(CI)RX'], { stdio: 'ignore' });
  assert.equal(restrictStateFolder(stateRoot), true);
  const first = renewPrivateToken(stateRoot);
  const second = renewPrivateToken(stateRoot);
  assert.notEqual(first, second);
  assert.equal(fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim(), second);
  assert.equal(restrictStateFolder(stateRoot), true, 'and it stays right');
  assert.deepEqual(fs.readdirSync(stateRoot).sort(), ['token', 'webview2']);
  for (const target of [stateRoot, path.join(stateRoot, 'token'), earlier]) {
    if (process.platform === 'win32') assert.deepEqual(access(target), ['S-1-5-18', 'me'], target);
  }
  if (process.platform !== 'win32') assert.equal(fs.statSync(stateRoot).mode & 0o777, 0o700);
});

test('the built-in Administrator, whom Windows writes as LA, is known as the owner of the folder, and only where it is the one signed in', () => {
  const { namesOnlyOwner } = require('../../lib/nlc-node/local-state.cjs');
  const list = (...names) => `folder\r\nD:PAI${names.map((name) => `(A;OICI;FA;;;${name})`).join('')}\r\n`;
  const person = 'S-1-5-21-1-2-3-1001';
  const admin = 'S-1-5-21-1-2-3-500';
  assert.equal(namesOnlyOwner(list('LA', 'SY'), admin), true);
  assert.equal(namesOnlyOwner(list(person, 'SY'), person), true);
  assert.equal(namesOnlyOwner(list('LA', 'SY'), person), false);
  assert.equal(namesOnlyOwner(list('LA', 'SY', 'BU'), admin), false);
  assert.equal(namesOnlyOwner(list('LA', person), admin), false);
  assert.equal(namesOnlyOwner(list('LA', 'SY').replace('PAI', 'AI'), admin), false);
});

test('the last port is gone before a new key exists, so a new key never goes to an old port', async () => {
  const stateRoot = tmp('window-order-');
  fs.writeFileSync(path.join(stateRoot, 'endpoint.json'), '{"host":"127.0.0.1","port":4455}');
  const order = [];
  const ready = fs.writeFileSync;
  fs.writeFileSync = function (file, text, ...rest) { if (/"starting"/.test(String(text))) order.push('says starting'); return ready.call(fs, file, text, ...rest); };
  const watch = (name) => { const real = fs[name]; fs[name] = function (...args) { const p = String(args[name === 'renameSync' ? 1 : 0]); if (/(endpoint\.json|token)$/.test(p)) order.push(`${name} ${path.basename(p)}`); return real.apply(fs, args); }; return () => { fs[name] = real; }; };
  const undo = [watch('unlinkSync'), watch('renameSync')];
  let node;
  try { node = await startNode(stateRoot); } finally { undo.forEach((fn) => fn()); fs.writeFileSync = ready; }
  await node.app.stop();
  assert.deepEqual(order.slice(0, 4), ['unlinkSync endpoint.json', 'says starting', 'renameSync token', 'renameSync endpoint.json']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateRoot, 'ready.json'), 'utf8')).state, 'stopped');
});

test('what already talks to the Node carries on when the Node starts again with a new key: hooks, Doorbell, watchdog and the OpenSky tools', async () => {
  const { requestNode } = require('../../packages/nlc-central-transport/plugs/plug-client.cjs');
  const { invokeLocalTool } = require('../../lib/nlc-node/opensky-mcp.cjs');
  const stateRoot = tmp('window-carry-');
  const nodeDir = tmp('window-carry-node-');
  const homeDir = tmp('window-carry-home-');
  const packet = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'x' } });
  let old = 'a'.repeat(43);
  fs.writeFileSync(path.join(stateRoot, 'token'), `${old}\n`);
  for (let round = 1; round <= 2; round += 1) {
    const app = createNodeApp({
      stateRoot, nodeDir, homeDir, env: {}, platform: 'win32', installRaeaImpl: null, installSkydiveImpl: async () => ({ status: 'none' }), skydiveOptions: { resolveBinary: () => '' },
      centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [], execute: async () => ({ exitCode: 0, stdout: packet }) },
    });
    await app.start();
    try {
      assert.equal((await requestNode('/v1/ports', { stateRoot })).status, 200, 'plugs');
      assert.equal((await requestNode('/v1/watchdog/status', { stateRoot })).status, 200, 'watchdog');
      assert.equal((await requestNode('/v1/doorbell/unregister', { stateRoot, method: 'POST', body: { agentId: 'nobody' } })).status !== 401, true, 'Doorbell');
      const hook = await requestNode('/v1/lifecycle', { stateRoot, method: 'POST', body: { plug: 'codex', port: 'SessionStart', input: { hook_event_name: 'SessionStart' } } });
      assert.equal(hook.status, 200, 'Central hook');
      const tool = JSON.stringify(await invokeLocalTool({ stateRoot, tool: 'skydive_status' }));
      assert.match(tool, /requires an NLC App pairing/, 'the OpenSky tools reach the Node and get its own answer');
      const stale = await fetch(`http://127.0.0.1:${app.localEndpoint().port}/v1/window/state`, { headers: { authorization: `Bearer ${old}` } });
      assert.equal(stale.status, 401, 'the old key no longer opens anything');
      old = fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim();
    } finally {
      await app.stop();
    }
  }
});

test('after a replacement there is exactly one way in, whatever the new launcher does', async () => {
  const browser = (calls) => calls.filter((one) => one[0] === 'start' && one[1] === RUNDLL).length;
  const good = opener({ stop: async () => 'ended' });
  assert.equal((await good.made.open({ inLauncher: true })).ok, true);
  assert.equal(browser(good.calls), 0, 'it reports itself: no browser page beside it');
  for (const said of ['none', 'unsure', '', 'ended']) {
    const missed = [];
    const one = opener({ stop: async () => said, launchImpl: goesAway((what) => missed.push(what)) });
    assert.equal((await one.made.open({ inLauncher: true })).ok, true, said);
    assert.deepEqual([missed, browser(one.calls)], [[launcher], 1], `${said}: an old one was missed, so the new one went: the browser`);
  }
  const notes = [];
  const slow = opener({ stop: async () => 'ended', launchImpl: hangs((what) => notes.push(what)) });
  assert.equal((await slow.made.open({ inLauncher: true })).ok, true);
  assert.deepEqual([notes, browser(slow.calls)], [[launcher, 'ended'], 1], 'one that says nothing is ended by its handle, so it cannot turn up later');
  const left = opener({ stop: async () => 'left' });
  assert.equal((await left.made.open({ inLauncher: true })).ok, true);
  assert.deepEqual([left.calls.length, browser(left.calls)], [1, 1], 'ours did not go: no second one is started');
  // Another user's copy, or one that could not be checked, costs nobody their own launcher.
  const icon = opener({ stop: async () => 'unsure' });
  assert.equal((await icon.made.open({ inLauncher: true })).ok, true);
  assert.deepEqual([icon.calls, browser(icon.calls)], [[['start', launcher]], 0]);
  // Asked twice at once, only one of them opens something.
  let go;
  const twice = opener({ stop: () => new Promise((resolve) => { go = resolve; }) });
  const first = twice.made.open({ inLauncher: true });
  twice.wait(20000);
  const second = twice.made.open({});
  go('ended');
  assert.deepEqual([await first, await second], [{ ok: true }, { ok: true }], 'both get the one answer');
  twice.wait(16000);
  assert.equal((await twice.made.open({})).ok, true);
  assert.deepEqual([twice.calls.length, browser(twice.calls)], [2, 0], 'who asks 16 seconds later gets the same launcher, brought forward');
});

test('pages that ask together, and a window that never gets its key, end with one way in', async () => {
  const pages = (calls) => calls.filter((one) => one[1] === RUNDLL).length;
  // An old launcher that was missed shows its own window, and that asks too, beside the tab that asked first.
  const missed = opener({ stop: async () => 'unsure', launchImpl: goesAway(() => {}) });
  assert.equal((await missed.made.open({})).ok, true);
  for (const later of [3000, 16000]) { missed.wait(later); assert.equal((await missed.made.open({ inLauncher: true })).ok, true); }
  assert.equal(pages(missed.calls), 1, 'one browser page, not two');
  // A tab that asks later, while the launcher that reported itself still runs, brings that one forward.
  const runs = opener({ stop: async () => 'ended' });
  await runs.made.open({ inLauncher: true });
  runs.wait(60000);
  assert.equal((await runs.made.open({})).ok, true);
  assert.deepEqual([runs.calls.length, pages(runs.calls)], [2, 0]);
  // The new launcher's own window gets no key: told to wait once, then the browser, whatever was asked just before.
  const keyless = opener({ stop: async () => 'ended' });
  await keyless.made.open({});
  keyless.wait(3000);
  assert.equal((await keyless.made.open({ inLauncher: true })).ok, false, 'that a launcher opened does not help its own window');
  keyless.wait(16000);
  assert.equal((await keyless.made.open({ inLauncher: true, again: true })).ok, true);
  assert.equal(pages(keyless.calls), 1);
  // Pages used up the browser before, and now the launcher fails: the browser is the only way in, so it opens all the same.
  let there = false;
  const used = opener({ exists: () => there, stop: async () => 'ended', launchImpl: goesAway(() => {}) });
  for (let i = 0; i < 3; i += 1) { assert.equal((await used.made.open({})).ok, true); used.wait(31000); }
  there = true;
  assert.equal((await used.made.open({})).ok, true);
  assert.equal(pages(used.calls), 4);
});

test('whoever asks gets something that is open now: the launcher may have gone, hidden its window, or hang', async () => {
  const pages = (calls) => calls.filter((one) => one[1] === RUNDLL).length;
  // It reported itself and has gone since.
  const died = opener({ stop: async () => 'ended' });
  await died.made.open({});
  fs.writeFileSync(path.join(died.stateRoot, LAUNCHER_FILE), JSON.stringify({ window: 2, pid: 999999 }));
  died.wait(3000);
  assert.equal((await died.made.open({})).ok, true);
  assert.equal(pages(died.calls), 1, 'it no longer runs: the browser');
  // Its window went away because somebody clicked elsewhere.
  const hidden = opener({ stop: async () => 'ended' });
  await hidden.made.open({});
  hidden.wait(3000);
  assert.equal((await hidden.made.open({})).ok, true);
  assert.deepEqual([hidden.calls.at(-1), pages(hidden.calls)], [['start', launcher], 0], 'brought forward');
  // Another copy runs and hangs: the second one says so with its own code.
  const hangsNow = opener({ launchImpl: () => ({ pid: 999999, exited: Promise.resolve(3), end() {} }) });
  fs.writeFileSync(path.join(hangsNow.stateRoot, LAUNCHER_FILE), JSON.stringify({ window: 2, pid: process.pid }));
  assert.equal((await hangsNow.made.open({})).ok, true);
  assert.equal(pages(hangsNow.calls), 1);
  const answers = opener({ launchImpl: () => ({ pid: 999999, exited: Promise.resolve(0), end() {} }) });
  fs.writeFileSync(path.join(answers.stateRoot, LAUNCHER_FILE), JSON.stringify({ window: 2, pid: process.pid }));
  assert.equal((await answers.made.open({})).ok, true);
  assert.equal(pages(answers.calls), 0);
  const windows = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/windows/launcher.cpp'), 'utf8');
  assert.match(windows, /EXIT_TRAY_SILENT = 3;/);
  assert.match(windows, /if \(tray == nullptr \|\| !SendMessageTimeoutW\(tray, WM_NULL, 0, 0, SMTO_ABORTIFHUNG, 5000, &answer\)\) return EXIT_TRAY_SILENT;[\s\S]{0,260}PostMessageW\(tray, WM_SHOW_NODE_WINDOW/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'installer/nlc-node/macos/Launcher.swift'), 'utf8'), /popover\.isShown \{ popover\.performClose/);
});

test('many requests in a row start the launcher once, and a second copy that fails does not count', async () => {
  const many = opener({ stop: async () => 'ended' });
  for (let i = 0; i < 100; i += 1) { assert.equal((await many.made.open({})).ok, true); many.wait(10); }
  assert.equal(many.calls.filter((one) => one[1] === launcher).length, 1);
  many.wait(3000);
  await many.made.open({});
  assert.equal(many.calls.filter((one) => one[1] === launcher).length, 2, 'later it comes forward again');
  for (const code of [1, 3221225477, null, new Error('refused')]) {
    const failed = opener({ launchImpl: () => ({ pid: 999999, exited: Promise.resolve(code), end() {} }) });
    fs.writeFileSync(path.join(failed.stateRoot, LAUNCHER_FILE), JSON.stringify({ window: 2, pid: process.pid }));
    assert.equal((await failed.made.open({})).ok, true);
    assert.deepEqual(failed.calls.map((one) => one[1]), [RUNDLL], String(code));
  }
});

test('an old window cannot use up the wait of the new one, and a window without a key is not sent back to itself', async () => {
  const pages = (calls) => calls.filter((one) => one[1] === RUNDLL).length;
  const stopped = [];
  const one = opener({ stop: () => new Promise((resolve) => stopped.push(resolve)) });
  const tab = one.made.open({});
  const old = [one.made.open({ inLauncher: true }), one.made.open({ inLauncher: true, again: true })]; // of the window that is being replaced
  stopped[0]('ended');
  assert.equal((await tab).ok, true);
  assert.deepEqual((await Promise.all(old)).map((out) => out.ok), [false, false]);
  one.wait(3000);
  assert.equal((await one.made.open({ inLauncher: true })).ok, false, 'the new window still has its own time to wait');
  assert.equal(pages(one.calls), 0, 'nothing beside the working launcher');
  // Pages used up the browser, and the running launcher's window has no key.
  const used = opener({ exists: () => false });
  for (let i = 0; i < 3; i += 1) { await used.made.open({}); used.wait(31000); }
  fs.writeFileSync(path.join(used.stateRoot, LAUNCHER_FILE), JSON.stringify({ window: 2, pid: process.pid }));
  assert.equal((await used.made.open({ inLauncher: true })).ok, false);
  used.wait(16000);
  assert.equal((await used.made.open({ inLauncher: true, again: true })).ok, true);
  used.wait(31000);
  assert.equal((await used.made.open({ inLauncher: true, again: true })).ok, false, 'but once in two minutes');
  assert.equal(pages(used.calls), 4);
});

test('a launcher whose report could not be written writes it again, and the Node still counts it', async () => {
  const windows = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/windows/launcher.cpp'), 'utf8');
  const mac = fs.readFileSync(path.join(ROOT, 'installer/nlc-node/macos/Launcher.swift'), 'utf8');
  assert.match(windows, /if \(!reported\) reported = recordWindowState\(L"launcher\.json"/);
  assert.match(windows, /case WM_TIMER:\s+reportLauncher\(\);/);
  assert.match(windows, /written == text\.size\(\)/);
  assert.match(mac, /func reportLauncher\(\) \{[\s\S]{0,260}catch \{\s+DispatchQueue\.main\.asyncAfter\(deadline: \.now\(\) \+ 2\) \{ reportLauncher\(\) \}/);
  const calls = [];
  const late = opener({ stop: async () => 'ended', launchMs: 1500, startImpl: (file) => { calls.push(file); }, launchImpl: () => {
    fs.writeFileSync(path.join(late.stateRoot, LAUNCHER_FILE), '{"window":2,'); // half of it, then all of it
    setTimeout(() => fs.writeFileSync(path.join(late.stateRoot, LAUNCHER_FILE), JSON.stringify({ window: 2, pid: process.pid })), 500);
    return { pid: process.pid, exited: new Promise(() => {}), end: () => calls.push('ended') };
  } });
  assert.equal((await late.made.open({ inLauncher: true })).ok, true);
  assert.deepEqual(calls, []);
});

test('a real program that is started as the launcher counts only when it reports itself', { skip: process.platform !== 'win32' }, async (t) => {
  const { launch } = require('../../lib/nlc-node/window-open.cjs');
  const dir = tmp('launch-');
  const script = path.join(dir, 'report.cjs');
  fs.writeFileSync(script, "if (process.env.T_REPORT) { require('fs').writeFileSync(process.env.T_REPORT, JSON.stringify({ window: 2, pid: process.pid })); setTimeout(() => {}, 30000); } else process.exit(0);");
  const launched = [];
  const run = async (report) => {
    const calls = [];
    const one = opener({ stop: async () => 'ended', launchMs: 10000, startImpl: (file) => { calls.push(file); }, exists: () => true,
      launchImpl: () => {
        const before = [process.env.NODE_OPTIONS, process.env.T_REPORT];
        process.env.NODE_OPTIONS = `--require ${JSON.stringify(script.replace(/\\/g, '/'))}`;
        if (report) process.env.T_REPORT = path.join(one.stateRoot, LAUNCHER_FILE); else delete process.env.T_REPORT;
        try { const child = launch(process.execPath); launched.push(child); return child; } finally {
          for (const [name, value] of [['NODE_OPTIONS', before[0]], ['T_REPORT', before[1]]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
        }
      } });
    assert.equal((await one.made.open({ inLauncher: true })).ok, true);
    return calls;
  };
  t.after(() => launched.forEach((child) => child.end()));
  assert.deepEqual(await run(true), []);
  assert.deepEqual(await run(false), [RUNDLL]);
  const missing = opener({ stop: async () => 'none', launchImpl: () => launch(path.join(dir, 'missing.exe')) });
  assert.equal((await missing.made.open({})).ok, true);
  assert.equal(missing.calls[0][1], RUNDLL, 'one that cannot be started leads to the browser');
  // A damaged file is refused by the system at once, in another way than a missing one, and only after the old launcher was ended.
  const damaged = path.join(dir, 'damaged.exe');
  fs.writeFileSync(damaged, 'not a program');
  assert.throws(() => launch(damaged));
  const refused = opener({ stop: async () => 'ended', launchImpl: () => launch(damaged) });
  assert.equal((await refused.made.open({ inLauncher: true })).ok, true);
  assert.deepEqual(refused.calls.map((one) => one[1]), [RUNDLL]);
});

test('an old launcher is ended only when it runs from this installation\'s exact file; one of the same name elsewhere stays', { skip: process.platform !== 'win32' }, async (t) => {
  const { stopLauncher } = require('../../lib/nlc-node/window-open.cjs');
  const { spawn } = require('node:child_process');
  const copy = () => { const file = path.join(tmp('launcher-'), 'NLC Node.exe'); fs.copyFileSync(process.execPath, file); return file; };
  const start = (file) => { const child = spawn(file, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true }); child.gone = new Promise((resolve) => child.on('exit', resolve)); t.after(() => child.kill()); return child; };
  const [ours, theirs] = [copy(), copy()];
  assert.notEqual(await stopLauncher(ours, 'win32'), 'ended', 'none is running');
  const [mine, other] = [start(ours), start(theirs)];
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.match(await stopLauncher(ours, 'win32'), /^(?:ended|unsure)$/);
  await mine.gone;
  assert.equal(other.exitCode, null);
  assert.equal(other.signalCode, null);
});

// The real script decides here; only the programs it looks at are made up. PowerShell takes a function before a command of the same name.
test('on Windows: what cannot be checked, what does not go, another user and several copies at once', { skip: process.platform !== 'win32' }, () => {
  const { STOP_WINDOWS } = require('../../lib/nlc-node/window-open.cjs');
  const ours = 'C:\\nlc\\NLC Node.exe';
  const decide = (copies) => {
    const made = `
$script:ended = @(); $copies = $env:T_COPIES | ConvertFrom-Json
function Get-Process { foreach ($c in $copies) {
  $o = New-Object psobject -Property @{ Id = $c.id; Path = $c.path; HasExited = [bool]$c.exited; Stays = [bool]$c.stays; Denied = [bool]$c.denied }
  $o | Add-Member ScriptProperty Handle { if ($this.Denied) { throw 'denied' }; 1 }
  $o | Add-Member ScriptMethod Kill { $script:ended += $this.Id; if ($this.Stays) { throw 'denied' } }
  $o | Add-Member ScriptMethod WaitForExit { param($ms) -not $this.Stays }
  $o } }
function Get-CimInstance { param($Class, $Filter) $id = [int]($Filter -replace '\\D'); $c = $copies | Where-Object { $_.id -eq $id }; New-Object psobject -Property @{ ExecutablePath = $c.seen; Id = $id } }
function Invoke-CimMethod { param($InputObject, $MethodName) $c = $copies | Where-Object { $_.id -eq $InputObject.Id }; New-Object psobject -Property @{ Sid = $(if ($c.user -eq 'me') { [Security.Principal.WindowsIdentity]::GetCurrent().User.Value } else { $c.user }) } }
`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `${made}${STOP_WINDOWS}\n"ended:$($script:ended -join ',')"`],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, NLC_LAUNCHER: ours, T_COPIES: JSON.stringify(copies) } });
    return out.trim().split(/\r?\n/);
  };
  const mine = { id: 1, path: ours, seen: ours, user: 'me' };
  assert.deepEqual(decide([mine]), ['ended', 'ended:1']);
  assert.deepEqual(decide([{ ...mine, path: null, seen: null, denied: true }]), ['unsure', 'ended:'], 'run as administrator');
  assert.deepEqual(decide([{ ...mine, seen: null }]), ['unsure', 'ended:'], 'no path');
  assert.deepEqual(decide([{ ...mine, user: null }]), ['unsure', 'ended:'], 'no user');
  assert.deepEqual(decide([{ ...mine, user: 'S-1-5-21-9' }]), ['none', 'ended:'], 'another user');
  assert.deepEqual(decide([{ ...mine, seen: 'C:\\other\\NLC Node.exe' }]), ['none', 'ended:'], 'the number belongs to another program by now');
  assert.deepEqual(decide([{ ...mine, exited: true }]), ['none', 'ended:']);
  assert.deepEqual(decide([{ ...mine, stays: true }]), ['left', 'ended:1'], 'it does not go');
  assert.deepEqual(decide([mine, { ...mine, id: 2, user: 'S-1-5-21-9' }]), ['ended', 'ended:1'], 'another user beside it changes nothing');
  assert.deepEqual(decide([{ ...mine, id: 2, stays: true }, mine]), ['left', 'ended:2,1'], 'a later one does not hide it');
  assert.deepEqual(decide([{ ...mine, id: 2, denied: true, path: null }, mine]), ['unsure', 'ended:1']);
});

// The Mac's script runs here against made-up system objects. That the real ones behave like these only a Mac can show.
test('on a Mac: the same decisions, and the installer uses the same script with a time limit', () => {
  const { STOP_MAC } = require('../../lib/nlc-node/window-open.cjs');
  const ours = '/Users/me/NLC Node.app/Contents/MacOS/NLC Node';
  const decide = (copies) => {
    const asked = [];
    const apps = copies.map((c) => ({
      terminated: Boolean(c.gone), processIdentifier: c.id, bundleIdentifier: c.bundle || 'com.nlc.node',
      executableURL: { isNil: () => c.path === null, path: c.path },
      get terminate() { asked.push(`quit ${c.id}`); if (!c.stubborn) this.terminated = true; return undefined; },
      get forceTerminate() { asked.push(`force ${c.id}`); if (!c.stays) this.terminated = true; return undefined; },
    }));
    const context = {
      ObjC: { import() {}, unwrap: (value) => value },
      $: {
        NSWorkspace: { sharedWorkspace: { runningApplications: { count: apps.length, objectAtIndex: (i) => apps[i] } } },
        NSRunLoop: { currentRunLoop: { runUntilDate() {} } }, NSDate: { dateWithTimeIntervalSinceNow() {} },
      },
      Application: { currentApplication: () => ({ doShellScript: (line) => {
        if (line === '/usr/bin/id -u') return '501';
        const c = copies.find((one) => line === `/bin/ps -o uid= -p ${one.id}`);
        if (c.goes) apps[copies.indexOf(c)].terminated = true;
        if (c.user === null) throw new Error('no such process');
        return `  ${c.user || 501}`;
      } }) },
    };
    return [vm.runInNewContext(`${STOP_MAC}\nrun([${JSON.stringify(ours)}])`, context), ...asked];
  };
  const mine = { id: 1, path: ours };
  assert.deepEqual(decide([]), ['none']);
  assert.deepEqual(decide([mine]), ['ended', 'quit 1']);
  assert.deepEqual(decide([{ ...mine, stubborn: true }]), ['ended', 'quit 1', 'force 1']);
  assert.deepEqual(decide([{ ...mine, stubborn: true, stays: true }]), ['left', 'quit 1', 'force 1']);
  assert.deepEqual(decide([{ ...mine, user: 502 }]), ['none'], 'another user');
  assert.deepEqual(decide([{ ...mine, user: null }]), ['unsure'], 'no user');
  assert.deepEqual(decide([{ ...mine, goes: true, user: 501 }]), ['none'], 'gone by itself, so its number says nothing');
  assert.deepEqual(decide([{ ...mine, path: null }]), ['unsure'], 'no path');
  assert.deepEqual(decide([{ ...mine, path: null, bundle: 'com.other' }, { ...mine, path: '/Applications/Other' }]), ['none']);
  assert.deepEqual(decide([{ ...mine, id: 2, stubborn: true, stays: true }, mine]), ['left', 'quit 2', 'force 2', 'quit 1'], 'a later one does not hide it');
  assert.ok(!STOP_MAC.includes("'"), 'it stands between single quotes in the installer');
  for (const dir of ['installer/nlc-node/one-line', 'ui/lib/node-install']) {
    const text = fs.readFileSync(path.join(ROOT, dir, 'install.sh'), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(text.includes(`osascript -l JavaScript -e '${STOP_MAC.replace(/\r\n/g, '\n')}' "$LAUNCHER" >/dev/null 2>&1 &`), dir);
  }
});

test('the installers open the launcher and never put a local address into a browser', () => {
  for (const dir of ['installer/nlc-node/one-line', 'ui/lib/node-install']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, dir, 'install.ps1'), 'utf8'), /Start-Process "http:\/\/127/);
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, dir, 'install.sh'), 'utf8'), /open "http:\/\/127/);
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, dir, 'install.sh'), 'utf8'), /-H "Authorization/, 'the key is not on a command line');
  }
});
