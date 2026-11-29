'use strict';
// BUIL-2026-11-29-10 (Carrier): the public NLC Node repository must carry the shared receiver the Node's letterbox runs, and pass its own checks.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { spawnSync } = require('node:child_process');
test('the public repository builds, and holds the receiver the Node letterbox needs', (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'node-public-')); t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const root = path.join(__dirname, '..', '..');
  const run = spawnSync(process.execPath, [path.join(root, 'scripts', 'nlc-node', 'build-public-repo.cjs'), '--out', out], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  for (const name of ['carrier-receiver-node', 'carrier-receiver', 'carrier-receiver-owner', 'carrier-receiver-delivery', 'carrier-receiver-provider', 'carrier-receiver-state']) {
    assert.ok(fs.existsSync(path.join(out, 'lib', name + '.cjs')), name + ' is in the public repository');
  }
  const loaded = spawnSync(process.execPath, ['-e', "require(process.argv[1])", path.join(out, 'lib', 'nlc-node', 'mail.cjs')], { encoding: 'utf8' });
  assert.equal(loaded.status, 0, 'the Node letterbox loads from the public repository on its own: ' + loaded.stderr);
});
