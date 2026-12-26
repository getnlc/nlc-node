'use strict';

// Puts the try together in one folder: one thing to double-click, and everything it needs out of sight beside it.
// node make.cjs --out <folder> --opensky <folder of the unpacked OpenSky> --exe <its program> [--speech <folder inside it>]

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..', '..');
const NAME = 'Try OpenSky';

// Only what the try loads, found by loading it.
function neededFiles() {
  const list = execFileSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, 'try.cjs'))});require(${JSON.stringify(path.join(ROOT, 'lib', 'nlc-node', 'platform-adapters.cjs'))});console.log(JSON.stringify(Object.keys(require.cache)))`], { encoding: 'utf8', windowsHide: true });
  return [...JSON.parse(list), ...fs.readdirSync(path.join(ROOT, 'lib', 'nlc-node', 'ui')).map((name) => path.join(ROOT, 'lib', 'nlc-node', 'ui', name))];
}

function make({ out, opensky, exe, speech = '', extra = {}, node = process.execPath }) {
  if (fs.existsSync(out) && fs.readdirSync(out).length > 0) throw new Error(`${out} is not empty`);
  const files = path.join(out, 'Files');
  fs.mkdirSync(files, { recursive: true });
  for (const file of neededFiles()) {
    const to = path.join(files, path.relative(ROOT, file));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(file, to);
  }
  fs.copyFileSync(node, path.join(files, 'node.exe'));
  fs.copyFileSync(path.join(__dirname, 'start.vbs'), path.join(files, 'start.vbs'));
  fs.cpSync(opensky, path.join(files, 'OpenSky'), { recursive: true });
  if (fs.existsSync(path.join(files, 'OpenSky', 'resources', 'microphone-allowed'))) throw new Error('This OpenSky already carries the microphone mark');
  const up = '../../../OpenSky';
  fs.writeFileSync(path.join(files, 'scripts', 'nlc-node', 'opensky-try', 'try.json'), JSON.stringify({ opensky: `${up}/${exe}`, ...(speech ? { speech: `${up}/${speech}` } : {}), ...extra }));
  const quote = (text) => `'${text.replace(/'/g, "''")}'`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    `$s=(New-Object -ComObject WScript.Shell).CreateShortcut(${quote(path.join(out, `${NAME}.lnk`))})`,
    `$s.TargetPath=${quote(path.join(process.env.SystemRoot, 'System32', 'wscript.exe'))}`,
    `$s.Arguments=${quote(`"${path.join(files, 'start.vbs')}"`)}`,
    `$s.WorkingDirectory=${quote(files)}`,
    `$s.IconLocation=${quote(`${path.join(files, 'OpenSky', exe)},0`)}`,
    "$s.Description='OpenSky with voice, beside your installed one'",
    '$s.Save()',
    `(Get-Item -LiteralPath ${quote(files)}).Attributes='Hidden,Directory'`,
  ].join(';')], { windowsHide: true });
  return files;
}

module.exports = { make };
if (require.main === module) {
  const given = Object.fromEntries(process.argv.slice(2).join('\n').split(/(?:^|\n)--/).filter(Boolean).map((one) => one.split('\n')));
  if (!given.out || !given.opensky || !given.exe) { console.error('Say --out, --opensky and --exe.'); process.exit(1); }
  console.log(make({ ...given, out: path.resolve(given.out), opensky: path.resolve(given.opensky) }));
}
