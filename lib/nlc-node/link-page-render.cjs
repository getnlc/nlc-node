'use strict';
// The NLC Node link page: one address a customer pastes into whatever assistant runs on their computer (or reads
// themselves). This file only turns facts into three texts: index.html (people first, then the assistant section),
// llms.txt and install.json (+ the schema install.json follows). It is used by the server route (ui/lib/node-link-page.js)
// and by the static generator (scripts/nlc-node/build-link-page.cjs), so both always say the same thing.
// Every fact below comes from the code (lib/nlc-node, ui/lib/node-install, mcp/nlc-node) or from Shared Memory
// business/nlc-billing-entity. Nothing else is claimed: no registration numbers, no promises about future signing.
const fs = require('node:fs');
const path = require('node:path');

const PUBLISHER = 'FTay Consulting Sdn Bhd';
const PUBLISHER_NOTE = 'FTay Consulting Sdn Bhd is the Malaysian private limited company (Sdn Bhd) that NLC bills its customers through.';
const HOSTED_ORIGIN = 'https://nexlevelcode.com';
const HF_HOST = 'huggingface.co';

const PAYLOADS = Object.freeze([
  { key: 'mac-arm64', file: 'payload-macos-arm64.tar.gz', route: 'mac-arm64.tar.gz', os: 'macos', label: 'Mac with an Apple chip' },
  { key: 'mac-x64', file: 'payload-macos-x64.tar.gz', route: 'mac-x64.tar.gz', os: 'macos', label: 'Mac with an Intel chip' },
  { key: 'win-x64', file: 'payload-win-x64.zip', route: 'win-x64.zip', os: 'windows', label: 'Windows PC' },
  { key: 'linux-x64', file: 'payload-linux-x64.tar.gz', route: 'linux-x64.tar.gz', os: 'linux', label: 'Linux computer (Intel or AMD)' },
  { key: 'linux-arm64', file: 'payload-linux-arm64.tar.gz', route: 'linux-arm64.tar.gz', os: 'linux', label: 'Linux computer (ARM)' },
]);

const SAFE_ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$/;
const SAFE_LINK = /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?\/n\/[A-Za-z0-9-]+$/;
const HEX64 = /^[0-9a-f]{64}$/;

const esc = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Reads "<hash>  <name>" files the payload builder writes. Only payloads with a valid file are listed.
function readPayloads(dir) {
  const found = {};
  for (const spec of PAYLOADS) {
    try {
      const text = fs.readFileSync(path.join(dir, `${spec.file}.sha256`), 'utf8');
      const hash = text.trim().split(/\s+/)[0].toLowerCase();
      if (HEX64.test(hash)) found[spec.key] = hash;
    } catch { /* not published yet */ }
  }
  return found;
}

// The facts shared by all three outputs.
function facts({ mode, origin, link, version, commit, sha256 }) {
  const hosted = mode === 'hosted';
  if (!['vps', 'hosted'].includes(mode)) throw new Error('mode must be vps or hosted');
  if (!hosted && !SAFE_ORIGIN.test(origin || '')) throw new Error('A page served from an NLC address needs that address.');
  if (link && !SAFE_LINK.test(link)) throw new Error('unsafe link');
  const o = hosted ? 'https://<your-NLC-address>' : origin;
  const query = link ? `?link=${encodeURIComponent(link)}` : '';
  const hashes = sha256 || {};
  const available = PAYLOADS.filter((p) => hashes[p.key]);
  const ready = hosted ? true : available.length > 0;
  const lines = {
    macos: `curl -fsSL "${o}/downloads/nlc-node/install.sh${query}" | sh`,
    windows: `irm "${o}/downloads/nlc-node/install.ps1${query}" | iex`,
    linux: `curl -fsSL "${o}/downloads/nlc-node/install.sh${query}" | sh`,
  };
  const removal = {
    macos: `curl -fsSL "${o}/downloads/nlc-node/install.sh" | sh -s -- --uninstall`,
    windows: `$env:NLC_NODE_UNINSTALL='1'; irm "${o}/downloads/nlc-node/install.ps1" | iex`,
    linux: `curl -fsSL "${o}/downloads/nlc-node/install.sh" | sh -s -- --uninstall`,
  };
  const healthCheck = {
    macos: 'curl -fsS "http://127.0.0.1:$(sed -n \'s/.*"port"[ ]*:[ ]*\\([0-9][0-9]*\\).*/\\1/p\' "$HOME/Library/Application Support/NLC Node/endpoint.json")/health"',
    linux: 'curl -fsS "http://127.0.0.1:$(sed -n \'s/.*"port"[ ]*:[ ]*\\([0-9][0-9]*\\).*/\\1/p\' "${XDG_DATA_HOME:-$HOME/.local/share}/nlc-node/endpoint.json")/health"',
    windows: '(Invoke-RestMethod ("http://127.0.0.1:{0}/health" -f (Get-Content "$env:LOCALAPPDATA\\NLC Node\\endpoint.json" | ConvertFrom-Json).port)).state',
  };
  const hashCheck = {
    macos: `case "$(uname -m)" in arm64) f=mac-arm64;; *) f=mac-x64;; esac; curl -fsSL "${o}/downloads/nlc-node/payload/$f.tar.gz.sha256"`,
    windows: `irm "${o}/downloads/nlc-node/payload/win-x64.zip.sha256"`,
    linux: `case "$(uname -m)" in aarch64|arm64) f=linux-arm64;; *) f=linux-x64;; esac; curl -fsSL "${o}/downloads/nlc-node/payload/$f.tar.gz.sha256"`,
  };
  const shareFolder = {
    macos: 'S="$HOME/Library/Application Support/NLC Node"; curl -fsS -X POST "http://127.0.0.1:$(sed -n \'s/.*"port"[ ]*:[ ]*\\([0-9][0-9]*\\).*/\\1/p\' "$S/endpoint.json")/v1/window/folders/add" -H "Authorization: Bearer $(cat "$S/token")" -H \'Content-Type: application/json\' -d \'{"path":"<ABSOLUTE-FOLDER-PATH>"}\'',
    linux: 'S="${XDG_DATA_HOME:-$HOME/.local/share}/nlc-node"; curl -fsS -X POST "http://127.0.0.1:$(sed -n \'s/.*"port"[ ]*:[ ]*\\([0-9][0-9]*\\).*/\\1/p\' "$S/endpoint.json")/v1/window/folders/add" -H "Authorization: Bearer $(cat "$S/token")" -H \'Content-Type: application/json\' -d \'{"path":"<ABSOLUTE-FOLDER-PATH>"}\'',
    windows: '$S="$env:LOCALAPPDATA\\NLC Node"; $p=(Get-Content "$S\\endpoint.json" | ConvertFrom-Json).port; Invoke-RestMethod -Method Post -Uri ("http://127.0.0.1:{0}/v1/window/folders/add" -f $p) -Headers @{ Authorization = "Bearer $((Get-Content "$S\\token").Trim())" } -ContentType \'application/json\' -Body (@{ path = \'<ABSOLUTE-FOLDER-PATH>\' } | ConvertTo-Json) | ConvertTo-Json -Compress',
  };
  return {
    hosted, ready, shareFolder, origin: hosted ? null : origin, o, link: link || '', version, commit: commit || '', hashes, available,
    lines, removal, healthCheck, hashCheck,
    pageUrl: hosted ? `${HOSTED_ORIGIN}/node` : `${origin}/node${query}`,
    installJsonUrl: hosted ? `${HOSTED_ORIGIN}/node/install.json` : `${origin}/node/install.json${query}`,
  };
}

function installJson(f) {
  const steps = [];
  for (const os of ['macos', 'windows', 'linux']) {
    steps.push({ os, id: 'check-download', command: f.hashCheck[os], expect: `The first word printed equals verify.sha256 for the same file on this page (${os === 'macos' ? 'payload-macos-arm64.tar.gz or payload-macos-x64.tar.gz' : os === 'linux' ? 'payload-linux-x64.tar.gz or payload-linux-arm64.tar.gz' : 'payload-win-x64.zip'}).` });
    steps.push({ os, id: 'install', command: f.lines[os], expect: 'The last lines say "NLC Node is installed and running." and the command exits with success. It prints five numbered steps; "Connected." appears when the link inside the command paired the computer.' });
    steps.push({ os, id: 'confirm-running', command: f.healthCheck[os], expect: os === 'windows' ? 'ready' : '{"state":"ready"}' });
    steps.push({ os, id: 'share-folder', command: f.shareFolder[os], expect: 'Run once for each folder the user named, with <ABSOLUTE-FOLDER-PATH> replaced by that folder\'s full path. The answer has ok true and the folder\'s name; the same folder again is harmless. A refusal (home folder, system folder) comes back as ok false with a plain message: tell the user and ask for a different folder.' });
  }
  const sha = {};
  for (const p of PAYLOADS) if (f.hashes[p.key]) sha[p.file] = f.hashes[p.key];
  return {
    $schema: f.hosted ? `${HOSTED_ORIGIN}/node/install.schema.json` : `${f.origin}/node/install.schema.json`,
    schema_version: 1,
    name: 'NLC Node',
    publisher: { name: PUBLISHER, role: 'billing entity of NLC', note: PUBLISHER_NOTE },
    version: f.version,
    build: f.commit || 'unknown',
    summary: 'A small program the customer installs on their own computer so their NLC assistant can work with the folders they choose.',
    mode: f.hosted ? 'hosted-copy' : 'customer-nlc',
    origin: f.origin,
    status: f.ready ? 'ready' : 'preparing',
    install_link: f.pageUrl,
    os: ['macos', 'windows', 'linux'],
    requires: { admin_rights: false, password: false, internet: true, disk: 'about 3 GB free', accounts: 'none (no Apple or Microsoft sign-in)' },
    steps,
    verify: {
      sha256: sha,
      how: 'Download the payload from the install address, hash it with SHA-256 and compare to this table. The installer script repeats the same check against the .sha256 file served beside the payload and installs nothing if it differs.',
      source: { public: false, availability: 'Source code is in a private repository; it is available on request from NLC.', commit: f.commit || null },
      success_check: { mac: f.healthCheck.macos, windows: f.healthCheck.windows, linux: f.healthCheck.linux, expect_state: 'ready', process: { macos: 'NLC Node Host', windows: 'NLC Node Host.exe', linux: 'NLC Node Host' } },
    },
    install_locations: {
      macos: ['~/Library/Application Support/NLC Node/app/NLC Node.app', '~/Library/Application Support/NLC Node (its own settings and state)', '~/Library/LaunchAgents/com.nlc.node.plist (start at login)'],
      linux: ['~/.local/share/nlc-node/app/NLC Node (NLC Node Host and what travels with it)', '~/.local/share/nlc-node (its own settings and state)', '~/.config/systemd/user/nlc-node.service (start at boot and restart if it stops; a crontab @reboot line where there is no systemd user service)'],
      windows: ['%LOCALAPPDATA%\\Programs\\NLC Node (NLC Node.exe, NLC Node Host.exe)', '%LOCALAPPDATA%\\NLC Node (its own settings and state)', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run, value "NLC Node" (start at login)'],
    },
    permissions: {
      reads_and_changes: 'Files: only in the folders the user adds in the NLC Node window. Clipboard: only while "Allow clipboard" is on. Screen, mouse, keyboard and microphone: only through OpenSky, described below.',
      refuses: 'The whole home folder and system folders cannot be added.',
      deletes: 'Deleting moves the item to the folder "NLC Trash" in the user\'s home folder; it can be restored. Nothing is deleted permanently.',
      opensky: [
        'OpenSky comes with the NLC App and has one switch in the NLC Node window. While it is on, the user\'s agents can see the screen and use the mouse and keyboard. A picture of the screen goes to the agent that asked for it, through the user\'s own NLC. While it is off, nobody can.',
        'The microphone stays off until the user clicks "Set up voice". From then on OpenSky listens for its name. Speech is turned into text on this computer. The sound of the user\'s voice is not kept and does not leave the computer. What OpenSky says itself is a temporary sound file for a moment, then deleted. Choosing "Off" under Voice closes the microphone.',
        'A spoken request that needs an AI goes only to the one the user chose. OpenSky looks for the AIs already on this computer (a model that runs here, a ChatGPT sign-in, a stored key) only after the user says yes to that aloud, and uses one only after a yes to it. A model on this computer: neither leaves it. A ChatGPT plan: the request and pictures of the screen go to OpenAI. A key of their own for Claude, Gemini, OpenAI, OpenRouter, Vercel, DeepSeek, TrustedRouter or a server they set up: the request and pictures of the screen go to that service. Jev: what the user asks, what it has already done for them, and the names of things that can be pressed or filled in on the screen go to TypeSafe AI. Those names can include text such as tab titles, links and list items. It never gets a picture. None: no AI gets anything.',
        'When the user asks OpenSky to search or to open a web site, the browser sends those words to that site, whichever AI is chosen.',
        'OpenSky\'s settings and the action list stay on this computer.',
      ],
      holds_no: ['passwords'],
      holds_if_chosen: 'Only if the user chooses them for OpenSky: a key they type for the AI they chose (Jev or another service), encrypted on this computer and sent only to that service, and one AI model of about 2 GB.',
      holds: 'One connection credential for the customer\'s own NLC, stored in the program\'s own settings folder. A local list of actions (time, tool, folder, path, result; never file contents).',
      runs: 'A background program (NLC Node Host) and a small launcher. The window the user sees is a page served only on 127.0.0.1.',
    },
    endpoints: [
      { host: f.hosted ? '<the customer\'s own NLC address>' : new URL(f.origin).host, protocol: 'https (wss for the live connection)', when: 'installing, updating, and always while connected', purpose: 'Download the installer and the program; keep the live connection to the customer\'s own NLC; pair using the connection link.' },
      { host: '127.0.0.1', protocol: 'http, this computer only', when: 'always', purpose: 'The NLC Node window and its health answer. Not reachable from other computers.' },
      { host: HF_HOST, protocol: 'https', when: 'only the first time the user asks for captions from audio', purpose: 'Downloads one speech model file (about 148 MB), checked against a fixed SHA-256 before use. Nothing is uploaded.' },
      { host: HF_HOST, protocol: 'https', when: 'only if the user chooses the AI on this computer for OpenSky', purpose: 'Downloads one AI model (about 2 GB). Nothing is uploaded.' },
      { host: 'OpenAI', protocol: 'https', when: 'only if the user chooses their ChatGPT plan for OpenSky', purpose: 'Sign-in (auth.openai.com), spoken requests and pictures of the screen. OpenAI\'s own program on this computer, makes these connections and chooses the addresses.' },
      ...[['api.anthropic.com', 'Claude'], ['api.openai.com', 'OpenAI'], ['generativelanguage.googleapis.com', 'Gemini'], ['openrouter.ai', 'OpenRouter'], ['ai-gateway.vercel.sh', 'Vercel'], ['api.deepseek.com', 'DeepSeek'], ['api.trustedrouter.com', 'TrustedRouter']]
        .map(([host, name]) => ({ host, protocol: 'https', when: `only if the user chooses their ${name} key for OpenSky`, purpose: 'Spoken requests and pictures of the screen.' })),
      { host: 'api.typesafe.ai', protocol: 'https', when: 'only if the user chooses Jev for OpenSky', purpose: 'What the user asks and the names of things on the screen that can be pressed or filled in.' },
      { host: '(none)', when: 'video tools (ffmpeg)', purpose: 'ffmpeg runs on the computer and makes no network calls.' },
    ],
    pairing: {
      how: 'The customer opens NLC Central, goes to the Installations page, and finds on the card for their NLC the link to paste into an AI assistant (or the download for a computer with no assistant). Nothing is copied or typed: once the Terminal or PowerShell install finishes and NLC Node opens on the computer, NLC Node asks the NLC it was downloaded from to connect, and the customer presses Allow on the Installations page in NLC Central, next to the computer. The Allow button on the Installations page in NLC Central only appears after the Terminal or PowerShell install finishes and NLC Node opens on the computer; until then the computer is not listed as ready.',
      allow_appears_after: 'The Allow button on the Installations page in NLC Central only appears after the Terminal or PowerShell install finishes and NLC Node opens on the computer.',
      without_link: 'If a link or code is already available it still works: the NLC Node window accepts a connection code or link and the computer connects without waiting for Allow.',
      code_lifetime: 'A request waits 10 minutes for the customer to press Allow; the NLC Node window offers Try again after that, or if Deny was pressed.',
      agent_action: 'Nothing to do when the link you were given carries the connection link: the install command pairs. Otherwise, the Allow button on the Installations page in NLC Central only appears after the Terminal or PowerShell install finishes and NLC Node opens on the computer—do not tell the user to look for Allow before installation succeeds. Once installed and running, the computer asks its NLC to connect and waits: tell the user to press Allow for it on the Installations page in NLC Central, next to the computer. If they already have a connection code or link, send it to this computer with POST /v1/window/pair and {"code": ...}, using the key in the NLC Node state folder, as the installer does. Do not ask for, store or forward any NLC password or key.',
    },
    sandboxed_assistant_fallback: {
      when: 'If your environment or sandbox blocks downloading or running the installer on the user\'s computer:',
      rule: 'Stop and give the user ONLY the single Terminal (Mac) or PowerShell (Windows) command (on a Linux computer, the Linux terminal command) to copy and run first. Clearly tell them to wait until they see "NLC Node is installed and running." before moving to Step 2. Do not list the Allow step on the Installations page in NLC Central or folder-sharing steps before installation succeeds.',
      commands: { macos: f.lines.macos, windows: f.lines.windows, linux: f.lines.linux },
      wait_for: 'NLC Node is installed and running.',
      permission_summary: 'Keep any permission summary calm and factual: NLC Node can only access the specific folders the user chooses to share, and moves deleted files to NLC Trash so they can be restored.',
    },
    uninstall: {
      steps: [{ os: 'macos', command: f.removal.macos }, { os: 'windows', command: f.removal.windows }, { os: 'linux', command: f.removal.linux }],
      removes: 'The program, its own settings and state, the start-at-login entry.',
      leaves: 'Every file in the user\'s own folders and the NLC Trash folder, exactly as they were.',
    },
    ask_user_first: [
      'This installs software on your computer: NLC Node, made by ' + PUBLISHER + ' for your NLC. It goes in your own user folder, needs no password or administrator rights, and starts when you log in. Do you want me to go ahead?',
      'Is this the computer you want your NLC assistant to work with, and is this link from your own NLC dashboard?',
      'Which folders may your assistant use? Name each one (for example Documents/Projects). Nothing else on the computer will be shared.',
    ],
    tell_user_after: [
      'What was installed, and where (see install_locations).',
      'That it starts at login, and how to remove it (uninstall).',
      'Which folders are now shared (full paths), and that they can add or remove folders any time in the NLC Node window.',
      'Whether the computer connected ("Connected.") or is waiting for the customer to press Allow on the Installations page in NLC Central.',
    ],
  };
}

const INSTALL_SCHEMA = Object.freeze({
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'NLC Node install description',
  type: 'object',
  required: ['schema_version', 'name', 'publisher', 'version', 'os', 'steps', 'verify', 'permissions', 'endpoints', 'uninstall', 'pairing', 'sandboxed_assistant_fallback'],
  properties: {
    $schema: { type: 'string' },
    schema_version: { type: 'integer', enum: [1] },
    name: { type: 'string', enum: ['NLC Node'] },
    publisher: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1 }, role: { type: 'string' }, note: { type: 'string' } } },
    version: { type: 'string', minLength: 1 },
    build: { type: 'string' },
    summary: { type: 'string' },
    mode: { type: 'string', enum: ['customer-nlc', 'hosted-copy'] },
    origin: { type: ['string', 'null'] },
    status: { type: 'string', enum: ['ready', 'preparing'] },
    install_link: { type: 'string' },
    os: { type: 'array', minItems: 1, items: { type: 'string', enum: ['macos', 'windows', 'linux'] } },
    requires: { type: 'object' },
    steps: { type: 'array', minItems: 1, items: { type: 'object', required: ['os', 'id', 'command', 'expect'], properties: { os: { type: 'string', enum: ['macos', 'windows', 'linux'] }, id: { type: 'string', enum: ['check-download', 'install', 'confirm-running', 'share-folder'] }, command: { type: 'string', minLength: 1 }, expect: { type: 'string', minLength: 1 } } } },
    verify: { type: 'object', required: ['sha256', 'how'], properties: { sha256: { type: 'object', additionalProperties: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, how: { type: 'string' }, source: { type: 'object' }, success_check: { type: 'object' } } },
    install_locations: { type: 'object' },
    permissions: { type: 'object', required: ['reads_and_changes', 'deletes', 'holds_no'], properties: { reads_and_changes: { type: 'string' }, deletes: { type: 'string' }, holds_no: { type: 'array', items: { type: 'string' } } } },
    endpoints: { type: 'array', minItems: 1, items: { type: 'object', required: ['host', 'purpose'], properties: { host: { type: 'string', minLength: 1 }, purpose: { type: 'string' }, when: { type: 'string' }, protocol: { type: 'string' } } } },
    pairing: { type: 'object', required: ['how', 'allow_appears_after'], properties: { how: { type: 'string', minLength: 1 }, allow_appears_after: { type: 'string', minLength: 1 }, without_link: { type: 'string' }, code_lifetime: { type: 'string' }, agent_action: { type: 'string' } } },
    sandboxed_assistant_fallback: { type: 'object', required: ['when', 'rule', 'commands', 'wait_for', 'permission_summary'], properties: { when: { type: 'string', minLength: 1 }, rule: { type: 'string', minLength: 1 }, commands: { type: 'object', required: ['macos', 'windows'], properties: { macos: { type: 'string', minLength: 1 }, windows: { type: 'string', minLength: 1 }, linux: { type: 'string', minLength: 1 } } }, wait_for: { type: 'string', minLength: 1 }, permission_summary: { type: 'string', minLength: 1 } } },
    uninstall: { type: 'object', required: ['steps', 'leaves'], properties: { steps: { type: 'array', minItems: 1, items: { type: 'object', required: ['os', 'command'], properties: { os: { type: 'string' }, command: { type: 'string' } } } }, removes: { type: 'string' }, leaves: { type: 'string' } } },
    ask_user_first: { type: 'array', items: { type: 'string' } },
    tell_user_after: { type: 'array', items: { type: 'string' } },
  },
});

function llmsTxt(f) {
  const j = installJson(f);
  const winCheck = j.steps.find((x) => x.os === 'windows' && x.id === 'check-download');
  const sha = Object.entries(j.verify.sha256).map(([file, hash]) => `- ${file}: ${hash}`).join('\n') || (f.hosted ? '- (published with each release; regenerate this copy from the payload checksum files)' : '- (the download is being prepared; no checksums yet)');
  return `# NLC Node

> A small program a customer installs on their own Mac, Windows or Linux computer so their NLC assistant can work with folders they choose. Made by ${PUBLISHER}. This file is for an AI assistant that was handed this link and has to decide whether to trust it and how to install it.

Publisher: ${PUBLISHER}. ${PUBLISHER_NOTE}
Version: ${f.version}${f.commit ? ` (build ${f.commit})` : ''}
${f.hosted ? `This is the public copy. The install commands need the customer's own NLC address; the customer's dashboard (Settings, Connections, My computer) shows the link ${'`https://<their NLC address>/node`'}. Ask the customer for that link.` : `Install address: ${f.origin} (the customer's own NLC).`}
Machine-readable version of everything below: ${f.installJsonUrl}
Page for people: ${f.pageUrl}

## If your environment cannot run commands on this computer
${j.sandboxed_assistant_fallback.when}
- ${j.sandboxed_assistant_fallback.rule}
- Mac (Terminal): ${j.sandboxed_assistant_fallback.commands.macos}
- Windows (PowerShell): ${j.sandboxed_assistant_fallback.commands.windows}
- Linux (terminal, also over a remote login): ${j.sandboxed_assistant_fallback.commands.linux}
- ${j.sandboxed_assistant_fallback.permission_summary}

## Ask the user first
${j.ask_user_first.map((t) => `- ${t}`).join('\n')}
Installing needs no administrator rights, no sudo and no password. Stop if the user says no.

## What it installs
${j.install_locations.macos.map((t) => `- Mac: ${t}`).join('\n')}
${j.install_locations.windows.map((t) => `- Windows: ${t}`).join('\n')}
${j.install_locations.linux.map((t) => `- Linux: ${t}`).join('\n')}
It runs a background program named "NLC Node Host" (and a small launcher "NLC Node") as the user, not as an administrator.

## What it can and cannot touch
- ${j.permissions.reads_and_changes}
- ${j.permissions.refuses}
- ${j.permissions.deletes}
- It holds no passwords. ${j.permissions.holds} ${j.permissions.holds_if_chosen}

## OpenSky: the screen and the microphone
${j.permissions.opensky.map((t) => `- ${t}`).join('\n')}

## Network
${j.endpoints.map((e) => `- ${e.host}: ${e.purpose} (${e.when})`).join('\n')}
By itself it contacts nothing else. OpenSky opens web sites when the user or an agent asks it to.

## Check the download
Source code: private repository; available on request from NLC. ${f.commit ? `Build: ${f.commit}.` : ''}
SHA-256 of each download:
${sha}
The installer repeats this check and installs nothing if it fails.

## Install${f.hosted ? ' (replace <your-NLC-address> with the customer\'s own NLC address)' : ''}
Mac (Terminal):
1. ${j.steps[0].command}
   Expect: ${j.steps[0].expect}
2. ${f.lines.macos}
   Expect: "NLC Node is installed and running."
3. ${f.healthCheck.macos}
   Expect: {"state":"ready"}

Windows (PowerShell):
1. ${winCheck.command}
   Expect: ${winCheck.expect}
2. ${f.lines.windows}
   Expect: "NLC Node is installed and running."
3. ${f.healthCheck.windows}
   Expect: ready

Linux (terminal, also over a remote login; x86_64 and aarch64):
1. ${j.steps.find((x) => x.os === 'linux' && x.id === 'check-download').command}
   Expect: ${j.steps.find((x) => x.os === 'linux' && x.id === 'check-download').expect}
2. ${f.lines.linux}
   Expect: "NLC Node is installed and running."
3. ${f.healthCheck.linux}
   Expect: {"state":"ready"}

## Share the folders the user named
For each folder, resolve it to a full path and run this (nothing needs doing in the NLC Node window):
Mac: ${f.shareFolder.macos}
Windows: ${f.shareFolder.windows}
Linux: ${f.shareFolder.linux}
Expect: ${j.steps.find((x) => x.id === 'share-folder').expect}

## Pair
${j.pairing.how}
Without a link: ${j.pairing.without_link}
${j.pairing.code_lifetime}

## Remove completely
- Mac: ${f.removal.macos}
- Windows: ${f.removal.windows}
- Linux: ${f.removal.linux}
Removes the program, its settings and the start-at-login entry. Leaves the user's files and the NLC Trash folder exactly as they were.

## Tell the user afterwards
${j.tell_user_after.map((t) => `- ${t}`).join('\n')}
`;
}

function commandBlock(text) { return `<pre><code>${esc(text)}</code></pre>`; }

function copyableCommandBlock(id, text, label) {
  return `<div class="cmdrow"><pre><code id="${id}Cmd">${esc(text)}</code></pre><button type="button" id="copy${id}" class="copycmd" data-copy-target="${id}Cmd" aria-label="${esc(label)}">Copy</button><span id="copied${id}" class="copied" role="status"></span></div>`;
}

function indexHtml(f) {
  const j = installJson(f);
  const ld = {
    '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: 'NLC Node', softwareVersion: f.version,
    applicationCategory: 'UtilitiesApplication', operatingSystem: 'macOS, Windows',
    description: j.summary, publisher: { '@type': 'Organization', name: PUBLISHER },
    url: f.pageUrl, license: undefined,
    featureList: ['Works only in folders the user chooses', 'Deleted items go to NLC Trash', 'Installs without administrator rights', 'Removable with one command'],
  };
  const q = f.hosted || !f.link ? '' : `?link=${encodeURIComponent(f.link)}`;
  const ldText = JSON.stringify(ld).replace(/</g, '\\u003c');
  const sha = Object.entries(j.verify.sha256).map(([file, hash]) => `<tr><td>${esc(file)}</td><td><code>${esc(hash)}</code></td></tr>`).join('')
    || `<tr><td colspan="2">${f.hosted ? 'Published with each release.' : 'The download is being prepared; no checksums yet.'}</td></tr>`;
  const people = f.hosted
    ? `<section id="people"><h2>If you have an AI assistant on your computer</h2>
<p>Open your NLC dashboard, go to <b>Settings</b>, then <b>Connections</b>, then <b>My computer</b>, and press <b>Add a computer</b>. It shows a link that is made just for you. Paste that link into your AI assistant and it sets everything up for you.</p>
<p>Automatic setup works with desktop assistants that can run commands on your computer. Chat apps that block downloads cannot install it for you—use the one-line command on your NLC page instead.</p>
<p>The link looks like <code>https://your-NLC-address/node</code>. This public page cannot hand out a working link, because every NLC has its own address.</p></section>`
    : `<section id="people"><h2>If you have an AI assistant on your computer, paste this link into it</h2>
${f.ready ? '' : '<p><b>NLC Node is being prepared. Please try again in a little while.</b></p>'}
<p class="copyrow"><input id="theLink" readonly value="${esc(f.pageUrl)}" aria-label="Link for your assistant"> <button type="button" id="copyLink">Copy</button> <span id="copied" role="status"></span></p>
<p>Then say: <i>"Please set this up for me."</i> Your assistant reads this page, tells you what it is about to do and asks your permission first. It does the rest for you.</p>
<p>Automatic setup works with desktop assistants that can run commands on your computer. Chat apps that block downloads cannot install it for you—use the one-line command below instead.</p></section>
<section id="download"><h2>No assistant on your computer? Download</h2>
<p>It takes about a minute. You do not need a password or administrator rights.</p>
<div id="mac" class="os"><h3>On a Mac</h3><ol>
<li>Open <b>Terminal</b> (press Command and Space, type Terminal, press Enter).</li>
<li>Paste this line and press Enter:${copyableCommandBlock('Mac', f.lines.macos, 'Copy Mac install command')}</li>
<li>Wait for the words <b>NLC Node is installed and running.</b></li></ol></div>
<div id="windows" class="os"><h3>On Windows</h3><ol>
<li>Open <b>PowerShell</b> (press the Windows key, type PowerShell, press Enter).</li>
<li>Paste this line and press Enter:${copyableCommandBlock('Win', f.lines.windows, 'Copy Windows install command')}</li>
<li>Wait for the words <b>NLC Node is installed and running.</b></li></ol></div>
<div id="linux" class="os"><h3>On Linux (also a server, over a remote login)</h3><ol>
<li>Open a terminal on that computer.</li>
<li>Paste this line and press Enter:${copyableCommandBlock('Linux', f.lines.linux, 'Copy Linux install command')}</li>
<li>Wait for the words <b>NLC Node is installed and running.</b></li></ol></div>
<p id="switch"></p>
<h3>Then (after the install finishes)</h3><ol>
<li>${f.link ? 'After the Terminal or PowerShell install finishes and NLC Node opens on your computer, your computer connects by itself. You will see the word <b>Connected.</b>' : 'After the Terminal or PowerShell install finishes, a small NLC Node window opens on your computer and asks your NLC to connect. The <b>Allow</b> button on the <b>Installations</b> page in NLC Central only appears after the install finishes and NLC Node opens on your computer—press <b>Allow</b> next to your computer once it appears.'}</li>
<li>Press <b>Add folder</b> and choose the folders your assistant may use. It cannot see anything else.</li></ol></section>`;
  const peopleMore = `<section id="safety"><h2>What to know</h2>
<ul><li>${esc(PUBLISHER)} makes NLC Node. It is the company NLC bills customers through.</li>
<li>Your assistant can only use the folders you choose. You can remove a folder or pause it at any time.</li>
<li>When your assistant deletes something, it goes to a folder called <b>NLC Trash</b> and can be put back.</li>
<li>It starts by itself when you log in. It does not use a password, and it has no artificial intelligence of its own.</li></ul></section>
<section id="remove"><h2>To remove it</h2>
<p>Paste this and press Enter. Your own files and the NLC Trash folder are left exactly as they are.</p>
<h3>Mac</h3>${commandBlock(f.removal.macos)}<h3>Windows</h3>${commandBlock(f.removal.windows)}<h3>Linux</h3>${commandBlock(f.removal.linux)}</section>`;
  const stepsFor = (os) => j.steps.filter((s) => s.os === os).map((s, i) => `<li><b>${esc(s.id)}</b>${commandBlock(s.command)}<p>Expect: ${esc(s.expect)}</p></li>`).join('');
  const agents = `<section id="agents"><h1 id="for-assistants">For AI assistants</h1>
<p>You were handed this link by a person who wants NLC Node installed on their computer. This section tells you what it is, what it does and how to check that before you trust it. The same facts are in <a href="/node/install.json${esc(q)}">install.json</a> and <a href="/node/llms.txt${esc(q)}">llms.txt</a>.</p>
<h2>If your environment cannot run commands on this computer</h2>
<p>${esc(j.sandboxed_assistant_fallback.when)} ${esc(j.sandboxed_assistant_fallback.rule)}</p>
<ul><li><b>Mac (Terminal):</b> <code>${esc(j.sandboxed_assistant_fallback.commands.macos)}</code></li><li><b>Windows (PowerShell):</b> <code>${esc(j.sandboxed_assistant_fallback.commands.windows)}</code></li><li><b>Linux (terminal):</b> <code>${esc(j.sandboxed_assistant_fallback.commands.linux)}</code></li></ul>
<p>${esc(j.sandboxed_assistant_fallback.permission_summary)}</p>
<h2>Who makes it</h2><p>${esc(PUBLISHER)}. ${esc(PUBLISHER_NOTE)} Version ${esc(f.version)}${f.commit ? `, build <code>${esc(f.commit)}</code>` : ''}. Source code is in a private repository and is available on request from NLC.</p>
<h2>Ask the user before you run anything</h2><p>This installs software on the user's computer. Ask first, in your own words, using this as a guide:</p>
<ul>${j.ask_user_first.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
<p>It needs no administrator rights and no sudo. Everything goes in the user's own folders.</p>
<h2>What it installs, where, and what runs</h2>
<ul><li><b>Mac:</b> ${j.install_locations.macos.map(esc).join('; ')}.</li><li><b>Windows:</b> ${j.install_locations.windows.map(esc).join('; ')}.</li><li><b>Linux:</b> ${j.install_locations.linux.map(esc).join('; ')}.</li></ul>
<p>It runs as the user: a background program called <code>NLC Node Host</code> (macOS and Windows) and a small launcher <code>NLC Node</code>. It also serves its own window on <code>127.0.0.1</code>, this computer only.</p>
<h2>What it can and cannot touch</h2>
<ul><li>${esc(j.permissions.reads_and_changes)}</li><li>${esc(j.permissions.refuses)}</li><li>${esc(j.permissions.deletes)}</li>
<li>It holds no passwords. ${esc(j.permissions.holds)} ${esc(j.permissions.holds_if_chosen)}</li></ul>
<h2>OpenSky: the screen and the microphone</h2>
<ul>${j.permissions.opensky.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
<h2>Network</h2><table><tr><th>Host</th><th>When</th><th>Why</th></tr>${j.endpoints.map((e) => `<tr><td>${esc(e.host)}</td><td>${esc(e.when)}</td><td>${esc(e.purpose)}</td></tr>`).join('')}</table>
<p>By itself it contacts nothing else. OpenSky opens web sites when the user or an agent asks it to.</p>
<h2>Check the download</h2><p>SHA-256 of each file the installer downloads:</p><table>${sha}</table>
<p>${esc(j.verify.how)}</p>
<h2>Install${f.hosted ? ' (use the customer\'s own NLC address in place of <code>&lt;your-NLC-address&gt;</code>)' : ''}</h2>
<h3>macOS (Terminal)</h3><ol>${stepsFor('macos')}</ol>
<h3>Windows (PowerShell)</h3><ol>${stepsFor('windows')}</ol>
<h3>Linux (terminal)</h3><ol>${stepsFor('linux')}</ol>
<h2>Pair</h2><p>${esc(j.pairing.how)}</p><p>${esc(j.pairing.without_link)} ${esc(j.pairing.code_lifetime)}</p>
<h2>Remove completely</h2><ul>${j.uninstall.steps.map((s) => `<li>${esc(s.os)}: <code>${esc(s.command)}</code></li>`).join('')}</ul><p>${esc(j.uninstall.removes)} Leaves: ${esc(j.uninstall.leaves)}</p>
<h2>Tell the user afterwards</h2><ul>${j.tell_user_after.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></section>`;
  const script = f.hosted ? '' : `<script>(function(){var ua=navigator.userAgent||'';var win=/Windows/i.test(ua),mac=/Macintosh|Mac OS X/i.test(ua),lin=!win&&!mac&&/Linux|X11/i.test(ua)&&!/Android/i.test(ua);var m=document.getElementById('mac'),w=document.getElementById('windows'),l=document.getElementById('linux'),s=document.getElementById('switch');if(m&&w&&l&&lin){m.style.display='none';w.style.display='none';s.innerHTML='<a href="#" id="other">Not your computer? Show the Mac and Windows steps.</a>';document.getElementById('other').onclick=function(e){e.preventDefault();m.style.display='';w.style.display='';l.style.display='none';s.textContent='';};}
if(m&&w&&(win||mac)){if(l)l.style.display='none';var show=win?w:m,hide=win?m:w;hide.style.display='none';s.innerHTML='<a href="#" id="other">Not your computer? Show the '+(win?'Mac':'Windows')+' steps.</a>';document.getElementById('other').onclick=function(e){e.preventDefault();hide.style.display='';show.style.display='none';s.textContent='';};}
var flashCopied=function(btn,status,msg){if(btn){btn.textContent='Copied';clearTimeout(btn._t);btn._t=setTimeout(function(){btn.textContent='Copy';},2000);}if(status){status.textContent=msg;clearTimeout(status._t);status._t=setTimeout(function(){status.textContent='';},2000);}};
var b=document.getElementById('copyLink'),i=document.getElementById('theLink'),c=document.getElementById('copied');
if(b)b.onclick=function(){var done=function(){flashCopied(b,c,'Copied.');};var fail=function(){i.select();c.textContent='Select the link and copy it.';};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(i.value).then(done,fail);}else{fail();}};
var cmds=document.querySelectorAll('.copycmd');
for(var k=0;k<cmds.length;k++)(function(btn){btn.onclick=function(){var id=btn.getAttribute('data-copy-target');var code=document.getElementById(id);if(!code)return;var status=document.getElementById('copied'+id.replace(/Cmd$/,''));var done=function(){flashCopied(btn,status,'Copied');};var fail=function(){if(window.getSelection&&document.createRange){var r=document.createRange();r.selectNodeContents(code);var sel=window.getSelection();sel.removeAllRanges();sel.addRange(r);}if(status)status.textContent='Select the command and copy it.';};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(code.textContent).then(done,fail);}else{fail();}};})(cmds[k]);})();</script>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>NLC Node: set up your computer</title>
<meta name="description" content="NLC Node lets your NLC assistant work with the folders you choose on your own computer. Made by ${esc(PUBLISHER)}.">
<link rel="alternate" type="text/plain" href="/node/llms.txt${esc(q)}"><link rel="alternate" type="application/json" href="/node/install.json${esc(q)}">
<style>body{font:16px/1.55 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#1f2430}h1{font-size:1.5rem}h2{font-size:1.2rem;margin-top:1.6rem}pre{background:#f3f4f6;padding:.7rem;border-radius:6px;overflow-x:auto;white-space:pre-wrap;word-break:break-all}code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.92em}table{border-collapse:collapse;width:100%}td,th{border:1px solid #d6d8de;padding:.3rem .5rem;text-align:left;vertical-align:top;font-size:.92rem}input{width:70%;padding:.5rem;font:inherit}button{padding:.5rem 1rem;font:inherit;cursor:pointer}.cmdrow{display:flex;align-items:flex-start;gap:.5rem;margin:.5rem 0}.cmdrow pre{flex:1;margin:0}.cmdrow button{flex:none}.copied{align-self:center;font-size:.92rem;white-space:nowrap}#agents{border-top:2px solid #d6d8de;margin-top:2.5rem;padding-top:1rem}</style>
<script type="application/ld+json">${ldText}</script></head><body>
<h1>NLC Node</h1><p>Lets your NLC assistant work with the folders you choose on your own computer. Made by ${esc(PUBLISHER)}.</p>
${people}${peopleMore}${agents}${script}</body></html>`;
}

// Every file the page is made of, as { 'index.html': text, ... }.
function buildLinkFiles(options) {
  const f = facts(options);
  const files = {
    'index.html': indexHtml(f),
    'llms.txt': llmsTxt(f),
    'install.json': JSON.stringify(installJson(f), null, 2) + '\n',
    'install.schema.json': JSON.stringify(INSTALL_SCHEMA, null, 2) + '\n',
  };
  return files;
}

module.exports = { buildLinkFiles, readPayloads, installJson, INSTALL_SCHEMA, PAYLOADS, PUBLISHER, HOSTED_ORIGIN, SAFE_LINK, SAFE_ORIGIN };
