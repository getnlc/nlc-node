'use strict';
// Runtime-agnostic local OpenSky MCP stdio bridge (JSON-RPC 2.0 over newline-delimited stdio).
// Pure built-in Node.js CJS (zero external dependencies) for SEA bundling inside NLC Node Host.
// All diagnostics go strictly to stderr; stdout is reserved exclusively for JSON-RPC frames.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { resolveStateRoot } = require('./local-state.cjs');
const { readLocalEndpoint } = require('./local-endpoint.cjs');

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = Object.freeze({ name: 'nlc-opensky', version: '0.1.0' });
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_REQUEST_TIMEOUT_MS = 115_000;

const OPENSKY_TOOLS = Object.freeze([
  Object.freeze({
    name: 'skydive_voice',
    description: 'Only when a message says your person is talking to you through OpenSky: call it with the id from that message to get their words and a picture of their screen, then again with the id and your answer.',
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        id: Object.freeze({ type: 'string', maxLength: 64 }),
        answer: Object.freeze({ type: 'string', maxLength: 20000, description: 'The words to say to the person, or the steps as JSON, as the instructions describe.' }),
      }),
      required: Object.freeze(['id']),
      additionalProperties: false,
    }),
  }),
  Object.freeze({
    name: 'skydive_status',
    description: 'Check OpenSky status on this computer (enabled, installed, sidecar running, version, mode, and pending confirmations).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({}),
      additionalProperties: false,
    }),
  }),
  Object.freeze({
    name: 'skydive_capture',
    description: 'Capture a fresh screenshot of this computer (full display, active/target window, or explicit desktop crop) for visual grounding, returning an image block plus display, DPI scaleFactor, logicalBounds, captureBounds, imageWidth, imageHeight, scaleX, scaleY, normBounds, frontApp, frontWindow, and optional interactive UI controls.',
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        display: Object.freeze({ type: 'integer', minimum: 0, description: 'Zero-based display index (default 0; auto-selected when window is specified and display is omitted).' }),
        window: Object.freeze({ type: 'string', maxLength: 200, description: 'Capture a specific window at crisp resolution: "active" for the foreground window, or a window title / app name substring match.' }),
        crop: Object.freeze({
          type: 'object',
          description: 'Explicit crop rectangle in desktop/display logical coordinates.',
          properties: Object.freeze({
            x: Object.freeze({ type: 'number' }),
            y: Object.freeze({ type: 'number' }),
            width: Object.freeze({ type: 'number', exclusiveMinimum: 0 }),
            height: Object.freeze({ type: 'number', exclusiveMinimum: 0 }),
          }),
          required: Object.freeze(['x', 'y', 'width', 'height']),
          additionalProperties: false,
        }),
        maxWidth: Object.freeze({ type: 'integer', minimum: 320, maximum: 3840, description: 'Maximum image width in pixels applied to the captured display or cropped window (default 1280).' }),
        quality: Object.freeze({ type: 'integer', minimum: 30, maximum: 95, description: 'JPEG quality between 30 and 95.' }),
        includeControls: Object.freeze({ type: 'boolean', description: 'Include detected interactive UI controls alongside the screenshot.' }),
      }),
      additionalProperties: false,
    }),
  }),
  Object.freeze({
    name: 'skydive_controls',
    description: 'List visible interactive UI controls on this computer (for the active window or a targeted background window) with normalized 0-1000 coordinates, roles, labels, opaque ref handles for background UIA actions, and supported UIA patterns.',
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        display: Object.freeze({ type: 'integer', minimum: 0, description: 'Zero-based display index (default 0).' }),
        window: Object.freeze({ type: 'string', maxLength: 200, description: 'Optional target window ("active" or title/app substring) to inspect in the background without stealing focus.' }),
        includeEditable: Object.freeze({ type: 'boolean', description: 'Include editable text/combo controls that support ValuePattern (default true).' }),
        maxControls: Object.freeze({ type: 'integer', minimum: 1, maximum: 96, description: 'Maximum number of controls to return (1-96).' }),
      }),
      additionalProperties: false,
    }),
  }),
  Object.freeze({
    name: 'skydive_draw',
    description: 'Draw temporary visual guide overlays (circle, box, arrow, line, label, numbers, or clear) on this computer using normalized 0-1000 coordinates.',
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        shapes: Object.freeze({
          type: 'array',
          minItems: 1,
          maxItems: 32,
          description: 'List of 1 to 32 overlay shapes to draw.',
          items: Object.freeze({
            type: 'object',
            properties: Object.freeze({
              kind: Object.freeze({ type: 'string', enum: Object.freeze(['circle', 'box', 'arrow', 'line', 'label', 'numbers', 'clear']) }),
              x: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              y: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              r: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              w: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              h: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              x1: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              y1: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              x2: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              y2: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              text: Object.freeze({ type: 'string', maxLength: 120 }),
              color: Object.freeze({ type: 'string', description: 'Hex color such as #2563EB.' }),
              ttlMs: Object.freeze({ type: 'integer', minimum: 500, maximum: 30000 }),
              strokeWidth: Object.freeze({ type: 'number', minimum: 1, maximum: 24 }),
              rx: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              square: Object.freeze({ type: 'boolean' }),
              show: Object.freeze({ type: 'boolean' }),
              points: Object.freeze({ type: 'array', items: Object.freeze({ type: 'object' }) }),
              items: Object.freeze({ type: 'array', items: Object.freeze({ type: 'object' }) }),
              entries: Object.freeze({ type: 'array', items: Object.freeze({ type: 'object' }) }),
            }),
          }),
        }),
        kind: Object.freeze({ type: 'string', enum: Object.freeze(['circle', 'box', 'arrow', 'line', 'label', 'numbers', 'clear']) }),
        x: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        y: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        r: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        w: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        h: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        x1: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        y1: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        x2: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        y2: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        text: Object.freeze({ type: 'string', maxLength: 120 }),
        color: Object.freeze({ type: 'string' }),
        ttlMs: Object.freeze({ type: 'integer', minimum: 500, maximum: 30000 }),
        strokeWidth: Object.freeze({ type: 'number', minimum: 1, maximum: 24 }),
        rx: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        square: Object.freeze({ type: 'boolean' }),
        show: Object.freeze({ type: 'boolean' }),
        points: Object.freeze({ type: 'array', items: Object.freeze({ type: 'object' }) }),
        items: Object.freeze({ type: 'array', items: Object.freeze({ type: 'object' }) }),
        entries: Object.freeze({ type: 'array', items: Object.freeze({ type: 'object' }) }),
      }),
    }),
  }),
  Object.freeze({
    name: 'skydive_act',
    description: 'Perform a single desktop action or an ordered batch of up to 8 steps (click, double_click, right_click, move, type, press, scroll, open, wait, invoke, toggle, select, set_value) using 0-1000 normalized coordinates or background Windows UI Automation controlRef handles (zero mouse movement / focus steal via InvokePattern, ValuePattern, TogglePattern, SelectionItemPattern), with focus/target guards, local confirmation for risky actions, and optional post-action screenshot (includeScreenshot:true).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({ type: 'string', enum: Object.freeze(['click', 'double_click', 'right_click', 'move', 'type', 'press', 'scroll', 'open', 'wait', 'invoke', 'toggle', 'select', 'set_value']) }),
        steps: Object.freeze({
          type: 'array',
          minItems: 1,
          maxItems: 8,
          description: 'Ordered list of 1 to 8 action steps.',
          items: Object.freeze({
            type: 'object',
            properties: Object.freeze({
              action: Object.freeze({ type: 'string', enum: Object.freeze(['click', 'double_click', 'right_click', 'move', 'type', 'press', 'scroll', 'open', 'wait', 'invoke', 'toggle', 'select', 'set_value']) }),
              x: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              y: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
              controlRef: Object.freeze({ type: 'string', maxLength: 64, description: 'Opaque control ref handle returned by skydive_controls for background UIA targeting.' }),
              window: Object.freeze({ type: 'string', maxLength: 200 }),
              background: Object.freeze({ type: 'boolean' }),
              mode: Object.freeze({ type: 'string', enum: Object.freeze(['auto', 'uia', 'input']) }),
              fallbackToInput: Object.freeze({ type: 'boolean' }),
              text: Object.freeze({ type: 'string', maxLength: 2000 }),
              key: Object.freeze({ type: 'string', maxLength: 100 }),
              dx: Object.freeze({ type: 'number' }),
              dy: Object.freeze({ type: 'number' }),
              ms: Object.freeze({ type: 'number', minimum: 0, maximum: 15000 }),
              durationMs: Object.freeze({ type: 'number', minimum: 0, maximum: 15000 }),
              slow: Object.freeze({ type: 'boolean' }),
              effect: Object.freeze({ type: 'string', enum: Object.freeze(['none', 'pay', 'delete', 'send', 'move', 'run', 'agree']) }),
              expectedWindow: Object.freeze({ type: 'string', maxLength: 200 }),
              expectedApp: Object.freeze({ type: 'string', maxLength: 200 }),
              expectedLabel: Object.freeze({ type: 'string', maxLength: 200 }),
              expectedControl: Object.freeze({ type: 'string', maxLength: 200 }),
              staleTargetCheck: Object.freeze({ type: 'boolean' }),
              label: Object.freeze({ type: 'string', maxLength: 120 }),
              target: Object.freeze({ type: 'string', maxLength: 120 }),
            }),
            required: Object.freeze(['action']),
          }),
        }),
        x: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        y: Object.freeze({ type: 'number', minimum: 0, maximum: 1000 }),
        text: Object.freeze({ type: 'string', maxLength: 2000 }),
        key: Object.freeze({ type: 'string', maxLength: 100 }),
        dx: Object.freeze({ type: 'number' }),
        dy: Object.freeze({ type: 'number' }),
        ms: Object.freeze({ type: 'number', minimum: 0, maximum: 15000 }),
        durationMs: Object.freeze({ type: 'number', minimum: 0, maximum: 15000 }),
        slow: Object.freeze({ type: 'boolean' }),
        display: Object.freeze({ type: 'integer', minimum: 0 }),
        effect: Object.freeze({ type: 'string', enum: Object.freeze(['none', 'pay', 'delete', 'send', 'move', 'run', 'agree']) }),
        risk: Object.freeze({ type: 'string' }),
        intent: Object.freeze({ type: 'string' }),
        label: Object.freeze({ type: 'string', maxLength: 120 }),
        target: Object.freeze({ type: 'string', maxLength: 120 }),
        sensitive: Object.freeze({ type: 'boolean' }),
        isPasswordField: Object.freeze({ type: 'boolean' }),
        confirm: Object.freeze({ type: 'boolean' }),
        requireConfirm: Object.freeze({ type: 'boolean' }),
        expectedWindow: Object.freeze({ type: 'string', maxLength: 200 }),
        expectedApp: Object.freeze({ type: 'string', maxLength: 200 }),
        expectedLabel: Object.freeze({ type: 'string', maxLength: 200 }),
        expectedControl: Object.freeze({ type: 'string', maxLength: 200 }),
        staleTargetCheck: Object.freeze({ type: 'boolean' }),
        background: Object.freeze({ type: 'boolean', description: 'When true, execute via background Windows UI Automation (InvokePattern/ValuePattern/TogglePattern/SelectionItemPattern) without moving the cursor or stealing focus.' }),
        mode: Object.freeze({ type: 'string', enum: Object.freeze(['auto', 'uia', 'input']), description: 'Execution mode: "uia" (strict background UIA), "auto" (UIA-first with input fallback), or "input" (hardware mouse/keyboard).' }),
        controlRef: Object.freeze({ type: 'string', maxLength: 64, description: 'Opaque control ref handle from skydive_controls for background UIA execution (auto UIA-first).' }),
        window: Object.freeze({ type: 'string', maxLength: 200, description: 'Optional target window title/app substring for background UIA actions.' }),
        fallbackToInput: Object.freeze({ type: 'boolean', description: 'When true with background/mode:"uia", fall back to cursor/keyboard input if the target does not support UIA patterns.' }),
        coordSpace: Object.freeze({
          type: 'string',
          enum: Object.freeze(['display', 'capture']),
          description: 'Coordinate space for x/y (0-1000): "display" (default, full display logicalBounds) or "capture" (relative to captureBounds from explicit captureBounds or last skydive_capture).',
        }),
        captureBounds: Object.freeze({
          type: 'object',
          description: 'Optional captureBounds {x, y, width, height} in desktop logical coordinates when using coordSpace:"capture".',
          properties: Object.freeze({
            x: Object.freeze({ type: 'number' }),
            y: Object.freeze({ type: 'number' }),
            width: Object.freeze({ type: 'number', exclusiveMinimum: 0 }),
            height: Object.freeze({ type: 'number', exclusiveMinimum: 0 }),
          }),
          required: Object.freeze(['x', 'y', 'width', 'height']),
          additionalProperties: false,
        }),
        includeScreenshot: Object.freeze({
          type: 'boolean',
          description: 'When true, capture and return the updated screenshot + captureBounds directly in this tool response after the action settles.',
        }),
        captureOptions: Object.freeze({
          type: 'object',
          description: 'Optional capture settings when includeScreenshot is true.',
          properties: Object.freeze({
            display: Object.freeze({ type: 'integer', minimum: 0 }),
            window: Object.freeze({ type: 'string', maxLength: 200 }),
            crop: Object.freeze({
              type: 'object',
              properties: Object.freeze({
                x: Object.freeze({ type: 'number' }),
                y: Object.freeze({ type: 'number' }),
                width: Object.freeze({ type: 'number', exclusiveMinimum: 0 }),
                height: Object.freeze({ type: 'number', exclusiveMinimum: 0 }),
              }),
              required: Object.freeze(['x', 'y', 'width', 'height']),
              additionalProperties: false,
            }),
            maxWidth: Object.freeze({ type: 'integer', minimum: 320, maximum: 3840 }),
            quality: Object.freeze({ type: 'integer', minimum: 30, maximum: 95 }),
            includeControls: Object.freeze({ type: 'boolean' }),
            settleDelayMs: Object.freeze({ type: 'integer', minimum: 0, maximum: 3000 }),
          }),
          additionalProperties: false,
        }),
        localApprovalToken: Object.freeze({ type: 'string', description: 'Single-use approvalId minted when the person at this computer confirms a PAUSED action.' }),
      }),
    }),
  }),
  Object.freeze({
    name: 'skydive_stop',
    description: 'Immediately halt active OpenSky actions, clear on-screen overlays, and cancel pending confirmations on this computer.',
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({}),
      additionalProperties: false,
    }),
  }),
]);

const TOOL_NAMES = new Set(OPENSKY_TOOLS.map((t) => t.name));

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readLocalCredentials(stateRoot) {
  // The key before the port: the Node makes a new key at every start, after removing its old port.
  let token = '';
  let endpoint = null;
  try {
    token = fs.readFileSync(path.join(stateRoot, 'token'), 'utf8').trim();
    endpoint = readLocalEndpoint(stateRoot);
  } catch {
    return null;
  }
  if (!token || !endpoint || !Number.isInteger(endpoint.port)) return null;
  return { host: endpoint.host, port: endpoint.port, token };
}

function postLocalCall({ host, port, token, tool, args, caller = 'local-mcp', timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const bodyText = JSON.stringify({ tool, args: args && typeof args === 'object' ? args : {}, caller });
    let connected = false;
    let settled = false;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const req = http.request({
      hostname: host,
      port,
      path: '/v1/skydive/local-call',
      method: 'POST',
      agent: false,
      headers: {
        Host: `${host}:${port}`,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyText),
        Connection: 'close',
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
        finish(null, { status: res.statusCode || 500, json, raw });
      });
      res.on('error', (err) => {
        err.afterConnect = true;
        finish(err);
      });
    });

    req.on('socket', (socket) => {
      socket.once('connect', () => { connected = true; });
    });

    req.on('timeout', () => {
      const err = new Error('NLC Node request timed out.');
      err.code = 'ETIMEDOUT';
      err.afterConnect = connected;
      req.destroy(err);
    });

    req.on('error', (err) => {
      err.afterConnect = connected;
      finish(err);
    });

    req.write(bodyText);
    req.end();
  });
}

function extractImageBlock(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  if (typeof result.data === 'string' && result.data && typeof result.mimeType === 'string' && /^image\//i.test(result.mimeType)) {
    return { mimeType: result.mimeType.toLowerCase(), data: result.data };
  }
  if (typeof result.dataUrl === 'string' && result.dataUrl) {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(result.dataUrl.trim());
    if (match) {
      return { mimeType: match[1].toLowerCase(), data: match[2].replace(/\s+/g, '') };
    }
  }
  return null;
}

function formatToolResult(tool, result) {
  const image = extractImageBlock(result);
  if (image) {
    const meta = { ...result };
    delete meta.data;
    delete meta.dataUrl;
    return {
      content: [
        { type: 'text', text: JSON.stringify({ ...meta, image: 'Returned as the image block of this reply.' }, null, 2) },
        { type: 'image', mimeType: image.mimeType, data: image.data },
      ],
    };
  }
  const nestedImage = result && typeof result === 'object' && !Array.isArray(result) && result.screenshot
    ? extractImageBlock(result.screenshot)
    : null;
  if (nestedImage) {
    const shotMeta = { ...result.screenshot };
    delete shotMeta.data;
    delete shotMeta.dataUrl;
    shotMeta.image = 'Returned as the image block of this reply.';
    const meta = { ...result, screenshot: shotMeta };
    return {
      content: [
        { type: 'text', text: JSON.stringify(meta, null, 2) },
        { type: 'image', mimeType: nestedImage.mimeType, data: nestedImage.data },
      ],
    };
  }
  return {
    content: [
      { type: 'text', text: JSON.stringify(result !== undefined ? result : { ok: true, tool }, null, 2) },
    ],
  };
}

function formatErrorResult(payload) {
  return {
    content: [
      { type: 'text', text: JSON.stringify(payload, null, 2) },
    ],
    isError: true,
  };
}

function offlineError(message = 'NLC Node is not running on this computer.') {
  return formatErrorResult({ ok: false, code: 'OFFLINE', message });
}

async function invokeLocalTool({
  stateRoot,
  tool,
  args = {},
  caller = 'local-mcp',
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
}) {
  if (!TOOL_NAMES.has(tool)) {
    return formatErrorResult({
      ok: false,
      code: 'BAD_ARGUMENT',
      message: `Unknown OpenSky tool "${String(tool || '').slice(0, 60)}".`,
    });
  }

  const isAct = tool === 'skydive_act';
  const maxAttempts = 2;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const creds = readLocalCredentials(stateRoot);
    if (!creds) {
      if (attempt === 0 && retryDelayMs > 0) {
        // One brief check only if a restart happened mid-call? No: if missing on first read, fail fast cleanly.
      }
      return offlineError();
    }

    let response;
    try {
      response = await postLocalCall({
        host: creds.host,
        port: creds.port,
        token: creds.token,
        tool,
        args,
        caller,
        timeoutMs,
      });
    } catch (err) {
      const code = err && typeof err.code === 'string' ? err.code : '';
      const canRetryConn = attempt === 0 && (
        isAct
          ? code === 'ECONNREFUSED'
          : (code === 'ECONNREFUSED' || (code === 'ECONNRESET' && !err.afterConnect) || code === 'ECONNRESET')
      );
      if (canRetryConn) {
        await delay(retryDelayMs);
        continue;
      }
      if (code === 'ECONNREFUSED') {
        return offlineError();
      }
      return formatErrorResult({
        ok: false,
        code: 'OFFLINE',
        message: err && err.message ? String(err.message) : 'NLC Node could not be reached.',
        ...(code ? { details: { networkCode: code } } : {}),
      });
    }

    if (response.status === 401 && attempt === 0 && !isAct) {
      await delay(retryDelayMs);
      continue;
    }

    const body = response.json && typeof response.json === 'object' ? response.json : null;
    if (response.status >= 200 && response.status < 300 && body && body.ok === true) {
      return formatToolResult(tool, body.result);
    }

    const errCode = (body && typeof body.code === 'string' && body.code)
      ? body.code
      : (response.status === 401 || response.status === 403 ? 'NOT_GRANTED' : (response.status === 409 ? 'PAUSED' : (response.status === 400 ? 'BAD_ARGUMENT' : 'OFFLINE')));
    const errMessage = (body && (body.message || body.error))
      ? String(body.message || body.error)
      : `NLC Node returned HTTP ${response.status}.`;
    const errPayload = {
      ok: false,
      code: errCode,
      message: errMessage,
      ...(body && body.details && typeof body.details === 'object' ? { details: body.details } : {}),
    };
    return formatErrorResult(errPayload);
  }

  return offlineError();
}

function runOpenskyMcp({
  stateRoot = process.env.NLC_NODE_STATE_DIR || resolveStateRoot(),
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve) => {
    let buffer = '';
    let ended = false;
    let inFlight = 0;

    function writeFrame(frame) {
      try {
        output.write(`${JSON.stringify(frame)}\n`);
      } catch (err) {
        try { stderr.write(`[nlc-opensky] stdout write failed: ${err.message}\n`); } catch {}
      }
    }

    function maybeFinish() {
      if (ended && inFlight === 0) resolve();
    }

    async function handleMessage(msg) {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
        return;
      }
      const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
      const method = typeof msg.method === 'string' ? msg.method : '';

      // JSON-RPC notifications have no id and MUST NOT produce a response.
      if (!hasId) return;

      try {
        if (method === 'initialize') {
          const requestedVersion = msg.params && typeof msg.params.protocolVersion === 'string' && msg.params.protocolVersion.trim()
            ? msg.params.protocolVersion.trim()
            : DEFAULT_PROTOCOL_VERSION;
          writeFrame({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: requestedVersion,
              capabilities: { tools: {} },
              serverInfo: SERVER_INFO,
            },
          });
          return;
        }
        if (method === 'ping') {
          writeFrame({ jsonrpc: '2.0', id: msg.id, result: {} });
          return;
        }
        if (method === 'tools/list') {
          writeFrame({ jsonrpc: '2.0', id: msg.id, result: { tools: OPENSKY_TOOLS } });
          return;
        }
        if (method === 'tools/call') {
          const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
          const tool = typeof params.name === 'string' ? params.name : '';
          const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
          const result = await invokeLocalTool({
            stateRoot,
            tool,
            args,
            caller: 'local-mcp',
            retryDelayMs,
            timeoutMs,
          });
          writeFrame({ jsonrpc: '2.0', id: msg.id, result });
          return;
        }
        writeFrame({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      } catch (err) {
        try { stderr.write(`[nlc-opensky] request error: ${err && err.message ? err.message : String(err)}\n`); } catch {}
        writeFrame({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32603, message: 'Internal error' },
        });
      }
    }

    function processLine(rawLine) {
      const line = rawLine.replace(/\r$/, '').trim();
      if (!line) return;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      inFlight += 1;
      Promise.resolve(handleMessage(parsed))
        .catch((err) => {
          try { stderr.write(`[nlc-opensky] unhandled error: ${err && err.message ? err.message : String(err)}\n`); } catch {}
        })
        .finally(() => {
          inFlight -= 1;
          maybeFinish();
        });
    }

    input.on('data', (chunk) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        processLine(line);
      }
    });

    input.on('end', () => {
      if (buffer.trim()) {
        const tail = buffer;
        buffer = '';
        processLine(tail);
      }
      ended = true;
      maybeFinish();
    });

    input.on('error', (err) => {
      try { stderr.write(`[nlc-opensky] stdin error: ${err && err.message ? err.message : String(err)}\n`); } catch {}
      ended = true;
      maybeFinish();
    });

    if (typeof input.resume === 'function') input.resume();
  });
}

module.exports = {
  OPENSKY_TOOLS,
  SERVER_INFO,
  extractImageBlock,
  formatToolResult,
  invokeLocalTool,
  runOpenskyMcp,
};
