'use strict';
// BUIL-2026-11-30-18: the Node window is the approved mockup (Felix, 30 Nov 2026 9:17 PM SGT, "Approved. Send it.").
// JC-001 (header: one solid dot, no status word, tooltip, full border), JC-003 (dot colours per state),
// protective: the states the mockup does not show, Activity page, Pause button, undo, Retry.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createWindow } = require('../../lib/nlc-node/window.cjs');

const UI = path.join(__dirname, '..', '..', 'lib', 'nlc-node', 'ui');
const css = fs.readFileSync(path.join(UI, 'window.css'), 'utf8');
const tokens = fs.readFileSync(path.join(UI, 'tokens.css'), 'utf8');

function make({ state = 'connected', paused = false, folders = [], activity = [] } = {}) {
  const list = folders.map((p) => ({ label: path.basename(p), path: p }));
  const grants = { list: () => list.slice(), isPaused: () => paused, setPaused: (v) => { paused = v; } };
  const calls = [];
  const conn = { current: state, getState() { return this.current; }, retry: () => { calls.push('retry'); } };
  const win = createWindow({ grants, actionLog: { tools: { log_recent: async () => activity } }, connectionState: conn, machineName: 'DESKTOP-FFOPAGE' });
  return { win, conn, calls };
}
const count = (html, re) => (html.match(re) || []).length;
const visible = (html) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const statusBlock = (html) => /<div class="status[^"]*"[^>]*>[\s\S]*?<\/div>/.exec(html)[0];

test('JC-001: the header has the computer name and exactly one solid dot to its right, and no status word', async () => {
  const { win } = make({ folders: ['/a/Footage'] });
  const html = await win.renderView();
  const status = statusBlock(html);
  assert.equal(count(html, /class="dot /g), 1, 'one dot');
  assert.ok(status.indexOf('DESKTOP-FFOPAGE') < status.indexOf('class="dot'), 'dot is to the right of the name');
  assert.doesNotMatch(visible(html), /Connected|Reconnecting|Offline|Paused/, 'no status word visible anywhere');
  assert.match(status, /data-tip="DESKTOP-FFOPAGE is connected to your assistant\."/);
  assert.match(html, /<span class="brand">|<div class="brand">/);
});

test('JC-001: no halo and a one pixel border on all four sides', () => {
  assert.doesNotMatch(css, /\.dot[^{]*\{[^}]*box-shadow/, 'the dot has no halo ring');
  assert.match(css, /body \{[^}]*border: 1px solid var\(--line\)/, 'the page edge is a 1 px line on all four sides');
});

test('JC-003: the tooltip words for connected, paused, reconnecting and offline', async () => {
  const want = {
    connected: ['dot connected', 'is connected to your assistant.'],
    paused: ['dot paused', 'Connected, but your assistant cannot use your files until you resume.'],
    reconnecting: ['dot reconnecting', 'Lost the connection. Trying again automatically.'],
    offline: ['dot offline', 'Your assistant cannot reach this computer. Check your internet connection.'],
  };
  for (const [state, [dot, tip]] of Object.entries(want)) {
    const { win } = make({ state: state === 'paused' ? 'connected' : state, paused: state === 'paused' });
    const html = await win.renderView();
    assert.ok(html.includes(`class="${dot}"`) || html.includes(`class="${dot} `), `${state}: ${dot}`);
    assert.ok(html.includes(tip), `${state}: tooltip ${tip}`);
    assert.equal(count(html, /data-role="retry"/g), state === 'offline' ? 1 : 0, `${state}: Retry only when offline`);
  }
});

test('JC-003: dot colours are the mockup colours, dark and light, one per state', () => {
  const dark = tokens.slice(0, tokens.indexOf('@media'));
  const light = tokens.slice(tokens.indexOf('@media'));
  const val = (block, name) => new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(block)[1].toLowerCase();
  assert.deepEqual([val(dark, 'ok'), val(dark, 'warn'), val(dark, 'bad')], ['#34c759', '#f5a524', '#ff5d5d']);
  assert.deepEqual([val(light, 'ok'), val(light, 'warn'), val(light, 'bad')], ['#1f9d46', '#b26a00', '#d13438']);
  assert.match(css, /\.dot \{[^}]*background: var\(--ok\)/);
  assert.match(css, /\.dot\.reconnecting \{[^}]*background: var\(--warn\)[^}]*animation: pulse/);
  assert.match(css, /\.dot\.paused \{[^}]*background: var\(--warn\)/);
  assert.match(css, /\.dot\.offline \{[^}]*background: var\(--bad\)/);
});

test('Shared folders: (i) and + in the header, one row per folder with name, path and a trash button', async () => {
  const { win } = make({ folders: ['/a/Footage', '/a/Music'] });
  const html = await win.renderView();
  assert.equal(count(html, /class="ib info"/g), 1);
  assert.equal(count(html, /data-action="add"/g), 1);
  assert.equal(count(html, /class="row"/g), 2);
  assert.equal(count(html, /data-action="remove"/g), 2);
  assert.match(html, /data-label="Footage" data-path="\/a\/Footage"/);
  assert.match(html, /data-tip="Add a folder"/);
  assert.match(html, /data-tip="Stop sharing this folder"/);
  assert.match(html, /Your assistant can open, change and move files in these folders\. Deleted files go to NLC Trash\./, 'the sentence is the (i) tooltip');
  assert.equal(count(html, /<h2/g), 0, 'no card headings');
});

test('Pause is one button whose label flips', async () => {
  const off = await make().win.renderView();
  assert.match(off, /data-action="pause" aria-pressed="false"[^>]*>[\s\S]*Pause file access/);
  const on = await make({ paused: true }).win.renderView();
  assert.match(on, /btn pause on" data-action="pause" aria-pressed="true"[^>]*>[\s\S]*Resume file access/);
  assert.match(on, /class="dot paused"/);
});

test('Recent activity is its own page behind the Activity button, grouped by day, with a back arrow', async () => {
  const { win } = make({ activity: [{ ts: new Date().toISOString(), tool: 'read_text', folder: 'Footage', path: 'n.txt', ok: true }] });
  const html = await win.renderView();
  assert.equal(count(html, /data-action="open-activity"/g), 1);
  assert.equal(count(html, /class="view activity"/g), 1);
  assert.match(html, /data-action="back"/);
  assert.match(html, /<div class="day">Today<\/div>/);
  assert.match(visible(html), /Read a file in Footage\/n\.txt/);
  const empty = await make().win.renderView();
  assert.match(visible(empty), /Nothing yet\. What your assistant does with your files will show here\./);
});

test('states the mockup does not show keep working in the new look: a notice with the same words, the Allow sentence and the code box', async () => {
  for (const state of ['unpaired', 'asking', 'denied', 'expired', 'disconnected', 'replaced']) {
    const { win } = make({ state });
    const html = await win.renderView();
    assert.equal(count(html, /class="dot /g), 1, `${state}: still one dot`);
    assert.equal(count(html, /class="notice"/g), 1, `${state}: one notice`);
    assert.equal(count(html, /class="card/g), 0, `${state}: no cards`);
  }
  const unpaired = visible(await make({ state: 'unpaired' }).win.renderView());
  assert.match(unpaired, /Not connected yet/);
  assert.match(unpaired, /Press Allow on the Installations page in NLC Central/);
  assert.match(unpaired, /Only if someone gave you one, enter it here/);
  assert.match(visible(await make({ state: 'asking' }).win.renderView()), /Waiting for approval/);
  assert.match(visible(await make({ state: 'denied' }).win.renderView()), /Not allowed/);
  assert.match(visible(await make({ state: 'expired' }).win.renderView()), /No answer/);
  assert.match(visible(await make({ state: 'disconnected' }).win.renderView()), /Disconnected/);
  assert.match(visible(await make({ state: 'replaced' }).win.renderView()), /Another copy of NLC Node took over/);
  assert.equal(count(await make({ state: 'connected' }).win.renderView(), /class="notice"/g), 0, 'nothing grows while all is well');
});

test('Retry asks the connection to try again now, and says so plainly when it cannot', async () => {
  const { win, calls } = make({ state: 'offline' });
  const out = await win.windowApi('POST', '/v1/window/retry', {});
  assert.deepEqual(out, { json: { ok: true, message: 'Trying again.' } });
  assert.deepEqual(calls, ['retry']);
  const bare = createWindow({ grants: { list: () => [], isPaused: () => false }, actionLog: { tools: {} }, connectionState: { getState: () => 'offline' } });
  assert.equal((await bare.windowApi('POST', '/v1/window/retry', {})).json.ok, true, 'a connection without retry is not an error');
});

test('the page carries the Escape key and click-away hooks the Windows flyout listens for', () => {
  const app = fs.readFileSync(path.join(UI, 'app.js'), 'utf8');
  assert.match(app, /Escape/);
  assert.match(app, /chrome\.webview\.postMessage/);
});
