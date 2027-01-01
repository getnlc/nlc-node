'use strict';
// NLC Node tray window intuitive agent-binding and wake-lease conflict UX:
// verifies mockup parity when empty, strict CSP, zero notices when healthy,
// 1-click Bind for unbound chats, and 1-click Switch wakes here on wake conflicts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createWindow } = require('../../lib/nlc-node/window.cjs');
const { createProvider } = require('../../lib/carrier-receiver-provider.cjs');
const { createNodeMail } = require('../../lib/nlc-node/mail.cjs');
const os = require('node:os');

const UI = path.join(__dirname, '..', '..', 'lib', 'nlc-node', 'ui');
const css = fs.readFileSync(path.join(UI, 'window.css'), 'utf8');
const visible = (html) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
const count = (html, re) => (html.match(re) || []).length;

function makeWindow({ state = 'connected', paused = false, folders = ['/work/Project'], agentsState = null } = {}) {
  const list = folders.map((p) => ({ label: path.basename(p), path: p }));
  const grants = { list: () => list.slice(), isPaused: () => paused, setPaused: (v) => { paused = v; } };
  const conn = { getState: () => state, retry: () => {} };
  return createWindow({
    grants,
    actionLog: { tools: { log_recent: async () => [] } },
    connectionState: conn,
    machineName: 'WORKSTATION-01',
    agentsState,
  });
}

test('mockup parity: absent or empty agentsState adds zero extra DOM elements and zero notices', async () => {
  const withoutAgents = await makeWindow().renderView();
  const withEmptyAgents = await makeWindow({
    agentsState: { getState: async () => ({ agents: [], unbound: [], conflicts: [], roster: [] }) },
  }).renderView();

  assert.equal(withEmptyAgents, withoutAgents);
  assert.equal(count(withEmptyAgents, /agents-bar/g), 0);
  assert.equal(count(withEmptyAgents, /view agents/g), 0);
  assert.equal(count(withEmptyAgents, /class="notice/g), 0);
});

test('healthy bound agents and unbound chats render compact Agents row and slide-in view with 1-click Bind and strict CSP', async () => {
  const bindCalls = [];
  let state = {
    agents: [
      {
        agentId: '11111111-1111-4111-8111-111111111111',
        name: 'Lead Strategist',
        plug: 'runtime-a',
        runtimeLabel: 'Desktop App A',
        sessionId: 'aaaa1111-1111-4111-8111-111111111111',
        shortSessionId: 'aaaa1111',
        wakeStatus: 'active',
      },
    ],
    unbound: [
      {
        sessionId: 'bbbb2222-2222-4222-8222-222222222222',
        shortSessionId: 'bbbb2222',
        plug: 'runtime-b',
        runtimeLabel: 'Desktop App B',
      },
    ],
    conflicts: [],
    roster: [
      { id: '11111111-1111-4111-8111-111111111111', name: 'Lead Strategist' },
      { id: '22222222-2222-4222-8222-222222222222', name: 'Ops Coordinator' },
    ],
  };

  const win = makeWindow({
    agentsState: {
      getState: async () => state,
      bindSession: async (payload) => {
        bindCalls.push(payload);
        state = {
          ...state,
          agents: [
            ...state.agents,
            {
              agentId: payload.agentId,
              name: 'Ops Coordinator',
              plug: payload.runtime,
              runtimeLabel: 'Desktop App B',
              sessionId: payload.sessionId,
              shortSessionId: payload.sessionId.slice(0, 8),
              wakeStatus: 'active',
            },
          ],
          unbound: [],
        };
        return { ok: true, message: 'Bound chat to Ops Coordinator.' };
      },
      switchWake: async () => ({ ok: true, message: 'Wakes switched to this chat.' }),
    },
  });

  const html = await win.renderView();
  assert.equal(count(html, /class="dot /g), 1, 'header still has exactly one status dot');
  assert.equal(count(html, /class="notice/g), 0, 'zero notices when healthy');
  assert.doesNotMatch(visible(html), /Connected|Reconnecting|Offline|Paused/, 'no status words visible');
  assert.doesNotMatch(html, /\sstyle=/i, 'strict CSP: zero inline styles');
  assert.doesNotMatch(html, /<script/i, 'strict CSP: zero inline scripts');
  assert.match(html, /class="clip-bar agents-bar"/);
  assert.match(visible(html), /1 ready · 1 chat to bind/);
  assert.match(html, /data-action="open-agents"/);
  assert.match(html, /class="view agents"/);
  assert.match(visible(html), /Lead Strategist/);
  assert.match(visible(html), /Wakes here/);
  assert.match(visible(html), /Unbound chats/);
  assert.match(html, /data-action="bind-agent"/);

  // 1-click Bind through loopback API
  const res = await win.windowApi('POST', '/v1/window/agents/bind', {
    sessionId: 'bbbb2222-2222-4222-8222-222222222222',
    agentId: '22222222-2222-4222-8222-222222222222',
    runtime: 'runtime-b',
    switchWake: true,
  });
  assert.equal(res.json.ok, true);
  assert.equal(bindCalls.length, 1);

  const afterHtml = await win.renderView();
  assert.match(visible(afterHtml), /2 ready/);
  assert.doesNotMatch(visible(afterHtml), /Unbound chats/);
});

test('wake-lease conflict shows calm 1-click Switch wakes here notice and clears once switched, scaling to 20+ sessions', async () => {
  const switchCalls = [];
  const manyAgents = Array.from({ length: 20 }, (_, idx) => ({
    agentId: `10000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
    name: `Agent ${idx + 1}`,
    plug: 'runtime-a',
    runtimeLabel: 'Desktop App A',
    sessionId: `20000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
    shortSessionId: `200000${String(idx + 1).padStart(2, '0')}`,
    wakeStatus: idx === 0 ? 'conflict' : 'active',
    ...(idx === 0 ? {
      conflictKind: 'other_session',
      holderSessionId: '99999999-9999-4999-8999-999999999999',
      shortHolderSessionId: '99999999',
      holderRuntime: 'Desktop App B',
    } : {}),
  }));

  let conflicted = true;
  const win = makeWindow({
    agentsState: {
      getState: async () => ({
        agents: conflicted
          ? manyAgents
          : manyAgents.map((a) => ({ ...a, wakeStatus: 'active', conflictKind: undefined })),
        unbound: [],
        conflicts: conflicted
          ? [{
            agentId: manyAgents[0].agentId,
            agentName: manyAgents[0].name,
            plug: manyAgents[0].plug,
            runtimeLabel: manyAgents[0].runtimeLabel,
            sessionId: manyAgents[0].sessionId,
            shortSessionId: manyAgents[0].shortSessionId,
            conflictKind: 'other_session',
            holderSessionId: '99999999-9999-4999-8999-999999999999',
            shortHolderSessionId: '99999999',
            holderRuntime: 'Desktop App B',
          }]
          : [],
        roster: [],
      }),
      switchWake: async (payload) => {
        switchCalls.push(payload);
        conflicted = false;
        return { ok: true, message: 'Wakes switched to this chat.' };
      },
    },
  });

  const beforeHtml = await win.renderView();
  assert.equal(count(beforeHtml, /class="notice mic wake-conflict"/g), 1);
  assert.match(visible(beforeHtml), /Agent 1 wakes in an older chat/);
  assert.match(beforeHtml, /data-action="switch-wake"/);
  assert.equal(count(beforeHtml, /class="ag-row/g), 20, 'renders all 20 concurrent bound agents');

  const sw = await win.windowApi('POST', '/v1/window/agents/switch-wake', {
    agentId: manyAgents[0].agentId,
    sessionId: manyAgents[0].sessionId,
    runtime: manyAgents[0].plug,
  });
  assert.equal(sw.json.ok, true);
  assert.equal(switchCalls.length, 1);

  const afterHtml = await win.renderView();
  assert.equal(count(afterHtml, /class="notice/g), 0, 'notice clears cleanly once wake lease switches');
  assert.match(visible(afterHtml), /20 ready/);
});

test('window.css uses token variables for Agents view with zero literal hex colours added', () => {
  assert.match(css, /\.view\.agents/);
  assert.match(css, /\.notice\.wake-conflict/);
  assert.match(css, /\.sky-dot\.warn/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, 'window.css relies strictly on tokens.css variables');
});

test('carrier-receiver-provider supports sessionLeases, switchWakeLease, bindSession and cached roster', async () => {
  const seen = [];
  const provider = createProvider({
    credential: {
      installationToken: 'tok-provider',
      localPrincipalDigest: 'c'.repeat(64),
      runtimeExchangeUrl: 'https://central.example.test/runtime/event',
    },
    admit: () => true,
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      const method = init.method || 'GET';
      seen.push({ method, path: new URL(u).pathname, body: init.body ? JSON.parse(init.body) : null });
      if (u.endsWith('/runtime/agentmail/roster')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ recipients: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Agent One' }] }) };
      }
      if (u.endsWith('/runtime/agentmail/session-lease') && method === 'GET') {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, leases: [{ agentId: '11111111-1111-4111-8111-111111111111', sessionId: 'old-sess', runtime: 'runtime-a' }] }) };
      }
      if (u.endsWith('/runtime/agentmail/session-lease') && method === 'POST') {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, lease: { agentId: '11111111-1111-4111-8111-111111111111', sessionId: 'new-sess' } }) };
      }
      if (u.endsWith('/runtime/agentmail/bind-session') && method === 'POST') {
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, agentId: '11111111-1111-4111-8111-111111111111', agentName: 'Agent One' }) };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
  });

  await provider.fetchRoster();
  assert.deepEqual(provider.getCachedRoster().map((r) => r.name), ['Agent One']);

  const leases = await provider.sessionLeases();
  assert.equal(leases.ok, true);
  assert.equal(leases.leases.length, 1);
  assert.equal(leases.leases[0].sessionId, 'old-sess');

  const sw = await provider.switchWakeLease({ agentId: '11111111-1111-4111-8111-111111111111', sessionId: 'new-sess', runtime: 'runtime-a' });
  assert.equal(sw.ok, true);

  const bound = await provider.bindSession({ sessionId: 'new-sess', agentId: '11111111-1111-4111-8111-111111111111', runtime: 'runtime-a', switchWake: true });
  assert.equal(bound.ok, true);
  assert.equal(seen.some((s) => s.path === '/runtime/agentmail/bind-session' && s.body.switchWake === true), true);
  assert.equal(seen.some((s) => s.path === '/runtime/agentmail/session-lease' && s.method === 'POST' && s.body.action === 'acquire'), true);
});

test('createNodeMail refreshLeases prunes leases removed on Central and notifies onAgentsChanged', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-node-lease-prune-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const agentA = '11111111-1111-4111-8111-111111111111';
  const agentB = '22222222-2222-4222-8222-222222222222';
  let serverLeases = [
    { agentId: agentA, sessionId: 'sess-a', runtime: 'runtime-a' },
    { agentId: agentB, sessionId: 'sess-b', runtime: 'runtime-b' },
  ];
  const reasons = [];

  const provider = {
    async listDeliverables() { return { ok: true, items: [] }; },
    async fetchRoster() { return []; },
    getCachedRoster() { return []; },
    invalidateRoster() {},
    async sessionLeases() { return { ok: true, leases: serverLeases.map((item) => ({ ...item })) }; },
  };
  const mail = createNodeMail({
    stateRoot: dir,
    provider,
    portBus: { subscribe: () => () => {} },
    doorbell: { list: () => [], ring: async () => ({ ok: true }) },
    onAgentsChanged: (reason) => reasons.push(reason),
    install: ({ provider: p }) => ({
      provider: p,
      installation: { receiver: { recover: async () => {}, drain: async () => {} } },
      naturalHook: async () => ({}),
      async stop() {},
    }),
  });
  t.after(async () => { await mail.stop(); });

  await mail.refreshLeases();
  assert.deepEqual(mail.getLeases().map((l) => l.agentId).sort(), [agentA, agentB]);
  assert.equal(reasons.includes('lease'), true);

  // When Central drops agentB's lease (released or expired), refreshLeases must prune it
  reasons.length = 0;
  serverLeases = [{ agentId: agentA, sessionId: 'sess-a', runtime: 'runtime-a' }];
  await mail.refreshLeases();
  assert.deepEqual(mail.getLeases().map((l) => l.agentId), [agentA]);
  assert.equal(reasons.includes('lease'), true);

  // When Central returns an empty lease set, all cached leases clear cleanly
  reasons.length = 0;
  serverLeases = [];
  await mail.refreshLeases();
  assert.deepEqual(mail.getLeases(), []);
  assert.equal(reasons.includes('lease'), true);
});

test('app.js syncViewAria updates aria-hidden on paint, openSettings, navigation, and Escape', () => {
  const appJs = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'nlc-node', 'ui', 'app.js'), 'utf8');
  const syncIdx = appJs.indexOf('function syncViewAria()');
  const paintIdx = appJs.indexOf('function paint(html)');
  const clickIdx = appJs.indexOf("app.addEventListener('click'");
  assert.ok(syncIdx > 0 && syncIdx < paintIdx && paintIdx < clickIdx, 'syncViewAria must be in outer IIFE scope above paint()');
  const paintSlice = appJs.slice(paintIdx, appJs.indexOf('function tellSoon()', paintIdx));
  assert.match(paintSlice, /syncViewAria\(\);/, 'paint() must resync aria-hidden after re-rendering DOM');
  const escSlice = appJs.slice(appJs.indexOf("if (event.key !== 'Escape')"));
  assert.equal((escSlice.match(/syncViewAria\(\)/g) || []).length >= 2, true, 'Escape handler must resync aria-hidden for both agents and activity views');
  const openSettingsSlice = appJs.slice(appJs.indexOf('function openSettings()'), appJs.indexOf('function showTab('));
  assert.match(openSettingsSlice, /syncViewAria\(\);/, 'openSettings().here() must resync aria-hidden');
});
