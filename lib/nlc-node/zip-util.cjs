'use strict';
// Pure Node.js ZIP reader/writer + Office Open XML text extractor.
// Uses only Node built-in zlib (zero external packages, zero shell calls).
const zlib = require('node:zlib');

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

const FLAG_UTF8 = 0x0800;
const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;

let crcTable = null;
function makeCrcTable() {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
}

function crc32(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (typeof zlib.crc32 === 'function') return zlib.crc32(data) >>> 0;
  if (!crcTable) crcTable = makeCrcTable();
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipErr(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function asBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  throw zipErr('ZIP_INVALID', 'ZIP input must be a Buffer or Uint8Array.');
}

function toDosDateTime(dateInput) {
  const d = dateInput instanceof Date && !Number.isNaN(dateInput.getTime()) ? dateInput : new Date();
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const dosDate = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  return { dosTime, dosDate };
}

function findEocd(buf) {
  if (buf.length < 22) throw zipErr('ZIP_INVALID', 'File is too small to be a valid ZIP archive.');
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  let fallback = -1;
  for (let pos = buf.length - 22; pos >= minOffset; pos--) {
    if (buf.readUInt32LE(pos) !== SIG_EOCD) continue;
    const commentLen = buf.readUInt16LE(pos + 20);
    if (pos + 22 + commentLen === buf.length) return pos;
    if (fallback === -1) fallback = pos;
  }
  if (fallback !== -1) return fallback;
  throw zipErr('ZIP_INVALID', 'Not a valid ZIP archive (end of central directory not found).');
}

function parseZip64Extra(extra, needUncomp, needComp, needOffset) {
  let pos = 0;
  let uncompressedSize = null;
  let compressedSize = null;
  let localHeaderOffset = null;
  while (pos + 4 <= extra.length) {
    const id = extra.readUInt16LE(pos);
    const len = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + len > extra.length) break;
    if (id === 0x0001) {
      let p = pos;
      const end = pos + len;
      if (needUncomp && p + 8 <= end) { uncompressedSize = Number(extra.readBigUInt64LE(p)); p += 8; }
      if (needComp && p + 8 <= end) { compressedSize = Number(extra.readBigUInt64LE(p)); p += 8; }
      if (needOffset && p + 8 <= end) { localHeaderOffset = Number(extra.readBigUInt64LE(p)); p += 8; }
      break;
    }
    pos += len;
  }
  return { uncompressedSize, compressedSize, localHeaderOffset };
}

function listZipEntries(input) {
  const buf = asBuffer(input);
  const eocdOffset = findEocd(buf);

  let totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdSize = buf.readUInt32LE(eocdOffset + 12);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  // Check for ZIP64 EOCD Locator immediately preceding EOCD.
  if (eocdOffset >= 20 && buf.readUInt32LE(eocdOffset - 20) === SIG_ZIP64_LOCATOR) {
    const z64OffsetBig = buf.readBigUInt64LE(eocdOffset - 12);
    const z64Offset = Number(z64OffsetBig);
    if (!Number.isSafeInteger(z64Offset) || z64Offset < 0 || z64Offset + 56 > buf.length) {
      throw zipErr('ZIP_INVALID', 'ZIP64 end of central directory offset is out of range.');
    }
    if (buf.readUInt32LE(z64Offset) !== SIG_ZIP64_EOCD) {
      throw zipErr('ZIP_INVALID', 'ZIP64 end of central directory signature is invalid.');
    }
    const z64Entries = Number(buf.readBigUInt64LE(z64Offset + 32));
    const z64CdSize = Number(buf.readBigUInt64LE(z64Offset + 40));
    const z64CdOffset = Number(buf.readBigUInt64LE(z64Offset + 48));
    if (totalEntries === MAX_U16) totalEntries = z64Entries;
    if (cdSize === MAX_U32) cdSize = z64CdSize;
    if (cdOffset === MAX_U32) cdOffset = z64CdOffset;
  }

  if (!Number.isSafeInteger(cdOffset) || !Number.isSafeInteger(cdSize) || cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > buf.length) {
    throw zipErr('ZIP_INVALID', 'ZIP central directory bounds are invalid.');
  }

  const entries = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd) throw zipErr('ZIP_INVALID', 'ZIP central directory is truncated.');
    if (buf.readUInt32LE(pos) !== SIG_CENTRAL) {
      throw zipErr('ZIP_INVALID', 'Invalid ZIP central directory entry signature.');
    }
    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const entryCrc = buf.readUInt32LE(pos + 16);
    let compressedSize = buf.readUInt32LE(pos + 20);
    let uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttr = buf.readUInt32LE(pos + 38);
    let localHeaderOffset = buf.readUInt32LE(pos + 42);

    const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdEnd) throw zipErr('ZIP_INVALID', 'ZIP central directory entry extends past directory end.');

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    const extra = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);

    const needUncomp = uncompressedSize === MAX_U32;
    const needComp = compressedSize === MAX_U32;
    const needOffset = localHeaderOffset === MAX_U32;
    if (needUncomp || needComp || needOffset) {
      const z64 = parseZip64Extra(extra, needUncomp, needComp, needOffset);
      if (needUncomp && z64.uncompressedSize !== null) uncompressedSize = z64.uncompressedSize;
      if (needComp && z64.compressedSize !== null) compressedSize = z64.compressedSize;
      if (needOffset && z64.localHeaderOffset !== null) localHeaderOffset = z64.localHeaderOffset;
    }

    const isSymlink = (versionMadeBy >> 8) === 3 && (((externalAttr >>> 16) & 0o170000) === 0o120000);
    const isDirectory = name.endsWith('/') || name.endsWith('\\');

    entries.push({
      name,
      type: isDirectory ? 'folder' : 'file',
      isDirectory,
      isSymlink,
      encrypted: (flags & 1) !== 0,
      method,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    pos = headerEnd;
  }

  return entries;
}

function extractZipEntry(input, entryOrName, opts = {}) {
  const buf = asBuffer(input);
  let entry = entryOrName;
  if (typeof entryOrName === 'string') {
    entry = listZipEntries(buf).find((e) => e.name === entryOrName);
    if (!entry) throw zipErr('ZIP_NOT_FOUND', `ZIP entry not found: ${entryOrName}`);
  }
  if (!entry || typeof entry !== 'object') {
    throw zipErr('ZIP_INVALID', 'A valid ZIP entry or entry name is required.');
  }
  if (entry.isDirectory) return Buffer.alloc(0);
  if (entry.encrypted) throw zipErr('ZIP_UNSUPPORTED', `ZIP entry "${entry.name}" is encrypted and cannot be extracted.`);

  const maxBytes = opts.maxBytes;
  if (maxBytes !== undefined && entry.uncompressedSize > maxBytes) {
    throw zipErr('ZIP_TOO_LARGE', `ZIP entry "${entry.name}" exceeds the uncompressed size limit.`);
  }

  const off = entry.localHeaderOffset;
  if (!Number.isSafeInteger(off) || off < 0 || off + 30 > buf.length) {
    throw zipErr('ZIP_INVALID', `ZIP local header offset is out of range for "${entry.name}".`);
  }
  if (buf.readUInt32LE(off) !== SIG_LOCAL) {
    throw zipErr('ZIP_INVALID', `Invalid ZIP local file header signature for "${entry.name}".`);
  }

  const lfNameLen = buf.readUInt16LE(off + 26);
  const lfExtraLen = buf.readUInt16LE(off + 28);
  const dataStart = off + 30 + lfNameLen + lfExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataStart < 0 || dataEnd < dataStart || dataEnd > buf.length) {
    throw zipErr('ZIP_INVALID', `ZIP entry data is out of bounds for "${entry.name}".`);
  }

  const compressed = buf.subarray(dataStart, dataEnd);
  let out;
  if (entry.method === 0) {
    if (maxBytes !== undefined && compressed.length > maxBytes) {
      throw zipErr('ZIP_TOO_LARGE', `ZIP entry "${entry.name}" exceeds the uncompressed size limit.`);
    }
    out = Buffer.from(compressed);
  } else if (entry.method === 8) {
    try {
      const inflateOpts = maxBytes !== undefined ? { maxOutputLength: maxBytes } : undefined;
      out = zlib.inflateRawSync(compressed, inflateOpts);
    } catch (err) {
      if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || err.code === 'ERR_ZLIB_MAX_OUTPUT_LENGTH' || /maxOutputLength/i.test(String(err.message)))) {
        throw zipErr('ZIP_TOO_LARGE', `ZIP entry "${entry.name}" expanded beyond the allowed size limit.`);
      }
      throw zipErr('ZIP_INVALID', `Failed to decompress ZIP entry "${entry.name}": ${err.message}`);
    }
  } else {
    throw zipErr('ZIP_UNSUPPORTED', `Unsupported ZIP compression method ${entry.method} for "${entry.name}".`);
  }

  if (maxBytes !== undefined && out.length > maxBytes) {
    throw zipErr('ZIP_TOO_LARGE', `ZIP entry "${entry.name}" expanded beyond the allowed size limit.`);
  }
  if (!opts.skipCrc && crc32(out) !== entry.crc32) {
    throw zipErr('ZIP_INVALID', `CRC32 mismatch for ZIP entry "${entry.name}".`);
  }
  return out;
}

function createZipBuffer(entries, opts = {}) {
  if (!Array.isArray(entries)) throw zipErr('ZIP_INVALID', 'entries must be an array.');
  const forceZip64 = Boolean(opts.forceZip64);
  const level = opts.level === undefined ? 6 : opts.level;
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const isDirectory = Boolean(item.isDirectory || String(item.name || '').endsWith('/'));
    let cleanName = String(item.name || '').replace(/\\/g, '/');
    if (isDirectory && !cleanName.endsWith('/')) cleanName += '/';
    const nameBuf = Buffer.from(cleanName, 'utf8');

    const raw = isDirectory
      ? Buffer.alloc(0)
      : Buffer.isBuffer(item.data)
        ? item.data
        : item.data instanceof Uint8Array
          ? Buffer.from(item.data.buffer, item.data.byteOffset, item.data.byteLength)
          : Buffer.from(String(item.data ?? ''), 'utf8');

    const entryCrc = crc32(raw);
    let method = 0;
    let payload = raw;
    if (!isDirectory && item.compress !== false && raw.length > 0) {
      const deflated = zlib.deflateRawSync(raw, { level });
      if (deflated.length < raw.length) {
        method = 8;
        payload = deflated;
      }
    }

    const { dosTime, dosDate } = toDosDateTime(item.mtime);
    const needZ64Sizes = forceZip64 || raw.length >= MAX_U32 || payload.length >= MAX_U32;
    const needZ64Offset = forceZip64 || offset >= MAX_U32;

    let localExtra = Buffer.alloc(0);
    if (needZ64Sizes) {
      localExtra = Buffer.alloc(20);
      localExtra.writeUInt16LE(0x0001, 0);
      localExtra.writeUInt16LE(16, 2);
      localExtra.writeBigUInt64LE(BigInt(raw.length), 4);
      localExtra.writeBigUInt64LE(BigInt(payload.length), 12);
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(SIG_LOCAL, 0);
    localHeader.writeUInt16LE(needZ64Sizes ? 45 : 20, 4);
    localHeader.writeUInt16LE(FLAG_UTF8, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(entryCrc, 14);
    localHeader.writeUInt32LE(needZ64Sizes ? MAX_U32 : payload.length, 18);
    localHeader.writeUInt32LE(needZ64Sizes ? MAX_U32 : raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(localExtra.length, 28);

    localParts.push(localHeader, nameBuf, localExtra, payload);

    let centralExtra = Buffer.alloc(0);
    if (needZ64Sizes || needZ64Offset) {
      const fields = [];
      if (needZ64Sizes) { fields.push(BigInt(raw.length), BigInt(payload.length)); }
      if (needZ64Offset) { fields.push(BigInt(offset)); }
      centralExtra = Buffer.alloc(4 + fields.length * 8);
      centralExtra.writeUInt16LE(0x0001, 0);
      centralExtra.writeUInt16LE(fields.length * 8, 2);
      fields.forEach((val, idx) => centralExtra.writeBigUInt64LE(val, 4 + idx * 8));
    }

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(SIG_CENTRAL, 0);
    centralHeader.writeUInt16LE((3 << 8) | (needZ64Sizes || needZ64Offset ? 45 : 20), 4); // Unix + version
    centralHeader.writeUInt16LE(needZ64Sizes || needZ64Offset ? 45 : 20, 6);
    centralHeader.writeUInt16LE(FLAG_UTF8, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(entryCrc, 16);
    centralHeader.writeUInt32LE(needZ64Sizes ? MAX_U32 : payload.length, 20);
    centralHeader.writeUInt32LE(needZ64Sizes ? MAX_U32 : raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(centralExtra.length, 30);
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    const extAttr = isDirectory ? ((0o040755 << 16) | 0x10) : (0o100644 << 16);
    centralHeader.writeUInt32LE(extAttr >>> 0, 38);
    centralHeader.writeUInt32LE(needZ64Offset ? MAX_U32 : offset, 42);

    centralParts.push(centralHeader, nameBuf, centralExtra);
    offset += localHeader.length + nameBuf.length + localExtra.length + payload.length;
  }

  const cdOffset = offset;
  const cdBuf = Buffer.concat(centralParts);
  const cdSize = cdBuf.length;
  const entryCount = entries.length;
  const needZ64Eocd = forceZip64 || entryCount >= MAX_U16 || cdSize >= MAX_U32 || cdOffset >= MAX_U32;

  const trailerParts = [];
  if (needZ64Eocd) {
    const z64EocdOffset = cdOffset + cdSize;
    const z64Eocd = Buffer.alloc(56);
    z64Eocd.writeUInt32LE(SIG_ZIP64_EOCD, 0);
    z64Eocd.writeBigUInt64LE(44n, 4);
    z64Eocd.writeUInt16LE(45, 12);
    z64Eocd.writeUInt16LE(45, 14);
    z64Eocd.writeUInt32LE(0, 16);
    z64Eocd.writeUInt32LE(0, 20);
    z64Eocd.writeBigUInt64LE(BigInt(entryCount), 24);
    z64Eocd.writeBigUInt64LE(BigInt(entryCount), 32);
    z64Eocd.writeBigUInt64LE(BigInt(cdSize), 40);
    z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);

    const z64Locator = Buffer.alloc(20);
    z64Locator.writeUInt32LE(SIG_ZIP64_LOCATOR, 0);
    z64Locator.writeUInt32LE(0, 4);
    z64Locator.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
    z64Locator.writeUInt32LE(1, 16);

    trailerParts.push(z64Eocd, z64Locator);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(needZ64Eocd ? MAX_U16 : entryCount, 8);
  eocd.writeUInt16LE(needZ64Eocd ? MAX_U16 : entryCount, 10);
  eocd.writeUInt32LE(needZ64Eocd ? MAX_U32 : cdSize, 12);
  eocd.writeUInt32LE(needZ64Eocd ? MAX_U32 : cdOffset, 16);
  eocd.writeUInt16LE(0, 20);
  trailerParts.push(eocd);

  return Buffer.concat([...localParts, cdBuf, ...trailerParts]);
}

function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, ent) => {
    switch (ent) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const code = ent.startsWith('#x') ? Number.parseInt(ent.slice(2), 16) : Number.parseInt(ent.slice(1), 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
        try { return String.fromCodePoint(code); } catch { return ''; }
      }
    }
  });
}

function xmlToParagraphLines(xml, paraTag, breakTag) {
  const paraRe = new RegExp(`</${paraTag}>`, 'gi');
  const brRe = new RegExp(`<${breakTag}\\b[^>]*/?>`, 'gi');
  const tabRe = /<w:tab\b[^>]*\/?>/gi;
  const cleaned = xml
    .replace(paraRe, '\n')
    .replace(brRe, '\n')
    .replace(tabRe, '\t')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(cleaned);
}

function naturalPartSort(a, b) {
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
}

function extractOfficeText(input, ext, opts = {}) {
  const buf = asBuffer(input);
  const maxBytes = opts.maxOutputBytes || 20 * 1024 * 1024;
  const entries = listZipEntries(buf);
  const lowerExt = String(ext || '').toLowerCase();
  let remaining = maxBytes;

  function readXml(entry) {
    if (!entry || entry.isDirectory || entry.encrypted) return '';
    if (remaining <= 0) return '';
    const out = extractZipEntry(buf, entry, { maxBytes: remaining });
    remaining -= out.length;
    return out.toString('utf8');
  }

  if (lowerExt === '.docx') {
    const targets = entries.filter((e) => /^word\/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/i.test(e.name));
    targets.sort((a, b) => {
      if (a.name.toLowerCase() === 'word/document.xml') return -1;
      if (b.name.toLowerCase() === 'word/document.xml') return 1;
      return naturalPartSort(a, b);
    });
    const parts = [];
    for (const t of targets) {
      const xml = readXml(t);
      if (xml) parts.push(xmlToParagraphLines(xml, 'w:p', 'w:(?:br|cr)'));
    }
    return parts.join('\n');
  }

  if (lowerExt === '.pptx') {
    const targets = entries.filter((e) => /^ppt\/(slides\/slide\d+|notesSlides\/notesSlide\d+)\.xml$/i.test(e.name));
    targets.sort(naturalPartSort);
    const parts = [];
    for (const t of targets) {
      const xml = readXml(t);
      if (xml) parts.push(xmlToParagraphLines(xml, 'a:p', 'a:br'));
    }
    return parts.join('\n');
  }

  if (lowerExt === '.xlsx') {
    const ssEntry = entries.find((e) => /^xl\/sharedStrings\.xml$/i.test(e.name));
    const shared = [];
    if (ssEntry) {
      const ssXml = readXml(ssEntry);
      const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
      let m;
      while ((m = siRe.exec(ssXml)) !== null) {
        const txt = decodeXmlEntities(m[1].replace(/<[^>]+>/g, ''));
        shared.push(txt);
      }
    }
    const sheets = entries.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name));
    sheets.sort(naturalPartSort);
    const lines = [];
    for (const sh of sheets) {
      const xml = readXml(sh);
      const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
      let rm;
      while ((rm = rowRe.exec(xml)) !== null) {
        const cells = [];
        const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
        let cm;
        while ((cm = cellRe.exec(rm[1])) !== null) {
          const attrs = cm[1];
          const body = cm[2];
          const typeMatch = /\bt="([^"]+)"/.exec(attrs);
          const cellType = typeMatch ? typeMatch[1] : '';
          if (cellType === 's') {
            const vm = /<v\b[^>]*>(\d+)<\/v>/i.exec(body);
            if (vm) {
              const idx = Number.parseInt(vm[1], 10);
              if (idx >= 0 && idx < shared.length) cells.push(shared[idx]);
            }
          } else if (cellType === 'inlineStr') {
            cells.push(decodeXmlEntities(body.replace(/<[^>]+>/g, '')));
          } else {
            const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(body);
            if (vm) cells.push(decodeXmlEntities(vm[1]));
          }
        }
        if (cells.length) lines.push(cells.join('\t'));
      }
    }
    if (!lines.length && shared.length) return shared.join('\n');
    return lines.join('\n');
  }

  return '';
}

module.exports = {
  crc32,
  listZipEntries,
  extractZipEntry,
  createZipBuffer,
  extractOfficeText,
};
