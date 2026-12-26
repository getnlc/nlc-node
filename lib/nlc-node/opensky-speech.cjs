'use strict';
// OpenSky's voice files (the speech package) come only when somebody sets up voice: fetched into <stateRoot>/opensky-speech/current,
// checked against the pinned size and SHA-256, and unpacked. They come from the published OpenSky release the build took them from
// (the pin's url), and otherwise from a paired server that carries it. A broken connection keeps what arrived and goes on from there.
// Without a pin OpenSky carries its own voice files and none of this runs.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { bundleDir, extractAndSwap, sha256File, targetKey } = require('./skydive-install.cjs');
const { ensureStateRoot } = require('./local-state.cjs');

const HEX64 = /^[0-9a-f]{64}$/;
const SERVED_AT = '/downloads/nlc-skydive/current/';
const WAITS_MS = [2000, 5000, 15000, 30000, 60000, 60000];
const SAY = Object.freeze({
  connection: 'Voice is not downloaded yet: the connection broke. What arrived is kept.',
  missing: 'Voice cannot be downloaded: the server does not have it yet.',
  space: 'Voice cannot be downloaded: this computer needs more free disk space.',
  damaged: 'The voice download was damaged and was removed.',
  unpack: 'Voice was downloaded but could not be unpacked. The download is kept.',
});
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

// An address the build wrote beside the pin: https, ending in the pinned file name.
function checkUrl(value, file) {
  try {
    const url = new URL(value);
    const safe = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.includes(url.hostname));
    return safe && !url.username && !url.password && url.pathname.endsWith(`/${file}`) ? url.href : '';
  } catch { return ''; }
}

const speechRoot = (stateRoot) => path.join(stateRoot, 'opensky-speech');
const speechDir = (stateRoot) => path.join(speechRoot(stateRoot), 'current');

function checkPin(pin) {
  if (!pin || typeof pin.file !== 'string' || path.basename(pin.file) !== pin.file || !pin.file.endsWith('.zip')) return null;
  const sha256 = String(pin.sha256 || '').toLowerCase();
  if (!HEX64.test(sha256) || !Number.isSafeInteger(pin.size) || pin.size <= 0) return null;
  const unpacked = Number.isSafeInteger(pin.unpacked) && pin.unpacked > 0 ? pin.unpacked : pin.size * 2;
  const url = checkUrl(pin.url, pin.file);
  return { file: pin.file, sha256, size: pin.size, unpacked, ...(url ? { url } : {}) };
}

// The pin travels with the bundled OpenSky. There are speech files for Windows only.
function readSpeechPin({ platform = process.platform, arch = process.arch, nodeDir } = {}) {
  if (targetKey(platform, arch) !== 'win32-x64') return null;
  try {
    const dir = bundleDir({ platform, nodeDir });
    return dir ? checkPin(JSON.parse(fs.readFileSync(path.join(dir, 'skydive.json'), 'utf8')).speech) : null;
  } catch { return null; }
}

function freeBytes(dir) {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return Infinity; }
}

function createSpeechFetch({
  stateRoot, pin, platform = process.platform, origins = () => [], fetchImpl = globalThis.fetch, runImpl, beforeSwap = null,
  waitsMs = WAITS_MS, stallMs = 60000, connectMs = 20000, free = freeBytes, swapReleaseDelayMs,
} = {}) {
  const wanted = checkPin(pin);
  if (!wanted) return null;
  const root = speechRoot(stateRoot);
  const zip = path.join(root, `${wanted.sha256.slice(0, 16)}.zip`); // whole and checked, until it is unpacked
  const partial = `${zip}.part`;
  const marker = () => { try { return JSON.parse(fs.readFileSync(path.join(root, 'installed.json'), 'utf8')); } catch { return null; } };
  const present = () => fs.existsSync(path.join(speechDir(stateRoot), 'index.cjs'));
  const ready = () => present() && marker()?.sha256 === wanted.sha256;
  const sizeOf = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };

  let running = null;
  let state = null; // { step: 'fetching' | 'waiting' | 'unpacking' | 'failed', progress, say? }
  let stopped = null; // the AbortController of the run in hand

  const failure = (kind) => Object.assign(new Error(kind), { kind });
  const pause = (ms, signal) => new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });

  // The release the build took them from first, then every paired server.
  const addresses = () => [...new Set([wanted.url, ...origins().map((o) => String(o || '').replace(/\/+$/, '')).filter((o) => /^https?:\/\//.test(o)).map((o) => `${o}${SERVED_AT}${wanted.file}`)].filter(Boolean))];

  // One pass over the addresses, until the file is whole. Each adds to what already arrived where its server allows it.
  // An address that cannot be reached, breaks off or does not have this file makes way for the next one.
  async function attempt(signal) {
    const list = addresses();
    let without = 0; // said that it does not have the file
    for (const address of list) {
      let have = sizeOf(partial);
      const quiet = new AbortController();
      let stall = null;
      const alive = (ms) => { clearTimeout(stall); stall = setTimeout(() => quiet.abort(), ms); };
      alive(Math.min(connectMs, stallMs));
      let fd = null;
      try {
        const res = await fetchImpl(address, {
          signal: AbortSignal.any([signal, quiet.signal]),
          ...(have ? { headers: { Range: `bytes=${have}-` } } : {}),
        });
        const drop = () => res.body?.cancel?.().catch?.(() => {});
        if (res.status === 404) { drop(); without += 1; continue; }
        if (res.status === 416) { drop(); fs.rmSync(partial, { force: true }); continue; }
        if (!res.ok || !res.body) { drop(); continue; }
        if (res.status !== 206) have = 0; // the server sends all of it again
        // A page or another file answered under this name is not this file.
        const total = res.status === 206 ? Number(String(res.headers.get('content-range') || '').split('/')[1]) : Number(res.headers.get('content-length'));
        if (total > 0 && total !== wanted.size) { drop(); without += 1; continue; }
        fd = fs.openSync(partial, have ? 'a' : 'w');
        for await (const chunk of res.body) {
          if (signal.aborted) return;
          alive(stallMs);
          have += chunk.length;
          if (have > wanted.size) { fs.closeSync(fd); fd = null; fs.rmSync(partial, { force: true }); throw failure('damaged'); }
          fs.writeSync(fd, chunk);
          state = { step: 'fetching', progress: have / wanted.size };
        }
        if (have === wanted.size) return;
      } catch (err) {
        if (signal.aborted) return;
        if (err.kind === 'damaged') throw err;
        if (err.code === 'ENOSPC') throw failure('space');
      } finally {
        clearTimeout(stall);
        if (fd !== null) fs.closeSync(fd);
      }
    }
    if (list.length > 0 && without === list.length) throw failure('missing');
    throw failure('retry');
  }

  // Into `zip`, whole and matching the pin.
  async function download(signal) {
    let tries = 0;
    let damaged = 0;
    for (;;) {
      if (signal.aborted) return false;
      const before = sizeOf(partial);
      if (before !== wanted.size) {
        try { await attempt(signal); } catch (err) {
          if (signal.aborted) return false;
          if (err.kind === 'missing' || err.kind === 'space') throw err;
          if (err.kind === 'damaged' && (damaged += 1) > 1) throw err;
          tries = sizeOf(partial) > before ? 0 : tries + 1; // as long as something arrives it goes on
          if (tries >= waitsMs.length) throw failure('connection');
          state = { step: 'waiting', progress: sizeOf(partial) / wanted.size };
          await pause(waitsMs[tries], signal);
          continue;
        }
      }
      if (signal.aborted) return false;
      state = { step: 'unpacking', progress: 1 };
      if ((await sha256File(partial)) === wanted.sha256) break;
      fs.rmSync(partial, { force: true });
      if ((damaged += 1) > 1) throw failure('damaged');
    }
    fs.renameSync(partial, zip);
    return true;
  }

  async function run(signal) {
    fs.mkdirSync(speechRoot(ensureStateRoot(stateRoot)), { recursive: true });
    for (const name of fs.readdirSync(root)) { // what an older version or a stopped unpacking left behind
      const file = path.join(root, name);
      if (((name.endsWith('.part') || name.endsWith('.zip')) && file !== partial && file !== zip) || name.startsWith('staging-')) fs.rmSync(file, { recursive: true, force: true });
    }
    // A download that is whole already is not fetched again: only the unpacking is left.
    if (fs.existsSync(zip) && (sizeOf(zip) !== wanted.size || (await sha256File(zip)) !== wanted.sha256)) fs.rmSync(zip, { force: true });
    const whole = fs.existsSync(zip);
    state = { step: whole ? 'unpacking' : 'fetching', progress: whole ? 1 : sizeOf(partial) / wanted.size };
    if (free(root) < (whole ? 0 : wanted.size - sizeOf(partial)) + wanted.unpacked) throw failure('space');
    if (!whole && !(await download(signal))) return false;
    if (signal.aborted) return false;
    state = { step: 'unpacking', progress: 1 };
    try {
      await extractAndSwap({ root, archivePath: zip, platform, marker: { sha256: wanted.sha256, file: wanted.file }, ...(runImpl ? { runImpl } : {}), beforeSwap, swapReleaseDelayMs });
    } catch (err) {
      throw failure(err.code === 'ENOSPC' ? 'space' : 'unpack');
    }
    if (!present()) { fs.rmSync(path.join(root, 'installed.json'), { force: true }); fs.rmSync(zip, { force: true }); throw failure('unpack'); }
    fs.rmSync(zip, { force: true });
    fs.rmSync(path.join(root, 'previous'), { recursive: true, force: true });
    return true;
  }

  // Resolves true once the files are there. A second call while one runs joins it.
  function start() {
    if (ready()) return Promise.resolve(true);
    if (running) return running;
    const control = new AbortController();
    stopped = control;
    const work = run(control.signal)
      .then((ok) => { if (stopped === control) state = null; return ok; })
      .catch((err) => { if (stopped === control) state = { step: 'failed', progress: 0, say: SAY[err.kind] || SAY.unpack }; return false; })
      .finally(() => { if (running === work) running = null; });
    running = work;
    return work;
  }

  // What arrived is kept for the next time.
  function stop() {
    stopped?.abort();
    stopped = null;
    running = null;
    state = null;
  }

  return { dir: speechDir(stateRoot), size: wanted.size, ready, present, start, stop, status: () => state };
}

module.exports = { createSpeechFetch, readSpeechPin, speechDir, checkUrl };
