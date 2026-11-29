'use strict';
// BUIL-2026-11-29-10 P3b-3: Node knows no runtime by name. A host event carries identity under variables of a general shape,
// and a plug may send any of them; these are the only ones Node accepts from a plug and scrubs from its own environment.
const path = require('node:path');
const { PLUG_NAME } = require('./ports.cjs');

const IDENTITY_KEY = /^(NLC_(RUNTIME|AGENT|SESSION|TEST)[A-Z0-9_]*|RUNTIME_ID|[A-Z][A-Z0-9_]*_(AGENT|SESSION|THREAD)_ID)$/;

function badRequest(message) { return Object.assign(new Error(message), { status: 400 }); }

function underHome(file, homeDir) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) return false;
  const relative = path.relative(path.resolve(homeDir), path.resolve(file));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

// The three locations a plug may name for itself; each must be an absolute path under the user's home.
function plugLocations(source, homeDir) {
  const out = {};
  for (const key of ['hostRoot', 'credentialFile', 'settingsFile']) {
    if (source?.[key] === undefined || source[key] === null) continue;
    if (!underHome(source[key], homeDir)) throw badRequest(key + ' must be an absolute path under the home folder.');
    out[key] = path.resolve(source[key]);
  }
  return out;
}

function assertPlugName(name) {
  if (!PLUG_NAME.test(String(name || ''))) throw badRequest('Name the plug: lowercase letters, digits and dashes.');
  return String(name);
}

module.exports = { IDENTITY_KEY, plugLocations, assertPlugName, underHome };
