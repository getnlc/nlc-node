'use strict';
// Tests for Tier 2 Creative & Media tools (audio_extract, audio_normalize, audio_trim, audio_join,
// video_reframe, video_compress, video_transform, image_convert, image_edit) and active job hooks
// (listActiveJobs, cancelJob). All ffmpeg fixtures use rawvideo + PCM WAV (NO lavfi) so tests run
// on the exact bundled LGPL ffmpeg.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { NodeError } = require('../../lib/nlc-node/errors.cjs');
const M = require('../../lib/nlc-node/media-helpers.cjs');
const V = require('../../lib/nlc-node/modules/video.cjs');
const { createDispatcher } = require('../../lib/nlc-node/dispatcher.cjs');

const FFMPEG = process.env.TEST_FFMPEG || 'ffmpeg';
const FFPROBE = process.env.TEST_FFPROBE || 'ffprobe';
const HAS_FFMPEG = spawnSync(FFMPEG, ['-version'], { encoding: 'utf8', windowsHide: true }).status === 0
  && spawnSync(FFPROBE, ['-version'], { encoding: 'utf8', windowsHide: true }).status === 0;
const skipFfmpeg = !HAS_FFMPEG && 'ffmpeg/ffprobe not available in this test step';

// ---------- Pure helper unit tests (always run) ----------

test('media-helpers: audio & image filename validation', () => {
  assert.deepEqual(M.checkAudioOutputName('voice'), { name: 'voice.m4a', ext: '.m4a', format: 'm4a' });
  assert.deepEqual(M.checkAudioOutputName('voice', 'mp3'), { name: 'voice.mp3', ext: '.mp3', format: 'mp3' });
  assert.deepEqual(M.checkAudioOutputName('voice.wav'), { name: 'voice.wav', ext: '.wav', format: 'wav' });
  assert.throws(() => M.checkAudioOutputName('voice.wav', 'mp3'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  assert.throws(() => M.checkAudioOutputName('../escape.mp3'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  assert.throws(() => M.checkAudioOutputName('bad.flac'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');

  assert.deepEqual(M.checkImageConvertOutputName('hero', 'webp'), { name: 'hero.webp', ext: '.webp', format: 'webp' });
  assert.deepEqual(M.checkImageConvertOutputName('hero.jpeg', 'jpg'), { name: 'hero.jpeg', ext: '.jpeg', format: 'jpg' });
  assert.throws(() => M.checkImageConvertOutputName('hero.png', 'jpg'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  assert.throws(() => M.checkImageConvertOutputName('hero', 'gif'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');

  assert.deepEqual(M.checkImageEditOutputName('out', '.png'), { name: 'out.png', ext: '.png', format: 'png' });
  assert.throws(() => M.checkImageEditOutputName('out.bmp'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
});

test('media-helpers: LUFS clamping, reframe dims, compress plan, atempo chaining, transform filters', () => {
  assert.equal(M.parseTargetLufs(undefined), -16);
  assert.equal(M.parseTargetLufs(-14), -14);
  assert.equal(M.parseTargetLufs(-40), -24);
  assert.equal(M.parseTargetLufs(-2), -10);
  assert.throws(() => M.parseTargetLufs('loud'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');

  assert.deepEqual(M.computeReframeDims(1920, 1080, '9:16'), { width: 1080, height: 1920 });
  assert.deepEqual(M.computeReframeDims(1080, 1920, '16:9'), { width: 1920, height: 1080 });
  assert.deepEqual(M.computeReframeDims(1920, 1080, '1:1'), { width: 1080, height: 1080 });
  assert.deepEqual(M.computeReframeDims(1920, 1080, '4:5'), { width: 1080, height: 1350 });
  // Tiny source is capped so it does not wildly upscale, keeping exact aspect & even dims
  const smallReframe = M.computeReframeDims(320, 240, '9:16');
  assert.equal(smallReframe.width % 2, 0);
  assert.equal(smallReframe.height % 2, 0);
  assert.equal(smallReframe.width * 16, smallReframe.height * 9);
  assert.ok(smallReframe.height <= 700, `not wildly upscaled: ${JSON.stringify(smallReframe)}`);

  const blurGraph = M.buildReframeFilter(720, 1280, 'blur_pad');
  assert.equal(blurGraph.complex, true);
  assert.match(blurGraph.filter, /gblur=/);
  assert.doesNotMatch(blurGraph.filter, /boxblur/);

  // Compress plan: 15 MB for 120s clip -> ~942 kbps total, 128k audio, ~814k video -> auto-scales 1080p down to 720p
  const plan = M.computeCompressPlan({ targetMb: 15, durationSec: 120, srcWidth: 1920, srcHeight: 1080, hasAudio: true });
  assert.equal(plan.audioKbps, 128);
  assert.ok(plan.videoKbps > 700 && plan.videoKbps < 900);
  assert.equal(plan.targetHeight, 720);
  assert.equal(plan.scaleFilter, 'scale=-2:720');
  assert.throws(() => M.computeCompressPlan({ targetMb: 0.1, durationSec: 10, srcWidth: 640, srcHeight: 360, hasAudio: false }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');

  assert.deepEqual(M.buildAtempoChain(0.25), ['atempo=0.5', 'atempo=0.5']);
  assert.deepEqual(M.buildAtempoChain(4.0), ['atempo=2', 'atempo=2']);
  assert.deepEqual(M.buildAtempoChain(1.5), ['atempo=1.5']);

  const tr = M.parseAndBuildTransform({ speed: 2, rotate: 90, fade_in: 0.5, fade_out: 1, durationSec: 10, hasAudio: true });
  assert.equal(tr.outDuration, 5);
  assert.equal(tr.vf, 'transpose=1,setpts=PTS/2,fade=t=in:st=0:d=0.5,fade=t=out:st=4:d=1');
  assert.equal(tr.af, 'atempo=2,afade=t=in:st=0:d=0.5,afade=t=out:st=4:d=1');
  assert.throws(() => M.parseAndBuildTransform({ durationSec: 10, hasAudio: true }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
});

// ---------- Synthetic media generators (rawvideo + PCM WAV, ZERO lavfi) ----------

function makeToneWav(outPath, { secs = 4, sampleRate = 16000, channels = 1, freq = 440, amplitude = 0.25 } = {}) {
  const numFrames = Math.round(secs * sampleRate);
  const blockAlign = channels * 2;
  const dataBytes = numFrames * blockAlign;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * blockAlign, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);
  const peak = Math.round(32767 * amplitude);
  for (let i = 0; i < numFrames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * peak);
    for (let ch = 0; ch < channels; ch++) {
      wav.writeInt16LE(sample, 44 + i * blockAlign + ch * 2);
    }
  }
  fs.writeFileSync(outPath, wav);
  return outPath;
}

function makeRawVideo(outPath, { width = 320, height = 240, secs = 4, fps = 8, detailed = false, wavPath = null, color = null } = {}) {
  const totalFrames = Math.max(1, Math.round(secs * fps));
  const frameSize = width * height * 3;
  const raw = Buffer.allocUnsafe(frameSize * totalFrames);
  for (let f = 0; f < totalFrames; f++) {
    const base = f * frameSize;
    if (detailed) {
      // Smooth gradients + moving bright rectangle: realistic compressible footage encoded at high bitrate.
      const bx = (f * 24) % Math.max(1, width - 120);
      const by = (f * 14) % Math.max(1, height - 90);
      for (let y = 0; y < height; y++) {
        const row = base + y * width * 3;
        const inY = y >= by && y < by + 90;
        const gVal = Math.round((y / height) * 200);
        for (let x = 0; x < width; x++) {
          const idx = row + x * 3;
          if (inY && x >= bx && x < bx + 120) {
            raw[idx] = 240; raw[idx + 1] = 220; raw[idx + 2] = 60;
          } else {
            raw[idx] = Math.round((x / width) * 200);
            raw[idx + 1] = gVal;
            raw[idx + 2] = ((f * 5 + ((x + y) >> 3)) & 255);
          }
        }
      }
    } else {
      const r = color ? color[0] : ((f * 29) % 180) + 50;
      const g = color ? color[1] : ((f * 53) % 180) + 50;
      const b = color ? color[2] : ((f * 89) % 180) + 50;
      for (let p = 0; p < frameSize; p += 3) {
        raw[base + p] = r;
        raw[base + p + 1] = g;
        raw[base + p + 2] = b;
      }
    }
  }
  const args = [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', String(fps), '-i', 'pipe:0',
  ];
  if (wavPath) args.push('-i', wavPath, '-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '128k', '-shortest');
  args.push(...(detailed ? ['-c:v', 'mjpeg', '-q:v', '2'] : ['-c:v', 'mpeg4', '-q:v', '5', '-pix_fmt', 'yuv420p']), outPath);
  execFileSync(FFMPEG, args, { input: raw, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return outPath;
}

function makeTestImage(outPath, width, height, { color = null, metadata = null } = {}) {
  const buf = Buffer.allocUnsafe(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      if (color) {
        buf[idx] = color[0]; buf[idx + 1] = color[1]; buf[idx + 2] = color[2];
      } else {
        buf[idx] = ((x * 255) / width) | 0;
        buf[idx + 1] = ((y * 255) / height) | 0;
        buf[idx + 2] = 90;
      }
    }
  }
  const args = [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-i', 'pipe:0',
  ];
  if (metadata) {
    for (const [k, v] of Object.entries(metadata)) args.push('-metadata', `${k}=${v}`);
  }
  args.push('-frames:v', '1', outPath);
  execFileSync(FFMPEG, args, { input: buf, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  return outPath;
}

function probeRaw(file) {
  return JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { encoding: 'utf8', windowsHide: true }));
}

function measureMeanVolumeDb(file) {
  const res = spawnSync(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'info', '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
  const m = /mean_volume:\s*(-?[\d.]+)\s*dB/.exec(res.stderr || '');
  return m ? parseFloat(m[1]) : null;
}

function samplePixelRgb(file, x, y, atSec = 0) {
  const args = ['-hide_banner', '-v', 'error'];
  if (atSec > 0) args.push('-ss', String(atSec));
  args.push('-i', file, '-frames:v', '1', '-vf', `format=rgb24,crop=1:1:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1');
  const buf = execFileSync(FFMPEG, args, { windowsHide: true });
  return [buf[0], buf[1], buf[2]];
}

function makeHarness(extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-media-cap-'));
  const sub = path.join(root, 'Media Folder');
  fs.mkdirSync(sub);
  const pathGuard = {
    async resolve(label, rel, { intent = 'read' } = {}) {
      if (label !== 'Studio') throw new NodeError('NOT_GRANTED', 'That folder has not been shared with me.');
      const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
      const real = path.resolve(root, clean);
      if (real !== root && !real.startsWith(root + path.sep)) throw new NodeError('OUTSIDE_GRANT', 'That path is outside the shared folder Studio.');
      if (intent === 'read' && !fs.existsSync(real)) throw new NodeError('NOT_FOUND', `${clean} was not found.`);
      return { realPath: real, grant: { label }, relPath: path.relative(root, real).split(path.sep).join('/') };
    },
  };
  const desc = V.videoDescriptor({
    pathGuard,
    resolveFfmpeg: () => ({ ffmpeg: FFMPEG, ffprobe: FFPROBE, version: 'test' }),
    nodeDir: root,
    ...extra,
  });
  const instance = desc.create({});
  return { root, sub, instance, video: instance.tools, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function waitJob(video, res, timeoutMs = 90000) {
  assert.ok(res && res.jobId, 'async tool returns jobId immediately');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = await video.job_status({ job_id: res.jobId });
    if (s.state !== 'running') return s;
    if (Date.now() > deadline) throw new Error(`job ${res.jobId} timed out`);
    await new Promise((r) => setTimeout(r, 80));
  }
}

// ---------- Integration tests with real bundled LGPL ffmpeg ----------

test('audio_extract extracts m4a (default), mp3, wav, refuses overwrite and silent video', { skip: skipFfmpeg }, async () => {
  const h = makeHarness();
  try {
    const wav = makeToneWav(path.join(h.root, 'tone.wav'), { secs: 3, amplitude: 0.3 });
    makeRawVideo(path.join(h.sub, 'clip.mp4'), { secs: 3, wavPath: wav });
    makeRawVideo(path.join(h.root, 'silent.mp4'), { secs: 2 });

    // Default format m4a (adds extension)
    const s1 = await waitJob(h.video, await h.video.audio_extract({ folder: 'Studio', path: 'Media Folder/clip.mp4', output_name: 'track' }));
    assert.equal(s1.state, 'done', JSON.stringify(s1));
    assert.equal(s1.output.path, 'Media Folder/track.m4a');
    const p1 = probeRaw(path.join(h.sub, 'track.m4a'));
    assert.ok(p1.streams.some((s) => s.codec_type === 'audio'));
    assert.ok(!p1.streams.some((s) => s.codec_type === 'video'));

    // MP3 format
    const s2 = await waitJob(h.video, await h.video.audio_extract({ folder: 'Studio', path: 'Media Folder/clip.mp4', format: 'mp3', output_name: 'track_mp3' }));
    assert.equal(s2.state, 'done', JSON.stringify(s2));
    assert.equal(s2.output.path, 'Media Folder/track_mp3.mp3');
    assert.equal(probeRaw(path.join(h.sub, 'track_mp3.mp3')).streams[0].codec_name, 'mp3');

    // WAV format
    const s3 = await waitJob(h.video, await h.video.audio_extract({ folder: 'Studio', path: 'Media Folder/clip.mp4', format: 'wav', output_name: 'track.wav' }));
    assert.equal(s3.state, 'done', JSON.stringify(s3));
    assert.equal(probeRaw(path.join(h.sub, 'track.wav')).streams[0].codec_name, 'pcm_s16le');

    // Refuses overwrite with EXISTS
    await assert.rejects(
      () => h.video.audio_extract({ folder: 'Studio', path: 'Media Folder/clip.mp4', output_name: 'track.m4a' }),
      (e) => e instanceof NodeError && e.code === 'EXISTS'
    );

    // Refuses silent video with BAD_ARGUMENT
    await assert.rejects(
      () => h.video.audio_extract({ folder: 'Studio', path: 'silent.mp4', output_name: 'none.m4a' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT'
    );
  } finally {
    h.cleanup();
  }
});

test('audio_normalize normalizes both video (lossless video copy) and standalone audio', { skip: skipFfmpeg }, async () => {
  const h = makeHarness();
  try {
    // Very quiet audio (~ -40 dB) so loudnorm makes an unmistakable loudness boost
    const quietWav = makeToneWav(path.join(h.root, 'quiet.wav'), { secs: 4, sampleRate: 44100, channels: 2, amplitude: 0.015 });
    const quietVid = makeRawVideo(path.join(h.root, 'quiet.mp4'), { secs: 4, width: 320, height: 240, wavPath: quietWav });
    const beforeAudioDb = measureMeanVolumeDb(quietWav);
    const beforeVidDb = measureMeanVolumeDb(quietVid);

    // 1. Standalone audio file -> .m4a
    const s1 = await waitJob(h.video, await h.video.audio_normalize({ folder: 'Studio', path: 'quiet.wav', target_lufs: -14, output_name: 'norm-audio.m4a' }));
    assert.equal(s1.state, 'done', JSON.stringify(s1));
    const afterAudioDb = measureMeanVolumeDb(path.join(h.root, 'norm-audio.m4a'));
    assert.ok(afterAudioDb > beforeAudioDb + 10, `audio normalized louder: before=${beforeAudioDb} after=${afterAudioDb}`);

    // 2. Video file -> copies video stream (same codec mpeg4 & 320x240) and normalizes audio
    const s2 = await waitJob(h.video, await h.video.audio_normalize({ folder: 'Studio', path: 'quiet.mp4', output_name: 'norm-video' }));
    assert.equal(s2.state, 'done', JSON.stringify(s2));
    assert.equal(s2.output.path, 'norm-video.mp4');
    const outVid = path.join(h.root, 'norm-video.mp4');
    const vp = probeRaw(outVid).streams.find((s) => s.codec_type === 'video');
    assert.equal(vp.codec_name, 'mpeg4', 'video stream was copied without re-encoding');
    assert.equal(vp.width, 320);
    assert.equal(vp.height, 240);
    const afterVidDb = measureMeanVolumeDb(outVid);
    assert.ok(afterVidDb > beforeVidDb + 10, `video audio normalized louder: before=${beforeVidDb} after=${afterVidDb}`);
  } finally {
    h.cleanup();
  }
});

test('audio_trim trims standalone audio and audio_join concatenates multiple audio formats at 48kHz stereo', { skip: skipFfmpeg }, async () => {
  const h = makeHarness();
  try {
    makeToneWav(path.join(h.root, 'long.wav'), { secs: 6, sampleRate: 16000, channels: 1, freq: 440 });
    makeToneWav(path.join(h.root, 'part2.wav'), { secs: 2, sampleRate: 44100, channels: 2, freq: 660 });

    // audio_trim 1s..4s -> ~3.0s
    const st = await waitJob(h.video, await h.video.audio_trim({ folder: 'Studio', path: 'long.wav', start: 1, end: '0:04', output_name: 'trimmed.m4a' }));
    assert.equal(st.state, 'done', JSON.stringify(st));
    const trimmedInfo = probeRaw(path.join(h.root, 'trimmed.m4a'));
    const trimmedDur = parseFloat(trimmedInfo.format.duration);
    assert.ok(Math.abs(trimmedDur - 3.0) < 0.25, `trimmed duration: ${trimmedDur}`);

    // audio_join: mono 16kHz wav + stereo 44.1kHz wav + m4a -> 48kHz stereo mp3
    const sj = await waitJob(h.video, await h.video.audio_join({
      folder: 'Studio',
      paths: ['trimmed.m4a', 'part2.wav'],
      output_name: 'joined.mp3',
    }));
    assert.equal(sj.state, 'done', JSON.stringify(sj));
    const joinedInfo = probeRaw(path.join(h.root, 'joined.mp3'));
    const joinedDur = parseFloat(joinedInfo.format.duration);
    const audioStream = joinedInfo.streams.find((s) => s.codec_type === 'audio');
    assert.ok(Math.abs(joinedDur - 5.0) < 0.35, `joined duration: ${joinedDur}`);
    assert.equal(Number(audioStream.sample_rate), 48000);
    assert.equal(audioStream.channels, 2);

    await assert.rejects(() => h.video.audio_join({ folder: 'Studio', paths: ['part2.wav'], output_name: 'bad.mp3' }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  } finally {
    h.cleanup();
  }
});

test('video_reframe supports crop, blur_pad, and pad modes with exact aspect ratios', { skip: skipFfmpeg }, async () => {
  const h = makeHarness();
  try {
    const wav = makeToneWav(path.join(h.root, 'v-tone.wav'), { secs: 2 });
    // Bright cyan landscape 320x180 clip so blurred background is visibly non-black compared to black pad
    makeRawVideo(path.join(h.root, 'wide.mp4'), { width: 320, height: 180, secs: 2, fps: 8, color: [40, 200, 220], wavPath: wav });

    // 1. crop -> 9:16
    const sCrop = await waitJob(h.video, await h.video.video_reframe({ folder: 'Studio', path: 'wide.mp4', aspect: '9:16', mode: 'crop', output_name: 'reel-crop' }));
    assert.equal(sCrop.state, 'done', JSON.stringify(sCrop));
    const pCrop = probeRaw(path.join(h.root, 'reel-crop.mp4'));
    const vCrop = pCrop.streams.find((s) => s.codec_type === 'video');
    assert.equal(vCrop.width * 16, vCrop.height * 9, `9:16 crop dims: ${vCrop.width}x${vCrop.height}`);
    assert.ok(pCrop.streams.some((s) => s.codec_type === 'audio'), 'audio preserved');

    // 2. blur_pad -> 9:16 (top bar should be blurred cyan, not black)
    const sBlur = await waitJob(h.video, await h.video.video_reframe({ folder: 'Studio', path: 'wide.mp4', aspect: '9:16', mode: 'blur_pad', output_name: 'reel-blur.mp4' }));
    assert.equal(sBlur.state, 'done', JSON.stringify(sBlur));
    const blurFile = path.join(h.root, 'reel-blur.mp4');
    const vBlur = probeRaw(blurFile).streams.find((s) => s.codec_type === 'video');
    assert.equal(vBlur.width * 16, vBlur.height * 9);
    const blurTop = samplePixelRgb(blurFile, Math.floor(vBlur.width / 2), 10);
    assert.ok(blurTop[1] > 100 && blurTop[2] > 100, `blur_pad top margin is colored/blurred, not black: ${JSON.stringify(blurTop)}`);

    // 3. pad -> 9:16 (top bar is black)
    const sPad = await waitJob(h.video, await h.video.video_reframe({ folder: 'Studio', path: 'wide.mp4', aspect: '9:16', mode: 'pad', output_name: 'reel-pad.mp4' }));
    assert.equal(sPad.state, 'done', JSON.stringify(sPad));
    const padFile = path.join(h.root, 'reel-pad.mp4');
    const vPad = probeRaw(padFile).streams.find((s) => s.codec_type === 'video');
    const padTop = samplePixelRgb(padFile, Math.floor(vPad.width / 2), 10);
    assert.ok(padTop[0] < 20 && padTop[1] < 20 && padTop[2] < 20, `pad top margin is black: ${JSON.stringify(padTop)}`);

    // Invalid aspect/mode rejected
    await assert.rejects(() => h.video.video_reframe({ folder: 'Studio', path: 'wide.mp4', aspect: '21:9', output_name: 'bad.mp4' }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
    await assert.rejects(() => h.video.video_reframe({ folder: 'Studio', path: 'wide.mp4', aspect: '1:1', mode: 'stretch', output_name: 'bad.mp4' }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  } finally {
    h.cleanup();
  }
});

test('video_compress hits target_mb budget and supports max_height downscaling', { skip: skipFfmpeg }, async () => {
  const h = makeHarness();
  try {
    const wav = makeToneWav(path.join(h.root, 'big.wav'), { secs: 6 });
    // High-bitrate MJPEG-in-MP4 960x540 clip (> 1.5 MB) that compresses cleanly under target_mb
    const bigFile = makeRawVideo(path.join(h.root, 'big.mp4'), { width: 960, height: 540, secs: 6, fps: 12, detailed: true, wavPath: wav });
    const origBytes = fs.statSync(bigFile).size;
    assert.ok(origBytes > 1024 * 1024, `source clip is substantial (${origBytes} bytes)`);

    const targetMb = 0.6;
    const s = await waitJob(h.video, await h.video.video_compress({
      folder: 'Studio', path: 'big.mp4', target_mb: targetMb, max_height: 480, output_name: 'small.mp4',
    }));
    assert.equal(s.state, 'done', JSON.stringify(s));
    const outFile = path.join(h.root, 'small.mp4');
    const outBytes = fs.statSync(outFile).size;
    const outVideo = probeRaw(outFile).streams.find((st) => st.codec_type === 'video');
    assert.ok(outVideo.height <= 480, `height <= 480: ${outVideo.height}`);
    assert.ok(outBytes <= targetMb * 1024 * 1024, `compressed ${origBytes} -> ${outBytes} bytes (<= ${targetMb} MB)`);
    assert.ok(outBytes < origBytes, 'actually smaller than original');
  } finally {
    h.cleanup();
  }
});

test('video_transform combines speed, rotate, fade_in, and fade_out (and refuses empty transform)', { skip: skipFfmpeg }, async () => {
  const h = makeHarness();
  try {
    const wav = makeToneWav(path.join(h.root, 'tr.wav'), { secs: 6 });
    makeRawVideo(path.join(h.root, 'src.mp4'), { width: 320, height: 240, secs: 6, fps: 8, color: [200, 180, 160], wavPath: wav });

    const s = await waitJob(h.video, await h.video.video_transform({
      folder: 'Studio',
      path: 'src.mp4',
      speed: 2,
      rotate: 90,
      fade_in: 0.6,
      fade_out: 0.6,
      output_name: 'transformed.mp4',
    }));
    assert.equal(s.state, 'done', JSON.stringify(s));
    const outFile = path.join(h.root, 'transformed.mp4');
    const info = probeRaw(outFile);
    const v = info.streams.find((st) => st.codec_type === 'video');
    const a = info.streams.find((st) => st.codec_type === 'audio');
    assert.equal(v.width, 240, 'rotated 90° swaps width & height');
    assert.equal(v.height, 320);
    assert.ok(a, 'audio stream preserved with atempo + afade');
    const dur = parseFloat(info.format.duration);
    assert.ok(Math.abs(dur - 3.0) < 0.4, `2x speed halves 6s -> ~3s: ${dur}`);

    // Frame at t=0 should be faded to black, middle frame should be bright
    const startPx = samplePixelRgb(outFile, 120, 160, 0);
    const midPx = samplePixelRgb(outFile, 120, 160, 1.5);
    assert.ok(startPx[0] < 30 && startPx[1] < 30 && startPx[2] < 30, `fade_in starts black: ${JSON.stringify(startPx)}`);
    assert.ok(midPx[0] > 140 && midPx[1] > 120, `mid frame is bright: ${JSON.stringify(midPx)}`);

    // Refuses when no transform operation specified
    await assert.rejects(
      () => h.video.video_transform({ folder: 'Studio', path: 'src.mp4', output_name: 'noop.mp4' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT'
    );
  } finally {
    h.cleanup();
  }
});

test('image_convert converts formats (webp, jpg, png), respects max_dim, strips metadata, and refuses overwrite', { skip: skipFfmpeg }, async () => {
  const h = makeHarness();
  try {
    makeTestImage(path.join(h.sub, 'photo.png'), 1200, 800, { metadata: { comment: 'secret-camera-note' } });

    // PNG -> WebP with max_dim=600
    const rWebp = await h.video.image_convert({
      folder: 'Studio', path: 'Media Folder/photo.png', format: 'webp', quality: 80, max_dim: 600, output_name: 'photo-sm',
    });
    assert.equal(rWebp.folder, 'Studio');
    assert.equal(rWebp.path, 'Media Folder/photo-sm.webp');
    assert.equal(rWebp.format, 'webp');
    assert.equal(rWebp.width, 600);
    assert.equal(rWebp.height, 400);
    assert.ok(rWebp.bytes > 0);
    assert.ok(fs.existsSync(path.join(h.sub, 'photo-sm.webp')));

    // PNG -> JPG with default strip_metadata=true
    const rJpg = await h.video.image_convert({
      folder: 'Studio', path: 'Media Folder/photo.png', format: 'jpg', quality: 90, output_name: 'photo.jpg',
    });
    assert.equal(rJpg.format, 'jpg');
    assert.equal(rJpg.width, 1200);
    assert.equal(rJpg.height, 800);
    const jpgBytes = fs.readFileSync(path.join(h.sub, 'photo.jpg'));
    assert.equal(jpgBytes.includes(Buffer.from('secret-camera-note')), false, 'metadata stripped');

    // Refuses overwrite
    await assert.rejects(
      () => h.video.image_convert({ folder: 'Studio', path: 'Media Folder/photo.png', format: 'jpg', output_name: 'photo.jpg' }),
      (e) => e instanceof NodeError && e.code === 'EXISTS'
    );
  } finally {
    h.cleanup();
  }
});

test('image_edit performs aspect crop, pixel crop, resize, and watermark overlay', { skip: skipFfmpeg }, async () => {
  const h = makeHarness();
  try {
    // Dark blue base 800x600 image + bright yellow 100x100 logo watermark
    makeTestImage(path.join(h.root, 'base.png'), 800, 600, { color: [20, 40, 120] });
    makeTestImage(path.join(h.root, 'logo.png'), 100, 100, { color: [250, 240, 20] });

    // 1. Center aspect crop 1:1 -> 600x600, resize max_dim 400 -> 400x400, watermark bottom-right (~60x60, 24px margin)
    const r1 = await h.video.image_edit({
      folder: 'Studio',
      path: 'base.png',
      crop: '1:1',
      resize: { max_dim: 400 },
      watermark_path: 'logo.png',
      watermark_position: 'bottom-right',
      output_name: 'branded.png',
    });
    assert.equal(r1.folder, 'Studio');
    assert.equal(r1.path, 'branded.png');
    assert.equal(r1.width, 400);
    assert.equal(r1.height, 400);
    assert.ok(r1.bytes > 0);

    const outBranded = path.join(h.root, 'branded.png');
    // Top-left pixel should remain dark blue; bottom-right inside watermark (~345, 345) should be bright yellow!
    const tl = samplePixelRgb(outBranded, 20, 20);
    const br = samplePixelRgb(outBranded, 345, 345);
    assert.ok(tl[2] > 90 && tl[0] < 50, `top-left stays blue: ${JSON.stringify(tl)}`);
    assert.ok(br[0] > 200 && br[1] > 200 && br[2] < 60, `watermark visible at bottom-right: ${JSON.stringify(br)}`);

    // 2. Explicit pixel crop
    const r2 = await h.video.image_edit({
      folder: 'Studio', path: 'base.png', crop: { x: 100, y: 50, width: 300, height: 200 }, output_name: 'cropped.jpg',
    });
    assert.equal(r2.width, 300);
    assert.equal(r2.height, 200);

    // 3. Rejects no-op, overwrite, and out-of-bounds crop
    await assert.rejects(() => h.video.image_edit({ folder: 'Studio', path: 'base.png', output_name: 'noop.png' }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
    await assert.rejects(() => h.video.image_edit({ folder: 'Studio', path: 'base.png', crop: '1:1', output_name: 'branded.png' }), (e) => e instanceof NodeError && e.code === 'EXISTS');
    await assert.rejects(() => h.video.image_edit({ folder: 'Studio', path: 'base.png', crop: { x: 700, y: 0, width: 200, height: 100 }, output_name: 'oob.png' }), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  } finally {
    h.cleanup();
  }
});

test('videoDescriptor instance exposes listActiveJobs() and cancelJob() without advertising them as tools', { skip: skipFfmpeg }, async () => {
  // Pace ffmpeg with -re so a 6s clip deterministically stays running long enough to inspect and cancel.
  const h = makeHarness({ inputArgs: ['-re'] });
  try {
    const dispatcher = createDispatcher({ host: [h.instance] });
    const toolNames = dispatcher.describeTools().map((t) => t.name);
    assert.ok(toolNames.includes('audio_extract'));
    assert.ok(toolNames.includes('video_reframe'));
    assert.ok(toolNames.includes('image_edit'));
    assert.ok(!toolNames.includes('listActiveJobs'), 'listActiveJobs is a host hook, not a tool');
    assert.ok(!toolNames.includes('cancelJob'), 'cancelJob is a host hook, not a tool');

    assert.deepEqual(h.instance.listActiveJobs(), []);
    makeRawVideo(path.join(h.root, 'slow.mp4'), { width: 320, height: 240, secs: 6, fps: 8 });

    const { jobId } = await h.video.video_reframe({
      folder: 'Studio', path: 'slow.mp4', aspect: '1:1', mode: 'crop', output_name: 'cancelled-out.mp4',
    });

    const active = h.instance.listActiveJobs();
    assert.equal(active.length, 1);
    assert.equal(active[0].jobId, jobId);
    assert.equal(active[0].kind, 'video_reframe');
    assert.equal(active[0].folder, 'Studio');
    assert.equal(active[0].output, 'cancelled-out.mp4');
    assert.equal(active[0].state, 'running');
    assert.equal(typeof active[0].progress, 'number');

    const cancelled = await h.instance.cancelJob(jobId);
    assert.equal(cancelled.job_id, jobId);
    assert.equal(cancelled.state, 'cancelled');
    assert.deepEqual(h.instance.listActiveJobs(), []);
  } finally {
    h.cleanup();
  }
});
