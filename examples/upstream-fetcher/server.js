// Reference implementation of the `http_fetcher` upstream contract.
//
// A starting point that shows the contract, not a hardened product: it fetches
// the target with plain `fetch`, follows redirects, and answers with the
// original bytes. It performs no address checks of its own. Node built-ins
// only; it imports nothing from the PullMD code base.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MAX_REQUEST_BYTES = 64 * 1024;
const REQUEST_ID_RE = /^[0-9a-f]{12}$/;
const KNOWN_FIELDS = new Set([
  'url', 'timeout_ms', 'request_id', 'wait_for', 'wait_timeout_ms', 'mobile', 'user_agent',
]);

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const isText = (v, max) => typeof v === 'string' && v.length >= 1 && v.length <= max;

// Hand-written check of the request contract; returns an error text or null.
function checkRequest(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 'body must be a JSON object';
  for (const key of Object.keys(body)) {
    if (!KNOWN_FIELDS.has(key)) return `unknown field "${key}"`;
  }
  if (!isText(body.url, 8192)) return 'url must be a string of 1 to 8192 characters';
  let target;
  try {
    target = new URL(body.url);
  } catch {
    return 'url is not a valid URL';
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return 'url must use http or https';
  if (!isInt(body.timeout_ms, 1, 60000)) return 'timeout_ms must be an integer from 1 to 60000';
  if (typeof body.request_id !== 'string' || !REQUEST_ID_RE.test(body.request_id)) {
    return 'request_id must be 12 lowercase hex characters';
  }
  if (body.wait_for !== undefined && !isText(body.wait_for, 1000)) return 'wait_for must be a string of 1 to 1000 characters';
  if (body.wait_timeout_ms !== undefined && !isInt(body.wait_timeout_ms, 0, 60000)) {
    return 'wait_timeout_ms must be an integer from 0 to 60000';
  }
  if (body.mobile !== undefined && typeof body.mobile !== 'boolean') return 'mobile must be a boolean';
  if (body.user_agent !== undefined && !isText(body.user_agent, 1000)) return 'user_agent must be a string of 1 to 1000 characters';
  return null;
}

function bearerMatches(header, token) {
  const expected = `Bearer ${token}`;
  const a = crypto.createHash('sha256').update(String(header ?? '')).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

async function readRequestBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

class TooLargeError extends Error {}

async function readTargetBody(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new TooLargeError();
  if (!response.body) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new TooLargeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The contract allows printable ASCII only, at most 255 characters.
function printable(value, max) {
  return String(value ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, max);
}

async function handleFetch(req, res, { fetch, token, maxBodyBytes }) {
  if (token && !bearerMatches(req.headers.authorization, token)) {
    return sendJson(res, 401, { error: 'unauthorized', retryable: false });
  }

  const raw = await readRequestBody(req);
  if (raw === null) return sendJson(res, 413, { error: 'request too large', retryable: false });
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return sendJson(res, 400, { error: 'request is not valid JSON', retryable: false });
  }
  const problem = checkRequest(body);
  if (problem) return sendJson(res, 400, { error: problem, retryable: false });

  // wait_for, wait_timeout_ms and mobile need a browser. A plain HTTP client
  // has nothing to do with them, so they are accepted and ignored.
  const headers = {};
  if (body.user_agent) headers['User-Agent'] = body.user_agent;

  let response;
  let bytes;
  try {
    response = await fetch(body.url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(body.timeout_ms),
    });
    bytes = await readTargetBody(response, maxBodyBytes);
  } catch (err) {
    if (err instanceof TooLargeError) {
      return sendJson(res, 413, { error: 'target body too large', retryable: false });
    }
    return sendJson(res, 502, { error: 'fetch failed', retryable: true });
  }

  return sendJson(res, 200, {
    status: response.status,
    final_url: response.url || body.url,
    content_type: printable(response.headers.get('content-type'), 255),
    body: bytes.toString('base64'),
    body_encoding: 'base64',
    engine: 'node-fetch',
  });
}

/**
 * @param {object} [opts]
 * @param {typeof fetch} [opts.fetch]   outbound fetch, injectable for tests
 * @param {string} [opts.token]         bearer token; empty means no auth
 * @param {number} [opts.maxBodyBytes]  largest target body accepted
 * @returns {http.Server}
 */
export function createFetcher({
  fetch = globalThis.fetch,
  token = process.env.UPSTREAM_TOKEN || '',
  maxBodyBytes = 10 * 1024 * 1024,
} = {}) {
  return http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && pathname === '/health') return sendJson(res, 200, { ok: true });
      if (req.method === 'POST' && pathname === '/fetch') {
        return await handleFetch(req, res, { fetch, token, maxBodyBytes });
      }
      return sendJson(res, 404, { error: 'not found', retryable: false });
    } catch {
      if (!res.headersSent) return sendJson(res, 500, { error: 'internal error', retryable: false });
      res.destroy();
    }
  });
}

/**
 * Why the service must not start, or null. Without a token it would accept
 * every caller, so that takes an explicit UPSTREAM_ALLOW_NO_TOKEN=1.
 * @param {object} [env]
 * @returns {string|null}
 */
export function startupProblem(env = process.env) {
  if (env.UPSTREAM_TOKEN || env.UPSTREAM_ALLOW_NO_TOKEN === '1') return null;
  return 'UPSTREAM_TOKEN is not set. Set it, or set UPSTREAM_ALLOW_NO_TOKEN=1 to accept every caller (only on a closed network).';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problem = startupProblem();
  if (problem) {
    console.error(`upstream-fetcher: ${problem}`);
    process.exit(1);
  }
  const port = Number(process.env.PORT) || 8080;
  createFetcher().listen(port, () => {
    console.log(`upstream-fetcher listening on port ${port}${process.env.UPSTREAM_TOKEN ? ' (token required)' : ' (no token set)'}`);
  });
}
