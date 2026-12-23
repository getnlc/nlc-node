'use strict';
// Skydive NLC Node module: manages the bundled, independently-updated screen-control sidecar,
// enforces toggle state, hybrid (snapshot) vs live (BYO key) mode, overlay shape validation,
// and the hard local Confirm gate for risky actions (never trusting caller-supplied confirmed flags).
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { MODULE_API_VERSION } = require('../identity.cjs');
const { NodeError, CODES } = require('../errors.cjs');
const { readSkydiveConfig, writeSkydiveConfig } = require('../skydive-config.cjs');
const { readInstalledMarker, resolveSkydiveBinary } = require('../skydive-install.cjs');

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

const DISABLED_MESSAGE = 'Opensky is turned off on this computer. Turn on Opensky in the NLC Node window to let your assistant guide or control the screen.';
const NOT_INSTALLED_MESSAGE = 'Opensky is not installed on this computer yet. Use "Check for update" in NLC Node → Opensky settings or reinstall NLC Node.';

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
    throw new NodeError('BAD_ARGUMENT', 'Opensky effect must be none, pay, delete, send, move, run, or agree.');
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
    throw new NodeError('BAD_ARGUMENT', 'Each Opensky step must be an object.');
  }
  const action = String(raw.action || '').trim().toLowerCase();
  if (!ALLOWED_ACTIONS.has(action)) {
    throw new NodeError('BAD_ARGUMENT', `Unknown Opensky action "${action.slice(0, 40)}".`);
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
} = {}) {
  return Object.freeze({
    manifest,
    create() {
      let child = null;
      let controlPort = 0;
      let controlToken = '';
      let lastError = '';
      let readyPromise = null;
      let resolveReady = null;
      let rejectReady = null;
      const pendingConfirmations = new Map();

      function getConfig() {
        return readSkydiveConfig(stateRoot);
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
        const proc = child;
        child = null;
        controlPort = 0;
        controlToken = '';
        failReady(new NodeError('OFFLINE', 'Opensky sidecar was stopped.'));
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
        const env = {
          ...process.env,
          NLC_SKYDIVE_MANAGED: '1',
          NLC_SKYDIVE_NO_SELF_UPDATE: '1',
          NLC_SKYDIVE_MODE: config.mode,
          NLC_SKYDIVE_AUTO_ALLOW: config.autoAllow ? '1' : '0',
          NLC_SKYDIVE_TOKEN: controlToken,
        };
        try {
          const spawned = spawnImpl(binary, ['--nlc-managed', '--no-self-update'], {
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          child = spawned;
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
          if (spawned && typeof spawned.on === 'function') {
            spawned.on('exit', () => {
              if (spawned !== child) return;
              child = null;
              controlPort = 0;
              controlToken = '';
              failReady(new NodeError('OFFLINE', 'Opensky sidecar exited before becoming ready. Try again in a moment.'));
            });
            spawned.on('error', (err) => {
              if (spawned !== child) return;
              lastError = err && err.message ? err.message : 'spawn_failed';
              child = null;
              controlPort = 0;
              controlToken = '';
              failReady(new NodeError('OFFLINE', 'Opensky sidecar failed to start. Try again in a moment.'));
            });
          }
          return { started: true, pid: spawned ? spawned.pid : null };
        } catch (err) {
          lastError = err && err.message ? err.message : 'spawn_failed';
          child = null;
          controlPort = 0;
          controlToken = '';
          failReady(new NodeError('OFFLINE', 'Opensky sidecar failed to start. Try again in a moment.'));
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
            throw new NodeError('OFFLINE', 'Opensky sidecar could not start. Try again in a moment.');
          }
        }
        if (isRunning() && controlPort > 0) return controlPort;
        const pending = readyPromise;
        if (!pending) {
          throw new NodeError('OFFLINE', 'Opensky sidecar did not become ready in time. Try again in a moment.');
        }
        const waitMs = Math.max(1, Number(timeoutMs) || readyTimeoutMs);
        let timer = null;
        try {
          await Promise.race([
            pending,
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                reject(new NodeError('OFFLINE', 'Opensky sidecar did not become ready in time. Try again in a moment.'));
              }, waitMs);
              if (timer.unref) timer.unref();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        if (!isRunning() || !controlPort) {
          throw new NodeError('OFFLINE', 'Opensky sidecar did not become ready in time. Try again in a moment.');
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
            'Opensky sidecar could not be reached. Try again in a moment.',
            { cause: err && err.message ? String(err.message) : 'fetch_failed' },
          );
        }
        if (!res.ok) {
          const rawText = await res.text().catch(() => '');
          let parsed = null;
          try { parsed = rawText ? JSON.parse(rawText) : null; } catch { /* ignore non-JSON body */ }
          const bodyObj = parsed && typeof parsed === 'object' ? parsed : null;
          const sidecarCode = bodyObj && typeof bodyObj.code === 'string' ? bodyObj.code.trim().toUpperCase() : '';
          const message = (bodyObj && (bodyObj.error || bodyObj.message))
            ? String(bodyObj.error || bodyObj.message)
            : `Opensky returned status ${res.status}.`;

          if (res.status === 409) {
            const isGuardAbort = sidecarCode === 'FOCUS_CHANGED' || sidecarCode === 'TARGET_CHANGED';
            const isGroundTruthPause = !isGuardAbort && (
              sidecarCode === 'PAUSED'
              || (bodyObj && (bodyObj.paused === true || bodyObj.requiresConfirm === true))
            );
            const details = {
              status: 409,
              sidecarCode: sidecarCode || (isGroundTruthPause ? 'PAUSED' : 'CONFLICT'),
              ...(isGroundTruthPause ? { sidecarPaused: true } : {}),
              ...(bodyObj && bodyObj.reason ? { reason: String(bodyObj.reason) } : {}),
              ...(bodyObj && bodyObj.riskCategory ? { riskCategory: String(bodyObj.riskCategory) } : {}),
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
          lastError,
        };
      }

      async function setEnabled(enabled) {
        const next = writeSkydiveConfig(stateRoot, { enabled: Boolean(enabled) });
        if (!next.enabled) await stopSidecar();
        else await startSidecar();
        return statusSnapshot();
      }

      async function syncSidecarConfig(config) {
        if (typeof requestImpl === 'function') {
          try {
            await requestImpl('/v1/config', { autoAllow: Boolean(config.autoAllow) }, { config, controlPort, controlToken });
          } catch { /* best-effort live sync */ }
          return;
        }
        if (!isRunning() || !controlPort || !controlToken) return;
        try {
          await fetch(`http://127.0.0.1:${controlPort}/v1/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${controlToken}` },
            body: JSON.stringify({ autoAllow: Boolean(config.autoAllow) }),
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

      function requestLocalConfirmation({ action, reason, label, riskCategory = '', frontApp = '', frontWindow = '' }) {
        const id = crypto.randomBytes(12).toString('hex');
        const created = {
          id,
          action,
          reason: String(reason || 'confirmation required').slice(0, 120),
          label: String(label || '').slice(0, 120),
          riskCategory: String(riskCategory || '').slice(0, 60),
          frontApp: String(frontApp || '').slice(0, 120),
          frontWindow: String(frontWindow || '').slice(0, 200),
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
              redeemedApproval = true;
              if (typeof entry.sidecarApprovalToken === 'string' && entry.sidecarApprovalToken) {
                sidecarApprovalToken = entry.sidecarApprovalToken;
              }
            }
          }

          const actionSummary = normalizedSteps ? `batch(${normalizedSteps.length})` : singleStep.action;
          const config = getConfig();
          const autoAllow = Boolean(config.autoAllow);
          const risk = classifyRisk(a);
          if (risk.risky && !redeemedApproval && !autoAllow) {
            throw requestLocalConfirmation({
              action: actionSummary,
              reason: risk.reason,
              label: String(a.label || a.target || '').slice(0, 120),
              riskCategory: risk.riskCategory || '',
            });
          }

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
              });
            }
            throw err;
          }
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
        start: async () => { await startSidecar(); },
        stop: async () => { await stopSidecar(); },
        health: async () => statusSnapshot(),
        // Local-only control helpers (never exposed as agent tools):
        statusSnapshot,
        getSidecarPid,
        setEnabled,
        updateSettings,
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
