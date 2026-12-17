import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { healthUrl, createStatusChecker, MIN_PLAYWRIGHT_POLICY } from '../lib/status.js';

const ENV = {
  TRAFILATURA_URL: 'http://trafilatura:8001/extract',
  PLAYWRIGHT_URL: 'http://playwright:8002/render',
  MARKITDOWN_URL: 'http://markitdown:8003/convert',
};

// What a current sidecar reports. Only Playwright is checked for `policy`,
// the others ignore the extra field.
const HEALTHY_BODY = { ok: true, policy: { ssrf: MIN_PLAYWRIGHT_POLICY } };

// Minimal Response stand-in: the checker only reads ok/status/json().
const reply = (body = HEALTHY_BODY, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push(url);
    return handler(url, opts);
  };
  fn.calls = calls;
  return fn;
}

describe('healthUrl', () => {
  it('swaps the endpoint path segment for /health', () => {
    assert.equal(healthUrl('http://playwright:8002/render'), 'http://playwright:8002/health');
    assert.equal(healthUrl('http://trafilatura:8001/extract'), 'http://trafilatura:8001/health');
    assert.equal(healthUrl('http://markitdown:8003/convert'), 'http://markitdown:8003/health');
  });

  it('keeps a nested base path', () => {
    assert.equal(healthUrl('http://host/sidecar/v1/render'), 'http://host/sidecar/v1/health');
  });

  it('handles a trailing slash and a bare origin', () => {
    assert.equal(healthUrl('http://host:8002/'), 'http://host:8002/health');
    assert.equal(healthUrl('http://host:8002'), 'http://host:8002/health');
  });

  it('drops query and hash', () => {
    assert.equal(healthUrl('http://host/render?debug=1#x'), 'http://host/health');
  });
});

describe('createStatusChecker', () => {
  it('reports every configured sidecar as ok when all answer', async () => {
    const fetch = fakeFetch(() => reply());
    const status = await createStatusChecker({ fetch, env: ENV })();

    assert.equal(status.ok, true);
    assert.deepEqual(Object.keys(status.services), ['trafilatura', 'playwright', 'markitdown']);
    for (const svc of Object.values(status.services)) {
      assert.equal(svc.status, 'ok');
      assert.equal(typeof svc.latencyMs, 'number');
    }
    assert.equal(typeof status.version, 'string');
  });

  it('probes the /health path, not the working endpoint', async () => {
    const fetch = fakeFetch(() => reply());
    await createStatusChecker({ fetch, env: ENV })();

    assert.deepEqual(fetch.calls.sort(), [
      'http://markitdown:8003/health',
      'http://playwright:8002/health',
      'http://trafilatura:8001/health',
    ]);
  });

  it('marks an unreachable sidecar down and flips the top-level ok', async () => {
    const fetch = fakeFetch((url) => {
      if (url.includes('playwright')) throw new TypeError('fetch failed');
      return reply();
    });
    const status = await createStatusChecker({ fetch, env: ENV })();

    assert.equal(status.ok, false);
    assert.deepEqual(status.services.playwright, { status: 'down', error: 'unreachable' });
    assert.equal(status.services.trafilatura.status, 'ok');
  });

  it('distinguishes a timeout from an unreachable host', async () => {
    const fetch = fakeFetch((url) => {
      if (url.includes('playwright')) {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      return reply();
    });
    const status = await createStatusChecker({ fetch, env: ENV })();

    assert.equal(status.services.playwright.error, 'timeout');
  });

  it('reports a non-2xx health response with its status code', async () => {
    const fetch = fakeFetch((url) => (url.includes('markitdown') ? reply({}, 502) : reply()));
    const status = await createStatusChecker({ fetch, env: ENV })();

    assert.equal(status.ok, false);
    assert.equal(status.services.markitdown.status, 'down');
    assert.equal(status.services.markitdown.error, 'http 502');
  });

  it('treats a 200 with ok:false as unhealthy', async () => {
    // What a Playwright sidecar returns when the browser failed to launch.
    const fetch = fakeFetch((url) =>
      (url.includes('playwright') ? reply({ ok: false, browser: null }) : reply()));
    const status = await createStatusChecker({ fetch, env: ENV })();

    assert.equal(status.ok, false);
    assert.equal(status.services.playwright.error, 'unhealthy');
  });

  it('accepts a 200 whose body is not JSON', async () => {
    const fetch = fakeFetch(() => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected token'); },
    }));
    const status = await createStatusChecker({
      fetch,
      env: { TRAFILATURA_URL: ENV.TRAFILATURA_URL, MARKITDOWN_URL: ENV.MARKITDOWN_URL },
    })();

    assert.equal(status.ok, true);
    assert.equal(status.services.trafilatura.status, 'ok');
  });

  it('flags a Playwright sidecar without the policy as degraded', async () => {
    // A pullmd-playwright image from before v3.15.2: healthy, renders fine,
    // but follows redirects into internal hosts (GHSA-26wr-prg5-vr77).
    const fetch = fakeFetch((url) => (url.includes('playwright')
      ? reply({ ok: true, playwright: '1.49.0', browser: 'chromium' })
      : reply()));
    const status = await createStatusChecker({ fetch, env: ENV })();

    assert.equal(status.ok, false);
    assert.equal(status.services.playwright.status, 'degraded');
    assert.equal(status.services.playwright.error, 'policy-missing');
    assert.equal(typeof status.services.playwright.latencyMs, 'number');
    assert.equal(status.services.trafilatura.status, 'ok');
  });

  it('rejects malformed or too-old policy markers', async () => {
    for (const policy of [{ ssrf: 0 }, { ssrf: 1 }, { ssrf: '1' }, { ssrf: true }, { ssrf: 0.5 }, {}, 'enforced', null]) {
      const fetch = fakeFetch(() => reply({ ok: true, policy }));
      const status = await createStatusChecker({ fetch, env: { PLAYWRIGHT_URL: ENV.PLAYWRIGHT_URL } })();
      assert.equal(status.services.playwright.status, 'degraded', JSON.stringify(policy));
    }
  });

  it('accepts a newer policy revision', async () => {
    const fetch = fakeFetch(() => reply({ ok: true, policy: { ssrf: MIN_PLAYWRIGHT_POLICY + 1 } }));
    const status = await createStatusChecker({ fetch, env: { PLAYWRIGHT_URL: ENV.PLAYWRIGHT_URL } })();

    assert.equal(status.services.playwright.status, 'ok');
  });

  it('treats a non-JSON Playwright health body as policy-missing', async () => {
    const fetch = fakeFetch(() => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected token'); },
    }));
    const status = await createStatusChecker({ fetch, env: { PLAYWRIGHT_URL: ENV.PLAYWRIGHT_URL } })();

    assert.equal(status.ok, false);
    assert.equal(status.services.playwright.error, 'policy-missing');
  });

  it('reports unhealthy before policy-missing', async () => {
    // A browser that failed to launch is the more urgent problem.
    const fetch = fakeFetch(() => reply({ ok: false, browser: null }));
    const status = await createStatusChecker({ fetch, env: { PLAYWRIGHT_URL: ENV.PLAYWRIGHT_URL } })();

    assert.deepEqual(
      { status: status.services.playwright.status, error: status.services.playwright.error },
      { status: 'down', error: 'unhealthy' },
    );
  });

  it('does not expect a policy from trafilatura or markitdown', async () => {
    const fetch = fakeFetch(() => reply({ ok: true }));
    const status = await createStatusChecker({
      fetch,
      env: { TRAFILATURA_URL: ENV.TRAFILATURA_URL, MARKITDOWN_URL: ENV.MARKITDOWN_URL },
    })();

    assert.equal(status.ok, true);
  });

  it('calls an unconfigured sidecar not-configured and keeps ok true', async () => {
    const fetch = fakeFetch(() => reply());
    const status = await createStatusChecker({
      fetch,
      env: { TRAFILATURA_URL: ENV.TRAFILATURA_URL },
    })();

    assert.equal(status.ok, true);
    assert.deepEqual(status.services.playwright, { status: 'not-configured' });
    assert.deepEqual(status.services.markitdown, { status: 'not-configured' });
    assert.equal(fetch.calls.length, 1);
  });

  it('reports a malformed sidecar URL as misconfigured', async () => {
    const fetch = fakeFetch(() => reply());
    const status = await createStatusChecker({
      fetch,
      env: { ...ENV, PLAYWRIGHT_URL: 'not a url' },
    })();

    assert.equal(status.ok, false);
    assert.deepEqual(status.services.playwright, { status: 'down', error: 'misconfigured' });
  });

  it('never leaks the sidecar URL into the error field', async () => {
    const fetch = fakeFetch(() => { throw new Error('getaddrinfo ENOTFOUND playwright'); });
    const status = await createStatusChecker({ fetch, env: ENV })();

    assert.equal(JSON.stringify(status).includes('playwright:8002'), false);
    assert.equal(JSON.stringify(status).includes('ENOTFOUND'), false);
  });

  it('serves a second call from cache within the TTL', async () => {
    const fetch = fakeFetch(() => reply());
    let clock = 1000;
    const check = createStatusChecker({ fetch, env: ENV, ttlMs: 5000, now: () => clock });

    await check();
    clock += 4999;
    await check();

    assert.equal(fetch.calls.length, 3, 'three sidecars probed exactly once');
  });

  it('re-probes once the TTL has expired', async () => {
    const fetch = fakeFetch(() => reply());
    let clock = 1000;
    const check = createStatusChecker({ fetch, env: ENV, ttlMs: 5000, now: () => clock });

    await check();
    clock += 5001;
    await check();

    assert.equal(fetch.calls.length, 6);
  });

  it('coalesces concurrent calls into one round of probes', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const fetch = fakeFetch(async () => { await gate; return reply(); });
    const check = createStatusChecker({ fetch, env: ENV });

    const both = Promise.all([check(), check()]);
    release();
    const [a, b] = await both;

    assert.equal(fetch.calls.length, 3);
    assert.deepEqual(a, b);
  });

  it('caches a failed round for the TTL and re-probes after it', async () => {
    let fail = true;
    const fetch = fakeFetch(() => { if (fail) throw new TypeError('fetch failed'); return reply(); });
    let clock = 1000;
    const check = createStatusChecker({ fetch, env: ENV, ttlMs: 5000, now: () => clock });

    assert.equal((await check()).ok, false);
    assert.equal(fetch.calls.length, 3);

    // The sidecars are back, but the failed round is still served from cache.
    fail = false;
    clock += 4999;
    assert.equal((await check()).ok, false);
    assert.equal(fetch.calls.length, 3, 'no new probes within the TTL');

    clock += 1;
    assert.equal((await check()).ok, true);
    assert.equal(fetch.calls.length, 6, 'one new round once the TTL has passed');
  });
});

describe('createStatusChecker with upstreams', () => {
  const makeUpstream = (over = {}) => {
    const u = { name: 'up1', type: 'http_fetcher', endpoint: 'http://fetcher:8080/fetch', ...over };
    Object.defineProperty(u, 'secret', { value: 's3cret-token', enumerable: false });
    return u;
  };
  const check = (fetch, upstreams) => createStatusChecker({ fetch, env: {}, upstreams: () => upstreams })();

  it('lists a healthy upstream with name, type and status only', async () => {
    const fetch = fakeFetch(() => reply());
    const status = await check(fetch, [makeUpstream()]);

    assert.deepEqual(status.upstreams, [{ name: 'up1', type: 'http_fetcher', status: 'ok' }]);
  });

  it('reports an unreachable upstream as down without touching ok', async () => {
    const fetch = fakeFetch(() => { throw new TypeError('fetch failed'); });
    const status = await check(fetch, [makeUpstream()]);

    assert.deepEqual(status.upstreams, [
      { name: 'up1', type: 'http_fetcher', status: 'down', error: 'unreachable' },
    ]);
    assert.equal(status.ok, true);
  });

  it('reports a failing health answer with its http status', async () => {
    const fetch = fakeFetch(() => reply({}, 500));
    const status = await check(fetch, [makeUpstream()]);

    assert.deepEqual(status.upstreams, [
      { name: 'up1', type: 'http_fetcher', status: 'down', error: 'http 500' },
    ]);
    assert.equal(status.ok, true);
  });

  it('omits the upstreams field when none is configured', async () => {
    const fetch = fakeFetch(() => reply());
    const status = await check(fetch, []);

    assert.equal('upstreams' in status, false);
  });

  it('probes the health URL without an Authorization header', async () => {
    const seen = [];
    const fetch = async (url, opts) => { seen.push({ url, opts }); return reply(); };
    await check(fetch, [makeUpstream()]);

    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'http://fetcher:8080/health');
    assert.equal(seen[0].opts.headers, undefined);
    assert.equal(JSON.stringify(seen[0].opts).toLowerCase().includes('authorization'), false);
  });

  it('never puts the secret or the endpoint host into the status', async () => {
    // The type is "http_fetcher", so the host needs a name that is not a substring of it.
    const hosted = () => makeUpstream({ endpoint: 'http://svc-host.internal:8080/fetch' });
    const down = await check(fakeFetch(() => { throw new TypeError('getaddrinfo ENOTFOUND svc-host.internal'); }), [hosted()]);
    const up = await check(fakeFetch(() => reply()), [hosted()]);

    for (const status of [down, up]) {
      const text = JSON.stringify(status);
      assert.equal(text.includes('s3cret-token'), false);
      assert.equal(text.includes('svc-host'), false);
      assert.equal(text.includes('8080'), false);
      assert.equal(text.includes('latencyMs'), false, 'no latency for upstreams');
    }
  });

  it('probes sidecars and upstreams side by side', async () => {
    const fetch = fakeFetch((url) => {
      if (url.includes('fetcher')) throw new TypeError('fetch failed');
      return reply();
    });
    const status = await createStatusChecker({ fetch, env: ENV, upstreams: () => [makeUpstream()] })();

    assert.equal(status.ok, true);
    assert.equal(Object.keys(status.services).length, 3);
    assert.equal(status.upstreams[0].status, 'down');
  });

  it('refuses redirects for an upstream probe but not for a sidecar probe', async () => {
    const seen = [];
    const fetch = async (url, opts) => { seen.push({ url, opts }); return reply(); };
    await createStatusChecker({ fetch, env: ENV, upstreams: () => [makeUpstream()] })();

    const upstreamCall = seen.find((c) => c.url === 'http://fetcher:8080/health');
    assert.equal(upstreamCall.opts.redirect, 'error');
    const sidecarCalls = seen.filter((c) => c.url !== 'http://fetcher:8080/health');
    assert.equal(sidecarCalls.length, 3);
    for (const c of sidecarCalls) assert.equal('redirect' in c.opts, false, c.url);
  });

  it('counts a 2xx as ok for an upstream whatever the body says', async () => {
    const notJson = { ok: true, status: 200, json: async () => { throw new SyntaxError('not json'); } };
    const okFalse = await check(fakeFetch(() => reply({ ok: false })), [makeUpstream()]);
    const text = await check(fakeFetch(() => notJson), [makeUpstream()]);

    assert.deepEqual(okFalse.upstreams, [{ name: 'up1', type: 'http_fetcher', status: 'ok' }]);
    assert.deepEqual(text.upstreams, [{ name: 'up1', type: 'http_fetcher', status: 'ok' }]);
  });

  it('does not follow a redirect from the upstream health path', async () => {
    let hits = 0;
    const target = http.createServer((req, res) => { hits += 1; res.end('{"ok":true}'); });
    await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetUrl = `http://127.0.0.1:${target.address().port}/internal`;
    const redirector = http.createServer((req, res) => {
      res.writeHead(302, { Location: targetUrl });
      res.end();
    });
    await new Promise((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    try {
      const upstream = makeUpstream({ endpoint: `http://127.0.0.1:${redirector.address().port}/fetch` });
      const status = await createStatusChecker({ env: {}, upstreams: () => [upstream] })();

      assert.deepEqual(status.upstreams, [
        { name: 'up1', type: 'http_fetcher', status: 'down', error: 'unreachable' },
      ]);
      assert.equal(hits, 0, 'the redirect target received no request');
    } finally {
      for (const server of [redirector, target]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    }
  });
});
