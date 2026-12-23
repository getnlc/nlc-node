'use strict';

// The Node window: a plain page on the loopback server. Shows a connection light,
// the pairing box (only before pairing), shared folders, a pause switch and recent activity.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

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
  skydive_capture: 'Looked at your screen with Opensky',
  skydive_draw: 'Drew a guide on your screen',
  skydive_act: 'Used Opensky on your screen',
  skydive_stop: 'Stopped Opensky',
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
      return await skydiveState.getStatus();
    } catch {
      return null;
    }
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
    if (state === 'unpaired') return { kind: 'paused', title: 'Not connected yet', hint: allow, notice: true };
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
    sliders: '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="10" cy="18" r="2"/></svg>',
  };
  const MARK = '<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" fill="#f4f4ef"/><rect x="1.5" y="1.5" width="29" height="29" fill="none" stroke="#141824" stroke-width="1.5"/><text x="16" y="23" font-family="monospace" font-size="17" font-weight="bold" fill="#141824" text-anchor="middle">N</text><path d="M4 27.5 H10" stroke="#d95f12" stroke-width="2"/></svg>';

  async function renderView() {
    const status = indicator();
    const state = connectionState.getState();
    const unpaired = ['unpaired', 'disconnected'].includes(state);
    const paused = grants.isPaused();
    const folders = grants.list();
    const activeJobs = await readActiveJobs();
    const clipboardEnabled = await readClipboardEnabled();
    const skydive = await readSkydiveStatus();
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
    if (skydive) {
      const skyOn = Boolean(skydive.enabled);
      const skyMode = skydive.mode === 'live' ? 'live' : 'hybrid';
      const dotCls = !skyOn ? '' : (skyMode === 'live' ? ' live' : ' on');
      const skyTip = !skyOn
        ? 'Opensky is off. Turn on to let your assistant guide or control your screen.'
        : (skyMode === 'live'
          ? 'Opensky on (Live video & audio using your own API key). Move mouse or press Esc to pause.'
          : 'Opensky on (Smart snapshots via your connected assistant, no extra API bill). Move mouse or press Esc to pause.');
      parts.push(`<div class="clip-bar" data-skydive="${skyOn ? 'true' : 'false'}" data-skydive-mode="${escapeHtml(skyMode)}">`
        + `<span class="clip-label" data-tip="${escapeHtml(skyTip)}" data-tip-pos="right"><span class="sky-dot${dotCls}" aria-hidden="true"></span>Opensky</span>`
        + `<div class="clip-actions">`
        + `<button type="button" class="ib" data-action="open-skydive" aria-label="Opensky settings" data-tip="Opensky mode, live API key &amp; updates" data-tip-pos="left">${ICON.sliders}</button>`
        + `<button type="button" class="switch${skyOn ? ' on' : ''}" role="switch" aria-checked="${skyOn ? 'true' : 'false'}" aria-label="Opensky" data-action="toggle-skydive"><span class="knob" aria-hidden="true"></span></button>`
        + `</div></div>`);
    }
    parts.push(`<div class="foot"><button type="button" class="btn pause${paused ? ' on' : ''}" data-action="pause" aria-pressed="${paused ? 'true' : 'false'}" data-tip="${paused ? 'Let your assistant use your files again' : 'Stop your assistant using your files'}" data-tip-pos="right">${paused ? ICON.play + 'Resume file access' : ICON.pause + 'Pause file access'}</button><span class="grow"></span><button type="button" class="btn ghost" data-action="open-activity" data-tip="See what your assistant did with your files" data-tip-pos="left">${ICON.clock}Activity</button></div></div>`);
    parts.push(`<section class="view activity" aria-label="Recent activity"><div class="ahead"><button type="button" class="ib" data-action="back" aria-label="Back" data-tip="Back" data-tip-pos="right">${ICON.back}</button><h3>Recent activity</h3></div><div class="alist">`);
    if (activity.length === 0) parts.push('<p class="none">Nothing yet. What your assistant does with your files will show here.</p>');
    else {
      let day = null;
      for (const item of activity) {
        if (item.day !== day) { day = item.day; parts.push(`<div class="day">${escapeHtml(day)}</div>`); }
        parts.push(`<div class="a"><time>${escapeHtml(item.when)}</time><span class="${item.failed ? 'failed' : ''}">${escapeHtml(item.text)}${item.failed ? ' (did not work)' : ''}</span></div>`);
      }
    }
    parts.push('</div></section>');
    if (skydive) {
      const isLive = skydive.mode === 'live';
      const autoAllow = Boolean(skydive.autoAllow);
      const prov = skydive.liveProvider || '';
      const keyPlaceholder = skydive.hasLiveKey ? `Saved (${skydive.liveKeyHint || '••••'})` : 'Paste your API key';
      const verLabel = skydive.installed && skydive.version ? `v${skydive.version}` : 'Not installed yet';
      parts.push(`<section class="view skydive" aria-label="Opensky settings"><div class="ahead"><button type="button" class="ib" data-action="back" aria-label="Back" data-tip="Back" data-tip-pos="right">${ICON.back}</button><h3>Opensky</h3></div><div class="sky-body">`
        + `<div class="sky-row"><label data-tip="Smart uses fresh snapshots via your connected assistant (no extra API bill). Live streams nonstop video &amp; audio using your own key." data-tip-pos="below">Mode</label>`
        + `<div class="sky-seg" role="group" aria-label="Opensky mode">`
        + `<button type="button" class="${!isLive ? 'on' : ''}" data-action="skydive-mode" data-mode="hybrid" aria-pressed="${!isLive ? 'true' : 'false'}">Smart</button>`
        + `<button type="button" class="${isLive ? 'on' : ''}" data-action="skydive-mode" data-mode="live" aria-pressed="${isLive ? 'true' : 'false'}">Live (API key)</button>`
        + `</div></div>`
        + `<div class="clip-bar" data-skydive-auto-allow="${autoAllow ? 'true' : 'false'}">`
        + `<span class="clip-label" data-tip="Skip confirmation popups for clicks, deletes, sends, and submits. Off by default (prompts before risky actions)." data-tip-pos="right">Auto-allow actions</span>`
        + `<button type="button" class="switch${autoAllow ? ' on' : ''}" role="switch" aria-checked="${autoAllow ? 'true' : 'false'}" aria-label="Auto-allow actions" data-action="skydive-auto-allow"><span class="knob" aria-hidden="true"></span></button>`
        + `</div>`
        + `<div class="sky-row"><label for="sky-provider">Live provider (optional)</label>`
        + `<select id="sky-provider" name="liveProvider">`
        + `<option value="gemini-live"${prov === 'gemini-live' ? ' selected' : ''}>Gemini Live</option>`
        + `<option value="openai-realtime"${prov === 'openai-realtime' ? ' selected' : ''}>OpenAI Realtime</option>`
        + `</select></div>`
        + `<div class="sky-row"><label for="sky-api-key">Your API key</label>`
        + `<div class="sky-key-row"><input id="sky-api-key" type="password" autocomplete="off" spellcheck="false" placeholder="${escapeHtml(keyPlaceholder)}">`
        + `<button type="button" class="btn" data-action="skydive-save-key">Save</button>`
        + `${skydive.hasLiveKey ? '<button type="button" class="btn ghost" data-action="skydive-clear-key">Clear</button>' : ''}`
        + `</div></div>`
        + `<div class="sky-pair">`
        + `<div class="sky-row"><label for="sky-session-cap">Session cap (min)</label><input id="sky-session-cap" type="number" min="1" max="240" value="${escapeHtml(skydive.sessionCapMinutes ?? 15)}"></div>`
        + `<div class="sky-row"><label for="sky-spend-cap">Spend cap (USD)</label><input id="sky-spend-cap" type="number" min="0" max="500" step="0.5" value="${escapeHtml(skydive.spendCapUsd ?? 5)}"></div>`
        + `</div>`
        + `<div><button type="button" class="btn" data-action="skydive-save-caps">Save limits</button></div>`
        + `<div class="sky-meta"><span>Opensky ${escapeHtml(verLabel)} · Upstream auto-updates: Off (NLC fork)</span><button type="button" class="btn ghost" data-action="skydive-update">Check for update</button></div>`
        + `</div></section>`);
    }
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
          platform,
        },
      };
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
        return { json: { ok: false, message: 'Say whether Opensky should be on or off.' } };
      }
      if (!skydiveState || typeof skydiveState.setEnabled !== 'function') {
        return { json: { ok: false, message: 'Opensky is not available here.' } };
      }
      try {
        const st = await skydiveState.setEnabled(body.enabled);
        return { json: { ok: true, enabled: Boolean(st && st.enabled), message: body.enabled ? 'Opensky turned on.' : 'Opensky turned off.' } };
      } catch {
        return { json: { ok: false, message: 'Could not update Opensky.' } };
      }
    }
    if (route === 'POST /v1/window/skydive/settings') {
      if (!skydiveState || typeof skydiveState.updateSettings !== 'function') {
        return { json: { ok: false, message: 'Opensky is not available here.' } };
      }
      try {
        const patch = {};
        if (body && typeof body.mode === 'string') patch.mode = body.mode;
        if (body && typeof body.autoAllow === 'boolean') patch.autoAllow = body.autoAllow;
        if (body && typeof body.liveProvider === 'string') patch.liveProvider = body.liveProvider;
        if (body && body.sessionCapMinutes !== undefined) patch.sessionCapMinutes = body.sessionCapMinutes;
        if (body && body.spendCapUsd !== undefined) patch.spendCapUsd = body.spendCapUsd;
        const st = await skydiveState.updateSettings(patch);
        return { json: { ok: true, skydive: st, message: 'Opensky settings saved.' } };
      } catch {
        return { json: { ok: false, message: 'Could not save Opensky settings.' } };
      }
    }
    if (route === 'POST /v1/window/skydive/key') {
      if (!skydiveState) return { json: { ok: false, message: 'Opensky is not available here.' } };
      try {
        if (body && body.clear === true && typeof skydiveState.clearKey === 'function') {
          await skydiveState.clearKey();
          return { json: { ok: true, hasKey: false, keyHint: '', message: 'Live API key removed.' } };
        }
        if (typeof skydiveState.saveKey !== 'function') {
          return { json: { ok: false, message: 'Opensky key storage is not available here.' } };
        }
        const saved = await skydiveState.saveKey({ provider: body && body.provider, apiKey: body && body.apiKey });
        return { json: { ok: true, hasKey: saved.hasKey, provider: saved.provider, keyHint: saved.keyHint, message: `Live API key saved (${saved.keyHint}).` } };
      } catch {
        return { json: { ok: false, message: 'Enter a valid provider and API key.' } };
      }
    }
    if (route === 'POST /v1/window/skydive/update') {
      if (!skydiveState || typeof skydiveState.checkUpdate !== 'function') {
        return { json: { ok: false, message: 'Opensky updates are not available here.' } };
      }
      try {
        const res = await skydiveState.checkUpdate();
        const status = res && res.status ? res.status : 'unavailable';
        const msg = status === 'updated'
          ? `Opensky updated to v${res.version}.`
          : (status === 'up-to-date'
            ? `Opensky is up to date${res.version ? ` (v${res.version})` : ''}.`
            : 'No Opensky update is available right now.');
        return { json: { ok: true, status, version: res && res.version ? res.version : '', message: msg } };
      } catch {
        return { json: { ok: false, message: 'Could not check for an Opensky update.' } };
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
