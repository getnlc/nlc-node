'use strict';
// Thorough tests for lib/nlc-node/modules/documents.cjs:
// Generates real synthetic .docx, .xlsx, .pptx, .csv, .tsv, .rtf, and multi-page .pdf files
// with zero external dependencies and exercises read_document + view_pdf_page end-to-end.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { NodeError } = require('../../lib/nlc-node/errors.cjs');
const { validateDescriptor } = require('../../lib/nlc-node/module-contract.cjs');
const D = require('../../lib/nlc-node/modules/documents.cjs');

// ---------- Pure-Node ZIP builder for real .docx / .xlsx / .pptx fixtures ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data, method = 8 } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

// ---------- Real valid PDF builder (exact xref table, optional FlateDecode) ----------

function buildPdf(pages, { compress = true } = {}) {
  // Objects: 1=Catalog, 2=Pages, 3=Helvetica Font, then per page: (pageObj, contentObj)
  const objs = [];
  const pageRefs = [];
  const nextStart = 4;

  for (let i = 0; i < pages.length; i++) {
    const pageObjNum = nextStart + i * 2;
    const contentObjNum = pageObjNum + 1;
    pageRefs.push(`${pageObjNum} 0 R`);
    const p = pages[i];
    const width = p.width || 612;
    const height = p.height || 792;
    const streamStr = p.stream || '';
    const streamBytes = compress ? zlib.deflateSync(Buffer.from(streamStr, 'latin1')) : Buffer.from(streamStr, 'latin1');
    const filterPart = compress ? '/Filter /FlateDecode ' : '';

    objs.push({
      num: pageObjNum,
      buf: Buffer.from(
        `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${contentObjNum} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`,
        'latin1',
      ),
    });
    objs.push({
      num: contentObjNum,
      buf: Buffer.concat([
        Buffer.from(`${contentObjNum} 0 obj\n<< ${filterPart}/Length ${streamBytes.length} >>\nstream\n`, 'latin1'),
        streamBytes,
        Buffer.from('\nendstream\nendobj\n', 'latin1'),
      ]),
    });
  }

  const allObjs = [
    { num: 1, buf: Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1') },
    { num: 2, buf: Buffer.from(`2 0 obj\n<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pages.length} >>\nendobj\n`, 'latin1') },
    { num: 3, buf: Buffer.from('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n', 'latin1') },
    ...objs,
  ];
  allObjs.sort((a, b) => a.num - b.num);

  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  let cursor = chunks[0].length;
  const offsets = new Map();

  for (const o of allObjs) {
    offsets.set(o.num, cursor);
    chunks.push(o.buf);
    cursor += o.buf.length;
  }

  const xrefPos = cursor;
  const totalCount = allObjs.length + 1;
  let xref = `xref\n0 ${totalCount}\n0000000000 65535 f \n`;
  for (let n = 1; n < totalCount; n++) {
    xref += `${String(offsets.get(n)).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${totalCount} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}

// Minimal valid JPEG buffer (SOI + SOF0 with width/height + EOI) for mocked renderer tests
function makeMinimalJpeg(width, height) {
  const buf = Buffer.alloc(21);
  buf[0] = 0xff; buf[1] = 0xd8; // SOI
  buf[2] = 0xff; buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4);     // segment length
  buf[6] = 8;                   // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 1;                  // 1 component
  buf[12] = 1; buf[13] = 0x11; buf[14] = 0;
  buf[15] = 0xff; buf[16] = 0xd9; // EOI
  return buf.subarray(0, 17);
}

function makeHarness(extraOpts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-docs-grant-'));
  const sub = path.join(root, 'Reports');
  fs.mkdirSync(sub);
  const pathGuard = {
    async resolve(label, rel, { intent = 'read' } = {}) {
      if (label !== 'Docs') {
        throw new NodeError('NOT_GRANTED', 'That folder has not been shared with me. Available folders: Docs.');
      }
      const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
      const real = path.resolve(root, clean);
      if (real !== root && !real.startsWith(root + path.sep)) {
        throw new NodeError('OUTSIDE_GRANT', 'That path is outside the shared folder Docs.');
      }
      if (intent === 'read' && !fs.existsSync(real)) {
        throw new NodeError('NOT_FOUND', `${clean} was not found.`);
      }
      return { realPath: real, grant: { label }, relPath: path.relative(root, real).split(path.sep).join('/') };
    },
  };
  const mod = D.create({ pathGuard, ...extraOpts });
  return { root, sub, pathGuard, tools: mod.tools, mod, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

// ---------- Module contract & pure helper tests ----------

test('documents module satisfies module-contract manifest and descriptor validation', () => {
  assert.equal(D.manifest.id, 'documents');
  assert.equal(D.manifest.version, '1.0.0');
  assert.deepEqual(D.manifest.dependsOn, []);

  const validatedDirect = validateDescriptor(D);
  assert.equal(validatedDirect.manifest.id, 'documents');

  const pathGuard = { async resolve() { throw new Error('unused'); } };
  const desc = D.documentsDescriptor({ pathGuard });
  const validatedDesc = validateDescriptor(desc);
  assert.equal(validatedDesc.manifest.id, 'documents');
  const instance = desc.create({});
  assert.equal(typeof instance.tools.read_document, 'function');
  assert.equal(typeof instance.tools.view_pdf_page, 'function');
});

test('pure helpers: clampInt, parsePageNumber, truncateText, decodeXmlEntities, render scripts', () => {
  assert.equal(D.clampInt(undefined, 40000, 1000, 200000, 'max_chars'), 40000);
  assert.equal(D.clampInt(10, 40000, 1000, 200000, 'max_chars'), 1000);
  assert.equal(D.clampInt(999999, 40000, 1000, 200000, 'max_chars'), 200000);
  assert.throws(() => D.clampInt(0, 40000, 1000, 200000, 'max_chars'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  assert.throws(() => D.clampInt('nope', 40000, 1000, 200000, 'max_chars'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');

  assert.equal(D.parsePageNumber(undefined, 1, 'page'), 1);
  assert.equal(D.parsePageNumber(3, 1, 'page'), 3);
  assert.throws(() => D.parsePageNumber(0, 1, 'page'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
  assert.throws(() => D.parsePageNumber(1.5, 1, 'page'), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');

  assert.deepEqual(D.truncateText('abcdef', 10), { text: 'abcdef', truncated: false, total_chars: 6 });
  assert.deepEqual(D.truncateText('abcdef', 4), { text: 'abcd', truncated: true, total_chars: 6 });

  assert.equal(D.decodeXmlEntities('A &amp; B &lt;3&gt; &quot;ok&quot; &#x2014; &#65;'), 'A & B <3> "ok" \u2014 A');

  // Verify scripts read paths strictly from env vars
  const winScript = D.buildWindowsPdfRenderScript();
  assert.match(winScript, /\$env:NLC_PDF_IN/);
  assert.match(winScript, /\$env:NLC_PDF_OUT/);
  assert.match(winScript, /Windows\.Data\.Pdf\.PdfDocument/);
  const macScript = D.buildMacOsPdfRenderScript();
  assert.match(macScript, /ObjC\.import\('PDFKit'\)/);
  assert.match(macScript, /NLC_PDF_IN/);
  assert.match(macScript, /NLC_PDF_OUT/);
});

test('readZipEntries reads both stored and deflated entries and rejects OLE2/encrypted files', () => {
  const zip = buildZip([
    { name: 'hello.txt', data: 'stored content', method: 0 },
    { name: 'nested/deflated.txt', data: 'deflated content repeated '.repeat(20), method: 8 },
  ]);
  const map = D.readZipEntries(zip);
  assert.equal(map.get('hello.txt').toString('utf8'), 'stored content');
  assert.equal(map.get('nested/deflated.txt').toString('utf8'), 'deflated content repeated '.repeat(20));

  const ole2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...Array(32).fill(0)]);
  assert.throws(() => D.readZipEntries(ole2), (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT');
});

// ---------- Format tests: .docx, .xlsx, .pptx, .csv, .tsv, .rtf ----------

test('read_document parses .docx with headings, paragraphs, lists, Markdown tables, headers, and footers', async () => {
  const h = makeHarness();
  try {
    const docx = buildZip([
      {
        name: 'word/header1.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
            <w:p><w:r><w:t>Confidential Brief</w:t></w:r></w:p>
          </w:hdr>`,
      },
      {
        name: 'word/document.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
            <w:body>
              <w:p>
                <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
                <w:r><w:t>Project Overview</w:t></w:r>
              </w:p>
              <w:p>
                <w:r><w:t>Budget &amp; Timeline </w:t></w:r>
                <w:del><w:r><w:t>REMOVED TEXT</w:t></w:r></w:del>
                <w:r><w:t>are on track.</w:t></w:r>
              </w:p>
              <w:p>
                <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
                <w:r><w:t>Ship milestone one</w:t></w:r>
              </w:p>
              <w:tbl>
                <w:tr>
                  <w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc>
                  <w:tc><w:p><w:r><w:t>Owner</w:t></w:r></w:p></w:tc>
                  <w:tc><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc>
                </w:tr>
                <w:tr>
                  <w:tc><w:p><w:r><w:t>Parser</w:t></w:r></w:p></w:tc>
                  <w:tc><w:p><w:r><w:t>Alex</w:t></w:r></w:p></w:tc>
                  <w:tc><w:p><w:r><w:t>Done | Verified</w:t></w:r></w:p></w:tc>
                </w:tr>
              </w:tbl>
            </w:body>
          </w:document>`,
      },
      {
        name: 'word/footer1.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
            <w:p><w:r><w:t>Page Footer 2026</w:t></w:r></w:p>
          </w:ftr>`,
      },
    ]);

    fs.writeFileSync(path.join(h.sub, 'brief.docx'), docx);
    const res = await h.tools.read_document({ folder: 'Docs', path: 'Reports/brief.docx' });
    assert.equal(res.folder, 'Docs');
    assert.equal(res.path, 'Reports/brief.docx');
    assert.equal(res.format, 'docx');
    assert.equal(res.truncated, false);
    assert.equal(res.total_chars, res.text.length);
    assert.match(res.text, /\[Header\] Confidential Brief/);
    assert.match(res.text, /# Project Overview/);
    assert.match(res.text, /Budget & Timeline are on track\./);
    assert.doesNotMatch(res.text, /REMOVED TEXT/);
    assert.match(res.text, /- Ship milestone one/);
    assert.match(res.text, /\| Item \| Owner \| Status \|/);
    assert.match(res.text, /\| --- \| --- \| --- \|/);
    assert.match(res.text, /\| Parser \| Alex \| Done \\\| Verified \|/);
    assert.match(res.text, /\[Footer\] Page Footer 2026/);
  } finally {
    h.cleanup();
  }
});

test('read_document parses .xlsx with multiple sheets, sharedStrings, sparse columns, and sheet filter', async () => {
  const h = makeHarness();
  try {
    const xlsx = buildZip([
      {
        name: 'xl/workbook.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
                    xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
            <sheets>
              <sheet name="Summary" sheetId="1" r:id="rId1"/>
              <sheet name="Q4 Revenue" sheetId="2" r:id="rId2"/>
            </sheets>
          </workbook>`,
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
            <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
            <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/>
          </Relationships>`,
      },
      {
        name: 'xl/sharedStrings.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="5" uniqueCount="5">
            <si><t>Region</t></si>
            <si><t>Active</t></si>
            <si><t>Notes</t></si>
            <si><r><t>North </t></r><r><t>America</t></r></si>
            <si><t>Revenue</t></si>
          </sst>`,
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
            <sheetData>
              <row r="1">
                <c r="A1" t="s"><v>0</v></c>
                <c r="B1" t="s"><v>1</v></c>
                <c r="C1" t="s"><v>2</v></c>
              </row>
              <row r="2">
                <c r="A2" t="s"><v>3</v></c>
                <c r="B2" t="b"><v>1</v></c>
                <c r="C2" t="inlineStr"><is><t>Strong Q4</t></is></c>
              </row>
            </sheetData>
          </worksheet>`,
      },
      {
        name: 'xl/worksheets/sheet2.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
            <sheetData>
              <row r="1">
                <c r="A1" t="s"><v>0</v></c>
                <c r="C1" t="s"><v>4</v></c>
              </row>
              <row r="2">
                <c r="A2" t="s"><v>3</v></c>
                <c r="C2"><v>125000</v></c>
              </row>
            </sheetData>
          </worksheet>`,
      },
    ]);

    fs.writeFileSync(path.join(h.root, 'numbers.xlsx'), xlsx);

    // All sheets
    const all = await h.tools.read_document({ folder: 'Docs', path: 'numbers.xlsx' });
    assert.equal(all.format, 'xlsx');
    assert.deepEqual(all.sheets, ['Summary', 'Q4 Revenue']);
    assert.match(all.text, /## Summary/);
    assert.match(all.text, /\| North America \| TRUE \| Strong Q4 \|/);
    assert.match(all.text, /## Q4 Revenue/);
    assert.match(all.text, /\| North America \|  \| 125000 \|/);

    // Specific sheet (case-insensitive match)
    const one = await h.tools.read_document({ folder: 'Docs', path: 'numbers.xlsx', sheet: 'q4 revenue' });
    assert.deepEqual(one.sheets, ['Summary', 'Q4 Revenue']);
    assert.doesNotMatch(one.text, /Strong Q4/);
    assert.match(one.text, /125000/);

    // Unknown sheet -> BAD_ARGUMENT
    await assert.rejects(
      () => h.tools.read_document({ folder: 'Docs', path: 'numbers.xlsx', sheet: 'Missing' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT' && /Summary, Q4 Revenue/.test(e.message),
    );
  } finally {
    h.cleanup();
  }
});

test('read_document parses .pptx slides in numeric order (slide2 before slide10) including tables', async () => {
  const h = makeHarness();
  try {
    const entries = [];
    for (let i = 1; i <= 10; i++) {
      const extraTable = i === 2
        ? `<a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Metric</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Value</a:t></a:r></a:p></a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Uptime</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>99.9%</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl>`
        : '';
      entries.push({
        name: `ppt/slides/slide${i}.xml`,
        data: `<?xml version="1.0" encoding="UTF-8"?>
          <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                 xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
            <p:cSld><p:spTree>
              <p:sp><p:txBody><a:p><a:r><a:t>Title for deck slide ${i}</a:t></a:r></a:p></p:txBody></p:sp>
              ${extraTable}
            </p:spTree></p:cSld>
          </p:sld>`,
      });
    }
    // Deliberately reverse ZIP entry order so sorting is proven
    entries.reverse();
    fs.writeFileSync(path.join(h.root, 'deck.pptx'), buildZip(entries));

    const res = await h.tools.read_document({ folder: 'Docs', path: 'deck.pptx' });
    assert.equal(res.format, 'pptx');
    assert.equal(res.slide_count, 10);
    const idx2 = res.text.indexOf('## Slide 2\nTitle for deck slide 2');
    const idx10 = res.text.indexOf('## Slide 10\nTitle for deck slide 10');
    assert.ok(idx2 >= 0, 'Slide 2 present');
    assert.ok(idx10 > idx2, 'Slide 2 comes strictly before Slide 10');
    assert.match(res.text, /\| Metric \| Value \|/);
    assert.match(res.text, /\| Uptime \| 99\.9% \|/);
  } finally {
    h.cleanup();
  }
});

test('read_document parses .csv, .tsv, and .rtf cleanly', async () => {
  const h = makeHarness();
  try {
    fs.writeFileSync(
      path.join(h.root, 'contacts.csv'),
      '\uFEFFName,Role,"Bio, Notes"\r\n"Ada ""Lovelace""",Engineer,"Line 1\nLine 2"\r\nBob,Designer,Berlin\r\n',
      'utf8',
    );
    const csv = await h.tools.read_document({ folder: 'Docs', path: 'contacts.csv' });
    assert.equal(csv.format, 'csv');
    assert.match(csv.text, /\| Name \| Role \| Bio, Notes \|/);
    assert.match(csv.text, /\| Ada "Lovelace" \| Engineer \| Line 1 Line 2 \|/);
    assert.match(csv.text, /\| Bob \| Designer \| Berlin \|/);

    fs.writeFileSync(path.join(h.root, 'scores.tsv'), 'Player\tScore\nMia\t42\nSam\t99\n', 'utf8');
    const tsv = await h.tools.read_document({ folder: 'Docs', path: 'scores.tsv' });
    assert.equal(tsv.format, 'tsv');
    assert.match(tsv.text, /\| Player \| Score \|/);
    assert.match(tsv.text, /\| Mia \| 42 \|/);

    const rtfContent = String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Arial;}}{\colortbl;\red0\green0\blue0;}{\*\generator TestGen 1.0}Hello \b world\b0\u8212?caf\'e9!\par Second line\tab tabbed.}`;
    fs.writeFileSync(path.join(h.root, 'memo.rtf'), rtfContent, 'latin1');
    const rtf = await h.tools.read_document({ folder: 'Docs', path: 'memo.rtf' });
    assert.equal(rtf.format, 'rtf');
    assert.doesNotMatch(rtf.text, /Arial|TestGen|rtf1/);
    assert.match(rtf.text, /Hello world\u2014caf\u00e9!/);
    assert.match(rtf.text, /Second line\ttabbed\./);
  } finally {
    h.cleanup();
  }
});

// ---------- PDF text extraction & scanned PDF tests ----------

test('read_document extracts FlateDecode multi-page PDF text, supports page_start/page_end, and flags scanned PDFs', async () => {
  // Force pure-Node parser by disabling pdftotext lookup so pure-Node path is always verified
  const h = makeHarness({ whichImpl: () => null });
  try {
    const twoPagePdf = buildPdf([
      { stream: 'BT /F1 18 Tf 72 720 Td (Invoice Number 2026-001) Tj 0 -24 Td [(Total: ) -150 ($450.00)] TJ ET' },
      { stream: 'BT /F1 18 Tf 72 720 Td (Page Two Terms & Conditions) Tj T* (Net 30 days) \' ET' },
    ], { compress: true });
    fs.writeFileSync(path.join(h.sub, 'invoice.pdf'), twoPagePdf);

    const full = await h.tools.read_document({ folder: 'Docs', path: 'Reports/invoice.pdf' });
    assert.equal(full.format, 'pdf');
    assert.equal(full.page_count, 2);
    assert.equal(full.note, undefined);
    assert.match(full.text, /Invoice Number 2026-001/);
    assert.match(full.text, /Total:\s*\$450\.00/);
    assert.match(full.text, /Page Two Terms & Conditions/);
    assert.match(full.text, /Net 30 days/);

    // Page range: page 2 only
    const p2 = await h.tools.read_document({ folder: 'Docs', path: 'Reports/invoice.pdf', page_start: 2, page_end: 2 });
    assert.equal(p2.page_count, 2);
    assert.doesNotMatch(p2.text, /Invoice Number 2026-001/);
    assert.match(p2.text, /Page Two Terms & Conditions/);

    // Out-of-range page_start and inverted range rejected
    await assert.rejects(
      () => h.tools.read_document({ folder: 'Docs', path: 'Reports/invoice.pdf', page_start: 5 }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT',
    );
    await assert.rejects(
      () => h.tools.read_document({ folder: 'Docs', path: 'Reports/invoice.pdf', page_start: 2, page_end: 1 }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT',
    );

    // Scanned / image-only PDF (no text operators) -> returns clear note advising view_pdf_page
    const scannedPdf = buildPdf([
      { stream: 'q 0.9 0.9 0.9 rg 50 50 500 700 re f Q' },
    ], { compress: true });
    fs.writeFileSync(path.join(h.root, 'scanned.pdf'), scannedPdf);

    const scanned = await h.tools.read_document({ folder: 'Docs', path: 'scanned.pdf' });
    assert.equal(scanned.format, 'pdf');
    assert.equal(scanned.page_count, 1);
    assert.equal(scanned.text, '');
    assert.equal(scanned.total_chars, 0);
    assert.match(scanned.note, /view_pdf_page/);
  } finally {
    h.cleanup();
  }
});

test('read_document uses pdftotext when available and falls back to pure-Node parser if pdftotext fails', async () => {
  const calls = [];
  const h = makeHarness({
    whichImpl: (bin) => (bin === 'pdftotext' ? '/usr/bin/pdftotext' : null),
    execFileImpl: async (file, args) => {
      calls.push({ file, args });
      if (args.includes('fail.pdf') || args.some((a) => a.endsWith('fail.pdf'))) {
        throw new Error('pdftotext crashed');
      }
      return { stdout: 'Extracted via pdftotext!\fSecond page via pdftotext!', stderr: '' };
    },
  });
  try {
    const pdf = buildPdf([
      { stream: 'BT /F1 18 Tf 72 720 Td (Pure Node Fallback Text) Tj ET' },
    ], { compress: false });
    fs.writeFileSync(path.join(h.root, 'ok.pdf'), pdf);
    fs.writeFileSync(path.join(h.root, 'fail.pdf'), pdf);

    const r1 = await h.tools.read_document({ folder: 'Docs', path: 'ok.pdf', page_start: 1, page_end: 1 });
    assert.match(r1.text, /Extracted via pdftotext!/);
    assert.equal(calls[0].file, '/usr/bin/pdftotext');
    assert.ok(calls[0].args.includes('-f') && calls[0].args.includes('-l'));

    const r2 = await h.tools.read_document({ folder: 'Docs', path: 'fail.pdf' });
    assert.match(r2.text, /Pure Node Fallback Text/);
  } finally {
    h.cleanup();
  }
});

test('parsePdfPure decodes hex strings, ToUnicode CMap, and quote/double-quote text operators', () => {
  const cmap = [
    '/CIDInit /ProcSet findresource begin',
    '1 begincodespacerange <0001> <00FF> endcodespacerange',
    '3 beginbfchar',
    '<0001> <0048>',
    '<0002> <0069>',
    '<0003> <0021>',
    'endbfchar',
    'end',
  ].join('\n');
  const parsedCmap = D.parseToUnicodeCMap(cmap);
  assert.ok(parsedCmap);
  assert.equal(parsedCmap.map.get('0001'), 'H');
  assert.equal(parsedCmap.map.get('0002'), 'i');
  assert.equal(parsedCmap.map.get('0003'), '!');

  const pdfWithCmap = Buffer.from([
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 4 0 R >> >> >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type0 /ToUnicode 5 0 R >> endobj',
    `5 0 obj << /Length ${Buffer.byteLength(cmap)} >>\nstream\n${cmap}\nendstream\nendobj`,
    '6 0 obj << /Length 58 >>\nstream\nBT /F1 12 Tf <000100020003> Tj 0 0 <00010002> " ET\nendstream\nendobj',
    '%%EOF',
  ].join('\n'), 'latin1');

  const res = D.parsePdfPure(pdfWithCmap);
  assert.equal(res.page_count, 1);
  assert.match(res.text, /Hi!/);
  assert.match(res.text, /Hi/);
});

// ---------- Truncation, size limits, directory, and grant boundary checks ----------

test('read_document enforces max_chars truncation, directory rejection, 50 MB cap, and pathGuard boundaries', async () => {
  const h = makeHarness();
  try {
    const rows = ['ColA,ColB'];
    for (let i = 0; i < 200; i++) rows.push(`RowNumber_${i},ValuePayload_${'X'.repeat(20)}`);
    fs.writeFileSync(path.join(h.root, 'long.csv'), rows.join('\n'), 'utf8');

    const truncated = await h.tools.read_document({ folder: 'Docs', path: 'long.csv', max_chars: 1200 });
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.text.length, 1200);
    assert.ok(truncated.total_chars > 1200);

    // Unsupported format
    fs.writeFileSync(path.join(h.root, 'notes.txt'), 'plain text');
    await assert.rejects(
      () => h.tools.read_document({ folder: 'Docs', path: 'notes.txt' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT',
    );

    // Directory rejected
    await assert.rejects(
      () => h.tools.read_document({ folder: 'Docs', path: 'Reports' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT',
    );

    // Outside grant & unknown folder
    await assert.rejects(
      () => h.tools.read_document({ folder: 'Docs', path: '../escape.pdf' }),
      (e) => e instanceof NodeError && e.code === 'OUTSIDE_GRANT',
    );
    await assert.rejects(
      () => h.tools.read_document({ folder: 'Other', path: 'long.csv' }),
      (e) => e instanceof NodeError && e.code === 'NOT_GRANTED',
    );

    // > 50 MB rejected with TOO_LARGE
    const hugePath = path.join(h.root, 'huge.csv');
    const fd = fs.openSync(hugePath, 'w');
    fs.ftruncateSync(fd, D.MAX_FILE_BYTES + 1024);
    fs.closeSync(fd);
    await assert.rejects(
      () => h.tools.read_document({ folder: 'Docs', path: 'huge.csv' }),
      (e) => e instanceof NodeError && e.code === 'TOO_LARGE',
    );
  } finally {
    h.cleanup();
  }
});

// ---------- Real end-to-end view_pdf_page on a real 2-page PDF ----------

test('view_pdf_page renders a real 2-page PDF to valid JPEG <= 500 KB, verifies page_count, out-of-range, and OUTSIDE_GRANT', async () => {
  const h = makeHarness();
  try {
    const twoPagePdf = buildPdf([
      {
        width: 612,
        height: 792,
        stream: '0.1 0.2 0.7 rg 50 650 512 90 re f 1 1 1 rg BT /F1 28 Tf 80 685 Td (Page One Header) Tj ET',
      },
      {
        width: 792,
        height: 612,
        stream: '0.7 0.1 0.2 rg 40 40 712 532 re f 1 1 1 rg BT /F1 28 Tf 100 300 Td (Landscape Page Two) Tj ET',
      },
    ], { compress: true });
    fs.writeFileSync(path.join(h.sub, 'deck-two-pages.pdf'), twoPagePdf);

    // Page 1 (portrait 612x792) with default page=1 and max_dim=800
    const r1 = await h.tools.view_pdf_page({ folder: 'Docs', path: 'Reports/deck-two-pages.pdf', max_dim: 800 });
    assert.equal(r1.folder, 'Docs');
    assert.equal(r1.path, 'Reports/deck-two-pages.pdf');
    assert.equal(r1.page, 1);
    assert.equal(r1.page_count, 2);
    assert.equal(r1.mimeType, 'image/jpeg');
    assert.ok(r1.width > 0 && r1.width <= 800, `width <= 800: ${r1.width}`);
    assert.ok(r1.height > 0 && r1.height <= 800, `height <= 800: ${r1.height}`);
    assert.ok(r1.height > r1.width, `page 1 portrait aspect: ${r1.width}x${r1.height}`);
    assert.ok(r1.bytes > 0 && r1.bytes <= D.MAX_IMAGE_BYTES, `bytes <= 500 KB: ${r1.bytes}`);

    const raw1 = Buffer.from(r1.data, 'base64');
    assert.equal(raw1.length, r1.bytes);
    assert.equal(raw1[0], 0xff, 'JPEG SOI byte 0');
    assert.equal(raw1[1], 0xd8, 'JPEG SOI byte 1');
    assert.deepEqual(D.jpegDimensions(raw1), { width: r1.width, height: r1.height });

    // Page 2 (landscape 792x612)
    const r2 = await h.tools.view_pdf_page({ folder: 'Docs', path: 'Reports/deck-two-pages.pdf', page: 2, max_dim: 640 });
    assert.equal(r2.page, 2);
    assert.equal(r2.page_count, 2);
    assert.equal(r2.mimeType, 'image/jpeg');
    assert.ok(r2.width > 0 && r2.width <= 640, `width <= 640: ${r2.width}`);
    assert.ok(r2.height > 0 && r2.height <= 640, `height <= 640: ${r2.height}`);
    assert.ok(r2.width > r2.height, `page 2 landscape aspect: ${r2.width}x${r2.height}`);
    assert.ok(r2.bytes > 0 && r2.bytes <= D.MAX_IMAGE_BYTES);
    assert.notEqual(r2.data, r1.data, 'page 2 image differs from page 1');
    const raw2 = Buffer.from(r2.data, 'base64');
    assert.equal(raw2[0], 0xff);
    assert.equal(raw2[1], 0xd8);

    // Out-of-range page error
    await assert.rejects(
      () => h.tools.view_pdf_page({ folder: 'Docs', path: 'Reports/deck-two-pages.pdf', page: 3 }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT' && /out of range/i.test(e.message),
    );
    await assert.rejects(
      () => h.tools.view_pdf_page({ folder: 'Docs', path: 'Reports/deck-two-pages.pdf', page: 0 }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT',
    );

    // Non-PDF, directory, missing file, and OUTSIDE_GRANT refusal
    fs.writeFileSync(path.join(h.root, 'readme.csv'), 'a,b\n1,2\n');
    await assert.rejects(
      () => h.tools.view_pdf_page({ folder: 'Docs', path: 'readme.csv' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT',
    );
    await assert.rejects(
      () => h.tools.view_pdf_page({ folder: 'Docs', path: 'Reports' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT',
    );
    await assert.rejects(
      () => h.tools.view_pdf_page({ folder: 'Docs', path: 'missing.pdf' }),
      (e) => e instanceof NodeError && e.code === 'NOT_FOUND',
    );
    await assert.rejects(
      () => h.tools.view_pdf_page({ folder: 'Docs', path: '../escape.pdf' }),
      (e) => e instanceof NodeError && e.code === 'OUTSIDE_GRANT',
    );
  } finally {
    h.cleanup();
  }
});

// ---------- Cross-platform renderer strategy tests (macOS JXA & pdftoppm) ----------

test('view_pdf_page dispatches cleanly to macOS JXA PDFKit and pdftoppm renderers', async () => {
  // 1. Simulated macOS (darwin) with JXA osascript
  const macCalls = [];
  const hMac = makeHarness({
    platform: 'darwin',
    whichImpl: () => null,
    execFileImpl: async (file, args, opts) => {
      macCalls.push({ file, args, env: opts.env });
      fs.writeFileSync(opts.env.NLC_PDF_OUT, makeMinimalJpeg(600, 800));
      return { stdout: 'PAGE_COUNT:3\n', stderr: '' };
    },
  });
  try {
    const pdf = buildPdf([{ stream: '' }, { stream: '' }, { stream: '' }], { compress: false });
    fs.writeFileSync(path.join(hMac.root, 'mac.pdf'), pdf);
    const res = await hMac.tools.view_pdf_page({ folder: 'Docs', path: 'mac.pdf', page: 2, max_dim: 900 });
    assert.equal(macCalls[0].file, '/usr/bin/osascript');
    assert.deepEqual(macCalls[0].args.slice(0, 2), ['-l', 'JavaScript']);
    assert.equal(macCalls[0].env.NLC_PDF_PAGE, '2');
    assert.equal(macCalls[0].env.NLC_PDF_MAX_DIM, '900');
    assert.equal(res.page, 2);
    assert.equal(res.page_count, 3);
    assert.equal(res.width, 600);
    assert.equal(res.height, 800);
    assert.equal(res.mimeType, 'image/jpeg');
  } finally {
    hMac.cleanup();
  }

  // 2. Simulated pdftoppm path
  const ppmCalls = [];
  const hPpm = makeHarness({
    platform: 'linux',
    whichImpl: (name) => (name === 'pdftoppm' ? '/usr/bin/pdftoppm' : null),
    execFileImpl: async (file, args) => {
      ppmCalls.push({ file, args });
      const outPrefix = args[args.length - 1];
      fs.writeFileSync(outPrefix + '.jpg', makeMinimalJpeg(700, 900));
      return { stdout: '', stderr: '' };
    },
  });
  try {
    const pdf = buildPdf([{ stream: '' }, { stream: '' }], { compress: false });
    fs.writeFileSync(path.join(hPpm.root, 'ppm.pdf'), pdf);
    const res = await hPpm.tools.view_pdf_page({ folder: 'Docs', path: 'ppm.pdf', page: 1, max_dim: 1024 });
    assert.equal(ppmCalls[0].file, '/usr/bin/pdftoppm');
    assert.ok(ppmCalls[0].args.includes('-jpeg') && ppmCalls[0].args.includes('-singlefile'));
    assert.equal(res.page, 1);
    assert.equal(res.page_count, 2);
    assert.equal(res.width, 700);
    assert.equal(res.height, 900);
    assert.equal(res.mimeType, 'image/jpeg');
  } finally {
    hPpm.cleanup();
  }

  // 3. Oversized rendered JPEG triggers bundled ffmpeg downscale/cap <= 500 KB
  const ffCalls = [];
  const hFf = makeHarness({
    platform: 'linux',
    resolveFfmpeg: () => ({ ffmpeg: '/fake/ffmpeg', ffprobe: '/fake/ffprobe', version: 'test' }),
    whichImpl: (name) => (name === 'pdftoppm' ? '/usr/bin/pdftoppm' : null),
    execFileImpl: async (file, args) => {
      if (file === '/usr/bin/pdftoppm') {
        const outPrefix = args[args.length - 1];
        // Oversized dimensions (2000x2600 > max_dim 1024)
        fs.writeFileSync(outPrefix + '.jpg', makeMinimalJpeg(2000, 2600));
        return { stdout: '', stderr: '' };
      }
      ffCalls.push({ file, args });
      return { stdout: makeMinimalJpeg(787, 1024), stderr: '' };
    },
  });
  try {
    const pdf = buildPdf([{ stream: '' }], { compress: false });
    fs.writeFileSync(path.join(hFf.root, 'big.pdf'), pdf);
    const res = await hFf.tools.view_pdf_page({ folder: 'Docs', path: 'big.pdf', page: 1, max_dim: 1024 });
    assert.equal(ffCalls.length, 1);
    assert.equal(ffCalls[0].file, '/fake/ffmpeg');
    assert.equal(res.width, 787);
    assert.equal(res.height, 1024);
    assert.ok(res.bytes <= D.MAX_IMAGE_BYTES);
  } finally {
    hFf.cleanup();
  }
});

test('view_pdf_page safely handles filenames with spaces, quotes, and dollar signs', async () => {
  const h = makeHarness();
  try {
    const trickyName = "Client 'Q4' $100 Report.pdf";
    const pdf = buildPdf([
      { stream: 'BT /F1 20 Tf 72 720 Td (Safe env var path handling) Tj ET' },
    ], { compress: true });
    fs.writeFileSync(path.join(h.sub, trickyName), pdf);

    const res = await h.tools.view_pdf_page({ folder: 'Docs', path: `Reports/${trickyName}`, page: 1, max_dim: 512 });
    assert.equal(res.page, 1);
    assert.equal(res.page_count, 1);
    assert.equal(res.mimeType, 'image/jpeg');
    assert.ok(res.width > 0 && res.width <= 512);
    assert.ok(res.height > 0 && res.height <= 512);
    assert.ok(res.bytes > 0 && res.bytes <= D.MAX_IMAGE_BYTES);
    const raw = Buffer.from(res.data, 'base64');
    assert.equal(raw[0], 0xff);
    assert.equal(raw[1], 0xd8);
  } finally {
    h.cleanup();
  }
});
