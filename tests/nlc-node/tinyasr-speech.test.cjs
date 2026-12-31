'use strict';
// Verify NLC Node defaults local desktop transcription (captions_from_audio)
// and offline/fallback /v1/voice/transcribe to official Apache-2.0 Telegram TinyASR
// (bilingual zh.tzf.gz default + tinylid routing to en-ru-uk & id-ms + Silero VAD + NLC/Singlish biasing),
// while preserving paired NLC server relay (for OpenAI subscription on awake commands) and whisper fallback.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tinyAsr = require('../../lib/nlc-node/tinyasr-runtime.cjs');
const speechMod = require('../../lib/nlc-node/modules/speech.cjs');
const { createNodeApp } = require('../../lib/nlc-node/app.cjs');

const FFMPEG = process.env.TEST_FFMPEG || 'ffmpeg';
const FFPROBE = process.env.TEST_FFPROBE || 'ffprobe';

function writeSineWav(filePath, seconds = 2, rate = 16000) {
  const n = rate * seconds;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += 1) {
    buf.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

test('1. NLC Node TinyASR runtime uses strictly official Apache-2.0 artifacts with pinned SHA-256 hashes', () => {
  assert.equal(tinyAsr.TINYASR_LICENSE, 'Apache-2.0');
  const all = [
    ...Object.values(tinyAsr.TINYASR_WASM_SPECS),
    ...Object.values(tinyAsr.TINYASR_MODEL_SPECS),
  ];
  for (const spec of all) {
    assert.doesNotThrow(() => tinyAsr.assertApacheTinyAsrSpec(spec));
    assert.ok(!/tinyasr-python|pypi\.org|yshalsager/i.test(spec.url));
  }
  assert.equal(tinyAsr.selectTinyAsrPackAndLang({ requestedLanguage: 'auto' }).pack, 'zh');
  assert.equal(tinyAsr.selectTinyAsrPackAndLang({ requestedLanguage: 'auto', detectedLang: 'en', detectedProb: 0.95 }).pack, 'en-ru-uk');
  assert.equal(tinyAsr.selectTinyAsrPackAndLang({ requestedLanguage: 'auto', detectedLang: 'ms', detectedProb: 0.85 }).pack, 'id-ms');
});

test('2. NLC Node captions_from_audio defaults to TinyASR and writes SRT + transcript from word timestamps', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-tinyasr-speech-'));
  const modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-tinyasr-models-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(modelsDir, { recursive: true, force: true });
  });

  const clipPath = path.join(root, 'demo.wav');
  writeSineWav(clipPath, 2, 16000);

  const seenCalls = [];
  const fakeTinyAsr = {
    async transcribe(opts) {
      seenCalls.push(opts);
      return {
        ok: true,
        engine: 'tinyasr',
        pack: 'zh',
        language: 'zh-Hans',
        text: '明天下午3点 we have a Zoom call.',
        words: [
          { text: '明天下午3点', start: 0.1, end: 0.9, join: false },
          { text: 'we', start: 1.0, end: 1.15, join: false },
          { text: 'have', start: 1.16, end: 1.3, join: false },
          { text: 'a', start: 1.31, end: 1.35, join: false },
          { text: 'Zoom', start: 1.36, end: 1.6, join: false },
          { text: 'call.', start: 1.61, end: 1.9, join: false },
        ],
      };
    },
    unload() {},
  };

  const pathGuard = {
    async resolve(label, rel) {
      const clean = String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
      return { realPath: path.resolve(root, clean), grant: { label }, relPath: clean };
    },
  };
  let whisperCalled = false;
  const mod = speechMod.createSpeechModule({
    pathGuard,
    resolveFfmpeg: () => ({ ffmpeg: FFMPEG, ffprobe: FFPROBE }),
    resolveWhisper: () => { whisperCalled = true; return null; },
    nodeDir: root,
    modelsDir,
    tinyAsrRuntime: fakeTinyAsr,
  });

  const { jobId } = await mod.captions_from_audio({ folder: 'Footage', path: 'demo.wav', language: 'auto', output_name: 'demo-out' });
  let status = null;
  for (let i = 0; i < 200; i += 1) {
    status = await mod.captions_status({ job_id: jobId });
    if (status.state !== 'running') break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(status.state, 'done', JSON.stringify(status));
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].language, 'auto');
  assert.equal(whisperCalled, true); // probed optionally without failing when null!
  const srt = fs.readFileSync(path.join(root, 'demo-out.srt'), 'utf8');
  const txt = fs.readFileSync(path.join(root, 'demo-out.txt'), 'utf8');
  assert.match(srt, /00:00:00,100 --> 00:00:01,900/);
  assert.match(srt, /明天下午3点 we have a Zoom call\./);
  assert.match(txt, /明天下午3点 we have a Zoom call\./);
});

test('3. NLC Node /v1/voice/transcribe falls back cleanly to local TinyASR when unpaired/offline', async (t) => {
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-tinyasr-relay-'));
  let app = null;
  t.after(async () => {
    if (app) await app.stop().catch(() => {});
    fs.rmSync(stateRoot, { recursive: true, force: true });
  });

  const noopProtector = { protect: async (b) => b, unprotect: async (b) => b };
  const fakeTiny = {
    isReadySync: () => true,
    async transcribe(opts) {
      return {
        ok: true,
        text: 'Hey OpenSky check my calendar',
        engine: 'tinyasr',
        pack: 'zh',
        language: opts.language || 'zh-Hans',
      };
    },
    unload() {},
  };
  const homeDir = path.join(stateRoot, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  app = createNodeApp({
    stateRoot,
    homeDir,
    env: {},
    origin: 'http://127.0.0.1:1',
    platform: 'win32',
    protector: noopProtector,
    installRaeaImpl: async () => {},
    installSkydiveImpl: async () => {},
    registerOpenskyMcpImpl: async () => {},
    centralOptions: { disableMail: true, disableWatchdog: true, readMailCredentials: () => [] },
    voiceTinyAsrRuntime: fakeTiny,
    WebSocketImpl: class FakeWs { close() {} send() {} },
  });
  await app.start();
  const ep = app.localEndpoint();
  const tok = app.controller.localToken();

  const res = await fetch(`http://${ep.host}:${ep.port}/v1/voice/transcribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ audioBase64: Buffer.from('RIFFoffline').toString('base64'), mimeType: 'audio/wav', language: 'auto', purpose: 'wake' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.engine, 'tinyasr');
  assert.equal(body.pack, 'zh');
  assert.equal(body.localFallback, true);
  assert.equal(body.text, 'Hey OpenSky check my calendar');
});
