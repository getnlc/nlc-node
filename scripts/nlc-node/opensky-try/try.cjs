'use strict';

// OpenSky with voice, to try beside an installed one. It shows NLC Node's own pages for OpenSky and starts and restarts one OpenSky.
// Nothing else of NLC Node runs: no Gateway, no jobs, no agent connections, no updates, no start at login.
// Closing the window ends all of it.

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const LIB = path.join(__dirname, '..', '..', '..', 'lib', 'nlc-node');
const { startLoopbackServer } = require(path.join(LIB, 'loopback-server.cjs'));
const { createWindow } = require(path.join(LIB, 'window.cjs'));
const { skydiveDescriptor } = require(path.join(LIB, 'modules', 'skydive.cjs'));
const { readSkydiveConfig, writeSkydiveConfig } = require(path.join(LIB, 'skydive-config.cjs'));
const { createAiKeyStore } = require(path.join(LIB, 'opensky-voice.cjs'));

const TITLE = 'Try OpenSky with voice';
const ALLOWED = /^(?:GET \/v1\/window\/view|POST \/v1\/window\/skydive\/(?:voice|setup|soon|closed|microphone))$/;
// Someone who has set up voice before turns it on for this try with the same one press.
const plain = (text) => String(text).replace(/[&<>"']/g, (one) => `&#${one.charCodeAt(0)};`);
const NOTE = (button, name) => `<p class="try-note">${button ? `\u201c${button}\u201d turns on your microphone.<br>` : name ? `Say \u201c${plain(name)}\u201d to start.<br>` : ''}Close this window to end.</p>`;
const TURN_ON = '<button type="button" class="btn" data-action="opensky-setup" aria-label="Turn on voice. Turns on your microphone.">Turn on voice</button>';
// The rest of NLC Node's main page has nothing behind it here, and closing the window is what switches OpenSky off.
const STYLE = `
.folders-section, .clip-bar[data-clipboard], .foot, .hdr .status, .view.activity, .clip-bar[data-skydive] .switch, .clip-bar[data-skydive] .sky-note { display: none; }
.try-note { margin: auto 0 0; padding: 12px 14px; font-size: 12px; line-height: 18px; color: var(--mute); }
`;
// The size of NLC Node's window, in the corner where the walkthrough points.
const PLACE = `
;(function () {
  resizeBy(422 - innerWidth, 372 - innerHeight);
  // The try knows by this one open request that the window is there. When the request ends, the try has gone, however that came, and
  // nobody is left to close this window. So it closes itself, and never shows a green dot that is no longer true.
  function here(last) {
    fetch('/window/here', { method: 'POST' }).then(function (r) { last = !r.ok; return r.text(); }).catch(function () {})
      .then(function () { if (last) window.close(); else setTimeout(here, 50, true); });
  }
  here(false);
  setTimeout(function () { moveTo(screen.availLeft + screen.availWidth - outerWidth - 12, screen.availTop + screen.availHeight - outerHeight - 12); }, 100);
})();
`;

// What the installed programs were started with never reaches this OpenSky.
function cleanEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(?:NLC_|OPENSKY_|SKYDIVE_|ELECTRON_)/i.test(name)));
}

// This copy opens a microphone only while it finds a mark beside it, and looks for that right before. The mark is there from the
// person's press, or from the return of an OpenSky they had turned on in this try, until OpenSky has answered.
function microphoneMark(opensky, longestMs = 20000) {
  const file = path.join(path.dirname(opensky), 'resources', 'microphone-allowed');
  let holders = 0;
  const clear = () => fs.rmSync(file, { force: true });
  clear(); // from a try that could not take it away
  function hold() {
    let held = true;
    holders += 1;
    fs.writeFileSync(file, '');
    const release = () => {
      if (!held) return;
      held = false;
      clearTimeout(timer);
      holders -= 1;
      if (holders === 0) clear();
    };
    const timer = setTimeout(release, longestMs);
    return release;
  }
  return { file, clear, hold, during: async (work) => { const release = hold(); try { return await work(); } finally { release(); } } };
}

async function startTry({ stateRoot, opensky, speech = '', protector = null, spawnImpl = spawn, showWindow, bringForward = () => {}, platform = process.platform, env = process.env, args: before = [], extraEnv = {}, exitMs = 8000 }) {
  const mark = microphoneMark(opensky);
  fs.mkdirSync(stateRoot, { recursive: true });
  if (!fs.existsSync(path.join(stateRoot, 'begun'))) {
    writeSkydiveConfig(stateRoot, { enabled: true });
    fs.writeFileSync(path.join(stateRoot, 'begun'), '');
  }
  if (!readSkydiveConfig(stateRoot).enabled) writeSkydiveConfig(stateRoot, { enabled: true }); // whoever starts the try wants it on
  // Only a press in this window opens the microphone, so every try begins with voice off.
  const kept = readSkydiveConfig(stateRoot).voice;
  if (kept.on) writeSkydiveConfig(stateRoot, { voice: { ...kept, on: false } });
  // The person's ChatGPT plan is used only after they said yes to it aloud. Until then the list does not offer it, and a login is
  // never started here: it would change the sign-in of their own ChatGPT app.
  const agreed = path.join(stateRoot, 'plan-agreed');
  const mayUsePlan = () => {
    if (fs.existsSync(agreed)) return true;
    if (readSkydiveConfig(stateRoot).voice.ai.kind !== 'subscription') return false;
    fs.writeFileSync(agreed, '');
    return true;
  };
  const changeVoice = async (patch, extra) => {
    if (patch.ai && patch.ai.kind === 'subscription' && !mayUsePlan()) return { ok: false, message: 'OpenSky asks you about that itself.' };
    mayUsePlan();
    if (patch.on === true) pressed = true;
    return patch.on === true ? mark.during(() => inst.changeVoice(patch, extra)) : inst.changeVoice(patch, extra);
  };
  // OpenSky closes itself, with its helpers, when the program whose number it was given has gone. That is this small one. It lives
  // only as long as its input is open, so it goes when the try closes it and also when the try is killed.
  const holder = spawn(process.execPath, ['-e', "process.stdin.resume().on('end',()=>process.exit()).on('error',()=>process.exit())"], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, env: cleanEnv(env) });
  holder.stdin.on('error', () => {});
  let current = null; // the OpenSky started last
  let link = null; // its port and key
  let pressed = false; // somebody turned the microphone on in this try
  let ending = null;
  let over = false; // nothing opens the microphone any more
  const inst = skydiveDescriptor({
    stateRoot,
    platform,
    resolveBinary: () => opensky,
    readMarker: () => null,
    onShowSettings: bringForward,
    voiceAllowed: () => !over,
    aiKeyStore: createAiKeyStore({ stateRoot, protector }),
    spawnImpl: (file, args, options) => {
      if (ending) throw new Error('The try is ending');
      const own = Object.fromEntries(['NLC_SKYDIVE_MANAGED', 'NLC_SKYDIVE_NO_SELF_UPDATE', 'NLC_SKYDIVE_MODE', 'NLC_SKYDIVE_AUTO_ALLOW', 'NLC_OPENSKY_VOICE', 'NLC_SKYDIVE_TOKEN'].map((name) => [name, options.env[name]]));
      const release = JSON.parse(own.NLC_OPENSKY_VOICE).on ? mark.hold() : () => {};
      const child = spawnImpl(file, [...before, ...args, `--user-data-dir=${path.join(stateRoot, 'OpenSky')}`], {
        ...options,
        env: { ...cleanEnv(env), ...own, ...extraEnv, NLC_OPENSKY_NO_SIGNIN: '1', NLC_OPENSKY_STARTER: String(holder.pid), ...(speech ? { NLC_OPENSKY_SPEECH: speech } : {}) },
      });
      current = child;
      link = null;
      let said = '';
      child.stdout.on('data', (text) => { said = (said + text).slice(-4000); 
        const ready = /NLC_SKYDIVE_READY (\{.*\})\r?\n/.exec(said);
        if (!ready) return;
        said = '';
        link = { child, port: JSON.parse(ready[1]).port, token: own.NLC_SKYDIVE_TOKEN };
        release();
      });
      child.on('exit', release);
      child.on('error', release);
      return child;
    },
  }).create({});

  let callSign = ''; // while OpenSky listens for it, and not during the walkthrough
  const page = createWindow({
    platform,
    machineName: '',
    grants: { isPaused: () => false, list: () => [] },
    actionLog: { tools: { log_recent: async () => [] } },
    connectionState: { getState: () => 'connected' },
    skydiveState: {
      hasAccess: () => true,
      getStatus: () => inst.statusSnapshot(),
      voice: async () => {
        const now = await inst.voiceSnapshot();
        last = now;
        callSign = now.settings.on && now.hears && !now.touring ? now.settings.callSign : '';
        return { ...now, signin: null, ...(mayUsePlan() ? {} : { notOffered: [...now.notOffered, 'subscription:chatgpt'] }) };
      },
      changeVoice,
      startTour: () => { pressed = true; return readSkydiveConfig(stateRoot).voice.setUp ? changeVoice({ on: true }) : mark.during(() => inst.startTour('hello')); },
      tourSoon: () => inst.tourSoon(),
      settingsClosed: () => inst.settingsClosed(),
    },
  });
  let last = null; // what OpenSky's voice said the last time the page asked
  function windowPage(url) {
    const at = String(url).split('?')[0];
    const out = page.windowPage(at === '/' ? '/window' : at);
    if (!out) return null;
    if (at === '/') return { ...out, body: out.body.replace('<title>NLC Node</title>', `<title>${TITLE}</title>`) };
    if (at === '/window/window.css') return { ...out, body: out.body + STYLE };
    if (at === '/window/app.js') return { ...out, body: out.body + PLACE };
    return out;
  }
  async function windowApi(method, url, body) {
    if (!ALLOWED.test(`${method} ${String(url).split('?')[0]}`)) return { status: 404, json: { ok: false } };
    const out = await page.windowApi(method, url, body);
    if (typeof out.text !== 'string') return out;
    const { voice } = readSkydiveConfig(stateRoot);
    const again = voice.setUp && !voice.on;
    // This try has no setup of its own to lead through, so its button stands in the row: to start the walkthrough, or to listen again.
    const first = !voice.setUp && Boolean(last) && last.offered !== false && !last.touring && out.text.includes('data-skydive="true"');
    const add = again ? TURN_ON : first ? TURN_ON.replace(/Turn on voice/g, 'Set up voice') : '';
    const text = add ? out.text.replace(/(<button[^>]*data-action="open-skydive")/, `${add}$1`) : out.text;
    // The line about the microphone is there only with the button it speaks of, so not during the walkthrough.
    const button = !text.includes('data-action="opensky-setup"') ? '' : again ? 'Turn on voice' : 'Set up voice';
    return { ...out, text: text.replace('<span class="name">NLC Node</span>', '<span class="name">OpenSky with voice</span>').replace('<div class="foot">', `${NOTE(button, callSign)}<div class="foot">`) };
  }

  // The window goes long before Edge has gone altogether. From then on nobody is listened to.
  const pages = new Set();
  let unseen = null;
  function onPagePresent(response) {
    pages.add(response);
    clearTimeout(unseen);
    response.once('close', () => {
      pages.delete(response);
      if (pages.size === 0) unseen = setTimeout(() => { if (pressed) end(); }, 200);
    });
  }
  // The microphone goes first, and with it whatever OpenSky was just asked to do. Then it is ended by its handle, after half a second
  // at the latest, whatever it answered: its microphone test, for one, would otherwise go on to its end.
  async function stopListening() {
    if (!pressed || !link || link.child.exitCode !== null) return;
    const { child, port, token: key } = link;
    const tell = (at, body) => fetch(`http://127.0.0.1:${port}${at}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(500) });
    await Promise.all([tell('/v1/voice', { ...readSkydiveConfig(stateRoot).voice, on: false }), tell('/v1/voice/tour', { stop: true }), tell('/v1/stop', {})]).catch(() => {});
    child.kill();
  }

  // The key for the page lives in memory only; the window trades a single-use code for it.
  const token = crypto.randomBytes(32).toString('base64url');
  const handoffCode = crypto.randomBytes(32).toString('base64url');
  let handoffUsed = false;
  const tryWindowOpener = {
    open: async () => ({ ok: false }),
    openInBrowser: async () => false,
    redeem: (asked) => {
      if (handoffUsed || typeof asked !== 'string') return '';
      const a = Buffer.from(asked, 'utf8');
      const b = Buffer.from(handoffCode, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return '';
      handoffUsed = true;
      return token;
    },
  };
  const server = await startLoopbackServer({
    onPagePresent, token, windowPage, windowApi, windowOpener: tryWindowOpener, getIdentity: () => ({}), getModules: () => [], getReadiness: () => ({ state: 'ready' }),
  });
  // Only what this try started and still holds is ever ended: OpenSky by its own way out first, and by its handle if it does not go.
  const end = () => (ending ||= (async () => {
    over = true;
    const { setUp } = readSkydiveConfig(stateRoot).voice;
    mark.clear();
    server.close().catch(() => {});
    const quiet = stopListening();
    for (const page of pages) page.end();
    holder.stdin.end();
    await quiet;
    const child = current;
    if (child && child.exitCode === null) {
      await new Promise((resolve) => { const timer = setTimeout(resolve, exitMs); child.once('exit', () => { clearTimeout(timer); resolve(); }); });
    }
    await inst.stop();
    await inst.syncVoice().catch(() => {}); // after every change that was still on its way
    // A walkthrough that was cut off is not a finished one: the next try begins with it again.
    const { voice } = readSkydiveConfig(stateRoot);
    if (voice.setUp !== setUp || voice.on) writeSkydiveConfig(stateRoot, { voice: { ...voice, setUp, on: false } });
    mark.clear();
  })());
  holder.on('exit', () => end());
  await inst.start();
  const closed = Promise.resolve(showWindow(`http://127.0.0.1:${server.port}/#c=${handoffCode}`)).then(() => end());
  return { inst, port: server.port, mark: mark.file, end, closed };
}

// A window of its own, without anybody's sign-ins, that is gone when it is closed. Edge may start itself anew just after its start; the
// window then belongs to that second one. Whichever runs with this folder keeps its lock file in it, and the file goes with it.
function edgeWindow(edge, folder, more = [], spawnImpl = spawn) {
  const lock = path.join(folder, 'lockfile');
  return (address) => new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawnImpl(edge, [`--app=${address}`, `--user-data-dir=${folder}`, '--inprivate', '--no-first-run', '--no-default-browser-check',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-mode', '--disable-sync', '--disable-extensions', '--window-size=438,411', ...more], { stdio: 'ignore', env: cleanEnv(process.env) });
    child.on('error', reject);
    child.on('exit', () => {
      const pause = Date.now() - startedAt < 15000 ? 3000 : 500;
      let timer = null;
      let watcher = null;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (watcher) { try { watcher.close(); } catch { /* ignore */ } }
        resolve();
      };
      const schedule = () => {
        if (settled) return;
        if (timer) clearTimeout(timer);
        if (fs.existsSync(lock)) {
          // If the lockfile still exists, re-check once on filesystem events (or after pause if watcher is unavailable).
          if (!watcher) timer = setTimeout(schedule, pause);
          return;
        }
        timer = setTimeout(() => { if (!fs.existsSync(lock)) done(); else schedule(); }, pause);
      };
      try {
        watcher = fs.watch(folder, () => schedule());
        watcher.on('error', () => { watcher = null; schedule(); });
      } catch {
        watcher = null;
      }
      schedule();
    });
  });
}

// Only one try at a time. A second double-click brings the window of the first one forward; one that comes while the last try is
// still being cleared away waits for that.
async function onlyOne(name, doing = 'open') {
  for (let i = 0; ; i += 1) {
    const lock = await takeLock(name, doing);
    if (lock) return lock;
    const other = await new Promise((resolve) => {
      let said = '';
      net.connect(`\\\\.\\pipe\\${name}`).on('data', (text) => { said += text; }).on('end', () => resolve(said)).on('error', () => resolve('gone'));
    });
    if (other === 'open' || i === 150) return null;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
function takeLock(name, doing) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => { socket.on('error', () => {}); socket.end(doing); });
    server.on('error', () => resolve(null));
    server.listen(`\\\\.\\pipe\\${name}`, () => resolve(server));
  });
}
function bringForward() {
  spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[void](New-Object -ComObject WScript.Shell).AppActivate('${TITLE}')`], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
}

// Which programs of the try's own folder still run. This only looks: what is not held can't be proven to be the try's own, so it is
// left alone and the person is told.
function stillRunning(folder) {
  const script = `$dir='${`${folder}\\`.replace(/'/g, "''")}'; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne ${process.pid} -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir,'OrdinalIgnoreCase') } | ForEach-Object { $_.ProcessId }`;
  const out = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return String(out.stdout || '').split(/\s+/).filter(Boolean).map(Number);
}

const RUNNING = 3; // what the starter is told when a try is already open
const LEFT = 4; // and when something of the try still runs after its end
async function main() {
  const { opensky, speech = '', args = [], windowArgs = [], extraEnv = {} } = JSON.parse(fs.readFileSync(path.join(__dirname, 'try.json'), 'utf8'));
  const at = (file) => (file ? path.resolve(__dirname, file) : '');
  const stateRoot = path.join(process.env.LOCALAPPDATA, 'Try OpenSky with voice');
  const window = path.join(stateRoot, 'Window');
  const after = process.argv[2] === '--after';
  const lock = await onlyOne(`try-opensky-with-voice-${crypto.createHash('sha256').update(stateRoot.toLowerCase()).digest('hex').slice(0, 16)}`, after ? 'ending' : 'open');
  if (after) { // the try has ended, however that came: OpenSky gets a moment to close itself
    if (!lock) return; // a new try has begun and has cleared up itself
    microphoneMark(at(opensky));
    const folder = path.resolve(__dirname, '..', '..', '..');
    for (let i = 0; i < 5; i += 1) {
      if (stillRunning(folder).length === 0) process.exit(0);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    process.exit(LEFT);
  }
  if (!lock) { bringForward(); await new Promise((resolve) => setTimeout(resolve, 2000)); process.exit(RUNNING); }
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean).map((dir) => path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find((file) => fs.existsSync(file));
  if (!edge) throw new Error('Microsoft Edge was not found');
  const { selectPlatformAdapter } = require(path.join(LIB, 'platform-adapters.cjs'));
  const running = await startTry({
    stateRoot, opensky: at(opensky), speech: at(speech), extraEnv, args: args.map((one) => one.replace('{here}', __dirname)), bringForward,
    protector: selectPlatformAdapter({ platform: process.platform }).credentialProtector,
    showWindow: edgeWindow(edge, window, windowArgs),
  });
  const starter = process.ppid; // when the starter disconnects or closes stdio, end cleanly without polling
  const stopForStarter = () => { running.end().then(() => process.exit(1)); };
  process.once('disconnect', stopForStarter);
  if (process.stdin && typeof process.stdin.once === 'function') {
    process.stdin.once('end', () => {
      try { process.kill(starter, 0); } catch (error) { if (error.code === 'ESRCH') stopForStarter(); }
    });
    if (typeof process.stdin.unref === 'function') process.stdin.unref();
  }
  await running.closed;
  process.exit(0);
}

module.exports = { startTry, cleanEnv, onlyOne, edgeWindow, microphoneMark, stillRunning, TITLE };
if (require.main === module) main().catch((error) => { console.error(error); process.exit(1); });
