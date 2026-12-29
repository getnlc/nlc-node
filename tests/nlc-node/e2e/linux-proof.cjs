'use strict';
// NLC Node for Linux proof (NOT a unit test). Runs on a disposable Linux machine or a GitHub Actions runner. It installs an
// "old" NLC Node with the exact line a customer pastes, against the real server side (download routes, pairing, node socket,
// update notice) on a local port. It then publishes a newer build on that server (the same payload with one more file in it, so
// its checksum differs) and does nothing else: the Node must notice by itself when it signs in again, fetch and check the new
// build, put it in place, restart quietly and come back connected.
//   node tests/nlc-node/e2e/selfupdate-proof.cjs --artifacts <folder holding the built payloads> [--transcript <file>]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

if (!(process.env.CI === 'true' && process.env.GITHUB_ACTIONS) && process.env.NLC_NODE_LINUX_PROOF !== 'this-machine-is-disposable') {
  console.error('This proof installs NLC Node on the machine it runs on. It runs on a GitHub Actions runner, or on a test machine with NLC_NODE_LINUX_PROOF=this-machine-is-disposable.');
  process.exit(2);
}
if (process.platform !== 'linux') { console.error('This proof is for Linux.'); process.exit(2); }
const root = path.resolve(__dirname, '../../..');
const uiRequire = createRequire(path.join(root, 'ui', 'package.json'));
const NAMES = require(path.join(root, 'lib/nlc-node/artifact-names.cjs'));
const isWin = process.platform === 'win32';
const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : '');
const artifacts = path.resolve(opt('--artifacts') || '');
const transcriptPath = opt('--transcript');
const sgt = () => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Singapore', dateStyle: 'medium', timeStyle: 'medium' }).format(new Date()) + ' SGT';
const lines = [];
function say(text) { const line = `[${sgt()}] ${text}`; lines.push(line); console.log(line); }
let failures = 0;
function check(id, what, ok, detail) { if (!ok) failures += 1; say(`${ok ? 'PASS' : 'FAIL'} ${id}: ${what}${detail ? ` -- ${detail}` : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, label, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await cond(); if (v) return v; await sleep(500); }
  throw new Error('timed out waiting for ' + label);
}
const tail = (s, n = 1200) => String(s).trim().slice(-n);

const home = os.homedir();
const stateRoot = path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'nlc-node');
const appRoot = path.join(stateRoot, 'app', 'NLC Node');
const hostPath = path.join(appRoot, 'NLC Node Host');
const markerInApp = path.join(appRoot, 'build-b.txt');
const readJson = (name) => { try { return JSON.parse(fs.readFileSync(path.join(stateRoot, name), 'utf8')); } catch { return null; } };
const readBuild = () => { try { return fs.readFileSync(path.join(stateRoot, 'installed-build.txt'), 'utf8').trim(); } catch { return ''; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const readyPid = () => { const r = readJson('ready.json'); return r && r.state === 'ready' && alive(r.pid) ? r.pid : 0; };
const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const payloadFile = NAMES.PAYLOAD_NAMES[`linux-${process.arch === 'arm64' ? 'arm64' : 'x64'}`];

async function startServer(dir, served) {
  const { createNodeBackend } = await import(pathToFileURL(path.join(root, 'ui/lib/node-backend.js')).href);
  const { createNodeWebSocketHandler } = await import(pathToFileURL(path.join(root, 'ui/lib/node-websocket.js')).href);
  const { registerNodePairingRoutes } = await import(pathToFileURL(path.join(root, 'ui/lib/node-pairing-routes.js')).href);
  const { registerNodeDownloadRoutes } = await import(pathToFileURL(path.join(root, 'ui/lib/node-download-routes.js')).href);
  const { isLocalRequest } = await import(pathToFileURL(path.join(root, 'ui/lib/request-origin.js')).href);
  const express = uiRequire('express');
  const backend = createNodeBackend({ dataFile: path.join(dir, 'node-machines.json') });
  const app = express();
  app.use(express.json());
  const authenticateRequest = (req, res) => {
    if (req.headers['x-test-owner'] !== 'owner') { res.status(401).json({ error: 'Unauthorized' }); return false; }
    req.auth = { sub: 'owner' };
    return true;
  };
  registerNodePairingRoutes({ app, backend, authenticateRequest, isLocalRequest });
  const downloads = registerNodeDownloadRoutes({ app, artifactDir: served, env: {} });
  const server = http.createServer(app);
  const wsHandler = createNodeWebSocketHandler({ backend, updateNotice: downloads.updateNotice });
  const sockets = new Set();
  const signIns = [];
  server.on('upgrade', (request, socket, head) => {
    if (new URL(request.url, 'http://x').pathname === '/node-ws') { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); signIns.push(Date.now()); wsHandler.handleUpgrade(request, socket, head); } else socket.destroy();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    backend, origin: `http://127.0.0.1:${port}`, signIns,
    // What a network drop does to the Node's line: the Node signs in again by itself.
    dropLine() { for (const s of sockets) s.destroy(); },
    async dashboard(method, route, body) {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { 'x-test-owner': 'owner', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: await res.json().catch(() => null) };
    },
    async stop() { wsHandler.close(); backend.close(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); },
  };
}

function pasteLine(origin, { link = '', uninstall = false } = {}) {
  const query = link ? `?link=${encodeURIComponent(link)}` : '';
  return new Promise((resolve) => {
    const env = { ...process.env, NLC_NODE_NO_OPEN: '1' };
    let command; let args;
    if (isWin) {
      if (uninstall) env.NLC_NODE_UNINSTALL = '1';
      command = 'powershell.exe';
      delete env.PSModulePath;
      args = ['-NoProfile', '-NonInteractive', '-Command', `irm "${origin}/downloads/nlc-node/install.ps1${query}" | iex`];
    } else {
      command = 'sh';
      args = ['-c', `curl -fsSL "${origin}/downloads/nlc-node/install.sh${query}" | sh${uninstall ? ' -s -- --uninstall' : ''}`];
    }
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; }); child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill(), 240000);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr, command }); });
  });
}

// A newer published build: the same payload with one more file inside, so its checksum differs and the swap is visible.
function makeNewerBuild(oldPayload, newPayload) {
  const work = fs.mkdtempSync(path.join(path.dirname(newPayload), 'newer-'));
  const tar = isWin ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  const unpack = spawnSync(tar, [isWin ? '-xf' : '-xzf', oldPayload, '-C', work], { encoding: 'utf8' });
  if (unpack.status !== 0) throw new Error('could not unpack the old payload: ' + tail(unpack.stderr));
  const marker = path.join(work, 'NLC Node', 'build-b.txt');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, 'newer build\n');
  const pack = isWin ? spawnSync(tar, ['-a', '-cf', newPayload, '-C', work, '.'], { encoding: 'utf8' }) : spawnSync(tar, ['-czf', newPayload, '-C', work, '.'], { encoding: 'utf8' });
  if (pack.status !== 0) throw new Error('could not pack the newer payload: ' + tail(pack.stderr));
  fs.rmSync(work, { recursive: true, force: true });
}
function signChecksumIfConfigured(shaPath) {
  const priv = String(process.env.NLC_NODE_UPDATE_PRIVATE_KEY_B64 || '').trim();
  if (!priv || !fs.existsSync(shaPath)) return;
  const { loadPrivateKey, signBytes } = require(path.join(root, 'scripts/nlc-node/sign-checksums.cjs'));
  const key = loadPrivateKey(priv);
  const sig = signBytes(key, fs.readFileSync(shaPath, 'utf8'));
  fs.writeFileSync(`${shaPath}.sig`, `${sig}\n`);
}
function publish(served, file, bytesPath) {
  fs.copyFileSync(bytesPath, path.join(served, `${file}.part`));
  fs.renameSync(path.join(served, `${file}.part`), path.join(served, file));
  const shaPath = path.join(served, `${file}.sha256`);
  fs.writeFileSync(shaPath, `${sha256File(path.join(served, file))}  ${file}\n`);
  signChecksumIfConfigured(shaPath);
}


const post = async (port, token, route, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const endpoint = () => { const e = readJson('endpoint.json'); let token = ''; try { token = fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim(); } catch { /* none */ } return { port: e && e.port, token }; };
const unitState = () => spawnSync('systemctl', ['--user', 'is-active', 'nlc-node.service'], { encoding: 'utf8' }).stdout.trim();

async function main() {
  say(`NLC Node for Linux proof. Node ${process.version}, ${os.platform()} ${os.release()} ${os.arch()}, payload ${payloadFile}`);
  check('L00', 'this is a clean machine: no NLC Node installed yet', !fs.existsSync(stateRoot));
  const base = fs.realpathSync(process.env.RUNNER_TEMP || os.tmpdir());
  const tempDir = fs.mkdtempSync(path.join(base, 'nlc-linux-proof-'));
  const served = path.join(tempDir, 'served');
  fs.mkdirSync(served);
  for (const f of fs.readdirSync(artifacts)) fs.copyFileSync(path.join(artifacts, f), path.join(served, f));
  const shaA = fs.readFileSync(path.join(served, `${payloadFile}.sha256`), 'utf8').trim().split(/\s+/)[0];
  let vps = null, peer = null;
  const probeFiles=[];
  try {
    vps = await startServer(tempDir, served);
    say(`Server side (real routes and update notice) on ${vps.origin}; old build ${shaA.slice(0, 12)}`);
    const script = await fetch(`${vps.origin}/downloads/nlc-node/install.sh`);
    check('L01', 'the server serves the install line to a Linux computer', script.status === 200 && /linux_main/.test(await script.text()));
    const link = (await vps.dashboard('POST', '/api/node/pair/code')).json.link;
    const run1 = await pasteLine(vps.origin, { link });
    say(`install: exit ${run1.status}\n${tail(run1.stdout + run1.stderr, 1500)}`);
    check('L02', 'the one-line install exits 0, says it is installed and running, and the Node is ready', run1.status === 0 && /NLC Node is installed and running/.test(run1.stdout) && readyPid() > 0);
    check('L03', 'the install recorded which build it put in place', readBuild() === shaA);
    await until(() => vps.backend.listMachines('owner').some((m) => m.connected), 'the Node to connect', 60000);
    const machine = vps.backend.listMachines('owner').find((m) => m.connected);
    check('L04', 'the computer is paired and connected, and reports itself as Linux', Boolean(machine) && machine.os === 'linux', JSON.stringify({ os: machine && machine.os, name: machine && machine.name }));
    const oldPid = readyPid();
    check('L05', 'it runs under the systemd user service (restarts by itself) or the fallback is named', unitState() === 'active' || /no systemd user service/.test(run1.stdout), `unit: ${unitState()}`);
    check('L06', 'no window program or browser was started (a server has none)', !/xdg-open|NLC Node window is open/.test(run1.stdout));

    // The installed runtime resolves a linked session. A command supplied by a caller must never be installed.
    const { port, token } = endpoint();
    const agentId = 'connection-source_' + crypto.randomUUID(), sessionId = crypto.randomUUID();
    const denied = await post(port, token, '/v1/doorbell/register', { agentId, command: process.execPath, plug:'probe' });
    check('L07a','a caller cannot install its own wake command',denied.status===400);
    const sessions = path.join(home,'.claude','sessions'), socketPath=path.join(os.tmpdir(),'probe-'+sessionId+'.sock');
    const peerToken=crypto.randomUUID(), pidDomain='linux:probe', procStart=String(Date.now());
    const records = [], transcriptPath=path.join(tempDir,sessionId+'.jsonl');
    fs.writeFileSync(transcriptPath,'');
    peer = require('node:net').createServer(socket => {
      let data='';
      socket.on('data',chunk=>{data+=chunk;});
      socket.on('end',()=>{
        const [auth,frame]=data.split('\n');
        if (JSON.parse(auth).token===peerToken) records.push(JSON.parse(frame));
      });
    });
    await new Promise((resolve,reject)=>peer.once('error',reject).listen(socketPath,resolve));
    const digest=crypto.createHash('sha256').update(socketPath).digest('hex');
    fs.mkdirSync(sessions,{recursive:true});
    const writeProbe=(name,body)=>{
      const file=path.join(sessions,process.pid+'.'+name);
      fs.writeFileSync(file,JSON.stringify(body),{flag:'wx',mode:0o600});
      probeFiles.push(file);
    };
    writeProbe(digest+'.key',{peerToken,procStartFt:procStart,pidDomain});
    writeProbe('json',{pid:process.pid,pidDomain,procStart,entrypoint:'claude-desktop',hostSessionId:'local_'+crypto.randomUUID(),
      sessionId,messagingSocketPath:socketPath,peerProtocol:1,status:'idle',transcriptPath});
    const bindings = require('../../../packages/nlc-central-transport/plugs/claude-desktop-session.cjs');
    bindings.writeAnswers(stateRoot,{...bindings.readAnswers(stateRoot),[sessionId]:{agentId,at:Date.now()}});
    const reg = await post(port,token,'/v1/doorbell/register',{agentId});
    check('L07','a linked Linux session registers with the bundled wake handler',reg.status===200 && reg.json.ok===true,JSON.stringify(reg.json));
    const ring = await post(port,token,'/v1/doorbell/ring',{agentId,message:'wake proof message'});
    const woke = await until(()=>records[0],'the native wake',15000);
    check('L08','the registered agent receives one native wake',ring.status===200 && records.length===1 &&
        woke.session_id===sessionId && woke.message.content==='wake proof message',JSON.stringify(ring.json));

    // ---- the update route: a newer build is published and the Node updates itself ----
    await sleep(3000);
    check('L09', 'while the published build is the installed one, nothing is updated', !fs.existsSync(path.join(stateRoot, 'update-attempt.json')) && readyPid() === oldPid);
    const newerPayload = path.join(tempDir, 'newer-payload.tar.gz');
    makeNewerBuild(path.join(served, payloadFile), newerPayload);
    publish(served, payloadFile, newerPayload);
    const shaB = fs.readFileSync(path.join(served, `${payloadFile}.sha256`), 'utf8').trim().split(/\s+/)[0];
    check('L10', 'a newer build is published on the server', shaB !== shaA, `new build ${shaB.slice(0, 12)}`);
    const before = vps.signIns.length;
    vps.dropLine();
    await until(() => vps.signIns.length > before, 'the Node to sign in again', 60000);
    await until(() => readBuild() === shaB, 'installed-build.txt to name the newer build', 240000);
    check('L11', 'the Node noticed, downloaded, checked and installed the newer build by itself', readBuild() === shaB);
    const newPid = await until(() => { const p = readyPid(); return p && p !== oldPid ? p : 0; }, 'the new Node to run', 120000);
    check('L12', 'a new Node process runs and the old one is gone', newPid > 0 && !alive(oldPid), `old ${oldPid}, new ${newPid}`);
    check('L13', 'the newer payload really is what is in place', fs.existsSync(markerInApp));
    await until(() => vps.backend.listMachines('owner').some((m) => m.connected), 'connected after the update', 90000);
    check('L14', 'it came back connected with the same pairing, no new code or link', vps.backend.listMachines('owner').filter((m) => m.connected).length === 1);
    const ep2 = endpoint();
    const ring2 = await post(ep2.port, ep2.token, '/v1/doorbell/ring', { agentId, message: 'wake after update' });
    await until(()=>records[1], 'wake after update',15000);
    check('L15', 'the agent registered before the update is still woken after it', ring2.status === 200 && ring2.json && ring2.json.ok === true && records.length===2 && records[1].session_id===sessionId && records[1].message.content==='wake after update', JSON.stringify(ring2.json));

    // ---- restarts by itself ----
    process.kill(newPid, 'SIGKILL');
    await until(() => !alive(newPid), 'the Node to be killed', 20000);
    const revived = await until(() => { const p = readyPid(); return p && p !== newPid ? p : 0; }, 'the supervisor to start the Node again', 60000).catch(() => 0);
    check('L16', 'a Node that was killed is started again by its supervisor', revived > 0, `pid ${revived}, unit ${unitState()}`);

    const run9 = await pasteLine(vps.origin, { uninstall: true });
    check('L17', 'uninstall removes it, service included', run9.status === 0 && !fs.existsSync(stateRoot) && !fs.existsSync(path.join(home, '.config', 'systemd', 'user', 'nlc-node.service')), tail(run9.stdout + run9.stderr, 300));
  } catch (error) {
    failures += 1;
    say(`FAIL: ${error && error.stack ? error.stack : error}`);
    say(`state: ${fs.existsSync(stateRoot) ? fs.readdirSync(stateRoot).join(', ') : '(none)'}; ready.json: ${JSON.stringify(readJson('ready.json'))}`);
    try { say(`update.log: ${fs.readFileSync(path.join(stateRoot, 'update', 'update.log'), 'utf8').slice(-2500)}`); } catch { say('update.log: (none)'); }
    say(`journal: ${tail(spawnSync('journalctl', ['--user', '-u', 'nlc-node', '-n', '30', '--no-pager'], { encoding: 'utf8' }).stdout, 1500)}`);
  } finally {
    try { if (fs.existsSync(hostPath)) spawnSync(hostPath, ['--remove-supervision'], { timeout: 60000 }); if (fs.existsSync(hostPath)) spawnSync(hostPath, ['--stop'], { timeout: 60000 }); } catch { /* best effort */ }
    if (peer) peer.close();
    for (const file of probeFiles) fs.unlinkSync(file);
    if (vps) await vps.stop().catch(() => {});
    say(failures ? `RESULT: ${failures} check(s) FAILED` : 'RESULT: all checks passed');
    if (transcriptPath) fs.writeFileSync(transcriptPath, lines.join('\n') + '\n');
    process.exit(failures ? 1 : 0);
  }
}
main();
