'use strict';
// BUIL-2026-11-29-10, contract "Node runtime-agnostic" (27 Nov): NLC Node core names no runtime; runtime code lives only in plugs.
// Pass: a source scan of Node core finds no runtime name (the plugs under packages/nlc-central-transport/plugs own them).
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const CORE = path.join(__dirname, '..', '..', 'lib', 'nlc-node');
const NAMES = /\b(claude|codex|antigravity|kimi|hermes|openclaw)\b/i;
// Not runtimes: the AI services a person may choose for OpenSky, by the names they know them by. Only these lines.
const AI_SERVICES = [['opensky-voice.cjs', /^  choice\('subscription', /], ['link-page-render.cjs', /OpenSky looks for the AIs already on this computer|\['api\.anthropic\.com', 'Claude'\]/]];
const names = (file, line) => NAMES.test(line) && !AI_SERVICES.some(([name, only]) => path.basename(file) === name && only.test(line));
const files = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(path.join(dir, e.name)) : /\.(cjs|js|mjs|json)$/.test(e.name) ? [path.join(dir, e.name)] : []);
test('NLC Node core names no runtime anywhere in its source', () => {
  const hits = [];
  for (const file of files(CORE)) fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => { if (names(file, line)) hits.push(path.relative(CORE, file) + ':' + (i + 1) + ' ' + line.trim().slice(0, 100)); });
  assert.deepEqual(hits, []);
});
