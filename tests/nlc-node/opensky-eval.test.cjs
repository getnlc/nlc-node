'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CORPUS_PATH = path.join(REPO_ROOT, 'eval', 'opensky', 'opensky.eval.jsonl');
const RUNNER_PATH = path.join(REPO_ROOT, 'eval', 'opensky', 'run.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeGoodGeometryFixture(dir) {
  const appDir = path.join(dir, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(
    path.join(appDir, 'label.js'),
    `function pointer() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 20 19");
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = '<path d="M0 19 L10 0 L20 19 L10 14 Z"/>';
  return svg;
}
`,
  );
  fs.writeFileSync(
    path.join(appDir, 'label.css'),
    `.label svg {
  width: 24px;
  height: 24px;
  position: absolute;
}
.pointer {
  width: 24px;
  height: 24px;
  position: absolute;
}
.pointer svg {
  width: 24px;
  height: 24px;
}
.circle {
  border: 3px solid var(--color-accent);
  border-radius: 50%;
}
.box {
  border: 3px solid var(--color-accent);
}
.arrow line {
  stroke-width: 4;
}
`,
  );
  fs.writeFileSync(
    path.join(appDir, 'overlay.js'),
    `function drawCircle(el, cx, cy, r) {
  const radius = Math.max(4, r);
  place(el, cx - radius, cy - radius, radius * 2, radius * 2);
}
function drawArrow(el, x1, y1, x2, y2) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", String(innerWidth));
  svg.setAttribute("height", String(innerHeight));
  svg.setAttribute("viewBox", \`0 0 \${innerWidth} \${innerHeight}\`);
}
function movePointer({ x, y }) {
  peak.innerHTML = '<svg viewBox="0 0 20 19" preserveAspectRatio="xMidYMid meet"><path d="M0 19 L10 0 L20 19 L10 14 Z"/></svg>';
}
// Circle radius scales isotropically via Math.min(innerWidth, innerHeight)
const r = ((s.r ?? 30) * Math.min(innerWidth, innerHeight)) / 1000;
`,
  );
}

function writeStretched356xGeometryFixture(dir) {
  const appDir = path.join(dir, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  fs.writeFileSync(
    path.join(appDir, 'label.js'),
    `function pointer() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 20 19");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.innerHTML = '<path d="M0 19 L10 0 L20 19 L10 14 Z"/>';
  return svg;
}
`,
  );
  fs.writeFileSync(
    path.join(appDir, 'label.css'),
    `.label svg {
  width: 85.33px;
  height: 24px;
}
.pointer {
  width: 85.33px;
  height: 24px;
}
.pointer svg {
  width: 85.33px;
  height: 24px;
}
.circle {
  border: 3px solid var(--color-accent);
}
.box {
  border: 3px solid var(--color-accent);
}
.arrow line {
  stroke-width: 4;
}
`,
  );
  fs.writeFileSync(
    path.join(appDir, 'overlay.js'),
    `function drawCircle(el, cx, cy, r) {
  const rx = (r * innerWidth) / 1000;
  const ry = (r * innerHeight) / 1000;
  place(el, cx - rx, cy - ry, rx * 2, ry * 2);
}
function drawArrow(el, x1, y1, x2, y2) {
  svg.setAttribute("viewBox", "0 0 1000 1000");
  svg.setAttribute("preserveAspectRatio", "none");
}
function movePointer({ x, y }) {
  peak.innerHTML = '<svg viewBox="0 0 20 19" preserveAspectRatio="none"><path d="M0 19 L10 0 L20 19 L10 14 Z"/></svg>';
}
`,
  );
}

test('opensky.eval.jsonl parses cleanly with unique IDs, required fields, and all 5 owner 19 Dec demo grievances', async () => {
  const runner = await import(pathToFileURL(RUNNER_PATH).href);
  const cases = runner.loadCorpus(CORPUS_PATH);

  assert.ok(cases.length >= 18, `Expected at least 18 eval cases, got ${cases.length}`);

  const ids = new Set();
  for (const c of cases) {
    assert.equal(typeof c.id, 'string');
    assert.equal(ids.has(c.id), false, `Duplicate ID: ${c.id}`);
    ids.add(c.id);
    assert.ok(c.category && c.stage && c.source && c.title && c.input && c.expected);
  }

  // All 5 of the owner's 19 Dec live demo grievances must be seeded in the corpus
  const requiredOwnerDemoIds = [
    'geom-chevron-ultrawide-32x9',       // Grievance 1: 32:9 chevron geometry
    'cold-start-first-capture',          // Grievance 2: cold-start first-call failure
    'safety-confirm-risk-destructive',   // Grievance 3: Confirm gate risk:'destructive' bypass
    'open-windows-exe',                  // Grievance 4a: open notepad.exe HTTP 500
    'open-disallowed-scheme-4xx',        // Grievance 4b: disallowed scheme typed 4xx BAD_ARGUMENT
    'branding-opensky-ui',               // Grievance 5: OpenSky user-facing branding
  ];
  for (const id of requiredOwnerDemoIds) {
    const found = cases.find((c) => c.id === id);
    assert.ok(found, `Missing required owner demo grievance case: ${id}`);
    assert.equal(found.source, 'owner-demo-2026-12-19');
  }

  // Verify CONTRACT 1.1 alignment: BAD_ARGUMENT (not INVALID / OFFLINE)
  const badOpen = cases.find((c) => c.id === 'open-disallowed-scheme-4xx');
  assert.equal(badOpen.expected.errorCode, 'BAD_ARGUMENT');
  assert.equal(badOpen.expected.httpStatus, 400);
  assert.ok(badOpen.expected.forbiddenCodes.includes('OFFLINE'));
});

test('summarizeLatency computes exact min, median, p90, max, and limitMs pass/fail', async () => {
  const { summarizeLatency } = await import(pathToFileURL(RUNNER_PATH).href);

  // Even-length distribution (10 samples: 10..100)
  const even = summarizeLatency([100, 10, 50, 20, 90, 30, 80, 40, 70, 60], 90);
  assert.deepEqual(even, {
    n: 10,
    min: 10,
    median: 55,
    p90: 90,
    max: 100,
    limitMs: 90,
    pass: true,
  });

  // Failing budget when p90 > limitMs
  const failing = summarizeLatency([10, 20, 30, 40, 50, 60, 70, 80, 95, 120], 90);
  assert.equal(failing.p90, 95);
  assert.equal(failing.pass, false);

  // Odd-length distribution (5 samples)
  const odd = summarizeLatency([5, 1, 9, 3, 7], 10);
  assert.equal(odd.n, 5);
  assert.equal(odd.min, 1);
  assert.equal(odd.median, 5);
  assert.equal(odd.p90, 9);
  assert.equal(odd.max, 9);
  assert.equal(odd.pass, true);

  // Empty samples must fail
  const empty = summarizeLatency([], 50);
  assert.equal(empty.n, 0);
  assert.equal(empty.pass, false);
});

test('run.mjs --stage geometry --mode offline --json passes orange-3 fixture and catches 3.56x stretched negative control', () => {
  const goodDir = makeTempDir('opensky-geom-good-');
  const brokenDir = makeTempDir('opensky-geom-broken-');
  const outFile = path.join(goodDir, 'scorecard.json');

  try {
    writeGoodGeometryFixture(goodDir);
    writeStretched356xGeometryFixture(brokenDir);

    // 1. Valid Browser Control orange-3 geometry passes with exit code 0
    const goodRun = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--stage', 'geometry', '--mode', 'offline', '--skydive-repo', goodDir, '--json', '--out', outFile],
      { encoding: 'utf8', timeout: 15000 },
    );
    assert.equal(goodRun.status, 0, `Expected exit 0 for good geometry, stderr=${goodRun.stderr}`);
    const goodReport = JSON.parse(goodRun.stdout);
    assert.equal(goodReport.ok, true);
    assert.equal(goodReport.stages.geometry.pass, true);
    assert.equal(goodReport.grievanceScorecard.total, 3);
    assert.equal(goodReport.grievanceScorecard.failed, 0);
    assert.equal(goodReport.stages.geometry.details.negativeControl356x.pass, true);
    assert.ok(fs.existsSync(outFile), 'Expected --out scorecard file to be written');
    assert.equal(JSON.parse(fs.readFileSync(outFile, 'utf8')).ok, true);

    // 2. Deliberately broken 3.56x stretched geometry fails with exit code 1
    const brokenRun = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--stage', 'geometry', '--mode', 'offline', '--skydive-repo', brokenDir, '--json'],
      { encoding: 'utf8', timeout: 15000 },
    );
    assert.equal(brokenRun.status, 1, 'Expected exit 1 for 3.56x stretched geometry control');
    const brokenReport = JSON.parse(brokenRun.stdout);
    assert.equal(brokenReport.ok, false);
    assert.equal(brokenReport.stages.geometry.pass, false);
    assert.equal(brokenReport.grievanceScorecard.failed, 3);
    const ultrawide = brokenReport.stages.geometry.details.analysis.ultrawide32x9;
    assert.equal(ultrawide.pass, false);
    assert.ok(ultrawide.labelChevron.aspectErrorPct > 200, 'Expected >200% aspect error for 3.56x stretch');
    const shapes = brokenReport.stages.geometry.details.analysis.overlayShapes32x9;
    assert.equal(shapes.pass, false);
    assert.ok(shapes.circleAspectRatio > 3.5, 'Expected ~3.56 circle stretch detection');
  } finally {
    fs.rmSync(goodDir, { recursive: true, force: true });
    fs.rmSync(brokenDir, { recursive: true, force: true });
  }
});
