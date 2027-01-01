'use strict';

// The Node window: a plain page on the loopback server. Shows a connection light,
// the pairing box (only before pairing), shared folders, a pause switch and recent activity.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { AI_CHOICES, LOCAL_ADDRESS, takesAddress, NAMES, SIZES, normalizeVoice, voicePatchFromWindow, aiId } = require('./opensky-voice.cjs');

const MACOS_PRIVACY_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders';

const UI_DIR = path.join(__dirname, 'ui');
// In the built program the page files are carried inside it (bundle-core); from source they are read from the ui folder.
function readUi(name) {
  const carried = globalThis.__NLC_NODE_UI__;
  if (carried && typeof carried[name] === 'string') return carried[name];
  return fs.readFileSync(path.join(UI_DIR, name), 'utf8');
}
const WRONG_CODE = 'That code did not work. Ask your assistant for a new one.';
const OFFLINE_MESSAGE = 'Could not reach NLC. Check your internet connection and try again.';
const RATE_LIMIT_MESSAGE = 'Too many tries. Wait a minute and try again.';
const NO_ORIGIN_MESSAGE = 'This computer does not know where to connect yet. Paste the whole connection link you were given.';

const FILES = {
  '/window': ['index.html', 'text/html; charset=utf-8'],
  '/window/tokens.css': ['tokens.css', 'text/css; charset=utf-8'],
  '/window/window.css': ['window.css', 'text/css; charset=utf-8'],
  '/window/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/window/form.js': ['form.js', 'text/javascript; charset=utf-8'],
  '/window/wizard.js': ['wizard.js', 'text/javascript; charset=utf-8'],
  '/window/wizard.css': ['wizard.css', 'text/css; charset=utf-8'],
};

const ACTIONS = {
  list: 'Looked in', stat: 'Checked a file in', search: 'Searched in', read_text: 'Read a file in',
  read_binary: 'Read a file in', search_content: 'Searched inside files in',
  folder_summary: 'Checked a folder summary in', disk_space: 'Checked free disk space in',
  archive_list: 'Looked inside an archive in', unzip: 'Unpacked an archive in', zip: 'Created an archive in',
  read_document: 'Read a document in', view_pdf_page: 'Looked at a PDF page in',
  write_text: 'Wrote a file in', write_binary: 'Saved a file in', edit: 'Edited a file in', make_folder: 'Made a folder in', rename: 'Renamed a file in',
  move: 'Moved a file in', copy: 'Copied a file in', delete: 'Moved a file to NLC Trash from', trash_list: 'Looked at NLC Trash for',
  trash_restore: 'Restored a file to',
  media_info: 'Checked a video in', video_trim: 'Trimmed a video in', video_join: 'Joined videos in',
  video_captions: 'Added captions to a video in', video_proxy: 'Made a small copy of a video in',
  video_frames: 'Saved pictures from a video in', audio_mux: 'Added sound to a video in',
  audio_extract: 'Extracted audio from a file in', audio_normalize: 'Balanced audio levels in',
  audio_trim: 'Trimmed audio in', audio_join: 'Joined audio files in',
  video_reframe: 'Reframed a video in', video_compress: 'Compressed a video in', video_transform: 'Transformed a video in',
  image_convert: 'Converted a picture in', image_edit: 'Edited a picture in',
  view_image: 'Looked at a picture in', video_contact_sheet: 'Made a contact sheet from a video in',
  captions_from_audio: 'Made captions from speech in',
  reveal_file: 'Showed a file in',
  clipboard_read: 'Read your clipboard',
  clipboard_write: 'Copied text to your clipboard',
  skydive_capture: 'Looked at your screen with OpenSky',
  skydive_draw: 'Drew a guide on your screen',
  skydive_act: 'Used OpenSky on your screen',
  skydive_stop: 'Stopped OpenSky',
  skydive_voice: 'Answered you through OpenSky',
  set_paused: 'Changed the pause switch',
};
// Housekeeping calls that would only fill the list with noise.
const HIDDEN_TOOLS = new Set(['job_status', 'job_cancel', 'captions_status', 'captions_cancel', 'log_recent', 'computer_status', 'skydive_status']);

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function dayLabel(date, now = new Date()) {
  const startOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const gap = Math.round((startOf(now) - startOf(date)) / 86400000);
  if (gap === 0) return 'Today';
  if (gap === 1) return 'Yesterday';
  return date.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}

function describeActivity(entry) {
  const verb = ACTIONS[entry.tool] || 'Used your computer in';
  const where = entry.folder ? `${entry.folder}${entry.path ? `/${String(entry.path).replace(/\\/g, '/')}` : ''}` : '';
  let when = '';
  let day = '';
  const date = new Date(entry.ts);
  if (!Number.isNaN(date.getTime())) {
    when = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    day = dayLabel(date);
  }
  return { when, day, text: where ? `${verb} ${where}` : verb.replace(/ (in|from|to|for)$/, ''), failed: entry.ok === false };
}

function normalizeCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// What the customer typed: a bare code, or the connection link https://<their NLC address>/n/<CODE>.
// Returns { code, origin? } or null when it is neither. A plain http address is only accepted on this same computer.
function parseConnectInput(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    const code = normalizeCode(text);
    return code ? { code } : null;
  }
  let url;
  try { url = new URL(text); } catch { return null; }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) return null;
  if (!url.hostname || url.username || url.password) return null;
  const match = /^\/n\/([A-Za-z0-9-]+)\/?$/.exec(url.pathname);
  if (!match) return null;
  const code = normalizeCode(match[1]);
  return code ? { code, origin: url.origin } : null;
}

function createWindow({
  grants,
  actionLog,
  connectionState,
  machineName = 'This computer',
  addFolder = null,
  jobsProvider = null,
  clipboardState = null,
  skydiveState = null,
  agentsState = null,
  openPrivacySettings = null,
  platform = process.platform,
}) {
  const pick = addFolder || (async () => require('./picker.cjs').pickAndShare({ grants }));

  function normalizeJob(job) {
    if (!job || typeof job !== 'object') return null;
    const id = String(job.id || job.jobId || job.job_id || '').trim();
    if (!id) return null;
    const rawProgress = Number(job.progress);
    let progress = 0;
    let percent = 0;
    if (Number.isFinite(rawProgress) && rawProgress >= 0) {
      if (rawProgress > 1 && rawProgress <= 100) {
        percent = Math.round(rawProgress);
        progress = Math.round((rawProgress / 100) * 1000) / 1000;
      } else {
        const clamped = Math.max(0, Math.min(1, rawProgress));
        progress = Math.round(clamped * 1000) / 1000;
        percent = Math.round(clamped * 100);
      }
    }
    const filename = String(
      job.filename
      || (job.output ? path.basename(String(job.output)) : '')
      || (job.path ? path.basename(String(job.path)) : '')
      || ''
    );
    return {
      id,
      kind: String(job.kind || job.tool || 'Task'),
      filename,
      state: String(job.state || 'running'),
      progress,
      percent,
    };
  }

  async function readJobs() {
    if (!jobsProvider) return [];
    try {
      const raw = typeof jobsProvider === 'function'
        ? await jobsProvider()
        : (typeof jobsProvider.list === 'function' ? await jobsProvider.list() : []);
      if (!Array.isArray(raw)) return [];
      return raw.map(normalizeJob).filter(Boolean);
    } catch {
      return [];
    }
  }

  async function readActiveJobs() {
    const all = await readJobs();
    return all.filter((j) => j.state === 'running' || j.state === 'queued' || j.state === 'pending');
  }

  async function readClipboardEnabled() {
    if (!clipboardState) return false;
    try {
      if (typeof clipboardState.isEnabled === 'function') return Boolean(await clipboardState.isEnabled());
      if (typeof clipboardState.getEnabled === 'function') return Boolean(await clipboardState.getEnabled());
      if (typeof clipboardState.enabled === 'boolean') return clipboardState.enabled;
    } catch {
      return false;
    }
    return false;
  }

  async function readSkydiveStatus() {
    if (!skydiveState || typeof skydiveState.getStatus !== 'function') return null;
    try {
      const status = await skydiveState.getStatus();
      if (!status) return null;
      const known = typeof skydiveState.voice === 'function' ? await skydiveState.voice() : null;
      const voice = { voices: [], microphones: [], notOffered: [], hears: false, deaf: '', download: null, ...known, settings: normalizeVoice(known && known.settings) };
      voice.setUp = voice.settings.setUp;
      voice.offered = (platform === 'win32' || platform === 'darwin') && Boolean(known) && known.offered !== false && status.installed !== false;
      const access = typeof skydiveState.hasAccess === 'function' ? skydiveState.hasAccess() : true;
      return { ...status, access, voice, settingsShown: access };
    } catch {
      return null;
    }
  }

  async function openMicrophoneSettings(sound) {
    const page = platform === 'darwin'
      ? (sound ? 'x-apple.systempreferences:com.apple.preference.sound?input' : 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone')
      : (sound ? 'ms-settings:sound' : 'ms-settings:privacy-microphone');
    if (typeof openPrivacySettings === 'function') return openPrivacySettings(page);
    const child = platform === 'darwin' ? spawn('open', [page], { detached: true, stdio: 'ignore' }) : spawn('explorer.exe', [page], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return true;
  }

  async function openMacPrivacy() {
    if (typeof openPrivacySettings === 'function') {
      await openPrivacySettings(MACOS_PRIVACY_URL);
      return true;
    }
    if (platform !== 'darwin') return false;
    const child = spawn('open', [MACOS_PRIVACY_URL], { detached: true, stdio: 'ignore' });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  }

  async function readActivity() {
    try {
      const out = await actionLog.tools.log_recent({ limit: 60 }, {});
      const lines = Array.isArray(out) ? out : (out && (out.lines || out.entries)) || [];
      return lines.map((line) => (typeof line === 'string' ? JSON.parse(line) : line))
        .filter((entry) => !HIDDEN_TOOLS.has(entry.tool))
        .sort((a, b) => String(b.ts).localeCompare(String(a.ts))).slice(0, 20);
    } catch {
      return [];
    }
  }

  // What the window says about the connection. The dot carries the state; the words live in a tooltip, and only a state that
  // needs the person (not paired, waiting, refused, disconnected, taken over) grows a notice under the header.
  function indicator() {
    const state = connectionState.getState();
    const allow = 'Your NLC has been asked to connect this computer. Press Allow on the Installations page in NLC Central, next to this computer.';
    if (state === 'unpaired') return { kind: 'paused', title: 'Not connected yet', hint: 'This computer isn\u2019t connected to NLC yet.', notice: true };
    if (state === 'asking') return { kind: 'paused', title: 'Waiting for approval', hint: allow, notice: true };
    if (state === 'denied') return { kind: 'offline', title: 'Not allowed', hint: 'The owner did not allow this computer. You can ask again.', notice: true };
    if (state === 'expired') return { kind: 'offline', title: 'No answer', hint: 'Nobody pressed Allow in time. You can ask again.', notice: true };
    if (state === 'disconnected') return { kind: 'offline', title: 'Disconnected', hint: 'This computer was disconnected. Press Allow on the Installations page in NLC Central, next to this computer, to connect it again.', notice: true };
    if (state === 'replaced') return { kind: 'offline', title: 'Another copy of NLC Node took over', hint: 'NLC Node is open somewhere else for this computer. Close the other copy, then open NLC Node again here.', notice: true };
    if (state === 'offline') return { kind: 'offline', title: 'Offline', hint: 'Your assistant cannot reach this computer. Check your internet connection.', retry: true };
    if (state === 'reconnecting') return { kind: 'reconnecting', title: 'Reconnecting', hint: 'Lost the connection. Trying again automatically.' };
    if (state === 'paused' || grants.isPaused()) return { kind: 'paused', title: 'Paused', hint: 'Connected, but your assistant cannot use your files until you resume.' };
    return { kind: 'connected', title: 'Connected', hint: `${machineName} is connected to your assistant.` };
  }

  const ICON = {
    folder: '<svg class="fi" viewBox="0 0 24 24"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v8.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12.5A1.5 1.5 0 0 0 8.5 21h7a1.5 1.5 0 0 0 1.5-1.5L18 7M9 7V4.5h6V7"/></svg>',
    info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.8v.2"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>',
    play: '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l12-7.5z"/></svg>',
    clock: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
    back: '<svg viewBox="0 0 24 24"><path d="M19 12H5M11 6l-6 6 6 6"/></svg>',
    close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6l-12 12"/></svg>',
    shield: '<svg viewBox="0 0 24 24"><path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z"/></svg>',
    muted: '<svg class="sky-mute" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 9v2a3 3 0 0 0 4.6 2.5M15 10.5V6a3 3 0 0 0-5.7-1.3M6 11a6 6 0 0 0 9.5 4.9M18 11a6 6 0 0 1-.6 2.6M12 17v3M4 4l16 16"/></svg>',
    sliders: '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="10" cy="18" r="2"/></svg>',
  };
  const MARK = '<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" fill="#f4f4ef"/><rect x="1.5" y="1.5" width="29" height="29" fill="none" stroke="#141824" stroke-width="1.5"/><text x="16" y="23" font-family="monospace" font-size="17" font-weight="bold" fill="#141824" text-anchor="middle">N</text><path d="M4 27.5 H10" stroke="#d95f12" stroke-width="2"/></svg>';

  // OpenSky's one row. It says what is true now: OpenSky can be on for the assistant while its microphone has never been opened.
  function openskyRow(sky) {
    // The green dot means one thing: it hears you. While nothing listens, a crossed microphone stands there and the switch says whom it is on for.
    const mark = (hears, on) => (on && !hears ? ICON.muted : `<span class="sky-dot${hears ? ' on' : ''}" aria-hidden="true"></span>`);
    const label = (tip, hears, on) => `<span class="clip-label" data-tip="${escapeHtml(tip)}" data-tip-pos="right">${mark(hears, on)}OpenSky</span>`;
    const toggle = (agents) => `${agents ? '<small class="sky-note">For your assistant</small>' : ''}<button type="button" class="switch${sky.enabled ? ' on' : ''}" role="switch" aria-checked="${sky.enabled ? 'true' : 'false'}" aria-label="${agents ? 'OpenSky for your assistant' : 'OpenSky'}" data-action="toggle-skydive"><span class="knob" aria-hidden="true"></span></button>`;
    const row = (inner) => `<div class="clip-bar" data-skydive="${sky.enabled ? 'true' : 'false'}">${inner}</div>`;
    if (!sky.access) {
      // Nothing to switch on. Still running from before: the switch stays, so it can be switched off.
      return row(label('OpenSky comes with the NLC App or the OpenSky add-on from NLC Central.', false, sky.running) + `<div class="clip-actions"><small class="sky-note">NLC App or add-on</small>${sky.running ? toggle(false) : ''}</div>`);
    }
    const { settings, offered, hears } = sky.voice;
    const tip = !sky.enabled ? 'Off. Nobody can use your screen, and it cannot hear you.'
      : hears ? `On. Say \u201c${settings.callSign}\u201d to call it.`
        : 'On for your assistant. The microphone is off.';
    // Where the voice files come on demand: how far they are, and in plain words why they are not here.
    const files = sky.voice.speech || null;
    const getting = files && ['fetching', 'waiting', 'unpacking'].includes(files.step);
    // Set up before, and the voice files are gone: a way to get them again. The first time is the wizard's.
    let setUp = sky.enabled && offered && sky.voice.setUp && files && !files.have
      ? `<button type="button" class="btn" data-action="opensky-speech-retry" aria-label="Download the voice" data-tip="Downloads ${Math.round(files.size / 1e6)} MB." data-tip-pos="left">Download voice</button>` : '';
    let note = '';
    // Set up before, and newer files did not arrive: the old ones still work, and this asks again.
    if (sky.enabled && offered && sky.voice.setUp && files && files.have && files.step === 'failed') {
      setUp = '<button type="button" class="btn" data-action="opensky-speech-retry" aria-label="Download the newer voice">Update voice</button>';
    }
    if (sky.enabled && offered && getting) {
      const done = `${Math.floor((files.progress || 0) * 100)}%`;
      const words = files.step === 'unpacking' ? 'Unpacking voice' : files.step === 'waiting' ? `Waiting for internet, ${done}` : `Getting voice, ${done}`;
      if (!files.have) setUp = `<small class="sky-note" role="status">${words}</small>${files.step === 'unpacking' ? '' : '<button type="button" class="btn" data-action="opensky-speech-stop" aria-label="Stop the voice download">Stop</button>'}`;
    } else if (sky.enabled && offered && files && files.step === 'failed') {
      note = `<p class="os-note" role="status">${escapeHtml(files.say)}</p>`;
    }
    const action = setUp + (sky.settingsShown
      ? `<button type="button" class="ib" data-action="open-skydive" aria-label="OpenSky settings" data-tip="OpenSky settings" data-tip-pos="left">${ICON.sliders}</button>` : '');
    return row(label(tip, sky.enabled && hears, sky.enabled) + `<div class="clip-actions">${action}${toggle(sky.enabled && !hears)}</div>`) + note;
  }

  // Signing in to ChatGPT, under the AI row: what is fetched is asked about first, and can be stopped.
  function signInNote(signin) {
    if (!signin) return '';
    const line = (text, name, step) => `<p class="os-note os-signin"><span>${text}</span><button type="button" class="btn" data-action="opensky-signin" data-step="${step}">${name}</button></p>`;
    if (signin.step === 'offer') return line('Sign in to use it.', 'Sign in with ChatGPT', 'again');
    if (signin.step === 'ask') return line('Download OpenAI\u2019s program first, 170 MB?', 'Download', 'fetch');
    if (signin.step === 'fetch') return line(`Downloading, ${Math.round(signin.progress * 100)}%`, 'Stop', 'stop');
    if (signin.step === 'browser') return line('Waiting for your browser.', 'Stop', 'stop');
    return line('Not signed in.', 'Sign in', 'again');
  }

  // v1 3-choice Mode 2 lineup (Choice 1: My NLC agent via os-who;
  // Choice 2: My NLC subscription; Choice 3: My OpenRouter API key; plus None).
  function aiChoices(voice, ai) {
    const list = AI_CHOICES.map((c) => [aiId(c), c.label]);
    const current = aiId(ai);
    if (ai.kind !== 'agent' && !list.some(([id]) => id === current)) list.unshift([current, 'The one you chose']);
    return list;
  }

  function whoSees() {
    return 'Paste your OpenRouter API key. NLC chooses the fast model automatically.';
  }

  function microphoneOptions(liveList, saved) {
    const options = [['default', 'System default']];
    const seen = new Set(['default']);
    for (const m of Array.isArray(liveList) ? liveList : []) {
      if (!m || typeof m.id !== 'string' || typeof m.name !== 'string') continue;
      const id = m.id.trim();
      const name = m.name.trim();
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      options.push([id, name]);
    }
    const current = typeof saved === 'string' && saved.trim() ? saved.trim() : 'default';
    if (current !== 'default' && !seen.has(current)) options.push([current, current]);
    return { current, options };
  }

  function openskySettings(sky) {
    const { voice } = sky;
    const s = voice.settings;
    const speaks = s.on || !s.setUp || voice.touring === true; // before setup the list shows the voice it will speak with
    const row = voice.settingsRow || ''; // OpenSky just spoke about this one
    const own = !NAMES.includes(s.callSign);
    const arriving = s.ai.kind === 'local' && voice.download ? `Arriving, ${Math.round(voice.download.progress * 100)}%` : '';
    const size = Object.keys(SIZES).find((name) => SIZES[name] === s.look.size);
    const voices = voice.voices.length > 0 ? voice.voices.map((v) => [v.id, v.name]) : [[s.voice, 'Standard']];
    const standard = (voice.voices.find((v) => v.default) || { id: voices[0][0] }).id; // the names and the default are the voice package's own
    const speaking = voices.some(([id]) => id === s.voice) ? s.voice : standard;
    const mic = microphoneOptions(voice.microphones, s.microphone);
    const rows = [
      ['name', 'Call sign', own ? 'own' : s.callSign, [...NAMES.map((n) => [n, n]), ['own', 'Your own\u2026']]],
      ['voice', 'Voice', speaks ? speaking : 'off', [...voices, ['off', 'Off']]],
      ['microphone', 'Microphone', mic.current, mic.options],
      ['ai', 'Which AI', aiId(s.ai), aiChoices(voice, s.ai).filter(([id]) => !voice.notOffered.includes(id) && !id.startsWith('agent:'))],
      ['size', 'Size', size, [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']]],
      ['place', 'Place', s.look.place, [['tl', 'Top left'], ['tr', 'Top right'], ['c', 'Center'], ['bl', 'Bottom left'], ['br', 'Bottom right']]],
      ['theme', 'Colors', s.look.theme, [['system', 'Same as computer'], ['light', 'Light'], ['dark', 'Dark']]],
    ];
    // A value that has to be typed takes the list's place in its own row: your own name, or an OpenRouter API key.
    const field = (id, type, max, name, hint, value, hidden) => `<input id="${id}" type="${type}" maxlength="${max}" autocomplete="off" spellcheck="false" aria-label="${name}" placeholder="${hint}" value="${escapeHtml(value)}"${hidden ? ' hidden' : ''}>`;
    const below = (label, input, shown) => `<div class="os-row"${shown ? '' : ' hidden'}><label>${label}</label>${input}</div>`;
    const typed = {
      name: below('Your own name', field('os-own', 'text', 40, 'Your own name for it', 'Two or three words', own ? s.callSign : '', !own), own),
      ai: below('OpenRouter API key', field('os-key', 'password', 400, 'Your OpenRouter API key', 'sk-or-...', '', true), false),
    };
    const note = (id, shown, text) => `<p class="os-note" id="os-${id}"${shown ? '' : ' hidden'}>${text}</p>`; // one short line under its row
    // OpenSky holds no key for the chosen service, or it was refused: its field stands open beside the list.
    const askKey = voice.needsKey === true && s.ai.kind === 'key';
    if (askKey) typed.ai = below('OpenRouter API key', field('os-key', 'password', 400, 'Your OpenRouter API key', 'sk-or-...', '', false).replace('<input ', `<input data-ai="${escapeHtml(aiId(s.ai))}" `), true);
    const hasOpenRouterKey = typeof voice.hasOpenRouterKey === 'boolean'
      ? (voice.hasOpenRouterKey && voice.needsKey !== true)
      : (voice.needsKey !== true && s.ai.kind === 'key' && s.ai.provider === 'openrouter');
    const where = '';
    const auto = sky.autoAllow === true;
    const mode = (on, name, chosen) => `<button type="button" class="${chosen ? 'on' : ''}" data-action="opensky-mode" data-auto="${on}" aria-pressed="${chosen}">${name}</button>`;
    const agents = `<div class="os-row"><label id="os-agents">Agent actions</label><div class="os-seg" role="group" aria-labelledby="os-agents">${mode(false, 'Prompt', !auto)}${mode(true, 'Auto-Allow', auto)}</div>`
      + `<p class="os-note">${auto ? 'Your assistant acts without asking you.' : 'You are asked before it sends, pays or deletes.'}</p></div>`;
    // Both ways back into the walkthrough and setup, in one row.
    const replay = `<div class="os-row"><label>Walkthrough</label><button type="button" class="btn" data-action="opensky-replay"${sky.enabled ? '' : ' disabled'} aria-label="Replay walkthrough. Turns on your microphone.">Replay walkthrough</button>`
      + (voice.offered && sky.enabled ? '<button type="button" class="btn" data-action="opensky-wizard">Run setup again</button>' : '')
      + (sky.enabled ? '' : '<p class="os-note">Turn OpenSky on to replay it.</p>') + '</div>';
    const under = (id) => (id === 'ai' ? note('nlc', s.ai.kind === 'subscription' && s.ai.provider === 'nlc', 'Uses your NLC subscription directly. No extra API key or model selection needed.')
      + note('online', s.ai.kind === 'key', whoSees())
      + note('agent', s.ai.kind === 'agent', 'Your NLC agent drives your screen for you. No extra API key needed.')
      + (row === 'ai' ? note('choose', true, 'Choose the one you want to use.') : '')
      + signInNote(voice.signin)
      + where
      + note('none', false, 'Scrolling, windows, volume and music work without it.') : '');
    const beside = {
      microphone: '<button type="button" class="btn" data-action="opensky-mic-test">Test mic</button><button type="button" class="btn" data-action="open-microphone" data-page="sound">Open sound settings</button>',
      ...(s.ai.kind === 'key' && !askKey ? { ai: '<button type="button" class="btn" data-action="opensky-change-key">Change key</button>' } : {}),
    };
    const waveBars = (kind, cls = '') => `<div class="os-wave${cls ? ` ${cls}` : ''}" data-wave="${kind}" aria-hidden="true">${'<span class="os-wave-bar"></span>'.repeat(12)}</div>`;
    const micDrawer = `<div class="os-mic-drawer" id="os-mic-drawer" hidden>${waveBars('mic', 'os-wave-compact')}<p class="os-note os-mic-status" id="os-mic-status" role="status">Speak to test your microphone</p></div>`;
    const wp = voice.wakeProfile && typeof voice.wakeProfile === 'object' ? voice.wakeProfile : {};
    const wakeEnrolled = wp.enrolled === true;
    const wakeCount = Number.isFinite(Number(wp.sampleCount)) && Number(wp.sampleCount) > 0 ? Number(wp.sampleCount) : (Number(wp.requiredSamples) || 3);
    const wakeBadge = wakeEnrolled ? `Trained (${wakeCount} samples)` : 'Not trained';
    const wakeRow = `<div class="os-row os-wake-row"><label>Wake word</label>`
      + `<span class="os-wake-badge${wakeEnrolled ? ' trained' : ''}" id="os-wake-badge">${escapeHtml(wakeBadge)}</span>`
      + `<button type="button" class="btn" data-action="opensky-wake-rerecord"${sky.enabled ? '' : ' disabled'}>${wakeEnrolled ? 'Re-record wake word' : 'Train wake word'}</button>`
      + (wakeEnrolled ? `<button type="button" class="btn ghost" data-action="opensky-wake-reset"${sky.enabled ? '' : ' disabled'}>Clear</button>` : '')
      + `</div>`
      + `<div class="os-wake-drawer" id="os-wake-drawer" hidden>`
      + `<div class="os-wake-head"><span class="os-wake-prompt" id="os-wake-prompt">Say \u201c${escapeHtml(s.callSign)}\u201d 3 times</span>`
      + `<div class="os-wake-pills" id="os-wake-pills"><span class="os-pill" data-pill="1">1</span><span class="os-pill" data-pill="2">2</span><span class="os-pill" data-pill="3">3</span></div></div>`
      + waveBars('wake', 'os-wave-compact')
      + `<div class="os-wake-foot"><span class="os-note os-wake-status" id="os-wake-status" role="status">Ready to record</span>`
      + `<button type="button" class="btn" data-action="opensky-wake-cancel">Cancel</button></div>`
      + `</div>`;
    const selectAttrs = (id) => (id === 'ai' ? ` data-has-openrouter-key="${hasOpenRouterKey ? 'true' : 'false'}"` : '');
    const select = (id, name, chosen, list) => `<div class="os-row${row === id ? ' os-point' : ''}"><label for="os-${id}">${name}</label>`
      + `<select id="os-${id}" data-opensky="${id}"${selectAttrs(id)}>${list.map(([value, text]) => `<option value="${escapeHtml(value)}"${value === chosen ? ' selected' : ''}>${escapeHtml(text)}</option>`).join('')}</select>${beside[id] || ''}</div>`;
    const fieldRow = ([id, name, chosen, list]) => (id === 'ai' && s.ai.kind === 'agent' ? under(id) : select(id, name, chosen, list) + (id === 'microphone' ? micDrawer : '') + (typed[id] || '') + under(id));
    // Who does the work comes first: the person's own NLC agent, or OpenSky by itself with the AI chosen next.
    const agentsHere = (voice.choices || []).filter((c) => c.kind === 'agent').map((c) => [aiId(c), c.label]);
    if (s.ai.kind === 'agent' && !agentsHere.some(([id]) => id === aiId(s.ai))) agentsHere.push([aiId(s.ai), `My NLC agent, ${s.ai.name || s.ai.agent}`]);
    const who = agentsHere.length > 0 ? select('who', 'Who does the work', s.ai.kind === 'agent' ? aiId(s.ai) : 'self', [...agentsHere, ['self', 'OpenSky by itself']]) : '';
    const version = sky.version ? `Version ${escapeHtml(sky.version)}` : 'OpenSky';
    const updates = `<div class="os-row"><label>${version}</label><button type="button" class="btn" data-action="opensky-update">Check for update</button></div>`;
    const fields = (...ids) => rows.filter(([id]) => ids.includes(id)).map(fieldRow).join('');
    const sections = [
      ['voice', 'Voice', fields('name', 'voice', 'microphone') + wakeRow + replay],
      ['ai', 'AI', who + fields('ai', 'model') + agents],
      ['appearance', 'Appearance', fields('size', 'place', 'theme')],
      ['updates', 'Updates', updates],
    ];
    const start = `<section class="view skydive" aria-label="OpenSky settings" data-asked="${voice.settingsAskedAt || 0}" data-left="${voice.settingsLeftAt || 0}"`;
    const head = `<div class="se-inner" role="dialog" aria-labelledby="os-title"><button type="button" class="ib modal-close-btn" data-action="back" aria-label="Close" data-tip="Close" data-tip-pos="left">${ICON.close}</button><h3 id="os-title">OpenSky</h3>`;
    // Setting up, for the first time or again, is the wizard's: the same modal, with its own screens (wizard.js).
    if (voice.offered && sky.enabled && voice.wizard && voice.wizard.done === false) return `${start} data-wizard="true" data-row="">${head}<div class="os-wizard"></div></div></section>`;
    // The section of the row OpenSky just spoke about, else the first. The page remembers what the person picked.
    const open = ['ai', 'model'].includes(row) ? 'ai' : ['size', 'place', 'theme'].includes(row) ? 'appearance' : 'voice';
    return `${start} data-row="${escapeHtml(row)}" data-open="${open}">${head}`
      + `<div class="se-columns"><div class="se-left-col" role="tablist">`
      + sections.map(([id, name]) => `<button type="button" role="tab" class="se-tab${id === open ? ' active' : ''}" aria-selected="${id === open}" data-action="opensky-tab" data-tab="${id}">${name}</button>`).join('')
      + '</div><div class="se-right-col">'
      + sections.map(([id, name, body]) => `<div class="se-panel os-body${id === open ? ' active' : ''}" role="tabpanel" aria-label="${name}" data-panel="${id}">${body}</div>`).join('')
      + '</div></div></div></section>';
  }

  async function readAgentsState() {
    if (!agentsState || typeof agentsState.getState !== 'function') return null;
    try {
      const state = await agentsState.getState();
      if (!state || typeof state !== 'object') return null;
      return {
        agents: Array.isArray(state.agents) ? state.agents : [],
        unbound: Array.isArray(state.unbound) ? state.unbound : [],
        conflicts: Array.isArray(state.conflicts) ? state.conflicts : [],
        roster: Array.isArray(state.roster) ? state.roster : [],
      };
    } catch {
      return null;
    }
  }

  function hasVisibleAgentsState(ag) {
    return Boolean(ag && (ag.agents.length > 0 || ag.unbound.length > 0 || ag.conflicts.length > 0));
  }

  function agentsRow(ag) {
    const conflicts = ag.conflicts.length;
    const ready = ag.agents.length;
    const unbound = ag.unbound.length;
    const dotClass = conflicts > 0 ? ' warn' : ready > 0 ? ' on' : '';
    const summary = conflicts > 0
      ? (conflicts === 1 ? '1 wake conflict' : `${conflicts} wake conflicts`)
      : unbound > 0
        ? `${ready > 0 ? `${ready} ready \u00b7 ` : ''}${unbound === 1 ? '1 chat to bind' : `${unbound} chats to bind`}`
        : `${ready} ready`;
    const tip = conflicts > 0
      ? 'An older chat or wake script holds wake routing for one or more agents.'
      : unbound > 0
        ? 'An open desktop chat is not bound to an agent yet.'
        : 'Desktop agents on this computer and where their wakes arrive.';
    return `<div class="clip-bar agents-bar" data-agents="${ready}" data-conflicts="${conflicts}" data-unbound="${unbound}">`
      + `<span class="clip-label" data-tip="${escapeHtml(tip)}" data-tip-pos="right"><span class="sky-dot${dotClass}" aria-hidden="true"></span>Agents</span>`
      + `<div class="clip-actions"><small class="sky-note">${escapeHtml(summary)}</small><button type="button" class="btn" data-action="open-agents">Manage</button></div>`
      + `</div>`;
  }

  function agentsView(ag) {
    const out = [`<section class="view agents" aria-label="Agents and wakes" aria-hidden="true"><div class="ahead"><button type="button" class="ib" data-action="back" aria-label="Back" data-tip="Back" data-tip-pos="right">${ICON.back}</button><h3>Agents &amp; wakes</h3></div><div class="alist agents-list">`];
    if (ag.agents.length > 0) {
      out.push('<div class="day">Bound agents</div>');
      for (const a of ag.agents) {
        const conflicted = a.wakeStatus === 'conflict';
        const shortSess = a.shortSessionId || String(a.sessionId || '').slice(0, 8);
        const shortHolder = a.shortHolderSessionId || String(a.holderSessionId || '').slice(0, 8);
        const wakeText = conflicted
          ? (a.conflictKind === 'legacy_binding'
            ? 'Older wake script active'
            : `Wakes on older chat${shortHolder ? ` (${shortHolder})` : ''}`)
          : 'Wakes here';
        out.push(`<div class="ag-row${conflicted ? ' conflicted' : ''}" data-agent-id="${escapeHtml(a.agentId)}">`
          + `<div class="ag-head"><span class="sky-dot${conflicted ? ' warn' : ' on'}" aria-hidden="true"></span><b class="ag-name">${escapeHtml(a.name || a.agentId)}</b><span class="ag-rt">${escapeHtml(a.runtimeLabel || a.plug || 'Runtime')}</span></div>`
          + `<div class="ag-foot"><span class="ag-meta">Chat ${escapeHtml(shortSess)} \u00b7 ${escapeHtml(wakeText)}</span>`
          + `${conflicted ? `<button type="button" class="btn ag-btn" data-action="switch-wake" data-agent-id="${escapeHtml(a.agentId)}" data-session-id="${escapeHtml(a.sessionId)}" data-runtime="${escapeHtml(a.plug || '')}">Switch wakes here</button>` : ''}`
          + `</div></div>`);
      }
    }
    if (ag.unbound.length > 0) {
      out.push('<div class="day">Unbound chats</div>');
      const rosterOpts = ag.roster.length > 0
        ? ag.roster.map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name || r.id)}</option>`).join('')
        : '<option value="">No agents available</option>';
      for (const u of ag.unbound) {
        const shortSess = u.shortSessionId || String(u.sessionId || '').slice(0, 8);
        const rt = u.runtimeLabel || u.plug || 'Runtime';
        out.push(`<div class="ag-row unbound" data-unbound-session="${escapeHtml(u.sessionId)}">`
          + `<div class="ag-head"><span class="sky-dot" aria-hidden="true"></span><b class="ag-name">${escapeHtml(rt)}</b><span class="ag-rt">Chat ${escapeHtml(shortSess)}</span></div>`
          + `<div class="ag-bind"><select class="ag-select" aria-label="Choose agent for ${escapeHtml(rt)} chat ${escapeHtml(shortSess)}" data-bind-session="${escapeHtml(u.sessionId)}">${rosterOpts}</select>`
          + `<button type="button" class="btn ag-btn" data-action="bind-agent" data-session-id="${escapeHtml(u.sessionId)}" data-runtime="${escapeHtml(u.plug || '')}"${ag.roster.length === 0 ? ' disabled' : ''}>Bind</button></div>`
          + `</div>`);
      }
    }
    if (ag.agents.length === 0 && ag.unbound.length === 0) {
      out.push('<p class="none">No desktop agents or unbound chats detected on this computer yet.</p>');
    }
    out.push('</div></section>');
    return out.join('');
  }

  async function renderView() {
    const status = indicator();
    const state = connectionState.getState();
    const unpaired = ['unpaired', 'disconnected'].includes(state);
    const paused = grants.isPaused();
    const folders = grants.list();
    const activeJobs = await readActiveJobs();
    const clipboardEnabled = await readClipboardEnabled();
    const skydive = await readSkydiveStatus();
    const agentsInfo = await readAgentsState();
    const showAgents = hasVisibleAgentsState(agentsInfo);
    const activity = (await readActivity()).map(describeActivity);
    const tip = escapeHtml(status.hint);
    const parts = [];
    parts.push(`<div class="hdr"><div class="brand">${MARK}<span class="name">NLC Node</span></div>`
      + `<div class="status ${status.kind}" role="status" aria-live="polite" aria-label="${escapeHtml(status.title)}. ${tip}" tabindex="0" data-tip="${tip}">`
      + `<span class="host" data-role="host">${escapeHtml(machineName)}</span><span class="dot ${status.kind}" data-role="dot" aria-hidden="true"></span>`
      + `${status.retry ? '<button type="button" class="retry" data-role="retry" data-action="retry">Retry</button>' : ''}</div></div>`);
    parts.push(`<div class="views"><div class="view main" data-paused="${paused ? 'true' : 'false'}" data-platform="${escapeHtml(platform)}">`);
    if (status.notice) {
      parts.push(`<section class="notice" aria-label="Connection"><b>${escapeHtml(status.title)}</b><p>${escapeHtml(status.hint)}</p>`);
      if (['denied', 'expired', 'unpaired'].includes(state)) parts.push('<button type="button" class="btn" data-action="ask">Try again</button>');
      if (unpaired) {
        parts.push('<details><summary>Were you given a code or link?</summary><form class="pair" aria-label="Connect"><label for="pair-code">Only if someone gave you one, enter it here</label><input id="pair-code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="300"><button type="submit" class="btn">Connect</button></form></details>');
      }
      parts.push('<div id="message" aria-live="polite"></div></section>');
    }
    // Auto-Allow must be visible while it is in effect, and one click ends it.
    // One thing at a time: never two of these notices together.
    const deaf = skydive && skydive.access && skydive.enabled && skydive.voice.deaf;
    if (skydive && skydive.enabled && skydive.autoAllow && !deaf) {
      parts.push('<section class="notice mic" aria-label="OpenSky asks nothing"><div><b>OpenSky acts without asking you</b><p>Auto-Allow is on</p></div><button type="button" class="btn" data-action="opensky-ask-again">Ask me first</button></section>');
    } else if (deaf) {
      const [title, hint, name] = skydive.voice.deaf === 'missing' ? ['No microphone found', 'Connect one, then say hello', ''] : skydive.voice.deaf === 'refused'
        ? (platform === 'darwin' ? ['OpenSky may not use the microphone', 'Allow it, then say hello', 'Open System Settings'] : ['The microphone is off for all apps', 'Turn it on, then say hello', 'Open Windows settings'])
        : ['OpenSky hears nothing', 'Choose your microphone, then say hello', 'Open sound settings'];
      parts.push(`<section class="notice mic" aria-label="Microphone"><div><b>${title}</b><p>${hint}</p></div>${name ? `<button type="button" class="btn" data-action="open-microphone" data-page="${skydive.voice.deaf === 'refused' ? 'privacy' : 'sound'}">${name}</button>` : ''}</section>`);
    } else if (!status.notice && showAgents && agentsInfo.conflicts.length > 0) {
      const conflicts = agentsInfo.conflicts;
      if (conflicts.length === 1) {
        const c = conflicts[0];
        const title = c.conflictKind === 'legacy_binding'
          ? `${c.agentName} has an older wake script`
          : `${c.agentName} wakes in an older chat`;
        const hint = c.conflictKind === 'legacy_binding'
          ? 'Switch wakes here to stop the older script from routing wakes elsewhere.'
          : `Another ${c.holderRuntime || c.runtimeLabel || 'desktop'} chat (${c.shortHolderSessionId || String(c.holderSessionId || '').slice(0, 8)}) currently receives wakes.`;
        parts.push(`<section class="notice mic wake-conflict" aria-label="Wake routing conflict"><div><b>${escapeHtml(title)}</b><p>${escapeHtml(hint)}</p></div><button type="button" class="btn" data-action="switch-wake" data-agent-id="${escapeHtml(c.agentId)}" data-session-id="${escapeHtml(c.sessionId)}" data-runtime="${escapeHtml(c.plug || '')}">Switch wakes here</button></section>`);
      } else {
        parts.push(`<section class="notice mic wake-conflict" aria-label="Wake routing conflict"><div><b>${conflicts.length} agents have wake routing conflicts</b><p>Older chats or wake scripts currently hold their wake routing.</p></div><button type="button" class="btn" data-action="open-agents">Review</button></section>`);
      }
    }
    if (activeJobs.length > 0) {
      parts.push('<section aria-label="Active jobs" class="jobs-section"><div class="sec"><h3>Working</h3></div><div class="job-list">');
      for (const job of activeJobs) {
        const label = job.filename ? `${job.kind}: ${job.filename}` : job.kind;
        parts.push(`<div class="job-item" data-job-id="${escapeHtml(job.id)}">`
          + `<div class="job-top"><span class="job-kind">${escapeHtml(job.kind)}</span>`
          + `${job.filename ? `<span class="job-file">${escapeHtml(job.filename)}</span>` : ''}`
          + `<span class="job-pct">${job.percent}%</span>`
          + `<button type="button" class="ib job-cancel" data-action="cancel-job" data-job-id="${escapeHtml(job.id)}" aria-label="Cancel ${escapeHtml(label)}" data-tip="Cancel" data-tip-pos="left">${ICON.close}</button></div>`
          + `<progress class="job-bar" max="100" value="${job.percent}"></progress></div>`);
      }
      parts.push('</div></section>');
    }
    const privacyBtn = platform === 'darwin'
      ? `<button type="button" class="ib privacy" data-action="open-privacy" aria-label="Open macOS privacy settings" data-tip="Open macOS Files &amp; Folders privacy settings" data-tip-pos="left">${ICON.shield}</button>`
      : '';
    parts.push(`<section aria-label="Shared folders" class="folders-section"><div class="sec"><h3>Shared folders</h3><button type="button" class="ib info" aria-label="About shared folders" data-tip="Your assistant can open, change and move files in these folders. Deleted files go to NLC Trash." data-tip-pos="right">${ICON.info}</button><span class="grow"></span>${privacyBtn}<button type="button" class="ib add" data-action="add" aria-label="Add a folder" data-tip="Add a folder" data-tip-pos="left">${ICON.plus}</button></div><div class="list">`);
    if (folders.length === 0) parts.push('<div class="empty"><b>No folders shared yet</b>Your assistant cannot see any files yet. Use + to add one.</div>');
    else {
      for (const folder of folders) {
        parts.push(`<div class="row" data-tip="${escapeHtml(folder.path)}" data-tip-pos="below">${ICON.folder}<div class="txt"><div class="folder-name">${escapeHtml(folder.label)}</div><div class="folder-path"><bdi>${escapeHtml(folder.path)}</bdi></div></div>`
          + `<button type="button" class="ib del" data-action="remove" data-label="${escapeHtml(folder.label)}" data-path="${escapeHtml(folder.path)}" aria-label="Stop sharing ${escapeHtml(folder.label)}" data-tip="Stop sharing this folder" data-tip-pos="left">${ICON.trash}</button></div>`);
      }
    }
    parts.push('</div></section>');
    parts.push(`<div class="clip-bar" data-clipboard="${clipboardEnabled ? 'true' : 'false'}">`
      + `<span class="clip-label" data-tip="Let your assistant read or copy text to your clipboard" data-tip-pos="right">Allow clipboard</span>`
      + `<button type="button" class="switch${clipboardEnabled ? ' on' : ''}" role="switch" aria-checked="${clipboardEnabled ? 'true' : 'false'}" aria-label="Allow clipboard" data-action="toggle-clipboard"><span class="knob" aria-hidden="true"></span></button>`
      + `</div>`);
    if (skydive) parts.push(openskyRow(skydive));
    if (showAgents) parts.push(agentsRow(agentsInfo));
    parts.push(`<div class="foot"><button type="button" class="btn pause${paused ? ' on' : ''}" data-action="pause" aria-pressed="${paused ? 'true' : 'false'}" data-tip="${paused ? 'Let your assistant use your files again' : 'Stop your assistant using your files'}" data-tip-pos="right">${paused ? ICON.play + 'Resume file access' : ICON.pause + 'Pause file access'}</button><span class="grow"></span><button type="button" class="btn ghost" data-action="open-activity" data-tip="See what your assistant did with your files" data-tip-pos="left">${ICON.clock}Activity</button></div></div>`);
    parts.push(`<section class="view activity" aria-label="Recent activity" aria-hidden="true"><div class="ahead"><button type="button" class="ib" data-action="back" aria-label="Back" data-tip="Back" data-tip-pos="right">${ICON.back}</button><h3>Recent activity</h3></div><div class="alist">`);
    if (activity.length === 0) parts.push('<p class="none">Nothing yet. What your assistant does with your files will show here.</p>');
    else {
      let day = null;
      for (const item of activity) {
        if (item.day !== day) { day = item.day; parts.push(`<div class="day">${escapeHtml(day)}</div>`); }
        parts.push(`<div class="a"><time>${escapeHtml(item.when)}</time><span class="${item.failed ? 'failed' : ''}">${escapeHtml(item.text)}${item.failed ? ' (did not work)' : ''}</span></div>`);
      }
    }
    parts.push('</div></section>');
    if (showAgents) parts.push(agentsView(agentsInfo));
    if (skydive && skydive.settingsShown) parts.push(openskySettings(skydive));
    parts.push('</div>');
    return parts.join('');
  }

  const cache = new Map();
  function windowPage(url) {
    const pathname = String(url).split('?')[0].split('#')[0];
    const entry = FILES[pathname];
    if (!entry) return null;
    if (!cache.has(pathname)) cache.set(pathname, readUi(entry[0]));
    return { type: entry[1], body: cache.get(pathname) };
  }

  async function windowApi(method, url, body) {
    const route = `${method} ${String(url).split('?')[0]}`;
    if (route === 'GET /v1/window/view') return { text: await renderView() };
    if (route === 'GET /v1/window/state') {
      return {
        json: {
          status: connectionState.getState(),
          paused: grants.isPaused(),
          folders: grants.list(),
          activeJobs: await readActiveJobs(),
          clipboardEnabled: await readClipboardEnabled(),
          ...(skydiveState ? { skydive: await readSkydiveStatus() } : {}),
          ...(agentsState ? { agents: await readAgentsState() } : {}),
          platform,
        },
      };
    }
    if (route === 'GET /v1/window/agents') {
      const ag = await readAgentsState();
      return { json: ag || { agents: [], unbound: [], conflicts: [], roster: [] } };
    }
    if (route === 'POST /v1/window/agents/bind') {
      if (!agentsState || typeof agentsState.bindSession !== 'function') {
        return { json: { ok: false, message: 'Agent binding is not available here.' } };
      }
      try {
        return { json: await agentsState.bindSession(body || {}) };
      } catch (error) {
        return { json: { ok: false, message: (error && error.message) || 'Could not bind this chat.' } };
      }
    }
    if (route === 'POST /v1/window/agents/switch-wake') {
      if (!agentsState || typeof agentsState.switchWake !== 'function') {
        return { json: { ok: false, message: 'Wake switching is not available here.' } };
      }
      try {
        return { json: await agentsState.switchWake(body || {}) };
      } catch (error) {
        return { json: { ok: false, message: (error && error.message) || 'Could not switch wake routing.' } };
      }
    }
    if (route === 'GET /v1/window/jobs') {
      return { json: { jobs: await readJobs() } };
    }
    if (route === 'POST /v1/window/jobs/cancel') {
      const jobId = String((body && (body.jobId || body.job_id)) || '').trim();
      if (!jobId) return { json: { ok: false, message: 'No job specified.' } };
      if (!jobsProvider || typeof jobsProvider.cancel !== 'function') {
        return { json: { ok: false, message: 'Could not cancel that task.' } };
      }
      try {
        const res = await jobsProvider.cancel(jobId);
        const ok = res !== false && !(res && res.ok === false);
        return { json: { ok, jobId, message: (res && res.message) || (ok ? 'Cancelled.' : 'Could not cancel that task.') } };
      } catch (error) {
        return { json: { ok: false, jobId, message: (error && error.message) || 'Could not cancel that task.' } };
      }
    }
    if (route === 'POST /v1/window/clipboard') {
      if (!body || typeof body.enabled !== 'boolean') {
        return { json: { ok: false, message: 'Say whether clipboard sharing should be on or off.' } };
      }
      if (!clipboardState || typeof clipboardState.setEnabled !== 'function') {
        return { json: { ok: false, enabled: false, message: 'Clipboard sharing is not available here.' } };
      }
      try {
        await clipboardState.setEnabled(body.enabled);
        return {
          json: {
            ok: true,
            enabled: body.enabled,
            message: body.enabled ? 'Clipboard sharing turned on.' : 'Clipboard sharing turned off.',
          },
        };
      } catch {
        return { json: { ok: false, message: 'Could not update clipboard setting.' } };
      }
    }
    if (route === 'POST /v1/window/skydive/toggle') {
      if (!body || typeof body.enabled !== 'boolean') {
        return { json: { ok: false, message: 'Say whether OpenSky should be on or off.' } };
      }
      if (!skydiveState || typeof skydiveState.setEnabled !== 'function') {
        return { json: { ok: false, message: 'OpenSky is not available here.' } };
      }
      try {
        if (body.enabled && typeof skydiveState.hasAccess === 'function' && !skydiveState.hasAccess()) {
          return { json: { ok: false, message: 'OpenSky comes with the NLC App or the OpenSky add-on from NLC Central.' } };
        }
        const st = await skydiveState.setEnabled(body.enabled);
        return { json: { ok: true, enabled: Boolean(st && st.enabled), message: body.enabled ? 'OpenSky turned on.' : 'OpenSky turned off.' } };
      } catch {
        return { json: { ok: false, message: 'Could not update OpenSky.' } };
      }
    }
    if (route === 'POST /v1/window/skydive/voice') {
      if (!skydiveState || typeof skydiveState.changeVoice !== 'function') return { json: { ok: false, message: 'OpenSky is not available here.' } };
      const patch = voicePatchFromWindow(body);
      if (Object.keys(patch).length === 0) return { json: { ok: false, message: 'Choose one of the values in the list.' } };
      try {
        return { json: await skydiveState.changeVoice(patch, { aiKey: body && body.aiKey, signIn: ['fetch', 'stop', 'again'].includes(body && body.signIn) ? body.signIn : '' }) };
      } catch {
        return { json: { ok: false, message: 'That could not be changed. Try again in a moment.' } };
      }
    }
    if (route === 'POST /v1/window/skydive/setup') {
      if (body && body.retry === true) {
        const again = skydiveState && typeof skydiveState.retrySpeech === 'function' ? skydiveState.retrySpeech() : null;
        return { json: again && again.ok ? { ok: true } : { ok: false, message: 'OpenSky is not available here.' } };
      }
      if (body && body.stop === true) {
        if (skydiveState && typeof skydiveState.stopSpeech === 'function') skydiveState.stopSpeech();
        return { json: { ok: true } };
      }
      const started = skydiveState && typeof skydiveState.startTour === 'function' ? await skydiveState.startTour(body && body.from === 'wizard' ? 'wizard' : 'hello').catch(() => null) : null;
      return { json: started && started.ok ? { ok: true, ...(started.fetching ? { fetching: true } : {}) } : { ok: false, message: 'OpenSky is still starting. Try again in a moment.' } };
    }
    if (route === 'POST /v1/window/skydive/wizard' || route === 'POST /v1/window/skydive/sample') {
      const run = skydiveState && (route.endsWith('wizard') ? skydiveState.saveWizard : skydiveState.sampleVoice);
      if (typeof run !== 'function') return { json: { ok: false, message: 'OpenSky is not available here.' } };
      try { return { json: await run(body || {}) }; } catch { return { json: { ok: false, message: 'That could not be changed. Try again in a moment.' } }; }
    }
    if (route === 'POST /v1/window/skydive/soon') {
      if (skydiveState && typeof skydiveState.tourSoon === 'function') skydiveState.tourSoon();
      return { json: { ok: true } };
    }
    if (route === 'POST /v1/window/skydive/closed') {
      if (skydiveState && typeof skydiveState.settingsClosed === 'function') skydiveState.settingsClosed();
      return { json: { ok: true } };
    }
    if (route === 'POST /v1/window/skydive/microphone') {
      try { await openMicrophoneSettings(Boolean(body) && body.page === 'sound'); return { json: { ok: true } }; } catch { return { json: { ok: false, message: 'Open your computer\u2019s microphone settings.' } }; }
    }
    if (route === 'GET /v1/window/skydive/wake') {
      if (!skydiveState || typeof skydiveState.wakeStatus !== 'function') return { json: { ok: false, enrolled: false, sampleCount: 0, requiredSamples: 3 } };
      try { return { json: await skydiveState.wakeStatus() }; } catch { return { json: { ok: false, enrolled: false, sampleCount: 0, requiredSamples: 3 } }; }
    }
    if (route === 'POST /v1/window/skydive/wake/record') {
      if (!skydiveState || typeof skydiveState.wakeRecord !== 'function') return { json: { ok: false, reason: 'unavailable', message: 'OpenSky is not available here.' } };
      try { return { json: await skydiveState.wakeRecord(body || {}) }; } catch { return { json: { ok: false, reason: 'failed', message: 'Could not record wake word. Try again.' } }; }
    }
    if (route === 'POST /v1/window/skydive/wake/cancel') {
      if (skydiveState && typeof skydiveState.wakeCancel === 'function') {
        try { return { json: await skydiveState.wakeCancel() }; } catch { /* ignore */ }
      }
      return { json: { ok: true } };
    }
    if (route === 'POST /v1/window/skydive/wake/reset') {
      if (!skydiveState || typeof skydiveState.wakeReset !== 'function') return { json: { ok: false, message: 'OpenSky is not available here.' } };
      try { return { json: await skydiveState.wakeReset(body || {}) }; } catch { return { json: { ok: false, message: 'Could not clear wake word.' } }; }
    }
    if (route === 'POST /v1/window/skydive/mic-test') {
      if (!skydiveState || typeof skydiveState.micTest !== 'function') return { json: { ok: false, active: false, reason: 'unavailable', message: 'OpenSky is not available here.' } };
      try { return { json: await skydiveState.micTest(body || {}) }; } catch { return { json: { ok: false, active: false, reason: 'failed', message: 'Could not test your microphone.' } }; }
    }
    if (route === 'POST /v1/window/skydive/settings') {
      if (!skydiveState || typeof skydiveState.updateSettings !== 'function') {
        return { json: { ok: false, message: 'OpenSky is not available here.' } };
      }
      try {
        const patch = {};
        if (body && typeof body.mode === 'string') patch.mode = body.mode;
        if (body && typeof body.autoAllow === 'boolean') patch.autoAllow = body.autoAllow;
        if (body && typeof body.liveProvider === 'string') patch.liveProvider = body.liveProvider;
        if (body && body.sessionCapMinutes !== undefined) patch.sessionCapMinutes = body.sessionCapMinutes;
        if (body && body.spendCapUsd !== undefined) patch.spendCapUsd = body.spendCapUsd;
        const st = await skydiveState.updateSettings(patch);
        return { json: { ok: true, skydive: st, message: 'OpenSky settings saved.' } };
      } catch {
        return { json: { ok: false, message: 'Could not save OpenSky settings.' } };
      }
    }
    if (route === 'POST /v1/window/skydive/key') {
      if (!skydiveState) return { json: { ok: false, message: 'OpenSky is not available here.' } };
      try {
        if (body && body.clear === true && typeof skydiveState.clearKey === 'function') {
          await skydiveState.clearKey();
          return { json: { ok: true, hasKey: false, keyHint: '', message: 'Live API key removed.' } };
        }
        if (typeof skydiveState.saveKey !== 'function') {
          return { json: { ok: false, message: 'OpenSky key storage is not available here.' } };
        }
        const saved = await skydiveState.saveKey({ provider: body && body.provider, apiKey: body && body.apiKey });
        return { json: { ok: true, hasKey: saved.hasKey, provider: saved.provider, keyHint: saved.keyHint, message: `Live API key saved (${saved.keyHint}).` } };
      } catch {
        return { json: { ok: false, message: 'Enter a valid provider and API key.' } };
      }
    }
    if (route === 'POST /v1/window/skydive/update') {
      if (!skydiveState || typeof skydiveState.checkUpdate !== 'function') {
        return { json: { ok: false, message: 'OpenSky updates are not available here.' } };
      }
      try {
        const res = await skydiveState.checkUpdate();
        const status = res && res.status ? res.status : 'unavailable';
        const msg = status === 'in-use' ? 'OpenSky is in use. Try again in a moment.' : status === 'updated'
          ? `OpenSky updated to v${res.version}.`
          : (status === 'up-to-date'
            ? `OpenSky is up to date${res.version ? ` (v${res.version})` : ''}.`
            : 'No OpenSky update is available right now.');
        return { json: { ok: true, status, version: res && res.version ? res.version : '', message: msg } };
      } catch {
        return { json: { ok: false, message: 'Could not check for an OpenSky update.' } };
      }
    }
    if (route === 'POST /v1/window/open-privacy') {
      try {
        const opened = await openMacPrivacy();
        if (!opened) return { json: { ok: false, message: 'Privacy settings shortcut is only available on macOS.' } };
        return { json: { ok: true, message: 'Opened macOS Privacy settings.' } };
      } catch {
        return { json: { ok: false, message: 'Could not open Privacy settings.' } };
      }
    }
    if (route === 'POST /v1/window/pair') {
      const parsed = parseConnectInput(body && body.code);
      if (!parsed) return { json: { ok: false, message: WRONG_CODE } };
      try {
        await connectionState.pair(parsed.code, parsed.origin ? { origin: parsed.origin } : undefined);
        return { json: { ok: true, message: 'Connected.' } };
      } catch (error) {
        const code = error && error.code;
        const message = code === 'OFFLINE' ? OFFLINE_MESSAGE : code === 'RATE_LIMIT' ? RATE_LIMIT_MESSAGE : code === 'NO_ORIGIN' ? NO_ORIGIN_MESSAGE : WRONG_CODE;
        return { json: { ok: false, message } };
      }
    }
    if (route === 'POST /v1/window/request') {
      try {
        await connectionState.requestLink();
        return { json: { ok: true, message: 'Your NLC has been asked to connect this computer. Press Allow on the Installations page in NLC Central, next to this computer.' } };
      } catch (error) {
        return { json: { ok: false, message: error && error.code === 'NO_ORIGIN' ? NO_ORIGIN_MESSAGE : OFFLINE_MESSAGE } };
      }
    }
    if (route === 'POST /v1/window/folders/add') {
      // An assistant on this computer names the folder itself (the person told it in chat); no dialog opens.
      // The same refusals as the Add folder button apply: no home folder, no system folder, nothing of Node's own.
      if (body && typeof body.path === 'string' && body.path.trim()) {
        try {
          const grant = await grants.add(body.path);
          return { json: { ok: true, label: grant.label, path: grant.path, message: `${grant.label} is shared. Your assistant can open, change and move files in it. Deleted files go to NLC Trash.` } };
        } catch (error) {
          return { json: { ok: false, message: (error && error.message) || 'Choose a folder for your work, not a system location.' } };
        }
      }
      const out = await pick();
      if (out.status === 'added') return { json: { ok: true, label: out.grant.label, message: `${out.grant.label} is shared. Your assistant can open, change and move files in it. Deleted files go to NLC Trash.` } };
      if (out.status === 'cancelled') return { json: { ok: true, message: '' } };
      return { json: { ok: false, message: out.message || 'Choose a folder for your work, not a system location.' } };
    }
    if (route === 'POST /v1/window/folders/remove') {
      const label = String((body && body.label) || '');
      const exists = grants.list().some((g) => g.label === label);
      if (!exists) return { json: { ok: false, message: 'That folder is not in the list.' } };
      await grants.remove(label);
      return { json: { ok: true, message: `${label} is no longer shared.` } };
    }
    if (route === 'POST /v1/window/retry') {
      // Try the line again now instead of waiting for the next automatic attempt. A connection that cannot be nudged is not an error.
      if (typeof connectionState.retry === 'function') connectionState.retry();
      return { json: { ok: true, message: 'Trying again.' } };
    }
    if (route === 'POST /v1/window/pause') {
      const paused = Boolean(body && body.paused);
      await grants.setPaused(paused);
      return { json: { ok: true, paused, message: paused ? 'Paused. Your assistant cannot reach your files.' : 'Resumed.' } };
    }
    return null;
  }

  return { windowPage, windowApi, renderView, WRONG_CODE };
}

module.exports = { createWindow, describeActivity, WRONG_CODE, normalizeCode, parseConnectInput };

function buildWindowUrl({ port, token }) {
  return `http://127.0.0.1:${port}/window#k=${encodeURIComponent(token)}`;
}
module.exports.buildWindowUrl = buildWindowUrl;
