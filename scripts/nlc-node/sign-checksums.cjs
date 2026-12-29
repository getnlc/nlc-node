'use strict';
// Free ($0) Ed25519 release checksum signer, verifier, and fresh CHECKSUMS.md / SHA256SUMS.txt generator.
// Uses only Node's built-in node:crypto Ed25519 primitives (zero third-party deps, zero cost).
//
// Usage:
//   node scripts/nlc-node/sign-checksums.cjs --dir <filesDir> [--build-id <id>] [--write-checksums-md <path>] [--sign] [--verify]
// Environment:
//   NLC_NODE_UPDATE_PRIVATE_KEY_B64  Base64 PKCS8 DER (or PEM) Ed25519 private key (required for --sign)
//   NLC_NODE_UPDATE_PUBLIC_KEY_B64   Base64 SPKI DER Ed25519 public key (used by --verify; derived from private key if omitted)

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const HEX64 = /^[0-9a-f]{64}$/;

function loadPrivateKey(raw) {
  const clean = String(raw || '').trim();
  if (!clean) throw new Error('NLC_NODE_UPDATE_PRIVATE_KEY_B64 is required to sign checksums.');
  const key = clean.includes('BEGIN PRIVATE KEY')
    ? crypto.createPrivateKey({ key: clean, format: 'pem' })
    : crypto.createPrivateKey({ key: Buffer.from(clean, 'base64'), format: 'der', type: 'pkcs8' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('NLC Node signing private key must be Ed25519.');
  return key;
}

function loadPublicKey(raw) {
  const clean = String(raw || '').trim();
  if (!clean) throw new Error('NLC_NODE_UPDATE_PUBLIC_KEY_B64 is required to verify signatures.');
  const key = clean.includes('BEGIN PUBLIC KEY')
    ? crypto.createPublicKey({ key: clean, format: 'pem' })
    : crypto.createPublicKey({ key: Buffer.from(clean, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('NLC Node signing public key must be Ed25519.');
  return key;
}

function derivePublicKeyB64(privateKey) {
  return crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64');
}

function publicKeyFingerprint(publicKeyB64) {
  return crypto.createHash('sha256').update(Buffer.from(String(publicKeyB64).trim(), 'base64')).digest('hex');
}

function signBytes(privateKey, bytes) {
  return crypto.sign(null, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8'), privateKey).toString('base64');
}

function verifyBytes(publicKey, bytes, sigB64) {
  const clean = String(sigB64 || '').trim().replace(/\s+/g, '');
  if (!clean) return false;
  return crypto.verify(null, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8'), publicKey, Buffer.from(clean, 'base64'));
}

function collectChecksumEntries(dir) {
  const entries = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.sha256')) continue;
    const full = path.join(dir, name);
    if (!fs.statSync(full).isFile()) continue;
    const content = fs.readFileSync(full, 'utf8');
    const first = content.trim().split(/\s+/)[0].toLowerCase();
    if (!HEX64.test(first)) throw new Error(`Invalid SHA-256 file: ${name}`);
    const targetFile = name.slice(0, -'.sha256'.length);
    entries.push({ shaFile: name, shaPath: full, targetFile, sha256: first, content });
  }
  return entries;
}

function generateSha256Sums(dir) {
  const entries = collectChecksumEntries(dir);
  const lines = entries.map((e) => `${e.sha256}  ${e.targetFile}`);
  const body = lines.length ? `${lines.join('\n')}\n` : '';
  const sumsPath = path.join(dir, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsPath, body, 'utf8');
  return { sumsPath, entries, body };
}

function signDirectory({ dir, privateKeyB64 = process.env.NLC_NODE_UPDATE_PRIVATE_KEY_B64, includeScripts = [] } = {}) {
  const privateKey = loadPrivateKey(privateKeyB64);
  const publicKeyB64 = derivePublicKeyB64(privateKey);
  const { sumsPath, entries, body } = generateSha256Sums(dir);
  const signedFiles = [];
  for (const entry of entries) {
    const sig = signBytes(privateKey, entry.content);
    const sigPath = `${entry.shaPath}.sig`;
    fs.writeFileSync(sigPath, `${sig}\n`, 'utf8');
    signedFiles.push(sigPath);
  }
  const sumsSigPath = `${sumsPath}.sig`;
  fs.writeFileSync(sumsSigPath, `${signBytes(privateKey, body)}\n`, 'utf8');
  signedFiles.push(sumsSigPath);

  for (const scriptPath of includeScripts) {
    if (!scriptPath || !fs.existsSync(scriptPath)) continue;
    const raw = fs.readFileSync(scriptPath);
    const sigPath = path.join(dir, `${path.basename(scriptPath)}.sig`);
    fs.writeFileSync(sigPath, `${signBytes(privateKey, raw)}\n`, 'utf8');
    signedFiles.push(sigPath);
  }
  return { sumsPath, sumsSigPath, signedFiles, publicKeyB64, fingerprint: publicKeyFingerprint(publicKeyB64), count: entries.length };
}

function verifyDirectory({ dir, publicKeyB64 = process.env.NLC_NODE_UPDATE_PUBLIC_KEY_B64 } = {}) {
  const publicKey = loadPublicKey(publicKeyB64);
  const entries = collectChecksumEntries(dir);
  if (!entries.length) throw new Error(`No .sha256 files found in ${dir}`);
  for (const entry of entries) {
    const sigPath = `${entry.shaPath}.sig`;
    if (!fs.existsSync(sigPath)) throw new Error(`Missing Ed25519 signature: ${path.basename(sigPath)}`);
    const sig = fs.readFileSync(sigPath, 'utf8');
    if (!verifyBytes(publicKey, entry.content, sig)) {
      throw new Error(`Invalid Ed25519 signature for ${entry.shaFile}`);
    }
  }
  const sumsPath = path.join(dir, 'SHA256SUMS.txt');
  const sumsSigPath = `${sumsPath}.sig`;
  if (!fs.existsSync(sumsPath) || !fs.existsSync(sumsSigPath)) {
    throw new Error('Missing SHA256SUMS.txt or SHA256SUMS.txt.sig');
  }
  if (!verifyBytes(publicKey, fs.readFileSync(sumsPath, 'utf8'), fs.readFileSync(sumsSigPath, 'utf8'))) {
    throw new Error('Invalid Ed25519 signature for SHA256SUMS.txt');
  }
  return { ok: true, verifiedCount: entries.length, fingerprint: publicKeyFingerprint(publicKeyB64) };
}

function renderChecksumsMarkdown({ entries, buildId = '', date = new Date().toISOString().slice(0, 10), repoRoot = path.resolve(__dirname, '..', '..'), publicKeyB64 = '' } = {}) {
  const table = (rows) => ['| File | SHA-256 |', '| --- | --- |', ...rows.map(([f, h]) => `| ${f} | \`${h}\` |`)].join('\n');
  const scriptRows = [];
  for (const rel of ['installer/nlc-node/one-line/install.sh', 'installer/nlc-node/one-line/install.ps1']) {
    const abs = path.join(repoRoot, ...rel.split('/'));
    if (fs.existsSync(abs)) {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      scriptRows.push([rel, hash]);
    }
  }
  const keySection = publicKeyB64
    ? `\n## Release Signing Key (Ed25519)\n\n- Public key (SPKI base64): \`${String(publicKeyB64).trim()}\`\n- Key SHA-256 fingerprint: \`${publicKeyFingerprint(publicKeyB64)}\`\n`
    : '';
  const buildHeading = buildId ? `## Build ${buildId} (${date})` : `## Latest Release (${date})`;
  const assetRows = (entries || []).map((e) => [e.targetFile, e.sha256]);
  return `# Checksums

Every file NLC Node's installer downloads has a published SHA-256 and Ed25519 signature (\`.sha256.sig\` and \`SHA256SUMS.txt.sig\`). NLC Node verifies the signature before auto-updating and the installer refuses any file whose SHA-256 differs.
${keySection}
## Install scripts (the files in this repository)

${table(scriptRows)}

Your NLC serves the script with its own address filled in, and publishes the SHA-256 of exactly what it served at \`<your NLC>/downloads/nlc-node/install.sh.sha256\` (and \`install.ps1.sha256\`).

${buildHeading}

${assetRows.length ? table(assetRows) : 'No build assets listed.'}
`;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (flag, fallback = '') => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : fallback;
  };
  const dir = path.resolve(get('--dir', '.'));
  const doSign = args.includes('--sign');
  const doVerify = args.includes('--verify');
  const outMd = get('--write-checksums-md', '');
  const buildId = get('--build-id', '');
  try {
    let pubKey = process.env.NLC_NODE_UPDATE_PUBLIC_KEY_B64 || '';
    const { entries } = generateSha256Sums(dir);
    let result = { ok: true, count: entries.length };
    if (doSign) {
      const signed = signDirectory({ dir });
      pubKey = signed.publicKeyB64;
      result = { ...result, ...signed };
    }
    if (doVerify) {
      const verified = verifyDirectory({ dir, publicKeyB64: pubKey });
      result = { ...result, verified };
    }
    if (outMd) {
      fs.writeFileSync(path.resolve(outMd), renderChecksumsMarkdown({ entries, buildId, publicKeyB64: pubKey }), 'utf8');
      result.checksumsMd = path.resolve(outMd);
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  loadPrivateKey,
  loadPublicKey,
  derivePublicKeyB64,
  publicKeyFingerprint,
  signBytes,
  verifyBytes,
  collectChecksumEntries,
  generateSha256Sums,
  signDirectory,
  verifyDirectory,
  renderChecksumsMarkdown,
};
