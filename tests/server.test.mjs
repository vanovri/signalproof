import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createSignalProofServer} from '../server.mjs';
import {demo} from '../engine.mjs';

test('real HTTP server enforces origin, body limit, private-file allowlist, and module delivery',async()=>{
  const server=createSignalProofServer();server.listen(0,'127.0.0.1');await once(server,'listening');
  const url=`http://127.0.0.1:${server.address().port}`;
  try{
    const blocked=await fetch(`${url}/api/analyze`,{method:'POST',headers:{Origin:'https://unrelated.example','Content-Type':'application/json'},body:JSON.stringify({rows:demo()})});
    assert.equal(blocked.status,403);
    const good=await fetch(`${url}/api/analyze`,{method:'POST',headers:{Origin:url,'Content-Type':'application/json'},body:JSON.stringify({rows:demo('hum')})});
    assert.equal(good.status,200);
    assert.equal((await good.json()).report.findings[0].id,'hum');
    const huge=await fetch(`${url}/api/analyze`,{method:'POST',body:JSON.stringify({extra:'x'.repeat(2_000_001)})});
    assert.equal(huge.status,413);
    for(const path of ['/.env','/api/analyze.mjs','/tests/engine.test.mjs'])assert.equal((await fetch(url+path)).status,404);
    const module=await fetch(`${url}/comparison.mjs`);
    assert.equal(module.status,200);
    assert.match(module.headers.get('content-type'),/javascript/);
    const page=await fetch(url);
    assert.match(page.headers.get('content-security-policy'),/connect-src 'self'/);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

import http from 'node:http';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {analyze} from '../engine.mjs';
import {validateExplanation} from '../api/analyze.mjs';

test('HTTP server enforces independent budgets, 429 headers, and loopback exemptions', async () => {
  const prevToken = process.env.SIGNALPROOF_ACCESS_TOKEN;
  const prevFw = process.env.FIREWORKS_API_KEY;
  const prevBt = process.env.BASETEN_API_KEY;
  const noNetwork = () => { throw new Error('Unexpected provider network call'); };
  delete process.env.SIGNALPROOF_ACCESS_TOKEN;
  delete process.env.FIREWORKS_API_KEY;
  delete process.env.BASETEN_API_KEY;
  const publicServer = createSignalProofServer('0.0.0.0', {fetchImpl: noNetwork});
  publicServer.listen(0, '127.0.0.1');
  await once(publicServer, 'listening');
  const url = `http://127.0.0.1:${publicServer.address().port}`;

  try {
    for (let i = 0; i < 120; i++) {
      const response = await fetch(`${url}/api/analyze`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Origin: url},
        body: JSON.stringify({rows: demo()}),
      });
      assert.equal(response.status, 200);
    }
    const blockedMeasurement = await fetch(`${url}/api/analyze`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Origin: url},
      body: JSON.stringify({rows: demo()}),
    });
    assert.equal(blockedMeasurement.status, 429);
    assert.ok(Number(blockedMeasurement.headers.get('retry-after')) > 0);
    assert.equal(blockedMeasurement.headers.get('cache-control'), 'no-store');

    const badExplain = await fetch(`${url}/api/analyze`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Origin: url},
      body: JSON.stringify({rows: demo(), explain: 1}),
    });
    assert.equal(badExplain.status, 400);

    process.env.SIGNALPROOF_ACCESS_TOKEN = 'test-http-owner';
    for (let i = 0; i < 6; i++) {
      const response = await fetch(`${url}/api/analyze`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: url,
          Authorization: 'Bearer test-http-owner',
        },
        body: JSON.stringify({rows: demo(), explain: true}),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).explanation.status, 'unconfigured');
    }
    const blockedExplanation = await fetch(`${url}/api/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: url,
        Authorization: 'Bearer test-http-owner',
      },
      body: JSON.stringify({rows: demo(), explain: true}),
    });
    assert.equal(blockedExplanation.status, 429);
    assert.ok(Number(blockedExplanation.headers.get('retry-after')) > 0);

    const second = createSignalProofServer('0.0.0.0', {fetchImpl: noNetwork});
    second.listen(0, '127.0.0.1');
    await once(second, 'listening');
    const secondUrl = `http://127.0.0.1:${second.address().port}`;
    try {
      const response = await fetch(`${secondUrl}/api/analyze`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Origin: secondUrl},
        body: JSON.stringify({rows: demo()}),
      });
      assert.equal(response.status, 200);
    } finally {
      second.closeAllConnections();
      await new Promise(resolve => second.close(resolve));
    }

    delete process.env.SIGNALPROOF_ACCESS_TOKEN;
    const loopback = createSignalProofServer('127.0.0.1', {fetchImpl: noNetwork});
    loopback.listen(0, '127.0.0.1');
    await once(loopback, 'listening');
    try {
      const loopbackUrl = `http://127.0.0.1:${loopback.address().port}`;
      for (let i = 0; i < 7; i++) {
        const response = await fetch(`${loopbackUrl}/api/analyze`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json', Origin: loopbackUrl},
          body: JSON.stringify({rows: demo(), explain: true}),
        });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).explanation.status, 'unconfigured');
      }

      process.env.SIGNALPROOF_ACCESS_TOKEN = 'test-loopback-budget-owner';
      for (let i = 0; i < 7; i++) {
        const response = await fetch(`${loopbackUrl}/api/analyze`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: loopbackUrl,
            Authorization: 'Bearer test-loopback-budget-owner',
          },
          body: JSON.stringify({rows: demo(), explain: true}),
        });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).explanation.status, 'unconfigured');
      }
    } finally {
      loopback.closeAllConnections();
      await new Promise(resolve => loopback.close(resolve));
    }
  } finally {
    if (prevToken === undefined) delete process.env.SIGNALPROOF_ACCESS_TOKEN;
    else process.env.SIGNALPROOF_ACCESS_TOKEN = prevToken;
    if (prevFw === undefined) delete process.env.FIREWORKS_API_KEY;
    else process.env.FIREWORKS_API_KEY = prevFw;
    if (prevBt === undefined) delete process.env.BASETEN_API_KEY;
    else process.env.BASETEN_API_KEY = prevBt;
    publicServer.closeAllConnections();
    await new Promise(resolve => publicServer.close(resolve));
  }
});

test('loopback server blocks DNS rebinding Host header, enforces configured token, and hardens null/CLI edge cases', async () => {
  const rep = analyze(demo());
  assert.throws(() => validateExplanation(null, rep), /Invalid model summary/);

  const prevToken = process.env.SIGNALPROOF_ACCESS_TOKEN;
  const server = createSignalProofServer('127.0.0.1');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  try {
    // 1. Forged Host header (DNS rebinding simulation) without Origin -> 403
    const rebindRes = await new Promise((resolve, reject) => {
      const payload = JSON.stringify({rows: demo(), explain: true});
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/analyze',
        method: 'POST',
        headers: {'Host': `rebind.attacker.example:${port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload)},
      }, res => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => resolve({status: res.statusCode, body: JSON.parse(data)}));
      });
      req.on('error', reject);
      req.end(payload);
    });
    assert.equal(rebindRes.status, 403);

    // 2. Loopback server with SIGNALPROOF_ACCESS_TOKEN set requires Bearer token for explain:true
    process.env.SIGNALPROOF_ACCESS_TOKEN = 'test-loopback-owner-secret';
    const noAuth = await fetch(`http://127.0.0.1:${port}/api/analyze`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({rows: demo(), explain: true}),
    });
    assert.equal(noAuth.status, 403);
  } finally {
    if (prevToken === undefined) delete process.env.SIGNALPROOF_ACCESS_TOKEN;
    else process.env.SIGNALPROOF_ACCESS_TOKEN = prevToken;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }

  // 3. CLI --compare exits 1 when sample counts are incompatible (SP-04)
  const dir = mkdtempSync(join(tmpdir(), 'sp-cli-'));
  try {
    const f1 = join(dir, 'short.csv');
    const f2 = join(dir, 'long.csv');
    const rows1 = demo().slice(0, 200);
    const rows2 = demo().slice(0, 400);
    writeFileSync(f1, 'time_s,value\n' + rows1.map(r => r.join(',')).join('\n'));
    writeFileSync(f2, 'time_s,value\n' + rows2.map(r => r.join(',')).join('\n'));
    const run = spawnSync(process.execPath, ['cli.mjs', '--file', f1, '--compare', f2], {cwd: process.cwd(), encoding: 'utf8'});
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Comparison error/i);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
