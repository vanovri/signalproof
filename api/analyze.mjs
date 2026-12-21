// @ts-check
import { analyze } from '../engine.mjs';
import { timingSafeEqual } from 'node:crypto';

/**
 * @typedef {import('../engine.mjs').SignalReport} SignalReport
 * @typedef {import('../engine.mjs').SignalRow} SignalRow
 * @typedef {import('../engine.mjs').AnalyzeOptions} AnalyzeOptions
 *
 * @typedef {object} ProviderConfig
 * @property {'Fireworks' | 'Baseten'} provider
 * @property {string} url
 * @property {string} key
 * @property {string} model
 *
 * @typedef {object} ValidatedExplanation
 * @property {string} summary
 * @property {string[]} evidenceIds
 * @property {string[]} findingIds
 * @property {string} uncertainty
 *
 * @typedef {object} LiveExplanation
 * @property {'live'} status
 * @property {'Fireworks' | 'Baseten'} provider
 * @property {string} model
 * @property {string} summary
 * @property {string[]} evidenceIds
 * @property {string[]} findingIds
 * @property {string} uncertainty
 * @property {Record<string, unknown> | null} usage
 * @property {string} notice
 *
 * @typedef {object} FallbackExplanation
 * @property {'unconfigured' | 'unavailable' | 'not-requested'} status
 * @property {string} [message]
 *
 * @typedef {LiveExplanation | FallbackExplanation} ExplanationResult
 *
 * @typedef {object} AnalyzeRequestBody
 * @property {SignalRow[]} rows
 * @property {AnalyzeOptions} [options]
 * @property {boolean} [explain]
 * @property {'en' | 'id'} [language]
 *
 * @typedef {object} HandleSuccessBody
 * @property {SignalReport} report
 * @property {ExplanationResult} explanation
 *
 * @typedef {object} HandleErrorBody
 * @property {string} error
 *
 * @typedef {{ code: 200, body: HandleSuccessBody } | { code: 400 | 403, body: HandleErrorBody } | { code: 429, retryAfter: number, body: HandleErrorBody }} HandleResult
 *
 * @typedef {object} ServerlessRequest
 * @property {string} [method]
 * @property {Record<string, string | string[] | undefined>} [headers]
 * @property {unknown} [body]
 *
 * @typedef {object} ServerlessResponse
 * @property {(name: string, value: string) => void} setHeader
 * @property {(code: number) => ServerlessResponse} status
 * @property {(payload: unknown) => ServerlessResponse} json
 */

export const MAX_REQUEST_BYTES = 2_000_000;

const MAX_SUMMARY_CHARS = 1800;
const MAX_UNCERTAINTY_CHARS = 1200;
const MODEL_TIMEOUT_MS = 25_000;

// Instance-wide budgets also work behind proxies without trusting a forwarded IP.
// Owner-authorized explanations have a separate budget from public measurements.
/** @param {() => number} [clock] */
export function createRequestBudget(clock = () => performance.now()) {
  /** @type {number[]} */
  const measurements = [];
  /** @type {number[]} */
  const explanations = [];
  /** @param {boolean} isExplanation */
  return function retryAfter(isExplanation) {
    const times = isExplanation ? explanations : measurements;
    const now = clock();
    while (times.length && times[0] <= now - 60_000) times.shift();
    if (times.length >= (isExplanation ? 6 : 120)) {
      return Math.ceil((60_000 - (now - times[0])) / 1000);
    }
    times.push(now);
    return 0;
  };
}

const serverlessBudget = createRequestBudget();

/** @type {ReadonlySet<string>} */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** @type {ReadonlySet<string>} */
const VALID_LANGUAGES = new Set(['en', 'id']);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} err
 * @param {number} maxLen
 * @returns {string}
 */
function extractErrorMessage(err, maxLen) {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.slice(0, maxLen);
}

/**
 * Resolve the configured inference provider with Fireworks taking precedence over Baseten.
 *
 * @returns {ProviderConfig | null}
 */
export function resolveProvider() {
  if (process.env.FIREWORKS_API_KEY) {
    return {
      provider: 'Fireworks',
      url: 'https://api.fireworks.ai/inference/v1/chat/completions',
      key: process.env.FIREWORKS_API_KEY,
      model: process.env.FIREWORKS_MODEL || 'accounts/fireworks/models/muse-spark-open',
    };
  }
  if (process.env.BASETEN_API_KEY) {
    return {
      provider: 'Baseten',
      url: 'https://inference.baseten.co/v1/chat/completions',
      key: process.env.BASETEN_API_KEY,
      model: process.env.BASETEN_MODEL || 'meta-models/muse-spark-open-1026',
    };
  }
  return null;
}

/**
 * @param {Record<string, unknown>} obj
 */
function assertNoPrototypePollution(obj) {
  for (const key of FORBIDDEN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      throw new Error(`Prototype pollution key rejected: ${key}`);
    }
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error('Prototype pollution key rejected: __proto__');
  }
  if (Array.isArray(obj.evidenceIds) && obj.evidenceIds.some((id) => typeof id === 'string' && FORBIDDEN_KEYS.has(id))) {
    throw new Error('Prototype pollution key rejected.');
  }
  if (Array.isArray(obj.findingIds) && obj.findingIds.some((id) => typeof id === 'string' && FORBIDDEN_KEYS.has(id))) {
    throw new Error('Prototype pollution key rejected.');
  }
}

/**
 * @param {unknown} ids
 * @param {ReadonlySet<string>} allowedSet
 * @param {string} unknownMessage
 * @param {string} duplicateMessage
 * @returns {string[]}
 */
function validateIdReferenceList(ids, allowedSet, unknownMessage, duplicateMessage) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error(unknownMessage);
  }
  /** @type {Set<string>} */
  const seen = new Set();
  for (const item of ids) {
    if (typeof item !== 'string' || !allowedSet.has(item)) {
      throw new Error(unknownMessage);
    }
    if (seen.has(item)) {
      throw new Error(duplicateMessage);
    }
    seen.add(item);
  }
  return [...seen];
}

/**
 * Validate an untrusted LLM JSON explanation against the deterministic report ledger.
 *
 * @param {unknown} value
 * @param {SignalReport} report
 * @returns {ValidatedExplanation}
 */
export function validateExplanation(value, report) {
  if (!isPlainObject(value)) {
    throw new Error('Invalid model summary.');
  }
  if (!isPlainObject(report) || !Array.isArray(report.evidence) || !Array.isArray(report.findings)) {
    throw new Error('Valid signal report is required for explanation validation.');
  }

  assertNoPrototypePollution(value);

  if (typeof value.summary !== 'string' || !value.summary.trim() || value.summary.length > MAX_SUMMARY_CHARS) {
    throw new Error('Invalid model summary.');
  }

  const allowedEvidence = new Set(report.evidence.map((e) => e.id));
  const allowedFindings = new Set(report.findings.map((f) => f.id));

  const evidenceIds = validateIdReferenceList(
    value.evidenceIds,
    allowedEvidence,
    'Unknown evidence reference.',
    'Duplicate evidence reference.',
  );
  const findingIds = validateIdReferenceList(
    value.findingIds,
    allowedFindings,
    'Unknown finding reference.',
    'Duplicate finding reference.',
  );

  if (typeof value.uncertainty !== 'string' || !value.uncertainty.trim() || value.uncertainty.length > MAX_UNCERTAINTY_CHARS) {
    throw new Error('Missing uncertainty.');
  }

  return {
    summary: value.summary,
    evidenceIds,
    findingIds,
    uncertainty: value.uncertainty,
  };
}

/**
 * @param {string} language
 * @returns {string}
 */
function buildSystemPrompt(language) {
  const targetLang = language === 'id' ? 'Indonesian' : 'English';
  return `Explain this low-voltage bench-signal report in ${targetLang}. Keep internal reasoning concise and focused on the supplied numbers. Return JSON with summary (string), evidenceIds (array of supplied IDs), findingIds (array of supplied finding IDs), uncertainty (string). Refer to measured numbers and IDs. Do not invent readings, causes, diagnoses, tests already performed, or model confidence. Do not prescribe mains measurements, human-body experiments, or hardware control. Do not change the findings. Root cause is unknown. Raw data and personal identifiers are not provided.`;
}

/**
 * @param {string} raw
 * @returns {string}
 */
function stripMarkdownJsonFence(raw) {
  return raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
}

/**
 * Request an evidence-gated explanation for a deterministic `SignalReport`.
 *
 * @param {SignalReport} report
 * @param {'en' | 'id' | string} [language='en']
 * @param {typeof fetch} [requestFetch=fetch]
 * @returns {Promise<ExplanationResult>}
 */
export async function explain(report, language = 'en', requestFetch = fetch) {
  if (!isPlainObject(report) || !Array.isArray(report.evidence) || !Array.isArray(report.findings) || !Array.isArray(report.limits)) {
    throw new Error('Valid signal report is required.');
  }
  const cfg = resolveProvider();
  if (!cfg) {
    return {
      status: 'unconfigured',
      message: 'Measurements are local. Meta Muse Spark Open explanation needs a server-side Fireworks or Baseten API key.',
    };
  }

  const context = {
    findings: report.findings,
    evidence: report.evidence,
    limits: report.limits,
  };
  const prompt = buildSystemPrompt(language);

  const response = await requestFetch(cfg.url, {
    method: 'POST',
    signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${cfg.key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0,
      max_tokens: 4096,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: prompt },
        { role: 'user', content: JSON.stringify(context) },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`${cfg.provider} returned HTTP ${response.status}. Check model availability and account credits.`);
  }

  const body = /** @type {{ choices?: Array<{ finish_reason?: string, message?: { content?: string } }>, usage?: Record<string, unknown> }} */ (
    await response.json()
  );
  const firstChoice = body.choices?.[0];
  if (firstChoice?.finish_reason !== 'stop') {
    throw new Error('Model output was incomplete.');
  }

  const rawContent = stripMarkdownJsonFence(String(firstChoice.message?.content || ''));
  const validated = validateExplanation(JSON.parse(rawContent), report);

  return {
    status: 'live',
    provider: cfg.provider,
    model: cfg.model,
    ...validated,
    usage: body.usage ?? null,
    notice: 'Evidence IDs are validated. Text can still be wrong. Verify against the measurements.',
  };
}

/**
 * @param {Record<string, string | string[] | undefined>} headers
 * @param {boolean} local
 * @returns {boolean}
 */
function hasOwnerAccess(headers, local) {
  // Public deployments (and loopback servers when SIGNALPROOF_ACCESS_TOKEN is set) require the owner token before DSP/API work.
  const secret = process.env.SIGNALPROOF_ACCESS_TOKEN;
  if (local && !secret) {
    return true;
  }
  if (!secret) {
    return false;
  }
  const rawAuth = Array.isArray(headers.authorization) ? headers.authorization[0] : headers.authorization;
  const auth = String(rawAuth || '').replace(/^Bearer /, '');
  const authBuf = Buffer.from(auth);
  const secretBuf = Buffer.from(secret);
  if (authBuf.byteLength !== secretBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(authBuf, secretBuf);
}

/**
 * Server-side handler recomputing deterministic measurements and optionally attaching a validated explanation.
 *
 * @param {unknown} body
 * @param {Record<string, string | string[] | undefined>} [headers={}]
 * @param {typeof fetch} [requestFetch=fetch]
 * @param {boolean} [local=false]
 * @param {ReturnType<typeof createRequestBudget>} [budget]
 * @returns {Promise<HandleResult>}
 */
export async function handle(body, headers = {}, requestFetch = fetch, local = false, budget) {
  try {
    if (!isPlainObject(body)) {
      throw new Error('Send a JSON object.');
    }
    if (body.language !== undefined && (typeof body.language !== 'string' || !VALID_LANGUAGES.has(body.language))) {
      throw new Error('Language must be en or id.');
    }
    if (body.options !== undefined && !isPlainObject(body.options)) {
      throw new Error('Options must be a JSON object.');
    }
    if (body.explain !== undefined && typeof body.explain !== 'boolean') {
      throw new Error('Explain must be a boolean.');
    }

    if (body.explain) {
      if (!hasOwnerAccess(headers, local)) {
        return {
          code: 403,
          body: { error: 'Model access requires the owner access token. Local measurements remain available.' },
        };
      }
    }

    if (!local && budget) {
      const retryAfter = budget(body.explain === true);
      if (retryAfter) return { code: 429, retryAfter, body: { error: 'Too many requests. Try again later.' } };
    }
    const rows = /** @type {SignalRow[]} */ (body.rows);
    const options = /** @type {AnalyzeOptions | undefined} */ (body.options);
    const report = analyze(rows, options);

    if (!body.explain) {
      return {
        code: 200,
        body: { report, explanation: { status: 'not-requested' } },
      };
    }

    /** @type {ExplanationResult} */
    let explanation;
    try {
      const lang = typeof body.language === 'string' ? body.language : 'en';
      explanation = await explain(report, lang, requestFetch);
    } catch (err) {
      explanation = {
        status: 'unavailable',
        message: err instanceof SyntaxError ? 'Model returned invalid JSON.' : extractErrorMessage(err, 200),
      };
    }
    return { code: 200, body: { report, explanation } };
  } catch (err) {
    return { code: 400, body: { error: extractErrorMessage(err, 250) } };
  }
}

/**
 * Default serverless HTTP entry point with pre-parse byte-length DoS protection.
 *
 * @param {ServerlessRequest} req
 * @param {ServerlessResponse} res
 * @returns {Promise<ServerlessResponse>}
 */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Use POST.' });
  }

  const rawContentLength = Array.isArray(req.headers?.['content-length'])
    ? req.headers['content-length'][0]
    : req.headers?.['content-length'];
  if (rawContentLength !== undefined && Number(rawContentLength) > MAX_REQUEST_BYTES) {
    return res.status(413).json({ error: 'Request exceeds 2 MB.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    if (Buffer.byteLength(body, 'utf8') > MAX_REQUEST_BYTES) {
      return res.status(413).json({ error: 'Request exceeds 2 MB.' });
    }
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: 'Invalid JSON.' });
    }
  } else if (Buffer.isBuffer(body)) {
    if (body.byteLength > MAX_REQUEST_BYTES) {
      return res.status(413).json({ error: 'Request exceeds 2 MB.' });
    }
    try {
      body = JSON.parse(body.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'Invalid JSON.' });
    }
  } else if (Buffer.byteLength(JSON.stringify(body ?? null), 'utf8') > MAX_REQUEST_BYTES) {
    return res.status(413).json({ error: 'Request exceeds 2 MB.' });
  }

  const result = await handle(body, req.headers ?? {}, fetch, false, serverlessBudget);
  if (result.code === 429) res.setHeader('Retry-After', String(result.retryAfter));
  return res.status(result.code).json(result.body);
}
