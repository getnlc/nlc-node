'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SELF_UPDATE_PATH = path.resolve(__dirname, '..', '..', 'lib', 'nlc-node', 'self-update.cjs');
const selfUpdate = require(SELF_UPDATE_PATH);
const { createSelfUpdater, BUILD_FILE, ATTEMPT_FILE, DOWNLOAD_RETRY_MS, INSTALL_RETRY_MS } = selfUpdate;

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
