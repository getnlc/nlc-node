'use strict';
const { executeTransport, transportHealth } = require('./transport-runner.cjs');
const { MODULE_API_VERSION } = require('./identity.cjs');
const { HOOK_PORTS, PLUG_NAME, hookPort, describePorts, createPortBus } = require('./ports.cjs');
const { createDoorbell } = require('./doorbell.cjs');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { IDENTITY_KEY, plugLocations } = require('./host-identity.cjs');
const { listPlugs } = require('./plug-registry.cjs');
const { createNodeMail } = require('./mail.cjs');
const { findMailCredential, findMailCredentials } = require('./mail-credential.cjs');
const { createDesktopAgentSync } = require('./desktop-agents.cjs');
const { createDeadLoopWatchdog } = require('./dead-loop-watchdog.cjs');
const { memoHookInput, equal } = require('../carrier-memo-facade.cjs');
function bad(message) { return Object.assign(new Error(message), { status: 400 }); }

function createCentralConnector(options = {}) {
  let running = false;
  let completed = 0;
  let failed = 0;
  let lastEvent = null;
  const homeDir = options.homeDir || os.homedir();
  // the plugs reported in health are those found in the plugs folder plus any seen on a port.
  const knownPlugs = new Set(options.plugNames || listPlugs({ plugsDirs: options.plugsDirs }).map((plug) => plug.name));
  const execute = options.execute || (event => executeTransport(event, options));
  // the six ports. Any plug may call a hook port; each event is announced on the port bus as it arrives.
  const portBus = createPortBus();
  const rawDoorbell = options.stateRoot ? createDoorbell({ stateRoot: options.stateRoot }) : null;
  // the desktop agents each plug lists are on the Doorbell as the receiver starts and whenever a post arrives (no timer).
  const agentSync = createDesktopAgentSync({ doorbell: rawDoorbell, homeDir, env: options.env || process.env, plugsDirs: options.plugsDirs, stateRoot: options.stateRoot, windowMs: options.agentWindowMs ?? 15000, requireDiscovery: true });
  const doorbell = rawDoorbell ? agentSync.wrap(rawDoorbell) : null;
  // Telemetry-driven 15-minute dead-loop watchdog (unref'd 60s timer, 0 churn when idle).
  const watchdog = options.stateRoot && options.disableWatchdog !== true
    ? createDeadLoopWatchdog({
      homeDir,
      env: options.env || process.env,
      platform: options.platform || process.platform,
      plugsDirs: options.plugsDirs,
      stateRoot: options.stateRoot,
      fetchImpl: options.fetchImpl,
      ...(typeof options.getGrantedPaths === 'function' ? { getGrantedPaths: options.getGrantedPaths } : {}),
      ...(typeof options.isPaused === 'function' ? { isPaused: options.isPaused } : {}),
      ...(options.watchdogOptions || {}),
    })
    : null;
  // the one receiver runs inside Node. It starts as soon as this computer's Central connection exists (checked when the connector
  // starts and when an agent first appears: a hook event or a Doorbell registration), never on a timer, and stops with the connector.
  let mail = null, mailStarting = null;
  const sessionWatchers = new Map();
  let sessionWatchTimer = null;
  function stopSessionDirWatchers() {
    if (sessionWatchTimer) { clearTimeout(sessionWatchTimer); sessionWatchTimer = null; }
    for (const watcher of sessionWatchers.values()) { try { watcher.close(); } catch { /* closed */ } }
    sessionWatchers.clear();
  }
  function startSessionDirWatchers() {
    if (!running || mail) return;
    const dirs = typeof agentSync.sessionWatchDirs === 'function' ? agentSync.sessionWatchDirs() : [];
    for (const dir of dirs) {
      if (sessionWatchers.has(dir)) continue;
      try {
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
        const watcher = fs.watch(dir, { persistent: false }, () => {
          if (!running || mail) { stopSessionDirWatchers(); return; }
          if (sessionWatchTimer) return;
          sessionWatchTimer = setTimeout(() => {
            sessionWatchTimer = null;
            if (!running || mail) return;
            agentSync.sync();
            startMail().catch(() => {});
          }, 150);
          if (typeof sessionWatchTimer.unref === 'function') sessionWatchTimer.unref();
        });
        watcher.on('error', () => {
          sessionWatchers.delete(dir);
          try { watcher.close(); } catch { /* closed */ }
        });
        sessionWatchers.set(dir, watcher);
      } catch { /* dir absent or unwatchable */ }
    }
  }
  const readCredentials = () => {
    const query = { homeDir, plugsDirs: options.plugsDirs, env: options.env || process.env };
    if (typeof options.readMailCredentials === 'function') {
      const list = options.readMailCredentials(query);
      return Array.isArray(list) ? list.filter(Boolean) : [];
    }
    if (typeof options.readMailCredential === 'function') {
      const one = options.readMailCredential(query);
      return one ? [one] : [];
    }
    return findMailCredentials(query);
  };
  const readCredential = () => readCredentials()[0] || null;
  // The receiver's state is never silent: health() carries it and <state>/mail-status.json keeps it (a failure keeps its own message, secrets removed).
  const failureText = (error) => String(error && error.message || error).replace(/(token|secret|key|authorization)["':= ]+[^\s"',}]+/gi, '$1 [removed]').slice(0, 500);
  let mailStatus = { state: 'not_started' };
  function setMailStatus(next) {
    if (JSON.stringify({ ...mailStatus, at: 0 }) === JSON.stringify({ ...next, at: 0 })) return;
    mailStatus = { ...next, at: new Date().toISOString() };
    if (!options.stateRoot) return;
    try { fs.mkdirSync(options.stateRoot, { recursive: true }); fs.writeFileSync(path.join(options.stateRoot, 'mail-status.json'), JSON.stringify(mailStatus)); } catch { /* the status is best effort */ }
  }
  // The receiver starts without holding the Node back: the host reaches ready whether or not the receiver has finished starting (its recovery can take
  // minutes on a computer with a long mail history). Its state is "starting" until its stream is open (the receiver's start() is its run loop and never
  // returns while it works, so it is not the signal), then "running", or "failed" with its own message.
  async function startMail() {
    if (options.disableMail === true) { setMailStatus({ state: 'disabled', reason: 'mail disabled' }); return false; }
    if (mail || !running || !doorbell || !options.stateRoot) return false;
    if (mailStarting) return mailStarting;
    mailStarting = (async () => {
      const credentials = readCredentials();
      const credential = credentials[0] || null;
      if (!credential) { setMailStatus({ state: 'waiting_for_connection', reason: 'no Central connection credential was found for any plug' }); return false; }
      // The receiver costs a computer something (a mail history to read, a state file to keep), so it runs only while an agent is on the Doorbell
      // or a live unbound desktop session awaits its binding push from Central. With none, it watches session directories with zero polling.
      const hasAgents = doorbell.list().length > 0;
      const hasUnbound = typeof agentSync.hasUnboundSessions === 'function' && agentSync.hasUnboundSessions();
      if (!hasAgents && !hasUnbound) {
        setMailStatus({ state: 'waiting_for_agent', reason: 'no agent is on the Doorbell' });
        startSessionDirWatchers();
        return false;
      }
      let started;
      try { started = (options.createMail || createNodeMail)({ stateRoot: options.stateRoot, credential, credentials, getCredentials: readCredentials, doorbell, portBus, agentSync, plugsDirs: options.plugsDirs, fetchImpl: options.fetchImpl, ...(typeof options.onUpdateAvailable === 'function' ? { onUpdateAvailable: options.onUpdateAvailable } : {}), ...(typeof options.onAgentsChanged === 'function' ? { onAgentsChanged: options.onAgentsChanged } : {}), onRunning: () => { if (mail === started) setMailStatus({ state: 'running' }); } }); }
      catch (error) { setMailStatus({ state: 'failed', error: failureText(error) }); return false; }
      mail = started;
      stopSessionDirWatchers();
      setMailStatus({ state: 'starting' });
      Promise.resolve().then(() => started.start?.()).then(
        () => { if (mail === started) setMailStatus({ state: 'running' }); },
        (error) => { if (mail === started) mail = null; setMailStatus({ state: 'failed', error: failureText(error) }); },
      );
      return true;
    })().finally(() => { mailStarting = null; });
    return mailStarting;
  }
  const shortId = (value) => {
    const s = String(value || '').trim();
    return s.length > 10 ? s.slice(0, 8) : s;
  };
  const agentsState = Object.freeze({
    async getState() {
      const entries = doorbell ? doorbell.list() : [];
      const roster = mail && typeof mail.getRoster === 'function'
        ? await mail.getRoster().catch(() => [])
        : [];
      const rosterById = new Map(roster.map((r) => [r.id, r]));
      const leases = mail && typeof mail.getLeases === 'function'
        ? mail.getLeases()
        : [];
      const leaseByAgent = new Map(leases.map((l) => [l.agentId, l]));
      const activeAgents = entries.map((entry) => ({
        agentId: entry.agentId,
        sessionId: entry.sessionId || entry.agentId,
        plug: entry.plug || '',
      }));
      const localConflicts = typeof agentSync.detectLocalWakeConflicts === 'function'
        ? agentSync.detectLocalWakeConflicts({ activeAgents })
        : [];
      const localConflictByAgent = new Map(localConflicts.map((c) => [c.agentId, c]));
      const agents = [];
      const conflicts = [];
      for (const entry of entries) {
        const sessionId = entry.sessionId || entry.agentId;
        const plug = entry.plug || '';
        const runtimeLabel = typeof agentSync.plugLabel === 'function' ? agentSync.plugLabel(plug) : (plug || 'Runtime');
        const rosterRow = rosterById.get(entry.agentId);
        const name = (entry.displayName && String(entry.displayName).trim())
          || (rosterRow && rosterRow.name)
          || shortId(entry.agentId);
        const centralLease = leaseByAgent.get(entry.agentId) || null;
        const localConflict = localConflictByAgent.get(entry.agentId) || null;
        let wakeStatus = 'active';
        let conflictKind = null;
        let holderSessionId = null;
        let holderRuntime = null;
        if (centralLease && centralLease.sessionId && sessionId && centralLease.sessionId !== sessionId) {
          wakeStatus = 'conflict';
          conflictKind = 'other_session';
          holderSessionId = centralLease.sessionId;
          holderRuntime = centralLease.runtime ? (typeof agentSync.plugLabel === 'function' ? agentSync.plugLabel(centralLease.runtime) : centralLease.runtime) : null;
        } else if (localConflict) {
          wakeStatus = 'conflict';
          conflictKind = 'legacy_binding';
          holderSessionId = localConflict.holderSessionId || null;
          holderRuntime = localConflict.runtimeLabel || runtimeLabel;
        }
        const row = {
          agentId: entry.agentId,
          name,
          plug,
          runtimeLabel,
          sessionId,
          shortSessionId: shortId(sessionId),
          wakeStatus,
          ...(conflictKind ? { conflictKind, holderSessionId, holderRuntime } : {}),
        };
        agents.push(row);
        if (conflictKind) {
          conflicts.push({
            agentId: entry.agentId,
            agentName: name,
            plug,
            runtimeLabel,
            sessionId,
            shortSessionId: shortId(sessionId),
            conflictKind,
            holderSessionId,
            shortHolderSessionId: shortId(holderSessionId),
            holderRuntime,
          });
        }
      }
      const rawUnbound = typeof agentSync.unboundSessions === 'function' ? agentSync.unboundSessions() : [];
      const unbound = rawUnbound.map((item) => ({
        sessionId: item.sessionId,
        shortSessionId: shortId(item.sessionId),
        plug: item.plug,
        runtimeLabel: item.runtimeLabel,
      }));
      return { agents, unbound, conflicts, roster };
    },
    async bindSession({ sessionId, agentId, runtime, switchWake = true } = {}) {
      const cleanSession = String(sessionId || '').trim();
      const cleanAgent = String(agentId || '').trim();
      const cleanRuntime = String(runtime || '').trim();
      if (!cleanSession || !cleanAgent) {
        return { ok: false, message: 'Choose an agent and a chat to bind.' };
      }
      if (!mail) await startMail();
      if (!mail || typeof mail.bindSession !== 'function') {
        return { ok: false, message: 'Connect to NLC Central first to bind a chat.' };
      }
      const res = await mail.bindSession({ sessionId: cleanSession, agentId: cleanAgent, runtime: cleanRuntime || undefined, switchWake: Boolean(switchWake) });
      if (switchWake && typeof agentSync.reconcileWakeConflict === 'function') {
        agentSync.reconcileWakeConflict({ plug: cleanRuntime, agentId: res?.agentId || cleanAgent, sessionId: cleanSession });
      }
      agentSync.sync();
      if (typeof options.onAgentsChanged === 'function') {
        try { options.onAgentsChanged('bind'); } catch { /* isolate */ }
      }
      return {
        ok: true,
        agentId: res?.agentId || cleanAgent,
        agentName: res?.agentName || cleanAgent,
        sessionId: cleanSession,
        message: `Bound chat to ${res?.agentName || cleanAgent}.`,
      };
    },
    async switchWake({ agentId, sessionId, runtime } = {}) {
      const cleanAgent = String(agentId || '').trim();
      const cleanSession = String(sessionId || '').trim();
      const cleanRuntime = String(runtime || '').trim();
      if (!cleanAgent || !cleanSession) {
        return { ok: false, message: 'Agent and session are required to switch wakes.' };
      }
      if (typeof agentSync.reconcileWakeConflict === 'function') {
        agentSync.reconcileWakeConflict({ plug: cleanRuntime, agentId: cleanAgent, sessionId: cleanSession });
      }
      if (!mail) await startMail();
      if (mail && typeof mail.switchWakeLease === 'function') {
        await mail.switchWakeLease({ agentId: cleanAgent, sessionId: cleanSession, runtime: cleanRuntime || undefined });
      }
      agentSync.sync();
      if (typeof options.onAgentsChanged === 'function') {
        try { options.onAgentsChanged('lease'); } catch { /* isolate */ }
      }
      return { ok: true, agentId: cleanAgent, sessionId: cleanSession, message: 'Wakes switched to this chat.' };
    },
  });
  const service = Object.freeze({
    async handleLifecycle(body) {
      const plug = String(body?.plug || body?.runtime || '');
      if (!body || !PLUG_NAME.test(plug)) throw bad('Name the plug: lowercase letters, digits and dashes.');
      if (!body.input || typeof body.input !== 'object' || Array.isArray(body.input)) throw bad('Send the existing host event as input, a JSON object.');
      const port = hookPort(body.port || body.input.hook_event_name);
      if (!port) throw bad('Use one of the five hook ports: ' + HOOK_PORTS.join(', ') + '.');
      if (!running) throw Object.assign(new Error('central_unavailable'), { status: 503 });
      const host = {};
      for (const key of Object.keys(body.host || {})) if (IDENTITY_KEY.test(key) && typeof body.host[key] === 'string') host[key] = body.host[key];
      host.NLC_RUNTIME_ID = plug;
      const event = { runtime: plug, input: body.input, host, ...plugLocations(body, homeDir) };
      knownPlugs.add(plug);
      lastEvent = { runtime: plug, event: port, at: new Date().toISOString() };
      portBus.emit({ port, plug, agentId: host.NLC_AGENT_ID || null, sessionId: host.NLC_SESSION_ID || null, input: body.input, at: lastEvent.at });
      if (!mail) startMail().catch(() => {});
      try {
        const result = await execute(event);
        if (!result || result.exitCode !== 0 || typeof result.stdout !== 'string') throw Error('transport_failed');
        // Only a complete host packet is successful; partial output must invoke the adapter's legacy fallback.
        const packet = JSON.parse(result.stdout);
        if (!packet || typeof packet !== 'object' || Array.isArray(packet)) throw Error('transport_invalid');
        completed++;
        return { stdout: result.stdout, exitCode: 0 };
      } catch {
        failed++;
        throw Object.assign(new Error('central_unavailable'), { status: 503 });
      }
    },
    getPorts() { return describePorts(); },
    // The agents on the Doorbell, for OpenSky's choice of AI.
    listDoorbell() { return doorbell ? doorbell.list() : []; },
    async handleDoorbell(action, body) {
      if (!doorbell) throw Object.assign(new Error('doorbell_unavailable'), { status: 503 });
      if (action === 'register') {
        const registered = await agentSync.registerDoorbell(body || {});
        if (mail) {
          if (typeof mail.notifyDoorbellChanged === 'function') mail.notifyDoorbellChanged();
        } else {
          startMail().catch(() => {});
        }
        return registered;
      }
      if (action === 'unregister') {
        const removed = doorbell.unregister(body || {});
        if (mail && removed?.removed && typeof mail.notifyDoorbellChanged === 'function') mail.notifyDoorbellChanged();
        return removed;
      }
      if (action === 'ring') return doorbell.ring(body || {});
      if (action === 'self-test') return doorbell.selfTest(body || {});
      if (action === 'ack') {
        const req = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
        const reqAgentId = typeof req.agentId === 'string' ? req.agentId.trim() : '';
        if (!reqAgentId) {
          throw Object.assign(new Error('agent_id_required'), {
            status: 400,
            body: { ok: false, error: 'agent_id_required', hint: 'Provide agentId to acknowledge a doorbell wake.' },
          });
        }
        const listed = typeof doorbell.listCached === 'function' ? doorbell.listCached() : doorbell.list();
        const entry = listed.find((item) => item.agentId === reqAgentId || (item.sessionId && item.sessionId === reqAgentId)) || null;
        if (!entry) {
          throw Object.assign(new Error('agent_not_registered'), {
            status: 404,
            body: { ok: false, error: 'agent_not_registered', hint: 'No registered agent matches agentId.' },
          });
        }
        if (typeof req.chatAnchor === 'string' && req.chatAnchor.length > 0 && req.chatAnchor !== entry.chatAnchor) {
          throw Object.assign(new Error('chat_anchor_mismatch'), {
            status: 409,
            body: { ok: false, error: 'chat_anchor_mismatch', hint: 'chatAnchor does not match the registered chatAnchor for this agent.' },
          });
        }
        const hasMarker = typeof req.marker === 'string' && Boolean(req.marker.trim());
        const hasFilenameDigest = typeof req.filename === 'string' && Boolean(req.filename) && typeof req.digest === 'string' && Boolean(req.digest);
        if (!hasMarker && !hasFilenameDigest) {
          throw Object.assign(new Error('marker_required'), {
            status: 400,
            body: { ok: false, error: 'marker_required', hint: 'Provide marker or both filename and digest.' },
          });
        }
        if (hasMarker && typeof doorbell.resolveSelfTestAck === 'function') {
          const selfTestResult = doorbell.resolveSelfTestAck({
            agentId: entry.agentId,
            marker: req.marker.trim(),
            chatAnchor: req.chatAnchor,
          });
          if (selfTestResult) return selfTestResult;
        }
        if (!mail || typeof mail.acknowledgeDoorbell !== 'function') {
          throw Object.assign(new Error('unknown_marker'), {
            status: 404,
            body: { ok: false, error: 'unknown_marker', hint: 'No active pending or unsettled AgentMail matches this marker for the agent.' },
          });
        }
        return mail.acknowledgeDoorbell({
          agentId: entry.agentId,
          marker: req.marker,
          filename: req.filename,
          digest: req.digest,
          sessionId: req.sessionId,
          receivedAt: req.receivedAt,
          entry,
        });
      }
      throw Object.assign(new Error('not_found'), { status: 404 });
    },
    handleDoorbellStream(request, response, query) {
      if (!doorbell || typeof doorbell.openStream !== 'function') {
        throw Object.assign(new Error('doorbell_unavailable'), { status: 503 });
      }
      return doorbell.openStream(request, response, query || {});
    },
    // Memo on a PC. The one Carrier Memo code (memoHookInput, then the receiver's naturalHook) answers the agent's hook.
    async handleMemoHook(body) {
      let input;
      try { input = memoHookInput(body); } catch (error) { throw bad(error.message); }
      // The caller must be this computer's own linked agent, as the app's Memo route requires: the installation's principal digest and the runtime the agent registered with.
      const credentials = readCredentials();
      if (!credentials.length) throw Object.assign(new Error('memo_unavailable'), { status: 503 });
      // A session can be named by two entries: the agent it serves and a listing keyed by the session id itself. The agent is the one a Memo is addressed to.
      const agentId = input.trustedBinding.recipientId;
      const named = doorbell ? doorbell.list().filter((item) => item.agentId === agentId || (item.sessionId && item.sessionId === agentId)) : [];
      const entry = named.find((item) => item.agentId !== agentId) || named[0];
      if (!credentials.some((c) => equal(body.localPrincipalDigest, c.localPrincipalDigest)) || !entry || entry.plug !== body.runtime) throw Object.assign(new Error('memo_caller_refused'), { status: 403 });
      // a helper (subagent) shares its parent's session id and its hook input carries agent_id; the main agent's has none. A helper is never answered: the receiver is not asked, so the main agent's Memo is neither shown to the helper nor consumed.
      const helperId = body.agent_id !== undefined ? body.agent_id : body.agentId;
      if (typeof helperId === 'string' ? helperId.trim() : helperId) return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: '' }, releasedMemos: [], surfaceReceipts: [], errors: [] };
      if (!mail) await startMail();
      if (!mail || typeof mail.naturalHook !== 'function') throw Object.assign(new Error('memo_unavailable'), { status: 503 });
      // The hook may name the agent by the session it is live on; the Memo store knows the agent by its own id.
      return mail.naturalHook(entry.agentId === agentId ? input : memoHookInput({ ...body, runtimeAgentHandle: entry.agentId }));
    },
    getWatchdogStatus() {
      return watchdog ? watchdog.status() : { running: false, paused: false, lastTickAt: null, activeInspected: 0, recentEvents: [] };
    },
    async runWatchdogTick() {
      if (!watchdog) return { inspected: 0, events: [] };
      return watchdog.tick();
    },
    setPaused(paused) {
      if (watchdog && typeof watchdog.setPaused === 'function') return watchdog.setPaused(Boolean(paused));
      return Boolean(paused);
    },
    notifyWake(reason = 'wake') {
      if (!running) return false;
      if (mail && typeof mail.notifyWake === 'function') return mail.notifyWake(reason);
      if (!mail) {
        try { agentSync.sync(); } catch { /* best-effort */ }
        startMail().catch(() => {});
      }
      return false;
    },
    notifyCredentialsUpdated() {
      if (mail) {
        try {
          if (typeof mail.reloadCredentials === 'function') mail.reloadCredentials();
          else if (typeof mail.provider?.reloadCredentials === 'function') mail.provider.reloadCredentials();
        } catch { /* best effort */ }
      } else if (running) {
        startMail().catch(() => {});
      }
    },
    agentsState,
    portBus,
  });
  const descriptor = {
    manifest: { apiVersion: MODULE_API_VERSION, id: 'central', version: '1.0.0', dependsOn: [] },
    create: () => ({
      async start() {
        running = true;
        agentSync.sync();
        if (watchdog) watchdog.start();
        await startMail();
        if (options.disableMail !== true) {
          // A runtime with a live app directory must not delay other runtimes at launch.
          agentSync.refreshRegistrations().then(updated => {
            if (running && updated) { agentSync.sync(); return startMail(); }
          }).catch(() => {});
        }
      },
      health() { return { ok: running, transport: transportHealth({ ...options, plugs: [...knownPlugs] }), completed, failed, lastEvent, mail: mailStatus, ...(watchdog ? { watchdog: watchdog.status() } : {}) }; },
      async stop() {
        running = false;
        stopSessionDirWatchers();
        if (rawDoorbell && typeof rawDoorbell.close === 'function') { try { rawDoorbell.close(); } catch { /* closing must not fail */ } }
        if (watchdog) { try { await watchdog.stop(); } catch { /* stopping must not fail */ } }
        const stopping = mail; mail = null;
        if (stopping) { try { await stopping.stop(); } catch { /* stopping must not fail */ } }
      },
    }),
  };
  return Object.freeze({ descriptor, service });
}
module.exports = { createCentralConnector };
