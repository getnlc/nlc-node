'use strict';
// Desktop UX module: reveal_file (highlight in OS file manager without executing)
// and opt-in clipboard bridge (clipboard_read, clipboard_write), disabled by default.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { MODULE_API_VERSION } = require('../identity.cjs');
const { NodeError } = require('../errors.cjs');
const { ensureStateRoot, resolveStateRoot } = require('../local-state.cjs');

const CLIPBOARD_GRANT_FILENAME = 'clipboard-grant.json';
const MAX_CLIPBOARD_BYTES = 256 * 1024;
const CLIPBOARD_TIMEOUT_MS = 10000;
const CLIPBOARD_DISABLED_MESSAGE =
  'Clipboard sharing is turned off on this computer. Turn on "Allow clipboard" in the NLC Node window to let your assistant read or copy to your clipboard.';

const manifest = Object.freeze({
  apiVersion: MODULE_API_VERSION,
  id: 'desktop-ux',
  version: '1.0.0',
  dependsOn: Object.freeze([]),
});

function clipboardGrantPath(stateRoot) {
  return path.join(stateRoot || resolveStateRoot(), CLIPBOARD_GRANT_FILENAME);
}

function readClipboardOptIn(stateRoot) {
  const file = clipboardGrantPath(stateRoot);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return Boolean(parsed && parsed.enabled === true);
  } catch {
    return false;
  }
}

function setClipboardOptIn(stateRoot, enabled) {
  const root = ensureStateRoot(stateRoot || resolveStateRoot());
  const file = path.join(root, CLIPBOARD_GRANT_FILENAME);
  const value = Boolean(enabled);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ enabled: value })}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    throw err;
  }
  return value;
}

function truncateUtf8(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) {
    return { text: str, bytes: buf.length, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  const text = buf.subarray(0, end).toString('utf8');
  return { text, bytes: Buffer.byteLength(text, 'utf8'), truncated: true };
}

function clipboardCommand(op, platform) {
  if (platform === 'darwin') {
    return op === 'read'
      ? { file: 'pbpaste', args: [], opts: { stdio: ['ignore', 'pipe', 'pipe'] } }
      : { file: 'pbcopy', args: [], opts: { stdio: ['pipe', 'ignore', 'pipe'] } };
  }
  if (platform === 'win32') {
    return op === 'read'
      ? {
          file: 'powershell.exe',
          args: ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw'],
          opts: { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
        }
      : {
          file: 'powershell.exe',
          args: ['-NoProfile', '-NonInteractive', '-Command', '[Console]::In.ReadToEnd() | Set-Clipboard'],
          opts: { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true },
        };
  }
  throw new NodeError('BAD_ARGUMENT', 'Clipboard sharing is only supported on Windows and macOS.');
}

function defaultExecClipboard({ op, platform, text, spawnImpl = spawn }) {
  const { file, args, opts } = clipboardCommand(op, platform);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    let child;
    try {
      child = spawnImpl(file, args, opts);
    } catch {
      finish(new NodeError('BUSY', op === 'read' ? 'Could not read the clipboard on this computer.' : 'Could not copy to the clipboard on this computer.'));
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(new NodeError('BUSY', 'The clipboard command timed out. Try again.'));
    }, CLIPBOARD_TIMEOUT_MS);

    const chunks = [];
    let collected = 0;
    const maxCollect = MAX_CLIPBOARD_BYTES + 16;

    if (op === 'read' && child.stdout) {
      child.stdout.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (collected < maxCollect) {
          const remaining = maxCollect - collected;
          chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
          collected += Math.min(buf.length, remaining);
        }
      });
    }

    child.on('error', () => {
      finish(new NodeError('BUSY', op === 'read' ? 'Could not read the clipboard on this computer.' : 'Could not copy to the clipboard on this computer.'));
    });

    child.on('close', (code) => {
      if (code !== 0) {
        finish(new NodeError('BUSY', op === 'read' ? 'Could not read the clipboard on this computer.' : 'Could not copy to the clipboard on this computer.'));
        return;
      }
      if (op === 'read') {
        finish(null, Buffer.concat(chunks).toString('utf8'));
      } else {
        finish(null, { copied: true });
      }
    });

    if (op === 'write' && child.stdin) {
      child.stdin.on('error', () => { /* handled by close/error */ });
      child.stdin.end(String(text), 'utf8');
    }
  });
}

function revealCommand(platform, realPath) {
  if (platform === 'win32') {
    return {
      file: 'explorer.exe',
      args: ['/select,' + realPath],
      opts: { detached: true, stdio: 'ignore', windowsHide: true },
    };
  }
  if (platform === 'darwin') {
    return {
      file: 'open',
      args: ['-R', realPath],
      opts: { detached: true, stdio: 'ignore' },
    };
  }
  if (platform === 'linux') {
    return {
      file: 'xdg-open',
      args: [path.dirname(realPath)],
      opts: { detached: true, stdio: 'ignore' },
    };
  }
  throw new NodeError('BAD_ARGUMENT', 'Revealing files is not supported on this operating system.');
}

function create(context) {
  const ctx = context || {};
  const guard = ctx.pathGuard || (typeof ctx.getModule === 'function' ? ctx.getModule('path-guard') : null);
  const stateRoot = ctx.stateRoot || resolveStateRoot();
  const platform = ctx.platform || process.platform;
  const spawnImpl = ctx.spawnImpl || spawn;
  const execClipboard = ctx.execClipboard || ((req) => defaultExecClipboard({ ...req, spawnImpl }));

  const isClipboardEnabled = () => readClipboardOptIn(stateRoot);
  const setClipboardEnabled = (enabled) => setClipboardOptIn(stateRoot, enabled);

  function assertClipboardGranted() {
    if (!isClipboardEnabled()) {
      throw new NodeError('NOT_GRANTED', CLIPBOARD_DISABLED_MESSAGE);
    }
  }

  const tools = {
    async reveal_file(args = {}) {
      if (!guard) throw new NodeError('BUSY', 'Path guard is not available.');
      const folder = args.folder;
      const relInput = args.path == null ? '' : args.path;
      const r = await guard.resolve(folder, relInput, { intent: 'read' });
      const { file, args: cmdArgs, opts } = revealCommand(platform, r.realPath);
      const child = spawnImpl(file, cmdArgs, opts);
      if (child && typeof child.on === 'function') child.on('error', () => {});
      if (child && typeof child.unref === 'function') child.unref();
      const relOut = String(r.relPath || '').replace(/\\/g, '/');
      return { folder: r.grant.label, path: relOut, revealed: true };
    },

    async clipboard_read() {
      assertClipboardGranted();
      const raw = await execClipboard({ op: 'read', platform });
      const text = typeof raw === 'string' ? raw : (raw && typeof raw.text === 'string' ? raw.text : '');
      return truncateUtf8(text, MAX_CLIPBOARD_BYTES);
    },

    async clipboard_write(args = {}) {
      assertClipboardGranted();
      if (typeof args.text !== 'string') {
        throw new NodeError('BAD_ARGUMENT', 'Provide text as a string to copy to the clipboard.');
      }
      const bytes = Buffer.byteLength(args.text, 'utf8');
      if (bytes > MAX_CLIPBOARD_BYTES) {
        throw new NodeError('TOO_LARGE', 'Clipboard text is too large (maximum is 256 KB).');
      }
      await execClipboard({ op: 'write', platform, text: args.text });
      return { copied: true, bytes };
    },
  };

  return {
    tools,
    isClipboardEnabled,
    setClipboardEnabled,
    async start() {},
    async health() { return { ok: true }; },
    async stop() {},
  };
}

function desktopUxDescriptor(deps) {
  return {
    manifest,
    create(context) {
      return create({ ...(context || {}), ...(deps || {}) });
    },
  };
}

module.exports = {
  manifest,
  create,
  desktopUxDescriptor,
  readClipboardOptIn,
  setClipboardOptIn,
  CLIPBOARD_GRANT_FILENAME,
  MAX_CLIPBOARD_BYTES,
};
