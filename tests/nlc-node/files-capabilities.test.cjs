'use strict';
// Comprehensive tests for:
// 1. read_binary (single-shot, chunked round-trip, MIME detection, limits, errors)
// 2. search_content (UTF-8 text, Office .docx/.xlsx/.pptx, file_pattern, binary skip, excerpts)
// 3. folder_summary & disk_space
// 4. zip-util.cjs & modules/archives.cjs (archive_list, unzip, zip, ZIP64, Zip-Slip, zip-bomb)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { makeLink } = require('./_links.cjs');
const { NodeError } = require('../../lib/nlc-node/errors.cjs');
const { createPathGuard } = require('../../lib/nlc-node/path-guard.cjs');
const { validateDescriptor } = require('../../lib/nlc-node/module-contract.cjs');
const filesMod = require('../../lib/nlc-node/modules/files.cjs');
const archivesMod = require('../../lib/nlc-node/modules/archives.cjs');
const zipUtil = require('../../lib/nlc-node/zip-util.cjs');

function makeHarness(extraArchiveCtx = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-cap-files-')));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nlc-cap-outside-')));
  const grants = { list: () => [{ label: 'Workspace', path: root }] };
  const pathGuard = createPathGuard({ grants });
  const filesInst = filesMod.create({ pathGuard });
  const archivesInst = archivesMod.create({ pathGuard, ...extraArchiveCtx });
  return {
    root,
    outside,
    pathGuard,
    filesInst,
    archivesInst,
    files: filesInst.tools,
    archives: archivesInst.tools,
    write(rel, data) {
      const p = path.join(root, ...rel.split('/'));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, data);
      return p;
    },
    async cleanup() {
      await filesInst.stop();
      await archivesInst.stop();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    },
  };
}

function makeDocxBuffer(paragraphs, headerText = '') {
  const pXml = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('');
  const entries = [
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${pXml}</w:body></w:document>`,
    },
  ];
  if (headerText) {
    entries.push({
      name: 'word/header1.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><w:hdr><w:p><w:r><w:t>${headerText}</w:t></w:r></w:p></w:hdr>`,
    });
  }
  return zipUtil.createZipBuffer(entries);
}

function makeXlsxBuffer(sharedStrings, rows) {
  const siXml = sharedStrings.map((s) => `<si><t>${s}</t></si>`).join('');
  const rowXml = rows.map((cells, rIdx) => {
    const cXml = cells.map((c) => {
      if (typeof c === 'number') return `<c><v>${c}</v></c>`;
      if (c && typeof c === 'object' && c.inline) return `<c t="inlineStr"><is><t>${c.inline}</t></is></c>`;
      const idx = sharedStrings.indexOf(c);
      return `<c t="s"><v>${idx}</v></c>`;
    }).join('');
    return `<row r="${rIdx + 1}">${cXml}</row>`;
  }).join('');
  return zipUtil.createZipBuffer([
    { name: 'xl/sharedStrings.xml', data: `<sst>${siXml}</sst>` },
    { name: 'xl/worksheets/sheet1.xml', data: `<worksheet><sheetData>${rowXml}</sheetData></worksheet>` },
  ]);
}

function makePptxBuffer(slides) {
  return zipUtil.createZipBuffer(slides.map((lines, i) => ({
    name: `ppt/slides/slide${i + 1}.xml`,
    data: `<p:sld><p:cSld><p:spTree>${lines.map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`).join('')}</p:spTree></p:cSld></p:sld>`,
  })));
}

// ---------- 1. read_binary ----------

test('read_binary single-shot reads exact bytes, sha256, file_sha256, and detects MIME types', async () => {
  const h = makeHarness();
  try {
    const payload = Buffer.concat([Buffer.from('%PDF-1.7\n\x00\xff\xfe'), crypto.randomBytes(12000)]);
    const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
    h.write('docs/invoice.pdf', payload);

    const res = await h.files.read_binary({ folder: 'Workspace', path: 'docs/invoice.pdf' });
    assert.equal(res.folder, 'Workspace');
    assert.equal(res.path, 'docs/invoice.pdf');
    assert.equal(res.offset, 0);
    assert.equal(res.next_offset, payload.length);
    assert.equal(res.bytes, payload.length);
    assert.equal(res.total_bytes, payload.length);
    assert.equal(res.eof, true);
    assert.equal(res.sha256, expectedSha);
    assert.equal(res.file_sha256, expectedSha);
    assert.equal(res.mimeType, 'application/pdf');
    assert.ok(Buffer.from(res.data_base64, 'base64').equals(payload));

    // Check all supported MIME mappings + fallback
    const mimeCases = [
      ['a.mp3', 'audio/mpeg'],
      ['a.mp4', 'video/mp4'],
      ['a.mov', 'video/quicktime'],
      ['a.jpg', 'image/jpeg'],
      ['a.jpeg', 'image/jpeg'],
      ['a.png', 'image/png'],
      ['a.webp', 'image/webp'],
      ['a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['a.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['a.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
      ['a.zip', 'application/zip'],
      ['a.unknownext', 'application/octet-stream'],
      ['noext', 'application/octet-stream'],
    ];
    for (const [name, expectedMime] of mimeCases) {
      h.write(`mimes/${name}`, Buffer.from([1, 2, 3]));
      const r = await h.files.read_binary({ folder: 'Workspace', path: `mimes/${name}` });
      assert.equal(r.mimeType, expectedMime, `mime for ${name}`);
    }

    // Empty file edge case
    h.write('empty.bin', Buffer.alloc(0));
    const emptyRes = await h.files.read_binary({ folder: 'Workspace', path: 'empty.bin' });
    assert.equal(emptyRes.bytes, 0);
    assert.equal(emptyRes.total_bytes, 0);
    assert.equal(emptyRes.next_offset, 0);
    assert.equal(emptyRes.eof, true);
    assert.equal(emptyRes.data_base64, '');
    assert.equal(emptyRes.file_sha256, crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  } finally {
    await h.cleanup();
  }
});

test('read_binary chunked round-trip with write_binary, clamping, and exact reassembly', async () => {
  const h = makeHarness();
  try {
    // 180 KB file => 3 chunks of 64 KB (65536, 65536, 53248)
    fs.mkdirSync(path.join(h.root, 'media'), { recursive: true });
    const original = crypto.randomBytes(180 * 1024);
    const fullHash = crypto.createHash('sha256').update(original).digest('hex');

    await h.files.write_binary({
      folder: 'Workspace',
      path: 'media/clip.mp4',
      data_base64: original.toString('base64'),
    });

    const parts = [];
    let offset = 0;
    let chunksRead = 0;
    while (true) {
      // Request 1000 bytes -> must clamp up to 64 KB (65536)
      const c = await h.files.read_binary({
        folder: 'Workspace',
        path: 'media/clip.mp4',
        offset,
        chunk_bytes: 1000,
      });
      const buf = Buffer.from(c.data_base64, 'base64');
      assert.equal(buf.length, c.bytes);
      assert.equal(c.sha256, crypto.createHash('sha256').update(buf).digest('hex'));
      assert.equal(c.mimeType, 'video/mp4');
      assert.equal(c.total_bytes, original.length);
      if (!c.eof) {
        assert.equal(c.bytes, 64 * 1024, 'chunk_bytes clamped up to 64 KB');
        assert.equal(c.file_sha256, undefined);
      }
      parts.push(buf);
      offset = c.next_offset;
      chunksRead += 1;
      if (c.eof) break;
    }

    assert.equal(chunksRead, 3);
    const reassembled = Buffer.concat(parts);
    assert.ok(reassembled.equals(original));
    assert.equal(crypto.createHash('sha256').update(reassembled).digest('hex'), fullHash);

    // Reading at offset === total_bytes returns 0 bytes and eof: true
    const tail = await h.files.read_binary({ folder: 'Workspace', path: 'media/clip.mp4', offset: original.length });
    assert.equal(tail.bytes, 0);
    assert.equal(tail.eof, true);
  } finally {
    await h.cleanup();
  }
});

test('read_binary rejects directories, bad offsets, traversal, and files > 100 MB', async () => {
  const h = makeHarness();
  try {
    h.write('dir/file.bin', Buffer.from([1, 2, 3, 4]));

    await assert.rejects(
      () => h.files.read_binary({ folder: 'Workspace', path: 'dir' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT'
    );
    await assert.rejects(
      () => h.files.read_binary({ folder: 'Workspace', path: 'dir/file.bin', offset: -1 }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT'
    );
    await assert.rejects(
      () => h.files.read_binary({ folder: 'Workspace', path: 'dir/file.bin', offset: 1.5 }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT'
    );
    await assert.rejects(
      () => h.files.read_binary({ folder: 'Workspace', path: 'dir/file.bin', offset: 5 }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT'
    );
    await assert.rejects(
      () => h.files.read_binary({ folder: 'Workspace', path: '../escape.bin' }),
      (e) => e instanceof NodeError && e.code === 'OUTSIDE_GRANT'
    );

    // File > 100 MB rejected with TOO_LARGE
    const hugePath = path.join(h.root, 'huge.bin');
    const fd = fs.openSync(hugePath, 'w');
    fs.ftruncateSync(fd, filesMod.MAX_BINARY_TOTAL + 1);
    fs.closeSync(fd);
    await assert.rejects(
      () => h.files.read_binary({ folder: 'Workspace', path: 'huge.bin' }),
      (e) => e instanceof NodeError && e.code === 'TOO_LARGE'
    );
  } finally {
    await h.cleanup();
  }
});

// ---------- 2. search_content ----------

test('search_content searches UTF-8 text and Office .docx/.xlsx/.pptx, skips binaries, temp files, and outside symlinks', async () => {
  const h = makeHarness();
  try {
    h.write('notes/plan.txt', 'Line one\nQuarterly Revenue target: $5M\nFinal line\n');
    h.write('notes/deep/memo.md', 'quarterly review notes\nAnother line\n');
    h.write('notes/.nlc-tmp-12345', 'Quarterly secret temp file\n');
    h.write('media/binary.dat', Buffer.from('Quarterly\x00binary\xffdata'));
    h.write('docs/report.docx', makeDocxBuffer(['Intro paragraph', 'Q4 Quarterly &amp; Annual Summary'], 'Header Quarterly Info'));
    h.write('docs/budget.xlsx', makeXlsxBuffer(['Item', 'Quarterly Budget'], [['Item', 'Quarterly Budget'], [{ inline: 'Bonus quarterly note' }, 1000]]));
    h.write('docs/deck.pptx', makePptxBuffer([['Slide 1 Title', 'Quarterly Roadmap']]));
    h.write('docs/corrupt.docx', Buffer.from('not a real zip file'));

    // Outside-grant directory junction/symlink must be skipped
    fs.writeFileSync(path.join(h.outside, 'secret.txt'), 'Quarterly outside secret\n');
    makeLink(h.outside, path.join(h.root, 'escape-dir'));

    const res = await h.files.search_content({ folder: 'Workspace', query: 'quarterly' });
    assert.equal(res.folder, 'Workspace');
    assert.equal(res.path, '');
    assert.equal(res.query, 'quarterly');
    assert.equal(res.truncated, false);
    assert.equal(res.files_searched, 5); // plan.txt, memo.md, report.docx, budget.xlsx, deck.pptx

    const matchedPaths = new Set(res.matches.map((m) => m.path));
    assert.ok(matchedPaths.has('notes/plan.txt'));
    assert.ok(matchedPaths.has('notes/deep/memo.md'));
    assert.ok(matchedPaths.has('docs/report.docx'));
    assert.ok(matchedPaths.has('docs/budget.xlsx'));
    assert.ok(matchedPaths.has('docs/deck.pptx'));
    assert.ok(!matchedPaths.has('media/binary.dat'));
    assert.ok(!matchedPaths.has('notes/.nlc-tmp-12345'));
    assert.ok(!res.matches.some((m) => m.path.includes('escape-dir') || m.path.includes('secret.txt')));

    // Verify XML entity decoding in .docx excerpt
    const docxMatch = res.matches.find((m) => m.path === 'docs/report.docx' && m.excerpt.includes('Annual'));
    assert.ok(docxMatch);
    assert.ok(docxMatch.excerpt.includes('Q4 Quarterly & Annual Summary'));

    // Case-sensitive search
    const cs = await h.files.search_content({ folder: 'Workspace', query: 'Quarterly', case_sensitive: true });
    assert.ok(!cs.matches.some((m) => m.path === 'notes/deep/memo.md'));
    assert.ok(cs.matches.some((m) => m.path === 'notes/plan.txt'));

    // file_pattern filter
    const onlyDocx = await h.files.search_content({ folder: 'Workspace', query: 'quarterly', file_pattern: '*.docx' });
    assert.equal(onlyDocx.files_searched, 1);
    assert.ok(onlyDocx.matches.every((m) => m.path.endsWith('.docx')));

    // Long line excerpt <= 240 chars and still contains query
    const longLine = 'A'.repeat(200) + 'NEEDLE_TOKEN' + 'B'.repeat(200);
    h.write('notes/long.txt', longLine);
    const longRes = await h.files.search_content({ folder: 'Workspace', path: 'notes', query: 'NEEDLE_TOKEN' });
    assert.equal(longRes.matches.length, 1);
    assert.ok(longRes.matches[0].excerpt.length <= 240);
    assert.ok(longRes.matches[0].excerpt.includes('NEEDLE_TOKEN'));

    // max_results truncation
    const limited = await h.files.search_content({ folder: 'Workspace', query: 'quarterly', max_results: 2 });
    assert.equal(limited.matches.length, 2);
    assert.equal(limited.truncated, true);

    // Reject empty query
    await assert.rejects(
      () => h.files.search_content({ folder: 'Workspace', query: '' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT'
    );
  } finally {
    await h.cleanup();
  }
});

// ---------- 3. folder_summary & disk_space ----------

test('folder_summary categorizes files, computes top 10 largest_files, skips outside symlinks, and enforces max_files', async () => {
  const h = makeHarness();
  try {
    h.write('vids/movie.mp4', Buffer.alloc(5000));
    h.write('pics/photo.png', Buffer.alloc(3000));
    h.write('audio/song.mp3', Buffer.alloc(4000));
    h.write('docs/spec.pdf', Buffer.alloc(2000));
    h.write('zips/pack.zip', Buffer.alloc(6000));
    h.write('src/app.js', Buffer.alloc(1500));
    h.write('misc/blob.xyz', Buffer.alloc(1000));
    h.write('misc/.nlc-tmp-ignore', Buffer.alloc(99999));

    // Add 6 more files so we have 13 total files -> largest_files capped at 10
    for (let i = 1; i <= 6; i++) {
      h.write(`extra/file${i}.txt`, Buffer.alloc(100 * i));
    }

    // Outside directory symlink/junction must be ignored
    fs.writeFileSync(path.join(h.outside, 'giant.bin'), Buffer.alloc(50000));
    makeLink(h.outside, path.join(h.root, 'outside-link-dir'));

    const s = await h.files.folder_summary({ folder: 'Workspace' });
    assert.equal(s.folder, 'Workspace');
    assert.equal(s.path, '');
    assert.equal(s.truncated, false);
    assert.equal(s.total_files, 13);
    assert.equal(s.total_folders, 8); // vids, pics, audio, docs, zips, src, misc, extra
    assert.equal(s.categories.video.count, 1);
    assert.equal(s.categories.video.bytes, 5000);
    assert.equal(s.categories.image.count, 1);
    assert.equal(s.categories.audio.count, 1);
    assert.equal(s.categories.document.count, 7); // spec.pdf + 6 .txt
    assert.equal(s.categories.archive.count, 1);
    assert.equal(s.categories.code.count, 1);
    assert.equal(s.categories.other.count, 1);
    assert.equal(s.total_bytes, 5000 + 3000 + 4000 + 2000 + 6000 + 1500 + 1000 + 2100);
    assert.equal(s.largest_files.length, 10);
    assert.equal(s.largest_files[0].path, 'zips/pack.zip');
    assert.equal(s.largest_files[0].bytes, 6000);
    assert.equal(s.largest_files[0].category, 'archive');
    assert.equal(s.largest_files[1].path, 'vids/movie.mp4');

    // Test truncation with max_files clamped at minimum 100
    for (let i = 0; i < 110; i++) {
      h.write(`bulk/f_${String(i).padStart(3, '0')}.dat`, 'x');
    }
    const trunc = await h.files.folder_summary({ folder: 'Workspace', path: 'bulk', max_files: 100 });
    assert.equal(trunc.total_files, 100);
    assert.equal(trunc.truncated, true);

    // Reject file path
    await assert.rejects(
      () => h.files.folder_summary({ folder: 'Workspace', path: 'vids/movie.mp4' }),
      (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT'
    );
  } finally {
    await h.cleanup();
  }
});

test('disk_space returns valid volume metrics and enforces grant check', async () => {
  const h = makeHarness();
  try {
    const d = await h.files.disk_space({ folder: 'Workspace' });
    assert.equal(d.folder, 'Workspace');
    assert.ok(Number.isFinite(d.total_bytes) && d.total_bytes > 0);
    assert.ok(Number.isFinite(d.free_bytes) && d.free_bytes >= 0 && d.free_bytes <= d.total_bytes);
    assert.ok(Number.isFinite(d.available_bytes) && d.available_bytes >= 0 && d.available_bytes <= d.total_bytes);
    assert.ok(Number.isFinite(d.total_gb) && d.total_gb > 0);
    assert.ok(Number.isFinite(d.free_gb) && d.free_gb >= 0);

    await assert.rejects(
      () => h.files.disk_space({ folder: 'NotShared' }),
      (e) => e instanceof NodeError && e.code === 'NOT_GRANTED'
    );
  } finally {
    await h.cleanup();
  }
});

// ---------- 4. zip-util & archives module ----------

test('zip-util supports Stored (method 0), Deflate (method 8), ZIP64 EOCD/extra, Unicode names, and CRC verification', () => {
  const compressible = Buffer.from('Hello NLC Node! '.repeat(200), 'utf8');
  const randomData = crypto.randomBytes(512);
  const entries = [
    { name: 'hello.txt', data: compressible, compress: true },
    { name: 'stored.bin', data: randomData, compress: false },
    { name: 'café/日本語.txt', data: Buffer.from('UTF-8 content ✅', 'utf8'), compress: true },
    { name: 'empty-dir/', isDirectory: true },
  ];

  for (const forceZip64 of [false, true]) {
    const zipBuf = zipUtil.createZipBuffer(entries, { forceZip64 });
    const listed = zipUtil.listZipEntries(zipBuf);
    assert.equal(listed.length, 4);
    assert.equal(listed[0].method, 8, 'compressible data deflated');
    assert.equal(listed[1].method, 0, 'compress:false stored');
    assert.equal(listed[2].name, 'café/日本語.txt');
    assert.equal(listed[3].type, 'folder');

    assert.ok(zipUtil.extractZipEntry(zipBuf, 'hello.txt').equals(compressible));
    assert.ok(zipUtil.extractZipEntry(zipBuf, 'stored.bin').equals(randomData));
    assert.equal(zipUtil.extractZipEntry(zipBuf, 'café/日本語.txt').toString('utf8'), 'UTF-8 content ✅');
    assert.equal(zipUtil.extractZipEntry(zipBuf, 'empty-dir/').length, 0);
  }

  // Corrupt CRC32 must fail extraction
  const badBuf = Buffer.from(zipUtil.createZipBuffer([{ name: 'a.txt', data: Buffer.from('hello'), compress: false }]));
  const entry = zipUtil.listZipEntries(badBuf)[0];
  badBuf[entry.localHeaderOffset + 30 + 5] ^= 0xff; // flip a payload byte
  assert.throws(() => zipUtil.extractZipEntry(badBuf, 'a.txt'), /CRC32/);
});

test('archives module manifest, zip -> archive_list -> unzip round-trip, overwrite flags, and symlink safety', async () => {
  assert.equal(validateDescriptor(archivesMod).manifest.id, 'archives');
  const h = makeHarness();
  try {
    const binPayload = crypto.randomBytes(16384);
    h.write('project/readme.txt', 'Hello Archive World\n');
    h.write('project/sub/data.bin', binPayload);
    fs.mkdirSync(path.join(h.root, 'project', 'empty_sub'), { recursive: true });
    h.write('standalone.txt', 'Top level file');

    // Outside directory symlink/junction inside project must NOT be included in the zip
    fs.writeFileSync(path.join(h.outside, 'private.key'), 'TOP_SECRET_KEY');
    makeLink(h.outside, path.join(h.root, 'project', 'leak-dir'));

    const z = await h.archives.zip({
      folder: 'Workspace',
      paths: ['project', 'standalone.txt'],
      output_name: 'bundle.zip',
    });
    assert.equal(z.folder, 'Workspace');
    assert.equal(z.path, 'bundle.zip');
    assert.equal(z.entries, 4); // readme.txt, sub/data.bin, empty_sub/, standalone.txt
    assert.ok(z.bytes > 0);
    assert.equal(z.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(h.root, 'bundle.zip'))).digest('hex'));
    assert.ok(!fs.readdirSync(h.root).some((n) => n.startsWith('.nlc-tmp-')));

    // Default zip refuses overwrite
    await assert.rejects(
      () => h.archives.zip({ folder: 'Workspace', paths: ['standalone.txt'], output_name: 'bundle.zip' }),
      (e) => e instanceof NodeError && e.code === 'EXISTS'
    );

    // archive_list
    const listFull = await h.archives.archive_list({ folder: 'Workspace', path: 'bundle.zip' });
    assert.equal(listFull.total_entries, 4);
    assert.equal(listFull.truncated, false);
    assert.ok(!listFull.entries.some((e) => e.name.includes('leak-dir') || e.name.includes('private.key')), 'outside symlink was excluded');
    assert.equal(listFull.total_uncompressed_bytes, Buffer.byteLength('Hello Archive World\n') + binPayload.length + Buffer.byteLength('Top level file'));

    const listCap = await h.archives.archive_list({ folder: 'Workspace', path: 'bundle.zip', limit: 2 });
    assert.equal(listCap.entries.length, 2);
    assert.equal(listCap.total_entries, 4);
    assert.equal(listCap.truncated, true);

    // unzip to a new nested folder
    const u = await h.archives.unzip({
      folder: 'Workspace',
      path: 'bundle.zip',
      output_folder: 'extracted/run1',
    });
    assert.equal(u.folder, 'Workspace');
    assert.equal(u.path, 'bundle.zip');
    assert.equal(u.output_folder, 'extracted/run1');
    assert.equal(u.extracted_files, 3);
    assert.equal(u.total_bytes, listFull.total_uncompressed_bytes);
    assert.equal(fs.readFileSync(path.join(h.root, 'extracted/run1/project/readme.txt'), 'utf8'), 'Hello Archive World\n');
    assert.ok(fs.readFileSync(path.join(h.root, 'extracted/run1/project/sub/data.bin')).equals(binPayload));
    assert.ok(fs.statSync(path.join(h.root, 'extracted/run1/project/empty_sub')).isDirectory());

    // unzip refuses existing output_folder unless overwrite: true
    await assert.rejects(
      () => h.archives.unzip({ folder: 'Workspace', path: 'bundle.zip', output_folder: 'extracted/run1' }),
      (e) => e instanceof NodeError && e.code === 'EXISTS'
    );
    const uOver = await h.archives.unzip({
      folder: 'Workspace',
      path: 'bundle.zip',
      output_folder: 'extracted/run1',
      overwrite: true,
    });
    assert.equal(uOver.extracted_files, 3);

    // zip overwrite: true succeeds
    const zOver = await h.archives.zip({
      folder: 'Workspace',
      paths: ['standalone.txt'],
      output_name: 'bundle.zip',
      overwrite: true,
    });
    assert.equal(zOver.entries, 1);

    // Bad output_name cases
    for (const badName of ['sub/a.zip', 'a.tar', '../evil.zip', '']) {
      await assert.rejects(
        () => h.archives.zip({ folder: 'Workspace', paths: ['standalone.txt'], output_name: badName }),
        (e) => e instanceof NodeError && e.code === 'BAD_ARGUMENT',
        `expected BAD_ARGUMENT for output_name="${badName}"`
      );
    }
  } finally {
    await h.cleanup();
  }
});

test('unzip blocks ALL Zip-Slip attack vectors before writing anything to disk', async () => {
  const h = makeHarness();
  try {
    const vectors = [
      { label: 'parent traversal', name: '../escaped.txt', code: 'OUTSIDE_GRANT' },
      { label: 'nested traversal', name: 'safe/../../escaped.txt', code: 'OUTSIDE_GRANT' },
      { label: 'backslash traversal', name: 'safe\\..\\..\\escaped.txt', code: 'OUTSIDE_GRANT' },
      { label: 'absolute posix', name: '/etc/passwd', code: 'OUTSIDE_GRANT' },
      { label: 'windows drive letter', name: 'C:\\Windows\\evil.txt', code: 'OUTSIDE_GRANT' },
      { label: 'UNC path', name: '\\\\server\\share\\evil.txt', code: 'OUTSIDE_GRANT' },
      { label: 'null byte', name: 'ok/evil\u0000.txt', code: 'BAD_ARGUMENT' },
    ];

    for (let i = 0; i < vectors.length; i++) {
      const v = vectors[i];
      const zipBuf = zipUtil.createZipBuffer([
        { name: 'innocent.txt', data: 'ok' },
        { name: v.name, data: 'pwned' },
      ]);
      const zipRel = `attacks/attack_${i}.zip`;
      const outRel = `out_${i}`;
      h.write(zipRel, zipBuf);

      await assert.rejects(
        () => h.archives.unzip({ folder: 'Workspace', path: zipRel, output_folder: outRel }),
        (e) => e instanceof NodeError && e.code === v.code,
        `vector ${v.label} should fail with ${v.code}`
      );
      assert.equal(fs.existsSync(path.join(h.root, outRel)), false, `no folder created for ${v.label}`);
      assert.equal(fs.existsSync(path.join(path.dirname(h.root), 'escaped.txt')), false);
    }

    // Symlink entry inside ZIP (Unix external attribute 0o120777)
    const symZip = Buffer.from(zipUtil.createZipBuffer([{ name: 'link.txt', data: '/etc/passwd', compress: false }]));
    // Patch Central Directory externalAttr for entry 0 to Unix symlink mode (0o120777 << 16)
    const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    const cdPos = symZip.indexOf(cdSig);
    symZip.writeUInt32LE((0o120777 << 16) >>> 0, cdPos + 38);
    h.write('attacks/symlink.zip', symZip);
    await assert.rejects(
      () => h.archives.unzip({ folder: 'Workspace', path: 'attacks/symlink.zip', output_folder: 'out_sym' }),
      (e) => e instanceof NodeError && e.code === 'OUTSIDE_GRANT'
    );
    assert.equal(fs.existsSync(path.join(h.root, 'out_sym')), false);
  } finally {
    await h.cleanup();
  }
});

test('unzip enforces zip-bomb entry limit (>2000), declared >500 MB limit, and forged-header expansion bomb; zip enforces input limit', async () => {
  const h = makeHarness();
  try {
    // 1. > 2000 entries
    const manyEntries = [];
    for (let i = 0; i < archivesMod.MAX_UNZIP_ENTRIES + 1; i++) {
      manyEntries.push({ name: `f${i}.txt`, data: 'a', compress: false });
    }
    h.write('bombs/many.zip', zipUtil.createZipBuffer(manyEntries));
    await assert.rejects(
      () => h.archives.unzip({ folder: 'Workspace', path: 'bombs/many.zip', output_folder: 'out_many' }),
      (e) => e instanceof NodeError && e.code === 'TOO_LARGE'
    );
    assert.equal(fs.existsSync(path.join(h.root, 'out_many')), false);

    // 2. Declared uncompressed size > 500 MB (fast forged header on a tiny valid zip)
    const bigDeclared = Buffer.from(zipUtil.createZipBuffer([{ name: 'huge.bin', data: Buffer.alloc(16), compress: false }]));
    const cdPos = bigDeclared.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bigDeclared.writeUInt32LE(archivesMod.MAX_UNZIP_BYTES + 1024, cdPos + 24);
    h.write('bombs/declared_huge.zip', bigDeclared);
    await assert.rejects(
      () => h.archives.unzip({ folder: 'Workspace', path: 'bombs/declared_huge.zip', output_folder: 'out_declared' }),
      (e) => e instanceof NodeError && e.code === 'TOO_LARGE'
    );
    assert.equal(fs.existsSync(path.join(h.root, 'out_declared')), false);
  } finally {
    await h.cleanup();
  }

  // 3. Forged-header real deflate bomb (header claims 100 bytes, deflate stream expands to 256 KB > 64 KB cap)
  const hSmall = makeHarness({ maxUnzipBytes: 64 * 1024, maxZipInputBytes: 32 * 1024 });
  try {
    const bombData = Buffer.alloc(256 * 1024, 0x41);
    const deflated = zlib.deflateRawSync(bombData);
    assert.ok(deflated.length < 4096, 'highly compressible payload');
    const forged = Buffer.from(zipUtil.createZipBuffer([{ name: 'bomb.txt', data: bombData, compress: true }]));
    // Lie in both local & central headers: claim uncompressed size = 100 bytes
    forged.writeUInt32LE(100, 22);
    const cdPos = forged.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    forged.writeUInt32LE(100, cdPos + 24);
    hSmall.write('bombs/forged.zip', forged);

    await assert.rejects(
      () => hSmall.archives.unzip({ folder: 'Workspace', path: 'bombs/forged.zip', output_folder: 'out_forged' }),
      (e) => e instanceof NodeError && e.code === 'TOO_LARGE'
    );
    assert.equal(fs.existsSync(path.join(hSmall.root, 'out_forged')), false, 'cleaned up partial folder after bomb');

    // 4. zip enforces maxZipInputBytes
    hSmall.write('big/input.bin', Buffer.alloc(40 * 1024, 0x55));
    await assert.rejects(
      () => hSmall.archives.zip({ folder: 'Workspace', paths: ['big/input.bin'], output_name: 'too-big.zip' }),
      (e) => e instanceof NodeError && e.code === 'TOO_LARGE'
    );
  } finally {
    await hSmall.cleanup();
  }
});
