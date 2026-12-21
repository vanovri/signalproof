import {test} from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/analyze.mjs';
import {demo} from '../engine.mjs';

function mockResponse() {
  const headers = {};
  return {
    headers,
    code: 200,
    setHeader(name, value) { headers[name.toLowerCase()] = value; },
    status(code) { this.code = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
}

test('serverless handler enforces independent 120/min measurement and 6/min owner budgets', async () => {
  const prevToken = process.env.SIGNALPROOF_ACCESS_TOKEN;
  const prevFw = process.env.FIREWORKS_API_KEY;
  const prevBt = process.env.BASETEN_API_KEY;
  delete process.env.SIGNALPROOF_ACCESS_TOKEN;
  delete process.env.FIREWORKS_API_KEY;
  delete process.env.BASETEN_API_KEY;
  try {
    for (let i = 0; i < 120; i++) {
      const response = mockResponse();
      await handler({method: 'POST', headers: {}, body: {rows: demo()}}, response);
      assert.equal(response.code, 200);
    }
    const blockedMeasurement = mockResponse();
    await handler({method: 'POST', headers: {}, body: {rows: demo()}}, blockedMeasurement);
    assert.equal(blockedMeasurement.code, 429);
    assert.ok(Number(blockedMeasurement.headers['retry-after']) > 0);

    process.env.SIGNALPROOF_ACCESS_TOKEN = 'test-serverless-owner';
    const ownerHeaders = {authorization: 'Bearer test-serverless-owner'};
    for (let i = 0; i < 6; i++) {
      const response = mockResponse();
      await handler({method: 'POST', headers: ownerHeaders, body: {rows: demo(), explain: true}}, response);
      assert.equal(response.code, 200);
      assert.equal(response.payload.explanation.status, 'unconfigured');
    }
    const blockedExplanation = mockResponse();
    await handler({method: 'POST', headers: ownerHeaders, body: {rows: demo(), explain: true}}, blockedExplanation);
    assert.equal(blockedExplanation.code, 429);
    assert.ok(Number(blockedExplanation.headers['retry-after']) > 0);
  } finally {
    if (prevToken === undefined) delete process.env.SIGNALPROOF_ACCESS_TOKEN;
    else process.env.SIGNALPROOF_ACCESS_TOKEN = prevToken;
    if (prevFw === undefined) delete process.env.FIREWORKS_API_KEY;
    else process.env.FIREWORKS_API_KEY = prevFw;
    if (prevBt === undefined) delete process.env.BASETEN_API_KEY;
    else process.env.BASETEN_API_KEY = prevBt;
  }
});
