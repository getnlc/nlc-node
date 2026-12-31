'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const { MODULE_API_VERSION } = require('../../lib/nlc-node/identity.cjs');
const { validateDescriptor } = require('../../lib/nlc-node/module-contract.cjs');
const { createPathGuard } = require('../../lib/nlc-node/path-guard.cjs');
const { createWindow, describeActivity } = require('../../lib/nlc-node/window.cjs');
const { startLoopbackServer } = require('../../lib/nlc-node/loopback-server.cjs');
const { createConnection } = require('../../lib/nlc-node/connection.cjs');
const {
  manifest,
  create,
  desktopUxDescriptor,
  readClipboardOptIn,
  setClipboardOptIn,
  CLIPBOARD_GRANT_FILENAME,
  MAX_CLIPBOARD_BYTES,
} = require('../../lib/nlc-node/modules/desktop-ux.cjs');

function makeSandbox(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-desktop-ux-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const shared = path.join(base, 'Shared');
  const outside = path.join(base, 'Outside');
  const stateRoot = path.join(base, 'state');
  fs.mkdirSync(path.join(shared, 'Sub'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.writeFileSync(path.join(shared, 'hello.txt'), 'hello');
  fs.writeFileSync(path.join(shared, 'Sub', 'clip.mp4'), 'video');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  const grants = { list: () => [{ label: 'Shared', path: shared, addedAt: 't' }] };
  const pathGuard = createPathGuard({ grants });
  return { base, shared, outside, stateRoot, grants, pathGuard };
}

// ---------- 1. Module manifest & descriptor ----------

test('desktop-ux exports a valid NLC Node module manifest and descriptor', () => {
  assert.equal(manifest.apiVersion, MODULE_API_VERSION);
  assert.equal(manifest.id, 'desktop-ux');
  assert.equal(manifest.version, '1.0.0');
  assert.deepEqual(manifest.dependsOn, []);
  const desc = desktopUxDescriptor({});
  const validated = validateDescriptor(desc);
  assert.equal(validated.manifest.id, 'desktop-ux');
});

// ---------- 2. reveal_file ----------

test('reveal_file highlights an existing shared file without executing it on win32, darwin, and linux', async (t) => {
  const { shared, stateRoot, pathGuard } = makeSandbox(t);
  const targetReal = path.join(shared, 'Sub', 'clip.mp4');

  for (const [platform, wantFile, wantArgs, wantWindowsHide] of [
    ['win32', 'explorer.exe', ['/select,' + targetReal], true],
    ['darwin', 'open', ['-R', targetReal], undefined],
    ['linux', 'xdg-open', [path.dirname(targetReal)], undefined],
  ]) {
    const calls = [];
    let unrefCalled = false;
    const spawnImpl = (file, args, opts) => {
      calls.push({ file, args, opts });
      return {
        on() {},
        unref() { unrefCalled = true; },
      };
    };
    const mod = create({ pathGuard, stateRoot, platform, spawnImpl });
    const res = await mod.tools.reveal_file({ folder: 'Shared', path: 'Sub/clip.mp4' });
    assert.deepEqual(res, { folder: 'Shared', path: 'Sub/clip.mp4', revealed: true }, platform);
    assert.equal(calls.length, 1, platform);
    assert.equal(calls[0].file, wantFile, platform);
    assert.deepEqual(calls[0].args, wantArgs, platform);
    assert.equal(calls[0].opts.detached, true, platform);
    assert.equal(calls[0].opts.stdio, 'ignore', platform);
    assert.equal(calls[0].opts.windowsHide, wantWindowsHide, platform);
    assert.equal(unrefCalled, true, platform);
  }
});

test('reveal_file refuses OUTSIDE_GRANT, missing files, and unshared folders without spawning', async (t) => {
  const { outside, stateRoot, pathGuard } = makeSandbox(t);
  const calls = [];
  const mod = create({ pathGuard, stateRoot, platform: 'win32', spawnImpl: (...a) => { calls.push(a); return { on() {}, unref() {} }; } });

  await assert.rejects(
    mod.tools.reveal_file({ folder: 'Shared', path: '../Outside/secret.txt' }),
    (err) => err.code === 'OUTSIDE_GRANT'
  );
  await assert.rejects(
    mod.tools.reveal_file({ folder: 'Shared', path: path.join(outside, 'secret.txt') }),
    (err) => err.code === 'OUTSIDE_GRANT'
  );
  await assert.rejects(
    mod.tools.reveal_file({ folder: 'Shared', path: 'does-not-exist.txt' }),
    (err) => err.code === 'NOT_FOUND'
  );
  await assert.rejects(
    mod.tools.reveal_file({ folder: 'UnknownFolder', path: 'hello.txt' }),
    (err) => err.code === 'NOT_GRANTED'
  );
  assert.equal(calls.length, 0);
});

// ---------- 3. Opt-in clipboard bridge ----------

test('clipboard_read and clipboard_write are refused by default until opted in', async (t) => {
  const { stateRoot, pathGuard } = makeSandbox(t);
  assert.equal(readClipboardOptIn(stateRoot), false);

  let execCalls = 0;
  const mod = create({
    pathGuard,
    stateRoot,
    platform: 'win32',
    execClipboard: async () => { execCalls += 1; return 'should not run'; },
  });

  const expectedMsg = 'Clipboard sharing is turned off on this computer. Turn on "Allow clipboard" in the NLC Node window to let your assistant read or copy to your clipboard.';
  await assert.rejects(mod.tools.clipboard_read({}), (err) => {
    assert.equal(err.code, 'NOT_GRANTED');
    assert.equal(err.message, expectedMsg);
    return true;
  });
  await assert.rejects(mod.tools.clipboard_write({ text: 'hi' }), (err) => {
    assert.equal(err.code, 'NOT_GRANTED');
    assert.equal(err.message, expectedMsg);
    return true;
  });
  assert.equal(execCalls, 0);
});

test('clipboard opt-in persists atomically to clipboard-grant.json and enforces size limits', async (t) => {
  const { stateRoot, pathGuard } = makeSandbox(t);
  let clipboardContent = 'Hello world!';

  const mod = create({
    pathGuard,
    stateRoot,
    platform: 'darwin',
    execClipboard: async ({ op, text }) => {
      if (op === 'read') return clipboardContent;
      if (op === 'write') { clipboardContent = text; return { copied: true }; }
      throw new Error('unexpected op');
    },
  });

  // Persist opt-in enabled
  assert.equal(setClipboardOptIn(stateRoot, true), true);
  assert.equal(readClipboardOptIn(stateRoot), true);
  const grantFile = path.join(stateRoot, CLIPBOARD_GRANT_FILENAME);
  assert.deepEqual(JSON.parse(fs.readFileSync(grantFile, 'utf8')), { enabled: true });

  // Read works
  const r1 = await mod.tools.clipboard_read({});
  assert.deepEqual(r1, { text: 'Hello world!', bytes: 12, truncated: false });

  // Write works
  const w1 = await mod.tools.clipboard_write({ text: 'Copied from assistant' });
  assert.deepEqual(w1, { copied: true, bytes: Buffer.byteLength('Copied from assistant', 'utf8') });
  assert.equal(clipboardContent, 'Copied from assistant');

  // Truncation on > 256 KB read (UTF-8 multi-byte safe!)
  clipboardContent = 'é'.repeat(MAX_CLIPBOARD_BYTES); // 2 bytes per char -> 512 KB
  const r2 = await mod.tools.clipboard_read({});
  assert.equal(r2.truncated, true);
  assert.ok(r2.bytes <= MAX_CLIPBOARD_BYTES);
  assert.equal(r2.bytes, Buffer.byteLength(r2.text, 'utf8'));
  assert.ok(!r2.text.includes('\uFFFD'), 'no broken UTF-8 replacement char');

  // Validation and size limit on write
  await assert.rejects(mod.tools.clipboard_write({ text: 12345 }), (err) => err.code === 'BAD_ARGUMENT');
  await assert.rejects(
    mod.tools.clipboard_write({ text: 'a'.repeat(MAX_CLIPBOARD_BYTES + 1) }),
    (err) => err.code === 'TOO_LARGE'
  );

  // Turning off persists and immediately blocks
  assert.equal(setClipboardOptIn(stateRoot, false), false);
  assert.equal(readClipboardOptIn(stateRoot), false);
  await assert.rejects(mod.tools.clipboard_read({}), (err) => err.code === 'NOT_GRANTED');
});

test('clipboard default spawn uses pbcopy/pbpaste on darwin and PowerShell stdin pipe on win32 without argv interpolation', async (t) => {
  const { stateRoot, pathGuard } = makeSandbox(t);
  setClipboardOptIn(stateRoot, true);

  function makeFakeSpawn(readPayload) {
    const calls = [];
    const spawnImpl = (file, args, opts) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      const written = [];
      child.stdin.on('data', (chunk) => written.push(chunk));
      child.kill = () => {};
      const record = { file, args, opts, written };
      calls.push(record);
      process.nextTick(() => {
        if (readPayload !== undefined) {
          child.stdout.end(readPayload);
        }
        child.emit('close', 0);
      });
      return child;
    };
    return { calls, spawnImpl };
  }

  // win32 write: verify dangerous shell metacharacters go ONLY via stdin, never argv
  const secretPayload = '$(calc.exe); "quoted" & `whoami`';
  const winWrite = makeFakeSpawn();
  const winMod = create({ pathGuard, stateRoot, platform: 'win32', spawnImpl: winWrite.spawnImpl });
  const wRes = await winMod.tools.clipboard_write({ text: secretPayload });
  assert.deepEqual(wRes, { copied: true, bytes: Buffer.byteLength(secretPayload, 'utf8') });
  assert.equal(winWrite.calls[0].file, 'powershell.exe');
  assert.deepEqual(winWrite.calls[0].args, ['-NoProfile', '-NonInteractive', '-Command', '[Console]::In.ReadToEnd() | Set-Clipboard']);
  assert.equal(winWrite.calls[0].opts.windowsHide, true);
  assert.equal(Buffer.concat(winWrite.calls[0].written).toString('utf8'), secretPayload);
  assert.ok(!winWrite.calls[0].args.join(' ').includes('calc.exe'));

  // win32 read
  const winRead = makeFakeSpawn('from windows clipboard');
  const winReadMod = create({ pathGuard, stateRoot, platform: 'win32', spawnImpl: winRead.spawnImpl });
  assert.deepEqual(await winReadMod.tools.clipboard_read({}), { text: 'from windows clipboard', bytes: 22, truncated: false });
  assert.equal(winRead.calls[0].file, 'powershell.exe');
  assert.deepEqual(winRead.calls[0].args, ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw']);

  // darwin read + write
  const macWrite = makeFakeSpawn();
  const macMod = create({ pathGuard, stateRoot, platform: 'darwin', spawnImpl: macWrite.spawnImpl });
  await macMod.tools.clipboard_write({ text: 'mac text' });
  assert.equal(macWrite.calls[0].file, 'pbcopy');
  assert.deepEqual(macWrite.calls[0].args, []);
  assert.equal(Buffer.concat(macWrite.calls[0].written).toString('utf8'), 'mac text');

  const macRead = makeFakeSpawn('from mac clipboard');
  const macReadMod = create({ pathGuard, stateRoot, platform: 'darwin', spawnImpl: macRead.spawnImpl });
  assert.deepEqual(await macReadMod.tools.clipboard_read({}), { text: 'from mac clipboard', bytes: 18, truncated: false });
  assert.equal(macRead.calls[0].file, 'pbpaste');
  assert.deepEqual(macRead.calls[0].args, []);
});

// ---------- 4. Window Live Jobs, Clipboard Toggle, macOS Privacy Shortcut & ACTIONS ----------

test('Window endpoints /v1/window/jobs, /v1/window/jobs/cancel, /v1/window/clipboard, /v1/window/open-privacy, and /v1/window/state work end to end', async () => {
  const TOKEN = 'x'.repeat(43);
  let jobs = [
    { id: 'job-1', kind: 'video_compress', filename: 'demo.mp4', state: 'running', progress: 0.42 },
    { id: 'job-2', kind: 'audio_extract', filename: 'done.mp3', state: 'done', progress: 1 },
  ];
  const cancelled = [];
  let clipboardEnabled = false;
  const privacyOpened = [];

  const win = createWindow({
    grants: { list: () => [{ label: 'Footage', path: '/Users/jo/Footage' }], isPaused: () => false, setPaused() {} },
    actionLog: { tools: { log_recent: async () => [] } },
    connectionState: { getState: () => 'connected' },
    machineName: 'Studio Mac',
    platform: 'darwin',
    jobsProvider: {
      list: () => jobs.slice(),
      cancel: async (jobId) => {
        cancelled.push(jobId);
        jobs = jobs.filter((j) => j.id !== jobId);
        return { ok: true };
      },
    },
    clipboardState: {
      isEnabled: () => clipboardEnabled,
      setEnabled: async (val) => { clipboardEnabled = val; },
    },
    openPrivacySettings: async (url) => { privacyOpened.push(url); },
  });

  const server = await startLoopbackServer({
    token: TOKEN,
    getIdentity: () => ({}),
    getModules: () => [],
    getReadiness: () => ({ state: 'ready' }),
    windowPage: win.windowPage,
    windowApi: win.windowApi,
  });
  const base = `http://127.0.0.1:${server.port}`;
  const req = async (method, urlPath, body) => {
    const res = await fetch(base + urlPath, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, text: await res.text() };
  };

  try {
    // GET /v1/window/jobs
    const jobsRes = JSON.parse((await req('GET', '/v1/window/jobs')).text);
    assert.equal(jobsRes.jobs.length, 2);
    assert.equal(jobsRes.jobs[0].id, 'job-1');
    assert.equal(jobsRes.jobs[0].percent, 42);

    // GET /v1/window/state includes activeJobs (only running), clipboardEnabled, platform
    const stateRes = JSON.parse((await req('GET', '/v1/window/state')).text);
    assert.equal(stateRes.activeJobs.length, 1);
    assert.equal(stateRes.activeJobs[0].id, 'job-1');
    assert.equal(stateRes.clipboardEnabled, false);
    assert.equal(stateRes.platform, 'darwin');

    // renderView shows Active Jobs section with kind, filename, progress bar, and Cancel button + Allow clipboard switch off + macOS privacy button
    const htmlRunning = (await req('GET', '/v1/window/view')).text;
    assert.match(htmlRunning, /aria-label="Active jobs"/);
    assert.match(htmlRunning, /video_compress/);
    assert.match(htmlRunning, /demo\.mp4/);
    assert.match(htmlRunning, /42%/);
    assert.match(htmlRunning, /<progress class="job-bar" max="100" value="42"><\/progress>/);
    assert.match(htmlRunning, /data-action="cancel-job" data-job-id="job-1"/);
    assert.match(htmlRunning, /Allow clipboard/);
    assert.match(htmlRunning, /role="switch" aria-checked="false" aria-label="Allow clipboard" data-action="toggle-clipboard"/);
    assert.match(htmlRunning, /data-action="open-privacy"/);

    // POST /v1/window/jobs/cancel cancels the job and Active Jobs section hides
    const cancelRes = JSON.parse((await req('POST', '/v1/window/jobs/cancel', { jobId: 'job-1' })).text);
    assert.equal(cancelRes.ok, true);
    assert.deepEqual(cancelled, ['job-1']);
    const htmlIdle = (await req('GET', '/v1/window/view')).text;
    assert.doesNotMatch(htmlIdle, /aria-label="Active jobs"/);

    // POST /v1/window/clipboard toggles opt-in on and off
    const badClip = JSON.parse((await req('POST', '/v1/window/clipboard', { enabled: 'yes' })).text);
    assert.equal(badClip.ok, false);
    const clipOn = JSON.parse((await req('POST', '/v1/window/clipboard', { enabled: true })).text);
    assert.equal(clipOn.ok, true);
    assert.equal(clipOn.enabled, true);
    assert.equal(clipboardEnabled, true);
    const htmlClipOn = (await req('GET', '/v1/window/view')).text;
    assert.match(htmlClipOn, /role="switch" aria-checked="true" aria-label="Allow clipboard"/);

    const clipOff = JSON.parse((await req('POST', '/v1/window/clipboard', { enabled: false })).text);
    assert.equal(clipOff.ok, true);
    assert.equal(clipboardEnabled, false);

    // POST /v1/window/open-privacy opens macOS Files & Folders Privacy URL
    const privRes = JSON.parse((await req('POST', '/v1/window/open-privacy', {})).text);
    assert.equal(privRes.ok, true);
    assert.deepEqual(privacyOpened, ['x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders']);
  } finally {
    await server.close();
  }
});

test('Window ACTIONS provides human-readable labels for all Tier 1-3 tools', () => {
  const tierTools = [
    'read_binary', 'search_content', 'folder_summary', 'disk_space',
    'archive_list', 'unzip', 'zip', 'read_document', 'view_pdf_page',
    'audio_extract', 'audio_normalize', 'audio_trim', 'audio_join',
    'video_reframe', 'video_compress', 'video_transform',
    'image_convert', 'image_edit', 'reveal_file',
    'clipboard_read', 'clipboard_write',
  ];
  for (const tool of tierTools) {
    const described = describeActivity({
      ts: '2026-12-15T10:00:00Z',
      tool,
      folder: tool.startsWith('clipboard_') ? undefined : 'Work',
      path: tool.startsWith('clipboard_') ? undefined : 'file.dat',
      ok: true,
    });
    assert.ok(!described.text.startsWith('Used your computer'), `${tool} fell back to generic label: ${described.text}`);
  }
});

// ---------- 5. macOS EACCES / EPERM TCC self-healing hint in path-guard.cjs ----------

test('path-guard throws NOT_GRANTED with macOS System Settings TCC hint on darwin EACCES/EPERM', async () => {
  for (const errCode of ['EACCES', 'EPERM']) {
    // 1. realpath fails on shared folder root (e.g. Desktop/Documents TCC block)
    const guardRealpath = createPathGuard({
      grants: { list: () => [{ label: 'Documents', path: '/Users/jo/Documents' }] },
      platform: 'darwin',
      caseInsensitive: true,
      fsImpl: {
        realpath: async () => { throw Object.assign(new Error(errCode), { code: errCode }); },
        lstat: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      },
    });
    await assert.rejects(
      guardRealpath.resolve('Documents', 'notes.txt', { intent: 'read' }),
      (err) => {
        assert.equal(err.code, 'NOT_GRANTED');
        assert.match(err.message, /System Settings -> Privacy & Security -> Files and Folders -> NLC Node/);
        return true;
      }
    );

    // 2. lstat fails with EACCES/EPERM on a file inside the folder (write intent)
    const guardLstat = createPathGuard({
      grants: { list: () => [{ label: 'Documents', path: '/Users/jo/Documents' }] },
      platform: 'darwin',
      caseInsensitive: true,
      fsImpl: {
        realpath: async (p) => {
          if (p === '/Users/jo/Documents') return '/Users/jo/Documents';
          throw Object.assign(new Error(errCode), { code: errCode });
        },
        lstat: async () => { throw Object.assign(new Error(errCode), { code: errCode }); },
      },
    });
    await assert.rejects(
      guardLstat.resolve('Documents', 'notes.txt', { intent: 'write' }),
      (err) => {
        assert.equal(err.code, 'NOT_GRANTED');
        assert.match(err.message, /System Settings -> Privacy & Security -> Files and Folders -> NLC Node/);
        return true;
      }
    );
  }

  // Non-darwin platforms keep NOT_FOUND on non-ENOENT error (no macOS System Settings message)
  const winGuard = createPathGuard({
    grants: { list: () => [{ label: 'Work', path: 'C:\\Users\\Jo\\Work' }] },
    platform: 'win32',
    fsImpl: {
      realpath: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
      lstat: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
    },
  });
  await assert.rejects(
    winGuard.resolve('Work', 'notes.txt', { intent: 'read' }),
    (err) => {
      assert.equal(err.code, 'NOT_FOUND');
      assert.doesNotMatch(err.message, /System Settings/);
      return true;
    }
  );
});

// ---------- 6. Fast wake-from-sleep reconnect in connection.cjs ----------

test('connection detects wall-clock sleep jump on keepalive timer, resets backoff, and immediately reconnects', async () => {
  let clock = 100000;
  let nextTimerId = 1;
  const scheduled = new Map();
  const setTimer = (fn, ms) => {
    const id = nextTimerId++;
    scheduled.set(id, { id, fn, ms, due: clock + ms });
    return id;
  };
  const clearTimer = (id) => { scheduled.delete(id); };

  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; }
  }

  const logs = [];
  const conn = createConnection({
    origin: 'https://nlc.example.test',
    tokenStore: {
      load: async () => ({ machineId: 'm1', token: 'tok1', expiresAt: new Date(clock + 86400000 * 7).toISOString() }),
      save: async () => {},
      clear: async () => {},
    },
    dispatcher: { handle: async () => ({ ok: true, result: null }) },
    WebSocketImpl: FakeWebSocket,
    setTimer,
    clearTimer,
    now: () => clock,
    random: () => 0,
    keepaliveMs: 5000,
    log: (m) => logs.push(m),
  });

  await conn.start();
  assert.equal(sockets.length, 1);

  // Authenticate the first WebSocket
  const ws1 = sockets[0];
  ws1.onopen();
  ws1.onmessage({ data: JSON.stringify({ type: 'node-auth-challenge' }) });
  ws1.onmessage({ data: JSON.stringify({ type: 'node-auth-ok' }) });
  assert.equal(conn.status(), 'connected');

  // Normal keepalive tick (no jump: +5000 ms <= max(15000, 7500))
  const normalTimer = [...scheduled.values()].find((t) => t.ms === 5000);
  assert.ok(normalTimer, 'keepalive timer was scheduled');
  clock += 5000;
  scheduled.delete(normalTimer.id);
  normalTimer.fn();
  assert.equal(sockets.length, 1, 'normal keepalive does not reconnect');
  assert.ok(ws1.sent.some((m) => m.type === 'keepalive'));
  ws1.onmessage({ data: JSON.stringify({ type: 'keepalive-ack' }) });

  // Simulate laptop sleep: wall clock jumps by 16000 ms (> max(15000, 5000 * 1.5))
  const sleepTimer = [...scheduled.values()].find((t) => t.ms === 5000);
  assert.ok(sleepTimer, 'next keepalive timer was scheduled');
  clock += 16000;
  scheduled.delete(sleepTimer.id);
  sleepTimer.fn();

  assert.equal(ws1.closed, true, 'stale pre-sleep socket was closed');
  assert.equal(sockets.length, 2, 'immediately opened a fresh WebSocket on wake');
  assert.ok(logs.some((m) => /woke up/i.test(m)));

  // Verify reconnect backoff was reset: if post-wake socket errors immediately, next reconnect delay is BACKOFF_START_MS (1000 ms)
  const ws2 = sockets[1];
  ws2.onerror();
  const retryTimer = [...scheduled.values()].find((t) => t.ms >= 1000 && t.ms <= 5000);
  assert.ok(retryTimer, 'reconnect timer scheduled after error');
  assert.equal(retryTimer.ms, 1000, 'backoff started fresh at 1000 ms after wake');

  // Simulate repeated failures building up backoff, then sleep during backoff resets attempt = 0
  scheduled.delete(retryTimer.id);
  clock += 1000;
  retryTimer.fn(); // sockets[2]
  sockets[2].onerror(); // schedules 2000 ms (attempt becomes 2)
  const retry2 = [...scheduled.values()].find((t) => t.ms === 2000);
  assert.ok(retry2, 'second backoff is 2000 ms');
  scheduled.delete(retry2.id);
  clock += 2000;
  retry2.fn(); // sockets[3]
  sockets[3].onerror(); // schedules 4000 ms (attempt becomes 3)
  const retry3 = [...scheduled.values()].find((t) => t.ms === 4000);
  assert.ok(retry3, 'third backoff is 4000 ms');

  // Sleep jump while waiting on 4000 ms reconnect timer -> resets attempt to 0!
  scheduled.delete(retry3.id);
  clock += 20000;
  retry3.fn(); // sockets[4]
  sockets[4].onerror();
  const postWakeRetry = [...scheduled.values()].find((t) => t.ms >= 1000 && t.ms <= 5000);
  assert.equal(postWakeRetry.ms, 1000, 'backoff reset back to 1000 ms after sleep during reconnect');

  await conn.stop();
});

test('createNodeApp wires all 21 new tools, long timeouts, jobsProvider, and clipboardState end-to-end', async () => {
  const { createNodeApp } = require('../../lib/nlc-node/app.cjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-app-e2e-'));
  const homeDir = path.join(tmpDir, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const app = createNodeApp({
    stateRoot: tmpDir,
    homeDir,
    env: {},
    installRaeaImpl: null,
    indicatorEveryMs: 600000,
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
  });
  try {
    await app.start();
    const described = Object.fromEntries(app.dispatcher.describeTools().map((t) => [t.name, t.timeoutMs]));
    const expectedLong = [
      'read_binary', 'unzip', 'zip', 'read_document', 'view_pdf_page',
      'audio_extract', 'audio_normalize', 'audio_trim', 'audio_join',
      'video_reframe', 'video_compress', 'video_transform', 'image_convert', 'image_edit',
    ];
    const expectedFast = [
      'search_content', 'folder_summary', 'disk_space', 'archive_list',
      'reveal_file', 'clipboard_read', 'clipboard_write',
    ];
    for (const name of expectedLong) {
      assert.equal(described[name], 600000, `${name} should be registered with 600000 ms timeout`);
    }
    for (const name of expectedFast) {
      assert.equal(described[name], 30000, `${name} should be registered with 30000 ms timeout`);
    }

    const ep = app.localEndpoint();
    assert.ok(ep && ep.port, 'local endpoint started');
    const base = `http://${ep.host || '127.0.0.1'}:${ep.port}`;
    const token = fs.readFileSync(path.join(tmpDir, 'token'), 'utf8').trim();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    const st1 = await (await fetch(`${base}/v1/window/state`, { headers })).json();
    assert.equal(st1.clipboardEnabled, false);
    assert.deepEqual(st1.activeJobs, []);

    const clipOn = await (await fetch(`${base}/v1/window/clipboard`, {
      method: 'POST', headers, body: JSON.stringify({ enabled: true }),
    })).json();
    assert.equal(clipOn.ok, true);
    assert.equal(clipOn.enabled, true);

    const st2 = await (await fetch(`${base}/v1/window/state`, { headers })).json();
    assert.equal(st2.clipboardEnabled, true);

    const clipOff = await (await fetch(`${base}/v1/window/clipboard`, {
      method: 'POST', headers, body: JSON.stringify({ enabled: false }),
    })).json();
    assert.equal(clipOff.ok, true);
    assert.equal(clipOff.enabled, false);

    const jobsRes = await (await fetch(`${base}/v1/window/jobs`, { headers })).json();
    assert.deepEqual(jobsRes.jobs, []);

    const cancelRes = await (await fetch(`${base}/v1/window/jobs/cancel`, {
      method: 'POST', headers, body: JSON.stringify({ jobId: 'no-such-job' }),
    })).json();
    assert.equal(cancelRes.ok, false);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
