'use strict';
// BUIL-2026-11-29-10 P3: every Node build carries the runtime plugs. The published builds were made with NLC_NODE_WITHOUT_CENTRAL_TRANSPORT=1 and so had no
// plugs folder at all: the installed Node found no plug, no Central connection, and never started its receiver. The plugs travel in the public source, so
// they are staged beside the host (Windows) or in Resources (macOS) whether or not the private Central package is staged.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { planExtras } = require('../../scripts/nlc-node/build-payload.cjs');
const { listPlugs } = require('../../lib/nlc-node/plug-registry.cjs');
const SOURCE = path.join(__dirname, '..', '..', 'packages', 'nlc-central-transport', 'plugs');
const noTools = { ffmpegDir: '', whisperDir: '', raeaDir: '', centralTransportDir: '', centralRuntimePath: '' };
for (const [target, resource] of [['windows-x64', false], ['macos-arm64', true], ['macos-x64', true], ['linux-x64', false], ['linux-arm64', false]]) {
  test('a ' + target + ' build with no private Central package still carries every plug file', () => {
    const extras = planExtras({ target, ...noTools }).filter((entry) => entry.rel.startsWith('central-transport/plugs/'));
    const staged = extras.map((entry) => entry.rel.slice('central-transport/plugs/'.length)).sort();
    // the plugs' one shared worker-selection rule is the lib file itself, staged beside them
    assert.deepEqual(staged, [...fs.readdirSync(SOURCE).filter((name) => name.endsWith('.cjs')), 'agentmail-worker-selection.cjs'].sort());
    for (const entry of extras) { assert.equal(!!entry.resource, resource); assert.ok(fs.existsSync(entry.from)); }
    assert.ok(staged.includes('claude-plug.cjs') && staged.includes('claude-desktop-wake.cjs'));
    assert.ok(staged.includes('codex-plug.cjs') && staged.includes('codex-desktop-wake.cjs') && staged.includes('codex-desktop-session.cjs'));
  });
}
test('the Node finds its plugs in the folder the build stages them in', () => {
  assert.ok(listPlugs({ plugsDirs: [SOURCE] }).map((plug) => plug.name).includes('claude'));
});
