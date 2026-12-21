import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { analyze, demo, toCSV, isFiniteNumber } from '../engine.mjs';
import handler, { handle, explain, validateExplanation } from '../api/analyze.mjs';
import {
  ALLOWED_STATIC_FILES,
  isLoopbackHostHeader,
  isCrossOriginRequest,
  resolveStaticFile,
  createSignalProofServer,
} from '../server.mjs';
import {
  parseArgs,
  sparkline,
  spectrumAscii,
  fmtValueForEvidence,
  fmtDelta,
  buildComparison,
  renderExplanationAscii,
  runCli,
} from '../cli.mjs';
import {
  fmtMetric,
  maxPointValue,
  selectTraceWindow,
  selectSpectrumPoints,
  formatComparisonRow,
  formatTelemetryLine,
  plotCanvas,
  initWorkbench,
} from '../app.mjs';

test('unit: isFiniteNumber rejects booleans, strings, null, undefined, NaN, and Infinity', () => {
  assert.equal(isFiniteNumber(0), true);
  assert.equal(isFiniteNumber(-3.3), true);
  assert.equal(isFiniteNumber(5e-324), true);
  for (const bad of [NaN, Infinity, -Infinity, true, false, null, undefined, '1.5', [], {}]) {
    assert.equal(isFiniteNumber(bad), false);
  }
});

test('unit: cli.mjs sparkline and app.mjs maxPointValue/plotCanvas handle >150,000 samples without call-stack overflow', () => {
  const count = 150_000;
  const bigValues = new Float64Array(count);
  /** @type {Array<[number, number]>} */
  const bigPoints = new Array(count);
  for (let i = 0; i < count; i++) {
    const v = Math.sin(i * 0.01) * 1.5 + 1.65;
    bigValues[i] = v;
    bigPoints[i] = [i * 0.0001, v];
  }

  // Must not throw RangeError: Maximum call stack size exceeded
  const spark = sparkline(bigValues);
  assert.equal(spark.length, count);

  const maxY = maxPointValue(bigPoints, 1e-16);
  assert.ok(maxY > 3.1 && maxY <= 3.16);

  // Mock 2D canvas context to verify plotCanvas handles 150,000 spectral points cleanly
  const ops = { moves: 0, lines: 0, texts: [] };
  const mockCanvas = {
    width: 0,
    height: 0,
    getBoundingClientRect: () => ({ width: 600, height: 220 }),
    getContext: () => ({
      scale() {},
      clearRect() {},
      beginPath() {},
      moveTo() { ops.moves++; },
      lineTo() { ops.lines++; },
      stroke() {},
      fillText(txt) { ops.texts.push(txt); },
    }),
  };

  plotCanvas(mockCanvas, bigPoints, { railMin: 0, railMax: 3.3, fs: 10000 }, { spectral: true }, 2);
  assert.equal(mockCanvas.width, 1200);
  assert.equal(mockCanvas.height, 440);
  assert.ok(ops.lines > 140_000);
  assert.ok(ops.texts.length >= 7);

  // Empty/withheld plot renders placeholder message cleanly
  const emptyTexts = [];
  const emptyCanvas = {
    width: 0,
    height: 0,
    getBoundingClientRect: () => ({ width: 400, height: 150 }),
    getContext: () => ({
      scale() {},
      clearRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
      fillText(txt) { emptyTexts.push(txt); },
    }),
  };
  plotCanvas(emptyCanvas, [], { railMin: 0, railMax: 3.3, fs: 250 }, { spectral: true, empty: true });
  assert.ok(emptyTexts.some((t) => t.includes('Spectrum withheld')));
});

test('unit: app.mjs pure formatting and window selection helpers', () => {
  assert.equal(fmtMetric(null), 'Unavailable');
  assert.equal(fmtMetric(undefined), 'Unavailable');
  assert.equal(fmtMetric(NaN), 'Unavailable');
  assert.equal(fmtMetric(1.65432), '1.654');

  const rows = demo('hum'); // 4s @ 250Hz
  const windowRows = selectTraceWindow(rows, 4.0);
  assert.ok(windowRows.length > 170 && windowRows.length <= 176);
  assert.deepEqual(selectTraceWindow([], 1.0), []);

  const report = analyze(rows);
  const specPts = selectSpectrumPoints(report);
  assert.ok(specPts.length > 0);
  assert.ok(specPts.every(([hz]) => hz <= 120));

  assert.deepEqual(
    formatComparisonRow({ id: 'E4', label: '48–52 Hz band share', unit: '%', before: 10, after: 85.5, delta: 75.5 }),
    ['48–52 Hz band share', '10 %', '85.5 %', '+75.5 percentage points'],
  );
  assert.deepEqual(
    formatComparisonRow({ id: 'E4', label: '48–52 Hz band share', unit: '%', before: null, after: 85.5, delta: null }),
    ['48–52 Hz band share', 'Unavailable', '85.5 %', 'Unavailable'],
  );

  assert.equal(formatTelemetryLine(null, undefined), null);
  assert.equal(
    formatTelemetryLine({ total_tokens: 320, completion_tokens_details: { reasoning_tokens: 140 } }, 2.4),
    'Telemetry: 320 total tokens (140 reasoning tokens) · 2.4s',
  );
});

test('unit: app.mjs initWorkbench executes end-to-end against deterministic mock DOM', async () => {
  const elements = new Map();
  function makeNode(tag, id = '') {
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      id,
      value: id === 'railMin' ? '0' : id === 'railMax' ? '3.3' : id === 'language' ? 'en' : id === 'mode' ? 'recorded' : '',
      textContent: '',
      className: '',
      hidden: false,
      disabled: false,
      open: false,
      dataset: {},
      children: [],
      firstChild: { textContent: tag },
      attributes: new Map(),
      addEventListener(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      async trigger(evt) {
        for (const fn of listeners.get(evt) || []) await fn();
      },
      append(...kids) { this.children.push(...kids); },
      replaceChildren(...kids) { this.children = [...kids]; },
      setAttribute(k, v) { this.attributes.set(k, v); },
      click() {},
      getBoundingClientRect: () => ({ width: 500, height: 180 }),
      getContext: () => ({
        scale() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {},
      }),
    };
    if (id) elements.set(id, node);
    return node;
  }

  for (const id of [
    'message', 'ai-result', 'ai-status', 'trace', 'spectrum',
    'comparison-result', 'comparison-status', 'railMin', 'railMax',
    'source-label', 'capture-meta', 'metrics', 'fft-note',
    'finding-count', 'findings', 'evidence', 'file', 'analyze',
    'downloadCSV', 'pin-reference', 'clear-reference', 'export',
    'mode', 'access-label', 'explain', 'language', 'access',
  ]) {
    makeNode('div', id);
  }

  const healthyBtn = makeNode('button');
  healthyBtn.dataset.demo = 'healthy';
  healthyBtn.firstChild = { textContent: 'Reference signal' };

  const mockDoc = {
    getElementById: (id) => elements.get(id) || makeNode('div', id),
    createElement: (tag) => makeNode(tag),
    querySelectorAll: () => [healthyBtn],
  };
  const mockWin = {
    devicePixelRatio: 1,
    location: { hostname: 'example.github.io' },
    addEventListener() {},
  };
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({
      'hum:en': {
        recordedAt: '2026-04-01',
        provider: 'Baseten',
        model: 'meta-models/muse-spark-open-1026',
        summary: 'Elevated 50 Hz share in E4.',
        evidenceIds: ['E4'],
        findingIds: ['hum'],
        uncertainty: 'Root cause unknown.',
        notice: 'Verify against measurements.',
        usage: { total_tokens: 200 },
      },
    }),
  });

  initWorkbench({ document: mockDoc, window: mockWin, fetchImpl: mockFetch });
  assert.equal(elements.get('mode').value, 'recorded');
  assert.match(elements.get('capture-meta').textContent, /1,000 samples/);

  // Trigger recorded explain
  await elements.get('explain').trigger('click');
  assert.match(elements.get('ai-status').textContent, /Recorded live response/);
  assert.ok(elements.get('ai-result').children.length >= 3);

  // Pin reference, switch to healthy demo, verify comparison renders
  await elements.get('pin-reference').trigger('click');
  await healthyBtn.trigger('click');
  assert.match(elements.get('comparison-status').textContent, /Reference:/);
  assert.ok(elements.get('comparison-result').children.length >= 2);

  // Clear reference
  await elements.get('clear-reference').trigger('click');
  assert.match(elements.get('comparison-status').textContent, /Pin a capture/);
});

test('unit: app.mjs live explain shows Retry-After rate-limit message on HTTP 429', async () => {
  const elements = new Map();
  function makeNode(tag, id = '') {
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      id,
      value: id === 'railMin' ? '0' : id === 'railMax' ? '3.3' : id === 'language' ? 'en' : '',
      textContent: '',
      className: '',
      hidden: false,
      disabled: false,
      open: false,
      dataset: {},
      children: [],
      firstChild: { textContent: tag },
      attributes: new Map(),
      addEventListener(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      async trigger(evt) {
        for (const fn of listeners.get(evt) || []) await fn();
      },
      append(...kids) { this.children.push(...kids); },
      replaceChildren(...kids) { this.children = [...kids]; },
      setAttribute(k, v) { this.attributes.set(k, v); },
      click() {},
      getBoundingClientRect: () => ({ width: 500, height: 180 }),
      getContext: () => ({
        scale() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {},
      }),
    };
    if (id) elements.set(id, node);
    return node;
  }

  for (const id of [
    'message', 'ai-result', 'ai-status', 'trace', 'spectrum',
    'comparison-result', 'comparison-status', 'railMin', 'railMax',
    'source-label', 'capture-meta', 'metrics', 'fft-note',
    'finding-count', 'findings', 'evidence', 'file', 'analyze',
    'downloadCSV', 'pin-reference', 'clear-reference', 'export',
    'mode', 'access-label', 'explain', 'language', 'access',
  ]) {
    makeNode('div', id);
  }

  const mockDoc = {
    getElementById: (id) => elements.get(id) || makeNode('div', id),
    createElement: (tag) => makeNode(tag),
    querySelectorAll: () => [],
  };
  const mockWin = {
    devicePixelRatio: 1,
    location: { hostname: '127.0.0.1' },
    addEventListener() {},
  };

  let nextResponse;
  const mockFetch = async () => nextResponse;

  initWorkbench({ document: mockDoc, window: mockWin, fetchImpl: mockFetch });
  assert.equal(elements.get('mode').value, 'live');

  // 429 with plural Retry-After seconds
  nextResponse = { ok: false, status: 429, headers: new Headers({ 'Retry-After': '42' }) };
  await elements.get('explain').trigger('click');
  assert.equal(
    elements.get('ai-status').textContent,
    'Too many requests. Try again in 42 seconds. Measurements remain available.',
  );
  assert.doesNotMatch(elements.get('ai-status').textContent, /Live AI needs the SignalProof server/);
  assert.equal(elements.get('explain').disabled, false);

  // 429 with singular Retry-After=1
  nextResponse = { ok: false, status: 429, headers: new Headers({ 'Retry-After': '1' }) };
  await elements.get('explain').trigger('click');
  assert.equal(
    elements.get('ai-status').textContent,
    'Too many requests. Try again in 1 second. Measurements remain available.',
  );

  // 429 with missing, zero, or non-numeric Retry-After falls back cleanly
  for (const resp of [
    { ok: false, status: 429, headers: new Headers() },
    { ok: false, status: 429, headers: new Headers({ 'Retry-After': '0' }) },
    { ok: false, status: 429, headers: new Headers({ 'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT' }) },
    { ok: false, status: 429 },
  ]) {
    nextResponse = resp;
    await elements.get('explain').trigger('click');
    assert.equal(
      elements.get('ai-status').textContent,
      'Too many requests. Try again later. Measurements remain available.',
    );
  }

  // 403 and 500 retain their existing messages
  nextResponse = { ok: false, status: 403, headers: new Headers() };
  await elements.get('explain').trigger('click');
  assert.equal(
    elements.get('ai-status').textContent,
    'Enter the owner access token for this hosted server.',
  );

  nextResponse = { ok: false, status: 500, headers: new Headers() };
  await elements.get('explain').trigger('click');
  assert.match(elements.get('ai-status').textContent, /Live AI needs the SignalProof server/);
});

test('unit: server.mjs pure security helpers (isLoopbackHostHeader, isCrossOriginRequest, resolveStaticFile)', () => {
  for (const good of ['localhost', 'localhost:8789', '127.0.0.1', '127.0.0.1:80', '[::1]', '[::1]:65535', '  LOCALHOST:3000 ']) {
    assert.equal(isLoopbackHostHeader(good), true, `Expected true for ${good}`);
  }
  for (const bad of [
    undefined, '', '   ', 'evil.com', '127.0.0.1.evil.com', '[::1].evil.com',
    'localhost:0', 'localhost:65536', 'localhost:80:80', 'localhost:abc', '[::2]:8080',
  ]) {
    assert.equal(isLoopbackHostHeader(bad), false, `Expected false for ${bad}`);
  }

  assert.equal(isCrossOriginRequest(undefined, 'localhost:8789'), false);
  assert.equal(isCrossOriginRequest('http://localhost:8789', 'localhost:8789'), false);
  assert.equal(isCrossOriginRequest('https://localhost:8789', 'localhost:8789'), false);
  assert.equal(isCrossOriginRequest('http://evil.com', 'localhost:8789'), true);
  assert.equal(isCrossOriginRequest('http://localhost:8789', undefined), true);

  // Malformed URI percent encoding returns 400 cleanly instead of throwing URIError -> 500
  const badUri = resolveStaticFile('/%E0%A4%A');
  assert.equal(badUri.ok, false);
  assert.equal(badUri.code, 400);

  // Every allowlisted file resolves with ok: true
  for (const rel of ALLOWED_STATIC_FILES) {
    const res = resolveStaticFile('/' + rel);
    assert.equal(res.ok, true, `Expected allowlisted ${rel} to resolve`);
  }
});

test('unit: server.mjs handles chunked >2MB stream without Content-Length and malformed URL over HTTP', async () => {
  const errors = [];
  const server = createSignalProofServer('127.0.0.1', { onError: (e) => errors.push(e) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;

  try {
    // 1. Malformed percent-encoding returns 400
    const badUrlRes = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/%E0%A4%A', method: 'GET' }, (r) => {
        let data = '';
        r.on('data', (c) => { data += c; });
        r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(data) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badUrlRes.status, 400);

    // 2. Chunked transfer encoding > 2 MB (no Content-Length) returns 413 with Connection: close
    const chunkedRes = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/analyze',
        method: 'POST',
        headers: { Host: `127.0.0.1:${port}`, 'Transfer-Encoding': 'chunked', 'Content-Type': 'application/json' },
      }, (r) => {
        let data = '';
        r.on('data', (c) => { data += c; });
        r.on('end', () => resolve({ status: r.statusCode, connection: r.headers.connection, body: JSON.parse(data) }));
      });
      req.on('error', reject);
      const piece = Buffer.alloc(520_000, 0x78);
      for (let i = 0; i < 4; i++) req.write(piece); // 2.08 MB total
      req.end();
    });
    assert.equal(chunkedRes.status, 413);
    assert.equal(chunkedRes.connection, 'close');
    assert.equal(errors.length, 0);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('unit: api/analyze.mjs serverless handler handles Buffer bodies and array headers cleanly', async () => {
  const makeRes = () => {
    const state = { statusCode: 200, headers: {}, jsonBody: undefined };
    return {
      state,
      setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
      status(c) { state.statusCode = c; return this; },
      json(p) { state.jsonBody = p; return this; },
    };
  };

  // Valid Buffer body
  const okBuf = Buffer.from(JSON.stringify({ rows: demo('healthy') }), 'utf8');
  const rOk = makeRes();
  await handler({ method: 'POST', headers: { 'content-length': [String(okBuf.byteLength)] }, body: okBuf }, rOk);
  assert.equal(rOk.state.statusCode, 200);

  // Malformed JSON Buffer body -> 400
  const rBadBuf = makeRes();
  await handler({ method: 'POST', headers: {}, body: Buffer.from('{bad', 'utf8') }, rBadBuf);
  assert.equal(rBadBuf.state.statusCode, 400);

  // Oversized Buffer body -> 413 without JSON.parse
  const rBigBuf = makeRes();
  await handler({ method: 'POST', headers: {}, body: Buffer.alloc(2_000_010, 0x61) }, rBigBuf);
  assert.equal(rBigBuf.state.statusCode, 413);

  // validateExplanation and explain reject invalid report objects
  assert.throws(() => validateExplanation({ summary: 'ok', evidenceIds: ['E1'], findingIds: ['hum'], uncertainty: 'u' }, null), /report/i);
  await assert.rejects(() => explain(null), /Valid signal report/);
});

test('unit: cli.mjs in-process runCli, parseArgs edge cases, live/unavailable explain rendering, and reference errors', async () => {
  // Empty / whitespace numeric flags rejected
  assert.throws(() => parseArgs(['node', 'cli.mjs', '--demo', 'hum', '--fs', '   ']), /requires a number/);
  assert.throws(() => parseArgs(['node', 'cli.mjs', '--demo', 'hum', '--rail-min', '']), /requires a number/);
  assert.throws(() => parseArgs(['node', 'cli.mjs', '--demo', 'hum', '--rail-max', '  ']), /requires a number/);
  assert.throws(() => parseArgs(['node', 'cli.mjs', '--demo']), /requires a value/);
  assert.throws(() => parseArgs(['node', 'cli.mjs', '--demo', 'invalid']), /Unknown demo kind/);
  assert.throws(() => parseArgs(['node', 'cli.mjs', '--file']), /requires a path/);
  assert.throws(() => parseArgs(['node', 'cli.mjs', '--demo', 'hum', '--lang', 'fr']), /Invalid --lang/);
  assert.throws(() => parseArgs(['node', 'cli.mjs', '--demo', 'hum', '--compare']), /requires a path/);
  assert.throws(() => parseArgs(['node', 'cli.mjs', '--demo', 'hum', '--compare-demo', 'nope']), /Unknown compare demo kind/);
  assert.throws(() => parseArgs(['node', 'cli.mjs', '--bogus']), /Unknown option/);
  assert.throws(() => parseArgs(['node', 'cli.mjs']), /Provide --demo/);

  // Formatting helpers
  assert.equal(fmtValueForEvidence({ id: 'E5', unit: 'gaps', value: 2 }), '2');
  assert.equal(fmtDelta('E5', 1.5), '1.500');
  assert.match(renderExplanationAscii(null), /no explanation/);
  assert.match(renderExplanationAscii({ status: 'not-requested' }), /not-requested/);
  assert.match(spectrumAscii({ ...analyze(demo('flat')), spectrum: [] }), /Spectrum: WITHHELD/);

  // Live explanation ASCII via runCli
  const outLive = [];
  const codeLive = await runCli(['node', 'cli.mjs', '--demo', 'hum', '--explain'], {
    stdout: (s) => outLive.push(s),
    stderr: () => {},
    explainFn: async () => ({
      status: 'live',
      provider: 'Fireworks',
      model: 'accounts/fireworks/models/muse-spark-open',
      summary: 'Strong 50 Hz component in E4.',
      evidenceIds: ['E4'],
      findingIds: ['hum'],
      uncertainty: 'Bench wiring unknown.',
      usage: { total_tokens: 150 },
      notice: 'Verify against measurements.',
    }),
  });
  assert.equal(codeLive, 0);
  assert.match(outLive.join('\n'), /Status\s*:\s*live \(Fireworks/);
  assert.match(outLive.join('\n'), /Usage\s*:/);

  // Unavailable explanation error catch in runCli
  const outUnavail = [];
  const codeUnavail = await runCli(['node', 'cli.mjs', '--demo', 'hum', '--explain'], {
    stdout: (s) => outUnavail.push(s),
    stderr: () => {},
    explainFn: async () => { throw new Error('Simulated provider outage'); },
  });
  assert.equal(codeUnavail, 0);
  assert.match(outUnavail.join('\n'), /Status\s*:\s*unavailable/);
  assert.match(outUnavail.join('\n'), /Simulated provider outage/);

  // Reference file read failure, CSV failure, and reference rail failure
  const errs = [];
  assert.equal(
    await runCli(['node', 'cli.mjs', '--demo', 'hum', '--compare', 'missing-ref.csv'], {
      stdout: () => {},
      stderr: (s) => errs.push(s),
      readText: async () => { throw new Error('ENOENT'); },
    }),
    1,
  );
  assert.match(errs.at(-1), /cannot read file/);

  assert.equal(
    await runCli(['node', 'cli.mjs', '--demo', 'hum', '--compare', 'bad-ref.csv'], {
      stdout: () => {},
      stderr: (s) => errs.push(s),
      readText: async () => 'bad_header\n0,1',
    }),
    1,
  );
  assert.match(errs.at(-1), /CSV error/);

  // Reference values out of ADC range when primary demo is flat (1.65V) on [1.5, 1.8] rails vs hum exceeding [1.5, 1.8]
  const humCsv = toCSV(demo('hum'));
  assert.equal(
    await runCli(['node', 'cli.mjs', '--demo', 'flat', '--rail-min', '1.5', '--rail-max', '1.8', '--compare', 'hum.csv'], {
      stdout: () => {},
      stderr: (s) => errs.push(s),
      readText: async () => humCsv,
    }),
    1,
  );
  assert.match(errs.at(-1), /Analyze error \(reference\)/);
});
