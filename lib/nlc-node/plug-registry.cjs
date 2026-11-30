'use strict';
// BUIL-2026-11-29-10 P3b-3: the plugs a Node can attach are whatever <name>-plug.cjs files sit in its plugs folder.
// Node holds no list of runtimes; adding a runtime means adding one plug file beside the others.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { PLUG_NAME } = require('./ports.cjs');

function defaultPlugsDirs({ nodeDir = path.dirname(process.execPath) } = {}) {
  return [
    path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs'),
    path.join(nodeDir, 'central-transport', 'plugs'),
    path.join(nodeDir, '..', 'Resources', 'central-transport', 'plugs'),
  ];
}

function listPlugs({ plugsDirs = defaultPlugsDirs() } = {}) {
  const found = new Map();
  for (const dir of plugsDirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const file of names.sort()) {
      const match = /^([a-z][a-z0-9-]*)-plug\.cjs$/.exec(file);
      if (match && PLUG_NAME.test(match[1]) && !found.has(match[1])) found.set(match[1], { name: match[1], file: path.join(dir, file) });
    }
  }
  return [...found.values()];
}

// The Node host is a bundle whose own require loads built-ins only; a plug file on disk is loaded through createRequire so it works there and in plain Node.
function loadPlug(file) { return createRequire(file)(file); }

module.exports = { listPlugs, defaultPlugsDirs, loadPlug };
