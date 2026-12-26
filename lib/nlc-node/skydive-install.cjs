'use strict';
// Installs the bundled Skydive sidecar into <stateRoot>/skydive/current and performs
// independent, checksum-verified updates without requiring an NLC Node core restart.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { tarProgram } = require('./archive-tool.cjs');
const { ensureStateRoot } = require('./local-state.cjs');

const MARKER = 'installed.json';
const HEX64 = /^[0-9a-f]{64}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const UPSTREAM_OPENSKY_URL = /(?:^https?:\/\/(?:api\.)?github\.com\/(?:repos\/)?saadkamal\/opensky(?:\/|$)|\/saadkamal\/opensky\/)/i;
const inflight = new Map();

function isUpstreamOpenskyUrl(url) {
  return typeof url === 'string' && UPSTREAM_OPENSKY_URL.test(url.trim());
}

function isNewerVersion(candidate, current) {
  if (!SEMVER.test(String(candidate || ''))) return false;
  if (!SEMVER.test(String(current || ''))) return true;
  const parse = (v) => v.split('-')[0].split('.').map(Number);
  const a = parse(candidate);
  const b = parse(current);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

function targetKey(platform = process.platform, arch = process.arch) {
  if (platform === 'win32' && arch === 'x64') return 'win32-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x64';
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  return '';
}

function skydiveRoot(stateRoot) {
  return path.join(stateRoot, 'skydive');
}

function currentDir(stateRoot) {
  return path.join(skydiveRoot(stateRoot), 'current');
}

function readInstalledMarker(stateRoot) {
  try {
    const raw = fs.readFileSync(path.join(skydiveRoot(stateRoot), MARKER), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.version !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function bundleDir({ platform, nodeDir }) {
  if (!nodeDir) return '';
  const candidates = platform === 'win32'
    ? [path.join(nodeDir, 'skydive')]
    : [path.join(nodeDir, '..', 'Resources', 'skydive'), path.join(nodeDir, 'skydive')];
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'skydive.json'))) || '';
}

function resolveSkydiveBinary({ stateRoot, platform = process.platform } = {}) {
  if (!stateRoot) return '';
  const dir = currentDir(stateRoot);
  if (!fs.existsSync(dir)) return '';
  const candidates = platform === 'win32'
    ? [
        path.join(dir, 'OpenSky.exe'),
        path.join(dir, 'bin', 'OpenSky.exe'),
        path.join(dir, 'opensky.exe'),
        path.join(dir, 'Skydive.exe'),
        path.join(dir, 'bin', 'Skydive.exe'),
        path.join(dir, 'skydive.exe'),
      ]
    : platform === 'darwin'
      ? [
          path.join(dir, 'OpenSky.app', 'Contents', 'MacOS', 'OpenSky'),
          path.join(dir, 'Skydive.app', 'Contents', 'MacOS', 'Skydive'),
          path.join(dir, 'bin', 'opensky'),
          path.join(dir, 'bin', 'skydive'),
          path.join(dir, 'opensky'),
          path.join(dir, 'skydive'),
        ]
      : [path.join(dir, 'opensky'), path.join(dir, 'skydive'), path.join(dir, 'bin', 'skydive')];
  return candidates.find((candidate) => fs.existsSync(candidate)) || '';
}

function defaultRun(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 10 * 60 * 1000 }, (err) => (err ? reject(err) : resolve()));
  });
}

function writeMarkerAtomic(root, marker) {
  const file = path.join(root, MARKER);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(marker, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function sleep(ms) {
  if (!ms || ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(fromPath, toPath, { platform = process.platform, attempts = 5, delayMs = 150 } = {}) {
  const maxAttempts = platform === 'win32' ? Math.max(1, attempts) : 1;
  let lastErr = null;
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      fs.renameSync(fromPath, toPath);
      return;
    } catch (err) {
      lastErr = err;
      if (i + 1 < maxAttempts && err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }
  if (lastErr) throw lastErr;
}

async function extractAndSwap({ root, archivePath, platform, marker, runImpl = defaultRun, beforeSwap = null, swapReleaseDelayMs }) {
  const staging = path.join(root, `staging-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const active = path.join(root, 'current');
  const previous = path.join(root, 'previous');
  fs.mkdirSync(staging, { recursive: true });
  try {
    const isZip = archivePath.toLowerCase().endsWith('.zip');
    await runImpl(tarProgram(platform), [isZip ? '-xf' : '-xzf', archivePath, '-C', staging]);
    let top = staging;
    const entries = fs.readdirSync(staging).filter((n) => !n.startsWith('._'));
    if (entries.length === 1) {
      const only = path.join(staging, entries[0]);
      if (fs.statSync(only).isDirectory() && !entries[0].endsWith('.app')) top = only;
    }
    if (typeof beforeSwap === 'function') {
      await beforeSwap();
      const releaseWait = swapReleaseDelayMs === undefined ? (platform === 'win32' ? 200 : 0) : Math.max(0, Number(swapReleaseDelayMs) || 0);
      await sleep(releaseWait);
    }
    fs.rmSync(previous, { recursive: true, force: true });
    if (fs.existsSync(active)) await renameWithRetry(active, previous, { platform });
    try {
      await renameWithRetry(top, active, { platform });
    } catch (swapErr) {
      if (fs.existsSync(previous) && !fs.existsSync(active)) {
        try { fs.renameSync(previous, active); } catch { /* ignore */ }
      }
      throw swapErr;
    }
    writeMarkerAtomic(root, marker);
    fs.rmSync(staging, { recursive: true, force: true });
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

async function installBundledSkydive({
  platform = process.platform,
  stateRoot,
  nodeDir,
  force = false,
  runImpl = defaultRun,
  now = () => new Date().toISOString(),
  beforeSwap = null,
  swapReleaseDelayMs,
} = {}) {
  if (!stateRoot || !nodeDir) return { status: 'skipped' };
  const key = `bundle:${path.resolve(stateRoot)}`;
  if (inflight.has(key)) return inflight.get(key);
  const work = (async () => {
    const dir = bundleDir({ platform, nodeDir });
    if (!dir) return { status: 'not-bundled' };
    const info = JSON.parse(fs.readFileSync(path.join(dir, 'skydive.json'), 'utf8'));
    const archive = path.join(dir, path.basename(String(info.archive || '')));
    if (!fs.existsSync(archive) || !HEX64.test(String(info.sha256 || '').toLowerCase())) {
      return { status: 'not-bundled' };
    }
    const wantSha = String(info.sha256).toLowerCase();
    const existing = readInstalledMarker(stateRoot);
    if (!force && existing) {
      if (existing.sha256 === wantSha) return { status: 'current', version: existing.version };
      if (existing.source === 'update' && !isNewerVersion(info.version, existing.version)) {
        return { status: 'kept-newer-update', version: existing.version, bundledVersion: info.version };
      }
    }
    const actualSha = await sha256File(archive);
    if (actualSha !== wantSha) throw new Error('bundled_skydive_checksum_mismatch');
    const root = skydiveRoot(ensureStateRoot(stateRoot));
    fs.mkdirSync(root, { recursive: true });
    const marker = {
      version: String(info.version || '0.0.0'),
      sha256: wantSha,
      upstreamCommit: String(info.upstreamCommit || ''),
      upstreamTag: String(info.upstreamTag || ''),
      installedAt: now(),
      source: 'bundled',
    };
    await extractAndSwap({ root, archivePath: archive, platform, marker, runImpl, beforeSwap, swapReleaseDelayMs });
    return { status: 'installed', version: marker.version, sha256: wantSha };
  })();
  inflight.set(key, work);
  try { return await work; } finally { inflight.delete(key); }
}

async function checkAndUpdateSkydive({
  stateRoot,
  manifestUrl,
  platform = process.platform,
  arch = process.arch,
  fetchImpl = globalThis.fetch,
  runImpl = defaultRun,
  now = () => new Date().toISOString(),
  beforeSwap = null,
  swapReleaseDelayMs,
  requireSpeech = false, // this Node fetches voice files by name: a Windows update has to name them
} = {}) {
  if (!stateRoot) return { status: 'skipped', reason: 'no-state-root' };
  if (!manifestUrl || !/^https?:\/\//.test(String(manifestUrl))) {
    return { status: 'skipped', reason: 'no-manifest-url' };
  }
  if (isUpstreamOpenskyUrl(manifestUrl)) {
    return { status: 'disabled', reason: 'upstream-update-disabled' };
  }
  const key = `update:${path.resolve(stateRoot)}`;
  if (inflight.has(key)) return inflight.get(key);
  const work = (async () => {
    const target = targetKey(platform, arch);
    if (!target) return { status: 'unsupported', platform, arch };
    const manifestRes = await fetchImpl(manifestUrl);
    if (!manifestRes.ok) return { status: 'unavailable', httpStatus: manifestRes.status };
    const manifest = await manifestRes.json();
    const version = String(manifest && manifest.version ? manifest.version : '');
    const asset = manifest && manifest.assets ? manifest.assets[target] : null;
    if (!SEMVER.test(version) || !asset || typeof asset.url !== 'string' || !HEX64.test(String(asset.sha256 || '').toLowerCase())) {
      return { status: 'no-asset', target, version };
    }
    const assetUrl = new URL(asset.url, manifestUrl).toString();
    if (!/^https?:\/\//.test(assetUrl)) throw new Error('skydive_asset_url_invalid');
    if (isUpstreamOpenskyUrl(assetUrl)) {
      return { status: 'disabled', reason: 'upstream-update-disabled' };
    }
    const wantSha = String(asset.sha256).toLowerCase();
    const existing = readInstalledMarker(stateRoot);
    if (existing && !isNewerVersion(version, existing.version) && existing.sha256 === wantSha) {
      return { status: 'up-to-date', version: existing.version };
    }
    if (existing && !isNewerVersion(version, existing.version) && existing.version !== version) {
      return { status: 'up-to-date', version: existing.version };
    }
    const named = target === 'win32-x64' ? manifest.speech : null;
    const speech = named && typeof named.file === 'string' && path.basename(named.file) === named.file && named.file.endsWith('.zip')
      && Number.isSafeInteger(named.size) && named.size > 0 && HEX64.test(String(named.sha256 || '').toLowerCase())
      ? { file: named.file, size: named.size, sha256: String(named.sha256).toLowerCase() } : null;
    // Installing it would leave voice without files, or with files of another version.
    if (requireSpeech && target === 'win32-x64' && !speech) return { status: 'no-voice-files', version };
    const root = skydiveRoot(ensureStateRoot(stateRoot));
    fs.mkdirSync(root, { recursive: true });
    const ext = assetUrl.toLowerCase().includes('.zip') ? '.zip' : '.tar.gz';
    const downloadPath = path.join(root, `download-${process.pid}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    try {
      const archiveRes = await fetchImpl(assetUrl);
      if (!archiveRes.ok || !archiveRes.body) throw new Error(`skydive_download_failed_${archiveRes.status}`);
      const hash = crypto.createHash('sha256');
      const body = typeof archiveRes.body.getReader === 'function' ? Readable.fromWeb(archiveRes.body) : archiveRes.body;
      body.on('data', (chunk) => hash.update(chunk));
      await pipeline(body, fs.createWriteStream(downloadPath));
      if (hash.digest('hex') !== wantSha) throw new Error('skydive_update_checksum_mismatch');
      const marker = {
        version,
        sha256: wantSha,
        upstreamCommit: String(manifest.upstreamCommit || ''),
        upstreamTag: String(manifest.upstreamTag || ''),
        installedAt: now(),
        source: 'update',
        ...(speech ? { speech } : {}),
      };
      await extractAndSwap({ root, archivePath: downloadPath, platform, marker, runImpl, beforeSwap, swapReleaseDelayMs });
      return { status: 'updated', version, sha256: wantSha, previousVersion: existing ? existing.version : '' };
    } finally {
      fs.rmSync(downloadPath, { force: true });
    }
  })();
  inflight.set(key, work);
  try { return await work; } finally { inflight.delete(key); }
}

module.exports = {
  MARKER,
  isNewerVersion,
  targetKey,
  skydiveRoot,
  currentDir,
  readInstalledMarker,
  resolveSkydiveBinary,
  installBundledSkydive,
  checkAndUpdateSkydive,
  bundleDir,
  extractAndSwap,
  sha256File,
};
