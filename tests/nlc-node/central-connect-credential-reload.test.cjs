'use strict';
// NLC Node central-connect stops blind re-enroll token churn, prefers fresh dynamic credentials
// over stale boot-time static snapshots, fails over even on reason-less 403 /roster & /stream, and hot-reloads credentials.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createProvider } = require('../../lib/carrier-receiver-provider.cjs');
const { createCentralConnect } = require('../../lib/nlc-node/central-connect.cjs');
const { createCentralConnector } = require('../../lib/nlc-node/central.cjs');

function writeCred(file, { token, digest, sourceId = 'src-1', url = 'https://central.fixture/runtime/event' }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    sourceId,
    runtimeExchangeUrl: url,
    runtimeInstallationToken: token,
    localPrincipalDigest: digest,
  }));
}

test('1. createProvider prefers fresh dynamic getCredentials() over stale boot-time static credential', async () => {
  const stale = { runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'revoked-boot-tok', localPrincipalDigest: '1'.repeat(64) };
  const fresh = { runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'fresh-disk-tok', localPrincipalDigest: '1'.repeat(64) };
  let diskCreds = [stale];
  const seen = [];
  const provider = createProvider({
    credential: stale,
    credentials: [stale],
    getCredentials: () => diskCreds,
    admit: () => true,
    receiver: 'node',
    fetchImpl: async (url, init) => {
      seen.push({ path: new URL(url).pathname, auth: init.headers.authorization });
      if (init.headers.authorization === 'Bearer fresh-disk-tok') {
        return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [] }) };
      }
      return { ok: false, status: 403, text: async () => JSON.stringify({ error: 'Installation mail request refused' }) };
    },
  });
  // Simulate central-connect rotating the credential on disk while the receiver is already running
  diskCreds = [fresh];
  const roster = await provider.roster();
  assert.deepEqual(roster, { recipients: [] });
  assert.deepEqual(seen, [{ path: '/runtime/agentmail/roster', auth: 'Bearer fresh-disk-tok' }], 'must immediately use fresh dynamic credential without even hitting 403 on stale boot snapshot');
});

test('2. createProvider fails over on reason-less HTTP 403 on /roster and /stream when older Central omits reason', async () => {
  const revoked = { runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'revoked-tok', localPrincipalDigest: '2'.repeat(64) };
  const valid = { runtimeExchangeUrl: 'https://central.fixture/runtime/event', runtimeInstallationToken: 'valid-tok', localPrincipalDigest: '2'.repeat(64) };
  const seen = [];
  const provider = createProvider({
    credentials: [revoked, valid],
    admit: () => true,
    receiver: 'node',
    fetchImpl: async (url, init) => {
      seen.push({ path: new URL(url).pathname, auth: init.headers.authorization });
      if (init.headers.authorization === 'Bearer revoked-tok') {
        return { ok: false, status: 403, text: async () => JSON.stringify({ error: 'Installation mail request refused' }) };
      }
      if (String(url).endsWith('/stream')) {
        const enc = new TextEncoder();
        return { ok: true, status: 200, body: { async *[Symbol.asyncIterator]() { yield enc.encode('event: mail\nid: c1\ndata: {"cursor":"c1","events":[]}\n\n'); } } };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [] }) };
    },
  });
  const roster = await provider.roster();
  assert.deepEqual(roster, { recipients: [] });
  assert.deepEqual(seen, [
    { path: '/runtime/agentmail/roster', auth: 'Bearer revoked-tok' },
    { path: '/runtime/agentmail/roster', auth: 'Bearer valid-tok' },
  ]);
  // Explicit reloadCredentials clears activeKey and stream also fails over cleanly on reason-less 403
  seen.length = 0;
  provider.reloadCredentials();
  const pages = [];
  for await (const p of provider.stream({ cursor: null })) pages.push(p);
  assert.equal(pages.length, 1);
  assert.deepEqual(seen, [
    { path: '/runtime/agentmail/stream', auth: 'Bearer revoked-tok' },
    { path: '/runtime/agentmail/stream', auth: 'Bearer valid-tok' },
  ]);
});

test('3. central-connect skips /api/node/central/enroll when all runtimes hold foreign credentials (pre-enroll wouldKeepExisting) or valid own credentials across build updates (N>=2 runtimes)', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-reload-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const stateRoot = path.join(base, 'state');
  const homeDir = path.join(base, 'home');
  const claudeRoot = path.join(homeDir, '.claude');
  const codexRoot = path.join(homeDir, '.codex');
  fs.mkdirSync(claudeRoot, { recursive: true });
  fs.mkdirSync(codexRoot, { recursive: true });

  const plugs = [
    { name: 'claude', desktop: { places: () => [claudeRoot], configRoot: () => claudeRoot, installerArgs: () => [] } },
    { name: 'codex', desktop: { places: () => [codexRoot], configRoot: () => codexRoot, installerArgs: () => [] } },
  ];
  const nodeDigest = 'a'.repeat(64);
  const foreignDigest = 'f'.repeat(64);

  // Case A: Both runtimes hold a foreign principal -> 0 calls to /api/node/central/enroll!
  writeCred(path.join(claudeRoot, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'), { token: 'foreign-c', digest: foreignDigest });
  writeCred(path.join(codexRoot, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'), { token: 'foreign-x', digest: foreignDigest });
  let enrollCalls = 0;
  const ccForeign = createCentralConnect({
    stateRoot: path.join(stateRoot, 'foreign'),
    homeDir,
    plugs,
    identity: { digest: () => nodeDigest },
    build: () => 'build-1',
    fetchImpl: async () => { enrollCalls++; throw new Error('must not call enroll'); },
  });
  const resForeign = await ccForeign.ensure({ origin: 'https://customer.example', token: 'machine-tok' });
  assert.equal(resForeign.status, 'connected');
  assert.deepEqual(resForeign.runtimes, { claude: 'kept_existing', codex: 'kept_existing' });
  assert.equal(enrollCalls, 0, 'must skip /api/node/central/enroll when all runtimes hold foreign credentials');

  // Case B: Initial enroll installs both runtimes and invokes onCredentialsUpdated; subsequent build update skips re-enroll!
  const ownHome = path.join(base, 'own-home');
  const ownClaude = path.join(ownHome, '.claude');
  const ownCodex = path.join(ownHome, '.codex');
  fs.mkdirSync(ownClaude, { recursive: true });
  fs.mkdirSync(ownCodex, { recursive: true });
  const ownPlugs = [
    { name: 'claude', desktop: { places: () => [ownClaude], configRoot: () => ownClaude, installerArgs: () => [] } },
    { name: 'codex', desktop: { places: () => [ownCodex], configRoot: () => ownCodex, installerArgs: () => [] } },
  ];
  const installerBytes = Buffer.from('console.log("ok");\n');
  const installerSha = crypto.createHash('sha256').update(installerBytes).digest('hex');
  let currentBuild = 'build-1';
  let ownEnrolls = 0;
  let updatedNotifications = 0;
  const ccOwn = createCentralConnect({
    stateRoot: path.join(stateRoot, 'own'),
    homeDir: ownHome,
    plugs: ownPlugs,
    identity: { digest: () => nodeDigest },
    build: () => currentBuild,
    onCredentialsUpdated: () => { updatedNotifications++; },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/node/central/enroll')) {
        ownEnrolls++;
        const reply = {
          sourceId: 'src-own',
          runtimeExchangeUrl: 'https://central.fixture/runtime/event',
          installationToken: 'own-tok-' + ownEnrolls,
          localPrincipalDigest: nodeDigest,
          transport: { installer: { filename: 'nlc-central-bootstrap-1.0.0.cjs', url: 'https://central.fixture/runtime/installers/nlc-central-bootstrap-1.0.0.cjs', sha256: installerSha } },
        };
        return { ok: true, status: 200, json: async () => ({ setup: { claude: reply, codex: reply } }) };
      }
      return { ok: true, status: 200, arrayBuffer: async () => installerBytes };
    },
    run: async (_file, args) => {
      const connIdx = args.indexOf('--connection');
      const setup = JSON.parse(fs.readFileSync(args[connIdx + 1], 'utf8'));
      const rt = path.basename(args[connIdx + 1]).includes('codex') ? ownCodex : ownClaude;
      writeCred(path.join(rt, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'), {
        token: setup.installationToken,
        digest: setup.localPrincipalDigest,
        sourceId: setup.sourceId,
        url: setup.runtimeExchangeUrl,
      });
      return { ok: true, stdout: 'ok', stderr: '' };
    },
  });

  const firstRun = await ccOwn.ensure({ origin: 'https://customer.example', token: 'machine-tok' });
  assert.equal(firstRun.status, 'connected');
  assert.equal(ownEnrolls, 1);
  assert.equal(updatedNotifications, 1, 'must notify central connector to reload/start mail after installing credentials');

  // Now simulate a Node self-update to build-2: credentials already exist on disk for this origin & nodeDigest -> NO re-enroll!
  currentBuild = 'build-2';
  const secondRun = await ccOwn.ensure({ origin: 'https://customer.example', token: 'machine-tok' });
  assert.equal(secondRun.status, 'current');
  assert.equal(ownEnrolls, 1, 'must NOT call /api/node/central/enroll on build bump when valid own credentials already exist');
});

test('4. createCentralConnector.service.notifyCredentialsUpdated() reloads live mail receiver or starts waiting mail', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-notify-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugs = path.join(base, 'plugs');
  const cfg = path.join(base, 'cfg');
  const stateRoot = path.join(base, 'state');
  fs.mkdirSync(plugs, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.writeFileSync(
    path.join(plugs, 'fake-plug.cjs'),
    'module.exports={desktop:{places:()=>[],configRoot:()=>' + JSON.stringify(cfg) + ',installerArgs:()=>[],agents:()=>[{agentId:"agent-1",sessionId:"session-1",command:process.execPath}]}};',
  );
  let reloads = 0;
  let mailStarts = 0;
  const connector = createCentralConnector({
    stateRoot,
    homeDir: base,
    env: {},
    plugsDirs: [plugs],
    plugNames: ['fake'],
    disableWatchdog: true,
    createMail: (opts) => ({
      reloadCredentials() { reloads++; },
      async start() { mailStarts++; opts.onRunning(); },
      async stop() {},
    }),
    execute: async () => ({ stdout: '{}', exitCode: 0 }),
  });
  const mod = connector.descriptor.create();
  await mod.start();
  // Starts with no credential -> waiting_for_connection
  assert.equal(mod.health().mail.state, 'waiting_for_connection');
  // Write credential and trigger notifyCredentialsUpdated -> starts mail immediately!
  writeCred(path.join(cfg, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json'), { token: 'tok-1', digest: '1'.repeat(64) });
  connector.service.notifyCredentialsUpdated();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(mailStarts, 1);
  assert.equal(mod.health().mail.state, 'running');
  // Calling notifyCredentialsUpdated while mail is running triggers live reloadCredentials()
  connector.service.notifyCredentialsUpdated();
  assert.equal(reloads, 1);
  await mod.stop();
});
