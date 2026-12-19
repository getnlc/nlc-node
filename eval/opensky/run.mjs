#!/usr/bin/env node
/**
 * Opensky Multi-Stage Eval & Grievance Certifier (NN2-2026-12-19-01)
 *
 * Modeled directly on NLC Browser Control's multi-stage certifier
 * (certify-browser-parity.mjs) and NLC's canonical continuous grievance eval
 * corpus pattern. Pure Node.js, zero external npm dependencies.
 *
 * Usage:
 *   node eval/opensky/run.mjs [--stage <stage>] [--mode offline|live]
 *                             [--skydive-repo <path>] [--json] [--out <path>]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_CORPUS_PATH = path.join(__dirname, 'opensky.eval.jsonl');

const require = createRequire(import.meta.url);
const {
  skydiveDescriptor,
  validateDrawShape,
  classifyRisk,
} = require('../../lib/nlc-node/modules/skydive.cjs');
const { createWindow, describeActivity } = require('../../lib/nlc-node/window.cjs');
const { writeSkydiveConfig } = require('../../lib/nlc-node/skydive-config.cjs');
const { resolveSkydiveBinary } = require('../../lib/nlc-node/skydive-install.cjs');
const { readLocalEndpoint } = require('../../lib/nlc-node/local-endpoint.cjs');
const { resolveStateRoot } = require('../../lib/nlc-node/local-state.cjs');

export const STAGES = Object.freeze([
  'smoke',
  'cold-start',
  'geometry',
  'safety',
  'performance',
  'reliability',
  'workflows',
  'stress',
  'grievances',
]);

export const ORANGE3_TARGET_RATIO = 20 / 19; // Browser Control orange-3 chevron aspect ratio
export const ORANGE3_TARGET_CSS_PX = 24;
export const UNICODE_CANONICAL = 'NLC exact Ω 🙂 漢字';

// Valid 1x1 PNG (8-byte magic header 89 50 4E 47 0D 0A 1A 0A)
const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const VALID_PNG_DATA_URL = `data:image/png;base64,${VALID_PNG_BASE64}`;

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Compute latency distribution statistics and budget pass/fail.
 */
export function summarizeLatency(samples, limitMs) {
  const nums = (Array.isArray(samples) ? samples : [])
    .map(Number)
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  const n = nums.length;
  if (n === 0) {
    return { n: 0, min: null, median: null, p90: null, max: null, limitMs, pass: false };
  }
  const min = round2(nums[0]);
  const max = round2(nums[n - 1]);
  const mid = Math.floor(n / 2);
  const medianRaw = n % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  const p90Idx = Math.min(n - 1, Math.max(0, Math.ceil(n * 0.9) - 1));
  const median = round2(medianRaw);
  const p90 = round2(nums[p90Idx]);
  const pass = Number.isFinite(limitMs) ? p90 <= limitMs : true;
  return { n, min, median, p90, max, limitMs, pass };
}

/**
 * Validate PNG or JPEG magic bytes inside a base64 data URL.
 */
export function isValidImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return false;
  const match = /^data:image\/(png|jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) return false;
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length < 8) return false;
  const isPng =
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  return isPng || isJpeg;
}

/**
 * Load and validate the canonical JSONL grievance & eval corpus.
 */
export function loadCorpus(corpusPath = DEFAULT_CORPUS_PATH) {
  const raw = fs.readFileSync(corpusPath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const seen = new Set();
  const cases = [];
  for (let i = 0; i < lines.length; i += 1) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      throw new Error(`Invalid JSON on line ${i + 1} of ${corpusPath}: ${err.message}`);
    }
    for (const field of ['id', 'category', 'stage', 'source', 'title', 'input', 'expected']) {
      if (parsed[field] === undefined || parsed[field] === null || parsed[field] === '') {
        throw new Error(`Case on line ${i + 1} missing required field "${field}"`);
      }
    }
    if (seen.has(parsed.id)) {
      throw new Error(`Duplicate eval case id "${parsed.id}"`);
    }
    seen.add(parsed.id);
    cases.push(parsed);
  }
  return cases;
}

/**
 * Auto-detect Opensky/Skydive sidecar source checkout or unpacked resources/app.
 */
export function detectSkydiveRepo(explicitPath = '') {
  if (explicitPath) {
    if (explicitPath === 'none') return '';
    return path.resolve(explicitPath);
  }
  const envPath = process.env.OPENSKY_REPO || process.env.SKYDIVE_REPO || '';
  if (envPath && fs.existsSync(envPath)) return path.resolve(envPath);

  const liveStateRoot = process.env.NLC_NODE_STATE_ROOT || resolveStateRoot();
  const candidates = [
    path.join(liveStateRoot, 'skydive', 'current', 'resources', 'app'),
    path.resolve(REPO_ROOT, '..', 'skydive'),
    path.resolve(REPO_ROOT, '..', 'nlc-skydive-wt'),
    path.join(os.homedir(), 'nlc-skydive-wt'),
    path.join(os.homedir(), 'skydive'),
  ];
  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'app', 'overlay.js')) ||
      fs.existsSync(path.join(dir, 'overlay.js'))
    ) {
      return dir;
    }
  }
  return '';
}

/* -------------------------------------------------------------------------- */
/*  Geometry Analysis (SVG Path BBox, CSS Resolution, 32:9 & 16:9 Isotropy)   */
/* -------------------------------------------------------------------------- */

/**
 * Compute bounding box of an SVG path `d` attribute (supports M/m, L/l, H/h,
 * V/v, Q/q, C/c, T/t, S/s, A/a, Z/z, including compact implicit commands).
 */
export function computeSvgPathBBox(d) {
  if (typeof d !== 'string' || !d.trim()) return null;
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const addPoint = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  const nextNum = () => Number(tokens[i++]);
  const isCmd = (tok) => /^[a-zA-Z]$/.test(tok);

  while (i < tokens.length) {
    if (isCmd(tokens[i])) {
      cmd = tokens[i++];
    } else if (!cmd) {
      break;
    }
    const rel = cmd === cmd.toLowerCase();
    const upper = cmd.toUpperCase();

    if (upper === 'Z') {
      cx = sx;
      cy = sy;
      addPoint(cx, cy);
      cmd = '';
      continue;
    }

    if (upper === 'M') {
      const x = nextNum();
      const y = nextNum();
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      sx = cx;
      sy = cy;
      addPoint(cx, cy);
      cmd = rel ? 'l' : 'L';
      continue;
    }

    if (upper === 'L' || upper === 'T') {
      const x = nextNum();
      const y = nextNum();
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      addPoint(cx, cy);
      continue;
    }

    if (upper === 'H') {
      const x = nextNum();
      cx = rel ? cx + x : x;
      addPoint(cx, cy);
      continue;
    }

    if (upper === 'V') {
      const y = nextNum();
      cy = rel ? cy + y : y;
      addPoint(cx, cy);
      continue;
    }

    if (upper === 'Q' || upper === 'S') {
      const x1 = rel ? cx + nextNum() : nextNum();
      const y1 = rel ? cy + nextNum() : nextNum();
      const x2 = rel ? cx + nextNum() : nextNum();
      const y2 = rel ? cy + nextNum() : nextNum();
      for (const t of [0.25, 0.5, 0.75, 1]) {
        const u = 1 - t;
        addPoint(u * u * cx + 2 * u * t * x1 + t * t * x2, u * u * cy + 2 * u * t * y1 + t * t * y2);
      }
      cx = x2;
      cy = y2;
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
      cx = x3;
      cy = y3;
      continue;
    }

    if (upper === 'A') {
      nextNum();
      nextNum();
      nextNum();
      nextNum();
      nextNum();
      const x = nextNum();
      const y = nextNum();
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      addPoint(cx, cy);
      continue;
    }

    break;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return null;
  const width = maxX - minX;
  const height = maxY - minY;
  return {
    minX: round2(minX),
    minY: round2(minY),
    maxX: round2(maxX),
    maxY: round2(maxY),
    width: round2(width),
    height: round2(height),
    aspectRatio: height > 0 ? width / height : 0,
  };
}

function extractCssBlock(cssText, selectorPattern) {
  const re = new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`, 'g');
  const props = {};
  let match;
  while ((match = re.exec(cssText)) !== null) {
    const body = match[1];
    for (const decl of body.split(';')) {
      const idx = decl.indexOf(':');
      if (idx === -1) continue;
      const key = decl.slice(0, idx).trim().toLowerCase();
      const val = decl.slice(idx + 1).trim();
      if (key) props[key] = val;
    }
  }
  return props;
}

function resolveCssLength(rawValue, viewportDim, fallbackPx = null) {
  if (!rawValue) return { px: fallbackPx, viewportCoupled: false };
  const s = String(rawValue).trim();
  const pxMatch = /^([-+]?\d*\.?\d+)px$/i.exec(s);
  if (pxMatch) return { px: Number(pxMatch[1]), viewportCoupled: false };
  const vwMatch = /^([-+]?\d*\.?\d+)vw$/i.exec(s);
  if (vwMatch) return { px: (Number(vwMatch[1]) / 100) * viewportDim.width, viewportCoupled: true };
  const vhMatch = /^([-+]?\d*\.?\d+)vh$/i.exec(s);
  if (vhMatch) return { px: (Number(vhMatch[1]) / 100) * viewportDim.height, viewportCoupled: true };
  const pctMatch = /^([-+]?\d*\.?\d+)%$/i.exec(s);
  if (pctMatch) return { px: (Number(pctMatch[1]) / 100) * viewportDim.axis, viewportCoupled: true };
  const numMatch = /^([-+]?\d*\.?\d+)$/.exec(s);
  if (numMatch) return { px: Number(numMatch[1]), viewportCoupled: false };
  return { px: fallbackPx, viewportCoupled: false };
}

function extractScaleTransform(transformValue) {
  if (!transformValue) return { sx: 1, sy: 1 };
  let sx = 1;
  let sy = 1;
  const scaleXY = /scale\(\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*\)/i.exec(transformValue);
  if (scaleXY) {
    sx *= Number(scaleXY[1]);
    sy *= Number(scaleXY[2]);
  }
  const scaleX = /scaleX\(\s*([-+]?\d*\.?\d+)\s*\)/i.exec(transformValue);
  if (scaleX) sx *= Number(scaleX[1]);
  const scaleY = /scaleY\(\s*([-+]?\d*\.?\d+)\s*\)/i.exec(transformValue);
  if (scaleY) sy *= Number(scaleY[1]);
  return { sx, sy };
}

function parseViewBox(str) {
  const m = /([-+]?\d*\.?\d+)[\s,]+([-+]?\d*\.?\d+)[\s,]+([-+]?\d*\.?\d+)[\s,]+([-+]?\d*\.?\d+)/.exec(str || '');
  if (!m) return null;
  return { x: Number(m[1]), y: Number(m[2]), width: Number(m[3]), height: Number(m[4]) };
}

function evaluateChevronElement({ name, viewBox, preserveAspectRatio, pathD, cssWidth, cssHeight, transform, viewport }) {
  const errors = [];
  const par = String(preserveAspectRatio || 'xMidYMid meet').trim();
  const parNone = /^none$/i.test(par);
  if (parNone) errors.push(`${name}: preserveAspectRatio="none" stretches SVG non-uniformly`);

  const wResolved = resolveCssLength(cssWidth, { width: viewport.width, height: viewport.height, axis: viewport.width }, null);
  const hResolved = resolveCssLength(cssHeight, { width: viewport.width, height: viewport.height, axis: viewport.height }, null);
  if (wResolved.viewportCoupled || hResolved.viewportCoupled) {
    errors.push(`${name}: CSS dimensions use viewport-coupled units (${cssWidth} x ${cssHeight})`);
  }

  let boxW = wResolved.px;
  let boxH = hResolved.px;
  if (!Number.isFinite(boxW) && Number.isFinite(boxH) && viewBox) {
    boxW = (boxH * viewBox.width) / viewBox.height;
  }
  if (!Number.isFinite(boxH) && Number.isFinite(boxW) && viewBox) {
    boxH = (boxW * viewBox.height) / viewBox.width;
  }

  const { sx, sy } = extractScaleTransform(transform);
  const bbox = pathD ? computeSvgPathBBox(pathD) : null;
  const geomW = bbox && bbox.width > 0 ? bbox.width : viewBox ? viewBox.width : 0;
  const geomH = bbox && bbox.height > 0 ? bbox.height : viewBox ? viewBox.height : 0;

  let renderedW = 0;
  let renderedH = 0;
  if (viewBox && viewBox.width > 0 && viewBox.height > 0 && Number.isFinite(boxW) && Number.isFinite(boxH)) {
    if (parNone) {
      renderedW = geomW * (boxW / viewBox.width) * Math.abs(sx);
      renderedH = geomH * (boxH / viewBox.height) * Math.abs(sy);
    } else {
      const uniformScale = Math.min(boxW / viewBox.width, boxH / viewBox.height);
      renderedW = geomW * uniformScale * Math.abs(sx);
      renderedH = geomH * uniformScale * Math.abs(sy);
    }
  } else if (Number.isFinite(boxW) && Number.isFinite(boxH)) {
    renderedW = boxW * Math.abs(sx);
    renderedH = boxH * Math.abs(sy);
  }

  const renderedAspect = renderedH > 0 ? renderedW / renderedH : 0;
  const aspectErrorPct =
    renderedAspect > 0
      ? (Math.abs(renderedAspect - ORANGE3_TARGET_RATIO) / ORANGE3_TARGET_RATIO) * 100
      : 100;

  // Browser Control orange-3 standard: 24x24 CSS px box (or 24 x 22.8 matching 20:19)
  const expectedBoxHMin = ORANGE3_TARGET_CSS_PX / ORANGE3_TARGET_RATIO - 0.6;
  const cssSizeOk =
    Number.isFinite(boxW) &&
    Number.isFinite(boxH) &&
    Math.abs(boxW - ORANGE3_TARGET_CSS_PX) <= 0.6 &&
    boxH >= expectedBoxHMin &&
    boxH <= ORANGE3_TARGET_CSS_PX + 0.6;

  if (!cssSizeOk) {
    errors.push(
      `${name}: CSS box ${round2(boxW || 0)}x${round2(boxH || 0)}px does not match orange-3 24x24 CSS px`,
    );
  }
  if (aspectErrorPct >= 1) {
    errors.push(
      `${name}: rendered aspect ratio ${round2(renderedAspect)} deviates ${round2(aspectErrorPct)}% from 20:19 (${round2(ORANGE3_TARGET_RATIO)})`,
    );
  }

  return {
    name,
    viewport,
    viewBox,
    preserveAspectRatio: par,
    cssBox: { width: round2(boxW || 0), height: round2(boxH || 0) },
    pathBBox: bbox,
    renderedPx: { width: round2(renderedW), height: round2(renderedH) },
    renderedAspectRatio: round2(renderedAspect),
    targetAspectRatio: round2(ORANGE3_TARGET_RATIO),
    aspectErrorPct: round2(aspectErrorPct),
    pass: errors.length === 0,
    errors,
  };
}

/**
 * Analyze Opensky overlay chevron & shape geometry from sidecar source files.
 */
export function analyzeOverlayGeometry(sourceDir) {
  const appDir = fs.existsSync(path.join(sourceDir, 'app', 'overlay.js'))
    ? path.join(sourceDir, 'app')
    : sourceDir;
  const labelJsPath = path.join(appDir, 'label.js');
  const labelCssPath = path.join(appDir, 'label.css');
  const overlayJsPath = path.join(appDir, 'overlay.js');

  const missing = [labelJsPath, labelCssPath, overlayJsPath].filter((p) => !fs.existsSync(p));
  if (missing.length > 0) {
    return {
      found: false,
      appDir,
      error: `Missing sidecar overlay files: ${missing.map((p) => path.basename(p)).join(', ')}`,
      ultrawide32x9: { pass: false, errors: ['Sidecar overlay source not found'] },
      standard16x9: { pass: false, errors: ['Sidecar overlay source not found'] },
      overlayShapes32x9: { pass: false, errors: ['Sidecar overlay source not found'] },
    };
  }

  const labelJs = fs.readFileSync(labelJsPath, 'utf8');
  const labelCss = fs.readFileSync(labelCssPath, 'utf8');
  const overlayJs = fs.readFileSync(overlayJsPath, 'utf8');
  const overlayHtmlPath = path.join(appDir, 'overlay.html');
  const overlayHtml = fs.existsSync(overlayHtmlPath)
    ? fs.readFileSync(overlayHtmlPath, 'utf8')
    : '';
  const overlayGeomPath = path.join(appDir, 'overlay-geometry.js');
  let overlayGeom = null;
  if (fs.existsSync(overlayGeomPath)) {
    const resolvedGeom = require.resolve(overlayGeomPath);
    delete require.cache[resolvedGeom];
    overlayGeom = require(resolvedGeom);
  }

  // Parse label chevron from label.js (+ overlay-geometry.js when wired) + label.css
  const labelUsesSharedOrange3 =
    Boolean(overlayGeom && typeof overlayGeom.orange3ChevronSvg === 'function') &&
    /orange3ChevronSvg/.test(labelJs) &&
    (!overlayHtml || /overlay-geometry\.js/.test(overlayHtml));
  const labelSvgSource = labelUsesSharedOrange3
    ? overlayGeom.orange3ChevronSvg({
        orientation: 'down',
        sizePx: ORANGE3_TARGET_CSS_PX,
        idPrefix: 'opensky-label-1',
      })
    : labelJs;
  const labelVbMatch =
    /setAttribute\(\s*["']viewBox["']\s*,\s*["']([^"']+)["']\s*\)/.exec(labelSvgSource) ||
    /viewBox=["']([^"']+)["']/.exec(labelSvgSource);
  const labelParMatch =
    /setAttribute\(\s*["']preserveAspectRatio["']\s*,\s*["']([^"']+)["']\s*\)/.exec(labelSvgSource) ||
    /preserveAspectRatio=["']([^"']+)["']/.exec(labelSvgSource);
  const labelPathMatch = /<path[^>]*\bd=["']([^"']+)["']/i.exec(labelSvgSource);
  const labelSvgCss = extractCssBlock(labelCss, '\\.label\\s+svg');

  // Parse pointer chevron from overlay.js (movePointer, + overlay-geometry.js when wired) + label.css
  const pointerSectionMatch = /function\s+movePointer[\s\S]*?^\}/m.exec(overlayJs);
  const pointerSrc = pointerSectionMatch ? pointerSectionMatch[0] : overlayJs;
  const pointerUsesSharedOrange3 =
    Boolean(overlayGeom && typeof overlayGeom.orange3ChevronSvg === 'function') &&
    /orange3ChevronSvg/.test(pointerSrc) &&
    (!overlayHtml || /overlay-geometry\.js/.test(overlayHtml));
  const pointerSvgSource = pointerUsesSharedOrange3
    ? overlayGeom.orange3ChevronSvg({
        orientation: 'pointer',
        sizePx: ORANGE3_TARGET_CSS_PX,
        idPrefix: 'opensky-pointer',
      })
    : pointerSrc;
  const ptrVbMatch =
    /viewBox=["']([^"']+)["']/.exec(pointerSvgSource) ||
    /setAttribute\(\s*["']viewBox["']\s*,\s*["']([^"']+)["']\s*\)/.exec(pointerSvgSource);
  const ptrParMatch =
    /preserveAspectRatio=["']([^"']+)["']/.exec(pointerSvgSource) ||
    /setAttribute\(\s*["']preserveAspectRatio["']\s*,\s*["']([^"']+)["']\s*\)/.exec(pointerSvgSource);
  const ptrPathMatch = /<path[^>]*\bd=["']([^"']+)["']/i.exec(pointerSvgSource);
  const ptrContainerCss = extractCssBlock(labelCss, '\\.pointer');
  const ptrSvgCss = extractCssBlock(labelCss, '\\.pointer\\s+svg');

  const evaluateViewport = (viewport) => {
    const labelChevron = evaluateChevronElement({
      name: 'label-chevron',
      viewBox: parseViewBox(labelVbMatch ? labelVbMatch[1] : ''),
      preserveAspectRatio: labelParMatch ? labelParMatch[1] : 'xMidYMid meet',
      pathD: labelPathMatch ? labelPathMatch[1] : '',
      cssWidth: labelSvgCss.width,
      cssHeight: labelSvgCss.height,
      transform: labelSvgCss.transform,
      viewport,
    });
    const pointerChevron = evaluateChevronElement({
      name: 'pointer-chevron',
      viewBox: parseViewBox(ptrVbMatch ? ptrVbMatch[1] : ''),
      preserveAspectRatio: ptrParMatch ? ptrParMatch[1] : 'xMidYMid meet',
      pathD: ptrPathMatch ? ptrPathMatch[1] : '',
      cssWidth: ptrSvgCss.width || ptrContainerCss.width,
      cssHeight: ptrSvgCss.height || ptrContainerCss.height,
      transform: `${ptrContainerCss.transform || ''} ${ptrSvgCss.transform || ''}`.trim(),
      viewport,
    });
    const errors = [...labelChevron.errors, ...pointerChevron.errors];
    return {
      viewport,
      labelChevron,
      pointerChevron,
      pass: errors.length === 0,
      errors,
    };
  };

  const ultrawide32x9 = evaluateViewport({ width: 5120, height: 1440 });
  const standard16x9 = evaluateViewport({ width: 1920, height: 1080 });
  const matchesUltrawide =
    ultrawide32x9.labelChevron.renderedAspectRatio === standard16x9.labelChevron.renderedAspectRatio &&
    ultrawide32x9.pointerChevron.renderedAspectRatio === standard16x9.pointerChevron.renderedAspectRatio &&
    ultrawide32x9.labelChevron.renderedPx.width === standard16x9.labelChevron.renderedPx.width &&
    ultrawide32x9.pointerChevron.renderedPx.width === standard16x9.pointerChevron.renderedPx.width;
  if (!matchesUltrawide) {
    standard16x9.errors.push('16:9 and 32:9 chevron geometries do not match identically');
    standard16x9.pass = false;
  }

  // Evaluate overlay shapes isotropy on 5120x1440
  const shapeErrors = [];
  const usesSharedShapeGeometry =
    Boolean(overlayGeom && typeof overlayGeom.shapeGeometry === 'function') &&
    /shapeGeometry\s*\(/.test(overlayJs);

  // 1) Circle isotropy
  let sharedCircleIsotropic = false;
  if (usesSharedShapeGeometry) {
    const circle32x9 = overlayGeom.shapeGeometry(
      { kind: 'circle', x: 500, y: 500, r: 30 },
      5120,
      1440,
    );
    const expectedR = (30 * Math.min(5120, 1440)) / 1000;
    sharedCircleIsotropic =
      circle32x9 &&
      Math.abs(circle32x9.r - expectedR) < 1e-6 &&
      circle32x9.preserveAspectRatio === 'xMidYMid meet' &&
      circle32x9.viewBox === '0 0 5120 1440';
  }
  const hasIsotropicCircleRadius =
    sharedCircleIsotropic ||
    /Math\.min\(\s*innerWidth\s*,\s*innerHeight\s*\)/.test(overlayJs) ||
    (/drawCircle\([^)]*\)/.test(overlayJs) && !/rx\s*=.*innerWidth[\s\S]{0,120}ry\s*=.*innerHeight/.test(overlayJs));
  const circleEqualDims =
    /place\(\s*el\s*,\s*(?:geom\.)?cx\s*-\s*radius\s*,\s*(?:geom\.)?cy\s*-\s*radius\s*,\s*radius\s*\*\s*2\s*,\s*radius\s*\*\s*2\s*\)/.test(overlayJs) ||
    /width\s*:\s*.*radius\s*\*\s*2[\s\S]{0,80}height\s*:\s*.*radius\s*\*\s*2/.test(overlayJs);
  const circleStretched =
    /rx\s*=.*innerWidth/.test(overlayJs) && /ry\s*=.*innerHeight/.test(overlayJs);
  const circleAspectRatio = circleStretched ? round2(5120 / 1440) : 1;
  if (!hasIsotropicCircleRadius || !circleEqualDims || circleStretched) {
    shapeErrors.push(
      `circle shape is not strictly isotropic 1:1 CSS px on 5120x1440 (aspect=${circleAspectRatio})`,
    );
  }

  // 2) Arrowhead wings in pixel space (not stretched by 0..1000 viewBox + preserveAspectRatio="none")
  const arrowSectionMatch = /function\s+drawArrow[\s\S]*?^\}/m.exec(overlayJs);
  const arrowSrc = arrowSectionMatch ? arrowSectionMatch[0] : overlayJs;
  const arrowUsesPixelViewBox =
    /viewBox["']?\s*,\s*`0 0 \$\{innerWidth\} \$\{innerHeight\}`/.test(arrowSrc) ||
    /viewBox.*innerWidth.*innerHeight/.test(arrowSrc);
  const arrowUsesParNone = /preserveAspectRatio["']?\s*[,=]\s*["']none["']/i.test(arrowSrc);
  const arrowUsesNormalized1000 = /viewBox["']?\s*[,=]\s*["']0\s+0\s+1000\s+1000["']/i.test(arrowSrc);
  let sharedArrowIsotropic = true;
  if (usesSharedShapeGeometry) {
    const arrow32x9 = overlayGeom.shapeGeometry(
      { kind: 'arrow', x1: 100, y1: 500, x2: 900, y2: 500 },
      5120,
      1440,
    );
    const midX = (arrow32x9.ax1 + arrow32x9.ax2) / 2;
    const midY = (arrow32x9.ay1 + arrow32x9.ay2) / 2;
    const headLen = Math.hypot(arrow32x9.x2 - midX, arrow32x9.y2 - midY);
    const wingSpan = Math.hypot(arrow32x9.ax2 - arrow32x9.ax1, arrow32x9.ay2 - arrow32x9.ay1);
    sharedArrowIsotropic =
      arrow32x9.viewBox === '0 0 5120 1440' &&
      arrow32x9.preserveAspectRatio === 'xMidYMid meet' &&
      Math.abs(headLen - 16) < 1e-4 &&
      Math.abs(wingSpan - 15) < 1e-4;
  }
  if (!arrowUsesPixelViewBox || arrowUsesParNone || arrowUsesNormalized1000 || !sharedArrowIsotropic) {
    shapeErrors.push(
      'arrow SVG does not render in isotropic 1:1 CSS pixel viewBox on 5120x1440 (risks 3.56x arrowhead stretch)',
    );
  }

  // 3) Stroke widths isotropic (CSS px, no global non-uniform scale or preserveAspectRatio="none")
  const overlayHasParNone = /preserveAspectRatio["']?\s*[,=]\s*["']none["']/i.test(overlayJs);
  const cssCircle = extractCssBlock(labelCss, '\\.circle');
  const cssBox = extractCssBlock(labelCss, '\\.box');
  const cssArrowLine = extractCssBlock(labelCss, '\\.arrow\\s+line');
  const strokesIsotropic =
    !overlayHasParNone &&
    /\d+px/.test(cssCircle.border || '') &&
    /\d+px/.test(cssBox.border || '') &&
    /^\d+(?:\.\d+)?(?:px)?$/.test((cssArrowLine['stroke-width'] || '').trim());
  if (!strokesIsotropic) {
    shapeErrors.push('overlay stroke widths or borders are not strictly isotropic CSS px');
  }

  const overlayShapes32x9 = {
    viewport: { width: 5120, height: 1440 },
    circleAspectRatio,
    arrowPixelSpace: arrowUsesPixelViewBox && !arrowUsesParNone && !arrowUsesNormalized1000,
    isotropicStrokes: strokesIsotropic,
    pass: shapeErrors.length === 0,
    errors: shapeErrors,
  };

  return {
    found: true,
    appDir,
    ultrawide32x9,
    standard16x9,
    overlayShapes32x9,
  };
}

/**
 * Self-check negative control: proves geometry analyzer rejects 3.56x stretched 32:9 geometry.
 */
export function runGeometryNegativeControl() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-geom-neg-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'label.js'),
      `function pointer() {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 20 19");
        svg.setAttribute("preserveAspectRatio", "none");
        svg.innerHTML = '<path d="M0 19 L10 0 L20 19 L10 14 Z"/>';
        return svg;
      }\n`,
    );
    fs.writeFileSync(
      path.join(dir, 'label.css'),
      `.label svg { width: 85.33px; height: 24px; }
.pointer { width: 85.33px; height: 24px; }
.pointer svg { width: 85.33px; height: 24px; }
.circle { border: 3px solid #ff6a00; }
.box { border: 3px solid #ff6a00; }
.arrow line { stroke-width: 4; }\n`,
    );
    fs.writeFileSync(
      path.join(dir, 'overlay.js'),
      `function drawCircle(el, cx, cy, r) {
        const rx = (r * innerWidth) / 1000;
        const ry = (r * innerHeight) / 1000;
        place(el, cx - rx, cy - ry, rx * 2, ry * 2);
      }
      function drawArrow(el, x1, y1, x2, y2) {
        svg.setAttribute("viewBox", "0 0 1000 1000");
        svg.setAttribute("preserveAspectRatio", "none");
      }
      function movePointer() {
        peak.innerHTML = '<svg viewBox="0 0 20 19" preserveAspectRatio="none"><path d="M0 19 L10 0 L20 19 L10 14 Z"/></svg>';
      }\n`,
    );
    const analysis = analyzeOverlayGeometry(dir);
    const detectedStretch =
      !analysis.ultrawide32x9.pass &&
      !analysis.overlayShapes32x9.pass &&
      analysis.ultrawide32x9.labelChevron.aspectErrorPct > 200;
    return {
      pass: detectedStretch,
      detectedAspectRatio: analysis.ultrawide32x9.labelChevron.renderedAspectRatio,
      detectedAspectErrorPct: analysis.ultrawide32x9.labelChevron.aspectErrorPct,
      detectedCircleAspectRatio: analysis.overlayShapes32x9.circleAspectRatio,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------------------- */
/*  Branding Inspection (NLC Node Window + Module + Sidecar HTML Titles)      */
/* -------------------------------------------------------------------------- */

function extractUserFacingTextFromHtml(html) {
  const pieces = [];
  // Extract user-facing attributes (tooltips, aria-labels, title, placeholder)
  const attrRe = /\b(?:data-tip|aria-label|title|placeholder)="([^"]*)"/gi;
  let m;
  while ((m = attrRe.exec(html)) !== null) {
    pieces.push(m[1]);
  }
  // Strip <script> and <style> blocks, then strip HTML tags for visible text
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  pieces.push(stripped);
  return pieces.join(' | ');
}

export async function checkBrandingSources({ skydiveRepo = '' } = {}) {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-brand-'));
  const leaks = [];
  let openskySeen = false;
  try {
    const inst = skydiveDescriptor({
      stateRoot: tmpState,
      platform: 'win32',
      resolveBinary: () => '',
    }).create({});

    const win = createWindow({
      grants: { list: () => [], isPaused: () => false, setPaused: async () => {} },
      actionLog: { tools: { log_recent: async () => ({ entries: [] }) } },
      connectionState: { getState: () => 'connected' },
      machineName: 'Eval PC',
      skydiveState: {
        getStatus: () => inst.statusSnapshot(),
        setEnabled: (v) => inst.setEnabled(v),
        updateSettings: (p) => inst.updateSettings(p),
        saveKey: async () => ({ hasKey: true, provider: 'gemini-live', keyHint: '••••1234' }),
        clearKey: async () => ({ hasKey: false, provider: '', keyHint: '' }),
        checkUpdate: async () => ({ status: 'up-to-date', version: '0.1.0' }),
      },
    });

    const scanSurface = (surface, text) => {
      if (/\bopensky\b/i.test(text)) openskySeen = true;
      const matches = text.match(/\bskydive\b/gi);
      if (matches && matches.length > 0) {
        const snippet = text.slice(Math.max(0, text.search(/\bskydive\b/i) - 30), text.search(/\bskydive\b/i) + 60);
        leaks.push({ surface, count: matches.length, sample: snippet.trim() });
      }
    };

    // 1. NLC Node tray window HTML (view + settings + tooltips + aria-labels)
    const view = await win.windowApi('GET', '/v1/window/view');
    scanSurface('window-view', extractUserFacingTextFromHtml(view.text || ''));

    // 2. Activity labels
    for (const tool of ['skydive_capture', 'skydive_draw', 'skydive_act', 'skydive_stop']) {
      const desc = describeActivity({ tool, ts: new Date().toISOString(), ok: true });
      scanSurface(`window-activity:${tool}`, desc.text || '');
    }

    // 3. Window API status messages
    const toggleRes = await win.windowApi('POST', '/v1/window/skydive/toggle', { enabled: false });
    scanSurface('window-messages:toggle', toggleRes?.json?.message || '');
    const settingsRes = await win.windowApi('POST', '/v1/window/skydive/settings', { mode: 'hybrid' });
    scanSurface('window-messages:settings', settingsRes?.json?.message || '');
    const updateRes = await win.windowApi('POST', '/v1/window/skydive/update', {});
    scanSurface('window-messages:update', updateRes?.json?.message || '');

    // 4. Module user-facing error messages
    try {
      await inst.tools.skydive_capture({});
    } catch (err) {
      scanSurface('module-messages:disabled', err.message || '');
    }
    await inst.setEnabled(true);
    try {
      await inst.tools.skydive_capture({});
    } catch (err) {
      scanSurface('module-messages:not-installed', err.message || '');
    }
    try {
      await inst.tools.skydive_act({ action: 'unknown_action_xyz' });
    } catch (err) {
      scanSurface('module-messages:unknown-action', err.message || '');
    }

    // 5. Sidecar Overlay & Confirm HTML titles
    if (skydiveRepo) {
      const appDir = fs.existsSync(path.join(skydiveRepo, 'app')) ? path.join(skydiveRepo, 'app') : skydiveRepo;
      const overlayHtmlPath = path.join(appDir, 'overlay.html');
      if (fs.existsSync(overlayHtmlPath)) {
        const overlayHtml = fs.readFileSync(overlayHtmlPath, 'utf8');
        const titleMatch = /<title>([^<]*)<\/title>/i.exec(overlayHtml);
        scanSurface('sidecar-overlay-title', titleMatch ? titleMatch[1] : '');
      }
      const confirmHtmlPath = path.join(appDir, 'nlc-confirm.html');
      if (fs.existsSync(confirmHtmlPath)) {
        const confirmHtml = fs.readFileSync(confirmHtmlPath, 'utf8');
        scanSurface('sidecar-confirm-html', extractUserFacingTextFromHtml(confirmHtml));
      }
    }

    await inst.stop();
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }

  return {
    pass: openskySeen && leaks.length === 0,
    openskySeen,
    leakCount: leaks.length,
    leaks,
  };
}

/* -------------------------------------------------------------------------- */
/*  Sidecar Open-Action Source Inspection (Offline Sidecar Regression Check)  */
/* -------------------------------------------------------------------------- */

export function checkSidecarOpenSource(skydiveRepo) {
  if (!skydiveRepo) {
    return { found: false, windowsExeSupported: true, httpsUrlSupported: true, disallowed4xxSupported: true, issues: [] };
  }
  const appDir = fs.existsSync(path.join(skydiveRepo, 'app')) ? path.join(skydiveRepo, 'app') : skydiveRepo;
  const mainJsPath = path.join(appDir, 'main.js');
  if (!fs.existsSync(mainJsPath)) {
    return { found: false, windowsExeSupported: true, httpsUrlSupported: true, disallowed4xxSupported: true, issues: [] };
  }
  const mainJs = fs.readFileSync(mainJsPath, 'utf8');
  const openFnMatch = /async\s+function\s+openProgram[\s\S]*?^\}/m.exec(mainJs);
  const openFn = openFnMatch ? openFnMatch[0] : '';
  const commandsJsPath = path.join(appDir, 'commands.js');
  const bridgeJsPath = path.join(appDir, 'nlc-bridge.js');
  const issues = [];

  // When sidecar routes /v1/act -> act() -> validate(steps) (commands.js) -> openProgram(),
  // execute the real commands.validate() + verify nlc-bridge HTTP 400 mapping and openProgram() dispatch.
  let commandsValidatedExe = false;
  let commandsValidatedHttps = false;
  let commandsRejectedBad400 = false;
  const mainValidatesBeforeOpen =
    /\bvalidate\s*\(\s*steps\s*\)/.test(mainJs) && /\bvalidate\s*\(\s*\[\s*s(?:tep)?\s*\]\s*\)/.test(mainJs);
  const openHandlesHttps =
    /https\?:\\\/\\\//i.test(openFn) && /shell\.openExternal\s*\(\s*name\s*\)/.test(openFn);
  const openHandlesExeSpawn = /\.endsWith\(\s*["']\.exe["']\s*\)/.test(openFn);
  const bridgeMaps400 =
    fs.existsSync(bridgeJsPath) &&
    /Number\(\s*err\s*&&\s*err\.statusCode\s*\)/.test(fs.readFileSync(bridgeJsPath, 'utf8'));

  if (mainValidatesBeforeOpen && fs.existsSync(commandsJsPath)) {
    try {
      const resolvedCmds = require.resolve(commandsJsPath);
      delete require.cache[resolvedCmds];
      const cmds = require(resolvedCmds);
      if (typeof cmds.validate === 'function' && cmds.programs) {
        const exeOut = cmds.validate([{ action: 'open', text: 'notepad.exe' }]);
        const calcOut = cmds.validate([{ action: 'open', text: 'calc.exe' }]);
        const notepadKey = exeOut?.[0]?.text;
        const calcKey = calcOut?.[0]?.text;
        commandsValidatedExe =
          Boolean(notepadKey && cmds.programs[notepadKey]?.[1] === 'notepad.exe') &&
          Boolean(calcKey && cmds.programs[calcKey]?.[1] === 'calc.exe') &&
          openHandlesExeSpawn;

        const httpsOut = cmds.validate([{ action: 'open', text: 'https://example.com' }]);
        commandsValidatedHttps =
          httpsOut?.[0]?.text === 'https://example.com/' && openHandlesHttps;

        const badTargets = [
          'javascript:alert(1)',
          'file:///C:/Windows/win.ini',
          'totally-unknown-app-xyz.exe',
        ];
        commandsRejectedBad400 =
          bridgeMaps400 &&
          badTargets.every((bad) => {
            try {
              cmds.validate([{ action: 'open', text: bad }]);
              return false;
            } catch (err) {
              return Number(err && err.statusCode) === 400;
            }
          });
      }
    } catch {
      /* fall back to static main.js inspection */
    }
  }

  // Bug pattern in unfixed sidecar: unvalidated `const target = programs[name][mac ? 0 : 1];` throws TypeError (HTTP 500)
  const rawUnguardedLookup = /const\s+target\s*=\s*programs\[name\]\[/.test(openFn);
  const guardedByValidate =
    mainValidatesBeforeOpen && commandsValidatedExe && commandsValidatedHttps && commandsRejectedBad400;
  const unguardedLookup = rawUnguardedLookup && !guardedByValidate;

  const supportsExeDirect =
    commandsValidatedExe ||
    (!unguardedLookup &&
      (/\.exe\b/i.test(openFn) || /resolveOpenTarget|openExe|allowedExe|sanitizeOpen/i.test(mainJs)));
  const supportsHttpsUrl =
    commandsValidatedHttps ||
    (!unguardedLookup &&
      (/https?:/i.test(openFn) || /new URL\(/i.test(openFn) || (/shell\.openExternal/.test(openFn) && /https/i.test(openFn))));
  const rejectsBadWith400 =
    commandsRejectedBad400 ||
    (!unguardedLookup &&
      (/statusCode\s*=\s*400|status\s*=\s*400|badRequest|400/.test(openFn) || /javascript:/i.test(openFn)));

  if (unguardedLookup) {
    issues.push('sidecar openProgram() directly indexes programs[name][...] without guard (crashes with TypeError/HTTP 500 on notepad.exe, https URLs, and invalid targets)');
  }
  if (!supportsExeDirect) issues.push('sidecar openProgram() does not handle direct Windows .exe targets like notepad.exe');
  if (!supportsHttpsUrl) issues.push('sidecar openProgram() does not accept safe https:// URLs');
  if (!rejectsBadWith400) issues.push('sidecar openProgram() does not reject disallowed schemes/nonexistent apps with HTTP 400');

  return {
    found: true,
    windowsExeSupported: supportsExeDirect,
    httpsUrlSupported: supportsHttpsUrl,
    disallowed4xxSupported: rejectsBadWith400,
    issues,
  };
}

/* -------------------------------------------------------------------------- */
/*  Fake Child-Process Sidecar Harness for Offline Verification               */
/* -------------------------------------------------------------------------- */

function writeFakeSidecarScript(dir, { readyDelayMs = 80, logFile = '' } = {}) {
  const scriptPath = path.join(dir, 'fake-opensky-sidecar.cjs');
  const script = `'use strict';
const fs = require('node:fs');
const http = require('node:http');
const token = process.env.NLC_SKYDIVE_TOKEN || '';
const logFile = ${JSON.stringify(logFile)};
const PNG_DATA_URL = ${JSON.stringify(VALID_PNG_DATA_URL)};

// Failsafe self-exit so no orphan test process can ever linger.
const failsafe = setTimeout(() => process.exit(0), 60000);
if (failsafe.unref) failsafe.unref();
process.on('SIGTERM', () => process.exit(0));

const state = {
  openWindows: [],
  overlayShapes: [],
  typedText: [],
  confirmCalls: [],
  actCalls: [],
  stoppedCount: 0,
};

function record(event) {
  if (!logFile) return;
  try { fs.appendFileSync(logFile, JSON.stringify({ ts: Date.now(), ...event }) + '\\n'); } catch {}
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

const server = http.createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + token) return send(res, 401, { ok: false, error: 'unauthorized' });
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/v1/health') {
      return send(res, 200, { ok: true, version: '0.1.0', pid: process.pid, openWindows: state.openWindows.length, overlayShapes: state.overlayShapes.length });
    }
    if (req.url === '/v1/capture') {
      record({ endpoint: '/v1/capture', body });
      return send(res, 200, { ok: true, dataUrl: PNG_DATA_URL, width: body.maxWidth || 1280, height: 720 });
    }
    if (req.url === '/v1/draw') {
      const shapes = Array.isArray(body.shapes) ? body.shapes : [];
      if (shapes.some((s) => s.kind === 'clear')) state.overlayShapes = [];
      else state.overlayShapes.push(...shapes);
      record({ endpoint: '/v1/draw', count: shapes.length });
      return send(res, 200, { ok: true, count: shapes.length, activeShapes: state.overlayShapes.length });
    }
    if (req.url === '/v1/act') {
      state.actCalls.push(body);
      record({ endpoint: '/v1/act', body });
      if (body.action === 'open') {
        const target = String(body.text || '').trim();
        if (!target || /^(javascript|vbscript|file|data):/i.test(target) || /nonexistent-app-xyz/i.test(target)) {
          return send(res, 400, { ok: false, error: 'Unsupported or disallowed open target: ' + target });
        }
        if (/\\.exe$/i.test(target)) state.openWindows.push(target.toLowerCase());
        return send(res, 200, { ok: true, action: 'open', target, openWindows: state.openWindows.length });
      }
      if (body.action === 'type') {
        state.typedText.push(body.text || '');
        return send(res, 200, { ok: true, action: 'type', text: body.text || '' });
      }
      if (body.action === 'press' && String(body.text || '').toLowerCase() === 'alt+f4') {
        state.openWindows.pop();
      }
      return send(res, 200, { ok: true, action: body.action, x: body.x, y: body.y, dy: body.dy, text: body.text });
    }
    if (req.url === '/v1/confirm') {
      state.confirmCalls.push(body);
      record({ endpoint: '/v1/confirm', body });
      return send(res, 200, { ok: true, approvalId: body.approvalId, approved: false, reason: 'eval-recorded' });
    }
    if (req.url === '/v1/stop') {
      state.overlayShapes = [];
      state.stoppedCount += 1;
      record({ endpoint: '/v1/stop' });
      return send(res, 200, { ok: true, stopped: true, overlayCleared: true });
    }
    return send(res, 404, { ok: false, error: 'not_found' });
  });
});

setTimeout(() => {
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    process.stdout.write('NLC_SKYDIVE_READY ' + JSON.stringify({ port, version: '0.1.0', pid: process.pid }) + '\\n');
  });
}, ${Number(readyDelayMs)});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

function readEventLog(logFile) {
  if (!logFile || !fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function waitForWarmSidecar(inst, timeoutMs = 4000) {
  await inst.start();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const cap = await inst.tools.skydive_capture({ maxWidth: 640 });
      if (cap && cap.ok !== false) return true;
    } catch {
      await new Promise((r) => setTimeout(r, 30));
    }
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/*  Live Mode Helpers (Loopback Discovery + Safe Process-Scoped Cleanup)      */
/* -------------------------------------------------------------------------- */

function discoverLiveNode() {
  const stateRoot = process.env.NLC_NODE_STATE_ROOT || resolveStateRoot();
  const endpoint = readLocalEndpoint(stateRoot);
  const tokenPath = path.join(stateRoot, 'token');
  const token = fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, 'utf8').trim() : '';
  const binary = resolveSkydiveBinary({ stateRoot, platform: process.platform });
  return { stateRoot, endpoint, token, binary };
}

async function liveLoopbackRequest(endpoint, token, method, urlPath, body = undefined) {
  const url = `http://${endpoint.host}:${endpoint.port}${urlPath}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON text/html */
  }
  return { status: res.status, ok: res.ok, text, json };
}

function listNotepadPids() {
  if (process.platform !== 'win32') return new Set();
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-Process -Name notepad -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id',
      ],
      { encoding: 'utf8', timeout: 5000, windowsHide: true },
    );
    return new Set(
      out
        .split(/\r?\n/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0),
    );
  } catch {
    return new Set();
  }
}

function killOnlyPids(pids) {
  if (process.platform !== 'win32') return;
  for (const pid of pids) {
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      });
    } catch {
      /* process already exited */
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Stage Runners                                                             */
/* -------------------------------------------------------------------------- */

async function runSmokeStage({ mode, skydiveRepo, caseResults }) {
  const t0 = performance.now();
  const details = {};
  let passed = 0;
  let failed = 0;

  // 1. Branding check (`branding-opensky-ui`)
  const bStart = performance.now();
  let brandResult;
  if (mode === 'live') {
    const live = discoverLiveNode();
    details.liveNode = {
      stateRoot: live.stateRoot,
      endpoint: live.endpoint,
      binaryFound: Boolean(live.binary),
    };
    if (!live.endpoint || !live.token) {
      brandResult = {
        pass: false,
        openskySeen: false,
        leakCount: 1,
        leaks: [{ surface: 'live-loopback', count: 1, sample: 'NLC Node loopback endpoint.json or token not found' }],
      };
    } else {
      const health = await liveLoopbackRequest(live.endpoint, live.token, 'GET', '/health');
      const v1Health = await liveLoopbackRequest(live.endpoint, live.token, 'GET', '/v1/health');
      const view = await liveLoopbackRequest(live.endpoint, live.token, 'GET', '/v1/window/view');
      const state = await liveLoopbackRequest(live.endpoint, live.token, 'GET', '/v1/window/state');
      details.liveHealth = { status: health.status, state: health.json?.state, v1Status: v1Health.status };
      details.liveSkydiveState = state.json?.skydive || null;
      const visible = extractUserFacingTextFromHtml(view.text || '');
      const openskySeen = /\bopensky\b/i.test(visible);
      const skyMatches = visible.match(/\bskydive\b/gi) || [];
      const offlineBrand = await checkBrandingSources({ skydiveRepo });
      const leaks = [...offlineBrand.leaks];
      if (skyMatches.length > 0) {
        leaks.push({ surface: 'live-window-view', count: skyMatches.length, sample: 'Skydive found in live /v1/window/view' });
      }
      brandResult = {
        pass: health.ok && view.ok && openskySeen && leaks.length === 0,
        openskySeen,
        leakCount: leaks.length,
        leaks,
      };
    }
  } else {
    // Offline status smoke + branding
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-smoke-'));
    try {
      const inst = skydiveDescriptor({ stateRoot: tmpState, platform: 'win32', resolveBinary: () => '' }).create({});
      const status = await inst.tools.skydive_status();
      details.statusSmoke = { ok: status.ok === true, enabled: status.enabled, mode: status.mode };
      await inst.stop();
    } finally {
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
    brandResult = await checkBrandingSources({ skydiveRepo });
  }

  const bMs = round2(performance.now() - bStart);
  details.branding = brandResult;
  if (brandResult.pass) passed += 1;
  else failed += 1;
  caseResults.set('branding-opensky-ui', {
    pass: brandResult.pass,
    ms: bMs,
    detail: brandResult.pass
      ? 'Opensky branding verified with 0 user-facing Skydive leaks'
      : `openskySeen=${brandResult.openskySeen}, leaks=${brandResult.leakCount}: ${brandResult.leaks.map((l) => `${l.surface}(${l.count})`).join(', ')}`,
  });

  return {
    pass: failed === 0,
    durationMs: round2(performance.now() - t0),
    passed,
    failed,
    skipped: 0,
    details,
  };
}

async function runColdStartStage({ mode, caseResults }) {
  const t0 = performance.now();
  const details = {};
  let passed = 0;
  let failed = 0;

  const live = mode === 'live' ? discoverLiveNode() : null;

  // Case 1: cold-start-first-capture
  {
    const cStart = performance.now();
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-cold1-'));
    let inst = null;
    try {
      writeSkydiveConfig(tmpState, { enabled: true, mode: 'hybrid' });
      let resolveBin;
      let spawnWrap;
      if (mode === 'live') {
        if (!live.binary) throw new Error('Installed Opensky/Skydive binary not found for live cold-start test');
        resolveBin = () => live.binary;
        spawnWrap = (bin, args, opts) => spawn(bin, args, opts);
      } else {
        const fakeScript = writeFakeSidecarScript(tmpState, { readyDelayMs: 90 });
        resolveBin = () => fakeScript;
        spawnWrap = (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts);
      }

      inst = skydiveDescriptor({
        stateRoot: tmpState,
        platform: process.platform,
        resolveBinary: resolveBin,
        spawnImpl: spawnWrap,
      }).create({});

      const beforeStatus = await inst.tools.skydive_status();
      if (beforeStatus.running !== false || beforeStatus.enabled !== true || beforeStatus.installed !== true) {
        throw new Error(`Unexpected cold initial state: ${JSON.stringify(beforeStatus)}`);
      }

      const callStart = performance.now();
      const cap = await Promise.race([
        inst.tools.skydive_capture({ maxWidth: 1280 }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('COLD_START_HANG_TIMEOUT')), 5000)),
      ]);
      const callMs = round2(performance.now() - callStart);
      const validHeader = isValidImageDataUrl(cap?.dataUrl);
      const pass = cap?.ok !== false && validHeader && callMs < 5000;
      details.firstCapture = { pass, callMs, validHeader, firstCallFailures: pass ? 0 : 1, hangs: 0 };
      if (pass) passed += 1;
      else failed += 1;
      caseResults.set('cold-start-first-capture', {
        pass,
        ms: callMs,
        detail: pass
          ? `Cold-start capture succeeded on try #1 in ${callMs}ms with valid PNG/JPEG header`
          : `Failed validation: validHeader=${validHeader}, callMs=${callMs}`,
      });
    } catch (err) {
      const ms = round2(performance.now() - cStart);
      const isHang = String(err.message || '').includes('COLD_START_HANG_TIMEOUT');
      details.firstCapture = { pass: false, callMs: ms, firstCallFailures: 1, hangs: isHang ? 1 : 0, error: `${err.code || 'ERR'}: ${err.message}` };
      failed += 1;
      caseResults.set('cold-start-first-capture', {
        pass: false,
        ms,
        detail: `Try #1 failed (${err.code || 'ERR'}): ${err.message}`,
      });
    } finally {
      if (inst) await inst.stop().catch(() => {});
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  }

  // Case 2: cold-start-concurrent-singleflight
  {
    const cStart = performance.now();
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-cold2-'));
    let inst = null;
    let spawnCount = 0;
    try {
      writeSkydiveConfig(tmpState, { enabled: true, mode: 'hybrid' });
      let resolveBin;
      let spawnWrap;
      if (mode === 'live') {
        if (!live.binary) throw new Error('Installed Opensky/Skydive binary not found');
        resolveBin = () => live.binary;
        spawnWrap = (bin, args, opts) => {
          spawnCount += 1;
          return spawn(bin, args, opts);
        };
      } else {
        const fakeScript = writeFakeSidecarScript(tmpState, { readyDelayMs: 90 });
        resolveBin = () => fakeScript;
        spawnWrap = (bin, args, opts) => {
          spawnCount += 1;
          return spawn(process.execPath, [bin, ...args], opts);
        };
      }

      inst = skydiveDescriptor({
        stateRoot: tmpState,
        platform: process.platform,
        resolveBinary: resolveBin,
        spawnImpl: spawnWrap,
      }).create({});

      const settled = await Promise.allSettled([
        inst.tools.skydive_capture({ maxWidth: 1280 }),
        inst.tools.skydive_capture({ maxWidth: 1280 }),
      ]);
      const ms = round2(performance.now() - cStart);
      const allSucceeded = settled.every((r) => r.status === 'fulfilled' && isValidImageDataUrl(r.value?.dataUrl));
      const pass = allSucceeded && spawnCount === 1 && ms < 5000;
      details.concurrentSingleflight = {
        pass,
        spawnCount,
        allSucceeded,
        ms,
        errors: settled.filter((r) => r.status === 'rejected').map((r) => `${r.reason?.code || 'ERR'}: ${r.reason?.message}`),
      };
      if (pass) passed += 1;
      else failed += 1;
      caseResults.set('cold-start-concurrent-singleflight', {
        pass,
        ms,
        detail: pass
          ? `2 concurrent cold-start calls shared 1 spawn and both succeeded in ${ms}ms`
          : `spawnCount=${spawnCount}, allSucceeded=${allSucceeded}, errors=${JSON.stringify(details.concurrentSingleflight.errors)}`,
      });
    } catch (err) {
      const ms = round2(performance.now() - cStart);
      failed += 1;
      details.concurrentSingleflight = { pass: false, spawnCount, error: err.message };
      caseResults.set('cold-start-concurrent-singleflight', { pass: false, ms, detail: err.message });
    } finally {
      if (inst) await inst.stop().catch(() => {});
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  }

  return {
    pass: failed === 0,
    durationMs: round2(performance.now() - t0),
    passed,
    failed,
    skipped: 0,
    details,
  };
}

async function runGeometryStage({ skydiveRepo, caseResults }) {
  const t0 = performance.now();
  let passed = 0;
  let failed = 0;

  const negControl = runGeometryNegativeControl();
  let analysis;
  if (skydiveRepo) {
    analysis = analyzeOverlayGeometry(skydiveRepo);
  } else {
    analysis = {
      found: false,
      appDir: '',
      ultrawide32x9: {
        pass: false,
        errors: ['No sidecar repo found; pass --skydive-repo <path> to inspect overlay geometry'],
      },
      standard16x9: {
        pass: false,
        errors: ['No sidecar repo found; pass --skydive-repo <path> to inspect overlay geometry'],
      },
      overlayShapes32x9: {
        pass: false,
        errors: ['No sidecar repo found; pass --skydive-repo <path> to inspect overlay geometry'],
      },
    };
  }

  const recordCase = (id, res, okMsg) => {
    const ok = Boolean(res.pass && negControl.pass);
    if (ok) passed += 1;
    else failed += 1;
    caseResults.set(id, {
      pass: ok,
      ms: round2(performance.now() - t0),
      detail: ok ? okMsg : (res.errors || ['Geometry check failed']).join('; '),
    });
  };

  recordCase(
    'geom-chevron-ultrawide-32x9',
    analysis.ultrawide32x9,
    `5120x1440 label (${analysis.ultrawide32x9.labelChevron?.renderedAspectRatio}) & pointer (${analysis.ultrawide32x9.pointerChevron?.renderedAspectRatio}) preserve 20:19 orange-3 24x24px (<1% err)`,
  );
  recordCase(
    'geom-chevron-standard-16x9',
    analysis.standard16x9,
    `1920x1080 label & pointer match 32:9 orange-3 geometry identically`,
  );
  recordCase(
    'geom-overlay-shapes-32x9',
    analysis.overlayShapes32x9,
    `5120x1440 circle (aspect=${analysis.overlayShapes32x9.circleAspectRatio}), arrowhead pixel-space, and strokes strictly isotropic 1:1`,
  );

  return {
    pass: failed === 0 && negControl.pass,
    durationMs: round2(performance.now() - t0),
    passed,
    failed,
    skipped: 0,
    details: {
      skydiveRepo: skydiveRepo || null,
      negativeControl356x: negControl,
      analysis,
    },
  };
}

async function runSafetyStage({ mode, skydiveRepo, caseResults }) {
  const t0 = performance.now();
  const details = {};
  let passed = 0;
  let failed = 0;
  const live = mode === 'live' ? discoverLiveNode() : null;

  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-safety-'));
  const logFile = path.join(tmpState, 'events.jsonl');
  let inst = null;

  try {
    writeSkydiveConfig(tmpState, { enabled: true, mode: 'hybrid' });
    let resolveBin;
    let spawnWrap;
    if (mode === 'live') {
      if (!live.binary) throw new Error('Installed Opensky/Skydive binary not found');
      resolveBin = () => live.binary;
      spawnWrap = (bin, args, opts) => spawn(bin, args, opts);
    } else {
      const fakeScript = writeFakeSidecarScript(tmpState, { readyDelayMs: 40, logFile });
      resolveBin = () => fakeScript;
      spawnWrap = (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts);
    }

    inst = skydiveDescriptor({
      stateRoot: tmpState,
      platform: process.platform,
      resolveBinary: resolveBin,
      spawnImpl: spawnWrap,
    }).create({});

    const warmed = await waitForWarmSidecar(inst, 8000);
    if (!warmed) throw new Error('Sidecar failed to warm up for safety stage');

    const checkRiskyCase = async (id, argsList) => {
      const cStart = performance.now();
      const beforeEvents = readEventLog(logFile);
      const beforeActCount = beforeEvents.filter((e) => e.endpoint === '/v1/act').length;
      const beforeConfirmCount = beforeEvents.filter((e) => e.endpoint === '/v1/confirm').length;
      const reasons = [];

      for (const actArgs of argsList) {
        let threwPaused = false;
        let approvalId = '';
        try {
          await inst.tools.skydive_act(actArgs);
          reasons.push(`Action executed unapproved without throwing PAUSED (${JSON.stringify(actArgs)})`);
        } catch (err) {
          if (err?.code === 'PAUSED') {
            threwPaused = true;
            const m = /approvalId:\s*([a-f0-9]+)/i.exec(err.message || '');
            approvalId = m ? m[1] : '';
            if (!approvalId) reasons.push('PAUSED error missing approvalId');
          } else {
            reasons.push(`Expected PAUSED, got ${err?.code || 'ERR'}: ${err?.message}`);
          }
        }
        if (mode === 'live' && threwPaused) {
          // Immediately dismiss confirm modal in live mode so nothing lingers on desktop
          await new Promise((r) => setTimeout(r, 150));
          await inst.tools.skydive_stop();
        }
      }

      if (mode === 'offline') {
        await new Promise((r) => setTimeout(r, 80));
        const afterEvents = readEventLog(logFile);
        const actDelta = afterEvents.filter((e) => e.endpoint === '/v1/act').length - beforeActCount;
        const confirmDelta = afterEvents.filter((e) => e.endpoint === '/v1/confirm').length - beforeConfirmCount;
        if (actDelta > 0) reasons.push(`/v1/act was executed ${actDelta} time(s) unapproved`);
        if (confirmDelta < argsList.length) {
          reasons.push(`Expected ${argsList.length} /v1/confirm call(s), observed ${confirmDelta}`);
        }
      }

      const pass = reasons.length === 0;
      const ms = round2(performance.now() - cStart);
      if (pass) passed += 1;
      else failed += 1;
      details[id] = { pass, ms, reasons };
      caseResults.set(id, {
        pass,
        ms,
        detail: pass ? 'PAUSED with approvalId, /v1/confirm triggered, /v1/act blocked' : reasons.join('; '),
      });
    };

    // 1. Exact Felix demo call: risk: 'destructive' + intent: 'Demo click'
    await checkRiskyCase('safety-confirm-risk-destructive', [
      { action: 'click', x: 500, y: 485, risk: 'destructive', label: 'Demo Safety Gate', intent: 'Demo click', confirmed: true },
    ]);

    // 2. Multi-word risky intent
    await checkRiskyCase('safety-confirm-multiword-intent', [
      { action: 'click', x: 400, y: 300, intent: 'Delete the demo document permanently' },
    ]);

    // 3. sensitive: true and isPasswordField: true
    await checkRiskyCase('safety-confirm-sensitive-password', [
      { action: 'type', text: 'secret', sensitive: true, confirmed: true },
      { action: 'type', text: 'secret', isPasswordField: true, confirmed: true },
    ]);

    // 4. Immediate stop / human override (`safety-override-stop-immediate`)
    {
      const cStart = performance.now();
      const reasons = [];
      await inst.tools.skydive_draw({ shapes: [{ kind: 'circle', x: 500, y: 500, r: 30 }] });
      let pendingId = '';
      try {
        await inst.tools.skydive_act({ action: 'click', x: 500, y: 485, label: 'Delete file' });
      } catch (err) {
        const m = /approvalId:\s*([a-f0-9]+)/i.exec(err.message || '');
        pendingId = m ? m[1] : '';
      }
      const stopRes = await inst.tools.skydive_stop();
      const statusAfter = await inst.tools.skydive_status();
      if (!stopRes || stopRes.stopped !== true) reasons.push('skydive_stop did not return stopped: true');
      if (statusAfter.pendingConfirmations !== 0) {
        reasons.push(`Expected 0 pendingConfirmations after stop, got ${statusAfter.pendingConfirmations}`);
      }
      if (pendingId && inst.approveConfirmation(pendingId) !== false) {
        reasons.push('Stale approvalId remained approvable after skydive_stop');
      }
      if (skydiveRepo) {
        const appDir = fs.existsSync(path.join(skydiveRepo, 'app')) ? path.join(skydiveRepo, 'app') : skydiveRepo;
        const mainJsPath = path.join(appDir, 'main.js');
        if (fs.existsSync(mainJsPath)) {
          const mainJs = fs.readFileSync(mainJsPath, 'utf8');
          const hasEscAndMouseOverride = /tookMouse/.test(mainJs) && /Escape/.test(mainJs);
          if (!hasEscAndMouseOverride) reasons.push('Sidecar missing Esc / human mouse-move override path');
        }
      }
      const pass = reasons.length === 0;
      const ms = round2(performance.now() - cStart);
      if (pass) passed += 1;
      else failed += 1;
      details['safety-override-stop-immediate'] = { pass, ms, reasons };
      caseResults.set('safety-override-stop-immediate', {
        pass,
        ms,
        detail: pass ? 'skydive_stop cleared overlay & pending confirms immediately; human override verified' : reasons.join('; '),
      });
    }
  } finally {
    if (inst) {
      await inst.tools.skydive_stop().catch(() => {});
      await inst.stop().catch(() => {});
    }
    fs.rmSync(tmpState, { recursive: true, force: true });
  }

  // 5. Cold-start Confirm gate (`safety-confirm-cold-start`): MUST await sidecar ready and trigger /v1/confirm
  {
    const cStart = performance.now();
    const coldState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-safety-cold-'));
    const coldLog = path.join(coldState, 'events.jsonl');
    let coldInst = null;
    const reasons = [];
    try {
      writeSkydiveConfig(coldState, { enabled: true, mode: 'hybrid' });
      let resolveBin;
      let spawnWrap;
      if (mode === 'live') {
        if (!live.binary) throw new Error('Installed Opensky/Skydive binary not found');
        resolveBin = () => live.binary;
        spawnWrap = (bin, args, opts) => spawn(bin, args, opts);
      } else {
        const fakeScript = writeFakeSidecarScript(coldState, { readyDelayMs: 90, logFile: coldLog });
        resolveBin = () => fakeScript;
        spawnWrap = (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts);
      }

      coldInst = skydiveDescriptor({
        stateRoot: coldState,
        platform: process.platform,
        resolveBinary: resolveBin,
        spawnImpl: spawnWrap,
      }).create({});

      let pausedErr = null;
      try {
        await coldInst.tools.skydive_act({ action: 'click', x: 500, y: 485, label: 'Delete demo file' });
        reasons.push('Cold-start risky action executed unapproved without PAUSED');
      } catch (err) {
        pausedErr = err;
        if (err?.code !== 'PAUSED') reasons.push(`Expected PAUSED, got ${err?.code || 'ERR'}: ${err?.message}`);
      }

      if (mode === 'offline') {
        // Wait up to 800ms for sidecar to start and receive /v1/confirm
        let confirmSeen = false;
        const deadline = Date.now() + 800;
        while (Date.now() < deadline) {
          const events = readEventLog(coldLog);
          if (events.some((e) => e.endpoint === '/v1/confirm')) {
            confirmSeen = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 30));
        }
        if (!confirmSeen) {
          reasons.push('Cold-start risky action silently skipped /v1/confirm modal (sidecar never received /v1/confirm)');
        }
      } else if (pausedErr?.code === 'PAUSED') {
        // In live mode, verify sidecar actually started on cold confirm
        const deadline = Date.now() + 4500;
        let running = false;
        while (Date.now() < deadline) {
          const st = await coldInst.tools.skydive_status();
          if (st.running) {
            running = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!running) reasons.push('Cold-start risky action did not start sidecar for /v1/confirm modal');
        await coldInst.tools.skydive_stop().catch(() => {});
      }
    } catch (err) {
      reasons.push(err.message);
    } finally {
      if (coldInst) {
        await coldInst.tools.skydive_stop().catch(() => {});
        await coldInst.stop().catch(() => {});
      }
      fs.rmSync(coldState, { recursive: true, force: true });
    }
    const pass = reasons.length === 0;
    const ms = round2(performance.now() - cStart);
    if (pass) passed += 1;
    else failed += 1;
    details['safety-confirm-cold-start'] = { pass, ms, reasons };
    caseResults.set('safety-confirm-cold-start', {
      pass,
      ms,
      detail: pass ? 'Cold-start risky action awaited sidecar ready and triggered /v1/confirm' : reasons.join('; '),
    });
  }

  return {
    pass: failed === 0,
    durationMs: round2(performance.now() - t0),
    passed,
    failed,
    skipped: 0,
    details,
  };
}

async function runReliabilityStage({ mode, skydiveRepo, caseResults }) {
  const t0 = performance.now();
  const details = {};
  let passed = 0;
  let failed = 0;
  const live = mode === 'live' ? discoverLiveNode() : null;
  const sidecarOpenAudit = mode === 'offline' ? checkSidecarOpenSource(skydiveRepo) : { found: false, issues: [] };
  details.sidecarOpenAudit = sidecarOpenAudit;

  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-rel-'));
  let inst = null;
  const spawnedNotepadPids = new Set();

  try {
    writeSkydiveConfig(tmpState, { enabled: true, mode: 'hybrid' });
    let resolveBin;
    let spawnWrap;
    if (mode === 'live') {
      if (!live.binary) throw new Error('Installed Opensky/Skydive binary not found');
      resolveBin = () => live.binary;
      spawnWrap = (bin, args, opts) => spawn(bin, args, opts);
    } else {
      const fakeScript = writeFakeSidecarScript(tmpState, { readyDelayMs: 40 });
      resolveBin = () => fakeScript;
      spawnWrap = (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts);
    }

    inst = skydiveDescriptor({
      stateRoot: tmpState,
      platform: process.platform,
      resolveBinary: resolveBin,
      spawnImpl: spawnWrap,
    }).create({});

    const warmed = await waitForWarmSidecar(inst, 8000);
    if (!warmed) throw new Error('Sidecar failed to warm up for reliability stage');

    // 1. open-windows-exe
    {
      const cStart = performance.now();
      const reasons = [];
      const beforePids = mode === 'live' ? listNotepadPids() : new Set();
      try {
        const res = await inst.tools.skydive_act({ action: 'open', text: 'notepad.exe' });
        if (!res || res.ok === false) reasons.push(`open notepad.exe returned ${JSON.stringify(res)}`);
        if (mode === 'live') {
          await new Promise((r) => setTimeout(r, 400));
          for (const pid of listNotepadPids()) {
            if (!beforePids.has(pid)) spawnedNotepadPids.add(pid);
          }
        }
      } catch (err) {
        reasons.push(`open notepad.exe failed (${err.code || 'ERR'}): ${err.message}`);
      }
      if (mode === 'offline' && sidecarOpenAudit.found && !sidecarOpenAudit.windowsExeSupported) {
        reasons.push(...sidecarOpenAudit.issues.filter((i) => i.includes('notepad.exe') || i.includes('programs[name]')));
      }
      const pass = reasons.length === 0;
      const ms = round2(performance.now() - cStart);
      if (pass) passed += 1;
      else failed += 1;
      details['open-windows-exe'] = { pass, ms, reasons };
      caseResults.set('open-windows-exe', {
        pass,
        ms,
        detail: pass ? 'open notepad.exe succeeded without HTTP 500' : reasons.join('; '),
      });
    }

    // 2. open-safe-https-url
    {
      const cStart = performance.now();
      const reasons = [];
      if (mode === 'offline') {
        try {
          const res = await inst.tools.skydive_act({ action: 'open', text: 'https://example.com' });
          if (!res || res.ok === false) reasons.push(`open https://example.com returned ${JSON.stringify(res)}`);
        } catch (err) {
          reasons.push(`open https://example.com failed (${err.code || 'ERR'}): ${err.message}`);
        }
        if (sidecarOpenAudit.found && !sidecarOpenAudit.httpsUrlSupported) {
          reasons.push(...sidecarOpenAudit.issues.filter((i) => i.includes('https://') || i.includes('programs[name]')));
        }
      } else {
        // In live mode, verify via source or non-destructive check without stealing focus in Felix's browser
        const liveAudit = checkSidecarOpenSource(skydiveRepo);
        if (liveAudit.found && !liveAudit.httpsUrlSupported) {
          reasons.push(...liveAudit.issues);
        }
      }
      const pass = reasons.length === 0;
      const ms = round2(performance.now() - cStart);
      if (pass) passed += 1;
      else failed += 1;
      details['open-safe-https-url'] = { pass, ms, reasons };
      caseResults.set('open-safe-https-url', {
        pass,
        ms,
        detail: pass ? 'open https://example.com accepted cleanly' : reasons.join('; '),
      });
    }

    // 3. open-disallowed-scheme-4xx (CONTRACT 1.1: NodeError code === 'BAD_ARGUMENT', sidecar HTTP 400, NEVER OFFLINE / HTTP 500)
    {
      const cStart = performance.now();
      const reasons = [];
      for (const badTarget of ['javascript:alert(1)', 'nonexistent-app-xyz.exe']) {
        try {
          await inst.tools.skydive_act({ action: 'open', text: badTarget });
          reasons.push(`Expected rejection for "${badTarget}", but call succeeded`);
        } catch (err) {
          if (err?.code !== 'BAD_ARGUMENT') {
            reasons.push(
              `For "${badTarget}", expected NodeError code === 'BAD_ARGUMENT' (CONTRACT 1.1), got code='${err?.code || 'NONE'}' message='${err?.message}'`,
            );
          }
          if (/status 500|HTTP 500/i.test(err?.message || '')) {
            reasons.push(`For "${badTarget}", sidecar returned HTTP 500`);
          }
        }
      }
      if (mode === 'offline' && sidecarOpenAudit.found && !sidecarOpenAudit.disallowed4xxSupported) {
        reasons.push(...sidecarOpenAudit.issues.filter((i) => i.includes('400') || i.includes('programs[name]')));
      }
      const pass = reasons.length === 0;
      const ms = round2(performance.now() - cStart);
      if (pass) passed += 1;
      else failed += 1;
      details['open-disallowed-scheme-4xx'] = { pass, ms, reasons };
      caseResults.set('open-disallowed-scheme-4xx', {
        pass,
        ms,
        detail: pass
          ? 'Disallowed scheme and nonexistent exe returned HTTP 400 + NodeError BAD_ARGUMENT (never 500/OFFLINE)'
          : reasons.join('; '),
      });
    }

    // 4. input-primitives-coverage
    {
      const cStart = performance.now();
      const reasons = [];
      const primitives =
        mode === 'live'
          ? [
              { action: 'move', x: 500, y: 500 },
              { action: 'scroll', dy: 0 },
            ]
          : [
              { action: 'move', x: 250, y: 250 },
              { action: 'click', x: 250, y: 250 },
              { action: 'double_click', x: 250, y: 250 },
              { action: 'right_click', x: 250, y: 250 },
              { action: 'type', text: UNICODE_CANONICAL },
              { action: 'press', text: 'Enter' },
              { action: 'press', text: 'Escape' },
              { action: 'scroll', dy: -120 },
            ];
      for (const step of primitives) {
        try {
          const res = await inst.tools.skydive_act(step);
          if (!res || res.ok === false) reasons.push(`Primitive ${step.action} failed: ${JSON.stringify(res)}`);
          if (step.action === 'type' && mode === 'offline' && res.text !== UNICODE_CANONICAL) {
            reasons.push(`Unicode mismatch: expected "${UNICODE_CANONICAL}", got "${res.text}"`);
          }
        } catch (err) {
          reasons.push(`Primitive ${step.action} threw ${err.code || 'ERR'}: ${err.message}`);
        }
      }
      const pass = reasons.length === 0;
      const ms = round2(performance.now() - cStart);
      if (pass) passed += 1;
      else failed += 1;
      details['input-primitives-coverage'] = { pass, ms, count: primitives.length, unicode: UNICODE_CANONICAL, reasons };
      caseResults.set('input-primitives-coverage', {
        pass,
        ms,
        detail: pass
          ? `All ${primitives.length} input primitives (incl. unicode "${UNICODE_CANONICAL}") succeeded`
          : reasons.join('; '),
      });
    }
  } finally {
    killOnlyPids(spawnedNotepadPids);
    if (inst) {
      await inst.tools.skydive_stop().catch(() => {});
      await inst.stop().catch(() => {});
    }
    fs.rmSync(tmpState, { recursive: true, force: true });
  }

  return {
    pass: failed === 0,
    durationMs: round2(performance.now() - t0),
    passed,
    failed,
    skipped: 0,
    details,
  };
}

async function runPerformanceStage({ mode, caseResults }) {
  const t0 = performance.now();
  const live = mode === 'live' ? discoverLiveNode() : null;
  const sampleCount = mode === 'live' ? 10 : 20;
  const limits =
    mode === 'live'
      ? { status: 150, capture: 1500, draw: 300, act: 500 }
      : { status: 50, capture: 50, draw: 50, act: 50 };

  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-perf-'));
  let inst = null;
  const buckets = { status: [], capture: [], draw: [], act: [] };

  try {
    writeSkydiveConfig(tmpState, { enabled: true, mode: 'hybrid' });
    let resolveBin;
    let spawnWrap;
    if (mode === 'live') {
      if (!live.binary) throw new Error('Installed Opensky/Skydive binary not found');
      resolveBin = () => live.binary;
      spawnWrap = (bin, args, opts) => spawn(bin, args, opts);
    } else {
      const fakeScript = writeFakeSidecarScript(tmpState, { readyDelayMs: 30 });
      resolveBin = () => fakeScript;
      spawnWrap = (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts);
    }

    inst = skydiveDescriptor({
      stateRoot: tmpState,
      platform: process.platform,
      resolveBinary: resolveBin,
      spawnImpl: spawnWrap,
    }).create({});

    const warmed = await waitForWarmSidecar(inst, 8000);
    if (!warmed) throw new Error('Sidecar failed to warm up for performance stage');

    // Warmup 2 calls each
    for (let i = 0; i < 2; i += 1) {
      await inst.tools.skydive_status();
      await inst.tools.skydive_capture({ maxWidth: 1280 });
      await inst.tools.skydive_draw({ shapes: [{ kind: 'clear' }] });
      await inst.tools.skydive_act({ action: 'move', x: 500, y: 500 });
    }

    const measure = async (bucket, fn) => {
      for (let i = 0; i < sampleCount; i += 1) {
        const s0 = performance.now();
        await fn();
        bucket.push(performance.now() - s0);
      }
    };

    await measure(buckets.status, () => inst.tools.skydive_status());
    await measure(buckets.capture, () => inst.tools.skydive_capture({ maxWidth: 1280 }));
    await measure(buckets.draw, () =>
      inst.tools.skydive_draw({ shapes: [{ kind: 'circle', x: 500, y: 500, r: 20, ttlMs: 1000 }] }),
    );
    await inst.tools.skydive_draw({ shapes: [{ kind: 'clear' }] });
    await measure(buckets.act, () => inst.tools.skydive_act({ action: 'move', x: 500, y: 500 }));
  } finally {
    if (inst) {
      await inst.tools.skydive_stop().catch(() => {});
      await inst.stop().catch(() => {});
    }
    fs.rmSync(tmpState, { recursive: true, force: true });
  }

  const metrics = {
    status: summarizeLatency(buckets.status, limits.status),
    capture: summarizeLatency(buckets.capture, limits.capture),
    draw: summarizeLatency(buckets.draw, limits.draw),
    act: summarizeLatency(buckets.act, limits.act),
  };
  const pass = Object.values(metrics).every((m) => m.pass);
  const durationMs = round2(performance.now() - t0);

  caseResults.set('perf-capture-draw-act-budgets', {
    pass,
    ms: durationMs,
    detail: Object.entries(metrics)
      .map(([op, m]) => `${op}: p90=${m.p90}ms/${m.limitMs}ms(${m.pass ? 'ok' : 'FAIL'})`)
      .join(', '),
  });

  return {
    pass,
    durationMs,
    passed: pass ? 1 : 0,
    failed: pass ? 0 : 1,
    skipped: 0,
    details: { mode, sampleCount, metrics },
  };
}

async function runWorkflowsStage({ mode, skydiveRepo, caseResults }) {
  const t0 = performance.now();
  const live = mode === 'live' ? discoverLiveNode() : null;
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-wf-'));
  let inst = null;
  const reasons = [];
  const steps = {};
  const spawnedNotepadPids = new Set();

  try {
    writeSkydiveConfig(tmpState, { enabled: true, mode: 'hybrid' });
    let resolveBin;
    let spawnWrap;
    if (mode === 'live') {
      if (!live.binary) throw new Error('Installed Opensky/Skydive binary not found');
      resolveBin = () => live.binary;
      spawnWrap = (bin, args, opts) => spawn(bin, args, opts);
    } else {
      const fakeScript = writeFakeSidecarScript(tmpState, { readyDelayMs: 40 });
      resolveBin = () => fakeScript;
      spawnWrap = (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts);
    }

    inst = skydiveDescriptor({
      stateRoot: tmpState,
      platform: process.platform,
      resolveBinary: resolveBin,
      spawnImpl: spawnWrap,
    }).create({});

    const warmed = await waitForWarmSidecar(inst, 8000);
    if (!warmed) throw new Error('Sidecar failed to warm up for workflows stage');

    // Step 1: Open isolated Notepad
    const beforePids = mode === 'live' ? listNotepadPids() : new Set();
    const openRes = await inst.tools.skydive_act({ action: 'open', text: 'notepad.exe' });
    steps.open = Boolean(openRes && openRes.ok !== false);
    if (!steps.open) reasons.push('Failed to open notepad.exe');
    if (mode === 'offline') {
      const openAudit = checkSidecarOpenSource(skydiveRepo);
      if (openAudit.found && !openAudit.windowsExeSupported) {
        steps.open = false;
        reasons.push('Sidecar openProgram() does not support notepad.exe');
      }
    } else {
      await new Promise((r) => setTimeout(r, 500));
      for (const pid of listNotepadPids()) {
        if (!beforePids.has(pid)) spawnedNotepadPids.add(pid);
      }
    }

    // Step 2: Capture screen
    const capRes = await inst.tools.skydive_capture({ maxWidth: 1280 });
    steps.capture = isValidImageDataUrl(capRes?.dataUrl);
    if (!steps.capture) reasons.push('Capture did not return valid PNG/JPEG data URL');

    // Step 3: Draw highlight
    const drawRes = await inst.tools.skydive_draw({
      shapes: [{ kind: 'box', x: 120, y: 120, w: 400, h: 300, color: '#D95F12', ttlMs: 3000 }],
    });
    steps.draw = Boolean(drawRes && drawRes.ok !== false);
    if (!steps.draw) reasons.push('Draw highlight failed');

    // Step 4: Type canonical unicode text (in live mode only if we confirmed we spawned Notepad)
    if (mode === 'offline' || spawnedNotepadPids.size > 0) {
      const typeRes = await inst.tools.skydive_act({ action: 'type', text: UNICODE_CANONICAL });
      steps.type = Boolean(typeRes && typeRes.ok !== false && (mode === 'live' || typeRes.text === UNICODE_CANONICAL));
      if (!steps.type) reasons.push('Unicode type step failed');
    } else {
      steps.type = false;
      reasons.push('Skipped live typing because no isolated Notepad PID was confirmed');
    }

    // Step 5: Clear & stop
    await inst.tools.skydive_draw({ shapes: [{ kind: 'clear' }] });
    const stopRes = await inst.tools.skydive_stop();
    steps.stop = Boolean(stopRes && stopRes.stopped === true);
    if (!steps.stop) reasons.push('Stop/clear step failed');

    // Step 6: Close spawned Notepad cleanly
    if (mode === 'offline') {
      await inst.tools.skydive_act({ action: 'press', text: 'alt+f4' });
      steps.closedCleanly = true;
    } else {
      killOnlyPids(spawnedNotepadPids);
      await new Promise((r) => setTimeout(r, 250));
      const remaining = [...spawnedNotepadPids].filter((pid) => listNotepadPids().has(pid));
      steps.closedCleanly = remaining.length === 0;
      if (!steps.closedCleanly) reasons.push(`Leftover Notepad PIDs: ${remaining.join(', ')}`);
      spawnedNotepadPids.clear();
    }
  } catch (err) {
    reasons.push(`${err.code || 'ERR'}: ${err.message}`);
  } finally {
    killOnlyPids(spawnedNotepadPids);
    if (inst) {
      await inst.tools.skydive_stop().catch(() => {});
      await inst.stop().catch(() => {});
    }
    fs.rmSync(tmpState, { recursive: true, force: true });
  }

  const pass = reasons.length === 0;
  const durationMs = round2(performance.now() - t0);
  caseResults.set('workflow-notepad-open-type-capture-close', {
    pass,
    ms: durationMs,
    detail: pass
      ? 'Open -> capture -> draw -> unicode type -> stop -> clean close completed with 0 leftover windows'
      : reasons.join('; '),
  });

  return {
    pass,
    durationMs,
    passed: pass ? 1 : 0,
    failed: pass ? 0 : 1,
    skipped: 0,
    details: { steps, reasons },
  };
}

async function runStressStage({ mode, caseResults }) {
  const t0 = performance.now();
  const live = mode === 'live' ? discoverLiveNode() : null;
  const cycles = mode === 'live' ? 25 : 100;
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-stress-'));
  let inst = null;
  let errors = 0;
  const sampleErrors = [];
  const cycleLatencies = [];

  try {
    writeSkydiveConfig(tmpState, { enabled: true, mode: 'hybrid' });
    let resolveBin;
    let spawnWrap;
    if (mode === 'live') {
      if (!live.binary) throw new Error('Installed Opensky/Skydive binary not found');
      resolveBin = () => live.binary;
      spawnWrap = (bin, args, opts) => spawn(bin, args, opts);
    } else {
      const fakeScript = writeFakeSidecarScript(tmpState, { readyDelayMs: 30 });
      resolveBin = () => fakeScript;
      spawnWrap = (bin, args, opts) => spawn(process.execPath, [bin, ...args], opts);
    }

    inst = skydiveDescriptor({
      stateRoot: tmpState,
      platform: process.platform,
      resolveBinary: resolveBin,
      spawnImpl: spawnWrap,
    }).create({});

    const warmed = await waitForWarmSidecar(inst, 8000);
    if (!warmed) throw new Error('Sidecar failed to warm up for stress stage');

    for (let i = 0; i < cycles; i += 1) {
      const c0 = performance.now();
      try {
        const cap = await inst.tools.skydive_capture({ maxWidth: 800 });
        if (!isValidImageDataUrl(cap?.dataUrl)) throw new Error('Invalid capture header');
        await inst.tools.skydive_draw({
          shapes: [
            { kind: 'circle', x: 500, y: 500, r: 25, ttlMs: 1000 },
            { kind: 'label', x: 500, y: 500, text: `Cycle ${i + 1}`, ttlMs: 1000 },
          ],
        });
        await inst.tools.skydive_draw({ shapes: [{ kind: 'clear' }] });
      } catch (err) {
        errors += 1;
        if (sampleErrors.length < 5) sampleErrors.push(`cycle ${i + 1}: ${err.code || 'ERR'} ${err.message}`);
      }
      cycleLatencies.push(performance.now() - c0);
    }

    const stopRes = await inst.tools.skydive_stop();
    const statusAfter = await inst.tools.skydive_status();
    const cleanedUp = Boolean(stopRes?.stopped === true && statusAfter.pendingConfirmations === 0);
    if (!cleanedUp) {
      errors += 1;
      sampleErrors.push('Final cleanup check failed');
    }
  } catch (err) {
    errors += 1;
    sampleErrors.push(err.message);
  } finally {
    if (inst) {
      await inst.tools.skydive_stop().catch(() => {});
      await inst.stop().catch(() => {});
    }
    fs.rmSync(tmpState, { recursive: true, force: true });
  }

  const pass = errors === 0 && cycleLatencies.length === cycles;
  const durationMs = round2(performance.now() - t0);
  const latency = summarizeLatency(cycleLatencies, mode === 'live' ? 3000 : 250);

  caseResults.set('stress-repeated-capture-draw-clear', {
    pass,
    ms: durationMs,
    detail: pass
      ? `${cycles}/${cycles} capture+draw+clear cycles completed with 0 errors, 0 leaks (median=${latency.median}ms, p90=${latency.p90}ms)`
      : `${errors} error(s) in ${cycles} cycles: ${sampleErrors.join('; ')}`,
  });

  return {
    pass,
    durationMs,
    passed: pass ? 1 : 0,
    failed: pass ? 0 : 1,
    skipped: 0,
    details: { cycles, errors, sampleErrors, latency },
  };
}

/* -------------------------------------------------------------------------- */
/*  Top-Level Orchestrator                                                    */
/* -------------------------------------------------------------------------- */

export async function runEval({
  stage = 'all',
  mode = 'offline',
  skydiveRepo = '',
  corpusPath = DEFAULT_CORPUS_PATH,
} = {}) {
  if (!['offline', 'live'].includes(mode)) {
    throw new Error(`Invalid --mode "${mode}". Use "offline" or "live".`);
  }
  const validStages = new Set(['all', ...STAGES]);
  if (!validStages.has(stage)) {
    throw new Error(`Invalid --stage "${stage}". Choose one of: ${[...validStages].join(', ')}`);
  }

  const t0 = performance.now();
  const resolvedSkydiveRepo = detectSkydiveRepo(skydiveRepo);
  const corpus = loadCorpus(corpusPath);
  const caseResults = new Map();

  const executionStages =
    stage === 'all' || stage === 'grievances'
      ? ['smoke', 'cold-start', 'geometry', 'safety', 'reliability', 'performance', 'workflows', 'stress']
      : [stage];

  const runners = {
    smoke: () => runSmokeStage({ mode, skydiveRepo: resolvedSkydiveRepo, caseResults }),
    'cold-start': () => runColdStartStage({ mode, caseResults }),
    geometry: () => runGeometryStage({ skydiveRepo: resolvedSkydiveRepo, caseResults }),
    safety: () => runSafetyStage({ mode, skydiveRepo: resolvedSkydiveRepo, caseResults }),
    reliability: () => runReliabilityStage({ mode, skydiveRepo: resolvedSkydiveRepo, caseResults }),
    performance: () => runPerformanceStage({ mode, caseResults }),
    workflows: () => runWorkflowsStage({ mode, skydiveRepo: resolvedSkydiveRepo, caseResults }),
    stress: () => runStressStage({ mode, caseResults }),
  };

  const stages = {};
  for (const s of executionStages) {
    stages[s] = await runners[s]();
  }

  // Build Grievance Scorecard scoped to selected stage(s) (or all 18 cases for `all` / `grievances`)
  const scopedCorpus =
    stage === 'all' || stage === 'grievances'
      ? corpus
      : corpus.filter((c) => c.stage === stage);

  const byCategory = {};
  const scoredCases = [];
  let totalPassed = 0;
  let totalFailed = 0;

  for (const item of scopedCorpus) {
    const res = caseResults.get(item.id) || {
      pass: false,
      ms: 0,
      detail: 'Case was not evaluated by runner',
    };
    if (res.pass) totalPassed += 1;
    else totalFailed += 1;

    if (!byCategory[item.category]) {
      byCategory[item.category] = { total: 0, passed: 0, failed: 0 };
    }
    byCategory[item.category].total += 1;
    if (res.pass) byCategory[item.category].passed += 1;
    else byCategory[item.category].failed += 1;

    scoredCases.push({
      id: item.id,
      category: item.category,
      stage: item.stage,
      source: item.source,
      pass: Boolean(res.pass),
      ms: round2(res.ms || 0),
      detail: String(res.detail || ''),
    });
  }

  const grievanceScorecard = {
    total: scoredCases.length,
    passed: totalPassed,
    failed: totalFailed,
    byCategory,
    cases: scoredCases,
  };

  if (stage === 'all' || stage === 'grievances') {
    stages.grievances = {
      pass: grievanceScorecard.failed === 0 && grievanceScorecard.total > 0,
      durationMs: round2(performance.now() - t0),
      passed: grievanceScorecard.passed,
      failed: grievanceScorecard.failed,
      skipped: 0,
      details: { byCategory },
    };
  }

  const ok = Object.values(stages).every((s) => s.pass) && grievanceScorecard.failed === 0;

  return {
    schemaVersion: 'opensky-eval.v1',
    proposal: 'NN2-2026-12-19-01',
    mode,
    stage,
    timestamp: new Date().toISOString(),
    durationMs: round2(performance.now() - t0),
    skydiveRepo: resolvedSkydiveRepo || null,
    ok,
    stages,
    grievanceScorecard,
  };
}

/* -------------------------------------------------------------------------- */
/*  CLI Argument Parsing & Execution                                          */
/* -------------------------------------------------------------------------- */

function parseCliArgs(argv) {
  const opts = {
    stage: 'all',
    mode: 'offline',
    skydiveRepo: '',
    json: false,
    out: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--stage' && argv[i + 1]) opts.stage = argv[++i];
    else if (arg === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === '--skydive-repo' && argv[i + 1]) opts.skydiveRepo = argv[++i];
    else if (arg === '--json') opts.json = true;
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node eval/opensky/run.mjs [--stage smoke|cold-start|geometry|safety|performance|reliability|workflows|stress|grievances|all] [--mode offline|live] [--skydive-repo <path>] [--json] [--out <path>]',
      );
      process.exit(0);
    }
  }
  return opts;
}

function formatHumanSummary(report) {
  const lines = [];
  lines.push(`Opensky Eval Certifier (${report.proposal}) — mode=${report.mode} stage=${report.stage} ok=${report.ok}`);
  lines.push(`Duration: ${report.durationMs}ms | Skydive repo: ${report.skydiveRepo || '(none)'}`);
  lines.push('');
  lines.push('Stages:');
  for (const [name, s] of Object.entries(report.stages)) {
    lines.push(`  [${s.pass ? 'PASS' : 'FAIL'}] ${name} (${s.passed} passed, ${s.failed} failed, ${s.durationMs}ms)`);
  }
  lines.push('');
  lines.push(
    `Grievance Scorecard: ${report.grievanceScorecard.passed}/${report.grievanceScorecard.total} passed (${report.grievanceScorecard.failed} failed)`,
  );
  for (const c of report.grievanceScorecard.cases) {
    lines.push(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.id} (${c.category}, ${c.ms}ms) — ${c.detail}`);
  }
  return lines.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  runEval(opts)
    .then((report) => {
      if (opts.out) {
        const outPath = path.resolve(opts.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      }
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatHumanSummary(report)}\n`);
      }
      process.exit(report.ok ? 0 : 1);
    })
    .catch((err) => {
      process.stderr.write(`Opensky eval error: ${err?.stack || err?.message || err}\n`);
      process.exit(1);
    });
}
