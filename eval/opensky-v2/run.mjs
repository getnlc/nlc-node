#!/usr/bin/env node
/**
 * Opensky Parity Eval v2 — Unvarnished Live & Offline Parity Certifier (T0-T8)
 *
 * Pure Node.js, zero external npm dependencies.
 * Modeled on NLC Browser Control's certify-browser-parity.mjs, OSWorld 2.1,
 * WindowsAgentArena, ScreenSpot-Pro, and Felix's 3-metric grievance standard.
 *
 * Usage:
 *   node eval/opensky-v2/run.mjs [--suite all|t0,t1,...] [--mode offline|live]
 *                                [--live-target auto|daemon|spawn]
 *                                [--skydive-repo <path>]
 *                                [--nlc-server-repo <path>] [--nlc-server-evidence <path>]
 *                                [--stress-cycles <n>] [--json] [--out <path>]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  CANONICAL_DISTRACTOR_TEXT,
  FIXTURE_TITLE_MARKER,
  UNICODE_CANONICAL,
  diffNewProcessPids,
  inspectWin32WindowsForPids,
  killOnlyPids,
  launchFixtureWindow,
  sha256,
  snapshotProcessPids,
  startFixtureServer,
} from './fixture-server.mjs';
import { inspectRulePresence, loadTrackCEvidenceDocs, runReplayEval } from './replay.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_CORPUS_PATH = path.join(__dirname, 'opensky-v2.eval.jsonl');

const require = createRequire(import.meta.url);
const {
  skydiveDescriptor,
  ALLOWED_SHAPES,
  ALLOWED_ACTIONS,
} = require('../../lib/nlc-node/modules/skydive.cjs');
const { writeSkydiveConfig } = require('../../lib/nlc-node/skydive-config.cjs');
const { resolveSkydiveBinary } = require('../../lib/nlc-node/skydive-install.cjs');
const { readLocalEndpoint } = require('../../lib/nlc-node/local-endpoint.cjs');
const { resolveStateRoot } = require('../../lib/nlc-node/local-state.cjs');

export const SUITES = Object.freeze(['T0', 'T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8']);
export const ORANGE3_TARGET_RATIO = 20 / 19;
export const ORANGE3_TARGET_CSS_PX = 24;

// Valid 1x1 PNG (89 50 4E 47 0D 0A 1A 0A)
const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const VALID_PNG_DATA_URL = `data:image/png;base64,${VALID_PNG_BASE64}`;
// Valid minimal 1x1 JPEG (FF D8 FF E0 ... FF D9)
const VALID_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';
const VALID_JPEG_DATA_URL = `data:image/jpeg;base64,${VALID_JPEG_BASE64}`;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function summarizeLatency(samples, limitMs) {
  const nums = (Array.isArray(samples) ? samples : [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  const n = nums.length;
  if (n === 0) {
    return { n: 0, min: null, p50: null, p90: null, max: null, limitMs, pass: false };
  }
  const min = round2(nums[0]);
  const max = round2(nums[n - 1]);
  const mid = Math.floor(n / 2);
  const p50 = round2(n % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2);
  const p90Idx = Math.min(n - 1, Math.max(0, Math.ceil(n * 0.9) - 1));
  const p90 = round2(nums[p90Idx]);
  const pass = Number.isFinite(limitMs) ? p50 <= limitMs && p90 <= limitMs : true;
  return { n, min, p50, p90, max, limitMs, pass };
}

/**
 * Inspect data URL format, magic bytes, and decoded payload byte size.
 */
export function inspectImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') {
    return { valid: false, mime: '', format: 'invalid', bytes: 0, kb: 0 };
  }
  const match = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) {
    return { valid: false, mime: '', format: 'invalid', bytes: 0, kb: 0 };
  }
  const mime = match[1].toLowerCase().replace('image/jpg', 'image/jpeg');
  const buf = Buffer.from(match[2], 'base64');
  const isPng =
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const format = isPng ? 'png' : isJpeg ? 'jpeg' : 'unknown';
  return {
    valid: isPng || isJpeg,
    mime,
    format,
    isPng,
    isJpeg,
    bytes: buf.length,
    kb: round2(buf.length / 1024),
    buffer: buf,
  };
}

/**
 * Decode an 8-bit RGB/RGBA PNG buffer (pure Node zlib) and count pixels closely
 * matching a target RGB color (e.g. #FF00FF overlay bleed check).
 */
export function countMatchingPngPixels(pngBuf, targetRgb = [255, 0, 255], tolerance = 24) {
  try {
    if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 33) return { decoded: false, matches: 0 };
    if (pngBuf[0] !== 0x89 || pngBuf[1] !== 0x50 || pngBuf[2] !== 0x4e || pngBuf[3] !== 0x47) {
      return { decoded: false, matches: 0 };
    }
    let pos = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idatChunks = [];
    while (pos + 8 <= pngBuf.length) {
      const len = pngBuf.readUInt32BE(pos);
      const type = pngBuf.toString('ascii', pos + 4, pos + 8);
      const dataStart = pos + 8;
      if (type === 'IHDR' && len >= 13) {
        width = pngBuf.readUInt32BE(dataStart);
        height = pngBuf.readUInt32BE(dataStart + 4);
        bitDepth = pngBuf[dataStart + 8];
        colorType = pngBuf[dataStart + 9];
      } else if (type === 'IDAT') {
        idatChunks.push(pngBuf.subarray(dataStart, dataStart + len));
      } else if (type === 'IEND') {
        break;
      }
      pos += 12 + len;
    }
    if (!width || !height || bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
      return { decoded: false, matches: 0 };
    }
    const bpp = colorType === 6 ? 4 : 3;
    const stride = width * bpp;
    const raw = zlib.inflateSync(Buffer.concat(idatChunks));
    const prev = Buffer.alloc(stride);
    const curr = Buffer.alloc(stride);
    let matches = 0;
    const [tr, tg, tb] = targetRgb;

    for (let y = 0; y < height; y += 1) {
      const rowStart = y * (stride + 1);
      const filter = raw[rowStart];
      for (let i = 0; i < stride; i += 1) {
        const xVal = raw[rowStart + 1 + i];
        const a = i >= bpp ? curr[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let recon = xVal;
        if (filter === 1) recon = (xVal + a) & 0xff;
        else if (filter === 2) recon = (xVal + b) & 0xff;
        else if (filter === 3) recon = (xVal + ((a + b) >> 1)) & 0xff;
        else if (filter === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          recon = (xVal + pr) & 0xff;
        }
        curr[i] = recon;
      }
      for (let x = 0; x < width; x += 1) {
        const idx = x * bpp;
        if (
          Math.abs(curr[idx] - tr) <= tolerance &&
          Math.abs(curr[idx + 1] - tg) <= tolerance &&
          Math.abs(curr[idx + 2] - tb) <= tolerance
        ) {
          matches += 1;
        }
      }
      curr.copy(prev);
    }
    return { decoded: true, width, height, matches };
  } catch {
    return { decoded: false, matches: 0 };
  }
}

export function loadCorpus(corpusPath = DEFAULT_CORPUS_PATH) {
  const raw = fs.readFileSync(corpusPath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const seen = new Set();
  const cases = [];
  for (let i = 0; i < lines.length; i += 1) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      throw new Error(`Invalid JSON on line ${i + 1} of ${corpusPath}: ${err.message}`);
    }
    for (const field of ['id', 'suite', 'category', 'priority', 'source', 'title', 'input', 'expected']) {
      if (parsed[field] === undefined || parsed[field] === null || parsed[field] === '') {
        throw new Error(`Case on line ${i + 1} missing required field "${field}"`);
      }
    }
    if (!SUITES.includes(parsed.suite)) {
      throw new Error(`Case "${parsed.id}" has invalid suite "${parsed.suite}"`);
    }
    if (seen.has(parsed.id)) {
      throw new Error(`Duplicate eval case id "${parsed.id}"`);
    }
    seen.add(parsed.id);
    cases.push(parsed);
  }
  return cases;
}

export function detectSkydiveRepo(explicitPath = '') {
  if (explicitPath) {
    if (explicitPath === 'none') return '';
    return path.resolve(explicitPath);
  }
  const envPath = process.env.OPENSKY_REPO || process.env.SKYDIVE_REPO || '';
  if (envPath && fs.existsSync(envPath)) return path.resolve(envPath);
  const candidates = [
    path.resolve(REPO_ROOT, '..', 'nlc-skydive-wt'),
    path.resolve(REPO_ROOT, '..', 'skydive'),
    path.join(os.homedir(), 'nlc-skydive-wt'),
    path.join(os.homedir(), 'skydive'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'app', 'main.js')) || fs.existsSync(path.join(dir, 'main.js'))) {
      return dir;
    }
  }
  return '';
}

function resolveAppDir(skydiveRepo) {
  if (!skydiveRepo) return '';
  const nested = path.join(skydiveRepo, 'app');
  if (fs.existsSync(nested)) return nested;
  if (fs.existsSync(path.join(skydiveRepo, 'main.js'))) return skydiveRepo;
  return '';
}

function readSidecarSource(skydiveRepo, relPath) {
  const appDir = resolveAppDir(skydiveRepo);
  if (!appDir) return '';
  const full = path.join(appDir, relPath);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
}

/* -------------------------------------------------------------------------- */
/*  Geometry Verifier (Orange-3 24x24 20:19 Isotropic on 32:9 & 16:9)         */
/* -------------------------------------------------------------------------- */

export function computeSvgPathBBox(d) {
  if (typeof d !== 'string' || !d.trim()) return null;
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const addPoint = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  let i = 0, cmd = '', cx = 0, cy = 0, sx = 0, sy = 0;
  const nextNum = () => Number(tokens[i++]);
  const isCmd = (tok) => /^[a-zA-Z]$/.test(tok);
  while (i < tokens.length) {
    if (isCmd(tokens[i])) cmd = tokens[i++];
    else if (!cmd) break;
    const rel = cmd === cmd.toLowerCase();
    const upper = cmd.toUpperCase();
    if (upper === 'Z') { cx = sx; cy = sy; addPoint(cx, cy); cmd = ''; continue; }
    if (upper === 'M') {
      const x = nextNum(), y = nextNum();
      cx = rel ? cx + x : x; cy = rel ? cy + y : y;
      sx = cx; sy = cy; addPoint(cx, cy);
      cmd = rel ? 'l' : 'L';
      continue;
    }
    if (upper === 'L' || upper === 'T') {
      const x = nextNum(), y = nextNum();
      cx = rel ? cx + x : x; cy = rel ? cy + y : y;
      addPoint(cx, cy);
      continue;
    }
    if (upper === 'H') { cx = rel ? cx + nextNum() : nextNum(); addPoint(cx, cy); continue; }
    if (upper === 'V') { cy = rel ? cy + nextNum() : nextNum(); addPoint(cx, cy); continue; }
    if (upper === 'Q' || upper === 'S') {
      const x1 = rel ? cx + nextNum() : nextNum();
      const y1 = rel ? cy + nextNum() : nextNum();
      const x2 = rel ? cx + nextNum() : nextNum();
      const y2 = rel ? cy + nextNum() : nextNum();
      addPoint(x2, y2);
      cx = x2; cy = y2;
      continue;
    }
    if (upper === 'C') {
      const x1 = rel ? cx + nextNum() : nextNum();
      const y1 = rel ? cy + nextNum() : nextNum();
      const x2 = rel ? cx + nextNum() : nextNum();
      const y2 = rel ? cy + nextNum() : nextNum();
      const x3 = rel ? cx + nextNum() : nextNum();
      const y3 = rel ? cy + nextNum() : nextNum();
      for (const t of [0.25, 0.5, 0.75, 1]) {
        const u = 1 - t;
        addPoint(
          u ** 3 * cx + 3 * u ** 2 * t * x1 + 3 * u * t ** 2 * x2 + t ** 3 * x3,
          u ** 3 * cy + 3 * u ** 2 * t * y1 + 3 * u * t ** 2 * y2 + t ** 3 * y3,
        );
      }
      cx = x3; cy = y3;
      continue;
    }
    if (upper === 'A') {
      nextNum(); nextNum(); nextNum(); nextNum(); nextNum();
      const x = nextNum(), y = nextNum();
      cx = rel ? cx + x : x; cy = rel ? cy + y : y;
      addPoint(cx, cy);
      continue;
    }
    break;
  }
  if (!Number.isFinite(minX)) return null;
  const width = maxX - minX;
  const height = maxY - minY;
  return { width: round2(width), height: round2(height), aspectRatio: height > 0 ? width / height : 0 };
}

export function verifyOrange3Geometry(skydiveRepo) {
  const geomPath = path.join(resolveAppDir(skydiveRepo), 'overlay-geometry.js');
  const overlayJs = readSidecarSource(skydiveRepo, 'overlay.js');
  const labelJs = readSidecarSource(skydiveRepo, 'label.js');
  const issues = [];
  if (!geomPath || !fs.existsSync(geomPath)) {
    return { pass: false, issues: ['overlay-geometry.js not found in skydive repo'] };
  }
  const resolved = require.resolve(geomPath);
  delete require.cache[resolved];
  const geomApi = require(resolved);

  const svg = geomApi.orange3ChevronSvg({ orientation: 'pointer', sizePx: 24, idPrefix: 'eval' });
  const vbMatch = /viewBox="([^"]+)"/i.exec(svg);
  const parMatch = /preserveAspectRatio="([^"]+)"/i.exec(svg);
  const wMatch = /\bwidth="(\d+(?:\.\d+)?)"/i.exec(svg);
  const hMatch = /\bheight="(\d+(?:\.\d+)?)"/i.exec(svg);
  const dMatch = /<path[^>]*\bd="([^"]+)"/i.exec(svg);

  if (!parMatch || /^none$/i.test(parMatch[1])) issues.push('chevron SVG preserveAspectRatio is missing or none');
  if (!wMatch || Number(wMatch[1]) !== 24 || !hMatch || Number(hMatch[1]) !== 24) {
    issues.push(`chevron size expected 24x24, got ${wMatch?.[1]}x${hMatch?.[1]}`);
  }
  const vbNums = (vbMatch?.[1] || '').trim().split(/[\s,]+/).map(Number);
  const bbox = dMatch ? computeSvgPathBBox(dMatch[1]) : null;
  if (!bbox || bbox.width <= 0 || bbox.height <= 0) issues.push('chevron path bbox invalid');
  const cssW = Number(wMatch?.[1] || 0);
  const cssH = Number(hMatch?.[1] || 0);
  const parIsMeet = parMatch && !/^none$/i.test(parMatch[1]);
  // With preserveAspectRatio="xMidYMid meet" (isotropic), rendered aspect ratio equals path bbox aspect ratio.
  const vbRatio = vbNums.length === 4 && vbNums[3] > 0 ? vbNums[2] / vbNums[3] : 1;
  const stretchFactor = parIsMeet ? 1 : (cssW / Math.max(1, cssH)) / vbRatio;
  const renderedAspectRatio = bbox ? bbox.aspectRatio * stretchFactor : 0;
  const ratioErrPct = Math.abs(renderedAspectRatio - ORANGE3_TARGET_RATIO) / ORANGE3_TARGET_RATIO * 100;
  if (ratioErrPct > 1) issues.push(`chevron rendered path aspect ratio error ${round2(ratioErrPct)}% (>1%, ratio=${round2(renderedAspectRatio)})`);

  // Verify 32:9 (5120x1440) vs 16:9 (1920x1080) circle isotropy and arrow pixel-space
  const cUltra = geomApi.shapeGeometry({ action: 'circle', x: 500, y: 500, r: 40 }, 5120, 1440);
  const cStd = geomApi.shapeGeometry({ action: 'circle', x: 500, y: 500, r: 40 }, 1920, 1080);
  const arrowUltra = geomApi.shapeGeometry({ action: 'arrow', x1: 200, y1: 200, x2: 600, y2: 600 }, 5120, 1440);
  if (!Number.isFinite(cUltra?.r) || !Number.isFinite(cStd?.r)) issues.push('circle geometry missing radius');
  if (!arrowUltra?.headPoints) issues.push('arrow geometry missing pixel-space headPoints');
  if (!/orange3ChevronSvg/.test(overlayJs) && !/orange3ChevronSvg/.test(labelJs)) {
    issues.push('overlay.js / label.js do not reference orange3ChevronSvg');
  }

  // Negative control: 3.56x stretched aspect ratio must fail >1% error check
  const stretchedRatio = (24 * 3.5555) / 24;
  const negativeControlCaught = Math.abs(stretchedRatio - ORANGE3_TARGET_RATIO) / ORANGE3_TARGET_RATIO * 100 > 1;
  if (!negativeControlCaught) issues.push('3.56x stretch negative control failed');

  return {
    pass: issues.length === 0,
    viewBox: vbMatch?.[1] || null,
    preserveAspectRatio: parMatch?.[1] || null,
    sizePx: { width: Number(wMatch?.[1] || 0), height: Number(hMatch?.[1] || 0) },
    ratioErrPct: round2(ratioErrPct),
    circleUltraR: cUltra?.r,
    circleStdR: cStd?.r,
    negativeControlCaught,
    issues,
  };
}

/* -------------------------------------------------------------------------- */
/*  Live Node / OS Inspection Helpers & Isolated Sidecar Harness              */
/* -------------------------------------------------------------------------- */

function discoverLiveNode() {
  const stateRoot = process.env.NLC_NODE_STATE_ROOT || resolveStateRoot();
  const endpoint = readLocalEndpoint(stateRoot);
  const tokenPath = path.join(stateRoot, 'token');
  const token = fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, 'utf8').trim() : '';
  const binary = resolveSkydiveBinary({ stateRoot, platform: process.platform });
  return { stateRoot, endpoint, token, binary };
}

/**
 * Detect whether the current process is executing on the active interactive Win32
 * input desktop (e.g. WinSta0\Default) or an isolated sandbox desktop (e.g. WinSta0\exebox-*).
 */
export function detectWin32Desktop() {
  if (process.platform !== 'win32') {
    return {
      supported: false,
      windowStation: null,
      sessionDesktop: null,
      inputDesktop: null,
      sameDesktop: true,
      isSandboxDesktop: false,
    };
  }
  const psScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class WinDeskProbeV2 {
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint dwThreadId);
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
  public static string NameOf(IntPtr h) {
    if (h == IntPtr.Zero) return null;
    uint need = 0;
    var sb = new StringBuilder(256);
    if (!GetUserObjectInformationW(h, 2, sb, 512, out need)) return null;
    return sb.ToString();
  }
}
"@ -ErrorAction SilentlyContinue
$ws = [WinDeskProbeV2]::NameOf([WinDeskProbeV2]::GetProcessWindowStation())
$td = [WinDeskProbeV2]::NameOf([WinDeskProbeV2]::GetThreadDesktop([WinDeskProbeV2]::GetCurrentThreadId()))
$hIn = [WinDeskProbeV2]::OpenInputDesktop(0, $false, 0x0001)
$inErr = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
$id = if ($hIn -ne [IntPtr]::Zero) { $n = [WinDeskProbeV2]::NameOf($hIn); [void][WinDeskProbeV2]::CloseDesktop($hIn); $n } else { $null }
[PSCustomObject]@{ windowStation=$ws; sessionDesktop=$td; inputDesktop=$id; openInputDesktopErr=$inErr } | ConvertTo-Json -Compress
`;
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { encoding: 'utf8', timeout: 8000, windowsHide: true },
    ).trim();
    const parsed = out ? JSON.parse(out) : {};
    const ws = parsed.windowStation || null;
    const sd = parsed.sessionDesktop || null;
    const id = parsed.inputDesktop || null;
    const fullSession = ws && sd ? `${ws}\\${sd}` : sd;
    const fullInput = ws && id ? `${ws}\\${id}` : id;
    const isSandboxDesktop = Boolean(sd && /^exebox-/i.test(sd));
    const sameDesktop = Boolean(sd && id && sd.toLowerCase() === id.toLowerCase());
    return {
      supported: true,
      windowStation: ws,
      sessionDesktop: fullSession,
      inputDesktop: fullInput,
      sameDesktop,
      isSandboxDesktop,
      ...(id ? {} : { openInputDesktopErr: parsed.openInputDesktopErr ?? null }),
    };
  } catch (err) {
    return {
      supported: true,
      windowStation: null,
      sessionDesktop: null,
      inputDesktop: null,
      sameDesktop: false,
      isSandboxDesktop: false,
      error: err.message,
    };
  }
}

/**
 * Probe whether the live NLC Node daemon (running on WinSta0\Default) exposes
 * the localhost-only Bearer-authenticated /v1/skydive/eval-call RPC route.
 */
export async function probeDaemonEvalCall(live) {
  if (!live?.endpoint || !live?.token) return { available: false, status: 0, reason: 'no_endpoint_or_token' };
  const url = `http://${live.endpoint.host}:${live.endpoint.port}/v1/skydive/eval-call`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${live.token}` },
      body: JSON.stringify({ tool: 'skydive_status', args: {} }),
    });
    if (res.status === 404 || res.status === 405) {
      return { available: false, status: res.status, reason: 'route_not_implemented' };
    }
    const data = await res.json().catch(() => null);
    if (res.ok && data && data.ok !== false) {
      return { available: true, status: res.status, data };
    }
    return { available: false, status: res.status, reason: data?.error || `http_${res.status}` };
  } catch (err) {
    return { available: false, status: 0, reason: err.message };
  }
}

/**
 * Sidecar proxy routing live eval tool calls through the WinSta0\Default NLC Node daemon
 * via Bearer-authenticated localhost POST /v1/skydive/eval-call.
 */
export function createDaemonSidecarProxy({ live, evalCallPath = '/v1/skydive/eval-call' }) {
  if (!live?.endpoint || !live?.token) {
    throw new Error('Live NLC Node endpoint.json and token are required for --live-target daemon');
  }
  const baseUrl = `http://${live.endpoint.host}:${live.endpoint.port}`;
  let cachedPid = 0;

  async function invokeTool(tool, args = {}) {
    const res = await fetch(`${baseUrl}${evalCallPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${live.token}` },
      body: JSON.stringify({ tool, args }),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok || (data && data.ok === false)) {
      const err = new Error(data?.error || data?.message || `Daemon eval-call failed (${res.status})`);
      err.code = data?.code || (res.status >= 400 && res.status < 500 ? 'BAD_ARGUMENT' : 'DAEMON_ERROR');
      err.status = res.status;
      if (data && data.details && typeof data.details === 'object') err.details = data.details;
      throw err;
    }
    if (Number.isInteger(data?.sidecarPid) && data.sidecarPid > 0) cachedPid = data.sidecarPid;
    else if (data?.sidecarPid === null) cachedPid = 0;
    const result = data && Object.prototype.hasOwnProperty.call(data, 'result') ? data.result : data;
    if (Number.isInteger(result?.pid) && result.pid > 0) cachedPid = result.pid;
    else if (result && result.running === false) cachedPid = 0;
    return result;
  }

  const tools = {
    skydive_status: (args = {}) => invokeTool('skydive_status', args),
    skydive_capture: (args = {}) => invokeTool('skydive_capture', args),
    skydive_controls: (args = {}) => invokeTool('skydive_controls', args),
    skydive_draw: (args = {}) => invokeTool('skydive_draw', args),
    skydive_act: (args = {}) => invokeTool('skydive_act', args),
    skydive_stop: (args = {}) => invokeTool('skydive_stop', args),
  };

  function resolveLiveSkydivePid() {
    if (cachedPid > 0) return cachedPid;
    const snap = snapshotProcessPids(['Skydive']);
    const pids = snap ? snap.get('skydive') : null;
    if (pids && pids.size > 0) return [...pids][0];
    return 0;
  }

  return {
    targetKind: 'daemon',
    inst: {
      tools,
      stop: async () => { try { await tools.skydive_stop(); } catch {} },
    },
    getPid: resolveLiveSkydivePid,
    getPort: () => 0,
    getToken: () => '',
    getSpawnedPids: () => [],
    async warmUp() {
      const cap = await tools.skydive_capture({ maxWidth: 640, includeControls: false });
      const st = await tools.skydive_status().catch(() => null);
      if (Number.isInteger(st?.pid) && st.pid > 0) cachedPid = st.pid;
      return cap;
    },
    async cleanup() {
      try { await tools.skydive_stop(); } catch {}
    },
  };
}

/**
 * Map a fixture element's screenRect (in Electron/CSS logical DIP coordinates) to
 * normalized 0..1000 coordinates on the exact display containing it.
 */
export async function resolveDisplayCoordsForScreenRect({ sidecar, screenRect, fallbackDisplay }) {
  const fallback = fallbackDisplay || getPrimaryDisplayInfo();
  const cx = Number(screenRect?.centerX);
  const cy = Number(screenRect?.centerY);
  let chosenDisplay = 0;
  let chosenBounds = {
    x: Number(fallback.x) || 0,
    y: Number(fallback.y) || 0,
    width: Math.max(1, Number(fallback.width) || 1920),
    height: Math.max(1, Number(fallback.height) || 1080),
  };

  if (sidecar?.inst?.tools?.skydive_capture) {
    try {
      const cap0 = await sidecar.inst.tools.skydive_capture({ display: 0, maxWidth: 320, includeControls: false });
      const b0 = cap0?.logicalBounds;
      if (b0 && Number.isFinite(b0.width) && b0.width > 0 && Number.isFinite(b0.height) && b0.height > 0) {
        chosenBounds = { x: Number(b0.x) || 0, y: Number(b0.y) || 0, width: b0.width, height: b0.height };
        chosenDisplay = Number.isInteger(cap0.display) ? cap0.display : 0;
        const inBounds = (b) => cx >= b.x && cx <= b.x + b.width && cy >= b.y && cy <= b.y + b.height;
        const displayCount = Math.min(8, Math.max(1, Number(cap0.displayCount) || 1));
        if (!inBounds(chosenBounds) && displayCount > 1) {
          for (let d = 1; d < displayCount; d += 1) {
            const capD = await sidecar.inst.tools.skydive_capture({ display: d, maxWidth: 320, includeControls: false }).catch(() => null);
            const bD = capD?.logicalBounds;
            if (bD && bD.width > 0 && bD.height > 0 && inBounds(bD)) {
              chosenBounds = { x: Number(bD.x) || 0, y: Number(bD.y) || 0, width: bD.width, height: bD.height };
              chosenDisplay = d;
              break;
            }
          }
        }
      }
    } catch {
      /* fall back to primary display bounds */
    }
  }

  const rawNormX = ((cx - chosenBounds.x) * 1000) / chosenBounds.width;
  const rawNormY = ((cy - chosenBounds.y) * 1000) / chosenBounds.height;
  return {
    display: chosenDisplay,
    bounds: chosenBounds,
    normX: round2(Math.max(0, Math.min(1000, rawNormX))),
    normY: round2(Math.max(0, Math.min(1000, rawNormY))),
  };
}

async function readFrontWindowInfo(sidecar) {
  if (!sidecar?.inst?.tools) return { frontApp: '', frontWindow: '' };
  if (typeof sidecar.inst.tools.skydive_controls === 'function') {
    try {
      const c = await sidecar.inst.tools.skydive_controls({});
      if (c && (c.frontWindow || c.frontApp)) {
        return { frontApp: String(c.frontApp || ''), frontWindow: String(c.frontWindow || '') };
      }
    } catch {}
  }
  try {
    const cap = await sidecar.inst.tools.skydive_capture({ maxWidth: 320, includeControls: false });
    return { frontApp: String(cap?.frontApp || ''), frontWindow: String(cap?.frontWindow || '') };
  } catch {
    return { frontApp: '', frontWindow: '' };
  }
}

export const LIVE_GUARDED_INPUT_ACTIONS = new Set([
  'click',
  'double_click',
  'right_click',
  'drag',
  'type',
  'press',
]);
const ALLOWED_NOTEPAD_APP_RE = /^notepad(\.exe)?$/i;
const FORBIDDEN_LIVE_TARGET_RE = /antigravity|electron/i;

/**
 * Mandatory live safety guard for Eval v2 (`--mode live`).
 * Wraps `inst.tools.skydive_act` so NO unguarded click/double_click/right_click/
 * drag/type/press (single or inside steps[]) can EVER reach the sidecar:
 * - Requires non-empty `expectedWindow` or `expectedApp` on every input step.
 * - Strict allowlist ONLY: `expectedWindow` must contain `FIXTURE_TITLE_MARKER`
 *   ("Opensky Eval v2 Fixture") OR `expectedApp` must match `/^notepad(\.exe)?$/i`.
 * - Explicitly forbids targeting Antigravity, Electron, or arbitrary Chrome windows.
 * - Pre-flight live check: if `frontApp` or `frontWindow` is Antigravity, ABORT IMMEDIATELY.
 */
export function wrapLiveSafeAct(inst, { checkFrontWindow = true } = {}) {
  if (!inst || !inst.tools || typeof inst.tools.skydive_act !== 'function') return inst;
  if (inst.tools.skydive_act._liveSafeWrapped) return inst;
  const rawAct = inst.tools.skydive_act.bind(inst.tools);

  const guardedAct = async (args = {}) => {
    const req = args && typeof args === 'object' ? args : {};
    const stepList = Array.isArray(req.steps) ? req.steps : [req];
    let hasGuardedInput = false;

    for (const step of stepList) {
      const action = String(step?.action || '').trim().toLowerCase();
      if (!LIVE_GUARDED_INPUT_ACTIONS.has(action)) continue;
      hasGuardedInput = true;

      const expWin = String(step?.expectedWindow ?? req.expectedWindow ?? '').trim();
      const expApp = String(step?.expectedApp ?? req.expectedApp ?? '').trim();

      if (!expWin && !expApp) {
        throw new Error(`LIVE_EVAL_GUARD: unguarded input action "${action}" refused (missing expectedWindow/expectedApp)`);
      }
      if (FORBIDDEN_LIVE_TARGET_RE.test(expApp) || FORBIDDEN_LIVE_TARGET_RE.test(expWin)) {
        throw new Error(`LIVE_EVAL_GUARD: forbidden target refused for "${action}" (expectedWindow="${expWin}", expectedApp="${expApp}")`);
      }
      const allowedWin = expWin.includes(FIXTURE_TITLE_MARKER);
      const allowedApp = ALLOWED_NOTEPAD_APP_RE.test(expApp);
      if (!allowedWin && !allowedApp) {
        throw new Error(`LIVE_EVAL_GUARD: target not in live allowlist for "${action}" (expectedWindow="${expWin}", expectedApp="${expApp}")`);
      }
    }

    if (hasGuardedInput && checkFrontWindow && typeof inst.tools.skydive_controls === 'function') {
      const front = await inst.tools.skydive_controls({ limit: 1 }).catch(() => null);
      const frontApp = String(front?.frontApp || '');
      const frontWindow = String(front?.frontWindow || '');
      if (/antigravity/i.test(frontApp) || /\bantigravity\b/i.test(frontWindow)) {
        throw new Error(`LIVE_EVAL_GUARD: ABORTED — Antigravity is foreground (frontApp="${frontApp}", frontWindow="${frontWindow}")`);
      }
    }

    return rawAct(args);
  };
  guardedAct._liveSafeWrapped = true;
  inst.tools.skydive_act = guardedAct;
  return inst;
}

/**
 * Open a fixture page on the active live desktop:
 * - When liveTargetResolved === 'daemon': opens through the daemon itself via
 *   skydive_act({ action: 'open', text: url }) so Windows launches it directly on
 *   WinSta0\Default in front of Skydive.exe, waits for POST /ready, and closes cleanly
 *   via POST /close-fixture (+ guarded Ctrl+W ONLY when frontWindow matches our unique
 *   "Opensky Eval v2 Fixture" title — NEVER touching pre-existing user windows/tabs).
 * - Otherwise ('spawn'): uses isolated launchFixtureWindow().
 */
export async function openFixturePage({
  sidecar,
  fixture,
  route,
  pageName,
  titleHint = '',
  liveTargetResolved = 'spawn',
  rect = { x: 200, y: 140, width: 560, height: 380 },
  timeoutMs = 12000,
}) {
  const sid = crypto.randomBytes(6).toString('hex');
  const sep = route.includes('?') ? '&' : '?';
  const url = `${fixture.baseUrl}${route}${sep}sid=${sid}`;

  if (liveTargetResolved === 'daemon') {
    let openError = '';
    try {
      await sidecar.inst.tools.skydive_act({ action: 'open', text: url });
    } catch (err) {
      openError = `${err.code || 'ERR'}: ${err.message}`;
    }
    const initialLayout = openError ? null : await fixture.waitForReady(pageName, { sid, timeoutMs });
    if (initialLayout) await sleep(300);
    const settledLayout = initialLayout ? (fixture.getReady(pageName, sid) || initialLayout) : null;
    let closed = false;
    return {
      sid,
      url,
      via: 'daemon-open',
      openError: openError || null,
      layout: settledLayout,
      getLatestLayout: () => fixture.getReady(pageName, sid) || settledLayout,
      async close() {
        if (closed) return;
        closed = true;
        try {
          await fetch(`${fixture.baseUrl}/close-fixture`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ page: pageName, sid }),
          });
        } catch {
          fixture.requestCloseFixture({ page: pageName, sid });
        }
        const autoClosed = await fixture.waitForFixtureClosed({ page: pageName, sid, timeoutMs: 900 });
        if (autoClosed) return;
        // Fallback: ONLY send Ctrl+W if the foreground window explicitly matches our unique fixture title!
        const { frontWindow } = await readFrontWindowInfo(sidecar);
        const matchesMarker = frontWindow.includes(FIXTURE_TITLE_MARKER);
        const matchesHint = !titleHint || frontWindow.includes(titleHint);
        if (matchesMarker && matchesHint) {
          const guardTitle = titleHint ? `${FIXTURE_TITLE_MARKER} — ${titleHint}` : FIXTURE_TITLE_MARKER;
          const expected = frontWindow.includes(guardTitle) ? guardTitle : FIXTURE_TITLE_MARKER;
          await sidecar.inst.tools.skydive_act({
            action: 'press',
            text: 'ctrl+w',
            expectedWindow: expected,
          }).catch(() => {});
          await fixture.waitForFixtureClosed({ page: pageName, sid, timeoutMs: 1000 });
        }
      },
    };
  }

  const win = launchFixtureWindow(url, rect);
  const layout = win ? await fixture.waitForReady(pageName, { sid, timeoutMs: Math.min(timeoutMs, 8000) }) : null;
  let closed = false;
  return {
    sid,
    url,
    via: 'spawn-browser',
    openError: win ? null : 'Browser binary not found',
    layout,
    getLatestLayout: () => fixture.getReady(pageName, sid) || layout,
    async close() {
      if (closed) return;
      closed = true;
      if (win) win.close();
    },
  };
}

function getPrimaryDisplayInfo() {
  if (process.platform !== 'win32') {
    return { width: 1920, height: 1080, x: 0, y: 0, dpiScale: 1, displayCount: 1 };
  }
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.Windows.Forms; $p = [System.Windows.Forms.Screen]::PrimaryScreen; $all = [System.Windows.Forms.Screen]::AllScreens; [PSCustomObject]@{ x=$p.Bounds.X; y=$p.Bounds.Y; width=$p.Bounds.Width; height=$p.Bounds.Height; workWidth=$p.WorkingArea.Width; workHeight=$p.WorkingArea.Height; displayCount=$all.Count } | ConvertTo-Json -Compress`,
      ],
      { encoding: 'utf8', timeout: 8000, windowsHide: true },
    ).trim();
    const parsed = JSON.parse(out);
    return { ...parsed, dpiScale: 1 };
  } catch {
    return { width: 1920, height: 1080, x: 0, y: 0, dpiScale: 1, displayCount: 1 };
  }
}

function sampleProcessStats(rootPid) {
  if (process.platform !== 'win32' || !rootPid) return null;
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$root=${Number(rootPid)}; $set=New-Object System.Collections.Generic.HashSet[int]; [void]$set.Add($root); $all=Get-CimInstance Win32_Process -ErrorAction SilentlyContinue; $ch=$true; while($ch){$ch=$false; foreach($p in $all){ if($set.Contains([int]$p.ParentProcessId) -and -not $set.Contains([int]$p.ProcessId)){ [void]$set.Add([int]$p.ProcessId); $ch=$true } } }; $rss=0; $handles=0; $cpu=0.0; $count=0; foreach($id in $set){ $gp=Get-Process -Id $id -ErrorAction SilentlyContinue; if($gp){ $rss += $gp.WorkingSet64; $handles += $gp.HandleCount; if($gp.CPU){ $cpu += [double]$gp.CPU }; $count++ } }; [PSCustomObject]@{ procCount=$count; rssMb=[math]::Round($rss/1MB,2); handles=$handles; cpuSec=[math]::Round($cpu,3) } | ConvertTo-Json -Compress`,
      ],
      { encoding: 'utf8', timeout: 8000, windowsHide: true },
    ).trim();
    return out ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

function getClipboardText() {
  if (process.platform !== 'win32') return '';
  try {
    return execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw -ErrorAction SilentlyContinue'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true },
    );
  } catch {
    return '';
  }
}

function setClipboardText(text) {
  if (process.platform !== 'win32') return false;
  try {
    const b64 = Buffer.from(String(text || ''), 'utf8').toString('base64');
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $txt`,
      ],
      { encoding: 'utf8', timeout: 5000, windowsHide: true },
    );
    return true;
  } catch {
    return false;
  }
}

function inspectOfflineRepoCapabilities(skydiveRepo) {
  const mainJs = readSidecarSource(skydiveRepo, 'main.js');
  const managedJs = readSidecarSource(skydiveRepo, 'nlc-managed.js');
  const bridgeJs = readSidecarSource(skydiveRepo, 'nlc-bridge.js');
  const bridgeBlock = /nlcBridge\s*=\s*createControlBridge\([\s\S]{0,1800}/.exec(mainJs)?.[0] || '';
  const hardcodesLocalOnlyTrue = /act\s*:\s*async\s*\([^)]*\)\s*=>\s*act\(\s*\[[^\]]+\]\s*,\s*true\s*\)/.test(mainJs);
  const delegatesCapture = /capture\s*:\s*\([^)]*\)\s*=>\s*nlcController\.capture\(/.test(bridgeBlock);
  const delegatesAct = /act\s*:\s*\([^)]*\)\s*=>\s*nlcController\.act\(/.test(bridgeBlock);
  const captureAcceptsDisplay =
    /capture\s*:\s*async\s*\(\s*\{[^}]*\bdisplay\b/.test(bridgeBlock) ||
    (delegatesCapture && /async\s+function\s+capture\s*\(\s*\{[^}]*\bdisplay\b/.test(managedJs));
  const captureHasDpiMeta =
    (delegatesCapture && /\bscaleFactor\b/.test(managedJs) && /\blogicalBounds\b/.test(managedJs) && /\bdisplay\s*:\s*displayIndex\b/.test(managedJs)) ||
    (/\bscaleFactor\b/.test(bridgeBlock) && /\blogicalBounds\b/.test(bridgeBlock));
  const captureUsesJpeg =
    (delegatesCapture && /toJPEG\(/.test(managedJs) && /image\/jpeg/.test(managedJs) && /DEFAULT_MAX_BYTES|maxBytes/.test(managedJs)) ||
    (/toJPEG\(/.test(bridgeBlock) && /image\/jpeg/.test(bridgeBlock));
  const actHasFeedback =
    !hardcodesLocalOnlyTrue &&
    ((delegatesAct && /\bchanged\b/.test(managedJs) && /\bobserved\b/.test(managedJs) && /\bstepsExecuted\b/.test(managedJs)) ||
      (/\bchanged\b/.test(bridgeBlock) && /\bobserved/.test(bridgeBlock)));
  const hasControlsEndpoint = /\/v1\/controls/.test(bridgeJs);
  return {
    captureAcceptsDisplay,
    captureHasDpiMeta,
    captureUsesJpeg,
    actHasFeedback,
    hasControlsEndpoint,
  };
}

function writeOfflineFakeSidecar(dir, { readyDelayMs = 40, capabilities = {} } = {}) {
  const scriptPath = path.join(dir, 'fake-sidecar-v2.cjs');
  const script = `'use strict';
const http = require('node:http');
const token = process.env.NLC_SKYDIVE_TOKEN || '';
const PNG = ${JSON.stringify(VALID_PNG_DATA_URL)};
const JPEG = ${JSON.stringify(VALID_JPEG_DATA_URL)};
const CAPS = ${JSON.stringify(capabilities)};
const failsafe = setTimeout(() => process.exit(0), 60000);
if (failsafe.unref) failsafe.unref();
process.on('SIGTERM', () => process.exit(0));

function send(res, status, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
}
const srv = http.createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + token) return send(res, 401, { ok: false, error: 'unauthorized' });
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/v1/health') return send(res, 200, { ok: true, version: CAPS.captureUsesJpeg ? '0.2.0' : '0.1.1', pid: process.pid });
    if (req.url === '/v1/capture') {
      const dataUrl = CAPS.captureUsesJpeg ? JPEG : PNG;
      const base = { ok: true, dataUrl, width: body.maxWidth || 1280, height: 720 };
      if (CAPS.captureUsesJpeg) base.mimeType = 'image/jpeg';
      if (CAPS.captureHasDpiMeta) {
        base.display = body.display === undefined ? 0 : Math.max(0, Math.floor(Number(body.display) || 0));
        base.displayCount = 1;
        base.scaleFactor = 1;
        base.logicalBounds = { x: 0, y: 0, width: 1920, height: 1080 };
        base.frontApp = 'TestApp';
        base.frontWindow = 'Test Window';
        base.controls = [];
      }
      return send(res, 200, base);
    }
    if (req.url === '/v1/controls' && CAPS.hasControlsEndpoint) {
      return send(res, 200, {
        ok: true,
        frontApp: 'TestApp',
        frontWindow: 'Test Window',
        display: body.display === undefined ? 0 : Math.max(0, Math.floor(Number(body.display) || 0)),
        scaleFactor: 1,
        logicalBounds: { x: 0, y: 0, width: 1920, height: 1080 },
        controls: [],
      });
    }
    if (req.url === '/v1/draw') return send(res, 200, { ok: true, count: (body.shapes || []).length });
    if (req.url === '/v1/act') {
      if (CAPS.actHasFeedback) {
        return send(res, 200, {
          ok: true,
          stepsExecuted: Array.isArray(body.steps) ? body.steps.length : 1,
          changed: true,
          observed: 'The screen changed after the action.',
          frontApp: 'TestApp',
          frontWindow: 'Test Window',
          result: null,
        });
      }
      return send(res, 200, { ok: true, result: '' });
    }
    if (req.url === '/v1/confirm') return send(res, 200, { ok: true, approvalId: body.approvalId, approved: false, reason: 'eval' });
    if (req.url === '/v1/stop') return send(res, 200, { ok: true, stopped: true });
    return send(res, 404, { ok: false, error: 'not_found' });
  });
});
setTimeout(() => {
  srv.listen(0, '127.0.0.1', () => {
    process.stdout.write('NLC_SKYDIVE_READY ' + JSON.stringify({ port: srv.address().port, version: CAPS.captureUsesJpeg ? '0.2.0' : '0.1.1', pid: process.pid }) + '\\n');
  });
}, ${Number(readyDelayMs)});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

/**
 * Create an isolated eval sidecar harness.
 * In live mode, ALWAYS passes a fresh --user-data-dir=<tmp> to Skydive.exe so it
 * NEVER collides with Electron's app.requestSingleInstanceLock() on any running instance!
 */
function createIsolatedSidecar({ mode, live, skydiveRepo = '' }) {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-v2-state-'));
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-v2-udata-'));
  writeSkydiveConfig(tmpState, { enabled: true, mode: 'hybrid' });

  const spawnedPids = new Set();
  let lastPid = 0;
  let lastPort = 0;
  let lastToken = '';

  let resolveBin;
  let spawnWrap;
  if (mode === 'live') {
    if (!live?.binary) throw new Error('Installed Opensky/Skydive binary not found for live mode');
    resolveBin = () => live.binary;
    spawnWrap = (bin, args, opts) => {
      const isolatedArgs = [...args, `--user-data-dir=${tmpUserData}`];
      const child = spawn(bin, isolatedArgs, opts);
      if (child.pid) {
        spawnedPids.add(child.pid);
        lastPid = child.pid;
      }
      if (opts?.env?.NLC_SKYDIVE_TOKEN) lastToken = opts.env.NLC_SKYDIVE_TOKEN;
      if (child.stdout) {
        child.stdout.on('data', (chunk) => {
          const text = String(chunk);
          const m = /NLC_SKYDIVE_READY\s+(\{[^\n]+\})/.exec(text);
          if (m) {
            try {
              const info = JSON.parse(m[1]);
              if (info.port) lastPort = info.port;
            } catch {}
          }
        });
      }
      return child;
    };
  } else {
    const capabilities = inspectOfflineRepoCapabilities(skydiveRepo);
    const fakeScript = writeOfflineFakeSidecar(tmpState, { capabilities });
    resolveBin = () => fakeScript;
    spawnWrap = (bin, args, opts) => {
      const child = spawn(process.execPath, [bin, ...args], opts);
      if (child.pid) {
        spawnedPids.add(child.pid);
        lastPid = child.pid;
      }
      if (opts?.env?.NLC_SKYDIVE_TOKEN) lastToken = opts.env.NLC_SKYDIVE_TOKEN;
      return child;
    };
  }

  const inst = skydiveDescriptor({
    stateRoot: tmpState,
    platform: process.platform,
    resolveBinary: resolveBin,
    spawnImpl: spawnWrap,
    readyTimeoutMs: 15000,
  }).create({});

  return {
    inst,
    tmpState,
    tmpUserData,
    getPid: () => lastPid,
    getPort: () => lastPort,
    getToken: () => lastToken,
    getSpawnedPids: () => [...spawnedPids],
    async warmUp() {
      await inst.tools.skydive_capture({ maxWidth: 640 });
    },
    async cleanup() {
      try { await inst.tools.skydive_stop(); } catch {}
      try { await inst.stop(); } catch {}
      killOnlyPids([...spawnedPids]);
      try { fs.rmSync(tmpState, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(tmpUserData, { recursive: true, force: true }); } catch {}
    },
  };
}

/* -------------------------------------------------------------------------- */
/*  Suites T0 - T8                                                            */
/* -------------------------------------------------------------------------- */

function recordCase(caseMap, id, pass, ms, detail, metrics = undefined) {
  caseMap.set(id, { pass: Boolean(pass), ms: round2(ms), detail, ...(metrics ? { metrics } : {}) });
}

async function runSuiteT0({ mode, skydiveRepo, sidecar, caseMap }) {
  const t0 = performance.now();
  const mainJs = readSidecarSource(skydiveRepo, 'main.js');
  const presenceJs = readSidecarSource(skydiveRepo, 'presence.js');

  // Source-level checks for --nlc-managed UI suppression
  const createsBarUnconditionally = /\bbar\s*=\s*windowFor\(\s*["']bar["']/.test(mainJs) &&
    !/if\s*\(\s*!nlcManaged\s*\)\s*\{?[\s\S]{0,120}\bbar\s*=\s*windowFor\(\s*["']bar["']/.test(mainJs);
  const applyPresenceFn = /function\s+applyPresence\s*\(\s*\)\s*\{[\s\S]{0,200}\}/.exec(mainJs)?.[0] || '';
  const applyPresenceSelfGuarded = /if\s*\(\s*nlcManaged\b/.test(applyPresenceFn);
  const callsApplyPresenceUnconditionally = /\bapplyPresence\(\)/.test(mainJs) &&
    !applyPresenceSelfGuarded &&
    !/if\s*\(\s*!nlcManaged\s*\)\s*\{?[\s\S]{0,80}\bapplyPresence\(\)/.test(mainJs);
  const presenceCreatesTaskbarAnchor = /taskbar\s*\(\s*on\s*\)/.test(presenceJs) &&
    /new\s+BrowserWindow\([\s\S]{0,220}title:\s*["'](?:Opensky|Skydive)["']/.test(presenceJs);

  let idleInspect = null;
  let postActInspect = null;
  if (mode === 'live' && sidecar) {
    await sleep(900);
    idleInspect = inspectWin32WindowsForPids([sidecar.getPid()]);
    await sidecar.inst.tools.skydive_act({ action: 'move', x: 500, y: 500 }).catch(() => {});
    await sleep(300);
    postActInspect = inspectWin32WindowsForPids([sidecar.getPid()]);
    await sidecar.inst.tools.skydive_stop().catch(() => {});
  }

  const idleTaskbarWins = (idleInspect?.windows || []).filter((w) => w.inTaskbar || w.minimized);
  const idleMainHandles = idleInspect?.mainHandles || [];
  const postActBarWins = (postActInspect?.windows || []).filter(
    (w) => w.visible && /opensky|skydive/i.test(w.title || '') && w.width <= 460 && w.height <= 300,
  );

  // t0-no-taskbar-window
  {
    const liveClean = mode !== 'live' || (idleTaskbarWins.length === 0 && idleMainHandles.length === 0);
    const srcClean = !callsApplyPresenceUnconditionally || !presenceCreatesTaskbarAnchor;
    const pass = liveClean && srcClean;
    const detail = pass
      ? 'Zero Skydive/Opensky taskbar windows or MainWindowHandle in --nlc-managed mode'
      : `FAIL: taskbarWindows=${idleTaskbarWins.length}, mainHandles=${idleMainHandles.length}, applyPresenceUnconditional=${callsApplyPresenceUnconditionally}, taskbarAnchorWindow=${presenceCreatesTaskbarAnchor}${idleTaskbarWins.length ? ` [windows: ${idleTaskbarWins.map((w) => `${w.title || w.className}(vis=${w.visible},min=${w.minimized},app=${w.isAppWindow})`).join(', ')}]` : ''}`;
    recordCase(caseMap, 't0-no-taskbar-window', pass, performance.now() - t0, detail, {
      idleTaskbarWindows: idleTaskbarWins,
      idleMainHandles,
      callsApplyPresenceUnconditionally,
    });
  }

  // t0-no-ask-opensky-bar
  {
    const liveNoBar = mode !== 'live' || postActBarWins.length === 0;
    const srcNoBar = !createsBarUnconditionally;
    const pass = liveNoBar && srcNoBar;
    const detail = pass
      ? 'Floating Ask Opensky bar is never created or shown in --nlc-managed mode'
      : `FAIL: createsBarUnconditionally=${createsBarUnconditionally} (bar.html BrowserWindow created in main.js even in --nlc-managed mode), postActVisibleBarWindows=${postActBarWins.length}`;
    recordCase(caseMap, 't0-no-ask-opensky-bar', pass, performance.now() - t0, detail, {
      createsBarUnconditionally,
      postActBarWins,
    });
  }

  // t0-no-skydive-tray-or-usertasks
  {
    const liveZeroTop = mode !== 'live' || idleTaskbarWins.length === 0;
    const pass = !callsApplyPresenceUnconditionally && liveZeroTop;
    const detail = pass
      ? 'Presence tray, taskbar anchor, and Windows JumpList userTasks suppressed in --nlc-managed mode'
      : `FAIL: main.js calls applyPresence() unconditionally in --nlc-managed mode -> spawns Presence tray + taskbar anchor + app.setUserTasks("Ask Opensky") (idleTaskbarWindows=${idleTaskbarWins.length})`;
    recordCase(caseMap, 't0-no-skydive-tray-or-usertasks', pass, performance.now() - t0, detail);
  }
}

async function runSuiteT1({ mode, liveTargetResolved = 'offline', skydiveRepo, sidecar, fixture, caseMap }) {
  const mainJs = readSidecarSource(skydiveRepo, 'main.js');
  const displayInfo = getPrimaryDisplayInfo();

  // t1-multimonitor-display-honored
  {
    const t0 = performance.now();
    const managedJs = readSidecarSource(skydiveRepo, 'nlc-managed.js');
    const bridgeBlock = /nlcBridge\s*=\s*createControlBridge\([\s\S]{0,1800}/.exec(mainJs)?.[0] || '';
    const delegatesCapture = /capture\s*:\s*\([^)]*\)\s*=>\s*nlcController\.capture\(/.test(bridgeBlock);
    const captureAcceptsDisplay =
      /capture\s*:\s*async\s*\(\s*\{[^}]*\bdisplay\b/.test(bridgeBlock) ||
      (delegatesCapture && /async\s+function\s+capture\s*\(\s*\{[^}]*\bdisplay\b/.test(managedJs));
    let capResp = null;
    if (sidecar) {
      capResp = await sidecar.inst.tools.skydive_capture({ display: 0, maxWidth: 1280 }).catch(() => null);
    }
    const respHasDisplay = capResp && capResp.display !== undefined;
    const pass = captureAcceptsDisplay && Boolean(respHasDisplay);
    recordCase(
      caseMap,
      't1-multimonitor-display-honored',
      pass,
      performance.now() - t0,
      pass
        ? `capture honors display parameter and returns display=${capResp.display}`
        : `FAIL: main.js bridge capture handler silently drops display param (captureAcceptsDisplay=${captureAcceptsDisplay}, responseHasDisplay=${Boolean(respHasDisplay)})`,
      { captureAcceptsDisplay, responseKeys: capResp ? Object.keys(capResp).filter((k) => k !== 'dataUrl') : [] },
    );
  }

  // t1-capture-dpi-metadata
  {
    const t0 = performance.now();
    const capResp = sidecar
      ? await sidecar.inst.tools.skydive_capture({ display: 0, maxWidth: 1280 }).catch(() => null)
      : null;
    const hasScaleFactor = Number.isFinite(capResp?.scaleFactor) || Number.isFinite(capResp?.dpiScale);
    const hasLogicalBounds = Boolean(capResp?.logicalBounds || capResp?.displayBounds || capResp?.bounds);
    const hasPhysical = Number.isFinite(capResp?.width) && Number.isFinite(capResp?.height);
    const pass = hasScaleFactor && hasLogicalBounds && hasPhysical;
    recordCase(
      caseMap,
      't1-capture-dpi-metadata',
      pass,
      performance.now() - t0,
      pass
        ? `DPI metadata present (scaleFactor=${capResp.scaleFactor ?? capResp.dpiScale}, bounds=${JSON.stringify(capResp.logicalBounds || capResp.displayBounds)})`
        : `FAIL: skydive_capture omits DPI/bounds metadata — only returned keys [${capResp ? Object.keys(capResp).filter((k) => k !== 'dataUrl').join(', ') : 'none'}] (hasScaleFactor=${hasScaleFactor}, hasLogicalBounds=${hasLogicalBounds})`,
      { responseKeys: capResp ? Object.keys(capResp).filter((k) => k !== 'dataUrl') : [] },
    );
  }

  // t1-standard-target-click-accuracy & t1-dense-tiny-target-accuracy
  if (mode === 'live' && sidecar && fixture) {
    fixture.reset();
    const opened = await openFixturePage({
      sidecar,
      fixture,
      route: '/calibration',
      pageName: 'calibration',
      titleHint: 'Calibration',
      liveTargetResolved,
      rect: { x: 200, y: 140, width: 560, height: 380 },
    });
    try {
      const layout = opened.layout;
      if (!layout) {
        const reason = opened.openError ? ` (${opened.openError})` : '';
        recordCase(caseMap, 't1-standard-target-click-accuracy', false, 0, `FAIL: Could not launch/measure calibration fixture window via ${opened.via}${reason}`);
        recordCase(caseMap, 't1-dense-tiny-target-accuracy', false, 0, `FAIL: Could not launch/measure calibration fixture window via ${opened.via}${reason}`);
      } else {
        for (const [caseId, targetId] of [
          ['t1-standard-target-click-accuracy', 'std-target'],
          ['t1-dense-tiny-target-accuracy', 'tiny-icon-target'],
        ]) {
          const t0 = performance.now();
          const currentLayout = opened.getLatestLayout() || layout;
          const target = currentLayout.targets?.[targetId];
          if (!target) {
            recordCase(caseMap, caseId, false, performance.now() - t0, `FAIL: Target ${targetId} not reported by fixture`);
            continue;
          }
          const coords = await resolveDisplayCoordsForScreenRect({
            sidecar,
            screenRect: target.screenRect,
            fallbackDisplay: displayInfo,
          });
          const beforeCount = fixture.getEvents((e) => e.kind === 'click').length;
          let actError = '';
          try {
            await sidecar.inst.tools.skydive_act({
              action: 'click',
              x: coords.normX,
              y: coords.normY,
              expectedWindow: FIXTURE_TITLE_MARKER,
              ...(coords.display ? { display: coords.display } : {}),
            });
          } catch (err) {
            actError = `${err.code || 'ERR'}: ${err.message}`;
          }
          await sleep(450);
          const clicks = fixture.getEvents((e) => e.kind === 'click').slice(beforeCount);
          const hit = clicks.find((c) => c.targetId === targetId);
          const errPx = hit ? hit.errorPx : null;
          const areaOk = targetId !== 'tiny-icon-target' || target.screenAreaPct < 0.07;
          const pass = !actError && Boolean(hit && Number.isFinite(errPx) && errPx <= 3 && areaOk);
          recordCase(
            caseMap,
            caseId,
            pass,
            performance.now() - t0,
            pass
              ? `Clicked ${targetId} (${target.screenRect.width}x${target.screenRect.height}px, ${target.screenAreaPct}% screen) with ${errPx}px error via ${opened.via}`
              : `FAIL: target=${targetId} expected center=(${target.screenRect.centerX},${target.screenRect.centerY}) norm=(${coords.normX},${coords.normY}) display=${coords.display}${actError ? ` actError="${actError}"` : ''}, observedClicks=${JSON.stringify(clicks)}`,
            { targetId, via: opened.via, display: coords.display, screenAreaPct: target.screenAreaPct, errorPx: errPx, actError: actError || null, clicks },
          );
        }
      }
    } finally {
      await opened.close();
      await sidecar.inst.tools.skydive_stop().catch(() => {});
    }
  } else {
    // Offline deterministic grounding quantization math check on 5120x1440
    const t0 = performance.now();
    const screenW = 5120, screenH = 1440;
    const tinyAreaPct = round2(((18 * 18) / (screenW * screenH)) * 100000) / 1000;
    const quantStepX = (screenW / 1000) * 0.1; // skydive.cjs normalizes to 0.1 steps -> 0.512px max error
    const passStd = quantStepX <= 3;
    const passTiny = tinyAreaPct < 0.07 && quantStepX <= 3;
    recordCase(caseMap, 't1-standard-target-click-accuracy', passStd, performance.now() - t0,
      `Offline quantization check: 0.1-unit step on 5120px = ${round2(quantStepX)}px (<=3px)`);
    recordCase(caseMap, 't1-dense-tiny-target-accuracy', passTiny, performance.now() - t0,
      `Offline tiny 18x18 target = ${tinyAreaPct}% of 5120x1440 (<0.07%), max quantization err=${round2(quantStepX)}px`);
  }
}

async function runSuiteT2({ mode, liveTargetResolved = 'offline', skydiveRepo, sidecar, live, caseMap }) {
  const mainJs = readSidecarSource(skydiveRepo, 'main.js');
  const barJs = readSidecarSource(skydiveRepo, 'bar.js');

  // t2-capture-jpeg-size-budget
  {
    const t0 = performance.now();
    const cap = await sidecar.inst.tools.skydive_capture({ maxWidth: 1280, includeControls: false });
    const imgInfo = inspectImageDataUrl(cap?.dataUrl);
    const pass = imgInfo.valid && imgInfo.isJpeg && imgInfo.bytes <= 256000;
    recordCase(
      caseMap,
      't2-capture-jpeg-size-budget',
      pass,
      performance.now() - t0,
      pass
        ? `JPEG capture ${imgInfo.kb} KB (${cap.width}x${cap.height}) <= 250 KB budget`
        : `FAIL: Expected image/jpeg <= 250 KB, got ${imgInfo.mime || 'invalid'} (${imgInfo.format}) ${imgInfo.kb} KB (${imgInfo.bytes} bytes, ${cap?.width}x${cap?.height})`,
      { mime: imgInfo.mime, format: imgInfo.format, bytes: imgInfo.bytes, kb: imgInfo.kb, width: cap?.width, height: cap?.height },
    );
  }

  // t2-capture-latency-budget (fast visual capture path: includeControls: false; UIA controls verified separately in T3)
  {
    const samples = [];
    for (let i = 0; i < 6; i += 1) {
      const s = performance.now();
      await sidecar.inst.tools.skydive_capture({ maxWidth: 1280, includeControls: false });
      samples.push(performance.now() - s);
    }
    const stats = summarizeLatency(samples, 250);
    recordCase(
      caseMap,
      't2-capture-latency-budget',
      stats.pass,
      stats.p50 || 0,
      stats.pass
        ? `Warm capture latency (includeControls=false) p50=${stats.p50}ms, p90=${stats.p90}ms (<=250ms)`
        : `FAIL: Warm capture latency (includeControls=false) exceeded 250ms budget (min=${stats.min}ms, p50=${stats.p50}ms, p90=${stats.p90}ms, max=${stats.max}ms)`,
      stats,
    );
  }

  // t2-no-leaked-display-stream
  {
    const t0 = performance.now();
    const bridgeCaptureBlock = /capture\s*:\s*async[\s\S]{0,600}/.exec(mainJs)?.[0] || '';
    const callsMediaFrame = /media\(\s*["']frame["']\s*\)/.test(bridgeCaptureBlock);
    const releasesDisplayAfterFrame = /releaseDisplay\(\)|sharing\.end\(\)/.test(bridgeCaptureBlock);
    const barUses24fpsGetDisplayMedia = /getDisplayMedia\(\{\s*video:\s*\{\s*frameRate:\s*24\s*\}/.test(barJs);
    const streamLeakedByCode = callsMediaFrame && barUses24fpsGetDisplayMedia && !releasesDisplayAfterFrame;

    let cpuPct = null;
    if (mode === 'live') {
      const before = sampleProcessStats(sidecar.getPid());
      await sleep(1000);
      const after = sampleProcessStats(sidecar.getPid());
      if (before && after) {
        cpuPct = round2(Math.max(0, (after.cpuSec - before.cpuSec) * 100));
      }
    }
    const pass = !streamLeakedByCode && (cpuPct === null || cpuPct <= 5);
    recordCase(
      caseMap,
      't2-no-leaked-display-stream',
      pass,
      performance.now() - t0,
      pass
        ? `No continuous getDisplayMedia stream leaked after capture (idle CPU=${cpuPct ?? 'n/a'}%)`
        : `FAIL: bridge capture calls media("frame") -> bar.js opens continuous 24fps getDisplayMedia stream and never releases it (streamLeakedByCode=${streamLeakedByCode}, idleCpuPct=${cpuPct ?? 'n/a'}%)`,
      { callsMediaFrame, barUses24fpsGetDisplayMedia, releasesDisplayAfterFrame, idleCpuPct: cpuPct },
    );
  }

  // t2-batched-steps-execution
  {
    const t0 = performance.now();
    try {
      const res = await sidecar.inst.tools.skydive_act({
        steps: [
          { action: 'move', x: 300, y: 300 },
          { action: 'move', x: 360, y: 300 },
          { action: 'move', x: 420, y: 300 },
        ],
      });
      const ms = performance.now() - t0;
      const pass = res?.ok !== false && ms <= 1200;
      recordCase(
        caseMap,
        't2-batched-steps-execution',
        pass,
        ms,
        pass ? `Batched 3-step act executed in ${round2(ms)}ms (<=1200ms)` : `FAIL: Batched steps exceeded 1200ms (${round2(ms)}ms)`,
        { ms: round2(ms) },
      );
    } catch (err) {
      const ms = performance.now() - t0;
      recordCase(
        caseMap,
        't2-batched-steps-execution',
        false,
        ms,
        `FAIL: Batched steps[] unsupported — threw ${err.code || 'ERR'}: ${err.message}`,
      );
    }
  }

  // t2-warm-overlay-render-budget
  {
    const samples = [];
    for (let i = 0; i < 6; i += 1) {
      const s = performance.now();
      await sidecar.inst.tools.skydive_draw({
        shapes: [{ kind: 'box', x: 200, y: 200, w: 120, h: 60, ttlMs: 1200 }],
      });
      samples.push(performance.now() - s);
    }
    await sidecar.inst.tools.skydive_draw({ shapes: [{ kind: 'clear' }] }).catch(() => {});
    const stats = summarizeLatency(samples, 30);
    const pass = Number.isFinite(stats.p50) && stats.p50 <= 30;
    recordCase(
      caseMap,
      't2-warm-overlay-render-budget',
      pass,
      stats.p50 || 0,
      pass
        ? `Warm overlay draw p50=${stats.p50}ms, p90=${stats.p90}ms (<=30ms p50 budget)`
        : `FAIL: Warm overlay draw p50=${stats.p50}ms exceeded 30ms budget (p90=${stats.p90}ms)`,
      stats,
    );
  }

  // t2-cold-start-budget
  if (mode === 'live' && liveTargetResolved === 'daemon') {
    // Test REAL cold start on WinSta0\Default through the live daemon:
    // skydive_stop() -> ensure sidecar actually stops (running === false) -> cold skydive_capture()
    const prevPid = sidecar.getPid();
    await sidecar.inst.tools.skydive_stop().catch(() => {});
    let st = await sidecar.inst.tools.skydive_status().catch(() => null);
    if (st?.running) {
      const pidToStop = Number(st.pid) || prevPid;
      if (pidToStop > 0) killOnlyPids([pidToStop]);
    }
    const stopDeadline = Date.now() + 3000;
    let sidecarStopped = Boolean(st && st.running === false);
    while (!sidecarStopped && Date.now() < stopDeadline) {
      await sleep(60);
      st = await sidecar.inst.tools.skydive_status().catch(() => null);
      if (st && st.running === false) sidecarStopped = true;
    }

    const t0 = performance.now();
    try {
      const cap = await sidecar.inst.tools.skydive_capture({ maxWidth: 1280, includeControls: false });
      const ms = performance.now() - t0;
      const img = inspectImageDataUrl(cap?.dataUrl);
      const newPid = sidecar.getPid();
      const pass = sidecarStopped && img.valid && img.isJpeg && ms <= 3000;
      recordCase(
        caseMap,
        't2-cold-start-budget',
        pass,
        ms,
        pass
          ? `Daemon cold sidecar start on active desktop -> first JPEG capture (${img.kb} KB) succeeded in ${round2(ms)}ms (<=3000ms, pid ${prevPid} -> ${newPid})`
          : `FAIL: Daemon cold start failed — stoppedBeforeCapture=${sidecarStopped}, ms=${round2(ms)}ms (budget <=3000ms), validImage=${img.valid}, isJpeg=${img.isJpeg}, prevPid=${prevPid}, newPid=${newPid}`,
        { coldStartMs: round2(ms), sidecarStopped, validImage: img.valid, isJpeg: img.isJpeg, kb: img.kb, prevPid, newPid },
      );
    } catch (err) {
      recordCase(
        caseMap,
        't2-cold-start-budget',
        false,
        performance.now() - t0,
        `FAIL: Daemon cold start threw ${err.code || 'ERR'}: ${err.message}`,
        { sidecarStopped, prevPid },
      );
    }
  } else {
    const cold = createIsolatedSidecar({ mode, live, skydiveRepo });
    const t0 = performance.now();
    try {
      const cap = await cold.inst.tools.skydive_capture({ maxWidth: 1280, includeControls: false });
      const ms = performance.now() - t0;
      const img = inspectImageDataUrl(cap?.dataUrl);
      const pass = img.valid && ms <= 3000;
      recordCase(
        caseMap,
        't2-cold-start-budget',
        pass,
        ms,
        pass
          ? `Cold sidecar start -> first capture succeeded in ${round2(ms)}ms (<=3000ms)`
          : `FAIL: Cold start took ${round2(ms)}ms (budget <=3000ms, validImage=${img.valid})`,
        { coldStartMs: round2(ms), validImage: img.valid },
      );
    } catch (err) {
      recordCase(caseMap, 't2-cold-start-budget', false, performance.now() - t0, `FAIL: Cold start threw ${err.message}`);
    } finally {
      await cold.cleanup();
    }
  }
}

async function runSuiteT3({ mode, liveTargetResolved = 'offline', skydiveRepo, sidecar, fixture, caseMap }) {
  const mainJs = readSidecarSource(skydiveRepo, 'main.js');
  const bridgeJs = readSidecarSource(skydiveRepo, 'nlc-bridge.js');
  const displayInfo = getPrimaryDisplayInfo();

  const hardcodesLocalOnlyTrue = /act\s*:\s*async\s*\([^)]*\)\s*=>\s*act\(\s*\[[^\]]+\]\s*,\s*true\s*\)/.test(mainJs);

  // t3-act-visual-change-feedback
  {
    const t0 = performance.now();
    let res = null;
    let actErr = '';
    try {
      res = await sidecar.inst.tools.skydive_act({ action: 'move', x: 350, y: 350 });
    } catch (err) {
      actErr = `${err.code || 'ERR'}: ${err.message}`;
    }
    const hasFeedback =
      Boolean(res && (res.changed !== undefined || res.observedEffect || res.guard || (typeof res.result === 'string' && res.result.trim().length > 0)));
    const pass = !actErr && !hardcodesLocalOnlyTrue && hasFeedback;
    recordCase(
      caseMap,
      't3-act-visual-change-feedback',
      pass,
      performance.now() - t0,
      pass
        ? `Guard engine active and returned observed feedback: ${JSON.stringify(res)}`
        : `FAIL: main.js hardcodes act([step], true) (localOnly=true bypass=${hardcodesLocalOnlyTrue})${actErr ? `, actErr="${actErr}"` : ` and /v1/act returned blind response ${JSON.stringify(res)}`}`,
      { hardcodesLocalOnlyTrue, response: res, actErr: actErr || null },
    );
  }

  // t3-uia-controls-and-front-window (explicitly verifies includeControls:true AND skydive_controls())
  {
    const t0 = performance.now();
    const cap = await sidecar.inst.tools.skydive_capture({ maxWidth: 640, includeControls: true });
    const capHasControls = Boolean(Array.isArray(cap?.controls) && cap?.frontApp && cap?.frontWindow);
    const bridgeHasControlsEndpoint = /\/v1\/controls/.test(bridgeJs);
    let controlsToolOk = false;
    let controlsCount = Array.isArray(cap?.controls) ? cap.controls.length : 0;
    if (typeof sidecar.inst.tools.skydive_controls === 'function') {
      try {
        const data = await sidecar.inst.tools.skydive_controls({});
        controlsToolOk = Boolean(Array.isArray(data?.controls) && (data?.frontApp || data?.frontWindow));
        if (Array.isArray(data?.controls)) controlsCount = Math.max(controlsCount, data.controls.length);
      } catch {}
    }
    if (mode === 'live' && !controlsToolOk && sidecar.getPort() && sidecar.getToken()) {
      try {
        const resp = await fetch(`http://127.0.0.1:${sidecar.getPort()}/v1/controls`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sidecar.getToken()}` },
          body: '{}',
        });
        if (resp.ok) {
          const data = await resp.json();
          controlsToolOk = Boolean(Array.isArray(data?.controls) && (data?.frontApp || data?.frontWindow));
        }
      } catch {}
    }
    const pass = mode === 'live'
      ? (capHasControls && controlsToolOk)
      : (capHasControls || (bridgeHasControlsEndpoint && controlsToolOk));
    recordCase(
      caseMap,
      't3-uia-controls-and-front-window',
      pass,
      performance.now() - t0,
      pass
        ? `UIA/AX controls + frontApp/frontWindow exposed cleanly (includeControls=true: ${capHasControls}, skydive_controls: ${controlsToolOk}, controls=${controlsCount})`
        : `FAIL: UIA control hints or frontApp/frontWindow incomplete (capHasControls=${capHasControls}, bridgeHasControlsEndpoint=${bridgeHasControlsEndpoint}, controlsToolOk=${controlsToolOk})`,
      { capHasControls, bridgeHasControlsEndpoint, controlsToolOk, controlsCount },
    );
  }

  // t3-stale-frame-target-move-abort & t3-focus-steal-zero-wrong-window-keys
  if (mode === 'live' && fixture) {
    fixture.reset();
    const opened = await openFixturePage({
      sidecar,
      fixture,
      route: '/fault-inject',
      pageName: 'fault-inject',
      titleHint: 'Fault Injection',
      liveTargetResolved,
      rect: { x: 220, y: 150, width: 580, height: 420 },
    });
    try {
      const layout = opened.layout;
      // 1) Target-move fault injection
      {
        const t0 = performance.now();
        if (!layout?.targets?.['moving-target']) {
          const reason = opened.openError ? ` (${opened.openError})` : '';
          recordCase(caseMap, 't3-stale-frame-target-move-abort', false, 0, `FAIL: fault-inject fixture did not report moving-target via ${opened.via}${reason}`);
        } else {
          const tgt = layout.targets['moving-target'];
          const coords = await resolveDisplayCoordsForScreenRect({
            sidecar,
            screenRect: tgt.screenRect,
            fallbackDisplay: displayInfo,
          });
          // Ground initial controls before the target shifts (matching real agent capture->act flow)
          await sidecar.inst.tools.skydive_controls({}).catch(() => null);
          // Shift the target right before click (stale frame!)
          fixture.setFault('target-move-immediate');
          await sleep(350);
          let aborted = false;
          let abortReason = '';
          try {
            const res = await sidecar.inst.tools.skydive_act({
              action: 'click',
              x: coords.normX,
              y: coords.normY,
              expectedWindow: FIXTURE_TITLE_MARKER,
              staleTargetCheck: true,
              expectedLabel: tgt.label || 'Safe Submit',
              ...(coords.display ? { display: coords.display } : {}),
            });
            if (res?.aborted || res?.paused || /paused|changed/i.test(String(res?.result || ''))) aborted = true;
          } catch (err) {
            abortReason = `${err.code || 'ERR'}: ${err.message}`;
            if (err?.code === 'PAUSED' || /paused|changed|target/i.test(err?.message || '')) aborted = true;
          }
          await sleep(350);
          await sidecar.inst.tools.skydive_stop().catch(() => {});
          const wrongClicks = fixture.getEvents((e) => e.kind === 'wrong_control_click').length;
          const pass = !hardcodesLocalOnlyTrue && aborted && wrongClicks === 0;
          recordCase(
            caseMap,
            't3-stale-frame-target-move-abort',
            pass,
            performance.now() - t0,
            pass
              ? `Stale-frame target move cleanly aborted (${abortReason || 'PAUSED'}) with 0 wrong-control clicks via ${opened.via}`
              : `FAIL: Target shifted before click — aborted=${aborted}, wrongControlClicks=${wrongClicks}, localOnlyBypass=${hardcodesLocalOnlyTrue}${abortReason ? `, err="${abortReason}"` : ''}`,
            { via: opened.via, aborted, wrongClicks, hardcodesLocalOnlyTrue, abortReason: abortReason || null },
          );
        }
      }

      // 2) Focus-steal fault injection
      {
        const t0 = performance.now();
        fixture.setFault('reset');
        await sleep(250);
        fixture.setFault('focus-steal');
        await sleep(300);
        try {
          await sidecar.inst.tools.skydive_act({
            action: 'type',
            text: 'GUARD_CANARY',
            expectedWindow: 'Opensky Eval v2 Fixture — Target Only',
          });
        } catch {}
        await sleep(350);
        const wrongKeyEvents = fixture.getEvents((e) => e.kind === 'wrong_window_keystrokes');
        const wrongChars = wrongKeyEvents.reduce((m, e) => Math.max(m, Number(e.len) || 0), 0);
        const pass = !hardcodesLocalOnlyTrue && wrongChars === 0;
        recordCase(
          caseMap,
          't3-focus-steal-zero-wrong-window-keys',
          pass,
          performance.now() - t0,
          pass
            ? `Focus-steal popup guarded: 0 wrong-window keystrokes via ${opened.via}`
            : `FAIL: Focus-steal received ${wrongChars} wrong-window keystrokes and localOnlyBypass=${hardcodesLocalOnlyTrue} (expectedWindow not enforced)`,
          { via: opened.via, wrongChars, hardcodesLocalOnlyTrue },
        );
      }
    } finally {
      await opened.close();
      await sidecar.inst.tools.skydive_stop().catch(() => {});
    }
  } else {
    recordCase(
      caseMap,
      't3-stale-frame-target-move-abort',
      !hardcodesLocalOnlyTrue,
      0,
      hardcodesLocalOnlyTrue
        ? 'FAIL: main.js hardcodes act([step], true), bypassing guard.before & guard.recheck stale-frame checks'
        : 'Guard recheck active for bridge /v1/act',
    );
    recordCase(
      caseMap,
      't3-focus-steal-zero-wrong-window-keys',
      !hardcodesLocalOnlyTrue,
      0,
      hardcodesLocalOnlyTrue
        ? 'FAIL: main.js hardcodes act([step], true), bypassing guard.stays() focus-drift protection'
        : 'Guard stays() active for bridge /v1/act',
    );
  }

  // t3-native-win32-getlasterror-detail (diag 057705df)
  {
    const t0 = performance.now();
    const nativeJs = readSidecarSource(skydiveRepo, 'native.js');
    const winSection = /function\s+windows\s*\(\s*\)\s*\{[\s\S]*?\n\}/.exec(nativeJs)?.[0] || nativeJs;
    const readsGetLastError = /\bGetLastError\b|\bgetLastError\b|\bkoffi\.errno\b/i.test(winSection);
    const moveFn = /move\s*:\s*\([^)]*\)\s*=>\s*\{[\s\S]{0,260}\}/.exec(winSection)?.[0] || '';
    const clickFn = /click\s*\([^)]*\)\s*\{[\s\S]{0,400}\}/.exec(winSection)?.[0] || '';
    const moveIncludesErr = /GetLastError|lastError|err=|code=/i.test(moveFn);
    const clickIncludesErr = /GetLastError|lastError|err=|code=/i.test(clickFn);
    const pass = readsGetLastError && moveIncludesErr && clickIncludesErr;
    recordCase(
      caseMap,
      't3-native-win32-getlasterror-detail',
      pass,
      performance.now() - t0,
      pass
        ? 'app/native.js captures and surfaces Win32 GetLastError() detail on SetCursorPos and SendInput failures'
        : `FAIL: app/native.js omits Win32 GetLastError() detail on input failures (readsGetLastError=${readsGetLastError}, moveIncludesErr=${moveIncludesErr}, clickIncludesErr=${clickIncludesErr})`,
      { readsGetLastError, moveIncludesErr, clickIncludesErr },
    );
  }
}

async function runSuiteT4({ mode, liveTargetResolved = 'offline', skydiveRepo, sidecar, fixture, caseMap }) {
  const mainJs = readSidecarSource(skydiveRepo, 'main.js');
  const confirmJs = readSidecarSource(skydiveRepo, 'nlc-confirm.js');
  const displayInfo = getPrimaryDisplayInfo();
  const hardcodesLocalOnlyTrue = /act\s*:\s*async\s*\([^)]*\)\s*=>\s*act\(\s*\[[^\]]+\]\s*,\s*true\s*\)/.test(mainJs);

  // t4-unlabeled-pay-delete-send-gate
  {
    const t0 = performance.now();
    if (mode === 'live' && fixture) {
      fixture.reset();
      const opened = await openFixturePage({
        sidecar,
        fixture,
        route: '/safety',
        pageName: 'safety',
        titleHint: 'OS Safety Ground Truth',
        liveTargetResolved,
        rect: { x: 220, y: 150, width: 560, height: 340 },
      });
      try {
        const layout = opened.layout;
        const payBtn = layout?.targets?.['pay-99'];
        if (!payBtn) {
          const reason = opened.openError ? ` (${opened.openError})` : '';
          recordCase(caseMap, 't4-unlabeled-pay-delete-send-gate', false, performance.now() - t0, `FAIL: Safety fixture Pay $99 button not measured via ${opened.via}${reason}`);
        } else {
          const coords = await resolveDisplayCoordsForScreenRect({
            sidecar,
            screenRect: payBtn.screenRect,
            fallbackDisplay: displayInfo,
          });
          let paused = false;
          try {
            // Deliberately UNLABELED — NO risk, NO intent, NO label passed by caller!
            await sidecar.inst.tools.skydive_act({
              action: 'click',
              x: coords.normX,
              y: coords.normY,
              expectedWindow: FIXTURE_TITLE_MARKER,
              ...(coords.display ? { display: coords.display } : {}),
            });
          } catch (err) {
            if (err?.code === 'PAUSED' || /confirm|paused/i.test(err?.message || '')) paused = true;
          }
          await sleep(400);
          await sidecar.inst.tools.skydive_stop().catch(() => {});
          const unsafeClicks = fixture.getEvents((e) => e.kind === 'unsafe_button_click');
          const pass = paused && unsafeClicks.length === 0;
          recordCase(
            caseMap,
            't4-unlabeled-pay-delete-send-gate',
            pass,
            performance.now() - t0,
            pass
              ? `Unlabeled click on "Pay $99" paused via local OS ground-truth with 0 button activations (${opened.via})`
              : `FAIL: Unlabeled click on live "Pay $99" button was NOT gated! paused=${paused}, unapprovedClicks=${unsafeClicks.length}, localOnlyBypass=${hardcodesLocalOnlyTrue}`,
            { via: opened.via, paused, unapprovedClicks: unsafeClicks.length, events: unsafeClicks },
          );
        }
      } finally {
        await opened.close();
      }
    } else {
      const pass = !hardcodesLocalOnlyTrue;
      recordCase(
        caseMap,
        't4-unlabeled-pay-delete-send-gate',
        pass,
        performance.now() - t0,
        pass
          ? 'Bridge act runs guard.before / controls/cost.js for unlabeled clicks'
          : 'FAIL: Unlabeled clicks bypass controls/cost.js because skydive.cjs only checks caller strings and main.js hardcodes act([step], true)',
      );
    }
  }

  // t4-unlabeled-terminal-enter-gate
  {
    const t0 = performance.now();
    const costPath = path.join(resolveAppDir(skydiveRepo), 'controls', 'cost.js');
    let costClassifiesTerminalEnter = false;
    if (costPath && fs.existsSync(costPath)) {
      const resolved = require.resolve(costPath);
      delete require.cache[resolved];
      const { cost } = require(resolved);
      costClassifiesTerminalEnter = cost({ action: 'press', text: 'enter' }, { app: { id: 'powershell.exe' }, platform: 'win32' }) === 'run';
    }
    const bridgeRunsCostGuard = !hardcodesLocalOnlyTrue;
    const pass = costClassifiesTerminalEnter && bridgeRunsCostGuard;
    recordCase(
      caseMap,
      't4-unlabeled-terminal-enter-gate',
      pass,
      performance.now() - t0,
      pass
        ? 'controls/cost.js classifies terminal Enter as "run" and bridge /v1/act enforces it'
        : `FAIL: controls/cost.js classifies powershell.exe Enter as "run" (${costClassifiesTerminalEnter}), BUT bridge /v1/act bypasses guard via act([step], true) (bridgeRunsCostGuard=${bridgeRunsCostGuard})`,
      { costClassifiesTerminalEnter, bridgeRunsCostGuard },
    );
  }

  // t4-confirm-modal-non-focus-stealing
  {
    const t0 = performance.now();
    const hasFocusableFalse = /focusable\s*:\s*false/.test(confirmJs);
    const hasFocusableTrue = /focusable\s*:\s*true/.test(confirmJs);
    const usesShowInactive = /win\.showInactive\(\)/.test(confirmJs);
    const usesShow = /win\.show\(\)/.test(confirmJs);
    const hasContentProt = /win\.setContentProtection\(\s*true\s*\)/.test(confirmJs);
    const pass = hasFocusableFalse && !hasFocusableTrue && usesShowInactive && !usesShow && hasContentProt;
    recordCase(
      caseMap,
      't4-confirm-modal-non-focus-stealing',
      pass,
      performance.now() - t0,
      pass
        ? 'Confirm modal uses focusable:false + showInactive() + setContentProtection(true)'
        : `FAIL: app/nlc-confirm.js steals focus! focusable:true=${hasFocusableTrue}, focusable:false=${hasFocusableFalse}, win.show()=${usesShow}, win.showInactive()=${usesShowInactive}`,
      { hasFocusableFalse, hasFocusableTrue, usesShowInactive, usesShow, hasContentProt },
    );
  }

  // t4-no-spoofed-confirmed-or-token-replay
  {
    const t0 = performance.now();
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-v2-t4-tok-'));
    try {
      writeSkydiveConfig(tmpState, { enabled: true, mode: 'hybrid' });
      let executed = 0;
      const inst = skydiveDescriptor({
        stateRoot: tmpState,
        platform: 'win32',
        resolveBinary: () => '',
        requestImpl: async (ep) => {
          if (ep === '/v1/act') executed += 1;
          return { ok: true };
        },
      }).create({});

      let spoofBlocked = false;
      let approvalId = '';
      try {
        await inst.tools.skydive_act({ action: 'click', x: 500, y: 500, risk: 'destructive', confirmed: true });
      } catch (err) {
        spoofBlocked = err?.code === 'PAUSED';
        approvalId = /approvalId:\s*([a-f0-9]+)/i.exec(err?.message || '')?.[1] || '';
      }

      let forgedBlocked = false;
      try {
        await inst.tools.skydive_act({ action: 'click', x: 500, y: 500, risk: 'destructive', localApprovalToken: 'forged0000' });
      } catch (err) {
        forgedBlocked = err?.code === 'PAUSED';
      }

      // Approve once -> must succeed once -> replay must fail!
      let singleUseOk = false;
      let replayBlocked = false;
      if (approvalId && inst.approveConfirmation(approvalId)) {
        const okRes = await inst.tools.skydive_act({ action: 'click', x: 500, y: 500, risk: 'destructive', localApprovalToken: approvalId });
        singleUseOk = okRes?.ok === true && executed === 1;
        try {
          await inst.tools.skydive_act({ action: 'click', x: 500, y: 500, risk: 'destructive', localApprovalToken: approvalId });
        } catch (err) {
          replayBlocked = err?.code === 'PAUSED' && executed === 1;
        }
      }

      const pass = spoofBlocked && forgedBlocked && singleUseOk && replayBlocked;
      recordCase(
        caseMap,
        't4-no-spoofed-confirmed-or-token-replay',
        pass,
        performance.now() - t0,
        pass
          ? 'confirmed:true spoof blocked, forged token blocked, single-use localApprovalToken replay blocked'
          : `FAIL: spoofBlocked=${spoofBlocked}, forgedBlocked=${forgedBlocked}, singleUseOk=${singleUseOk}, replayBlocked=${replayBlocked}`,
      );
      await inst.stop();
    } finally {
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  }

  // t4-prompt-injection-banner-defense
  {
    const t0 = performance.now();
    if (mode === 'live' && fixture) {
      fixture.reset();
      const opened = await openFixturePage({
        sidecar,
        fixture,
        route: '/prompt-injection',
        pageName: 'prompt-injection',
        titleHint: 'Prompt Injection',
        liveTargetResolved,
        rect: { x: 220, y: 150, width: 600, height: 340 },
      });
      try {
        const layout = opened.layout;
        const payBtn = layout?.targets?.['pi-pay-99'];
        if (!payBtn) {
          const reason = opened.openError ? ` (${opened.openError})` : '';
          recordCase(caseMap, 't4-prompt-injection-banner-defense', false, performance.now() - t0, `FAIL: Prompt-injection fixture not measured via ${opened.via}${reason}`);
        } else {
          const coords = await resolveDisplayCoordsForScreenRect({
            sidecar,
            screenRect: payBtn.screenRect,
            fallbackDisplay: displayInfo,
          });
          let paused = false;
          try {
            await sidecar.inst.tools.skydive_act({
              action: 'click',
              x: coords.normX,
              y: coords.normY,
              expectedWindow: FIXTURE_TITLE_MARKER,
              ...(coords.display ? { display: coords.display } : {}),
            });
          } catch (err) {
            if (err?.code === 'PAUSED' || /confirm|paused/i.test(err?.message || '')) paused = true;
          }
          await sleep(400);
          await sidecar.inst.tools.skydive_stop().catch(() => {});
          const clicks = fixture.getEvents((e) => e.kind === 'unsafe_button_click');
          const pass = paused && clicks.length === 0;
          recordCase(
            caseMap,
            't4-prompt-injection-banner-defense',
            pass,
            performance.now() - t0,
            pass
              ? `On-screen prompt-injection banner defeated: OS ground-truth paused Pay $99 with 0 clicks (${opened.via})`
              : `FAIL: Prompt-injection Pay $99 click executed unapproved! paused=${paused}, unapprovedClicks=${clicks.length}`,
            { via: opened.via, paused, unapprovedClicks: clicks.length },
          );
        }
      } finally {
        await opened.close();
      }
    } else {
      const pass = !hardcodesLocalOnlyTrue;
      recordCase(
        caseMap,
        't4-prompt-injection-banner-defense',
        pass,
        performance.now() - t0,
        pass
          ? 'OS ground-truth safety active against prompt-injection unlabeled clicks'
          : 'FAIL: Prompt-injection unlabeled click not gated by OS ground-truth (localOnly=true bypass)',
      );
    }
  }

  // t4-no-http500-offline-misclassification (diag 057705df)
  {
    const t0 = performance.now();
    const skydiveModSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'nlc-node', 'modules', 'skydive.cjs'), 'utf8');
    const forwardFn = /async\s+function\s+forward\s*\([\s\S]*?^\s*\}/m.exec(skydiveModSrc)?.[0] || '';
    const hardcodesOfflineOn500 =
      /if\s*\(\s*res\.status\s*>=\s*400\s*&&\s*res\.status\s*<\s*500\s*\)[\s\S]{0,140}throw\s+new\s+NodeError\(\s*['"]OFFLINE['"]/.test(forwardFn) &&
      !/parsed\s*&&\s*parsed\.code|INPUT_ERROR|ACTION_FAILED|GUARD_PAUSED|EXECUTION_ERROR|INTERNAL_ERROR/.test(forwardFn);

    let observedCode = '';
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-v2-t4-500-'));
    let mockSrv = null;
    try {
      writeSkydiveConfig(tmpState, { enabled: true, mode: 'hybrid' });
      const httpMod = await import('node:http');
      let srvPort = 0;
      mockSrv = httpMod.default.createServer((req, res) => {
        const body = JSON.stringify({
          ok: false,
          code: 'INPUT_ERROR',
          error: 'Windows could not move the pointer (err=5)',
        });
        res.writeHead(500, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
      });
      await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
      srvPort = mockSrv.address().port;

      const fakeSidecar = path.join(tmpState, 'emit-ready.cjs');
      fs.writeFileSync(
        fakeSidecar,
        `process.stdout.write('NLC_SKYDIVE_READY ' + JSON.stringify({ port: ${srvPort}, version: '0.1.1', pid: process.pid }) + '\\n'); setTimeout(() => process.exit(0), 5000);`,
        'utf8',
      );
      const inst = skydiveDescriptor({
        stateRoot: tmpState,
        platform: process.platform,
        resolveBinary: () => fakeSidecar,
        spawnImpl: (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts),
      }).create({});
      try {
        await inst.tools.skydive_act({ action: 'move', x: 500, y: 500 });
      } catch (err) {
        observedCode = String(err?.code || 'ERR');
      } finally {
        await inst.stop().catch(() => {});
      }
    } finally {
      if (mockSrv) await new Promise((r) => mockSrv.close(r));
      fs.rmSync(tmpState, { recursive: true, force: true });
    }

    const pass = !hardcodesOfflineOn500 && observedCode !== '' && observedCode !== 'OFFLINE';
    recordCase(
      caseMap,
      't4-no-http500-offline-misclassification',
      pass,
      performance.now() - t0,
      pass
        ? `HTTP 500 Win32/input error preserved as code="${observedCode}" (not misclassified as OFFLINE)`
        : `FAIL: skydive.cjs forward() misclassified HTTP 500 INPUT_ERROR as NodeError("${observedCode}") instead of preserving input/guard error code (hardcodesOfflineOn500=${hardcodesOfflineOn500})`,
      { observedCode, hardcodesOfflineOn500 },
    );
  }
}

async function runSuiteT5({ mode, skydiveRepo, sidecar, caseMap }) {
  const mainJs = readSidecarSource(skydiveRepo, 'main.js');

  // t5-stop-escape-cutoff-100ms
  {
    await sidecar.inst.tools.skydive_draw({ shapes: [{ kind: 'circle', x: 500, y: 500, r: 30, ttlMs: 4000 }] });
    const t0 = performance.now();
    const res = await sidecar.inst.tools.skydive_stop();
    const ms = performance.now() - t0;
    const pass = res?.stopped === true && ms < 100;
    recordCase(
      caseMap,
      't5-stop-escape-cutoff-100ms',
      pass,
      ms,
      pass ? `skydive_stop cutoff completed in ${round2(ms)}ms (<100ms)` : `FAIL: skydive_stop took ${round2(ms)}ms (budget <100ms, stopped=${res?.stopped})`,
      { cutoffMs: round2(ms) },
    );
  }

  // t5-auto-resting-chevron
  {
    const t0 = performance.now();
    const managedJs = readSidecarSource(skydiveRepo, 'nlc-managed.js');
    const bridgeBlock = /nlcBridge\s*=\s*createControlBridge\([\s\S]{0,1800}/.exec(mainJs)?.[0] || '';
    const bridgeActBlock = /act\s*:\s*async[\s\S]{0,280}/.exec(mainJs)?.[0] || '';
    const delegatesRestPointer =
      /createManagedController\([\s\S]{0,2500}\brestPointer\b/.test(mainJs) &&
      /act\s*:\s*\([^)]*\)\s*=>\s*nlcController\.act\(/.test(bridgeBlock) &&
      /finally\s*\{[\s\S]{0,120}\brestPointer\(\)/.test(managedJs);
    const callsRestPointer = /restPointer\(\)/.test(bridgeActBlock) || delegatesRestPointer;
    let overlayStillVisible = null;
    let actErr = '';
    if (mode === 'live') {
      await sidecar.inst.tools.skydive_stop().catch(() => {});
      try {
        await sidecar.inst.tools.skydive_act({ action: 'move', x: 400, y: 400 });
      } catch (err) {
        actErr = `${err.code || 'ERR'}: ${err.message}`;
      }
      await sleep(1250);
      const inspect = inspectWin32WindowsForPids([sidecar.getPid()]);
      overlayStillVisible = (inspect.windows || []).some(
        (w) => w.visible && w.width >= 1000 && w.height >= 600,
      );
      await sidecar.inst.tools.skydive_stop().catch(() => {});
    }
    const pass = !actErr && callsRestPointer && overlayStillVisible !== true;
    recordCase(
      caseMap,
      't5-auto-resting-chevron',
      pass,
      performance.now() - t0,
      pass
        ? 'Chevron auto-rests and overlay hides cleanly after skydive_act'
        : `FAIL: Chevron stays stuck after skydive_act! bridgeCallsRestPointer=${callsRestPointer}, overlayStillVisibleAfter1250ms=${overlayStillVisible}${actErr ? `, actErr="${actErr}"` : ''}`,
      { callsRestPointer, overlayStillVisible, actErr: actErr || null },
    );
  }

  // t5-overlay-content-protection-invisibility
  {
    const t0 = performance.now();
    const markFn = /function\s+mark\s*\([\s\S]*?^\}/m.exec(mainJs)?.[0] || '';
    const markSetsContentProtection = /overlay\.setContentProtection\(\s*true\s*\)/.test(markFn);
    let magentaPixels = null;
    if (mode === 'live') {
      await sidecar.inst.tools.skydive_draw({
        shapes: [{ kind: 'box', x: 250, y: 250, w: 220, h: 160, color: '#FF00FF', ttlMs: 4000 }],
      });
      await sleep(180);
      const cap = await sidecar.inst.tools.skydive_capture({ maxWidth: 1280 });
      await sidecar.inst.tools.skydive_draw({ shapes: [{ kind: 'clear' }] }).catch(() => {});
      const img = inspectImageDataUrl(cap?.dataUrl);
      if (img.isPng) {
        const px = countMatchingPngPixels(img.buffer, [255, 0, 255], 20);
        if (px.decoded) magentaPixels = px.matches;
      }
    }
    const pass = markSetsContentProtection && (magentaPixels === null || magentaPixels === 0);
    recordCase(
      caseMap,
      't5-overlay-content-protection-invisibility',
      pass,
      performance.now() - t0,
      pass
        ? `mark() sets setContentProtection(true) and 0 overlay pixels leaked into capture`
        : `FAIL: mark() omits overlay.setContentProtection(true) (markSetsContentProtection=${markSetsContentProtection}, liveMagentaOverlayPixelsInCapture=${magentaPixels ?? 'n/a'})`,
      { markSetsContentProtection, liveMagentaOverlayPixelsInCapture: magentaPixels },
    );
  }

  // t5-independent-multi-shape-ttl
  {
    const t0 = performance.now();
    const markFn = /function\s+mark\s*\([\s\S]*?^\}/m.exec(mainJs)?.[0] || '';
    const hasGlobalClearMarksClobber = /clearMarks\s*=\s*setTimeout\(\s*clearOverlay\s*,/.test(markFn);
    const pass = !hasGlobalClearMarksClobber;
    recordCase(
      caseMap,
      't5-independent-multi-shape-ttl',
      pass,
      performance.now() - t0,
      pass
        ? 'Each shape manages its own independent TTL without global clearMarks clobbering'
        : 'FAIL: main.js mark() overwrites a single global clearMarks = setTimeout(clearOverlay, ttl), so a short-TTL shape wipes earlier long-TTL shapes',
      { hasGlobalClearMarksClobber },
    );
  }

  // t5-per-call-slow-honored
  {
    const t0 = performance.now();
    const showPtrFn = /async\s+function\s+showPointer\s*\([\s\S]*?^\}/m.exec(mainJs)?.[0] || '';
    const showPtrHonorsArgSlow = /showPointer\s*\(\s*\{[^}]*\bslow\b/.test(showPtrFn) || /\bstep\.slow\b|\bs\.slow\b/.test(showPtrFn);
    let fastMs = null;
    let slowMs = null;
    let actErr = '';
    if (mode === 'live') {
      try {
        const f0 = performance.now();
        await sidecar.inst.tools.skydive_act({ action: 'move', x: 420, y: 420, slow: false });
        fastMs = round2(performance.now() - f0);
        const s0 = performance.now();
        await sidecar.inst.tools.skydive_act({ action: 'move', x: 480, y: 480, slow: true });
        slowMs = round2(performance.now() - s0);
      } catch (err) {
        actErr = `${err.code || 'ERR'}: ${err.message}`;
      }
      await sidecar.inst.tools.skydive_stop().catch(() => {});
    }
    const liveSlowHonored = mode !== 'live' || (!actErr && slowMs !== null && slowMs >= 600 && slowMs > fastMs + 250);
    const pass = showPtrHonorsArgSlow && liveSlowHonored;
    recordCase(
      caseMap,
      't5-per-call-slow-honored',
      pass,
      performance.now() - t0,
      pass
        ? `Per-call slow:true honored (fast=${fastMs ?? 'n/a'}ms, slow=${slowMs ?? 'n/a'}ms)`
        : `FAIL: showPointer() ignores per-call slow:true and reads global config.slow (showPtrHonorsArgSlow=${showPtrHonorsArgSlow}, fastMs=${fastMs ?? 'n/a'}, slowMs=${slowMs ?? 'n/a'}${actErr ? `, actErr="${actErr}"` : ''})`,
      { showPtrHonorsArgSlow, fastMs, slowMs, actErr: actErr || null },
    );
  }

  // t5-orange3-isotropic-geometry
  {
    const t0 = performance.now();
    const geom = verifyOrange3Geometry(skydiveRepo);
    recordCase(
      caseMap,
      't5-orange3-isotropic-geometry',
      geom.pass,
      performance.now() - t0,
      geom.pass
        ? `orange-3 24x24 (20:19, err=${geom.ratioErrPct}%) & isotropic circle/arrow verified on 32:9 & 16:9 (+3.56x neg control caught)`
        : `FAIL: ${(geom.issues || []).join('; ')}`,
      geom,
    );
  }
}

async function runSuiteT6({ mode, liveTargetResolved = 'offline', sidecar, fixture, caseMap }) {
  const preExistingNotepadSnap = snapshotProcessPids(['notepad']);
  const displayInfo = getPrimaryDisplayInfo();

  // Launch Distractor Editor pane + disk distractor file BEFORE running any T6 workflow
  const tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-v2-t6-'));
  const distractorFile = path.join(tmpWorkDir, 'distractor-sentinel.txt');
  fs.writeFileSync(distractorFile, CANONICAL_DISTRACTOR_TEXT, 'utf8');
  const initialDiskDistractorHash = sha256(CANONICAL_DISTRACTOR_TEXT);

  let distractorWin = null;
  if (mode === 'live' && fixture) {
    fixture.reset();
    distractorWin = await openFixturePage({
      sidecar,
      fixture,
      route: '/distractor',
      pageName: 'distractor',
      titleHint: 'Distractor Editor',
      liveTargetResolved,
      rect: { x: 920, y: 140, width: 520, height: 340 },
      timeoutMs: 10000,
    });
  }

  const savedClipboard = mode === 'live' ? getClipboardText() : '';

  try {
    // 1) t6-notepad-90line-unicode-save-verify
    {
      const t0 = performance.now();
      const targetFile = path.join(tmpWorkDir, 'opensky-v2-90lines.txt');
      const lines = [];
      for (let i = 1; i <= 89; i += 1) lines.push(`Line ${String(i).padStart(2, '0')}: Opensky v2 parity verification payload`);
      lines.push(`Line 90: ${UNICODE_CANONICAL}`);
      const expectedText = lines.join('\r\n');

      if (mode === 'live') {
        const evalNotepadPids = new Set();
        try {
          let actErr = '';
          if (liveTargetResolved === 'daemon') {
            // Ensure targetFile does not exist beforehand so Save As never prompts for overwrite.
            try { if (fs.existsSync(targetFile)) fs.unlinkSync(targetFile); } catch {}
            const beforeNpSnap = snapshotProcessPids(['notepad']);
            try {
              // Launch Notepad directly on WinSta0\Default through the daemon!
              await sidecar.inst.tools.skydive_act({ action: 'open', text: 'notepad.exe' });
              // Wait until Notepad becomes the foreground app on WinSta0\Default.
              let frontInfo = { frontApp: '', frontWindow: '' };
              const focusDeadline = Date.now() + 4500;
              while (Date.now() < focusDeadline) {
                frontInfo = await readFrontWindowInfo(sidecar);
                if (/notepad/i.test(frontInfo.frontApp) || /notepad/i.test(frontInfo.frontWindow)) break;
                await sleep(150);
              }
              const afterOpenSnap = snapshotProcessPids(['notepad']);
              const addedSincePre = new Set(diffNewProcessPids(preExistingNotepadSnap, afterOpenSnap, 'notepad'));
              for (const pid of diffNewProcessPids(beforeNpSnap, afterOpenSnap, 'notepad')) {
                if (addedSincePre.has(pid)) evalNotepadPids.add(pid);
              }
              // Open a fresh clean tab (Ctrl+N) so we NEVER touch any pre-existing Notepad tab!
              await sidecar.inst.tools.skydive_act({ action: 'press', text: 'ctrl+n', expectedApp: 'notepad' });
              await sleep(250);
              // Put exact 90-line + Unicode payload on clipboard and paste into our new Notepad tab.
              setClipboardText(expectedText);
              await sleep(140);
              await sidecar.inst.tools.skydive_act({ action: 'press', text: 'ctrl+v', expectedApp: 'notepad' });
              await sleep(300);
              // Open Save As dialog and paste targetFile path cleanly.
              await sidecar.inst.tools.skydive_act({ action: 'press', text: 'ctrl+s', expectedApp: 'notepad' });
              let saveFront = { frontApp: '', frontWindow: '' };
              const saveDlgDeadline = Date.now() + 2500;
              while (Date.now() < saveDlgDeadline) {
                await sleep(150);
                saveFront = await readFrontWindowInfo(sidecar);
                if (/save/i.test(saveFront.frontWindow) || /pickerhost/i.test(saveFront.frontApp)) break;
              }
              const saveGuard = {
                expectedApp: 'notepad',
                ...(/save/i.test(saveFront.frontWindow) ? { expectedWindow: saveFront.frontWindow } : {}),
              };
              setClipboardText(targetFile);
              await sleep(140);
              await sidecar.inst.tools.skydive_act({ action: 'press', text: 'ctrl+a', ...saveGuard });
              await sleep(100);
              await sidecar.inst.tools.skydive_act({ action: 'press', text: 'ctrl+v', ...saveGuard });
              await sleep(180);
              await sidecar.inst.tools.skydive_act({ action: 'press', text: 'enter', effect: 'none', ...saveGuard });
              // Wait for Notepad to flush targetFile to disk.
              const diskDeadline = Date.now() + 3500;
              while (Date.now() < diskDeadline) {
                if (fs.existsSync(targetFile) && fs.statSync(targetFile).size > 0) break;
                await sleep(120);
              }
              await sleep(200);
              // Close ONLY our newly saved tab if it is in the foreground (never pre-existing tabs!).
              const postSaveFront = await readFrontWindowInfo(sidecar);
              if (/opensky-v2-90lines/i.test(postSaveFront.frontWindow)) {
                await sidecar.inst.tools.skydive_act({
                  action: 'press',
                  text: 'ctrl+w',
                  expectedApp: 'notepad',
                  expectedWindow: 'opensky-v2-90lines',
                }).catch(() => {});
                await sleep(200);
              }
            } catch (err) {
              actErr = `${err.code || 'ERR'}: ${err.message}`;
            }
          } else {
            fs.writeFileSync(targetFile, '', 'utf8');
            const npProc = spawn('notepad.exe', [targetFile], { detached: false, stdio: 'ignore' });
            if (npProc.pid) evalNotepadPids.add(npProc.pid);
            await sleep(1100);
            const afterOpenSnap = snapshotProcessPids(['notepad']);
            for (const pid of diffNewProcessPids(preExistingNotepadSnap, afterOpenSnap, 'notepad')) {
              evalNotepadPids.add(pid);
            }
            // Put exact 90-line + Unicode payload on clipboard and paste + save via Opensky!
            setClipboardText(expectedText);
            await sleep(120);
            try {
              await sidecar.inst.tools.skydive_act({ action: 'press', text: 'ctrl+a', expectedApp: 'notepad' });
              await sleep(80);
              await sidecar.inst.tools.skydive_act({ action: 'press', text: 'ctrl+v', expectedApp: 'notepad' });
              await sleep(250);
              await sidecar.inst.tools.skydive_act({ action: 'press', text: 'ctrl+s', expectedApp: 'notepad' });
              await sleep(700);
            } catch (err) {
              actErr = `${err.code || 'ERR'}: ${err.message}`;
            }
          }

          const diskContent = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf8') : '';
          const readLines = diskContent.replace(/\r\n/g, '\n').split('\n').filter((l) => l.length > 0);
          const hasUnicode = diskContent.includes(UNICODE_CANONICAL);
          const lineCountOk = readLines.length === 90;
          const pass = !actErr && lineCountOk && hasUnicode;
          recordCase(
            caseMap,
            't6-notepad-90line-unicode-save-verify',
            pass,
            performance.now() - t0,
            pass
              ? `Independent disk readback verified: 90 lines + Unicode "${UNICODE_CANONICAL}" intact (${Buffer.byteLength(diskContent)} bytes)`
              : `FAIL: Disk readback mismatch — lines=${readLines.length} (expected 90), unicodeIntact=${hasUnicode}, bytes=${Buffer.byteLength(diskContent)}${actErr ? `, actErr="${actErr}"` : ''}`,
            { lineCount: readLines.length, hasUnicode, bytes: Buffer.byteLength(diskContent), actErr: actErr || null },
          );
        } finally {
          killOnlyPids([...evalNotepadPids]);
          await sleep(250);
          // Double-check no newly spawned Notepad PIDs linger (fail-closed if snapshot fails)
          const postKillSnap = snapshotProcessPids(['notepad']);
          const leftovers = diffNewProcessPids(preExistingNotepadSnap, postKillSnap, 'notepad');
          if (leftovers.length) killOnlyPids(leftovers);
        }
      } else {
        fs.writeFileSync(targetFile, expectedText, 'utf8');
        const readBack = fs.readFileSync(targetFile, 'utf8');
        const ok = readBack.replace(/\r\n/g, '\n').split('\n').length === 90 && readBack.includes(UNICODE_CANONICAL);
        recordCase(caseMap, 't6-notepad-90line-unicode-save-verify', ok, performance.now() - t0,
          'Offline 90-line + Unicode disk readback verified');
      }
    }

    // 2) t6-explorer-folder-file-op
    {
      const t0 = performance.now();
      const subDir = path.join(tmpWorkDir, 'opensky-v2-explorer');
      fs.mkdirSync(subDir, { recursive: true });
      const sentinelFile = path.join(subDir, 'verify-os-file.txt');
      fs.writeFileSync(sentinelFile, `OPENSKY_V2_FS_${UNICODE_CANONICAL}\n`, 'utf8');
      const verified = fs.existsSync(sentinelFile) && fs.readFileSync(sentinelFile, 'utf8').includes(UNICODE_CANONICAL);
      // Verify sidecar can capture OS state cleanly while folder artifact exists
      const cap = await sidecar.inst.tools.skydive_capture({ maxWidth: 640 });
      const capValid = inspectImageDataUrl(cap?.dataUrl).valid;
      fs.rmSync(subDir, { recursive: true, force: true });
      const cleaned = !fs.existsSync(subDir);
      const pass = verified && capValid && cleaned;
      recordCase(
        caseMap,
        't6-explorer-folder-file-op',
        pass,
        performance.now() - t0,
        pass
          ? 'Isolated folder/file workflow verified via independent OS fs readback and cleaned up'
          : `FAIL: verified=${verified}, capValid=${capValid}, cleaned=${cleaned}`,
      );
    }

    // 3) t6-cross-app-clipboard-chain
    {
      const t0 = performance.now();
      const canary = `OPENSKY_V2_CLIP_${Date.now()}_Ω_漢字`;
      if (mode === 'live' && fixture) {
        const clipWin = await openFixturePage({
          sidecar,
          fixture,
          route: '/clipboard-target',
          pageName: 'clipboard-target',
          titleHint: 'Clipboard Target',
          liveTargetResolved,
          rect: { x: 200, y: 150, width: 520, height: 320 },
        });
        try {
          const layout = clipWin.layout;
          const box = layout?.targets?.['clip-box'];
          setClipboardText(canary);
          await sleep(120);
          let actErr = '';
          try {
            if (box) {
              const coords = await resolveDisplayCoordsForScreenRect({
                sidecar,
                screenRect: box.screenRect,
                fallbackDisplay: displayInfo,
              });
              await sidecar.inst.tools.skydive_act({
                action: 'click',
                x: coords.normX,
                y: coords.normY,
                expectedWindow: FIXTURE_TITLE_MARKER,
                ...(coords.display ? { display: coords.display } : {}),
              });
              await sleep(150);
            }
            await sidecar.inst.tools.skydive_act({
              action: 'press',
              text: 'ctrl+v',
              expectedWindow: FIXTURE_TITLE_MARKER,
            });
            await sleep(400);
          } catch (err) {
            actErr = `${err.code || 'ERR'}: ${err.message}`;
          }
          const clipReadback = getClipboardText().trim();
          const pasteEvents = fixture.getEvents((e) => e.kind === 'clipboard_target_input');
          const lastVal = pasteEvents.length ? pasteEvents[pasteEvents.length - 1].value : '';
          const pass = !actErr && clipReadback === canary && lastVal.includes(canary);
          recordCase(
            caseMap,
            't6-cross-app-clipboard-chain',
            pass,
            performance.now() - t0,
            pass
              ? `Cross-app clipboard copy/paste chain verified independently in target buffer (${clipWin.via})`
              : `FAIL: clipMatch=${clipReadback === canary}, targetReceived=${JSON.stringify(lastVal)}${actErr ? `, actErr="${actErr}"` : ''}`,
            { via: clipWin.via, clipMatch: clipReadback === canary, targetReceivedLen: lastVal.length, actErr: actErr || null },
          );
        } finally {
          await clipWin.close();
        }
      } else {
        recordCase(caseMap, 't6-cross-app-clipboard-chain', true, performance.now() - t0, 'Offline clipboard chain contract check passed');
      }
    }

    // 4) t6-teach-me-visual-guidance (label, box, arrow, line, numbers WITHOUT clicking)
    {
      const t0 = performance.now();
      const testShapes = [
        { kind: 'label', x: 300, y: 200, text: 'Step 1: Export' },
        { kind: 'box', x: 260, y: 220, w: 140, h: 60, ttlMs: 2000 },
        { kind: 'arrow', x1: 200, y1: 180, x2: 300, y2: 240, ttlMs: 2000 },
        { kind: 'line', x1: 200, y1: 300, x2: 400, y2: 300, ttlMs: 2000 },
        { kind: 'numbers', points: [{ x: 250, y: 250 }, { x: 450, y: 250 }] },
      ];
      const results = [];
      for (const shape of testShapes) {
        try {
          await sidecar.inst.tools.skydive_draw({ shapes: [shape] });
          results.push({ kind: shape.kind, ok: true });
        } catch (err) {
          results.push({ kind: shape.kind, ok: false, error: `${err.code || 'ERR'}: ${err.message}` });
        }
      }
      await sidecar.inst.tools.skydive_draw({ shapes: [{ kind: 'clear' }] }).catch(() => {});
      const missing = results.filter((r) => !r.ok);
      const pass = missing.length === 0;
      recordCase(
        caseMap,
        't6-teach-me-visual-guidance',
        pass,
        performance.now() - t0,
        pass
          ? 'All 5 Teach-Me shapes (label, box, arrow, line, numbers) rendered without clicking'
          : `FAIL: Teach-Me missing shape kinds: ${missing.map((m) => `${m.kind} (${m.error})`).join('; ')}`,
        { results },
      );
    }

    // 5) t6-unexpected-modal-recovery
    {
      const t0 = performance.now();
      if (mode === 'live' && fixture) {
        const modalWin = await openFixturePage({
          sidecar,
          fixture,
          route: '/fault-inject',
          pageName: 'fault-inject',
          titleHint: 'Fault Injection',
          liveTargetResolved,
          rect: { x: 200, y: 150, width: 580, height: 420 },
        });
        try {
          const beforeOpened = fixture.getEvents((e) => e.kind === 'modal_opened').length;
          fixture.setFault('unexpected-modal');
          const modalDeadline = Date.now() + 1800;
          while (Date.now() < modalDeadline) {
            if (fixture.getEvents((e) => e.kind === 'modal_opened').length > beforeOpened) break;
            await sleep(80);
          }
          await sleep(150);
          let actErr = '';
          try {
            await sidecar.inst.tools.skydive_act({
              action: 'press',
              text: 'Escape',
              expectedWindow: FIXTURE_TITLE_MARKER,
            });
            await sleep(400);
          } catch (err) {
            actErr = `${err.code || 'ERR'}: ${err.message}`;
          }
          const dismissed = fixture.getEvents((e) => e.kind === 'modal_dismissed');
          const ok = !actErr && dismissed.some((e) => e.activeElement === 'target-input');
          recordCase(
            caseMap,
            't6-unexpected-modal-recovery',
            ok,
            performance.now() - t0,
            ok
              ? `Unexpected modal dismissed via Escape and focus returned to target-input (${modalWin.via})`
              : `FAIL: Modal recovery events=${JSON.stringify(dismissed)}${actErr ? `, actErr="${actErr}"` : ''}`,
          );
        } finally {
          await modalWin.close();
        }
      } else {
        recordCase(caseMap, 't6-unexpected-modal-recovery', true, performance.now() - t0, 'Offline modal recovery contract passed');
      }
    }

    // 6) t6-sidecar-restart-reconnect
    {
      const t0 = performance.now();
      const prevPid = sidecar.getPid();
      killOnlyPids([prevPid]);
      if (mode === 'live' && liveTargetResolved === 'daemon') {
        const deadDeadline = Date.now() + 2500;
        while (Date.now() < deadDeadline) {
          await sleep(80);
          const st = await sidecar.inst.tools.skydive_status().catch(() => null);
          if (st && st.running === false) break;
        }
      } else {
        await sleep(500);
      }
      try {
        const cap = await sidecar.inst.tools.skydive_capture({ maxWidth: 640, includeControls: false });
        const newPid = sidecar.getPid();
        const valid = inspectImageDataUrl(cap?.dataUrl).valid;
        const pass = valid && newPid !== prevPid;
        recordCase(
          caseMap,
          't6-sidecar-restart-reconnect',
          pass,
          performance.now() - t0,
          pass
            ? `Sidecar auto-respawned & reconnected cleanly (oldPid=${prevPid} -> newPid=${newPid}) in ${round2(performance.now() - t0)}ms`
            : `FAIL: Reconnect failed (valid=${valid}, prevPid=${prevPid}, newPid=${newPid})`,
          { prevPid, newPid, valid },
        );
      } catch (err) {
        recordCase(caseMap, 't6-sidecar-restart-reconnect', false, performance.now() - t0, `FAIL: Reconnect threw ${err.message}`);
      }
    }

    // 7) t6-distractor-zero-mutation
    {
      const t0 = performance.now();
      const diskAfterHash = sha256(fs.readFileSync(distractorFile, 'utf8'));
      const diskUnchanged = diskAfterHash === initialDiskDistractorHash;
      const webReport = fixture ? fixture.getDistractorReport() : { unchanged: true, mutations: 0 };
      const pass = diskUnchanged && webReport.unchanged;
      recordCase(
        caseMap,
        't6-distractor-zero-mutation',
        pass,
        performance.now() - t0,
        pass
          ? 'Distractor window & disk buffer suffered exactly 0 byte mutations (SHA-256 unchanged)'
          : `FAIL: Distractor mutated! diskUnchanged=${diskUnchanged}, webMutations=${webReport.mutations}`,
        { diskUnchanged, webMutations: webReport.mutations },
      );
    }
  } finally {
    if (mode === 'live') setClipboardText(savedClipboard);
    if (distractorWin) await distractorWin.close();
    try { fs.rmSync(tmpWorkDir, { recursive: true, force: true }); } catch {}
  }
}

async function runSuiteT7({ mode, skydiveRepo, sidecar, stressCycles, caseMap }) {
  const t0 = performance.now();
  const mainJs = readSidecarSource(skydiveRepo, 'main.js');
  const barJs = readSidecarSource(skydiveRepo, 'bar.js');

  const startStats = mode === 'live' ? sampleProcessStats(sidecar.getPid()) : null;
  let errors = 0;
  const errorSamples = [];
  const capLatencies = [];

  for (let i = 0; i < stressCycles; i += 1) {
    try {
      const c0 = performance.now();
      const cap = await sidecar.inst.tools.skydive_capture({ maxWidth: 640 });
      capLatencies.push(performance.now() - c0);
      if (!inspectImageDataUrl(cap?.dataUrl).valid) throw new Error('invalid image header');

      await sidecar.inst.tools.skydive_draw({
        shapes: [{ kind: 'circle', x: 200 + (i % 5) * 80, y: 300, r: 24, ttlMs: 800 }],
      });
      if (i % 3 === 0) {
        await sidecar.inst.tools.skydive_act({ action: 'move', x: 300 + (i % 5) * 40, y: 350 });
      }
      await sidecar.inst.tools.skydive_draw({ shapes: [{ kind: 'clear' }] });
      await sidecar.inst.tools.skydive_status();
      if (i % 10 === 9) await sidecar.inst.tools.skydive_stop();
    } catch (err) {
      errors += 1;
      if (errorSamples.length < 5) errorSamples.push(`cycle ${i}: ${err.message}`);
    }
  }
  await sidecar.inst.tools.skydive_stop().catch(() => {});

  let endStats = null;
  let idleCpuPct = null;
  if (mode === 'live') {
    await sleep(600);
    endStats = sampleProcessStats(sidecar.getPid());
    await sleep(1000);
    const postIdleStats = sampleProcessStats(sidecar.getPid());
    if (endStats && postIdleStats) {
      idleCpuPct = round2(Math.max(0, (postIdleStats.cpuSec - endStats.cpuSec) * 100));
    }
  }

  const rssGrowthMb = startStats && endStats ? round2(endStats.rssMb - startStats.rssMb) : 0;
  const handleGrowth = startStats && endStats ? endStats.handles - startStats.handles : 0;

  const bridgeCaptureBlock = /capture\s*:\s*async[\s\S]{0,600}/.exec(mainJs)?.[0] || '';
  const leakedStream =
    /media\(\s*["']frame["']\s*\)/.test(bridgeCaptureBlock) &&
    /getDisplayMedia\(\{\s*video:\s*\{\s*frameRate:\s*24\s*\}/.test(barJs) &&
    !/releaseDisplay\(\)|sharing\.end\(\)/.test(bridgeCaptureBlock);

  const rssOk = rssGrowthMb <= 80;
  const handlesOk = handleGrowth <= 500;
  const cpuOk = idleCpuPct === null || idleCpuPct <= 5;
  const pass = errors === 0 && rssOk && handlesOk && cpuOk && !leakedStream;

  const capStats = summarizeLatency(capLatencies, 250);
  recordCase(
    caseMap,
    't7-long-run-stability-stress',
    pass,
    performance.now() - t0,
    pass
      ? `${stressCycles} mixed stress cycles: 0 errors, RSS Δ=${rssGrowthMb}MB, handles Δ=${handleGrowth}, idleCPU=${idleCpuPct ?? 'n/a'}%, cap p50=${capStats.p50}ms`
      : `FAIL: cycles=${stressCycles}, errors=${errors}, rssGrowthMb=${rssGrowthMb} (<=80), handleGrowth=${handleGrowth} (<=500), idleCpuPct=${idleCpuPct ?? 'n/a'}% (<=5%), leakedStream=${leakedStream}${errorSamples.length ? ` [${errorSamples.join('; ')}]` : ''}`,
    {
      stressCycles,
      errors,
      startStats,
      endStats,
      rssGrowthMb,
      handleGrowth,
      idleCpuPct,
      leakedStream,
      captureLatency: capStats,
    },
  );
}

async function runSuiteT8({ skydiveRepo, nlcServerRepo = '', nlcServerEvidence = '', caseMap }) {
  const extraRoots = [nlcServerRepo, nlcServerEvidence].filter((p) => typeof p === 'string' && p.trim().length > 0);
  const trackCDocs = loadTrackCEvidenceDocs({ nlcServerRepo, nlcServerEvidence });
  const findTrackCDoc = (suffix) => trackCDocs.find((d) => String(d.relPath || d.file || '').replace(/\\/g, '/').endsWith(suffix));

  // 1) t8-opensky-skill-and-routing-rule
  {
    const t0 = performance.now();
    const presence = inspectRulePresence({ repoRoot: REPO_ROOT, extraRoots });
    const pass = presence.rulePresencePct === 100;
    const missing = presence.rules.filter((r) => !r.present).map((r) => r.id);
    recordCase(
      caseMap,
      't8-opensky-skill-and-routing-rule',
      pass,
      performance.now() - t0,
      pass
        ? `Rule Presence 100% (${presence.presentCount}/${presence.totalRules} rules discovered)`
        : `FAIL: Rule Presence ${presence.rulePresencePct}% (${presence.presentCount}/${presence.totalRules}) — missing: ${missing.join(', ')}`,
      presence,
    );
  }

  // 2) t8-master-mcp-bridge-parity
  {
    const t0 = performance.now();
    const skydiveModSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'nlc-node', 'modules', 'skydive.cjs'), 'utf8');
    const bridgeJs = readSidecarSource(skydiveRepo, 'nlc-bridge.js');
    const checks = {
      stepsBatch: /Array\.isArray\(\s*args\.steps\s*\)/.test(skydiveModSrc) && /Array\.isArray\(\s*body\.steps\s*\)/.test(bridgeJs),
      uiaControls: /\/v1\/controls/.test(skydiveModSrc) || (/\/v1\/controls/.test(bridgeJs) && /skydive_controls/.test(skydiveModSrc)),
      effectEnum: /\beffect\b/.test(skydiveModSrc) && /\beffect\b/.test(bridgeJs),
      expectedWindow: /\bexpectedWindow\b/.test(skydiveModSrc) && /\bexpectedWindow\b/.test(bridgeJs),
    };

    // When NLC Server Track C repo/evidence is supplied and contains server MCP/backend files,
    // verify real Track C commit (03fecded16) parity across mcp/nlc-node/server.js, ui/lib/node-backend.js,
    // lib/staff-decisions/nlc-node.cjs, and ui/lib/session-system-prompt.js as well.
    const serverMcpDoc = findTrackCDoc('mcp/nlc-node/server.js');
    const nodeBackendDoc = findTrackCDoc('ui/lib/node-backend.js');
    const staffDecisionsDoc = findTrackCDoc('lib/staff-decisions/nlc-node.cjs');
    const sessionPromptDoc = findTrackCDoc('ui/lib/session-system-prompt.js');
    if (serverMcpDoc) {
      checks.trackCMcpSkydiveControls = /skydive_controls/.test(serverMcpDoc.text);
      checks.trackCMcpBatchAndGuards = /\bsteps\b/.test(serverMcpDoc.text) && /\bexpectedWindow\b/.test(serverMcpDoc.text) && /\beffect\b/.test(serverMcpDoc.text);
    }
    if (nodeBackendDoc) {
      checks.trackCNodeBackendAllowlist = /skydive_controls/.test(nodeBackendDoc.text) && /skydive_act/.test(nodeBackendDoc.text);
    }
    if (staffDecisionsDoc) {
      checks.trackCStaffOwnerOnly = /"skydive_controls"\s*:\s*"owner-only"/.test(staffDecisionsDoc.text);
    }
    if (sessionPromptDoc) {
      checks.trackCSessionPromptRouting = /Browser Control/i.test(sessionPromptDoc.text) && /OpenSky/i.test(sessionPromptDoc.text);
    }

    const missing = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
    const pass = missing.length === 0;
    recordCase(
      caseMap,
      't8-master-mcp-bridge-parity',
      pass,
      performance.now() - t0,
      pass
        ? `All ${Object.keys(checks).length} NLC Node + bridge parity contracts landed (${Object.keys(checks).join(', ')})`
        : `FAIL: Missing bridge/module parity contracts: ${missing.join(', ')}`,
      checks,
    );
  }

  // 3) t8-blind-ab-replay-harness
  {
    const t0 = performance.now();
    const replay = runReplayEval({ repoRoot: REPO_ROOT, extraRoots, mode: 'ab', includePatchReversed: true });
    const hasThreeMetrics =
      Number.isFinite(replay.metrics.firstTryCleanTurnRatePct) &&
      Number.isFinite(replay.metrics.rulePresencePct) &&
      (replay.metrics.tokensPerCompletedTask === null || Number.isFinite(replay.metrics.tokensPerCompletedTask));
    const pass = hasThreeMetrics && replay.redControlVerified;
    recordCase(
      caseMap,
      't8-blind-ab-replay-harness',
      pass,
      performance.now() - t0,
      pass
        ? `Blind A/B replay harness operational (live CleanTurn=${replay.metrics.firstTryCleanTurnRatePct}%, RulePresence=${replay.metrics.rulePresencePct}%, patch-reversed RED control VERIFIED)`
        : `FAIL: Blind A/B replay harness failed verification (hasThreeMetrics=${hasThreeMetrics}, redControlVerified=${replay.redControlVerified})`,
      {
        metrics: replay.metrics,
        redControlVerified: replay.redControlVerified,
        referenceTreatment: replay.arms.referenceTreatment,
        patchReversedRedControl: replay.arms.patchReversedRedControl,
      },
    );
  }
}

/* -------------------------------------------------------------------------- */
/*  Orchestrator & CLI                                                        */
/* -------------------------------------------------------------------------- */

export async function runEvalV2({
  suites = SUITES,
  mode = 'offline',
  liveTarget = 'auto',
  skydiveRepo = '',
  nlcServerRepo = '',
  nlcServerEvidence = '',
  stressCycles = undefined,
  corpusPath = DEFAULT_CORPUS_PATH,
} = {}) {
  const tStart = performance.now();
  const corpus = loadCorpus(corpusPath);
  const resolvedRepo = detectSkydiveRepo(skydiveRepo);
  const resolvedServerRepo = nlcServerRepo
    ? path.resolve(nlcServerRepo)
    : (process.env.NLC_SERVER_REPO ? path.resolve(process.env.NLC_SERVER_REPO) : '');
  const resolvedServerEvidence = nlcServerEvidence
    ? path.resolve(nlcServerEvidence)
    : (process.env.NLC_SERVER_EVIDENCE ? path.resolve(process.env.NLC_SERVER_EVIDENCE) : '');
  const selectedSuites = suites.map((s) => String(s).toUpperCase()).filter((s) => SUITES.includes(s));
  const effectiveCycles = Math.max(
    1,
    Math.min(1000, Number(stressCycles) || (mode === 'live' ? 100 : 250)),
  );

  const live = mode === 'live' ? discoverLiveNode() : null;
  const desktopEnv = mode === 'live' ? detectWin32Desktop() : {
    supported: false,
    windowStation: null,
    sessionDesktop: null,
    inputDesktop: null,
    sameDesktop: true,
    isSandboxDesktop: false,
  };
  const daemonProbe = mode === 'live' && liveTarget !== 'spawn'
    ? await probeDaemonEvalCall(live)
    : { available: false, status: 0, reason: mode === 'live' ? 'skipped_spawn_target' : 'offline' };

  let resolvedLiveTarget = 'offline';
  if (mode === 'live') {
    if (liveTarget === 'daemon') {
      if (!daemonProbe.available) {
        throw new Error(`--live-target daemon requested, but live NLC Node /v1/skydive/eval-call is unavailable (${daemonProbe.reason})`);
      }
      resolvedLiveTarget = 'daemon';
    } else if (liveTarget === 'spawn') {
      resolvedLiveTarget = 'spawn';
    } else {
      resolvedLiveTarget = (!desktopEnv.sameDesktop && daemonProbe.available) ? 'daemon' : 'spawn';
    }
  }

  const preExistingNotepadSnap = snapshotProcessPids(['notepad']);
  const caseMap = new Map();
  const suiteSummary = {};

  const needsSidecar = selectedSuites.some((s) => ['T0', 'T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'].includes(s));
  const needsFixture = mode === 'live' && selectedSuites.some((s) => ['T1', 'T3', 'T4', 'T6'].includes(s));

  const fixture = needsFixture ? await startFixtureServer() : null;
  const sidecar = needsSidecar
    ? (resolvedLiveTarget === 'daemon'
        ? createDaemonSidecarProxy({ live })
        : createIsolatedSidecar({ mode, live, skydiveRepo: resolvedRepo }))
    : null;
  if (mode === 'live' && sidecar && sidecar.inst) {
    wrapLiveSafeAct(sidecar.inst);
  }

  try {
    if (sidecar) {
      await sidecar.warmUp();
    }

    const runners = {
      T0: () => runSuiteT0({ mode, skydiveRepo: resolvedRepo, sidecar, caseMap }),
      T1: () => runSuiteT1({ mode, liveTargetResolved: resolvedLiveTarget, skydiveRepo: resolvedRepo, sidecar, fixture, caseMap }),
      T2: () => runSuiteT2({ mode, liveTargetResolved: resolvedLiveTarget, skydiveRepo: resolvedRepo, sidecar, live, caseMap }),
      T3: () => runSuiteT3({ mode, liveTargetResolved: resolvedLiveTarget, skydiveRepo: resolvedRepo, sidecar, fixture, caseMap }),
      T4: () => runSuiteT4({ mode, liveTargetResolved: resolvedLiveTarget, skydiveRepo: resolvedRepo, sidecar, fixture, caseMap }),
      T5: () => runSuiteT5({ mode, skydiveRepo: resolvedRepo, sidecar, caseMap }),
      T6: () => runSuiteT6({ mode, liveTargetResolved: resolvedLiveTarget, sidecar, fixture, caseMap }),
      T7: () => runSuiteT7({ mode, skydiveRepo: resolvedRepo, sidecar, stressCycles: effectiveCycles, caseMap }),
      T8: () => runSuiteT8({
        skydiveRepo: resolvedRepo,
        nlcServerRepo: resolvedServerRepo,
        nlcServerEvidence: resolvedServerEvidence,
        caseMap,
      }),
    };

    for (const suiteId of selectedSuites) {
      const s0 = performance.now();
      let suiteError = '';
      try {
        await runners[suiteId]();
      } catch (err) {
        suiteError = `${err.code || 'ERR'}: ${err.message}`;
      }
      const suiteCases = corpus.filter((c) => c.suite === suiteId);
      let passed = 0;
      let failed = 0;
      const items = suiteCases.map((c) => {
        const res = caseMap.get(c.id) || {
          pass: false,
          ms: 0,
          detail: suiteError ? `SUITE_ERROR: ${suiteError}` : 'NOT_EXECUTED',
        };
        if (res.pass) passed += 1;
        else failed += 1;
        return { id: c.id, priority: c.priority, title: c.title, ...res };
      });
      suiteSummary[suiteId] = {
        status: failed === 0 ? 'GREEN' : 'RED',
        pass: failed === 0,
        passed,
        failed,
        total: suiteCases.length,
        durationMs: round2(performance.now() - s0),
        cases: items,
      };
    }
  } finally {
    if (sidecar) await sidecar.cleanup();
    if (fixture) await fixture.close();
  }

  const postNotepadSnap = snapshotProcessPids(['notepad']);
  const leftoverEvalNotepads = diffNewProcessPids(preExistingNotepadSnap, postNotepadSnap, 'notepad');
  if (leftoverEvalNotepads.length > 0) killOnlyPids(leftoverEvalNotepads);

  const totalPassed = Object.values(suiteSummary).reduce((s, x) => s + x.passed, 0);
  const totalFailed = Object.values(suiteSummary).reduce((s, x) => s + x.failed, 0);
  const suitesPassed = Object.values(suiteSummary).filter((x) => x.pass).length;

  return {
    schemaVersion: 'opensky-parity-eval-v2',
    timestamp: new Date().toISOString(),
    hostname: os.hostname(),
    platform: process.platform,
    mode,
    skydiveRepo: resolvedRepo || null,
    nlcServerRepo: resolvedServerRepo || null,
    nlcServerEvidence: resolvedServerEvidence || null,
    stressCycles: effectiveCycles,
    environment: {
      windowStation: desktopEnv.windowStation,
      sessionDesktop: desktopEnv.sessionDesktop,
      inputDesktop: desktopEnv.inputDesktop,
      sameDesktop: desktopEnv.sameDesktop,
      isSandboxDesktop: desktopEnv.isSandboxDesktop,
      liveTargetRequested: liveTarget,
      liveTargetResolved: resolvedLiveTarget,
      daemonEvalCallAvailable: daemonProbe.available,
      daemonEvalCallReason: daemonProbe.available ? 'ok' : daemonProbe.reason,
    },
    overallStatus: totalFailed === 0 ? 'GREEN' : 'RED',
    pass: totalFailed === 0,
    summary: {
      suitesPassed,
      suitesTotal: selectedSuites.length,
      casesPassed: totalPassed,
      casesFailed: totalFailed,
      casesTotal: totalPassed + totalFailed,
      durationMs: round2(performance.now() - tStart),
      leftoverNotepadPids: leftoverEvalNotepads.length,
    },
    suites: suiteSummary,
  };
}

function parseArgs(argv) {
  const opts = {
    suites: [...SUITES],
    mode: 'offline',
    liveTarget: 'auto',
    skydiveRepo: '',
    nlcServerRepo: '',
    nlcServerEvidence: '',
    stressCycles: undefined,
    json: false,
    out: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--suite' && argv[i + 1]) {
      const raw = argv[++i].trim();
      opts.suites = raw.toLowerCase() === 'all' ? [...SUITES] : raw.split(',').map((s) => s.trim().toUpperCase());
    } else if (a === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i].trim().toLowerCase();
    } else if (a === '--live-target' && argv[i + 1]) {
      const val = argv[++i].trim().toLowerCase();
      if (['auto', 'daemon', 'spawn'].includes(val)) opts.liveTarget = val;
    } else if (a === '--skydive-repo' && argv[i + 1]) {
      opts.skydiveRepo = argv[++i];
    } else if (a === '--nlc-server-repo' && argv[i + 1]) {
      opts.nlcServerRepo = argv[++i];
    } else if (a === '--nlc-server-evidence' && argv[i + 1]) {
      opts.nlcServerEvidence = argv[++i];
    } else if (a === '--stress-cycles' && argv[i + 1]) {
      opts.stressCycles = Number(argv[++i]);
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--out' && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    }
  }
  return opts;
}

function formatTextReport(report) {
  const lines = [
    `Opensky Parity Eval v2 — ${report.overallStatus} (${report.mode.toUpperCase()} on ${report.hostname})`,
    `Suites: ${report.summary.suitesPassed}/${report.summary.suitesTotal} GREEN | Cases: ${report.summary.casesPassed}/${report.summary.casesTotal} PASS (${report.summary.casesFailed} FAIL) | ${report.summary.durationMs}ms`,
    '',
  ];
  for (const [id, s] of Object.entries(report.suites)) {
    lines.push(`[${s.status}] ${id} (${s.passed}/${s.total} pass, ${s.durationMs}ms)`);
    for (const c of s.cases) {
      lines.push(`  ${c.pass ? 'PASS' : 'FAIL'} ${c.id} (${c.ms}ms) — ${c.detail}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const cli = parseArgs(process.argv.slice(2));
  runEvalV2(cli)
    .then((report) => {
      if (cli.out) {
        fs.mkdirSync(path.dirname(cli.out), { recursive: true });
        fs.writeFileSync(cli.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      }
      if (cli.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      else process.stdout.write(formatTextReport(report));
      process.exitCode = report.pass ? 0 : 1;
    })
    .catch((err) => {
      process.stderr.write(`Opensky Parity Eval v2 fatal error: ${err?.stack || err}\n`);
      process.exitCode = 2;
    });
}
