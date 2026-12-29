'use strict';
// Skydive local settings and OS-protected optional BYO live-stream API key.
// Default mode is "hybrid" (fresh snapshots driven by the user's connected NLC assistant, no extra API key).
// Optional "live" mode uses a user-supplied pay-as-you-go API key (Gemini Live or OpenAI Realtime) with caps.
// "nlc-addon" is reserved for a future capped NLC add-on without changing the storage contract.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ensureStateRoot, resolveStateRoot } = require('./local-state.cjs');
const { VOICE_DEFAULTS, normalizeVoice, mergeVoice } = require('./opensky-voice.cjs');

const CONFIG_FILENAME = 'skydive-config.json';
const LIVE_KEY_FILENAME = 'skydive-live-key.bin';

const VALID_MODES = Object.freeze(['hybrid', 'live', 'nlc-addon']);
const VALID_LIVE_PROVIDERS = Object.freeze(['', 'gemini-live', 'openai-realtime']);

const DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'hybrid',
  autoAllow: false,
  autoUpdate: false,
  liveProvider: '',
  sessionCapMinutes: 15,
  spendCapUsd: 5,
  updateChannel: 'stable',
  voice: VOICE_DEFAULTS,
  // The first-run setup wizard: the step the person is on, and whether they finished it.
  wizard: Object.freeze({ done: false, step: '', again: false }),
  // A plan was chosen and its sign-in is still open.
  signInOpen: false,
});

function writeAtomic(file, data, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n * 100) / 100));
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = VALID_MODES.includes(src.mode) ? src.mode : DEFAULTS.mode;
  const liveProvider = VALID_LIVE_PROVIDERS.includes(src.liveProvider) ? src.liveProvider : DEFAULTS.liveProvider;
  const updateChannel = src.updateChannel === 'beta' ? 'beta' : 'stable';
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULTS.enabled,
    mode,
    autoAllow: typeof src.autoAllow === 'boolean' ? src.autoAllow : DEFAULTS.autoAllow,
    // Upstream automatic OpenSky updates are permanently disabled for the NLC fork.
    autoUpdate: false,
    liveProvider,
    sessionCapMinutes: Math.round(clampNumber(src.sessionCapMinutes, 1, 240, DEFAULTS.sessionCapMinutes)),
    spendCapUsd: clampNumber(src.spendCapUsd, 0, 500, DEFAULTS.spendCapUsd),
    updateChannel,
    voice: normalizeVoice(src.voice),
    signInOpen: src.signInOpen === true,
    wizard: {
      done: src.wizard?.done === true,
      again: src.wizard?.again === true, // "Run setup again": shown once more to someone who set up voice before
      step: typeof src.wizard?.step === 'string' && /^[a-z]{1,20}$/.test(src.wizard.step) ? src.wizard.step : '',
    },
  };
}

function readSkydiveConfig(stateRoot) {
  const file = path.join(stateRoot || resolveStateRoot(), CONFIG_FILENAME);
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return { ...DEFAULTS };
  }
}

function writeSkydiveConfig(stateRoot, patch) {
  const root = ensureStateRoot(stateRoot || resolveStateRoot());
  const now = readSkydiveConfig(root);
  const next = normalizeConfig({ ...now, ...(patch || {}), voice: mergeVoice(now.voice, patch && patch.voice) });
  writeAtomic(path.join(root, CONFIG_FILENAME), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

function maskKeyHint(apiKey) {
  const trimmed = String(apiKey || '').trim();
  if (trimmed.length <= 4) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

function createLiveKeyStore({ stateRoot, protector } = {}) {
  if (!protector || typeof protector.protect !== 'function' || typeof protector.unprotect !== 'function') {
    throw new TypeError('credential protector is required');
  }
  const destination = path.join(ensureStateRoot(stateRoot), LIVE_KEY_FILENAME);

  async function loadRecord() {
    let protectedBytes;
    try {
      protectedBytes = fs.readFileSync(destination);
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
    const plain = Buffer.from(await protector.unprotect(protectedBytes));
    const parsed = JSON.parse(plain.toString('utf8'));
    if (!parsed || typeof parsed.apiKey !== 'string' || !parsed.apiKey.trim()) return null;
    const provider = VALID_LIVE_PROVIDERS.includes(parsed.provider) ? parsed.provider : '';
    return { provider, apiKey: parsed.apiKey.trim(), savedAt: String(parsed.savedAt || '') };
  }

  return Object.freeze({
    async save({ provider = '', apiKey } = {}) {
      const cleanKey = String(apiKey || '').trim();
      if (!cleanKey || cleanKey.length < 8) {
        const err = new Error('skydive_live_key_invalid');
        err.code = 'BAD_ARGUMENT';
        throw err;
      }
      const cleanProvider = VALID_LIVE_PROVIDERS.includes(provider) && provider ? provider : '';
      if (!cleanProvider) {
        const err = new Error('skydive_live_provider_invalid');
        err.code = 'BAD_ARGUMENT';
        throw err;
      }
      const payload = JSON.stringify({ provider: cleanProvider, apiKey: cleanKey, savedAt: new Date().toISOString() });
      const protectedBytes = Buffer.from(await protector.protect(Buffer.from(payload, 'utf8')));
      if (!protectedBytes.length) throw new Error('credential_protection_failed');
      writeAtomic(destination, protectedBytes);
      return { hasKey: true, provider: cleanProvider, keyHint: maskKeyHint(cleanKey) };
    },
    async loadSecret() {
      return loadRecord();
    },
    async summary() {
      try {
        const rec = await loadRecord();
        if (!rec) return { hasKey: false, provider: '', keyHint: '' };
        return { hasKey: true, provider: rec.provider, keyHint: maskKeyHint(rec.apiKey) };
      } catch {
        return { hasKey: false, provider: '', keyHint: '' };
      }
    },
    async clear() {
      try { fs.unlinkSync(destination); } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      return { hasKey: false, provider: '', keyHint: '' };
    },
    path: destination,
  });
}

module.exports = {
  CONFIG_FILENAME,
  LIVE_KEY_FILENAME,
  VALID_MODES,
  VALID_LIVE_PROVIDERS,
  DEFAULTS,
  normalizeConfig,
  readSkydiveConfig,
  writeSkydiveConfig,
  maskKeyHint,
  createLiveKeyStore,
};
