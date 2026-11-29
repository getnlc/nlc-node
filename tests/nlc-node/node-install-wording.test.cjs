'use strict';
// HF-2026-11-10-05: the installers' last lines never send a person to a code they do not have.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
for (const file of ['install.sh', 'install.ps1']) {
  test(`${file} final lines say the window asked their NLC and to press Allow on the Installations page`, () => {
    const text = fs.readFileSync(path.join(root, 'ui/lib/node-install', file), 'utf8');
    assert.match(text, /Press Allow on the Installations page in NLC Central, next to this computer/);
    assert.doesNotMatch(text, /your assistant gave you/);
    assert.doesNotMatch(text, /Type the code/);
  });
}
