import { assertUrlAllowed, SsrfError } from './ssrf.js';
import { BotChallengeError, challengeVendorFromBody } from './challenge.js';
import { UpstreamError } from './upstreams.js';

// Total time for all upstream work on one request.
export const UPSTREAM_TOTAL_DEADLINE_MS = 90_000;

/**
 * Fetch a page through an upstream and hand it to the web pipeline in the
 * shape the direct fetch produces: a Response for the headers, the body bytes,
 * and the real status code (a Response cannot carry a body with 204 or 205).
 *
 * The target and the final URL both pass the address policy. A challenge page
 * in the upstream answer and a status outside 2xx fail like a direct fetch.
 *
 * @returns {Promise<{res: Response, bodyBytes: Uint8Array, statusCode: number,
 *   via: {name: string, engine: string|null}}>}
 */
export async function fetchPageViaUpstream(upstream, url, {
  client, fetch, lookup, signal, emit = () => {}, recipeFetch = {}, userAgent, deadlineAt, now, log,
} = {}) {
  const target = new URL(url);
  if (target.username !== '' || target.password !== '') {
    throw new Error('URLs with embedded credentials are not sent to an upstream');
  }
  await assertUrlAllowed(url, { lookup });
  emit('fetching', { url, upstream: upstream.name });

  const { status, contentType, bytes, finalUrl, engine } = await client(upstream, url, {
    signal, deadlineAt, now, fetch,
    waitFor: recipeFetch.wait_for,
    waitTimeoutMs: recipeFetch.wait_timeout_ms,
    mobile: recipeFetch.mobile_ua,
    userAgent,
    log,
  });

  await assertUrlAllowed(finalUrl, { lookup });

  if (/html/i.test(contentType)) {
    const probe = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 8192));
    const vendor = challengeVendorFromBody(probe);
    if (vendor) throw new BotChallengeError(vendor, status);
  }

  if (status < 200 || status > 299) {
    throw new Error(`Page fetch failed with status ${status}`);
  }

  const res = new Response(bytes, {
    status: status === 204 || status === 205 ? 200 : status,
    headers: { 'content-type': contentType },
  });
  return { res, bodyBytes: bytes, statusCode: status, via: { name: upstream.name, engine } };
}

// Short failure class for the chain's log line. Never the error text: an
// attempt's error may carry content from the upstream answer.
function failureClass(err) {
  if (err instanceof UpstreamError) return err.reason;
  if (err instanceof SsrfError) return 'ssrf';
  if (err instanceof BotChallengeError) return 'challenge';
  const m = err?.constructor === Error && /^Page fetch failed with status (\d+)$/.exec(err.message);
  return m ? `status ${m[1]}` : 'error';
}

/**
 * The direct fetch hit a bot challenge: try the upstreams marked on_challenge
 * in file order. The first success wins. Each failure is logged once and the
 * next upstream is tried, until all failed or the total deadline has passed.
 * An abort of the caller's signal ends the chain and is rethrown as is.
 *
 * Sets `ctx.challenge = { vendor }`. `ctx` takes the options of
 * fetchPageViaUpstream (without deadlineAt) plus `deadlineMs`.
 *
 * @returns same shape as fetchPageViaUpstream
 * @throws {BotChallengeError} vendor and status of the direct-fetch
 *   challenge, with upstreamsTried, when no upstream succeeded
 */
export async function fetchViaChallengeChain(registry, url, challengeErr, ctx) {
  const { deadlineMs = UPSTREAM_TOTAL_DEADLINE_MS, ...fetchOpts } = ctx;
  const { now = Date.now, log = console.warn, signal } = fetchOpts;
  ctx.challenge = { vendor: challengeErr.vendor };
  const deadlineAt = now() + deadlineMs;

  for (const upstream of registry.onChallenge) {
    if (deadlineAt - now() <= 0) break;
    try {
      return await fetchPageViaUpstream(upstream, url, { ...fetchOpts, now, log, deadlineAt });
    } catch (err) {
      if (signal?.aborted) throw err;
      log(`[upstreams] ${upstream.name} failed in challenge chain: ${failureClass(err)}`);
    }
  }
  throw new BotChallengeError(challengeErr.vendor, challengeErr.status, { upstreamsTried: true });
}
