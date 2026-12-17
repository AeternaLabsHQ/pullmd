import crypto from 'node:crypto';
import { z } from 'zod';
import { readBodyCapped, ResponseTooLargeError } from './fetch-body.js';
import { UpstreamError, LimiterTimeoutError } from './upstreams.js';

/**
 * Contract of the `http_fetcher` upstream type: one POST with a small JSON
 * request, one JSON answer carrying the fetched body. The three schemas below
 * are exported as JSON Schema (scripts/gen-upstream-schema.js), so every
 * constraint is a plain min/max/regex/enum: no .refine(), no regex flags.
 */

export const TOTAL_DEADLINE_MS = 90_000;
const ERROR_TEXT_LIMIT = 200;
const ENVELOPE_SLACK_BYTES = 65_536;
const ENGINE_RE = /^[A-Za-z0-9._ -]{1,64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export const UpstreamRequestSchema = z.strictObject({
  url:             z.string().min(1).max(8192),
  timeout_ms:      z.number().int().min(1).max(60000),
  request_id:      z.string().regex(/^[0-9a-f]{12}$/),
  wait_for:        z.string().min(1).max(1000).optional(),
  wait_timeout_ms: z.number().int().min(0).max(60000).optional(),
  mobile:          z.boolean().optional(),
  user_agent:      z.string().min(1).max(1000).optional(),
});

export const UpstreamResponseSchema = z.looseObject({
  status:        z.number().int().min(100).max(599),
  final_url:     z.string().max(8192).regex(/^https?:\/\/[^\s]+$/),
  content_type:  z.string().max(255).regex(/^[\x20-\x7e]*$/),
  body:          z.string(),
  body_encoding: z.enum(['utf8', 'base64']).optional(),
  engine:        z.string().optional(),
});

export const UpstreamErrorBodySchema = z.looseObject({
  error:     z.string(),
  retryable: z.boolean().optional(),
});

// The dialect is declared once at the top of the document.
function definition(schema) {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema);
  return rest;
}

export function buildContractJsonSchema() {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'PullMD http_fetcher upstream contract',
    $defs: {
      request:  definition(UpstreamRequestSchema),
      response: definition(UpstreamResponseSchema),
      error:    definition(UpstreamErrorBodySchema),
    },
  };
}

const CONTROL_RUN_RE = /[\u0000-\u001f\u007f-\u009f]/g;

function sanitizeServiceText(text, secret) {
  let out = String(text);
  if (secret) out = out.split(secret).join('[redacted]');
  return out.replace(CONTROL_RUN_RE, ' ').slice(0, ERROR_TEXT_LIMIT);
}

function normalizeContentType(raw, encoding) {
  const semi = raw.indexOf(';');
  let mime = (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
  if (mime === 'text/markdown') mime = 'text/plain';
  if (encoding === 'utf8') return `${mime || 'text/html'}; charset=utf-8`;
  return semi === -1 ? mime : `${mime}${raw.slice(semi)}`;
}

// The contract regex lets through URLs that do not parse or carry credentials.
function isUsableFinalUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    && parsed.username === '' && parsed.password === '';
}

function decodeBody(body, encoding, maxBodyBytes) {
  if (encoding === 'utf8') {
    if (Buffer.byteLength(body, 'utf8') > maxBodyBytes) return { reason: 'too_large' };
    return { bytes: new TextEncoder().encode(body) };
  }
  if (body.length % 4 !== 0 || !BASE64_RE.test(body)) {
    return { reason: 'bad_response', detail: 'body is not valid base64' };
  }
  const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  if ((body.length / 4) * 3 - padding > maxBodyBytes) return { reason: 'too_large' };
  // Copy: Buffer.from() of a small body lives in Node's shared pool, and a view
  // would expose that slab to anything that later reads `bytes.buffer`.
  return { bytes: new Uint8Array(Buffer.from(body, 'base64')) };
}

/**
 * Make one call to an `http_fetcher` upstream.
 *
 * Failures throw UpstreamError (reason from the closed list) and are logged
 * once. An abort of the caller's `signal` is rethrown as it is. The thrown
 * error never carries service text; the log line carries a sanitized,
 * secret-free excerpt of the service's `error` field.
 *
 * @returns {Promise<{status: number, contentType: string, bytes: Uint8Array,
 *   finalUrl: string, engine: string|null}>}
 */
export async function fetchViaUpstream(upstream, url, {
  signal, deadlineAt, now = Date.now, fetch: fetchFn = globalThis.fetch,
  waitFor, waitTimeoutMs, mobile, userAgent, log = console.warn,
} = {}) {
  const startedAt = now();
  const requestId = crypto.randomBytes(6).toString('hex');
  const deadline = deadlineAt ?? startedAt + TOTAL_DEADLINE_MS;
  const secret = upstream.secret || null;
  let detail = '';

  const fail = (reason, why = '') => {
    detail = why;
    return new UpstreamError(upstream.name, reason);
  };
  const logFailure = (err) => {
    const suffix = detail ? ` (${detail})` : '';
    log(`[upstreams] ${upstream.name} request_id=${requestId} ${now() - startedAt}ms failed: ${err.reason}${suffix}`);
  };

  let remaining = deadline - now();
  if (remaining <= 0) {
    const err = fail('timeout', 'deadline already passed');
    logFailure(err);
    throw err;
  }

  let release;
  try {
    release = await upstream.limiter.acquire({ signal, waitMs: remaining });
  } catch (cause) {
    if (signal?.aborted) throw signal.reason;
    if (cause instanceof LimiterTimeoutError) {
      const err = fail('busy', 'no free slot before the deadline');
      logFailure(err);
      throw err;
    }
    throw cause;
  }

  const ctrl = new AbortController();
  let timedOut = false;
  let timer = null;
  const onCallerAbort = () => ctrl.abort(signal.reason);
  // Settles when the call is cancelled, so a stub or transport that ignores
  // the abort signal still cannot hold the call open.
  const cancelled = new Promise((_, reject) => {
    ctrl.signal.addEventListener('abort', () => reject(new Error('upstream call cancelled')), { once: true });
  });
  cancelled.catch(() => {});
  const guard = (promise) => Promise.race([promise, cancelled]);

  try {
    remaining = deadline - now();
    const timeoutMs = Math.floor(Math.min(upstream.timeoutMs, remaining));
    if (timeoutMs <= 0) throw fail('timeout', 'deadline reached while waiting for a slot');

    const requestBody = { url, timeout_ms: timeoutMs, request_id: requestId };
    if (waitFor !== undefined)        requestBody.wait_for = waitFor;
    if (waitTimeoutMs !== undefined)  requestBody.wait_timeout_ms = waitTimeoutMs;
    if (mobile !== undefined)         requestBody.mobile = mobile;
    if (userAgent !== undefined)      requestBody.user_agent = userAgent;
    const checked = UpstreamRequestSchema.safeParse(requestBody);
    if (!checked.success) throw fail('bad_response', 'request does not fit the contract');

    const headers = { 'Content-Type': 'application/json' };
    if (secret) headers.Authorization = `Bearer ${secret}`;

    if (signal) {
      if (signal.aborted) throw signal.reason;
      signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);

    let res;
    let envelope;
    try {
      res = await guard(fetchFn(upstream.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(checked.data),
        redirect: 'error',
        signal: ctrl.signal,
      }));
      const maxEnvelope = Math.ceil(upstream.maxBodyBytes * 4 / 3) + ENVELOPE_SLACK_BYTES;
      envelope = await guard(readBodyCapped(res, { maxBytes: maxEnvelope, signal: ctrl.signal }));
      if (envelope === null) {
        envelope = Buffer.from(await guard(res.arrayBuffer()));
        if (envelope.length > maxEnvelope) throw new ResponseTooLargeError(maxEnvelope);
      }
    } catch (cause) {
      if (signal?.aborted) throw signal.reason;
      if (timedOut) throw fail('timeout', `no answer within ${timeoutMs} ms`);
      if (res && !res.ok) throw fail('bad_response', `HTTP ${res.status}`);
      if (cause instanceof ResponseTooLargeError) throw fail('too_large', 'response envelope above the limit');
      throw fail('unreachable', 'connection failed');
    }

    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder().decode(envelope));
    } catch {
      parsed = undefined;
    }

    if (!res.ok) {
      const errBody = UpstreamErrorBodySchema.safeParse(parsed);
      const text = errBody.success ? `: ${sanitizeServiceText(errBody.data.error, secret)}` : '';
      throw fail('bad_response', `HTTP ${res.status}${text}`);
    }
    if (parsed === undefined) throw fail('bad_response', 'answer is not valid JSON');

    const body = UpstreamResponseSchema.safeParse(parsed);
    if (!body.success) {
      const where = body.error.issues[0]?.path.join('.') || 'root';
      throw fail('bad_response', `answer violates the contract at ${where}`);
    }

    if (!isUsableFinalUrl(body.data.final_url)) {
      throw fail('bad_response', 'final_url is not a usable http(s) URL');
    }

    const encoding = body.data.body_encoding ?? 'utf8';
    const decoded = decodeBody(body.data.body, encoding, upstream.maxBodyBytes);
    if (decoded.reason) throw fail(decoded.reason, decoded.detail ?? 'decoded body above the limit');

    return {
      status: body.data.status,
      contentType: normalizeContentType(body.data.content_type, encoding),
      bytes: decoded.bytes,
      finalUrl: body.data.final_url,
      engine: body.data.engine !== undefined && ENGINE_RE.test(body.data.engine) ? body.data.engine : null,
    };
  } catch (err) {
    if (err instanceof UpstreamError) {
      logFailure(err);
      throw err;
    }
    if (signal?.aborted) throw signal.reason;
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
    release();
  }
}
