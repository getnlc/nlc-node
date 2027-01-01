'use strict';
// NLC Node updates itself. When the server it is paired with says a different build of its payload is published
// (the node-update-notice frame), the Node runs that same server's own installer script, quietly. The installer already
// downloads the payload, checks it against the published checksum, stops the old copy, puts the new copy in place, registers
// the restart supervision and starts the Node again, and it never touches the pairing or the person's folders. The update is
// that existing install, started by the Node instead of by a person.
//
// The installer is started OUTSIDE the Node's own process tree (a one-time Task Scheduler task on Windows, a separate launchd
// job on Mac), because the installer stops the running Node and anything it started inside its tree would stop with it.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const HEX64 = /^[0-9a-f]{64}$/;
const SIGNATURE_LIMIT_BYTES = 1024;
const BUILD_FILE = 'installed-build.txt';
const ATTEMPT_FILE = 'update-attempt.json';
const UPDATE_DIR = 'update';
const UPDATE_LOG = 'update.log';
const WINDOWS_TASK = 'NLC Node Update';
const MAC_JOB = 'com.nlc.node.update';
const LINUX_UNIT = 'nlc-node-update';
const SCRIPT_LIMIT_BYTES = 400 * 1024;
const DOWNLOAD_RETRY_MS = 5 * 60 * 1000;
const INSTALL_RETRY_MS = 60 * 60 * 1000;
const LOG_CLASSIFY_LIMIT_BYTES = 64 * 1024;
const INSTALL_LOG_RE = /\b[2-5]\/5\b|Putting it in place|Starting NLC Node|not the one that was announced|could not be unpacked|did not hold NLC Node|did not start|did not say where its window is|could not make|could not place/i;
const DOWNLOAD_LOG_RE = /\b1\/5\b|Downloading NLC Node|download did not work|download check file did not arrive|download is damaged|timed out|Could not resolve|Connection reset|Connection refused|Failed to connect|ECONN|ETIMEDOUT/i;

function readLogSize(logPath) {
  try { return fs.statSync(logPath).size; } catch { return 0; }
}

function readLogSlice(logPath, rawOffset) {
  let fd;
  try {
    fd = fs.openSync(logPath, 'r');
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return '';
    const parsed = Number(rawOffset);
    const offset = Number.isFinite(parsed) && parsed >= 0 && parsed <= size ? parsed : 0;
    const available = size - offset;
    if (available <= 0) return '';
    const length = Math.min(available, LOG_CLASSIFY_LIMIT_BYTES);
    const start = available > LOG_CLASSIFY_LIMIT_BYTES ? size - length : offset;
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

function payloadFor(platform, arch) {
  if (platform === 'win32' && arch === 'x64') return 'win-x64.zip';
  if (platform === 'darwin' && arch === 'arm64') return 'mac-arm64.tar.gz';
  if (platform === 'darwin' && arch === 'x64') return 'mac-x64.tar.gz';
  if (platform === 'linux' && arch === 'x64') return 'linux-x64.tar.gz';
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64.tar.gz';
  return '';
}

const psQuote = (value) => `'${String(value).replace(/'|[\u2018-\u201b]/g, (ch) => ch + ch)}'`;
const shQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

const VALID_HOSTNAME_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;
const SAFE_DOWNLOAD_PATH_RE = /^\/[A-Za-z0-9._~/-]*$/;

function normalizeCentralOrigin(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || /[^\x21-\x7e]/.test(raw)) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return '';
    if (parsed.protocol === 'https:' && VALID_HOSTNAME_RE.test(parsed.hostname)) {
      return parsed.origin.replace(/\/+$/, '');
    }
    if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return parsed.origin.replace(/\/+$/, '');
    }
    return '';
  } catch {
    return '';
  }
}

function normalizeDownloadBase(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  // Reject non-ASCII, whitespace, C0/DEL control chars, query/fragment, backslashes, curl globs, quotes, and credentials.
  if (/[^\x21-\x7e]/.test(raw) || /[?#\\{}[\]%@'"<>]/.test(raw)) return '';
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd <= 0) return '';
  const afterScheme = raw.slice(schemeEnd + 3);
  const slashIdx = afterScheme.indexOf('/');
  const rawPath = slashIdx >= 0 ? afterScheme.slice(slashIdx) : '';
  if (rawPath && (!SAFE_DOWNLOAD_PATH_RE.test(rawPath) || rawPath.split('/').includes('..'))) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return '';
    if (parsed.search || parsed.hash) return '';
    const allowedHttps = parsed.protocol === 'https:' && VALID_HOSTNAME_RE.test(parsed.hostname);
    const allowedLoopback = parsed.protocol === 'http:'
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
      && rawPath.startsWith('/');
    if (!allowedHttps && !allowedLoopback) return '';
    if (!SAFE_DOWNLOAD_PATH_RE.test(parsed.pathname) || parsed.pathname.split('/').includes('..')) return '';
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

// Starts the installer outside this process tree. Returns when the start was handed over, not when the install finishes.
function launchInstaller({ platform, scriptPath, runnerPath, sha256, downloadBase = '', execFileImpl = execFile, spawnImpl = spawn }) {
  const cleanDownloadBase = downloadBase ? normalizeDownloadBase(downloadBase) : '';
  if (downloadBase && !cleanDownloadBase) {
    return Promise.reject(new Error('invalid downloadBase'));
  }
  // No scheduler or launchd session to hand it to (a computer with nobody signed in to a desktop): run it as its own session instead.
  const ownSession = (file, args) => { const child = spawnImpl(file, args, { detached: true, stdio: 'ignore', windowsHide: true }); if (child && typeof child.unref === 'function') child.unref(); };
  const run = (file, args) => new Promise((resolve, reject) => {
    execFileImpl(file, args, { windowsHide: true, timeout: 30000 }, (error) => (error ? reject(error) : resolve()));
  });
  if (platform === 'win32') {
    const runner = [
      "$env:NLC_NODE_NO_OPEN = '1'",
      `$env:NLC_NODE_EXPECT_SHA = ${psQuote(sha256)}`,
      cleanDownloadBase
        ? `$env:NLC_NODE_DOWNLOAD_BASE = ${psQuote(cleanDownloadBase)}`
        : 'Remove-Item Env:NLC_NODE_DOWNLOAD_BASE -ErrorAction SilentlyContinue',
      // What the installer says is kept beside it, so a failed update can be read afterwards.
      `$log = ${psQuote(path.join(path.dirname(runnerPath), 'update.log'))}`,
      `try { & ${psQuote(scriptPath)} *>&1 | Out-File -FilePath $log -Append -Encoding utf8 } catch { $_ | Out-File -FilePath $log -Append -Encoding utf8 } finally { schtasks.exe /Delete /TN ${psQuote(WINDOWS_TASK)} /F | Out-Null }`,
      '',
    ].join('\r\n');
    fs.writeFileSync(runnerPath, runner, { encoding: 'utf8', mode: 0o600 });
    // The scheduler starts wscript.exe (no console of its own), which starts PowerShell with its window hidden from the first
    // moment; starting powershell.exe directly would flash a console window on the customer's screen.
    const hiddenPath = runnerPath.replace(/\.ps1$/, '.vbs');
    const inner = `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${runnerPath}"`;
    fs.writeFileSync(hiddenPath, `CreateObject("WScript.Shell").Run "${inner.replace(/"/g, '""')}", 0, True\r\n`, { encoding: 'utf8', mode: 0o600 });
    const action = `wscript.exe //B //Nologo "${hiddenPath}"`;
    return run('schtasks.exe', ['/Create', '/TN', WINDOWS_TASK, '/SC', 'ONCE', '/ST', '00:00', '/TR', action, '/F'])
      .then(() => run('schtasks.exe', ['/Run', '/TN', WINDOWS_TASK]))
      .catch(() => ownSession('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', runnerPath]));
  }
  const shEnv = `NLC_NODE_NO_OPEN=1 NLC_NODE_EXPECT_SHA=${shQuote(sha256)} NLC_NODE_DOWNLOAD_BASE=${shQuote(cleanDownloadBase)}`;
  if (platform === 'linux') {
    const runner = [
      '#!/bin/sh',
      `${shEnv} /bin/sh ${shQuote(scriptPath)} >> ${shQuote(path.join(path.dirname(runnerPath), 'update.log'))} 2>&1`,
      '',
    ].join('\n');
    fs.writeFileSync(runnerPath, runner, { encoding: 'utf8', mode: 0o700 });
    // Its own transient systemd unit (outside the Node's service, which the installer stops); else its own session.
    return run('systemctl', ['--user', 'reset-failed', `${LINUX_UNIT}.service`]).catch(() => {})
      .then(() => run('systemd-run', ['--user', '--collect', `--unit=${LINUX_UNIT}`, '/bin/sh', runnerPath]))
      .catch(() => ownSession('setsid', ['/bin/sh', runnerPath]));
  }
  const runner = [
    '#!/bin/sh',
    `${shEnv} /bin/sh ${shQuote(scriptPath)} >> ${shQuote(path.join(path.dirname(runnerPath), 'update.log'))} 2>&1`,
    `/bin/launchctl remove ${MAC_JOB} >/dev/null 2>&1`,
    '',
  ].join('\n');
  fs.writeFileSync(runnerPath, runner, { encoding: 'utf8', mode: 0o700 });
  return run('/bin/launchctl', ['remove', MAC_JOB]).catch(() => {})
    .then(() => run('/bin/launchctl', ['submit', '-l', MAC_JOB, '--', '/bin/sh', runnerPath]))
    .catch(() => ownSession('/bin/sh', [runnerPath]));
}

function resolveBundledInstaller({ nodeDir, platform, kind, originBase }) {
  if (!nodeDir || typeof nodeDir !== 'string') return '';
  const name = kind === 'ps1' ? 'install.ps1' : 'install.sh';
  const candidates = platform === 'darwin'
    ? [path.join(nodeDir, '..', 'Resources', 'node-install', name), path.join(nodeDir, 'node-install', name)]
    : [path.join(nodeDir, 'node-install', name)];
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const raw = fs.readFileSync(candidate, 'utf8');
      if (!raw || Buffer.byteLength(raw) > SCRIPT_LIMIT_BYTES || !raw.includes('NLC Node')) continue;
      return raw.split('__NLC_ORIGIN__').join(originBase).split('__NLC_LINK__').join('');
    } catch { /* try next candidate */ }
  }
  return '';
}

function resolveUpdatePublicKey(overrideKey) {
  const raw = typeof overrideKey === 'string'
    ? overrideKey
    : (overrideKey === null ? '' : (globalThis.__NLC_NODE_UPDATE_PUBLIC_KEY__ || process.env.NLC_NODE_UPDATE_PUBLIC_KEY_B64 || ''));
  const clean = String(raw || '').trim();
  if (!clean) return null;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(clean, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

function decodeSignatureB64(raw) {
  const clean = String(raw || '').trim().replace(/\s+/g, '');
  if (!clean || clean.length > SIGNATURE_LIMIT_BYTES) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  const buf = Buffer.from(clean, 'base64');
  return buf.length === 64 ? buf : null;
}

function canonicalPayloadFile(payload) {
  if (payload === 'win-x64.zip') return 'payload-win-x64.zip';
  if (payload === 'mac-arm64.tar.gz') return 'payload-macos-arm64.tar.gz';
  if (payload === 'mac-x64.tar.gz') return 'payload-macos-x64.tar.gz';
  if (payload === 'linux-x64.tar.gz') return 'payload-linux-x64.tar.gz';
  if (payload === 'linux-arm64.tar.gz') return 'payload-linux-arm64.tar.gz';
  return payload ? `payload-${payload}` : '';
}

function verifyEd25519Bytes(publicKey, messageBytes, signatureB64) {
  if (!publicKey) return false;
  const sig = decodeSignatureB64(signatureB64);
  if (!sig) return false;
  try {
    return crypto.verify(null, Buffer.isBuffer(messageBytes) ? messageBytes : Buffer.from(String(messageBytes), 'utf8'), publicKey, sig);
  } catch {
    return false;
  }
}

function verifyUpdateSignature({ publicKey, publicKeyB64, payload, sha256, signature, checksumText = '' }) {
  const key = publicKey || resolveUpdatePublicKey(publicKeyB64);
  if (!key) return false;
  const normSha = String(sha256 || '').trim().toLowerCase();
  if (!HEX64.test(normSha)) return false;
  const candidates = [];
  if (typeof checksumText === 'string' && checksumText) {
    const first = checksumText.trim().split(/\s+/)[0].toLowerCase();
    if (first === normSha) {
      candidates.push(checksumText);
      const trimmed = checksumText.replace(/\r\n/g, '\n').trim() + '\n';
      if (trimmed !== checksumText) candidates.push(trimmed);
    }
  }
  const canonical = canonicalPayloadFile(payload);
  if (canonical) candidates.push(`${normSha}  ${canonical}\n`);
  if (payload) {
    candidates.push(`${normSha}  ${payload}\n`);
    candidates.push(`nlc-node-update-v1\n${payload}\n${normSha}\n`);
  }
  for (const msg of candidates) {
    if (verifyEd25519Bytes(key, msg, signature)) return true;
  }
  return false;
}

function createSelfUpdater({
  stateRoot, origin, platform = process.platform, arch = process.arch, nodeDir = '',
  fetchImpl = globalThis.fetch, launch = launchInstaller, now = () => Date.now(), log = () => {},
  retryMs, downloadRetryMs, installRetryMs, updatePublicKey,
} = {}) {
  if (!stateRoot) throw new TypeError('stateRoot is required');
  if (!origin) throw new TypeError('origin is required');
  const base = String(origin).replace(/\/+$/, '');
  const payload = payloadFor(platform, arch);
  const kind = platform === 'win32' ? 'ps1' : 'sh';
  const effectiveDownloadRetryMs = downloadRetryMs !== undefined ? downloadRetryMs : (retryMs !== undefined ? retryMs : DOWNLOAD_RETRY_MS);
  const effectiveInstallRetryMs = installRetryMs !== undefined ? installRetryMs : (retryMs !== undefined ? retryMs : INSTALL_RETRY_MS);
  const pinnedUpdateKey = resolveUpdatePublicKey(updatePublicKey);
  const logPath = path.join(stateRoot, UPDATE_DIR, UPDATE_LOG);
  let working = false;

  function installedBuild() {
    try { const word = fs.readFileSync(path.join(stateRoot, BUILD_FILE), 'utf8').trim().split(/\s+/)[0].toLowerCase(); return HEX64.test(word) ? word : ''; } catch { return ''; }
  }
  function lastAttempt() {
    try { return JSON.parse(fs.readFileSync(path.join(stateRoot, ATTEMPT_FILE), 'utf8')); } catch { return null; }
  }
  function writeAttempt(record) {
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(stateRoot, ATTEMPT_FILE), `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  }
  function cooldownForAttempt(attempt) {
    if (!attempt || typeof attempt !== 'object') return effectiveInstallRetryMs;
    if (attempt.failureKind === 'download') return effectiveDownloadRetryMs;
    if (attempt.failureKind === 'install') return effectiveInstallRetryMs;
    if (attempt.stage === 'launched') {
      const slice = readLogSlice(logPath, attempt.logOffset);
      if (slice && slice.trim()) {
        if (INSTALL_LOG_RE.test(slice)) return effectiveInstallRetryMs;
        if (DOWNLOAD_LOG_RE.test(slice)) return effectiveDownloadRetryMs;
      }
      return effectiveInstallRetryMs;
    }
    return effectiveInstallRetryMs;
  }

  function normalizeSha256(value) {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim().toLowerCase();
    return HEX64.test(trimmed) ? trimmed : '';
  }

  function payloadKeyAliases(name) {
    const out = [name, `payload-${name}`];
    if (name.startsWith('mac-')) {
      const macos = `macos-${name.slice(4)}`;
      out.push(macos, `payload-${macos}`);
    }
    return out;
  }

  function extractBuildFromMap(map) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
    for (const key of payloadKeyAliases(payload)) {
      if (!Object.prototype.hasOwnProperty.call(map, key)) continue;
      const candidate = map[key];
      if (typeof candidate === 'string') {
        const sha = normalizeSha256(candidate);
        if (sha) return { sha256: sha, signature: '' };
      } else if (candidate && typeof candidate === 'object') {
        const sha = normalizeSha256(candidate.sha256);
        const sig = typeof candidate.signature === 'string' ? candidate.signature.trim() : (typeof candidate.sig === 'string' ? candidate.sig.trim() : '');
        if (sha) return { sha256: sha, signature: sig };
      }
    }
    return null;
  }

  function extractSignatureFromMap(map) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return '';
    for (const key of payloadKeyAliases(payload)) {
      if (!Object.prototype.hasOwnProperty.call(map, key)) continue;
      const candidate = map[key];
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    return '';
  }

  function parseSha256FromText(text) {
    const match = /^([0-9a-f]{64})(?:\s|$)/i.exec(String(text || '').trim());
    return match ? match[1].toLowerCase() : '';
  }

  function buildReleaseCandidates(centralOrigin) {
    const candidates = [];
    const normCentral = normalizeCentralOrigin(centralOrigin);
    const canonical = canonicalPayloadFile(payload);
    if (normCentral && canonical) {
      const centralBase = `${normCentral}/downloads/nlc-node/current`;
      candidates.push({
        kind: 'central',
        downloadBase: centralBase,
        sigUrl: `${centralBase}/${canonical}.sha256.sig`,
        sumUrl: `${centralBase}/${canonical}.sha256`,
      });
    }
    candidates.push({
      kind: 'paired',
      downloadBase: '',
      sigUrl: `${base}/downloads/nlc-node/payload/${payload}.sha256.sig`,
      sumUrl: `${base}/downloads/nlc-node/payload/${payload}.sha256`,
    });
    return candidates;
  }

  async function fetchOptionalText(url) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(30000) });
      if (!res || !res.ok) return { ok: false, status: res ? res.status : 0, text: '' };
      return { ok: true, status: res.status, text: await res.text() };
    } catch (error) {
      return { ok: false, status: 0, text: '', networkError: error };
    }
  }

  // Caller must hold the single-flight `working` lock.
  async function verifySignedRelease(sha256, { signature = '', checksumText = '', checksumSourceKind = '', centralOrigin = '' } = {}) {
    const normSha = normalizeSha256(sha256);
    if (!normSha) return { ok: false, reason: 'invalid_signature', failureKind: 'install' };
    const candidates = buildReleaseCandidates(centralOrigin);
    const sumText = typeof checksumText === 'string' ? checksumText : '';

    if (!pinnedUpdateKey) {
      if (candidates.length > 1) {
        if (checksumSourceKind === 'central' && parseSha256FromText(sumText) === normSha) {
          return { ok: true, downloadBase: candidates[0].downloadBase };
        }
        if (checksumSourceKind === 'paired' && parseSha256FromText(sumText) === normSha) {
          return { ok: true, downloadBase: '' };
        }
        const centralSum = await fetchOptionalText(candidates[0].sumUrl);
        if (centralSum.ok && parseSha256FromText(centralSum.text) === normSha) {
          return { ok: true, downloadBase: candidates[0].downloadBase };
        }
      }
      return { ok: true, downloadBase: '' };
    }

    const inlineSig = typeof signature === 'string' ? signature.trim() : '';
    if (inlineSig) {
      if (!verifyUpdateSignature({ publicKey: pinnedUpdateKey, payload, sha256: normSha, signature: inlineSig, checksumText: sumText })) {
        return { ok: false, reason: 'invalid_signature', failureKind: 'install' };
      }
      if (sumText && parseSha256FromText(sumText) === normSha) {
        const matched = candidates.find((c) => c.kind === checksumSourceKind);
        return { ok: true, downloadBase: matched ? matched.downloadBase : '' };
      }
      for (const candidate of candidates) {
        const sumRes = await fetchOptionalText(candidate.sumUrl);
        if (sumRes.ok && parseSha256FromText(sumRes.text) === normSha) {
          return { ok: true, downloadBase: candidate.downloadBase };
        }
      }
      return { ok: false, reason: 'origin_stale_build', failureKind: 'download' };
    }

    let sawInvalidSignature = false;
    let sawStale = false;
    let sawMissingSignature = false;
    let sawTransientError = false;

    for (const candidate of candidates) {
      const sigRes = await fetchOptionalText(candidate.sigUrl);
      if (!sigRes.ok) {
        if (sigRes.networkError || sigRes.status === 429 || sigRes.status >= 500) {
          sawTransientError = true;
        } else {
          sawMissingSignature = true;
        }
        continue;
      }
      const sigText = sigRes.text.trim();
      let candidateSum = checksumSourceKind === candidate.kind ? sumText : '';
      if (verifyUpdateSignature({ publicKey: pinnedUpdateKey, payload, sha256: normSha, signature: sigText, checksumText: candidateSum })) {
        return { ok: true, downloadBase: candidate.downloadBase };
      }
      if (!candidateSum) {
        const sumRes = await fetchOptionalText(candidate.sumUrl);
        if (sumRes.ok) candidateSum = sumRes.text;
      }
      if (candidateSum) {
        if (verifyUpdateSignature({ publicKey: pinnedUpdateKey, payload, sha256: normSha, signature: sigText, checksumText: candidateSum })) {
          return { ok: true, downloadBase: candidate.downloadBase };
        }
        const fetchedSha = parseSha256FromText(candidateSum);
        if (fetchedSha && fetchedSha !== normSha) {
          sawStale = true;
          continue;
        }
      }
      sawInvalidSignature = true;
    }

    if (sawInvalidSignature) return { ok: false, reason: 'invalid_signature', failureKind: 'install' };
    if (sawStale) return { ok: false, reason: 'origin_stale_build', failureKind: 'download' };
    if (sawTransientError) return { ok: false, reason: 'signature_fetch_failed', failureKind: 'download' };
    if (sawMissingSignature) return { ok: false, reason: 'missing_signature', failureKind: 'install' };
    return { ok: false, reason: 'missing_signature', failureKind: 'install' };
  }

  async function runNoticeLocked(sha256, options = {}) {
    if (installedBuild() === sha256) return { status: 'current' };
    const before = lastAttempt();
    if (before && before.sha256 === sha256 && now() - Number(before.at || 0) < cooldownForAttempt(before)) return { status: 'waiting' };
    let phase = 'download';
    try {
      const sigCheck = await verifySignedRelease(sha256, options);
      if (!sigCheck.ok) {
        const failureKind = sigCheck.failureKind || 'install';
        writeAttempt({ sha256, at: now(), failureKind, error: sigCheck.reason });
        log('refused unsigned or invalid update build ' + sha256.slice(0, 12) + ': ' + sigCheck.reason);
        return { status: failureKind === 'download' ? 'unavailable' : 'untrusted', reason: sigCheck.reason };
      }
      const downloadBase = sigCheck.downloadBase || '';
      let text = resolveBundledInstaller({ nodeDir, platform, kind, originBase: base });
      if (!text) {
        const response = await fetchImpl(`${base}/downloads/nlc-node/install.${kind}`, { signal: AbortSignal.timeout(30000) });
        if (!response || !response.ok) {
          writeAttempt({ sha256, at: now(), failureKind: 'download' });
          return { status: 'unavailable' };
        }
        text = await response.text();
        if (!text || Buffer.byteLength(text) > SCRIPT_LIMIT_BYTES || !text.includes('NLC Node')) {
          writeAttempt({ sha256, at: now(), failureKind: 'download' });
          return { status: 'unavailable' };
        }
        if (pinnedUpdateKey) {
          const scriptSigRes = await fetchImpl(`${base}/downloads/nlc-node/install.${kind}.sig`, { signal: AbortSignal.timeout(30000) });
          const scriptSig = scriptSigRes && scriptSigRes.ok ? (await scriptSigRes.text()).trim() : '';
          if (!scriptSig || !verifyEd25519Bytes(pinnedUpdateKey, text, scriptSig)) {
            writeAttempt({ sha256, at: now(), failureKind: 'install', error: 'invalid_installer_signature' });
            log('refused unsigned remote installer script for build ' + sha256.slice(0, 12));
            return { status: 'untrusted', reason: 'invalid_installer_signature' };
          }
        }
      }
      phase = 'install';
      const dir = path.join(stateRoot, UPDATE_DIR);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const scriptPath = path.join(dir, `install.${kind}`);
      fs.writeFileSync(scriptPath, text, { encoding: 'utf8', mode: 0o700 });
      const logOffset = readLogSize(logPath);
      writeAttempt({ sha256, at: now(), stage: 'launched', logOffset });
      log('updating NLC Node to build ' + sha256.slice(0, 12));
      await launch({
        platform,
        scriptPath,
        runnerPath: path.join(dir, kind === 'ps1' ? 'run-update.ps1' : 'run-update.sh'),
        sha256,
        ...(downloadBase ? { downloadBase } : {}),
      });
      return { status: 'started', sha256 };
    } catch (error) {
      try { writeAttempt({ sha256, at: now(), failureKind: phase === 'download' ? 'download' : 'install' }); } catch { /* best effort */ }
      log('update did not start: ' + (error && error.message || error));
      return { status: 'failed' };
    }
  }

  // The notice is only a pointer: this server's own installer script does the download and the checksum check, and is told
  // which checksum to expect, so a script that would install anything else refuses.
  async function handleNotice(notice, options = {}) {
    if (!payload) return { status: 'unsupported' };
    if (!notice || typeof notice !== 'object' || notice.payload !== payload || !HEX64.test(String(notice.sha256 || ''))) return { status: 'ignored' };
    const sha256 = notice.sha256;
    const signature = typeof notice.signature === 'string' ? notice.signature : (typeof notice.sig === 'string' ? notice.sig : '');
    const centralOrigin = normalizeCentralOrigin(options && options.centralOrigin);
    if (installedBuild() === sha256) return { status: 'current' };
    const before = lastAttempt();
    if (before && before.sha256 === sha256 && now() - Number(before.at || 0) < cooldownForAttempt(before)) return { status: 'waiting' };
    if (working) return { status: 'busy' };
    working = true;
    try {
      return await runNoticeLocked(sha256, { signature, centralOrigin });
    } finally {
      working = false;
    }
  }

  // Event-driven update check triggered by an SSE push (direct notice, multi-platform map, or ping without sha256).
  async function checkNow(eventData, options = {}) {
    if (!payload) return { status: 'ignored' };
    const centralOrigin = normalizeCentralOrigin(options && options.centralOrigin);
    if (eventData && typeof eventData === 'object' && !Array.isArray(eventData)) {
      const inlineSigFromMap = extractSignatureFromMap(eventData.signatures);
      const directSig = typeof eventData.signature === 'string' && eventData.signature.trim()
        ? eventData.signature.trim()
        : (typeof eventData.sig === 'string' && eventData.sig.trim() ? eventData.sig.trim() : inlineSigFromMap);
      if (typeof eventData.payload === 'string' && eventData.payload.trim()) {
        const target = eventData.payload.trim();
        if (!payloadKeyAliases(payload).includes(target)) return { status: 'ignored' };
        const directSha = normalizeSha256(eventData.sha256);
        if (directSha) {
          return handleNotice(
            { payload, sha256: directSha, ...(directSig ? { signature: directSig } : {}) },
            { centralOrigin },
          );
        }
        if (eventData.sha256 !== undefined) return { status: 'ignored' };
      }
      const shaMap = eventData.sha256 && typeof eventData.sha256 === 'object' && !Array.isArray(eventData.sha256)
        ? eventData.sha256
        : null;
      for (const map of [shaMap, eventData.checksums, eventData.payloads, eventData.sha256s, eventData.builds]) {
        const mapped = extractBuildFromMap(map);
        if (mapped && mapped.sha256) {
          const sig = mapped.signature || inlineSigFromMap;
          return handleNotice(
            { payload, sha256: mapped.sha256, ...(sig ? { signature: sig } : {}) },
            { centralOrigin },
          );
        }
      }
    }
    if (working) return { status: 'busy' };
    const beforeCheck = lastAttempt();
    if (beforeCheck && beforeCheck.sha256 === 'check' && now() - Number(beforeCheck.at || 0) < cooldownForAttempt(beforeCheck)) {
      return { status: 'waiting' };
    }
    working = true;
    try {
      const candidates = buildReleaseCandidates(centralOrigin);
      let lastError = 'HTTP 0';
      let lastThrown = null;
      for (const candidate of candidates) {
        let response;
        try {
          response = await fetchImpl(candidate.sumUrl, { signal: AbortSignal.timeout(30000) });
        } catch (err) {
          lastThrown = err;
          lastError = String(err && err.message || err).slice(0, 200);
          continue;
        }
        if (!response || !response.ok) {
          lastThrown = null;
          lastError = `HTTP ${response ? response.status : 0}`;
          continue;
        }
        const body = await response.text();
        const sha = parseSha256FromText(body);
        if (!sha) {
          lastThrown = null;
          lastError = 'invalid checksum response';
          continue;
        }
        return await runNoticeLocked(sha, { checksumText: body, checksumSourceKind: candidate.kind, centralOrigin });
      }
      if (lastThrown) {
        throw lastThrown;
      }
      writeAttempt({ sha256: 'check', at: now(), stage: 'failed', failureKind: 'download', error: lastError });
      return { status: 'unavailable' };
    } catch (error) {
      try {
        writeAttempt({
          sha256: 'check',
          at: now(),
          stage: 'failed',
          failureKind: 'download',
          error: String(error && error.message || error).slice(0, 200),
        });
      } catch { /* best effort */ }
      log('update check did not finish: ' + (error && error.message || error));
      return { status: 'failed' };
    } finally {
      working = false;
    }
  }

  return { handleNotice, checkNow, installedBuild };
}

module.exports = {
  createSelfUpdater, launchInstaller, payloadFor, resolveBundledInstaller,
  resolveUpdatePublicKey, verifyEd25519Bytes, verifyUpdateSignature, canonicalPayloadFile,
  normalizeDownloadBase, psQuote,
  BUILD_FILE, ATTEMPT_FILE, WINDOWS_TASK, MAC_JOB, LINUX_UNIT,
  DOWNLOAD_RETRY_MS, INSTALL_RETRY_MS,
};
