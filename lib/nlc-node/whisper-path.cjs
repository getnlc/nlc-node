'use strict';
// Finds the bundled whisper.cpp command line program inside the Node folder.
// Layout: <nodeDir>/whisper/<platform>-<arch>/whisper-cli(.exe) next to its libraries (written by scripts/nlc-node/fetch-whisper.cjs).
const fs = require('node:fs');
const path = require('node:path');
const { NodeError } = require('./errors.cjs');

const REPAIR = 'The captioning tool needs repair. Reinstall NLC Node.';
const TARGETS = ['win32-x64', 'darwin-arm64', 'darwin-x64'];

function resolveWhisper({ platform = process.platform, arch = process.arch, nodeDir, stateRoot = '', exists = fs.existsSync } = {}) {
  const target = `${platform}-${arch}`;
  if (!TARGETS.includes(target) || (!nodeDir && !stateRoot)) throw new NodeError('FFMPEG_MISSING', REPAIR);
  const p = platform === 'win32' ? path.win32 : path.posix;
  const norm = (value) => (platform === 'win32' ? String(value) : String(value).replace(/\\/g, '/'));
  const exe = platform === 'win32' ? '.exe' : '';
  const bases = [nodeDir ? norm(nodeDir) : '', stateRoot ? p.join(norm(stateRoot), 'tools') : ''].filter(Boolean);
  for (const base of bases) {
    const dir = p.join(base, 'whisper', target);
    const whisper = p.join(dir, 'whisper-cli' + exe);
    if (exists(whisper)) return { whisper, dir };
  }
  throw new NodeError('FFMPEG_MISSING', REPAIR);
}

module.exports = { resolveWhisper, REPAIR, TARGETS };
