'use strict';
// This repository is public: it carries no server address of ours, no person's name, no real UUIDs and no internal ticket references.
// Private words and host tokens are kept as SHA-256 fingerprints only.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { auditPublicFile, HIDDEN, HIDDEN_TOKENS } = require('../../scripts/nlc-node/build-public-repo.cjs');
const { fetchSkydive } = require('../../scripts/nlc-node/fetch-skydive.cjs');
const { createSelfUpdater } = require('../../lib/nlc-node/self-update.cjs');
const { checkAndUpdateSkydive } = require('../../lib/nlc-node/skydive-install.cjs');
const pin = require('../../installer/nlc-node/skydive-version.json');

const root = path.resolve(__dirname, '../..');
const TEXT = /\.(?:cjs|js|mjs|ts|tsx|json|jsonl|ps1|nsi|swift|sh|cpp|h|c|m|mm|plist|md|txt|css|html|yml|yaml|xml|bat|cmd)$/;
function* files(dir) {
  for (const one of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['.git', 'node_modules'].includes(one.name)) continue;
    const at = path.join(dir, one.name);
    if (one.isDirectory()) yield* files(at); else if (one.isFile() && TEXT.test(one.name)) yield at;
  }
}

test('no file or filename here exposes a person, customer, internal host, real UUID, or internal ticket ID', () => {
  const found = [];
  let looked = 0;
  for (const file of files(root)) {
    looked += 1;
    const rel = path.relative(root, file).split(path.sep).join('/');
    for (const why of auditPublicFile(rel, fs.readFileSync(file, 'utf8'))) found.push(`${rel}: ${why}`);
  }
  assert.ok(looked > 250, `${looked} files looked at`);
  assert.deepEqual(found, []);
});

test('the public-repo audit catches ticket IDs, real UUIDs, private paths, non-example emails, and hashed word/token maps', () => {
  assert.ok(HIDDEN.size >= 9, 'HIDDEN should cover all fingerprinted private words');
  assert.ok(HIDDEN_TOKENS.size >= 5, 'HIDDEN_TOKENS should cover all fingerprinted internal tokens');

  const ticketInName = 'tests/nlc-node/' + 'repa' + '-2026-01-01-99-sample.test.cjs';
  assert.ok(auditPublicFile(ticketInName, '').some((w) => w.includes('filename references an internal ticket ID')));

  const ticketInBody = '// ' + 'REPA' + '-2026-01-01-99 sample comment';
  assert.ok(auditPublicFile('tests/nlc-node/sample.test.cjs', ticketInBody).some((w) => w.includes('references an internal ticket ID')));

  const realUuid = '12345678' + '-9abc-4def-8012-3456789abcde';
  assert.ok(auditPublicFile('tests/nlc-node/sample.test.cjs', `const id = '${realUuid}';`).some((w) => w.includes('non-synthetic UUID')));
  assert.ok(auditPublicFile('tests/nlc-node/sample.test.cjs', `const host = 'local_${realUuid}';`).some((w) => w.includes('non-synthetic UUID')));
  assert.ok(auditPublicFile('tests/nlc-node/sample.test.cjs', `const conn = 'connection-source_${realUuid}';`).some((w) => w.includes('non-synthetic UUID')));

  for (const tricky of [
    'a1938472' + '-c491-4d8e-9b2f-71c9d483a122',
    '9f3a4444' + '-c491-4d8e-9b2f-71c9d483a122',
    '00000000' + '-0000-4000-8000-c8b12c10ae7f',
    '00000000' + '-9420-4bde-9adf-8c8b12c10ae7',
    'aaaa1111' + '-c491-4d8e-9b2f-71c9d483a122',
  ]) {
    assert.ok(auditPublicFile('tests/nlc-node/sample.test.cjs', tricky).some((w) => w.includes('non-synthetic UUID')), `should catch ${tricky}`);
  }

  const serverPath = '/' + 'ro' + 'ot/secret';
  assert.ok(auditPublicFile('lib/sample.cjs', serverPath).some((w) => w.includes('NLC server')));

  const realEmail = 'person' + '@' + 'internal-org.test';
  assert.ok(auditPublicFile('lib/sample.cjs', realEmail).some((w) => w.includes('email address')));
  const spoofEmail = 'person' + '@' + 'users.noreply.github.com.evil.com';
  assert.ok(auditPublicFile('lib/sample.cjs', spoofEmail).some((w) => w.includes('email address')));

  // Synthetic word/token checks stay clean of real private names.
  const synthetic = '00000000-0000-4000-8000-000000000001';
  assert.deepEqual(auditPublicFile('tests/nlc-node/clean.test.cjs', `const ok = '${synthetic}';`), []);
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

test('an installed computer fetches NLC Node and OpenSky updates solely from its paired origin with checksum verification', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-update-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const pairedOrigin = 'https://paired.example';
  const nodeSha = 'a'.repeat(64);
  const nodeAsked = [];
  const launched = [];
  const updater = createSelfUpdater({
    stateRoot: dir,
    origin: pairedOrigin,
    platform: 'linux',
    arch: 'x64',
    updatePublicKey: null,
    fetchImpl: async (url) => {
      nodeAsked.push(url);
      return new Response('#!/bin/sh\n# NLC Node installer\nexit 0\n', { status: 200 });
    },
    launch: async (args) => { launched.push(args); },
  });
  const nodeRes = await updater.handleNotice({ payload: 'linux-x64.tar.gz', sha256: nodeSha });
  assert.equal(nodeRes.status, 'started');
  assert.deepEqual(nodeAsked, [`${pairedOrigin}/downloads/nlc-node/install.sh`]);
  assert.equal(launched.length, 1);
  assert.equal(launched[0].sha256, nodeSha);

  const archiveBytes = Buffer.from('fake-skydive-archive');
  const archiveSha = crypto.createHash('sha256').update(archiveBytes).digest('hex');
  const manifestUrl = `${pairedOrigin}${pin.updateManifestPath}`;
  const skydiveAsked = [];
  const skydiveRes = await checkAndUpdateSkydive({
    stateRoot: dir,
    manifestUrl,
    platform: 'linux',
    arch: 'x64',
    swapReleaseDelayMs: 0,
    runImpl: async () => {},
    fetchImpl: async (url) => {
      skydiveAsked.push(url);
      if (url === manifestUrl) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            version: '9.9.9',
            assets: { 'linux-x64': { url: '/downloads/nlc-skydive/current/skydive-9.9.9-linux-x64.tar.gz', sha256: archiveSha } },
          }),
        };
      }
      return { ok: true, status: 200, body: Readable.from([archiveBytes]) };
    },
  });
  assert.equal(skydiveRes.status, 'updated');
  assert.equal(skydiveRes.version, '9.9.9');
  assert.deepEqual(skydiveAsked, [manifestUrl, `${pairedOrigin}/downloads/nlc-skydive/current/skydive-9.9.9-linux-x64.tar.gz`]);

  // A tampered archive whose checksum does not match the manifest must be rejected.
  await assert.rejects(
    checkAndUpdateSkydive({
      stateRoot: dir,
      manifestUrl,
      platform: 'linux',
      arch: 'x64',
      swapReleaseDelayMs: 0,
      runImpl: async () => {},
      fetchImpl: async (url) => {
        if (url === manifestUrl) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              version: '10.0.0',
              assets: { 'linux-x64': { url: '/downloads/nlc-skydive/current/skydive-10.0.0-linux-x64.tar.gz', sha256: archiveSha } },
            }),
          };
        }
        return { ok: true, status: 200, body: Readable.from([Buffer.from('tampered-bytes')]) };
      },
    }),
    /skydive_update_checksum_mismatch/,
  );
});
