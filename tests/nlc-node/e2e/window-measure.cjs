'use strict';
// Measures the NLC Node window page the way a person sees it: the real page, served by the real loopback server, drawn by a real
// browser engine in a headless window-less browser (no window is ever shown), then read from the pixels.
//   node tests/nlc-node/e2e/window-measure.cjs --chrome <path to Chrome or Edge> --out <folder> [--mockup <mockup index.html>]
// Proves, in dark and light: full 1 px border on all four sides (SC-001), one solid dot to the right of the computer name with no halo
// (SC-001), no status word and the status word as a tooltip on hover (SC-001), the dot centre within 1 px of the capital letters'
// centre (SC-002), the dot colour per state (SC-003). With --mockup it also draws the page next to the mockup's After column.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { createWindow } = require('../../../lib/nlc-node/window.cjs');
const { startLoopbackServer } = require('../../../lib/nlc-node/loopback-server.cjs');

const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };
const chromePath = arg('--chrome');
const outDir = arg('--out') || fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-window-measure-'));
const mockupPath = arg('--mockup');
if (!chromePath) { console.error('--chrome <path> is required'); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });

const TOKEN = 'm'.repeat(43);
const HOST = 'DESKTOP-FFOPAGE';
// The mockup's own colours (D:/NLC-Shared/nlc-node-window-mockup/index.html, .win and .win.light), per state.
const EXPECT = {
  dark: { line: '#2d3037', bar: '#17181c', connected: '#34c759', paused: '#f5a524', reconnecting: '#f5a524', offline: '#ff5d5d' },
  light: { line: '#d9dce2', bar: '#e9ebef', connected: '#1f9d46', paused: '#b26a00', reconnecting: '#b26a00', offline: '#d13438' },
};

function decodePng(buffer) {
  let pos = 8; let width = 0; let height = 0; let colorType = 6; const idat = [];
  while (pos < buffer.length) {
    const len = buffer.readUInt32BE(pos); const type = buffer.toString('latin1', pos + 4, pos + 8); const data = buffer.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); colorType = data[9]; if (data[8] !== 8) throw new Error('only 8-bit PNG'); }
    if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3; const raw = zlib.inflateSync(Buffer.concat(idat)); const stride = width * bpp; const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]; const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0; const b = y > 0 ? px[(y - 1) * stride + x] : 0; const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v += a; else if (filter === 2) v += b; else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
      px[y * stride + x] = v & 255;
    }
  }
  return { width, height, at: (x, y) => { const i = y * stride + x * bpp; return [px[i], px[i + 1], px[i + 2]]; } };
}
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const near = (p, q, tol = 6) => p.every((v, i) => Math.abs(v - q[i]) <= tol);

async function launch() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-window-chrome-'));
  const child = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--remote-debugging-port=0', `--user-data-dir=${userData}`, '--window-size=422,372', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error('the browser did not start: ' + text)), 30000);
    child.stderr.on('data', (d) => { text += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(text); if (m) { clearTimeout(timer); resolve(m[1]); } });
    child.on('exit', (code) => reject(new Error('browser exited ' + code + ' ' + text)));
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const waiting = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); } };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const i = ++id; waiting.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  return { send, close: () => { try { ws.close(); } catch { /* done */ } child.kill(); } };
}

async function main() {
  let state = 'connected'; let paused = false;
  const grants = { list: () => [{ label: 'NLC-Shared', path: 'D:\\NLC-Shared' }, { label: 'NLC', path: 'C:\\Users\\User\\OneDrive\\Desktop\\NLC' }], isPaused: () => paused, setPaused: (v) => { paused = v; } };
  const conn = { getState: () => (state === 'connected' && paused ? 'paused' : state), retry() {} };
  const win = createWindow({ grants, actionLog: { tools: { log_recent: async () => [] } }, connectionState: conn, machineName: HOST });
  const server = await startLoopbackServer({ token: TOKEN, getIdentity: () => ({}), getModules: () => [], getReadiness: () => ({ state: 'ready' }), windowPage: win.windowPage, windowApi: win.windowApi });
  const browser = await launch();
  const results = []; const failures = []; let loads = 0;
  const check = (ok, what) => { results.push(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures.push(what); };
  try {
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
    const page = (m, p) => browser.send(m, p, sessionId);
    await page('Page.enable'); await page('Runtime.enable');
    await page('Emulation.setDeviceMetricsOverride', { width: 422, height: 372, deviceScaleFactor: 1, mobile: false });
    const evalJs = async (expression) => (await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
    const shot = async (file) => { const { data } = await page('Page.captureScreenshot', { format: 'png' }); const buf = Buffer.from(data, 'base64'); fs.writeFileSync(path.join(outDir, file), buf); return decodePng(buf); };
    const settle = async () => { await evalJs('new Promise(r => setTimeout(r, 700))'); };

    for (const theme of ['dark', 'light']) {
      const E = EXPECT[theme];
      await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
      for (const s of ['connected', 'paused', 'reconnecting', 'offline']) {
        paused = s === 'paused'; state = s === 'paused' ? 'connected' : s;
        // A fresh load for every state (a new query each time, after a blank page), never a same-address hash change.
        await page('Page.navigate', { url: 'about:blank' });
        await page('Page.navigate', { url: `http://127.0.0.1:${server.port}/window?n=${++loads}#k=${TOKEN}` });
        await evalJs('new Promise(r => { const t = setInterval(() => { if (document.querySelector(".dot")) { clearInterval(t); r(true); } }, 100); })');
        await settle();
        // Make the pulsing dot hold still for the pixel read (a rule added to the page's own sheet: the page's policy forbids inline styles).
        await evalJs('document.styleSheets[document.styleSheets.length - 1].insertRule(".dot,.dot.reconnecting{animation:none!important;opacity:1!important}", 0)');
        await settle();
        const png = await shot(`window-${theme}-${s}.png`);
        const info = await evalJs(`(() => { const r = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom }; };
          const dot = document.querySelector('.dot'); const host = document.querySelector('[data-role="host"]'); const st = document.querySelector('.status');
          return { dot: r(dot), host: r(host), status: r(st), dots: document.querySelectorAll('.dot').length, shadow: getComputedStyle(dot).boxShadow, statusText: st.innerText.trim() }; })()`);
        const dc = [Math.round((info.dot.l + info.dot.r) / 2), Math.round((info.dot.t + info.dot.b) / 2)];
        const label = `${theme} ${s}`;
        // SC-003: the dot's own pixel colour is the mockup colour for this state.
        check(near(png.at(dc[0], dc[1]), hex(E[s]), 8), `${label}: dot colour ${E[s]} (read ${png.at(dc[0], dc[1]).join(',')})`);
        if (s !== 'connected') continue;
        // SC-001: border on all four sides.
        const edge = hex(E.line); const mid = [Math.round(png.width / 2), Math.round(png.height / 2)];
        check([png.at(0, mid[1]), png.at(png.width - 1, mid[1]), png.at(mid[0], 0), png.at(mid[0], png.height - 1)].every((p) => near(p, edge, 6)), `${label}: 1 px border on all four sides in ${E.line}`);
        // SC-001: one solid dot, no halo, to the right of the name, no status word.
        check(info.dots === 1 && info.shadow === 'none', `${label}: one dot, no halo (box-shadow ${info.shadow})`);
        check(info.dot.l > info.host.r - 1, `${label}: the dot is to the right of the computer name`);
        const ring = [];
        const cx = (info.dot.l + info.dot.r) / 2; const cy = (info.dot.t + info.dot.b) / 2;
        for (let a = 0; a < 360; a += 20) { const x = Math.round(cx + 6.5 * Math.cos(a * Math.PI / 180)); const y = Math.round(cy + 6.5 * Math.sin(a * Math.PI / 180)); ring.push(png.at(x, y)); }
        check(ring.every((p) => near(p, hex(E.bar), 8)), `${label}: nothing around the dot (no halo ring), header colour only`);
        check(!/connected|reconnecting|offline|paused/i.test(info.statusText), `${label}: no status word in the header (text "${info.statusText}")`);
        // SC-002: the dot's centre against the middle of the capital letters, read from the pixels of the computer name.
        const bar = hex(E.bar); let top = -1; let bottom = -1;
        for (let y = Math.floor(info.status.t); y <= Math.ceil(info.status.b); y++) {
          let ink = false;
          for (let x = Math.floor(info.host.l); x < Math.ceil(info.host.r); x++) { if (!near(png.at(x, y), bar, 40)) { ink = true; break; } }
          if (ink) { if (top < 0) top = y; bottom = y; }
        }
        const capCentre = (top + bottom + 1) / 2; const dotCentre = (info.dot.t + info.dot.b) / 2;
        // The dot's own pixel rows.
        let dTop = -1; let dBottom = -1;
        for (let y = Math.floor(info.dot.t) - 2; y <= Math.ceil(info.dot.b) + 2; y++) { let hit = false; for (let x = Math.floor(info.dot.l); x < Math.ceil(info.dot.r); x++) { if (near(png.at(x, y), hex(E.connected), 40)) { hit = true; break; } } if (hit) { if (dTop < 0) dTop = y; dBottom = y; } }
        const dotPixelCentre = (dTop + dBottom + 1) / 2;
        check(Math.abs(capCentre - dotPixelCentre) <= 1, `${label}: dot centre ${dotPixelCentre} within 1 px of the capital letters' centre ${capCentre} (letters rows ${top}-${bottom}, dot rows ${dTop}-${dBottom}, layout ${dotCentre})`);
        // SC-001: the status word is a tooltip on hover.
        await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(cx), y: Math.round(cy) });
        await evalJs('new Promise(r => setTimeout(r, 900))');
        const tip = await evalJs(`(() => { const st = document.querySelector('.status'); const a = getComputedStyle(st, '::after'); return { opacity: a.opacity, content: a.content, tip: st.getAttribute('data-tip') }; })()`);
        check(tip.opacity === '1' && tip.content.includes(`${HOST} is connected to your assistant.`), `${label}: hovering the dot shows the tooltip "${tip.tip}"`);
        await shot(`window-${theme}-connected-tooltip.png`);
      }
    }
    // Side by side with the mockup's After column.
    if (mockupPath) {
      const { targetId: mid } = await browser.send('Target.createTarget', { url: 'file:///' + mockupPath.replace(/\\/g, '/') });
      const { sessionId: msid } = await browser.send('Target.attachToTarget', { targetId: mid, flatten: true });
      await browser.send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 900, deviceScaleFactor: 1, mobile: false }, msid);
      await browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }, msid);
      await new Promise((r) => setTimeout(r, 1500));
      const rect = (await browser.send('Runtime.evaluate', { expression: 'JSON.stringify((() => { const b = document.querySelector("#win-dark .win").getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height }; })())', returnByValue: true }, msid)).result.value;
      const clip = JSON.parse(rect);
      const { data } = await browser.send('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } }, msid);
      fs.writeFileSync(path.join(outDir, 'mockup-after-dark.png'), Buffer.from(data, 'base64'));
      const left = fs.readFileSync(path.join(outDir, 'mockup-after-dark.png')).toString('base64'); const right = fs.readFileSync(path.join(outDir, 'window-dark-connected.png')).toString('base64');
      const html = `<body style="margin:0;background:#444;display:flex;gap:24px;padding:16px;font:12px sans-serif;color:#fff"><div>Mockup, After (dark)<br><img src="data:image/png;base64,${left}"></div><div>Shipped page (dark)<br><img src="data:image/png;base64,${right}"></div></body>`;
      fs.writeFileSync(path.join(outDir, 'side-by-side.html'), html);
      const { targetId: sid } = await browser.send('Target.createTarget', { url: 'file:///' + path.join(outDir, 'side-by-side.html').replace(/\\/g, '/') });
      const { sessionId: ssid } = await browser.send('Target.attachToTarget', { targetId: sid, flatten: true });
      await browser.send('Emulation.setDeviceMetricsOverride', { width: 940, height: 440, deviceScaleFactor: 1, mobile: false }, ssid);
      await new Promise((r) => setTimeout(r, 800));
      const out = await browser.send('Page.captureScreenshot', { format: 'png' }, ssid);
      fs.writeFileSync(path.join(outDir, 'side-by-side-dark.png'), Buffer.from(out.data, 'base64'));
    }
  } finally { browser.close(); await server.close(); }
  fs.writeFileSync(path.join(outDir, 'measure-results.txt'), results.join('\n') + '\n');
  console.log(results.join('\n'));
  if (failures.length) { console.error(`${failures.length} check(s) failed`); process.exit(1); }
  console.log('NLC Node window measurements: all passed');
}
main().catch((e) => { console.error(e); process.exit(1); });
