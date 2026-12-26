'use strict';
// OpenSky's voice settings, kept by NLC Node, and the link that carries them to the running OpenSky app.
// One object, the same names on both sides. `on` and `setUp` start false: an update never opens anyone's microphone.
const fs = require('node:fs');
const path = require('node:path');

const NAMES = Object.freeze(['Hey OpenSky', 'OpenSky']);
// Why a name the person typed cannot be listened for, in words they can act on; '' when it can. The suggestions are always fine.
// It listens in English, and a short or everyday word would wake it all day.
const EVERYDAY = new Set(['hello', 'hi', 'hey', 'hey there', 'okay', 'ok', 'yes', 'no', 'stop', 'please', 'thank you', 'thanks', 'goodbye', 'computer', 'music', 'open', 'scroll', 'siri', 'hey siri', 'alexa', 'google', 'hey google', 'ok google', 'cortana', 'hey cortana']);
function callSignProblem(value) {
  const name = String(value || '').replace(/\s+/g, ' ').trim();
  if (NAMES.includes(name)) return '';
  if (!name) return 'Type a name to call it by.';
  if (!/^[A-Za-z][A-Za-z' -]*$/.test(name)) return 'Use letters only, so it can be said aloud.';
  if (EVERYDAY.has(name.toLowerCase())) return 'That is an everyday word, so it would wake by mistake. Try another.';
  if (name.replace(/[^A-Za-z]/g, '').length < 5) return 'That is too short to hear reliably. Try two words.';
  if (name.length > 40 || name.split(' ').length > 4) return 'That is too long. Use up to four words.';
  return '';
}
const AI_KINDS = Object.freeze(['none', 'local', 'subscription', 'key', 'agent']);
// Single configurable constant for OpenSky's automatic fast OpenRouter model
// (zero model picker in v1; updated once live OpenRouter eval picks winner).
const OPENSKY_DEFAULT_OPENROUTER_MODEL = process.env.OPENSKY_DEFAULT_OPENROUTER_MODEL || 'google/gemini-3.1-flash-lite';
// v1 3-choice Mode 2 lineup (Choice 1: My NLC agent via agentLink;
// Choice 2: My NLC subscription; Choice 3: One OpenRouter API key, auto-model;
// plus None. Jev dropped for v1; zero model picker).
const choice = (kind, provider, label) => Object.freeze({ kind, ...(provider ? { provider } : {}), label });
const AI_CHOICES = Object.freeze([
  choice('subscription', 'nlc', 'My NLC subscription'),
  choice('key', 'openrouter', 'My OpenRouter API key'),
  choice('none', '', 'None'),
]);
// Where a program on this computer answers unless the person says otherwise.
const LOCAL_ADDRESS = Object.freeze({ ollama: 'http://127.0.0.1:11434', lmstudio: 'http://127.0.0.1:1234' });
const PLACES = Object.freeze(['tl', 'tr', 'c', 'bl', 'br']);
const THEMES = Object.freeze(['system', 'light', 'dark']);
const SIZES = Object.freeze({ small: 96, medium: 132, large: 172 });

const VOICE_DEFAULTS = Object.freeze({
  on: false,
  setUp: false,
  callSign: NAMES[0],
  voice: 'default',
  speed: 1,
  language: 'auto',
  microphone: 'default',
  usual: null, // how loudly this person normally speaks, dB; null until the walkthrough has measured it
  look: Object.freeze({ theme: 'system', size: SIZES.medium, place: 'br' }),
  silenceMeansNoAfter: 8,
  stayAfterAnswer: 5,
  ai: Object.freeze({ kind: 'none' }),
});

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const flag = (v, d) => (typeof v === 'boolean' ? v : d);
const oneOf = (v, list, d) => (list.includes(v) ? v : d);
const number = (v, min, max, d) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d);
function text(v, max, d) {
  if (typeof v !== 'string') return d;
  // eslint-disable-next-line no-control-regex
  const clean = v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
  return clean || d;
}

const word = (v) => (typeof v === 'string' && /^[a-z]{1,20}$/.test(v) ? v : '');
// A program on this computer may name its models with spaces or brackets. Nothing but control characters is left out.
const isAgentId = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v);
// eslint-disable-next-line no-control-regex
const isModel = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f]/.test(v);
// An address for an AI. A local one is on this computer; another one is https, or plain http inside the person's own network.
// A name or password written into it is refused.
const LOOPBACK = /^(?:127(?:\.\d{1,3}){3}|localhost|\[::1\])$/;
const PRIVATE = /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2,3}$/;
function address(value, kind) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) return '';
  let url;
  try { url = new URL(value.trim()); } catch { return ''; }
  if (url.username || url.password || url.search || url.hash) return '';
  const here = LOOPBACK.test(url.hostname);
  if (kind === 'local' ? !(url.protocol === 'http:' && here) : !(url.protocol === 'https:' || (url.protocol === 'http:' && (here || PRIVATE.test(url.hostname))))) return '';
  return url.origin + url.pathname.replace(/\/+$/, '');
}
const takesAddress = (ai) => (ai.kind === 'local' && Object.hasOwn(LOCAL_ADDRESS, ai.provider || '')) || (ai.kind === 'key' && ai.provider === 'custom');

function normalizeAi(raw) {
  const ai = isObject(raw) ? raw : {};
  if (ai.kind === 'jev') return { kind: 'none' }; // Jev dropped for v1
  const kind = oneOf(ai.kind, AI_KINDS, 'none');
  if (kind === 'none') return { kind };
  // The person's own NLC agent, by its id, with the name they know it by. Its address and key are the running Node's, never kept.
  if (kind === 'agent') {
    if (!isAgentId(ai.agent)) return { kind: 'none' };
    const name = text(ai.name, 48, '');
    return { kind, agent: ai.agent, ...(name ? { name } : {}) };
  }
  let provider = word(ai.provider);
  if (kind === 'subscription' && !provider) provider = 'nlc';
  if (kind === 'key' && !provider) return { kind: 'none' };
  const model = isModel(ai.model) ? ai.model : '';
  // LM Studio is reached by its address only; Ollama's own is known to the app.
  const url = address(ai.url, kind) || (kind === 'local' && provider === 'lmstudio' ? LOCAL_ADDRESS.lmstudio : '');
  return { kind, ...(provider ? { provider } : {}), ...(model ? { model } : {}), ...(url ? { url } : {}) };
}

// One name for a choice, as the settings list carries it: "local", "key:google", "subscription:chatgpt".
const aiId = (ai) => {
  const which = ai.kind === 'agent' ? ai.agent : ai.provider;
  return which ? `${ai.kind}:${which}` : ai.kind;
};
function aiFromId(value) {
  if (typeof value !== 'string') return null;
  const [kind, provider = '', rest] = value.split(':');
  if (!AI_KINDS.includes(kind) || rest !== undefined || (provider && !(kind === 'agent' ? isAgentId(provider) : word(provider)))) return null;
  if (kind === 'agent') return isAgentId(provider) ? { kind, agent: provider } : null;
  const ai = normalizeAi({ kind, provider });
  return ai.kind === kind ? ai : null;
}

// The limits are the app's own (app/voice/settings.js), so what is kept here is what it uses.
function normalizeVoice(raw) {
  const s = isObject(raw) ? raw : {};
  const look = isObject(s.look) ? s.look : {};
  const d = VOICE_DEFAULTS;
  const setUp = flag(s.setUp, d.setUp);
  return {
    on: setUp && flag(s.on, d.on), // the microphone opens only for someone who has been through setup
    setUp,
    callSign: text(s.callSign, 40, d.callSign),
    voice: text(s.voice, 120, d.voice),
    speed: number(s.speed, 0.5, 2, d.speed),
    language: text(s.language, 16, d.language),
    microphone: text(s.microphone, 200, d.microphone),
    usual: number(s.usual, -70, 0, d.usual),
    look: {
      theme: oneOf(look.theme, THEMES, d.look.theme),
      size: oneOf(look.size, Object.values(SIZES), d.look.size),
      place: oneOf(look.place, PLACES, d.look.place),
    },
    silenceMeansNoAfter: number(s.silenceMeansNoAfter, 3, 30, d.silenceMeansNoAfter),
    stayAfterAnswer: number(s.stayAfterAnswer, 2, 30, d.stayAfterAnswer),
    ai: normalizeAi(s.ai),
  };
}

// A change names only what changes; look and ai are filled in from what is already there.
function mergeVoice(current, patch) {
  const now = normalizeVoice(current);
  const p = isObject(patch) ? patch : {};
  return normalizeVoice({
    ...now,
    ...p,
    look: { ...now.look, ...(isObject(p.look) ? p.look : {}) },
    // Another kind or service starts from nothing: the model of the old one is not its model.
    ai: isObject(p.ai) && (p.ai.kind || p.ai.provider) ? { kind: now.ai.kind, ...p.ai } : now.ai,
  });
}

// What the page may ask to change. Loudness and "set up" are decided by the walkthrough, never by a request. "Off" as a voice closes the microphone; choosing a voice opens it again, once voice was set up.
function voicePatchFromWindow(body) {
  const b = isObject(body) ? body : {};
  const patch = {};
  if (typeof b.callSign === 'string' && b.callSign.trim()) patch.callSign = b.callSign;
  if (b.voice === 'off') patch.on = false;
  else if (typeof b.voice === 'string' && b.voice) { patch.voice = b.voice; patch.on = true; }
  if (typeof b.microphone === 'string' && b.microphone.trim()) patch.microphone = b.microphone.trim().slice(0, 200);
  const ai = aiFromId(b.ai);
  if (ai) patch.ai = ai;
  if (isModel(b.model)) patch.model = b.model;
  if (typeof b.url === 'string' && b.url.trim()) patch.url = b.url.trim().slice(0, 500);
  const look = {};
  if (Object.hasOwn(SIZES, String(b.size))) look.size = SIZES[b.size];
  if (PLACES.includes(b.place)) look.place = b.place;
  if (THEMES.includes(b.theme)) look.theme = b.theme;
  if (Object.keys(look).length > 0) patch.look = look;
  return patch;
}

// The person's own key for the AI they chose, kept like the Node's other credentials: encrypted by the system, never shown again.
function createAiKeyStore({ stateRoot, protector }) {
  const file = path.join(stateRoot, 'opensky-ai-key.bin');
  return {
    // A key is kept together with the choice and the address it was typed for, and is given out for those only.
    async save(key, id, url = '') {
      const clean = String(key || '').trim();
      if (clean.length < 8 || clean.length > 400 || !aiFromId(id)) return false;
      const sealed = Buffer.from(await protector.protect(Buffer.from(JSON.stringify({ for: id, key: clean, ...(url ? { url } : {}) }), 'utf8')));
      if (!sealed.length) return false;
      fs.writeFileSync(`${file}.tmp`, sealed, { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
      return true;
    },
    async load(id, url = '') {
      try {
        const text = Buffer.from(await protector.unprotect(fs.readFileSync(file))).toString('utf8');
        if (!text.startsWith('{')) return id === 'jev' ? text : ''; // saved when only Jev had a key
        const kept = JSON.parse(text);
        return kept.for === id && (kept.url || '') === url && typeof kept.key === 'string' ? kept.key : '';
      } catch { return ''; }
    },
    clear() { fs.rmSync(file, { force: true }); },
  };
}

// The HTTP side. `target()` gives { port, token } of the app this Node started, or null; nothing is ever sent anywhere else.
function createVoiceLink({ target, fetchImpl = (...args) => fetch(...args), onEvent = () => {}, retryMs = 1000 }) {
  let listening = null;

  async function request(method, endpoint, body, timeoutMs = 2500) {
    const to = target();
    if (!to) return { reached: false, status: 0, json: null };
    try {
      const res = await fetchImpl(`http://127.0.0.1:${to.port}${endpoint}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${to.token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await res.json().catch(() => null);
      return { reached: true, status: res.status, json };
    } catch {
      return { reached: false, status: 0, json: null };
    }
  }

  // Follows the app's events until it stops, and picks them up again if the stream drops. An app without voice (404) is left alone.
  function listen() {
    if (listening) return;
    const stop = new AbortController();
    listening = stop;
    (async () => {
      while (!stop.signal.aborted) {
        const to = target();
        if (!to) break;
        try {
          const res = await fetchImpl(`http://127.0.0.1:${to.port}/v1/voice/events`, {
            headers: { Authorization: `Bearer ${to.token}`, Accept: 'text/event-stream' }, signal: stop.signal,
          });
          if (!res.ok) { await res.body?.cancel().catch(() => {}); if (res.status < 500) break; } else {
            const decoder = new TextDecoder();
            let rest = '';
            for await (const chunk of res.body) {
              rest += decoder.decode(chunk, { stream: true });
              const lines = rest.split(/\r?\n/);
              rest = lines.pop().slice(-65536);
              for (const line of lines) {
                if (!line.startsWith('data:')) continue;
                let event = null;
                try { event = JSON.parse(line.slice(5)); } catch { /* not ours to read */ }
                if (isObject(event) && !stop.signal.aborted) { try { onEvent(event); } catch { /* one bad event never ends the stream */ } }
              }
            }
          }
        } catch { /* the app is closing, or not ready yet */ }
        if (stop.signal.aborted) break;
        await new Promise((resolve) => { const t = setTimeout(resolve, retryMs); if (t.unref) t.unref(); });
      }
      if (listening === stop) listening = null;
    })();
  }

  return {
    request,
    listen,
    close() { if (listening) listening.abort(); listening = null; },
  };
}

module.exports = { AI_CHOICES, OPENSKY_DEFAULT_OPENROUTER_MODEL, LOCAL_ADDRESS, address, takesAddress, aiId, aiFromId, normalizeAi, NAMES, AI_KINDS, PLACES, THEMES, SIZES, VOICE_DEFAULTS, normalizeVoice, mergeVoice, voicePatchFromWindow, createAiKeyStore, createVoiceLink, callSignProblem };
