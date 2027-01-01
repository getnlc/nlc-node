'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const SELF_UPDATE_PATH = path.resolve(__dirname, '..', '..', 'lib', 'nlc-node', 'self-update.cjs');
const selfUpdate = require(SELF_UPDATE_PATH);
const { createSelfUpdater, launchInstaller, normalizeDownloadBase, psQuote, BUILD_FILE, ATTEMPT_FILE, DOWNLOAD_RETRY_MS, INSTALL_RETRY_MS } = selfUpdate;

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const VALID_SCRIPT = '#!/bin/sh\necho "Installing NLC Node"\n';
const FIVE_MIN_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

function tmpStateRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-self-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readAttempt(stateRoot) {
  return JSON.parse(fs.readFileSync(path.join(stateRoot, ATTEMPT_FILE), 'utf8'));
}

function makeNotice(sha256 = SHA_A) {
  return { payload: 'linux-x64.tar.gz', sha256 };
}

function okScriptResponse(body = VALID_SCRIPT) {
  return {
    ok: true,
    status: 200,
    async text() { return body; },
  };
}

function createHarness(t, opts = {}) {
  const stateRoot = opts.stateRoot || tmpStateRoot(t);
  let clock = opts.startAt !== undefined ? opts.startAt : 1_700_000_000_000;
  let fetchCalls = 0;
  let launchCalls = 0;
  const fetchImpl = async (...args) => {
    fetchCalls += 1;
    if (opts.fetchImpl) return opts.fetchImpl(fetchCalls, ...args);
    return okScriptResponse();
  };
  const launch = async (details) => {
    launchCalls += 1;
    if (opts.launch) return opts.launch(launchCalls, details);
  };
  const updater = createSelfUpdater({
    stateRoot,
    origin: 'https://updates.example',
    platform: 'linux',
    arch: 'x64',
    fetchImpl,
    launch,
    now: () => clock,
    ...(opts.retryMs !== undefined ? { retryMs: opts.retryMs } : {}),
    ...(opts.downloadRetryMs !== undefined ? { downloadRetryMs: opts.downloadRetryMs } : {}),
    ...(opts.installRetryMs !== undefined ? { installRetryMs: opts.installRetryMs } : {}),
  });
  return {
    stateRoot,
    updater,
    logPath: path.join(stateRoot, 'update', 'update.log'),
    get clock() { return clock; },
    advance(ms) { clock += ms; },
    setClock(ms) { clock = ms; },
    get fetchCalls() { return fetchCalls; },
    get launchCalls() { return launchCalls; },
  };
}

test('exports 5-minute download and 1-hour install cooldown constants', () => {
  assert.equal(DOWNLOAD_RETRY_MS, FIVE_MIN_MS);
  assert.equal(INSTALL_RETRY_MS, ONE_HOUR_MS);
});

test('in-process fetch network error records download failure, waits at 4m59s, retries at 5m00s', async (t) => {
  const h = createHarness(t, {
    fetchImpl: async (n) => {
      if (n === 1) throw new Error('socket hang up');
      return okScriptResponse();
    },
  });

  const first = await h.updater.handleNotice(makeNotice());
  assert.equal(first.status, 'failed');
  assert.deepEqual(readAttempt(h.stateRoot), {
    sha256: SHA_A,
    at: h.clock,
    failureKind: 'download',
  });

  h.advance(FIVE_MIN_MS - 1000);
  const stillWaiting = await h.updater.handleNotice(makeNotice());
  assert.equal(stillWaiting.status, 'waiting');
  assert.equal(h.fetchCalls, 1);

  h.advance(1000);
  const retried = await h.updater.handleNotice(makeNotice());
  assert.equal(retried.status, 'started');
  assert.equal(h.fetchCalls, 2);
  assert.equal(h.launchCalls, 1);
});

test('in-process HTTP 503 records download failure, waits at 4m59s, retries at 5m00s', async (t) => {
  const h = createHarness(t, {
    fetchImpl: async (n) => {
      if (n === 1) return { ok: false, status: 503, async text() { return 'Service Unavailable'; } };
      return okScriptResponse();
    },
  });

  const first = await h.updater.handleNotice(makeNotice());
  assert.equal(first.status, 'unavailable');
  assert.deepEqual(readAttempt(h.stateRoot), {
    sha256: SHA_A,
    at: h.clock,
    failureKind: 'download',
  });

  h.advance(FIVE_MIN_MS - 1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');
  assert.equal(h.fetchCalls, 1);

  h.advance(1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  assert.equal(h.fetchCalls, 2);
});

test('in-process stream body read throw records download failure, waits at 4m59s, retries at 5m00s', async (t) => {
  const h = createHarness(t, {
    fetchImpl: async (n) => {
      if (n === 1) {
        return {
          ok: true,
          status: 200,
          async text() { throw new Error('premature close'); },
        };
      }
      return okScriptResponse();
    },
  });

  const first = await h.updater.handleNotice(makeNotice());
  assert.equal(first.status, 'failed');
  assert.deepEqual(readAttempt(h.stateRoot), {
    sha256: SHA_A,
    at: h.clock,
    failureKind: 'download',
  });

  h.advance(FIVE_MIN_MS - 1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

  h.advance(1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  assert.equal(h.fetchCalls, 2);
});

for (const [label, badBody] of [
  ['empty body', ''],
  ['proxy HTML body', '<html><body>502 Bad Gateway</body></html>'],
  ['oversized body', '# NLC Node\n' + 'x'.repeat(401 * 1024)],
]) {
  test(`in-process invalid script (${label}) records download failure, waits at 4m59s, retries at 5m00s`, async (t) => {
    const h = createHarness(t, {
      fetchImpl: async (n) => okScriptResponse(n === 1 ? badBody : VALID_SCRIPT),
    });

    const first = await h.updater.handleNotice(makeNotice());
    assert.equal(first.status, 'unavailable');
    assert.deepEqual(readAttempt(h.stateRoot), {
      sha256: SHA_A,
      at: h.clock,
      failureKind: 'download',
    });

    h.advance(FIVE_MIN_MS - 1000);
    assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

    h.advance(1000);
    assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
    assert.equal(h.fetchCalls, 2);
  });
}

test('in-process launch failure records install failure, waits at 5m and 59m59s, retries at 60m00s', async (t) => {
  const h = createHarness(t, {
    launch: async (n) => {
      if (n === 1) throw new Error('scheduler unavailable');
    },
  });

  const first = await h.updater.handleNotice(makeNotice());
  assert.equal(first.status, 'failed');
  assert.deepEqual(readAttempt(h.stateRoot), {
    sha256: SHA_A,
    at: h.clock,
    failureKind: 'install',
  });

  h.advance(FIVE_MIN_MS);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

  h.advance(ONE_HOUR_MS - FIVE_MIN_MS - 1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');
  assert.equal(h.launchCalls, 1);

  h.advance(1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  assert.equal(h.launchCalls, 2);
});

for (const [label, logOutput] of [
  ['interrupted mid-download before 2/5', 'Installing NLC Node for this Linux computer (no password needed)...\n1/5  Downloading NLC Node...\n'],
  ['download did not work', '1/5  Downloading NLC Node...\nNLC Node could not be installed: the download did not work. NLC may still be preparing it; please try again in a few minutes.\n'],
  ['download check file did not arrive', '1/5  Downloading NLC Node...\nNLC Node could not be installed: the download check file did not arrive. Please try again.\n'],
  ['download is damaged', '1/5  Downloading NLC Node...\nNLC Node could not be installed: the download is damaged (its check did not match). Nothing was installed. Please try again.\n'],
]) {
  test(`out-of-process update.log download failure (${label}) waits at 4m59s and retries at 5m00s`, async (t) => {
    const h = createHarness(t);

    const first = await h.updater.handleNotice(makeNotice());
    assert.equal(first.status, 'started');
    assert.deepEqual(readAttempt(h.stateRoot), {
      sha256: SHA_A,
      at: h.clock,
      stage: 'launched',
      logOffset: 0,
    });

    fs.appendFileSync(h.logPath, logOutput, 'utf8');

    h.advance(FIVE_MIN_MS - 1000);
    assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');
    assert.equal(h.launchCalls, 1);

    h.advance(1000);
    assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
    assert.equal(h.launchCalls, 2);
  });
}

test('out-of-process announced-build checksum mismatch uses 1-hour cooldown', async (t) => {
  const h = createHarness(t);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');

  fs.appendFileSync(
    h.logPath,
    '1/5  Downloading NLC Node...\nNLC Node could not be installed: the published build is not the one that was announced. Nothing was installed.\n',
    'utf8',
  );

  h.advance(FIVE_MIN_MS);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

  h.advance(ONE_HOUR_MS - FIVE_MIN_MS - 1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

  h.advance(1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  assert.equal(h.launchCalls, 2);
});

for (const [label, logOutput] of [
  ['stopped at 2/5 putting it in place', '1/5  Downloading NLC Node...\n2/5  Putting it in place...\n'],
  ['could not be unpacked', '1/5  Downloading NLC Node...\n2/5  Putting it in place...\nNLC Node could not be installed: the download could not be unpacked.\n'],
  ['did not hold NLC Node', '1/5  Downloading NLC Node...\n2/5  Putting it in place...\nNLC Node could not be installed: the download did not hold NLC Node.\n'],
  ['stopped at 4/5 starting', '1/5  Downloading NLC Node...\n2/5  Putting it in place...\n3/5  Setting it to start...\n4/5  Starting NLC Node...\n'],
  ['NLC Node did not start', '1/5  Downloading NLC Node...\n2/5  Putting it in place...\n4/5  Starting NLC Node...\nNLC Node could not be installed: NLC Node did not start.\n'],
]) {
  test(`out-of-process install/launch failure (${label}) waits at 5m and 59m59s, retries at 60m00s`, async (t) => {
    const h = createHarness(t);
    assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
    fs.appendFileSync(h.logPath, logOutput, 'utf8');

    h.advance(FIVE_MIN_MS);
    assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

    h.advance(ONE_HOUR_MS - FIVE_MIN_MS - 1000);
    assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

    h.advance(1000);
    assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
    assert.equal(h.launchCalls, 2);
  });
}

test('out-of-process zero-output runner failure falls back safely to 1-hour cooldown', async (t) => {
  const h = createHarness(t);
  fs.mkdirSync(path.dirname(h.logPath), { recursive: true });
  // Pre-existing download line before this launch must not be misattributed to a silent runner.
  fs.writeFileSync(h.logPath, '1/5  Downloading NLC Node...\nthe download did not work.\n', 'utf8');
  const initialSize = fs.statSync(h.logPath).size;

  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  assert.equal(readAttempt(h.stateRoot).logOffset, initialSize);

  h.advance(FIVE_MIN_MS);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

  h.advance(ONE_HOUR_MS - FIVE_MIN_MS - 1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

  h.advance(1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  assert.equal(h.launchCalls, 2);
});

test('logOffset isolates newer 1/5 download drop from prior 2/5 install failure', async (t) => {
  const h = createHarness(t);

  // Attempt 1 fails at 2/5 -> 1-hour cooldown.
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  const firstLog = '1/5  Downloading NLC Node...\n2/5  Putting it in place...\nNLC Node could not be installed: NLC Node did not start.\n';
  fs.appendFileSync(h.logPath, firstLog, 'utf8');

  h.advance(FIVE_MIN_MS);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

  // After 1 hour, attempt 2 runs with logOffset past attempt 1 and drops during 1/5 download.
  h.advance(ONE_HOUR_MS - FIVE_MIN_MS);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  assert.equal(readAttempt(h.stateRoot).logOffset, Buffer.byteLength(firstLog, 'utf8'));

  fs.appendFileSync(h.logPath, '1/5  Downloading NLC Node...\nNLC Node could not be installed: the download did not work.\n', 'utf8');

  h.advance(FIVE_MIN_MS - 1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

  h.advance(1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  assert.equal(h.launchCalls, 3);
});

test('handles update.log truncation (stat.size < logOffset) safely', async (t) => {
  const h = createHarness(t);
  fs.mkdirSync(path.dirname(h.logPath), { recursive: true });
  fs.writeFileSync(h.logPath, 'x'.repeat(2048) + '\n', 'utf8');

  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  assert.ok(readAttempt(h.stateRoot).logOffset > 2000);

  // Log rotated/truncated to a short download failure.
  fs.writeFileSync(h.logPath, '1/5  Downloading NLC Node...\nConnection reset by peer\n', 'utf8');

  h.advance(FIVE_MIN_MS - 1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

  h.advance(1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  assert.equal(h.launchCalls, 2);
});

test('legacy update-attempt.json without failureKind or stage falls back safely to 1-hour cooldown', async (t) => {
  const h = createHarness(t);
  fs.writeFileSync(
    path.join(h.stateRoot, ATTEMPT_FILE),
    JSON.stringify({ sha256: SHA_A, at: h.clock }) + '\n',
    'utf8',
  );

  h.advance(FIVE_MIN_MS);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

  h.advance(ONE_HOUR_MS - FIVE_MIN_MS - 1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'waiting');

  h.advance(1000);
  assert.equal((await h.updater.handleNotice(makeNotice())).status, 'started');
  assert.equal(h.launchCalls, 1);
});

test('already-installed build returns current and does not write update-attempt.json', async (t) => {
  const h = createHarness(t);
  fs.writeFileSync(path.join(h.stateRoot, BUILD_FILE), `${SHA_A}\n`, 'utf8');

  const res = await h.updater.handleNotice(makeNotice(SHA_A));
  assert.equal(res.status, 'current');
  assert.equal(fs.existsSync(path.join(h.stateRoot, ATTEMPT_FILE)), false);
  assert.equal(h.fetchCalls, 0);
  assert.equal(h.launchCalls, 0);
});

test('newer sha256 immediately attempts without waiting on prior build cooldown', async (t) => {
  const h = createHarness(t, {
    launch: async (n) => {
      if (n === 1) throw new Error('install failed on build A');
    },
  });

  assert.equal((await h.updater.handleNotice(makeNotice(SHA_A))).status, 'failed');
  assert.equal(readAttempt(h.stateRoot).failureKind, 'install');

  // Even 1 second later, a newer build SHA_B bypasses SHA_A's 1-hour cooldown.
  h.advance(1000);
  const res = await h.updater.handleNotice(makeNotice(SHA_B));
  assert.equal(res.status, 'started');
  assert.equal(res.sha256, SHA_B);
  assert.equal(h.launchCalls, 2);
});

test('custom retryMs and explicit downloadRetryMs/installRetryMs overrides are respected', async (t) => {
  // Legacy single retryMs override applies to both download and install failures.
  const legacy = createHarness(t, {
    retryMs: 30_000,
    fetchImpl: async (n) => (n === 1 ? { ok: false, status: 503, async text() { return ''; } } : okScriptResponse()),
  });
  assert.equal((await legacy.updater.handleNotice(makeNotice())).status, 'unavailable');
  legacy.advance(29_000);
  assert.equal((await legacy.updater.handleNotice(makeNotice())).status, 'waiting');
  legacy.advance(1_000);
  assert.equal((await legacy.updater.handleNotice(makeNotice())).status, 'started');

  // Explicit downloadRetryMs and installRetryMs overrides are respected independently.
  const custom = createHarness(t, {
    downloadRetryMs: 10_000,
    installRetryMs: 90_000,
    fetchImpl: async (n) => (n === 1 ? { ok: false, status: 503, async text() { return ''; } } : okScriptResponse()),
    launch: async (n) => {
      if (n === 1) throw new Error('launch failed');
    },
  });

  assert.equal((await custom.updater.handleNotice(makeNotice())).status, 'unavailable');
  custom.advance(9_000);
  assert.equal((await custom.updater.handleNotice(makeNotice())).status, 'waiting');
  custom.advance(1_000);
  assert.equal((await custom.updater.handleNotice(makeNotice())).status, 'failed');
  assert.equal(readAttempt(custom.stateRoot).failureKind, 'install');

  custom.advance(89_000);
  assert.equal((await custom.updater.handleNotice(makeNotice())).status, 'waiting');
  custom.advance(1_000);
  assert.equal((await custom.updater.handleNotice(makeNotice())).status, 'started');
});

test('event-driven invariant: self-update.cjs contains no setInterval or setTimeout polling loops', () => {
  const src = fs.readFileSync(SELF_UPDATE_PATH, 'utf8');
  assert.equal(/\bsetInterval\s*\(/.test(src), false, 'self-update.cjs must not use setInterval');
  assert.equal(/\bsetTimeout\s*\(/.test(src), false, 'self-update.cjs must not use setTimeout');
});

function signPayloadLine(privateKey, sha256, fileName) {
  const text = `${sha256}  ${fileName}\n`;
  const sig = crypto.sign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64');
  return { text, sig };
}

test('Central 404 fallback to stale paired server (fetchedSha !== normSha) fails closed with origin_stale_build and 5m download cooldown (not invalid_signature)', async (t) => {
  const pair = crypto.generateKeyPairSync('ed25519');
  const pubB64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const oldRel = signPayloadLine(pair.privateKey, SHA_A, 'payload-win-x64.zip');
  const newRel = signPayloadLine(pair.privateKey, SHA_B, 'payload-win-x64.zip');

  const stateRoot = tmpStateRoot(t);
  const nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-stale-node-'));
  t.after(() => fs.rmSync(nodeDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(nodeDir, 'node-install'), { recursive: true });
  fs.writeFileSync(path.join(nodeDir, 'node-install', 'install.ps1'), "# NLC Node\n$Origin = '__NLC_ORIGIN__'\n", 'utf8');

  let clock = 1_700_000_000_000;
  let centralPublished = false;
  const launches = [];
  const updater = createSelfUpdater({
    stateRoot,
    origin: 'https://paired.example',
    platform: 'win32',
    arch: 'x64',
    nodeDir,
    updatePublicKey: pubB64,
    now: () => clock,
    fetchImpl: async (url) => {
      const u = String(url);
      if (centralPublished && u === 'https://central.example/downloads/nlc-node/current/payload-win-x64.zip.sha256.sig') {
        return { ok: true, status: 200, async text() { return newRel.sig; } };
      }
      if (centralPublished && u === 'https://central.example/downloads/nlc-node/current/payload-win-x64.zip.sha256') {
        return { ok: true, status: 200, async text() { return newRel.text; } };
      }
      if (u === 'https://paired.example/downloads/nlc-node/payload/win-x64.zip.sha256.sig') {
        return { ok: true, status: 200, async text() { return oldRel.sig; } };
      }
      if (u === 'https://paired.example/downloads/nlc-node/payload/win-x64.zip.sha256') {
        return { ok: true, status: 200, async text() { return oldRel.text; } };
      }
      return { ok: false, status: 404, async text() { return ''; } };
    },
    launch: async (d) => { launches.push(d); },
  });

  const first = await updater.checkNow(
    { sha256: { 'payload-win-x64.zip': SHA_B } },
    { centralOrigin: 'https://central.example' },
  );
  assert.equal(first.reason, 'origin_stale_build');
  assert.equal(launches.length, 0);
  const attempt = readAttempt(stateRoot);
  assert.equal(attempt.failureKind, 'download');
  assert.equal(attempt.error, 'origin_stale_build');

  // Waits at 4m59s, retries at 5m00s (NOT 1-hour invalid_signature lockout).
  clock += FIVE_MIN_MS - 1000;
  assert.equal((await updater.checkNow({ sha256: { 'payload-win-x64.zip': SHA_B } }, { centralOrigin: 'https://central.example' })).status, 'waiting');

  centralPublished = true;
  clock += 1000;
  const recovered = await updater.checkNow({ sha256: { 'payload-win-x64.zip': SHA_B } }, { centralOrigin: 'https://central.example' });
  assert.deepEqual(recovered, { status: 'started', sha256: SHA_B });
  assert.equal(launches.length, 1);
  assert.equal(launches[0].downloadBase, 'https://central.example/downloads/nlc-node/current');
});

test('tampered signature when fetchedSha === normSha fails closed with invalid_signature and 1-hour install lockout', async (t) => {
  const realPair = crypto.generateKeyPairSync('ed25519');
  const forgedPair = crypto.generateKeyPairSync('ed25519');
  const pubB64 = realPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const forged = signPayloadLine(forgedPair.privateKey, SHA_B, 'payload-win-x64.zip');

  const stateRoot = tmpStateRoot(t);
  const nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-tamper-node-'));
  t.after(() => fs.rmSync(nodeDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(nodeDir, 'node-install'), { recursive: true });
  fs.writeFileSync(path.join(nodeDir, 'node-install', 'install.ps1'), "# NLC Node\n$Origin = '__NLC_ORIGIN__'\n", 'utf8');

  let clock = 1_700_000_000_000;
  let launches = 0;
  const updater = createSelfUpdater({
    stateRoot,
    origin: 'https://paired.example',
    platform: 'win32',
    arch: 'x64',
    nodeDir,
    updatePublicKey: pubB64,
    now: () => clock,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith('.sha256.sig')) return { ok: true, status: 200, async text() { return forged.sig; } };
      if (u.endsWith('.sha256')) return { ok: true, status: 200, async text() { return forged.text; } };
      return { ok: false, status: 404, async text() { return ''; } };
    },
    launch: async () => { launches += 1; },
  });

  const first = await updater.checkNow(
    { sha256: { 'payload-win-x64.zip': SHA_B } },
    { centralOrigin: 'https://central.example' },
  );
  assert.deepEqual(first, { status: 'untrusted', reason: 'invalid_signature' });
  assert.equal(launches, 0);
  const attempt = readAttempt(stateRoot);
  assert.equal(attempt.failureKind, 'install');
  assert.equal(attempt.error, 'invalid_signature');

  // Enforces 1-hour install cooldown (still waiting at 5m and 59m59s).
  clock += FIVE_MIN_MS;
  assert.equal((await updater.checkNow({ sha256: { 'payload-win-x64.zip': SHA_B } }, { centralOrigin: 'https://central.example' })).status, 'waiting');
  clock += ONE_HOUR_MS - FIVE_MIN_MS - 1000;
  assert.equal((await updater.checkNow({ sha256: { 'payload-win-x64.zip': SHA_B } }, { centralOrigin: 'https://central.example' })).status, 'waiting');
});

test('launchInstaller writes NLC_NODE_DOWNLOAD_BASE when set and explicitly clears it for paired-origin runners on Windows, Linux, and macOS', async (t) => {
  const dir = tmpStateRoot(t);
  const noopExec = (_file, _args, _opts, cb) => cb(null);

  const winRunner = path.join(dir, 'run-win.ps1');
  await launchInstaller({
    platform: 'win32',
    scriptPath: path.join(dir, 'install.ps1'),
    runnerPath: winRunner,
    sha256: SHA_A,
    downloadBase: 'https://central.example/downloads/nlc-node/current',
    execFileImpl: noopExec,
  });
  const winText = fs.readFileSync(winRunner, 'utf8');
  assert.match(winText, /\$env:NLC_NODE_DOWNLOAD_BASE = 'https:\/\/central\.example\/downloads\/nlc-node\/current'/);

  const linRunner = path.join(dir, 'run-linux.sh');
  await launchInstaller({
    platform: 'linux',
    scriptPath: path.join(dir, 'install.sh'),
    runnerPath: linRunner,
    sha256: SHA_A,
    downloadBase: 'https://central.example/downloads/nlc-node/current',
    execFileImpl: noopExec,
  });
  const linText = fs.readFileSync(linRunner, 'utf8');
  assert.match(linText, /NLC_NODE_DOWNLOAD_BASE='https:\/\/central\.example\/downloads\/nlc-node\/current'/);

  const macRunner = path.join(dir, 'run-mac.sh');
  await launchInstaller({
    platform: 'darwin',
    scriptPath: path.join(dir, 'install.sh'),
    runnerPath: macRunner,
    sha256: SHA_A,
    downloadBase: 'https://central.example/downloads/nlc-node/current',
    execFileImpl: noopExec,
  });
  const macText = fs.readFileSync(macRunner, 'utf8');
  assert.match(macText, /NLC_NODE_DOWNLOAD_BASE='https:\/\/central\.example\/downloads\/nlc-node\/current'/);

  // Paired-origin updates (empty downloadBase) must explicitly clear any ambient NLC_NODE_DOWNLOAD_BASE.
  const winDefaultRunner = path.join(dir, 'run-win-default.ps1');
  await launchInstaller({
    platform: 'win32',
    scriptPath: path.join(dir, 'install.ps1'),
    runnerPath: winDefaultRunner,
    sha256: SHA_A,
    execFileImpl: noopExec,
  });
  assert.match(
    fs.readFileSync(winDefaultRunner, 'utf8'),
    /Remove-Item Env:NLC_NODE_DOWNLOAD_BASE -ErrorAction SilentlyContinue/,
    'Windows paired-origin runner must explicitly clear ambient NLC_NODE_DOWNLOAD_BASE',
  );

  const linDefaultRunner = path.join(dir, 'run-linux-default.sh');
  await launchInstaller({
    platform: 'linux',
    scriptPath: path.join(dir, 'install.sh'),
    runnerPath: linDefaultRunner,
    sha256: SHA_A,
    execFileImpl: noopExec,
  });
  assert.match(
    fs.readFileSync(linDefaultRunner, 'utf8'),
    /\bNLC_NODE_DOWNLOAD_BASE=''\s/,
    'Linux paired-origin runner must override ambient NLC_NODE_DOWNLOAD_BASE with empty string',
  );

  const macDefaultRunner = path.join(dir, 'run-mac-default.sh');
  await launchInstaller({
    platform: 'darwin',
    scriptPath: path.join(dir, 'install.sh'),
    runnerPath: macDefaultRunner,
    sha256: SHA_A,
    execFileImpl: noopExec,
  });
  assert.match(
    fs.readFileSync(macDefaultRunner, 'utf8'),
    /\bNLC_NODE_DOWNLOAD_BASE=''\s/,
    'macOS paired-origin runner must override ambient NLC_NODE_DOWNLOAD_BASE with empty string',
  );
});

test('psQuote doubles PowerShell 5.1 single quotes and normalizeDownloadBase/launchInstaller reject metacharacters, traversal, queries, fragments, control chars, and non-ASCII', async (t) => {
  assert.equal(psQuote("a'b"), "'a''b'");
  assert.equal(psQuote('a\u2018b\u2019c\u201ad\u201be'), "'a\u2018\u2018b\u2019\u2019c\u201a\u201ad\u201b\u201be'");

  assert.equal(
    normalizeDownloadBase('https://central.example/downloads/nlc-node/current/'),
    'https://central.example/downloads/nlc-node/current',
  );
  assert.equal(
    normalizeDownloadBase('http://127.0.0.1:8080/downloads/nlc-node/current/'),
    'http://127.0.0.1:8080/downloads/nlc-node/current',
  );

  const dir = tmpStateRoot(t);
  const noopExec = (_file, _args, _opts, cb) => cb(null);
  const invalidBases = [
    'https://central.example/downloads?foo=bar',
    'https://central.example/downloads#frag',
    'https://central.example/downloads/../other',
    'https://central.example/downloads/..',
    'https://central.example/downloads\\other',
    'https://central.example/downloads/{a,b}',
    'https://central.example/downloads/[0-9]',
    'https://central.example/downloads/%2e%2e',
    'https://central.example/downloads\x07x',
    'https://central.example/downloads\nfoo',
    'https://central.example/downloads/\u2018x\u2019',
    'https://..',
    'https://.',
    'https://-bad.example/downloads',
    'https://a..b.example/downloads',
    'http://evil.example/downloads',
    'http://localhost.evil.example/downloads',
    'https://user@central.example/downloads',
  ];
  for (const bad of invalidBases) {
    assert.equal(normalizeDownloadBase(bad), '', `normalizeDownloadBase must reject ${JSON.stringify(bad)}`);
    await assert.rejects(
      () => launchInstaller({
        platform: 'win32',
        scriptPath: path.join(dir, 'install.ps1'),
        runnerPath: path.join(dir, 'run-bad.ps1'),
        sha256: SHA_A,
        downloadBase: bad,
        execFileImpl: noopExec,
      }),
      /invalid downloadBase/,
      `launchInstaller must reject ${JSON.stringify(bad)}`,
    );
  }
});

test('transient Central 5xx/429/network outage with legacy paired 404 records signature_fetch_failed (5m download cooldown), not missing_signature (1h lockout)', async (t) => {
  const pair = crypto.generateKeyPairSync('ed25519');
  const pubB64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const newRel = signPayloadLine(pair.privateKey, SHA_B, 'payload-win-x64.zip');

  const nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-transient-node-'));
  t.after(() => fs.rmSync(nodeDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(nodeDir, 'node-install'), { recursive: true });
  fs.writeFileSync(path.join(nodeDir, 'node-install', 'install.ps1'), "# NLC Node\n$Origin = '__NLC_ORIGIN__'\n", 'utf8');

  for (const [label, centralErr] of [
    ['HTTP 503', async () => ({ ok: false, status: 503, async text() { return 'unavailable'; } })],
    ['HTTP 429', async () => ({ ok: false, status: 429, async text() { return 'rate limited'; } })],
    ['network error', async () => { throw new Error('ECONNRESET'); }],
  ]) {
    const stateRoot = tmpStateRoot(t);
    let clock = 1_700_000_000_000;
    let recovered = false;
    const launches = [];
    const updater = createSelfUpdater({
      stateRoot,
      origin: 'https://paired.example',
      platform: 'win32',
      arch: 'x64',
      nodeDir,
      updatePublicKey: pubB64,
      now: () => clock,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.startsWith('https://central.example/')) {
          if (!recovered) return centralErr();
          if (u.endsWith('.sha256.sig')) return { ok: true, status: 200, async text() { return newRel.sig; } };
          if (u.endsWith('.sha256')) return { ok: true, status: 200, async text() { return newRel.text; } };
        }
        // Legacy paired server returns 404 for .sha256.sig.
        return { ok: false, status: 404, async text() { return ''; } };
      },
      launch: async (d) => { launches.push(d); },
    });

    const first = await updater.checkNow(
      { sha256: { 'payload-win-x64.zip': SHA_B } },
      { centralOrigin: 'https://central.example' },
    );
    assert.deepEqual(first, { status: 'unavailable', reason: 'signature_fetch_failed' }, `${label} must classify as transient signature_fetch_failed`);
    assert.equal(launches.length, 0);
    const attempt = readAttempt(stateRoot);
    assert.equal(attempt.failureKind, 'download', `${label} must use download retry cooldown`);
    assert.equal(attempt.error, 'signature_fetch_failed');

    // Waits at 4m59s, retries and succeeds at 5m00s (not 1-hour lockout).
    clock += FIVE_MIN_MS - 1000;
    assert.equal((await updater.checkNow({ sha256: { 'payload-win-x64.zip': SHA_B } }, { centralOrigin: 'https://central.example' })).status, 'waiting');

    recovered = true;
    clock += 1000;
    const retry = await updater.checkNow({ sha256: { 'payload-win-x64.zip': SHA_B } }, { centralOrigin: 'https://central.example' });
    assert.deepEqual(retry, { status: 'started', sha256: SHA_B });
    assert.equal(launches.length, 1);
  }
});

test('unsigned ping checkNow falling back from Central 404 to paired .sha256 does not redundantly re-fetch Central .sha256', async (t) => {
  const fetches = [];
  const stateRoot = tmpStateRoot(t);
  const updater = createSelfUpdater({
    stateRoot,
    origin: 'https://paired.example',
    platform: 'linux',
    arch: 'x64',
    fetchImpl: async (url) => {
      const u = String(url);
      fetches.push(u);
      if (u === 'https://central.example/downloads/nlc-node/current/payload-linux-x64.tar.gz.sha256') {
        return { ok: false, status: 404, async text() { return ''; } };
      }
      if (u === 'https://paired.example/downloads/nlc-node/payload/linux-x64.tar.gz.sha256') {
        return { ok: true, status: 200, async text() { return `${SHA_A}  linux-x64.tar.gz\n`; } };
      }
      return okScriptResponse();
    },
    launch: async () => {},
  });

  const res = await updater.checkNow({ build: 'ping-1' }, { centralOrigin: 'https://central.example' });
  assert.deepEqual(res, { status: 'started', sha256: SHA_A });
  assert.deepEqual(fetches, [
    'https://central.example/downloads/nlc-node/current/payload-linux-x64.tar.gz.sha256',
    'https://paired.example/downloads/nlc-node/payload/linux-x64.tar.gz.sha256',
    'https://paired.example/downloads/nlc-node/install.sh',
  ]);
});

test('install.ps1 and install.sh validate NLC_NODE_DOWNLOAD_BASE strictly, use canonical filenames, and preserve $Origin', async (t) => {
  const ps1Path = path.join(ROOT, 'ui', 'lib', 'node-install', 'install.ps1');
  const ps1Copy = path.join(ROOT, 'installer', 'nlc-node', 'one-line', 'install.ps1');
  const shPath = path.join(ROOT, 'ui', 'lib', 'node-install', 'install.sh');
  const shCopy = path.join(ROOT, 'installer', 'nlc-node', 'one-line', 'install.sh');

  const ps1Src = fs.readFileSync(ps1Path, 'utf8');
  const shSrc = fs.readFileSync(shPath, 'utf8');
  assert.equal(ps1Src, fs.readFileSync(ps1Copy, 'utf8'), 'install.ps1 copies must stay byte-identical');
  assert.equal(shSrc, fs.readFileSync(shCopy, 'utf8'), 'install.sh copies must stay byte-identical');

  assert.match(ps1Src, /NLC_NODE_DOWNLOAD_BASE/, 'install.ps1 must support NLC_NODE_DOWNLOAD_BASE');
  assert.match(ps1Src, /payload-win-x64\.zip/, 'install.ps1 must fetch canonical payload-win-x64.zip when NLC_NODE_DOWNLOAD_BASE is set');
  assert.match(shSrc, /NLC_NODE_DOWNLOAD_BASE/, 'install.sh must support NLC_NODE_DOWNLOAD_BASE');
  assert.match(shSrc, /payload-macos-arm64\.tar\.gz/, 'install.sh must map mac-arm64 to canonical payload-macos-arm64.tar.gz');
  assert.match(shSrc, /payload-macos-x64\.tar\.gz/, 'install.sh must map mac-x64 to canonical payload-macos-x64.tar.gz');
  assert.match(shSrc, /payload-\$KIND\.tar\.gz/, 'install.sh must map linux arch to canonical payload-linux-*.tar.gz');

  const badBases = [
    'http://evil.example/downloads/nlc-node/current',
    'http://localhost.evil.example/downloads/nlc-node/current',
    'http://127.0.0.1.evil.example/downloads/nlc-node/current',
    'file:///C:/Windows/Temp',
    'https://user@evil.example/downloads',
    'https://central.example/downloads?foo=bar',
    'https://central.example/downloads#frag',
    'https://central.example/downloads/../other',
    'https://central.example/downloads/..',
    'https://central.example/downloads/{a,b}',
    'https://central.example/downloads/[0-9]',
    'https://central.example/downloads\\other',
    'https://..',
    'https://.',
    'https://-bad.example/downloads',
    'https://central.example/downloads/%2e%2e',
    'https://central.example/downloads/\u2018x\u2019',
    'https://central.example/downloads/\x07x',
  ];

  // Validate POSIX install.sh validate_download_base when sh is available.
  const shBin = process.platform === 'win32'
    ? (fs.existsSync('C:\\Program Files\\Git\\bin\\sh.exe') ? 'C:\\Program Files\\Git\\bin\\sh.exe' : '')
    : '/bin/sh';
  if (shBin) {
    const fnMatch = /^validate_download_base\(\) \{[\s\S]*?^\}/m.exec(shSrc);
    assert.ok(fnMatch, 'install.sh must define validate_download_base()');
    const shHarness = [
      fnMatch[0],
      'if validate_download_base "$TEST_BASE"; then echo VALID; else echo INVALID; fi',
    ].join('\n');
    for (const okBase of [
      'https://central.example/downloads/nlc-node/current',
      'https://central.example:8443/downloads/nlc-node/current/',
      'http://127.0.0.1:8080/downloads/nlc-node/current',
      'http://localhost/downloads/nlc-node/current',
    ]) {
      const r = spawnSync(shBin, ['-c', shHarness], { encoding: 'utf8', env: { ...process.env, TEST_BASE: okBase }, timeout: 10000 });
      assert.equal(r.status, 0);
      assert.equal(r.stdout.trim(), 'VALID', `install.sh must accept valid NLC_NODE_DOWNLOAD_BASE=${okBase}`);
    }
    for (const badBase of badBases) {
      const r = spawnSync(shBin, ['-c', shHarness], { encoding: 'utf8', env: { ...process.env, TEST_BASE: badBase }, timeout: 10000 });
      assert.equal(r.status, 0);
      assert.equal(r.stdout.trim(), 'INVALID', `install.sh must reject invalid NLC_NODE_DOWNLOAD_BASE=${JSON.stringify(badBase)}`);
    }
  }

  if (process.platform === 'win32') {
    const work = tmpStateRoot(t);
    const localAppData = path.join(work, 'local');
    fs.mkdirSync(localAppData, { recursive: true });
    const rendered = path.join(work, 'install-test.ps1');
    fs.writeFileSync(
      rendered,
      ps1Src.split('__NLC_ORIGIN__').join('https://paired.example').split('__NLC_LINK__').join(''),
      'utf8',
    );
    const badListPath = path.join(work, 'bad-bases.json');
    fs.writeFileSync(badListPath, JSON.stringify(badBases), 'utf8');
    const runnerPs1 = path.join(work, 'check-bad-bases.ps1');
    fs.writeFileSync(
      runnerPs1,
      [
        `$ErrorActionPreference = 'Stop'`,
        `$cases = Get-Content -Raw -LiteralPath ${JSON.stringify(badListPath)} | ConvertFrom-Json`,
        'foreach ($c in $cases) {',
        '  $env:NLC_NODE_DOWNLOAD_BASE = [string]$c',
        '  $threw = $false',
        '  try {',
        `    & ${JSON.stringify(rendered)}`,
        '  } catch {',
        '    $msg = $_.Exception.Message',
        '    if ($msg -notmatch "download address is not allowed") { throw "Unexpected error for [$c]: $msg" }',
        '    $threw = $true',
        '  }',
        '  if (-not $threw) { throw "Accepted invalid base: [$c]" }',
        '}',
        'Write-Output "ALL_BAD_REJECTED"',
      ].join('\r\n'),
      'utf8',
    );
    const badRes = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runnerPs1],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          LOCALAPPDATA: localAppData,
          APPDATA: localAppData,
          NLC_NODE_UNINSTALL: '',
          NLC_NODE_EXPECT_SHA: '',
        },
        timeout: 20000,
      },
    );
    assert.equal(badRes.status, 0, `install.ps1 negative validation batch failed: ${badRes.stdout}\n${badRes.stderr}`);
    assert.match(badRes.stdout, /ALL_BAD_REJECTED/);

    // Valid loopback NLC_NODE_DOWNLOAD_BASE fetches canonical payload-win-x64.zip + .sha256 from download base, not $Origin.
    const hits = [];
    const payloadBytes = Buffer.from('not-a-real-zip-for-sha-check');
    const payloadSha = crypto.createHash('sha256').update(payloadBytes).digest('hex');
    const server = http.createServer((req, res) => {
      hits.push(req.url);
      if (req.url === '/downloads/nlc-node/current/payload-win-x64.zip') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(payloadBytes);
        return;
      }
      if (req.url === '/downloads/nlc-node/current/payload-win-x64.zip.sha256') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${payloadSha}  payload-win-x64.zip\n`);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const { port } = server.address();

    // Expect SHA mismatch stops cleanly right after downloading and checking SHA, before touching install dir.
    // Must use async spawn (not spawnSync) so this process's loopback HTTP server can serve requests.
    const otherSha = 'f'.repeat(64);
    const dlRes = await new Promise((resolve, reject) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', rendered],
        {
          env: {
            ...process.env,
            LOCALAPPDATA: localAppData,
            APPDATA: localAppData,
            NLC_NODE_DOWNLOAD_BASE: `http://127.0.0.1:${port}/downloads/nlc-node/current/`,
            NLC_NODE_EXPECT_SHA: otherSha,
            NLC_NODE_UNINSTALL: '',
          },
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
    assert.notEqual(dlRes.status, 0, 'mismatched NLC_NODE_EXPECT_SHA must still fail closed');
    assert.match(`${dlRes.stdout}\n${dlRes.stderr}`, /not the one that was announced/i);
    assert.deepEqual(
      hits,
      [
        '/downloads/nlc-node/current/payload-win-x64.zip',
        '/downloads/nlc-node/current/payload-win-x64.zip.sha256',
      ],
      'install.ps1 must fetch canonical payload and .sha256 from validated NLC_NODE_DOWNLOAD_BASE',
    );
  }
});
