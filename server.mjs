// @ts-check
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, extname, sep } from 'node:path';
import { createRequestBudget, handle, MAX_REQUEST_BYTES } from './api/analyze.mjs';

/**
 * @typedef {import('node:http').IncomingMessage} IncomingMessage
 * @typedef {import('node:http').ServerResponse} ServerResponse
 * @typedef {import('node:http').Server} HttpServer
 *
 * @typedef {object} ServerOptions
 * @property {typeof fetch} [fetchImpl]
 * @property {(err: unknown) => void} [onError]
 */

const ROOT_DIR = fileURLToPath(new URL('.', import.meta.url));
const ROOT_PREFIX = ROOT_DIR.endsWith(sep) ? ROOT_DIR : ROOT_DIR + sep;
const DEFAULT_PORT = Number(process.env.PORT || 8789);
const DEFAULT_HOST = process.env.HOST || '127.0.0.1';
const MAX_LINGER_DRAIN_BYTES = 8_000_000;
const LINGER_TIMEOUT_MS = 250;

const LOOPBACK_HOST_PATTERN = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/i;

/** @type {ReadonlySet<string>} */
const LOOPBACK_BIND_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

/** @type {ReadonlySet<string>} */
const LOOPBACK_SOCKET_ADDRESSES = new Set(['127.0.0.1', '::ffff:127.0.0.1', '::1']);

/** @type {ReadonlySet<string>} */
export const ALLOWED_STATIC_FILES = new Set([
  'index.html',
  'style.css',
  'app.mjs',
  'engine.mjs',
  'comparison.mjs',
  'docs/verified_live_responses.json',
]);

/** @type {Readonly<Record<string, string>>} */
const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.csv': 'text/csv',
  '.json': 'application/json; charset=utf-8',
});

const CSP_HEADER = "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'";

/**
 * Validate whether an HTTP `Host` header strictly names a loopback host (`localhost`, `127.0.0.1`, `[::1]`)
 * with an optional valid TCP port (`1..65535`).
 *
 * @param {string | undefined} rawHostHeader
 * @returns {boolean}
 */
export function isLoopbackHostHeader(rawHostHeader) {
  if (typeof rawHostHeader !== 'string') return false;
  const trimmed = rawHostHeader.trim();
  if (!trimmed) return false;
  const match = LOOPBACK_HOST_PATTERN.exec(trimmed);
  if (!match) return false;
  if (match[1] !== undefined) {
    const portNum = Number(match[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return false;
    }
  }
  return true;
}

/**
 * Check whether an `Origin` header violates same-origin policy against `Host`.
 *
 * @param {string | undefined} originHeader
 * @param {string | undefined} hostHeader
 * @returns {boolean}
 */
export function isCrossOriginRequest(originHeader, hostHeader) {
  if (!originHeader) return false;
  if (!hostHeader) return true;
  return originHeader !== `http://${hostHeader}` && originHeader !== `https://${hostHeader}`;
}

/**
 * Resolve a GET request URL against the explicit static file allowlist.
 *
 * @param {string} rawUrl
 * @param {string} [rootDir=ROOT_DIR]
 * @returns {{ ok: true, filePath: string, contentType: string } | { ok: false, code: 400 | 404, error: string }}
 */
export function resolveStaticFile(rawUrl, rootDir = ROOT_DIR) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(rawUrl || '/', 'http://localhost').pathname);
  } catch {
    return { ok: false, code: 400, error: 'Malformed request URL.' };
  }

  const normalizedRoot = resolve(rootDir);
  const rootWithSep = normalizedRoot.endsWith(sep) ? normalizedRoot : normalizedRoot + sep;
  const target = resolve(normalizedRoot, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!target.startsWith(rootWithSep)) {
    return { ok: false, code: 404, error: 'Not found.' };
  }

  const rel = target.slice(rootWithSep.length).replaceAll('\\', '/');
  if (!ALLOWED_STATIC_FILES.has(rel)) {
    return { ok: false, code: 404, error: 'Not found.' };
  }

  return {
    ok: true,
    filePath: target,
    contentType: CONTENT_TYPES[extname(target)] || 'application/octet-stream',
  };
}

/**
 * Drain bounded trailing bytes and ensure keep-alive socket teardown after HTTP 413.
 *
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 */
/**
 * @param {ServerResponse} res
 * @param {number} code
 * @param {Record<string, unknown>} data
 * @param {Record<string, string>} [extraHeaders={}]
 */
function sendJson(res, code, data, extraHeaders = {}) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

/**
 * RFC 9112 §9.6 bounded lingering drain + HTTP 413 `Connection: close` response.
 * Drains modest trailing upload bytes (`<= 8 MB` within `250 ms`) at O(1) memory to prevent
 * TCP RST from clobbering the 413 response on Windows loopback, while forcibly destroying
 * stalled or flood streams once the response flushes.
 *
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @returns {Promise<void>}
 */
async function rejectPayloadTooLarge(req, res) {
  if (!req.readableEnded && !req.destroyed) {
    await new Promise((resolveDrain) => {
      let drainedBytes = 0;
      const finishDrain = () => {
        clearTimeout(timer);
        req.removeListener('data', onData);
        req.removeListener('end', finishDrain);
        req.removeListener('error', finishDrain);
        req.removeListener('close', finishDrain);
        resolveDrain(undefined);
      };
      /** @param {Buffer} chunk */
      const onData = (chunk) => {
        drainedBytes += chunk.length;
        if (drainedBytes > MAX_LINGER_DRAIN_BYTES) {
          req.pause();
          finishDrain();
        }
      };
      const timer = setTimeout(finishDrain, LINGER_TIMEOUT_MS);
      timer.unref();
      req.on('data', onData);
      req.once('end', finishDrain);
      req.once('error', finishDrain);
      req.once('close', finishDrain);
      req.resume();
    });
  }

  res.once('finish', () => {
    if (!req.readableEnded && !req.destroyed) {
      req.destroy();
    }
  });
  sendJson(res, 413, { error: 'Request exceeds 2 MB.' }, { Connection: 'close' });
}

/**
 * Stream and parse a bounded JSON request body (`<= 2 MB`), safely closing the socket on overflow.
 *
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @returns {Promise<{ ok: true, body: unknown } | { ok: false }>}
 */
async function readBoundedJsonBody(req, res) {
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_REQUEST_BYTES) {
    await rejectPayloadTooLarge(req, res);
    return { ok: false };
  }

  let size = 0;
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_REQUEST_BYTES) {
      chunks.length = 0;
      await rejectPayloadTooLarge(req, res);
      return { ok: false };
    }
    chunks.push(buf);
  }

  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return { ok: true, body: parsed };
  } catch {
    sendJson(res, 400, { error: 'Invalid JSON.' });
    return { ok: false };
  }
}

/**
 * Create the zero-dependency SignalProof HTTP server.
 *
 * @param {string} [listenHost=DEFAULT_HOST]
 * @param {ServerOptions} [options={}]
 * @returns {HttpServer}
 */
export function createSignalProofServer(listenHost = DEFAULT_HOST, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const onError = options.onError;
  const normalizedListenHost = String(listenHost || DEFAULT_HOST).trim().toLowerCase();
  const requestBudget = createRequestBudget();

  return createServer(async (req, res) => {
    try {
      if (req.url === '/api/analyze' && req.method === 'POST') {
        const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
        const loopbackHost = isLoopbackHostHeader(hostHeader);

        if (LOOPBACK_BIND_HOSTS.has(normalizedListenHost) && !loopbackHost) {
          sendJson(res, 403, { error: 'Invalid Host header for loopback server.' });
          return;
        }

        const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        if (isCrossOriginRequest(originHeader, hostHeader)) {
          sendJson(res, 403, { error: 'Cross-origin requests are disabled.' });
          return;
        }

        const payload = await readBoundedJsonBody(req, res);
        if (!payload.ok) {
          return;
        }

        const remoteAddr = req.socket?.remoteAddress || '';
        const local =
          LOOPBACK_BIND_HOSTS.has(normalizedListenHost) &&
          loopbackHost &&
          LOOPBACK_SOCKET_ADDRESSES.has(remoteAddr);

        const result = await handle(payload.body, req.headers, fetchImpl, local, requestBudget);
        const headers = result.code === 429 ? { 'Retry-After': String(result.retryAfter) } : undefined;
        sendJson(res, result.code, result.body, headers);
        return;
      }

      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Use GET or POST /api/analyze.' });
        return;
      }

      const resolved = resolveStaticFile(req.url || '/', ROOT_PREFIX);
      if (!resolved.ok) {
        sendJson(res, resolved.code, { error: resolved.error });
        return;
      }

      const content = await readFile(resolved.filePath);
      res.writeHead(200, {
        'Content-Type': resolved.contentType,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': CSP_HEADER,
      });
      res.end(content);
    } catch (err) {
      if (onError) {
        onError(err);
      }
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Server error.' });
      } else {
        res.end();
      }
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createSignalProofServer(DEFAULT_HOST).listen(DEFAULT_PORT, DEFAULT_HOST, () => {
    console.log(`SignalProof listening at http://${DEFAULT_HOST}:${DEFAULT_PORT}`);
  });
}
