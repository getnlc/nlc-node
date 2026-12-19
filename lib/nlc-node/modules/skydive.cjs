'use strict';
// Skydive NLC Node module: manages the bundled, independently-updated screen-control sidecar,
// enforces toggle state, hybrid (snapshot) vs live (BYO key) mode, overlay shape validation,
// and the hard local Confirm gate for risky actions (never trusting caller-supplied confirmed flags).
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { MODULE_API_VERSION } = require('../identity.cjs');
const { NodeError } = require('../errors.cjs');
const { readSkydiveConfig, writeSkydiveConfig } = require('../skydive-config.cjs');
const { readInstalledMarker, resolveSkydiveBinary } = require('../skydive-install.cjs');

const manifest = Object.freeze({
  apiVersion: MODULE_API_VERSION,
  id: 'skydive',
  version: '0.1.0',
  dependsOn: Object.freeze([]),
});

const ALLOWED_SHAPES = new Set(['circle', 'box', 'arrow', 'label', 'clear']);
const ALLOWED_ACTIONS = new Set(['click', 'double_click', 'right_click', 'move', 'type', 'press', 'scroll', 'open']);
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

function normalizeCoord(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1000) {
    throw new NodeError('BAD_ARGUMENT', `${name} must be a number between 0 and 1000.`);
  }
  return Math.round(n * 10) / 10;
}

function validateDrawShape(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new NodeError('BAD_ARGUMENT', 'Each shape must be an object.');
  }
  const kind = String(raw.kind || raw.shape || '').trim().toLowerCase();
  if (!ALLOWED_SHAPES.has(kind)) {
    throw new NodeError('BAD_ARGUMENT', 'Shape kind must be circle, box, arrow, label, or clear.');
  }
  if (kind === 'clear') return { kind: 'clear' };
  const ttlMs = raw.ttlMs === undefined ? 5000 : Math.min(30000, Math.max(500, Number(raw.ttlMs) || 5000));
  const color = typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color) ? raw.color : '#2563EB';
  const base = { kind, color, ttlMs };
  if (kind === 'circle') {
    return { ...base, x: normalizeCoord(raw.x, 'x'), y: normalizeCoord(raw.y, 'y'), r: normalizeCoord(raw.r ?? 30, 'r') };
  }
  if (kind === 'box') {
    return {
      ...base,
      x: normalizeCoord(raw.x, 'x'),
      y: normalizeCoord(raw.y, 'y'),
      w: normalizeCoord(raw.w, 'w'),
      h: normalizeCoord(raw.h, 'h'),
    };
  }
  if (kind === 'arrow') {
    return {
      ...base,
      x1: normalizeCoord(raw.x1, 'x1'),
      y1: normalizeCoord(raw.y1, 'y1'),
      x2: normalizeCoord(raw.x2, 'x2'),
      y2: normalizeCoord(raw.y2, 'y2'),
    };
  }
  const text = String(raw.text || '').trim().slice(0, 120);
  if (!text) throw new NodeError('BAD_ARGUMENT', 'Label shape requires text.');
  return { ...base, x: normalizeCoord(raw.x, 'x'), y: normalizeCoord(raw.y, 'y'), text };
}

// A remote caller can never self-approve a risky action by passing confirmed: true.
function classifyRisk(args) {
  const a = args && typeof args === 'object' ? args : {};
  if (a.sensitive === true || a.isPasswordField === true) {
    return { risky: true, reason: 'sensitive field' };
  }
  if (a.confirm === true || a.requireConfirm === true) {
    return { risky: true, reason: 'confirm requested' };
  }
  const riskRaw = String(a.risk || '').trim().toLowerCase();
  if (riskRaw) {
    if (RISKY_RISK_TAGS.has(riskRaw) || RISKY_INTENTS.has(riskRaw)) {
      return { risky: true, reason: `risk: ${riskRaw}` };
    }
    const riskMatch = riskRaw.match(RISKY_RISK_PATTERN);
    if (riskMatch) {
      return { risky: true, reason: `risk: ${riskMatch[1].toLowerCase()}` };
    }
  }
  const intentRaw = String(a.intent || '').trim().toLowerCase();
  if (intentRaw) {
    if (RISKY_INTENTS.has(intentRaw)) {
      return { risky: true, reason: `intent: ${intentRaw}` };
    }
    const intentMatch = intentRaw.match(RISKY_INTENT_PATTERN);
    if (intentMatch) {
      return { risky: true, reason: `intent: ${intentMatch[1].toLowerCase()}` };
    }
  }
  const label = `${String(a.label || '')} ${String(a.target || '')}`;
  const match = label.match(RISKY_LABEL_PATTERN);
  if (match) return { risky: true, reason: `label: ${match[1].toLowerCase()}` };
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
        const res = await fetch(`http://127.0.0.1:${controlPort}${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${controlToken}` },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const rawText = await res.text().catch(() => '');
          let parsed = null;
          try { parsed = rawText ? JSON.parse(rawText) : null; } catch { /* ignore non-JSON body */ }
          const message = (parsed && typeof parsed === 'object' && (parsed.error || parsed.message))
            ? String(parsed.error || parsed.message)
            : `Opensky returned status ${res.status}.`;
          if (res.status >= 400 && res.status < 500) {
            throw new NodeError('BAD_ARGUMENT', message);
          }
          throw new NodeError('OFFLINE', message);
        }
        return res.json();
      }

      async function statusSnapshot() {
        const config = getConfig();
        const marker = stateRoot ? readMarker(stateRoot) : null;
        const binary = stateRoot ? resolveBinary({ stateRoot, platform }) : '';
        const keyInfo = liveKeyStore ? await liveKeyStore.summary() : { hasKey: false, provider: '', keyHint: '' };
        return {
          ok: true,
          enabled: config.enabled,
          installed: Boolean(binary),
          running: isRunning(),
          version: marker ? marker.version : '',
          upstreamCommit: marker ? marker.upstreamCommit : '',
          mode: config.mode,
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

      async function updateSettings(patch) {
        const prev = getConfig();
        const next = writeSkydiveConfig(stateRoot, patch);
        if (prev.enabled !== next.enabled || prev.mode !== next.mode) {
          await stopSidecar();
          if (next.enabled) await startSidecar();
        }
        return statusSnapshot();
      }

      function approveConfirmation(tokenId) {
        const entry = pendingConfirmations.get(tokenId);
        if (!entry) return false;
        entry.approved = true;
        entry.approvedAt = Date.now();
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
            }),
          });
          const data = res.ok ? await res.json() : null;
          if (data && data.approved === true) approveConfirmation(entry.id);
          else pendingConfirmations.delete(entry.id);
        } catch {
          pendingConfirmations.delete(entry.id);
        }
      }

      const tools = {
        async skydive_status() {
          return statusSnapshot();
        },
        async skydive_capture(args = {}) {
          const display = args.display === undefined ? 0 : Math.max(0, Math.floor(Number(args.display) || 0));
          const maxWidth = args.maxWidth === undefined ? 1280 : Math.min(3840, Math.max(320, Math.floor(Number(args.maxWidth) || 1280)));
          return forward('/v1/capture', { display, maxWidth });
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
          const action = String(args.action || '').trim().toLowerCase();
          if (!ALLOWED_ACTIONS.has(action)) {
            throw new NodeError('BAD_ARGUMENT', `Unknown Opensky action "${action.slice(0, 40)}".`);
          }
          const risk = classifyRisk(args);
          if (risk.risky) {
            const localToken = typeof args.localApprovalToken === 'string' ? args.localApprovalToken : '';
            const entry = localToken ? pendingConfirmations.get(localToken) : null;
            if (!entry || !entry.approved || Date.now() - entry.approvedAt > 60000) {
              const id = crypto.randomBytes(12).toString('hex');
              const created = {
                id,
                action,
                reason: risk.reason,
                label: String(args.label || args.target || '').slice(0, 120),
                createdAt: Date.now(),
                approved: false,
                approvedAt: 0,
              };
              pendingConfirmations.set(id, created);
              triggerConfirmModal(created).catch(() => {});
              throw new NodeError(
                'PAUSED',
                `Local confirmation required before ${action} (${risk.reason}). Ask the person at this computer to press Confirm. (approvalId: ${id})`,
              );
            }
            pendingConfirmations.delete(localToken);
          }
          return forward('/v1/act', {
            action,
            x: args.x !== undefined ? normalizeCoord(args.x, 'x') : undefined,
            y: args.y !== undefined ? normalizeCoord(args.y, 'y') : undefined,
            text: typeof args.text === 'string' ? args.text.slice(0, 2000) : undefined,
            dy: args.dy !== undefined ? Number(args.dy) || 0 : undefined,
            slow: Boolean(args.slow),
          });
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
  validateDrawShape,
  classifyRisk,
  skydiveDescriptor,
};
