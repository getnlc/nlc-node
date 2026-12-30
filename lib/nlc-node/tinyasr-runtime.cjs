'use strict';

// Official Apache-2.0 Telegram TinyASR runtime for NLC & OpenSky (BUIL-2026-12-30-56).
// Uses ONLY official Apache-2.0 artifacts:
//   - Runtime: dkaraush/tinyasr official WebAssembly build (tinyasr-relaxed.wasm, fallback tinyasr.wasm)
//   - Models:  TelegramMessenger/TinyASR official quantized INT4 .tzf.gz packs + tinylid.bin.gz (Apache-2.0)
//              + silero_vad.onnx.gz (MIT)
// STRICTLY NEVER uses or bundles the third-party GPL-3.0 tinyasr-python PyPI package.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const TINYASR_LICENSE = 'Apache-2.0';
const TINYASR_SOURCE_REPO = 'https://github.com/dkaraush/tinyasr';
const TINYASR_HF_REPO = 'https://huggingface.co/TelegramMessenger/TinyASR';
const TRUSTED_ARTIFACT_HOSTS = Object.freeze([
  'raw.githubusercontent.com',
  'huggingface.co',
]);

// Pinned official Apache-2.0 WASM runtime binaries from dkaraush/tinyasr (main/web/).
const TINYASR_WASM_SPECS = Object.freeze({
  relaxed: Object.freeze({
    id: 'relaxed',
    file: 'tinyasr-relaxed.wasm',
    size: 881201,
    sha256: '02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d',
    url: 'https://raw.githubusercontent.com/dkaraush/tinyasr/main/web/tinyasr-relaxed.wasm',
    license: 'Apache-2.0',
  }),
  standard: Object.freeze({
    id: 'standard',
    file: 'tinyasr.wasm',
    size: 885977,
    sha256: 'feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7',
    url: 'https://raw.githubusercontent.com/dkaraush/tinyasr/main/web/tinyasr.wasm',
    license: 'Apache-2.0',
  }),
});

// Pinned official quantized models & companions from TelegramMessenger/TinyASR (models/).
const TINYASR_MODEL_SPECS = Object.freeze({
  zh: Object.freeze({
    id: 'zh',
    file: 'zh.tzf.gz',
    size: 37248428,
    sha256: '533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/zh.tzf.gz',
    defaultLang: 'zh-Hans',
    languages: Object.freeze(['zh-Hans', 'zh-Hant']),
    license: 'Apache-2.0',
  }),
  'en-ru-uk': Object.freeze({
    id: 'en-ru-uk',
    file: 'en-ru-uk.tzf.gz',
    size: 33400935,
    sha256: '5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/en-ru-uk.tzf.gz',
    defaultLang: 'en',
    languages: Object.freeze(['en', 'ru', 'uk']),
    license: 'Apache-2.0',
  }),
  'id-ms': Object.freeze({
    id: 'id-ms',
    file: 'id-ms.tzf.gz',
    size: 31307736,
    sha256: '5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/id-ms.tzf.gz',
    defaultLang: 'ms',
    languages: Object.freeze(['id', 'ms']),
    license: 'Apache-2.0',
  }),
  yue: Object.freeze({
    id: 'yue',
    file: 'yue.tzf.gz',
    size: 39728127,
    sha256: '8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/yue.tzf.gz',
    defaultLang: 'yue',
    languages: Object.freeze(['yue']),
    license: 'Apache-2.0',
  }),
  silero_vad: Object.freeze({
    id: 'silero_vad',
    file: 'silero_vad.onnx.gz',
    size: 1936861,
    sha256: '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/silero_vad.onnx.gz',
    license: 'MIT',
  }),
  tinylid: Object.freeze({
    id: 'tinylid',
    file: 'tinylid.bin.gz',
    size: 3877996,
    sha256: '40237963d6012b31ac8a62a3efe887f0a1a1a07ed6dd99bf0b3e48b739029876',
    url: 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/tinylid.bin.gz',
    license: 'Apache-2.0',
  }),
});

const DEFAULT_PREINSTALL_PACKS = Object.freeze(['zh', 'en-ru-uk', 'id-ms']);
const DEFAULT_REQUIRED_COMPANIONS = Object.freeze(['silero_vad', 'tinylid']);
const DEFAULT_PREINSTALL_ARTIFACTS = Object.freeze([
  TINYASR_WASM_SPECS.relaxed,
  TINYASR_WASM_SPECS.standard,
  TINYASR_MODEL_SPECS.silero_vad,
  TINYASR_MODEL_SPECS.tinylid,
  TINYASR_MODEL_SPECS.zh,
  TINYASR_MODEL_SPECS['en-ru-uk'],
  TINYASR_MODEL_SPECS['id-ms'],
]);

const DEFAULT_NLC_CONTEXT_TERMS = Object.freeze([
  'NLC',
  'Felix',
  'OpenSky',
  'Hey OpenSky',
  'Switchboard',
  'Memory Loom',
  'Skydive',
  'Work Desk',
  'Pipeline',
  'Antigravity',
  'TinyASR',
  'WhatsApp',
  'Telegram',
]);

const DEFAULT_SINGLISH_CONTEXT_TERMS = Object.freeze([
  'lah',
  'leh',
  'lor',
  'sia',
  'paiseh',
  'makan',
  'tapau',
  'kopi',
  'teh',
  'sian',
  'shiok',
  'chope',
  'walao',
  'bo jio',
  'confirm plus chop',
  'can or not',
  'alamak',
  'kiasu',
  'lepak',
]);

const DEFAULT_LID_CANDIDATES = 'zh-Hans,en,ms,id';
const EN_HIGH_CONFIDENCE_THRESHOLD = 0.90;
const MS_ID_CONFIDENCE_THRESHOLD = 0.60;
const DEFAULT_CONTEXT_SCORE = 1.5;
const DEFAULT_IDLE_UNLOAD_MS = 5 * 60 * 1000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 180 * 1000;
const DEFAULT_FFMPEG_TIMEOUT_MS = 60 * 1000;

function assertApacheTinyAsrSpec(spec) {
  if (!spec || typeof spec !== 'object') {
    throw new Error('Invalid TinyASR artifact specification.');
  }
  if (!/^[0-9a-f]{64}$/i.test(String(spec.sha256 || ''))) {
    throw new Error(`TinyASR artifact ${spec.file || 'unknown'} is missing a pinned SHA-256 hash.`);
  }
  const urlStr = String(spec.url || '');
  if (/pypi\.org|tinyasr-python|yshalsager/i.test(urlStr)) {
    throw new Error('Refusing third-party GPL-3.0 tinyasr-python package; only official Apache-2.0 TinyASR artifacts are permitted.');
  }
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(`Invalid TinyASR artifact URL: ${urlStr}`);
  }
  if (parsed.protocol !== 'https:' || !TRUSTED_ARTIFACT_HOSTS.includes(parsed.hostname)) {
    throw new Error(`Untrusted TinyASR artifact host: ${parsed.hostname}`);
  }
  return spec;
}

function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function isFileVerifiedSync(filePath, spec) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return false;
    if (spec && Number.isFinite(spec.size) && spec.size > 0 && stat.size !== spec.size) return false;
    return true;
  } catch {
    return false;
  }
}

async function ensureArtifactFile(modelsDir, spec, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS, allowDownload = true, verifiedSet = null, onStatus = null } = {}) {
  assertApacheTinyAsrSpec(spec);
  const targetPath = path.join(modelsDir, spec.file);
  if (verifiedSet && verifiedSet.has(targetPath) && fs.existsSync(targetPath)) {
    return { path: targetPath, status: 'already-cached' };
  }
  if (fs.existsSync(targetPath)) {
    try {
      const stat = fs.statSync(targetPath);
      if (stat.isFile() && stat.size === spec.size) {
        const digest = await hashFileSha256(targetPath);
        if (digest === spec.sha256.toLowerCase()) {
          if (verifiedSet) verifiedSet.add(targetPath);
          return { path: targetPath, status: 'already-cached' };
        }
      }
      // Damaged or stale file: discard before re-downloading.
      fs.rmSync(targetPath, { force: true });
    } catch {
      try { fs.rmSync(targetPath, { force: true }); } catch { /* ignore */ }
    }
  }
  if (!allowDownload) {
    throw new Error(`TinyASR artifact ${spec.file} is not cached in ${modelsDir} and downloads are disabled.`);
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation available to download TinyASR artifacts.');
  }

  fs.mkdirSync(modelsDir, { recursive: true });
  if (typeof onStatus === 'function') {
    onStatus({ state: 'downloading', engine: 'tinyasr', detail: `Downloading ${spec.file}` });
  }
  const partialPath = `${targetPath}.partial-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let fd = null;
  try {
    const res = await fetchImpl(spec.url, { signal: controller.signal, redirect: 'follow' });
    if (!res || !res.ok) {
      throw new Error(`Failed to download ${spec.file}: HTTP ${res ? res.status : 'unknown'}`);
    }
    const hash = crypto.createHash('sha256');
    let received = 0;
    fd = fs.openSync(partialPath, 'w');
    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of res.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        received += buf.length;
        if (spec.size > 0 && received > spec.size) {
          throw new Error(`Downloaded ${spec.file} exceeded pinned size (${received} > ${spec.size}).`);
        }
        hash.update(buf);
        fs.writeSync(fd, buf);
      }
    } else {
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      received = buf.length;
      if (spec.size > 0 && received > spec.size) {
        throw new Error(`Downloaded ${spec.file} exceeded pinned size (${received} > ${spec.size}).`);
      }
      hash.update(buf);
      fs.writeSync(fd, buf);
    }
    fs.closeSync(fd);
    fd = null;

    const digest = hash.digest('hex');
    if ((spec.size > 0 && received !== spec.size) || digest !== spec.sha256.toLowerCase()) {
      throw new Error(`SHA-256 or size mismatch for ${spec.file} (got ${received} bytes, ${digest}).`);
    }
    fs.renameSync(partialPath, targetPath);
    if (verifiedSet) verifiedSet.add(targetPath);
    return { path: targetPath, status: 'downloaded' };
  } finally {
    clearTimeout(timer);
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(partialPath, { force: true }); } catch { /* ignore */ }
  }
}

function buildContextStrings({ keyterms = [], callSign = '', extraContext = '' } = {}) {
  const seen = new Set();
  const addUnique = (target, items) => {
    for (const raw of items || []) {
      const clean = String(raw || '').replace(/[\r\n]+/g, ' ').trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      target.push(clean);
    }
  };
  const titleTerms = [];
  if (callSign) addUnique(titleTerms, [callSign]);
  addUnique(titleTerms, keyterms);
  addUnique(titleTerms, DEFAULT_NLC_CONTEXT_TERMS);

  const descTerms = [];
  addUnique(descTerms, DEFAULT_SINGLISH_CONTEXT_TERMS);

  return {
    title: titleTerms.slice(0, 48).join(', '),
    description: descTerms.join(', '),
    caption: String(extraContext || '').trim().slice(0, 512),
  };
}

// Pure language/pack router:
// Default bilingual pack is zh.tzf.gz (handles Mandarin + English + EN<->ZH code-switching cleanly).
// Routes Malay/Indonesian -> id-ms.tzf.gz, pure high-confidence English (>= 0.90) -> en-ru-uk.tzf.gz,
// Cantonese -> yue.tzf.gz (if available, else zh.tzf.gz), and Mandarin/mixed/ambiguous -> zh.tzf.gz.
function selectTinyAsrPackAndLang({
  requestedLanguage = 'auto',
  detectedLang = '',
  detectedProb = 0,
  availablePacks = null,
} = {}) {
  const hasPack = (id) => {
    if (!availablePacks) return Boolean(TINYASR_MODEL_SPECS[id]);
    if (availablePacks instanceof Set) return availablePacks.has(id);
    if (Array.isArray(availablePacks)) return availablePacks.includes(id);
    return Boolean(TINYASR_MODEL_SPECS[id]);
  };

  const req = String(requestedLanguage || 'auto').trim().toLowerCase().replace(/_/g, '-');
  const det = String(detectedLang || '').trim().toLowerCase().replace(/_/g, '-');
  const prob = Number.isFinite(Number(detectedProb)) ? Number(detectedProb) : 0;

  if (req === 'ms' || req === 'id' || req === 'malay' || req === 'indonesian') {
    if (hasPack('id-ms')) {
      return { pack: 'id-ms', lang: req === 'id' || req === 'indonesian' ? 'id' : 'ms', reason: 'explicit-id-ms' };
    }
  }
  if (req === 'yue' || req === 'yue-en' || req === 'zh-hk' || req === 'cantonese') {
    if (hasPack('yue')) {
      return { pack: 'yue', lang: 'yue', reason: 'explicit-yue' };
    }
    return { pack: 'zh', lang: 'zh-Hans', reason: 'yue-fallback-zh' };
  }
  if (req === 'zh' || req === 'zh-en' || req === 'zh-cn' || req === 'zh-sg' || req === 'zh-hans' || req === 'cmn' || req === 'mandarin') {
    return { pack: 'zh', lang: 'zh-Hans', reason: 'explicit-zh-bilingual' };
  }
  if (req === 'zh-tw' || req === 'zh-hant') {
    return { pack: 'zh', lang: 'zh-Hant', reason: 'explicit-zh-hant' };
  }
  if (req === 'ru' || req === 'uk') {
    if (hasPack('en-ru-uk')) {
      return { pack: 'en-ru-uk', lang: req, reason: 'explicit-en-ru-uk' };
    }
  }

  // Bilingual / auto / English default mode: use tinylid decision when present.
  if ((det === 'ms' || det === 'id') && prob >= MS_ID_CONFIDENCE_THRESHOLD && hasPack('id-ms')) {
    return { pack: 'id-ms', lang: det, reason: `tinylid-${det}` };
  }
  if (det === 'en' && prob >= EN_HIGH_CONFIDENCE_THRESHOLD && hasPack('en-ru-uk')) {
    return { pack: 'en-ru-uk', lang: 'en', reason: 'tinylid-en-high-conf' };
  }
  if (det === 'zh' || det === 'zh-hans' || det === 'zh-hant') {
    return { pack: 'zh', lang: 'zh-Hans', reason: 'tinylid-zh-bilingual' };
  }

  // Default bilingual pack handles English, Mandarin, EN<->ZH code-switching, and noisy mics cleanly.
  if (hasPack('zh')) {
    return { pack: 'zh', lang: 'zh-Hans', reason: det ? `default-bilingual-from-${det}` : 'default-bilingual-zh' };
  }
  if (hasPack('en-ru-uk')) {
    return { pack: 'en-ru-uk', lang: 'en', reason: 'fallback-en-ru-uk' };
  }
  return { pack: 'zh', lang: 'zh-Hans', reason: 'default-zh' };
}

// Pure-JS WAV decoder supporting PCM16, PCM24, PCM32, and IEEE Float32, mono or multi-channel,
// resampled linearly to 16 kHz mono Float32 [-1, 1].
function isWavBuffer(buf) {
  return Buffer.isBuffer(buf)
    && buf.length >= 44
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WAVE';
}

function resampleLinear(samples, fromRate, toRate = 16000) {
  if (!samples || samples.length === 0) return new Float32Array(0);
  if (fromRate === toRate) return samples instanceof Float32Array ? samples : Float32Array.from(samples);
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] || 0;
    const s1 = idx + 1 < samples.length ? samples[idx + 1] : s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

function decodeWavToFloat32Mono16k(buf) {
  if (!isWavBuffer(buf)) {
    throw new Error('Buffer is not a RIFF/WAVE file.');
  }
  let pos = 12;
  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataSize = 0;

  while (pos + 8 <= buf.length) {
    const chunkId = buf.toString('latin1', pos, pos + 4);
    const chunkSize = buf.readUInt32LE(pos + 4);
    const chunkData = pos + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16 && chunkData + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(chunkData);
      numChannels = buf.readUInt16LE(chunkData + 2);
      sampleRate = buf.readUInt32LE(chunkData + 4);
      bitsPerSample = buf.readUInt16LE(chunkData + 14);
      // WAVE_FORMAT_EXTENSIBLE (0xFFFE): read SubFormat GUID first 2 bytes at offset +24
      if (audioFormat === 0xFFFE && chunkSize >= 40 && chunkData + 26 <= buf.length) {
        audioFormat = buf.readUInt16LE(chunkData + 24);
      }
    } else if (chunkId === 'data') {
      dataStart = chunkData;
      dataSize = Math.min(chunkSize, Math.max(0, buf.length - chunkData));
      break;
    }
    pos = chunkData + chunkSize + (chunkSize & 1);
  }

  if (dataStart < 0 || dataSize <= 0 || numChannels <= 0 || sampleRate <= 0) {
    return new Float32Array(0);
  }
  const bytesPerSample = Math.max(1, bitsPerSample >> 3);
  const frameSize = bytesPerSample * numChannels;
  const frameCount = Math.floor(dataSize / frameSize);
  const mono = new Float32Array(frameCount);

  for (let i = 0; i < frameCount; i += 1) {
    let sum = 0;
    const frameOff = dataStart + i * frameSize;
    for (let ch = 0; ch < numChannels; ch += 1) {
      const off = frameOff + ch * bytesPerSample;
      let v = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        v = buf.readFloatLE(off);
      } else if (audioFormat === 1 && bitsPerSample === 16) {
        v = buf.readInt16LE(off) / 32768.0;
      } else if (audioFormat === 1 && bitsPerSample === 24) {
        let s = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16);
        if (s & 0x800000) s |= ~0xffffff;
        v = s / 8388608.0;
      } else if (audioFormat === 1 && bitsPerSample === 32) {
        v = buf.readInt32LE(off) / 2147483648.0;
      } else if (audioFormat === 1 && bitsPerSample === 8) {
        v = (buf[off] - 128) / 128.0;
      }
      sum += v;
    }
    mono[i] = Math.max(-1, Math.min(1, sum / numChannels));
  }
  return resampleLinear(mono, sampleRate, 16000);
}

function extensionForMimeType(mimeType = '') {
  const norm = String(mimeType || '').toLowerCase();
  if (norm.includes('wav')) return 'wav';
  if (norm.includes('mpeg') || norm.includes('mp3')) return 'mp3';
  if (norm.includes('mp4') || norm.includes('m4a')) return 'm4a';
  if (norm.includes('ogg') || norm.includes('opus')) return 'ogg';
  if (norm.includes('flac')) return 'flac';
  return 'webm';
}

function decodeViaFfmpeg({ audioBuffer, audioPath, mimeType, ffmpegBin = 'ffmpeg', timeoutMs = DEFAULT_FFMPEG_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-tinyasr-dec-'));
    const inPath = audioPath && fs.existsSync(audioPath)
      ? audioPath
      : path.join(tmpDir, `in.${extensionForMimeType(mimeType)}`);
    const outWav = path.join(tmpDir, 'out.wav');
    try {
      if (!audioPath || !fs.existsSync(audioPath)) {
        fs.writeFileSync(inPath, audioBuffer);
      }
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      reject(err);
      return;
    }
    execFile(
      ffmpegBin,
      ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', inPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outWav],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        try {
          if (err) {
            reject(new Error(`ffmpeg audio decode failed: ${String(stderr || err.message || err).trim()}`));
            return;
          }
          const wavBuf = fs.readFileSync(outWav);
          resolve(decodeWavToFloat32Mono16k(wavBuf));
        } catch (readErr) {
          reject(readErr);
        } finally {
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      },
    );
  });
}

async function decodeAudioToFloat32Mono16k({ audioBuffer, audioPath = '', mimeType = '', pcmFloat32 = null, sampleRate = 16000, ffmpegBin = 'ffmpeg' } = {}) {
  if (pcmFloat32 instanceof Float32Array) {
    return resampleLinear(pcmFloat32, sampleRate, 16000);
  }
  if (Buffer.isBuffer(audioBuffer) && isWavBuffer(audioBuffer)) {
    return decodeWavToFloat32Mono16k(audioBuffer);
  }
  if (audioPath && fs.existsSync(audioPath)) {
    const head = Buffer.alloc(12);
    const fd = fs.openSync(audioPath, 'r');
    try { fs.readSync(fd, head, 0, 12, 0); } finally { fs.closeSync(fd); }
    if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WAVE') {
      return decodeWavToFloat32Mono16k(fs.readFileSync(audioPath));
    }
  }
  if ((!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) && (!audioPath || !fs.existsSync(audioPath))) {
    throw new Error('TinyASR requires an audioBuffer, pcmFloat32, or existing audioPath.');
  }
  return decodeViaFfmpeg({ audioBuffer, audioPath, mimeType, ffmpegBin });
}

function joinTinyAsrWords(words) {
  let text = '';
  for (const w of words || []) {
    if (!w || typeof w.text !== 'string' || !w.text) continue;
    if (!text || w.join) text += w.text;
    else text += ` ${w.text}`;
  }
  return text.trim();
}

function formatSrtTimestamp(sec) {
  const msTotal = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const hours = Math.floor(msTotal / 3600000);
  const minutes = Math.floor((msTotal % 3600000) / 60000);
  const seconds = Math.floor((msTotal % 60000) / 1000);
  const millis = msTotal % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

function wordsToSrtCues(words, style = 'phrases') {
  const clean = (words || []).filter((w) => w && typeof w.text === 'string' && w.text.trim());
  if (!clean.length) return [];
  if (style === 'words') {
    return clean.map((w) => {
      const start = Number.isFinite(Number(w.start)) ? Number(w.start) : 0;
      const end = Number.isFinite(Number(w.end)) && Number(w.end) > start ? Number(w.end) : start + 0.25;
      return {
        time: `${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}`,
        body: w.text.trim(),
      };
    });
  }
  const cues = [];
  let bucket = [];
  const flush = () => {
    if (!bucket.length) return;
    const start = Number.isFinite(Number(bucket[0].start)) ? Number(bucket[0].start) : 0;
    const last = bucket[bucket.length - 1];
    const end = Number.isFinite(Number(last.end)) && Number(last.end) > start ? Number(last.end) : start + 0.5;
    const body = joinTinyAsrWords(bucket);
    if (body) {
      cues.push({
        time: `${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}`,
        body,
      });
    }
    bucket = [];
  };
  for (const w of clean) {
    if (bucket.length > 0) {
      const prev = bucket[bucket.length - 1];
      const gap = (Number(w.start) || 0) - (Number(prev.end) || 0);
      const currentText = joinTinyAsrWords(bucket);
      const endsSentence = /[.!?。？！]$/.test(currentText);
      if (endsSentence || gap >= 1.2 || (currentText.length + w.text.length >= 42 && !w.join)) {
        flush();
      }
    }
    bucket.push(w);
  }
  flush();
  return cues;
}

function readWasmCString(memory, ptr) {
  if (!ptr) return '';
  const u8 = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < u8.length && u8[end] !== 0) end += 1;
  return Buffer.from(memory.buffer, ptr, end - ptr).toString('utf8');
}

function createTinyAsrRuntime({
  modelsDir,
  fetchImpl = globalThis.fetch,
  ffmpegBin = 'ffmpeg',
  idleUnloadMs = DEFAULT_IDLE_UNLOAD_MS,
  allowDownload = true,
  contextScore = DEFAULT_CONTEXT_SCORE,
  onStatus = null,
} = {}) {
  if (!modelsDir) {
    throw new Error('createTinyAsrRuntime requires modelsDir.');
  }
  const verifiedSet = new Set();
  let wasmExports = null;
  let wasmVariant = null;
  let vadBytes = null;
  let lidHandle = 0;
  let loadedPackId = null;
  let modelHandle = 0;
  let idleTimer = null;
  let queue = Promise.resolve();

  function enqueue(fn) {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleUnload() {
    clearIdleTimer();
    if (!(idleUnloadMs > 0)) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      unload();
    }, idleUnloadMs);
    idleTimer.unref?.();
  }

  function allocBytes(buf) {
    const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf);
    const ptr = wasmExports.tinyasr_alloc(bytes.length);
    new Uint8Array(wasmExports.memory.buffer, ptr, bytes.length).set(bytes);
    return { ptr, len: bytes.length };
  }

  function allocCString(str) {
    const buf = Buffer.from(`${String(str || '')}\0`, 'utf8');
    return allocBytes(buf);
  }

  function allocFloat32(arr) {
    const f32 = arr instanceof Float32Array ? arr : Float32Array.from(arr);
    const ptr = wasmExports.tinyasr_alloc(f32.byteLength);
    new Float32Array(wasmExports.memory.buffer, ptr, f32.length).set(f32);
    return { ptr, byteLength: f32.byteLength, length: f32.length };
  }

  async function ensureWasm(statusCb) {
    if (wasmExports) return wasmExports;
    const cb = statusCb || onStatus;
    const relaxedRes = await ensureArtifactFile(modelsDir, TINYASR_WASM_SPECS.relaxed, {
      fetchImpl,
      allowDownload,
      verifiedSet,
      onStatus: cb,
    });
    try {
      const wasmBuf = fs.readFileSync(relaxedRes.path);
      const { instance } = await WebAssembly.instantiate(wasmBuf, {
        env: { now: () => performance.now() / 1000.0 },
      });
      wasmExports = instance.exports;
      wasmVariant = 'relaxed';
      return wasmExports;
    } catch (err) {
      const isCompileErr = err instanceof WebAssembly.CompileError || /compile|simd|relaxed/i.test(String(err && err.message));
      if (!isCompileErr) throw err;
      const stdRes = await ensureArtifactFile(modelsDir, TINYASR_WASM_SPECS.standard, {
        fetchImpl,
        allowDownload,
        verifiedSet,
        onStatus: cb,
      });
      const wasmBuf = fs.readFileSync(stdRes.path);
      const { instance } = await WebAssembly.instantiate(wasmBuf, {
        env: { now: () => performance.now() / 1000.0 },
      });
      wasmExports = instance.exports;
      wasmVariant = 'standard';
      return wasmExports;
    }
  }

  async function ensureVadBytes(statusCb) {
    if (vadBytes) return vadBytes;
    const res = await ensureArtifactFile(modelsDir, TINYASR_MODEL_SPECS.silero_vad, {
      fetchImpl,
      allowDownload,
      verifiedSet,
      onStatus: statusCb || onStatus,
    });
    vadBytes = zlib.gunzipSync(fs.readFileSync(res.path));
    return vadBytes;
  }

  async function ensureTinyLid(statusCb) {
    await ensureWasm(statusCb);
    if (lidHandle) return lidHandle;
    const lidRes = await ensureArtifactFile(modelsDir, TINYASR_MODEL_SPECS.tinylid, {
      fetchImpl,
      allowDownload,
      verifiedSet,
      onStatus: statusCb || onStatus,
    });
    const vad = await ensureVadBytes(statusCb);
    const lidBuf = zlib.gunzipSync(fs.readFileSync(lidRes.path));
    const lidAlloc = allocBytes(lidBuf);
    try {
      lidHandle = wasmExports.tinylid_load(lidAlloc.ptr, lidAlloc.len);
    } finally {
      wasmExports.tinyasr_dealloc(lidAlloc.ptr, lidAlloc.len);
    }
    if (!lidHandle) {
      throw new Error('tinylid_load returned NULL.');
    }
    const vadAlloc = allocBytes(vad);
    try {
      wasmExports.tinylid_set_vad(lidHandle, vadAlloc.ptr, vadAlloc.len);
    } finally {
      wasmExports.tinyasr_dealloc(vadAlloc.ptr, vadAlloc.len);
    }
    return lidHandle;
  }

  async function ensurePackLoaded(packId, statusCb) {
    const spec = TINYASR_MODEL_SPECS[packId];
    if (!spec) throw new Error(`Unknown TinyASR model pack: ${packId}`);
    await ensureWasm(statusCb);
    if (loadedPackId === packId && modelHandle) return modelHandle;
    const cb = statusCb || onStatus;
    const packRes = await ensureArtifactFile(modelsDir, spec, {
      fetchImpl,
      allowDownload,
      verifiedSet,
      onStatus: cb,
    });
    const vad = await ensureVadBytes(cb);
    if (modelHandle) {
      wasmExports.tinyasr_free(modelHandle);
      modelHandle = 0;
      loadedPackId = null;
    }
    if (typeof cb === 'function') {
      cb({ state: 'loading', engine: 'tinyasr', detail: `Loading TinyASR ${packId} pack` });
    }
    const asrBuf = zlib.gunzipSync(fs.readFileSync(packRes.path));
    const asrAlloc = allocBytes(asrBuf);
    const vadAlloc = allocBytes(vad);
    const errPtr = wasmExports.tinyasr_alloc(512);
    try {
      modelHandle = wasmExports.tinyasr_load(asrAlloc.ptr, asrAlloc.len, vadAlloc.ptr, vadAlloc.len, errPtr, 512);
      if (!modelHandle) {
        const msg = readWasmCString(wasmExports.memory, errPtr) || 'unknown load error';
        throw new Error(`tinyasr_load(${packId}) failed: ${msg}`);
      }
      loadedPackId = packId;
      return modelHandle;
    } finally {
      wasmExports.tinyasr_dealloc(asrAlloc.ptr, asrAlloc.len);
      wasmExports.tinyasr_dealloc(vadAlloc.ptr, vadAlloc.len);
      wasmExports.tinyasr_dealloc(errPtr, 512);
    }
  }

  function detectLanguageWithLid(pcmFloat32, candidates = DEFAULT_LID_CANDIDATES) {
    if (!lidHandle || !pcmFloat32 || pcmFloat32.length === 0) {
      return { ok: false, lang: '', prob: 0 };
    }
    const pcmAlloc = allocFloat32(pcmFloat32);
    const candAlloc = allocCString(candidates);
    const langOutPtr = wasmExports.tinyasr_alloc(32);
    const probOutPtr = wasmExports.tinyasr_alloc(4);
    try {
      new Uint8Array(wasmExports.memory.buffer, langOutPtr, 32).fill(0);
      new Float32Array(wasmExports.memory.buffer, probOutPtr, 1)[0] = 0;
      const rc = wasmExports.tinylid_detect(
        lidHandle,
        pcmAlloc.ptr,
        pcmAlloc.length,
        candAlloc.ptr,
        langOutPtr,
        32,
        probOutPtr,
      );
      if (rc !== 1) return { ok: false, lang: '', prob: 0 };
      const lang = readWasmCString(wasmExports.memory, langOutPtr);
      const prob = new Float32Array(wasmExports.memory.buffer, probOutPtr, 1)[0] || 0;
      return { ok: true, lang, prob };
    } finally {
      wasmExports.tinyasr_dealloc(pcmAlloc.ptr, pcmAlloc.byteLength);
      wasmExports.tinyasr_dealloc(candAlloc.ptr, candAlloc.len);
      wasmExports.tinyasr_dealloc(langOutPtr, 32);
      wasmExports.tinyasr_dealloc(probOutPtr, 4);
    }
  }

  function runLoadedPackOnPcm(pcmFloat32, langCode, context) {
    const langAlloc = allocCString(langCode);
    const errPtr = wasmExports.tinyasr_alloc(512);
    let fileHandle = 0;
    try {
      fileHandle = wasmExports.tinyasr_file_new(modelHandle, langAlloc.ptr, 0, errPtr, 512);
      if (!fileHandle) {
        const msg = readWasmCString(wasmExports.memory, errPtr) || 'tinyasr_file_new returned NULL';
        throw new Error(`tinyasr_file_new(${langCode}) failed: ${msg}`);
      }
      if (context && (context.title || context.description || context.caption)) {
        const titleAlloc = context.title ? allocCString(context.title) : null;
        const descAlloc = context.description ? allocCString(context.description) : null;
        const capAlloc = context.caption ? allocCString(context.caption) : null;
        try {
          wasmExports.tinyasr_file_set_context(
            fileHandle,
            titleAlloc ? titleAlloc.ptr : 0,
            descAlloc ? descAlloc.ptr : 0,
            capAlloc ? capAlloc.ptr : 0,
            Number.isFinite(contextScore) && contextScore > 0 ? contextScore : DEFAULT_CONTEXT_SCORE,
          );
        } finally {
          if (titleAlloc) wasmExports.tinyasr_dealloc(titleAlloc.ptr, titleAlloc.len);
          if (descAlloc) wasmExports.tinyasr_dealloc(descAlloc.ptr, descAlloc.len);
          if (capAlloc) wasmExports.tinyasr_dealloc(capAlloc.ptr, capAlloc.len);
        }
      }

      const words = [];
      const drain = () => {
        for (;;) {
          const ptr = wasmExports.tinyasr_file_next(fileHandle);
          if (!ptr) break;
          const jsonStr = readWasmCString(wasmExports.memory, ptr);
          try {
            const arr = JSON.parse(jsonStr);
            if (Array.isArray(arr)) {
              for (const w of arr) {
                if (w && typeof w.text === 'string') words.push(w);
              }
            }
          } catch { /* ignore non-JSON chunk */ }
        }
      };

      // Feed audio in bounded 30-second chunks (480,000 samples) so WASM heap stays tiny even for long files.
      const CHUNK_SAMPLES = 16000 * 30;
      for (let off = 0; off < pcmFloat32.length; off += CHUNK_SAMPLES) {
        const slice = pcmFloat32.subarray(off, Math.min(pcmFloat32.length, off + CHUNK_SAMPLES));
        const pcmAlloc = allocFloat32(slice);
        try {
          wasmExports.tinyasr_file_push(fileHandle, pcmAlloc.ptr, pcmAlloc.length);
        } finally {
          wasmExports.tinyasr_dealloc(pcmAlloc.ptr, pcmAlloc.byteLength);
        }
        drain();
      }
      wasmExports.tinyasr_file_finish(fileHandle);
      drain();
      return { words, text: joinTinyAsrWords(words) };
    } finally {
      if (fileHandle) wasmExports.tinyasr_file_free(fileHandle);
      wasmExports.tinyasr_dealloc(langAlloc.ptr, langAlloc.len);
      wasmExports.tinyasr_dealloc(errPtr, 512);
    }
  }

  function listCachedPacks() {
    const out = [];
    for (const id of ['zh', 'en-ru-uk', 'id-ms', 'yue']) {
      const spec = TINYASR_MODEL_SPECS[id];
      if (isFileVerifiedSync(path.join(modelsDir, spec.file), spec)) out.push(id);
    }
    return out;
  }

  function isReadySync() {
    const hasWasm = isFileVerifiedSync(path.join(modelsDir, TINYASR_WASM_SPECS.relaxed.file), TINYASR_WASM_SPECS.relaxed)
      || isFileVerifiedSync(path.join(modelsDir, TINYASR_WASM_SPECS.standard.file), TINYASR_WASM_SPECS.standard);
    const hasVad = isFileVerifiedSync(path.join(modelsDir, TINYASR_MODEL_SPECS.silero_vad.file), TINYASR_MODEL_SPECS.silero_vad);
    const hasZh = isFileVerifiedSync(path.join(modelsDir, TINYASR_MODEL_SPECS.zh.file), TINYASR_MODEL_SPECS.zh);
    return hasWasm && hasVad && hasZh;
  }

  async function preinstall({ packs = DEFAULT_PREINSTALL_PACKS, timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS, onStatus: statusCb = null } = {}) {
    return enqueue(async () => {
      const cb = statusCb || onStatus;
      const items = [
        TINYASR_WASM_SPECS.relaxed,
        TINYASR_WASM_SPECS.standard,
        TINYASR_MODEL_SPECS.silero_vad,
        TINYASR_MODEL_SPECS.tinylid,
      ];
      for (const packId of packs) {
        if (TINYASR_MODEL_SPECS[packId]) items.push(TINYASR_MODEL_SPECS[packId]);
      }
      const files = {};
      let downloadedCount = 0;
      for (const spec of items) {
        const res = await ensureArtifactFile(modelsDir, spec, {
          fetchImpl,
          timeoutMs,
          allowDownload: true,
          verifiedSet,
          onStatus: cb,
        });
        files[spec.file] = res.status;
        if (res.status === 'downloaded') downloadedCount += 1;
      }
      return {
        ok: true,
        status: downloadedCount > 0 ? 'downloaded' : 'already-cached',
        modelsDir,
        license: TINYASR_LICENSE,
        packs: [...packs],
        files,
      };
    });
  }

  async function transcribe({
    audioBuffer = null,
    audioPath = '',
    mimeType = 'audio/wav',
    pcmFloat32 = null,
    sampleRate = 16000,
    language = 'auto',
    keyterms = [],
    callSign = '',
    extraContext = '',
    onStatus: statusCb = null,
  } = {}) {
    return enqueue(async () => {
      clearIdleTimer();
      try {
        const cb = statusCb || onStatus;
        const pcm = await decodeAudioToFloat32Mono16k({
          audioBuffer,
          audioPath,
          mimeType,
          pcmFloat32,
          sampleRate,
          ffmpegBin,
        });
        if (!pcm || pcm.length === 0) {
          return {
            ok: true,
            text: '',
            words: [],
            engine: 'tinyasr',
            pack: 'zh',
            language: 'zh-Hans',
            detectedLanguage: '',
            detectedConfidence: 0,
            wasmVariant: wasmVariant || 'relaxed',
            elapsedMs: 0,
          };
        }

        const t0 = performance.now();
        await ensureWasm(cb);
        const reqNorm = String(language || 'auto').trim().toLowerCase().replace(/_/g, '-');
        const needsLid = !reqNorm || reqNorm === 'auto' || reqNorm === 'en' || reqNorm.startsWith('en-');

        let detectedLang = '';
        let detectedProb = 0;
        if (needsLid) {
          try {
            await ensureTinyLid(cb);
            const det = detectLanguageWithLid(pcm, DEFAULT_LID_CANDIDATES);
            if (det.ok) {
              detectedLang = det.lang;
              detectedProb = det.prob;
            }
          } catch {
            // tinylid unavailable (e.g. offline without cache): fall through safely to bilingual zh default.
          }
        }

        const availablePacks = allowDownload ? null : new Set(listCachedPacks());
        let chosen = selectTinyAsrPackAndLang({
          requestedLanguage: language,
          detectedLang,
          detectedProb,
          availablePacks,
        });

        await ensurePackLoaded(chosen.pack, cb);
        const context = buildContextStrings({ keyterms, callSign, extraContext });
        let decoded = runLoadedPackOnPcm(pcm, chosen.lang, context);

        // Safety fallback: if en-ru-uk or id-ms produced blank on non-silent audio (e.g., code-switched Mandarin),
        // retry once on the bilingual zh.tzf.gz pack so Mandarin/mixed speech never returns empty.
        if (!decoded.text && chosen.pack !== 'zh' && (allowDownload || listCachedPacks().includes('zh'))) {
          chosen = { pack: 'zh', lang: 'zh-Hans', reason: `blank-retry-from-${chosen.pack}` };
          await ensurePackLoaded('zh', cb);
          decoded = runLoadedPackOnPcm(pcm, 'zh-Hans', context);
        }

        const elapsedMs = Math.round((performance.now() - t0) * 10) / 10;
        return {
          ok: true,
          text: decoded.text,
          words: decoded.words,
          engine: 'tinyasr',
          pack: chosen.pack,
          language: chosen.lang,
          routingReason: chosen.reason,
          detectedLanguage: detectedLang,
          detectedConfidence: Math.round(detectedProb * 1000) / 1000,
          wasmVariant: wasmVariant || 'relaxed',
          elapsedMs,
        };
      } finally {
        scheduleIdleUnload();
      }
    });
  }

  function unload() {
    clearIdleTimer();
    if (wasmExports) {
      if (modelHandle) {
        try { wasmExports.tinyasr_free(modelHandle); } catch { /* ignore */ }
        modelHandle = 0;
        loadedPackId = null;
      }
      if (lidHandle) {
        try { wasmExports.tinylid_free(lidHandle); } catch { /* ignore */ }
        lidHandle = 0;
      }
    }
    vadBytes = null;
    wasmExports = null;
    wasmVariant = null;
  }

  function getStatus() {
    return {
      engine: 'tinyasr',
      license: TINYASR_LICENSE,
      modelsDir,
      ready: isReadySync(),
      loadedPack: loadedPackId,
      lidLoaded: Boolean(lidHandle),
      wasmVariant,
      cachedPacks: listCachedPacks(),
    };
  }

  return {
    preinstall,
    transcribe,
    unload,
    isReadySync,
    listCachedPacks,
    getStatus,
  };
}

module.exports = {
  TINYASR_LICENSE,
  TINYASR_SOURCE_REPO,
  TINYASR_HF_REPO,
  TRUSTED_ARTIFACT_HOSTS,
  TINYASR_WASM_SPECS,
  TINYASR_MODEL_SPECS,
  DEFAULT_PREINSTALL_PACKS,
  DEFAULT_REQUIRED_COMPANIONS,
  DEFAULT_PREINSTALL_ARTIFACTS,
  DEFAULT_NLC_CONTEXT_TERMS,
  DEFAULT_SINGLISH_CONTEXT_TERMS,
  DEFAULT_LID_CANDIDATES,
  EN_HIGH_CONFIDENCE_THRESHOLD,
  MS_ID_CONFIDENCE_THRESHOLD,
  assertApacheTinyAsrSpec,
  buildContextStrings,
  selectTinyAsrPackAndLang,
  isWavBuffer,
  decodeWavToFloat32Mono16k,
  decodeAudioToFloat32Mono16k,
  joinTinyAsrWords,
  formatSrtTimestamp,
  wordsToSrtCues,
  ensureArtifactFile,
  createTinyAsrRuntime,
};
