'use strict';
// Pure validation, sizing, bitrate, and ffmpeg filter-graph helpers for audio, video transform, and image tools.
const path = require('node:path');
const { NodeError } = require('./errors.cjs');

const AUDIO_OUT_EXT = ['.mp3', '.m4a', '.wav'];
const VIDEO_OUT_EXT = ['.mp4', '.mov', '.mkv'];
const IMAGE_EDIT_OUT_EXT = ['.jpg', '.jpeg', '.png', '.webp'];
const IMAGE_CONVERT_FORMATS = ['jpg', 'png', 'webp'];

// Standard crisp output dimensions expressed as (baseW, baseH) even-dimension increments * stdUnits.
// Every multiple preserves exact aspect ratio and even width/height for yuv420p/H.264.
const ASPECT_SPECS = Object.freeze({
  '9:16': Object.freeze({ rw: 9, rh: 16, baseW: 18, baseH: 32, stdUnits: 60 }),   // 1080x1920
  '16:9': Object.freeze({ rw: 16, rh: 9, baseW: 32, baseH: 18, stdUnits: 60 }),   // 1920x1080
  '1:1':  Object.freeze({ rw: 1, rh: 1, baseW: 2, baseH: 2, stdUnits: 540 }),     // 1080x1080
  '4:5':  Object.freeze({ rw: 4, rh: 5, baseW: 8, baseH: 10, stdUnits: 135 }),    // 1080x1350
});

const REFRAME_MODES = ['crop', 'blur_pad', 'pad'];
const WATERMARK_POSITIONS = ['bottom-right', 'bottom-left', 'top-right', 'top-left', 'center'];

function assertBareName(name, label = 'result') {
  if (typeof name !== 'string' || !name.trim()) {
    throw new NodeError('BAD_ARGUMENT', `Give a file name for the ${label}.`);
  }
  if (/[\\/]/.test(name) || name === '.' || name === '..' || /^[A-Za-z]:/.test(name) || name.includes('\0') || /[<>:"|?*]/.test(name)) {
    throw new NodeError('BAD_ARGUMENT', 'Give just a file name, not a path.');
  }
  return name;
}

function normalizeAudioFormat(format) {
  if (format === undefined || format === null || format === '') return null;
  const f = String(format).trim().toLowerCase().replace(/^\./, '');
  if (!['mp3', 'm4a', 'wav'].includes(f)) {
    throw new NodeError('BAD_ARGUMENT', 'format must be mp3, m4a, or wav.');
  }
  return f;
}

// Validate a bare audio output filename. Adds extension when missing. If explicitFormat is set, verifies agreement.
function checkAudioOutputName(name, explicitFormat, fallbackFormat = 'm4a') {
  assertBareName(name, 'audio file');
  const reqFmt = normalizeAudioFormat(explicitFormat);
  const ext = path.extname(name).toLowerCase();
  if (!ext) {
    const fmt = reqFmt || normalizeAudioFormat(fallbackFormat) || 'm4a';
    return { name: `${name}.${fmt}`, ext: `.${fmt}`, format: fmt };
  }
  if (!AUDIO_OUT_EXT.includes(ext)) {
    throw new NodeError('BAD_ARGUMENT', 'Use an audio file name ending in .mp3, .m4a, or .wav.');
  }
  const fmt = ext.slice(1);
  if (reqFmt && reqFmt !== fmt) {
    throw new NodeError('BAD_ARGUMENT', `output_name ends in .${fmt} which does not match format "${reqFmt}".`);
  }
  return { name, ext, format: fmt };
}

// Validate a bare output filename against an allowed list of extensions, adding defaultExt when missing.
function checkOutputNameWithExts(name, allowedExts, defaultExt) {
  assertBareName(name);
  const ext = path.extname(name).toLowerCase();
  if (!ext) return { name: name + defaultExt, ext: defaultExt };
  if (!allowedExts.includes(ext)) {
    throw new NodeError('BAD_ARGUMENT', `Use a file name ending in ${allowedExts.join(', ')}.`);
  }
  return { name, ext };
}

function normalizeImageFormat(format) {
  if (typeof format !== 'string' || !format.trim()) {
    throw new NodeError('BAD_ARGUMENT', 'Choose an output format: jpg, png, or webp.');
  }
  const raw = format.trim().toLowerCase().replace(/^\./, '');
  const fmt = raw === 'jpeg' ? 'jpg' : raw;
  if (!IMAGE_CONVERT_FORMATS.includes(fmt)) {
    throw new NodeError('BAD_ARGUMENT', 'format must be jpg, png, or webp.');
  }
  return fmt;
}

function checkImageConvertOutputName(name, format) {
  const fmt = normalizeImageFormat(format);
  assertBareName(name, 'image');
  const ext = path.extname(name).toLowerCase();
  if (!ext) return { name: `${name}.${fmt}`, ext: `.${fmt}`, format: fmt };
  const extNorm = ext === '.jpeg' ? 'jpg' : ext.slice(1);
  if (extNorm !== fmt) {
    throw new NodeError('BAD_ARGUMENT', `output_name ends in ${ext} which does not match format "${fmt}".`);
  }
  return { name, ext, format: fmt };
}

function checkImageEditOutputName(name, fallbackExt = '.jpg') {
  assertBareName(name, 'image');
  const safeFallback = IMAGE_EDIT_OUT_EXT.includes(fallbackExt) ? fallbackExt : '.jpg';
  const ext = path.extname(name).toLowerCase();
  if (!ext) {
    const fmt = safeFallback === '.jpeg' ? 'jpg' : safeFallback.slice(1);
    return { name: name + safeFallback, ext: safeFallback, format: fmt };
  }
  if (!IMAGE_EDIT_OUT_EXT.includes(ext)) {
    throw new NodeError('BAD_ARGUMENT', 'Use an image file name ending in .jpg, .jpeg, .png, or .webp.');
  }
  const fmt = ext === '.jpeg' ? 'jpg' : ext.slice(1);
  return { name, ext, format: fmt };
}

// Parse target LUFS loudness (default -16, clamped to -24..-10).
function parseTargetLufs(value) {
  if (value === undefined || value === null || value === '') return -16;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new NodeError('BAD_ARGUMENT', 'target_lufs must be a number between -24 and -10 (default -16).');
  const clamped = Math.max(-24, Math.min(-10, n));
  return Math.round(clamped * 10) / 10;
}

function buildLoudnormFilter(targetLufs) {
  return `loudnorm=I=${targetLufs}:TP=-1.5:LRA=11,aresample=48000`;
}

// Audio encoder flags matched to container extension.
function audioCodecArgsForExt(ext, { mp3Encoder = 'libmp3lame' } = {}) {
  switch (ext) {
    case '.mp3': return ['-c:a', mp3Encoder, '-b:a', '192k'];
    case '.m4a': return ['-c:a', 'aac', '-b:a', '192k'];
    case '.wav': return ['-c:a', 'pcm_s16le'];
    default: return ['-c:a', 'aac', '-b:a', '160k'];
  }
}

// Concat filter graph for 2+ audio files resampled to 48kHz stereo.
function buildAudioJoinGraph(count) {
  const parts = [];
  const labels = [];
  for (let i = 0; i < count; i++) {
    parts.push(`[${i}:a]aresample=48000,aformat=channel_layouts=stereo[a${i}]`);
    labels.push(`[a${i}]`);
  }
  parts.push(`${labels.join('')}concat=n=${count}:v=0:a=1[a]`);
  return parts.join(';');
}

// Compute crisp even output dimensions for video_reframe without wildly upscaling tiny sources.
function computeReframeDims(srcWidth, srcHeight, aspect) {
  const spec = ASPECT_SPECS[aspect];
  if (!spec) throw new NodeError('BAD_ARGUMENT', 'aspect must be one of: 9:16, 16:9, 1:1, 4:5.');
  const maxSrc = Math.max(Number(srcWidth) || 0, Number(srcHeight) || 0);
  const maxBase = Math.max(spec.baseW, spec.baseH);
  const minUnits = Math.max(1, Math.ceil(64 / Math.min(spec.baseW, spec.baseH)));
  let units = spec.stdUnits;
  if (maxSrc > 0) {
    const capLong = maxSrc * 2;
    units = Math.max(minUnits, Math.min(spec.stdUnits, Math.round(capLong / maxBase)));
  }
  return { width: units * spec.baseW, height: units * spec.baseH };
}

function parseReframeMode(mode) {
  if (mode === undefined || mode === null || mode === '') return 'crop';
  const m = String(mode).trim().toLowerCase();
  if (!REFRAME_MODES.includes(m)) throw new NodeError('BAD_ARGUMENT', 'mode must be crop, blur_pad, or pad.');
  return m;
}

// Build either a simple -vf string (crop/pad) or a -filter_complex graph (blur_pad using LGPL gblur).
function buildReframeFilter(width, height, mode) {
  if (mode === 'crop') {
    return {
      complex: false,
      filter: `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,format=yuv420p`,
    };
  }
  if (mode === 'pad') {
    return {
      complex: false,
      filter: `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p`,
    };
  }
  // blur_pad: downscale background to 1/4 res before gblur (LGPL) then scale back up for fast smooth bokeh.
  const bw = Math.max(16, Math.floor(width / 8) * 2);
  const bh = Math.max(16, Math.floor(height / 8) * 2);
  return {
    complex: true,
    filter: `[0:v]split=2[bg][fg];[bg]scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},gblur=sigma=6,scale=${width}:${height},setsar=1[bgb];[fg]scale=${width}:${height}:force_original_aspect_ratio=decrease,setsar=1[fgc];[bgb][fgc]overlay=(W-w)/2:(H-h)/2,format=yuv420p[v]`,
  };
}

// Compute exact video & audio bitrate + automatic downscale height to fit <= target_mb.
function computeCompressPlan({ targetMb, durationSec, srcWidth, srcHeight, hasAudio, maxHeight }) {
  const mb = Number(targetMb);
  if (!Number.isFinite(mb) || mb < 0.5 || mb > 500) {
    throw new NodeError('BAD_ARGUMENT', 'target_mb must be a number between 0.5 and 500.');
  }
  let maxH = null;
  if (maxHeight !== undefined && maxHeight !== null && maxHeight !== '') {
    const h = Number(maxHeight);
    if (!Number.isFinite(h) || h < 144 || h > 2160) {
      throw new NodeError('BAD_ARGUMENT', 'max_height must be between 144 and 2160.');
    }
    maxH = Math.floor(h / 2) * 2;
  }
  const dur = Number(durationSec);
  if (!Number.isFinite(dur) || dur <= 0) {
    throw new NodeError('BAD_ARGUMENT', 'Could not determine the duration of that video.');
  }
  const totalKbps = (mb * 8192 * 0.92) / dur;
  let audioKbps = 0;
  if (hasAudio) {
    if (totalKbps >= 600) audioKbps = 128;
    else if (totalKbps >= 250) audioKbps = 96;
    else if (totalKbps >= 110) audioKbps = 64;
    else audioKbps = 32;
  }
  const rawVideoKbps = Math.floor(totalKbps - audioKbps);
  const videoKbps = Math.max(40, Math.min(25000, rawVideoKbps));

  let targetHeight = Number(srcHeight) || 720;
  if (maxH !== null && targetHeight > maxH) targetHeight = maxH;
  // Automatically step down resolution if bitrate would starve high-res encoding.
  if (videoKbps < 1500 && targetHeight > 720) targetHeight = 720;
  if (videoKbps < 700 && targetHeight > 540) targetHeight = 540;
  if (videoKbps < 350 && targetHeight > 360) targetHeight = 360;
  targetHeight = Math.max(144, Math.floor(targetHeight / 2) * 2);

  const needsScale = Number(srcHeight) > 0 && targetHeight < Number(srcHeight);
  return {
    totalKbps: Math.round(totalKbps),
    videoKbps,
    audioKbps,
    targetHeight: needsScale ? targetHeight : (Number(srcHeight) || targetHeight),
    scaleFilter: needsScale ? `scale=-2:${targetHeight}` : null,
  };
}

function videoBitrateArgs(encoder, videoKbps) {
  const maxrate = Math.max(videoKbps + 20, Math.round(videoKbps * 1.1));
  const bufsize = Math.max(videoKbps * 2, 200);
  switch (encoder) {
    case 'libx264':
      return ['-c:v', 'libx264', '-b:v', `${videoKbps}k`, '-maxrate', `${maxrate}k`, '-bufsize', `${bufsize}k`, '-preset', 'veryfast', '-pix_fmt', 'yuv420p'];
    case 'h264_mf':
      return ['-c:v', 'h264_mf', '-rate_control', 'cbr', '-b:v', `${videoKbps}k`, '-maxrate', `${maxrate}k`, '-bufsize', `${bufsize}k`, '-pix_fmt', 'yuv420p'];
    case 'libopenh264':
      return ['-c:v', 'libopenh264', '-rc_mode', 'bitrate', '-b:v', `${videoKbps}k`, '-maxrate', `${maxrate}k`, '-bufsize', `${bufsize}k`, '-pix_fmt', 'yuv420p'];
    case 'mpeg4':
      return ['-c:v', 'mpeg4', '-b:v', `${videoKbps}k`, '-maxrate', `${maxrate}k`, '-bufsize', `${bufsize}k`, '-pix_fmt', 'yuv420p'];
    default:
      return ['-c:v', encoder, '-b:v', `${videoKbps}k`, '-maxrate', `${maxrate}k`, '-bufsize', `${bufsize}k`, '-pix_fmt', 'yuv420p'];
  }
}

// Chain atempo filters so every stage stays within [0.5, 2.0] (compatible with all ffmpeg builds).
function buildAtempoChain(speed) {
  const stages = [];
  let rem = speed;
  while (rem < 0.5 - 1e-9) {
    stages.push('atempo=0.5');
    rem /= 0.5;
  }
  while (rem > 2.0 + 1e-9) {
    stages.push('atempo=2');
    rem /= 2.0;
  }
  if (Math.abs(rem - 1) > 1e-6) {
    stages.push(`atempo=${Math.round(rem * 10000) / 10000}`);
  }
  return stages;
}

// Validate video_transform parameters and build vf/af filter strings + expected output duration.
function parseAndBuildTransform({ speed, rotate, fade_in, fade_out, durationSec, hasAudio }) {
  const hasSpeed = speed !== undefined && speed !== null && speed !== '';
  const hasRotate = rotate !== undefined && rotate !== null && rotate !== '';
  const hasFadeIn = fade_in !== undefined && fade_in !== null && fade_in !== '';
  const hasFadeOut = fade_out !== undefined && fade_out !== null && fade_out !== '';
  if (!hasSpeed && !hasRotate && !hasFadeIn && !hasFadeOut) {
    throw new NodeError('BAD_ARGUMENT', 'Specify at least one transform: speed, rotate, fade_in, or fade_out.');
  }

  let speedVal = null;
  if (hasSpeed) {
    const n = Number(speed);
    if (!Number.isFinite(n) || n < 0.25 || n > 4.0) {
      throw new NodeError('BAD_ARGUMENT', 'speed must be a number between 0.25 and 4.0.');
    }
    speedVal = Math.round(n * 10000) / 10000;
  }

  let rotateVal = null;
  if (hasRotate) {
    const r = Number(rotate);
    if (![90, 180, 270].includes(r)) {
      throw new NodeError('BAD_ARGUMENT', 'rotate must be 90, 180, or 270 (clockwise degrees).');
    }
    rotateVal = r;
  }

  let fadeInVal = 0;
  if (hasFadeIn) {
    const n = Number(fade_in);
    if (!Number.isFinite(n) || n < 0 || n > 10) {
      throw new NodeError('BAD_ARGUMENT', 'fade_in must be between 0 and 10 seconds.');
    }
    fadeInVal = Math.round(n * 1000) / 1000;
  }

  let fadeOutVal = 0;
  if (hasFadeOut) {
    const n = Number(fade_out);
    if (!Number.isFinite(n) || n < 0 || n > 10) {
      throw new NodeError('BAD_ARGUMENT', 'fade_out must be between 0 and 10 seconds.');
    }
    fadeOutVal = Math.round(n * 1000) / 1000;
  }

  const dur = Number(durationSec) || 0;
  const outDuration = dur > 0 ? dur / (speedVal || 1) : 0;

  const vf = [];
  if (rotateVal === 90) vf.push('transpose=1');
  else if (rotateVal === 180) vf.push('transpose=1,transpose=1');
  else if (rotateVal === 270) vf.push('transpose=2');

  if (speedVal !== null && Math.abs(speedVal - 1) > 1e-6) {
    vf.push(`setpts=PTS/${speedVal}`);
  }
  if (fadeInVal > 0) {
    vf.push(`fade=t=in:st=0:d=${fadeInVal}`);
  }
  if (fadeOutVal > 0) {
    const fadeStart = Math.max(0, Math.round((outDuration - fadeOutVal) * 1000) / 1000);
    vf.push(`fade=t=out:st=${fadeStart}:d=${fadeOutVal}`);
  }

  const af = [];
  if (hasAudio) {
    if (speedVal !== null && Math.abs(speedVal - 1) > 1e-6) {
      af.push(...buildAtempoChain(speedVal));
    }
    if (fadeInVal > 0) {
      af.push(`afade=t=in:st=0:d=${fadeInVal}`);
    }
    if (fadeOutVal > 0) {
      const fadeStart = Math.max(0, Math.round((outDuration - fadeOutVal) * 1000) / 1000);
      af.push(`afade=t=out:st=${fadeStart}:d=${fadeOutVal}`);
    }
  }

  if (!vf.length && !af.length) {
    throw new NodeError('BAD_ARGUMENT', 'Specify at least one effective transform: speed (not 1), rotate (90/180/270), fade_in (> 0), or fade_out (> 0).');
  }

  return {
    vf: vf.length ? vf.join(',') : null,
    af: af.length ? af.join(',') : null,
    outDuration,
  };
}

function parseImageQuality(quality, def = 85) {
  if (quality === undefined || quality === null || quality === '') return def;
  const n = Number(quality);
  if (!Number.isFinite(n) || n < 1 || n > 100) {
    throw new NodeError('BAD_ARGUMENT', 'quality must be a number between 1 and 100.');
  }
  return Math.round(n);
}

function imageEncoderArgs(format, quality) {
  if (format === 'jpg') {
    const q = Math.max(2, Math.min(31, Math.round(31 - ((quality - 1) / 99) * 29)));
    return ['-c:v', 'mjpeg', '-q:v', String(q)];
  }
  if (format === 'png') {
    return ['-c:v', 'png', '-compression_level', '6'];
  }
  return ['-c:v', 'libwebp', '-quality', String(quality)];
}

// Compute crop rectangle for image_edit: accepts aspect string ('1:1'|'16:9'|'9:16'|'4:5') or { x, y, width, height }.
function resolveImageCrop(crop, srcW, srcH) {
  if (crop === undefined || crop === null) return null;
  if (typeof crop === 'string') {
    const spec = ASPECT_SPECS[crop.trim()];
    if (!spec) throw new NodeError('BAD_ARGUMENT', 'crop aspect must be one of: 1:1, 16:9, 9:16, 4:5.');
    if (!srcW || !srcH) throw new NodeError('BAD_ARGUMENT', 'Could not read image dimensions for aspect crop.');
    let cw; let ch;
    if (srcW / srcH > spec.rw / spec.rh) {
      ch = srcH;
      cw = Math.max(1, Math.floor((srcH * spec.rw) / spec.rh));
    } else {
      cw = srcW;
      ch = Math.max(1, Math.floor((srcW * spec.rh) / spec.rw));
    }
    const cx = Math.max(0, Math.floor((srcW - cw) / 2));
    const cy = Math.max(0, Math.floor((srcH - ch) / 2));
    return { x: cx, y: cy, width: cw, height: ch, filter: `crop=${cw}:${ch}:${cx}:${cy}` };
  }
  if (typeof crop === 'object' && !Array.isArray(crop)) {
    const x = Math.round(Number(crop.x));
    const y = Math.round(Number(crop.y));
    const width = Math.round(Number(crop.width));
    const height = Math.round(Number(crop.height));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
      throw new NodeError('BAD_ARGUMENT', 'crop must have numeric x, y, width, and height.');
    }
    if (x < 0 || y < 0 || width <= 0 || height <= 0) {
      throw new NodeError('BAD_ARGUMENT', 'crop x and y must be >= 0, and width and height must be > 0.');
    }
    if (srcW && srcH && (x + width > srcW || y + height > srcH)) {
      throw new NodeError('BAD_ARGUMENT', `crop region (${x},${y} ${width}x${height}) exceeds image size (${srcW}x${srcH}).`);
    }
    return { x, y, width, height, filter: `crop=${width}:${height}:${x}:${y}` };
  }
  throw new NodeError('BAD_ARGUMENT', 'crop must be an aspect string (1:1, 16:9, 9:16, 4:5) or { x, y, width, height }.');
}

// Build resize filter for image_edit preserving aspect ratio, and estimate resulting dimensions.
function resolveImageResize(resize, curW, curH) {
  if (resize === undefined || resize === null) return null;
  if (typeof resize !== 'object' || Array.isArray(resize)) {
    throw new NodeError('BAD_ARGUMENT', 'resize must be an object with width, height, or max_dim.');
  }
  const hasW = resize.width !== undefined && resize.width !== null && resize.width !== '';
  const hasH = resize.height !== undefined && resize.height !== null && resize.height !== '';
  const hasMax = resize.max_dim !== undefined && resize.max_dim !== null && resize.max_dim !== '';
  if (!hasW && !hasH && !hasMax) {
    throw new NodeError('BAD_ARGUMENT', 'resize must specify width, height, or max_dim.');
  }
  const checkPos = (v, lbl) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 1 || n > 16384) {
      throw new NodeError('BAD_ARGUMENT', `resize.${lbl} must be between 1 and 16384.`);
    }
    return Math.round(n);
  };
  if (hasMax) {
    const maxDim = checkPos(resize.max_dim, 'max_dim');
    let outW = curW; let outH = curH;
    if (curW && curH && Math.max(curW, curH) > maxDim) {
      const s = maxDim / Math.max(curW, curH);
      outW = Math.max(1, Math.round(curW * s));
      outH = Math.max(1, Math.round(curH * s));
    }
    return {
      filter: `scale='min(iw,${maxDim})':'min(ih,${maxDim})':force_original_aspect_ratio=decrease`,
      estWidth: outW,
      estHeight: outH,
    };
  }
  const w = hasW ? checkPos(resize.width, 'width') : null;
  const h = hasH ? checkPos(resize.height, 'height') : null;
  if (w !== null && h !== null) {
    let outW = w; let outH = h;
    if (curW && curH) {
      const s = Math.min(w / curW, h / curH);
      outW = Math.max(1, Math.round(curW * s));
      outH = Math.max(1, Math.round(curH * s));
    }
    return { filter: `scale=${w}:${h}:force_original_aspect_ratio=decrease`, estWidth: outW, estHeight: outH };
  }
  if (w !== null) {
    const outH = curW && curH ? Math.max(1, Math.round((curH * w) / curW)) : curH;
    return { filter: `scale=${w}:-1`, estWidth: w, estHeight: outH };
  }
  const outW = curW && curH ? Math.max(1, Math.round((curW * h) / curH)) : curW;
  return { filter: `scale=-1:${h}`, estWidth: outW, estHeight: h };
}

function watermarkOverlayCoords(position) {
  const pos = position === undefined || position === null || position === ''
    ? 'bottom-right'
    : String(position).trim().toLowerCase();
  if (!WATERMARK_POSITIONS.includes(pos)) {
    throw new NodeError('BAD_ARGUMENT', `watermark_position must be one of: ${WATERMARK_POSITIONS.join(', ')}.`);
  }
  switch (pos) {
    case 'bottom-right': return { pos, expr: 'x=max(0\\,W-w-24):y=max(0\\,H-h-24)' };
    case 'bottom-left':  return { pos, expr: 'x=min(24\\,max(0\\,W-w)):y=max(0\\,H-h-24)' };
    case 'top-right':    return { pos, expr: 'x=max(0\\,W-w-24):y=min(24\\,max(0\\,H-h))' };
    case 'top-left':     return { pos, expr: 'x=min(24\\,max(0\\,W-w)):y=min(24\\,max(0\\,H-h))' };
    case 'center':       return { pos, expr: 'x=(W-w)/2:y=(H-h)/2' };
  }
}

module.exports = {
  AUDIO_OUT_EXT,
  VIDEO_OUT_EXT,
  IMAGE_EDIT_OUT_EXT,
  IMAGE_CONVERT_FORMATS,
  ASPECT_SPECS,
  REFRAME_MODES,
  WATERMARK_POSITIONS,
  assertBareName,
  normalizeAudioFormat,
  checkAudioOutputName,
  checkOutputNameWithExts,
  normalizeImageFormat,
  checkImageConvertOutputName,
  checkImageEditOutputName,
  parseTargetLufs,
  buildLoudnormFilter,
  audioCodecArgsForExt,
  buildAudioJoinGraph,
  computeReframeDims,
  parseReframeMode,
  buildReframeFilter,
  computeCompressPlan,
  videoBitrateArgs,
  buildAtempoChain,
  parseAndBuildTransform,
  parseImageQuality,
  imageEncoderArgs,
  resolveImageCrop,
  resolveImageResize,
  watermarkOverlayCoords,
};
