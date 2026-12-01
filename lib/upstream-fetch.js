import { assertUrlAllowed } from './ssrf.js';
import { BotChallengeError, challengeVendorFromBody } from './challenge.js';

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
