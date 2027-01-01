'use strict';
// One link, everything connected (NN-2026-11-21-01). Once this computer is linked to the customer's NLC, the Node asks that NLC
// to connect the computer to NLC Central under the NLC's own account, and then runs the verified Central installer for every
// desktop agent found here. It runs once per Node build, so a self-update repeats it by itself
// and the customer never does a step. It never touches the sign-in of the agents, only their Central entry and hooks.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { listPlugs, loadPlug } = require('./plug-registry.cjs');

const STATE_FILE = 'central-connect.json';
const WORK_DIR = 'central-connect';
const RETRY_MS = 10 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 4 * 60 * 1000;
const INSTALLER_LIMIT_BYTES = 2 * 1024 * 1024;
const HEX64 = /^[a-f0-9]{64}$/;
const INSTALLER_NAME = /^nlc-central-bootstrap-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.cjs$/;

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function writeJson(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode });
  fs.renameSync(temporary, file);
}

// The Node names no runtime. Each plug in the plugs folder that can be a desktop agent exports `desktop`
// ({ places(where), configRoot(where), installerArgs(where) }); the plugs found there are the agents this computer can have.
function desktopPlugs({ plugsDirs } = {}) {
  const out = [];
  const seen = new Set();
  for (const plug of listPlugs({ plugsDirs })) {
    let mod; try { mod = loadPlug(plug.file); } catch { continue; }
    if (mod && mod.desktop && typeof mod.desktop.places === 'function' && !seen.has(plug.name)) {
      seen.add(plug.name);
      out.push({ name: plug.name, desktop: mod.desktop });
    }
    if (mod && mod.desktop && Array.isArray(mod.desktop.companions)) {
      for (const companion of mod.desktop.companions) {
        if (!companion || typeof companion.name !== 'string' || !companion.name || typeof companion.places !== 'function') continue;
        if (seen.has(companion.name)) continue;
        seen.add(companion.name);
        out.push({ name: companion.name, desktop: companion });
      }
    }
  }
  return out;
}

// Which desktop agents live on this computer. Looks for their private folder or their application.
function findDesktopAgents({ homeDir = os.homedir(), platform = process.platform, env = process.env, exists = fs.existsSync, plugs = desktopPlugs() } = {}) {
  return Object.fromEntries(plugs.map(plug => [plug.name, plug.desktop.places({ homeDir, platform, env }).some(place => { try { return exists(place); } catch { return false; } })]));
}

// What runs the Central installer (a Node script): the plain Node program this Node ships beside itself, else this Node host itself,
// which can run it with --run-central-installer (so a computer with no Node of its own needs nothing else).
function findInstallerRunner({ nodeDir = path.dirname(process.execPath), platform = process.platform, exists = fs.existsSync, hostPath = process.execPath } = {}) {
  const shipped = path.join(nodeDir, 'central-runtime', platform === 'win32' ? 'node.exe' : 'node');
  if (exists(shipped)) return { file: shipped, prefix: [] };
  return hostPath ? { file: hostPath, prefix: ['--run-central-installer'] } : null;
}

// A computer that already holds a Central connection for this agent (to another installation, or one that cannot be told apart) keeps
// it: the Central installer refuses to replace it, and that refusal is protection, not a failure. This is the
// installer's own rule (prepareInstallationCredential), read before running it, so the answer is the same and nothing is retried.
const KEPT = 'kept_existing';
function existingCredentialFile(runtime, { homeDir, platform = process.platform, env, plugs = desktopPlugs() }) {
  const plug = plugs.find(candidate => candidate.name === runtime);
  const root = plug ? plug.desktop.configRoot({ homeDir, platform, env }) : path.join(homeDir, '.' + runtime);
  return path.join(root, 'nlc-central-v2', 'credentials', 'nlc-central-installation.json');
}
function wouldKeepExisting(runtime, reply, where) {
  const prior = readJson(existingCredentialFile(runtime, where));
  if (!prior || typeof prior !== 'object' || !reply) return false;
  const samePrincipal = prior.localPrincipalDigest === reply.localPrincipalDigest && prior.runtimeExchangeUrl === reply.runtimeExchangeUrl;
  const sameToken = prior.runtimeInstallationToken === reply.installationToken;
  const sameSource = Boolean(reply.sourceId) && prior.sourceId === reply.sourceId;
  return !samePrincipal || (!sameToken && !sameSource);
}
function hasForeignCredential(runtime, nodeDigest, where) {
  const prior = readJson(existingCredentialFile(runtime, where));
  if (!prior || typeof prior !== 'object') return false;
  if (typeof prior.localPrincipalDigest !== 'string' || !HEX64.test(prior.localPrincipalDigest)) return false;
  return prior.localPrincipalDigest !== nodeDigest;
}
function hasOwnCredential(runtime, nodeDigest, where) {
  const prior = readJson(existingCredentialFile(runtime, where));
  if (!prior || typeof prior !== 'object') return false;
  const tok = prior.runtimeInstallationToken || prior.installationToken;
  return typeof tok === 'string' && tok.length > 0 && prior.localPrincipalDigest === nodeDigest && typeof prior.runtimeExchangeUrl === 'string' && prior.runtimeExchangeUrl.length > 0;
}
const connectedOk = (value) => value === 'ok' || value === KEPT;

function checkInstaller(entry) {
  const filename = String(entry && entry.filename || '');
  let url;
  try { url = new URL(String(entry && entry.url || '')); } catch { return null; }
  if (!INSTALLER_NAME.test(filename) || !HEX64.test(String(entry.sha256 || '').toLowerCase())) return null;
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/runtime/installers/' + filename)) return null;
  return { filename, url: url.href, sha256: String(entry.sha256).toLowerCase() };
}

function runFile(file, args, { env, timeout }) {
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => resolve({
      ok: !error, stdout: String(stdout || ''), stderr: String(stderr || ''),
      killed: Boolean(error && error.killed), error: error ? String(error.message || error.code || error) : '',
    }));
  });
}

// The installer's own words for why it failed, kept short and with anything secret-looking removed, so central-connect.json names
// the cause and not only "installer_failed" (the real error was thrown away).
const DETAIL_LIMIT = 500;
function failureDetail(out, timeoutMs) {
  const lines = (text) => String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let detail = lines(out && out.stderr).join(' | ') || lines(out && out.stdout).join(' | ');
  if (!detail && out && out.killed) detail = `the installer did not finish within ${Math.round(timeoutMs / 1000)} seconds and was stopped`;
  if (!detail && out && out.error) detail = lines(out.error).filter(line => !/^Command failed:/.test(line)).join(' | ');
  detail = detail
    .replace(/(Bearer\s+)\S+/gi, '$1[removed]')
    .replace(/((?:token|secret|password|authorization|key)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[removed]')
    .replace(/[A-Za-z0-9_\-+/=]{40,}/g, '[removed]');
  return detail.length > DETAIL_LIMIT ? detail.slice(0, DETAIL_LIMIT) + '...' : detail;
}

function createCentralConnect({
  stateRoot, homeDir = os.homedir(), nodeDir = path.dirname(process.execPath), platform = process.platform, env = process.env,
  identity, fetchImpl = globalThis.fetch, build = () => '', version = '0.0.0', now = () => Date.now(), log = () => {},
  exists = fs.existsSync, list = fs.readdirSync, stat = fs.statSync, run = runFile, retryMs = RETRY_MS, hostPath = process.execPath, plugs = desktopPlugs(),
  onCredentialsUpdated = null,
} = {}) {
  if (!stateRoot) throw new TypeError('stateRoot is required');
  if (!identity || typeof identity.digest !== 'function') throw new TypeError('identity is required');
  const stateFile = path.join(stateRoot, STATE_FILE);
  const workDir = path.join(stateRoot, WORK_DIR);
  let working = false;

  async function download(entry) {
    const response = await fetchImpl(entry.url, { redirect: 'error', signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error('installer_unavailable');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > INSTALLER_LIMIT_BYTES) throw new Error('installer_unavailable');
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error('installer_checksum_mismatch');
    const file = path.join(workDir, entry.filename);
    fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    return file;
  }

  async function installFor(runtime, reply, runner) {
    const plug = plugs.find(candidate => candidate.name === runtime);
    const hasPlugMcp = Boolean(plug && typeof plug.desktop.ensureCentralMcp === 'function');
    if (!reply || typeof reply !== 'object') {
      return { ok: false, why: 'no_runtime_setup' };
    }
    const runPlugMcp = ({ gapFillOnly = false } = {}) => plug.desktop.ensureCentralMcp({
      setup: reply,
      homeDir,
      platform,
      env,
      stateRoot,
      nodeDir,
      runner,
      gapFillOnly,
    });
    const entry = checkInstaller(reply && reply.transport && reply.transport.installer);
    if (!entry) {
      if (hasPlugMcp) {
        const direct = runPlugMcp();
        if (direct && direct.keptForeign) return { ok: true, kept: true };
        if (direct && direct.ok) return { ok: true };
        return { ok: false, why: (direct && direct.reason) || 'mcp_install_failed' };
      }
      return { ok: false, why: 'no_verified_installer' };
    }
    let installer;
    try { installer = await download(entry); } catch (error) {
      if (hasPlugMcp) {
        const direct = runPlugMcp();
        if (direct && direct.keptForeign) return { ok: true, kept: true };
        if (direct && direct.ok) return { ok: true };
      }
      return { ok: false, why: String(error.message || 'installer_unavailable') };
    }
    const connectionFile = path.join(workDir, `connection-${runtime}-${crypto.randomBytes(6).toString('hex')}.json`);
    fs.writeFileSync(connectionFile, JSON.stringify(reply), { mode: 0o600 });
    try {
      const args = [...runner.prefix, installer, '--connection', connectionFile, '--home', homeDir];
      if (plug && typeof plug.desktop.installerArgs === 'function') args.push(...plug.desktop.installerArgs({ homeDir, platform, env, exists, list, stat }));
      const out = await run(runner.file, args, { env: { ...env }, timeout: INSTALL_TIMEOUT_MS });
      if (out.ok) {
        if (hasPlugMcp) {
          const mcpRes = runPlugMcp({ gapFillOnly: true });
          if (mcpRes && mcpRes.keptForeign) return { ok: true, kept: true };
        }
        return { ok: true };
      }
      if (hasPlugMcp) {
        const fallback = runPlugMcp();
        if (fallback && fallback.keptForeign) return { ok: true, kept: true };
        if (fallback && fallback.ok) return { ok: true };
      }
      return { ok: false, why: 'installer_failed', detail: failureDetail(out, INSTALL_TIMEOUT_MS) || 'the installer exited with an error and said nothing' };
    } finally { try { fs.unlinkSync(connectionFile); } catch { /* already gone */ } }
  }

  // `session` is { origin, token } of the signed-in link to the customer's NLC. Safe to call on every connect.
  async function ensure({ origin, token } = {}) {
    if (working) return { status: 'busy' };
    if (!origin || !token) return { status: 'not_linked' };
    const agents = findDesktopAgents({ homeDir, platform, env, exists, plugs });
    const wanted = plugs.map(plug => plug.name).filter(runtime => agents[runtime]);
    if (!wanted.length) return { status: 'no_desktop_agent' };
    const buildId = String(build() || version);
    const saved = readJson(stateFile) || {};
    const nodeDigest = identity.digest();
    const where = { homeDir, platform, env, plugs };
    const sameBuild = saved.build === buildId && saved.origin === origin;
    if (sameBuild && wanted.every(runtime => saved.runtimes && connectedOk(saved.runtimes[runtime]))) return { status: 'current' };
    // Do not call /api/node/central/enroll (which rotates tokens) when every wanted runtime already
    // holds either a foreign installation credential (wouldKeepExisting) or a valid credential for this origin & nodeDigest.
    if (wanted.every(runtime => hasForeignCredential(runtime, nodeDigest, where))) {
      const keptRecord = { build: buildId, origin, nodeDigest, runtimes: Object.fromEntries(wanted.map(r => [r, KEPT])), at: now() };
      writeJson(stateFile, keptRecord);
      return { status: 'connected', runtimes: keptRecord.runtimes };
    }
    if (saved.origin === origin && saved.nodeDigest === nodeDigest && wanted.every(runtime => {
      if (hasForeignCredential(runtime, nodeDigest, where)) return true;
      return saved.runtimes && saved.runtimes[runtime] === 'ok' && hasOwnCredential(runtime, nodeDigest, where);
    })) {
      const preserved = { ...saved, build: buildId, at: now() };
      writeJson(stateFile, preserved);
      return { status: 'current', runtimes: preserved.runtimes };
    }
    if (sameBuild && saved.failedAt && now() - saved.failedAt < retryMs) return { status: 'waiting' };
    working = true;
    try {
      const runner = findInstallerRunner({ nodeDir, platform, exists, hostPath });
      const record = { build: buildId, origin, nodeDigest, runtimes: {}, at: now() };
      const errors = {};
      const fail = (status) => { writeJson(stateFile, { ...record, failedAt: now(), status }); return { status }; };
      if (!runner) return fail('no_runtime');
      let response;
      try {
        response = await fetchImpl(`${origin.replace(/\/+$/, '')}/api/node/central/enroll`, {
          method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ nodeDigest: record.nodeDigest }), signal: AbortSignal.timeout(30000),
        });
      } catch { return fail('unreachable'); }
      let body = null;
      try { body = await response.json(); } catch { /* handled below */ }
      if (!response.ok || !body || !body.setup) return fail(response.status === 401 ? 'not_paired' : 'refused');
      for (const runtime of wanted) {
        const result = wouldKeepExisting(runtime, body.setup[runtime], { homeDir, platform, env, plugs }) ? { ok: true, kept: true } : await installFor(runtime, body.setup[runtime], runner);
        record.runtimes[runtime] = result.kept ? KEPT : result.ok ? 'ok' : result.why;
        if (result.kept) log(`central connect ${runtime}: this computer already holds a Central connection for it; kept as it is`);
        if (!result.ok && result.detail) errors[runtime] = result.detail;
        if (!result.kept) log(`central connect ${runtime}: ${result.ok ? 'ok' : result.why + (result.detail ? ' (' + result.detail + ')' : '')}`);
      }
      const allOk = wanted.every(runtime => connectedOk(record.runtimes[runtime]));
      const anyInstalled = wanted.some(runtime => record.runtimes[runtime] === 'ok');
      writeJson(stateFile, allOk ? record : { ...record, ...(Object.keys(errors).length ? { errors } : {}), failedAt: now(), status: 'install_failed' });
      if (anyInstalled && typeof onCredentialsUpdated === 'function') {
        try { onCredentialsUpdated(); } catch { /* reload notification is best effort */ }
      }
      return { status: allOk ? 'connected' : 'install_failed', runtimes: record.runtimes };
    } catch (error) {
      log('central connect failed: ' + (error && error.message || error));
      return { status: 'failed' };
    } finally { working = false; }
  }

  return Object.freeze({ ensure });
}

module.exports = { createCentralConnect, findDesktopAgents, desktopPlugs, findInstallerRunner, checkInstaller, failureDetail, wouldKeepExisting, STATE_FILE };
