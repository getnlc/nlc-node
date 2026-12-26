'use strict';
// The person's own NLC agent as OpenSky's AI. A spoken request rings the agent on NLC Node's Doorbell, which starts a turn
// in the conversation they already have, with no second sign-in. The agent fetches the request and answers with the
// skydive_voice tool, over the same local connection its other OpenSky tools use. OpenSky carries the steps out itself,
// so Prompt, Auto-Allow and "stop" work as with every other AI.
const http = require('node:http');
const crypto = require('node:crypto');

const MAX_BODY = 8 * 1024 * 1024; // one picture of the screen
const isSteps = (text) => /^\s*(?:```(?:json)?\s*)?\{/.test(text);

// The ring carries their words, so a question that needs no picture is answered in one tool call.
function wakeMessage(id, words) {
  return [
    'Your person is talking to you through OpenSky on this computer and is waiting to hear your answer.',
    `Their words: ${JSON.stringify(String(words || '').slice(0, 2000))}.`,
    `If words alone answer this, with nothing to see on their screen and nothing to do on the computer, call the tool skydive_voice (server nlc-opensky) now with {"id":"${id}","answer":"..."}: one or two short sentences, as spoken aloud.`,
    `Otherwise call it now with {"id":"${id}"} alone. It gives you a picture of their screen and how to answer.`,
    'Answer only through skydive_voice, at once and briefly. Do not use the other OpenSky tools for this request.',
  ].join(' ');
}

function createAgentLink({ agents, ring, firstMs = 45000, roundMs = 60000, nextMs = 50000, log = () => {} } = {}) {
  let server = null;
  let listening = null;
  const key = crypto.randomBytes(24).toString('hex');
  const jobs = new Map();

  // One side of a job waiting for the other. Whoever comes first leaves what it has.
  function hand(job, side, value) {
    const waiting = job[`${side}Waiting`];
    if (waiting) { job[`${side}Waiting`] = null; waiting(value); } else job[`${side}Has`] = value;
  }
  function take(job, side, ms) {
    const had = job[`${side}Has`];
    if (had !== undefined) { job[`${side}Has`] = undefined; return Promise.resolve(had); }
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(null), ms);
      if (timer.unref) timer.unref();
      function done(value) { clearTimeout(timer); job[`${side}Waiting`] = null; resolve(value); }
      job[`${side}Waiting`] = done;
    });
  }
  function end(id, why) {
    const job = jobs.get(id);
    if (!job || job.over) return;
    job.over = why;
    hand(job, 'agent', null);
    hand(job, 'app', { error: why });
    const timer = setTimeout(() => jobs.delete(id), 600000); // long enough to tell a late agent to leave it
    if (timer.unref) timer.unref();
  }

  // OpenSky's side: one round, the words and the picture out, the agent's answer back.
  async function ask(agentId, { id, text, rules, picture }, gone) {
    let job = jobs.get(id);
    if (job?.over) return { error: job.over };
    const first = !job;
    if (first) {
      for (const [other, old] of jobs) if (!old.over) end(other, 'replaced');
      job = { rules };
      jobs.set(id, job);
    }
    gone(() => end(id, 'stopped'));
    job.appHas = undefined;
    hand(job, 'agent', { text, picture });
    if (first) {
      const failed = (error) => { log(`could not ring the agent: ${String(error).slice(0, 200)}`); end(id, 'away'); };
      Promise.resolve().then(() => ring(agentId, wakeMessage(id, text))).then((out) => { if (!out?.ok) failed(out?.error || 'refused'); }, (error) => failed(error?.message));
    }
    const got = await take(job, 'app', job.seen ? roundMs : firstMs);
    if (got === null) { end(id, 'slow'); return { error: 'slow' }; }
    if (got.error) return got;
    if (!isSteps(got.answer)) end(id, 'done');
    return got;
  }

  const over = (why) => ({
    done: true,
    message: why === 'stopped' || why === 'no' || why === 'replaced'
      ? 'The person stopped this request. Do nothing more for it.'
      : why === 'done' ? 'Heard. This request is finished.' : 'This request is over. Do nothing more for it.',
  });

  // The agent's side: the skydive_voice tool.
  async function tool({ id, answer } = {}) {
    const job = jobs.get(String(id || ''));
    if (!job) return over('gone');
    if (job.over) return over(job.over);
    if (typeof answer === 'string' && answer.trim()) {
      // Steps need the picture and how to write them; plain words may come at once.
      if (!job.seen && isSteps(answer)) return { done: false, message: 'Call skydive_voice with the id alone first.' };
      hand(job, 'app', { answer: answer.slice(0, 20000) });
      if (!isSteps(answer)) return over('done');
    }
    const next = await take(job, 'agent', nextMs);
    if (!next) return job.over ? over(job.over) : { done: false, message: 'Still being carried out. Call skydive_voice with the id again.' };
    const first = !job.seen;
    job.seen = true;
    return {
      done: false,
      ...(first ? { instructions: `${job.rules}\nSend your reply as the argument "answer" of skydive_voice, with the same id.` } : {}),
      message: next.text,
      ...(next.picture ? { dataUrl: next.picture } : {}),
    };
  }

  function handle(request, response, agentOf) {
    const send = (status, body) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)); };
    const given = Buffer.from(String(request.headers.authorization || ''));
    const wanted = Buffer.from(`Bearer ${key}`);
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return send(401, {});
    if (request.method !== 'POST' || request.url !== '/ask') return send(404, {});
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; if (body.length > MAX_BODY) request.destroy(); });
    request.on('end', async () => {
      let asked;
      try { asked = JSON.parse(body); } catch { return send(400, {}); }
      const id = String(asked?.id || '');
      if (!id) return send(400, {});
      if (asked.over) { end(id, asked.over === 'no' ? 'no' : 'stopped'); return send(200, {}); }
      const agentId = agentOf();
      if (!agentId || !agents().some((a) => a.id === agentId)) return send(200, { error: 'away' });
      const gone = (fn) => response.once('close', () => { if (!response.writableFinished) fn(); });
      send(200, await ask(agentId, asked, gone));
    });
    return undefined;
  }

  // Where the running OpenSky asks. Only this computer, and only with the key it was sent.
  function address(agentOf) {
    if (!listening) {
      server = http.createServer((request, response) => handle(request, response, agentOf));
      listening = new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}/ask`, key }));
      });
      server.unref();
    }
    return listening;
  }

  function close() {
    for (const id of jobs.keys()) end(id, 'stopped');
    server?.closeAllConnections?.();
    server?.close();
    server = listening = null;
  }

  return { agents, address, tool, close };
}

// The agents this computer can ring, each once, by the name the person knows it by.
function namedAgents(rows) {
  const out = new Map();
  for (const row of rows || []) {
    const name = String(row?.displayName || '').replace(/\s+/g, ' ').trim().slice(0, 48);
    if (name && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(String(row.agentId))) out.set(name, { id: row.agentId, name });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name, 'en')).slice(0, 12);
}

module.exports = { createAgentLink, namedAgents, wakeMessage };
