'use strict';
// NLC Node for Linux: the payload layout, the update route's payload name, the state folder the runtime plugs also use,
// the token sealing on a computer with no keyring, and the unit that keeps the Node running.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildPayload } = require('../../scripts/nlc-node/build-payload.cjs');
const { missingTools } = require('../../scripts/nlc-node/check-payload-tools.cjs');
const { payloadFor } = require('../../lib/nlc-node/self-update.cjs');
const { resolveStateRoot } = require('../../lib/nlc-node/local-state.cjs');
const { createLinuxPlatformAdapter, linuxSupervisorPlan } = require('../../lib/nlc-node/platform-adapters.cjs');
const { createCredentialStore } = require('../../lib/nlc-node/credential-store.cjs');
const NAMES = require('../../lib/nlc-node/artifact-names.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-linux-'));

test('Linux payload names are fixed and have web-address names', () => {
  assert.equal(NAMES.PAYLOAD_NAMES['linux-x64'], 'payload-linux-x64.tar.gz');
  assert.equal(NAMES.PAYLOAD_NAMES['linux-arm64'], 'payload-linux-arm64.tar.gz');
  assert.equal(NAMES.PAYLOAD_ROUTE_NAMES['linux-x64.tar.gz'], 'payload-linux-x64.tar.gz');
  assert.equal(NAMES.PAYLOAD_ROUTE_NAMES['linux-arm64.tar.gz'], 'payload-linux-arm64.tar.gz');
});

test('the update route names the Linux payload for each chip', () => {
  assert.equal(payloadFor('linux', 'x64'), 'linux-x64.tar.gz');
  assert.equal(payloadFor('linux', 'arm64'), 'linux-arm64.tar.gz');
  assert.equal(payloadFor('linux', 'ia32'), '');
});

test('the Linux state folder is the one the runtime plugs look in', { skip: process.platform === 'win32' }, () => {
  const plug = require('../../packages/nlc-central-transport/plugs/plug-client.cjs');
  const env = { ...process.env }; delete env.XDG_DATA_HOME; delete env.NLC_NODE_STATE_DIR;
  const before = process.env.XDG_DATA_HOME; delete process.env.XDG_DATA_HOME;
  try {
    assert.equal(resolveStateRoot({ platform: 'linux', home: '/home/dev' }), plug.defaultNodeStateRoot ? plug.defaultNodeStateRoot('linux', env, '/home/dev') : '/home/dev/.local/share/nlc-node');
    assert.equal(resolveStateRoot({ platform: 'linux', home: '/home/dev' }), '/home/dev/.local/share/nlc-node');
  } finally { if (before !== undefined) process.env.XDG_DATA_HOME = before; }
});

test('Linux payload: one folder holding the host and the plugs, runnable, with its sha256', { skip: process.platform === 'win32' }, () => {
  const root = tmp();
  const host = path.join(root, 'NLC Node Host');
  fs.writeFileSync(host, 'binary', { mode: 0o755 });
  const out = path.join(root, 'out');
  const result = buildPayload({ target: 'linux-x64', outputDir: out, hostPath: host });
  assert.equal(path.basename(result.file), 'payload-linux-x64.tar.gz');
  const entries = execFileSync('tar', ['-tzf', result.file], { encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.ok(entries.includes('NLC Node/NLC Node Host'));
  assert.ok(entries.some((e) => /^NLC Node\/central-transport\/plugs\/claude-desktop-wake\.cjs$/.test(e)), 'the plugs travel beside the host');
  assert.deepEqual(missingTools(result.file, entries), [], 'a Linux payload needs no video tools');
  const dest = path.join(root, 'un');
  fs.mkdirSync(dest);
  execFileSync('tar', ['-xzf', result.file, '-C', dest]);
  assert.ok(fs.statSync(path.join(dest, 'NLC Node', 'NLC Node Host')).mode & 0o100, 'the host is runnable');
  assert.match(fs.readFileSync(`${result.file}.sha256`, 'utf8'), /^[0-9a-f]{64}  payload-linux-x64\.tar\.gz\n$/);
});

test('a Linux payload without its host or plugs is refused by the guard', () => {
  assert.deepEqual(missingTools('payload-linux-arm64.tar.gz', ['NLC Node/readme']), ['NLC Node Host', 'the runtime plugs']);
});

test('on a computer with no keyring the token is sealed with a private key file and reads back', async (t) => {
  const stateRoot = tmp(); t.after(() => fs.rmSync(stateRoot, { recursive: true, force: true }));
  const adapter = createLinuxPlatformAdapter({
    stateRoot, homeDirectory: stateRoot,
    execFileSyncImpl() { const e = new Error('spawn secret-tool ENOENT'); e.code = 'ENOENT'; throw e; },
  });
  const store = createCredentialStore({ stateRoot, protector: adapter.credentialProtector });
  const credential = { origin: 'https://nlc.example.com', machineId: 'm1', token: 'secret-token-value', expiresAt: '2099-01-01T00:00:00Z' };
  await store.save(credential);
  assert.equal(fs.readFileSync(store.path).includes('secret-token-value'), false, 'the token is not stored in the clear');
  assert.deepEqual(await store.load(), credential);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(stateRoot, 'credential.key')).mode & 0o077, 0, 'the key file is private');
  await store.clear();
  assert.equal(fs.existsSync(path.join(stateRoot, 'credential.key')), false);
});

test('the Linux unit stops only the Node, so a self-update started from the Node outlives the stop', () => {
  const plan = linuxSupervisorPlan({ executablePath: '/home/u/.local/share/nlc-node/app/NLC Node/NLC Node Host', homeDirectory: '/home/u' });
  assert.match(plan.document, /KillMode=process/);
  assert.match(plan.document, /ExecStart="\/home\/u\/\.local\/share\/nlc-node\/app\/NLC Node\/NLC Node Host" --supervised/);
});

test('install.sh: a Linux computer gets the Linux steps, and the Mac steps stay for a Mac', () => {
  const text = fs.readFileSync(path.join(__dirname, '../../installer/nlc-node/one-line/install.sh'), 'utf8');
  assert.match(text, /linux-x64/);
  assert.match(text, /linux-arm64/);
  assert.match(text, /rm -f "\$BASE\/user-stopped\.json"/, 'installing clears an earlier Quit');
  assert.match(text, /Press Allow in NLC Central under Installations/);
  assert.equal(fs.readFileSync(path.join(__dirname, '../../ui/lib/node-install/install.sh'), 'utf8'), text, 'the served copy is the same script');
});
