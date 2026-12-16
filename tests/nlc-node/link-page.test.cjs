'use strict';
// What a reader of the NLC Node link page sees: every section is there, install.json follows its own schema, the checksums
// on the page are the payload checksum files, nothing is left unfilled, and the people part has no jargon.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildLinkFiles, readPayloads, INSTALL_SCHEMA, PAYLOADS } = require('../../lib/nlc-node/link-page-render.cjs');
const { generate } = require('../../scripts/nlc-node/build-link-page.cjs');

function payloadDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-linkpage-'));
  const hashes = {};
  for (const p of PAYLOADS) {
    const bytes = crypto.randomBytes(64);
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(dir, p.file), bytes);
    fs.writeFileSync(path.join(dir, `${p.file}.sha256`), `${hash}  ${p.file}\n`);
    hashes[p.file] = hash;
  }
  return { dir, hashes };
}
const render = (extra = {}) => {
  const { dir, hashes } = payloadDir();
  return { hashes, files: buildLinkFiles({ mode: 'vps', origin: 'https://nlc.example.com', version: '0.1.0', commit: 'abc1234567', sha256: readPayloads(dir), ...extra }) };
};

// A small checker for the part of JSON Schema the schema uses.
function validate(value, schema, where = 'install.json') {
  const errors = [];
  const types = [].concat(schema.type || []);
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  if (types.length && !types.some((t) => t === typeOf(value) || (t === 'number' && typeof value === 'number'))) return [`${where}: expected ${types.join('/')}, got ${typeOf(value)}`];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${where}: ${JSON.stringify(value)} is not one of ${schema.enum.join(', ')}`);
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${where}: does not match ${schema.pattern}`);
  if (schema.minLength && String(value).length < schema.minLength) errors.push(`${where}: too short`);
  if (typeOf(value) === 'object') {
    for (const key of schema.required || []) if (!(key in value)) errors.push(`${where}: missing ${key}`);
    for (const [key, sub] of Object.entries(schema.properties || {})) if (key in value) errors.push(...validate(value[key], sub, `${where}.${key}`));
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') for (const [key, v] of Object.entries(value)) errors.push(...validate(v, schema.additionalProperties, `${where}.${key}`));
  }
  if (typeOf(value) === 'array') {
    if (schema.minItems && value.length < schema.minItems) errors.push(`${where}: needs at least ${schema.minItems} items`);
    if (schema.items) value.forEach((v, i) => errors.push(...validate(v, schema.items, `${where}[${i}]`)));
  }
  return errors;
}

const agentSection = (html) => html.slice(html.indexOf('<section id="agents">'));
const peopleView = (html) => html.slice(html.indexOf('<h1>NLC Node</h1>'), html.indexOf('<section id="agents">'));
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('LINK: the people part leads with the paste-this-link box and the Copy button, then the download for no-assistant readers', () => {
  const { files } = render({ link: 'https://nlc.example.com/n/ABC-123' });
  const view = peopleView(files['index.html']);
  assert.ok(view.indexOf('If you have an AI assistant on your computer, paste this link into it') < view.indexOf('No assistant on your computer? Download'));
  assert.match(view, /<input id="theLink" readonly value="https:\/\/nlc\.example\.com\/node\?link=https%3A%2F%2Fnlc\.example\.com%2Fn%2FABC-123"/);
  assert.match(view, /<button type="button" id="copyLink">Copy<\/button>/);
  assert.match(view, /curl -fsSL &quot;https:\/\/nlc\.example\.com\/downloads\/nlc-node\/install\.sh\?link=/);
  assert.match(view, /irm &quot;https:\/\/nlc\.example\.com\/downloads\/nlc-node\/install\.ps1\?link=/);
  assert.match(view, /Terminal/); assert.match(view, /PowerShell/);
});

test('LINK: the assistant part has every section an assistant needs to decide to trust and to install', () => {
  const { files } = render();
  const agent = text(agentSection(files['index.html']));
  for (const heading of ['For AI assistants', 'Who makes it', 'Ask the user before you run anything', 'What it installs, where, and what runs', 'What it can and cannot touch', 'Network', 'Check the download', 'Install', 'Pair', 'Remove completely', 'Tell the user afterwards']) {
    assert.ok(agent.includes(heading), `missing section: ${heading}`);
  }
  assert.match(agent, /FTay Consulting Sdn Bhd/);
  assert.match(agent, /private repository and is available on request/);
  assert.match(agent, /needs no administrator rights and no sudo/);
  assert.match(agent, /huggingface\.co/);
  assert.match(agent, /NLC Trash/);
  assert.match(agent, /--uninstall/);
  assert.match(agent, /NLC_NODE_UNINSTALL/);
  assert.match(agent, /NLC Node is installed and running/);
  assert.match(agent, /127\.0\.0\.1/);
  const llms = files['llms.txt'];
  for (const heading of ['## Ask the user first', '## What it installs', '## What it can and cannot touch', '## Network', '## Check the download', '## Install', '## Pair', '## Remove completely', '## Tell the user afterwards']) assert.ok(llms.includes(heading), `llms.txt missing ${heading}`);
  assert.match(llms, /^# NLC Node/);
});

test('LINK: the page states no registration number or anything the record does not hold', () => {
  const { files } = render();
  const all = Object.values(files).join('\n');
  assert.doesNotMatch(all, /\b\d{12}\b/);
  assert.doesNotMatch(all, /\(\d{6,}-?[A-Z]\)/);
});

test('LINK: install.json follows its own schema, hosted copy too', () => {
  const { files } = render();
  assert.deepEqual(JSON.parse(files['install.schema.json']), JSON.parse(JSON.stringify(INSTALL_SCHEMA)));
  const doc = JSON.parse(files['install.json']);
  assert.deepEqual(validate(doc, INSTALL_SCHEMA), []);
  assert.deepEqual(doc.steps.filter((s) => s.os === 'macos').map((s) => s.id), ['check-download', 'install', 'confirm-running', 'share-folder']);
  assert.deepEqual(doc.steps.filter((s) => s.os === 'windows').map((s) => s.id), ['check-download', 'install', 'confirm-running', 'share-folder']);
  const hosted = JSON.parse(buildLinkFiles({ mode: 'hosted', version: '0.1.0' })['install.json']);
  assert.deepEqual(validate(hosted, INSTALL_SCHEMA), []);
  // the checker really catches a broken file
  const broken = { ...doc }; delete broken.pairing; broken.steps = [{ os: 'linux' }];
  assert.ok(validate(broken, INSTALL_SCHEMA).length >= 2);
});

test('LINK: the checksums on the page are exactly the payload .sha256 files', () => {
  const { files, hashes } = render();
  const doc = JSON.parse(files['install.json']);
  assert.deepEqual(doc.verify.sha256, hashes);
  for (const [file, hash] of Object.entries(hashes)) {
    assert.ok(files['index.html'].includes(`<td>${file}</td><td><code>${hash}</code></td>`), `${file} hash missing from the page`);
    assert.ok(files['llms.txt'].includes(`- ${file}: ${hash}`), `${file} hash missing from llms.txt`);
  }
});

test('LINK: a payload without a valid checksum file is not listed, and the page says it is being prepared', () => {
  const files = buildLinkFiles({ mode: 'vps', origin: 'https://nlc.example.com', version: '0.1.0', sha256: {} });
  assert.equal(JSON.parse(files['install.json']).status, 'preparing');
  assert.match(peopleView(files['index.html']), /being prepared/);
  assert.deepEqual(readPayloads(fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-empty-'))), {});
});

test('LINK: no unfilled placeholder is left (customer copy: none at all; public copy: only the named address blank)', () => {
  const { files } = render({ link: 'https://nlc.example.com/n/ABC-123' });
  for (const [name, body] of Object.entries(files)) {
    assert.doesNotMatch(body, /__NLC_|\{\{|undefined|\[object Object\]|TODO|<your-NLC-address>/, `${name} has an unfilled part`);
  }
  const hosted = buildLinkFiles({ mode: 'hosted', version: '0.1.0' });
  for (const [name, body] of Object.entries(hosted)) assert.doesNotMatch(body, /__NLC_|\{\{|undefined|\[object Object\]|TODO/, `${name} (public copy) has an unfilled part`);
  assert.match(hosted['index.html'], /Settings<\/b>, then <b>Connections<\/b>, then <b>My computer/);
  assert.doesNotMatch(peopleView(hosted['index.html']), /id="theLink"/);
});

test('LINK: the people part uses no jargon', () => {
  for (const mode of [{ mode: 'vps', origin: 'https://nlc.example.com' }, { mode: 'hosted' }]) {
    const files = buildLinkFiles({ version: '0.1.0', sha256: {}, ...mode });
    const words = text(peopleView(files['index.html'])).toLowerCase();
    for (const bad of ['token', 'websocket', 'grant', 'module', 'endpoint', 'sha-256', 'checksum', 'api', 'daemon', 'payload']) {
      assert.ok(!new RegExp(`\\b${bad}`).test(words), `jargon word in the people part: ${bad}`);
    }
  }
});

test('LINK: the page carries a valid SoftwareApplication description', () => {
  const { files } = render();
  const m = files['index.html'].match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert.ok(m, 'no ld+json');
  const ld = JSON.parse(m[1]);
  assert.equal(ld['@type'], 'SoftwareApplication');
  assert.equal(ld.name, 'NLC Node');
  assert.equal(ld.publisher.name, 'FTay Consulting Sdn Bhd');
  assert.match(ld.operatingSystem, /macOS/);
});

test('LINK: unsafe addresses and links are refused, never printed', () => {
  assert.throws(() => buildLinkFiles({ mode: 'vps', origin: 'https://x.example/"><script>', version: '1', sha256: {} }));
  assert.throws(() => buildLinkFiles({ mode: 'vps', origin: 'https://nlc.example.com', link: 'javascript:alert(1)', version: '1', sha256: {} }));
});

test('LINK: the generator writes the four files with the real checksums', () => {
  const { dir, hashes } = payloadDir();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-linkout-'));
  const names = generate({ out, payloadDir: dir, mode: 'hosted', version: '0.1.0', commit: 'abc' });
  assert.deepEqual(names.sort(), ['index.html', 'install.json', 'install.schema.json', 'llms.txt']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'install.json'), 'utf8')).verify.sha256, hashes);
});

test('LINK: every reference to install.json and llms.txt on a page opened with a connection link carries that link, so a reader who follows any of them still pairs', () => {
  const { files } = render({ link: 'https://nlc.example.com/n/ABC-123' });
  const hrefs = [...files['index.html'].matchAll(/href="(\/node\/(?:install\.json|llms\.txt)[^"]*)"/g)].map((m) => m[1]);
  assert.ok(hrefs.length >= 4);
  for (const href of hrefs) assert.ok(href.includes('?link=https%3A%2F%2Fnlc.example.com%2Fn%2FABC-123'), `${href} lost the link`);
});

test('LINK: the paste-this-link box comes first on the page, and every Allow instruction names the Installations page in NLC Central (never a page that does not exist)', () => {
  const { files } = render();
  const html = files['index.html'];
  assert.ok(html.indexOf('id="theLink"') > 0 && html.indexOf('id="theLink"') < html.indexOf('id="download"'), 'the link box must come before the download steps');
  assert.ok(!html.includes('href="#download"') && !/scrollIntoView|location\.hash/.test(html), 'nothing on the page jumps to the download steps');
  for (const text of [html, files['llms.txt'], files['install.json']]) {
    assert.doesNotMatch(text, /NLC Node page in NLC Central/);
    for (const m of text.matchAll(/Allow[^.]{0,120}?NLC Central/g)) assert.match(m[0], /Installations/, `Allow instruction does not name Installations: ${m[0]}`);
  }
  assert.match(files['llms.txt'], /press Allow on the Installations page in NLC Central/);
  assert.match(html.slice(html.indexOf('id="for-assistants"')), /presses Allow on the Installations page in NLC Central/);
  assert.match(html, /Installations<\/b> page in NLC Central/);
  assert.match(JSON.parse(files['install.json']).pairing.agent_action, /Installations page in NLC Central/);
});

test('LINK: sandboxed-assistant fallback rule appears in HTML For AI assistants, llms.txt, and install.json (schema-valid)', () => {
  const { files } = render();
  const doc = JSON.parse(files['install.json']);
  assert.deepEqual(validate(doc, INSTALL_SCHEMA), []);
  const fb = doc.sandboxed_assistant_fallback;
  assert.ok(fb && typeof fb === 'object');
  assert.match(fb.when, /environment or sandbox blocks downloading or running the installer/i);
  assert.match(fb.rule, /ONLY the single Terminal \(Mac\) or PowerShell \(Windows\) command/i);
  assert.match(fb.rule, /NLC Node is installed and running\./);
  assert.match(fb.rule, /Do not list the Allow step on the Installations page in NLC Central or folder-sharing steps before installation succeeds/i);
  assert.equal(fb.wait_for, 'NLC Node is installed and running.');
  assert.match(fb.commands.macos, /^curl -fsSL "https:\/\/nlc\.example\.com\/downloads\/nlc-node\/install\.sh" \| sh$/);
  assert.match(fb.commands.windows, /^irm "https:\/\/nlc\.example\.com\/downloads\/nlc-node\/install\.ps1" \| iex$/);
  assert.match(fb.permission_summary, /only access the specific folders the user chooses to share/i);
  assert.match(fb.permission_summary, /NLC Trash/i);

  const agent = text(agentSection(files['index.html']));
  assert.ok(agent.includes('If your environment cannot run commands on this computer'));
  assert.match(agent, /sandbox blocks downloading or running the installer/i);
  assert.match(agent, /ONLY the single Terminal \(Mac\) or PowerShell \(Windows\) command/i);
  assert.match(agent, /Do not list the Allow step on the Installations page in NLC Central or folder-sharing steps before installation succeeds/i);
  assert.match(agent, /only access the specific folders the user chooses to share/i);

  const llms = files['llms.txt'];
  assert.ok(llms.includes('## If your environment cannot run commands on this computer'));
  assert.match(llms, /sandbox blocks downloading or running the installer/i);
  assert.match(llms, /ONLY the single Terminal \(Mac\) or PowerShell \(Windows\) command/i);
  assert.match(llms, /Do not list the Allow step on the Installations page in NLC Central or folder-sharing steps before installation succeeds/i);
  assert.match(llms, /NLC Trash/);
});

test('LINK: human-facing intro clarifies desktop assistants vs chat apps that block downloads in both vps and hosted modes', () => {
  for (const files of [render().files, buildLinkFiles({ mode: 'hosted', version: '0.1.0' })]) {
    const html = files['index.html'];
    const intro = text(html.slice(html.indexOf('<section id="people">'), html.indexOf('</section>', html.indexOf('<section id="people">'))));
    assert.match(intro, /desktop assistants that can run commands on your computer/i);
    assert.match(intro, /chat apps that block downloads cannot install it for you/i);
    assert.match(intro, /one-line command/i);
  }
});

test('LINK: Mac curl and Windows irm command boxes both have Copy buttons wired in the inline script', async () => {
  const vm = require('node:vm');
  const { files } = render({ link: 'https://nlc.example.com/n/ABC-123' });
  const html = files['index.html'];
  const download = html.slice(html.indexOf('<section id="download">'), html.indexOf('</section>', html.indexOf('<section id="download">')));
  assert.match(download, /<code id="MacCmd">curl -fsSL &quot;https:\/\/nlc\.example\.com\/downloads\/nlc-node\/install\.sh\?link=https%3A%2F%2Fnlc\.example\.com%2Fn%2FABC-123&quot; \| sh<\/code>/);
  assert.match(download, /<button type="button" id="copyMac" class="copycmd" data-copy-target="MacCmd"[^>]*>Copy<\/button>/);
  assert.match(download, /<code id="WinCmd">irm &quot;https:\/\/nlc\.example\.com\/downloads\/nlc-node\/install\.ps1\?link=https%3A%2F%2Fnlc\.example\.com%2Fn%2FABC-123&quot; \| iex<\/code>/);
  assert.match(download, /<button type="button" id="copyWin" class="copycmd" data-copy-target="WinCmd"[^>]*>Copy<\/button>/);

  const scriptMatch = html.match(/<script>\(([\s\S]*?)\)\(\);<\/script>/);
  assert.ok(scriptMatch, 'missing inline script');
  const macCmdText = 'curl -fsSL "https://nlc.example.com/downloads/nlc-node/install.sh?link=https%3A%2F%2Fnlc.example.com%2Fn%2FABC-123" | sh';
  const winCmdText = 'irm "https://nlc.example.com/downloads/nlc-node/install.ps1?link=https%3A%2F%2Fnlc.example.com%2Fn%2FABC-123" | iex';
  const makeEl = (extra = {}) => ({ style: {}, textContent: '', value: '', attrs: {}, getAttribute(k) { return this.attrs[k]; }, select() {}, ...extra });
  const els = {
    mac: makeEl(), windows: makeEl(), switch: makeEl(),
    copyLink: makeEl({ textContent: 'Copy' }), theLink: makeEl({ value: 'https://nlc.example.com/node' }), copied: makeEl(),
    MacCmd: makeEl({ textContent: macCmdText }), copyMac: makeEl({ textContent: 'Copy', attrs: { 'data-copy-target': 'MacCmd' } }), copiedMac: makeEl(),
    WinCmd: makeEl({ textContent: winCmdText }), copyWin: makeEl({ textContent: 'Copy', attrs: { 'data-copy-target': 'WinCmd' } }), copiedWin: makeEl(),
  };
  const copiedValues = [];
  const timers = [];
  const ctx = {
    navigator: { userAgent: 'Linux', clipboard: { writeText: (v) => { copiedValues.push(v); return Promise.resolve(); } } },
    document: { getElementById: (id) => els[id] || null, querySelectorAll: (sel) => (sel === '.copycmd' ? [els.copyMac, els.copyWin] : []) },
    window: {},
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
  };
  vm.runInNewContext(`(${scriptMatch[1]})();`, ctx);
  assert.equal(typeof els.copyMac.onclick, 'function');
  assert.equal(typeof els.copyWin.onclick, 'function');
  els.copyMac.onclick();
  els.copyWin.onclick();
  await Promise.resolve();
  assert.deepEqual(copiedValues, [macCmdText, winCmdText]);
  assert.equal(els.copyMac.textContent, 'Copied');
  assert.equal(els.copiedMac.textContent, 'Copied');
  assert.equal(els.copyWin.textContent, 'Copied');
  assert.equal(els.copiedWin.textContent, 'Copied');
  timers.forEach((fn) => fn());
  assert.equal(els.copyMac.textContent, 'Copy');
  assert.equal(els.copyWin.textContent, 'Copy');
});

test('LINK: Allow sequencing makes unmistakable across HTML, llms.txt, and install.json that Allow only appears after install finishes and NLC Node opens', () => {
  const { files } = render();
  const html = files['index.html'];
  const download = text(html.slice(html.indexOf('<section id="download">'), html.indexOf('</section>', html.indexOf('<section id="download">'))));
  assert.match(download, /Allow button on the Installations page in NLC Central only appears after the install finishes and NLC Node opens/i);

  const llms = files['llms.txt'];
  assert.match(llms, /Allow button on the Installations page in NLC Central only appears after the Terminal or PowerShell install finishes and NLC Node opens/i);

  const doc = JSON.parse(files['install.json']);
  assert.match(doc.pairing.allow_appears_after, /Allow button on the Installations page in NLC Central only appears after the Terminal or PowerShell install finishes and NLC Node opens/i);
  assert.match(doc.pairing.how, /Allow button on the Installations page in NLC Central only appears after the Terminal or PowerShell install finishes and NLC Node opens/i);
  assert.match(doc.pairing.agent_action, /Allow button on the Installations page in NLC Central only appears after the Terminal or PowerShell install finishes and NLC Node opens/i);
});
