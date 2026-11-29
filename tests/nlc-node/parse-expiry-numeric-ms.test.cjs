'use strict';
// REPA-2026-11-27-14: ui/lib/node-backend.js returns expiresAt as numeric Unix ms (7 days out).
// createTokenStore.save() stringifies it ("1796295972000"). Date.parse() returned NaN on digit strings,
// causing scheduleRefresh() to fall back to REFRESH_RETRY_MS (5 minutes = 288 rotations/day).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createConnection } = require('../../lib/nlc-node/connection.cjs');

const DAY_MS = 24 * 60 * 60 * 1000;
const FIVE_MIN_MS = 5 * 60 * 1000;

function makeScheduler(startMs) {
  let nowMs = startMs;
  let seq = 0;
  const timers = new Map();
  const recorded = [];
  return {
    now: () => nowMs,
    recorded,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { fn, due: nowMs + ms, ms }); recorded.push(ms); return id; },
    clearTimer(id) { timers.delete(id); },
    async runDue(ms) {
      nowMs += ms;
      for (const [id, t] of [...timers]) {
        if (t.due <= nowMs) { timers.delete(id); await t.fn(); }
      }
    },
  };
}

function fakeWsClass() {
  return class FakeSocket {
    constructor() {
      setImmediate(() => { if (this.onopen) this.onopen(); if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'node-auth-challenge' }) }); });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === 'node-auth') setImmediate(() => { if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: 'node-auth-ok' }) }); });
    }
    close() {}
  };
}

test('numeric Unix ms expiresAt (stringified or number) schedules refresh ~6 days out, not 5 minutes', async () => {
  const startMs = 1795700000000;
  const sched = makeScheduler(startMs);
  let saved = { machineId: 'mach-1', token: 'T0', expiresAt: String(startMs + 7 * DAY_MS) };
  let refreshes = 0;
  const store = { async load() { return saved; }, async save(v) { saved = { ...v, expiresAt: String(v.expiresAt) }; }, async clear() { saved = null; } };
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/api/node/refresh')) {
      refreshes += 1;
      return { ok: true, status: 200, json: async () => ({ machineId: 'mach-1', token: `T${refreshes}`, expiresAt: sched.now() + 7 * DAY_MS }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const c = createConnection({
    origin: 'http://nlc.test',
    tokenStore: store,
    dispatcher: { handle: async () => ({ ok: true }) },
    WebSocketImpl: fakeWsClass(),
    fetchImpl,
    now: sched.now,
    setTimer: sched.setTimer,
    clearTimer: sched.clearTimer,
    keepaliveMs: 60000,
  });
  await c.start();
  await new Promise((r) => setTimeout(r, 30));
  await sched.runDue(FIVE_MIN_MS);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(saved.token, 'T0', 'no 5-minute refresh storm after initial connect');
  await sched.runDue(6 * DAY_MS);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(saved.token, 'T1', 'refreshed once at 6 days and persisted T1');
  await sched.runDue(FIVE_MIN_MS);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(saved.token, 'T1', 'no 5-minute refresh storm after numeric-ms refresh response');
  await sched.runDue(6 * DAY_MS);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(saved.token, 'T2', 'next refresh occurs 6 days later');
  await c.stop();
});

test('ISO expiresAt still schedules ~6 days out and malformed expiresAt falls back to 5-minute retry', async () => {
  for (const [label, exp, expected] of [
    ['iso', new Date(1795700000000 + 7 * DAY_MS).toISOString(), 6 * DAY_MS],
    ['invalid', 'not-a-timestamp', FIVE_MIN_MS],
  ]) {
    const sched = makeScheduler(1795700000000);
    const store = { async load() { return { machineId: 'mach-1', token: 'T0', expiresAt: exp }; }, async save() {}, async clear() {} };
    const c = createConnection({
      origin: 'http://nlc.test', tokenStore: store, dispatcher: { handle: async () => ({ ok: true }) },
      WebSocketImpl: fakeWsClass(), fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
      now: sched.now, setTimer: sched.setTimer, clearTimer: sched.clearTimer, keepaliveMs: 60000,
    });
    await c.start();
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(sched.recorded.includes(expected), `${label}: expected timer ${expected}, saw ${JSON.stringify(sched.recorded)}`);
    await c.stop();
  }
});
