'use strict';
// NLC Node "video" module (piece Q2): thin execFile/spawn wrappers over the bundled ffmpeg (Q1).
// Command shapes follow ffmpeg-mcp-lite (MIT: trim, merge, burn subtitles, compress, info); the NarratedExplainerVideo
// pitfalls are applied (forward slashes + escaped drive colon in filter graphs, exact frame handling by re-encoding).
// Every tool resolves inputs/outputs through pathGuard (inside a grant only), never overwrites, and long work runs as a job.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { NodeError } = require('../errors.cjs');
const checks = require('../video-checks.cjs');
const media = require('../media-helpers.cjs');

const REPAIR = 'The video tools need repair. Reinstall NLC Node.';
const PROXY_HEIGHTS = { '720p': 720, '540p': 540, '360p': 360 };
const OUT_EXT = ['.mp4', '.mov', '.mkv'];
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.heic', '.heif', '.tif', '.tiff'];
const IMAGE_OUT_EXT = ['.jpg', '.jpeg'];
const MAX_IMAGE_BYTES = 500 * 1024;
const MAX_RUNNING = 2;

// ---------- CPU cap (piece V2) ----------
// The complaint that ffmpeg hogged the machine. Every ffmpeg this module starts for work (not the instant probes) gets
// (1) a thread limit: default = half the cores, at least 1; set `threads` when creating the module to change it, and
// (2) a lower operating-system priority (below normal / nice +10), set right after the process starts; set `priority`
// (an os.constants.priority value) to change it.
const cores = () => (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);
function defaultThreads(n = cores()) { return Math.max(1, Math.floor(n / 2)); }
// The reel tools never take more than ONE core and run at a lower priority, so the owner's computer stays usable while a reel
// is made. (ffmpeg's -threads 1 still leaves its reader, filter and writer threads running side by side, about 1.4 cores, which
// is why the single core is set on the process itself.) Priority works everywhere; the single core is set on Windows right
// after the program starts: its last core, the one the system uses least. Best effort: never a reason to refuse the work.
function limitToOneCore(child, platform = process.platform) {
  try { if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort */ }
  if (platform !== 'win32' || !child.pid) return;
  const mask = 2 ** Math.min(cores(), 52) / 2; // the last core
  try {
    // fixed text plus two numbers (the process id and the core mask); nothing the agent writes reaches it
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', `(Get-Process -Id ${Number(child.pid)}).ProcessorAffinity = ${Number(mask)}`], { windowsHide: true, timeout: 15000 }, () => {});
  } catch { /* best effort */ }
}
// -threads once for the decoder (global, before the inputs) and once just before the output for the encoder; filters too.
function capArgs(args, threads) {
  if (!args.length) return args;
  const last = args.length - 1;
  return ['-threads', String(threads), '-filter_threads', String(threads), ...args.slice(0, last), '-threads', String(threads), args[last]];
}

// ---------- pure helpers (exported for tests) ----------

// Escape a file path for use as the value of subtitles=filename='...' inside an ffmpeg filter graph.
// Backslashes become forward slashes (Windows), the drive colon and every other ':' get a backslash, quotes are re-opened safely.
function escapeFilterPath(p) {
  return "'" + String(p).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\\\\\''") + "'";
}
function buildSubtitlesFilter(srtPath) {
  return `subtitles=filename=${escapeFilterPath(srtPath)}:force_style='FontSize=24,Outline=2,MarginV=30'`;
}

// "90", 90, "1:30", "01:30:05.5" -> seconds; anything else -> null.
function parseTime(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s);
  if (!m) return null;
  return (m[1] ? parseInt(m[1], 10) * 3600 : 0) + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
}

// Output file name: a bare name only. Adds .mp4 when no extension is given.
function checkOutputName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new NodeError('BAD_ARGUMENT', 'Give a file name for the result.');
  if (/[\\/]/.test(name) || name === '.' || name === '..' || /^[A-Za-z]:/.test(name) || name.includes('\0') || /[<>:"|?*]/.test(name)) {
    throw new NodeError('BAD_ARGUMENT', 'Give just a file name, not a path.');
  }
  const ext = path.extname(name).toLowerCase();
  if (!ext) return name + '.mp4';
  if (!OUT_EXT.includes(ext)) throw new NodeError('BAD_ARGUMENT', 'Use a file name ending in .mp4, .mov or .mkv.');
  return name;
}

// Clamps a positive numeric parameter to [min, max], returning def when omitted.
function parseClampedInt(value, def, min, max, label) {
  if (value === undefined || value === null || value === '') return def;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new NodeError('BAD_ARGUMENT', `${label} must be a positive number (between ${min} and ${max}).`);
  return Math.max(min, Math.min(max, Math.round(n)));
}

// Output file name for a saved JPEG contact sheet: bare name only; adds .jpg when no extension is given.
function checkImageOutputName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new NodeError('BAD_ARGUMENT', 'Give a file name for the contact sheet.');
  if (/[\\/]/.test(name) || name === '.' || name === '..' || /^[A-Za-z]:/.test(name) || name.includes('\0') || /[<>:"|?*]/.test(name)) {
    throw new NodeError('BAD_ARGUMENT', 'Give just a file name, not a path.');
  }
  const ext = path.extname(name).toLowerCase();
  if (!ext) return name + '.jpg';
  if (!IMAGE_OUT_EXT.includes(ext)) throw new NodeError('BAD_ARGUMENT', 'Use a file name ending in .jpg or .jpeg.');
  return name;
}

// Format seconds as MM:SS (or H:MM:SS for clips >= 1 hour).
function formatTimestamp(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad2 = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${pad2(m)}:${pad2(r)}` : `${pad2(m)}:${pad2(r)}`;
}

// Pick `count` evenly spaced midpoint timestamps inside [start, end], kept slightly before EOF so fast -ss lands on a real frame.
function sampleTimestamps(start, end, count) {
  const span = Math.max(0, end - start);
  const maxSafe = span > 0.1 ? end - 0.05 : end;
  const out = [];
  for (let i = 0; i < count; i++) {
    const raw = start + ((i + 0.5) / count) * span;
    const clamped = Math.max(start, Math.min(maxSafe, raw));
    out.push(Math.round(clamped * 1000) / 1000);
  }
  return out;
}

// Parse width and height directly from a JPEG buffer's SOF marker (instant, zero extra process).
function jpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    while (i < buf.length && buf[i] === 0xff) i++;
    if (i >= buf.length) break;
    const marker = buf[i++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone
    if (i + 1 >= buf.length) break;
    const len = buf.readUInt16BE(i);
    if (len < 2 || i + len > buf.length) break;
    const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
    if (isSof && len >= 7 && i + 7 <= buf.length) {
      return { height: buf.readUInt16BE(i + 3), width: buf.readUInt16BE(i + 5) };
    }
    i += len;
  }
  return null;
}

function escapeDrawtext(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function findSystemFont(platform = process.platform, exists = fs.existsSync) {
  const candidates = platform === 'darwin'
    ? ['/System/Library/Fonts/Helvetica.ttc', '/System/Library/Fonts/Supplemental/Arial.ttf', '/Library/Fonts/Arial.ttf']
    : platform === 'win32'
      ? ['C:/Windows/Fonts/arial.ttf', 'C:/Windows/Fonts/segoeui.ttf', 'C:/Windows/Fonts/tahoma.ttf']
      : ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf'];
  return candidates.find((p) => { try { return exists(p); } catch { return false; } }) || null;
}

// Runs render({ q, dim }) starting at quality q=4 (~80) and steps down quality/size until <= maxBytes.
async function encodeJpegUnderLimit(render, { maxDim, maxBytes = MAX_IMAGE_BYTES } = {}) {
  const steps = [
    { q: 4, scale: 1 },
    { q: 7, scale: 1 },
    { q: 11, scale: 1 },
    { q: 16, scale: 1 },
    { q: 12, scale: 0.75 },
    { q: 18, scale: 0.6 },
    { q: 24, scale: 0.45 },
  ];
  let last = null;
  for (const step of steps) {
    const dim = Math.max(128, Math.round(maxDim * step.scale));
    const buf = await render({ q: step.q, dim });
    last = buf;
    if (buf && buf.length <= maxBytes) return buf;
  }
  return last;
}

// Choose a video encoder from the `ffmpeg -encoders` listing. LGPL builds have no libx264, so fall back to the OS encoder.
const DEFAULT_ENCODER_ORDER = ['libx264', 'h264_videotoolbox', 'h264_mf', 'libopenh264', 'mpeg4'];
function pickEncoder(listing, order = DEFAULT_ENCODER_ORDER) {
  const have = new Set();
  for (const line of String(listing).split(/\r?\n/)) {
    const m = /^\s*V\S*\s+(\S+)/.exec(line);
    if (m) have.add(m[1]);
  }
  return order.find((e) => have.has(e)) || null;
}
function videoArgs(enc, kind) {
  const bitrate = kind === 'proxy' ? '2500k' : '8M';
  switch (enc) {
    case 'libx264': return ['-c:v', 'libx264', '-crf', kind === 'proxy' ? '24' : '20', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'];
    case 'mpeg4': return ['-c:v', 'mpeg4', '-q:v', kind === 'proxy' ? '5' : '3', '-pix_fmt', 'yuv420p'];
    default: return ['-c:v', enc, '-b:v', bitrate, '-pix_fmt', 'yuv420p']; // h264_videotoolbox, h264_mf, libopenh264
  }
}
const AUDIO_ARGS = ['-c:a', 'aac', '-b:a', '160k'];

function lastLines(text, n = 10) {
  return String(text).replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean).slice(-n).join('\n');
}
function failure(stderr) {
  const tail = lastLines(stderr);
  return new NodeError('FFMPEG_FAILED', 'The video tool could not finish. ffmpeg said:\n' + (tail || 'It stopped without a message.'));
}
function runFile(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) return reject(err.code === 'ENOENT' ? new NodeError('FFMPEG_MISSING', REPAIR) : failure(stderr || err.message));
      resolve(String(stdout));
    });
  });
}
const posixDirname = (rel) => { const d = path.posix.dirname(String(rel).replace(/\\/g, '/')); return d === '.' ? '' : d; };

function summariseProbe(j) {
  const v = (j.streams || []).find((s) => s.codec_type === 'video');
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  const fr = v && (v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v.r_frame_rate);
  let fps = null;
  if (fr) { const [n, d] = fr.split('/').map(Number); fps = d ? Math.round((n / d) * 1000) / 1000 : n; }
  return {
    duration: j.format && j.format.duration ? Math.round(parseFloat(j.format.duration) * 1000) / 1000 : null,
    width: v ? v.width : null, height: v ? v.height : null, fps,
    video_codec: v ? v.codec_name : null, audio_codec: a ? a.codec_name : null, has_audio: !!a, audio_channels: a && a.channels ? a.channels : null,
    size_bytes: j.format && j.format.size ? Number(j.format.size) : null,
    format: j.format ? j.format.format_name : null,
    _raw: { fr, v, a },
  };
}

// target_fps: 30, "30", "30 fps", 30.0 -> 30; only 30, 48 and 60 are offered.
function parseTargetFps(v) {
  if (v === undefined || v === null || v === '') return 30;
  const n = Number(String(v).toLowerCase().replace(/\s*fps$/, '').trim());
  if (![30, 48, 60].includes(n)) throw new NodeError('BAD_ARGUMENT', 'target_fps must be 30, 48 or 60.');
  return n;
}
const QUALITY_ALIASES = { fast: 'fast', quick: 'fast', draft: 'fast', low: 'fast', good: 'good', best: 'good', high: 'good', better: 'good', slow: 'good', quality: 'good' };
function parseQuality(v) {
  if (v === undefined || v === null || v === '') return 'fast';
  const q = QUALITY_ALIASES[String(v).trim().toLowerCase()];
  if (!q) throw new NodeError('BAD_ARGUMENT', 'quality must be fast or good.');
  return q;
}

// ---------- dead air and music (reel tools) ----------

// ffmpeg silencedetect log -> [{start, end}] (a silence that runs to the end of the file has end = duration).
function parseSilences(log, duration) {
  const out = []; let open = null;
  for (const line of String(log).split(/\r?\n/)) {
    const a = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (a) { open = Math.max(0, parseFloat(a[1])); continue; }
    const b = /silence_end:\s*(-?[\d.]+)/.exec(line);
    if (b && open !== null) { out.push({ start: open, end: parseFloat(b[1]) }); open = null; }
  }
  if (open !== null && duration > open) out.push({ start: open, end: duration });
  return out;
}
// Silences -> the stretches to keep. Every silence longer than minSilence is cut, leaving `pad` seconds of room on each side
// so words are not clipped. Stretches shorter than 0.05 s are dropped.
function keepSegments(silences, duration, { minSilence = 0.5, pad = 0.12 } = {}) {
  const cuts = [];
  for (const s of silences) {
    if (s.end - s.start < minSilence) continue;
    const a = s.start === 0 ? 0 : s.start + pad;
    const b = s.end >= duration ? duration : s.end - pad;
    if (b - a > 0.02) cuts.push({ start: a, end: b });
  }
  const keep = []; let at = 0;
  for (const c of cuts) { if (c.start - at > 0.05) keep.push({ start: at, end: c.start }); at = Math.max(at, c.end); }
  if (duration - at > 0.05) keep.push({ start: at, end: duration });
  return { keep, cut: cuts, removed: Math.round(cuts.reduce((n, c) => n + (c.end - c.start), 0) * 1000) / 1000 };
}
const f3 = (n) => (Math.round(n * 1000) / 1000).toString();
function cutFilterScript(keep, hasV) {
  const parts = [];
  keep.forEach((k, i) => {
    if (hasV) parts.push(`[0:v]trim=start=${f3(k.start)}:end=${f3(k.end)},setpts=PTS-STARTPTS[v${i}]`);
    parts.push(`[0:a]atrim=start=${f3(k.start)}:end=${f3(k.end)},asetpts=PTS-STARTPTS[a${i}]`);
  });
  const inputs = keep.map((_, i) => (hasV ? `[v${i}][a${i}]` : `[a${i}]`)).join('');
  parts.push(`${inputs}concat=n=${keep.length}:v=${hasV ? 1 : 0}:a=1${hasV ? '[v][a]' : '[a]'}`);
  return parts.join(';\n');
}
// Music volume: 0.01 to 1 as a number, or "-18dB" style. Default 0.18 (about -15 dB under the speech).
function parseMusicVolume(v) {
  if (v === undefined || v === null || v === '') return 0.18;
  const s = String(v).trim().toLowerCase();
  const db = /^(-?\d+(?:\.\d+)?)\s*db$/.exec(s);
  const n = db ? Math.pow(10, parseFloat(db[1]) / 20) : Number(s);
  if (!Number.isFinite(n) || n < 0.01 || n > 1) throw new NodeError('BAD_ARGUMENT', 'music_volume must be between 0.01 and 1 (like 0.18), or in decibels like -15dB.');
  return Math.round(n * 1000) / 1000;
}
// Speech stays clear: the music is set to `vol`, and while the speech is loud the music is pushed down further (sidechain ducking).
function musicMixGraph(vol, duck, speechChannels) {
  // Both sides take the speech's own layout (mono stays mono, anything else is stereo): mixing a mono music file with a stereo
  // video must not turn the reel's sound mono, and a mono voice must not lose 3 dB to an upmix.
  const st = 'aresample=44100,aformat=channel_layouts=' + (Number(speechChannels) === 1 ? 'mono' : 'stereo');
  const base = `[1:a]volume=${vol},${st}[m]`;
  if (!duck) return `${base};[0:a]${st}[s];[s][m]amix=inputs=2:duration=first:normalize=0[a]`;
  return `${base};[0:a]${st},asplit=2[s][sc];[m][sc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=350[d];[s][d]amix=inputs=2:duration=first:normalize=0[a]`;
}

// ---------- module ----------

function createVideoRuntime({ pathGuard, resolveFfmpeg, nodeDir, encoderOrder = DEFAULT_ENCODER_ORDER, inputArgs = [], threads = defaultThreads(), priority = os.constants.priority.PRIORITY_BELOW_NORMAL } = {}) {
  if (!pathGuard || typeof resolveFfmpeg !== 'function') throw new Error('video module needs pathGuard and resolveFfmpeg');
  const jobs = new Map();
  let bin = null; // { ffmpeg, ffprobe, encoder, mp3Encoder }

  async function tools() {
    if (bin) return bin;
    const r = resolveFfmpeg({ nodeDir }); // throws NodeError FFMPEG_MISSING
    const listing = await runFile(r.ffmpeg, ['-hide_banner', '-encoders']);
    let encoder = pickEncoder(listing, encoderOrder);
    if (!encoder) throw new NodeError('FFMPEG_MISSING', REPAIR);
    const mp3Encoder = /\s+A\S*\s+libmp3lame\b/.test(listing) ? 'libmp3lame'
      : /\s+A\S*\s+mp3_mf\b/.test(listing) ? 'mp3_mf' : 'libmp3lame';
    // An encoder can be listed and still not start (VideoToolbox inside a virtual machine, NVENC with no graphics card):
    // try each listed one on a tiny clip and keep the first that really works. If none does, keep the first listed.
    const listed = encoderOrder.filter((e) => pickEncoder(listing, [e]));
    if (listed.length > 1) {
      for (const e of listed) {
        const ok = await runFile(r.ffmpeg, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=128x72:r=10:d=0.5', '-frames:v', '3', ...videoArgs(e, 'proxy'), '-f', 'null', '-']).then(() => true, () => false);
        if (ok) { encoder = e; break; }
      }
    }
    bin = { ffmpeg: r.ffmpeg, ffprobe: r.ffprobe, encoder, mp3Encoder };
    return bin;
  }
  function spawnCapped(file, args, limit) {
    const child = spawn(file, capArgs(args, limit ? Math.min(limit, threads) : threads), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try { if (child.pid) os.setPriority(child.pid, priority); } catch { /* the cap is best effort, never a failure */ }
    if (limit === 1) limitToOneCore(child);
    return child;
  }
  async function guarded(fn) { // a vanished binary clears the cache so the next call re-checks
    try { return await fn(); } catch (e) { if (e && e.code === 'FFMPEG_MISSING') bin = null; throw e; }
  }
  async function input(folder, rel) {
    try { return await pathGuard.resolve(folder, rel, { intent: 'read' }); }
    catch (e) { if (e instanceof NodeError && e.code === 'NOT_FOUND' && !String(e.message).includes(String(rel))) throw new NodeError('NOT_FOUND', `${rel} was not found.`); throw e; }
  }
  async function probe(file) {
    const t = await tools();
    const out = await runFile(t.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
    return summariseProbe(JSON.parse(out));
  }
  async function outputFileNamed(folder, nearRel, name) {
    const rel = path.posix.join(posixDirname(nearRel), name);
    const r = await pathGuard.resolve(folder, rel, { intent: 'create' });
    if (fs.existsSync(r.realPath) || [...jobs.values()].some((j) => j.state === 'running' && j.finalPath === r.realPath)) {
      throw new NodeError('EXISTS', `${name} already exists. Use mode overwrite or pick another name.`);
    }
    return { realPath: r.realPath, rel, name };
  }
  async function outputFile(folder, nearRel, outputName) {
    return outputFileNamed(folder, nearRel, checkOutputName(outputName));
  }
  const hasRealVideo = (info) => !!(info && info.width !== null && !(info._raw && info._raw.v && info._raw.v.disposition && info._raw.v.disposition.attached_pic === 1));
  const audioCopyOk = (info, outRealPath) => ['aac', 'mp3', 'ac3', 'eac3', 'alac'].includes(info.audio_codec) || path.extname(outRealPath).toLowerCase() === '.mkv';

  function startJob({ kind, folder, outRel, finalPath, partialPath, isDir, totalSec, args, prepare, threads: limit }) {
    if ([...jobs.values()].filter((j) => j.state === 'running').length >= MAX_RUNNING) {
      throw new NodeError('BUSY', 'Two video jobs are already running. Wait for one to finish or cancel one.');
    }
    const id = 'job-' + crypto.randomBytes(5).toString('hex');
    const job = { id, kind, state: 'running', progress: 0, folder, output: outRel, finalPath, partialPath, isDir: !!isDir, error: null, child: null, cancelled: false, stderr: '' };
    jobs.set(id, job);
    if (jobs.size > 60) for (const [k, j] of jobs) { if (j.state !== 'running') { jobs.delete(k); break; } }
    const cleanup = () => { try { if (isDir) fs.rmSync(partialPath, { recursive: true, force: true }); else fs.rmSync(partialPath, { force: true }); } catch { /* ignore */ } };
    (async () => {
      let t;
      try { t = await tools(); } catch (e) { job.state = 'failed'; job.error = e.toJSON ? e.toJSON() : { code: 'FFMPEG_FAILED', message: String(e.message) }; return; }
      if (job.cancelled) { job.state = 'cancelled'; return; }
      let prep;
      if (prepare) {
        try { prep = await prepare(job, t); } catch (e) { if (job.cancelled) { job.state = 'cancelled'; return; } job.state = 'failed'; job.error = (e.toJSON ? e : failure(e.message)).toJSON(); cleanup(); return; }
        if (job.cancelled) { job.state = 'cancelled'; return; }
      }
      const full = ['-hide_banner', '-nostdin', '-v', 'error', '-progress', 'pipe:1', '-nostats', ...args(t, partialPath, prep)];
      const child = spawnCapped(t.ffmpeg, full, limit);
      job.child = child;
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += d;
        const lines = buf.split(/\r?\n/); buf = lines.pop();
        for (const l of lines) {
          const m = /^out_time_(?:us|ms)=(\d+)/.exec(l);
          if (m && totalSec > 0) job.progress = Math.max(job.progress, Math.min(0.99, Number(m[1]) / 1e6 / totalSec));
        }
      });
      child.stderr.on('data', (d) => { job.stderr = (job.stderr + d).slice(-8000); });
      child.on('error', (e) => { job.state = 'failed'; job.error = (e.code === 'ENOENT' ? new NodeError('FFMPEG_MISSING', REPAIR) : failure(e.message)).toJSON(); bin = null; cleanup(); });
      child.on('close', (code) => {
        if (job.state !== 'running') return;
        if (job.cancelled) { job.state = 'cancelled'; cleanup(); return; }
        if (code !== 0) { job.state = 'failed'; job.error = failure(job.stderr).toJSON(); cleanup(); return; }
        try {
          if (isDir) { /* frames were written straight into the new folder */ } else {
            if (fs.existsSync(finalPath)) throw new NodeError('EXISTS', `${path.basename(finalPath)} already exists. Use mode overwrite or pick another name.`);
            fs.renameSync(partialPath, finalPath);
          }
          job.progress = 1; job.state = 'done';
        } catch (e) { job.state = 'failed'; job.error = (e.toJSON ? e : failure(e.message)).toJSON(); cleanup(); }
      });
    })();
    return { jobId: id };
  }
  // A job that produces a result instead of a file (video_check). run(job, tools) -> result.
  function startTaskJob({ kind, folder, run }) {
    if ([...jobs.values()].filter((j) => j.state === 'running').length >= MAX_RUNNING) {
      throw new NodeError('BUSY', 'Two video jobs are already running. Wait for one to finish or cancel one.');
    }
    const id = 'job-' + crypto.randomBytes(5).toString('hex');
    const job = { id, kind, state: 'running', progress: 0, folder, output: null, finalPath: null, partialPath: null, error: null, child: null, cancelled: false, stderr: '', result: null };
    jobs.set(id, job);
    if (jobs.size > 60) for (const [k, j] of jobs) { if (j.state !== 'running') { jobs.delete(k); break; } }
    (async () => {
      try {
        const t = await tools();
        const result = await run(job, t);
        if (job.cancelled) { job.state = 'cancelled'; return; }
        job.result = result; job.progress = 1; job.state = 'done';
      } catch (e) {
        if (job.cancelled) { job.state = 'cancelled'; return; }
        if (e && e.code === 'FFMPEG_MISSING') bin = null;
        job.state = 'failed'; job.error = (e && e.toJSON ? e : failure(e && e.message)).toJSON();
      }
    })();
    return { jobId: id };
  }
  // Run one capped ffmpeg for a task job and collect its output. binary: stdout comes back as a Buffer.
  function capture(job, t, args, { binary = false, maxBytes = 8 * 1024 * 1024, threads: limit } = {}) {
    return new Promise((resolve, reject) => {
      if (job.cancelled) return reject(new Error('cancelled'));
      const child = spawnCapped(t.ffmpeg, args, limit);
      job.child = child;
      const chunks = []; let size = 0; let err = '';
      child.stdout.on('data', (d) => { if (size < maxBytes) { chunks.push(Buffer.from(d)); size += d.length; } });
      child.stderr.on('data', (d) => { if (err.length < maxBytes) err += d; });
      child.on('error', (e) => reject(e.code === 'ENOENT' ? new NodeError('FFMPEG_MISSING', REPAIR) : failure(e.message)));
      child.on('close', (code) => {
        if (job.cancelled) return reject(new Error('cancelled'));
        if (code !== 0) return reject(failure(err));
        const buf = Buffer.concat(chunks);
        resolve({ stdout: binary ? buf : buf.toString('utf8'), stderr: err });
      });
    });
  }
  const MOTION_VF = 'scale=320:180,format=gray,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-';
  async function motionSeries(job, t, file) {
    const r = await capture(job, t, ['-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-t', '120', '-i', file, '-an', '-vf', MOTION_VF, '-f', 'null', '-']);
    return checks.parseYavg(r.stdout);
  }
  async function readText(folder, rel, what) {
    const f = await input(folder, rel);
    let st; try { st = fs.statSync(f.realPath); } catch { throw new NodeError('NOT_FOUND', `${rel} was not found.`); }
    if (st.size > 2 * 1024 * 1024) throw new NodeError('BAD_ARGUMENT', `The ${what} file is too big (over 2 MB).`);
    return fs.readFileSync(f.realPath, 'utf8');
  }
  // Captions check (ported from caption-check.cjs): for each cue, grab the bottom band of the picture at the middle of the
  // cue and compare it with the same band where no caption should be showing. A caption that is on screen changes the band.
  // Reference: plain_path (the same video without captions) at the same time, or else a quiet moment of the same video
  // where no cue is showing. Limits: without plain_path a busy, moving picture can hide a missing caption; at most 40
  // cues are sampled (spread over the whole video); only the bottom 30% of the picture is looked at.
  const BAND_VF = 'crop=iw*0.8:ih*0.3:iw*0.1:ih*0.68,scale=160:24,format=gray';
  async function bandAt(job, t, file, sec) {
    const r = await capture(job, t, ['-hide_banner', '-nostdin', '-nostats', '-v', 'error', '-ss', sec.toFixed(3), ...inputArgs, '-i', file, '-an', '-frames:v', '1', '-vf', BAND_VF, '-f', 'rawvideo', '-'], { binary: true });
    return r.stdout;
  }
  // share of the band's pixels that changed clearly (text is bright with a dark outline, so an average difference would cancel out)
  const bandDiff = (x, y) => { const n = Math.min(x.length, y.length); if (!n) return 0; let d = 0; for (let i = 0; i < n; i++) if (Math.abs(x[i] - y[i]) > 30) d++; return d / n; };
  async function captionFindings(job, t, { file, plainFile, srt, duration, hasV }) {
    if (!hasV) return [];
    const all = checks.parseSrt(srt);
    if (!all.length) return [{ kind: 'captions', start: 0, end: duration, note: 'The captions file has no captions in it (no timed lines were found).' }];
    const step = Math.max(1, Math.ceil(all.length / 40));
    const sample = all.filter((_, i) => i % step === 0);
    // quiet moments of the same video: before the first cue, between cues, after the last
    const quiet = [];
    if (!plainFile) {
      const sorted = [...all].sort((p, q) => p.start - q.start);
      if (sorted[0].start > 0.6) quiet.push(sorted[0].start / 2);
      for (let i = 0; i + 1 < sorted.length; i++) if (sorted[i + 1].start - sorted[i].end > 0.6) quiet.push((sorted[i].end + sorted[i + 1].start) / 2);
      const lastEnd = Math.max(...sorted.map((c) => c.end));
      if (duration - lastEnd > 0.6) quiet.push((lastEnd + duration) / 2);
      if (!quiet.length) return [{ kind: 'captions', start: 0, end: duration, note: 'Cannot tell whether the captions are visible: they are on screen the whole time. Give plain_path, the same video without captions.' }];
    }
    const refCache = new Map();
    const out = [];
    for (const c of sample) {
      const mid = Math.min((c.start + c.end) / 2, Math.max(0, duration - 0.1));
      const here = await bandAt(job, t, file, mid);
      let ref;
      if (plainFile) ref = await bandAt(job, t, plainFile, mid);
      else {
        const q = quiet.reduce((best, x) => (Math.abs(x - mid) < Math.abs(best - mid) ? x : best), quiet[0]);
        if (!refCache.has(q)) refCache.set(q, await bandAt(job, t, file, q));
        ref = refCache.get(q);
      }
      if (bandDiff(here, ref) < 0.01) out.push({ kind: 'captions', start: c.start, end: c.end, note: `Caption not visible at ${checks.t1(mid)}: "${c.text.slice(0, 40)}"` });
    }
    return out;
  }
  const partialOf = (finalPath) => { const e = path.extname(finalPath); return finalPath.slice(0, finalPath.length - e.length) + '.partial-' + crypto.randomBytes(3).toString('hex') + e; };

  // Run a synchronous capped ffmpeg call returning binary stdout (for view_image / video_contact_sheet).
  function runBinary(file, args, { maxBytes = 8 * 1024 * 1024, threads: limit } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawnCapped(file, args, limit);
      const chunks = []; let size = 0; let err = '';
      child.stdout.on('data', (d) => { if (size < maxBytes) { chunks.push(Buffer.from(d)); size += d.length; } });
      child.stderr.on('data', (d) => { if (err.length < 16384) err += d; });
      child.on('error', (e) => reject(e.code === 'ENOENT' ? new NodeError('FFMPEG_MISSING', REPAIR) : failure(e.message)));
      child.on('close', (code) => {
        if (code !== 0) return reject(failure(err));
        resolve(Buffer.concat(chunks));
      });
    });
  }

  // macOS sips fallback for .heic/.heif when an LGPL ffmpeg lacks HEVC decoding.
  async function convertWithSips(realPath, maxDim) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-sips-'));
    const outPath = path.join(tmpDir, 'out.jpg');
    try {
      let origWidth = null; let origHeight = null;
      try {
        const infoText = await runFile('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', realPath]);
        const wm = /pixelWidth:\s*(\d+)/.exec(infoText);
        const hm = /pixelHeight:\s*(\d+)/.exec(infoText);
        if (wm) origWidth = Number(wm[1]);
        if (hm) origHeight = Number(hm[1]);
      } catch { /* best effort */ }
      const buf = await encodeJpegUnderLimit(async ({ q, dim }) => {
        const pct = Math.max(25, Math.min(85, Math.round(96 - q * 3)));
        await runFile('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(pct), '-Z', String(dim), realPath, '--out', outPath]);
        return fs.readFileSync(outPath);
      }, { maxDim });
      return { buf, origWidth, origHeight };
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // macOS sips fallback to decode .heic/.heif into a temporary lossless PNG when ffmpeg lacks HEVC decoding.
  async function sipsDecodeToPng(realPath) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-sips-dec-'));
    const pngPath = path.join(tmpDir, 'decoded.png');
    try {
      await runFile('/usr/bin/sips', ['-s', 'format', 'png', realPath, '--out', pngPath]);
      return {
        pngPath,
        cleanup: () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } },
      };
    } catch (e) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw e;
    }
  }

  // Write an image file atomically via a same-extension .partial- file and refuse overwrite.
  async function writeImageAtomic(renderToPath, finalPath) {
    const partial = partialOf(finalPath);
    try {
      await renderToPath(partial);
      if (!fs.existsSync(partial) || fs.statSync(partial).size === 0) {
        throw new NodeError('FFMPEG_FAILED', 'ffmpeg did not produce an output image.');
      }
      if (fs.existsSync(finalPath)) {
        throw new NodeError('EXISTS', `${path.basename(finalPath)} already exists. Pick another name.`);
      }
      fs.renameSync(partial, finalPath);
    } catch (e) {
      try { fs.rmSync(partial, { force: true }); } catch { /* ignore */ }
      throw e;
    }
  }

  // Validate an image input inside a grant and return its resolved entry + extension.
  async function inputImage(folder, rel, what = 'image') {
    if (typeof rel !== 'string' || !rel.trim()) throw new NodeError('BAD_ARGUMENT', `Give the path to the ${what} file.`);
    const f = await input(folder, rel);
    let st;
    try { st = fs.statSync(f.realPath); } catch { throw new NodeError('NOT_FOUND', `${rel} was not found.`); }
    if (st.isDirectory()) throw new NodeError('BAD_ARGUMENT', `That is a folder, not an ${what} file.`);
    const ext = path.extname(f.realPath).toLowerCase();
    if (!IMAGE_EXT.includes(ext)) {
      throw new NodeError('BAD_ARGUMENT', 'That file is not a supported image (.jpg, .jpeg, .png, .webp, .gif, .bmp, .heic, .tif).');
    }
    return { ...f, ext };
  }

  const api = {
    async media_info({ folder, path: rel }) {
      return guarded(async () => {
        const f = await input(folder, rel);
        const { _raw, ...info } = await probe(f.realPath);
        return { path: String(rel).replace(/\\/g, '/'), ...info };
      });
    },

    async video_trim({ folder, path: rel, start, end, output_name }) {
      return guarded(async () => {
        const s = parseTime(start), e = parseTime(end);
        if (s === null || e === null) throw new NodeError('BAD_ARGUMENT', 'Give start and end as seconds (like 2.5) or as minutes:seconds (like 1:30).');
        if (e <= s) throw new NodeError('BAD_ARGUMENT', 'The end time must be after the start time.');
        await tools();
        const f = await input(folder, rel);
        const out = await outputFile(folder, rel, output_name);
        // Re-encode (not stream copy): stream copy can only cut on keyframes, so the length would be off by seconds.
        return startJob({ kind: 'trim', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: e - s,
          args: (t, p) => [...inputArgs, '-ss', String(s), '-i', f.realPath, '-t', String(e - s), '-map', '0:v:0', '-map', '0:a:0?', ...videoArgs(t.encoder, 'quality'), ...AUDIO_ARGS, '-movflags', '+faststart', p] });
      });
    },

    async video_join({ folder, paths, output_name }) {
      return guarded(async () => {
        if (!Array.isArray(paths) || paths.length < 2) throw new NodeError('BAD_ARGUMENT', 'Give at least two clips to join, in order.');
        await tools();
        const files = [];
        for (const p of paths) files.push((await input(folder, p)).realPath);
        const out = await outputFile(folder, paths[0], output_name);
        const infos = [];
        for (const f of files) infos.push(await probe(f));
        const sig = (i) => JSON.stringify([i._raw.v && [i._raw.v.codec_name, i._raw.v.width, i._raw.v.height, i._raw.v.r_frame_rate, i._raw.v.pix_fmt], i._raw.a && [i._raw.a.codec_name, i._raw.a.sample_rate, i._raw.a.channels]]);
        const same = infos.every((i) => sig(i) === sig(infos[0]));
        const total = infos.reduce((a, i) => a + (i.duration || 0), 0);
        if (same) {
          // Same codecs, size and rate: the concat demuxer joins without re-encoding.
          const list = path.join(os.tmpdir(), 'nlc-concat-' + crypto.randomBytes(5).toString('hex') + '.txt');
          fs.writeFileSync(list, files.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n') + '\n');
          const res = startJob({ kind: 'join', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: total,
            args: (t, p) => [...inputArgs, '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', p] });
          const j = jobs.get(res.jobId); const watch = setInterval(() => { if (j.state !== 'running') { clearInterval(watch); try { fs.rmSync(list, { force: true }); } catch { /* ignore */ } } }, 500); watch.unref();
          return res;
        }
        // Codecs or sizes differ: concat filter with every clip scaled/padded to the first clip's size and rate, audio resampled.
        const v0 = infos[0]._raw.v;
        const W = v0.width - (v0.width % 2), H = v0.height - (v0.height % 2), R = v0.r_frame_rate && v0.r_frame_rate !== '0/0' ? v0.r_frame_rate : '30';
        const withAudio = infos.every((i) => i.has_audio);
        const parts = files.map((_, i) => `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${R},format=yuv420p[v${i}]` + (withAudio ? `;[${i}:a]aresample=48000,aformat=channel_layouts=stereo[a${i}]` : ''));
        const labels = files.map((_, i) => `[v${i}]` + (withAudio ? `[a${i}]` : '')).join('');
        const graph = parts.join(';') + `;${labels}concat=n=${files.length}:v=1:a=${withAudio ? 1 : 0}[v]` + (withAudio ? '[a]' : '');
        return startJob({ kind: 'join', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: total,
          args: (t, p) => [...inputArgs, ...files.flatMap((f) => ['-i', f]), '-filter_complex', graph, '-map', '[v]', ...(withAudio ? ['-map', '[a]'] : []), ...videoArgs(t.encoder, 'quality'), ...(withAudio ? AUDIO_ARGS : []), '-movflags', '+faststart', p] });
      });
    },

    async video_captions({ folder, path: rel, captions_path, output_name }) {
      return guarded(async () => {
        await tools();
        const f = await input(folder, rel);
        const c = await input(folder, captions_path);
        const out = await outputFile(folder, rel, output_name);
        const info = await probe(f.realPath);
        const filter = buildSubtitlesFilter(c.realPath);
        return startJob({ kind: 'captions', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: info.duration || 0,
          args: (t, p) => [...inputArgs, '-i', f.realPath, '-vf', filter, '-map', '0:v:0', '-map', '0:a:0?', ...videoArgs(t.encoder, 'quality'), ...(info.has_audio ? ['-c:a', 'copy'] : []), '-movflags', '+faststart', p] });
      });
    },

    async video_proxy({ folder, path: rel, size, output_name }) {
      return guarded(async () => {
        const h = PROXY_HEIGHTS[size];
        if (!h) throw new NodeError('BAD_ARGUMENT', 'Choose a size: 720p, 540p or 360p.');
        await tools();
        const f = await input(folder, rel);
        const out = await outputFile(folder, rel, output_name);
        const info = await probe(f.realPath);
        return startJob({ kind: 'proxy', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: info.duration || 0,
          args: (t, p) => [...inputArgs, '-i', f.realPath, '-vf', `scale=-2:min(${h}\\,ih)`, '-map', '0:v:0', '-map', '0:a:0?', ...videoArgs(t.encoder, 'proxy'), ...AUDIO_ARGS, '-movflags', '+faststart', p] });
      });
    },

    async video_frames({ folder, path: rel, every_seconds, output_folder }) {
      return guarded(async () => {
        const n = Number(every_seconds);
        if (!Number.isFinite(n) || n <= 0) throw new NodeError('BAD_ARGUMENT', 'every_seconds must be a number above 0, like 1 or 0.5.');
        if (typeof output_folder !== 'string' || !output_folder.trim()) throw new NodeError('BAD_ARGUMENT', 'Give a folder name for the pictures.');
        await tools();
        const f = await input(folder, rel);
        const o = await pathGuard.resolve(folder, output_folder, { intent: 'create' });
        if (fs.existsSync(o.realPath) && fs.readdirSync(o.realPath).length) throw new NodeError('EXISTS', `${output_folder} already exists and is not empty. Use mode overwrite or pick another name.`);
        const info = await probe(f.realPath);
        fs.mkdirSync(o.realPath, { recursive: true });
        const outRel = String(output_folder).replace(/\\/g, '/').replace(/^\.?\/+/, '');
        return startJob({ kind: 'frames', folder, outRel, finalPath: o.realPath, partialPath: o.realPath, isDir: true, totalSec: info.duration || 0,
          args: () => [...inputArgs, '-i', f.realPath, '-vf', `fps=1/${n}`, '-q:v', '3', path.join(o.realPath, 'frame_%04d.jpg')] });
      });
    },

    async audio_mux({ folder, video_path, audio_path, output_name }) {
      return guarded(async () => {
        await tools();
        const v = await input(folder, video_path);
        const a = await input(folder, audio_path);
        const out = await outputFile(folder, video_path, output_name);
        const info = await probe(v.realPath);
        return startJob({ kind: 'mux', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: info.duration || 0,
          args: (t, p) => [...inputArgs, '-i', v.realPath, '-i', a.realPath, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', ...AUDIO_ARGS, '-shortest', '-movflags', '+faststart', p] });
      });
    },

    // Remove the silent stretches (dead air) from a clip in one step. The picture is cut with the sound so they stay in sync.
    async video_cut_silence({ folder, path: rel, output_name, min_silence, threshold_db, keep_pad }) {
      return guarded(async () => {
        const minSilence = min_silence === undefined || min_silence === '' ? 0.5 : Number(min_silence);
        const noise = threshold_db === undefined || threshold_db === '' ? -35 : Number(threshold_db);
        const pad = keep_pad === undefined || keep_pad === '' ? 0.12 : Number(keep_pad);
        if (!(minSilence >= 0.1 && minSilence <= 10)) throw new NodeError('BAD_ARGUMENT', 'min_silence is how long a quiet stretch must last to be cut, from 0.1 to 10 seconds (default 0.5).');
        if (!(noise <= -10 && noise >= -80)) throw new NodeError('BAD_ARGUMENT', 'threshold_db is how quiet counts as silence, from -80 to -10 (default -35).');
        if (!(pad >= 0 && pad <= 1)) throw new NodeError('BAD_ARGUMENT', 'keep_pad is the room left around speech, from 0 to 1 second (default 0.12).');
        await tools();
        const f = await input(folder, rel);
        const out = await outputFile(folder, rel, output_name);
        const info = await probe(f.realPath);
        if (!info.has_audio) throw new NodeError('BAD_ARGUMENT', 'That file has no sound, so there is no dead air to find.');
        const hasV = info.width !== null;
        return startJob({ kind: 'cut_silence', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: info.duration || 0,
          prepare: async (job, t) => {
            const r = await capture(job, t, ['-hide_banner', '-nostdin', '-nostats', '-v', 'info', ...inputArgs, '-i', f.realPath, '-vn', '-af', `silencedetect=noise=${noise}dB:d=${minSilence}`, '-f', 'null', '-'], { threads: 1 });
            const plan = keepSegments(parseSilences(r.stderr, info.duration || 0), info.duration || 0, { minSilence, pad });
            if (!plan.cut.length) throw new NodeError('BAD_ARGUMENT', 'No dead air found: nothing is quiet for ' + minSilence + ' seconds or more at that level. Try a lower min_silence or a threshold_db closer to -25.');
            if (!plan.keep.length) throw new NodeError('BAD_ARGUMENT', 'That would cut everything. Lower threshold_db (like -45).');
            const graph = cutFilterScript(plan.keep, hasV);
            if (graph.length > 24000) throw new NodeError('BAD_ARGUMENT', 'This clip has too many pauses to cut in one go (' + plan.cut.length + '). Use a longer min_silence (like 1) so only the longer pauses are cut.');
            job.result = { removed_seconds: plan.removed, cuts: plan.cut.length, original_seconds: info.duration, new_seconds: Math.round(((info.duration || 0) - plan.removed) * 1000) / 1000 };
            return { graph };
          },
          args: (t, p, prep) => [...inputArgs, '-i', f.realPath, '-filter_complex', prep.graph, ...(hasV ? ['-map', '[v]', ...videoArgs(t.encoder, 'quality'), '-bf', '0'] : []), '-map', '[a]', ...AUDIO_ARGS, '-movflags', '+faststart', p], threads: 1 }); // no B-frames: raea only takes footage whose frames are in order; one core, so the reel work never takes over the computer
      });
    },

    // Put a music track under the speech in a video. The music is set quiet and pushed down further while someone talks.
    async audio_mix_music({ folder, video_path, music_path, output_name, music_volume, duck }) {
      return guarded(async () => {
        const vol = parseMusicVolume(music_volume);
        const ducking = duck === undefined || duck === null || duck === '' ? true : !(duck === false || String(duck).toLowerCase() === 'false');
        await tools();
        const v = await input(folder, video_path);
        const m = await input(folder, music_path);
        const out = await outputFile(folder, video_path, output_name);
        const info = await probe(v.realPath);
        if (!info.has_audio) throw new NodeError('BAD_ARGUMENT', 'That video has no speech to put the music under. Use audio_mux to add music to a silent video.');
        const mi = await probe(m.realPath);
        if (!mi.has_audio) throw new NodeError('BAD_ARGUMENT', 'The music file has no sound.');
        const hasV = info.width !== null;
        return startJob({ kind: 'mix_music', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: info.duration || 0,
          args: (t, p) => [...inputArgs, '-i', v.realPath, '-stream_loop', '-1', '-i', m.realPath, '-filter_complex', musicMixGraph(vol, ducking, info.audio_channels),
            ...(hasV ? ['-map', '0:v:0', '-c:v', 'copy'] : []), '-map', '[a]', ...AUDIO_ARGS, '-t', String(info.duration || 0), '-movflags', '+faststart', p], threads: 1 });
      });
    },

    // Make a choppy or low-frame-rate clip look smooth by adding in-between frames (minterpolate).
    async video_smooth({ folder, path: rel, target_fps, quality, output_name }) {
      return guarded(async () => {
        const fps = parseTargetFps(target_fps);
        const q = parseQuality(quality);
        await tools();
        const f = await input(folder, rel);
        const out = await outputFile(folder, rel, output_name);
        const info = await probe(f.realPath);
        if (info.width === null) throw new NodeError('BAD_ARGUMENT', 'That file has no picture to smooth.');
        if (info.fps && info.fps >= fps - 0.01) {
          throw new NodeError('BAD_ARGUMENT', `This video is already ${info.fps} fps, which is not lower than ${fps}. There is nothing to smooth; choose a higher target_fps or leave the video as it is.`);
        }
        const mi = q === 'good' ? `minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1` : `minterpolate=fps=${fps}:mi_mode=blend`;
        const copyOk = ['aac', 'mp3', 'ac3', 'eac3', 'alac'].includes(info.audio_codec) || path.extname(out.realPath).toLowerCase() === '.mkv';
        const src = info.fps || 24;
        return startJob({ kind: 'smooth', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: info.duration || 0,
          // Tamsin's finding: "choppy" clips are often 12-step motion in a 24 fps file (every picture shown twice). Drop the
          // repeated pictures first, then interpolate, otherwise the in-between frames are built from copies.
          prepare: async (job, t) => checks.motionFinding(await motionSeries(job, t, f.realPath), info.duration) !== null,
          args: (t, p, deStep) => [...inputArgs, '-i', f.realPath, '-map', '0:v:0', '-map', '0:a:0?',
            '-vf', (deStep ? `select='not(mod(n,2))',setpts=N/(${src}/2)/TB,fps=${src / 2},` : '') + mi,
            ...videoArgs(t.encoder, 'quality'), ...(copyOk ? ['-c:a', 'copy'] : AUDIO_ARGS), '-movflags', '+faststart', p] });
      });
    },

    // Find problems in a finished video: frozen or black picture, silent / too loud / too quiet sound, choppy motion,
    // captions that are not visible, repeated words at narration seams. Returns a job; the findings are in job_status.result.
    async video_check({ folder, path: rel, checks: checksIn, captions_path, plain_path, transcript_path }) {
      return guarded(async () => {
        const n = checks.normaliseChecks(checksIn);
        if (n.bad) throw new NodeError('BAD_ARGUMENT', `"${n.bad}" is not a check. Use any of: ${checks.CHECKS.join(', ')}.`);
        const want = n.list || ['freeze', 'black', 'loudness', 'motion', ...(captions_path ? ['captions'] : []), ...(transcript_path ? ['seams'] : [])];
        if (want.includes('captions') && !captions_path) throw new NodeError('BAD_ARGUMENT', 'The captions check needs captions_path: the .srt file the captions were made from.');
        if (want.includes('seams') && !transcript_path) throw new NodeError('BAD_ARGUMENT', 'The seams check needs transcript_path: the .srt or text file of the narration.');
        await tools();
        const f = await input(folder, rel);
        const srt = want.includes('captions') ? await readText(folder, captions_path, 'captions') : null;
        const plain = want.includes('captions') && plain_path ? await input(folder, plain_path) : null;
        const transcript = want.includes('seams') ? await readText(folder, transcript_path, 'transcript') : null;
        const info = await probe(f.realPath);
        const duration = info.duration || 0;
        const hasV = info.width !== null, hasA = info.has_audio;
        return startTaskJob({ kind: 'check', folder, run: async (job, t) => {
          const findings = []; let loudness = null;
          // pass 1: freeze + black + volume in one go (black is always measured when freeze is, so a black stretch is not also reported as frozen)
          const vf = [];
          if (hasV && (want.includes('freeze'))) vf.push('freezedetect=n=-60dB:d=1');
          if (hasV && (want.includes('black') || want.includes('freeze'))) vf.push('blackdetect=d=0.5:pix_th=0.10');
          const vol = hasA && want.includes('loudness');
          if (vf.length || vol) {
            const r = await capture(job, t, ['-hide_banner', '-nostdin', '-nostats', '-v', 'info', ...inputArgs, '-i', f.realPath,
              ...(vf.length ? ['-vf', vf.join(',')] : ['-vn']), ...(vol ? ['-af', 'volumedetect'] : ['-an']), '-f', 'null', '-']);
            const parsed = checks.parseDetectLog(r.stderr, duration);
            findings.push(...checks.detectFindings(parsed, want, duration));
            if (vol) loudness = parsed.loudness;
          }
          job.progress = 0.5;
          if (hasV && want.includes('motion')) {
            const m = checks.motionFinding(await motionSeries(job, t, f.realPath), duration);
            if (m) findings.push(m);
          }
          job.progress = 0.7;
          if (want.includes('captions')) findings.push(...await captionFindings(job, t, { file: f.realPath, plainFile: plain && plain.realPath, srt, duration, hasV }));
          if (want.includes('seams')) findings.push(...checks.seamFindings(transcript));
          findings.sort((a, b) => (a.start === null ? 1e9 : a.start) - (b.start === null ? 1e9 : b.start));
          return { ok: findings.length === 0, findings, loudness, checked: want, duration };
        } });
      });
    },

    async job_status({ job_id }) {
      const j = jobs.get(job_id);
      if (!j) throw new NodeError('NOT_FOUND', 'There is no video job with that id.');
      const r = { job_id: j.id, kind: j.kind, state: j.state, progress: Math.round(j.progress * 1000) / 1000 };
      if (j.state === 'done') r.output = { folder: j.folder, path: j.output };
      if (j.state === 'failed') r.error = j.error;
      if (j.state === 'done' && j.result) r.result = j.result;
      return r;
    },

    async job_cancel({ job_id }) {
      const j = jobs.get(job_id);
      if (!j) throw new NodeError('NOT_FOUND', 'There is no video job with that id.');
      if (j.state !== 'running') return { job_id: j.id, state: j.state };
      j.cancelled = true;
      if (j.child && j.child.exitCode === null && j.child.signalCode === null) {
        await new Promise((resolve) => { j.child.once('close', resolve); j.child.kill(); setTimeout(resolve, 3000).unref(); });
      } else if (!j.child || j.child.exitCode !== null || j.child.signalCode !== null) { j.state = 'cancelled'; }
      return { job_id: j.id, state: j.state === 'running' ? 'cancelled' : j.state };
    },

    // Inspect an image inside a shared folder: downscale to <= max_dim, encode JPEG <= 500 KB, return base64.
    async view_image({ folder, path: rel, max_dim }) {
      return guarded(async () => {
        if (typeof rel !== 'string' || !rel.trim()) throw new NodeError('BAD_ARGUMENT', 'Give the path to the image file.');
        const maxDim = parseClampedInt(max_dim, 1024, 256, 1600, 'max_dim');
        const f = await input(folder, rel);
        let st;
        try { st = fs.statSync(f.realPath); } catch { throw new NodeError('NOT_FOUND', `${rel} was not found.`); }
        if (st.isDirectory()) throw new NodeError('BAD_ARGUMENT', 'That is a folder, not an image file.');
        const ext = path.extname(f.realPath).toLowerCase();
        if (!IMAGE_EXT.includes(ext)) {
          throw new NodeError('BAD_ARGUMENT', 'That file is not a supported image (.jpg, .jpeg, .png, .webp, .gif, .bmp, .heic).');
        }
        const t = await tools();
        let origWidth = null; let origHeight = null;
        try {
          const info = await probe(f.realPath);
          origWidth = info.width; origHeight = info.height;
        } catch { /* fall back below for HEIC or images ffprobe cannot read */ }

        let buf;
        try {
          buf = await encodeJpegUnderLimit(({ q, dim }) => runBinary(t.ffmpeg, [
            '-hide_banner', '-nostdin', '-v', 'error', ...inputArgs, '-i', f.realPath,
            '-an', '-sn', '-dn', '-frames:v', '1',
            '-vf', `scale='min(iw,${dim})':'min(ih,${dim})':force_original_aspect_ratio=decrease`,
            '-q:v', String(q), '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
          ]), { maxDim });
          if (!buf || !buf.length) throw new NodeError('FFMPEG_FAILED', 'ffmpeg returned an empty image.');
        } catch (err) {
          if (process.platform === 'darwin' && (ext === '.heic' || ext === '.heif')) {
            const sipsRes = await convertWithSips(f.realPath, maxDim);
            buf = sipsRes.buf;
            if (origWidth === null) origWidth = sipsRes.origWidth;
            if (origHeight === null) origHeight = sipsRes.origHeight;
          } else {
            throw err;
          }
        }
        const dims = jpegDimensions(buf);
        const width = dims ? dims.width : origWidth;
        const height = dims ? dims.height : origHeight;
        if (origWidth === null) origWidth = width;
        if (origHeight === null) origHeight = height;
        return {
          folder: f.grant.label,
          path: f.relPath || String(rel).replace(/\\/g, '/'),
          width,
          height,
          original_width: origWidth,
          original_height: origHeight,
          bytes: buf.length,
          mimeType: 'image/jpeg',
          data: buf.toString('base64'),
        };
      });
    },

    // Synchronous tiled contact sheet from a video using fast keyframe seeking (-ss before -i).
    async video_contact_sheet({ folder, path: rel, columns, rows, start, end, max_width, output_name }) {
      return guarded(async () => {
        if (typeof rel !== 'string' || !rel.trim()) throw new NodeError('BAD_ARGUMENT', 'Give the path to the video file.');
        const cols = parseClampedInt(columns, 3, 1, 4, 'columns');
        const rws = parseClampedInt(rows, 3, 1, 4, 'rows');
        const maxWidth = parseClampedInt(max_width, 1280, 320, 1920, 'max_width');
        const startParsed = start === undefined || start === null || start === '' ? 0 : parseTime(start);
        const endParsed = end === undefined || end === null || end === '' ? null : parseTime(end);
        if (startParsed === null) throw new NodeError('BAD_ARGUMENT', 'Give start as seconds (like 10) or minutes:seconds (like 0:10).');
        if (end !== undefined && end !== null && end !== '' && endParsed === null) {
          throw new NodeError('BAD_ARGUMENT', 'Give end as seconds (like 60) or minutes:seconds (like 1:00).');
        }

        let saveOut = null;
        if (output_name !== undefined && output_name !== null && output_name !== '') {
          const outName = checkImageOutputName(output_name);
          const outRel = path.posix.join(posixDirname(rel), outName);
          const resolvedOut = await pathGuard.resolve(folder, outRel, { intent: 'create' });
          if (fs.existsSync(resolvedOut.realPath)) {
            throw new NodeError('EXISTS', `${outName} already exists. Pick another name.`);
          }
          saveOut = { realPath: resolvedOut.realPath, rel: resolvedOut.relPath || outRel };
        }

        const t = await tools();
        const f = await input(folder, rel);
        const info = await probe(f.realPath);
        if (info.width === null || info.height === null) {
          throw new NodeError('BAD_ARGUMENT', 'That file has no video picture to make a contact sheet from.');
        }
        const duration = Number(info.duration) || 0;
        const rangeStart = startParsed;
        const rangeEnd = endParsed === null ? duration : (duration > 0 ? Math.min(endParsed, duration) : endParsed);
        if (duration > 0 && rangeStart >= duration) {
          throw new NodeError('BAD_ARGUMENT', 'start must be before the end of the video.');
        }
        if (rangeEnd <= rangeStart) {
          throw new NodeError('BAD_ARGUMENT', 'end must be after start.');
        }

        const count = cols * rws;
        const timestamps = sampleTimestamps(rangeStart, rangeEnd, count);
        const labels = timestamps.map(formatTimestamp);
        const tileW = Math.max(80, Math.floor(maxWidth / cols) - (Math.floor(maxWidth / cols) % 2));
        const tileMaxH = Math.max(80, Math.floor(1920 / rws) - (Math.floor(1920 / rws) % 2));

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-sheet-'));
        try {
          // Extract frames with fast input -ss seeking (bounded concurrency 3, 1 thread per worker).
          const frameFiles = new Array(count);
          const extractOne = async (idx) => {
            const outFile = path.join(tmpDir, `frame_${String(idx).padStart(2, '0')}.jpg`);
            const seekAt = async (sec) => {
              await runBinary(t.ffmpeg, [
                '-hide_banner', '-nostdin', '-v', 'error',
                '-ss', sec.toFixed(3), ...inputArgs, '-i', f.realPath,
                '-an', '-sn', '-dn', '-frames:v', '1',
                '-vf', `scale='min(iw,${tileW})':'min(ih,${tileMaxH})':force_original_aspect_ratio=decrease,scale='max(2,trunc(iw/2)*2)':'max(2,trunc(ih/2)*2)'`,
                '-q:v', '3', '-y', outFile,
              ], { threads: 1 });
              return fs.existsSync(outFile) && fs.statSync(outFile).size > 0;
            };
            let ok = await seekAt(timestamps[idx]).catch(() => false);
            if (!ok) ok = await seekAt(Math.max(0, timestamps[idx] - 0.5)).catch(() => false);
            if (!ok) ok = await seekAt(0);
            if (!ok) throw new NodeError('FFMPEG_FAILED', `Could not read a frame at ${labels[idx]}.`);
            frameFiles[idx] = outFile;
          };

          const concurrency = Math.min(3, count);
          let nextIdx = 0;
          await Promise.all(Array.from({ length: concurrency }, async () => {
            while (nextIdx < count) {
              const i = nextIdx++;
              await extractOne(i);
            }
          }));

          // Read actual tile size from first extracted frame to size timestamp labels cleanly.
          const firstDims = jpegDimensions(fs.readFileSync(frameFiles[0]));
          const tileH = firstDims ? firstDims.height : 180;
          const tileActualW = firstDims ? firstDims.width : tileW;
          const fontSize = Math.max(14, Math.min(28, Math.round(Math.min(tileActualW, tileH) * 0.09)));
          const fontFile = findSystemFont();
          const fontOpt = fontFile ? `fontfile=${escapeFilterPath(fontFile)}:` : '';

          const buildSheet = async (withText, q, targetWidth) => {
            const inputFlags = frameFiles.flatMap((file) => ['-i', file]);
            const scaleOut = targetWidth < maxWidth ? `,scale='min(iw,${targetWidth})':-2` : '';
            let graph;
            if (withText) {
              const perInput = labels.map((lbl, i) =>
                `[${i}:v]scale=${tileActualW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileActualW}:${tileH}:(ow-iw)/2:(oh-ih)/2,setsar=1,drawtext=${fontOpt}text='${escapeDrawtext(lbl)}':x=8:y=h-th-8:fontsize=${fontSize}:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4[t${i}]`
              );
              const concatIn = labels.map((_, i) => `[t${i}]`).join('');
              graph = `${perInput.join(';')};${concatIn}concat=n=${count}:v=1:a=0,tile=${cols}x${rws}:padding=4:margin=4:color=black${scaleOut}[out]`;
            } else {
              const perInput = labels.map((_, i) =>
                `[${i}:v]scale=${tileActualW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileActualW}:${tileH}:(ow-iw)/2:(oh-ih)/2,setsar=1[t${i}]`
              );
              const concatIn = labels.map((_, i) => `[t${i}]`).join('');
              graph = `${perInput.join(';')};${concatIn}concat=n=${count}:v=1:a=0,tile=${cols}x${rws}:padding=4:margin=4:color=black${scaleOut}[out]`;
            }
            return runBinary(t.ffmpeg, [
              '-hide_banner', '-nostdin', '-v', 'error',
              ...inputFlags,
              '-filter_complex', graph, '-map', '[out]', '-frames:v', '1',
              '-q:v', String(q), '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
            ]);
          };

          // Try drawtext once; fall back cleanly to plain tile if drawtext/freetype is absent.
          let useDrawtext = true;
          const buf = await encodeJpegUnderLimit(async ({ q, dim }) => {
            if (useDrawtext) {
              try {
                const outBuf = await buildSheet(true, q, dim);
                if (outBuf && outBuf.length > 0) return outBuf;
              } catch {
                useDrawtext = false;
              }
            }
            return buildSheet(false, q, dim);
          }, { maxDim: maxWidth });

          if (!buf || !buf.length) throw new NodeError('FFMPEG_FAILED', 'Could not assemble the contact sheet image.');

          if (saveOut) {
            const partial = partialOf(saveOut.realPath);
            try {
              fs.writeFileSync(partial, buf);
              if (fs.existsSync(saveOut.realPath)) throw new NodeError('EXISTS', `${path.basename(saveOut.realPath)} already exists. Pick another name.`);
              fs.renameSync(partial, saveOut.realPath);
            } catch (e) {
              try { fs.rmSync(partial, { force: true }); } catch { /* ignore */ }
              throw e;
            }
          }

          const dims = jpegDimensions(buf);
          const result = {
            folder: f.grant.label,
            path: f.relPath || String(rel).replace(/\\/g, '/'),
            duration: info.duration,
            start: Math.round(rangeStart * 1000) / 1000,
            end: Math.round(rangeEnd * 1000) / 1000,
            columns: cols,
            rows: rws,
            timestamps,
            labels,
            width: dims ? dims.width : null,
            height: dims ? dims.height : null,
            bytes: buf.length,
            mimeType: 'image/jpeg',
            data: buf.toString('base64'),
          };
          if (saveOut) result.saved_path = saveOut.rel;
          return result;
        } finally {
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      });
    },

    // ---------- Tier 2: Audio tools ----------

    async audio_extract({ folder, path: rel, format, output_name }) {
      return guarded(async () => {
        const outSpec = media.checkAudioOutputName(output_name, format, 'm4a');
        await tools();
        const f = await input(folder, rel);
        const out = await outputFileNamed(folder, rel, outSpec.name);
        const info = await probe(f.realPath);
        if (!info.has_audio) throw new NodeError('BAD_ARGUMENT', 'That file has no audio stream to extract.');
        return startJob({
          kind: 'audio_extract', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: info.duration || 0,
          args: (t, p) => [
            ...inputArgs, '-i', f.realPath, '-vn', '-map', '0:a:0',
            ...media.audioCodecArgsForExt(outSpec.ext, t),
            ...(outSpec.ext === '.m4a' ? ['-movflags', '+faststart'] : []),
            p,
          ],
        });
      });
    },

    async audio_normalize({ folder, path: rel, target_lufs, output_name }) {
      return guarded(async () => {
        const targetLufs = media.parseTargetLufs(target_lufs);
        media.assertBareName(output_name);
        await tools();
        const f = await input(folder, rel);
        const info = await probe(f.realPath);
        if (!info.has_audio) throw new NodeError('BAD_ARGUMENT', 'That file has no audio stream to normalize.');
        const isVideo = hasRealVideo(info);
        const inExt = path.extname(f.realPath).toLowerCase();
        const allowed = isVideo ? media.VIDEO_OUT_EXT : media.AUDIO_OUT_EXT;
        const defaultExt = allowed.includes(inExt) ? inExt : (isVideo ? '.mp4' : '.m4a');
        const outSpec = media.checkOutputNameWithExts(output_name, allowed, defaultExt);
        const out = await outputFileNamed(folder, rel, outSpec.name);
        const filter = media.buildLoudnormFilter(targetLufs);
        return startJob({
          kind: 'audio_normalize', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: info.duration || 0,
          args: (t, p) => isVideo
            ? [...inputArgs, '-i', f.realPath, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-af', filter, ...AUDIO_ARGS, '-movflags', '+faststart', p]
            : [...inputArgs, '-i', f.realPath, '-vn', '-map', '0:a:0', '-af', filter, ...media.audioCodecArgsForExt(outSpec.ext, t), ...(outSpec.ext === '.m4a' ? ['-movflags', '+faststart'] : []), p],
        });
      });
    },

    async audio_trim({ folder, path: rel, start, end, output_name }) {
      return guarded(async () => {
        const s = parseTime(start), e = parseTime(end);
        if (s === null || e === null) throw new NodeError('BAD_ARGUMENT', 'Give start and end as seconds (like 2.5) or as minutes:seconds (like 1:30).');
        if (e <= s) throw new NodeError('BAD_ARGUMENT', 'The end time must be after the start time.');
        media.assertBareName(output_name, 'audio file');
        await tools();
        const f = await input(folder, rel);
        const info = await probe(f.realPath);
        if (!info.has_audio) throw new NodeError('BAD_ARGUMENT', 'That file has no audio stream to trim.');
        const inExt = path.extname(f.realPath).toLowerCase();
        const fallbackFmt = media.AUDIO_OUT_EXT.includes(inExt) ? inExt.slice(1) : 'm4a';
        const outSpec = media.checkAudioOutputName(output_name, null, fallbackFmt);
        const out = await outputFileNamed(folder, rel, outSpec.name);
        return startJob({
          kind: 'audio_trim', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: e - s,
          args: (t, p) => [
            ...inputArgs, '-ss', String(s), '-i', f.realPath, '-t', String(e - s), '-vn', '-map', '0:a:0',
            ...media.audioCodecArgsForExt(outSpec.ext, t),
            ...(outSpec.ext === '.m4a' ? ['-movflags', '+faststart'] : []),
            p,
          ],
        });
      });
    },

    async audio_join({ folder, paths, output_name }) {
      return guarded(async () => {
        if (!Array.isArray(paths) || paths.length < 2) throw new NodeError('BAD_ARGUMENT', 'Give at least two audio files to join, in order.');
        media.assertBareName(output_name, 'audio file');
        await tools();
        const files = [];
        for (const p of paths) files.push((await input(folder, p)).realPath);
        const infos = [];
        for (const file of files) {
          const info = await probe(file);
          if (!info.has_audio) throw new NodeError('BAD_ARGUMENT', `${path.basename(file)} has no audio stream to join.`);
          infos.push(info);
        }
        const firstExt = path.extname(files[0]).toLowerCase();
        const fallbackFmt = media.AUDIO_OUT_EXT.includes(firstExt) ? firstExt.slice(1) : 'm4a';
        const outSpec = media.checkAudioOutputName(output_name, null, fallbackFmt);
        const out = await outputFileNamed(folder, paths[0], outSpec.name);
        const total = infos.reduce((a, i) => a + (i.duration || 0), 0);
        const graph = media.buildAudioJoinGraph(files.length);
        return startJob({
          kind: 'audio_join', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: total,
          args: (t, p) => [
            ...inputArgs, ...files.flatMap((file) => ['-i', file]),
            '-filter_complex', graph, '-map', '[a]',
            ...media.audioCodecArgsForExt(outSpec.ext, t),
            ...(outSpec.ext === '.m4a' ? ['-movflags', '+faststart'] : []),
            p,
          ],
        });
      });
    },

    // ---------- Tier 2: Video transform tools ----------

    async video_reframe({ folder, path: rel, aspect, mode, output_name }) {
      return guarded(async () => {
        if (!media.ASPECT_SPECS[aspect]) throw new NodeError('BAD_ARGUMENT', 'aspect must be one of: 9:16, 16:9, 1:1, 4:5.');
        const reframeMode = media.parseReframeMode(mode);
        await tools();
        const f = await input(folder, rel);
        const out = await outputFile(folder, rel, output_name);
        const info = await probe(f.realPath);
        if (!hasRealVideo(info)) throw new NodeError('BAD_ARGUMENT', 'That file has no video picture to reframe.');
        const { width, height } = media.computeReframeDims(info.width, info.height, aspect);
        const graph = media.buildReframeFilter(width, height, reframeMode);
        const copyOk = audioCopyOk(info, out.realPath);
        const audioOut = info.has_audio ? (copyOk ? ['-c:a', 'copy'] : AUDIO_ARGS) : ['-an'];
        return startJob({
          kind: 'video_reframe', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: info.duration || 0,
          args: (t, p) => graph.complex
            ? [...inputArgs, '-i', f.realPath, '-filter_complex', graph.filter, '-map', '[v]', '-map', '0:a:0?', ...videoArgs(t.encoder, 'quality'), ...audioOut, '-movflags', '+faststart', p]
            : [...inputArgs, '-i', f.realPath, '-vf', graph.filter, '-map', '0:v:0', '-map', '0:a:0?', ...videoArgs(t.encoder, 'quality'), ...audioOut, '-movflags', '+faststart', p],
        });
      });
    },

    async video_compress({ folder, path: rel, target_mb, max_height, output_name }) {
      return guarded(async () => {
        // Validate numeric bounds before probing.
        media.computeCompressPlan({ targetMb: target_mb, durationSec: 1, srcWidth: 1920, srcHeight: 1080, hasAudio: false, maxHeight: max_height });
        await tools();
        const f = await input(folder, rel);
        const out = await outputFile(folder, rel, output_name);
        const info = await probe(f.realPath);
        if (!hasRealVideo(info)) throw new NodeError('BAD_ARGUMENT', 'That file has no video picture to compress.');
        const plan = media.computeCompressPlan({
          targetMb: target_mb,
          durationSec: info.duration,
          srcWidth: info.width,
          srcHeight: info.height,
          hasAudio: info.has_audio,
          maxHeight: max_height,
        });
        const audioOut = info.has_audio ? ['-c:a', 'aac', '-b:a', `${plan.audioKbps}k`] : ['-an'];
        return startJob({
          kind: 'video_compress', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: info.duration || 0,
          args: (t, p) => [
            ...inputArgs, '-i', f.realPath,
            ...(plan.scaleFilter ? ['-vf', plan.scaleFilter] : []),
            '-map', '0:v:0', '-map', '0:a:0?',
            ...media.videoBitrateArgs(t.encoder, plan.videoKbps),
            ...audioOut, '-movflags', '+faststart', p,
          ],
        });
      });
    },

    async video_transform({ folder, path: rel, speed, rotate, fade_in, fade_out, output_name }) {
      return guarded(async () => {
        media.parseAndBuildTransform({ speed, rotate, fade_in, fade_out, durationSec: 10, hasAudio: true });
        await tools();
        const f = await input(folder, rel);
        const out = await outputFile(folder, rel, output_name);
        const info = await probe(f.realPath);
        if (!hasRealVideo(info)) throw new NodeError('BAD_ARGUMENT', 'That file has no video picture to transform.');
        const tr = media.parseAndBuildTransform({
          speed, rotate, fade_in, fade_out,
          durationSec: info.duration || 0,
          hasAudio: info.has_audio,
        });
        const copyOk = audioCopyOk(info, out.realPath);
        const audioOut = !info.has_audio ? ['-an']
          : tr.af ? ['-af', tr.af, ...AUDIO_ARGS]
            : (copyOk ? ['-c:a', 'copy'] : AUDIO_ARGS);
        return startJob({
          kind: 'video_transform', folder, outRel: out.rel, finalPath: out.realPath, partialPath: partialOf(out.realPath), totalSec: tr.outDuration || info.duration || 0,
          args: (t, p) => [
            ...inputArgs, '-i', f.realPath,
            ...(tr.vf ? ['-vf', tr.vf] : []),
            '-map', '0:v:0', '-map', '0:a:0?',
            ...videoArgs(t.encoder, 'quality'),
            ...audioOut, '-movflags', '+faststart', p,
          ],
        });
      });
    },

    // ---------- Tier 2: Image conversion & editing (synchronous) ----------

    async image_convert({ folder, path: rel, format, quality, max_dim, strip_metadata, output_name }) {
      return guarded(async () => {
        const outSpec = media.checkImageConvertOutputName(output_name, format);
        const q = media.parseImageQuality(quality, 85);
        const maxDim = max_dim === undefined || max_dim === null || max_dim === '' ? null : parseClampedInt(max_dim, null, 16, 16384, 'max_dim');
        const strip = strip_metadata === undefined || strip_metadata === null || strip_metadata === ''
          ? true
          : !(strip_metadata === false || String(strip_metadata).toLowerCase() === 'false');
        const f = await inputImage(folder, rel);
        const out = await outputFileNamed(folder, rel, outSpec.name);
        const t = await tools();

        const runConvert = async (srcPath, destPath) => {
          const args = [
            '-hide_banner', '-nostdin', '-v', 'error', ...inputArgs, '-i', srcPath,
            '-an', '-sn', '-dn', '-frames:v', '1',
            ...(maxDim ? ['-vf', `scale='min(iw,${maxDim})':'min(ih,${maxDim})':force_original_aspect_ratio=decrease`] : []),
            ...(strip ? ['-map_metadata', '-1'] : []),
            ...media.imageEncoderArgs(outSpec.format, q),
            '-y', destPath,
          ];
          await runBinary(t.ffmpeg, args);
        };

        await writeImageAtomic(async (partial) => {
          try {
            await runConvert(f.realPath, partial);
          } catch (err) {
            if (process.platform === 'darwin' && (f.ext === '.heic' || f.ext === '.heif')) {
              const dec = await sipsDecodeToPng(f.realPath);
              try {
                await runConvert(dec.pngPath, partial);
              } finally {
                dec.cleanup();
              }
            } else {
              throw err;
            }
          }
        }, out.realPath);

        const bytes = fs.statSync(out.realPath).size;
        const outInfo = await probe(out.realPath);
        return {
          folder: f.grant.label,
          path: out.rel,
          format: outSpec.format,
          width: outInfo.width,
          height: outInfo.height,
          bytes,
        };
      });
    },

    async image_edit({ folder, path: rel, crop, resize, watermark_path, watermark_position, quality, output_name }) {
      return guarded(async () => {
        const hasCrop = crop !== undefined && crop !== null && crop !== '';
        const hasResize = resize !== undefined && resize !== null && resize !== '';
        const hasWatermark = watermark_path !== undefined && watermark_path !== null && watermark_path !== '';
        if (!hasCrop && !hasResize && !hasWatermark) {
          throw new NodeError('BAD_ARGUMENT', 'Specify at least one edit: crop, resize, or watermark_path.');
        }
        const q = media.parseImageQuality(quality, 85);
        const wmCoords = hasWatermark ? media.watermarkOverlayCoords(watermark_position) : null;
        const f = await inputImage(folder, rel);
        const wm = hasWatermark ? await inputImage(folder, watermark_path, 'watermark') : null;
        const defaultExt = media.IMAGE_EDIT_OUT_EXT.includes(f.ext) ? f.ext : '.jpg';
        const outSpec = media.checkImageEditOutputName(output_name, defaultExt);
        const out = await outputFileNamed(folder, rel, outSpec.name);
        const t = await tools();

        let srcPath = f.realPath;
        let decCleanup = null;
        try {
          let srcInfo;
          try {
            srcInfo = await probe(srcPath);
            if (!srcInfo.width || !srcInfo.height) throw new Error('missing dimensions');
          } catch (err) {
            if (process.platform === 'darwin' && (f.ext === '.heic' || f.ext === '.heif')) {
              const dec = await sipsDecodeToPng(srcPath);
              srcPath = dec.pngPath;
              decCleanup = dec.cleanup;
              srcInfo = await probe(srcPath);
            } else {
              throw err instanceof NodeError ? err : new NodeError('FFMPEG_FAILED', 'Could not read image dimensions.');
            }
          }

          let curW = srcInfo.width;
          let curH = srcInfo.height;
          const vfParts = [];
          if (hasCrop) {
            const c = media.resolveImageCrop(crop, curW, curH);
            vfParts.push(c.filter);
            curW = c.width;
            curH = c.height;
          }
          if (hasResize) {
            const r = media.resolveImageResize(resize, curW, curH);
            vfParts.push(r.filter);
            curW = r.estWidth;
            curH = r.estHeight;
          }

          const renderTo = async (partial) => {
            if (wm) {
              const wmW = Math.max(16, Math.round((curW || 800) * 0.15));
              const baseChain = vfParts.length ? vfParts.join(',') : 'null';
              const graph = `[0:v]${baseChain}[base];[1:v]format=rgba,scale=${wmW}:-1[wm];[base][wm]overlay=${wmCoords.expr}[out]`;
              await runBinary(t.ffmpeg, [
                '-hide_banner', '-nostdin', '-v', 'error',
                ...inputArgs, '-i', srcPath, '-i', wm.realPath,
                '-filter_complex', graph, '-map', '[out]',
                '-an', '-sn', '-dn', '-frames:v', '1',
                ...media.imageEncoderArgs(outSpec.format, q),
                '-y', partial,
              ]);
            } else {
              await runBinary(t.ffmpeg, [
                '-hide_banner', '-nostdin', '-v', 'error',
                ...inputArgs, '-i', srcPath,
                '-an', '-sn', '-dn', '-frames:v', '1',
                '-vf', vfParts.join(','),
                ...media.imageEncoderArgs(outSpec.format, q),
                '-y', partial,
              ]);
            }
          };

          await writeImageAtomic(renderTo, out.realPath);
        } finally {
          if (decCleanup) decCleanup();
        }

        const bytes = fs.statSync(out.realPath).size;
        const outInfo = await probe(out.realPath);
        return {
          folder: f.grant.label,
          path: out.rel,
          width: outInfo.width,
          height: outInfo.height,
          bytes,
        };
      });
    },
  };

  function listActiveJobs() {
    const active = [];
    for (const j of jobs.values()) {
      if (j.state !== 'running') continue;
      active.push({
        jobId: j.id,
        kind: j.kind,
        folder: j.folder,
        output: j.output,
        state: j.state,
        progress: Math.round(j.progress * 1000) / 1000,
      });
    }
    return active;
  }

  function cancelJob(jobId) {
    return api.job_cancel({ job_id: jobId });
  }

  return { tools: api, listActiveJobs, cancelJob };
}

function createVideoModule(deps) {
  return createVideoRuntime(deps).tools;
}

const manifest = Object.freeze({ apiVersion: 'nlc-node.module/v1', id: 'video', version: '0.1.0' });
// Descriptor for the module host: deps (pathGuard, resolveFfmpeg, nodeDir) are bound by the Node at startup.
function videoDescriptor(deps) {
  return {
    manifest,
    create() {
      const { tools, listActiveJobs, cancelJob } = createVideoRuntime(deps);
      return { tools, listActiveJobs, cancelJob, async start() {}, health() { return { ok: true }; }, async stop() {} };
    },
  };
}

module.exports = {
  IMAGE_EXT, IMAGE_OUT_EXT, MAX_IMAGE_BYTES,
  parseClampedInt, checkImageOutputName, formatTimestamp, sampleTimestamps, jpegDimensions, escapeDrawtext, findSystemFont, encodeJpegUnderLimit,
  limitToOneCore, parseSilences, keepSegments, cutFilterScript, parseMusicVolume, musicMixGraph,
  defaultThreads, capArgs, parseTargetFps, parseQuality, createVideoModule, videoDescriptor, manifest,
  escapeFilterPath, buildSubtitlesFilter, parseTime, checkOutputName, pickEncoder, videoArgs, lastLines,
};
