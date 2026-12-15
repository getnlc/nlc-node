'use strict';
// archives module: archive_list, unzip, zip.
// Pure Node.js + built-in zlib via ../zip-util.cjs (zero external packages, zero shell calls).
// Every path goes through the injected path guard (context.pathGuard).
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { MODULE_API_VERSION } = require('../identity.cjs');
const { NodeError } = require('../errors.cjs');
const zipUtil = require('../zip-util.cjs');

const ARCHIVE_LIST_DEFAULT = 500;
const ARCHIVE_LIST_MAX = 2000;
const MAX_UNZIP_ENTRIES = 2000;
const MAX_UNZIP_BYTES = 500 * 1024 * 1024;
const MAX_ZIP_INPUT_BYTES = 200 * 1024 * 1024;
const BAD_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;

const mb = (n) => Math.round((n / 1048576) * 100) / 100;
const fwd = (p) => String(p || '').split(path.sep).join('/').replace(/\\/g, '/');
const joinRel = (a, b) => (a ? a + '/' + b : b);
const bad = (msg) => new NodeError('BAD_ARGUMENT', msg);

function clamp(value, def, min, max) {
  if (value === undefined || value === null || value === '') return def;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}

async function exists(p) {
  try { await fsp.lstat(p); return true; } catch { return false; }
}

function mapError(e, tool) {
  if (e instanceof NodeError) return e;
  if (e && e.code === 'ZIP_TOO_LARGE') return new NodeError('TOO_LARGE', e.message);
  if (e && (e.code === 'ZIP_INVALID' || e.code === 'ZIP_UNSUPPORTED' || e.code === 'ZIP_NOT_FOUND')) {
    return bad(e.message);
  }
  switch (e && e.code) {
    case 'ENOENT': return new NodeError('NOT_FOUND', 'I could not find that file or folder.');
    case 'EEXIST': return new NodeError('EXISTS', 'That name already exists. Pick another name.');
    case 'EISDIR': return bad('That is a folder, not a file.');
    case 'ENOTDIR': return bad('Part of that path is a file, not a folder.');
    case 'EBUSY': case 'ETXTBSY': return new NodeError('BUSY', 'That file is in use by another program. Try again in a moment.');
    case 'EACCES': case 'EPERM': return bad('This computer does not allow changing that file or folder.');
    case 'ENOSPC': return bad('The disk is full.');
    default: return bad(`I could not complete ${tool} on that archive.`);
  }
}

async function atomicWrite(target, data, { exclusive } = {}) {
  const tmp = path.join(path.dirname(target), `.nlc-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  let fh = null;
  try {
    fh = await fsp.open(tmp, 'wx', 0o666);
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
        if (e.code === 'EEXIST') throw new NodeError('EXISTS', `${path.basename(target)} already exists. Use overwrite: true or pick another name.`);
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EACCES', 'EMLINK'].includes(e.code)) throw e;
        if (await exists(target)) throw new NodeError('EXISTS', `${path.basename(target)} already exists. Use overwrite: true or pick another name.`);
      }
    }
    await fsp.rename(tmp, target);
  } catch (e) {
    if (fh) { try { await fh.close(); } catch { /* ignore */ } }
    try { await fsp.unlink(tmp); } catch { /* already gone */ }
    throw e;
  }
}

function isInsideDir(baseReal, targetReal) {
  const win = process.platform === 'win32';
  const a = win ? baseReal.toLowerCase() : baseReal;
  const b = win ? targetReal.toLowerCase() : targetReal;
  const rel = path.relative(a, b);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

// Strict Zip-Slip validation for a single archive entry.
// Returns cleaned relative path segments (empty array for "." root entries).
function validateZipEntryPath(entry) {
  const raw = String(entry.name || '');
  if (raw.includes('\u0000')) {
    throw bad('Archive contains an entry with an invalid null character.');
  }
  if (entry.isSymlink) {
    throw new NodeError('OUTSIDE_GRANT', `Archive entry "${raw}" is a symbolic link and cannot be extracted.`);
  }
  if (/^[\\/]/.test(raw) || /^[a-zA-Z]:/.test(raw)) {
    throw new NodeError('OUTSIDE_GRANT', `Archive entry "${raw}" uses an absolute or drive-prefixed path and was blocked.`);
  }
  const normalized = raw.replace(/\\/g, '/');
  const rawParts = normalized.split('/');
  const clean = [];
  for (const part of rawParts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      throw new NodeError('OUTSIDE_GRANT', `Archive entry "${raw}" attempts path traversal (..) and was blocked.`);
    }
    if (/^[a-zA-Z]:/.test(part) || part.includes(':')) {
      throw new NodeError('OUTSIDE_GRANT', `Archive entry "${raw}" contains a drive letter or colon and was blocked.`);
    }
    clean.push(part);
  }
  return clean;
}

function create(context) {
  const ctx = context || {};
  const guard = ctx.pathGuard || (typeof ctx.getModule === 'function' ? ctx.getModule('path-guard') : null);
  if (!guard) throw new Error('archives module needs a path guard');

  const maxUnzipEntries = Number.isInteger(ctx.maxUnzipEntries) && ctx.maxUnzipEntries > 0 ? ctx.maxUnzipEntries : MAX_UNZIP_ENTRIES;
  const maxUnzipBytes = Number.isInteger(ctx.maxUnzipBytes) && ctx.maxUnzipBytes > 0 ? ctx.maxUnzipBytes : MAX_UNZIP_BYTES;
  const maxZipInputBytes = Number.isInteger(ctx.maxZipInputBytes) && ctx.maxZipInputBytes > 0 ? ctx.maxZipInputBytes : MAX_ZIP_INPUT_BYTES;

  const res = (folder, p, intent) => guard.resolve(folder, p === undefined || p === null ? '' : String(p), { intent });
  const relOut = (r) => fwd(r.relPath);

  async function ensureDirInside(folder, baseRel, subRel, baseReal) {
    const fullRel = joinRel(baseRel, subRel);
    let resolved = null;
    try {
      resolved = await res(folder, fullRel, 'create');
    } catch (e) {
      if (e.code !== 'NOT_FOUND') throw e;
    }
    if (resolved) {
      if (baseReal && !isInsideDir(baseReal, resolved.realPath)) {
        throw new NodeError('OUTSIDE_GRANT', 'Target folder resolves outside the destination folder.');
      }
      const st = await fsp.lstat(resolved.realPath).catch(() => null);
      if (st) {
        if (st.isSymbolicLink()) throw new NodeError('OUTSIDE_GRANT', 'Refusing to extract through a symbolic link.');
        if (!st.isDirectory()) throw new NodeError('EXISTS', `${path.basename(resolved.realPath)} already exists and is a file.`);
        return { resolved, createdRoot: null };
      }
      await fsp.mkdir(resolved.realPath);
      return { resolved, createdRoot: resolved.realPath };
    }

    // Create missing parent folders one segment at a time, validating each with pathGuard.
    const root = await res(folder, '', 'read');
    let raw = fwd(subRel).replace(/^[a-zA-Z]:/, '');
    if (!baseRel) {
      const rootFwd = fwd(root.grant.path).replace(/^[a-zA-Z]:/, '');
      if (raw.toLowerCase().startsWith(rootFwd.toLowerCase() + '/')) raw = raw.slice(rootFwd.length + 1);
    }
    const parts = raw.split('/').filter((s) => s && s !== '.');
    if (parts.includes('..')) throw new NodeError('OUTSIDE_GRANT', 'That path is outside the shared folder.');
    let curRel = baseRel || '';
    let last = null;
    let firstCreated = null;
    for (const part of parts) {
      curRel = joinRel(curRel, part);
      last = await res(folder, curRel, 'create');
      if (baseReal && !isInsideDir(baseReal, last.realPath)) {
        throw new NodeError('OUTSIDE_GRANT', 'Target folder resolves outside the destination folder.');
      }
      const st = await fsp.lstat(last.realPath).catch(() => null);
      if (!st) {
        await fsp.mkdir(last.realPath);
        if (!firstCreated) firstCreated = last.realPath;
      } else if (st.isSymbolicLink()) {
        throw new NodeError('OUTSIDE_GRANT', 'Refusing to extract through a symbolic link.');
      } else if (!st.isDirectory()) {
        throw new NodeError('EXISTS', `${part} already exists and is a file.`);
      }
    }
    if (!last) last = await res(folder, baseRel || '', 'read');
    return { resolved: last, createdRoot: firstCreated };
  }

  const tools = {
    async archive_list(args = {}) {
      const r = await res(args.folder, args.path, 'read');
      const st = await fsp.stat(r.realPath);
      if (st.isDirectory()) throw bad('That is a folder, not a ZIP archive.');
      if (st.size > maxUnzipBytes) {
        throw new NodeError('TOO_LARGE', `Archive is ${mb(st.size)} MB; limit is ${mb(maxUnzipBytes)} MB.`);
      }
      const limit = clamp(args.limit, ARCHIVE_LIST_DEFAULT, 1, ARCHIVE_LIST_MAX);
      const buf = await fsp.readFile(r.realPath);
      const all = zipUtil.listZipEntries(buf);
      let totalUncompressed = 0;
      for (const e of all) totalUncompressed += e.uncompressedSize;
      const entries = all.slice(0, limit).map((e) => ({
        name: e.name,
        type: e.type,
        compressed_bytes: e.compressedSize,
        uncompressed_bytes: e.uncompressedSize,
      }));
      return {
        folder: r.grant.label,
        path: relOut(r),
        entries,
        total_entries: all.length,
        total_uncompressed_bytes: totalUncompressed,
        truncated: all.length > limit,
      };
    },

    async unzip(args = {}) {
      const overwrite = Boolean(args.overwrite);
      if (typeof args.output_folder !== 'string' || !args.output_folder.trim()) {
        throw bad('Give a destination folder (output_folder).');
      }
      if (args.output_folder.includes('\u0000')) {
        throw bad('output_folder contains an invalid character.');
      }

      const src = await res(args.folder, args.path, 'read');
      const srcSt = await fsp.stat(src.realPath);
      if (srcSt.isDirectory()) throw bad('That is a folder, not a ZIP archive.');
      if (srcSt.size > maxUnzipBytes) {
        throw new NodeError('TOO_LARGE', `Archive is ${mb(srcSt.size)} MB; limit is ${mb(maxUnzipBytes)} MB.`);
      }

      // Check output_folder path validity via pathGuard before reading/creating anything.
      let existingOut = null;
      try {
        existingOut = await res(args.folder, args.output_folder, 'read');
      } catch (e) {
        if (e.code !== 'NOT_FOUND') throw e;
      }
      if (existingOut) {
        if (!overwrite) {
          throw new NodeError('EXISTS', `${relOut(existingOut) || existingOut.grant.label} already exists. Pick a new output_folder or set overwrite: true.`);
        }
        await res(args.folder, args.output_folder, 'write');
        const outSt = await fsp.stat(existingOut.realPath);
        if (!outSt.isDirectory()) {
          throw new NodeError('EXISTS', `${path.basename(existingOut.realPath)} already exists and is a file.`);
        }
      } else {
        // Validate that output_folder does not attempt traversal even if parent dirs do not exist yet.
        const normOut = fwd(args.output_folder).trim();
        if (/^[a-zA-Z]:/.test(normOut) || normOut.startsWith('//')) {
          // Let pathGuard validate absolute paths (will throw OUTSIDE_GRANT if outside)
          try { await res(args.folder, args.output_folder, 'create'); } catch (e) { if (e.code !== 'NOT_FOUND') throw e; }
        } else {
          const stack = [];
          for (const seg of normOut.split('/')) {
            if (!seg || seg === '.') continue;
            if (seg === '..') {
              if (!stack.length) throw new NodeError('OUTSIDE_GRANT', `That path is outside the shared folder ${src.grant.label}.`);
              stack.pop();
            } else {
              stack.push(seg);
            }
          }
        }
      }

      // Parse and pre-validate ALL archive entries BEFORE writing anything to disk.
      const zipBuf = await fsp.readFile(src.realPath);
      const allEntries = zipUtil.listZipEntries(zipBuf);

      if (allEntries.length > maxUnzipEntries) {
        throw new NodeError('TOO_LARGE', `Archive has ${allEntries.length} entries; limit is ${maxUnzipEntries}.`);
      }

      let declaredTotal = 0;
      const plan = [];
      for (const entry of allEntries) {
        const segments = validateZipEntryPath(entry);
        if (entry.encrypted) {
          throw bad(`Archive entry "${entry.name}" is encrypted and cannot be extracted.`);
        }
        declaredTotal += entry.uncompressedSize;
        if (declaredTotal > maxUnzipBytes) {
          throw new NodeError('TOO_LARGE', `Archive expands to more than ${mb(maxUnzipBytes)} MB; extraction blocked.`);
        }
        plan.push({ entry, segments });
      }

      // Now prepare output_folder on disk.
      let outRes;
      let createdRoot = null;
      if (existingOut) {
        outRes = existingOut;
      } else {
        const ensured = await ensureDirInside(args.folder, '', args.output_folder, null);
        outRes = ensured.resolved;
        createdRoot = ensured.createdRoot;
      }

      const outReal = outRes.realPath;
      const outRel = relOut(outRes);

      let extractedFiles = 0;
      let totalBytes = 0;

      try {
        for (const { entry, segments } of plan) {
          if (segments.length === 0) continue;

          if (entry.isDirectory) {
            await ensureDirInside(args.folder, outRel, segments.join('/'), outReal);
            continue;
          }

          if (segments.length > 1) {
            await ensureDirInside(args.folder, outRel, segments.slice(0, -1).join('/'), outReal);
          }

          const fileRel = joinRel(outRel, segments.join('/'));
          const fileRes = await res(args.folder, fileRel, 'create');
          if (!isInsideDir(outReal, fileRes.realPath)) {
            throw new NodeError('OUTSIDE_GRANT', `Archive entry "${entry.name}" resolves outside ${outRel || outRes.grant.label}.`);
          }
          const targetLst = await fsp.lstat(fileRes.realPath).catch(() => null);
          if (targetLst) {
            if (targetLst.isSymbolicLink()) {
              throw new NodeError('OUTSIDE_GRANT', `Refusing to overwrite symbolic link at "${entry.name}".`);
            }
            if (targetLst.isDirectory()) {
              throw new NodeError('EXISTS', `Cannot extract file "${entry.name}" over an existing folder.`);
            }
            if (!overwrite) {
              throw new NodeError('EXISTS', `${path.basename(fileRes.realPath)} already exists.`);
            }
          }

          const remaining = maxUnzipBytes - totalBytes;
          const data = zipUtil.extractZipEntry(zipBuf, entry, { maxBytes: remaining });
          totalBytes += data.length;
          if (totalBytes > maxUnzipBytes) {
            throw new NodeError('TOO_LARGE', `Archive expanded beyond the ${mb(maxUnzipBytes)} MB limit.`);
          }

          await atomicWrite(fileRes.realPath, data, { exclusive: false });
          extractedFiles += 1;
        }
      } catch (err) {
        if (createdRoot) {
          await fsp.rm(createdRoot, { recursive: true, force: true }).catch(() => {});
        }
        throw err;
      }

      return {
        folder: src.grant.label,
        path: relOut(src),
        output_folder: outRel,
        extracted_files: extractedFiles,
        total_bytes: totalBytes,
      };
    },

    async zip(args = {}) {
      const overwrite = Boolean(args.overwrite);
      if (!Array.isArray(args.paths) || args.paths.length === 0) {
        throw bad('Give one or more file or folder paths to zip (paths).');
      }
      for (const p of args.paths) {
        if (typeof p !== 'string') throw bad('Every entry in paths must be a string.');
      }

      const outputName = String(args.output_name === undefined || args.output_name === null ? '' : args.output_name).trim();
      if (!outputName || outputName === '.' || outputName === '..') {
        throw bad('Give a bare .zip file name (output_name).');
      }
      if (/[\\/]/.test(outputName)) {
        throw bad('output_name must be a bare .zip filename without / or \\.');
      }
      if (BAD_NAME_CHARS.test(outputName) || /[. ]$/.test(outputName)) {
        throw bad('output_name contains invalid characters.');
      }
      if (!outputName.toLowerCase().endsWith('.zip')) {
        throw bad('output_name must end with .zip.');
      }

      const outRes = await res(args.folder, outputName, 'create');
      const existingOut = await fsp.lstat(outRes.realPath).catch(() => null);
      if (existingOut) {
        if (existingOut.isDirectory()) throw bad(`${outputName} is a folder, not a file.`);
        if (!overwrite) {
          throw new NodeError('EXISTS', `${outputName} already exists. Use overwrite: true or pick another name.`);
        }
        await res(args.folder, outputName, 'write');
      }

      const zipEntries = [];
      const seenNames = new Set();
      let totalInputBytes = 0;

      async function addFile(absPath, entryName, st) {
        if (absPath === outRes.realPath) return;
        if (seenNames.has(entryName)) return;
        if (totalInputBytes + st.size > maxZipInputBytes) {
          throw new NodeError('TOO_LARGE', `Input files exceed the ${mb(maxZipInputBytes)} MB zip limit.`);
        }
        const data = await fsp.readFile(absPath);
        if (totalInputBytes + data.length > maxZipInputBytes) {
          throw new NodeError('TOO_LARGE', `Input files exceed the ${mb(maxZipInputBytes)} MB zip limit.`);
        }
        totalInputBytes += data.length;
        seenNames.add(entryName);
        zipEntries.push({ name: entryName, data, mtime: st.mtime });
      }

      async function walkDir(absDir, relBase) {
        const dirents = await fsp.readdir(absDir, { withFileTypes: true });
        dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        let addedChild = false;
        for (const d of dirents) {
          if (d.name.startsWith('.nlc-tmp-')) continue;
          const full = path.join(absDir, d.name);
          if (full === outRes.realPath) continue;
          const entryRel = joinRel(relBase, d.name);
          if (d.isSymbolicLink()) {
            // Never follow symlinks outside grant; never follow symlinked dirs.
            let target;
            try { target = await res(args.folder, entryRel, 'read'); } catch { continue; }
            const st = await fsp.stat(target.realPath).catch(() => null);
            if (!st || st.isDirectory()) continue;
            await addFile(target.realPath, entryRel, st);
            addedChild = true;
            continue;
          }
          const st = await fsp.lstat(full).catch(() => null);
          if (!st) continue;
          if (st.isDirectory()) {
            await walkDir(full, entryRel);
            addedChild = true;
          } else if (st.isFile()) {
            await addFile(full, entryRel, st);
            addedChild = true;
          }
        }
        if (!addedChild && relBase) {
          const dirName = relBase.endsWith('/') ? relBase : relBase + '/';
          if (!seenNames.has(dirName)) {
            seenNames.add(dirName);
            const st = await fsp.lstat(absDir).catch(() => ({ mtime: new Date() }));
            zipEntries.push({ name: dirName, data: Buffer.alloc(0), isDirectory: true, mtime: st.mtime });
          }
        }
      }

      for (const rawPath of args.paths) {
        const r = await res(args.folder, rawPath, 'read');
        if (r.realPath === outRes.realPath) continue;
        const st = await fsp.stat(r.realPath);
        const rel = relOut(r);
        if (st.isDirectory()) {
          await walkDir(r.realPath, rel);
        } else if (st.isFile()) {
          await addFile(r.realPath, rel || path.basename(r.realPath), st);
        }
      }

      const zipBuf = zipUtil.createZipBuffer(zipEntries);
      const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
      await atomicWrite(outRes.realPath, zipBuf, { exclusive: !overwrite });

      return {
        folder: outRes.grant.label,
        path: relOut(outRes),
        entries: zipEntries.length,
        bytes: zipBuf.length,
        sha256,
      };
    },
  };

  const wrapped = {};
  for (const [tool, fn] of Object.entries(tools)) {
    wrapped[tool] = async (args, call) => {
      try { return await fn(args || {}, call); } catch (e) { throw mapError(e, tool); }
    };
  }

  return {
    tools: wrapped,
    async start() {},
    async health() { return { ok: true }; },
    async stop() {},
  };
}

module.exports = {
  manifest: { apiVersion: MODULE_API_VERSION, id: 'archives', version: '1.0.0', dependsOn: [] },
  create,
  ARCHIVE_LIST_MAX,
  MAX_UNZIP_ENTRIES,
  MAX_UNZIP_BYTES,
  MAX_ZIP_INPUT_BYTES,
};
