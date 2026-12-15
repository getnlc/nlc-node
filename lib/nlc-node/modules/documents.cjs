'use strict';
// NLC Node "documents" module: read_document (.docx, .xlsx, .pptx, .pdf, .csv, .tsv, .rtf)
// and view_pdf_page (cross-platform PDF page rendering to JPEG <= 500 KB).
// Zero external npm dependencies; all paths go through pathGuard.
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFile } = require('node:child_process');
const { MODULE_API_VERSION } = require('../identity.cjs');
const { NodeError } = require('../errors.cjs');

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_BYTES = 500 * 1024;
const DEFAULT_MAX_CHARS = 40000;
const MIN_MAX_CHARS = 1000;
const MAX_MAX_CHARS = 200000;
const MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 100 * 1024 * 1024;
const SUPPORTED_FORMATS = Object.freeze(['docx', 'xlsx', 'pptx', 'pdf', 'csv', 'tsv', 'rtf']);
const EXT_TO_FORMAT = Object.freeze({
  '.docx': 'docx',
  '.xlsx': 'xlsx',
  '.pptx': 'pptx',
  '.pdf': 'pdf',
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.rtf': 'rtf',
});

const bad = (msg) => new NodeError('BAD_ARGUMENT', msg);
const fwd = (p) => String(p || '').replace(/\\/g, '/');
const mb = (n) => Math.round((n / 1048576) * 100) / 100;

// ---------- pure validation & formatting helpers ----------

function clampInt(value, def, min, max, label) {
  if (value === undefined || value === null || value === '') return def;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw bad(`${label} must be a positive number (between ${min} and ${max}).`);
  }
  return Math.max(min, Math.min(max, Math.round(n)));
}

function parsePageNumber(value, def, label) {
  if (value === undefined || value === null || value === '') return def;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw bad(`${label} must be a positive whole number starting at 1.`);
  }
  return n;
}

function truncateText(text, maxChars) {
  const s = String(text || '');
  const total_chars = s.length;
  if (total_chars <= maxChars) {
    return { text: s, truncated: false, total_chars };
  }
  return { text: s.slice(0, maxChars), truncated: true, total_chars };
}

function escapeMdCell(s) {
  return String(s || '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim();
}

function renderMarkdownTable(rows) {
  if (!rows || !rows.length) return '';
  let maxCols = 0;
  for (const row of rows) {
    if (row.length > maxCols) maxCols = row.length;
  }
  if (maxCols === 0) return '';
  const padRow = (r) => {
    const out = [];
    for (let i = 0; i < maxCols; i++) out.push(escapeMdCell(r[i] !== undefined ? r[i] : ''));
    return `| ${out.join(' | ')} |`;
  };
  const sep = `| ${Array(maxCols).fill('---').join(' | ')} |`;
  const lines = [padRow(rows[0]), sep];
  for (let i = 1; i < rows.length; i++) lines.push(padRow(rows[i]));
  return lines.join('\n');
}

function jpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    while (i < buf.length && buf[i] === 0xff) i++;
    if (i >= buf.length) break;
    const marker = buf[i++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 1 >= buf.length) break;
    const len = buf.readUInt16BE(i);
    if (len < 2 || i + len > buf.length) break;
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof && len >= 7 && i + 7 <= buf.length) {
      return { height: buf.readUInt16BE(i + 3), width: buf.readUInt16BE(i + 5) };
    }
    i += len;
  }
  return null;
}

// ---------- pure-Node ZIP reader (zero external deps) ----------

function isOle2Header(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 8
    && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0
    && buf[4] === 0xa1 && buf[5] === 0xb1 && buf[6] === 0x1a && buf[7] === 0xe1;
}

function findEocd(buf) {
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) return i;
    }
  }
  return -1;
}

function parseZip64Extra(extra, needUncomp, needComp, needOffset) {
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = extra.readUInt16LE(pos);
    const sz = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + sz > extra.length) break;
    if (id === 0x0001) {
      let cur = pos;
      let uncompressedSize = null;
      let compressedSize = null;
      let localOffset = null;
      if (needUncomp && cur + 8 <= pos + sz) { uncompressedSize = Number(extra.readBigUInt64LE(cur)); cur += 8; }
      if (needComp && cur + 8 <= pos + sz) { compressedSize = Number(extra.readBigUInt64LE(cur)); cur += 8; }
      if (needOffset && cur + 8 <= pos + sz) { localOffset = Number(extra.readBigUInt64LE(cur)); cur += 8; }
      return { uncompressedSize, compressedSize, localOffset };
    }
    pos += sz;
  }
  return {};
}

function readZipEntries(buf, { filter = null, maxTotalBytes = MAX_ZIP_TOTAL_BYTES, maxEntryBytes = MAX_ZIP_ENTRY_BYTES } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw bad('That file is not a valid ZIP-based Office document.');
  }
  if (isOle2Header(buf)) {
    throw bad('That file appears to be password-protected or an older binary Office format, which cannot be read directly.');
  }
  const eocdOff = findEocd(buf);
  if (eocdOff < 0) {
    throw bad('That file is not a valid ZIP-based Office document (missing archive directory).');
  }

  let cdEntries = buf.readUInt16LE(eocdOff + 10);
  let cdSize = buf.readUInt32LE(eocdOff + 12);
  let cdOffset = buf.readUInt32LE(eocdOff + 16);

  // ZIP64 EOCD locator (20 bytes immediately before EOCD)
  if ((cdEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) && eocdOff >= 20) {
    const locOff = eocdOff - 20;
    if (buf.readUInt32LE(locOff) === 0x07064b50) {
      const zip64Off = Number(buf.readBigUInt64LE(locOff + 8));
      if (zip64Off >= 0 && zip64Off + 56 <= buf.length && buf.readUInt32LE(zip64Off) === 0x06064b50) {
        cdEntries = Number(buf.readBigUInt64LE(zip64Off + 32));
        cdSize = Number(buf.readBigUInt64LE(zip64Off + 40));
        cdOffset = Number(buf.readBigUInt64LE(zip64Off + 48));
      }
    }
  }

  if (cdOffset < 0 || cdOffset + cdSize > buf.length) {
    throw bad('That Office document archive is truncated or corrupted.');
  }

  const entries = new Map();
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let totalDecompressed = 0;

  for (let i = 0; i < cdEntries && pos + 46 <= cdEnd; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    let compSize = buf.readUInt32LE(pos + 20);
    let uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    let localOff = buf.readUInt32LE(pos + 42);

    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    const extraEnd = nameEnd + extraLen;
    pos = extraEnd + commentLen;
    if (nameEnd > buf.length) break;

    const rawName = buf.subarray(nameStart, nameEnd).toString('utf8').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rawName || rawName.endsWith('/')) continue;
    if (filter && !filter(rawName)) continue;

    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOff === 0xffffffff) {
      const z64 = parseZip64Extra(
        buf.subarray(nameEnd, Math.min(extraEnd, buf.length)),
        uncompSize === 0xffffffff,
        compSize === 0xffffffff,
        localOff === 0xffffffff,
      );
      if (z64.uncompressedSize !== null && z64.uncompressedSize !== undefined) uncompSize = z64.uncompressedSize;
      if (z64.compressedSize !== null && z64.compressedSize !== undefined) compSize = z64.compressedSize;
      if (z64.localOffset !== null && z64.localOffset !== undefined) localOff = z64.localOffset;
    }

    if (localOff < 0 || localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      continue;
    }
    const localNameLen = buf.readUInt16LE(localOff + 26);
    const localExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) continue;

    const compressed = buf.subarray(dataStart, dataEnd);
    let out;
    if (method === 0) {
      if (compressed.length > maxEntryBytes) continue;
      out = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        out = zlib.inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
      } catch {
        continue;
      }
    } else {
      continue;
    }

    totalDecompressed += out.length;
    if (totalDecompressed > maxTotalBytes) {
      throw new NodeError('TOO_LARGE', 'That document expands beyond the safe size limit.');
    }
    entries.set(rawName, out);
  }
  return entries;
}

function getZipEntry(entries, targetPath) {
  const exact = entries.get(targetPath);
  if (exact) return exact;
  const lower = targetPath.toLowerCase();
  for (const [k, v] of entries) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

// ---------- lightweight XML helpers (zero deps) ----------

const NAMED_XML_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
});

function decodeXmlEntities(str) {
  if (!str) return '';
  return String(str).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, code) => {
    if (code[0] === '#') {
      const cp = code[1] === 'x' || code[1] === 'X'
        ? parseInt(code.slice(2), 16)
        : parseInt(code.slice(1), 10);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        try { return String.fromCodePoint(cp); } catch { return ''; }
      }
      return '';
    }
    return Object.prototype.hasOwnProperty.call(NAMED_XML_ENTITIES, code) ? NAMED_XML_ENTITIES[code] : m;
  });
}

function stripXmlComments(xml) {
  return String(xml || '').replace(/<!--[\s\S]*?-->/g, '');
}

// Find the closing '>' of a start/empty tag starting at `start` (which points at '<'), respecting quotes.
function findTagClose(xml, start) {
  let quote = null;
  for (let i = start + 1; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseAttributes(attrText) {
  const attrs = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrText))) {
    attrs[m[1]] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
  }
  return attrs;
}

// Extract top-level occurrences of elements matching any name in `tagNames` (handles nesting & self-closing).
function extractElements(xml, tagNames) {
  const names = new Set(Array.isArray(tagNames) ? tagNames : [tagNames]);
  const out = [];
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break;
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      i = end < 0 ? n : end + 3;
      continue;
    }
    const gt = findTagClose(xml, lt);
    if (gt < 0) break;
    const raw = xml.slice(lt + 1, gt);
    if (raw.startsWith('/') || raw.startsWith('!') || raw.startsWith('?')) {
      i = gt + 1;
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const head = selfClosing ? raw.slice(0, -1) : raw;
    const sp = head.search(/[\s/]/);
    const tag = sp < 0 ? head : head.slice(0, sp);
    if (!names.has(tag)) {
      i = gt + 1;
      continue;
    }
    const attrText = sp < 0 ? '' : head.slice(sp);
    if (selfClosing) {
      out.push({ tag, attrs: parseAttributes(attrText), inner: '', start: lt, end: gt + 1 });
      i = gt + 1;
      continue;
    }
    // Scan forward counting nested <tag ...> and </tag>
    let depth = 1;
    let cur = gt + 1;
    let closeStart = -1;
    let closeEnd = -1;
    while (cur < n && depth > 0) {
      const nextLt = xml.indexOf('<', cur);
      if (nextLt < 0) break;
      if (xml.startsWith('<![CDATA[', nextLt)) {
        const end = xml.indexOf(']]>', nextLt + 9);
        cur = end < 0 ? n : end + 3;
        continue;
      }
      const nextGt = findTagClose(xml, nextLt);
      if (nextGt < 0) break;
      const innerRaw = xml.slice(nextLt + 1, nextGt);
      if (innerRaw.startsWith('/')) {
        const closeName = innerRaw.slice(1).trim();
        if (closeName === tag) {
          depth--;
          if (depth === 0) { closeStart = nextLt; closeEnd = nextGt + 1; break; }
        }
      } else if (!innerRaw.startsWith('!') && !innerRaw.startsWith('?')) {
        const innerSelf = innerRaw.endsWith('/');
        if (!innerSelf) {
          const isp = innerRaw.search(/[\s/]/);
          const innerTag = isp < 0 ? innerRaw : innerRaw.slice(0, isp);
          if (innerTag === tag) depth++;
        }
      }
      cur = nextGt + 1;
    }
    if (closeStart >= 0) {
      out.push({ tag, attrs: parseAttributes(attrText), inner: xml.slice(gt + 1, closeStart), start: lt, end: closeEnd });
      i = closeEnd;
    } else {
      i = gt + 1;
    }
  }
  return out;
}

// ---------- .docx parser ----------

function docxHeadingLevel(pInner) {
  const pPr = extractElements(pInner, 'w:pPr')[0];
  if (!pPr) return { level: 0, isList: false };
  const styleEl = extractElements(pPr.inner, 'w:pStyle')[0];
  const val = styleEl ? String(styleEl.attrs['w:val'] || styleEl.attrs.val || '') : '';
  let level = 0;
  if (/^title$/i.test(val)) {
    level = 1;
  } else {
    const m = /^heading\s*([1-6])$/i.exec(val) || /^h([1-6])$/i.exec(val);
    if (m) level = parseInt(m[1], 10);
  }
  if (!level) {
    const ol = extractElements(pPr.inner, 'w:outlineLvl')[0];
    if (ol) {
      const v = parseInt(ol.attrs['w:val'] || ol.attrs.val || '', 10);
      if (Number.isInteger(v) && v >= 0 && v <= 5) level = v + 1;
    }
  }
  const isList = extractElements(pPr.inner, 'w:numPr').length > 0;
  return { level, isList };
}

function extractDocxParagraphText(pInner) {
  // Strip deleted tracked changes and field instruction text
  let cleaned = pInner
    .replace(/<w:del\b[\s\S]*?<\/w:del>/g, '')
    .replace(/<w:instrText\b[\s\S]*?<\/w:instrText>/g, '');

  const parts = [];
  let i = 0;
  while (i < cleaned.length) {
    const lt = cleaned.indexOf('<', i);
    if (lt < 0) break;
    const gt = findTagClose(cleaned, lt);
    if (gt < 0) break;
    const raw = cleaned.slice(lt + 1, gt);
    const selfClosing = raw.endsWith('/');
    const head = selfClosing ? raw.slice(0, -1) : raw;
    const sp = head.search(/[\s/]/);
    const tag = sp < 0 ? head : head.slice(0, sp);

    if (tag === 'w:t' && !selfClosing) {
      const close = cleaned.indexOf('</w:t>', gt + 1);
      if (close >= 0) {
        parts.push(decodeXmlEntities(cleaned.slice(gt + 1, close)));
        i = close + 6;
        continue;
      }
    } else if (tag === 'w:tab') {
      parts.push('\t');
    } else if (tag === 'w:br' || tag === 'w:cr') {
      parts.push('\n');
    }
    i = gt + 1;
  }
  return parts.join('');
}

function renderDocxTable(tblInner) {
  const trs = extractElements(tblInner, 'w:tr');
  const rows = [];
  for (const tr of trs) {
    const tcs = extractElements(tr.inner, 'w:tc');
    const row = [];
    for (const tc of tcs) {
      const ps = extractElements(tc.inner, 'w:p');
      const cellLines = ps.map((p) => extractDocxParagraphText(p.inner).trim()).filter(Boolean);
      row.push(cellLines.join(' '));
    }
    if (row.length) rows.push(row);
  }
  return renderMarkdownTable(rows);
}

function extractDocxBlocks(xml) {
  const clean = stripXmlComments(xml);
  const body = extractElements(clean, 'w:body')[0];
  const scope = body ? body.inner : clean;
  const blocks = extractElements(scope, ['w:p', 'w:tbl']);
  const out = [];
  for (const block of blocks) {
    if (block.tag === 'w:tbl') {
      const md = renderDocxTable(block.inner);
      if (md) out.push(md);
    } else {
      const text = extractDocxParagraphText(block.inner).replace(/[ \t]+\n/g, '\n').trim();
      if (!text) continue;
      const { level, isList } = docxHeadingLevel(block.inner);
      if (level > 0) {
        out.push(`${'#'.repeat(level)} ${text}`);
      } else if (isList) {
        out.push(`- ${text}`);
      } else {
        out.push(text);
      }
    }
  }
  return out;
}

function parseDocx(buf) {
  const entries = readZipEntries(buf, {
    filter: (name) => /^word\/(document|header\d*|footer\d*)\.xml$/i.test(name),
  });
  const docBuf = getZipEntry(entries, 'word/document.xml');
  if (!docBuf) {
    throw bad('That .docx file is missing word/document.xml.');
  }

  const sortNumbered = (re) => [...entries.keys()]
    .filter((k) => re.test(k))
    .sort((a, b) => {
      const na = parseInt((re.exec(a) || [])[1] || '0', 10);
      const nb = parseInt((re.exec(b) || [])[1] || '0', 10);
      return na - nb;
    });

  const headers = [];
  const seenHeader = new Set();
  for (const hk of sortNumbered(/^word\/header(\d*)\.xml$/i)) {
    const text = extractDocxBlocks(entries.get(hk).toString('utf8')).join('\n').trim();
    if (text && !seenHeader.has(text)) { seenHeader.add(text); headers.push(text); }
  }

  const bodyBlocks = extractDocxBlocks(docBuf.toString('utf8'));

  const footers = [];
  const seenFooter = new Set();
  for (const fk of sortNumbered(/^word\/footer(\d*)\.xml$/i)) {
    const text = extractDocxBlocks(entries.get(fk).toString('utf8')).join('\n').trim();
    if (text && !seenFooter.has(text)) { seenFooter.add(text); footers.push(text); }
  }

  const sections = [];
  if (headers.length) sections.push(headers.map((h) => `[Header] ${h}`).join('\n'));
  if (bodyBlocks.length) sections.push(bodyBlocks.join('\n\n'));
  if (footers.length) sections.push(footers.map((f) => `[Footer] ${f}`).join('\n'));
  return { text: sections.join('\n\n') };
}

// ---------- .xlsx parser ----------

function colLettersToIndex(letters) {
  let idx = 0;
  const s = String(letters || '').toUpperCase();
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 65 || code > 90) break;
    idx = idx * 26 + (code - 64);
  }
  return idx > 0 ? idx - 1 : -1;
}

function parseSharedStrings(xml) {
  const clean = stripXmlComments(xml);
  const sis = extractElements(clean, 'si');
  const strings = [];
  for (const si of sis) {
    // Drop phonetic guides <rPh>...</rPh>
    const noPhonetic = si.inner.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
    const ts = extractElements(noPhonetic, 't');
    strings.push(ts.map((t) => decodeXmlEntities(t.inner)).join(''));
  }
  return strings;
}

function resolveXlsxTarget(target) {
  let clean = String(target || '').replace(/\\/g, '/');
  if (clean.startsWith('/')) return clean.replace(/^\/+/, '');
  const parts = ['xl', ...clean.split('/')];
  const resolved = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') resolved.pop();
    else resolved.push(p);
  }
  return resolved.join('/');
}

function parseWorksheetRows(xml, sharedStrings) {
  const clean = stripXmlComments(xml);
  const sheetData = extractElements(clean, 'sheetData')[0];
  if (!sheetData) return [];
  const rowEls = extractElements(sheetData.inner, 'row');
  const rows = [];

  for (const rowEl of rowEls) {
    const cellEls = extractElements(rowEl.inner, 'c');
    const row = [];
    let nextCol = 0;
    for (const c of cellEls) {
      let colIdx = nextCol;
      if (c.attrs.r) {
        const m = /^([A-Za-z]+)/.exec(c.attrs.r);
        if (m) colIdx = colLettersToIndex(m[1]);
      }
      if (colIdx < 0) colIdx = nextCol;
      nextCol = colIdx + 1;

      const type = c.attrs.t || '';
      let val = '';
      if (type === 's') {
        const vEl = extractElements(c.inner, 'v')[0];
        const idx = vEl ? parseInt(vEl.inner.trim(), 10) : NaN;
        val = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
      } else if (type === 'inlineStr') {
        const isEl = extractElements(c.inner, 'is')[0];
        if (isEl) {
          const ts = extractElements(isEl.inner, 't');
          val = ts.map((t) => decodeXmlEntities(t.inner)).join('');
        }
      } else if (type === 'b') {
        const vEl = extractElements(c.inner, 'v')[0];
        val = vEl && vEl.inner.trim() === '1' ? 'TRUE' : 'FALSE';
      } else {
        const vEl = extractElements(c.inner, 'v')[0];
        val = vEl ? decodeXmlEntities(vEl.inner.trim()) : '';
      }
      while (row.length < colIdx) row.push('');
      row[colIdx] = val;
    }
    while (row.length && row[row.length - 1] === '') row.pop();
    if (row.some((cell) => cell !== '')) rows.push(row);
  }
  return rows;
}

function parseXlsx(buf, { sheet = null } = {}) {
  const entries = readZipEntries(buf, {
    filter: (name) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/i.test(name),
  });

  const sharedBuf = getZipEntry(entries, 'xl/sharedStrings.xml');
  const sharedStrings = sharedBuf ? parseSharedStrings(sharedBuf.toString('utf8')) : [];

  const relMap = new Map();
  const relsBuf = getZipEntry(entries, 'xl/_rels/workbook.xml.rels');
  if (relsBuf) {
    const rels = extractElements(stripXmlComments(relsBuf.toString('utf8')), 'Relationship');
    for (const r of rels) {
      if (r.attrs.Id && r.attrs.Target) {
        relMap.set(r.attrs.Id, resolveXlsxTarget(r.attrs.Target));
      }
    }
  }

  const sheetDefs = [];
  const wbBuf = getZipEntry(entries, 'xl/workbook.xml');
  if (wbBuf) {
    const wbXml = stripXmlComments(wbBuf.toString('utf8'));
    const sheetEls = extractElements(wbXml, 'sheet');
    for (let i = 0; i < sheetEls.length; i++) {
      const s = sheetEls[i];
      const name = s.attrs.name || `Sheet${i + 1}`;
      const rId = s.attrs['r:id'] || s.attrs.id || '';
      const target = relMap.get(rId) || `xl/worksheets/sheet${i + 1}.xml`;
      sheetDefs.push({ name, target });
    }
  }
  if (!sheetDefs.length) {
    const wsKeys = [...entries.keys()]
      .filter((k) => /^xl\/worksheets\/sheet(\d+)\.xml$/i.test(k))
      .sort((a, b) => {
        const na = parseInt((/sheet(\d+)\.xml$/i.exec(a) || [])[1] || '0', 10);
        const nb = parseInt((/sheet(\d+)\.xml$/i.exec(b) || [])[1] || '0', 10);
        return na - nb;
      });
    wsKeys.forEach((k, idx) => sheetDefs.push({ name: `Sheet${idx + 1}`, target: k }));
  }

  if (!sheetDefs.length) {
    throw bad('That .xlsx file contains no readable worksheets.');
  }

  const sheets = sheetDefs.map((d) => d.name);
  let selected = sheetDefs;
  if (sheet !== undefined && sheet !== null && String(sheet).trim() !== '') {
    const wanted = String(sheet).trim();
    const match = sheetDefs.find((d) => d.name === wanted)
      || sheetDefs.find((d) => d.name.toLowerCase() === wanted.toLowerCase());
    if (!match) {
      throw bad(`Sheet "${wanted}" was not found. Available sheets: ${sheets.join(', ')}.`);
    }
    selected = [match];
  }

  const sections = [];
  for (const def of selected) {
    const wsBuf = getZipEntry(entries, def.target);
    if (!wsBuf) continue;
    const rows = parseWorksheetRows(wsBuf.toString('utf8'), sharedStrings);
    const body = rows.length ? renderMarkdownTable(rows) : '(empty sheet)';
    sections.push(`## ${def.name}\n\n${body}`);
  }

  return { text: sections.join('\n\n'), sheets };
}

// ---------- .pptx parser ----------

function extractPptxParagraphText(pInner) {
  const parts = [];
  let i = 0;
  while (i < pInner.length) {
    const lt = pInner.indexOf('<', i);
    if (lt < 0) break;
    const gt = findTagClose(pInner, lt);
    if (gt < 0) break;
    const raw = pInner.slice(lt + 1, gt);
    const selfClosing = raw.endsWith('/');
    const head = selfClosing ? raw.slice(0, -1) : raw;
    const sp = head.search(/[\s/]/);
    const tag = sp < 0 ? head : head.slice(0, sp);

    if (tag === 'a:t' && !selfClosing) {
      const close = pInner.indexOf('</a:t>', gt + 1);
      if (close >= 0) {
        parts.push(decodeXmlEntities(pInner.slice(gt + 1, close)));
        i = close + 6;
        continue;
      }
    } else if (tag === 'a:br') {
      parts.push('\n');
    } else if (tag === 'a:tab') {
      parts.push('\t');
    }
    i = gt + 1;
  }
  return parts.join('');
}

function renderPptxTable(tblInner) {
  const trs = extractElements(tblInner, 'a:tr');
  const rows = [];
  for (const tr of trs) {
    const tcs = extractElements(tr.inner, 'a:tc');
    const row = [];
    for (const tc of tcs) {
      const ps = extractElements(tc.inner, 'a:p');
      const lines = ps.map((p) => extractPptxParagraphText(p.inner).trim()).filter(Boolean);
      row.push(lines.join(' '));
    }
    if (row.length) rows.push(row);
  }
  return renderMarkdownTable(rows);
}

function parsePptxSlideXml(xml) {
  const clean = stripXmlComments(xml);
  // Extract tables and text bodies in document order without double-counting table paragraphs
  const blocks = extractElements(clean, ['a:tbl', 'p:txBody']);
  const out = [];
  for (const block of blocks) {
    if (block.tag === 'a:tbl') {
      const md = renderPptxTable(block.inner);
      if (md) out.push(md);
    } else {
      const ps = extractElements(block.inner, 'a:p');
      const lines = ps.map((p) => extractPptxParagraphText(p.inner).trim()).filter(Boolean);
      if (lines.length) out.push(lines.join('\n'));
    }
  }
  // Fallback if slide uses non-standard text containers
  if (!out.length) {
    const ps = extractElements(clean, 'a:p');
    const lines = ps.map((p) => extractPptxParagraphText(p.inner).trim()).filter(Boolean);
    if (lines.length) out.push(lines.join('\n'));
  }
  return out.join('\n\n');
}

function parsePptx(buf) {
  const entries = readZipEntries(buf, {
    filter: (name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name),
  });
  const slideKeys = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide(\d+)\.xml$/i.test(k))
    .sort((a, b) => {
      const na = parseInt((/slide(\d+)\.xml$/i.exec(a) || [])[1] || '0', 10);
      const nb = parseInt((/slide(\d+)\.xml$/i.exec(b) || [])[1] || '0', 10);
      return na - nb;
    });

  const sections = [];
  for (let i = 0; i < slideKeys.length; i++) {
    const body = parsePptxSlideXml(entries.get(slideKeys[i]).toString('utf8'));
    sections.push(body ? `## Slide ${i + 1}\n${body}` : `## Slide ${i + 1}`);
  }
  return { text: sections.join('\n\n'), slide_count: slideKeys.length };
}

// ---------- .csv / .tsv parser ----------

function parseCsv(text, delimiter = ',') {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (src[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  while (rows.length && rows[rows.length - 1].every((c) => c === '')) rows.pop();
  return rows;
}

function formatDelimitedTable(rows) {
  return renderMarkdownTable(rows);
}

// ---------- .rtf parser ----------

const WIN1252_EXTRA = Object.freeze({
  0x80: '\u20AC', 0x82: '\u201A', 0x83: '\u0192', 0x84: '\u201E', 0x85: '\u2026',
  0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02C6', 0x89: '\u2030', 0x8A: '\u0160',
  0x8B: '\u2039', 0x8C: '\u0152', 0x8E: '\u017D', 0x91: '\u2018', 0x92: '\u2019',
  0x93: '\u201C', 0x94: '\u201D', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02DC', 0x99: '\u2122', 0x9A: '\u0161', 0x9B: '\u203A', 0x9C: '\u0153',
  0x9E: '\u017E', 0x9F: '\u0178',
});

function decodeWin1252Byte(b) {
  if (b >= 0x80 && b <= 0x9f && WIN1252_EXTRA[b]) return WIN1252_EXTRA[b];
  return String.fromCharCode(b);
}

const RTF_SKIP_DESTINATIONS = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'datafield',
  'fldinst', 'listtable', 'listoverridetable', 'revtbl', 'rsidtbl', 'generator',
  'themedata', 'colorschememapping', 'datastore', 'latentstyles', 'pgdsc',
  'xmlnstbl', 'mmathPr', 'header', 'headerl', 'headerr', 'headerf',
  'footer', 'footerl', 'footerr', 'footerf', 'bkmkstart', 'bkmkend',
  'xe', 'tc', 'rxe', 'tcn', 'panose', 'falt', 'nonshppict',
]);

const RTF_SPECIAL_WORDS = Object.freeze({
  par: '\n',
  line: '\n',
  row: '\n',
  tab: '\t',
  cell: '\t',
  emdash: '\u2014',
  endash: '\u2013',
  emspace: ' ',
  enspace: ' ',
  qmspace: ' ',
  bullet: '\u2022',
  lquote: '\u2018',
  rquote: '\u2019',
  ldblquote: '\u201C',
  rdblquote: '\u201D',
});

function parseRtf(text) {
  const src = String(text || '');
  const stack = [{ uc: 1, skip: false }];
  let out = '';
  let skipChars = 0;
  let i = 0;
  const n = src.length;

  const top = () => stack[stack.length - 1];

  while (i < n) {
    const ch = src[i];
    if (ch === '{') {
      const cur = top();
      stack.push({ uc: cur.uc, skip: cur.skip });
      i++;
      continue;
    }
    if (ch === '}') {
      if (stack.length > 1) stack.pop();
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '\\') {
      i++;
      if (i >= n) break;
      const next = src[i];
      if (next === '*' ) {
        top().skip = true;
        i++;
        continue;
      }
      if (next === '\\' || next === '{' || next === '}') {
        if (!top().skip) {
          if (skipChars > 0) skipChars--;
          else out += next;
        }
        i++;
        continue;
      }
      if (next === '~') {
        if (!top().skip) { if (skipChars > 0) skipChars--; else out += ' '; }
        i++;
        continue;
      }
      if (next === '_') {
        if (!top().skip) { if (skipChars > 0) skipChars--; else out += '-'; }
        i++;
        continue;
      }
      if (next === '-') {
        i++;
        continue;
      }
      if (next === '\r' || next === '\n') {
        if (!top().skip) out += '\n';
        if (next === '\r' && src[i + 1] === '\n') i++;
        i++;
        continue;
      }
      if (next === "'") {
        const hex = src.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (!top().skip) {
            if (skipChars > 0) skipChars--;
            else out += decodeWin1252Byte(parseInt(hex, 16));
          }
          i += 3;
        } else {
          i++;
        }
        continue;
      }
      if (/[a-zA-Z]/.test(next)) {
        let word = '';
        while (i < n && /[a-zA-Z]/.test(src[i])) word += src[i++];
        let paramStr = '';
        if (i < n && (src[i] === '-' || /[0-9]/.test(src[i]))) {
          if (src[i] === '-') paramStr += src[i++];
          while (i < n && /[0-9]/.test(src[i])) paramStr += src[i++];
        }
        if (i < n && src[i] === ' ') i++;
        const param = paramStr !== '' ? parseInt(paramStr, 10) : null;

        if (word === 'uc' && param !== null && param >= 0) {
          top().uc = param;
        } else if (word === 'u' && param !== null) {
          if (!top().skip) {
            const cp = param < 0 ? param + 65536 : param;
            if (cp >= 0 && cp <= 0x10ffff) out += String.fromCharCode(cp);
          }
          skipChars = top().uc;
        } else if (RTF_SKIP_DESTINATIONS.has(word)) {
          top().skip = true;
        } else if (!top().skip && Object.prototype.hasOwnProperty.call(RTF_SPECIAL_WORDS, word)) {
          out += RTF_SPECIAL_WORDS[word];
        }
        continue;
      }
      i++;
      continue;
    }

    if (!top().skip) {
      if (skipChars > 0) skipChars--;
      else out += ch;
    }
    i++;
  }

  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------- pure-Node PDF parser & page counter ----------

function inflatePdfStream(rawBuf) {
  // Trim single leading CRLF/LF and trailing whitespace if needed
  let start = 0;
  if (rawBuf[0] === 0x0d && rawBuf[1] === 0x0a) start = 2;
  else if (rawBuf[0] === 0x0a || rawBuf[0] === 0x0d) start = 1;
  let end = rawBuf.length;
  while (end > start && (rawBuf[end - 1] === 0x0a || rawBuf[end - 1] === 0x0d)) end--;
  const slice = rawBuf.subarray(start, end);
  try {
    return zlib.inflateSync(slice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
  } catch {
    try {
      return zlib.inflateRawSync(slice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } catch {
      return null;
    }
  }
}

function decodeAsciiHexStream(rawBuf) {
  const hex = rawBuf.toString('latin1').replace(/[^0-9a-fA-F]/g, '');
  const padded = hex.length % 2 === 1 ? hex + '0' : hex;
  return Buffer.from(padded, 'hex');
}

function decodePdfStream(dictText, rawStream) {
  const filters = [];
  const arrMatch = /\/Filter\s*\[([^\]]*)\]/.exec(dictText);
  if (arrMatch) {
    const re = /\/([A-Za-z0-9]+)/g;
    let m;
    while ((m = re.exec(arrMatch[1]))) filters.push(m[1]);
  } else {
    const single = /\/Filter\s*\/([A-Za-z0-9]+)/.exec(dictText);
    if (single) filters.push(single[1]);
  }

  let data = rawStream;
  if (!filters.length) {
    let start = 0;
    if (data[0] === 0x0d && data[1] === 0x0a) start = 2;
    else if (data[0] === 0x0a || data[0] === 0x0d) start = 1;
    let end = data.length;
    while (end > start && (data[end - 1] === 0x0a || data[end - 1] === 0x0d)) end--;
    return data.subarray(start, end);
  }

  for (const f of filters) {
    if (f === 'FlateDecode' || f === 'Fl') {
      data = inflatePdfStream(data);
      if (!data) return null;
    } else if (f === 'ASCIIHexDecode' || f === 'AHx') {
      data = decodeAsciiHexStream(data);
    } else {
      return null;
    }
  }
  return data;
}

function parsePdfObjects(buf) {
  const latin = buf.toString('latin1');
  const objects = new Map(); // objNum -> { dict, streamRaw, body }
  const objRe = /(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = objRe.exec(latin))) {
    const objNum = parseInt(m[1], 10);
    const bodyStart = m.index + m[0].length;
    const endObjIdx = latin.indexOf('endobj', bodyStart);
    if (endObjIdx < 0) break;

    const rawBody = latin.slice(bodyStart, endObjIdx);
    const streamKw = /\bstream\r?\n/.exec(rawBody);
    if (streamKw) {
      const dict = rawBody.slice(0, streamKw.index);
      const streamDataStart = bodyStart + streamKw.index + streamKw[0].length;
      // Use /Length if direct integer to avoid premature 'endstream' inside binary data
      let streamDataEnd = -1;
      const lenMatch = /\/Length\s+(\d+)\b(?!\s+\d+\s+R)/.exec(dict);
      if (lenMatch) {
        const declared = parseInt(lenMatch[1], 10);
        if (declared >= 0 && streamDataStart + declared <= endObjIdx) {
          streamDataEnd = streamDataStart + declared;
        }
      }
      if (streamDataEnd < 0) {
        const esIdx = latin.lastIndexOf('endstream', endObjIdx);
        streamDataEnd = esIdx >= streamDataStart ? esIdx : endObjIdx;
      }
      const streamRaw = buf.subarray(streamDataStart, streamDataEnd);
      objects.set(objNum, { dict, streamRaw, body: dict });
    } else {
      objects.set(objNum, { dict: rawBody, streamRaw: null, body: rawBody });
    }
    objRe.lastIndex = endObjIdx + 6;
  }

  // Unpack PDF 1.5+ /ObjStm compressed object streams
  for (const [, obj] of [...objects.entries()]) {
    if (!obj.streamRaw || !/\/Type\s*\/ObjStm\b/.test(obj.dict)) continue;
    const nMatch = /\/N\s+(\d+)/.exec(obj.dict);
    const firstMatch = /\/First\s+(\d+)/.exec(obj.dict);
    if (!nMatch || !firstMatch) continue;
    const count = parseInt(nMatch[1], 10);
    const first = parseInt(firstMatch[1], 10);
    const decoded = decodePdfStream(obj.dict, obj.streamRaw);
    if (!decoded || first > decoded.length) continue;
    const header = decoded.subarray(0, first).toString('latin1').trim().split(/\s+/);
    const pairs = [];
    for (let i = 0; i < count && i * 2 + 1 < header.length; i++) {
      pairs.push({ num: parseInt(header[i * 2], 10), off: parseInt(header[i * 2 + 1], 10) });
    }
    const contentStr = decoded.subarray(first).toString('latin1');
    for (let i = 0; i < pairs.length; i++) {
      const start = pairs[i].off;
      const end = i + 1 < pairs.length ? pairs[i + 1].off : contentStr.length;
      if (start >= 0 && end >= start && !objects.has(pairs[i].num)) {
        const slice = contentStr.slice(start, end);
        objects.set(pairs[i].num, { dict: slice, streamRaw: null, body: slice });
      }
    }
  }
  return objects;
}

function countPdfPages(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return 0;
  const latin = buf.toString('latin1');
  // 1. Check /Type /Pages ... /Count N (take largest /Count which is the root Pages node)
  let maxCount = 0;
  const pagesRe = /\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/g;
  let m;
  while ((m = pagesRe.exec(latin))) {
    const c = parseInt(m[1], 10);
    if (c > maxCount) maxCount = c;
  }
  const pagesRevRe = /\/Count\s+(\d+)[\s\S]{0,400}?\/Type\s*\/Pages\b/g;
  while ((m = pagesRevRe.exec(latin))) {
    const c = parseInt(m[1], 10);
    if (c > maxCount) maxCount = c;
  }
  if (maxCount > 0) return maxCount;

  // 2. Count /Type /Page (not /Pages)
  const leafMatches = latin.match(/\/Type\s*\/Page(?![A-Za-z])/g);
  if (leafMatches && leafMatches.length > 0) return leafMatches.length;

  // 3. Fall back to unpacked object streams
  const objects = parsePdfObjects(buf);
  for (const obj of objects.values()) {
    if (/\/Type\s*\/Pages\b/.test(obj.dict)) {
      const cm = /\/Count\s+(\d+)/.exec(obj.dict);
      if (cm) maxCount = Math.max(maxCount, parseInt(cm[1], 10));
    }
  }
  if (maxCount > 0) return maxCount;
  let leaf = 0;
  for (const obj of objects.values()) {
    if (/\/Type\s*\/Page(?![A-Za-z])/.test(obj.dict)) leaf++;
  }
  return leaf;
}

function decodeHexToUnicode(hex) {
  const clean = hex.replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? clean + '0' : clean;
  if (padded.length === 4) {
    return String.fromCharCode(parseInt(padded, 16));
  }
  let out = '';
  for (let i = 0; i + 4 <= padded.length; i += 4) {
    out += String.fromCharCode(parseInt(padded.slice(i, i + 4), 16));
  }
  return out || String.fromCharCode(parseInt(padded, 16));
}

function parseToUnicodeCMap(cmapText) {
  const map = new Map();
  let codeLen = 2; // hex digits per char code (2 = 1 byte, 4 = 2 bytes)

  const csRange = /begincodespacerange([\s\S]*?)endcodespacerange/.exec(cmapText);
  if (csRange) {
    const m = /<([0-9a-fA-F]+)>/.exec(csRange[1]);
    if (m) codeLen = m[1].length;
  }

  const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfCharRe.exec(cmapText))) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let p;
    while ((p = pairRe.exec(m[1]))) {
      map.set(p[1].toUpperCase(), decodeHexToUnicode(p[2]));
    }
  }

  const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfRangeRe.exec(cmapText))) {
    const lines = m[1].split(/\r?\n/);
    for (const line of lines) {
      const simple = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/.exec(line);
      if (simple) {
        const start = parseInt(simple[1], 16);
        const end = parseInt(simple[2], 16);
        const dstStart = parseInt(simple[3], 16);
        const hexLen = simple[1].length;
        for (let c = start; c <= end && c - start < 4096; c++) {
          const key = c.toString(16).toUpperCase().padStart(hexLen, '0');
          map.set(key, String.fromCodePoint(dstStart + (c - start)));
        }
        continue;
      }
      const arr = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([^\]]+)\]/.exec(line);
      if (arr) {
        const start = parseInt(arr[1], 16);
        const hexLen = arr[1].length;
        const vals = [...arr[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => decodeHexToUnicode(x[1]));
        for (let idx = 0; idx < vals.length; idx++) {
          const key = (start + idx).toString(16).toUpperCase().padStart(hexLen, '0');
          map.set(key, vals[idx]);
        }
      }
    }
  }

  return map.size ? { map, codeLen } : null;
}

function decodePdfLiteralString(raw, cmap) {
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      bytes.push(raw.charCodeAt(i) & 0xff);
      continue;
    }
    i++;
    if (i >= raw.length) break;
    const esc = raw[i];
    if (esc === 'n') bytes.push(10);
    else if (esc === 'r') bytes.push(13);
    else if (esc === 't') bytes.push(9);
    else if (esc === 'b') bytes.push(8);
    else if (esc === 'f') bytes.push(12);
    else if (esc === '(' || esc === ')' || esc === '\\') bytes.push(esc.charCodeAt(0));
    else if (esc === '\r') { if (raw[i + 1] === '\n') i++; }
    else if (esc === '\n') { /* line continuation */ }
    else if (esc >= '0' && esc <= '7') {
      let oct = esc;
      if (raw[i + 1] >= '0' && raw[i + 1] <= '7') oct += raw[++i];
      if (raw[i + 1] >= '0' && raw[i + 1] <= '7') oct += raw[++i];
      bytes.push(parseInt(oct, 8) & 0xff);
    } else {
      bytes.push(esc.charCodeAt(0) & 0xff);
    }
  }
  if (cmap) {
    const hex = Buffer.from(bytes).toString('hex').toUpperCase();
    return applyCMapHex(hex, cmap);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  return bytes.map(decodeWin1252Byte).join('');
}

function applyCMapHex(hexUpper, cmap) {
  const step = cmap.codeLen || 2;
  let out = '';
  for (let i = 0; i < hexUpper.length; i += step) {
    const chunk = hexUpper.slice(i, i + step);
    if (cmap.map.has(chunk)) {
      out += cmap.map.get(chunk);
    } else if (chunk.length === 4 && cmap.map.has(chunk.slice(0, 2))) {
      out += cmap.map.get(chunk.slice(0, 2));
      i -= 2;
    } else {
      const code = parseInt(chunk, 16);
      if (code >= 32 && code <= 126) out += String.fromCharCode(code);
      else if (code >= 0x80 && code <= 0xff) out += decodeWin1252Byte(code);
    }
  }
  return out;
}

function decodePdfHexString(hexRaw, cmap) {
  const clean = hexRaw.replace(/\s+/g, '').toUpperCase();
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? clean + '0' : clean;
  if (cmap) return applyCMapHex(padded, cmap);
  if (padded.startsWith('FEFF') && padded.length >= 6) {
    let out = '';
    for (let i = 4; i + 4 <= padded.length; i += 4) {
      out += String.fromCharCode(parseInt(padded.slice(i, i + 4), 16));
    }
    return out;
  }
  let out = '';
  for (let i = 0; i + 2 <= padded.length; i += 2) {
    out += decodeWin1252Byte(parseInt(padded.slice(i, i + 2), 16));
  }
  return out;
}

function tokenizePdfContent(str) {
  const tokens = [];
  let i = 0;
  const n = str.length;
  while (i < n) {
    const ch = str[i];
    if (ch <= ' ') { i++; continue; }
    if (ch === '%') {
      while (i < n && str[i] !== '\n' && str[i] !== '\r') i++;
      continue;
    }
    if (ch === '(') {
      let depth = 1;
      let raw = '';
      i++;
      while (i < n && depth > 0) {
        const c = str[i++];
        if (c === '\\') {
          raw += c;
          if (i < n) raw += str[i++];
        } else if (c === '(') {
          depth++;
          raw += c;
        } else if (c === ')') {
          depth--;
          if (depth > 0) raw += c;
        } else {
          raw += c;
        }
      }
      tokens.push({ type: 'str', value: raw });
      continue;
    }
    if (ch === '<') {
      if (str[i + 1] === '<') {
        tokens.push({ type: 'op', value: '<<' });
        i += 2;
      } else {
        const end = str.indexOf('>', i + 1);
        if (end < 0) break;
        tokens.push({ type: 'hex', value: str.slice(i + 1, end) });
        i = end + 1;
      }
      continue;
    }
    if (ch === '>') {
      if (str[i + 1] === '>') { tokens.push({ type: 'op', value: '>>' }); i += 2; }
      else i++;
      continue;
    }
    if (ch === '[') { tokens.push({ type: '[' }); i++; continue; }
    if (ch === ']') { tokens.push({ type: ']' }); i++; continue; }
    if (ch === '/') {
      let name = '';
      i++;
      while (i < n && !/[\s()<>[\]{}/%]/.test(str[i])) name += str[i++];
      tokens.push({ type: 'name', value: name });
      continue;
    }
    let word = '';
    while (i < n && !/[\s()<>[\]{}/%]/.test(str[i])) word += str[i++];
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) {
      tokens.push({ type: 'num', value: parseFloat(word) });
    } else {
      tokens.push({ type: 'op', value: word });
    }
  }
  return tokens;
}

function extractTextFromContentStream(streamText, fontCmaps) {
  const tokens = tokenizePdfContent(streamText);
  const stack = [];
  let inText = false;
  let currentCmap = null;
  let lastY = null;
  let out = '';

  const appendText = (txt) => {
    if (!txt) return;
    out += txt;
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === '[') {
      const arr = [];
      i++;
      while (i < tokens.length && tokens[i].type !== ']') {
        arr.push(tokens[i]);
        i++;
      }
      stack.push({ type: 'arr', value: arr });
      continue;
    }
    if (tok.type !== 'op') {
      stack.push(tok);
      continue;
    }

    const op = tok.value;
    if (op === 'BT') {
      inText = true;
      lastY = null;
      if (out && !out.endsWith('\n')) out += '\n';
    } else if (op === 'ET') {
      inText = false;
      if (out && !out.endsWith('\n')) out += '\n';
    } else if (op === 'Tf') {
      const fontNameTok = stack.length >= 2 ? stack[stack.length - 2] : null;
      if (fontNameTok && fontNameTok.type === 'name' && fontCmaps) {
        currentCmap = fontCmaps.get(fontNameTok.value) || null;
      }
    } else if (op === 'Td' || op === 'TD') {
      const ty = stack.length >= 1 && stack[stack.length - 1].type === 'num' ? stack[stack.length - 1].value : 0;
      const tx = stack.length >= 2 && stack[stack.length - 2].type === 'num' ? stack[stack.length - 2].value : 0;
      if (Math.abs(ty) > 0.5) {
        if (out && !out.endsWith('\n')) out += '\n';
      } else if (tx > 2 && out && !out.endsWith(' ') && !out.endsWith('\n')) {
        out += ' ';
      }
    } else if (op === 'T*') {
      if (out && !out.endsWith('\n')) out += '\n';
    } else if (op === 'Tm') {
      const ty = stack.length >= 1 && stack[stack.length - 1].type === 'num' ? stack[stack.length - 1].value : null;
      if (ty !== null && lastY !== null && Math.abs(ty - lastY) > 1.5) {
        if (out && !out.endsWith('\n')) out += '\n';
      }
      if (ty !== null) lastY = ty;
    } else if (op === 'Tj' && inText) {
      const arg = stack[stack.length - 1];
      if (arg && arg.type === 'str') appendText(decodePdfLiteralString(arg.value, currentCmap));
      else if (arg && arg.type === 'hex') appendText(decodePdfHexString(arg.value, currentCmap));
    } else if (op === 'TJ' && inText) {
      const arg = stack[stack.length - 1];
      if (arg && arg.type === 'arr') {
        let seg = '';
        for (const item of arg.value) {
          if (item.type === 'str') seg += decodePdfLiteralString(item.value, currentCmap);
          else if (item.type === 'hex') seg += decodePdfHexString(item.value, currentCmap);
          else if (item.type === 'num' && item.value < -120 && seg && !seg.endsWith(' ')) seg += ' ';
        }
        appendText(seg);
      }
    } else if (op === "'" && inText) {
      if (out && !out.endsWith('\n')) out += '\n';
      const arg = stack[stack.length - 1];
      if (arg && arg.type === 'str') appendText(decodePdfLiteralString(arg.value, currentCmap));
      else if (arg && arg.type === 'hex') appendText(decodePdfHexString(arg.value, currentCmap));
    } else if (op === '"' && inText) {
      if (out && !out.endsWith('\n')) out += '\n';
      const arg = stack[stack.length - 1];
      if (arg && arg.type === 'str') appendText(decodePdfLiteralString(arg.value, currentCmap));
      else if (arg && arg.type === 'hex') appendText(decodePdfHexString(arg.value, currentCmap));
    }
    stack.length = 0;
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function buildFontCmaps(objects, pageDict, parentDicts) {
  const cmaps = new Map();
  const dicts = [pageDict, ...parentDicts].filter(Boolean);
  for (const d of dicts) {
    let resText = d;
    const resRef = /\/Resources\s+(\d+)\s+\d+\s+R/.exec(d);
    if (resRef) {
      const obj = objects.get(parseInt(resRef[1], 10));
      if (obj) resText = obj.dict;
    }
    let fontText = resText;
    const fontRef = /\/Font\s+(\d+)\s+\d+\s+R/.exec(resText);
    if (fontRef) {
      const obj = objects.get(parseInt(fontRef[1], 10));
      if (obj) fontText = obj.dict;
    } else {
      const inlineFont = /\/Font\s*<<([\s\S]*?)>>/.exec(resText);
      if (inlineFont) fontText = inlineFont[1];
    }
    const fRe = /\/([A-Za-z0-9_+.-]+)\s+(\d+)\s+\d+\s+R/g;
    let fm;
    while ((fm = fRe.exec(fontText))) {
      const fontName = fm[1];
      if (cmaps.has(fontName)) continue;
      const fontObj = objects.get(parseInt(fm[2], 10));
      if (!fontObj) continue;
      const tuRef = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(fontObj.dict);
      if (!tuRef) continue;
      const tuObj = objects.get(parseInt(tuRef[1], 10));
      if (!tuObj || !tuObj.streamRaw) continue;
      const decoded = decodePdfStream(tuObj.dict, tuObj.streamRaw);
      if (!decoded) continue;
      const parsed = parseToUnicodeCMap(decoded.toString('latin1'));
      if (parsed) cmaps.set(fontName, parsed);
    }
  }
  return cmaps;
}

function collectOrderedPdfPages(objects) {
  let rootPagesNum = null;
  for (const obj of objects.values()) {
    if (/\/Type\s*\/Catalog\b/.test(obj.dict)) {
      const pm = /\/Pages\s+(\d+)\s+\d+\s+R/.exec(obj.dict);
      if (pm) { rootPagesNum = parseInt(pm[1], 10); break; }
    }
  }

  const pages = [];
  const visited = new Set();

  function walk(nodeNum, ancestors) {
    if (visited.has(nodeNum)) return;
    visited.add(nodeNum);
    const obj = objects.get(nodeNum);
    if (!obj) return;
    if (/\/Type\s*\/Pages\b/.test(obj.dict)) {
      const kidsMatch = /\/Kids\s*\[([^\]]*)\]/.exec(obj.dict);
      if (kidsMatch) {
        const refRe = /(\d+)\s+\d+\s+R/g;
        let rm;
        while ((rm = refRe.exec(kidsMatch[1]))) {
          walk(parseInt(rm[1], 10), [obj.dict, ...ancestors]);
        }
      }
    } else if (/\/Type\s*\/Page(?![A-Za-z])/.test(obj.dict)) {
      pages.push({ objNum: nodeNum, dict: obj.dict, ancestors });
    }
  }

  if (rootPagesNum !== null) walk(rootPagesNum, []);

  if (!pages.length) {
    for (const [num, obj] of objects) {
      if (/\/Type\s*\/Page(?![A-Za-z])/.test(obj.dict)) {
        pages.push({ objNum: num, dict: obj.dict, ancestors: [] });
      }
    }
  }
  return pages;
}

function parsePdfPure(buf, { pageStart = null, pageEnd = null } = {}) {
  const objects = parsePdfObjects(buf);
  const pages = collectOrderedPdfPages(objects);
  const pageCount = Math.max(pages.length, countPdfPages(buf));

  if (pages.length) {
    const startIdx = Math.max(1, pageStart || 1);
    const endIdx = Math.min(pages.length, pageEnd || pages.length);
    const pageTexts = [];

    for (let p = startIdx; p <= endIdx; p++) {
      const pageInfo = pages[p - 1];
      const fontCmaps = buildFontCmaps(objects, pageInfo.dict, pageInfo.ancestors);
      const contentRefs = [];
      const arrMatch = /\/Contents\s*\[([^\]]*)\]/.exec(pageInfo.dict);
      if (arrMatch) {
        const refRe = /(\d+)\s+\d+\s+R/g;
        let rm;
        while ((rm = refRe.exec(arrMatch[1]))) contentRefs.push(parseInt(rm[1], 10));
      } else {
        const single = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageInfo.dict);
        if (single) contentRefs.push(parseInt(single[1], 10));
      }

      const chunks = [];
      for (const ref of contentRefs) {
        const streamObj = objects.get(ref);
        if (!streamObj || !streamObj.streamRaw) continue;
        const decoded = decodePdfStream(streamObj.dict, streamObj.streamRaw);
        if (!decoded) continue;
        const txt = extractTextFromContentStream(decoded.toString('latin1'), fontCmaps);
        if (txt) chunks.push(txt);
      }
      const joined = chunks.join('\n').trim();
      if (joined) pageTexts.push({ page: p, text: joined });
    }

    const multi = endIdx > startIdx && pageTexts.length > 1;
    const text = multi
      ? pageTexts.map((pt) => `--- Page ${pt.page} ---\n${pt.text}`).join('\n\n')
      : pageTexts.map((pt) => pt.text).join('\n\n');
    return { text: text.trim(), page_count: pageCount };
  }

  // Last-resort fallback: scan all streams for text blocks
  const fallback = [];
  for (const obj of objects.values()) {
    if (!obj.streamRaw) continue;
    const decoded = decodePdfStream(obj.dict, obj.streamRaw);
    if (!decoded) continue;
    const s = decoded.toString('latin1');
    if (s.includes('BT') && (s.includes('Tj') || s.includes('TJ'))) {
      const txt = extractTextFromContentStream(s, null);
      if (txt) fallback.push(txt);
    }
  }
  return { text: fallback.join('\n\n').trim(), page_count: pageCount };
}

// ---------- PDF rendering scripts (zero user-path interpolation; env vars only) ----------

function buildWindowsPdfRenderScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    '$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {',
    "  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'",
    '})[0]',
    '$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {',
    "  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'",
    '})[0]',
    'function Await-Op($op, $resultType) {',
    '  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))',
    '  $task.Wait()',
    '  return $task.Result',
    '}',
    'function Await-Act($act) {',
    '  $task = $asTaskAction.Invoke($null, @($act))',
    '  $task.Wait()',
    '}',
    '[Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null',
    '[Windows.Graphics.Imaging.BitmapEncoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null',
    '$pdfPath = $env:NLC_PDF_IN',
    '$outPath = $env:NLC_PDF_OUT',
    '$pageNum = [int]$env:NLC_PDF_PAGE',
    '$maxDim = [int]$env:NLC_PDF_MAX_DIM',
    '$file = Await-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($pdfPath)) ([Windows.Storage.StorageFile])',
    '$doc = Await-Op ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])',
    '$pageCount = [int]$doc.PageCount',
    'if ($pageNum -lt 1 -or $pageNum -gt $pageCount) {',
    '  [Console]::Error.WriteLine("PAGE_OUT_OF_RANGE:$pageCount")',
    '  exit 2',
    '}',
    '$page = $doc.GetPage([uint32]($pageNum - 1))',
    'try {',
    '  $w = [double]$page.Size.Width',
    '  $h = [double]$page.Size.Height',
    '  if ($w -le 0 -or $h -le 0) { $w = 612.0; $h = 792.0 }',
    '  $scale = [Math]::Min($maxDim / $w, $maxDim / $h)',
    '  $destW = [uint32][Math]::Max(1, [Math]::Round($w * $scale))',
    '  $destH = [uint32][Math]::Max(1, [Math]::Round($h * $scale))',
    '  $opts = [Windows.Data.Pdf.PdfPageRenderOptions]::new()',
    '  $opts.DestinationWidth = $destW',
    '  $opts.DestinationHeight = $destH',
    '  $opts.BitmapEncoderId = [Windows.Graphics.Imaging.BitmapEncoder]::JpegEncoderId',
    '  $mem = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()',
    '  try {',
    '    Await-Act ($page.RenderToStreamAsync($mem, $opts))',
    '    $mem.Seek(0)',
    '    $netStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($mem)',
    '    $fs = [System.IO.File]::Create($outPath)',
    '    try {',
    '      $netStream.CopyTo($fs)',
    '    } finally {',
    '      $fs.Dispose()',
    '      $netStream.Dispose()',
    '    }',
    '  } finally {',
    '    $mem.Dispose()',
    '  }',
    '} finally {',
    '  $page.Dispose()',
    '}',
    'Write-Output "PAGE_COUNT:$pageCount"',
  ].join('\r\n') + '\r\n';
}

function buildMacOsPdfRenderScript() {
  return [
    "ObjC.import('Foundation');",
    "ObjC.import('AppKit');",
    "ObjC.import('PDFKit');",
    "ObjC.import('stdlib');",
    'function writeStream(fh, text) {',
    '  var data = $(String(text)).dataUsingEncoding($.NSUTF8StringEncoding);',
    '  fh.writeData(data);',
    '}',
    'var env = $.NSProcessInfo.processInfo.environment;',
    "var pdfPath = ObjC.unwrap(env.objectForKey('NLC_PDF_IN'));",
    "var outPath = ObjC.unwrap(env.objectForKey('NLC_PDF_OUT'));",
    "var pageNum = parseInt(ObjC.unwrap(env.objectForKey('NLC_PDF_PAGE')), 10);",
    "var maxDim = parseInt(ObjC.unwrap(env.objectForKey('NLC_PDF_MAX_DIM')), 10);",
    "var qRaw = env.objectForKey('NLC_PDF_QUALITY');",
    'var quality = qRaw && !qRaw.isNil() ? parseFloat(ObjC.unwrap(qRaw)) : 0.82;',
    'var url = $.NSURL.fileURLWithPath(pdfPath);',
    'var doc = $.PDFDocument.alloc.initWithURL(url);',
    'if (!doc || doc.isNil()) {',
    "  writeStream($.NSFileHandle.fileHandleWithStandardError, 'PDF_LOAD_FAILED\\n');",
    '  $.exit(1);',
    '}',
    'var pageCount = Number(doc.pageCount);',
    'if (pageNum < 1 || pageNum > pageCount) {',
    "  writeStream($.NSFileHandle.fileHandleWithStandardError, 'PAGE_OUT_OF_RANGE:' + pageCount + '\\n');",
    '  $.exit(2);',
    '}',
    'var page = doc.pageAtIndex(pageNum - 1);',
    'var mediaBox = 0;',
    'var bounds = page.boundsForBox(mediaBox);',
    'var w = Number(bounds.size.width);',
    'var h = Number(bounds.size.height);',
    'if (!(w > 0 && h > 0)) { w = 612; h = 792; }',
    'var rot = Math.abs(Number(page.rotation)) % 360;',
    'if (rot === 90 || rot === 270) { var tmp = w; w = h; h = tmp; }',
    'var scale = Math.min(maxDim / w, maxDim / h);',
    'var destW = Math.max(1, Math.round(w * scale));',
    'var destH = Math.max(1, Math.round(h * scale));',
    'var img = page.thumbnailOfSizeForBox($.NSMakeSize(destW, destH), mediaBox);',
    'var tiffData = img.TIFFRepresentation;',
    'var rep = $.NSBitmapImageRep.imageRepWithData(tiffData);',
    'var props = $.NSDictionary.dictionaryWithObjectForKey($.NSNumber.numberWithFloat(quality), $.NSImageCompressionFactor);',
    'var jpegData = rep.representationUsingTypeProperties(3, props);',
    'if (!jpegData || jpegData.isNil()) {',
    "  writeStream($.NSFileHandle.fileHandleWithStandardError, 'JPEG_ENCODE_FAILED\\n');",
    '  $.exit(1);',
    '}',
    'jpegData.writeToFileAtomically(outPath, true);',
    "writeStream($.NSFileHandle.fileHandleWithStandardOutput, 'PAGE_COUNT:' + pageCount + '\\n');",
  ].join('\n') + '\n';
}

// ---------- subprocess helpers ----------

function defaultExecFile(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 60000,
      ...opts,
    }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function findBinaryOnPath(name, platform = process.platform, exists = fs.existsSync) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name.endsWith(ext) ? name : name + ext);
      try {
        if (exists(candidate)) return candidate;
      } catch { /* ignore */ }
    }
  }
  return null;
}

async function encodeJpegUnderLimit(render, { maxDim, maxBytes = MAX_IMAGE_BYTES } = {}) {
  const steps = [
    { q: 4, scale: 1 },
    { q: 7, scale: 1 },
    { q: 11, scale: 1 },
    { q: 16, scale: 1 },
    { q: 12, scale: 0.75 },
    { q: 18, scale: 0.6 },
    { q: 24, scale: 0.45 },
  ];
  let last = null;
  for (const step of steps) {
    const dim = Math.max(128, Math.round(maxDim * step.scale));
    const buf = await render({ q: step.q, dim });
    last = buf;
    if (buf && buf.length <= maxBytes) return buf;
  }
  return last;
}

// ---------- module factory ----------

function create(context) {
  const ctx = context || {};
  const pathGuard = ctx.pathGuard || (typeof ctx.getModule === 'function' ? ctx.getModule('path-guard') : null);
  if (!pathGuard) throw new Error('documents module needs a path guard');

  const platform = ctx.platform || process.platform;
  const resolveFfmpeg = typeof ctx.resolveFfmpeg === 'function' ? ctx.resolveFfmpeg : null;
  const nodeDir = ctx.nodeDir;
  const execFileImpl = ctx.execFileImpl || defaultExecFile;
  const whichImpl = ctx.whichImpl || ((name) => findBinaryOnPath(name, platform));

  function tryGetFfmpeg() {
    if (resolveFfmpeg) {
      try {
        const res = resolveFfmpeg({ nodeDir });
        if (res && res.ffmpeg) return res.ffmpeg;
      } catch { /* fall through to optional PATH check */ }
    }
    return whichImpl('ffmpeg');
  }

  async function resolveReadableFile(folder, rel, expectedKind) {
    if (typeof rel !== 'string' || !rel.trim()) {
      throw bad(`Give the path to the ${expectedKind} file.`);
    }
    let r;
    try {
      r = await pathGuard.resolve(folder, rel, { intent: 'read' });
    } catch (e) {
      if (e instanceof NodeError) throw e;
      throw bad('Could not resolve that path.');
    }
    let st;
    try {
      st = await fsp.stat(r.realPath);
    } catch (e) {
      if (e && e.code === 'ENOENT') throw new NodeError('NOT_FOUND', `${rel} was not found.`);
      throw bad('Could not open that file.');
    }
    if (st.isDirectory()) {
      throw bad(`That is a folder, not a ${expectedKind} file.`);
    }
    if (st.size > MAX_FILE_BYTES) {
      throw new NodeError('TOO_LARGE', `File is ${mb(st.size)} MB; limit is ${mb(MAX_FILE_BYTES)} MB.`);
    }
    return { r, st, relPath: fwd(r.relPath || rel) };
  }

  async function reencodeWithFfmpeg(ffmpegBin, inputPath, maxDim) {
    return encodeJpegUnderLimit(async ({ q, dim }) => {
      const { stdout } = await execFileImpl(ffmpegBin, [
        '-hide_banner', '-nostdin', '-v', 'error', '-i', inputPath,
        '-an', '-sn', '-dn', '-frames:v', '1',
        '-vf', `scale='min(iw,${dim})':'min(ih,${dim})':force_original_aspect_ratio=decrease`,
        '-q:v', String(q), '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
      ], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
      return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
    }, { maxDim });
  }

  async function reencodeWithSips(inputPath, maxDim, tmpDir) {
    const outPath = path.join(tmpDir, 'sips-out.jpg');
    return encodeJpegUnderLimit(async ({ q, dim }) => {
      const pct = Math.max(25, Math.min(85, Math.round(96 - q * 3)));
      await execFileImpl('/usr/bin/sips', [
        '-s', 'format', 'jpeg', '-s', 'formatOptions', String(pct), '-Z', String(dim), inputPath, '--out', outPath,
      ], { encoding: 'utf8' });
      return fs.readFileSync(outPath);
    }, { maxDim });
  }

  async function ensureJpegWithinLimits(renderedPath, maxDim, tmpDir, retrySmallerRender = null) {
    let buf = fs.readFileSync(renderedPath);
    const dims = jpegDimensions(buf);
    const withinDim = dims && dims.width <= maxDim && dims.height <= maxDim;
    if (dims && withinDim && buf.length <= MAX_IMAGE_BYTES) {
      return { buf, dims };
    }

    const ffmpegBin = tryGetFfmpeg();
    if (ffmpegBin) {
      try {
        const encoded = await reencodeWithFfmpeg(ffmpegBin, renderedPath, maxDim);
        const encDims = jpegDimensions(encoded);
        if (encDims && encoded.length <= MAX_IMAGE_BYTES) {
          return { buf: encoded, dims: encDims };
        }
      } catch { /* fall through to OS fallback */ }
    }

    if (platform === 'darwin') {
      try {
        const encoded = await reencodeWithSips(renderedPath, maxDim, tmpDir);
        const encDims = jpegDimensions(encoded);
        if (encDims && encoded.length <= MAX_IMAGE_BYTES) {
          return { buf: encoded, dims: encDims };
        }
      } catch { /* fall through */ }
    }

    if (typeof retrySmallerRender === 'function') {
      for (const factor of [0.75, 0.55, 0.4, 0.25]) {
        const smallerDim = Math.max(128, Math.round(maxDim * factor));
        const smallerPath = await retrySmallerRender(smallerDim);
        if (smallerPath && fs.existsSync(smallerPath)) {
          const smallBuf = fs.readFileSync(smallerPath);
          const smallDims = jpegDimensions(smallBuf);
          if (smallDims && smallBuf.length <= MAX_IMAGE_BYTES) {
            return { buf: smallBuf, dims: smallDims };
          }
        }
      }
    }

    if (dims && buf.length <= MAX_IMAGE_BYTES) {
      return { buf, dims };
    }
    throw new NodeError('FFMPEG_FAILED', 'Could not compress the rendered PDF page under 500 KB.');
  }

  async function renderPdfPageToFile(realPath, page, maxDim, tmpDir, initialPageCount) {
    const pdftoppm = whichImpl('pdftoppm');
    if (pdftoppm) {
      if (initialPageCount > 0 && page > initialPageCount) {
        throw bad(`Page ${page} is out of range; this PDF has ${initialPageCount} page${initialPageCount === 1 ? '' : 's'}.`);
      }
      const outPrefix = path.join(tmpDir, 'page');
      try {
        await execFileImpl(pdftoppm, [
          '-jpeg', '-r', '150', '-f', String(page), '-l', String(page), '-singlefile', realPath, outPrefix,
        ], { encoding: 'utf8' });
      } catch (err) {
        const msg = String((err && err.stderr) || (err && err.message) || '');
        if (/out of range|wrong page range/i.test(msg)) {
          throw bad(`Page ${page} is out of range for this PDF.`);
        }
        throw new NodeError('FFMPEG_FAILED', `Could not render PDF page ${page}. ${msg.trim() || 'pdftoppm failed.'}`);
      }
      const outJpg = outPrefix + '.jpg';
      if (!fs.existsSync(outJpg)) {
        throw bad(`Page ${page} could not be rendered; it may be past the end of this PDF.`);
      }
      return { renderedPath: outJpg, pageCount: initialPageCount || page, retrySmaller: null };
    }

    if (platform === 'win32') {
      const psPath = path.join(tmpDir, 'render-pdf.ps1');
      fs.writeFileSync(psPath, buildWindowsPdfRenderScript(), 'utf8');
      const winPdfPath = path.win32.normalize(realPath);

      const runWinRt = async (dim, outName) => {
        const outPath = path.join(tmpDir, outName);
        try {
          const { stdout } = await execFileImpl('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', psPath,
          ], {
            encoding: 'utf8',
            env: {
              ...process.env,
              NLC_PDF_IN: winPdfPath,
              NLC_PDF_OUT: outPath,
              NLC_PDF_PAGE: String(page),
              NLC_PDF_MAX_DIM: String(dim),
            },
          });
          const m = /PAGE_COUNT:(\d+)/.exec(String(stdout || ''));
          return { outPath, pageCount: m ? parseInt(m[1], 10) : initialPageCount };
        } catch (err) {
          const stderr = String((err && err.stderr) || '');
          const oor = /PAGE_OUT_OF_RANGE:(\d+)/.exec(stderr);
          if (oor) {
            const total = parseInt(oor[1], 10);
            throw bad(`Page ${page} is out of range; this PDF has ${total} page${total === 1 ? '' : 's'}.`);
          }
          throw new NodeError('FFMPEG_FAILED', `Could not render PDF page ${page} on Windows. ${stderr.trim() || (err && err.message) || ''}`.trim());
        }
      };

      const res = await runWinRt(maxDim, 'page.jpg');
      if (!fs.existsSync(res.outPath)) {
        throw new NodeError('FFMPEG_FAILED', `Windows PDF renderer did not produce an image for page ${page}.`);
      }
      return {
        renderedPath: res.outPath,
        pageCount: res.pageCount || initialPageCount || page,
        retrySmaller: async (dim) => (await runWinRt(dim, `page-${dim}.jpg`)).outPath,
      };
    }

    if (platform === 'darwin') {
      const jxaPath = path.join(tmpDir, 'render-pdf.js');
      fs.writeFileSync(jxaPath, buildMacOsPdfRenderScript(), 'utf8');

      const runJxa = async (dim, quality, outName) => {
        const outPath = path.join(tmpDir, outName);
        try {
          const { stdout } = await execFileImpl('/usr/bin/osascript', ['-l', 'JavaScript', jxaPath], {
            encoding: 'utf8',
            env: {
              ...process.env,
              NLC_PDF_IN: realPath,
              NLC_PDF_OUT: outPath,
              NLC_PDF_PAGE: String(page),
              NLC_PDF_MAX_DIM: String(dim),
              NLC_PDF_QUALITY: String(quality),
            },
          });
          const m = /PAGE_COUNT:(\d+)/.exec(String(stdout || ''));
          return { outPath, pageCount: m ? parseInt(m[1], 10) : initialPageCount };
        } catch (err) {
          const stderr = String((err && err.stderr) || '');
          const oor = /PAGE_OUT_OF_RANGE:(\d+)/.exec(stderr);
          if (oor) {
            const total = parseInt(oor[1], 10);
            throw bad(`Page ${page} is out of range; this PDF has ${total} page${total === 1 ? '' : 's'}.`);
          }
          throw new NodeError('FFMPEG_FAILED', `Could not render PDF page ${page} on macOS. ${stderr.trim() || (err && err.message) || ''}`.trim());
        }
      };

      const res = await runJxa(maxDim, 0.82, 'page.jpg');
      if (!fs.existsSync(res.outPath)) {
        throw new NodeError('FFMPEG_FAILED', `macOS PDF renderer did not produce an image for page ${page}.`);
      }
      return {
        renderedPath: res.outPath,
        pageCount: res.pageCount || initialPageCount || page,
        retrySmaller: async (dim) => (await runJxa(dim, 0.65, `page-${dim}.jpg`)).outPath,
      };
    }

    throw new NodeError('FFMPEG_FAILED', 'No PDF renderer is available on this system (pdftoppm is not installed).');
  }

  const tools = {
    async read_document(args = {}) {
      const { r, relPath } = await resolveReadableFile(args.folder, args.path, 'document');
      const maxChars = clampInt(args.max_chars, DEFAULT_MAX_CHARS, MIN_MAX_CHARS, MAX_MAX_CHARS, 'max_chars');
      const ext = path.extname(r.realPath).toLowerCase();
      const format = EXT_TO_FORMAT[ext];
      if (!format) {
        throw bad(`Unsupported document format "${ext || '(none)'}". Supported formats: ${SUPPORTED_FORMATS.map((f) => '.' + f).join(', ')}.`);
      }

      const pageStart = parsePageNumber(args.page_start, null, 'page_start');
      const pageEnd = parsePageNumber(args.page_end, null, 'page_end');
      if (pageStart !== null && pageEnd !== null && pageEnd < pageStart) {
        throw bad('page_end must be greater than or equal to page_start.');
      }

      const buf = await fsp.readFile(r.realPath);
      let rawText = '';
      let page_count = 0;
      let sheets = null;
      let slide_count = 0;
      let note = '';

      if (format === 'docx') {
        const parsed = parseDocx(buf);
        rawText = parsed.text;
      } else if (format === 'xlsx') {
        const parsed = parseXlsx(buf, { sheet: args.sheet });
        rawText = parsed.text;
        sheets = parsed.sheets;
      } else if (format === 'pptx') {
        const parsed = parsePptx(buf);
        rawText = parsed.text;
        slide_count = parsed.slide_count;
      } else if (format === 'csv' || format === 'tsv') {
        const rows = parseCsv(buf.toString('utf8'), format === 'tsv' ? '\t' : ',');
        rawText = formatDelimitedTable(rows);
      } else if (format === 'rtf') {
        rawText = parseRtf(buf.toString('latin1'));
      } else if (format === 'pdf') {
        page_count = countPdfPages(buf);
        if (page_count > 0 && pageStart !== null && pageStart > page_count) {
          throw bad(`page_start (${pageStart}) is past the end of this ${page_count}-page PDF.`);
        }
        let extracted = null;
        const pdftotext = whichImpl('pdftotext');
        if (pdftotext) {
          try {
            const pdfArgs = ['-enc', 'UTF-8'];
            if (pageStart !== null) pdfArgs.push('-f', String(pageStart));
            if (pageEnd !== null) pdfArgs.push('-l', String(pageEnd));
            pdfArgs.push(r.realPath, '-');
            const { stdout } = await execFileImpl(pdftotext, pdfArgs, { encoding: 'utf8' });
            extracted = String(stdout || '').replace(/\r\n/g, '\n').replace(/\f/g, '\n\n').trim();
          } catch {
            extracted = null;
          }
        }
        if (extracted === null) {
          const pure = parsePdfPure(buf, { pageStart, pageEnd });
          extracted = pure.text;
          if (!page_count && pure.page_count) page_count = pure.page_count;
        }
        rawText = extracted || '';
        if (!rawText.trim()) {
          note = 'No selectable text was found in this PDF (it may be scanned or image-only). Call view_pdf_page to inspect pages visually.';
        }
      }

      const { text, truncated, total_chars } = truncateText(rawText, maxChars);
      return {
        folder: r.grant.label,
        path: relPath,
        format,
        text,
        truncated,
        total_chars,
        ...(page_count ? { page_count } : {}),
        ...(sheets ? { sheets } : {}),
        ...(slide_count ? { slide_count } : {}),
        ...(note ? { note } : {}),
      };
    },

    async view_pdf_page(args = {}) {
      const { r, relPath } = await resolveReadableFile(args.folder, args.path, 'PDF');
      const ext = path.extname(r.realPath).toLowerCase();
      if (ext !== '.pdf') {
        throw bad('view_pdf_page only works on .pdf files.');
      }
      const page = parsePageNumber(args.page, 1, 'page');
      const maxDim = clampInt(args.max_dim, 1024, 256, 1600, 'max_dim');

      const pdfBuf = await fsp.readFile(r.realPath);
      const initialPageCount = countPdfPages(pdfBuf);
      if (initialPageCount > 0 && page > initialPageCount) {
        throw bad(`Page ${page} is out of range; this PDF has ${initialPageCount} page${initialPageCount === 1 ? '' : 's'}.`);
      }

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-pdf-'));
      try {
        const rendered = await renderPdfPageToFile(r.realPath, page, maxDim, tmpDir, initialPageCount);
        const { buf, dims } = await ensureJpegWithinLimits(rendered.renderedPath, maxDim, tmpDir, rendered.retrySmaller);
        return {
          folder: r.grant.label,
          path: relPath,
          page,
          page_count: rendered.pageCount || initialPageCount || page,
          width: dims.width,
          height: dims.height,
          bytes: buf.length,
          mimeType: 'image/jpeg',
          data: buf.toString('base64'),
        };
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    },
  };

  return {
    tools,
    async start() {},
    async health() { return { ok: true }; },
    async stop() {},
  };
}

const manifest = Object.freeze({
  apiVersion: MODULE_API_VERSION,
  id: 'documents',
  version: '1.0.0',
  dependsOn: Object.freeze([]),
});

function documentsDescriptor(deps = {}) {
  return {
    manifest,
    create(context) {
      return create({ ...(context || {}), ...(deps || {}) });
    },
  };
}

module.exports = {
  manifest,
  create,
  documentsDescriptor,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  DEFAULT_MAX_CHARS,
  MIN_MAX_CHARS,
  MAX_MAX_CHARS,
  SUPPORTED_FORMATS,
  clampInt,
  parsePageNumber,
  truncateText,
  renderMarkdownTable,
  jpegDimensions,
  readZipEntries,
  decodeXmlEntities,
  extractElements,
  parseDocx,
  parseXlsx,
  parsePptx,
  parseCsv,
  formatDelimitedTable,
  parseRtf,
  countPdfPages,
  parsePdfPure,
  parseToUnicodeCMap,
  buildWindowsPdfRenderScript,
  buildMacOsPdfRenderScript,
};
