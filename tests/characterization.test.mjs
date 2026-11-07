import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { analyze, demo, parseCSV, toCSV, spectrum, LIMIT } from '../engine.mjs';
import { compareReports } from '../comparison.mjs';
import handler, { resolveProvider, validateExplanation, explain, handle } from '../api/analyze.mjs';
import { createSignalProofServer } from '../server.mjs';

function mockServerlessRes() {
  const state = { statusCode: 200, headers: {}, jsonBody: undefined };
  return {
    state,
    setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
    status(code) { state.statusCode = code; return this; },
    json(payload) { state.jsonBody = payload; return this; },
  };
}

test('characterization: parseCSV boundary conditions (empty, header-only, under-64, extra columns, non-string)', () => {
  assert.throws(() => parseCSV(null), /CSV must be text/);
  assert.throws(() => parseCSV(undefined), /CSV must be text/);
  assert.throws(() => parseCSV(12345), /CSV must be text/);
  assert.throws(() => parseCSV(''), /exact CSV header/);
  assert.throws(() => parseCSV('   \n  '), /exact CSV header/);
  assert.throws(() => parseCSV('time_s,value'), /Use 64 to 32768 samples/);

  const rows63 = Array.from({ length: 63 }, (_, i) => `${i * 0.004},1.65`).join('\n');
  assert.throws(() => parseCSV(`time_s,value\n${rows63}`), /Use 64 to 32768 samples/);

  const rows64 = Array.from({ length: 64 }, (_, i) => `${i * 0.004},1.65`).join('\n');
  assert.equal(parseCSV(`time_s,value\n${rows64}`).length, 64);

  const extraCol = `time_s,value\n0,1.65,99\n${rows63}`;
  assert.throws(() => parseCSV(extraCol), /Invalid CSV row 2/);

  const singleCol = `time_s,value\n0\n${rows63}`;
  assert.throws(() => parseCSV(singleCol), /Invalid CSV row 2/);
});

test('characterization: demo presets, options validation, and deterministic sample generation', () => {
  for (const kind of ['healthy', 'hum', 'clipping', 'gaps', 'flat']) {
    const rows = demo(kind, { fs: 250, n: 1000, amplitude: 0.32 });
    assert.ok(Array.isArray(rows));
    assert.equal(rows.length, kind === 'gaps' ? 970 : 1000);
    assert.ok(rows.every((r) => r.length === 2 && Number.isFinite(r[0]) && Number.isFinite(r[1])));
  }
  assert.throws(() => demo('unknown-preset'), /Unknown demo/);
  assert.throws(() => demo('healthy', { fs: 0 }), /sample rate|fs/i);
  assert.throws(() => demo('healthy', { fs: -250 }), /sample rate|fs/i);
  assert.throws(() => demo('healthy', { fs: NaN }), /sample rate|fs/i);
  assert.throws(() => demo('healthy', { n: 0 }), /sample count|n/i);
  assert.throws(() => demo('healthy', { amplitude: NaN }), /amplitude/i);
});

test('characterization: spectrum rejects single-sample, empty, non-finite values, and invalid fs without NaN bins', () => {
  assert.throws(() => spectrum([], 250), /at least 2|samples/i);
  assert.throws(() => spectrum([1.65], 250), /at least 2|samples/i);
  assert.throws(() => spectrum([1.0, NaN, 2.0, 3.0], 250), /finite/i);
  assert.throws(() => spectrum([1.0, Infinity, 2.0, 3.0], 250), /finite/i);
  assert.throws(() => spectrum([1.0, true, 2.0, 3.0], 250), /finite/i);
  assert.throws(() => spectrum([1.0, 2.0, 3.0, 4.0], 0), /sample rate|fs/i);
  assert.throws(() => spectrum([1.0, 2.0, 3.0, 4.0], -100), /sample rate|fs/i);
  assert.throws(() => spectrum([1.0, 2.0, 3.0, 4.0], NaN), /sample rate|fs/i);

  // Minimum valid 2-sample FFT produces finite non-NaN power bins
  const two = spectrum([1.0, -1.0], 250);
  assert.equal(two.n, 2);
  assert.equal(two.bins.length, 2);
  assert.ok(two.bins.every((b) => Number.isFinite(b.hz) && Number.isFinite(b.power)));
});

test('characterization: spectrum handles maximum 32768-sample capture accurately and fast', () => {
  const fs = 1024;
  const values = Array.from({ length: LIMIT }, (_, i) => 1.65 + 0.5 * Math.sin((2 * Math.PI * 50 * i) / fs));
  const res = spectrum(values, fs);
  assert.equal(res.n, LIMIT);
  assert.equal(res.bins.length, LIMIT / 2 + 1);
  assert.equal(res.resolutionHz, fs / LIMIT);
  let peak = res.bins[0];
  for (const b of res.bins) {
    if (b.power > peak.power) peak = b;
  }
  assert.equal(peak.hz, 50);
});

test('characterization: analyze rejects null/boolean/NaN/Infinity traps and validates 1% rail margin', () => {
  assert.throws(() => analyze(null), /Use 64 to/);
  assert.throws(() => analyze('not-an-array'), /Use 64 to/);
  assert.throws(() => analyze(demo(), { railMin: false, railMax: 3.3 }), /Declare finite ADC rails/);
  assert.throws(() => analyze(demo(), { railMin: 0, railMax: true }), /Declare finite ADC rails/);
  assert.throws(() => analyze(demo(), { railMin: NaN, railMax: 3.3 }), /Declare finite ADC rails/);

  const base = demo('healthy');
  const nullRow = base.map((r, i) => (i === 10 ? [r[0], null] : r));
  assert.throws(() => analyze(nullRow), /finite numeric/);

  const infTime = base.map((r, i) => (i === base.length - 1 ? [Infinity, 1.65] : r));
  assert.throws(() => analyze(infTime), /finite numeric/);

  // 1% tolerance outside [railMin, railMax] is accepted; >1% is rejected
  const withinMargin = demo('flat').map(([t]) => [t, -0.032]); // -0.032 >= -0.033 (-1% of 3.3V)
  assert.doesNotThrow(() => analyze(withinMargin, { railMin: 0, railMax: 3.3 }));

  const beyondMargin = demo('flat').map(([t]) => [t, -0.034]); // -0.034 < -0.033
  assert.throws(() => analyze(beyondMargin, { railMin: 0, railMax: 3.3 }), /Values exceed declared ADC range/);

  // toCSV rejects non-array or non-finite rows
  assert.throws(() => toCSV(null), /rows/i);
  assert.throws(() => toCSV([[0, NaN]]), /finite/i);
});

test('characterization: compareReports validates report contracts and relative fs tolerance', () => {
  const ref = analyze(demo('healthy'));
  const cur = analyze(demo('hum'));

  assert.throws(() => compareReports(null, cur), /report/i);
  assert.throws(() => compareReports(ref, undefined), /report/i);
  assert.throws(() => compareReports({ ...ref, fs: NaN }, cur), /report|sample rates/i);

  // Within 1e-6 relative sample-rate tolerance passes
  const slightDrift = { ...cur, fs: ref.fs * (1 + 5e-7) };
  const cmp = compareReports(ref, slightDrift);
  assert.deepEqual(cmp.added, ['hum']);
  assert.deepEqual(cmp.cleared, []);
});

test('characterization: resolveProvider precedence, custom model env overrides, and handle edge cases', async () => {
  const saved = {
    fwKey: process.env.FIREWORKS_API_KEY,
    fwModel: process.env.FIREWORKS_MODEL,
    btKey: process.env.BASETEN_API_KEY,
    btModel: process.env.BASETEN_MODEL,
  };
  try {
    process.env.FIREWORKS_API_KEY = 'fw-key';
    process.env.FIREWORKS_MODEL = 'custom/fw-model';
    process.env.BASETEN_API_KEY = 'bt-key';
    process.env.BASETEN_MODEL = 'custom/bt-model';

    const fw = resolveProvider();
    assert.equal(fw.provider, 'Fireworks');
    assert.equal(fw.model, 'custom/fw-model');

    delete process.env.FIREWORKS_API_KEY;
    const bt = resolveProvider();
    assert.equal(bt.provider, 'Baseten');
    assert.equal(bt.model, 'custom/bt-model');

    delete process.env.BASETEN_API_KEY;
    assert.equal(resolveProvider(), null);

    // Non-object options or array body rejected cleanly with 400
    assert.equal((await handle([])).code, 400);
    assert.equal((await handle({ rows: demo(), options: 'invalid' })).code, 400);
    assert.equal((await handle({ rows: demo(), options: [] })).code, 400);
  } finally {
    if (saved.fwKey === undefined) delete process.env.FIREWORKS_API_KEY; else process.env.FIREWORKS_API_KEY = saved.fwKey;
    if (saved.fwModel === undefined) delete process.env.FIREWORKS_MODEL; else process.env.FIREWORKS_MODEL = saved.fwModel;
    if (saved.btKey === undefined) delete process.env.BASETEN_API_KEY; else process.env.BASETEN_API_KEY = saved.btKey;
    if (saved.btModel === undefined) delete process.env.BASETEN_MODEL; else process.env.BASETEN_MODEL = saved.btModel;
  }
});

test('characterization: serverless handler rejects oversized raw string and Content-Length BEFORE JSON.parse', async () => {
  // 2.5 MB invalid JSON string: must return 413 (size guard before JSON.parse), NOT 400 Invalid JSON!
  const oversizedInvalidJson = '{"rows":[' + 'x'.repeat(2_100_000);
  const rStr = mockServerlessRes();
  await handler({ method: 'POST', headers: {}, body: oversizedInvalidJson }, rStr);
  assert.equal(rStr.state.statusCode, 413);
  assert.match(rStr.state.jsonBody.error, /exceeds 2 MB/);

  // Content-Length header over 2 MB rejected immediately with 413
  const rLen = mockServerlessRes();
  await handler({ method: 'POST', headers: { 'content-length': '2500000' }, body: '{}' }, rLen);
  assert.equal(rLen.state.statusCode, 413);
});

test('characterization: server enforces strict Host allowlist against IPv6/port spoofing and closes socket on 413', async () => {
  const server = createSignalProofServer('127.0.0.1');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

  try {
    // 1. Spoofed Host headers (including [::1].attacker.tld and malformed port) must all return 403
    const spoofedHosts = [
      'evil.com',
      '127.0.0.1.attacker.tld',
      `127.0.0.1.attacker.tld:${port}`,
      '[::1].attacker.tld',
      `[::1].attacker.tld:${port}`,
      'localhost:evil:80',
      'localhost:99999',
    ];
    for (const badHost of spoofedHosts) {
      const payload = JSON.stringify({ rows: demo('healthy') });
      const res = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port,
          path: '/api/analyze',
          method: 'POST',
          headers: {
            Host: badHost,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        }, (r) => {
          let data = '';
          r.on('data', (c) => { data += c; });
          r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(data) }));
        });
        req.on('error', reject);
        req.end(payload);
      });
      assert.equal(res.status, 403, `Expected 403 for spoofed Host: ${badHost}`);
    }

    // 2. Oversized 2.5 MB upload over keepAlive agent returns 413 with Connection: close and allows clean follow-up GET
    const bigPayload = Buffer.alloc(2_300_000, 0x61);
    const r413 = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        agent,
        path: '/api/analyze',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Type': 'application/json',
          'Content-Length': bigPayload.byteLength,
        },
      }, (r) => {
        let data = '';
        r.on('data', (c) => { data += c; });
        r.on('end', () => resolve({ status: r.statusCode, connection: r.headers.connection, body: JSON.parse(data) }));
      });
      req.on('error', reject);
      req.end(bigPayload);
    });
    assert.equal(r413.status, 413);
    assert.equal(r413.connection, 'close');

    // Follow-up request via same keepAlive agent must succeed without HTTP parser desynchronization
    const followUp = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        agent,
        path: '/style.css',
        method: 'GET',
      }, (r) => {
        r.resume();
        r.on('end', () => resolve(r.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(followUp, 200);
  } finally {
    agent.destroy();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('characterization: modal_app.py packages all static assets required by server.mjs', () => {
  const modalSrc = readFileSync(new URL('../modal_app.py', import.meta.url), 'utf8');
  for (const requiredFile of [
    'server.mjs',
    'engine.mjs',
    'comparison.mjs',
    'app.mjs',
    'index.html',
    'style.css',
    'api/analyze.mjs',
    'docs/verified_live_responses.json',
  ]) {
    assert.ok(modalSrc.includes(`"${requiredFile}"`), `modal_app.py missing ${requiredFile}`);
  }
});

test('characterization: cli.mjs handles missing files, malformed CSVs, rail errors, and unconfigured ASCII explain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-char-'));
  try {
    const missing = spawnSync(process.execPath, ['cli.mjs', '--file', join(dir, 'nope.csv')], { encoding: 'utf8' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /cannot read file/);

    const badCsvPath = join(dir, 'bad.csv');
    writeFileSync(badCsvPath, 'wrong_header\n1,2\n');
    const badCsv = spawnSync(process.execPath, ['cli.mjs', '--file', badCsvPath], { encoding: 'utf8' });
    assert.equal(badCsv.status, 1);
    assert.match(badCsv.stderr, /CSV error/);

    const badRails = spawnSync(process.execPath, ['cli.mjs', '--demo', 'healthy', '--rail-min', '5', '--rail-max', '1'], { encoding: 'utf8' });
    assert.equal(badRails.status, 1);
    assert.match(badRails.stderr, /Analyze error/);

    const cleanEnv = { ...process.env };
    delete cleanEnv.FIREWORKS_API_KEY;
    delete cleanEnv.BASETEN_API_KEY;
    const asciiExplain = spawnSync(process.execPath, ['cli.mjs', '--demo', 'hum', '--explain'], {
      encoding: 'utf8',
      env: cleanEnv,
    });
    assert.equal(asciiExplain.status, 0);
    assert.match(asciiExplain.stdout, /Meta Muse Spark Open Explanation:/);
    assert.match(asciiExplain.stdout, /Status\s*:\s*unconfigured/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
