'use strict';
// Fetches the pinned Skydive sidecar archive for one computer type from the published release,
// checks it against the .sha256 file beside it, and leaves archive + skydive.json in <destDir>.
// A computer type with no published asset yet (empty assets map in skydive-version.json) returns null.
// The address comes from SKYDIVE_RELEASE_BASE and is never written here: this code is public.
// Usage: node scripts/nlc-node/fetch-skydive.cjs <win32-x64|darwin-arm64|darwin-x64|linux-x64> <destDir>
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const defaultPin = require('../../installer/nlc-node/skydive-version.json');
const { checkUrl } = require('../../lib/nlc-node/opensky-speech.cjs');

const HEX64 = /^[0-9a-f]{64}$/;

async function fetchSkydive(
  target,
  destDir,
  {
    fetchImpl = globalThis.fetch,
    pin = defaultPin,
    baseUrl = process.env.SKYDIVE_RELEASE_BASE || '',
    token = process.env.SKYDIVE_RELEASE_TOKEN || '',
  } = {},
) {
  const name = pin && pin.assets ? pin.assets[target] : '';
  if (!name) return null;
  const release = String(baseUrl || (pin && pin.release) || '').replace(/\/+$/, '');
  if (!release) throw new Error('SKYDIVE_RELEASE_BASE is not set. The build needs the address of the published OpenSky release; it is not kept in this public code.');
  if (!/^https?:\/\//.test(release)) {
    throw new Error('skydive release URL must use http or https.');
  }
  const safeName = path.basename(String(name));
  if (safeName !== name || safeName.includes('..')) {
    throw new Error(`skydive asset name is invalid: ${name}`);
  }
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  fs.mkdirSync(destDir, { recursive: true });
  const sumResponse = await fetchImpl(`${release}/${safeName}.sha256`, headers ? { headers } : undefined);
  if (!sumResponse.ok) throw new Error(`skydive checksum for ${safeName} not found (${sumResponse.status}).`);
  const want = (await sumResponse.text()).trim().split(/\s+/)[0].toLowerCase();
  if (!HEX64.test(want)) throw new Error('skydive checksum file is not a SHA-256.');
  const file = path.join(destDir, safeName);
  const response = await fetchImpl(`${release}/${safeName}`, headers ? { headers } : undefined);
  if (!response.ok || !response.body) throw new Error(`skydive archive ${safeName} not available (${response.status}).`);
  const hash = crypto.createHash('sha256');
  const body = Readable.fromWeb(response.body);
  body.on('data', (chunk) => hash.update(chunk));
  await pipeline(body, fs.createWriteStream(file));
  if (hash.digest('hex') !== want) {
    fs.rmSync(file, { force: true });
    throw new Error(`skydive archive ${safeName} does not match its published checksum.`);
  }
  const meta = {
    version: pin.version,
    archive: safeName,
    sha256: want,
    upstreamCommit: pin.upstream && pin.upstream.commit ? pin.upstream.commit : '',
    upstreamTag: pin.upstream && pin.upstream.tag ? pin.upstream.tag : '',
  };
  // Windows voice files that OpenSky does not carry: the Node fetches them when somebody sets up voice.
  if (target === 'win32-x64' && pin.speech) {
    const { file: speechFile, size, sha256, unpacked } = pin.speech;
    if (path.basename(String(speechFile)) !== speechFile || !String(speechFile).endsWith('.zip') || !Number.isSafeInteger(size) || size <= 0 || !HEX64.test(String(sha256))) {
      throw new Error('the speech package pin in skydive-version.json is incomplete (file, size, sha256).');
    }
    // Written into the payload, never into this code: the Node fetches them from the release the build took OpenSky from.
    const url = `${release}/${speechFile}`;
    // The same rule the Node applies: an address it would drop must not get into a build.
    if (!checkUrl(url, speechFile)) throw new Error('SKYDIVE_RELEASE_BASE must be an https address (plain http only on this computer, for a test build): the Node would not fetch the voice files from it.');
    const head = await fetchImpl(url, { method: 'HEAD', ...(headers ? { headers } : {}) });
    if (!head.ok || Number(head.headers.get('content-length')) !== size) throw new Error(`the speech package ${speechFile} is not beside the published OpenSky release, or has another size.`);
    meta.speech = { file: speechFile, size, sha256, url, ...(Number.isSafeInteger(unpacked) ? { unpacked } : {}) };
  }
  // The published release says which voice files its OpenSky needs: the pin has to name the same ones.
  if (target === 'win32-x64') {
    let published = null;
    try {
      const res = await fetchImpl(`${release}/manifest.json`, headers ? { headers } : undefined);
      if (res.ok) published = JSON.parse(await res.text());
    } catch { /* said below */ }
    // Without it nobody knows whether this OpenSky carries its own voice files, and a forgotten pin would pass.
    if (!published?.assets) throw new Error('manifest.json of the published OpenSky release could not be read, so its voice files cannot be checked.');
    const named = published.speech?.sha256 || '';
    if (named !== (meta.speech?.sha256 || '') && (named || meta.speech)) throw new Error('the voice files pinned in skydive-version.json are not the ones the published OpenSky release names.');
  }
  fs.writeFileSync(path.join(destDir, 'skydive.json'), `${JSON.stringify(meta, null, 2)}\n`);
  return { file, ...meta };
}

if (require.main === module) {
  fetchSkydive(process.argv[2], path.resolve(process.argv[3] || 'skydive-dir'))
    .then((r) => process.stdout.write(r ? `${r.file}\n` : 'no skydive build for this computer type yet\n'))
    .catch((e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
}

module.exports = { fetchSkydive };
