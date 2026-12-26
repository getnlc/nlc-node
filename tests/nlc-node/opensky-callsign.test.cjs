'use strict';
// Every call sign the wizard and the settings offer must be one OpenSky itself takes.
// fixtures/opensky-callsign.cjs is a copy, byte for byte, of callsign.cjs in OpenSky's speech package 18; take it again when that rule changes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { check } = require('./fixtures/opensky-callsign.cjs');
const { NAMES } = require('../../lib/nlc-node/opensky-voice.cjs');

test('OpenSky accepts each call sign offered, in the settings and in the wizard', () => {
  const page = fs.readFileSync(path.join(__dirname, '../../lib/nlc-node/ui/wizard.js'), 'utf8');
  const wizard = JSON.parse(/var SUGGESTED = (\[[^\]]*\]);/.exec(page)[1].replace(/'/g, '"'));
  assert.deepEqual(wizard, [...NAMES], 'the wizard and the settings offer the same names');
  for (const name of NAMES) assert.deepEqual(check(name), { ok: true }, name);
});
