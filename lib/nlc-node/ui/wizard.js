// OpenSky's first-run setup, inside the settings modal. Every step has a choice already made, so pressing Next is enough.
// A choice is saved as soon as it is made (or, if the person left it as it was, on Next), so closing halfway loses nothing.
(function (root) {
  'use strict';
  var SUGGESTED = ['Hey OpenSky', 'OpenSky'];
  var SIZES = { small: 96, medium: 132, large: 172 };
  var SPHERE = { screen: { small: 46, medium: 60, large: 76 }, work: 170, ready: 96 };
  var PLACES = [['br', 'Bottom right'], ['bl', 'Bottom left'], ['tr', 'Top right'], ['tl', 'Top left'], ['c', 'Center']];
  var STEPS = [['work', 'Who does the work'], ['name', 'Call sign'], ['ai', 'Which AI'], ['look', 'Voice & Placement'], ['train', 'Train wake word'], ['ask', 'Agent actions'], ['ready', 'Ready']];

  function clamp01(x) {
    var n = Number(x);
    return !Number.isFinite(n) || n < 0 ? 0 : n > 1 ? 1 : n;
  }

  function paintWave(waveEl, detail) {
    if (!waveEl) return;
    var barEls = waveEl.querySelectorAll('.os-wave-bar');
    var count = barEls ? barEls.length : 0;
    if (!count) return;
    var bars = detail && Array.isArray(detail.bars) && detail.bars.length ? detail.bars : [];
    var rawLevel = detail ? clamp01(Math.max(Number(detail.level) || 0, Number(detail.rms) || 0)) : 0;
    var isSpeaking = Boolean(detail && detail.speaking);
    if (waveEl.classList && waveEl.classList.toggle) waveEl.classList.toggle('speaking', isSpeaking);
    var energy = isSpeaking
      ? clamp01(Math.max(0.28, rawLevel))
      : (rawLevel < 0.05 ? 0 : clamp01(((rawLevel - 0.05) / 0.95) * 0.55));
    var half = count > 1 ? (count - 1) / 2 : 1;
    for (var i = 0; i < count; i++) {
      var d = count > 1 ? Math.abs(i - half) / half : 0;
      var env = 0.25 + 0.75 * Math.cos(d * Math.PI * 0.5);
      var bandIdx = bars.length ? Math.min(bars.length - 1, Math.round(d * (bars.length - 1))) : 0;
      var bandVal = bars.length ? clamp01(bars[bandIdx]) : energy;
      var v = energy * (0.45 + 0.55 * bandVal) * env;
      var pct = Math.max(8, Math.min(94, Math.round(8 + v * 86)));
      barEls[i].style.height = pct + '%';
    }
  }

  function esc(text) { return String(text == null ? '' : text).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }
  var kindOf = function (id) { return String(id).split(':')[0]; };
  function aiId(ai) { var which = ai.kind === 'agent' ? ai.agent : ai.provider; return which ? ai.kind + ':' + which : ai.kind; }

  // What the screen needs, from the Node's own state. Kept apart from the page so it can be checked on its own.
  function read(sky) {
    var voice = sky.voice || {};
    var s = voice.settings || {};
    var ais = voice.ais || [];
    return {
      voice: voice, s: s, ai: s.ai || { kind: 'none' },
      agents: ais.filter(function (a) { return kindOf(a.id) === 'agent'; }),
      ais: ais.filter(function (a) { return kindOf(a.id) !== 'agent'; }),
      autoAllow: sky.autoAllow === true,
      offline: sky.offline === true, // this computer is not connected to NLC at all
      speech: voice.speech || null,
    };
  }

  // The steps that apply: an agent brings its own AI, so the AI step is only for OpenSky working by itself.
  function steps(worker) { return STEPS.filter(function (step) { return step[0] !== 'ai' || worker === 'self'; }); }

  // Why the chosen AI cannot work yet, in words the person can act on. '' when nothing stands in the way.
  // Zero model picker in v1: NLC chooses the fast model automatically for OpenRouter.
  function aiBlock(v) {
    var ai = v.ai;
    var voice = v.voice;
    if (ai.kind === 'key' && voice.needsKey) return 'Paste your OpenRouter API key, or choose another.';
    return '';
  }

  function voiceLine(speech) {
    if (!speech || speech.have) return '';
    // The size is on the screen before the download is asked for, and stays beside how far it is.
    var done = Math.floor((speech.progress || 0) * 100) + '%' + (speech.size ? ' of ' + Math.round(speech.size / 1e6) + ' MB' : '');
    if (speech.step === 'failed') return speech.say || 'The voice did not arrive.';
    if (speech.step === 'unpacking') return 'Unpacking the voice';
    if (speech.step === 'waiting') return 'Waiting for internet, ' + done;
    return 'Getting the voice, ' + done;
  }

  // What the chosen AI still needs, in a few words for the last screen. '' when it can answer now.
  function aiNeeds(v) {
    var voice = v.voice;
    var signin = voice.signin && voice.signin.step !== 'done' ? voice.signin.step : '';
    if (voice.download) return 'still downloading, ' + Math.round(voice.download.progress * 100) + '%';
    if (signin === 'ask') return 'needs a download and your sign-in';
    if (signin === 'browser') return 'waiting for your browser';
    if (signin || (v.ai.provider === 'chatgpt' && voice.signedIn === false)) return 'needs your sign-in';
    if (v.ai.kind === 'key' && voice.needsKey) return 'needs your OpenRouter API key';
    return aiBlock(v) ? 'not ready yet' : '';
  }

  function create(el, ctx) {
    var sky = null;
    var offline = false;
    var at = '';            // the step on screen
    var worker = '';        // 'agent' or 'self', as picked here
    var pickedAgent = '';
    var ownName = null;     // the typed name while "Your own" is chosen
    var aiSettled = false;  // the person has chosen an AI, or passed the step
    var pendingAi = '';     // reserved for an AI that waits for a key before saving
    var typedKey = '';
    var typedUrl = '';
    var signedAs = '';
    var error = '';
    var working = false;
    var fetched = false;    // the voice download was asked for
    var closed = false;
    var shown = '';
    var timer = null;
    var orb = null;         // the approved sphere, drawn once and carried from paint to paint
    var orbHost = null;
    var wakeState = 'idle'; // 'idle' | 'recording' | 'done' | 'error'
    var wakeSamples = 0;
    var wakeActive = 0;
    var wakeRetry = 0;
    var wakeMessage = '';
    var wakeRunId = 0;
    var wakeCallSign = '';
    var root_ = document.createElement('div');
    root_.className = 'w-root';
    el.appendChild(root_);

    var normCallSign = function (s) { return String(s || '').trim().toLowerCase().replace(/\s+/g, ' '); };
    function resetWakeUi() {
      wakeState = 'idle';
      wakeSamples = 0;
      wakeActive = 0;
      wakeRetry = 0;
      wakeMessage = '';
    }
    function syncWakeCallSign(v) {
      var cur = normCallSign(v.s.callSign);
      var wp = v.voice.wakeProfile || {};
      if (wakeCallSign && cur && cur !== wakeCallSign) {
        if (wakeState === 'recording') cancelWake();
        resetWakeUi();
      } else if (wakeState === 'done' && wp.enrolled !== true) {
        resetWakeUi();
      }
      if (cur) wakeCallSign = cur;
    }

    var view = function () { return read(Object.assign({ offline: offline }, sky)); };
    var list = function () { return steps(worker); };
    var index = function (id) { return list().map(function (s) { return s[0]; }).indexOf(id); };

    async function post(path, body) {
      var out = await ctx.act('POST', '/v1/window/skydive/' + path, body || {});
      if (out && out.ok === false) throw new Error(out.message || 'That could not be changed. Try again.');
      return out;
    }
    async function refresh() {
      var state = await ctx.act('GET', '/v1/window/state');
      var link = state && state.status && (state.status.state || state.status);
      offline = link === 'unpaired' || link === 'disconnected';
      if (state && state.skydive && state.skydive.voice) sky = state.skydive;
    }
    // Every change goes through here: one at a time, its refusal shown where it was made.
    async function run(work) {
      if (working) return false;
      working = true; error = ''; paint();
      var ok = true;
      try { await work(); } catch (e) { error = e.message || 'That could not be changed. Try again.'; ok = false; }
      try { await refresh(); } catch (e) { /* the next look catches up */ }
      working = false; paint();
      return ok;
    }

    function begin() {
      var v = view();
      syncWakeCallSign(v);
      var saved = (v.voice.wizard || {}).step || '';
      worker = v.ai.kind === 'agent' || (!saved && v.ai.kind === 'none' && v.agents.length) ? 'agent' : 'self';
      pickedAgent = v.ai.kind === 'agent' ? aiId(v.ai) : (v.agents[0] || {}).id || '';
      at = index(saved) >= 0 ? saved : 'work';
      aiSettled = index(at) > index('ai') && index('ai') >= 0;
    }

    var name = function () { return ownName !== null ? 'own' : view().s.callSign; };

    // The AI to show as chosen before the person has said: one that can answer on this computer now, else none.
    function offered(v) {
      return !aiSettled && v.ai.kind === 'none' ? (v.voice.usable || [])[0] || null : null;
    }

    // An address or a key that was typed is kept on the way on, with or without its Save button.
    async function saveTyped() {
      if (typedUrl) { await post('voice', { url: typedUrl }); typedUrl = ''; }
      if (typedKey) {
        await post('voice', { ai: pendingAi || aiId(view().ai), aiKey: typedKey });
        typedKey = ''; pendingAi = '';
      }
    }

    // What the step shows as chosen becomes the person's choice, also when they only pressed Next.
    async function commit() {
      var v = view();
      if (at === 'work') {
        if (worker === 'agent') {
          if (!pickedAgent) throw new Error('No NLC agent is connected. Choose OpenSky by itself, or connect this computer first.');
          await post('voice', { ai: pickedAgent });
        } else if (v.ai.kind === 'agent') await post('voice', { ai: 'none' });
      }
      if (at === 'name') {
        var chosen = name() === 'own' ? ownName.trim() : name();
        if (!chosen) throw new Error('Type a name to call it by.');
        if (chosen !== v.s.callSign) await post('voice', { callSign: chosen });
        if (SUGGESTED.indexOf(chosen) >= 0) ownName = null;
      }
      if (at === 'ai') {
        var one = offered(view());
        if (one) { await post('voice', { ai: one.id }); await post('voice', { model: one.model }); }
        aiSettled = true;
        if (pendingAi && !typedKey) throw new Error('Paste your OpenRouter API key, or choose another AI.');
        await refresh();
        // An open sign-in does not hold the person up: the last screen names it, with the same button.
        var block = aiBlock(view());
        if (block) throw new Error(block);
      }
    }

    function cancelWake() {
      if (wakeState !== 'recording') return;
      wakeRunId += 1;
      wakeState = 'idle';
      wakeActive = 0;
      wakeMessage = '';
      paintWave(root_.querySelector('.os-wave'), null);
      ctx.act('POST', '/v1/window/skydive/wake/cancel', {}).catch(function () {});
    }

    function startWake() {
      if (wakeState === 'recording') return;
      var v = view();
      var wp = v.voice.wakeProfile || {};
      if (wakeState === 'done' || (wp.enrolled === true && wakeState !== 'error')) {
        wakeSamples = 0;
      }
      wakeRunId += 1;
      var runId = wakeRunId;
      wakeState = 'recording';
      wakeRetry = 0;
      error = '';
      var step = wakeSamples + 1;
      (async function () {
        while (!closed && wakeState === 'recording' && wakeRunId === runId && step <= 3) {
          wakeActive = step;
          wakeMessage = 'Listening \u2014 say \u201c' + view().s.callSign + '\u201d now\u2026';
          paint();
          var out;
          try {
            out = await ctx.act('POST', '/v1/window/skydive/wake/record', {
              callSign: view().s.callSign,
              timeoutMs: 10000,
              microphone: view().s.microphone,
              reset: step === 1,
            });
          } catch (e) {
            out = { ok: false, message: (e && e.message) || 'Could not reach OpenSky. Try again.' };
          }
          if (closed || wakeRunId !== runId || wakeState !== 'recording') return;
          if (!out || out.ok === false) {
            wakeState = 'error';
            wakeRetry = step;
            wakeActive = 0;
            wakeMessage = (out && out.message) || 'Could not hear you clearly. Click Try again.';
            paintWave(root_.querySelector('.os-wave'), null);
            paint();
            return;
          }
          var count = Number(out.sampleCount) || step;
          wakeSamples = count;
          if (out.completed || count >= 3) {
            wakeState = 'done';
            wakeActive = 0;
            wakeRetry = 0;
            wakeMessage = 'All 3 samples trained!';
            paintWave(root_.querySelector('.os-wave'), null);
            try { await refresh(); } catch (e) { /* ignore */ }
            paint();
            return;
          }
          wakeMessage = 'Sample ' + count + ' of 3 saved! Say it again\u2026';
          step = count + 1;
        }
      })();
    }

    function go(id) {
      cancelWake();
      return run(async function () {
        if (at === 'ai') await saveTyped();
        if (index(id) > index(at)) await commit();
        at = id;
        await post('wizard', { step: id });
      });
    }

    // The sample plays while the person carries on: the answer only comes when the sentence has been said.
    function hear() {
      error = '';
      post('sample').catch(function (e) { error = e.message || 'It could not speak just now.'; paint(); });
    }

    async function start() {
      await run(async function () {
        var out = await post('setup', { from: 'wizard' });
        if (out && out.fetching) return;
        await post('wizard', { done: true, step: '' });
        close();
      });
    }
    async function later() {
      cancelWake();
      await run(async function () { await post('wizard', { done: true }); close(); });
    }
    var onEvent = function () {
      if (closed || !el.isConnected) { cleanup(); return; }
      if (!sky) { refresh().then(function () { if (sky) { begin(); paint(); } }, function () {}); return; }
      watch();
    };
    var onAudio = function (event) {
      if (closed || !el.isConnected) { cleanup(); return; }
      if (at !== 'train') return;
      paintWave(root_.querySelector('.os-wave'), event && event.detail);
    };
    function cleanup() {
      if (typeof window !== 'undefined' && window.removeEventListener) {
        window.removeEventListener('nlc-node-event', onEvent);
        window.removeEventListener('nlc-node-audio', onAudio);
      }
    }
    function close() { cancelWake(); closed = true; cleanup(); if (orb) orb.destroy(); orb = null; ctx.close(); }

    /* ---------- the screens ---------- */
    function seg(id, options, chosen, label) {
      return '<div class="os-seg" role="group" aria-label="' + esc(label) + '">' + options.map(function (o) {
        var on = o[0] === chosen;
        return '<button type="button" data-w="' + id + '" data-v="' + esc(o[0]) + '" class="' + (on ? 'on' : '') + '" aria-pressed="' + on + '"' + (o[2] ? ' disabled' : '') + '>' + esc(o[1]) + '</button>';
      }).join('') + '</div>';
    }
    function select(id, options, chosen) {
      return '<select id="w-' + id + '" data-w="' + id + '">' + options.map(function (o) {
        return '<option value="' + esc(o[0]) + '"' + (o[0] === chosen ? ' selected' : '') + (o[2] ? ' disabled' : '') + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select>';
    }
    var row = function (label, body, id) { return '<div class="os-row"><label' + (id ? ' for="w-' + id + '"' : '') + '>' + label + '</label>' + body + '</div>'; };
    var note = function (text) { return '<p class="os-note">' + esc(text) + '</p>'; };
    var asked = function (id, words) { return '<h4><label for="w-' + id + '">' + words + '</label></h4>'; };
    var field = function (id, type, label, hint, value) { return row(label, '<input id="w-' + id + '" type="' + type + '" maxlength="' + (type === 'password' ? 400 : 500) + '" autocomplete="off" spellcheck="false" placeholder="' + esc(hint) + '" value="' + esc(value) + '"><button type="button" class="btn" data-w="save-' + id + '">Save</button>', id); };
    var hero = function (side) { return '<div class="w-sky w-hero" data-theme="system"><div class="w-ball" data-side="' + side + '"></div></div>'; };

    function workScreen(v) {
      var has = v.agents.length > 0;
      return '<div class="w-split"><div><h4>Who should do the work?</h4>' + seg('worker', [['agent', 'My NLC agent', !has], ['self', 'OpenSky by itself']], worker, 'Who does the work')
        + (worker === 'agent' && v.agents.length > 1 ? row('Agent', select('agent', v.agents.map(function (a) { return [a.id, a.label.replace(/^My NLC agent, /, '')]; }), pickedAgent), 'agent') : '')
        + note(worker === 'agent' ? 'Your NLC agent' + (v.agents.length === 1 ? v.agents[0].label.replace(/^My NLC agent/, '') + ',' : '') + ' uses your screen for you. What you say and pictures of your screen go to it. No other sign-in.' : 'You speak, and OpenSky does it on this computer, with an AI you choose next.')
        + (has ? '' : note(v.offline ? 'This computer isn\u2019t connected to NLC, so there is no NLC agent to choose. You can connect it later.' : 'No NLC agent is connected to this computer yet. You can change this later.'))
        + '</div>' + hero('work') + '</div>';
    }
    // The call sign is the person's own to set, so its choices lie open.
    function nameScreen() {
      var chosen = name();
      var listed = SUGGESTED.indexOf(chosen) >= 0;
      return '<h4>What will you call it?</h4>' + seg('name', SUGGESTED.map(function (n) { return [n, n]; }).concat([['own', 'Your own']]), listed ? chosen : 'own', 'Call sign')
        + (listed ? '' : row('Your own name', '<input id="w-own" type="text" maxlength="40" autocomplete="off" spellcheck="false" placeholder="Two or three words" value="' + esc(ownName !== null ? ownName : chosen) + '">', 'own'))
        + note('It stays out of sight until you say this. You try it aloud at the start of the walkthrough.');
    }
    // A plan that signs in through the browser: one button opens the page, and only that button does.
    function signInPart(v) {
      if (v.ai.kind !== 'subscription' || v.ai.provider !== 'chatgpt') return '';
      var signin = v.voice.signin;
      if (!signin || signin.step === 'done') return v.voice.signedIn === true ? note('Signed in to ChatGPT.') : '';
      var sign = ['', 'Sign in with ChatGPT', 'again'];
      var line = { offer: sign, failed: ['Not signed in.', sign[1], sign[2]], ask: ['OpenAI\u2019s program is needed first, 170 MB.', 'Download and sign in', 'fetch'],
        fetch: ['Downloading, ' + Math.round((signin.progress || 0) * 100) + '%', 'Stop', 'stop'], browser: ['Waiting for your browser.', 'Stop', 'stop'] }[signin.step] || sign;
      return (line[0] ? note(line[0]) : '') + '<button type="button" class="btn" data-w="signin" data-v="' + line[2] + '">' + line[1] + '</button>';
    }

    function aiScreen(v) {
      var voice = v.voice;
      var ai = v.ai;
      var current = ai.kind === 'agent' || ai.kind === 'none' ? (aiSettled ? 'none' : '') : aiId(ai);
      var options = v.ais.map(function (a) { return [a.id, a.label]; });
      if (current === '') options.unshift(['', 'Choose one\u2026']);
      else if (!options.some(function (o) { return o[0] === current; })) options.unshift([current, 'The one you chose']);
      var html = asked('ai', 'Which AI should it use?') + '<div class="os-row">' + select('ai', options, current) + '</div>';
      if (ai.kind === 'none') html += note('Without one, OpenSky still opens apps, scrolls, types and controls sound and music. An AI adds answers, writing and longer jobs.');
      if (ai.kind === 'subscription') html += note('Uses your NLC subscription directly. No extra API key or model selection needed.');
      if (ai.kind === 'key') html += note('Paste your OpenRouter API key. NLC chooses the fast model automatically.');
      if (ai.kind === 'key' && voice.needsKey) html += field('key', 'password', 'OpenRouter API key', 'sk-or-...', typedKey);
      var block = aiBlock(v);
      if (block && !error) html += note(block);
      return html;
    }
    function micOptions(voice, saved) {
      var options = [['default', 'System default']];
      var seen = { default: true };
      (voice.microphones || []).forEach(function (m) {
        if (!m || typeof m.id !== 'string' || typeof m.name !== 'string') return;
        var id = m.id.trim();
        var name = m.name.trim();
        if (!id || !name || seen[id]) return;
        seen[id] = true;
        options.push([id, name]);
      });
      var current = typeof saved === 'string' && saved.trim() ? saved.trim() : 'default';
      if (current !== 'default' && !seen[current]) options.push([current, current]);
      return { current: current, options: options };
    }
    function lookScreen(v) {
      var s = v.s;
      var voices = (v.voice.voices || []).map(function (one) { return [one.id, one.name]; });
      var standard = ((v.voice.voices || []).filter(function (one) { return one.default; })[0] || (v.voice.voices || [])[0] || {}).id || s.voice;
      var speaking = voices.some(function (one) { return one[0] === s.voice; }) ? s.voice : standard;
      var mic = micOptions(v.voice, s.microphone);
      var size = Object.keys(SIZES).filter(function (k) { return SIZES[k] === (s.look || {}).size; })[0] || 'medium';
      return '<h4>Voice &amp; Placement</h4><div class="w-split"><div>'
        + row('Voice', select('voice', voices.length ? voices : [[s.voice, 'Standard']], speaking, 'voice') + '<button type="button" class="btn" data-w="sample">Hear it</button>', 'voice')
        + '<div class="os-row w-mic-row"><label for="w-microphone">Microphone</label>' + select('microphone', mic.options, mic.current) + '<button type="button" class="btn w-mic-btn" data-w="sound">Open sound settings</button></div>'
        + row('Size', select('size', [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']], size), 'size')
        + row('Place', select('place', PLACES, (s.look || {}).place), 'place')
        + row('Colors', select('theme', [['system', 'Same as computer'], ['light', 'Light'], ['dark', 'Dark']], (s.look || {}).theme), 'theme')
        + '</div><figure class="w-shown"><div class="w-sky w-screen" data-theme="' + esc((s.look || {}).theme || 'system') + '" data-place="' + esc((s.look || {}).place || 'br') + '"><div class="w-ball" data-side="screen-' + size + '"></div></div><figcaption class="os-note">Where it appears on your screen</figcaption></figure></div>';
    }
    function isWakeEnrolled(v) {
      var wp = v.voice.wakeProfile || {};
      return wakeState === 'done' || (wp.enrolled === true && wakeState !== 'recording');
    }
    function trainScreen(v) {
      var wp = v.voice.wakeProfile || {};
      var enrolled = isWakeEnrolled(v);
      var doneCount = wakeState === 'recording' || wakeState === 'error' ? wakeSamples : (enrolled ? (wp.sampleCount || 3) : wakeSamples);
      var pills = [1, 2, 3].map(function (n) {
        var cls = 'os-pill' + (n <= doneCount ? ' done' : n === wakeActive ? ' active' : n === wakeRetry ? ' retry' : '');
        var label = n <= doneCount ? '\u2713' : n === wakeRetry ? '!' : String(n);
        return '<span class="' + cls + '" data-pill="' + n + '">' + label + '</span>';
      }).join('');
      var statusText = wakeMessage
        || (enrolled ? 'All 3 samples trained! OpenSky recognizes your voice locally.' : 'Click Start recording to capture 3 quick samples.');
      var primaryBtn = wakeState === 'recording'
        ? '<button type="button" class="btn" data-w="wake-stop">Stop</button>'
        : wakeState === 'error'
          ? '<button type="button" class="btn" data-w="wake-start">Try again</button>'
          : enrolled
            ? '<button type="button" class="btn" data-w="wake-start">Re-record</button>'
            : '<button type="button" class="btn" data-w="wake-start">Start recording</button>';
      var bars = '';
      for (var i = 0; i < 12; i++) bars += '<span class="os-wave-bar"></span>';
      return '<h4>Train wake word</h4>'
        + '<p class="os-note w-train-prompt">Say \u201c' + esc(v.s.callSign) + '\u201d 3 times so OpenSky recognizes your voice locally.</p>'
        + '<div class="os-wave w-wave" data-wave="wizard" aria-hidden="true">' + bars + '</div>'
        + '<div class="w-train-meta"><div class="os-wake-pills">' + pills + '</div>'
        + '<span class="w-train-status' + (wakeState === 'error' ? ' is-error' : enrolled ? ' is-done' : '') + '" role="status">' + esc(statusText) + '</span></div>'
        + '<div class="w-train-actions">' + primaryBtn + '</div>';
    }
    function askScreen(v) {
      return '<h4>Should it ask before it sends, pays or deletes?</h4>' + seg('auto', [['false', 'Prompt'], ['true', 'Auto-Allow']], String(v.autoAllow), 'Agent actions')
        + note(v.autoAllow ? 'Your assistant acts without asking you.' : 'You are asked before it sends, pays or deletes.');
    }
    function readyScreen(v) {
      var s = v.s;
      var agent = v.agents.filter(function (a) { return a.id === aiId(v.ai); })[0];
      var voiceName = ((v.voice.voices || []).filter(function (one) { return one.id === s.voice; })[0] || (v.voice.voices || []).filter(function (one) { return one.default; })[0] || {}).name || 'Standard';
      var size = Object.keys(SIZES).filter(function (k) { return SIZES[k] === (s.look || {}).size; })[0] || 'medium';
      var place = PLACES.filter(function (p) { return p[0] === (s.look || {}).place; })[0] || PLACES[0];
      var picked = v.ais.filter(function (a) { return a.id === aiId(v.ai); })[0];
      var needs = v.ai.kind === 'none' || worker === 'agent' ? '' : aiNeeds(v);
      var wp = v.voice.wakeProfile || {};
      var wakeSummary = wp.enrolled === true ? 'Trained (' + (wp.sampleCount || 3) + ' samples)' : 'Not trained (cloud detection)';
      var lines = [['work', 'Who does the work', worker === 'agent' && agent ? agent.label : 'OpenSky by itself'],
        ['name', 'Call sign', s.callSign],
        ['ai', 'Which AI', v.ai.kind === 'none' ? (v.ais.filter(function (a) { return a.id === 'none'; })[0] || {}).label || 'None' : ((picked || {}).label || 'The one you chose') + (needs ? ', ' + needs : '')],
        ['look', 'Voice & Placement', voiceName + ', ' + size + ', ' + place[1].toLowerCase()],
        ['train', 'Wake word', wakeSummary],
        ['ask', 'Agent actions', v.autoAllow ? 'Auto-Allow' : 'Prompt']]
        .filter(function (line) { return index(line[0]) >= 0; });
      return '<div class="w-split"><div><h4>Ready</h4><dl class="w-summary">' + lines.map(function (line) {
        return '<div><dt>' + line[1] + '</dt><dd>' + esc(line[2]) + '</dd><button type="button" class="btn" data-w="go" data-v="' + line[0] + '" aria-label="Change ' + line[1] + '">Change</button></div>';
      }).join('') + '</dl>' + (worker === 'agent' || !needs ? '' : signInPart(v)) + note(v.speech && !v.speech.have ? 'The walkthrough can start once the voice has arrived.' : 'The walkthrough turns on your microphone and talks you through it.')
        + '</div>' + hero('ready') + '</div>';
    }

    // The modal is the settings' own; while the wizard is in it, its heading says what this is.
    function heading() {
      var title = el.parentNode && el.parentNode.querySelector && el.parentNode.querySelector('h3');
      if (title) title.textContent = 'Set up OpenSky';
    }

    function paint() {
      if (closed) return;
      heading();
      if (!sky) { root_.innerHTML = '<p class="os-note">One moment\u2026</p>'; return; }
      var v = view();
      syncWakeCallSign(v);
      var here = index(at);
      var body = { work: workScreen, name: nameScreen, ai: aiScreen, look: lookScreen, train: trainScreen, ask: askScreen, ready: readyScreen }[at](v);
      var waiting = v.speech && !v.speech.have;
      var progress = voiceLine(v.speech);
      var rail = '<div class="se-left-col">' + list().map(function (step, i) {
        return '<button type="button" class="se-tab' + (i === here ? ' active' : '') + '" data-w="go" data-v="' + step[0] + '"' + (i > here ? ' disabled' : '') + (i === here ? ' aria-current="step"' : '') + '>' + step[1] + '</button>';
      }).join('') + '</div>';
      var nextLabel = at === 'ai' && v.ai.kind === 'none' && !pendingAi && !offered(v)
        ? 'Continue without AI'
        : at === 'train' && !isWakeEnrolled(v)
          ? 'Skip for now'
          : 'Next';
      var foot = '<div class="w-foot"><button type="button" class="btn ghost" data-w="later">Set up later</button>'
        + '<span class="w-progress" role="status">' + esc(progress) + (v.speech && v.speech.step === 'failed' ? ' <button type="button" class="btn" data-w="fetch">Try again</button>' : '') + '</span>'
        + (here > 0 ? '<button type="button" class="btn" data-w="back">Back</button>' : '')
        + (at === 'ready' ? '<button type="button" class="btn w-next" data-w="start"' + (waiting || working ? ' disabled' : '') + '>Start the walkthrough</button>'
          : '<button type="button" class="btn w-next" data-w="next"' + (working ? ' disabled' : '') + '>' + nextLabel + '</button>') + '</div>';
      var html = '<div class="se-columns">' + rail + '<div class="se-right-col"><div class="se-panel active">' + body + (error ? '<p class="w-error" role="alert">' + esc(error) + '</p>' : '') + '</div>' + foot + '</div></div>';
      if (html === shown) { sphere(v); return; }
      var held = root_.contains(document.activeElement) ? document.activeElement : null;
      var heldId = held && held.id;
      var heldPick = held && held.getAttribute('data-w') ? '[data-w="' + held.getAttribute('data-w') + '"]' + (held.getAttribute('data-v') != null ? '[data-v="' + held.getAttribute('data-v').replace(/"/g, '') + '"]' : '') : '';
      shown = html;
      root_.innerHTML = html;
      var again = heldId ? document.getElementById(heldId) : heldPick ? root_.querySelector(heldPick) : null;
      if (again && !again.disabled) again.focus();
      sphere(v);
    }

    // The approved sphere: large on the first and last screens, and on a small screen where it will appear.
    // It only draws; it hears nothing here.
    function sphere(v) {
      var ball = root_.querySelector('.w-ball');
      var Form = typeof OpenSkyForm !== 'undefined' ? OpenSkyForm : null; // form.js declares it, not on window
      if (!ball || !Form) return;
      var which = ball.getAttribute('data-side').split('-');
      var side = which[0] === 'screen' ? SPHERE.screen[which[1]] : SPHERE[which[0]];
      try {
        if (!orbHost) { orbHost = document.createElement('div'); orbHost.className = 'w-orb'; }
        if (orbHost.parentNode !== ball) ball.appendChild(orbHost);
        var dark = getComputedStyle(orbHost).getPropertyValue('--dark').trim() === '1';
        var look = { radius: Math.round(side * .3), place: { right: side / 2, bottom: side / 2 }, behind: dark ? 'dark' : 'bright' };
        if (!orb) orb = Form.create(orbHost, Object.assign({ touch: false }, look));
        orb.look(look);
        if (orb.state === 'gone') orb.go('listen');
      } catch (e) { orb = null; ball.hidden = true; /* no 3D drawing on this computer: the choices still work */ }
    }

    /* ---------- what the person does ---------- */
    root_.addEventListener('click', function (event) {
      var target = event.target.closest('button[data-w]');
      if (!target || target.disabled) return;
      var what = target.getAttribute('data-w');
      var value = target.getAttribute('data-v');
      var here = index(at);
      if (what === 'next') go(list()[here + 1][0]);
      else if (what === 'back') go(list()[here - 1][0]);
      else if (what === 'go') go(value);
      else if (what === 'later') later();
      else if (what === 'start') start();
      else if (what === 'worker') { worker = value; error = ''; paint(); }
      else if (what === 'name') {
        error = '';
        if (value === 'own') { ownName = ownName || (SUGGESTED.indexOf(view().s.callSign) < 0 ? view().s.callSign : ''); paint(); var box = document.getElementById('w-own'); if (box) box.focus(); return; }
        ownName = null;
        run(function () { return post('voice', { callSign: value }); });
      }
      else if (what === 'auto') run(function () { return post('settings', { autoAllow: value === 'true' }); });
      else if (what === 'sample') hear();
      else if (what === 'wake-start') startWake();
      else if (what === 'wake-stop') { cancelWake(); paint(); }
      else if (what === 'sound') { error = ''; post('microphone', { page: 'sound' }).catch(function (e) { error = e.message || 'Open your computer\u2019s microphone settings.'; paint(); }); }
      else if (what === 'fetch') run(function () { return post('setup', { retry: true }); });
      else if (what === 'signin') run(function () { return post('voice', { ai: 'subscription:chatgpt', signIn: value }); });
      else if (what === 'save-url' || what === 'save-key') run(saveTyped);
    });
    root_.addEventListener('change', function (event) {
      var what = event.target.getAttribute('data-w');
      var value = event.target.value;
      if (what === 'agent') { pickedAgent = value; return; }
      if (what === 'ai') {
        if (!value) return;
        aiSettled = true; typedKey = ''; typedUrl = ''; error = '';
        pendingAi = '';
      }
      if (['ai', 'voice', 'microphone', 'size', 'place', 'theme', 'model'].indexOf(what) >= 0) run(function () { var body = {}; body[what] = value; return post('voice', body); });
    });
    root_.addEventListener('input', function (event) {
      var id = event.target.id;
      if (id === 'w-own') ownName = event.target.value;
      else if (id === 'w-key') typedKey = event.target.value;
      else if (id === 'w-url') typedUrl = event.target.value;
      else return;
      error = '';
    });
    root_.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' || event.target.tagName !== 'INPUT') return;
      event.preventDefault();
      var button = event.target.parentNode.querySelector('button[data-w]') || root_.querySelector('[data-w="next"]');
      if (button) button.click();
    });

    // Reacts to server-pushed events while on screen: sign-in and model state move by themselves without polling.
    async function watch() {
      if (closed || !el.isConnected) { cleanup(); return; }
      var typing = root_.contains(document.activeElement) && /^(INPUT|SELECT)$/.test(document.activeElement.tagName);
      if (working || wakeState === 'recording') return;
      try { await refresh(); } catch (e) { return; }
      // A sign-in that moved is shown even while a list still has the focus.
      var now = JSON.stringify([sky.voice.signin, sky.voice.signedIn]);
      if (!typing || (now !== signedAs && document.activeElement.tagName === 'SELECT')) { signedAs = now; paint(); return; }
      // Repainting would close an open list or lose what is being typed, so only the download's line moves.
      var line = root_.querySelector('.w-progress');
      if (line) line.textContent = voiceLine(view().speech);
    }

    var ready = (async function () {
      try { await refresh(); } catch (e) { /* watch() tries again */ }
      if (sky) begin();
      paint();
      if (sky && view().speech && !view().speech.have && !fetched) { fetched = true; try { await post('setup', { retry: true }); } catch (e) { /* its own line says why */ } await watch(); }
    })();
    paint();
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('nlc-node-event', onEvent);
      window.addEventListener('nlc-node-audio', onAudio);
    }
    return { ready: ready, watch: watch, heading: heading, destroy: function () { cancelWake(); closed = true; cleanup(); if (orb) orb.destroy(); orb = null; } };
  }

  var current = null;
  root.OpenSkyWizard = {
    mount: function (el, ctx) {
      if (current) current.destroy();
      current = create(el, ctx);
      return current;
    },
    update: function () { if (current) { current.heading(); current.watch(); } },
  };
  if (typeof module !== 'undefined') module.exports = { create: create, read: read, steps: steps, aiBlock: aiBlock, aiNeeds: aiNeeds, voiceLine: voiceLine };
})(typeof window !== 'undefined' ? window : globalThis);
