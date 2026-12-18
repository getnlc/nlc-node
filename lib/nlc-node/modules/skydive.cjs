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
const RISKY_INTENTS = new Set(['pay', 'purchase', 'buy', 'delete', 'remove', 'send', 'post', 'publish', 'share', 'password', 'credential', 'transfer', 'submit']);
const RISKY_LABEL_PATTERN = /\b(pay|purchase|checkout|buy now|place order|delete|remove|erase|trash|send|post|publish|submit|transfer|wire|password|passcode|otp|pin|confirm payment)\b/i;

const DISABLED_MESSAGE = 'Skydive is turned off on this computer. Turn on Skydive in the NLC Node window to let your assistant guide or control the screen.';
const NOT_INSTALLED_MESSAGE = 'Skydive is not installed on this computer yet. Use "Check for update" in NLC Node → Skydive settings or reinstall NLC Node.';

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
  const intent = String(args.intent || args.risk || '').trim().toLowerCase();
  if (RISKY_INTENTS.has(intent)) return { risky: true, reason: `intent:${intent}` };
  const label = `${String(args.label || '')} ${String(args.target || '')}`;
  const match = label.match(RISKY_LABEL_PATTERN);
  if (match) return { risky: true, reason: `label:${match[1].toLowerCase()}` };
  if (args.sensitive === true || args.isPasswordField === true) {
    return { risky: true, reason: 'sensitive-field' };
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
} = {}) {
  return Object.freeze({
    manifest,
    create() {
      let child = null;
      let controlPort = 0;
      let controlToken = '';
      let lastError = '';
      const pendingConfirmations = new Map();

      function getConfig() {
        return readSkydiveConfig(stateRoot);
      }

      function isRunning() {
        return Boolean(child && child.exitCode === null && !child.killed);
      }

      async function stopSidecar() {
        const proc = child;
        child = null;
        controlPort = 0;
        controlToken = '';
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
        controlToken = crypto.randomBytes(24).toString('hex');
        const env = {
          ...process.env,
          NLC_SKYDIVE_MANAGED: '1',
          NLC_SKYDIVE_NO_SELF_UPDATE: '1',
          NLC_SKYDIVE_MODE: config.mode,
          NLC_SKYDIVE_TOKEN: controlToken,
        };
        try {
          child = spawnImpl(binary, ['--nlc-managed', '--no-self-update'], {
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          lastError = '';
          if (child && child.stdout && typeof child.stdout.on === 'function') {
            let stdoutBuf = '';
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (chunk) => {
              stdoutBuf += chunk;
              let nl;
              while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
                const line = stdoutBuf.slice(0, nl).trim();
                stdoutBuf = stdoutBuf.slice(nl + 1);
                if (line.startsWith('NLC_SKYDIVE_READY ')) {
                  try {
                    const info = JSON.parse(line.slice('NLC_SKYDIVE_READY '.length));
                    if (Number.isInteger(info.port) && info.port > 0) controlPort = info.port;
                  } catch { /* ignore malformed line */ }
                }
              }
            });
          }
          if (child && typeof child.on === 'function') {
            child.on('exit', () => {
              child = null;
              controlPort = 0;
              controlToken = '';
            });
            child.on('error', (err) => {
              lastError = err && err.message ? err.message : 'spawn_failed';
              child = null;
            });
          }
          return { started: true, pid: child ? child.pid : null };
        } catch (err) {
          lastError = err && err.message ? err.message : 'spawn_failed';
          child = null;
          return { started: false, reason: lastError };
        }
      }

      async function forward(endpoint, payload) {
        const config = getConfig();
        if (!config.enabled) throw new NodeError('NOT_GRANTED', DISABLED_MESSAGE);
        if (typeof requestImpl === 'function') {
          return requestImpl(endpoint, payload, { config, controlPort, controlToken });
        }
        const binary = resolveBinary({ stateRoot, platform });
        if (!binary) throw new NodeError('OFFLINE', NOT_INSTALLED_MESSAGE);
        if (!isRunning()) await startSidecar();
        if (!isRunning() || !controlPort) {
          throw new NodeError('OFFLINE', 'Skydive sidecar is not ready yet. Try again in a moment.');
        }
        const res = await fetch(`http://127.0.0.1:${controlPort}${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${controlToken}` },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new NodeError('OFFLINE', `Skydive returned status ${res.status}.`);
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

      function triggerConfirmModal(entry) {
        if (!isRunning() || !controlPort || !controlToken) return;
        fetch(`http://127.0.0.1:${controlPort}/v1/confirm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${controlToken}` },
          body: JSON.stringify({
            approvalId: entry.id,
            action: entry.action,
            reason: entry.reason,
            label: entry.label,
          }),
        })
          .then((res) => (res.ok ? res.json() : null))
          .then((data) => {
            if (data && data.approved === true) approveConfirmation(entry.id);
            else pendingConfirmations.delete(entry.id);
          })
          .catch(() => { pendingConfirmations.delete(entry.id); });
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
            throw new NodeError('BAD_ARGUMENT', `Unknown Skydive action "${action.slice(0, 40)}".`);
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
              triggerConfirmModal(created);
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
