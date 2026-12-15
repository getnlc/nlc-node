'use strict';
// Tests for view_image and video_contact_sheet (visual inspection tools in lib/nlc-node/modules/video.cjs).
// Pure helper, dispatcher, and window activity tests run everywhere; real ffmpeg tests use rawvideo/WAV inputs
// (no lavfi required) so they run on the exact bundled LGPL ffmpeg on macOS arm64/x64 and Windows x64.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { NodeError } = require('../../lib/nlc-node/errors.cjs');
const V = require('../../lib/nlc-node/modules/video.cjs');
const { createDispatcher, VIDEO_TIMEOUT_MS } = require('../../lib/nlc-node/dispatcher.cjs');
const { describeActivity } = require('../../lib/nlc-node/window.cjs');

const FFMPEG = process.env.TEST_FFMPEG || 'ffmpeg';
const FFPROBE = process.env.TEST_FFPROBE || 'ffprobe';
const HAS_FFMPEG = spawnSync(FFMPEG, ['-version'], { encoding: 'utf8', windowsHide: true }).status === 0
  && spawnSync(FFPROBE, ['-version'], { encoding: 'utf8', windowsHide: true }).status === 0;

// ---------- Pure helper, dispatcher, and window tests (always run) ----------

test('parseClampedInt applies default, clamps positive numbers, and rejects invalid values', () => {
  assert.equal(V.parseClampedInt(undefined, 1024, 256, 1600, 'max_dim'), 1024);
  assert.equal(V.parseClampedInt('', 3, 1, 4, 'columns'), 3);
  assert.equal(V.parseClampedInt(100, 1024, 256, 1600, 'max_dim'), 256);
  assert.equal(V.parseClampedInt(4000, 1024, 256, 1600, 'max_dim'), 1600);
  assert.equal(V.parseClampedInt(7, 3, 1, 4, 'columns'), 4);
  assert.throws(() => V.parseClampedInt(0, 3, 1, 4, 'columns'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  assert.throws(() => V.parseClampedInt(-2, 3, 1, 4, 'columns'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  assert.throws(() => V.parseClampedInt('abc', 3, 1, 4, 'columns'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
});

test('checkImageOutputName adds .jpg, allows .jpeg, and refuses paths or bad extensions', () => {
  assert.equal(V.checkImageOutputName('sheet'), 'sheet.jpg');
  assert.equal(V.checkImageOutputName('sheet.JPG'), 'sheet.JPG');
  assert.equal(V.checkImageOutputName('sheet.jpeg'), 'sheet.jpeg');
  assert.throws(() => V.checkImageOutputName('sub/sheet.jpg'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  assert.throws(() => V.checkImageOutputName('../sheet.jpg'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  assert.throws(() => V.checkImageOutputName('sheet.png'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
});

test('formatTimestamp and sampleTimestamps cover short, long, and range-bounded clips', () => {
  assert.equal(V.formatTimestamp(0), '00:00');
  assert.equal(V.formatTimestamp(6.9), '00:06');
  assert.equal(V.formatTimestamp(90), '01:30');
  assert.equal(V.formatTimestamp(3725), '1:02:05');

  const ts = V.sampleTimestamps(0, 90, 9);
  assert.equal(ts.length, 9);
  assert.equal(ts[0], 5);
  assert.equal(ts[4], 45);
  assert.equal(ts[8], 85);

  const sub = V.sampleTimestamps(10, 20, 4);
  assert.deepEqual(sub, [11.25, 13.75, 16.25, 18.75]);

  const tiny = V.sampleTimestamps(0, 0.2, 3);
  assert.ok(tiny.every((t) => t >= 0 && t <= 0.15 + 1e-6), `clamped before EOF: ${JSON.stringify(tiny)}`);
});

test('encodeJpegUnderLimit steps down until buffer is <= maxBytes', async () => {
  const seen = [];
  const buf = await V.encodeJpegUnderLimit(async ({ q, dim }) => {
    seen.push({ q, dim });
    return Buffer.alloc(q < 11 ? 600 * 1024 : 200 * 1024);
  }, { maxDim: 1280, maxBytes: 500 * 1024 });
  assert.equal(buf.length, 200 * 1024);
  assert.deepEqual(seen.map((s) => s.q), [4, 7, 11]);
});

test('dispatcher advertises view_image and video_contact_sheet with video timeout and window describes them', () => {
  const pathGuard = { async resolve() { throw new Error('unused'); } };
  const mod = V.videoDescriptor({ pathGuard, resolveFfmpeg: () => ({ ffmpeg: FFMPEG, ffprobe: FFPROBE, version: 'test' }), nodeDir: os.tmpdir() }).create({});
  const dispatcher = createDispatcher({ host: [mod] });
  const tools = Object.fromEntries(dispatcher.describeTools().map((t) => [t.name, t.timeoutMs]));
  assert.equal(tools.view_image, VIDEO_TIMEOUT_MS);
  assert.equal(tools.video_contact_sheet, VIDEO_TIMEOUT_MS);

  const a1 = describeActivity({ ts: '2026-12-15T12:00:00Z', tool: 'view_image', folder: 'Sushi', path: 'frames/frame_0001.jpg', ok: true });
  assert.match(a1.text, /Looked at a picture in Sushi\/frames\/frame_0001\.jpg/);
  const a2 = describeActivity({ ts: '2026-12-15T12:00:00Z', tool: 'video_contact_sheet', folder: 'Sushi', path: 'clip.mov', ok: true });
  assert.match(a2.text, /Made a contact sheet from a video in Sushi\/clip\.mov/);
});

// ---------- Real ffmpeg integration tests (no lavfi required) ----------

const skipFfmpeg = !HAS_FFMPEG && 'ffmpeg/ffprobe not available in this test step';

// Build a deterministic high-frequency RGB24 frame (stresses JPEG compression) and encode via ffmpeg rawvideo.
function makeTestImage(outPath, width, height, { noisy = false } = {}) {
  const buf = Buffer.allocUnsafe(width * height * 3);
  if (noisy) {
    let seed = 0x12345678;
    for (let i = 0; i < buf.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      buf[i] = (seed >>> 24) & 0xff;
    }
  } else {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 3;
        buf[idx] = (x * 255 / width) | 0;
        buf[idx + 1] = (y * 255 / height) | 0;
        buf[idx + 2] = ((x + y) & 0xff);
      }
    }
  }
  execFileSync(FFMPEG, [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-i', 'pipe:0',
    '-frames:v', '1', outPath,
  ], { input: buf, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
}

// Build a real multi-second MP4 with distinct frame colours per second using rawvideo (works on lean LGPL builds).
function makeTestVideo(outPath, width, height, secs, fps = 4) {
  const totalFrames = Math.max(1, Math.round(secs * fps));
  const frameSize = width * height * 3;
  const raw = Buffer.allocUnsafe(frameSize * totalFrames);
  for (let f = 0; f < totalFrames; f++) {
    const r = ((f * 37) % 200) + 30;
    const g = ((f * 73) % 200) + 30;
    const b = ((f * 113) % 200) + 30;
    const base = f * frameSize;
    for (let p = 0; p < frameSize; p += 3) {
      raw[base + p] = r;
      raw[base + p + 1] = g;
      raw[base + p + 2] = b;
    }
  }
  execFileSync(FFMPEG, [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', String(fps), '-i', 'pipe:0',
    '-c:v', 'mpeg4', '-q:v', '5', '-pix_fmt', 'yuv420p', outPath,
  ], { input: raw, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
}

// Minimal 16-bit mono PCM WAV file (no lavfi needed) for audio-only rejection check.
function makeTestWav(outPath, secs = 2, sampleRate = 8000) {
  const numSamples = secs * sampleRate;
  const dataBytes = numSamples * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + dataBytes, 4); wav.write('WAVE', 8);
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(dataBytes, 40);
  fs.writeFileSync(outPath, wav);
}

function makeHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-visual-grant-'));
  const sub = path.join(root, 'Sushi Clips');
  fs.mkdirSync(sub);
  const pathGuard = {
    async resolve(label, rel, { intent = 'read' } = {}) {
      if (label !== 'Footage') throw new NodeError('NOT_GRANTED', 'That folder has not been shared with me. Available folders: Footage.');
      const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
      const real = path.resolve(root, clean);
      if (real !== root && !real.startsWith(root + path.sep)) throw new NodeError('OUTSIDE_GRANT', 'That path is outside the shared folder Footage.');
      if (intent === 'read' && !fs.existsSync(real)) throw new NodeError('NOT_FOUND', `${clean} was not found.`);
      return { realPath: real, grant: { label }, relPath: path.relative(root, real).split(path.sep).join('/') };
    },
  };
  const video = V.createVideoModule({
    pathGuard,
    resolveFfmpeg: () => ({ ffmpeg: FFMPEG, ffprobe: FFPROBE, version: 'test' }),
    nodeDir: root,
  });
  return { root, sub, video, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('view_image downscales high-res PNG preserving aspect ratio, never upscales small images, and caps <= 500 KB', { skip: skipFfmpeg }, async () => {
  const h = makeHarness();
  try {
    // 1. High-res 2400x1600 noisy PNG (hard to compress, exercises both downscale and 500 KB cap)
    const bigPng = path.join(h.sub, 'big-photo.png');
    makeTestImage(bigPng, 2400, 1600, { noisy: true });

    const r1 = await h.video.view_image({ folder: 'Footage', path: 'Sushi Clips/big-photo.png', max_dim: 1024 });
    assert.equal(r1.folder, 'Footage');
    assert.equal(r1.path, 'Sushi Clips/big-photo.png');
    assert.equal(r1.mimeType, 'image/jpeg');
    assert.equal(r1.original_width, 2400);
    assert.equal(r1.original_height, 1600);
    assert.ok(r1.width <= 1024 && r1.height <= 1024, `downscaled <= 1024: ${r1.width}x${r1.height}`);
    assert.ok(Math.abs(r1.width / r1.height - 1.5) < 0.05, `aspect ratio preserved: ${r1.width}x${r1.height}`);
    assert.ok(r1.bytes > 0 && r1.bytes <= V.MAX_IMAGE_BYTES, `capped <= 500 KB: ${r1.bytes}`);
    const raw1 = Buffer.from(r1.data, 'base64');
    assert.equal(raw1.length, r1.bytes);
    assert.equal(raw1[0], 0xff);
    assert.equal(raw1[1], 0xd8);
    assert.deepEqual(V.jpegDimensions(raw1), { width: r1.width, height: r1.height });

    // 2. Small 320x200 JPEG is NOT upscaled when max_dim=1024
    const smallJpg = path.join(h.root, 'small.jpg');
    makeTestImage(smallJpg, 320, 200);
    const r2 = await h.video.view_image({ folder: 'Footage', path: 'small.jpg' });
    assert.equal(r2.width, 320);
    assert.equal(r2.height, 200);
    assert.equal(r2.original_width, 320);
    assert.equal(r2.original_height, 200);
    assert.equal(r2.mimeType, 'image/jpeg');

    // 3. Rejects non-image, folder, missing file, and outside-grant traversal
    fs.writeFileSync(path.join(h.root, 'notes.txt'), 'hello');
    await assert.rejects(() => h.video.view_image({ folder: 'Footage', path: 'notes.txt' }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
    await assert.rejects(() => h.video.view_image({ folder: 'Footage', path: 'Sushi Clips' }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
    await assert.rejects(() => h.video.view_image({ folder: 'Footage', path: 'missing.jpg' }), (e) => e instanceof NodeError && e.code === 'NOT_FOUND');
    await assert.rejects(() => h.video.view_image({ folder: 'Footage', path: '../escape.jpg' }), (e) => e instanceof NodeError && e.code === 'OUTSIDE_GRANT');
  } finally {
    h.cleanup();
  }
});

test('video_contact_sheet synchronously builds landscape & portrait grids, supports start/end + output_name, and stays <= 500 KB', { skip: skipFfmpeg }, async () => {
  const h = makeHarness();
  try {
    // Landscape 16:9 clip (12s)
    const clip = path.join(h.sub, 'sushi-roll.mp4');
    makeTestVideo(clip, 640, 360, 12, 4);

    const r1 = await h.video.video_contact_sheet({ folder: 'Footage', path: 'Sushi Clips/sushi-roll.mp4' });
    assert.equal(r1.jobId, undefined, 'synchronous return, not a jobId');
    assert.equal(r1.folder, 'Footage');
    assert.equal(r1.path, 'Sushi Clips/sushi-roll.mp4');
    assert.equal(r1.columns, 3);
    assert.equal(r1.rows, 3);
    assert.equal(r1.timestamps.length, 9);
    assert.equal(r1.labels.length, 9);
    assert.equal(r1.mimeType, 'image/jpeg');
    assert.ok(r1.duration >= 11.5 && r1.duration <= 12.5, `duration: ${r1.duration}`);
    assert.ok(r1.width > 600 && r1.width <= 1300, `grid width: ${r1.width}`);
    assert.ok(r1.height > 300 && r1.height <= 900, `grid height: ${r1.height}`);
    assert.ok(r1.bytes > 0 && r1.bytes <= V.MAX_IMAGE_BYTES, `capped <= 500 KB: ${r1.bytes}`);
    assert.equal(r1.saved_path, undefined, 'no saved_path when output_name omitted');
    const raw1 = Buffer.from(r1.data, 'base64');
    assert.equal(raw1.length, r1.bytes);
    assert.deepEqual(V.jpegDimensions(raw1), { width: r1.width, height: r1.height });

    // Custom range (mm:ss), 2x2, and output_name saves file beside clip and refuses overwrite
    const r2 = await h.video.video_contact_sheet({
      folder: 'Footage', path: 'Sushi Clips/sushi-roll.mp4',
      columns: 2, rows: 2, start: '0:02', end: 10, max_width: 960, output_name: 'preview-grid',
    });
    assert.equal(r2.columns, 2);
    assert.equal(r2.rows, 2);
    assert.equal(r2.start, 2);
    assert.equal(r2.end, 10);
    assert.deepEqual(r2.timestamps, [3, 5, 7, 9]);
    assert.deepEqual(r2.labels, ['00:03', '00:05', '00:07', '00:09']);
    assert.equal(r2.saved_path, 'Sushi Clips/preview-grid.jpg');
    const saved = path.join(h.sub, 'preview-grid.jpg');
    assert.ok(fs.existsSync(saved), 'saved contact sheet exists');
    assert.equal(fs.readFileSync(saved).length, r2.bytes);
    await assert.rejects(
      () => h.video.video_contact_sheet({ folder: 'Footage', path: 'Sushi Clips/sushi-roll.mp4', output_name: 'preview-grid.jpg' }),
      (e) => e instanceof NodeError && e.code === 'EXISTS'
    );

    // Portrait 9:16 iPhone-style clip (360x640, 6s)
    const portrait = path.join(h.root, 'vertical-reel.mp4');
    makeTestVideo(portrait, 360, 640, 6, 4);
    const r3 = await h.video.video_contact_sheet({ folder: 'Footage', path: 'vertical-reel.mp4', columns: 3, rows: 2 });
    assert.equal(r3.columns, 3);
    assert.equal(r3.rows, 2);
    assert.equal(r3.timestamps.length, 6);
    assert.ok(r3.bytes > 0 && r3.bytes <= V.MAX_IMAGE_BYTES);
    assert.ok(r3.height > r3.width * 0.8, `portrait tiles stay portrait: ${r3.width}x${r3.height}`);

    // Audio-only file and invalid range rejected cleanly
    const audioOnly = path.join(h.root, 'voice.wav');
    makeTestWav(audioOnly, 2);
    await assert.rejects(() => h.video.video_contact_sheet({ folder: 'Footage', path: 'voice.wav' }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
    await assert.rejects(() => h.video.video_contact_sheet({ folder: 'Footage', path: 'Sushi Clips/sushi-roll.mp4', start: 8, end: 4 }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
    await assert.rejects(() => h.video.video_contact_sheet({ folder: 'Footage', path: 'Sushi Clips/sushi-roll.mp4', start: 999 }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  } finally {
    h.cleanup();
  }
});
