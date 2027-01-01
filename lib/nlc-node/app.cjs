'use strict';
// The running NLC Node: puts the pieces together (shared folders, path guard, file/trash/log/video modules,
// command dispatcher, the line to the customer's NLC server, the Node window, the tray indicator file).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ModuleHost } = require('./module-host.cjs');
const { createGrants } = require('./grants.cjs');
const { createPathGuard } = require('./path-guard.cjs');
const { createDispatcher } = require('./dispatcher.cjs');
const { createConnection, createTokenStore, NETWORK_MESSAGE } = require('./connection.cjs');
const { createWindow } = require('./window.cjs');
const { createAiKeyStore } = require('./opensky-voice.cjs');
const { createWindowOpener } = require('./window-open.cjs');
const { createLaunchController } = require('./launch-protocol.cjs');
const { ensureStateRoot, resolveStateRoot } = require('./local-state.cjs');
const { selectPlatformAdapter } = require('./platform-adapters.cjs');
const { resolveFfmpeg: defaultResolveFfmpeg } = require('./ffmpeg-path.cjs');
const files = require('./modules/files.cjs');
const archives = require('./modules/archives.cjs');
const trash = require('./modules/trash.cjs');
const actionLog = require('./modules/action-log.cjs');
const { videoDescriptor } = require('./modules/video.cjs');
const { reelDescriptor } = require('./modules/reel.cjs');
const { documentsDescriptor } = require('./modules/documents.cjs');
const { desktopUxDescriptor, readClipboardOptIn, setClipboardOptIn } = require('./modules/desktop-ux.cjs');
const { skydiveDescriptor } = require('./modules/skydive.cjs');
const { createAgentLink, namedAgents } = require('./opensky-agent.cjs');
const { createLiveKeyStore, readSkydiveConfig } = require('./skydive-config.cjs');
const { installBundledSkydive: defaultInstallSkydive, checkAndUpdateSkydive: defaultUpdateSkydive } = require('./skydive-install.cjs');
const { readSpeechPin } = require('./opensky-speech.cjs');
const { registerLocalOpenskyMcp: defaultRegisterOpenskyMcp } = require('./opensky-mcp-register.cjs');
const { createCentralConnector } = require('./central.cjs');
const { createServerPairings, serverKey } = require('./server-pairings.cjs');
const { createSelfUpdater } = require('./self-update.cjs');
const { createCentralConnect } = require('./central-connect.cjs');
const { createInstallationIdentity } = require('./installation-identity.cjs');
const { speechDescriptor } = require('./modules/speech.cjs');
const { resolveWhisper: defaultResolveWhisper } = require('./whisper-path.cjs');
const { installRaea: defaultInstallRaea } = require('./raea-install.cjs');

const INDICATOR_FILE = 'indicator.json';
const ORIGIN_FILE = 'origin.txt';
const OPENSKY_ENTITLEMENT_FILE = 'opensky-entitlement.json';
const INDICATOR_EVERY_MS = 20000;
const AGENT_TIMEOUTS_MS = { skydive_act: 75000 }; // OpenSky may be asking the person aloud before a risky step
const NO_ORIGIN_MESSAGE = 'This copy of NLC Node does not know where to connect. Download it again from your NLC dashboard.';

function hasPairedTokenFile(stateRoot, serverList = []) {
  try {
    const rootToken = path.join(stateRoot, 'node-token.bin');
    if (fs.existsSync(rootToken) && fs.statSync(rootToken).size > 0) return true;
  } catch { /* ignore */ }
  for (const s of serverList) {
    if (!s || !s.origin) continue;
    try {
      const tok = path.join(stateRoot, 'servers', serverKey(s.origin), 'node-token.bin');
      if (fs.existsSync(tok) && fs.statSync(tok).size > 0) return true;
    } catch { /* ignore */ }
  }
  try {
    const serversDir = path.join(stateRoot, 'servers');
    if (fs.existsSync(serversDir)) {
      for (const entry of fs.readdirSync(serversDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const tok = path.join(serversDir, entry.name, 'node-token.bin');
        if (fs.existsSync(tok) && fs.statSync(tok).size > 0) return true;
      }
    }
  } catch { /* ignore */ }
  return false;
}

function readOpenskyEntitlementFile(stateRoot, now = Date.now()) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(stateRoot, OPENSKY_ENTITLEMENT_FILE), 'utf8'));
  } catch {
    return false;
  }
  if (!raw || typeof raw !== 'object' || raw.entitled !== true) return false;
  if (raw.expiresAt !== undefined && raw.expiresAt !== null && raw.expiresAt !== '') {
    const exp = typeof raw.expiresAt === 'number' ? raw.expiresAt : Date.parse(String(raw.expiresAt));
    if (!Number.isFinite(exp) || exp <= now) return false;
  }
  return true;
}

function checkOpenskyEntitlement({ stateRoot, servers = null, status = null, now = Date.now() } = {}) {
  const serverList = servers && typeof servers.list === 'function' ? servers.list() : [];
  const currentStatus = typeof status === 'function' ? status() : 'unpaired';
  const pairedStatuses = new Set(['connected', 'connecting', 'replaced', 'disconnected']);
  if (serverList.length > 0 && (hasPairedTokenFile(stateRoot, serverList) || pairedStatuses.has(currentStatus))) {
    return true;
  }
  if (pairedStatuses.has(currentStatus)) {
    return true;
  }
  return readOpenskyEntitlementFile(stateRoot, now);
}

function sanitizeCallerTag(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return 'local-mcp';
  const safe = raw.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 64);
  return safe || 'local-mcp';
}

function sanitizeLocalSkydiveArgs(rawArgs) {
  const src = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const clean = { ...src };
  delete clean.approved;
  delete clean.confirmed;
  delete clean.autoAllow;
  if (Array.isArray(clean.steps)) {
    clean.steps = clean.steps.map((step) => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
      const next = { ...step };
      delete next.approved;
      delete next.confirmed;
      delete next.autoAllow;
      return next;
    });
  }
  return clean;
}

// The origin of the customer's NLC server: given directly, or one line in origin.txt, or NLC_NODE_ORIGIN.
function readOrigin(stateRoot, explicit, env) {
  if (explicit) return String(explicit).trim();
  if (env && env.NLC_NODE_ORIGIN) return String(env.NLC_NODE_ORIGIN).trim();
  try { return fs.readFileSync(path.join(stateRoot, ORIGIN_FILE), 'utf8').split(/\r?\n/)[0].trim(); } catch { return ''; }
}

function writeJsonAtomic(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, file);
}

// Modules get what they need (the path guard, the state folder) through their create() context.
function withContext(descriptor, extra) {
  return { manifest: descriptor.manifest, create: (context) => descriptor.create({ ...context, ...extra }) };
}

function createNodeApp({
  version = '0.1.0',
  stateRoot = resolveStateRoot(),
  platform = process.platform,           // file rules (path style, forbidden folders)
  reportedOs = platform,                 // what the server is told: 'win32' or 'darwin'
  homeDir = os.homedir(),
  nodeDir = path.dirname(process.execPath),
  windowOpenOptions = {},
  origin = '',
  env = process.env,
  machineName = os.hostname(),
  protector = null,
  addFolder = null,
  resolveFfmpeg = null,
  resolveWhisper = null,
  installRaeaImpl = defaultInstallRaea,
  installSkydiveImpl = defaultInstallSkydive,
  updateSkydiveImpl = defaultUpdateSkydive,
  registerOpenskyMcpImpl = defaultRegisterOpenskyMcp,
  createSelfUpdaterImpl = createSelfUpdater,
  openskyIdlePollMs = 10000,
  skydiveOptions = {},                   // tests only: sidecar spawn/request hooks
  speechOptions = {},                    // tests only: model table and download function for the speech module
  launchId,
  startupReport = null,
  events = null,
  fetchImpl, WebSocketImpl,
  indicatorEveryMs = INDICATOR_EVERY_MS,
  keepaliveMs,
  askRetryMs,
  healthCheckIntervalMs,
  centralOptions = {},
  centralConnectOptions = null,
  voiceTinyAsrRuntime = null,
  voiceTinyAsrFallbackEnabled = true,
} = {}) {
  ensureStateRoot(stateRoot);
  const grants = createGrants({ stateDir: stateRoot, platform, homeDir, protectedRoots: [stateRoot] });
  const pathGuard = createPathGuard({ grants, platform });
  const host = new ModuleHost({ version });
  const ffmpegResolver = resolveFfmpeg || ((options = {}) => defaultResolveFfmpeg({ platform, nodeDir: options.nodeDir || nodeDir, stateRoot }));
  const whisperResolver = resolveWhisper || ((options = {}) => defaultResolveWhisper({ platform, nodeDir: options.nodeDir || nodeDir, stateRoot }));
  const rootProtector = protector || selectPlatformAdapter({ platform }).credentialProtector;
  const skydiveKeyStore = createLiveKeyStore({ stateRoot, protector: rootProtector });
  // The person's own agent can be OpenSky's AI: the Doorbell (below) starts its turn.
  let central = null;
  const agentLink = createAgentLink({
    agents: () => namedAgents(central?.service.listDoorbell()),
    ring: (agentId, message) => central.service.handleDoorbell('ring', { agentId, message }),
  });
  const windowSubscribers = new Set();
  function notifyWindowEvent(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of [...windowSubscribers]) {
      try {
        if (res.writableEnded || res.destroyed) windowSubscribers.delete(res);
        else res.write(frame);
      } catch {
        windowSubscribers.delete(res);
      }
    }
  }
  function notifyWindow(kind = 'state') {
    notifyWindowEvent('update', { kind, at: Date.now() });
  }
  function subscribeWindowEvents(res) {
    windowSubscribers.add(res);
    return () => { windowSubscribers.delete(res); };
  }
  let controller = null;
  const skydiveDesc = skydiveDescriptor({
    agentLink,
    speechPin: null, speechOrigins: () => collectSkydiveUpdateOrigins(),
    nodeEndpoint: () => {
      const ep = controller && controller.localEndpoint();
      const tok = controller && typeof controller.localToken === 'function' ? controller.localToken() : '';
      return ep && ep.port && tok ? { url: `http://${ep.host}:${ep.port}`, token: tok } : null;
    },
    onVoiceChange: () => notifyWindow('voice'),
    onAudioEvent: (detail) => notifyWindowEvent('audio', detail),
    stateRoot, platform, liveKeyStore: skydiveKeyStore, aiKeyStore: createAiKeyStore({ stateRoot, protector: rootProtector }),
    voiceAllowed: () => hasOpenskyEntitlement(), ...skydiveOptions,
  });
  const sharedSkydive = skydiveDesc.create({});
  const descriptors = [
    withContext(files, { pathGuard }),
    withContext(archives, { pathGuard }),
    withContext(trash, { pathGuard, homeDir }),
    withContext(actionLog, { stateDir: stateRoot }),
    videoDescriptor({ pathGuard, resolveFfmpeg: ffmpegResolver, nodeDir }),
    reelDescriptor({ pathGuard, homeDir, platform, nodeDir, installRaeaImpl }),
    speechDescriptor({ pathGuard, resolveFfmpeg: ffmpegResolver, resolveWhisper: whisperResolver, nodeDir, modelsDir: path.join(stateRoot, 'models'), ...speechOptions }),
    documentsDescriptor({ pathGuard, resolveFfmpeg: ffmpegResolver, nodeDir, platform }),
    desktopUxDescriptor({ pathGuard, stateRoot, platform }),
    { manifest: skydiveDesc.manifest, create: () => sharedSkydive },
  ];
  // Video tools take up to 10 minutes to answer (the dispatcher's default for them); everything else 30 s.
  // The agent asks for a folder: the person's own folder chooser opens and what they pick is shared (set below, once the chooser exists).
  let chooseFolderForAgent = null;
  const dispatcher = createDispatcher({ host: { instances: () => host.instances() }, grants, askForFolder: (args) => chooseFolderForAgent(args), timeoutsMs: AGENT_TIMEOUTS_MS });

  let stopped = false;
  let servers = null;
  const originUrl = readOrigin(stateRoot, origin, env);
  const updatersByOrigin = new Map();
  let updateInFlight = null;

  function normalizeUpdateOrigin(value) {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (!raw) return '';
    try {
      return new URL(raw).origin.replace(/\/+$/, '');
    } catch {
      return raw.replace(/\/+$/, '');
    }
  }

  function getUpdater(address) {
    const normalized = normalizeUpdateOrigin(address);
    if (!normalized) return null;
    let updater = updatersByOrigin.get(normalized);
    if (!updater) {
      updater = createSelfUpdaterImpl({
        stateRoot,
        origin: normalized,
        platform: reportedOs,
        nodeDir,
        ...(fetchImpl ? { fetchImpl } : {}),
      });
      updatersByOrigin.set(normalized, updater);
    }
    return updater;
  }

  // An update stops this Node and OpenSky with it, so it waits until the person has finished with OpenSky.
  async function whenNobodyIsWithOpensky() {
    const isVisiting = typeof skydiveOptions.visiting === 'function'
      ? () => skydiveOptions.visiting()
      : () => sharedSkydive.visiting();
    while (!stopped && await isVisiting()) {
      await new Promise((resolve) => { const t = setTimeout(resolve, openskyIdlePollMs); if (t.unref) t.unref(); });
    }
  }

  function runUpdateSerialized(task) {
    if (stopped || updateInFlight) return updateInFlight || Promise.resolve();
    const run = Promise.resolve()
      .then(() => whenNobodyIsWithOpensky())
      .then(() => (stopped ? undefined : task()))
      .catch(() => {})
      .finally(() => {
        if (updateInFlight === run) updateInFlight = null;
      });
    updateInFlight = run;
    return run;
  }

  function resolveAuthenticatedCentralOrigin(frame) {
    const frameOrigin = typeof frame?.origin === 'string' ? frame.origin.trim() : '';
    if (!frameOrigin) return '';
    try {
      const parsed = new URL(frameOrigin);
      if (parsed.username || parsed.password) return '';
      return parsed.protocol === 'https:' ? parsed.origin.replace(/\/+$/, '') : '';
    } catch {
      return '';
    }
  }

  function resolveTrustedUpdateOrigin(frame) {
    if (originUrl) return normalizeUpdateOrigin(originUrl);
    const firstPaired = servers && typeof servers.list === 'function' ? servers.list()[0]?.origin : '';
    if (firstPaired) return normalizeUpdateOrigin(firstPaired);
    return resolveAuthenticatedCentralOrigin(frame);
  }

  const customOnUpdateAvailable = typeof centralOptions.onUpdateAvailable === 'function' ? centralOptions.onUpdateAvailable : null;
  function handleCentralUpdateAvailable(eventData, frame) {
    if (customOnUpdateAvailable) {
      try { Promise.resolve(customOnUpdateAvailable(eventData, frame)).catch(() => {}); } catch { /* custom hook must not stop update */ }
    }
    const targetOrigin = resolveTrustedUpdateOrigin(frame);
    if (!targetOrigin) return;
    const centralOrigin = resolveAuthenticatedCentralOrigin(frame);
    const updater = getUpdater(targetOrigin);
    if (!updater || typeof updater.checkNow !== 'function') return;
    runUpdateSerialized(() => (centralOrigin ? updater.checkNow(eventData, { centralOrigin }) : updater.checkNow(eventData)));
  }

  central = createCentralConnector({
    homeDir,
    env,
    platform,
    nodeDir,
    stateRoot,
    ...(fetchImpl ? { fetchImpl } : {}),
    getGrantedPaths: () => grants.list().map((g) => g.path),
    isPaused: () => grants.isPaused(),
    ...centralOptions,
    onAgentsChanged: () => notifyWindow('agents'),
    onUpdateAvailable: handleCentralUpdateAvailable,
  });
  // A newer published build named by the server this computer is paired with: the Node updates itself (self-update.cjs).
  function updateHooks(address) {
    const updater = getUpdater(address);
    return {
      buildProvider: () => (updater ? updater.installedBuild() : ''),
      onUpdateNotice: (notice) => { if (updater) runUpdateSerialized(() => updater.handleNotice(notice)); },
    };
  }
  // The first NLC this computer is paired with also connects it to NLC Central, and its desktop agents with it (central-connect.cjs).
  // Once per build of this Node, so a self-update repeats it by itself. Another NLC the computer pairs with later does not.
  let centralConnect = null;
  function connectToCentral(address, session) {
    if (!centralConnect) {
      const updater = getUpdater(address);
      centralConnect = createCentralConnect({
        stateRoot, homeDir, nodeDir, platform: reportedOs, env, version, build: () => (updater ? updater.installedBuild() : ''),
        identity: createInstallationIdentity({ stateRoot }),
        onCredentialsUpdated: () => central.service.notifyCredentialsUpdated?.(),
        ...(fetchImpl ? { fetchImpl } : {}), ...(centralConnectOptions || {}),
      });
    }
    return centralConnect.ensure({ origin: address, token: session.token });
  }
  function buildConnection(address) {
    const sealer = protector || selectPlatformAdapter({ platform }).credentialProtector;
    let hadDisconnect = false;
    return createConnection({
      origin: address,
      tokenStore: createTokenStore({ stateRoot, protector: sealer }),
      dispatcher, machineName, os: reportedOs, version, events, ...updateHooks(address),
      stateProvider: () => ({ paused: grants.isPaused(), folders: grants.list().map((g) => ({ label: g.label, path: g.path })) }),
      startupProvider: () => startupReport,
      onStatus: (next) => {
        if (next === 'offline' || next === 'disconnected' || next === 'replaced') hadDisconnect = true;
        writeIndicator();
        notifyWindow('connection');
      },
      autoRequest: true,
      onWake: (info) => { try { central?.service?.notifyWake?.(info?.reason || 'wake'); } catch { /* best-effort */ } },
      onConnected: (session) => {
        if (hadDisconnect) {
          hadDisconnect = false;
          try { central?.service?.notifyWake?.('reconnect'); } catch { /* best-effort */ }
        }
        const scopes = session && session.grantedScopes && typeof session.grantedScopes === 'object'
          ? session.grantedScopes
          : { wireHooks: false, opensky: false };
        if (session && session.freshPair === true && scopes.opensky === true) {
          Promise.resolve(sharedSkydive.setEnabled(true))
            .then(() => { maybeAutoRegisterOpenskyMcp(); notifyWindow('skydive'); })
            .catch(() => {});
        }
        if (scopes.wireHooks !== true) return { status: 'skipped_unconsented' };
        return connectToCentral(address, session);
      },
      ...(fetchImpl ? { fetchImpl } : {}), ...(WebSocketImpl ? { WebSocketImpl } : {}), ...(keepaliveMs ? { keepaliveMs } : {}), ...(askRetryMs ? { askRetryMs } : {}),
    });
  }
  let connection = originUrl ? buildConnection(originUrl) : null;


  servers = createServerPairings({
    stateRoot,
    legacyEntry: connection ? { origin: originUrl, connection, grants, dispatcher } : null,
    async createEntry(serverOrigin, serverRoot) {
      ensureStateRoot(serverRoot);
      const ownGrants = createGrants({ stateDir: serverRoot, platform, homeDir, protectedRoots: [stateRoot] });
      const effectiveGrants = Object.freeze({
        list: () => ownGrants.list(),
        isPaused: () => grants.isPaused() || ownGrants.isPaused(),
        setPaused: value => ownGrants.setPaused(value),
      });
      const scopedGuard = createPathGuard({ grants: effectiveGrants, platform });
      const instances = [
        files.create({ pathGuard: scopedGuard }),
        archives.create({ pathGuard: scopedGuard }),
        trash.create({ pathGuard: scopedGuard, homeDir: serverRoot }),
        actionLog.create({ stateDir: serverRoot }),
        videoDescriptor({ pathGuard: scopedGuard, resolveFfmpeg: ffmpegResolver, nodeDir }).create({}),
        reelDescriptor({ pathGuard: scopedGuard, homeDir, platform, nodeDir, installRaeaImpl }).create({}),
        speechDescriptor({ pathGuard: scopedGuard, resolveFfmpeg: ffmpegResolver, resolveWhisper: whisperResolver, nodeDir, modelsDir: path.join(stateRoot, 'models'), ...speechOptions }).create({}),
        documentsDescriptor({ pathGuard: scopedGuard, resolveFfmpeg: ffmpegResolver, nodeDir, platform }).create({}),
        desktopUxDescriptor({ pathGuard: scopedGuard, stateRoot, platform }).create({}),
        { tools: sharedSkydive.tools, start: async () => {}, stop: async () => {}, health: () => sharedSkydive.health() },
      ];
      await host.register({
        manifest: { apiVersion: files.manifest.apiVersion, id: 'server-' + serverKey(serverOrigin), version: '1.0.0', dependsOn: [] },
        create: () => ({
          tools: Object.assign({}, ...instances.map(instance => instance.tools || {})),
          listActiveJobs() {
            const out = [];
            for (const instance of instances) {
              if (instance && typeof instance.listActiveJobs === 'function') out.push(...instance.listActiveJobs());
            }
            return out;
          },
          async cancelJob(jobId) {
            for (const instance of instances) {
              if (instance && typeof instance.cancelJob === 'function') {
                try {
                  const res = await instance.cancelJob(jobId);
                  if (res) return res;
                } catch {}
              }
            }
            return null;
          },
          async start() { for (const instance of instances) await instance.start(); },
          async health() { return { ok: true, modules: await Promise.all(instances.map(instance => instance.health())) }; },
          async stop() { for (const instance of [...instances].reverse()) await instance.stop(); },
        }),
      });
      const scopedDispatcher = createDispatcher({ host: instances, grants: effectiveGrants, timeoutsMs: AGENT_TIMEOUTS_MS });
      const sealer = protector || selectPlatformAdapter({ platform }).credentialProtector;
      let scopedHadDisconnect = false;
      const scopedConnection = createConnection({
        origin: serverOrigin, tokenStore: createTokenStore({ stateRoot: serverRoot, protector: sealer }),
        dispatcher: scopedDispatcher, machineName, os: reportedOs, version, events, ...updateHooks(serverOrigin),
        stateProvider: () => ({ paused: effectiveGrants.isPaused(), folders: effectiveGrants.list().map(g => ({ label: g.label, path: g.path })) }),
        onStatus: (next) => {
          if (next === 'offline' || next === 'disconnected' || next === 'replaced') scopedHadDisconnect = true;
          writeIndicator();
          notifyWindow('connection');
        },
        onWake: (info) => { try { central?.service?.notifyWake?.(info?.reason || 'wake'); } catch { /* best-effort */ } },
        onConnected: () => {
          if (scopedHadDisconnect) {
            scopedHadDisconnect = false;
            try { central?.service?.notifyWake?.('reconnect'); } catch { /* best-effort */ }
          }
        },
        ...(fetchImpl ? { fetchImpl } : {}), ...(WebSocketImpl ? { WebSocketImpl } : {}), ...(keepaliveMs ? { keepaliveMs } : {}), ...(askRetryMs ? { askRetryMs } : {}),
      });
      ownGrants.onChange(() => { writeIndicator(); scopedConnection.publishState(); });
      return { connection: scopedConnection, grants: ownGrants, effectiveGrants, dispatcher: scopedDispatcher };
    },
  });
  function status() {
    const current = servers.list();
    if (current.some(server => server.status === 'connected')) return 'connected';
    return connection ? connection.status() : current[0]?.status || 'unpaired';
  }
  // The three states the tray shows (green, grey, red).
  function indicatorState() {
    if (status() === 'connected') return grants.isPaused() ? 'paused' : 'connected';
    return 'offline';
  }
  let indicatorTimer = null;
  function writeIndicator(forced) {
    try { writeJsonAtomic(path.join(stateRoot, INDICATOR_FILE), { state: forced || indicatorState() }); } catch { /* the tray treats a stale file as offline */ }
  }
  grants.onChange(() => {
    try { central?.service?.setPaused?.(grants.isPaused()); } catch { /* best-effort */ }
    writeIndicator();
    servers.publishState();
    notifyWindow('grants');
  });

  const connectionState = {
    getState() {
      const s = status();
      if (s === 'unpaired') return 'unpaired';
      if (s === 'disconnected') return 'disconnected';
      if (s === 'asking' || s === 'denied' || s === 'expired') return s;
      if (s === 'replaced') return 'replaced';
      if (s === 'connecting') return 'reconnecting';
      return s === 'connected' ? (grants.isPaused() ? 'paused' : 'connected') : 'offline';
    },
    // The window's Retry: try the line again now instead of waiting for the next automatic attempt.
    retry() { if (connection) connection.retry(); },
    // `pair(code)` uses the address this copy already knows; `pair(code, { origin })` comes from a connection link
    // and carries the customer's NLC address, which is remembered once the code worked.
    async pair(code, options) {
      const target = options?.origin || connection?.diagnostics().origin || originUrl;
      if (!target) throw Object.assign(new Error(NO_ORIGIN_MESSAGE), { code: 'NO_ORIGIN' });
      if (!connection && servers.list().length === 0) {
        const initial = buildConnection(target);
        const result = await initial.pair(code);
        connection = initial;
        servers.adopt(target, { connection, grants, dispatcher });
        fs.writeFileSync(path.join(stateRoot, ORIGIN_FILE), target + '\n', { encoding: 'utf8', mode: 0o600 });
        writeIndicator();
        maybeAutoRegisterOpenskyMcp();
        return result;
      }
      const paired = await servers.pair(target, code);
      maybeAutoRegisterOpenskyMcp();
      return paired;
    },
    // Ask the NLC named in this download to link this computer; the owner presses Allow in NLC Central.
    async requestLink() {
      if (!connection) throw Object.assign(new Error(NO_ORIGIN_MESSAGE), { code: 'NO_ORIGIN' });
      return connection.requestLink();
    },
    onChange() {},
  };
  const logReader = { tools: { log_recent: async (args, call) => {
    const instance = host.instances().find((i) => i && i.tools && i.tools.log_recent);
    return instance ? instance.tools.log_recent(args, call) : { entries: [] };
  } } };
  // Test hook for the install proof on a build machine, where nobody can click a folder dialog: only honoured when CI=true.
  const testFolder = env && env.CI === 'true' ? String(env.NLC_NODE_TEST_PICK_FOLDER || '') : '';
  const defaultAddFolder = testFolder
    ? async () => ({ status: 'added', grant: await grants.add(testFolder) })
    : async () => require('./picker.cjs').pickAndShare({ grants, platform });
  chooseFolderForAgent = async () => {
    const out = await (addFolder || defaultAddFolder)();
    if (out && out.status === 'added' && out.grant) return { shared: true, folder: out.grant.label, note: `${out.grant.label} is now shared. Use it by that name.` };
    if (out && out.status === 'cancelled') return { shared: false, note: 'The customer closed the folder chooser without choosing a folder. Ask them whether they still want to share one.' };
    return { shared: false, note: (out && out.message) || 'That folder could not be shared. Ask the customer to choose a folder for their work, not a system location.' };
  };
  const jobsProvider = {
    list: () => {
      const out = [];
      for (const inst of host.instances()) {
        if (inst && typeof inst.listActiveJobs === 'function') out.push(...inst.listActiveJobs());
      }
      return out;
    },
    cancel: async (jobId) => {
      for (const inst of host.instances()) {
        if (inst && typeof inst.cancelJob === 'function') {
          try {
            const res = await inst.cancelJob(jobId);
            if (res) return res;
          } catch {}
        }
      }
      return { ok: false, message: 'No active task with that id.' };
    },
  };
  const clipboardState = {
    isEnabled: () => readClipboardOptIn(stateRoot),
    setEnabled: (enabled) => setClipboardOptIn(stateRoot, enabled),
  };
  const ALLOWED_SKYDIVE_EVAL_TOOLS = new Set([
    'skydive_status',
    'skydive_capture',
    'skydive_controls',
    'skydive_draw',
    'skydive_act',
    'skydive_stop',
    'skydive_voice',
  ]);
  function nodeErrorHttpStatus(code) {
    switch (code) {
      case 'BAD_ARGUMENT':
      case 'BAD_REQUEST': return 400;
      case 'NOT_GRANTED':
      case 'OUTSIDE_GRANT': return 403;
      case 'NOT_FOUND': return 404;
      case 'PAUSED':
      case 'EXISTS':
      case 'AMBIGUOUS': return 409;
      case 'TOO_LARGE': return 413;
      case 'OFFLINE': return 503;
      case 'BUSY': return 500;
      default: return 500;
    }
  }
  function hasOpenskyEntitlement(options = {}) {
    return checkOpenskyEntitlement({
      stateRoot: options.stateRoot || stateRoot,
      servers: options.servers || servers,
      status: options.status || status,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  }
  function recordLocalSkydiveAudit({ caller, tool, ok, code }) {
    const entry = {
      machineId: sanitizeCallerTag(caller),
      tool,
      ok: Boolean(ok),
      ...(code ? { code: String(code) } : {}),
    };
    const logger = host.instances().find((i) => i && typeof i.record === 'function');
    if (logger) {
      logger.record(entry);
      return;
    }
    try {
      fs.mkdirSync(stateRoot, { recursive: true });
      fs.appendFileSync(
        path.join(stateRoot, 'actions.jsonl'),
        `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`,
      );
    } catch { /* logging must never break a local tool call */ }
  }
  function maybeAutoRegisterOpenskyMcp() {
    if (typeof registerOpenskyMcpImpl !== 'function') return;
    try {
      if (!hasOpenskyEntitlement()) return;
      const cfg = readSkydiveConfig(stateRoot);
      if (!cfg || !cfg.enabled) return;
      Promise.resolve(registerOpenskyMcpImpl({ stateRoot, homeDir, env, platform, nodeDir })).catch(() => {});
    } catch { /* auto-registration is best effort and must never stop the Node */ }
  }
  function findSkydiveInstance() {
    return host.instances().find((inst) => inst && typeof inst.statusSnapshot === 'function' && inst.tools && inst.tools.skydive_status) || null;
  }
  async function stopSkydiveBeforeSwap(inst) {
    const target = inst || findSkydiveInstance() || sharedSkydive;
    if (target && typeof target.stopSidecar === 'function') {
      await target.stopSidecar();
    }
    const releaseWait = skydiveOptions.swapReleaseDelayMs !== undefined
      ? Math.max(0, Number(skydiveOptions.swapReleaseDelayMs) || 0)
      : (platform === 'win32' ? 250 : 0);
    if (releaseWait > 0) {
      await new Promise((resolve) => setTimeout(resolve, releaseWait));
    }
  }
  function collectSkydiveUpdateOrigins() {
    const seen = new Set();
    const out = [];
    const add = (value) => {
      const clean = String(value || '').trim().replace(/\/+$/, '');
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      out.push(clean);
    };
    add(originUrl);
    for (const s of servers.list()) add(s && s.origin);
    return out;
  }
  async function handleSkydiveEvalCall(body) {
    const req = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const tool = String(req.tool || '').trim();
    if (!ALLOWED_SKYDIVE_EVAL_TOOLS.has(tool)) {
      const message = `Unknown OpenSky eval tool "${tool.slice(0, 60)}".`;
      return {
        status: 400,
        json: { ok: false, code: 'BAD_ARGUMENT', error: message, message, details: { tool } },
      };
    }
    const inst = findSkydiveInstance() || sharedSkydive;
    const fn = inst && inst.tools && typeof inst.tools[tool] === 'function' ? inst.tools[tool] : null;
    if (!fn) {
      const message = `OpenSky tool "${tool}" is unavailable.`;
      return {
        status: 503,
        json: { ok: false, code: 'OFFLINE', error: message, message, details: { tool } },
      };
    }
    const args = req.args && typeof req.args === 'object' && !Array.isArray(req.args) ? req.args : {};
    try {
      const result = await fn(args);
      const sidecarPid = typeof inst.getSidecarPid === 'function' ? inst.getSidecarPid() : null;
      return {
        status: 200,
        json: { ok: true, result, sidecarPid },
      };
    } catch (err) {
      const code = (err && typeof err.code === 'string' && err.code) ? err.code : 'BUSY';
      const message = (err && err.message) ? String(err.message) : code;
      const details = (err && err.details && typeof err.details === 'object') ? err.details : undefined;
      return {
        status: nodeErrorHttpStatus(code),
        json: {
          ok: false,
          code,
          error: message,
          message,
          ...(details ? { details } : {}),
        },
      };
    }
  }
  async function handleSkydiveLocalCall(body) {
    const req = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const tool = String(req.tool || '').trim();
    const caller = sanitizeCallerTag(req.caller);
    if (!ALLOWED_SKYDIVE_EVAL_TOOLS.has(tool)) {
      const message = `Unknown OpenSky tool "${tool.slice(0, 60)}".`;
      return {
        status: 400,
        json: { ok: false, code: 'BAD_ARGUMENT', error: message, message, details: { tool } },
      };
    }
    const cleanArgs = sanitizeLocalSkydiveArgs(req.args);
    if (!hasOpenskyEntitlement()) {
      recordLocalSkydiveAudit({ caller, tool, ok: false, code: 'NOT_GRANTED' });
      const message = 'OpenSky requires an NLC App pairing or an active OpenSky Central entitlement.';
      return {
        status: 403,
        json: { ok: false, code: 'NOT_GRANTED', error: message, message },
      };
    }
    if (grants.isPaused() && tool !== 'skydive_status' && tool !== 'skydive_stop') {
      recordLocalSkydiveAudit({ caller, tool, ok: false, code: 'PAUSED' });
      const message = 'NLC Node is paused locally.';
      return {
        status: 409,
        json: { ok: false, code: 'PAUSED', error: message, message },
      };
    }
    const inst = findSkydiveInstance() || sharedSkydive;
    const fn = inst && inst.tools && typeof inst.tools[tool] === 'function' ? inst.tools[tool] : null;
    if (!fn) {
      recordLocalSkydiveAudit({ caller, tool, ok: false, code: 'OFFLINE' });
      const message = `OpenSky tool "${tool}" is unavailable.`;
      return {
        status: 503,
        json: { ok: false, code: 'OFFLINE', error: message, message, details: { tool } },
      };
    }
    try {
      const result = await fn(cleanArgs);
      const sidecarPid = typeof inst.getSidecarPid === 'function' ? inst.getSidecarPid() : null;
      recordLocalSkydiveAudit({ caller, tool, ok: true });
      return {
        status: 200,
        json: { ok: true, result, sidecarPid },
      };
    } catch (err) {
      const code = (err && typeof err.code === 'string' && err.code) ? err.code : 'BUSY';
      const message = (err && err.message) ? String(err.message) : code;
      const details = (err && err.details && typeof err.details === 'object') ? err.details : undefined;
      recordLocalSkydiveAudit({ caller, tool, ok: false, code });
      return {
        status: nodeErrorHttpStatus(code),
        json: {
          ok: false,
          code,
          error: message,
          message,
          ...(details ? { details } : {}),
        },
      };
    }
  }
  const skydiveState = {
    hasAccess: () => hasOpenskyEntitlement(),
    voice: () => sharedSkydive.voiceSnapshot(),
    changeVoice: (patch, extra) => sharedSkydive.changeVoice(patch, extra),
    startTour: (from) => sharedSkydive.startTour(from === 'wizard' ? 'wizard' : 'hello'),
    saveWizard: (body) => sharedSkydive.saveWizard(body),
    sampleVoice: () => sharedSkydive.sampleVoice(),
    tourSoon: () => sharedSkydive.tourSoon(),
    stopSpeech: () => sharedSkydive.stopSpeech(),
    retrySpeech: () => sharedSkydive.retrySpeech(),
    settingsClosed: () => sharedSkydive.settingsClosed(),
    wakeStatus: () => sharedSkydive.wakeStatus(),
    wakeRecord: (body) => sharedSkydive.wakeRecord(body),
    wakeCancel: () => sharedSkydive.wakeCancel(),
    wakeReset: (body) => sharedSkydive.wakeReset(body),
    micTest: (body) => sharedSkydive.micTest(body),
    async getStatus() {
      const inst = findSkydiveInstance();
      if (inst) return inst.statusSnapshot();
      const keyInfo = await skydiveKeyStore.summary();
      return { ok: true, enabled: false, installed: false, running: false, version: '', mode: 'hybrid', liveProvider: '', hasLiveKey: keyInfo.hasKey, liveKeyHint: keyInfo.keyHint, sessionCapMinutes: 15, spendCapUsd: 5 };
    },
    async setEnabled(enabled) {
      const inst = findSkydiveInstance();
      if (!inst) return null;
      const next = await inst.setEnabled(enabled);
      if (next && next.enabled) maybeAutoRegisterOpenskyMcp();
      return next;
    },
    async updateSettings(patch) {
      const inst = findSkydiveInstance();
      if (!inst) return null;
      return inst.updateSettings(patch);
    },
    async saveKey({ provider, apiKey }) {
      const res = await skydiveKeyStore.save({ provider, apiKey });
      const inst = findSkydiveInstance();
      if (inst) await inst.updateSettings({ liveProvider: res.provider });
      return res;
    },
    async clearKey() {
      return skydiveKeyStore.clear();
    },
    async checkUpdate() {
      const inst = findSkydiveInstance();
      if (inst && await inst.visiting()) return { status: 'in-use' };
      const origins = collectSkydiveUpdateOrigins();
      const beforeSwap = inst ? () => stopSkydiveBeforeSwap(inst) : null;
      if (origins.length === 0) {
        return updateSkydiveImpl({
          stateRoot,
          manifestUrl: '',
          platform: reportedOs,
          ...(fetchImpl ? { fetchImpl } : {}),
          beforeSwap,
        });
      }
      let lastRes = null;
      let lastErr = null;
      for (const candidateOrigin of origins) {
        const manifestUrl = `${candidateOrigin}/downloads/nlc-skydive/current/manifest.json`;
        try {
          const res = await updateSkydiveImpl({
            stateRoot,
            manifestUrl,
            platform: reportedOs,
            requireSpeech: false,
            ...(fetchImpl ? { fetchImpl } : {}),
            beforeSwap,
          });
          if (res && res.status === 'unavailable' && (res.httpStatus === 404 || res.httpStatus >= 500)) {
            lastRes = res;
            continue;
          }
          if (res && res.status === 'updated' && inst) { await inst.startSidecar(); inst.speechAfterUpdate?.(); }
          return res;
        } catch (err) {
          lastErr = err;
        }
      }
      if (lastRes) return lastRes;
      if (lastErr) throw lastErr;
      return { status: 'unavailable', httpStatus: 404 };
    },
  };
  const win = createWindow({
    grants,
    actionLog: logReader,
    connectionState,
    machineName,
    addFolder: addFolder || defaultAddFolder,
    platform,
    jobsProvider,
    clipboardState,
    skydiveState,
    agentsState: central.service.agentsState,
  });

  // The window is served at "/" for the tray. The page never carries the local key: anything on this computer can ask for the page.
  // The launcher reads the key from the private token file and gives it to its own page as a message; a browser page trades a one-time code.
  function windowPage(url) {
    const pathname = String(url).split('?')[0].split('#')[0];
    return win.windowPage(pathname === '/' ? '/window' : url);
  }


  async function handleVoiceTranscribe(body) {
    const req = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (typeof req.audioBase64 !== 'string' || !req.audioBase64.trim()) {
      return { status: 400, json: { ok: false, error: 'Audio data is required.' } };
    }
    const rawPurpose = typeof req.purpose === 'string' ? req.purpose.trim().toLowerCase() : '';
    const purpose = rawPurpose === 'command' || rawPurpose === 'wake' ? rawPurpose : '';
    const payload = {
      audioBase64: req.audioBase64.trim(),
      mimeType: typeof req.mimeType === 'string' && req.mimeType.trim() ? req.mimeType.trim() : 'audio/wav',
      ...(typeof req.language === 'string' && req.language.trim() ? { language: req.language.trim() } : {}),
      ...(purpose ? { purpose } : {}),
    };
    let serverErr = null;
    if (servers && typeof servers.transcribeVoice === 'function' && servers.list().length > 0) {
      try {
        const res = await servers.transcribeVoice(payload);
        if (res && Number(res.status || 200) < 500) return res;
        serverErr = res;
      } catch (e) { serverErr = e; }
    } else if (connection && typeof connection.transcribeVoice === 'function') {
      try {
        const res = await connection.transcribeVoice(payload);
        if (res && Number(res.status || 200) < 500) return res;
        serverErr = res;
      } catch (e) { serverErr = e; }
    }
    // Local Apache-2.0 Telegram TinyASR fallback when unpaired or NLC server STT is unreachable.
    const localTiny = voiceTinyAsrRuntime || (
      voiceTinyAsrFallbackEnabled
        ? (() => {
            const { createTinyAsrRuntime } = require('./tinyasr-runtime.cjs');
            const rt = createTinyAsrRuntime({ modelsDir: path.join(stateRoot, 'models', 'tinyasr'), allowDownload: false, idleUnloadMs: 5 * 60 * 1000 });
            return rt.isReadySync() ? rt : null;
          })()
        : null
    );
    if (localTiny) {
      try {
        const audioBuffer = Buffer.from(payload.audioBase64, 'base64');
        const out = await localTiny.transcribe({
          audioBuffer,
          mimeType: payload.mimeType,
          language: payload.language || 'auto',
          keyterms: Array.isArray(req.keyterms) ? req.keyterms : [],
          callSign: typeof req.callSign === 'string' ? req.callSign : '',
        });
        return {
          status: 200,
          json: {
            ok: true,
            text: String(out && out.text ? out.text : '').trim(),
            engine: (out && out.engine) || 'tinyasr',
            language: (out && out.language) || payload.language || 'auto',
            ...(out && out.pack ? { pack: out.pack } : {}),
            localFallback: true,
          },
        };
      } catch { /* fall through to server error or 503 */ }
    }
    if (serverErr && typeof serverErr === 'object' && Number.isFinite(Number(serverErr.status))) return serverErr;
    return { status: 503, json: { ok: false, error: 'This computer is not connected to an NLC server yet.' } };
  }

  async function handleVoiceDrive(body) {
    const req = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (!Array.isArray(req.messages) || req.messages.length === 0) {
      return { status: 400, json: { ok: false, error: 'Messages are required.' } };
    }
    const payload = {
      messages: req.messages,
      ...(Array.isArray(req.tools) ? { tools: req.tools } : {}),
      ...(typeof req.provider === 'string' && req.provider.trim() ? { provider: req.provider.trim() } : {}),
    };
    if (servers && typeof servers.driveOpenSky === 'function' && servers.list().length > 0) {
      return servers.driveOpenSky(payload);
    }
    if (connection && typeof connection.driveOpenSky === 'function') {
      return connection.driveOpenSky(payload);
    }
    return { status: 503, json: { ok: false, error: 'This computer is not connected to an NLC server yet.' } };
  }

  const SILENT_WINDOW_POSTS = new Set([
    '/v1/window/skydive/mic-test',
    '/v1/window/skydive/wake/record',
    '/v1/window/skydive/wake/cancel',
  ]);
  async function windowApi(method, url, body) {
    let result;
    const pathname = String(url).split('?')[0];
    if (!url.startsWith('/v1/window/servers')) {
      result = await win.windowApi(method, url, body);
      if (method === 'POST' && !SILENT_WINDOW_POSTS.has(pathname)) notifyWindow('window');
      return result;
    }
    try {
      if (method === 'GET' && url === '/v1/window/servers') return { json: { servers: servers.list() } };
      if (method !== 'POST') return { status: 405, json: { error: 'Use the server actions returned by the server list.' } };
      if (url === '/v1/window/servers/pair') { const paired = await servers.pair(body.origin, body.code); maybeAutoRegisterOpenskyMcp(); notifyWindow('servers'); return { json: paired }; }
      if (url === '/v1/window/servers/grant') { const out = { json: await servers.grant(body.origin, body.path) }; notifyWindow('servers'); return out; }
      if (url === '/v1/window/servers/revoke-grant') { const out = { json: servers.revokeGrant(body.origin, body.label) }; notifyWindow('servers'); return out; }
      if (url === '/v1/window/servers/pause') { const out = { json: { paused: servers.setPaused(body.origin, body.paused) } }; notifyWindow('servers'); return out; }
      if (url === '/v1/window/servers/disconnect') { await servers.disconnect(body.origin); notifyWindow('servers'); return { json: { ok: true } }; }
      return { status: 404, json: { error: 'Choose pair, grant, revoke-grant, pause or disconnect.' } };
    } catch (error) { return { status: error.status || 400, json: { error: String(error.message || 'That server action could not be completed.') } }; }
  }

  const windowOpener = createWindowOpener({
    stateRoot, nodeDir, platform,
    port: () => controller.localEndpoint()?.port || 0,
    ...windowOpenOptions,
  });
  controller = createLaunchController({
    version, stateRoot, modules: descriptors, host, connector: central, windowPage, windowApi, windowOpener, handleSkydiveEvalCall, handleSkydiveLocalCall, handleVoiceTranscribe, handleVoiceDrive, subscribeWindowEvents,
    ...(launchId ? { launchId } : {}), ...(healthCheckIntervalMs ? { healthCheckIntervalMs } : {}),
  });

  const onDirectWake = () => {
    try { central?.service?.notifyWake?.('wake'); } catch { /* best-effort */ }
  };
  const onDirectOnline = () => {
    try { central?.service?.notifyWake?.('online'); } catch { /* best-effort */ }
  };

  return Object.freeze({
    grants, pathGuard, host, dispatcher, servers, get connection() { return connection; }, controller, hasOpenskyEntitlement,
    async start() {
      stopped = false;
      const started = await controller.start();
      if (started.reused) return started;
      if (events && typeof events.on === 'function') {
        events.on('wake', onDirectWake);
        events.on('online', onDirectOnline);
      }
      if (typeof installRaeaImpl === 'function') {
        try { Promise.resolve(installRaeaImpl({ platform, homeDir, nodeDir })).catch(() => {}); } catch { /* raea install must never stop the Node */ }
      }
      if (typeof installSkydiveImpl === 'function') {
        try {
          Promise.resolve(installSkydiveImpl({
            platform,
            stateRoot,
            nodeDir,
            beforeSwap: () => stopSkydiveBeforeSwap(sharedSkydive),
          }))
            .then(async () => {
              if (stopped) return;
              const st = await sharedSkydive.statusSnapshot();
              if (st && st.enabled && !st.running) await sharedSkydive.start();
            })
            .catch(() => {});
        } catch { /* skydive install must never stop the Node */ }
      }
      writeIndicator();
      indicatorTimer = setInterval(() => writeIndicator(), indicatorEveryMs);
      if (indicatorTimer.unref) indicatorTimer.unref();
      await servers.start();
      maybeAutoRegisterOpenskyMcp();
      return started;
    },
    async stop() {
      stopped = true;
      if (events && typeof events.removeListener === 'function') {
        events.removeListener('wake', onDirectWake);
        events.removeListener('online', onDirectOnline);
      } else if (events && typeof events.off === 'function') {
        events.off('wake', onDirectWake);
        events.off('online', onDirectOnline);
      }
      for (const res of [...windowSubscribers]) { try { res.end(); } catch { /* ignore */ } }
      windowSubscribers.clear();
      if (indicatorTimer) clearInterval(indicatorTimer);
      indicatorTimer = null;
      await servers.stop();
      writeIndicator('offline');
      return controller.stop();
    },
    localEndpoint: () => controller.localEndpoint(),
    readyState: () => controller.readyState(),
    status,
  });
}

module.exports = { createNodeApp, checkOpenskyEntitlement, INDICATOR_FILE, ORIGIN_FILE, OPENSKY_ENTITLEMENT_FILE, NO_ORIGIN_MESSAGE };
