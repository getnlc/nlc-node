'use strict';

// Silent Windows updates must restore the NLC Node tray app quietly (--background) without opening a window,
// while still allowing an explicit /NOLAUNCH opt-out for automated stop-state verification.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const NSI_PATH = path.join(ROOT, 'installer', 'nlc-node', 'windows', 'nlc-node.nsi');
const VERIFY_PATH = path.join(ROOT, 'installer', 'nlc-node', 'windows', 'verify.ps1');
const LAUNCHER_CPP_PATH = path.join(ROOT, 'installer', 'nlc-node', 'windows', 'launcher.cpp');
const INSTALL_PS1_PATHS = [
  path.join(ROOT, 'installer', 'nlc-node', 'one-line', 'install.ps1'),
  path.join(ROOT, 'ui', 'lib', 'node-install', 'install.ps1'),
];

// Minimal NSIS control-flow evaluator for the post-install launch tail of Section "Install NLC Node".
function evaluateInstallLaunch({ silent = false, args = '' } = {}) {
  const nsi = fs.readFileSync(NSI_PATH, 'utf8');
  assert.match(nsi, /^!include\s+"FileFunc\.nsh"/m, 'nlc-node.nsi must include FileFunc.nsh for command-line option parsing');
  const lines = nsi.split(/\r?\n/).map((line) => line.trim());
  const start = lines.indexOf('Section "Install NLC Node"');
  const end = lines.indexOf('SectionEnd', start);
  assert.ok(start >= 0 && end > start, 'Section "Install NLC Node" must exist');
  const section = lines.slice(start + 1, end);
  const markerIndex = section.findIndex((line) => line.startsWith('FileClose $0'));
  assert.ok(markerIndex >= 0, 'install.complete FileClose marker must exist before launch logic');
  const tail = section.slice(markerIndex + 1);

  const vars = { $R0: '', $R1: '' };
  let errFlag = false;
  let at = 0;
  const launched = [];
  const jump = (label) => {
    if (!label || label === '0') return;
    const target = tail.indexOf(`${label}:`);
    assert.notEqual(target, -1, `missing NSIS label ${label}`);
    at = target;
  };

  for (let steps = 0; at < tail.length; steps += 1) {
    assert.ok(steps < 200, 'NSIS launch tail did not terminate');
    const line = tail[at];
    at += 1;
    if (!line || line.startsWith(';') || line.endsWith(':')) continue;
    if (line.startsWith('${GetParameters}')) {
      const targetVar = line.split(/\s+/)[1];
      vars[targetVar] = args;
    } else if (line === 'ClearErrors') {
      errFlag = false;
    } else if (line.startsWith('${GetOptions}')) {
      const m = /^\$\{GetOptions\}\s+(\$\w+)\s+"([^"]+)"\s+(\$\w+)$/.exec(line);
      assert.ok(m, `unexpected GetOptions syntax: ${line}`);
      const raw = vars[m[1]] || '';
      const opt = m[2];
      const found = new RegExp(`(?:^|\\s)${opt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:=|\\s|$)`, 'i').test(raw);
      vars[m[3]] = '';
      errFlag = !found;
    } else if (line.startsWith('IfErrors')) {
      const [, ifErr, ifNoErr = '0'] = line.split(/\s+/);
      jump(errFlag ? ifErr : ifNoErr);
    } else if (line.startsWith('IfSilent')) {
      const [, ifSilent, ifNotSilent = '0'] = line.split(/\s+/);
      jump(silent ? ifSilent : ifNotSilent);
    } else if (line.startsWith('Goto')) {
      jump(line.split(/\s+/)[1]);
    } else if (line.startsWith('Exec ')) {
      launched.push(line.slice(5).trim());
    }
  }
  return launched;
}

test('NSIS installer relaunches NLC Node.exe --background on silent /S install or update, interactive opens window, and /NOLAUNCH skips launch', () => {
  assert.deepEqual(
    evaluateInstallLaunch({ silent: true, args: '/S' }),
    ['\'"$INSTDIR\\NLC Node.exe" --background\''],
    'silent /S install/update must relaunch the tray app quietly with --background',
  );
  assert.deepEqual(
    evaluateInstallLaunch({ silent: false, args: '' }),
    ['\'"$INSTDIR\\NLC Node.exe"\''],
    'interactive first-run install must launch NLC Node.exe normally',
  );
  assert.deepEqual(
    evaluateInstallLaunch({ silent: true, args: '/S /NOLAUNCH' }),
    [],
    'explicit /NOLAUNCH must skip launching the tray app for automated stop-state checks',
  );
});

test('Windows verification script passes /NOLAUNCH on silent install/update stop-state checks', () => {
  const verify = fs.readFileSync(VERIFY_PATH, 'utf8');
  const silentCalls = verify.match(/Start-Process\s+-FilePath\s+\$InstallerPath\s+-ArgumentList[^\r\n]+/g) || [];
  assert.ok(silentCalls.length >= 2, 'verify.ps1 must invoke $InstallerPath for fresh install and in-place update');
  for (const call of silentCalls) {
    assert.match(call, /\/S/, `expected /S in: ${call}`);
    assert.match(call, /\/NOLAUNCH/, `verify.ps1 stop-state check must pass /NOLAUNCH: ${call}`);
  }
});

test('Windows one-line install.ps1 ensures NLC Node.exe tray app is running with --background after Host readiness', () => {
  for (const filePath of INSTALL_PS1_PATHS) {
    const src = fs.readFileSync(filePath, 'utf8');
    const readyFailIdx = src.indexOf("if (-not $ready) { Fail 'NLC Node did not start.");
    assert.ok(readyFailIdx > 0, `expected ready check in ${path.relative(ROOT, filePath)}`);
    const postReadyWindow = src.slice(readyFailIdx, readyFailIdx + 700);
    assert.match(
      postReadyWindow,
      /Get-Process\s+-Name\s+'NLC Node'/,
      `${path.relative(ROOT, filePath)} must check whether NLC Node tray process is running after Host is ready`,
    );
    assert.match(
      postReadyWindow,
      /Start-Process\s+-FilePath\s+\$Launcher\s+-ArgumentList\s+'--background'\s+-WindowStyle\s+Hidden/,
      `${path.relative(ROOT, filePath)} must launch $Launcher --background hidden if tray is not running after Host is ready`,
    );
  }
});

test('Windows launcher startHostAndWait waits at least 25s (matching install.ps1 Wait-NodeReady 25) before giving up', () => {
  const cpp = fs.readFileSync(LAUNCHER_CPP_PATH, 'utf8');
  const fnMatch = /static\s+bool\s+startHostAndWait\s*\(\s*\)\s*\{[\s\S]*?\n\}/.exec(cpp);
  assert.ok(fnMatch, 'startHostAndWait() must exist in launcher.cpp');
  const loopMatch = /for\s*\(\s*int\s+attempt\s*=\s*0\s*;\s*attempt\s*<\s*(\d+)\s*;\s*attempt\+\+\s*\)[\s\S]*?Sleep\s*\(\s*(\d+)\s*\)/.exec(fnMatch[0]);
  assert.ok(loopMatch, 'startHostAndWait() must contain a bounded Sleep() wait loop');
  const totalMs = Number(loopMatch[1]) * Number(loopMatch[2]);
  assert.ok(totalMs >= 25000, `startHostAndWait() wait budget must be >= 25000ms (was ${totalMs}ms)`);
});
