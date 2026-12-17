'use strict';
// Linux payload smoke (CI): unpacks the payload the way the installer does, starts the host with a throwaway state folder, and
// reads its health over 127.0.0.1 with its own token. Not a unit test.
//   node tests/nlc-node/e2e/linux-smoke.cjs --payload <payload-linux-*.tar.gz> [--transcript <file>]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const argv = process.argv.slice(2);
const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : '');
const payload = path.resolve(opt('--payload') || '');
const lines = [];
const say = (text) => { const line = `[${new Date().toISOString()}] ${text}`; lines.push(line); console.log(line); };
const finish = (code) => { if (opt('--transcript')) fs.writeFileSync(opt('--transcript'), lines.join('\n') + '\n'); process.exit(code); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-linux-smoke-'));
  const data = path.join(work, 'data'); fs.mkdirSync(data);
  execFileSync('tar', ['-xzf', payload, '-C', work]);
  const host = path.join(work, 'NLC Node', 'NLC Node Host');
  say(`unpacked ${path.basename(payload)}; host present: ${fs.existsSync(host)}`);
  const stateRoot = path.join(data, 'nlc-node');
  const child = spawn(host, ['--launch-id', 'ci-smoke'], { env: { ...process.env, HOME: work, XDG_DATA_HOME: data }, stdio: 'ignore' });
  let ready = null;
  for (let i = 0; i < 60 && !ready; i += 1) {
    await sleep(500);
    try { const r = JSON.parse(fs.readFileSync(path.join(stateRoot, 'ready.json'), 'utf8')); if (r.state === 'ready') ready = r; } catch { /* not yet */ }
  }
  if (!ready) { say('FAIL the host did not become ready'); child.kill(); return finish(1); }
  const port = JSON.parse(fs.readFileSync(path.join(stateRoot, 'endpoint.json'), 'utf8')).port;
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).text();
  say(`health on 127.0.0.1:${port}: ${health}`);
  child.kill('SIGTERM');
  await sleep(1000);
  const ok = /ready/.test(health);
  say(ok ? 'PASS the unpacked Linux payload starts and answers' : 'FAIL health did not say ready');
  finish(ok ? 0 : 1);
})().catch((e) => { say('FAIL ' + e.message); finish(1); });
