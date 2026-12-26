'use strict';
// Local acoustic wake-word profile persistence for OpenSky.
// Stores the 3-sample enrollment profile atomically in stateRoot with mode 0o600.
// Never logs raw acoustic templates or audio frames.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ensureStateRoot, resolveStateRoot } = require('./local-state.cjs');

const WAKE_PROFILE_FILENAME = 'opensky-wake-profile.json';
const REQUIRED_SAMPLES = 3;
const MAX_WAKE_PROFILE_BYTES = 512 * 1024;
const MAX_PROFILE_DEPTH = 8;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function wakeProfilePath(stateRoot) {
  return path.join(stateRoot || resolveStateRoot(), WAKE_PROFILE_FILENAME);
}

function normalizeCallSign(callSign) {
  return String(callSign || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function isSafeProfileValue(value, depth) {
  if (depth > MAX_PROFILE_DEPTH) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!isSafeProfileValue(value[i], depth + 1)) return false;
    }
    return true;
  }
  if (typeof value === 'object') {
    const keys = Object.getOwnPropertyNames(value);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (FORBIDDEN_KEYS.has(k)) return false;
      if (!isSafeProfileValue(value[k], depth + 1)) return false;
    }
    return true;
  }
  return false;
}

function isValidProfile(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return false;
  if (Object.keys(profile).length === 0) return false;
  return isSafeProfileValue(profile, 0);
}

function writeAtomic(file, data, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function emptyWakeProfile() {
  return {
    enrolled: false,
    sampleCount: 0,
    requiredSamples: REQUIRED_SAMPLES,
    callSign: '',
    trainedAt: '',
    matchesCallSign: false,
    profile: null,
  };
}

function readWakeProfile(stateRoot, currentCallSign) {
  const file = wakeProfilePath(stateRoot);
  let raw;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_WAKE_PROFILE_BYTES) return emptyWakeProfile();
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return emptyWakeProfile();
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyWakeProfile();
  const savedCallSign = typeof raw.callSign === 'string' ? raw.callSign.trim().slice(0, 80) : '';
  const normSaved = normalizeCallSign(savedCallSign);
  const hasCurrent = currentCallSign !== undefined && currentCallSign !== null && String(currentCallSign).trim() !== '';
  const normCurrent = hasCurrent ? normalizeCallSign(currentCallSign) : normSaved;
  const matchesCallSign = Boolean(normSaved && normCurrent && normSaved === normCurrent);
  const sampleCount = Number.isFinite(Number(raw.sampleCount)) ? Math.max(0, Math.floor(Number(raw.sampleCount))) : 0;
  const trainedAt = typeof raw.trainedAt === 'string' ? raw.trainedAt.trim().slice(0, 64) : '';
  const profile = isValidProfile(raw.profile) ? raw.profile : null;
  const enrolled = Boolean(profile && matchesCallSign && sampleCount >= REQUIRED_SAMPLES);
  return {
    enrolled,
    sampleCount,
    requiredSamples: REQUIRED_SAMPLES,
    callSign: savedCallSign,
    trainedAt,
    matchesCallSign,
    profile,
  };
}

function writeWakeProfile(stateRoot, { callSign, sampleCount, trainedAt, profile } = {}) {
  const cleanCallSign = String(callSign || '').trim().slice(0, 80);
  if (!cleanCallSign || !normalizeCallSign(cleanCallSign)) {
    throw new TypeError('wake profile callSign is required');
  }
  if (!isValidProfile(profile)) {
    throw new TypeError('wake profile object is invalid');
  }
  const root = ensureStateRoot(stateRoot || resolveStateRoot());
  const count = Number.isFinite(Number(sampleCount)) ? Math.max(0, Math.floor(Number(sampleCount))) : REQUIRED_SAMPLES;
  const stamp = typeof trainedAt === 'string' && trainedAt.trim() ? trainedAt.trim().slice(0, 64) : new Date().toISOString();
  const record = {
    version: 1,
    callSign: cleanCallSign,
    normalizedCallSign: normalizeCallSign(cleanCallSign),
    sampleCount: count,
    requiredSamples: REQUIRED_SAMPLES,
    trainedAt: stamp,
    profile,
  };
  const serialized = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_WAKE_PROFILE_BYTES) {
    throw new RangeError('wake profile exceeds maximum allowed size');
  }
  writeAtomic(wakeProfilePath(root), serialized, 0o600);
  return readWakeProfile(root, cleanCallSign);
}

function clearWakeProfile(stateRoot) {
  const file = wakeProfilePath(stateRoot);
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  return { ok: true };
}

module.exports = {
  WAKE_PROFILE_FILENAME,
  REQUIRED_SAMPLES,
  MAX_WAKE_PROFILE_BYTES,
  wakeProfilePath,
  normalizeCallSign,
  readWakeProfile,
  writeWakeProfile,
  clearWakeProfile,
};
