'use strict';
// Shared non-destructive JSON & TOML MCP server config upserter for runtime plugs.
// - Never corrupts invalid JSON or malformed TOML.
// - Preserves all unrelated keys, servers, comments, and sections byte-for-byte.
// - Idempotent: performs 0 disk writes when already up to date.
// - Snapshots prior state into <stateRoot>/opensky-mcp-before.json (mode 0o600) on first write.
// - Atomic write via unique tmp file + fs.renameSync.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

const BACKUP_FILENAME = 'opensky-mcp-before.json';

function writeFileAtomic(filePath, content, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  const tmp = `${filePath}.nlc-opensky.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fileMode = mode;
  try {
    const stat = fs.statSync(filePath);
    if (typeof stat.mode === 'number' && (stat.mode & 0o777) !== 0) {
      fileMode = stat.mode & 0o777;
    }
  } catch { /* new file */ }
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: fileMode, flag: 'wx' });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function snapshotBeforeWrite(stateRoot, filePath, snapshotValue) {
  if (!stateRoot || !filePath) return;
  try {
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const backupFile = path.join(stateRoot, BACKUP_FILENAME);
    let existing = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed;
    } catch { /* first backup */ }
    if (Object.prototype.hasOwnProperty.call(existing, filePath)) return;
    existing[filePath] = {
      capturedAt: new Date().toISOString(),
      ...snapshotValue,
    };
    writeFileAtomic(backupFile, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // Snapshot failure must never corrupt user config
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function upsertJsonMcpServer({ filePath, serverName = 'nlc-opensky', entry, stateRoot = '', createDir = false } = {}) {
  if (!filePath || !serverName || !isPlainObject(entry)) {
    return { ok: false, skipped: true, reason: 'invalid_arguments', filePath: filePath || '' };
  }
  const parentDir = path.dirname(filePath);
  if (!fs.existsSync(parentDir)) {
    if (!createDir) {
      return { ok: true, skipped: true, changed: false, reason: 'parent_missing', filePath };
    }
    fs.mkdirSync(parentDir, { recursive: true });
  }

  let existed = false;
  let beforeRaw = '';
  let config = {};
  if (fs.existsSync(filePath)) {
    existed = true;
    try {
      beforeRaw = fs.readFileSync(filePath, 'utf8');
      const cleaned = beforeRaw.replace(/^\uFEFF/, '');
      config = cleaned.trim() ? JSON.parse(cleaned) : {};
    } catch {
      return { ok: false, skipped: true, changed: false, reason: 'invalid_json', filePath };
    }
    if (!isPlainObject(config)) {
      return { ok: false, skipped: true, changed: false, reason: 'invalid_json', filePath };
    }
    if (config.mcpServers !== undefined && !isPlainObject(config.mcpServers)) {
      return { ok: false, skipped: true, changed: false, reason: 'invalid_mcp_servers', filePath };
    }
  }

  const currentServers = isPlainObject(config.mcpServers) ? config.mcpServers : {};
  const priorEntry = Object.prototype.hasOwnProperty.call(currentServers, serverName) ? currentServers[serverName] : undefined;
  if (priorEntry !== undefined && util.isDeepStrictEqual(priorEntry, entry)) {
    return { ok: true, changed: false, filePath };
  }

  snapshotBeforeWrite(stateRoot, filePath, {
    format: 'json',
    existed,
    serverName,
    priorEntry: priorEntry === undefined ? null : priorEntry,
  });

  const next = {
    ...config,
    mcpServers: {
      ...currentServers,
      [serverName]: entry,
    },
  };
  writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
  return { ok: true, changed: true, filePath };
}

function removeJsonMcpServer({ filePath, serverName = 'nlc-opensky', stateRoot = '' } = {}) {
  if (!filePath || !serverName) {
    return { ok: false, skipped: true, changed: false, reason: 'invalid_arguments', filePath: filePath || '' };
  }
  if (!fs.existsSync(filePath)) {
    return { ok: true, changed: false, filePath };
  }
  let config;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    config = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return { ok: false, skipped: true, changed: false, reason: 'invalid_json', filePath };
  }
  if (!isPlainObject(config) || !isPlainObject(config.mcpServers)) {
    return { ok: true, changed: false, filePath };
  }
  if (!Object.prototype.hasOwnProperty.call(config.mcpServers, serverName)) {
    return { ok: true, changed: false, filePath };
  }

  snapshotBeforeWrite(stateRoot, filePath, {
    format: 'json',
    existed: true,
    serverName,
    priorEntry: config.mcpServers[serverName],
  });

  const nextServers = { ...config.mcpServers };
  delete nextServers[serverName];
  const next = { ...config, mcpServers: nextServers };
  writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
  return { ok: true, changed: true, filePath };
}

function formatTomlString(value, { preferLiteral = false } = {}) {
  const str = String(value);
  // Single-quoted TOML literal string cannot contain single quote or control chars (newlines, tabs < 0x20 except 0x09).
  if (preferLiteral && !str.includes("'") && !/[\x00-\x08\x0a-\x1f\x7f]/.test(str)) {
    return `'${str}'`;
  }
  return JSON.stringify(str);
}

function formatTomlValue(key, value) {
  if (typeof value === 'string') {
    const preferLiteral = key === 'command' || value.includes('\\');
    return formatTomlString(value, { preferLiteral });
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTomlString(item, { preferLiteral: false })).join(', ')}]`;
  }
  throw new Error(`Unsupported TOML value for key ${key}`);
}

function renderTomlMcpSection(serverName, config, eol = '\n') {
  const bareKey = /^[A-Za-z0-9_-]+$/.test(serverName) ? serverName : JSON.stringify(serverName);
  const lines = [`[mcp_servers.${bareKey}]`];
  for (const [k, v] of Object.entries(config)) {
    if (v === undefined) continue;
    lines.push(`${k} = ${formatTomlValue(k, v)}`);
  }
  return lines.join(eol);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isTomlHeaderLine(line) {
  return /^\s*\[/.test(line);
}

function validateTomlHeaders(lines) {
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      // Must be a properly closed [table] or [[array_of_tables]] header (allowing quoted keys inside).
      const validSingle = /^\[(?:[^\[\]"']|"[^"\r\n]*"|'[^'\r\n]*')+\](?:\s*#.*)?$/.test(trimmed);
      const validDouble = /^\[\[(?:[^\[\]"']|"[^"\r\n]*"|'[^'\r\n]*')+\]\](?:\s*#.*)?$/.test(trimmed);
      if (!validSingle && !validDouble) return false;
      const inner = validDouble
        ? trimmed.slice(2, trimmed.lastIndexOf(']]')).trim()
        : trimmed.slice(1, trimmed.lastIndexOf(']')).trim();
      if (!inner) return false;
    }
  }
  return true;
}

function matchesTargetMcpHeader(line, serverName) {
  const escaped = escapeRegExp(serverName);
  const pattern = new RegExp(
    `^\\s*\\[\\s*mcp_servers\\s*\\.\\s*(?:${escaped}|"${escaped}"|'${escaped}')\\s*\\](?:\\s*#.*)?$`,
  );
  return pattern.test(line);
}

function findTomlSectionRange(lines, serverName) {
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (matchesTargetMcpHeader(lines[i], serverName)) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (isTomlHeaderLine(lines[i])) {
      end = i;
      break;
    }
  }
  // Exclude trailing blank lines right before next header / EOF from the section content range
  let contentEnd = end;
  while (contentEnd > start + 1 && lines[contentEnd - 1].trim() === '') {
    contentEnd -= 1;
  }
  return { start, contentEnd, end };
}

function upsertTomlMcpServer({ filePath, serverName = 'nlc-opensky', config, stateRoot = '', createDir = false } = {}) {
  if (!filePath || !serverName || !isPlainObject(config)) {
    return { ok: false, skipped: true, changed: false, reason: 'invalid_arguments', filePath: filePath || '' };
  }
  const parentDir = path.dirname(filePath);
  if (!fs.existsSync(parentDir)) {
    if (!createDir) {
      return { ok: true, skipped: true, changed: false, reason: 'parent_missing', filePath };
    }
    fs.mkdirSync(parentDir, { recursive: true });
  }

  let existed = false;
  let beforeRaw = '';
  if (fs.existsSync(filePath)) {
    existed = true;
    beforeRaw = fs.readFileSync(filePath, 'utf8');
  }

  const eol = beforeRaw.includes('\r\n') ? '\r\n' : '\n';
  const normalizedLines = beforeRaw ? beforeRaw.replace(/\r\n/g, '\n').split('\n') : [];
  if (existed && !validateTomlHeaders(normalizedLines)) {
    return { ok: false, skipped: true, changed: false, reason: 'invalid_toml', filePath };
  }

  const renderedSection = renderTomlMcpSection(serverName, config, eol);
  const renderedLines = renderedSection.replace(/\r\n/g, '\n').split('\n');

  const found = findTomlSectionRange(normalizedLines, serverName);
  let nextRaw;
  if (found) {
    const existingSection = normalizedLines.slice(found.start, found.contentEnd).join(eol);
    if (existingSection === renderedSection) {
      return { ok: true, changed: false, filePath };
    }
    const updatedLines = [
      ...normalizedLines.slice(0, found.start),
      ...renderedLines,
      ...normalizedLines.slice(found.contentEnd),
    ];
    nextRaw = updatedLines.join(eol);
    if (!nextRaw.endsWith(eol)) nextRaw += eol;
  } else if (!beforeRaw.trim()) {
    nextRaw = renderedSection + eol;
  } else {
    const trimmedRight = beforeRaw.replace(/(?:\r?\n)+$/, '');
    nextRaw = `${trimmedRight}${eol}${eol}${renderedSection}${eol}`;
  }

  if (existed && nextRaw === beforeRaw) {
    return { ok: true, changed: false, filePath };
  }

  snapshotBeforeWrite(stateRoot, filePath, {
    format: 'toml',
    existed,
    serverName,
    priorSection: found ? normalizedLines.slice(found.start, found.contentEnd).join(eol) : null,
  });

  writeFileAtomic(filePath, nextRaw);
  return { ok: true, changed: true, filePath };
}

function removeTomlMcpServer({ filePath, serverName = 'nlc-opensky', stateRoot = '' } = {}) {
  if (!filePath || !serverName) {
    return { ok: false, skipped: true, changed: false, reason: 'invalid_arguments', filePath: filePath || '' };
  }
  if (!fs.existsSync(filePath)) {
    return { ok: true, changed: false, filePath };
  }
  const beforeRaw = fs.readFileSync(filePath, 'utf8');
  const eol = beforeRaw.includes('\r\n') ? '\r\n' : '\n';
  const normalizedLines = beforeRaw.replace(/\r\n/g, '\n').split('\n');
  if (!validateTomlHeaders(normalizedLines)) {
    return { ok: false, skipped: true, changed: false, reason: 'invalid_toml', filePath };
  }
  const found = findTomlSectionRange(normalizedLines, serverName);
  if (!found) {
    return { ok: true, changed: false, filePath };
  }

  snapshotBeforeWrite(stateRoot, filePath, {
    format: 'toml',
    existed: true,
    serverName,
    priorSection: normalizedLines.slice(found.start, found.contentEnd).join(eol),
  });

  let removeStart = found.start;
  let removeEnd = found.end;
  // Clean up one separator blank line if removing a trailing or sandwiched section
  if (removeEnd >= normalizedLines.length) {
    while (removeStart > 0 && normalizedLines[removeStart - 1].trim() === '') {
      removeStart -= 1;
    }
  }
  const remaining = [
    ...normalizedLines.slice(0, removeStart),
    ...normalizedLines.slice(removeEnd),
  ];
  let nextRaw = remaining.join(eol);
  if (nextRaw.trim() && !nextRaw.endsWith(eol)) nextRaw += eol;
  if (!nextRaw.trim()) nextRaw = '';

  writeFileAtomic(filePath, nextRaw);
  return { ok: true, changed: true, filePath };
}

module.exports = {
  BACKUP_FILENAME,
  upsertJsonMcpServer,
  removeJsonMcpServer,
  upsertTomlMcpServer,
  removeTomlMcpServer,
  renderTomlMcpSection,
};
