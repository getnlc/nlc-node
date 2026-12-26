'use strict';
// The setup wizard against a stand-in page and Node: what a person who only presses Next ends up with, and what stops them.
const test = require('node:test');
const assert = require('node:assert/strict');
const wizard = require('../../lib/nlc-node/ui/wizard.js');

// Just enough of a page: the wizard paints HTML into one node and listens on it.
function page() {
  const listeners = {};
  const root = { innerHTML: '', className: '', contains: () => false, querySelector: () => null, addEventListener: (type, fn) => { listeners[type] = fn; } };
  globalThis.document = { createElement: () => root, getElementById: () => null, activeElement: null };
  const press = (what, value) => listeners.click({ target: { closest: () => ({ disabled: false, getAttribute: (name) => (name === 'data-w' ? what : value) }) } });
  const choose = (what, value) => listeners.change({ target: { getAttribute: (name) => (name === 'data-w' ? what : null), value } });
  const type = (id, value) => listeners.input({ target: { id, value } });
  return { el: { appendChild() {}, isConnected: true }, root, press, choose, type };
}

function node({ agents = [], usable = [], ai = { kind: 'none' }, needsKey = false, speech = { have: true }, signin = null, link = 'connected', step = '', tour = { ok: true }, microphones = [], microphone = 'default' } = {}) {
  const sent = [];
  const sky = { enabled: true, autoAllow: false, voice: {
    wizard: { done: false, step }, speech, signin, usable, needsKey, setUp: false, voices: [], microphones, models: [], model: '',
    ais: [{ id: 'subscription:nlc', label: 'My NLC subscription' }, { id: 'key:openrouter', label: 'My OpenRouter API key' }, ...agents, { id: 'none', label: 'None' }],
    settings: { callSign: 'Hey OpenSky', voice: 'default', microphone, ai, look: { theme: 'system', size: 132, place: 'br' } },
  } };
  let closed = false;
  const ctx = {
    close: () => { closed = true; },
    act: async (method, path, body) => {
      if (method === 'GET') return { status: link, skydive: JSON.parse(JSON.stringify(sky)) };
      const route = path.split('/').pop();
      sent.push([route, body]);
      if (route === 'voice' && body.callSign) sky.voice.settings.callSign = body.callSign;
      if (route === 'voice' && body.microphone) sky.voice.settings.microphone = body.microphone;
      if (route === 'voice' && body.ai) { const [kind, provider] = body.ai.split(':'); sky.voice.settings.ai = provider ? { kind, provider } : { kind }; }
      if (route === 'voice' && body.model) { sky.voice.model = body.model; sky.voice.models = [body.model]; }
      if (route === 'voice' && body.aiKey) sky.voice.needsKey = false;
      return route === 'setup' && body.from ? tour : { ok: true };
    },
  };
  return { ctx, sent, closed: () => closed };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
async function open(options) {
  const screen = page();
  const fake = node(options);
  const one = wizard.create(screen.el, fake.ctx);
  await one.ready;
  const press = async (what, value) => { screen.press(what, value); await settle(); };
  const choose = async (what, value) => { screen.choose(what, value); await settle(); };
  const type = (id, value) => screen.type(id, value);
  return { ...fake, screen, press, choose, type, html: () => screen.root.innerHTML, end: () => one.destroy() };
}

test('only pressing Next keeps the name Hey OpenSky and starts the walkthrough as the wizard', async () => {
  const one = await open();
  for (let n = 0; n < 6; n++) await one.press('next');
  assert.match(one.html(), /data-w="start"/);
  assert.deepEqual(one.sent.filter(([route]) => route === 'voice'), [], 'what is already so is not changed');
  await one.press('start');
  assert.deepEqual(one.sent.slice(-2), [['setup', { from: 'wizard' }], ['wizard', { done: true, step: '' }]]);
  assert.equal(one.closed(), true);
  one.end();
});

test('a connected agent is chosen already and brings its own AI, so the AI step is left out', async () => {
  const one = await open({ agents: [{ id: 'agent:nex', label: 'My NLC agent, Nex' }] });
  assert.doesNotMatch(one.html(), />Which AI<\/button>/);
  await one.press('next');
  assert.deepEqual(one.sent.filter(([route]) => route === 'voice'), [['voice', { ai: 'agent:nex' }]]);
  one.end();
});

test('when no AI is chosen yet the button offers Continue without AI, and NLC subscription advances directly with zero model picker', async () => {
  const none = await open({ step: 'ai' });
  assert.match(none.html(), /<option value="" selected>Choose one/);
  assert.match(none.html(), />Continue without AI</);
  assert.doesNotMatch(none.html(), /w-model|2 GB|Ollama/);
  none.end();
  const nlc = await open({ step: 'ai', ai: { kind: 'subscription', provider: 'nlc' } });
  assert.match(nlc.html(), /Uses your NLC subscription directly\. No extra API key or model selection needed\./);
  assert.match(nlc.html(), /data-w="next">Next</);
  await nlc.press('next');
  assert.match(nlc.html(), /Voice &amp; Placement/);
  nlc.end();
});

test('the call sign and who does the work lie open, asked as questions', async () => {
  const one = await open();
  assert.match(one.html(), /Who should do the work\?/);
  assert.match(one.html(), /data-v="self"/);
  await one.press('next');
  assert.match(one.html(), /What will you call it\?/);
  assert.match(one.html(), /data-v="own"[^>]*>Your own</);
  one.end();
});

test('NLC subscription needs no extra browser sign-in or model selection through to Ready', async () => {
  const one = await open({ step: 'ai', ai: { kind: 'subscription', provider: 'nlc' } });
  assert.match(one.html(), /Uses your NLC subscription directly/);
  await one.press('next');
  assert.match(one.html(), /Voice &amp; Placement/);
  await one.press('next');
  assert.match(one.html(), /Train wake word/);
  await one.press('next');
  await one.press('next');
  assert.match(one.html(), /My NLC subscription/);
  assert.doesNotMatch(one.html(), /Sign in with ChatGPT|w-model/);
  one.end();
});

test('a typed OpenRouter API key is kept by Next with zero model picker', async () => {
  const one = await open({ step: 'ai', ai: { kind: 'key', provider: 'openrouter' }, needsKey: true });
  assert.match(one.html(), /NLC chooses the fast model automatically\./);
  assert.doesNotMatch(one.html(), /w-model/);
  one.type('w-key', 'sk-or-test-123456');
  await one.press('next');
  assert.deepEqual(one.sent.find(([, body]) => body.aiKey), ['voice', { ai: 'key:openrouter', aiKey: 'sk-or-test-123456' }]);
  assert.match(one.html(), /Voice &amp; Placement/);
  one.end();
  assert.equal(wizard.aiNeeds({ ai: { kind: 'key', provider: 'openrouter' }, voice: { needsKey: true } }), 'needs your OpenRouter API key');
});

test('a computer that is not connected to NLC says so where an agent would be chosen', async () => {
  const one = await open({ link: 'unpaired' });
  assert.match(one.html(), /isn’t connected to NLC/);
  assert.match(one.html(), /data-v="agent"[^>]*disabled/);
  one.end();
});

test('OpenRouter without an API key says why and holds Next on that step', async () => {
  const one = await open({ ai: { kind: 'key', provider: 'openrouter' }, needsKey: true, step: 'ai' });
  assert.match(one.html(), /Paste your OpenRouter API key/);
  await one.press('next');
  assert.match(one.html(), /Which AI should it use\?/);
  assert.match(one.html(), /role="alert">Paste your OpenRouter API key/);
  one.end();
});

test('the voice is fetched from the start, and the walkthrough waits for it without being counted as done', async () => {
  const one = await open({ speech: { have: false, step: 'fetching', progress: 0.34, size: 512e6 }, step: 'ready' });
  assert.deepEqual(one.sent[0], ['setup', { retry: true }]);
  assert.match(one.html(), /Getting the voice, 34% of 512 MB/);
  assert.match(one.html(), /data-w="start" disabled/);
  one.end();
  const late = await open({ step: 'ready', tour: { ok: true, fetching: true } });
  await late.press('start');
  assert.equal(late.sent.some(([, body]) => body.done === true), false);
  assert.equal(late.closed(), false);
  late.end();
});

test('choosing goes on working while the sample voice is still playing', async () => {
  const screen = page();
  const fake = node({ step: 'look' });
  const act = fake.ctx.act;
  fake.ctx.act = (method, path, body) => (path.endsWith('/sample') ? new Promise(() => {}) : act(method, path, body));
  const one = wizard.create(screen.el, fake.ctx);
  await one.ready;
  screen.press('sample');
  await settle();
  screen.press('next');
  await settle();
  assert.match(screen.root.innerHTML, /Train wake word/);
  one.destroy();
});

test('Set up later keeps it from opening by itself again', async () => {
  const one = await open();
  await one.press('later');
  assert.deepEqual(one.sent.at(-1), ['wizard', { done: true }]);
  assert.equal(one.closed(), true);
  one.end();
});

test('the choice on who does the work says in one line what it means', async () => {
  const one = await open({ agents: [{ id: 'agent:nex', label: 'My NLC agent, Nex' }] });
  assert.match(one.html(), /Your NLC agent, Nex, uses your screen for you\./);
  await one.press('worker', 'self');
  assert.match(one.html(), /You speak, and OpenSky does it on this computer/);
  one.end();
});

test('Voice & Placement renders Microphone dropdown with sound settings button, posts changes, preserves unplugged device, and advances to Ready', async () => {
  const one = await open({
    step: 'look',
    microphones: [
      { id: 'default', name: 'Duplicate Default' },
      { id: 'usb-studio-1', name: 'USB Studio Microphone' },
      { id: 'usb-audio-2', name: 'USB Audio Device' },
      { id: 'usb-studio-1', name: 'Duplicate Studio' },
    ],
  });
  assert.match(one.html(), /id="w-microphone" data-w="microphone"/);
  assert.match(one.html(), /data-w="sound">Open sound settings<\/button>/);
  const selectHtml = /<select id="w-microphone"[\s\S]*?<\/select>/.exec(one.html())[0];
  const opts = [...selectHtml.matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)<\/option>/g)].map((m) => [m[1], m[2].includes('selected'), m[3]]);
  assert.deepEqual(opts, [
    ['default', true, 'System default'],
    ['usb-studio-1', false, 'USB Studio Microphone'],
    ['usb-audio-2', false, 'USB Audio Device'],
  ]);

  await one.choose('microphone', 'usb-studio-1');
  assert.deepEqual(one.sent.at(-1), ['voice', { microphone: 'usb-studio-1' }]);
  assert.match(one.html(), /value="usb-studio-1" selected>USB Studio Microphone/);

  await one.press('sound');
  assert.deepEqual(one.sent.at(-1), ['microphone', { page: 'sound' }]);

  await one.press('next');
  assert.match(one.html(), /<h4>Train wake word<\/h4>/);
  await one.press('next');
  assert.match(one.html(), /Should it ask before it sends/);
  await one.press('next');
  assert.match(one.html(), /<h4>Ready<\/h4>/);
  assert.match(one.html(), /data-w="start"/);
  one.end();

  // Unplugged saved microphone remains selected in the dropdown
  const unplugged = await open({
    step: 'look',
    microphone: 'Saved External Mic',
    microphones: [{ id: 'usb-audio-2', name: 'USB Audio Device' }],
  });
  const unpluggedSelect = /<select id="w-microphone"[\s\S]*?<\/select>/.exec(unplugged.html())[0];
  assert.match(unpluggedSelect, /value="Saved External Mic" selected>Saved External Mic/);
  unplugged.end();
});

test('Voice & Placement gives #w-microphone full width on its own row with Open sound settings stacked cleanly below', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const one = await open({
    step: 'look',
    microphones: [{ id: 'usb-condenser-1', name: 'Microphone (USB Condenser Mic) (1234:5678)' }],
    microphone: 'usb-condenser-1',
  });
  const html = one.html();
  const micRow = /<div class="os-row w-mic-row"><label for="w-microphone">Microphone<\/label>[\s\S]*?<\/div>/.exec(html);
  assert.ok(micRow, 'Microphone row in wizard must use .w-mic-row stacked layout');
  assert.match(micRow[0], /<select id="w-microphone" data-w="microphone">[\s\S]*?<\/select><button type="button" class="btn w-mic-btn" data-w="sound">Open sound settings<\/button>/);
  one.end();

  const css = fs.readFileSync(path.join(__dirname, '../../lib/nlc-node/ui/wizard.css'), 'utf8');
  assert.match(css, /\.w-split\s+\.w-mic-row\s+select\s*\{[^}]*flex:\s*0\s+0\s+100%;[^}]*width:\s*100%;/);
  assert.match(css, /\.w-split\s+\.w-mic-row\s+\.w-mic-btn\s*\{/);
});

test('Train wake word passes reset:true on sample 1 and resets stale 3/3 Trained state after Back -> Call sign change', async () => {
  let sampleCount = 0;
  let enrolled = false;
  const screen = page();
  const sky = {
    enabled: true,
    autoAllow: false,
    voice: {
      wizard: { done: false, step: 'train' },
      speech: { have: true },
      signin: null,
      usable: [],
      needsKey: false,
      setUp: false,
      voices: [],
      microphones: [],
      models: [],
      model: '',
      wakeProfile: { enrolled: false, sampleCount: 0, requiredSamples: 3, callSign: 'Hey OpenSky', trainedAt: '', matchesCallSign: false, recording: false, micTesting: false },
      ais: [{ id: 'none', label: 'None' }],
      settings: { callSign: 'Hey OpenSky', voice: 'default', microphone: 'default', ai: { kind: 'none' }, look: { theme: 'system', size: 132, place: 'br' } },
    },
  };
  const recordBodies = [];
  const ctx = {
    close: () => {},
    act: async (method, url, body) => {
      if (method === 'GET') {
        sky.voice.wakeProfile.enrolled = enrolled;
        sky.voice.wakeProfile.sampleCount = sampleCount;
        sky.voice.wakeProfile.callSign = sky.voice.settings.callSign;
        return { status: 'connected', skydive: JSON.parse(JSON.stringify(sky)) };
      }
      if (url === '/v1/window/skydive/voice' && body.callSign) {
        sky.voice.settings.callSign = body.callSign;
        enrolled = false;
        sampleCount = 0;
        return { ok: true };
      }
      if (url === '/v1/window/skydive/wake/record') {
        recordBodies.push(body);
        if (body.reset === true) sampleCount = 0;
        sampleCount += 1;
        enrolled = sampleCount >= 3;
        return { ok: true, callSign: sky.voice.settings.callSign, sampleIndex: sampleCount, sampleCount, requiredSamples: 3, completed: enrolled };
      }
      return { ok: true };
    },
  };

  const one = wizard.create(screen.el, ctx);
  await one.ready;

  // Train all 3 samples for "Hey OpenSky" — initially only 1 Skip for now button (in .w-foot), zero inline wake-skip
  assert.equal((screen.root.innerHTML.match(/Skip for now/g) || []).length, 1);
  assert.doesNotMatch(screen.root.innerHTML, /data-w="wake-skip"/);
  assert.match(screen.root.innerHTML, /<div class="w-foot">[\s\S]*data-w="next"[^>]*>Skip for now<\/button>/);

  screen.press('wake-start');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(recordBodies.length, 3);
  assert.deepEqual(recordBodies.map((b) => b.reset), [true, false, false], 'only sample 1 passes reset: true');
  assert.match(screen.root.innerHTML, /All 3 samples trained/);
  assert.match(screen.root.innerHTML, /data-w="wake-start">Re-record<\/button>/);
  assert.equal((screen.root.innerHTML.match(/Skip for now/g) || []).length, 0);
  assert.match(screen.root.innerHTML, /<div class="w-foot">[\s\S]*data-w="next"[^>]*>Next<\/button>/);

  // Navigate Back to Call sign and switch to "OpenSky"
  screen.press('go', 'name');
  await settle();
  screen.press('name', 'OpenSky');
  await settle();

  // Navigate forward back to Train wake word -> stale 3/3 Trained state MUST be cleared!
  screen.press('next');
  await settle();
  screen.press('next');
  await settle();
  screen.press('next');
  await settle();
  assert.match(screen.root.innerHTML, /<h4>Train wake word<\/h4>/);
  assert.match(screen.root.innerHTML, /Say “OpenSky” 3 times/);
  assert.match(screen.root.innerHTML, /data-w="wake-start">Start recording<\/button>/);
  assert.doesNotMatch(screen.root.innerHTML, /All 3 samples trained/);
  one.destroy();
});
