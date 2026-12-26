'use strict';

// NLC Node ends only what it started and still holds. A name, a path, a command line, a tree of parents or a number kept from
// earlier can belong to somebody else's program by now: Windows gives numbers out again.
// This test reads the code's text. It can miss an unusual way of writing such a command, so it does not replace a look at new code.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const PLACES = ['lib/nlc-node', 'scripts/nlc-node', 'installer/nlc-node'];
const CODE = /\.(?:cjs|mjs|js|ps1|psm1|vbs|cmd|bat|sh|cs|cpp|c|h|swift|m|iss|nsi|py)$/i;
const ENDS = /taskkill|Stop-Process|pkill|killall|wmic\s+process|TerminateProcess|TerminateJobObject|forceTerminate|process\.kill\s*\(|\.Kill\s*\(|\bkill\s+-?(?:\d|"?\$|[A-Z]+\s)/;
const ONLY_LOOKS = /process\.kill\s*\([^()]*,\s*0\s*\)/g; // signal 0 asks whether it is there

// Places that may stay, each with the reason: 'file: part of the line'. Those marked OLDER have no such reason yet: they are known and
// reported. Whoever changes one of them takes it out here.
const HELD = 'it started this one and still holds it';
const BUILD = 'runs only on a computer that builds NLC Node, where nobody works';
const OLDER = 'older than this test, reported';
const ALLOWED = {
  'installer/nlc-node/windows/launcher.cpp: TerminateProcess(processInfo.hProcess, 1)': HELD,
  'installer/nlc-node/one-line/install.sh: kill -0 "$_pid"': 'only asks whether it is there',
  'installer/nlc-node/macos/verify.sh: kill "${TRAY_PID}"': BUILD,
  'installer/nlc-node/macos/window-proof.sh: kill "${pid}"': BUILD,
  'installer/nlc-node/windows/verify-logon.ps1: Stop-Process': OLDER,
  'installer/nlc-node/windows/verify.ps1: Stop-Process': BUILD,
  'installer/nlc-node/windows/window-proof.ps1: Stop-Process': BUILD,
  'lib/nlc-node/dead-loop-watchdog.cjs: taskkill.exe': OLDER,
  'lib/nlc-node/dead-loop-watchdog.cjs: process.kill(': OLDER,
  'installer/nlc-node/windows/nlc-node.nsi: taskkill /F /IM "NLC Node.exe"': OLDER,
  'installer/nlc-node/one-line/install.ps1: Get-Process -Name \'NLC Node\', \'NLC Node Host\'': OLDER,
};

function found() {
  const out = [];
  for (const place of PLACES) {
    const dir = path.join(ROOT, place);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir, { recursive: true })) {
      const file = path.join(dir, String(name));
      if (!CODE.test(file) || /node_modules/.test(file) || !fs.statSync(file).isFile()) continue;
      const at = path.relative(ROOT, file).replace(/\\/g, '/');
      fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
        if (/^\s*(?:\/\/|#|\*|')/.test(line)) return;
        if (ENDS.test(line.replace(ONLY_LOOKS, ''))) out.push({ at, line: i + 1, text: line.trim() });
      });
    }
  }
  return out;
}

test('NLC Node ends no program by its name, its path, a tree of parents or an old number', () => {
  const used = new Set();
  const wrong = found().filter(({ at, text }) => {
    const reason = Object.keys(ALLOWED).find((one) => { const cut = one.indexOf(': '); return at === one.slice(0, cut) && text.includes(one.slice(cut + 2)); });
    if (reason) used.add(reason);
    return !reason;
  });
  assert.deepEqual(wrong.map(({ at, line, text }) => `${at}:${line} ${text.slice(0, 160)}`), []);
  assert.deepEqual(Object.keys(ALLOWED).filter((one) => !used.has(one)), [], 'an allowed place that is gone leaves the list');
});

test('the search notices each way of ending somebody else\'s program', () => {
  for (const line of ['taskkill /IM x.exe', 'Stop-Process -Id $id', 'pkill node', 'process.kill(pid)', "process.kill(old, 'SIGKILL')", 'proc.Kill();', 'kill -9 $PID', 'kill "$old"', 'TerminateProcess(h, 1)']) assert.match(line.replace(ONLY_LOOKS, ''), ENDS, line);
  for (const line of ['process.kill(pid, 0)', "child.kill('SIGTERM')", 'const kill = 1;']) assert.doesNotMatch(line.replace(ONLY_LOOKS, ''), ENDS, line);
});
