import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { analyze, demo } from '../engine.mjs';
import handler, { explain, handle, validateExplanation } from '../api/analyze.mjs';
import { createSignalProofServer } from '../server.mjs';

function mockRes() {
  const state = { statusCode: 200, headers: {}, jsonBody: undefined };
  return {
    state,
    setHeader(k, v) { state.headers[k.toLowerCase()] = v; },
    status(code) { state.statusCode = code; return this; },
    json(payload) { state.jsonBody = payload; return this; },
  };
}

function runCLI(args) {
  const r = spawnSync(process.execPath, ['cli.mjs', ...args], { encoding: 'utf8', timeout: 20000 });
  return { stdout: r.stdout || '', stderr: r.stderr || '', status: r.status };
}

test('serverless default handler enforces POST, Cache-Control, JSON parsing, and 2 MB limit', async () => {
  // 1. Non-POST rejected with 405
  const rGet = mockRes();
  await handler({ method: 'GET', headers: {}, body: null }, rGet);
  assert.equal(rGet.state.statusCode, 405);
  assert.equal(rGet.state.headers['cache-control'], 'no-store');
  assert.match(rGet.state.jsonBody.error, /Use POST/);

  // 2. Malformed JSON string body rejected with 400
  const rBad = mockRes();
  await handler({ method: 'POST', headers: {}, body: '{not-valid-json' }, rBad);
  assert.equal(rBad.state.statusCode, 400);
  assert.equal(rBad.state.jsonBody.error, 'Invalid JSON.');

  // 3. Oversized > 2 MB body rejected with 413
  const rBig = mockRes();
  await handler({ method: 'POST', headers: {}, body: { rows: demo('healthy'), pad: 'a'.repeat(2_000_010) } }, rBig);
  assert.equal(rBig.state.statusCode, 413);
  assert.match(rBig.state.jsonBody.error, /exceeds 2 MB/);

  // 4. Valid stringified JSON body succeeds with 200 and deterministic report
  const rOk = mockRes();
  await handler({ method: 'POST', headers: {}, body: JSON.stringify({ rows: demo('hum') }) }, rOk);
  assert.equal(rOk.state.statusCode, 200);
  assert.equal(rOk.state.jsonBody.explanation.status, 'not-requested');
  assert.equal(rOk.state.jsonBody.report.findings[0].id, 'hum');
});

test('validateExplanation enforces summary/uncertainty length caps and non-empty ID arrays', () => {
  const report = analyze(demo('hum'));
  const base = {
    summary: '48-52 Hz band share is elevated (E4).',
    evidenceIds: ['E4'],
    findingIds: ['hum'],
    uncertainty: 'Root cause is unknown from voltage trace alone.',
  };
  assert.deepEqual(validateExplanation(base, report), base);

  assert.throws(() => validateExplanation({ ...base, summary: '   ' }, report), /Invalid model summary/);
  assert.throws(() => validateExplanation({ ...base, summary: 'x'.repeat(1801) }, report), /Invalid model summary/);
  assert.throws(() => validateExplanation({ ...base, uncertainty: '   ' }, report), /Missing uncertainty/);
  assert.throws(() => validateExplanation({ ...base, uncertainty: 'u'.repeat(1201) }, report), /Missing uncertainty/);
  assert.throws(() => validateExplanation({ ...base, evidenceIds: [] }, report), /Unknown evidence/);
  assert.throws(() => validateExplanation({ ...base, findingIds: [] }, report), /Unknown finding/);
});

test('explain rejects truncated finish_reason !== stop while handle preserves deterministic report', async () => {
  const savedFw = process.env.FIREWORKS_API_KEY;
  const savedBt = process.env.BASETEN_API_KEY;
  process.env.FIREWORKS_API_KEY = 'test-fake-key-only';
  delete process.env.BASETEN_API_KEY;
  try {
    const report = analyze(demo('hum'));
    const truncatedFetch = async () => ({
      ok: true,
      json: async () => ({
        choices: [{
          finish_reason: 'length',
          message: { content: JSON.stringify({ summary: 'Cut off', evidenceIds: ['E4'], findingIds: ['hum'], uncertainty: 'Unknown' }) },
        }],
      }),
    });
    await assert.rejects(() => explain(report, 'en', truncatedFetch), /Model output was incomplete/);

    const res = await handle({ rows: demo('hum'), explain: true }, {}, truncatedFetch, true);
    assert.equal(res.code, 200);
    assert.equal(res.body.explanation.status, 'unavailable');
    assert.match(res.body.explanation.message, /incomplete/);
    assert.equal(res.body.report.findings[0].id, 'hum');
  } finally {
    if (savedFw === undefined) delete process.env.FIREWORKS_API_KEY; else process.env.FIREWORKS_API_KEY = savedFw;
    if (savedBt === undefined) delete process.env.BASETEN_API_KEY; else process.env.BASETEN_API_KEY = savedBt;
  }
});

test('loopback HTTP server rejects unsupported methods, invalid JSON, and encoded path traversal', async () => {
  const server = createSignalProofServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    // Unsupported HTTP verbs -> 405
    const putRes = await fetch(`${url}/index.html`, { method: 'PUT' });
    assert.equal(putRes.status, 405);
    const getApiRes = await fetch(`${url}/api/analyze`, { method: 'GET' });
    assert.equal(getApiRes.status, 404);

    // Malformed JSON POST -> 400
    const badJson = await fetch(`${url}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"rows": [broken',
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error, 'Invalid JSON.');

    // Encoded traversal & non-allowlisted repo docs -> 404
    for (const p of ['/%2e%2e/package.json', '/docs/benchmark_audit.json', '/modal_app.py']) {
      const r = await fetch(url + p);
      assert.equal(r.status, 404, `expected 404 for ${p}`);
    }

    // Allowlisted recorded responses JSON -> 200 with nosniff
    const rec = await fetch(`${url}/docs/verified_live_responses.json`);
    assert.equal(rec.status, 200);
    assert.equal(rec.headers.get('x-content-type-options'), 'nosniff');
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('cli.mjs validates mutually exclusive flags, --help, and unconfigured --explain without network', () => {
  const help = runCLI(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);

  const both = runCLI(['--demo', 'hum', '--file', 'samples/hum.csv']);
  assert.equal(both.status, 1);
  assert.match(both.stderr, /not both/);

  const bothCmp = runCLI(['--demo', 'hum', '--compare', 'samples/healthy.csv', '--compare-demo', 'healthy']);
  assert.equal(bothCmp.status, 1);
  assert.match(bothCmp.stderr, /not both/);

  const badFs = runCLI(['--demo', 'hum', '--fs', '-10']);
  assert.equal(badFs.status, 1);
  assert.match(badFs.stderr, /Invalid --fs/);

  // Run --explain with stripped API keys in child env -> must report 'unconfigured' offline
  const cleanEnv = { ...process.env };
  delete cleanEnv.FIREWORKS_API_KEY;
  delete cleanEnv.BASETEN_API_KEY;
  const offlineExplain = spawnSync(process.execPath, ['cli.mjs', '--demo', 'hum', '--explain', '--json'], {
    encoding: 'utf8',
    env: cleanEnv,
    timeout: 15000,
  });
  assert.equal(offlineExplain.status, 0);
  const parsed = JSON.parse(offlineExplain.stdout);
  assert.equal(parsed.explanation.status, 'unconfigured');
  assert.equal(parsed.report.findings[0].id, 'hum');
});
