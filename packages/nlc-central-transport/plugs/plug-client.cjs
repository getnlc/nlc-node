'use strict';

// Shared loopback client used by external runtime plugs outside NLC Node to talk to Node's six fixed ports:
// five hook ports via /v1/lifecycle and the doorbell port via /v1/doorbell/*.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function defaultNodeStateRoot(platform = process.platform, env = process.env, homeDir = os.homedir()) {
  if (env.NLC_NODE_STATE_DIR) return env.NLC_NODE_STATE_DIR;
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'), 'NLC Node');
  if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'NLC Node');
  return path.join(env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share'), 'nlc-node');
}

function readEndpointAndToken(stateRoot = defaultNodeStateRoot()) {
  // The key before the port: the Node makes a new key at every start, after removing its old port.
  const token = fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim();
  const endpoint = JSON.parse(fs.readFileSync(path.join(stateRoot, 'endpoint.json'), 'utf8'));
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 || !token) {
    throw new Error('NLC Node endpoint or token is invalid.');
  }
  return { host: endpoint.host || '127.0.0.1', port: endpoint.port, token };
}

async function requestNode(urlPath, { method = 'GET', body = null, stateRoot = defaultNodeStateRoot(), fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const { host, port, token } = readEndpointAndToken(stateRoot);
  const response = await fetchImpl(`http://${host}:${port}${urlPath}`, {
    method,
    headers: {
      authorization: 'Bearer ' + token,
      ...(body !== null ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  return { status: response.status, ok: response.ok, json: text ? JSON.parse(text) : null };
}

function deliverPort({ stateRoot, port, plug, input, host = {}, credentialFile, settingsFile, hostRoot, fetchImpl, timeoutMs }) {
  return requestNode('/v1/lifecycle', {
    method: 'POST',
    stateRoot,
    fetchImpl,
    timeoutMs,
    body: {
      port,
      plug,
      runtime: plug,
      input,
      host,
      ...(credentialFile ? { credentialFile } : {}),
      ...(settingsFile ? { settingsFile } : {}),
      ...(hostRoot ? { hostRoot } : {}),
    },
  });
}

function registerDoorbell({ stateRoot, agentId, fetchImpl }) {
  return requestNode('/v1/doorbell/register', {
    method: 'POST',
    stateRoot,
    fetchImpl,
    body: { agentId },
  });
}

function ringDoorbell({ stateRoot, agentId, message, metadata, fetchImpl, timeoutMs = 35000 }) {
  return requestNode('/v1/doorbell/ring', {
    method: 'POST',
    stateRoot,
    fetchImpl,
    timeoutMs,
    body: { agentId, message, metadata },
  });
}

module.exports = {
  defaultNodeStateRoot,
  readEndpointAndToken,
  requestNode,
  deliverPort,
  registerDoorbell,
  ringDoorbell,
};
