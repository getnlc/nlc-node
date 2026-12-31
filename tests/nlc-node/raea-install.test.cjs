'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installRaea } = require('../../lib/nlc-node/raea-install.cjs');
const PLATFORM = process.platform === 'win32' ? 'win32' : 'darwin'; // real files are used, so the host's own path style
const { planExtras } = require('../../scripts/nlc-node/build-payload.cjs');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-raea-'));
  const nodeDir = path.join(root, 'node');
  const homeDir = path.join(root, 'home');
  const bundle = path.join(nodeDir, 'raea');
  fs.mkdirSync(bundle, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(bundle, 'raea-9.9.9-test.zip'), 'archive');
  fs.writeFileSync(path.join(bundle, 'raea.json'), JSON.stringify({ version: '9.9.9', archive: 'raea-9.9.9-test.zip', sha256: 'a'.repeat(64) }));
  // The fake unpacker lays out what the maker's archive holds: one folder with bin/ and share/.
  const runImpl = async (_file, args) => {
    const into = args[args.length - 1];
    fs.mkdirSync(path.join(into, 'raea-9.9.9', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(into, 'raea-9.9.9', 'bin', 'raea'), 'x');
  };
  return { root, nodeDir, homeDir, runImpl };
}

test('raea: the bundled archive is unpacked into ~/.raea once and the command is put on the PATH', async () => {
  const f = fixture();
  const paths = [];
  const addToPath = async ({ binDir }) => { paths.push(binDir); };
  const first = await installRaea({ platform: PLATFORM, homeDir: f.homeDir, nodeDir: f.nodeDir, runImpl: f.runImpl, addToPath });
  assert.equal(first.status, 'installed');
  assert.ok(fs.existsSync(path.join(f.homeDir, '.raea', 'bin', 'raea')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.homeDir, '.raea', 'nlc-installed.json'), 'utf8')).version, '9.9.9');
  assert.deepEqual(paths, [path.join(f.homeDir, '.raea', 'bin')]);
  const second = await installRaea({ platform: PLATFORM, homeDir: f.homeDir, nodeDir: f.nodeDir, runImpl: f.runImpl, addToPath });
  assert.equal(second.status, 'current');
  assert.equal(paths.length, 1);
});

test('raea: a payload without raea (Intel Mac) changes nothing', async () => {
  const f = fixture();
  fs.rmSync(path.join(f.nodeDir, 'raea'), { recursive: true });
  const out = await installRaea({ platform: PLATFORM, homeDir: f.homeDir, nodeDir: f.nodeDir, runImpl: f.runImpl });
  assert.equal(out.status, 'not-bundled');
  assert.equal(fs.existsSync(path.join(f.homeDir, '.raea')), false);
});

test('raea: a broken archive leaves the person\'s existing ~/.raea alone', async () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.homeDir, '.raea', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(f.homeDir, '.raea', 'bin', 'raea'), 'theirs');
  await assert.rejects(installRaea({ platform: PLATFORM, homeDir: f.homeDir, nodeDir: f.nodeDir, runImpl: async () => { throw new Error('bad archive'); } }));
  assert.equal(fs.readFileSync(path.join(f.homeDir, '.raea', 'bin', 'raea'), 'utf8'), 'theirs');
});

test('the payload builder carries the fetched raea archive and its raea.json', () => {
  const f = fixture();
  const out = planExtras({ target: PLATFORM === 'win32' ? 'windows-x64' : 'macos-arm64', raeaDir: path.join(f.nodeDir, 'raea'), centralTransportDir: '', centralRuntimePath: '' });
  assert.deepEqual(out.filter((e) => e.rel.startsWith('raea/')).map((e) => e.rel).sort(), ['raea/raea-9.9.9-test.zip', 'raea/raea.json']);
});

test('raea: concurrent installRaea calls for the same homeDir share one unpack without colliding', async () => {
  const f = fixture();
  let unpacks = 0;
  const runImpl = async (file, args) => {
    unpacks += 1;
    await new Promise((r) => setTimeout(r, 30));
    await f.runImpl(file, args);
  };
  const [a, b] = await Promise.all([
    installRaea({ platform: PLATFORM, homeDir: f.homeDir, nodeDir: f.nodeDir, runImpl, addToPath: async () => {} }),
    installRaea({ platform: PLATFORM, homeDir: f.homeDir, nodeDir: f.nodeDir, runImpl, addToPath: async () => {} }),
  ]);
  assert.equal(unpacks, 1, 'only one unpack runs for concurrent callers');
  assert.equal(a.status, 'installed');
  assert.equal(b.status, 'installed');
  assert.ok(fs.existsSync(path.join(f.homeDir, '.raea', 'bin', 'raea')));
});

test('raea_run installs bundled raea on demand when ~/.raea is not unpacked yet', async () => {
  const { createReelModule } = require('../../lib/nlc-node/modules/reel.cjs');
  const f = fixture();
  const exeName = PLATFORM === 'win32' ? 'raea.exe' : 'raea';
  const workDir = path.join(f.root, 'shared');
  fs.mkdirSync(workDir, { recursive: true });
  const pathGuard = { async resolve() { return { realPath: workDir }; } };
  const calls = [];
  const reel = createReelModule({
    pathGuard, homeDir: f.homeDir, platform: PLATFORM, nodeDir: f.nodeDir,
    installRaeaImpl: async ({ homeDir }) => {
      const bin = path.join(homeDir, '.raea', 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, exeName), 'stub');
      return { status: 'installed', version: '9.9.9' };
    },
    runImpl: async (file, args) => { calls.push({ file, args }); return { stdout: 'raea guide\n', stderr: '' }; },
  });
  const res = await reel.raea_run({ folder: 'NLC', args: ['guide', 'router'] });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, path.join(f.homeDir, '.raea', 'bin', exeName));
});

test('createNodeApp starts raea installation from nodeDir on start() and wires nodeDir into reel', async (t) => {
  const { createNodeApp } = require('../../lib/nlc-node/app.cjs');
  const f = fixture();
  const stateRoot = path.join(f.root, 'state');
  const installCalls = [];
  const app = createNodeApp({
    stateRoot, homeDir: f.homeDir, env: {}, nodeDir: f.nodeDir, platform: PLATFORM,
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    installRaeaImpl: async (opts) => { installCalls.push(opts); return { status: 'installed', version: '9.9.9' }; },
  });
  t.after(async () => { try { await app.stop(); } catch { /* stopped */ } });
  await app.start();
  assert.equal(installCalls.length, 1, 'app.start() invokes installRaea for bundled raea');
  assert.equal(installCalls[0].nodeDir, f.nodeDir);
  assert.equal(installCalls[0].homeDir, f.homeDir);
  // Also prove app.dispatcher.describeTools() lists all 4 reel/video tools
  const toolNames = app.dispatcher.describeTools().map((x) => x.name);
  for (const needed of ['video_cut_silence', 'audio_mix_music', 'reel_setup', 'raea_run']) {
    assert.ok(toolNames.includes(needed), `describeTools() includes ${needed}`);
  }
});
