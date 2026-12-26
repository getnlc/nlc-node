(function () {
  'use strict';
  var keyTag = document.querySelector('meta[name="nlc-key"]');
  // The launcher's second window shows this page as OpenSky's settings modal and nothing else.
  var modalPage = location.hash === '#opensky';
  if (modalPage) document.body.classList.add('modal-page');
  var key = (location.hash.match(/k=([^&]+)/) || [])[1] || (keyTag && keyTag.getAttribute('content')) || sessionStorage.getItem('nlc-node-k') || '';
  if (key) { sessionStorage.setItem('nlc-node-k', key); }
  if (location.hash) history.replaceState(null, '', location.pathname);
  var webview = window.chrome && window.chrome.webview;
  var macWindow = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.node;
  var app = document.getElementById('app');
  var toastBox = document.getElementById('toast');
  var toastText = document.getElementById('toast-text');
  var toastUndo = document.getElementById('toast-undo');
  var busy = false;
  var choosing = false;     // a list is open: repainting now would close it
  var settingsAsked = 0;
  var settingsLeft = 0;
  var openedByOpensky = false;
  var choseNone = false;
  var keyWaits = null; // the window closed over the open field for a key: until when that field stays
  var usedAt = Date.now(); // the last sign that somebody is at this window
  var soonAt = 0;
  var focusedAt = 0; // since when the person has this window in front
  var lastHtml = '';
  var showActivity = false;
  var showSkydive = modalPage;
  var osTab = '';        // the section the person picked
  var osRow = '';        // the row OpenSky last pointed at: it brings its section forward once
  var modalWaits = null; // asked the launcher for the modal's own window; an older one does not answer
  var wizardNode = null; // the setup wizard's own area, kept across repaints so that its step stays
  var undo = null;
  var toastTimer = null;

  function toLauncher(text) { if (webview) webview.postMessage(text); else if (macWindow) macWindow.postMessage(text); }
  function fromLauncher(text) {
    if (text === 'opensky') { clearTimeout(modalWaits); modalWaits = null; return; }
    if (text === 'close') { closeSettings(); return; }
  }
  if (webview) webview.addEventListener('message', function (event) { fromLauncher(event.data); });
  if (macWindow) window.nlcNode = fromLauncher;

  function call(method, path, body) {
    return fetch(path, {
      method: method,
      headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
  }

  // The status dot sits on the middle of the capital letters of the computer name, whatever font this computer uses:
  // the text's own baseline and cap height are measured and the dot is nudged to that line.
  function centreDot() {
    var host = app.querySelector('[data-role="host"]');
    var dot = app.querySelector('[data-role="dot"]');
    if (!host || !host.firstChild || !dot) return;
    try {
      var range = document.createRange();
      range.selectNodeContents(host);
      var box = range.getBoundingClientRect();
      var style = getComputedStyle(host);
      var ctx = document.createElement('canvas').getContext('2d');
      ctx.font = style.fontStyle + ' ' + style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
      var m = ctx.measureText('H');
      var ascent = m.fontBoundingBoxAscent;
      var cap = m.actualBoundingBoxAscent;
      if (!(ascent > 0) || !(cap > 0)) return;
      var capCentre = box.top + ascent - cap / 2;
      dot.style.setProperty('--dot-shift', '0px');
      var d = dot.getBoundingClientRect();
      var shift = capCentre - (d.top + d.height / 2);
      dot.style.setProperty('--dot-shift', (Math.round(shift * 2) / 2) + 'px');
    } catch (e) { /* the stylesheet's own 1px stays */ }
  }

  // OpenSky opened its settings, or has left. What it opened goes with it; a window the person had open stays.
  function follow(settings) {
    if (!settings) return false;
    var left = Number(settings.getAttribute('data-left'));
    if (left && left !== settingsLeft) {
      settingsLeft = left;
      // Somebody is typing a name or a key: from now on the window is theirs, and stays.
      var at = document.activeElement;
      var typed = at && (at.id === 'os-key' || at.id === 'os-own');
      if (openedByOpensky && !typed) { closeSettings(); toLauncher('dismiss'); }
      openedByOpensky = false;
    }
    var asked = Number(settings.getAttribute('data-asked'));
    if (!asked || asked === settingsAsked) return false;
    settingsAsked = asked;
    openedByOpensky = !(focusedAt && focusedAt < asked);
    return true;
  }
  // The Windows launcher gives the modal a window of its own. Anywhere else, and with an older launcher, it opens over this page.
  function openSettings() {
    function here() { modalWaits = null; showSkydive = true; showActivity = false; app.classList.add('show-skydive'); app.classList.remove('show-activity'); }
    if (!(webview || macWindow) || modalPage) { here(); return; }
    if (modalWaits) return;
    modalWaits = setTimeout(here, 700);
    toLauncher('opensky');
  }
  function showTab(settings) {
    if (!settings) return;
    var row = settings.getAttribute('data-row');
    if (row !== osRow) { osRow = row; if (row) osTab = settings.getAttribute('data-open'); }
    var tab = osTab || settings.getAttribute('data-open');
    settings.querySelectorAll('.se-tab').forEach(function (b) { var on = b.getAttribute('data-tab') === tab; b.classList.toggle('active', on); b.setAttribute('aria-selected', String(on)); });
    settings.querySelectorAll('.se-panel').forEach(function (p) { p.classList.toggle('active', p.getAttribute('data-panel') === tab); });
  }
  // The wizard's screens are wizard.js's; where and when they show is here.
  function placeWizard(settings) {
    var slot = settings && settings.querySelector('.os-wizard');
    var wizard = window.OpenSkyWizard;
    if (!slot || !wizard) { wizardNode = null; return; }
    var ctx = {
      act: function (method, path, body) { return call(method, path, body).then(function (r) { return r.json(); }).then(function (out) { if (method !== 'GET') refresh(); return out; }); },
      close: closeSettings
    };
    if (!wizardNode) { wizardNode = slot; wizard.mount(wizardNode, ctx); return; }
    slot.replaceWith(wizardNode);
    if (wizard.update) wizard.update(wizardNode, ctx);
  }
  function closeSettings() {
    choseNone = false;
    noteNone();
    showSkydive = false;
    app.classList.remove('show-skydive');
    var told = settingsAsked ? call('POST', '/v1/window/skydive/closed', {}).catch(function () {}) : Promise.resolve();
    if (modalPage) told.then(function () { toLauncher('dismiss'); });
  }
  // The line under None belongs to the choice made here. Shown for any other reason it would only push the rows below it.
  function noteNone() {
    var line = document.getElementById('os-none');
    if (line) line.hidden = !(choseNone && document.getElementById('os-ai').value === 'none');
  }
  // While a list has the focus the page is not redrawn under it, but its first row still tells the truth.
  function paintRow(html) {
    var made = document.createElement('template');
    made.innerHTML = html;
    var row = app.querySelector('.clip-bar[data-skydive]');
    var now = made.content.querySelector('.clip-bar[data-skydive]');
    if (row && now && row.outerHTML !== now.outerHTML && !row.contains(document.activeElement)) row.replaceWith(now);
    follow(made.content.querySelector('.view.skydive'));
  }

  function paint(html) {
    if (html === lastHtml) return;
    lastHtml = html;
    var held = document.activeElement && app.contains(document.activeElement) ? document.activeElement.id : '';
    app.innerHTML = html;
    // The walkthrough says "my settings are here": the page opens by itself, once.
    var settings = app.querySelector('.view.skydive');
    placeWizard(settings);
    var asked = follow(settings);
    if (!settings) { showSkydive = false; if (modalPage) toLauncher('dismiss'); }
    var main = app.querySelector('.view.main');
    app.classList.toggle('is-paused', !!main && main.getAttribute('data-paused') === 'true');
    app.classList.toggle('show-activity', showActivity);
    app.classList.toggle('show-skydive', showSkydive);
    showTab(settings);
    if (asked && !modalPage) {
      openSettings();
      if (webview || macWindow) openedByOpensky = false; // the modal's own window leaves with OpenSky, not this one
    }
    if (held && document.getElementById(held)) document.getElementById(held).focus();
    noteNone();
    centreDot();
  }
  // While "Set up voice" is in sight, OpenSky gets its hearing ready, so that it can ask without a pause. A closed window keeps its page:
  // without a sign of somebody for two minutes nothing is said any more.
  function tellSoon() {
    var now = Date.now();
    if (now - soonAt < 2500 || now - usedAt > 120000 || document.visibilityState === 'hidden') return;
    if (showActivity || !app.querySelector('.view.skydive[data-wizard]')) return;
    soonAt = now;
    call('POST', '/v1/window/skydive/soon', {}).catch(function () {});
  }
  function used() { usedAt = Date.now(); tellSoon(); }
  function refresh() {
    if (busy) return Promise.resolve();
    var typing = choosing || (document.activeElement && document.activeElement.tagName === 'INPUT');
    return call('GET', '/v1/window/view').then(function (r) { connectEvents(); return r.text(); }).then(typing ? paintRow : paint).then(tellSoon).catch(function () {});
  }
  function act(method, path, body) {
    busy = true;
    return call(method, path, body).then(function (r) { return r.json(); }).then(function (out) {
      busy = false;
      return refresh().then(function () { return out; });
    }).catch(function () { busy = false; return null; });
  }

  function toast(text, undoFn) {
    toastText.textContent = text;
    toastUndo.hidden = !undoFn;
    undo = undoFn || null;
    toastBox.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastBox.classList.remove('on'); undo = null; }, 5000);
  }
  function inline(out) {
    var slot = document.getElementById('message');
    if (!slot || !out || !out.message) return false;
    slot.textContent = out.message;
    slot.className = out.ok ? 'note' : 'error';
    return true;
  }
  function say(out) { if (out && out.message && !inline(out)) toast(out.message); }

  app.addEventListener('submit', function (event) {
    event.preventDefault();
    var input = document.getElementById('pair-code');
    act('POST', '/v1/window/pair', { code: input ? input.value : '' }).then(function (out) { say(out); });
  });
  app.addEventListener('click', function (event) {
    var target = event.target.closest('[data-action]');
    if (!target) return;
    var action = target.getAttribute('data-action');
    if (action === 'ask') act('POST', '/v1/window/request', {}).then(say);
    if (action === 'retry') act('POST', '/v1/window/retry', {});
    if (action === 'add') {
      act('POST', '/v1/window/folders/add', {}).then(function (out) {
        if (!out) return;
        if (out.ok && out.label) toast('Now sharing ' + out.label);
        else if (!out.ok) say(out);
      });
    }
    if (action === 'remove') {
      var label = target.getAttribute('data-label');
      var path = target.getAttribute('data-path');
      act('POST', '/v1/window/folders/remove', { label: label }).then(function (out) {
        if (!out) return;
        if (!out.ok) { say(out); return; }
        toast('Stopped sharing ' + label, function () {
          toastBox.classList.remove('on');
          act('POST', '/v1/window/folders/add', { path: path });
        });
      });
    }
    if (action === 'pause') {
      var on = target.getAttribute('aria-pressed') !== 'true';
      act('POST', '/v1/window/pause', { paused: on }).then(function () { toast(on ? 'File access paused' : 'File access resumed'); });
    }
    if (action === 'toggle-clipboard') {
      var enabled = target.getAttribute('aria-checked') !== 'true';
      act('POST', '/v1/window/clipboard', { enabled: enabled }).then(function (out) {
        if (out && out.message) toast(out.message);
      });
    }
    if (action === 'toggle-skydive') {
      var skyOn = target.getAttribute('aria-checked') !== 'true';
      act('POST', '/v1/window/skydive/toggle', { enabled: skyOn }).then(function (out) {
        if (out && out.message) toast(out.message);
        // Switched on by somebody who has never set it up: the wizard opens by itself.
        if (skyOn && out && out.ok && app.querySelector('.view.skydive[data-wizard]')) openSettings();
      });
    }
    if (action === 'opensky-mode') act('POST', '/v1/window/skydive/settings', { autoAllow: target.getAttribute('data-auto') === 'true' }).then(function (out) { if (out && !out.ok) say(out); });
    if (action === 'opensky-wizard') act('POST', '/v1/window/skydive/wizard', { done: false, step: '' }).then(function (out) { if (out && out.ok === false) say(out); });
    if (action === 'opensky-update') act('POST', '/v1/window/skydive/update', {}).then(say);
    if (action === 'opensky-setup' || action === 'opensky-replay') {
      act('POST', '/v1/window/skydive/setup', {}).then(function (out) {
        if (!out) return;
        if (!out.ok) { say(out); return; }
        if (out.fetching) return; // the voice files come first; the row shows how far they are
        // From here OpenSky speaks, so the window steps out of the way.
        toLauncher('dismiss');
      });
    }
    if (action === 'opensky-speech-retry') act('POST', '/v1/window/skydive/setup', { retry: true }).then(function (out) { if (out && !out.ok) say(out); });
    if (action === 'opensky-speech-stop') act('POST', '/v1/window/skydive/setup', { stop: true });
    if (action === 'opensky-signin') changeOpensky({ ai: 'subscription', signIn: target.getAttribute('data-step') });
    if (action === 'opensky-change-key') {
      var keyEl = document.getElementById('os-key');
      var aiSel = document.getElementById('os-ai');
      if (keyEl) {
        keyEl.setAttribute('data-ai', (aiSel && aiSel.value) || 'key:openrouter');
        typeBelow('os-key');
      }
    }
    if (action === 'opensky-ask-again') act('POST', '/v1/window/skydive/settings', { autoAllow: false }).then(function (out) { if (out && !out.ok) say(out); });
    if (action === 'open-microphone') act('POST', '/v1/window/skydive/microphone', { page: target.getAttribute('data-page') }).then(say);
    if (action === 'cancel-job') {
      var jobId = target.getAttribute('data-job-id');
      if (jobId) {
        act('POST', '/v1/window/jobs/cancel', { jobId: jobId }).then(function (out) {
          if (out && out.message) toast(out.message);
        });
      }
    }
    if (action === 'open-privacy') {
      act('POST', '/v1/window/open-privacy', {}).then(function (out) {
        if (out && !out.ok && out.message) toast(out.message);
      });
    }
    if (action === 'open-activity') { showActivity = true; showSkydive = false; app.classList.add('show-activity'); app.classList.remove('show-skydive'); }
    if (action === 'open-skydive') openSettings();
    if (action === 'opensky-tab') { osTab = target.getAttribute('data-tab'); showTab(app.querySelector('.view.skydive')); }
    if (action === 'back') { showActivity = false; app.classList.remove('show-activity'); if (showSkydive) closeSettings(); }
  });
  // OpenSky's settings. Each choice is sent the moment it is made.
  function changeOpensky(change) {
    return act('POST', '/v1/window/skydive/voice', change).then(function (out) {
      [400, 1000, 2000].forEach(function (ms) { setTimeout(refresh, ms); }); // the microphone needs a moment to open
      if (out && !out.ok) { lastHtml = ''; say(out); return refresh(); }
      return out;
    });
  }
  function typeBelow(id) {
    var input = document.getElementById(id);
    if (input.parentElement) input.parentElement.hidden = false;
    input.hidden = false;
    input.focus();
  }
  app.addEventListener('focusin', function (event) { choosing = event.target.tagName === 'SELECT'; });
  app.addEventListener('focusout', function () { choosing = false; });
  app.addEventListener('mousedown', function (event) { if (event.target.tagName === 'SELECT') choosing = true; });
  app.addEventListener('change', function (event) {
    var target = event.target;
    // An address or a model name typed for their own AI.
    if (target.id === 'os-url' || target.id === 'os-model' && target.tagName === 'INPUT') {
      var typed = target.value.trim(); var part = target.id.slice(3); target.blur();
      var sent = {}; sent[part] = typed;
      if (typed) changeOpensky(sent); else { lastHtml = ''; refresh(); }
      return;
    }
    if (target.id === 'os-own') { var name = target.value.trim(); target.blur(); if (name) changeOpensky({ callSign: name }); else { lastHtml = ''; refresh(); } return; }
    // A browser also reports what stands half typed when the window closes over it. That is no key to use.
    if (target.id === 'os-key' && !document.hasFocus()) { target.value = ''; return; }
    if (target.id === 'os-key') { var key = target.value.trim(); var forAi = target.getAttribute('data-ai') || 'key:openrouter'; target.value = ''; target.blur(); if (key) changeOpensky({ ai: forAi, aiKey: key }); return; }
    var what = target.getAttribute('data-opensky');
    if (!what) return;
    choosing = false;
    if (what === 'name' && target.value === 'own') { typeBelow('os-own'); return; }
    if (what === 'ai' && target.value === 'key:openrouter' && target.getAttribute('data-has-openrouter-key') !== 'true') {
      choseNone = false;
      noteNone();
      var online = document.getElementById('os-online');
      if (online) online.hidden = false;
      var keyEl = document.getElementById('os-key');
      if (keyEl) {
        keyEl.setAttribute('data-ai', 'key:openrouter');
        typeBelow('os-key');
      }
      return;
    }
    var change = {};
    if (target.tagName === 'INPUT') return;
    if (what === 'ai') { choseNone = target.value === 'none'; noteNone(); }
    if (what === 'who') change.ai = target.value === 'self' ? 'none' : target.value;
    else change[what === 'name' ? 'callSign' : what] = target.value;
    changeOpensky(change);
  });
  // Left empty, a typed value goes back to what it was.
  app.addEventListener('focusout', function (event) {
    if (event.target.id === 'os-key' && !document.hasFocus()) return; // the window closed: see keepKeyField
    if (event.target.tagName === 'INPUT' && /^os-/.test(event.target.id) && !event.target.value.trim()) setTimeout(function () { lastHtml = ''; refresh(); }, 0);
  });
  app.addEventListener('keydown', function (event) {
    if (event.key === 'Enter' && event.target.tagName === 'INPUT' && /^os-/.test(event.target.id)) event.target.blur();
  });
  toastUndo.addEventListener('click', function () { if (undo) undo(); });

  // Escape goes back from Activity, then asks the Windows flyout to close (the Mac popover closes itself).
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    if (showSkydive) { closeSettings(); return; }
    if (showActivity) { showActivity = false; app.classList.remove('show-activity'); return; }
    toLauncher('dismiss');
  });

  // A key is usually copied from another program, and going there closes this window. So its field stays as it is, but empty, and
  // whoever opens the window again within ten minutes can paste at once. What was typed is kept nowhere.
  function keepKeyField() {
    var input = document.getElementById('os-key');
    if (!input || input.hidden || (input.parentElement && input.parentElement.hidden)) return false;
    input.value = '';
    clearTimeout(keyWaits);
    var leaves = openedByOpensky;
    keyWaits = setTimeout(function () {
      if (document.hasFocus()) return;
      if (leaves) closeSettings();
      input.blur();
      lastHtml = '';
      refresh();
    }, 600000);
    return true;
  }

  // Event-driven updates over SSE (Authorization header only; key never enters a URL).
  var eventStreamActive = false;
  var eventRetryTimer = null;
  function notifyWindowListeners() {
    try { window.dispatchEvent(new CustomEvent('nlc-node-event')); } catch (e) { /* ignore */ }
  }
  function scheduleEventReconnect() {
    if (eventRetryTimer) return;
    eventRetryTimer = setTimeout(function () {
      eventRetryTimer = null;
      connectEvents();
    }, 2000);
    if (eventRetryTimer && typeof eventRetryTimer.unref === 'function') eventRetryTimer.unref();
  }
  function connectEvents() {
    if (eventStreamActive || !key) return;
    eventStreamActive = true;
    var now = key;
    fetch('/v1/window/events', {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + now, 'Accept': 'text/event-stream' }
    }).then(function (res) {
      if (!res.ok || !res.body || !res.body.getReader) {
        eventStreamActive = false;
        if (res.status !== 401) scheduleEventReconnect();
        return;
      }
      var reader = res.body.getReader();
      var decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;
      var buf = '';
      function pump() {
        return reader.read().then(function (chunk) {
          if (chunk.done) {
            eventStreamActive = false;
            scheduleEventReconnect();
            return;
          }
          buf += decoder ? decoder.decode(chunk.value, { stream: true }) : '';
          if (buf.indexOf('\n\n') !== -1) {
            var parts = buf.split('\n\n');
            buf = parts.pop();
            if (parts.some(function (p) { return p.indexOf('event: update') !== -1; })) {
              refresh();
              notifyWindowListeners();
            }
          }
          return pump();
        });
      }
      return pump();
    }).catch(function () {
      eventStreamActive = false;
      scheduleEventReconnect();
    });
  }

  // The small window closes when it loses the focus, and what stood beside its settings leaves with it.
  window.addEventListener('nlc-node-refresh', function () { return refresh(); });
  window.addEventListener('focus', function () { focusedAt = Date.now(); clearTimeout(keyWaits); used(); refresh(); });
  window.addEventListener('pointermove', used);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState !== 'hidden') { used(); refresh(); } });
  window.addEventListener('blur', function () {
    focusedAt = 0;
    usedAt = 0;
    if (modalPage) return; // a window of its own stays when another program comes forward
    if (keepKeyField()) return;
    setTimeout(function () { if (!document.hasFocus() && showSkydive && openedByOpensky) closeSettings(); }, 400);
  });

  refresh();
})();
