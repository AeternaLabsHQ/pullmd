import { PULLMD_VERSION } from './distrib.js';
import { getUpstreams } from './upstreams.js';

const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_TTL_MS = 5_000;

// Lowest address-policy revision a Playwright sidecar must report in its
// /health (`policy.ssrf`, see playwright-sidecar/ssrf.py). The field exists
// since v3.17.0; an older sidecar reports none and counts as policy-missing.
// Revision 2 is the guard over the whole render context (workers, pages the
// site opens itself); a sidecar at revision 1 only guards the rendered page.
// One from before v3.15.2 also ignores the allowedHosts pullmd sends: it
// renders, but Chromium follows redirects into internal hosts
// (GHSA-26wr-prg5-vr77). Nothing on the render path can notice, so this is
// where a new pullmd next to an old pullmd-playwright becomes visible.
export const MIN_PLAYWRIGHT_POLICY = 2;

// Every sidecar exposes GET /health next to its working endpoint, so the
// configured URL is enough to reach both. Only Playwright fetches on its own;
// the others get their input from Node, which applies the policy itself.
const SIDECARS = [
  { name: 'trafilatura', envVar: 'TRAFILATURA_URL' },
  { name: 'playwright',  envVar: 'PLAYWRIGHT_URL', minPolicy: MIN_PLAYWRIGHT_POLICY },
  { name: 'markitdown',  envVar: 'MARKITDOWN_URL' },
];

function enforcesPolicy(body, minPolicy) {
  const revision = body?.policy?.ssrf;
  return Number.isInteger(revision) && revision >= minPolicy;
}

/** Turn a sidecar's working endpoint into its health endpoint. */
export function healthUrl(endpoint) {
  const url = new URL(endpoint);
  url.pathname = url.pathname.replace(/[^/]*$/, 'health');
  url.search = '';
  url.hash = '';
  return url.toString();
}

// Failure reasons stay a small closed vocabulary on purpose: /api/status is
// public, and a raw error message would put the internal sidecar hostname
// ("getaddrinfo ENOTFOUND playwright") into it.
//
// An upstream probe (`upstream: true`) refuses redirects, so a health path
// answering 3xx cannot make PullMD request another address, and it never
// reads the body: a 2xx is ok.
async function probe(endpoint, { fetch: fetchFn, timeoutMs, minPolicy, upstream = false }) {
  let target;
  try {
    target = healthUrl(endpoint);
  } catch {
    return { status: 'down', error: 'misconfigured' };
  }

  const started = Date.now();
  let res;
  try {
    const opts = { signal: AbortSignal.timeout(timeoutMs) };
    if (upstream) opts.redirect = 'error';
    res = await fetchFn(target, opts);
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return { status: 'down', error: timedOut ? 'timeout' : 'unreachable' };
  }
  const latencyMs = Date.now() - started;

  if (upstream) res.body?.cancel().catch(() => {});
  if (!res.ok) return { status: 'down', error: `http ${res.status}`, latencyMs };
  if (upstream) return { status: 'ok', latencyMs };

  // A sidecar that answers 200 but reports ok:false is up yet unusable - the
  // Playwright sidecar does exactly that when Chromium failed to launch.
  let body = null;
  try {
    body = await res.json();
  } catch {
    // Not JSON. It answered, that is all this endpoint promises to check -
    // unless a policy is expected, which an unreadable body cannot confirm.
  }
  if (body && body.ok === false) return { status: 'down', error: 'unhealthy', latencyMs };
  if (minPolicy && !enforcesPolicy(body, minPolicy)) {
    return { status: 'degraded', error: 'policy-missing', latencyMs };
  }
  return { status: 'ok', latencyMs };
}

// An upstream is the operator's own service, so the public status shows only
// its name, type and a coarse state. The probe sends no header derived from
// the upstream (no secret) and the result carries no latency and no endpoint.
async function probeUpstream({ name, type, endpoint }, { fetch: fetchFn, timeoutMs }) {
  const result = await probe(endpoint, { fetch: fetchFn, timeoutMs, upstream: true });
  const entry = { name, type, status: result.status };
  if (result.status !== 'ok') entry.error = result.error;
  return entry;
}

async function collect({ fetch: fetchFn, env, timeoutMs, version, upstreams }) {
  const entries = await Promise.all(SIDECARS.map(async ({ name, envVar, minPolicy }) => {
    const endpoint = env[envVar];
    if (!endpoint) return [name, { status: 'not-configured' }];
    return [name, await probe(endpoint, { fetch: fetchFn, timeoutMs, minPolicy })];
  }));

  const services = Object.fromEntries(entries);
  const ok = Object.values(services)
    .every((svc) => svc.status === 'ok' || svc.status === 'not-configured');
  const status = { ok, version, services };

  // Upstreams never change `ok`: a down fetch service must not turn the
  // monitor's 200 into a 503 for the sidecars that are fine.
  const configured = upstreams();
  if (configured.length > 0) {
    status.upstreams = await Promise.all(
      configured.map((upstream) => probeUpstream(upstream, { fetch: fetchFn, timeoutMs })),
    );
  }
  return status;
}

/**
 * Build the /api/status probe. Results are cached briefly and concurrent
 * callers share one round of probes, so a monitor (or a hammering client)
 * cannot turn one public request into three internal ones each time.
 *
 * @param {object} [opts]
 * @param {typeof fetch} [opts.fetch]  injectable for tests
 * @param {object} [opts.env]          defaults to process.env (read per call)
 * @param {number} [opts.timeoutMs]    per-sidecar probe timeout
 * @param {number} [opts.ttlMs]        cache lifetime
 * @param {() => number} [opts.now]    injectable clock
 * @param {string} [opts.version]
 * @param {() => object[]} [opts.upstreams]  configured upstreams, read per round
 * @returns {() => Promise<{ok: boolean, version: string, services: object, upstreams?: object[]}>}
 */
export function createStatusChecker({
  fetch: fetchFn = globalThis.fetch,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  ttlMs = DEFAULT_TTL_MS,
  now = Date.now,
  version = PULLMD_VERSION,
  upstreams = () => getUpstreams().all,
} = {}) {
  let cached = null;
  let inflight = null;

  return async function checkStatus() {
    if (cached && now() - cached.at < ttlMs) return cached.value;
    if (inflight) return inflight;

    inflight = collect({ fetch: fetchFn, env, timeoutMs, version, upstreams })
      .then((value) => {
        cached = { at: now(), value };
        return value;
      })
      .finally(() => { inflight = null; });

    return inflight;
  };
}
