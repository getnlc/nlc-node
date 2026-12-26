'use strict';
// This repository is public: it carries no server address of ours and no person's name. The words themselves are kept as fingerprints only.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hiddenWords } = require('../../scripts/nlc-node/build-public-repo.cjs');
const { fetchSkydive } = require('../../scripts/nlc-node/fetch-skydive.cjs');
const pin = require('../../installer/nlc-node/skydive-version.json');

const root = path.resolve(__dirname, '../..');
const TEXT = /\.(?:cjs|js|mjs|json|jsonl|ps1|nsi|swift|sh|cpp|plist|md|txt|css|html|yml)$/;
function* files(dir) {
  for (const one of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['.git', 'node_modules'].includes(one.name)) continue;
    const at = path.join(dir, one.name);
    if (one.isDirectory()) yield* files(at); else if (one.isFile() && TEXT.test(one.name)) yield at;
  }
}

test('no file here names a person, a customer or one of our servers', () => {
  const found = [];
  let looked = 0;
  for (const file of files(root)) {
    looked += 1;
    for (const why of hiddenWords(fs.readFileSync(file, 'utf8'))) found.push(`${path.relative(root, file)}: ${why}`);
  }
  assert.ok(looked > 100, `${looked} files looked at`);
  assert.deepEqual(found, []);
});

test('the OpenSky release is fetched from the address the build is given, and without one the build stops and says why', async (t) => {
  assert.equal(pin.release, undefined);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-details-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = Object.keys(pin.assets).find((name) => pin.assets[name]);
  await assert.rejects(fetchSkydive(target, dir, { baseUrl: '', fetchImpl: () => assert.fail('nothing is asked') }), /SKYDIVE_RELEASE_BASE is not set/);
  const archive = Buffer.from('an archive');
  const sum = crypto.createHash('sha256').update(archive).digest('hex');
  const asked = [];
  const got = await fetchSkydive(target, dir, { baseUrl: 'https://releases.example/opensky/', pin: { ...pin, speech: undefined }, fetchImpl: async (url) => { asked.push(url); return new Response(url.endsWith('.sha256') ? sum : url.endsWith('manifest.json') ? '{"assets":{}}' : archive); } });
  assert.equal(got.sha256, sum);
  assert.deepEqual(asked, [`https://releases.example/opensky/${pin.assets[target]}.sha256`, `https://releases.example/opensky/${pin.assets[target]}`, ...(target === 'win32-x64' ? ['https://releases.example/opensky/manifest.json'] : [])]);
});
