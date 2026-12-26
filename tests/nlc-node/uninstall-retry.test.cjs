'use strict';

// Uninstalling NLC Node leaves nothing behind, even when a file in its folder is in use for a moment.
// The setup script cannot run here, so this test walks the lines of its Uninstall section the way NSIS does, against a folder
// that stays in use for a chosen time. It knows only the instructions that decide where the section goes next.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FOLDER = '$LOCALAPPDATA\\NLC Node';
const lines = fs.readFileSync(path.join(__dirname, '..', '..', 'installer', 'nlc-node', 'windows', 'nlc-node.nsi'), 'utf8').split(/\r?\n/).map((line) => line.trim());
const section = lines.slice(lines.indexOf('Section "Uninstall"') + 1, lines.indexOf('SectionEnd', lines.indexOf('Section "Uninstall"')));

function uninstall({ busyMs = 0, silent = false } = {}) {
  const vars = { $0: '0', $1: '' };
  let at = 0;
  let slept = 0;
  let there = true;
  const messages = [];
  const value = (word) => (word in vars ? vars[word] : word.replace(/^"|"$/g, ''));
  const jump = (label) => {
    if (!label || label === '0') return;
    const to = section.indexOf(`${label}:`);
    assert.notEqual(to, -1, `no label ${label}`);
    at = to;
  };
  for (let steps = 0; at < section.length; steps += 1) {
    assert.ok(steps < 10000, 'the uninstall never ends');
    const line = section[at];
    at += 1;
    const [word, ...rest] = line.match(/"[^"]*"|'[^']*'|\S+/g) || [''];
    if (word === 'RMDir' && rest[0] === '/r' && value(rest[1]) === FOLDER) there = slept < busyMs;
    else if (word === 'IfFileExists') jump(value(rest[0]) === `${FOLDER}\\*.*` ? rest[there ? 1 : 2] : rest[1]);
    else if (word === 'StrCpy') vars[rest[0]] = value(rest[1]);
    else if (word === 'StrCmp') jump(rest[value(rest[0]) === value(rest[1]) ? 2 : 3]);
    else if (word === 'IntOp') vars[rest[0]] = String(Number(value(rest[1])) + Number(value(rest[3])));
    else if (word === 'IntCmp') { const by = Number(value(rest[0])) - Number(value(rest[1])); jump(rest[by === 0 ? 2 : by < 0 ? 3 : 4]); }
    else if (word === 'Sleep') slept += Number(rest[0]);
    else if (word === 'Goto') jump(rest[0]);
    else if (word === 'MessageBox' && !(silent && rest.includes('/SD'))) messages.push(value(rest[1]));
  }
  return { there, slept, messages };
}

test('a folder nothing holds is removed at once, with no wait and no message', () => {
  assert.deepEqual(uninstall(), { there: false, slept: 0, messages: [] });
});

test('a file in use for a few seconds does not leave the folder behind, and the wait ends when it is gone', () => {
  const done = uninstall({ busyMs: 3000 });
  assert.equal(done.there, false);
  assert.ok(done.slept >= 3000 && done.slept <= 3500, `waited ${done.slept} ms`);
  assert.deepEqual(done.messages, []);
});

test('a folder that stays in use ends the tries within ten seconds and is named in one sentence', () => {
  const done = uninstall({ busyMs: Infinity });
  assert.equal(done.there, true);
  assert.ok(done.slept <= 10000, `waited ${done.slept} ms`);
  assert.equal(done.messages.length, 1);
  assert.ok(done.messages[0].endsWith(FOLDER), done.messages[0]);
  assert.doesNotMatch(done.messages[0], /\.\s/);
});

test('a silent uninstall shows no message', () => {
  assert.deepEqual(uninstall({ busyMs: Infinity, silent: true }).messages, []);
});

test('the uninstall removes whole folders only where it did before', () => {
  assert.deepEqual(section.filter((line) => line.startsWith('RMDir /r ')), [`RMDir /r "${FOLDER}"`, 'RMDir /r "$INSTDIR\\ffmpeg"', 'RMDir /r "$INSTDIR\\whisper"']);
});
