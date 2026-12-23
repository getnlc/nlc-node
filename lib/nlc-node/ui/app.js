(function () {
  'use strict';
  var keyTag = document.querySelector('meta[name="nlc-key"]');
  var key = (location.hash.match(/k=([^&]+)/) || [])[1] || (keyTag && keyTag.getAttribute('content')) || sessionStorage.getItem('nlc-node-k') || '';
  if (key) { sessionStorage.setItem('nlc-node-k', key); history.replaceState(null, '', location.pathname); }
  var app = document.getElementById('app');
  var toastBox = document.getElementById('toast');
  var toastText = document.getElementById('toast-text');
  var toastUndo = document.getElementById('toast-undo');
  var busy = false;
  var lastHtml = '';
  var showActivity = false;
  var showSkydive = false;
  var undo = null;
  var toastTimer = null;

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

  function paint(html) {
    if (html === lastHtml) return;
    lastHtml = html;
    app.innerHTML = html;
    var main = app.querySelector('.view.main');
    app.classList.toggle('is-paused', !!main && main.getAttribute('data-paused') === 'true');
    app.classList.toggle('show-activity', showActivity);
    app.classList.toggle('show-skydive', showSkydive);
    centreDot();
  }
  function refresh() {
    if (busy) return Promise.resolve();
    var typing = document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'SELECT');
    if (typing) return Promise.resolve();
    return call('GET', '/v1/window/view').then(function (r) { return r.text(); }).then(paint).catch(function () {});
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
      });
    }
    if (action === 'skydive-mode') {
      var mode = target.getAttribute('data-mode');
      act('POST', '/v1/window/skydive/settings', { mode: mode }).then(function (out) {
        if (out && out.message) toast(out.message);
      });
    }
    if (action === 'skydive-auto-allow') {
      var allowOn = target.getAttribute('aria-checked') !== 'true';
      act('POST', '/v1/window/skydive/settings', { autoAllow: allowOn }).then(function (out) {
        if (out && out.ok) toast(allowOn ? 'Opensky auto-allow turned on.' : 'Opensky will prompt before risky actions.');
        else if (out && out.message) toast(out.message);
      });
    }
    if (action === 'skydive-save-caps') {
      var provEl = document.getElementById('sky-provider');
      var sessEl = document.getElementById('sky-session-cap');
      var spendEl = document.getElementById('sky-spend-cap');
      act('POST', '/v1/window/skydive/settings', {
        liveProvider: provEl ? provEl.value : undefined,
        sessionCapMinutes: sessEl ? Number(sessEl.value) : undefined,
        spendCapUsd: spendEl ? Number(spendEl.value) : undefined,
      }).then(function (out) { if (out && out.message) toast(out.message); });
    }
    if (action === 'skydive-save-key') {
      var kp = document.getElementById('sky-provider');
      var ki = document.getElementById('sky-api-key');
      act('POST', '/v1/window/skydive/key', {
        provider: kp ? kp.value : '',
        apiKey: ki ? ki.value : '',
      }).then(function (out) {
        if (ki) ki.value = '';
        if (out && out.message) toast(out.message);
      });
    }
    if (action === 'skydive-clear-key') {
      act('POST', '/v1/window/skydive/key', { clear: true }).then(function (out) {
        if (out && out.message) toast(out.message);
      });
    }
    if (action === 'skydive-update') {
      act('POST', '/v1/window/skydive/update', {}).then(function (out) {
        if (out && out.message) toast(out.message);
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
    if (action === 'open-activity') { showActivity = true; showSkydive = false; app.classList.add('show-activity'); app.classList.remove('show-skydive'); }
    if (action === 'open-skydive') { showSkydive = true; showActivity = false; app.classList.add('show-skydive'); app.classList.remove('show-activity'); }
    if (action === 'back') { showActivity = false; showSkydive = false; app.classList.remove('show-activity'); app.classList.remove('show-skydive'); }
  });
  toastUndo.addEventListener('click', function () { if (undo) undo(); });

  // Escape goes back from Activity, then asks the Windows flyout to close (the Mac popover closes itself).
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    if (showActivity || showSkydive) { showActivity = false; showSkydive = false; app.classList.remove('show-activity'); app.classList.remove('show-skydive'); return; }
    if (window.chrome && window.chrome.webview) window.chrome.webview.postMessage('dismiss');
  });

  refresh();
  setInterval(refresh, 3000);
  setInterval(function () { if (app.querySelector('.jobs-section')) refresh(); }, 1000);
})();
