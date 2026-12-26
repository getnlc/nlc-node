'use strict';
// Skydive NLC Node module: manages the bundled, independently-updated screen-control sidecar,
// enforces toggle state, hybrid (snapshot) vs live (BYO key) mode, overlay shape validation,
// and the hard local Confirm gate for risky actions (never trusting caller-supplied confirmed flags).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { MODULE_API_VERSION } = require('../identity.cjs');
const { NodeError, CODES } = require('../errors.cjs');
const { readSkydiveConfig, writeSkydiveConfig } = require('../skydive-config.cjs');
const { readInstalledMarker, resolveSkydiveBinary } = require('../skydive-install.cjs');
const { createSpeechFetch } = require('../opensky-speech.cjs');
const { mergeVoice, createVoiceLink, aiId, normalizeAi, address, takesAddress, LOCAL_ADDRESS, AI_CHOICES, OPENSKY_DEFAULT_OPENROUTER_MODEL, callSignProblem } = require('../opensky-voice.cjs');
const { REQUIRED_SAMPLES, normalizeCallSign, readWakeProfile, writeWakeProfile, clearWakeProfile } = require('../opensky-wake-profile.cjs');

const manifest = Object.freeze({
  apiVersion: MODULE_API_VERSION,
  id: 'skydive',
  version: '0.2.0',
  dependsOn: Object.freeze([]),
});

const ALLOWED_SHAPES = new Set(['circle', 'box', 'arrow', 'line', 'label', 'numbers', 'clear']);
const ALLOWED_ACTIONS = new Set([
  'click',
  'double_click',
  'right_click',
  'move',
  'type',
  'press',
  'scroll',
  'open',
  'wait',
  'invoke',
  'toggle',
  'select',
  'set_value',
]);
const ALLOWED_MODES = new Set(['auto', 'uia', 'input']);
const ALLOWED_EFFECTS = new Set(['none', 'pay', 'delete', 'send', 'move', 'run', 'agree']);
const RISKY_INTENTS = new Set([
  'pay', 'payment', 'purchase', 'buy', 'checkout',
  'delete', 'remove', 'erase', 'wipe', 'destroy', 'destructive', 'irreversible',
  'send', 'post', 'publish', 'share',
  'password', 'credential', 'secret', 'token',
  'transfer', 'wire', 'submit', 'uninstall', 'format', 'shutdown', 'restart',
]);
const RISKY_RISK_TAGS = new Set([
  'destructive', 'high', 'critical', 'risky', 'dangerous',
  'irreversible', 'sensitive', 'confirm', 'require_confirm',
]);
const RISKY_INTENT_PATTERN = /\b(pay|payment|purchase|buy|checkout|delete|remove|erase|wipe|destroy|destructive|irreversible|send|post|publish|share|password|credential|secret|token|transfer|wire|submit|uninstall|format|shutdown|restart)\b/i;
const RISKY_RISK_PATTERN = /\b(destructive|high|critical|risky|dangerous|irreversible|sensitive|confirm|require_confirm|pay|payment|purchase|buy|checkout|delete|remove|erase|wipe|destroy|send|post|publish|share|password|credential|secret|token|transfer|wire|submit|uninstall|format|shutdown|restart)\b/i;
const RISKY_LABEL_PATTERN = /\b(pay|payment|purchase|checkout|buy now|place order|delete|remove|erase|wipe|destroy|destructive|irreversible|trash|send|post|publish|submit|transfer|wire|password|passcode|credential|secret|otp|pin|sensitive|uninstall|format|shutdown|restart|confirm payment)\b/i;

const DISABLED_MESSAGE = 'OpenSky is turned off on this computer. Turn on OpenSky in the NLC Node window to let your assistant guide or control the screen.';
const NOT_INSTALLED_MESSAGE = 'OpenSky is not installed on this computer yet. Install NLC Node again to get it.';
const MAX_SIDECAR_LOG_BYTES = 256 * 1024;
const SIDECAR_LOG_NAME = 'opensky-sidecar.log';

function scrubSidecarLogLine(raw, secrets = []) {
  let line = String(raw == null ? '' : raw).replace(/\r/g, '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8 && line.includes(secret)) {
      line = line.split(secret).join('[redacted]');
    }
  }
  return line
    .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/\b(NLC_OPENSKY_NODE_TOKEN|NLC_SKYDIVE_TOKEN|NLC_NODE_TOKEN|token|secret|password|passwd|api[_-]?key)\s*([:=])\s*[^\s"',;}]+/gi, '$1$2[redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{6,}){0,2})\b/g, '[redacted]')
    .replace(/\b[0-9a-f]{32,}\b/gi, '[redacted]')
    .replace(/(?<![\\/.-])[A-Za-z0-9+/_-]{44,}={0,2}(?![\\/.-])/g, '[redacted]');
}

function appendSidecarLogLine(stateRoot, line, secrets = []) {
  if (!stateRoot || !line) return;
  try {
    const clean = scrubSidecarLogLine(line, secrets);
    if (!clean) return;
    const logFile = path.join(stateRoot, SIDECAR_LOG_NAME);
    fs.mkdirSync(stateRoot, { recursive: true });
    const entry = Buffer.from(clean + '\n', 'utf8');
    let currentSize = 0;
    try { currentSize = fs.statSync(logFile).size; } catch { currentSize = 0; }
    if (currentSize + entry.length <= MAX_SIDECAR_LOG_BYTES) {
      fs.appendFileSync(logFile, entry, { mode: 0o600 });
      return;
    }
    if (entry.length >= MAX_SIDECAR_LOG_BYTES) {
      fs.writeFileSync(logFile, entry.subarray(entry.length - MAX_SIDECAR_LOG_BYTES), { mode: 0o600 });
      return;
    }
    const keepBudget = Math.max(0, Math.min(currentSize, Math.floor(MAX_SIDECAR_LOG_BYTES / 2), MAX_SIDECAR_LOG_BYTES - entry.length));
    let tail = Buffer.alloc(0);
    if (keepBudget > 0 && currentSize > 0) {
      const fd = fs.openSync(logFile, 'r');
      try {
        const buf = Buffer.alloc(keepBudget);
        const read = fs.readSync(fd, buf, 0, keepBudget, Math.max(0, currentSize - keepBudget));
        tail = buf.subarray(0, read);
        const firstNl = tail.indexOf(10);
        if (firstNl >= 0 && firstNl + 1 < tail.length) tail = tail.subarray(firstNl + 1);
      } finally {
        fs.closeSync(fd);
      }
    }
    fs.writeFileSync(logFile, Buffer.concat([tail, entry]), { mode: 0o600 });
  } catch { /* sidecar stderr logging must never throw */ }
}

function makeNodeError(code, message, details) {
  const err = new NodeError(code, message);
  if (details && typeof details === 'object') {
    err.details = details;
  }
  return err;
}

function normalizeCoord(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1000) {
    throw new NodeError('BAD_ARGUMENT', `${name} must be a number between 0 and 1000.`);
  }
  return Math.round(n * 10) / 10;
}

function attachOptionalDrawProps(target, raw, { includeText = true } = {}) {
  if (includeText && typeof raw.text === 'string' && raw.text.trim()) {
    target.text = raw.text.trim().slice(0, 120);
  }
  if (raw.strokeWidth !== undefined) {
    const sw = Number(raw.strokeWidth);
    if (!Number.isFinite(sw) || sw <= 0) {
      throw new NodeError('BAD_ARGUMENT', 'strokeWidth must be a positive number.');
    }
    target.strokeWidth = Math.min(24, Math.max(1, Math.round(sw * 10) / 10));
  }
  if (raw.rx !== undefined) {
    target.rx = normalizeCoord(raw.rx, 'rx');
  }
  if (raw.square !== undefined) {
    target.square = Boolean(raw.square);
  }
  return target;
}

function validateDrawShape(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new NodeError('BAD_ARGUMENT', 'Each shape must be an object.');
  }
  const kind = String(raw.kind || raw.shape || '').trim().toLowerCase();
  if (!ALLOWED_SHAPES.has(kind)) {
    throw new NodeError('BAD_ARGUMENT', 'Shape kind must be circle, box, arrow, line, label, numbers, or clear.');
  }
  if (kind === 'clear') return { kind: 'clear' };
  const ttlMs = raw.ttlMs === undefined ? 5000 : Math.min(30000, Math.max(500, Number(raw.ttlMs) || 5000));
  const color = typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color) ? raw.color : '#2563EB';
  const base = { kind, color, ttlMs };
  if (kind === 'circle') {
    return attachOptionalDrawProps(
      { ...base, x: normalizeCoord(raw.x, 'x'), y: normalizeCoord(raw.y, 'y'), r: normalizeCoord(raw.r ?? 30, 'r') },
      raw,
    );
  }
  if (kind === 'box') {
    return attachOptionalDrawProps(
      {
        ...base,
        x: normalizeCoord(raw.x, 'x'),
        y: normalizeCoord(raw.y, 'y'),
        w: normalizeCoord(raw.w, 'w'),
        h: normalizeCoord(raw.h, 'h'),
      },
      raw,
    );
  }
  if (kind === 'arrow' || kind === 'line') {
    return attachOptionalDrawProps(
      {
        ...base,
        x1: normalizeCoord(raw.x1, 'x1'),
        y1: normalizeCoord(raw.y1, 'y1'),
        x2: normalizeCoord(raw.x2, 'x2'),
        y2: normalizeCoord(raw.y2, 'y2'),
      },
      raw,
    );
  }
  if (kind === 'numbers') {
    if (raw.points !== undefined && !Array.isArray(raw.points)) {
      throw new NodeError('BAD_ARGUMENT', 'Numbers shape points must be an array.');
    }
    if (raw.items !== undefined && !Array.isArray(raw.items)) {
      throw new NodeError('BAD_ARGUMENT', 'Numbers shape items must be an array.');
    }
    if (raw.entries !== undefined && !Array.isArray(raw.entries)) {
      throw new NodeError('BAD_ARGUMENT', 'Numbers shape entries must be an array.');
    }
    const hasShow = typeof raw.show === 'boolean';
    const rawList = Array.isArray(raw.points)
      ? raw.points
      : (Array.isArray(raw.items) ? raw.items : (Array.isArray(raw.entries) ? raw.entries : null));
    if (!hasShow && !rawList) {
      throw new NodeError('BAD_ARGUMENT', 'Numbers shape requires show: true or a points/items/entries array.');
    }
    const out = { ...base };
    if (hasShow) out.show = raw.show;
    if (rawList) {
      if (rawList.length > 200) {
        throw new NodeError('BAD_ARGUMENT', 'Numbers shape supports at most 200 items.');
      }
      const normalizedList = rawList.map((item, idx) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new NodeError('BAD_ARGUMENT', `Numbers item at index ${idx} must be an object.`);
        }
        const entry = {};
        if (item.number !== undefined) entry.number = Number(item.number);
        else if (item.n !== undefined) entry.number = Number(item.n);
        else if (item.index !== undefined) entry.index = Number(item.index);
        else entry.number = idx + 1;
        if (item.x !== undefined) entry.x = normalizeCoord(item.x, 'x');
        if (item.y !== undefined) entry.y = normalizeCoord(item.y, 'y');
        if (item.w !== undefined) entry.w = normalizeCoord(item.w, 'w');
        if (item.h !== undefined) entry.h = normalizeCoord(item.h, 'h');
        if (typeof item.label === 'string') entry.label = item.label.trim().slice(0, 120);
        if (typeof item.text === 'string') entry.text = item.text.trim().slice(0, 120);
        return entry;
      });
      out.points = normalizedList;
      out.normalized = true;
      if (Array.isArray(raw.items)) out.items = normalizedList;
      if (Array.isArray(raw.entries)) out.entries = normalizedList;
    }
    return attachOptionalDrawProps(out, raw);
  }
  const text = String(raw.text || '').trim().slice(0, 120);
  if (!text) throw new NodeError('BAD_ARGUMENT', 'Label shape requires text.');
  return attachOptionalDrawProps(
    { ...base, x: normalizeCoord(raw.x, 'x'), y: normalizeCoord(raw.y, 'y'), text },
    raw,
    { includeText: false },
  );
}

function normalizeEffect(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const eff = String(value).trim().toLowerCase();
  if (!ALLOWED_EFFECTS.has(eff)) {
    throw new NodeError('BAD_ARGUMENT', 'OpenSky effect must be none, pay, delete, send, move, run, or agree.');
  }
  return eff;
}

function normalizeExpectedString(value, name) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new NodeError('BAD_ARGUMENT', `${name} must be a string.`);
  }
  const trimmed = value.trim().slice(0, 200);
  return trimmed || undefined;
}

function normalizeCropRect(raw, name = 'crop') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new NodeError('BAD_ARGUMENT', `${name} must be an object with { x, y, width, height }.`);
  }
  const x = Number(raw.x);
  const y = Number(raw.y);
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (
    !Number.isFinite(x)
    || !Number.isFinite(y)
    || !Number.isFinite(width)
    || !Number.isFinite(height)
    || width <= 0
    || height <= 0
  ) {
    throw new NodeError('BAD_ARGUMENT', `${name} requires finite x, y and positive width, height.`);
  }
  return { x, y, width, height };
}

function normalizeCaptureOptions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new NodeError('BAD_ARGUMENT', 'captureOptions must be an object.');
  }
  const out = {};
  if (raw.display !== undefined) {
    out.display = Math.max(0, Math.floor(Number(raw.display) || 0));
  }
  const win = normalizeExpectedString(raw.window, 'captureOptions.window');
  if (win !== undefined) out.window = win;
  if (raw.crop !== undefined && raw.crop !== null) {
    out.crop = normalizeCropRect(raw.crop, 'captureOptions.crop');
  }
  if (raw.maxWidth !== undefined) {
    out.maxWidth = Math.min(3840, Math.max(320, Math.floor(Number(raw.maxWidth) || 1280)));
  }
  if (raw.quality !== undefined) {
    const q = Number(raw.quality);
    if (Number.isFinite(q)) out.quality = Math.min(95, Math.max(30, Math.round(q)));
  }
  if (raw.includeControls !== undefined) {
    out.includeControls = Boolean(raw.includeControls);
  }
  if (raw.settleDelayMs !== undefined) {
    const s = Number(raw.settleDelayMs);
    if (!Number.isFinite(s) || s < 0) {
      throw new NodeError('BAD_ARGUMENT', 'captureOptions.settleDelayMs must be a non-negative number.');
    }
    out.settleDelayMs = Math.min(3000, Math.round(s));
  }
  return out;
}

function normalizeActStep(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new NodeError('BAD_ARGUMENT', 'Each OpenSky step must be an object.');
  }
  const action = String(raw.action || '').trim().toLowerCase();
  if (!ALLOWED_ACTIONS.has(action)) {
    throw new NodeError('BAD_ARGUMENT', `Unknown OpenSky action "${action.slice(0, 40)}".`);
  }
  const step = { action };
  if (raw.x !== undefined) step.x = normalizeCoord(raw.x, 'x');
  if (raw.y !== undefined) step.y = normalizeCoord(raw.y, 'y');
  if (typeof raw.text === 'string') step.text = raw.text.slice(0, 2000);
  if (typeof raw.key === 'string') {
    step.key = raw.key.trim().slice(0, 100);
    if (action === 'press' && step.text === undefined && step.key) {
      step.text = step.key;
    }
  }
  if (raw.dy !== undefined) {
    const dy = Number(raw.dy);
    if (!Number.isFinite(dy)) throw new NodeError('BAD_ARGUMENT', 'dy must be a finite number.');
    step.dy = dy;
  }
  if (raw.dx !== undefined) {
    const dx = Number(raw.dx);
    if (!Number.isFinite(dx)) throw new NodeError('BAD_ARGUMENT', 'dx must be a finite number.');
    step.dx = dx;
  }
  if (raw.ms !== undefined) {
    const ms = Number(raw.ms);
    if (!Number.isFinite(ms) || ms < 0) throw new NodeError('BAD_ARGUMENT', 'ms must be a non-negative number.');
    step.ms = Math.min(15000, Math.round(ms));
  }
  if (raw.durationMs !== undefined) {
    const d = Number(raw.durationMs);
    if (!Number.isFinite(d) || d < 0) throw new NodeError('BAD_ARGUMENT', 'durationMs must be a non-negative number.');
    step.durationMs = Math.min(15000, Math.round(d));
  }
  if (raw.slow !== undefined) step.slow = Boolean(raw.slow);
  const eff = normalizeEffect(raw.effect);
  if (eff !== undefined) step.effect = eff;
  const expWin = normalizeExpectedString(raw.expectedWindow, 'expectedWindow');
  if (expWin !== undefined) step.expectedWindow = expWin;
  const expApp = normalizeExpectedString(raw.expectedApp, 'expectedApp');
  if (expApp !== undefined) step.expectedApp = expApp;
  const expLbl = normalizeExpectedString(raw.expectedLabel, 'expectedLabel');
  if (expLbl !== undefined) step.expectedLabel = expLbl;
  const expCtrl = normalizeExpectedString(raw.expectedControl, 'expectedControl');
  if (expCtrl !== undefined) step.expectedControl = expCtrl;
  if (raw.staleTargetCheck !== undefined) step.staleTargetCheck = Boolean(raw.staleTargetCheck);
  if (typeof raw.controlRef === 'string' && raw.controlRef.trim()) {
    step.controlRef = raw.controlRef.trim().slice(0, 64);
  }
  const win = normalizeExpectedString(raw.window, 'window');
  if (win !== undefined) step.window = win;
  if (raw.background !== undefined) step.background = Boolean(raw.background);
  if (raw.mode !== undefined) {
    const m = String(raw.mode || '').trim().toLowerCase();
    if (!ALLOWED_MODES.has(m)) {
      throw new NodeError('BAD_ARGUMENT', 'mode must be "auto", "uia", or "input".');
    }
    step.mode = m;
  }
  if (raw.fallbackToInput !== undefined) step.fallbackToInput = Boolean(raw.fallbackToInput);
  if (typeof raw.label === 'string' && raw.label.trim()) step.label = raw.label.trim().slice(0, 120);
  if (typeof raw.target === 'string' && raw.target.trim()) step.target = raw.target.trim().slice(0, 120);
  return step;
}

function classifySingleRisk(args) {
  const a = args && typeof args === 'object' ? args : {};
  if (a.sensitive === true || a.isPasswordField === true) {
    return { risky: true, reason: 'sensitive field', riskCategory: 'sensitive' };
  }
  if (a.confirm === true || a.requireConfirm === true) {
    return { risky: true, reason: 'confirm requested', riskCategory: 'confirm' };
  }
  const effectRaw = String(a.effect || '').trim().toLowerCase();
  if (effectRaw && effectRaw !== 'none') {
    return { risky: true, reason: `effect: ${effectRaw}`, riskCategory: effectRaw };
  }
  const riskRaw = String(a.risk || '').trim().toLowerCase();
  if (riskRaw) {
    if (RISKY_RISK_TAGS.has(riskRaw) || RISKY_INTENTS.has(riskRaw)) {
      return { risky: true, reason: `risk: ${riskRaw}`, riskCategory: riskRaw };
    }
    const riskMatch = riskRaw.match(RISKY_RISK_PATTERN);
    if (riskMatch) {
      const cat = riskMatch[1].toLowerCase();
      return { risky: true, reason: `risk: ${cat}`, riskCategory: cat };
    }
  }
  const intentRaw = String(a.intent || '').trim().toLowerCase();
  if (intentRaw) {
    if (RISKY_INTENTS.has(intentRaw)) {
      return { risky: true, reason: `intent: ${intentRaw}`, riskCategory: intentRaw };
    }
    const intentMatch = intentRaw.match(RISKY_INTENT_PATTERN);
    if (intentMatch) {
      const cat = intentMatch[1].toLowerCase();
      return { risky: true, reason: `intent: ${cat}`, riskCategory: cat };
    }
  }
  const label = `${String(a.label || '')} ${String(a.target || '')}`;
  const match = label.match(RISKY_LABEL_PATTERN);
  if (match) {
    const cat = match[1].toLowerCase();
    return { risky: true, reason: `label: ${cat}`, riskCategory: cat };
  }
  return { risky: false, reason: '' };
}

// A remote caller can never self-approve a risky action by passing confirmed: true or approved: true.
// All that was asked for, apart from the yes itself and how to show the outcome.
// A yes is for this and nothing else.
function requestOf(args) {
  const skip = new Set(['localApprovalToken', 'approved', 'confirmed', 'includeScreenshot', 'captureOptions', 'slow']);
  const sorted = (value) => {
    if (Array.isArray(value)) return value.map(sorted);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map((name) => [name, sorted(value[name])]));
  };
  const asked = Object.fromEntries(Object.entries(args || {}).filter(([name]) => !skip.has(name)));
  return crypto.createHash('sha256').update(JSON.stringify(sorted(asked))).digest('hex');
}

function classifyRisk(args) {
  const top = classifySingleRisk(args);
  if (top.risky) return top;
  if (args && Array.isArray(args.steps)) {
    for (let i = 0; i < args.steps.length; i += 1) {
      const stepRisk = classifySingleRisk(args.steps[i]);
      if (stepRisk.risky) {
        return { ...stepRisk, stepIndex: i };
      }
    }
  }
  return { risky: false, reason: '' };
}

function skydiveDescriptor({
  stateRoot,
  platform = process.platform,
  liveKeyStore = null,
  spawnImpl = spawn,
  requestImpl = null,
  resolveBinary = resolveSkydiveBinary,
  readMarker = readInstalledMarker,
  readyTimeoutMs = 15000,
  voiceAllowed = () => true,             // may this person use OpenSky at all; without it the microphone stays closed
  aiKeyStore = null,                     // the person's own key for the AI they chose, encrypted
  agentLink = null,                      // the person's own NLC agent as the AI (opensky-agent.cjs)
  restartDelaysMs = [1000, 5000, 15000, 60000, 300000],
  besideMs = 30000,
  hasProgram = async (names) => String(process.env.PATH || process.env.Path || '').split(path.delimiter).some((dir) => dir && names.some((name) => fs.existsSync(path.join(dir, name)))),
  onShowSettings = () => {},             // the walkthrough has reached the settings: open them in the NLC Node window
  modelFetch = (...args) => fetch(...args), // asks the person's own AI program, at their address, which models it has
  speechPin = null,                      // legacy optional local speech package pin (tests only)
  speechOrigins = () => [],              // the servers they can come from
  speechOptions = {},
  nodeEndpoint = null,                   // () => ({ url, token }) for NLC Server STT relay
  onVoiceChange = null,                  // () => void notifies window SSE subscribers
  onAudioEvent = null,                   // (detail) => void streams live audio levels without full DOM refresh
  env = process.env,
} = {}) {
  return Object.freeze({
    manifest,
    create() {
      let child = null;
      let controlPort = 0;
      let asksFirst = false; // this OpenSky can put a question without doing the step
      let controlToken = '';
      let lastError = '';
      let readyPromise = null;
      let resolveReady = null;
      let rejectReady = null;
      const pendingConfirmations = new Map();

      let voiceSent = null;         // the last settings the running app accepted, as JSON
      let voiceProblem = '';
      let download = null;
      let signin = null; // { step: 'offer' | 'ask' | 'fetch' | 'browser' | 'failed', progress? } while there is something to say about it
      let tour = null;              // { step } while the walkthrough is showing
      let microphoneFailed = '';    // why the greeting heard nothing: 'refused' by the computer, 'missing', or 'silent'
      let voiceTurn = Promise.resolve();
      let settingsRow = '';        // the row OpenSky just spoke about
      let settingsLeftAt = 0;      // OpenSky left, and the window it opened leaves with it
      let besideTimer = null;      // it stays beside settings it opened, until they close or nothing changes for half a minute
      let settingsAskedAt = 0;      // the walkthrough asked for the settings page
      const notOffered = new Set(); // AI choices this OpenSky does not have
      let restarts = 0;
      let restartTimer = null;
      let sidecarOpenRouterKeyKnown = false;
      let wakeRecording = false;
      let wakeInFlight = false;
      let wakeEpoch = 0;
      let micTesting = false;
      let micTestEpoch = 0;

      function clamp01(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return 0;
        return Math.min(1, Math.max(0, n));
      }

      function getConfig() {
        return readSkydiveConfig(stateRoot);
      }

      // Voice files are fetched only for someone who sets up voice (lib/nlc-node/opensky-speech.cjs).
      let speechArrived = false;    // they came while the person waited: the window says so until "Set up voice" is pressed
      let restartForSpeech = false;
      let speechFetch = null;
      let speechSha = '';

      // The files the installed OpenSky needs: an OpenSky that updated itself names them, else the pin of the one that came with this Node.
      function speechNow() {
        const named = platform === 'win32' ? readMarker(stateRoot)?.speech : null;
        const pin = named || speechPin;
        const sha = pin ? String(pin.sha256) : '';
        if (sha !== speechSha) {
          speechFetch?.stop();
          // An update names no address of its own: its files lie beside the ones this Node was built with.
          const url = pin && !pin.url && speechPin?.url ? new URL(pin.file, speechPin.url).href : pin?.url;
          speechFetch = pin ? createSpeechFetch({ stateRoot, pin: { ...pin, url }, platform, origins: speechOrigins, beforeSwap: releaseSpeech, ...speechOptions }) : null;
          speechSha = sha;
        }
        return speechFetch;
      }

      // Newer files replace older ones only while nobody is with OpenSky.
      async function releaseSpeech() {
        if (!speechFetch.present()) return;
        while (isRunning() && await visiting()) await new Promise((resolve) => { const t = setTimeout(resolve, 10000); if (t.unref) t.unref(); });
        if (!isRunning()) return;
        restartForSpeech = true;
        await stopSidecar();
      }
      function fetchSpeech() {
        const speech = speechNow();
        if (!speech || speech.ready()) return;
        const had = speech.present();
        speech.start().then(async (ok) => {
          if (ok && !had) speechArrived = true;
          if (restartForSpeech) { restartForSpeech = false; await startSidecar(); }
        }).catch(() => {});
      }
      // Someone who set voice up before gets the files without asking again.
      function fetchSpeechIfSetUp() {
        const config = getConfig();
        if (config.enabled && config.voice.setUp && voiceAllowed()) fetchSpeech();
      }
      function retrySpeech() {
        if (!getConfig().enabled || !voiceAllowed()) return { ok: false };
        fetchSpeech();
        return { ok: true };
      }
      function stopSpeech() {
        speechFetch?.stop();
        return { ok: true };
      }

      // Prompt or Auto-Allow is the person's choice in OpenSky Settings. It is its own setting and does not depend on voice.
      function autoAllowNow(config) {
        return Boolean(config.autoAllow);
      }

      function voiceFor(config) {
        return { ...config.voice, on: config.voice.on && Boolean(voiceAllowed()) };
      }

      const voiceLink = createVoiceLink({
        target: () => (isRunning() && controlPort > 0 && controlToken ? { port: controlPort, token: controlToken } : null),
        onEvent: onVoiceEvent,
      });

      // Changes go one after the other, so the last choice is the one that stays.
      function inTurn(fn) {
        const next = voiceTurn.then(fn, fn);
        voiceTurn = next.catch(() => {});
        return next;
      }

      async function sendVoice(voice, { forceWakeProfileNull = false } = {}) {
        const key = voice.ai.kind === 'key' && aiKeyStore ? await aiKeyStore.load(aiId(voice.ai), voice.ai.url) : '';
        // Choice 1 (My NLC agent) routes through agentLink (Doorbell).
        // Choice 2 (My NLC subscription) routes directly through NLC Node's paired-server /v1/voice/drive relay — completely separate from Choice 1.
        const own = voice.ai.kind === 'agent' && agentLink
          ? { ...voice.ai, ...(await agentLink.address(() => getConfig().voice.ai.agent)) }
          : null;
        const ep = voice.ai.kind === 'subscription' && voice.ai.provider === 'nlc' && typeof nodeEndpoint === 'function' ? nodeEndpoint() : null;
        const nlcSub = voice.ai.kind === 'subscription' && voice.ai.provider === 'nlc'
          ? { ...voice.ai, ...(ep && ep.url ? { url: `${String(ep.url).replace(/\/+$/, '')}/v1/voice/drive` } : {}), ...(ep && ep.token ? { key: ep.token } : {}) }
          : null;
        const withAutoModel = voice.ai.kind === 'key' && voice.ai.provider === 'openrouter'
          ? { ...voice.ai, model: voice.ai.model || OPENSKY_DEFAULT_OPENROUTER_MODEL, ...(key ? { key } : {}) }
          : (key ? { ...voice.ai, key } : null);
        const sent = own || nlcSub || withAutoModel;
        const wp = !forceWakeProfileNull && stateRoot ? readWakeProfile(stateRoot, voice.callSign) : null;
        const payload = { ...(sent ? { ...voice, ai: sent } : voice), wakeProfile: wp && wp.enrolled ? wp.profile : null };
        const res = await voiceLink.request('POST', '/v1/voice', payload);
        if (res.reached && res.status === 200 && res.json && res.json.ok !== false) voiceSent = JSON.stringify(voice);
        return res;
      }

      // Called when the app is ready and whenever access may have changed, so losing access closes the microphone at once.
      function syncVoice() {
        return inTurn(async () => {
          if (!isRunning() || !controlPort) return;
          const voice = voiceFor(getConfig());
          if (JSON.stringify(voice) !== voiceSent) await sendVoice(voice);
        });
      }

      function updateVoice(patch) {
        return inTurn(async () => {
          const before = getConfig();
          const voice = mergeVoice(before.voice, patch);
          const callSignChanged = normalizeCallSign(before.voice.callSign) !== normalizeCallSign(voice.callSign);
          const res = await sendVoice(voiceFor({ ...before, voice }), { forceWakeProfileNull: callSignChanged });
          if (res.reached && res.json && res.json.ok === false && res.json.code === 'CALL_SIGN') {
            return { ok: false, message: String(res.json.say || 'That name cannot be used. Try two or three words.').slice(0, 200) };
          }
          writeSkydiveConfig(stateRoot, { voice });
          if (callSignChanged) {
            wakeEpoch += 1;
            if (stateRoot) clearWakeProfile(stateRoot);
            voiceSent = null;
            await voiceLink.request('POST', '/v1/voice/wake/reset', { callSign: voice.callSign }, 3000);
          }
          return { ok: true };
        });
      }

      function onVoiceEvent(event) {
        if (event.type === 'level') {
          if (typeof onAudioEvent === 'function') {
            const level = clamp01(event.level !== undefined ? event.level : event.rms);
            const rms = clamp01(event.rms !== undefined ? event.rms : event.level);
            const bars = Array.isArray(event.bars) ? event.bars.slice(0, 24).map(clamp01) : null;
            try {
              onAudioEvent({ type: 'level', level, rms, bars, speaking: Boolean(event.speaking), at: Date.now() });
            } catch { /* ignore */ }
          }
          return;
        }
        const notify = () => { try { if (typeof onVoiceChange === 'function') onVoiceChange(); } catch { /* ignore */ } };
        if (event.type === 'problem') voiceProblem = String(event.say || event.problem || '').slice(0, 200);
        if (event.type === 'download') {
          const progress = Number(event.progress);
          download = event.done || event.problem ? null : { progress: Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0 };
          if (event.problem) voiceProblem = String(event.problem).slice(0, 200);
        }
        if (event.type === 'signin') {
          if (event.step === 'done') setSignInOpen(false);
          signin = ['fetch', 'browser', 'failed'].includes(event.step) ? { step: event.step, progress: Math.min(1, Math.max(0, Number(event.progress) || 0)) } : null;
        }
        if (event.type === 'call' || (event.type === 'tour' && !event.done)) microphoneFailed = ''; // it hears someone after all
        if (event.type === 'settings') { askSettings(event.row === 'ai' ? 'ai' : ''); stayBeside(); }
        notify();
        if (event.type !== 'tour') return;
        if (Number.isFinite(event.usual)) updateVoice({ usual: event.usual }).catch(() => {});
        // What the person said yes to aloud: one of the AIs they have, or the download.
        const picked = event.ai && typeof event.ai === 'object' ? normalizeAi(event.ai) : null;
        if (picked && picked.kind !== 'none' && aiId(picked) !== aiId(getConfig().voice.ai)) chooseAi(picked, undefined, { sign: true }).catch(() => {}); // said aloud: they asked for it
        if (event.done) {
          // Stopping it early is no fault. Only when it says that it heard nothing is there something to show.
          if (event.heard === false && tour && (tour.step === 'deaf' || tour.step === 'nomic')) {
            microphoneFailed = tour.step === 'nomic' ? 'missing' : tour.refused ? 'refused' : 'silent';
          } else {
            microphoneFailed = '';
            leaveSettings();
          }
          // The person chose "Set up voice", so it stays on, also after silence or a stop. Not when the microphone is off or no walkthrough came.
          const begun = event.heard === true || (Boolean(tour) && tour.step !== 'deaf' && tour.step !== 'nomic' && event.missing !== true);
          tour = null;
          if (begun) updateVoice({ on: true, setUp: true }).then(() => syncSidecarConfig(getConfig())).catch(() => {});
          return;
        }
        tour = { step: String(event.step || '').slice(0, 40), refused: false };
        if (event.step === 'deaf') { // the cause is known only while the microphone is still wanted
          const now = tour;
          voiceLink.request('GET', '/v1/voice').then(({ json }) => { now.refused = Boolean(json) && json.microphone === 'refused'; if (microphoneFailed && now.refused) microphoneFailed = 'refused'; }).catch(() => {});
        }
        // It says "here", so the window with the notice is open while it speaks.
        if (event.step === 'deaf' || event.step === 'nomic') { try { onShowSettings(); } catch { /* the notice waits in the window */ } }
        if (event.step === 'where') askSettings('');
        if (event.step === 'nocall') { askSettings('name'); stayBeside(); }
        notify();
      }

      function askSettings(row) {
        settingsRow = row;
        settingsAskedAt = Date.now();
        settingsLeftAt = 0;
        try { onShowSettings(); } catch { /* OpenSky goes on without the window */ }
      }
      function stayBeside() {
        clearTimeout(besideTimer);
        besideTimer = setTimeout(settingsClosed, besideMs);
        if (besideTimer.unref) besideTimer.unref();
      }
      function leaveSettings() {
        clearTimeout(besideTimer);
        besideTimer = null;
        if (settingsAskedAt) settingsLeftAt = Date.now();
        settingsAskedAt = 0;
        settingsRow = '';
      }
      // The person closed the settings, or left them alone: OpenSky, which stood beside them, leaves too.
      function settingsClosed() {
        if (wakeRecording || wakeInFlight) {
          wakeEpoch += 1;
          wakeRecording = false;
          voiceLink.request('POST', '/v1/voice/wake/cancel', {}, 3000).catch(() => {});
        }
        if (micTesting) {
          micTestEpoch += 1;
          micTesting = false;
          voiceLink.request('POST', '/v1/voice/mic-test', { active: false }, 3000).catch(() => {});
        } else {
          micTestEpoch += 1;
        }
        if (!besideTimer) return;
        leaveSettings();
        voiceLink.request('POST', '/v1/voice/tour', { stop: true, calmly: true }); // with a last sentence: how to call it
      }

      function summarizeWakeProfile(voice, liveWake) {
        const disk = stateRoot
          ? readWakeProfile(stateRoot, voice.callSign)
          : { enrolled: false, sampleCount: 0, requiredSamples: REQUIRED_SAMPLES, callSign: '', trainedAt: '', matchesCallSign: false, profile: null };
        const liveMatches = Boolean(liveWake && normalizeCallSign(liveWake.callSign) === normalizeCallSign(voice.callSign));
        const liveCount = liveMatches && Number.isFinite(Number(liveWake.sampleCount)) ? Math.max(0, Math.floor(Number(liveWake.sampleCount))) : 0;
        const enrolled = disk.enrolled || Boolean(liveMatches && liveWake.enrolled === true && liveCount >= REQUIRED_SAMPLES);
        return {
          enrolled,
          sampleCount: disk.enrolled ? disk.sampleCount : (liveMatches ? liveCount : (disk.matchesCallSign ? disk.sampleCount : 0)),
          requiredSamples: REQUIRED_SAMPLES,
          callSign: disk.enrolled ? disk.callSign : (liveMatches && typeof liveWake.callSign === 'string' && liveWake.callSign.trim() ? liveWake.callSign.trim() : voice.callSign),
          trainedAt: disk.trainedAt || '',
          matchesCallSign: disk.enrolled ? true : (liveMatches ? true : disk.matchesCallSign),
          recording: wakeRecording || Boolean(liveWake && liveWake.recording === true),
          micTesting,
        };
      }

      async function wakeStatus() {
        const { voice } = getConfig();
        const res = await voiceLink.request('GET', '/v1/voice/wake', undefined, 1500);
        const live = res.reached && res.status === 200 && res.json && typeof res.json === 'object' ? res.json : null;
        return {
          ok: true,
          ...summarizeWakeProfile(voice, live),
          ...(live && live.lastMatch !== undefined ? { lastMatch: live.lastMatch } : {}),
        };
      }

      async function wakeRecord({ callSign, timeoutMs, microphone, reset = false } = {}) {
        if (wakeInFlight) return { ok: false, reason: 'busy', message: 'Already listening for a sample.' };
        if (!voiceAllowed()) return { ok: false, reason: 'not_allowed', message: 'OpenSky comes with the NLC App or the OpenSky add-on from NLC Central.' };
        const config = getConfig();
        if (!config.enabled) return { ok: false, reason: 'disabled', message: 'Turn OpenSky on to train your wake word.' };
        wakeInFlight = true;
        wakeRecording = true;
        const epoch = ++wakeEpoch;
        try {
          try { await ensureReady(); } catch { return { ok: false, reason: 'offline', message: 'OpenSky is still starting. Try again in a moment.' }; }
          if (epoch !== wakeEpoch) return { ok: false, reason: 'cancelled', message: 'Recording cancelled.' };
          voiceLink.listen();
          const effectiveCallSign = typeof callSign === 'string' && callSign.trim() ? callSign.trim().slice(0, 80) : config.voice.callSign;
          const effectiveMic = typeof microphone === 'string' && microphone.trim() ? microphone.trim().slice(0, 200) : config.voice.microphone;
          const clampedTimeoutMs = Math.min(30000, Math.max(2000, Math.round(Number(timeoutMs) || 10000)));
          if (effectiveMic && !voiceSent) {
            await voiceLink.request('POST', '/v1/voice', { microphone: effectiveMic, callSign: effectiveCallSign }, 3000);
            if (epoch !== wakeEpoch) return { ok: false, reason: 'cancelled', message: 'Recording cancelled.' };
          }
          if (reset === true) {
            await voiceLink.request('POST', '/v1/voice/wake/reset', { callSign: effectiveCallSign }, 3000);
            if (epoch !== wakeEpoch) return { ok: false, reason: 'cancelled', message: 'Recording cancelled.' };
          }
          const res = await voiceLink.request(
            'POST',
            '/v1/voice/wake/record',
            { callSign: effectiveCallSign, timeoutMs: clampedTimeoutMs, microphone: effectiveMic, fresh: Boolean(reset) },
            clampedTimeoutMs + 5000,
          );
          if (epoch !== wakeEpoch) return { ok: false, reason: 'cancelled', message: 'Recording cancelled.' };
          if (!res.reached) return { ok: false, reason: 'offline', message: 'OpenSky could not be reached. Try again in a moment.' };
          if (res.status === 404 || res.status === 501) return { ok: false, reason: 'unsupported', message: 'Update OpenSky to train your wake word.' };
          if (res.status < 200 || res.status >= 300 || !res.json || res.json.ok === false) {
            return {
              ok: false,
              reason: String((res.json && (res.json.code || res.json.reason)) || (res.status >= 500 ? 'sidecar_error' : 'failed')).toLowerCase(),
              message: String((res.json && (res.json.message || res.json.say || res.json.error || res.json.reason)) || 'Could not hear your wake word. Try again.').slice(0, 200),
            };
          }
          if (res.json.accepted === false) {
            return {
              ok: false,
              reason: String(res.json.code || res.json.reason || 'retry').toLowerCase(),
              message: String(res.json.message || res.json.say || res.json.reason || 'Try speaking clearly again.').slice(0, 200),
            };
          }
          const sampleCount = Number.isFinite(Number(res.json.sampleCount)) ? Math.max(0, Math.floor(Number(res.json.sampleCount))) : 0;
          const requiredSamples = Number.isFinite(Number(res.json.requiredSamples)) ? Math.max(1, Math.floor(Number(res.json.requiredSamples))) : REQUIRED_SAMPLES;
          const completed = Boolean(res.json.completed || res.json.enrolled || sampleCount >= requiredSamples);
          const savedCallSign = typeof res.json.callSign === 'string' && res.json.callSign.trim() ? res.json.callSign.trim() : effectiveCallSign;
          if (completed && stateRoot) {
            let profile = res.json.profile && typeof res.json.profile === 'object' && !Array.isArray(res.json.profile) ? res.json.profile : null;
            const hasTemplates = Boolean(profile && Array.isArray(profile.templates) && profile.templates.length > 0);
            if (!hasTemplates) {
              const exp = await voiceLink.request('GET', `/v1/voice/wake/export?callSign=${encodeURIComponent(savedCallSign)}`, undefined, 5000);
              if (epoch !== wakeEpoch) return { ok: false, reason: 'cancelled', message: 'Recording cancelled.' };
              if (exp.reached && exp.status >= 200 && exp.status < 300 && exp.json && typeof exp.json === 'object' && !Array.isArray(exp.json)) {
                if (exp.json.profile && typeof exp.json.profile === 'object' && !Array.isArray(exp.json.profile)) profile = exp.json.profile;
                else if (exp.json.ok !== false && Object.keys(exp.json).length > 0) profile = exp.json;
              }
            }
            if (epoch !== wakeEpoch || normalizeCallSign(savedCallSign) !== normalizeCallSign(getConfig().voice.callSign)) {
              return { ok: false, reason: 'cancelled', message: 'Recording cancelled.' };
            }
            if (!profile) {
              return { ok: false, reason: 'invalid_profile', message: 'Could not save wake profile. Try recording again.' };
            }
            try {
              writeWakeProfile(stateRoot, {
                callSign: savedCallSign,
                sampleCount: Math.max(requiredSamples, sampleCount),
                trainedAt: new Date().toISOString(),
                profile,
              });
            } catch {
              return { ok: false, reason: 'invalid_profile', message: 'Could not save wake profile. Try recording again.' };
            }
            voiceSent = null;
            try { if (typeof onVoiceChange === 'function') onVoiceChange(); } catch { /* ignore */ }
          }
          return {
            ok: true,
            callSign: savedCallSign,
            sampleIndex: Number.isFinite(Number(res.json.sampleIndex)) ? Number(res.json.sampleIndex) : sampleCount,
            sampleCount,
            requiredSamples,
            completed,
            ...(Number.isFinite(Number(res.json.durationMs)) ? { durationMs: Number(res.json.durationMs) } : {}),
          };
        } finally {
          wakeInFlight = false;
          wakeRecording = false;
        }
      }

      async function wakeCancel() {
        wakeEpoch += 1;
        wakeRecording = false;
        await voiceLink.request('POST', '/v1/voice/wake/cancel', {}, 3000);
        if (stateRoot) {
          const disk = readWakeProfile(stateRoot, getConfig().voice.callSign);
          if (disk.enrolled && disk.profile) {
            await voiceLink.request('POST', '/v1/voice/wake/import', { profile: disk.profile }, 3000);
          }
        }
        return { ok: true };
      }

      async function wakeReset({ callSign } = {}) {
        wakeEpoch += 1;
        wakeRecording = false;
        if (stateRoot) clearWakeProfile(stateRoot);
        voiceSent = null;
        const effectiveCallSign = typeof callSign === 'string' && callSign.trim() ? callSign.trim().slice(0, 80) : getConfig().voice.callSign;
        await voiceLink.request('POST', '/v1/voice/wake/reset', { callSign: effectiveCallSign }, 3000);
        try { if (typeof onVoiceChange === 'function') onVoiceChange(); } catch { /* ignore */ }
        return { ok: true, enrolled: false };
      }

      async function micTest({ active, microphone } = {}) {
        const epoch = ++micTestEpoch;
        if (active === true) {
          if (!voiceAllowed()) return { ok: false, active: false, reason: 'not_allowed', message: 'OpenSky comes with the NLC App or the OpenSky add-on from NLC Central.' };
          const config = getConfig();
          if (!config.enabled) return { ok: false, active: false, reason: 'disabled', message: 'Turn OpenSky on to test your microphone.' };
          try { await ensureReady(); } catch { return { ok: false, active: false, reason: 'offline', message: 'OpenSky is still starting. Try again in a moment.' }; }
          if (epoch !== micTestEpoch) return { ok: false, active: false, reason: 'cancelled', message: 'Microphone test cancelled.' };
          voiceLink.listen();
          const effectiveMic = typeof microphone === 'string' && microphone.trim() ? microphone.trim().slice(0, 200) : config.voice.microphone;
          const res = await voiceLink.request('POST', '/v1/voice/mic-test', { active: true, microphone: effectiveMic }, 5000);
          if (epoch !== micTestEpoch) {
            micTesting = false;
            if (res.reached && res.status >= 200 && res.status < 300) {
              await voiceLink.request('POST', '/v1/voice/mic-test', { active: false }, 3000);
            }
            return { ok: false, active: false, reason: 'cancelled', message: 'Microphone test cancelled.' };
          }
          if (!res.reached) return { ok: false, active: false, reason: 'offline', message: 'OpenSky could not be reached. Try again in a moment.' };
          if (res.status === 404 || res.status === 501) return { ok: false, active: false, reason: 'unsupported', message: 'Update OpenSky to test your microphone.' };
          if (res.status < 200 || res.status >= 300 || !res.json || res.json.ok === false) {
            return {
              ok: false,
              active: false,
              reason: String((res.json && res.json.reason) || (res.status >= 500 ? 'sidecar_error' : 'failed')),
              message: String((res.json && (res.json.message || res.json.error)) || 'Could not start microphone test.').slice(0, 200),
            };
          }
          micTesting = true;
          return { ok: true, active: true };
        }
        micTesting = false;
        await voiceLink.request('POST', '/v1/voice/mic-test', { active: false }, 3000);
        return { ok: true, active: false };
      }

      // OpenAI's program is fetched only after the person was told its size and agreed. Until then it asks.
      async function signIn(fetch) {
        signin = null;
        const res = await voiceLink.request('POST', '/v1/voice/ai/signin', fetch ? { fetch: true } : {}, 10000);
        if (res.status === 409 && res.json && [res.json.code, res.json.error].includes('FETCH_FIRST')) signin = { step: 'ask' };
        return res;
      }
      async function stopSignIn() {
        signin = null;
        await voiceLink.request('POST', '/v1/voice/ai/signin', { stop: true });
        signin = { step: 'failed' };
        return { ok: true };
      }

      function setSignInOpen(open) {
        if (getConfig().signInOpen !== open) writeSkydiveConfig(stateRoot, { signInOpen: open });
      }

      // Choosing only chooses. The browser opens when the person presses the sign-in button, or asked for the plan aloud.
      async function chooseAi(ai, key, { fetch = false, sign = false } = {}) {
        if (ai.kind === 'jev') {
          return { ok: false, message: 'Jev is not included in this version. Choose your NLC agent, NLC subscription, or an OpenRouter API key.' };
        }
        const plan = aiId(ai) === 'subscription:chatgpt'; // legacy ChatGPT sign-in path if ever selected
        if (signin && !plan && !['ask', 'offer'].includes(signin.step)) voiceLink.request('POST', '/v1/voice/ai/signin', { stop: true });
        signin = null;
        if (aiId(ai) === 'subscription:gemini' && !(await hasProgram(['gemini.exe', 'gemini.cmd', 'gemini']))) {
          return { ok: false, message: 'The Gemini CLI is not on this computer. Install it and sign in, or choose another.' };
        }
        const typed = key && ai.kind === 'key';
        if (typed) {
          if (!aiKeyStore || !(await aiKeyStore.save(key, aiId(ai), ai.url))) return { ok: false, message: 'That does not look like a key. Copy it again.' };
        } else if (aiKeyStore) {
          if (ai.kind === 'none') {
            aiKeyStore.clear();
            sidecarOpenRouterKeyKnown = false;
          } else if (ai.kind === 'key') {
            const kept = await aiKeyStore.load(aiId(ai), ai.url);
            if (!kept) aiKeyStore.clear();
          }
          // Switching to subscription/agent preserves any saved key for switching back;
          // sendVoice only loads aiKeyStore when voice.ai.kind === 'key'.
        }
        const before = getConfig().voice.ai;
        if (ai.kind === 'key' && ai.provider === 'openrouter') {
          ai = { kind: 'key', provider: 'openrouter', model: OPENSKY_DEFAULT_OPENROUTER_MODEL };
        } else if (aiId(before) === aiId(ai) && !ai.model && before.model) {
          ai = { ...ai, model: before.model };
        }
        voiceSent = null;
        const out = await updateVoice({ ai });
        const step = plan ? 'signin' : aiId(ai) === 'local' ? 'download' : '';
        if (!out.ok || !step) return out;
        if (step === 'signin') {
          const { json } = await voiceLink.request('GET', '/v1/voice');
          const signed = Boolean(json && json.ai && json.ai.signedIn);
          setSignInOpen(!signed);
          if (signed) return out;
          if (!sign) { signin = { step: 'offer' }; return out; }
        }
        const res = step === 'signin' ? await signIn(fetch) : await voiceLink.request('POST', '/v1/voice/ai/download', {}, 10000);
        if (res.status !== 501) return out;
        notOffered.add(aiId(ai));
        await updateVoice({ ai: aiId(before) === aiId(ai) || before.kind === 'jev' ? { kind: 'none' } : before });
        return { ok: false, message: 'This OpenSky does not have that choice yet.' };
      }

      // A change from the window. A new voice says one sentence, so the person hears what they chose.
      // What the chosen service lists, for one where the person has to pick. Asked once in ten minutes.
      let listed = null;
      // A program on this computer is asked directly: Ollama and LM Studio each say which models they hold.
      async function localModels(ai) {
        const base = (ai.url || LOCAL_ADDRESS[ai.provider]).replace(/\/v1$/, '');
        const ollama = ai.provider === 'ollama';
        try {
          const res = await modelFetch(`${base}${ollama ? '/api/tags' : '/v1/models'}`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
          const json = await res.json();
          const names = (ollama ? json.models : json.data).map((m) => (ollama ? m.name : m.id));
          return names.filter((m) => typeof m === 'string' && m.length <= 200).slice(0, 600);
        } catch { return []; }
      }

      // The programs on this computer that could answer right now, so the setup wizard never preselects one that cannot.
      // A plan's sign-in cannot be seen without choosing the plan, so no plan is listed.
      let found = { at: 0, list: [] };
      async function usableAis() {
        if (Date.now() - found.at < 20000) return found.list;
        const each = await Promise.all(Object.keys(LOCAL_ADDRESS).map(async (provider) => {
          const [model] = await localModels({ kind: 'local', provider });
          return model ? { id: `local:${provider}`, model } : null;
        }));
        found = { at: Date.now(), list: each.filter((one) => one && !notOffered.has(one.id)) };
        return found.list;
      }

      async function aiModels() {
        // Zero model picker in v1: NLC automatically selects the fast model for OpenRouter.
        return null;
      }

      async function changeVoice(patch, { aiKey, signIn: step } = {}) {
        if (!voiceAllowed()) return { ok: false, message: 'OpenSky comes with the NLC App or the OpenSky add-on from NLC Central.' };
        const badName = typeof patch.callSign === 'string' ? callSignProblem(patch.callSign) : '';
        if (badName) return { ok: false, message: badName };
        settingsRow = '';
        if (besideTimer) stayBeside();
        if (step === 'stop') return stopSignIn();
        if (patch.model) {
          // Another model of the same service: the key stays.
          const { ai } = getConfig().voice;
          listed = null;
          return updateVoice({ ai: { ...ai, model: patch.model } });
        }
        if (patch.url) {
          // Another address: its models are its own, and a key typed for the old one does not go to it.
          const { ai } = getConfig().voice;
          const url = takesAddress(ai) ? address(patch.url, ai.kind) : '';
          if (!url) return { ok: false, message: ai.kind === 'local' ? 'Use an address on this computer, like http://127.0.0.1:11434.' : 'Use an https address, or http on your own network.' };
          listed = null;
          const { model, url: old, ...rest } = ai;
          return updateVoice({ ai: { ...rest, url } });
        }
        if (patch.ai) {
          if (patch.ai.kind === 'jev') {
            return { ok: false, message: 'Jev is not included in this version. Choose your NLC agent, NLC subscription, or an OpenRouter API key.' };
          }
          // Choosing a service here is enough where OpenSky holds its key. Where it holds none, the window then asks for one.
          const ai = normalizeAi(patch.ai);
          const own = ai.kind === 'agent' && agentLink?.agents().find((a) => a.id === ai.agent);
          if (own) ai.name = own.name;
          return chooseAi(ai, aiKey, { fetch: step === 'fetch', sign: step === 'fetch' || step === 'again' });
        }
        const out = await updateVoice(patch);
        if (out.ok && patch.voice) voiceLink.request('POST', '/v1/voice/say', { text: 'This is how I sound.' }, 10000);
        return out;
      }

      // True while a person is with OpenSky. Then it is never updated or restarted under them.
      async function visiting() {
        if (tour || wakeRecording || micTesting) return true;
        const { json } = await voiceLink.request('GET', '/v1/voice');
        return Boolean(json && typeof json.state === 'string' && json.state !== 'away');
      }

      // Someone who calls OpenSky expects it to be there: after a crash it comes back, with growing pauses if it keeps failing.
      function comeBack(startedAt) {
        const config = getConfig();
        if (!config.enabled || !voiceFor(config).on || restartTimer) return;
        if (Date.now() - startedAt > 60000) restarts = 0;
        const wait = restartDelaysMs[Math.min(restarts, restartDelaysMs.length - 1)];
        restarts += 1;
        restartTimer = setTimeout(() => { restartTimer = null; startSidecar().catch(() => {}); }, wait);
        if (restartTimer.unref) restartTimer.unref();
      }

      // "Set up voice" is in sight: OpenSky gets its hearing ready. That opens no microphone, starts no OpenSky and waits for nothing.
      function tourSoon() {
        const config = getConfig();
        if (speechNow() && !speechNow().present()) return;
        if (config.enabled && voiceAllowed() && !config.voice.setUp && !tour) voiceLink.request('POST', '/v1/voice/tour', { soon: true });
      }

      // The setup wizard keeps its place here, so closing it halfway loses nothing and finishing it once is enough.
      // Someone whose voice was set up before there was a wizard counts as done, until they ask to run it again.
      function wizardNow() {
        const { wizard, voice } = getConfig();
        return { done: wizard.done || (voice.setUp && !wizard.again), step: wizard.step };
      }

      function saveWizard(body) {
        const { wizard } = getConfig();
        const done = typeof body?.done === 'boolean' ? body.done : null;
        writeSkydiveConfig(stateRoot, { wizard: { done: done ?? wizard.done, again: done === null ? wizard.again : !done, step: typeof body?.step === 'string' ? body.step : wizard.step } });
        return { ok: true, wizard: wizardNow() };
      }

      function aiList() {
        // v1 3-choice Mode 2 lineup: NLC agent(s) + NLC subscription + OpenRouter API key + None (zero Jev).
        const list = AI_CHOICES.map((c) => ({ id: aiId(c), label: c.label }));
        const agents = agentLink ? agentLink.agents().map((a) => ({ id: aiId({ kind: 'agent', agent: a.id }), label: `My NLC agent, ${a.name}` })) : [];
        for (const a of agents) {
          if (!list.some((one) => one.id === a.id)) list.splice(-1, 0, a);
        }
        return list.filter((one) => !notOffered.has(one.id));
      }

      // One sentence in the chosen voice, so the person hears it before they keep it. No microphone opens for this.
      async function sampleVoice() {
        if (!getConfig().enabled || !voiceAllowed()) return { ok: false, message: 'Turn OpenSky on to hear it.' };
        const speech = speechNow();
        if (speech && !speech.present()) return { ok: false, message: 'The voice is still downloading. You can hear it in a moment.' };
        try { await ensureReady(); } catch { return { ok: false, message: 'OpenSky is still starting. Try again in a moment.' }; }
        const res = await voiceLink.request('POST', '/v1/voice/say', { text: 'Hello. This is how I sound.' }, 20000);
        return res.reached && res.status === 200 ? { ok: true } : { ok: false, message: 'It could not speak just now. Try again in a moment.' };
      }

      async function startTour(from = 'hello') {
        if (!getConfig().enabled || !voiceAllowed()) return { ok: false };
        const speech = speechNow();
        if (speech) {
          fetchSpeech(); // without the files there is nothing to start yet; the window shows how far they are
          if (!speech.present()) return { ok: true, fetching: true };
          speechArrived = false;
        }
        try { await ensureReady(); } catch { return { ok: false }; }
        voiceLink.listen();
        const res = await voiceLink.request('POST', '/v1/voice/tour', { from: ['tour', 'wizard'].includes(from) ? from : 'hello' }, 10000);
        const ok = res.reached && res.status === 200 && Boolean(res.json) && res.json.ok !== false;
        if (ok) { microphoneFailed = ''; voiceProblem = ''; tour = tour || { step: '' }; }
        return { ok };
      }

      // What the window shows. `offered` is false for an OpenSky from before voice (the window then leaves voice out),
      // and null while the app is not running, when nobody can know.
      async function voiceSnapshot() {
        const { voice } = getConfig();
        const [now, voices, mics, wakeRes] = await Promise.all([
          voiceLink.request('GET', '/v1/voice'),
          voiceLink.request('GET', '/v1/voice/voices'),
          voiceLink.request('GET', '/v1/voice/microphones', undefined, 5000),
          voiceLink.request('GET', '/v1/voice/wake', undefined, 1500),
        ]);
        const live = now.status === 200 && now.json ? now.json : null;
        const liveWake = wakeRes.reached && wakeRes.status === 200 && wakeRes.json && typeof wakeRes.json === 'object' ? wakeRes.json : null;
        const list = voices.status === 200 && voices.json && Array.isArray(voices.json.voices) ? voices.json.voices : [];
        const micList = mics.reached && mics.status === 200 && mics.json && Array.isArray(mics.json.microphones) ? mics.json.microphones : [];
        const ai = live && live.ai && typeof live.ai === 'object' ? live.ai : {};
        const pick = live ? await aiModels(voice.ai) : null;
        const microphone = live && typeof live.microphone === 'string' ? live.microphone : '';
        const arriving = ai.download && Number.isFinite(ai.download.progress) && !ai.download.done ? { progress: ai.download.progress } : null;
        const hasSavedOpenRouterKey = Boolean(aiKeyStore && await aiKeyStore.load('key:openrouter'));
        const hasEnvOpenRouterKey = Boolean(String((env && env.OPENROUTER_API_KEY) || '').trim());
        if (voice.ai.kind === 'key' && voice.ai.provider === 'openrouter' && live) {
          if (ai.needsKey === true) sidecarOpenRouterKeyKnown = false;
          else if (ai.needsKey === false && !hasSavedOpenRouterKey) sidecarOpenRouterKeyKnown = true;
        }
        const hasSidecarChoiceKey = Boolean(live && Array.isArray(live.choices) && live.choices.some((c) => c && c.kind === 'key' && c.provider === 'openrouter' && c.hasKey === true));
        const needsKey = voice.ai.kind === 'key' && (ai.needsKey === true
          || (voice.ai.provider === 'custom' && Boolean(voice.ai.url) && Boolean(aiKeyStore) && !(await aiKeyStore.load(aiId(voice.ai), voice.ai.url))));
        const hasOpenRouterKey = !(voice.ai.kind === 'key' && voice.ai.provider === 'openrouter' && needsKey)
          && (hasSavedOpenRouterKey || hasEnvOpenRouterKey || hasSidecarChoiceKey || sidecarOpenRouterKeyKnown);
        return {
          offered: now.reached ? now.status !== 404 && now.status !== 501 : null,
          settings: voice,
          voices: list.filter((v) => v && typeof v.id === 'string' && typeof v.name === 'string').slice(0, 40)
            .map((v) => ({ id: v.id.slice(0, 120), name: v.name.slice(0, 80), ...(v.default === true ? { default: true } : {}) })),
          microphones: micList
            .filter((m) => m && typeof m.id === 'string' && typeof m.name === 'string' && m.id.trim() && m.name.trim())
            .slice(0, 40)
            .map((m) => ({ id: m.id.trim().slice(0, 200), name: m.name.trim().slice(0, 120) })),
          hears: (voice.on || Boolean(tour)) && microphone === 'ready' && live.speech === 'ready',
          deaf: ((voice.on || tour) && { refused: 'refused', missing: 'missing' }[microphone]) || microphoneFailed, // while it only starts, nothing is wrong
          signedIn: typeof ai.signedIn === 'boolean' ? ai.signedIn : null,
          download: download || arriving,
          signin: aiId(voice.ai) === 'subscription:chatgpt' ? signin || (getConfig().signInOpen && ai.signedIn !== true ? { step: 'offer' } : null) : null,
          models: pick ? pick.models : [],
          model: voice.ai.model || (pick && pick.current) || '',
          needsKey,
          hasOpenRouterKey,
          known: Boolean(live && Array.isArray(live.choices)),
          // The AIs this OpenSky can work with, in its own words. Empty while it is not running.
          // The person's own agents after the others, each by its own name: a choice among equals.
          choices: [
            ...(live && Array.isArray(live.choices) ? live.choices : []).slice(0, 30)
              .filter((c) => c && typeof c.label === 'string' && c.kind !== 'agent' && normalizeAi(c).kind === c.kind)
              .map((c) => ({ ...normalizeAi(c), label: c.label.slice(0, 60) })),
            ...(agentLink ? agentLink.agents() : []).map((a) => ({ kind: 'agent', agent: a.id, name: a.name, label: `My NLC agent, ${a.name}` })),
          ],
          touring: Boolean(tour),
          wizard: wizardNow(),
          // Every AI a person may choose, the same list the settings carry, for the setup wizard.
          ais: aiList(live),
          usable: [],
          settingsAskedAt: Date.now() - settingsAskedAt < 20000 ? settingsAskedAt : 0,
          settingsLeftAt: Date.now() - settingsLeftAt < 20000 ? settingsLeftAt : 0,
          settingsRow,
          notOffered: [...notOffered],
          problem: voiceProblem || (live && typeof live.problem === 'string' ? live.problem.slice(0, 200) : ''),
          speech: speechNow() ? { have: speechNow().present(), arrived: speechArrived, size: speechNow().size, ...speechNow().status() } : null,
          wakeProfile: summarizeWakeProfile(voice, liveWake),
        };
      }

      function forgetVoice() {
        voiceLink.close();
        leaveSettings();
        voiceSent = null;
        tour = null;
        download = null;
        signin = null;
        voiceProblem = '';
        sidecarOpenRouterKeyKnown = false;
        wakeEpoch += 1;
        wakeRecording = false;
        wakeInFlight = false;
        micTestEpoch += 1;
        micTesting = false;
      }

      function isRunning() {
        return Boolean(child && child.exitCode === null && !child.killed);
      }

      function getSidecarPid() {
        return isRunning() && child && Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
      }

      function initReadyPromise() {
        readyPromise = new Promise((resolve, reject) => {
          resolveReady = resolve;
          rejectReady = reject;
        });
        // Prevent unhandled rejection if sidecar exits before any caller awaits readiness.
        readyPromise.catch(() => {});
      }

      function failReady(err) {
        const rej = rejectReady;
        readyPromise = null;
        resolveReady = null;
        rejectReady = null;
        if (rej) rej(err);
      }

      async function stopSidecar() {
        clearTimeout(restartTimer);
        restartTimer = null;
        const proc = child;
        forgetVoice();
        child = null;
        controlPort = 0;
        controlToken = '';
        failReady(new NodeError('OFFLINE', 'OpenSky sidecar was stopped.'));
        if (!proc || proc.exitCode !== null || proc.killed) return;
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
            resolve();
          }, 3000);
          if (timer.unref) timer.unref();
          proc.once('exit', () => { clearTimeout(timer); resolve(); });
          try { proc.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
        });
      }

      async function startSidecar() {
        const config = getConfig();
        if (!config.enabled) return { started: false, reason: 'disabled' };
        if (isRunning()) return { started: true, alreadyRunning: true };
        const binary = resolveBinary({ stateRoot, platform });
        if (!binary) return { started: false, reason: 'not-installed' };
        controlPort = 0;
        controlToken = crypto.randomBytes(24).toString('hex');
        initReadyPromise();
        const ep = typeof nodeEndpoint === 'function' ? nodeEndpoint() : null;
        const env = {
          ...process.env,
          NLC_SKYDIVE_MANAGED: '1',
          NLC_SKYDIVE_NO_SELF_UPDATE: '1',
          NLC_SKYDIVE_MODE: config.mode,
          NLC_SKYDIVE_AUTO_ALLOW: autoAllowNow(config) ? '1' : '0',
          NLC_OPENSKY_VOICE: JSON.stringify(voiceFor(config)),
          NLC_SKYDIVE_TOKEN: controlToken,
          ...(ep && ep.url ? { NLC_OPENSKY_NODE_URL: ep.url } : {}),
          ...(ep && ep.token ? { NLC_OPENSKY_NODE_TOKEN: ep.token } : {}),
          ...(speechNow() ? { NLC_OPENSKY_SPEECH: speechNow().dir } : {}),
        };
        try {
          const spawned = spawnImpl(binary, ['--nlc-managed', '--no-self-update'], {
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          child = spawned;
          const startedAt = Date.now();
          lastError = '';
          if (spawned && spawned.stdout && typeof spawned.stdout.on === 'function') {
            let stdoutBuf = '';
            spawned.stdout.setEncoding('utf8');
            spawned.stdout.on('data', (chunk) => {
              stdoutBuf += chunk;
              let nl;
              while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
                const line = stdoutBuf.slice(0, nl).trim();
                stdoutBuf = stdoutBuf.slice(nl + 1);
                if (line.startsWith('NLC_SKYDIVE_READY ')) {
                  try {
                    const info = JSON.parse(line.slice('NLC_SKYDIVE_READY '.length));
                    if (spawned === child && Number.isInteger(info.port) && info.port > 0) {
                      controlPort = info.port;
                      asksFirst = info.asks === true;
                      const currentVoice = getConfig().voice;
                      if (currentVoice.setUp) {
                        voiceLink.listen();
                        syncVoice().catch(() => {});
                      } else if (stateRoot) {
                        const diskWake = readWakeProfile(stateRoot, currentVoice.callSign);
                        if (diskWake.enrolled && diskWake.profile) {
                          voiceLink.request('POST', '/v1/voice/wake/import', { profile: diskWake.profile }).catch(() => {});
                        }
                      }
                      if (resolveReady) {
                        const res = resolveReady;
                        resolveReady = null;
                        rejectReady = null;
                        res(controlPort);
                      }
                    }
                  } catch { /* ignore malformed line */ }
                }
              }
            });
          }
          if (spawned && spawned.stderr && typeof spawned.stderr.on === 'function') {
            let stderrBuf = '';
            const sidecarSecrets = [controlToken, ep && ep.token ? ep.token : ''].filter(Boolean);
            if (typeof spawned.stderr.setEncoding === 'function') spawned.stderr.setEncoding('utf8');
            spawned.stderr.on('data', (chunk) => {
              try {
                stderrBuf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
                if (stderrBuf.length > 64 * 1024) {
                  appendSidecarLogLine(stateRoot, stderrBuf, sidecarSecrets);
                  stderrBuf = '';
                  return;
                }
                let nl;
                while ((nl = stderrBuf.indexOf('\n')) !== -1) {
                  const line = stderrBuf.slice(0, nl).replace(/\r$/, '');
                  stderrBuf = stderrBuf.slice(nl + 1);
                  if (line) appendSidecarLogLine(stateRoot, line, sidecarSecrets);
                }
              } catch { /* draining stderr must never throw */ }
            });
            spawned.stderr.on('end', () => {
              try {
                const rest = stderrBuf.replace(/\r$/, '');
                stderrBuf = '';
                if (rest) appendSidecarLogLine(stateRoot, rest, sidecarSecrets);
              } catch { /* ignore */ }
            });
            spawned.stderr.on('error', () => {});
          }
          if (spawned && typeof spawned.on === 'function') {
            spawned.on('exit', () => {
              if (spawned !== child) return;
              forgetVoice();
              child = null;
              controlPort = 0;
              controlToken = '';
              failReady(new NodeError('OFFLINE', 'OpenSky sidecar exited before becoming ready. Try again in a moment.'));
              comeBack(startedAt);
            });
            spawned.on('error', (err) => {
              if (spawned !== child) return;
              lastError = err && err.message ? err.message : 'spawn_failed';
              child = null;
              controlPort = 0;
              controlToken = '';
              failReady(new NodeError('OFFLINE', 'OpenSky sidecar failed to start. Try again in a moment.'));
            });
          }
          return { started: true, pid: spawned ? spawned.pid : null };
        } catch (err) {
          lastError = err && err.message ? err.message : 'spawn_failed';
          child = null;
          controlPort = 0;
          controlToken = '';
          failReady(new NodeError('OFFLINE', 'OpenSky sidecar failed to start. Try again in a moment.'));
          return { started: false, reason: lastError };
        }
      }

      async function ensureReady(timeoutMs = readyTimeoutMs) {
        if (isRunning() && controlPort > 0) return controlPort;
        if (!isRunning()) {
          const started = await startSidecar();
          if (!started || !started.started) {
            if (started && started.reason === 'disabled') throw new NodeError('NOT_GRANTED', DISABLED_MESSAGE);
            if (started && started.reason === 'not-installed') throw new NodeError('OFFLINE', NOT_INSTALLED_MESSAGE);
            throw new NodeError('OFFLINE', 'OpenSky sidecar could not start. Try again in a moment.');
          }
        }
        if (isRunning() && controlPort > 0) return controlPort;
        const pending = readyPromise;
        if (!pending) {
          throw new NodeError('OFFLINE', 'OpenSky sidecar did not become ready in time. Try again in a moment.');
        }
        const waitMs = Math.max(1, Number(timeoutMs) || readyTimeoutMs);
        let timer = null;
        try {
          await Promise.race([
            pending,
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                reject(new NodeError('OFFLINE', 'OpenSky sidecar did not become ready in time. Try again in a moment.'));
              }, waitMs);
              if (timer.unref) timer.unref();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        if (!isRunning() || !controlPort) {
          throw new NodeError('OFFLINE', 'OpenSky sidecar did not become ready in time. Try again in a moment.');
        }
        return controlPort;
      }

      async function forward(endpoint, payload) {
        const config = getConfig();
        if (!config.enabled) throw new NodeError('NOT_GRANTED', DISABLED_MESSAGE);
        if (typeof requestImpl === 'function') {
          return requestImpl(endpoint, payload, { config, controlPort, controlToken });
        }
        const binary = resolveBinary({ stateRoot, platform });
        if (!binary) throw new NodeError('OFFLINE', NOT_INSTALLED_MESSAGE);
        if (!isRunning() || !controlPort) await ensureReady();
        let res;
        try {
          res = await fetch(`http://127.0.0.1:${controlPort}${endpoint}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${controlToken}` },
            body: JSON.stringify(payload),
          });
        } catch (err) {
          throw makeNodeError(
            'OFFLINE',
            'OpenSky sidecar could not be reached. Try again in a moment.',
            { cause: err && err.message ? String(err.message) : 'fetch_failed' },
          );
        }
        if (!res.ok) {
          const rawText = await res.text().catch(() => '');
          let parsed = null;
          try { parsed = rawText ? JSON.parse(rawText) : null; } catch { /* ignore non-JSON body */ }
          const bodyObj = parsed && typeof parsed === 'object' ? parsed : null;
          const sidecarCode = bodyObj && typeof bodyObj.code === 'string' ? bodyObj.code.trim().toUpperCase() : '';
          // An answer that belongs to a person's yes or no: the reason goes to the agent exactly as OpenSky gave it.
          const answered = ['DECLINED', 'PERSON_FIRST', 'TARGET_CHANGED'].includes(sidecarCode);
          const said = bodyObj && ((answered && (bodyObj.reason || bodyObj.say)) || bodyObj.error || bodyObj.message);
          const message = said
            ? String(said)
            : `OpenSky returned status ${res.status}.`;

          if (res.status === 409) {
            const isGuardAbort = sidecarCode === 'FOCUS_CHANGED' || answered;
            const isGroundTruthPause = !isGuardAbort && (
              sidecarCode === 'PAUSED'
              || (bodyObj && (bodyObj.paused === true || bodyObj.requiresConfirm === true))
            );
            const details = {
              status: 409,
              sidecarCode: sidecarCode || (isGroundTruthPause ? 'PAUSED' : 'CONFLICT'),
              ...(isGroundTruthPause ? { sidecarPaused: true } : {}),
              ...(bodyObj && bodyObj.reason ? { reason: String(bodyObj.reason) } : {}),
              ...(bodyObj && Number.isInteger(bodyObj.stepsExecuted) ? { stepsExecuted: bodyObj.stepsExecuted } : {}),
              ...(bodyObj && bodyObj.riskCategory ? { riskCategory: String(bodyObj.riskCategory) } : {}),
              ...(bodyObj && bodyObj.question ? { question: String(bodyObj.question) } : {}),
              ...(bodyObj && bodyObj.targetLabel ? { targetLabel: String(bodyObj.targetLabel) } : {}),
              ...(bodyObj && bodyObj.label ? { label: String(bodyObj.label) } : {}),
              ...(bodyObj && bodyObj.frontApp ? { frontApp: String(bodyObj.frontApp) } : {}),
              ...(bodyObj && bodyObj.frontWindow ? { frontWindow: String(bodyObj.frontWindow) } : {}),
              ...(bodyObj && bodyObj.actualApp ? { actualApp: String(bodyObj.actualApp) } : {}),
              ...(bodyObj && bodyObj.actualWindow ? { actualWindow: String(bodyObj.actualWindow) } : {}),
              ...(bodyObj && bodyObj.expectedApp ? { expectedApp: String(bodyObj.expectedApp) } : {}),
              ...(bodyObj && bodyObj.expectedWindow ? { expectedWindow: String(bodyObj.expectedWindow) } : {}),
              ...(bodyObj && bodyObj.expectedLabel ? { expectedLabel: String(bodyObj.expectedLabel) } : {}),
              ...(bodyObj && bodyObj.actualLabel ? { actualLabel: String(bodyObj.actualLabel) } : {}),
            };
            throw makeNodeError('PAUSED', message, details);
          }

          if (res.status === 401 || res.status === 403) {
            throw makeNodeError('NOT_GRANTED', message, { status: res.status, ...(sidecarCode ? { sidecarCode } : {}) });
          }
          if (res.status === 404) {
            throw makeNodeError('NOT_FOUND', message, { status: res.status, ...(sidecarCode ? { sidecarCode } : {}) });
          }
          if (res.status >= 400 && res.status < 500) {
            throw makeNodeError('BAD_ARGUMENT', message, { status: res.status, ...(sidecarCode ? { sidecarCode } : {}) });
          }
          if (res.status === 502 || res.status === 503 || res.status === 504) {
            throw makeNodeError('OFFLINE', message, { status: res.status, ...(sidecarCode ? { sidecarCode } : {}) });
          }
          // HTTP 500 (sidecar is online and returned a runtime/guard error body):
          // NEVER mislabel as OFFLINE; map to an accurate CONTRACT 1.1 error code.
          let mappedCode = 'BUSY';
          if (sidecarCode && CODES.includes(sidecarCode) && sidecarCode !== 'OFFLINE') {
            mappedCode = sidecarCode;
          } else if (sidecarCode === 'INVALID_ACTION' || sidecarCode === 'UNSUPPORTED_TARGET') {
            mappedCode = 'BAD_ARGUMENT';
          }
          throw makeNodeError(mappedCode, message, {
            status: res.status,
            sidecarCode: sidecarCode || 'INTERNAL_ERROR',
          });
        }
        return res.json();
      }

      async function statusSnapshot() {
        const config = getConfig();
        const marker = stateRoot ? readMarker(stateRoot) : null;
        const binary = stateRoot ? resolveBinary({ stateRoot, platform }) : '';
        const keyInfo = liveKeyStore ? await liveKeyStore.summary() : { hasKey: false, provider: '', keyHint: '' };
        const pid = getSidecarPid();
        let health = null;
        if (isRunning() && controlPort > 0 && controlToken) {
          const healthRes = await voiceLink.request('GET', '/v1/health', undefined, 1500);
          if (healthRes.reached && healthRes.status === 200 && healthRes.json && typeof healthRes.json === 'object') {
            health = healthRes.json;
          }
        }
        const sidecarLastError = (health && typeof health.lastError === 'string' && health.lastError)
          || (health && health.voice && typeof health.voice.lastError === 'string' && health.voice.lastError)
          || '';
        const healthVoice = health && health.voice && typeof health.voice === 'object' ? { ...health.voice } : null;
        const hasTopTranscript = Boolean(health && typeof health.lastTranscript === 'string');
        const hasTopWakeMatch = Boolean(health && health.lastWakeMatch !== undefined);
        const hasTopWakeSource = Boolean(health && health.lastWakeSource !== undefined);
        const hasTopAcousticScore = Boolean(health && health.lastAcousticScore !== undefined);
        const hasTopWakeEnrollment = Boolean(health && health.wakeEnrollment !== undefined);
        const voiceOut = (healthVoice || hasTopTranscript || hasTopWakeMatch || hasTopWakeSource || hasTopAcousticScore || hasTopWakeEnrollment)
          ? {
            ...(healthVoice || {}),
            ...(hasTopTranscript && (!healthVoice || healthVoice.lastTranscript === undefined) ? { lastTranscript: health.lastTranscript } : {}),
            ...(hasTopWakeMatch && (!healthVoice || healthVoice.lastWakeMatch === undefined) ? { lastWakeMatch: health.lastWakeMatch } : {}),
            ...(hasTopWakeSource && (!healthVoice || healthVoice.lastWakeSource === undefined) ? { lastWakeSource: health.lastWakeSource } : {}),
            ...(hasTopAcousticScore && (!healthVoice || healthVoice.lastAcousticScore === undefined) ? { lastAcousticScore: health.lastAcousticScore } : {}),
            ...(hasTopWakeEnrollment && (!healthVoice || healthVoice.wakeEnrollment === undefined) ? { wakeEnrollment: health.wakeEnrollment } : {}),
          }
          : null;
        const lastTranscript = hasTopTranscript
          ? health.lastTranscript
          : (healthVoice && typeof healthVoice.lastTranscript === 'string' ? healthVoice.lastTranscript : undefined);
        const lastWakeMatch = hasTopWakeMatch
          ? health.lastWakeMatch
          : (healthVoice && healthVoice.lastWakeMatch !== undefined ? healthVoice.lastWakeMatch : undefined);
        const lastWakeSource = hasTopWakeSource
          ? health.lastWakeSource
          : (healthVoice && healthVoice.lastWakeSource !== undefined ? healthVoice.lastWakeSource : undefined);
        const lastAcousticScore = hasTopAcousticScore
          ? health.lastAcousticScore
          : (healthVoice && healthVoice.lastAcousticScore !== undefined ? healthVoice.lastAcousticScore : undefined);
        const wakeEnrollment = hasTopWakeEnrollment
          ? health.wakeEnrollment
          : (healthVoice && healthVoice.wakeEnrollment !== undefined ? healthVoice.wakeEnrollment : undefined);
        return {
          ok: true,
          enabled: config.enabled,
          installed: Boolean(binary),
          running: isRunning(),
          ...(pid ? { pid } : {}),
          version: marker ? marker.version : '',
          upstreamCommit: marker ? marker.upstreamCommit : '',
          mode: config.mode,
          autoAllow: Boolean(config.autoAllow),
          autoUpdate: false,
          liveProvider: config.liveProvider,
          hasLiveKey: keyInfo.hasKey,
          liveKeyHint: keyInfo.keyHint,
          sessionCapMinutes: config.sessionCapMinutes,
          spendCapUsd: config.spendCapUsd,
          pendingConfirmations: pendingConfirmations.size,
          lastError: lastError || sidecarLastError || voiceProblem || '',
          ...(lastTranscript !== undefined ? { lastTranscript } : {}),
          ...(lastWakeMatch !== undefined ? { lastWakeMatch } : {}),
          ...(lastWakeSource !== undefined ? { lastWakeSource } : {}),
          ...(lastAcousticScore !== undefined ? { lastAcousticScore } : {}),
          ...(wakeEnrollment !== undefined ? { wakeEnrollment } : {}),
          ...(voiceOut ? { voice: voiceOut } : {}),
        };
      }

      async function setEnabled(enabled) {
        const next = writeSkydiveConfig(stateRoot, { enabled: Boolean(enabled) });
        microphoneFailed = '';
        if (!next.enabled) { stopSpeech(); await stopSidecar(); }
        else { await startSidecar(); fetchSpeechIfSetUp(); }
        return statusSnapshot();
      }

      async function syncSidecarConfig(config) {
        if (typeof requestImpl === 'function') {
          try {
            await requestImpl('/v1/config', { autoAllow: autoAllowNow(config) }, { config, controlPort, controlToken });
          } catch { /* best-effort live sync */ }
          return;
        }
        if (!isRunning() || !controlPort || !controlToken) return;
        try {
          await fetch(`http://127.0.0.1:${controlPort}/v1/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${controlToken}` },
            body: JSON.stringify({ autoAllow: autoAllowNow(config) }),
          });
        } catch { /* best-effort live sync; next start picks up env */ }
      }

      async function updateSettings(patch) {
        const prev = getConfig();
        const next = writeSkydiveConfig(stateRoot, patch);
        if (prev.enabled !== next.enabled || prev.mode !== next.mode) {
          await stopSidecar();
          if (next.enabled) await startSidecar();
        } else if (prev.autoAllow !== next.autoAllow && next.enabled) {
          if (isRunning() && !controlPort) {
            try { await ensureReady(); } catch { /* ignore */ }
          }
          await syncSidecarConfig(next);
        }
        return statusSnapshot();
      }

      function approveConfirmation(tokenId, sidecarApprovalToken = '') {
        const entry = pendingConfirmations.get(tokenId);
        if (!entry) return false;
        entry.approved = true;
        entry.approvedAt = Date.now();
        if (typeof sidecarApprovalToken === 'string' && sidecarApprovalToken.trim()) {
          entry.sidecarApprovalToken = sidecarApprovalToken.trim();
        }
        return true;
      }

      async function triggerConfirmModal(entry) {
        const config = getConfig();
        if (!config.enabled) return;
        const binary = resolveBinary({ stateRoot, platform });
        if (!binary) return;
        try {
          await ensureReady();
        } catch {
          pendingConfirmations.delete(entry.id);
          return;
        }
        if (!isRunning() || !controlPort || !controlToken) return;
        try {
          const res = await fetch(`http://127.0.0.1:${controlPort}/v1/confirm`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${controlToken}` },
            body: JSON.stringify({
              approvalId: entry.id,
              ...(entry.question ? { question: entry.question } : {}),
              action: entry.action,
              reason: entry.reason,
              label: entry.label,
              ...(entry.riskCategory ? { riskCategory: entry.riskCategory } : {}),
              ...(entry.frontApp ? { frontApp: entry.frontApp } : {}),
              ...(entry.frontWindow ? { frontWindow: entry.frontWindow } : {}),
            }),
          });
          const data = res.ok ? await res.json() : null;
          if (data && data.approved === true) {
            approveConfirmation(entry.id, typeof data.localApprovalToken === 'string' ? data.localApprovalToken : '');
          } else {
            pendingConfirmations.delete(entry.id);
          }
        } catch {
          pendingConfirmations.delete(entry.id);
        }
      }

      function requestLocalConfirmation({ action, reason, label, riskCategory = '', frontApp = '', frontWindow = '', question = '', request = '' }) {
        const id = crypto.randomBytes(12).toString('hex');
        const created = {
          id,
          action,
          reason: String(reason || 'confirmation required').slice(0, 120),
          label: String(label || '').slice(0, 120),
          riskCategory: String(riskCategory || '').slice(0, 60),
          frontApp: String(frontApp || '').slice(0, 120),
          frontWindow: String(frontWindow || '').slice(0, 200),
          // OpenSky's own name for the question, never shown, and what it was for.
          question: String(question || '').slice(0, 64),
          request,
          createdAt: Date.now(),
          approved: false,
          approvedAt: 0,
        };
        pendingConfirmations.set(id, created);
        triggerConfirmModal(created).catch(() => {});
        const details = {
          approvalId: id,
          reason: created.reason,
          riskCategory: created.riskCategory,
          targetLabel: created.label,
          ...(created.frontApp ? { frontApp: created.frontApp } : {}),
          ...(created.frontWindow ? { frontWindow: created.frontWindow } : {}),
        };
        return makeNodeError(
          'PAUSED',
          `Local confirmation required before ${action} (${created.reason}). Ask the person at this computer to press Confirm. (approvalId: ${id})`,
          details,
        );
      }

      const tools = {
        async skydive_status() {
          return statusSnapshot();
        },
        async skydive_capture(args = {}) {
          const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
          const win = normalizeExpectedString(a.window, 'window');
          const crop = a.crop !== undefined && a.crop !== null ? normalizeCropRect(a.crop, 'crop') : undefined;
          const display = a.display === undefined
            ? (win ? undefined : 0)
            : Math.max(0, Math.floor(Number(a.display) || 0));
          const maxWidth = a.maxWidth === undefined ? 1280 : Math.min(3840, Math.max(320, Math.floor(Number(a.maxWidth) || 1280)));
          let quality;
          if (a.quality !== undefined) {
            const q = Number(a.quality);
            if (Number.isFinite(q)) quality = Math.min(95, Math.max(30, Math.round(q)));
          }
          const payload = {
            ...(display !== undefined ? { display } : {}),
            maxWidth,
            ...(quality !== undefined ? { quality } : {}),
            ...(a.includeControls !== undefined ? { includeControls: Boolean(a.includeControls) } : {}),
            ...(win !== undefined ? { window: win } : {}),
            ...(crop !== undefined ? { crop } : {}),
          };
          return forward('/v1/capture', payload);
        },
        async skydive_controls(args = {}) {
          const payload = {};
          if (args && args.display !== undefined) {
            payload.display = Math.max(0, Math.floor(Number(args.display) || 0));
          }
          if (args && args.maxControls !== undefined) {
            const mc = Number(args.maxControls);
            if (Number.isFinite(mc)) payload.maxControls = Math.min(96, Math.max(1, Math.floor(mc)));
          }
          const win = args ? normalizeExpectedString(args.window, 'window') : undefined;
          if (win !== undefined) payload.window = win;
          if (args && args.includeEditable !== undefined) {
            payload.includeEditable = Boolean(args.includeEditable);
          }
          return forward('/v1/controls', payload);
        },
        async skydive_draw(args = {}) {
          const list = Array.isArray(args.shapes) ? args.shapes : [args];
          if (list.length === 0 || list.length > 32) {
            throw new NodeError('BAD_ARGUMENT', 'Provide between 1 and 32 overlay shapes.');
          }
          const shapes = list.map(validateDrawShape);
          return forward('/v1/draw', { shapes });
        },
        async skydive_act(args = {}) {
          const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
          const effect = normalizeEffect(a.effect);
          const expectedWindow = normalizeExpectedString(a.expectedWindow, 'expectedWindow');
          const expectedApp = normalizeExpectedString(a.expectedApp, 'expectedApp');
          const expectedLabel = normalizeExpectedString(a.expectedLabel, 'expectedLabel');
          const expectedControl = normalizeExpectedString(a.expectedControl, 'expectedControl');
          const staleTargetCheck = a.staleTargetCheck !== undefined ? Boolean(a.staleTargetCheck) : undefined;
          const display = a.display !== undefined ? Math.max(0, Math.floor(Number(a.display) || 0)) : undefined;
          const background = a.background !== undefined ? Boolean(a.background) : undefined;
          let mode;
          if (a.mode !== undefined) {
            const m = String(a.mode || '').trim().toLowerCase();
            if (!ALLOWED_MODES.has(m)) {
              throw new NodeError('BAD_ARGUMENT', 'mode must be "auto", "uia", or "input".');
            }
            mode = m;
          }
          const controlRef = typeof a.controlRef === 'string' && a.controlRef.trim()
            ? a.controlRef.trim().slice(0, 64)
            : undefined;
          const windowTarget = normalizeExpectedString(a.window, 'window');
          const fallbackToInput = a.fallbackToInput !== undefined ? Boolean(a.fallbackToInput) : undefined;
          let coordSpace;
          if (a.coordSpace !== undefined) {
            const cs = String(a.coordSpace || '').trim().toLowerCase();
            if (cs !== 'display' && cs !== 'capture') {
              throw new NodeError('BAD_ARGUMENT', 'coordSpace must be "display" or "capture".');
            }
            coordSpace = cs;
          }
          const captureBounds = a.captureBounds !== undefined && a.captureBounds !== null
            ? normalizeCropRect(a.captureBounds, 'captureBounds')
            : undefined;
          const includeScreenshot = a.includeScreenshot === true;
          const captureOptions = a.captureOptions !== undefined && a.captureOptions !== null
            ? normalizeCaptureOptions(a.captureOptions)
            : undefined;

          let normalizedSteps = null;
          let singleStep = null;
          if (a.steps !== undefined) {
            if (!Array.isArray(a.steps) || a.steps.length < 1 || a.steps.length > 8) {
              throw new NodeError('BAD_ARGUMENT', 'Provide between 1 and 8 ordered steps in steps.');
            }
            normalizedSteps = a.steps.map(normalizeActStep);
          } else {
            singleStep = normalizeActStep(a);
          }

          // Redeem a valid single-use local approval token (never trust caller-supplied approved/confirmed flags).
          let redeemedApproval = false;
          let sidecarApprovalToken = '';
          const localToken = typeof a.localApprovalToken === 'string' ? a.localApprovalToken.trim() : '';
          if (localToken) {
            const entry = pendingConfirmations.get(localToken);
            if (entry && entry.approved && Date.now() - entry.approvedAt <= 60000) {
              pendingConfirmations.delete(localToken);
              // A yes given for something else is spent and counts for nothing.
              redeemedApproval = entry.request === requestOf(a);
              if (typeof entry.sidecarApprovalToken === 'string' && entry.sidecarApprovalToken) {
                sidecarApprovalToken = entry.sidecarApprovalToken;
              }
            }
          }

          const actionSummary = normalizedSteps ? `batch(${normalizedSteps.length})` : singleStep.action;
          const config = getConfig();
          const autoAllow = autoAllowNow(config);
          const risk = classifyRisk(a);
          // In Prompt mode, while voice is on, OpenSky asks the person aloud by itself and holds this request until they answered.
          // With voice off the question comes on screen instead, and in Auto-Allow there is none.
          const asksAloud = !autoAllow && config.voice.setUp && config.voice.on && Boolean(voiceAllowed());
          // It hands the question to the window here when it cannot hear: a yes given there carries OpenSky's own token and counts.
          if (asksAloud && !sidecarApprovalToken) redeemedApproval = false;
          const sharedActOpts = {
            slow: Boolean(a.slow),
            ...(expectedWindow !== undefined ? { expectedWindow } : {}),
            ...(expectedApp !== undefined ? { expectedApp } : {}),
            ...(expectedLabel !== undefined ? { expectedLabel } : {}),
            ...(expectedControl !== undefined ? { expectedControl } : {}),
            ...(staleTargetCheck !== undefined ? { staleTargetCheck } : {}),
            ...(display !== undefined ? { display } : {}),
            ...(effect !== undefined ? { effect } : {}),
            ...(background !== undefined ? { background } : {}),
            ...(mode !== undefined ? { mode } : {}),
            ...(controlRef !== undefined ? { controlRef } : {}),
            ...(windowTarget !== undefined ? { window: windowTarget } : {}),
            ...(fallbackToInput !== undefined ? { fallbackToInput } : {}),
            ...(coordSpace !== undefined ? { coordSpace } : {}),
            ...(captureBounds !== undefined ? { captureBounds } : {}),
            ...(includeScreenshot ? { includeScreenshot: true } : {}),
            ...(includeScreenshot && captureOptions !== undefined ? { captureOptions } : {}),
            ...(redeemedApproval ? { approved: true } : {}),
            ...(redeemedApproval && sidecarApprovalToken ? { localApprovalToken: sidecarApprovalToken } : {}),
          };
          const payload = normalizedSteps
            ? { steps: normalizedSteps, ...sharedActOpts }
            : { ...singleStep, ...sharedActOpts };
          if (risk.risky && !redeemedApproval && !autoAllow && !asksAloud) {
            // OpenSky looks at the step first, so one question serves both and
            // its yes is tied to what is on screen. It does nothing for this.
            // One without /v1/ask leaves the question to this side.
            let seen = {};
            try {
              await ensureReady();
              if (asksFirst) await forward('/v1/ask', { ...payload, askCategory: risk.riskCategory || 'unknown' });
            } catch (err) {
              if (err && err.code === 'PAUSED' && err.details && err.details.question) seen = err.details;
            }
            throw requestLocalConfirmation({
              action: actionSummary,
              reason: seen.reason || risk.reason,
              label: seen.targetLabel || String(a.label || a.target || '').slice(0, 120),
              riskCategory: seen.riskCategory || risk.riskCategory || '',
              frontApp: seen.frontApp || '',
              frontWindow: seen.frontWindow || '',
              question: seen.question || '',
              request: requestOf(a),
            });
          }
          if (asksAloud) {
            const why = (from) => Object.fromEntries([
              ...['risk', 'intent', 'label', 'target'].filter((name) => typeof from[name] === 'string' && from[name].trim()).map((name) => [name, from[name].trim().slice(0, 160)]),
              ...['sensitive', 'isPasswordField', 'confirm', 'requireConfirm'].filter((name) => from[name] === true).map((name) => [name, true]),
            ]);
            Object.assign(payload, why(a));
            if (payload.steps) payload.steps = payload.steps.map((step, i) => ({ ...step, ...why(a.steps[i]) }));
          }

          try {
            return await forward('/v1/act', payload);
          } catch (err) {
            if (err && err.code === 'PAUSED' && err.details && err.details.sidecarPaused === true) {
              throw requestLocalConfirmation({
                action: actionSummary,
                reason: err.details.reason || err.details.riskCategory || 'ground-truth safety gate',
                label: err.details.targetLabel || err.details.label || String(a.label || a.target || '').slice(0, 120),
                riskCategory: err.details.riskCategory || '',
                frontApp: err.details.frontApp || '',
                frontWindow: err.details.frontWindow || '',
                question: err.details.question || '',
                request: requestOf(a),
              });
            }
            throw err;
          }
        },
        // The person's own agent fetching a spoken request and answering it.
        async skydive_voice(args = {}) {
          if (!agentLink) throw new NodeError('NOT_FOUND', 'Voice requests are not sent to an agent on this computer.');
          return agentLink.tool(args);
        },
        async skydive_stop() {
          pendingConfirmations.clear();
          const config = getConfig();
          if (!config.enabled || !isRunning()) {
            if (typeof requestImpl === 'function' && config.enabled) {
              return requestImpl('/v1/stop', {}, { config, controlPort, controlToken });
            }
            return { stopped: true, running: false };
          }
          return forward('/v1/stop', {});
        },
      };

      return {
        tools,
        start: async () => { await startSidecar(); fetchSpeechIfSetUp(); },
        stop: async () => { agentLink?.close(); stopSpeech(); await stopSidecar(); },
        health: async () => statusSnapshot(),
        // Local-only control helpers (never exposed as agent tools):
        statusSnapshot,
        getSidecarPid,
        setEnabled,
        updateSettings,
        changeVoice,
        visiting,
        startTour,
        saveWizard,
        sampleVoice,
        tourSoon,
        stopSpeech,
        retrySpeech,
        speechAfterUpdate: fetchSpeechIfSetUp,
        settingsClosed,
        syncVoice,
        voiceSnapshot,
        wakeStatus,
        wakeRecord,
        wakeCancel,
        wakeReset,
        micTest,
        stopSidecar,
        startSidecar,
        approveConfirmation,
      };
    },
  });
}

module.exports = {
  manifest,
  ALLOWED_SHAPES,
  ALLOWED_ACTIONS,
  ALLOWED_EFFECTS,
  validateDrawShape,
  classifyRisk,
  skydiveDescriptor,
};
