'use strict';
// BUIL-2026-11-29-10 P3: the Node host is a single-executable bundle whose own require loads only built-in modules, so require(plug.file) on a plug in the
// install folder fails there without a word (found 30 Nov on the PC: the receiver reported "no Central connection credential" while one existed).
// A plug is loaded through loadPlug (module.createRequire), which works in the bundle and in plain Node.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { loadPlug } = require('../../lib/nlc-node/plug-registry.cjs');
test('loadPlug loads a plug from any folder, with its own relative requires', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plug-load-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'helper.cjs'), 'module.exports={n:7};'); fs.writeFileSync(path.join(dir, 'x-plug.cjs'), 'module.exports={n:require("./helper.cjs").n};');
  assert.equal(loadPlug(path.join(dir, 'x-plug.cjs')).n, 7);
});
test('no Node source loads a plug with a bare require of its file path', () => {
  const root = path.join(__dirname, '..', '..', 'lib', 'nlc-node'); const hits = [];
  for (const name of fs.readdirSync(root)) if (name.endsWith('.cjs')) fs.readFileSync(path.join(root, name), 'utf8').split('\n').forEach((line, i) => { if (/\brequire\(\s*plug\.file\s*\)/.test(line)) hits.push(name + ':' + (i + 1)); });
  assert.deepEqual(hits, []);
});
