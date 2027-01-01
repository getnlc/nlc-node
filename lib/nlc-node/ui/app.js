(function () {
  'use strict';
  // The launcher's second window shows this page as OpenSky's settings modal and nothing else.
  var modalPage = location.hash === '#opensky';
  if (modalPage) document.body.classList.add('modal-page');
  // The key lives only in this variable: never in an address, in storage or on disk. NLC Node's own window gets it from its launcher by
  // message; a browser page trades the one-time code in its address for it.
  var key = '';
  var code = (location.hash.match(/c=([^&]+)/) || [])[1] || '';
  if (location.hash) history.replaceState(null, '', location.pathname);
  var webview = window.chrome && window.chrome.webview;
  var macWindow = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.node;
  var agent = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  var inLauncher = !!webview || !!macWindow || (/AppleWebKit/.test(agent) && !/Safari\//.test(agent));
  var asking = null;
  var answer = null;
  var gone = false; // this page's Node has stopped; nothing more is sent to its port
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
  var opening = false; // waiting for a working key
  var refusedKey = '';
  var lastHtml = '';
  var lastReportedHeight = 0;
  var heightRaf = 0;
  var heightObserver = null;
  var TRAY_MIN_HEIGHT = 260;
  var TRAY_MAX_HEIGHT = 620;
  var showActivity = false;
  var showAgents = false;
  var showSkydive = modalPage;
  var osTab = '';        // the section the person picked
  var osRow = '';        // the row OpenSky last pointed at: it brings its section forward once
  var modalWaits = null; // asked the launcher for the modal's own window; an older one does not answer
  var wizardNode = null; // the setup wizard's own area, kept across repaints so that its step stays
  var undo = null;
  var toastTimer = null;
  var micTesting = false;
  var micTestPending = false;
  var micTestRunId = 0;
  var wakeEnrolling = false;
  var wakeRunId = 0;

  function clamp01(x) {
    var n = Number(x);
    return !Number.isFinite(n) || n < 0 ? 0 : n > 1 ? 1 : n;
  }

  function callKeepalive(path, body) {
    if (!key || gone || opening) return Promise.resolve();
    return fetch(path, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      keepalive: true
    }).catch(function () {});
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

  function stopMicTest() {
    var shouldNotify = micTesting || micTestPending;
    micTestRunId += 1;
    micTesting = false;
    micTestPending = false;
    var btn = app.querySelector('[data-action="opensky-mic-test"]');
    if (btn) btn.textContent = 'Test mic';
    var drawer = document.getElementById('os-mic-drawer');
    if (drawer) drawer.hidden = true;
    paintWave(drawer && drawer.querySelector('[data-wave="mic"]'), null);
    if (!shouldNotify) return Promise.resolve();
    return call('POST', '/v1/window/skydive/mic-test', { active: false }).catch(function () {});
  }

  function startMicTest() {
    if (micTestPending) return Promise.resolve();
    micTestPending = true;
    micTestRunId += 1;
    var run = micTestRunId;
    var micEl = document.getElementById('os-microphone');
    var mic = micEl ? micEl.value : undefined;
    return cancelWakeEnroll()
      .then(function () {
        if (micTestRunId !== run) return null;
        return call('POST', '/v1/window/skydive/mic-test', { active: true, microphone: mic }).then(function (r) { return r.json(); });
      })
      .then(function (out) {
        if (micTestRunId !== run) {
          if (out && out.ok) call('POST', '/v1/window/skydive/mic-test', { active: false }).catch(function () {});
          return;
        }
        micTestPending = false;
        if (!out || out.ok === false) { say(out); return; }
        micTesting = true;
        var btn = app.querySelector('[data-action="opensky-mic-test"]');
        if (btn) btn.textContent = 'Stop test';
        var drawer = document.getElementById('os-mic-drawer');
        if (drawer) drawer.hidden = false;
        var status = document.getElementById('os-mic-status');
        if (status) status.textContent = 'Speak to test your microphone';
        paintWave(drawer && drawer.querySelector('[data-wave="mic"]'), null);
      })
      .catch(function () {
        if (micTestRunId === run) {
          micTestPending = false;
          say({ ok: false, message: 'Could not test your microphone.' });
        }
      });
  }

  function setWakePills(doneCount, activeIdx, errorIdx) {
    var pills = document.querySelectorAll('#os-wake-pills .os-pill');
    for (var i = 0; i < pills.length; i++) {
      var n = i + 1;
      pills[i].classList.toggle('done', n <= doneCount);
      pills[i].classList.toggle('active', n === activeIdx);
      pills[i].classList.toggle('retry', n === errorIdx);
      pills[i].textContent = n <= doneCount ? '\u2713' : n === errorIdx ? '!' : String(n);
    }
  }

  function setWakeStatus(text) {
    var el = document.getElementById('os-wake-status');
    if (el) el.textContent = text;
  }

  function cancelWakeEnroll() {
    var drawer = document.getElementById('os-wake-drawer');
    var shouldNotify = wakeEnrolling || Boolean(drawer && !drawer.hidden);
    wakeRunId += 1;
    wakeEnrolling = false;
    if (drawer) drawer.hidden = true;
    paintWave(drawer && drawer.querySelector('[data-wave="wake"]'), null);
    if (!shouldNotify) return Promise.resolve();
    return call('POST', '/v1/window/skydive/wake/cancel', {}).catch(function () {});
  }

  function startWakeEnroll() {
    if (wakeEnrolling) return Promise.resolve();
    wakeRunId += 1;
    var run = wakeRunId;
    wakeEnrolling = true;
    var drawer = document.getElementById('os-wake-drawer');
    if (drawer) drawer.hidden = false;
    paintWave(drawer && drawer.querySelector('[data-wave="wake"]'), null);
    var micEl = document.getElementById('os-microphone');
    var mic = micEl ? micEl.value : undefined;
    var step = 1;
    function captureNext() {
      if (!wakeEnrolling || wakeRunId !== run) return Promise.resolve();
      setWakePills(step - 1, step, 0);
      setWakeStatus('Listening (sample ' + step + ' of 3) \u2014 say your wake word now\u2026');
      return call('POST', '/v1/window/skydive/wake/record', { timeoutMs: 10000, microphone: mic, reset: step === 1 })
        .then(function (r) { return r.json(); })
        .then(function (out) {
          if (!wakeEnrolling || wakeRunId !== run) return;
          if (!out || out.ok === false) {
            setWakePills(step - 1, 0, step);
            setWakeStatus((out && out.message) || 'Could not hear you clearly. Click Re-record to try again.');
            wakeEnrolling = false;
            paintWave(drawer && drawer.querySelector('[data-wave="wake"]'), null);
            return;
          }
          var count = Number(out.sampleCount) || step;
          if (out.completed || count >= 3) {
            setWakePills(3, 0, 0);
            setWakeStatus('All 3 samples trained!');
            wakeEnrolling = false;
            paintWave(drawer && drawer.querySelector('[data-wave="wake"]'), null);
            setTimeout(function () {
              if (!wakeEnrolling) {
                var box = document.getElementById('os-wake-drawer');
                if (box) box.hidden = true;
                lastHtml = '';
                refresh();
              }
            }, 500);
            return;
          }
          step = count + 1;
          setWakePills(count, step, 0);
          setWakeStatus('Sample ' + count + ' of 3 saved! Say it again\u2026');
          return captureNext();
        })
        .catch(function () {
          if (!wakeEnrolling || wakeRunId !== run) return;
          wakeEnrolling = false;
          setWakeStatus('Could not reach OpenSky. Try again.');
        });
    }
    return stopMicTest().then(function () { return captureNext(); });
  }

  function tell(text) { lastHtml = ''; app.innerHTML = '<div class="view main"><p class="note"></p></div>'; app.querySelector('.note').textContent = text; }
  function reopenHint() { return /Linux/.test(agent) ? 'Open NLC Node again from your terminal.' : 'Open NLC Node from its icon near the clock.'; }
  function toLauncher(text) { if (webview) webview.postMessage(text); else if (macWindow) macWindow.postMessage(text); }

  function rectHeight(el) {
    if (!el) return 0;
    if (typeof el.getBoundingClientRect === 'function') {
      var h = el.getBoundingClientRect().height;
      if (Number.isFinite(h) && h > 0) return h;
    }
    return el.offsetHeight || 0;
  }

  function childrenHeight(container) {
    if (!container || typeof getComputedStyle !== 'function') return 0;
    var cs = getComputedStyle(container);
    var total = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)
      + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    var gap = parseFloat(cs.rowGap || cs.gap) || 0;
    var visible = 0;
    for (var i = 0; i < container.children.length; i++) {
      var child = container.children[i];
      if (!child || child.hidden) continue;
      var ccs = getComputedStyle(child);
      if (ccs.display === 'none') continue;
      if (visible > 0) total += gap;
      total += rectHeight(child) + (parseFloat(ccs.marginTop) || 0) + (parseFloat(ccs.marginBottom) || 0);
      visible += 1;
    }
    return total;
  }

  function measureDesiredHeight() {
    if (typeof getComputedStyle !== 'function') return TRAY_MIN_HEIGHT;
    var bodyCs = getComputedStyle(document.body);
    var chrome = (parseFloat(bodyCs.borderTopWidth) || 0) + (parseFloat(bodyCs.borderBottomWidth) || 0);
    var hdr = app.querySelector('.hdr');
    var total = chrome + rectHeight(hdr);
    if (showActivity) {
      var ahead = app.querySelector('.view.activity .ahead');
      var alist = app.querySelector('.view.activity .alist');
      total += rectHeight(ahead) + childrenHeight(alist);
    } else if (showAgents) {
      var agHead = app.querySelector('.view.agents .ahead');
      var agList = app.querySelector('.view.agents .alist');
      total += rectHeight(agHead) + childrenHeight(agList);
    } else {
      var main = app.querySelector('.view.main');
      if (main) {
        for (var i = 0; i < main.children.length; i++) {
          var child = main.children[i];
          if (!child || child.hidden) continue;
          var cs = getComputedStyle(child);
          if (cs.display === 'none') continue;
          if (child.classList.contains('folders-section')) {
            var sec = child.querySelector('.sec');
            var list = child.querySelector('.list');
            total += rectHeight(sec) + childrenHeight(list)
              + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
          } else if (child.classList.contains('jobs-section')) {
            var jsec = child.querySelector('.sec');
            var jlist = child.querySelector('.job-list');
            total += rectHeight(jsec) + childrenHeight(jlist)
              + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
          } else if (child.classList.contains('notice')) {
            total += childrenHeight(child);
          } else {
            total += rectHeight(child) + (parseFloat(ccsMargin(cs, 'marginTop')) || 0) + (parseFloat(ccsMargin(cs, 'marginBottom')) || 0);
          }
        }
      }
    }
    if (!Number.isFinite(total) || total <= 0) return TRAY_MIN_HEIGHT;
    // +1px guards subpixel rounding at non-integer DPI scales so flex children never trigger a 1px scrollbar below max height.
    return Math.max(TRAY_MIN_HEIGHT, Math.min(TRAY_MAX_HEIGHT, Math.ceil(total + 1)));
  }

  function ccsMargin(cs, prop) { return cs ? cs[prop] : 0; }

  function reportHeight() {
    if (modalPage || (!webview && !macWindow)) return;
    var next = measureDesiredHeight();
    if (next === lastReportedHeight) return;
    lastReportedHeight = next;
    toLauncher('height:' + next);
  }

  function scheduleHeightReport() {
    if (modalPage || (!webview && !macWindow)) return;
    if (heightRaf) return;
    var raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : function (fn) { return setTimeout(fn, 0); };
    heightRaf = raf(function () {
      heightRaf = 0;
      reportHeight();
    });
  }

  function observeMainHeight() {
    if (modalPage || (!webview && !macWindow) || typeof ResizeObserver !== 'function') return;
    if (heightObserver) heightObserver.disconnect();
    heightObserver = new ResizeObserver(function () { scheduleHeightReport(); });
    var targets = app.querySelectorAll('.hdr, .view.main > .notice, .view.main .list, .view.main .job-list, .view.activity .alist, .view.agents .alist');
    for (var i = 0; i < targets.length; i++) heightObserver.observe(targets[i]);
  }
  function fromLauncher(text) {
    if (text === 'opensky') { clearTimeout(modalWaits); modalWaits = null; return; }
    if (text === 'close') { closeSettings(); return; }
    if (String(text).indexOf('key:') !== 0) return;
    var got = String(text).slice(4);
    if (answer) { answer(got); return; }
    // A key that comes late still counts, so a window that waited too long for its launcher starts to work by itself.
    if (!opening || gone || !got || got === refusedKey) return;
    key = got;
    opening = false;
    refresh();
  }
  if (webview) webview.addEventListener('message', function (event) { fromLauncher(event.data); });
  if (macWindow) window.nlcNode = fromLauncher;
  function post(path, body) {
    return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (r) { return r.json(); });
  }

  // Opened without a working key (an older launcher, or a plain browser tab): NLC Node opens its window properly instead. Meanwhile
  // refresh() keeps asking the launcher, which may only be slow.
  function openProperly(refused) {
    if (opening) return;
    opening = true;
    refusedKey = refused || '';
    key = '';
    stopEvents();
    tell('Opening NLC Node\u2026');
    function ask(again) {
      post('/window/open', { inLauncher: inLauncher, again: again }).then(function (out) {
        if (!opening) return;
        if (out.ok) tell('NLC Node is opening in its own window. ' + reopenHint());
        else if (!again) setTimeout(function () { if (opening) ask(true); }, 16000);
        else tell(reopenHint());
      }).catch(function () { if (opening) tell(reopenHint()); });
    }
    ask(false);
  }

  function getKey() {
    if (key) return Promise.resolve(key);
    if (asking) return asking;
    var once = code;
    code = '';
    asking = (once ? post('/window/key', { code: once }).then(function (out) { return out.key || ''; }, function () { return ''; })
      : new Promise(function (resolve) {
        if (!webview && !macWindow) { resolve(''); return; }
        answer = resolve;
        toLauncher('key');
        setTimeout(function () { resolve(''); }, 2500);
      })).then(function (got) { asking = null; answer = null; key = got; return got; });
    return asking;
  }

  function call(method, path, body, refused) {
    if (gone || opening) return Promise.reject(new Error('not connected'));
    return getKey().then(function (now) {
      if (!now || now === refused) { openProperly(now); throw new Error('no key'); }
      return fetch(path, {
        method: method,
        headers: { 'Authorization': 'Bearer ' + now, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      }).then(function (r) {
        if (r.status !== 401) return r;
        // Refused: its launcher may have a newer key. Asked once, never in a circle.
        key = '';
        stopEvents();
        if (refused !== undefined || (!webview && !macWindow)) { openProperly(now); throw new Error('no key'); }
        return call(method, path, body, now);
      }, function (error) {
        // Its Node is gone, and another program could take the port: this page sends nothing there again.
        gone = true;
        key = '';
        stopEvents();
        tell(webview || macWindow ? 'NLC Node is starting again\u2026' : 'NLC Node has stopped. ' + reopenHint());
        toLauncher('reopen');
        throw error;
      });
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
    function here() { modalWaits = null; showSkydive = true; showActivity = false; showAgents = false; app.classList.add('show-skydive'); app.classList.remove('show-activity'); app.classList.remove('show-agents'); syncViewAria(); }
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
      act: function (method, path, body) {
        return call(method, path, body).then(function (r) { return r.json(); }).then(function (out) {
          var silent = path === '/v1/window/skydive/wake/record' || path === '/v1/window/skydive/wake/cancel' || path === '/v1/window/skydive/mic-test';
          if (method !== 'GET' && !silent) refresh();
          return out;
        });
      },
      close: closeSettings
    };
    if (!wizardNode) { wizardNode = slot; wizard.mount(wizardNode, ctx); return; }
    slot.replaceWith(wizardNode);
    if (wizard.update) wizard.update(wizardNode, ctx);
  }
  function closeSettings() {
    stopMicTest();
    cancelWakeEnroll();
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
    if (row && now && row.outerHTML !== now.outerHTML && !row.contains(document.activeElement)) { row.replaceWith(now); scheduleHeightReport(); }
    follow(made.content.querySelector('.view.skydive'));
  }

  function syncViewAria() {
    var actEl = app.querySelector('.view.activity');
    if (actEl) actEl.setAttribute('aria-hidden', showActivity ? 'false' : 'true');
    var agEl = app.querySelector('.view.agents');
    if (agEl) agEl.setAttribute('aria-hidden', showAgents ? 'false' : 'true');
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
    if (!app.querySelector('.view.agents')) showAgents = false;
    app.classList.toggle('show-activity', showActivity);
    app.classList.toggle('show-agents', showAgents);
    app.classList.toggle('show-skydive', showSkydive);
    syncViewAria();
    showTab(settings);
    if (asked && !modalPage) {
      openSettings();
      if (webview || macWindow) openedByOpensky = false; // the modal's own window leaves with OpenSky, not this one
    }
    if (held && document.getElementById(held)) document.getElementById(held).focus();
    noteNone();
    centreDot();
    observeMainHeight();
    scheduleHeightReport();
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
    if (gone) { toLauncher('reopen'); return Promise.resolve(); }
    if (opening) { toLauncher('key'); return Promise.resolve(); }
    if (busy) return Promise.resolve();
    var typing = choosing || micTesting || micTestPending || wakeEnrolling || (document.activeElement && document.activeElement.tagName === 'INPUT');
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
      if (!skyOn) { stopMicTest(); cancelWakeEnroll(); }
      act('POST', '/v1/window/skydive/toggle', { enabled: skyOn }).then(function (out) {
        if (out && out.message) toast(out.message);
        // Switched on by somebody who has never set it up: the wizard opens by itself.
        if (skyOn && out && out.ok && app.querySelector('.view.skydive[data-wizard]')) openSettings();
      });
    }
    if (action === 'opensky-mode') act('POST', '/v1/window/skydive/settings', { autoAllow: target.getAttribute('data-auto') === 'true' }).then(function (out) { if (out && !out.ok) say(out); });
    if (action === 'opensky-wizard') {
      stopMicTest();
      cancelWakeEnroll();
      act('POST', '/v1/window/skydive/wizard', { done: false, step: '' }).then(function (out) { if (out && out.ok === false) say(out); });
    }
    if (action === 'opensky-update') {
      stopMicTest();
      cancelWakeEnroll();
      act('POST', '/v1/window/skydive/update', {}).then(say);
    }
    if (action === 'opensky-setup' || action === 'opensky-replay') {
      stopMicTest();
      cancelWakeEnroll();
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
    if (action === 'opensky-mic-test') { if (micTesting) stopMicTest(); else startMicTest(); }
    if (action === 'opensky-wake-rerecord') startWakeEnroll();
    if (action === 'opensky-wake-cancel') cancelWakeEnroll();
    if (action === 'opensky-wake-reset') {
      cancelWakeEnroll();
      act('POST', '/v1/window/skydive/wake/reset', {}).then(function (out) {
        if (out && out.ok) toast('Wake word training cleared');
        else if (out && !out.ok) say(out);
      });
    }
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
    if (action === 'open-activity') { showActivity = true; showAgents = false; showSkydive = false; app.classList.add('show-activity'); app.classList.remove('show-agents'); app.classList.remove('show-skydive'); syncViewAria(); scheduleHeightReport(); }
    if (action === 'open-agents') { showAgents = true; showActivity = false; showSkydive = false; app.classList.add('show-agents'); app.classList.remove('show-activity'); app.classList.remove('show-skydive'); syncViewAria(); scheduleHeightReport(); }
    if (action === 'switch-wake') {
      var swAgent = target.getAttribute('data-agent-id') || '';
      var swSession = target.getAttribute('data-session-id') || '';
      var swRuntime = target.getAttribute('data-runtime') || '';
      act('POST', '/v1/window/agents/switch-wake', { agentId: swAgent, sessionId: swSession, runtime: swRuntime }).then(function (out) {
        if (out && out.message) toast(out.message);
      });
    }
    if (action === 'bind-agent') {
      var bindSess = target.getAttribute('data-session-id') || '';
      var bindRuntime = target.getAttribute('data-runtime') || '';
      var rowEl = target.closest('.ag-row');
      var selEl = rowEl && rowEl.querySelector('select.ag-select');
      var chosenAgent = selEl ? selEl.value : '';
      if (!chosenAgent) { toast('Choose an agent first.'); return; }
      act('POST', '/v1/window/agents/bind', { sessionId: bindSess, agentId: chosenAgent, runtime: bindRuntime, switchWake: true }).then(function (out) {
        if (out && out.message) toast(out.message);
      });
    }
    if (action === 'open-skydive') openSettings();
    if (action === 'opensky-tab') {
      var nextTab = target.getAttribute('data-tab');
      if (nextTab !== 'voice') { stopMicTest(); cancelWakeEnroll(); }
      osTab = nextTab;
      showTab(app.querySelector('.view.skydive'));
    }
    if (action === 'back') { showActivity = false; showAgents = false; app.classList.remove('show-activity'); app.classList.remove('show-agents'); syncViewAria(); if (showSkydive) closeSettings(); scheduleHeightReport(); }
  });
  app.addEventListener('toggle', function () { scheduleHeightReport(); }, true);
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
    if (target.id === 'os-own') { cancelWakeEnroll(); var name = target.value.trim(); target.blur(); if (name) changeOpensky({ callSign: name }); else { lastHtml = ''; refresh(); } return; }
    // A browser also reports what stands half typed when the window closes over it. That is no key to use.
    if (target.id === 'os-key' && !document.hasFocus()) { target.value = ''; return; }
    if (target.id === 'os-key') { var key = target.value.trim(); var forAi = target.getAttribute('data-ai') || 'key:openrouter'; target.value = ''; target.blur(); if (key) changeOpensky({ ai: forAi, aiKey: key }); return; }
    var what = target.getAttribute('data-opensky');
    if (!what) return;
    choosing = false;
    if (what === 'microphone') { stopMicTest(); cancelWakeEnroll(); }
    if (what === 'name') { cancelWakeEnroll(); }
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
    if (showAgents) { showAgents = false; app.classList.remove('show-agents'); syncViewAria(); scheduleHeightReport(); return; }
    if (showActivity) { showActivity = false; app.classList.remove('show-activity'); syncViewAria(); scheduleHeightReport(); return; }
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
  var eventStreamAbort = null;
  function stopEvents() {
    if (eventRetryTimer) { clearTimeout(eventRetryTimer); eventRetryTimer = null; }
    if (eventStreamAbort) { try { eventStreamAbort.abort(); } catch (e) { /* ignore */ } eventStreamAbort = null; }
    eventStreamActive = false;
  }
  function notifyWindowListeners() {
    try { window.dispatchEvent(new CustomEvent('nlc-node-event')); } catch (e) { /* ignore */ }
  }
  function scheduleEventReconnect() {
    if (eventRetryTimer || !key || gone || opening) return;
    eventRetryTimer = setTimeout(function () {
      eventRetryTimer = null;
      connectEvents();
    }, 2000);
    if (eventRetryTimer && typeof eventRetryTimer.unref === 'function') eventRetryTimer.unref();
  }
  function connectEvents() {
    if (eventStreamActive || !key || gone || opening) return;
    eventStreamActive = true;
    var now = key;
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    eventStreamAbort = ctrl;
    fetch('/v1/window/events', {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + now, 'Accept': 'text/event-stream' },
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      if (!res.ok || !res.body || !res.body.getReader) {
        if (eventStreamAbort !== ctrl) return;
        eventStreamAbort = null;
        eventStreamActive = false;
        if (res.status === 401) { stopEvents(); return; }
        scheduleEventReconnect();
        return;
      }
      var reader = res.body.getReader();
      var decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;
      var buf = '';
      function pump() {
        return reader.read().then(function (chunk) {
          if (chunk.done) {
            if (eventStreamAbort !== ctrl) return;
            eventStreamAbort = null;
            eventStreamActive = false;
            scheduleEventReconnect();
            return;
          }
          buf += decoder ? decoder.decode(chunk.value, { stream: true }) : '';
          if (buf.indexOf('\n\n') !== -1 || buf.indexOf('\r\n\r\n') !== -1) {
            var parts = buf.split(/\r?\n\r?\n/);
            buf = parts.pop();
            var hasUpdate = false;
            parts.forEach(function (block) {
              var evName = 'message';
              var dataLines = [];
              block.split(/\r?\n/).forEach(function (line) {
                if (line.indexOf('event:') === 0) evName = line.slice(6).trim();
                else if (line.indexOf('data:') === 0) dataLines.push(line.slice(5).trim());
              });
              if (evName === 'audio') {
                try {
                  var detail = JSON.parse(dataLines.join('\n'));
                  window.dispatchEvent(new CustomEvent('nlc-node-audio', { detail: detail }));
                } catch (e) { /* ignore */ }
              } else if (evName === 'update') {
                hasUpdate = true;
              }
            });
            if (hasUpdate) {
              refresh();
              notifyWindowListeners();
            }
          }
          return pump();
        });
      }
      return pump();
    }).catch(function () {
      if (eventStreamAbort !== ctrl) return;
      eventStreamAbort = null;
      eventStreamActive = false;
      scheduleEventReconnect();
    });
  }

  window.addEventListener('nlc-node-audio', function (event) {
    var detail = event && event.detail;
    if (micTesting) {
      var micDrawer = document.getElementById('os-mic-drawer');
      if (micDrawer && !micDrawer.hidden) {
        paintWave(micDrawer.querySelector('[data-wave="mic"]'), detail);
        var micStatus = document.getElementById('os-mic-status');
        if (micStatus) micStatus.textContent = detail && detail.speaking ? 'Voice detected' : 'Speak to test your microphone';
      }
    }
    if (wakeEnrolling) {
      var wakeDrawer = document.getElementById('os-wake-drawer');
      if (wakeDrawer && !wakeDrawer.hidden) {
        paintWave(wakeDrawer.querySelector('[data-wave="wake"]'), detail);
      }
    }
  });
  window.addEventListener('beforeunload', function () {
    if (micTesting || micTestPending) callKeepalive('/v1/window/skydive/mic-test', { active: false });
    if (wakeEnrolling) callKeepalive('/v1/window/skydive/wake/cancel', {});
  });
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
