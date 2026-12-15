'use strict';
// files module (CONTRACT 1.2/1.3): list, stat, search, read_text, write_text, edit,
// make_folder, rename, move, copy. Every path goes through the injected path guard
// (context.pathGuard, piece P2). Pause check and action logging live in the dispatcher.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { MODULE_API_VERSION } = require('../identity.cjs');
const { NodeError } = require('../errors.cjs');
const zipUtil = require('../zip-util.cjs');

const MAX_READ = 262144;
const EDIT_LIMIT = 5 * 1024 * 1024;
const MIN_READ_BINARY_CHUNK = 64 * 1024;
const DEFAULT_READ_BINARY_CHUNK = 2 * 1024 * 1024;
const MAX_BINARY_CHUNK = 8 * 1024 * 1024;
const MAX_BINARY_TOTAL = 100 * 1024 * 1024;
const MAX_BINARY_CHUNKS = 100;
const UPLOAD_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_UPLOADS = 8;
const LIST_MAX = 2000;
const SEARCH_MAX = 500;
const SEARCH_CONTENT_DEFAULT_RESULTS = 50;
const SEARCH_CONTENT_MAX_RESULTS = 200;
const SEARCH_CONTENT_DEFAULT_MB = 5;
const SEARCH_CONTENT_MAX_MB = 20;
const SEARCH_CONTENT_EXCERPT_MAX = 240;
const SUMMARY_DEFAULT_FILES = 10000;
const SUMMARY_MIN_FILES = 100;
const SUMMARY_MAX_FILES = 50000;
const BAD_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;
const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

const OFFICE_EXTS = new Set(['.docx', '.xlsx', '.pptx']);

const MIME_BY_EXT = Object.freeze({
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
});

const CATEGORY_EXTS = Object.freeze({
  video: new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.wmv', '.flv', '.m4v', '.mpg', '.mpeg', '.3gp']),
  image: new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.tif', '.tiff', '.heic', '.heif', '.ico', '.avif', '.raw']),
  audio: new Set(['.mp3', '.wav', '.flac', '.aac', '.ogg', '.m4a', '.wma', '.opus', '.aiff', '.mid', '.midi']),
  document: new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.rtf', '.csv', '.odt', '.ods', '.odp', '.epub', '.pages', '.numbers', '.key']),
  archive: new Set(['.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.iso', '.dmg', '.cab']),
  code: new Set(['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.c', '.cpp', '.cc', '.h', '.hpp', '.cs', '.go', '.rs', '.rb', '.php', '.swift', '.kt', '.sh', '.bash', '.ps1', '.bat', '.cmd', '.html', '.htm', '.css', '.scss', '.less', '.json', '.yaml', '.yml', '.toml', '.xml', '.sql', '.ini', '.cfg', '.vue', '.svelte']),
});

const gb = (n) => Math.round((n / 1073741824) * 100) / 100;

const mb = (n) => Math.round((n / 1048576) * 100) / 100;
const fwd = (p) => String(p || '').split(path.sep).join('/').replace(/\\/g, '/');
const joinRel = (a, b) => (a ? a + '/' + b : b);
const bad = (msg) => new NodeError('BAD_ARGUMENT', msg);

function clamp(value, def, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1) return def;
  return Math.min(n, max);
}

function clampRange(value, def, min, max) {
  if (value === undefined || value === null || value === '') return def;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}

function mimeForPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function categoryForPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  for (const [cat, set] of Object.entries(CATEGORY_EXTS)) {
    if (set.has(ext)) return cat;
  }
  return 'other';
}

function compileFilePattern(pattern) {
  if (pattern === undefined || pattern === null || pattern === '') return null;
  if (typeof pattern !== 'string') throw bad('file_pattern must be text.');
  const norm = pattern.trim().replace(/\\/g, '/');
  if (!norm) return null;
  const matchFull = norm.includes('/');
  let reStr = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        reStr += '.*';
        i++;
      } else {
        reStr += matchFull ? '[^/]*' : '.*';
      }
    } else if (ch === '?') {
      reStr += matchFull ? '[^/]' : '.';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      reStr += '\\' + ch;
    } else {
      reStr += ch;
    }
  }
  reStr += '$';
  const re = new RegExp(reStr, 'i');
  return (relPath, baseName) => re.test(matchFull ? relPath : baseName);
}

function makeExcerpt(line, matchIdx, queryLen, maxLen = SEARCH_CONTENT_EXCERPT_MAX) {
  if (line.length <= maxLen) return line;
  const half = Math.floor((maxLen - Math.min(queryLen, maxLen - 6)) / 2);
  let start = Math.max(0, matchIdx - Math.max(0, half));
  let end = start + maxLen;
  if (end > line.length) {
    end = line.length;
    start = Math.max(0, end - maxLen);
  }
  const left = start > 0 ? '...' : '';
  const right = end < line.length ? '...' : '';
  const avail = maxLen - left.length - right.length;
  const s = left ? Math.min(matchIdx, start + left.length) : start;
  return left + line.slice(s, s + avail) + right;
}

function mapFsError(e, tool) {
  if (e instanceof NodeError) return e;
  switch (e && e.code) {
    case 'ENOENT': return new NodeError('NOT_FOUND', 'I could not find that file or folder.');
    case 'EEXIST': return new NodeError('EXISTS', 'That name already exists. Pick another name.');
    case 'EISDIR': return bad('That is a folder, not a file.');
    case 'ENOTDIR': return bad('Part of that path is a file, not a folder.');
    case 'EBUSY': case 'ETXTBSY': return new NodeError('BUSY', 'That file is in use by another program. Try again in a moment.');
    case 'EACCES': case 'EPERM': return bad('This computer does not allow changing that file or folder.');
    case 'ENOSPC': return bad('The disk is full.');
    default: return bad(`I could not complete ${tool} on that file or folder.`);
  }
}

async function exists(p) {
  try { await fsp.lstat(p); return true; } catch (_) { return false; }
}

function decodeUtf8(buf) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
}

function looksBinary(buf) {
  if (buf.includes(0)) return true;
  // tolerate a multi-byte character cut at the end of the sample
  for (let cut = 0; cut <= 3 && cut < buf.length; cut++) {
    try { decodeUtf8(buf.subarray(0, buf.length - cut)); return false; } catch (_) { /* try shorter */ }
  }
  return true;
}

const NOT_TEXT_MSG = 'That file is not plain text (it looks like an image, video or other binary file).';

function decodeBase64Strict(raw) {
  if (typeof raw !== 'string') throw bad('data_base64 must be base64 text.');
  const cleaned = raw.replace(/[\r\n\t ]+/g, '');
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw bad('data_base64 must be valid base64 text.');
  }
  const approxBytes = Math.floor((cleaned.length * 3) / 4);
  if (approxBytes > MAX_BINARY_CHUNK) {
    throw new NodeError('TOO_LARGE', `Chunk is too large; limit per call is ${mb(MAX_BINARY_CHUNK)} MB. Split into smaller chunks with upload_id, chunk_index and total_chunks.`);
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.length > MAX_BINARY_CHUNK) {
    throw new NodeError('TOO_LARGE', `Chunk is too large; limit per call is ${mb(MAX_BINARY_CHUNK)} MB.`);
  }
  return buf;
}

async function commitTempFile(tmp, target, { exclusive, mode } = {}) {
  if (mode !== undefined) { try { await fsp.chmod(tmp, mode); } catch { /* best effort */ } }
  if (exclusive) {
    try {
      await fsp.link(tmp, target);
      await fsp.unlink(tmp);
      return;
    } catch (e) {
      if (e.code === 'EEXIST') throw new NodeError('EXISTS', `${path.basename(target)} already exists. Use mode overwrite or pick another name.`);
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EACCES', 'EMLINK'].includes(e.code)) throw e;
      if (await exists(target)) throw new NodeError('EXISTS', `${path.basename(target)} already exists. Use mode overwrite or pick another name.`);
    }
  }
  await fsp.rename(tmp, target);
}

async function atomicWrite(target, data, { exclusive, mode } = {}) {
  const tmp = path.join(path.dirname(target), `.nlc-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  let fh = null;
  try {
    fh = await fsp.open(tmp, 'wx', mode === undefined ? 0o666 : mode);
    await fh.writeFile(data);
    await fh.sync();
    await fh.close();
    fh = null;
    if (exclusive) {
      try {
        await fsp.link(tmp, target);
        await fsp.unlink(tmp);
        return;
      } catch (e) {
        if (e.code === 'EEXIST') throw new NodeError('EXISTS', `${path.basename(target)} already exists. Use mode overwrite or pick another name.`);
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EACCES', 'EMLINK'].includes(e.code)) throw e;
        // filesystem without hard links (e.g. exFAT USB drive): fall back to check then rename
        if (await exists(target)) throw new NodeError('EXISTS', `${path.basename(target)} already exists. Use mode overwrite or pick another name.`);
      }
    }
    await fsp.rename(tmp, target);
  } catch (e) {
    if (fh) { try { await fh.close(); } catch (_) { /* ignore */ } }
    try { await fsp.unlink(tmp); } catch (_) { /* already gone */ }
    throw e;
  }
}

function create(context) {
  const ctx = context || {};
  const guard = ctx.pathGuard || (typeof ctx.getModule === 'function' ? ctx.getModule('path-guard') : null);
  if (!guard) throw new Error('files module needs a path guard');
  const renameFn = ctx.renameFn || ((a, b) => fsp.rename(a, b));

  const res = (folder, p, intent) => guard.resolve(folder, p === undefined || p === null ? '' : String(p), { intent });
  const relOut = (r) => fwd(r.relPath);
  const uploads = new Map();

  async function sweepUploads(now = Date.now()) {
    for (const [id, u] of uploads) {
      if (now <= u.expiresAt) continue;
      uploads.delete(id);
      try { await fsp.unlink(u.tmpPath); } catch { /* already gone */ }
    }
  }

  async function describe(full, name, st) {
    return {
      name,
      type: st.isDirectory() ? 'folder' : 'file',
      size: st.isDirectory() ? 0 : st.size,
      modified: st.mtime.toISOString(),
    };
  }

  // Lists the entries of one real directory, applying the symlink rule.
  async function entriesOf(folder, relBase, absDir) {
    const dirents = await fsp.readdir(absDir, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const out = [];
    for (const d of dirents) {
      if (d.name.startsWith('.nlc-tmp-')) continue;
      const full = path.join(absDir, d.name);
      const rel = joinRel(relBase, d.name);
      try {
        if (d.isSymbolicLink()) {
          try {
            await res(folder, rel, 'read');
          } catch (e) {
            if (e.code === 'OUTSIDE_GRANT') { out.push({ name: d.name, rel, type: 'link-outside', size: 0, modified: null, follow: false }); continue; }
            if (e.code === 'NOT_FOUND') { out.push({ name: d.name, rel, type: 'file', size: 0, modified: null, follow: false }); continue; }
            throw e;
          }
          const st = await fsp.stat(full);
          out.push({ ...(await describe(full, d.name, st)), rel, follow: false, full });
        } else {
          const st = await fsp.lstat(full);
          out.push({ ...(await describe(full, d.name, st)), rel, follow: st.isDirectory(), full });
        }
      } catch (e) {
        if (e instanceof NodeError) throw e;
        // entry vanished or unreadable: skip it
      }
    }
    return out;
  }

  const tools = {
    async list(args = {}) {
      const r = await res(args.folder, args.path, 'read');
      const st = await fsp.stat(r.realPath);
      if (!st.isDirectory()) throw bad('That is a file, not a folder. Use stat or read_text.');
      const limit = clamp(args.limit, LIST_MAX, LIST_MAX);
      const recursive = String(args.recursive || 'no').toLowerCase();
      const deep = recursive === 'yes' || recursive === 'true';
      const base = relOut(r);
      const entries = [];
      let truncated = false;
      const queue = [{ rel: base, abs: r.realPath, prefix: '' }];
      while (queue.length && !truncated) {
        const cur = queue.shift();
        for (const e of await entriesOf(args.folder, cur.rel, cur.abs)) {
          if (entries.length >= limit) { truncated = true; break; }
          entries.push({ name: joinRel(cur.prefix, e.name), type: e.type, size: e.size, modified: e.modified });
          if (deep && e.follow) queue.push({ rel: e.rel, abs: e.full, prefix: joinRel(cur.prefix, e.name) });
        }
      }
      return { folder: r.grant.label, path: base, entries, truncated };
    },

    async stat(args = {}) {
      const r = await res(args.folder, args.path, 'read');
      const st = await fsp.stat(r.realPath);
      const d = await describe(r.realPath, path.basename(r.realPath), st);
      return { ...d, name: r.relPath ? path.basename(relOut(r)) : r.grant.label, path: relOut(r), created: st.birthtime.toISOString() };
    },

    async search(args = {}) {
      const q = String(args.name_contains === undefined ? '' : args.name_contains).normalize('NFC').toLowerCase();
      if (!q) throw bad('Tell me part of the file name to look for (name_contains).');
      const limit = clamp(args.limit, 100, SEARCH_MAX);
      const r = await res(args.folder, args.path, 'read');
      const st = await fsp.stat(r.realPath);
      if (!st.isDirectory()) throw bad('That is a file, not a folder to search in.');
      const results = [];
      let truncated = false;
      const queue = [{ rel: relOut(r), abs: r.realPath }];
      while (queue.length && !truncated) {
        const cur = queue.shift();
        for (const e of await entriesOf(args.folder, cur.rel, cur.abs)) {
          if (e.name.normalize('NFC').toLowerCase().includes(q)) {
            if (results.length >= limit) { truncated = true; break; }
            results.push({ name: e.name, path: e.rel, type: e.type, size: e.size, modified: e.modified });
          }
          if (e.follow) queue.push({ rel: e.rel, abs: e.full });
        }
      }
      return { entries: results, truncated };
    },

    async read_text(args = {}) {
      const r = await res(args.folder, args.path, 'read');
      const st = await fsp.stat(r.realPath);
      if (st.isDirectory()) throw bad('That is a folder, not a file. Use list.');
      const paged = args.offset !== undefined || args.length !== undefined;
      const offset = Math.max(0, Number.parseInt(args.offset, 10) || 0);
      const length = clamp(args.length, MAX_READ, MAX_READ);
      const fh = await fsp.open(r.realPath, 'r');
      try {
        if (!paged && st.size > MAX_READ) {
          const sample = Buffer.alloc(Math.min(8192, st.size));
          await fh.read(sample, 0, sample.length, 0);
          if (looksBinary(sample)) throw new NodeError('NOT_TEXT', NOT_TEXT_MSG);
          throw new NodeError('TOO_LARGE', `File is ${mb(st.size)} MB; limit for this call is ${mb(MAX_READ)} MB. Use offset and length.`);
        }
        const buf = Buffer.alloc(Math.min(length, Math.max(0, st.size - offset)));
        const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
        let data = buf.subarray(0, bytesRead);
        if (data.includes(0)) throw new NodeError('NOT_TEXT', NOT_TEXT_MSG);
        let start = 0;
        if (offset > 0) while (start < 3 && start < data.length && (data[start] & 0xc0) === 0x80) start++;
        let end = data.length;
        let text = null;
        const atEnd = offset + bytesRead >= st.size;
        for (let cut = 0; cut <= (atEnd ? 0 : 3) && end - cut > start - 0; cut++) {
          try { text = decodeUtf8(data.subarray(start, end - cut)); end -= cut; break; } catch (_) { /* shorten */ }
        }
        if (text === null) {
          if (data.length === 0) text = '';
          else throw new NodeError('NOT_TEXT', NOT_TEXT_MSG);
        }
        const consumedEnd = offset + end;
        return {
          path: relOut(r), text, offset: offset + start, next_offset: consumedEnd, size: st.size, eof: consumedEnd >= st.size,
        };
      } finally { await fh.close(); }
    },

    async write_text(args = {}) {
      let mode = String(args.mode || 'create').toLowerCase();
      mode = { write: 'overwrite', replace: 'overwrite', add: 'append' }[mode] || mode;
      if (!['create', 'overwrite', 'append'].includes(mode)) throw bad('mode must be create, overwrite or append.');
      let content = args.content;
      if (content === undefined || content === null) content = '';
      if (typeof content !== 'string') {
        if (typeof content === 'number' || typeof content === 'boolean') content = String(content);
        else throw bad('content must be text.');
      }
      let r = await res(args.folder, args.path, 'create');
      if (!r.relPath) throw bad('Give a file name to write.');
      let existing = null;
      try { existing = await fsp.lstat(r.realPath); } catch (_) { /* new file */ }
      if (existing) {
        r = await res(args.folder, args.path, 'write');
        existing = await fsp.stat(r.realPath);
        if (existing.isDirectory()) throw bad(`${path.basename(r.realPath)} is a folder. Pick a file name.`);
      }
      const data = Buffer.from(content, 'utf8');
      if (mode === 'create') {
        if (existing) throw new NodeError('EXISTS', `${path.basename(r.realPath)} already exists. Use mode overwrite or pick another name.`);
        await atomicWrite(r.realPath, data, { exclusive: true });
      } else if (mode === 'overwrite') {
        await atomicWrite(r.realPath, data, { mode: existing ? existing.mode & 0o777 : undefined });
      } else {
        const fh = await fsp.open(r.realPath, 'a');
        try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
      }
      return { path: relOut(r), bytes: data.length, mode };
    },

    async write_binary(args = {}) {
      let mode = String(args.mode || 'create').toLowerCase();
      mode = { write: 'overwrite', replace: 'overwrite' }[mode] || mode;
      if (!['create', 'overwrite'].includes(mode)) throw bad('mode must be create or overwrite.');
      const data = decodeBase64Strict(args.data_base64);
      let r = await res(args.folder, args.path, 'create');
      if (!r.relPath) throw bad('Give a file name to write.');
      let existing = null;
      try { existing = await fsp.lstat(r.realPath); } catch (_) { /* new file */ }
      if (existing) {
        r = await res(args.folder, args.path, 'write');
        existing = await fsp.stat(r.realPath);
        if (existing.isDirectory()) throw bad(`${path.basename(r.realPath)} is a folder. Pick a file name.`);
        if (mode === 'create') throw new NodeError('EXISTS', `${path.basename(r.realPath)} already exists. Use mode overwrite or pick another name.`);
      }

      const hasChunking = args.total_chunks !== undefined && args.total_chunks !== null && args.total_chunks !== '' && Number(args.total_chunks) !== 1;
      if (!hasChunking) {
        if (args.chunk_index !== undefined && args.chunk_index !== null && Number(args.chunk_index) !== 0) {
          throw bad('chunk_index must be 0 for a single-part write.');
        }
        await atomicWrite(r.realPath, data, { exclusive: mode === 'create', mode: existing ? existing.mode & 0o777 : undefined });
        const sha256 = crypto.createHash('sha256').update(data).digest('hex');
        return { folder: r.grant.label, path: relOut(r), bytes: data.length, sha256, mode, complete: true };
      }

      const totalChunks = Number(args.total_chunks);
      const chunkIndex = Number(args.chunk_index);
      const uploadId = String(args.upload_id || '');
      if (!Number.isInteger(totalChunks) || totalChunks < 2 || totalChunks > MAX_BINARY_CHUNKS) {
        throw bad(`total_chunks must be an integer between 2 and ${MAX_BINARY_CHUNKS}.`);
      }
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
        throw bad(`chunk_index must be an integer between 0 and ${totalChunks - 1}.`);
      }
      if (!UPLOAD_ID_RE.test(uploadId)) {
        throw bad('upload_id must be 4 to 64 letters, numbers, hyphens or underscores.');
      }

      await sweepUploads();
      if (chunkIndex === 0) {
        if (uploads.has(uploadId)) throw bad('That upload_id is already in use. Pick a new upload_id.');
        if (uploads.size >= MAX_ACTIVE_UPLOADS) throw new NodeError('BUSY', 'Too many uploads are running at once. Try again in a moment.');
        const tmpPath = path.join(path.dirname(r.realPath), `.nlc-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
        const fh = await fsp.open(tmpPath, 'wx', 0o666);
        try {
          await fh.writeFile(data);
          await fh.sync();
        } catch (err) {
          await fh.close().catch(() => {});
          await fsp.unlink(tmpPath).catch(() => {});
          throw err;
        }
        await fh.close();
        const hash = crypto.createHash('sha256');
        hash.update(data);
        uploads.set(uploadId, {
          tmpPath,
          targetPath: r.realPath,
          folder: r.grant.label,
          rel: relOut(r),
          mode,
          fileMode: existing ? existing.mode & 0o777 : undefined,
          totalChunks,
          nextChunk: 1,
          bytes: data.length,
          hash,
          expiresAt: Date.now() + UPLOAD_TTL_MS,
        });
        return { folder: r.grant.label, path: relOut(r), upload_id: uploadId, chunk_index: 0, total_chunks: totalChunks, received_bytes: data.length, complete: false };
      }

      const u = uploads.get(uploadId);
      if (!u) throw bad('That upload_id was not found or expired. Start again from chunk 0.');
      if (u.targetPath !== r.realPath || u.totalChunks !== totalChunks || u.nextChunk !== chunkIndex) {
        throw bad(`Expected chunk ${u.nextChunk} of ${u.totalChunks} for ${u.rel}.`);
      }
      if (u.bytes + data.length > MAX_BINARY_TOTAL) {
        uploads.delete(uploadId);
        await fsp.unlink(u.tmpPath).catch(() => {});
        throw new NodeError('TOO_LARGE', `File exceeds the ${mb(MAX_BINARY_TOTAL)} MB transfer limit.`);
      }
      const fh = await fsp.open(u.tmpPath, 'a');
      try {
        await fh.writeFile(data);
        await fh.sync();
      } catch (err) {
        await fh.close().catch(() => {});
        uploads.delete(uploadId);
        await fsp.unlink(u.tmpPath).catch(() => {});
        throw err;
      }
      await fh.close();
      u.hash.update(data);
      u.bytes += data.length;
      u.nextChunk += 1;
      u.expiresAt = Date.now() + UPLOAD_TTL_MS;

      if (u.nextChunk < u.totalChunks) {
        return { folder: u.folder, path: u.rel, upload_id: uploadId, chunk_index: chunkIndex, total_chunks: totalChunks, received_bytes: u.bytes, complete: false };
      }

      uploads.delete(uploadId);
      try {
        await commitTempFile(u.tmpPath, u.targetPath, { exclusive: u.mode === 'create', mode: u.fileMode });
      } catch (err) {
        await fsp.unlink(u.tmpPath).catch(() => {});
        throw err;
      }
      return { folder: u.folder, path: u.rel, bytes: u.bytes, sha256: u.hash.digest('hex'), mode: u.mode, complete: true };
    },

    async edit(args = {}) {
      const find = args.find;
      if (typeof find !== 'string' || find === '') throw bad('Tell me the exact text to find (find).');
      const replace = args.replace === undefined || args.replace === null ? '' : String(args.replace);
      const which = String(args.which || 'only').toLowerCase();
      if (!['only', 'first', 'all'].includes(which)) throw bad('which must be only, first or all.');
      const r = await res(args.folder, args.path, 'write');
      const st = await fsp.stat(r.realPath);
      if (st.isDirectory()) throw bad('That is a folder, not a file.');
      if (st.size > EDIT_LIMIT) throw new NodeError('TOO_LARGE', `File is ${mb(st.size)} MB; limit for this call is ${mb(EDIT_LIMIT)} MB.`);
      const buf = await fsp.readFile(r.realPath);
      let text;
      try { if (buf.includes(0)) throw new Error('bin'); text = decodeUtf8(buf); } catch (_) { throw new NodeError('NOT_TEXT', NOT_TEXT_MSG); }
      const positions = [];
      for (let i = text.indexOf(find); i !== -1; i = text.indexOf(find, i + find.length)) positions.push(i);
      if (positions.length === 0) throw new NodeError('NO_MATCH', `I could not find that text in ${path.basename(r.realPath)}. Nothing was changed.`);
      if (which === 'only' && positions.length > 1) {
        throw new NodeError('AMBIGUOUS', `That text matched ${positions.length} times in ${path.basename(r.realPath)}. Nothing was changed. Add more surrounding text, or use which first or all.`);
      }
      const chosen = which === 'all' ? positions : [positions[0]];
      let out = '';
      let last = 0;
      for (const p of chosen) { out += text.slice(last, p) + replace; last = p + find.length; }
      out += text.slice(last);
      await atomicWrite(r.realPath, Buffer.from(out, 'utf8'), { mode: st.mode & 0o777 });
      return { path: relOut(r), replaced: chosen.length };
    },

    async make_folder(args = {}) {
      let target;
      try {
        target = await res(args.folder, args.path, 'create');
      } catch (e) {
        if (e.code !== 'NOT_FOUND') throw e;
        target = null;
      }
      if (target) {
        if (!target.relPath) return { path: '', created: false };
        const st = await fsp.lstat(target.realPath).catch(() => null);
        if (st) {
          if (st.isDirectory()) return { path: relOut(target), created: false };
          throw new NodeError('EXISTS', `${path.basename(target.realPath)} already exists and is a file.`);
        }
        await fsp.mkdir(target.realPath);
        return { path: relOut(target), created: true };
      }
      // some parent folders are missing: create them one by one, each step checked by the guard
      const root = await res(args.folder, '', 'read');
      let raw = fwd(args.path).replace(/^[a-zA-Z]:/, '');
      const rootFwd = fwd(root.grant.path).replace(/^[a-zA-Z]:/, '');
      if (raw.toLowerCase().startsWith(rootFwd.toLowerCase() + '/')) raw = raw.slice(rootFwd.length + 1);
      const parts = raw.split('/').filter((s) => s && s !== '.');
      let rel = '';
      let last = null;
      for (const part of parts) {
        rel = joinRel(rel, part);
        last = await res(args.folder, rel, 'create');
        const st = await fsp.lstat(last.realPath).catch(() => null);
        if (!st) await fsp.mkdir(last.realPath);
        else if (!st.isDirectory()) throw new NodeError('EXISTS', `${part} already exists and is a file.`);
      }
      return { path: last ? relOut(last) : '', created: true };
    },

    async rename(args = {}) {
      const newName = String(args.new_name === undefined ? '' : args.new_name).trim();
      if (!newName || newName === '.' || newName === '..') throw bad('Give the new name (new_name).');
      if (/[\\/]/.test(newName)) throw bad('A new name cannot contain / or \\. To put the item in another folder, use move.');
      if (BAD_NAME_CHARS.test(newName) || /[. ]$/.test(newName)) throw bad('A name cannot contain : * ? " < > | or end with a dot or space.');
      const src = await res(args.folder, args.path, 'write');
      if (!src.relPath) throw bad('The shared folder itself cannot be renamed here.');
      const st = await fsp.lstat(src.realPath);
      let finalName = newName;
      if (!st.isDirectory() && !path.extname(newName)) finalName = newName + path.extname(path.basename(src.realPath));
      const parentRel = fwd(path.posix.dirname(relOut(src)));
      const destRel = joinRel(parentRel === '.' ? '' : parentRel, finalName);
      const dest = await res(args.folder, destRel, 'create');
      const destSt = await fsp.lstat(dest.realPath).catch(() => null);
      if (destSt) {
        const sameItem = destSt.ino && destSt.ino === st.ino && destSt.dev === st.dev;
        if (!sameItem) throw new NodeError('EXISTS', `${finalName} already exists. Pick another name.`);
      }
      await renameFn(src.realPath, dest.realPath);
      return { path: relOut(dest), name: finalName };
    },

    move: (args) => relocate('move', args),
    copy: (args) => relocate('copy', args),

    async read_binary(args = {}) {
      const r = await res(args.folder, args.path, 'read');
      const st = await fsp.stat(r.realPath);
      if (st.isDirectory()) throw bad('That is a folder, not a file. Use list.');
      if (st.size > MAX_BINARY_TOTAL) {
        throw new NodeError('TOO_LARGE', `File is ${mb(st.size)} MB; limit for read_binary is ${mb(MAX_BINARY_TOTAL)} MB.`);
      }
      let offset = 0;
      if (args.offset !== undefined && args.offset !== null && args.offset !== '') {
        offset = Number(args.offset);
        if (!Number.isInteger(offset) || offset < 0) {
          throw bad('offset must be a non-negative integer.');
        }
      }
      if (offset > st.size) {
        throw bad(`offset (${offset}) cannot exceed file size (${st.size}).`);
      }
      const chunkBytes = clampRange(args.chunk_bytes, DEFAULT_READ_BINARY_CHUNK, MIN_READ_BINARY_CHUNK, MAX_BINARY_CHUNK);
      const toRead = Math.min(chunkBytes, Math.max(0, st.size - offset));
      const buf = Buffer.alloc(toRead);
      let totalRead = 0;
      if (toRead > 0) {
        const fh = await fsp.open(r.realPath, 'r');
        try {
          while (totalRead < toRead) {
            const { bytesRead } = await fh.read(buf, totalRead, toRead - totalRead, offset + totalRead);
            if (bytesRead <= 0) break;
            totalRead += bytesRead;
          }
        } finally {
          await fh.close();
        }
      }
      const data = totalRead === buf.length ? buf : buf.subarray(0, totalRead);
      const nextOffset = offset + data.length;
      const eof = nextOffset >= st.size;
      const sha256 = crypto.createHash('sha256').update(data).digest('hex');
      const out = {
        folder: r.grant.label,
        path: relOut(r),
        offset,
        next_offset: nextOffset,
        bytes: data.length,
        total_bytes: st.size,
        eof,
        sha256,
        mimeType: mimeForPath(r.realPath),
        data_base64: data.toString('base64'),
      };
      if (offset === 0 && eof) out.file_sha256 = sha256;
      return out;
    },

    async search_content(args = {}) {
      if (typeof args.query !== 'string' || !args.query) {
        throw bad('Tell me the text to search for (query).');
      }
      const query = args.query;
      const caseSensitive = args.case_sensitive === true || String(args.case_sensitive).toLowerCase() === 'true';
      const needle = caseSensitive ? query : query.toLowerCase();
      const maxResults = clampRange(args.max_results, SEARCH_CONTENT_DEFAULT_RESULTS, 1, SEARCH_CONTENT_MAX_RESULTS);
      const maxFileMb = clampRange(args.max_file_mb, SEARCH_CONTENT_DEFAULT_MB, 1, SEARCH_CONTENT_MAX_MB);
      const maxFileBytes = maxFileMb * 1024 * 1024;
      const patternFn = compileFilePattern(args.file_pattern);

      const r = await res(args.folder, args.path, 'read');
      const st = await fsp.stat(r.realPath);
      const basePath = relOut(r);
      const matches = [];
      let filesSearched = 0;
      let truncated = false;

      async function searchOneFile(absPath, relPath, baseName, fileSize) {
        if (fileSize <= 0 || fileSize > maxFileBytes) return;
        if (patternFn && !patternFn(relPath, baseName)) return;
        const ext = path.extname(baseName).toLowerCase();
        let text = null;
        if (OFFICE_EXTS.has(ext)) {
          try {
            const buf = await fsp.readFile(absPath);
            text = zipUtil.extractOfficeText(buf, ext, { maxOutputBytes: maxFileBytes * 4 });
          } catch {
            return;
          }
        } else {
          let buf;
          try { buf = await fsp.readFile(absPath); } catch { return; }
          if (buf.includes(0)) return;
          if (looksBinary(buf.subarray(0, Math.min(8192, buf.length)))) return;
          try { text = decodeUtf8(buf); } catch { return; }
        }
        filesSearched += 1;
        if (!text) return;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const hay = caseSensitive ? line : line.toLowerCase();
          const idx = hay.indexOf(needle);
          if (idx === -1) continue;
          if (matches.length >= maxResults) {
            truncated = true;
            return;
          }
          matches.push({
            path: relPath,
            line: i + 1,
            excerpt: makeExcerpt(line, idx, query.length, SEARCH_CONTENT_EXCERPT_MAX),
          });
        }
      }

      if (!st.isDirectory()) {
        await searchOneFile(r.realPath, basePath, path.basename(r.realPath), st.size);
      } else {
        const queue = [{ rel: basePath, abs: r.realPath }];
        while (queue.length && !truncated) {
          const cur = queue.shift();
          for (const e of await entriesOf(args.folder, cur.rel, cur.abs)) {
            if (truncated) break;
            if (e.type === 'link-outside') continue;
            if (e.type === 'folder') {
              if (e.follow) queue.push({ rel: e.rel, abs: e.full });
            } else if (e.type === 'file' && e.full) {
              await searchOneFile(e.full, e.rel, e.name, e.size);
            }
          }
        }
      }

      return {
        folder: r.grant.label,
        path: basePath,
        query,
        matches,
        files_searched: filesSearched,
        truncated,
      };
    },

    async folder_summary(args = {}) {
      const r = await res(args.folder, args.path, 'read');
      const st = await fsp.stat(r.realPath);
      if (!st.isDirectory()) throw bad('That is a file, not a folder.');
      const maxFiles = clampRange(args.max_files, SUMMARY_DEFAULT_FILES, SUMMARY_MIN_FILES, SUMMARY_MAX_FILES);
      const basePath = relOut(r);

      const categories = {
        video: { count: 0, bytes: 0 },
        image: { count: 0, bytes: 0 },
        audio: { count: 0, bytes: 0 },
        document: { count: 0, bytes: 0 },
        archive: { count: 0, bytes: 0 },
        code: { count: 0, bytes: 0 },
        other: { count: 0, bytes: 0 },
      };

      let totalFiles = 0;
      let totalFolders = 0;
      let totalBytes = 0;
      let truncated = false;
      const largest = [];

      const queue = [{ rel: basePath, abs: r.realPath }];
      while (queue.length && !truncated) {
        const cur = queue.shift();
        for (const e of await entriesOf(args.folder, cur.rel, cur.abs)) {
          if (e.type === 'link-outside') continue;
          if (e.type === 'folder') {
            totalFolders += 1;
            if (e.follow) queue.push({ rel: e.rel, abs: e.full });
            continue;
          }
          if (e.type !== 'file' || !e.full) continue;
          if (totalFiles >= maxFiles) {
            truncated = true;
            break;
          }
          totalFiles += 1;
          const bytes = e.size || 0;
          totalBytes += bytes;
          const category = categoryForPath(e.name);
          categories[category].count += 1;
          categories[category].bytes += bytes;

          if (largest.length < 10 || bytes > largest[largest.length - 1].bytes) {
            largest.push({ path: e.rel, bytes, category });
            largest.sort((a, b) => (b.bytes - a.bytes) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
            if (largest.length > 10) largest.length = 10;
          }
        }
      }

      return {
        folder: r.grant.label,
        path: basePath,
        total_files: totalFiles,
        total_folders: totalFolders,
        total_bytes: totalBytes,
        categories,
        largest_files: largest,
        truncated,
      };
    },

    async disk_space(args = {}) {
      const r = await res(args.folder, '', 'read');
      const s = await fsp.statfs(r.realPath);
      const bsize = Number(s.bsize);
      const totalBytes = Number(s.blocks) * bsize;
      const freeBytes = Number(s.bfree) * bsize;
      const availableBytes = Number(s.bavail) * bsize;
      return {
        folder: r.grant.label,
        total_bytes: totalBytes,
        free_bytes: freeBytes,
        available_bytes: availableBytes,
        free_gb: gb(freeBytes),
        total_gb: gb(totalBytes),
      };
    },
  };

  async function copyTree(src, dst, st) {
    if (st.isSymbolicLink()) {
      await fsp.symlink(await fsp.readlink(src), dst);
      return;
    }
    if (st.isDirectory()) {
      await fsp.mkdir(dst);
      for (const name of await fsp.readdir(src)) {
        await copyTree(path.join(src, name), path.join(dst, name), await fsp.lstat(path.join(src, name)));
      }
      await fsp.utimes(dst, st.atime, st.mtime);
      return;
    }
    await fsp.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
    await fsp.utimes(dst, st.atime, st.mtime);
  }

  async function sizes(p, base, into) {
    const st = await fsp.lstat(p);
    if (st.isDirectory()) {
      into.set(base || '.', -1);
      for (const name of await fsp.readdir(p)) await sizes(path.join(p, name), joinRel(base, name), into);
    } else into.set(base || '.', st.isSymbolicLink() ? -2 : st.size);
    return into;
  }

  async function relocate(kind, args = {}) {
    const toFolder = args.to_folder || args.folder;
    const src = await res(args.folder, args.path, kind === 'move' ? 'write' : 'read');
    if (!src.relPath) throw bad(`The shared folder itself cannot be ${kind === 'move' ? 'moved' : 'copied'} here.`);
    const st = await fsp.lstat(src.realPath);
    const name = path.posix.basename(relOut(src));

    let dest;
    let into = null;
    try { into = await res(toFolder, args.to_path, 'read'); } catch (e) { if (e.code !== 'NOT_FOUND') throw e; }
    if (into) {
      const ist = await fsp.stat(into.realPath);
      if (!ist.isDirectory()) throw new NodeError('EXISTS', `${path.basename(into.realPath)} already exists. Pick another name.`);
      dest = await res(toFolder, joinRel(relOut(into), name), 'create');
    } else {
      dest = await res(toFolder, args.to_path, 'create');
    }
    if (!dest.relPath) throw bad('Give the destination folder or new path (to_path).');
    const rel = path.relative(src.realPath, dest.realPath);
    if (st.isDirectory() && (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)))) {
      throw bad('A folder cannot be put inside itself.');
    }
    if (await exists(dest.realPath)) throw new NodeError('EXISTS', `${path.basename(dest.realPath)} already exists in the destination. Pick another name.`);

    if (kind === 'move') {
      try {
        await renameFn(src.realPath, dest.realPath);
      } catch (e) {
        if (e.code !== 'EXDEV') throw e;
        // other drive: copy, check every size, and only then remove the original
        try {
          await copyTree(src.realPath, dest.realPath, st);
          const a = await sizes(src.realPath, '', new Map());
          const b = await sizes(dest.realPath, '', new Map());
          if (a.size !== b.size || [...a].some(([k, v]) => b.get(k) !== v)) throw bad('The copy did not match the original, so nothing was moved.');
          if ([...a.values()].includes(-2)) { /* links were recreated as links */ }
        } catch (err) {
          await fsp.rm(dest.realPath, { recursive: true, force: true }).catch(() => {});
          throw err;
        }
        await fsp.rm(src.realPath, { recursive: true, force: true });
      }
    } else {
      try { await copyTree(src.realPath, dest.realPath, st); } catch (err) {
        await fsp.rm(dest.realPath, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    }
    return { folder: dest.grant.label, path: relOut(dest) };
  }

  // Every tool turns raw file-system errors into plain NodeErrors.
  const wrapped = {};
  for (const [tool, fn] of Object.entries(tools)) {
    wrapped[tool] = async (args, call) => {
      try { return await fn(args || {}, call); } catch (e) { throw mapFsError(e, tool); }
    };
  }

  return {
    tools: wrapped,
    async start() {},
    async health() { return { ok: true }; },
    async stop() {
      for (const [id, u] of uploads) {
        uploads.delete(id);
        try { await fsp.unlink(u.tmpPath); } catch { /* ignore */ }
      }
    },
  };
}

module.exports = {
  manifest: { apiVersion: MODULE_API_VERSION, id: 'files', version: '1.0.0', dependsOn: [] },
  create,
  decodeBase64Strict,
  MIN_READ_BINARY_CHUNK,
  DEFAULT_READ_BINARY_CHUNK,
  MAX_BINARY_CHUNK,
  MAX_BINARY_TOTAL,
};
