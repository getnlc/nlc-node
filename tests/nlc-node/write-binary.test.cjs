'use strict';
// Tests for write_binary in lib/nlc-node/modules/files.cjs (single-shot + chunked atomic binary writes).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { NodeError } = require('../../lib/nlc-node/errors.cjs');
const { createPathGuard } = require('../../lib/nlc-node/path-guard.cjs');
const filesMod = require('../../lib/nlc-node/modules/files.cjs');
const { createDispatcher, VIDEO_TIMEOUT_MS } = require('../../lib/nlc-node/dispatcher.cjs');
const { describeActivity } = require('../../lib/nlc-node/window.cjs');

function makeHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-write-binary-'));
  const media = path.join(root, 'Videos', 'overseer', 'media');
  fs.mkdirSync(media, { recursive: true });
  const grants = { list: () => [{ label: 'NLC-Shared', path: root }] };
  const pathGuard = createPathGuard({ grants });
  const instance = filesMod.create({ pathGuard });
  return { root, media, instance, tools: instance.tools, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('write_binary single-shot writes exact binary bytes (non-UTF8 / null bytes), verifies sha256, and respects create vs overwrite', async () => {
  const h = makeHarness();
  try {
    // Realistic binary payload with null bytes, 0xFF, ID3 header, etc.
    const payload = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), crypto.randomBytes(64 * 1024)]);
    const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');

    const r1 = await h.tools.write_binary({
      folder: 'NLC-Shared',
      path: 'Videos/overseer/media/narration.mp3',
      data_base64: payload.toString('base64'),
    });
    assert.equal(r1.folder, 'NLC-Shared');
    assert.equal(r1.path, 'Videos/overseer/media/narration.mp3');
    assert.equal(r1.bytes, payload.length);
    assert.equal(r1.sha256, expectedHash);
    assert.equal(r1.mode, 'create');
    assert.equal(r1.complete, true);

    const disk = fs.readFileSync(path.join(h.media, 'narration.mp3'));
    assert.ok(disk.equals(payload), 'exact binary bytes written');
    assert.ok(!fs.readdirSync(h.media).some((n) => n.startsWith('.nlc-tmp-')), 'no leftover temp files');

    // Default create mode refuses overwrite
    await assert.rejects(
      () => h.tools.write_binary({ folder: 'NLC-Shared', path: 'Videos/overseer/media/narration.mp3', data_base64: Buffer.from('abc').toString('base64') }),
      (e) => e instanceof NodeError && e.code === 'EXISTS'
    );

    // mode: overwrite atomically replaces
    const payload2 = crypto.randomBytes(4096);
    const r2 = await h.tools.write_binary({
      folder: 'NLC-Shared',
      path: 'Videos/overseer/media/narration.mp3',
      data_base64: payload2.toString('base64'),
      mode: 'overwrite',
    });
    assert.equal(r2.bytes, payload2.length);
    assert.equal(r2.mode, 'overwrite');
    assert.ok(fs.readFileSync(path.join(h.media, 'narration.mp3')).equals(payload2));
  } finally {
    await h.instance.stop();
    h.cleanup();
  }
});

test('write_binary chunked upload stages privately, commits atomically on final chunk, and cleans up on stop()', async () => {
  const h = makeHarness();
  try {
    const part0 = crypto.randomBytes(16384);
    const part1 = crypto.randomBytes(16384);
    const part2 = crypto.randomBytes(8192);
    const full = Buffer.concat([part0, part1, part2]);
    const expectedHash = crypto.createHash('sha256').update(full).digest('hex');

    const c0 = await h.tools.write_binary({
      folder: 'NLC-Shared', path: 'Videos/overseer/media/full.mp3',
      data_base64: part0.toString('base64'), upload_id: 'up-overseer-01', chunk_index: 0, total_chunks: 3,
    });
    assert.equal(c0.complete, false);
    assert.equal(c0.received_bytes, part0.length);
    assert.equal(fs.existsSync(path.join(h.media, 'full.mp3')), false, 'target not exposed before final chunk');

    // Out-of-order chunk is rejected
    await assert.rejects(
      () => h.tools.write_binary({
        folder: 'NLC-Shared', path: 'Videos/overseer/media/full.mp3',
        data_base64: part2.toString('base64'), upload_id: 'up-overseer-01', chunk_index: 2, total_chunks: 3,
      }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT'
    );

    const c1 = await h.tools.write_binary({
      folder: 'NLC-Shared', path: 'Videos/overseer/media/full.mp3',
      data_base64: part1.toString('base64'), upload_id: 'up-overseer-01', chunk_index: 1, total_chunks: 3,
    });
    assert.equal(c1.complete, false);
    assert.equal(c1.received_bytes, part0.length + part1.length);

    const c2 = await h.tools.write_binary({
      folder: 'NLC-Shared', path: 'Videos/overseer/media/full.mp3',
      data_base64: part2.toString('base64'), upload_id: 'up-overseer-01', chunk_index: 2, total_chunks: 3,
    });
    assert.equal(c2.complete, true);
    assert.equal(c2.bytes, full.length);
    assert.equal(c2.sha256, expectedHash);
    assert.ok(fs.readFileSync(path.join(h.media, 'full.mp3')).equals(full));
    assert.ok(!fs.readdirSync(h.media).some((n) => n.startsWith('.nlc-tmp-')), 'temp staging cleaned');

    // Incomplete upload is cleaned on stop()
    await h.tools.write_binary({
      folder: 'NLC-Shared', path: 'Videos/overseer/media/abandoned.mp3',
      data_base64: part0.toString('base64'), upload_id: 'up-abandon-02', chunk_index: 0, total_chunks: 2,
    });
    assert.ok(fs.readdirSync(h.media).some((n) => n.startsWith('.nlc-tmp-')));
    await h.instance.stop();
    assert.ok(!fs.readdirSync(h.media).some((n) => n.startsWith('.nlc-tmp-')), 'abandoned temp removed on stop');
    assert.equal(fs.existsSync(path.join(h.media, 'abandoned.mp3')), false);
  } finally {
    h.cleanup();
  }
});

test('write_binary rejects invalid base64, traversal, directories, and oversized chunks; dispatcher & window know it', async () => {
  const h = makeHarness();
  try {
    await assert.rejects(
      () => h.tools.write_binary({ folder: 'NLC-Shared', path: 'Videos/overseer/media/bad.bin', data_base64: '!!!not-base64!!!' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT'
    );
    await assert.rejects(
      () => h.tools.write_binary({ folder: 'NLC-Shared', path: '../escape.mp3', data_base64: Buffer.from('hi').toString('base64') }),
      (e) => e instanceof NodeError && e.code === 'OUTSIDE_GRANT'
    );
    await assert.rejects(
      () => h.tools.write_binary({ folder: 'NLC-Shared', path: 'Videos/overseer/media', data_base64: Buffer.from('hi').toString('base64'), mode: 'overwrite' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT'
    );
    const tooBig = 'A'.repeat(Math.ceil(((filesMod.MAX_BINARY_CHUNK + 1024) * 4) / 3 / 4) * 4);
    await assert.rejects(
      () => h.tools.write_binary({ folder: 'NLC-Shared', path: 'Videos/overseer/media/huge.bin', data_base64: tooBig }),
      (e) => e instanceof NodeError && e.code === 'TOO_LARGE'
    );

    const dispatcher = createDispatcher({ host: [h.instance] });
    const tools = Object.fromEntries(dispatcher.describeTools().map((t) => [t.name, t.timeoutMs]));
    assert.equal(tools.write_binary, VIDEO_TIMEOUT_MS);

    const act = describeActivity({ ts: '2026-12-15T16:45:00Z', tool: 'write_binary', folder: 'NLC-Shared', path: 'Videos/overseer/media/narration.mp3', ok: true });
    assert.match(act.text, /Saved a file in NLC-Shared\/Videos\/overseer\/media\/narration\.mp3/);
  } finally {
    await h.instance.stop();
    h.cleanup();
  }
});
