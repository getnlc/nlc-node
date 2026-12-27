'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { resolveStateRoot } = require('./local-state.cjs');
const { executeLegacy } = require('./transport-runner.cjs');
const { IDENTITY_KEY, assertPlugName } = require('./host-identity.cjs');
const MODE_FILE = 'central-bridge.json';
const MODES = Object.freeze(['node', 'legacy']);

function bridgeMode(stateRoot = resolveStateRoot()) {
  try { const mode = JSON.parse(fs.readFileSync(path.join(stateRoot, MODE_FILE), 'utf8')).mode; return MODES.includes(mode) ? mode : 'legacy'; } catch { return 'legacy'; }
}
function setBridgeMode(mode, stateRoot = resolveStateRoot()) {
  const normalized = String(mode || '').trim().toLowerCase();
  if (!MODES.includes(normalized)) return { ok: false, message: 'Choose node or legacy.' };
  fs.mkdirSync(stateRoot, { recursive: true });
  const destination = path.join(stateRoot, MODE_FILE), temporary = destination + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({ version: 1, mode: normalized }) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, destination);
  return { ok: true, mode: normalized };
}
async function deliverEvent(event, {
  stateRoot = resolveStateRoot(), legacy = executeLegacy, fetchImpl = globalThis.fetch, timeoutMs = 3000,
} = {}) {
  assertPlugName(event?.runtime);
  if (bridgeMode(stateRoot) === 'node') {
    try {
      const token = fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim(); // before the port (local-state.cjs, renewPrivateToken)
      const endpoint = JSON.parse(fs.readFileSync(path.join(stateRoot, 'endpoint.json'), 'utf8'));
      if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) throw Error('endpoint_invalid');
      const response = await fetchImpl(`http://127.0.0.1:${endpoint.port}/v1/lifecycle`, {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(event), signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw Error('node_unavailable');
      const result = await response.json();
      if (result.exitCode !== 0 || typeof result.stdout !== 'string') throw Error('node_output_invalid');
      const packet = JSON.parse(result.stdout);
      if (!packet || typeof packet !== 'object' || Array.isArray(packet)) throw Error('node_output_invalid');
      return { ...result, route: 'node' };
    } catch { /* The existing bridge remains the recovery path, with the same host identity and event. */ }
  }
  return { ...await legacy(event), route: 'legacy' };
}
async function runAdapterMode(argumentsList = process.argv.slice(2), { stateRoot = resolveStateRoot(), env = process.env, plugsDirs } = {}) {
  // NN-2026-11-21-01: a computer with no plain Node program runs the verified Central installer inside this host itself.
  const runInstallerAt = argumentsList.indexOf('--run-central-installer');
  if (runInstallerAt >= 0) {
    try {
      const file = path.resolve(argumentsList[runInstallerAt + 1] || '');
      const Module = require('node:module');
      const installer = new Module(file, null);
      installer.filename = file;
      installer.paths = Module._nodeModulePaths(path.dirname(file));
      installer._compile(fs.readFileSync(file, 'utf8').replace(/^#!.*/, ''), file);
      const report = await installer.exports.main(argumentsList.slice(runInstallerAt + 2));
      if (report && report.migration === 'incomplete') process.exitCode = 1;
    } catch (error) { process.stderr.write('NLC Central installer failed: ' + String(error && error.message || error) + String.fromCharCode(10)); process.exitCode = 1; }
    return true;
  }
  // REPA-2026-12-17-77: a computer with no plain Node program wakes a desktop agent by running the wake script inside this host (stdin carries the wake packet).
  const wakeAt = argumentsList.indexOf('--run-wake-script');
  if (wakeAt >= 0) {
    try {
      const file = path.resolve(argumentsList[wakeAt + 1] || '');
      if (!/^[a-z][a-z0-9-]{0,39}-desktop-wake\.cjs$/.test(path.basename(file))) throw Error('Only a desktop wake script runs this way.');
      const Module = require('node:module');
      const script = new Module(file, null);
      script.filename = file;
      script.paths = Module._nodeModulePaths(path.dirname(file));
      script._compile(fs.readFileSync(file, 'utf8').replace(/^#!.*/, ''), file);
      await script.exports.main();
    } catch (error) { process.stderr.write('NLC wake failed: ' + String(error && error.message || error) + String.fromCharCode(10)); process.exitCode = 1; }
    return true;
  }
  if (argumentsList.includes('--attach-central')) {
    let result;
    try {
      const token = fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim();
      const endpoint = JSON.parse(fs.readFileSync(path.join(stateRoot, 'endpoint.json'), 'utf8'));
      if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) throw Error('Node is not ready.');
      const response = await fetch(`http://127.0.0.1:${endpoint.port}/v1/health`, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw Error('Node health is unavailable.');
      const health = await response.json();
      const central = health.modules?.find(module => module.id === 'central');
      const attachable = require('./central-host.cjs').attachablePlugs({ plugsDirs });
      if (!central?.health?.ok || !attachable.length || !attachable.every(plug => central.health.transport?.[plug.name]?.available)) throw Error('The Central module transport is not ready.');
      result = require('./central-host.cjs').configureCentralClients({ stateRoot, plugsDirs });
      if (result.ok) result.mode = setBridgeMode('node', stateRoot).mode;
    } catch (error) { result = { ok: false, message: error.message + ' The existing bridge remains selected.' }; }
    process.stdout.write(JSON.stringify(result) + '\n');
    if (!result.ok) process.exitCode = 1;
    return true;
  }
  const switchAt = argumentsList.indexOf('--central-bridge');
  if (switchAt >= 0) {
    const result = setBridgeMode(argumentsList[switchAt + 1], stateRoot);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (!result.ok) process.exitCode = 1;
    return true;
  }
  if (!argumentsList.includes('--central-event')) return false;
  const runtimeAt = argumentsList.indexOf('--runtime'), runtime = argumentsList[runtimeAt + 1];
  assertPlugName(runtime);
  // The plug may name its own host root, credential file and settings file on the command line.
  const locations = {};
  for (const [flag, key] of [['--host-root', 'hostRoot'], ['--credential-file', 'credentialFile'], ['--settings-file', 'settingsFile']]) {
    const at = argumentsList.indexOf(flag);
    if (at >= 0 && argumentsList[at + 1]) locations[key] = argumentsList[at + 1];
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) { bytes += chunk.length; if (bytes > 1024 * 1024) throw Error('Host event is too large.'); chunks.push(chunk); }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
  const host = {};
  for (const key of Object.keys(env)) if (IDENTITY_KEY.test(key) && env[key]) host[key] = env[key];
  const result = await deliverEvent({ runtime, input, host, ...locations }, { stateRoot });
  process.stdout.write(result.stdout);
  process.exitCode = result.exitCode || 0;
  return true;
}
module.exports = { bridgeMode, setBridgeMode, deliverEvent, runAdapterMode, MODES };
