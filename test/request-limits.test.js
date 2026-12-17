import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { parseTrustProxy } from '../server.js';
import { createApp } from './helpers/fake-dns.js';
import { createCache } from '../lib/cache.js';
import { createAuth } from '../lib/auth.js';
import { createOAuthStore } from '../lib/oauth/store.js';
import { createRateLimiter } from '../lib/oauth/rate-limit.js';
import { createLlmBudget } from '../lib/llm/budget.js';
import { createForwardedHeaderNotice } from '../lib/proxy-notice.js';
import { extractFile } from '../lib/web.js';
import { extractWeb } from './helpers/fake-dns.js';

// Buffer.from(small).buffer is the shared 8 KB pool; slice to exactly the bytes.
const bytesOf = (s) => { const b = Buffer.from(s); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };

const fastOpts = { timeCost: 1, memoryCost: 1024, parallelism: 1 };

async function withServer(app, fn) {
  const server = createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.close();
  }
}

function makeAuth(mode, opts = {}) {
  const cache = createCache(':memory:');
  const auth = createAuth({
    db: cache.db, mode,
    env: { PULLMD_ADMIN_EMAIL: 'admin@x.y', PULLMD_ADMIN_PASSWORD: 'adminpass1' },
    argon2Opts: fastOpts,
    ...opts,
  });
  return { cache, auth };
}

function postForm(base, path, body, headers = {}) {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body,
    redirect: 'manual',
  });
}

describe('PULLMD_TRUST_PROXY parsing', () => {
  for (const v of [undefined, null, '', '  ', 'false', 'FALSE', 'off', 'no', '0']) {
    it(`treats ${JSON.stringify(v)} as off`, () => {
      assert.equal(parseTrustProxy(v), false);
    });
  }

  for (const v of ['true', 'TRUE', ' true ', 'yes', 'on']) {
    it(`treats ${JSON.stringify(v)} as trust-all`, () => {
      assert.equal(parseTrustProxy(v), true);
    });
  }

  it('maps a plain integer to a hop count', () => {
    assert.equal(parseTrustProxy('1'), 1);
    assert.equal(parseTrustProxy(' 2 '), 2);
  });

  it('maps a comma-separated list to an array of entries', () => {
    assert.deepEqual(parseTrustProxy('loopback, 10.0.0.0/8 ,,172.16.0.1'), ['loopback', '10.0.0.0/8', '172.16.0.1']);
  });

  it('createApp falls back to off when the configured list is not valid', () => {
    const app = createApp({ trustProxy: ['definitely-not-an-address'] });
    const fn = app.get('trust proxy fn');
    assert.equal(fn('203.0.113.1', 0), false);
  });
});

describe('client address for rate limiting', () => {
  it('without trust proxy, a changing X-Forwarded-For shares one bucket', async () => {
    const cache = createCache(':memory:');
    const app = createApp({ cache, shareMissLimiter: createRateLimiter({ windowMs: 60_000, max: 2 }) });
    await withServer(app, async (base) => {
      const miss = (xff) => fetch(`${base}/s/${'0'.repeat(32)}`, { headers: { 'x-forwarded-for': xff } });
      assert.equal((await miss('203.0.113.1')).status, 404);
      assert.equal((await miss('203.0.113.2')).status, 404);
      assert.equal((await miss('203.0.113.3')).status, 429);
    });
  });

  it('with one trusted hop, the address added by that hop selects the bucket', async () => {
    const cache = createCache(':memory:');
    const app = createApp({ cache, trustProxy: 1, shareMissLimiter: createRateLimiter({ windowMs: 60_000, max: 1 }) });
    await withServer(app, async (base) => {
      const miss = (xff) => fetch(`${base}/s/${'0'.repeat(32)}`, { headers: { 'x-forwarded-for': xff } });
      assert.equal((await miss('198.51.100.7, 203.0.113.9')).status, 404);
      // Same rightmost entry, different leftmost one: same client.
      assert.equal((await miss('198.51.100.8, 203.0.113.9')).status, 429);
      // A different client behind the same proxy has its own bucket.
      assert.equal((await miss('203.0.113.10')).status, 404);
    });
  });
});

describe('session cookie Secure flag', () => {
  async function loginCookie(trustProxy, { publicUrl, headers = { 'x-forwarded-proto': 'https' } } = {}) {
    const { cache, auth } = makeAuth('multi-user', publicUrl ? { publicUrl } : {});
    await auth.runMigration();
    const app = createApp({ cache, auth, ...(trustProxy !== undefined && { trustProxy }) });
    return withServer(app, async (base) => {
      const r = await postForm(base, '/login', 'email=admin@x.y&password=adminpass1', headers);
      assert.equal(r.status, 302);
      return (r.headers.getSetCookie?.() || []).find((c) => c.startsWith('pullmd_session='));
    });
  }

  it('is set when a trusted proxy reports https', async () => {
    assert.match(await loginCookie(1), /;\s*Secure/);
  });

  it('is not derived from X-Forwarded-Proto without trust proxy', async () => {
    assert.doesNotMatch(await loginCookie(undefined), /;\s*Secure/);
  });

  it('is set when PUBLIC_URL is https, without trust proxy', async () => {
    const cookie = await loginCookie(undefined, { publicUrl: 'https://md.example.org', headers: {} });
    assert.match(cookie, /;\s*Secure/);
  });

  it('is set when PUBLIC_URL is https, read from the auth env', async () => {
    const cache = createCache(':memory:');
    const auth = createAuth({
      db: cache.db, mode: 'multi-user', argon2Opts: fastOpts,
      env: { PULLMD_ADMIN_EMAIL: 'admin@x.y', PULLMD_ADMIN_PASSWORD: 'adminpass1', PUBLIC_URL: 'HTTPS://md.example.org/' },
    });
    await auth.runMigration();
    const cookie = await withServer(createApp({ cache, auth }), async (base) => {
      const r = await postForm(base, '/login', 'email=admin@x.y&password=adminpass1');
      return (r.headers.getSetCookie?.() || []).find((c) => c.startsWith('pullmd_session='));
    });
    assert.match(cookie, /;\s*Secure/);
  });

  it('is not set for an http PUBLIC_URL on a plain http request', async () => {
    const cookie = await loginCookie(undefined, { publicUrl: 'http://md.example.org', headers: {} });
    assert.doesNotMatch(cookie, /;\s*Secure/);
  });

  it('is not set on a plain http request without PUBLIC_URL', async () => {
    assert.doesNotMatch(await loginCookie(undefined, { headers: {} }), /;\s*Secure/);
  });
});

describe('forwarded-header notice without trust proxy', () => {
  const NOTICE = 'Requests arrive through a proxy but PULLMD_TRUST_PROXY is not set: all clients share one rate-limit bucket and the client address is the proxy\'s. See MIGRATION.md.';

  function spy() {
    const calls = [];
    const warn = (...args) => calls.push(args.join(' '));
    return { calls, notice: createForwardedHeaderNotice({ warn }) };
  }

  it('logs the notice once per process, however many requests carry forwarding headers', async () => {
    const { calls, notice } = spy();
    await withServer(createApp({ forwardedHeaderNotice: notice }), async (base) => {
      await fetch(base + '/api/config');
      assert.equal(calls.length, 0);
      await fetch(base + '/api/config', { headers: { 'x-forwarded-for': '198.51.100.7' } });
      await fetch(base + '/api/config', { headers: { 'x-forwarded-proto': 'https' } });
      await fetch(base + '/api/config', { headers: { forwarded: 'for=198.51.100.8' } });
    });
    // A second app in the same process shares the notice and stays quiet.
    await withServer(createApp({ forwardedHeaderNotice: notice }), async (base) => {
      await fetch(base + '/api/config', { headers: { 'x-forwarded-for': '198.51.100.9' } });
    });
    assert.deepEqual(calls, [NOTICE]);
  });

  for (const header of ['x-forwarded-proto', 'forwarded']) {
    it(`is triggered by ${header} alone`, async () => {
      const { calls, notice } = spy();
      await withServer(createApp({ forwardedHeaderNotice: notice }), async (base) => {
        await fetch(base + '/api/config', { headers: { [header]: header === 'forwarded' ? 'proto=https' : 'https' } });
      });
      assert.deepEqual(calls, [NOTICE]);
    });
  }

  it('stays quiet when trust proxy is configured', async () => {
    const { calls, notice } = spy();
    await withServer(createApp({ trustProxy: 1, forwardedHeaderNotice: notice }), async (base) => {
      await fetch(base + '/api/config', { headers: { 'x-forwarded-for': '198.51.100.7' } });
    });
    assert.equal(calls.length, 0);
  });

  it('does not change the response', async () => {
    const { notice } = spy();
    await withServer(createApp({ forwardedHeaderNotice: notice }), async (base) => {
      const plain = await fetch(base + '/api/config');
      const proxied = await fetch(base + '/api/config', { headers: { 'x-forwarded-for': '198.51.100.7' } });
      assert.equal(proxied.status, plain.status);
      assert.deepEqual(await proxied.json(), await plain.json());
    });
  });
});

describe('login and signup rate limits', () => {
  it('POST /login answers 429 with the login page once the limit is reached', async () => {
    const { cache, auth } = makeAuth('multi-user', {
      limits: { login: createRateLimiter({ windowMs: 60_000, max: 2 }) },
    });
    await auth.runMigration();
    const app = createApp({ cache, auth });
    await withServer(app, async (base) => {
      assert.equal((await postForm(base, '/login', 'email=admin@x.y&password=wrongpass1')).status, 401);
      assert.equal((await postForm(base, '/login', 'email=admin@x.y&password=wrongpass1')).status, 401);
      const r = await postForm(base, '/login', 'email=admin@x.y&password=adminpass1');
      assert.equal(r.status, 429);
      assert.ok(Number(r.headers.get('retry-after')) >= 1);
      assert.match(r.headers.get('content-type'), /html/);
      const body = await r.text();
      assert.match(body, /Too many attempts/);
      assert.match(body, /<form[^>]+action="\/login"/);
      assert.equal((r.headers.getSetCookie?.() || []).some((c) => c.startsWith('pullmd_session=')), false);
    });
  });

  it('POST /signup answers 429 with the signup page once the limit is reached', async () => {
    const { cache, auth } = makeAuth('multi-user', {
      limits: { signup: createRateLimiter({ windowMs: 60_000, max: 1 }) },
    });
    await auth.runMigration();
    const app = createApp({ cache, auth });
    await withServer(app, async (base) => {
      const ok = await postForm(base, '/signup', 'email=u1@x.y&password=password1&password_confirm=password1');
      assert.equal(ok.status, 302);
      const r = await postForm(base, '/signup', 'email=u2@x.y&password=password1&password_confirm=password1');
      assert.equal(r.status, 429);
      assert.ok(Number(r.headers.get('retry-after')) >= 1);
      const body = await r.text();
      assert.match(body, /Too many attempts/);
      assert.match(body, /<form[^>]+action="\/signup"/);
      const row = cache.db.prepare('SELECT 1 FROM users WHERE email = ?').get('u2@x.y');
      assert.equal(row, undefined);
    });
  });

  it('defaults to 10 logins a minute and 5 signups an hour per client', () => {
    const { auth } = makeAuth('multi-user');
    const { login, signup } = auth.limits;

    for (let i = 0; i < 10; i++) assert.equal(login.check('k'), true, `login attempt ${i + 1}`);
    assert.equal(login.check('k'), false);
    // The first attempt was made a moment ago, so the wait rounds up to the window.
    assert.equal(login.retryAfterSeconds('k'), 60);

    for (let i = 0; i < 5; i++) assert.equal(signup.check('k'), true, `signup attempt ${i + 1}`);
    assert.equal(signup.check('k'), false);
    assert.equal(signup.retryAfterSeconds('k'), 3600);
  });
});

describe('dynamic client registration housekeeping', () => {
  const reg = (store) => store.registerClient({
    redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
    client_name: 'c',
    token_endpoint_auth_method: 'none',
  });

  it('removes clients older than a day that never obtained a token', () => {
    const cache = createCache(':memory:');
    const store = createOAuthStore({ db: cache.db });
    const stale = reg(store).client_id;
    const used = reg(store).client_id;
    const fresh = reg(store).client_id;
    cache.db.prepare("UPDATE oauth_clients SET created_at = datetime('now', '-2 days') WHERE client_id IN (?, ?)").run(stale, used);
    cache.db.prepare("UPDATE oauth_clients SET last_used_at = datetime('now', '-1 day') WHERE client_id = ?").run(used);
    reg(store);
    assert.equal(store.getClient(stale), null);
    assert.ok(store.getClient(used));
    assert.ok(store.getClient(fresh));
  });
});

describe('paid media tier budget', () => {
  const imgFetch = () => async () => ({
    ok: true, status: 200,
    headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
    arrayBuffer: async () => bytesOf('JPEGBYTES'),
  });

  it('extractWeb skips the caption provider and marks the result non-cacheable when the budget is used up', async () => {
    let called = false;
    const kinds = [];
    const result = await extractWeb('https://example.com/photo.jpg', {
      fetch: imgFetch(),
      captionFn: async () => { called = true; return { markdown: 'caption', usage: null }; },
      llmAllowed: (kind) => { kinds.push(kind); return false; },
    });
    assert.equal(called, false);
    assert.deepEqual(kinds, ['image']);
    assert.notEqual(result.source, 'image-caption');
    assert.equal(result.noStore, true);
  });

  it('extractWeb uses the provider and stays cacheable while the budget allows', async () => {
    const result = await extractWeb('https://example.com/photo.jpg', {
      fetch: imgFetch(),
      captionFn: async () => ({ markdown: 'caption', usage: null }),
      llmAllowed: () => true,
    });
    assert.equal(result.source, 'image-caption');
    assert.ok(!result.noStore);
  });

  it('extractFile falls back to markitdown for PDF OCR when the budget is used up', async () => {
    const r = await extractFile(Buffer.from('%PDF-1.4'), {
      filename: 'doc.pdf', contentType: 'application/pdf', pdfOcr: true,
      ocrFn: async () => { throw new Error('provider must not be called'); },
      markitdownClient: async () => ({ markdown: 'plain doc', title: 'Doc' }),
      llmAllowed: (kind) => kind !== 'pdf',
    });
    assert.equal(r.source, 'markitdown');
  });

  it('budget keys on the user when logged in, else on the client address, and ignores unconfigured tiers', () => {
    const budget = createLlmBudget({
      limiter: createRateLimiter({ windowMs: 60_000, max: 1 }),
      isConfigured: (kind) => kind !== 'audio',
    });
    const anon = { ip: '203.0.113.5' };
    const user = { ip: '203.0.113.5', user: { id: 7 } };
    assert.equal(budget.forRequest(anon)('image'), true);
    assert.equal(budget.forRequest(anon)('pdf'), false);
    assert.equal(budget.forRequest(user)('image'), true);
    assert.equal(budget.forRequest(user)('image'), false);
    // Unconfigured tier never consumes budget.
    assert.equal(budget.forRequest(anon)('audio'), true);
  });

  it('/api hands extractWeb a per-request budget check', async () => {
    const seen = [];
    const llmBudget = createLlmBudget({ limiter: createRateLimiter({ windowMs: 60_000, max: 1 }), isConfigured: () => true });
    const app = createApp({
      llmBudget,
      extractWeb: async (url, opts) => {
        seen.push(opts.llmAllowed('image'));
        return { markdown: '# x', title: 'x', source: 'readability', metadata: {} };
      },
    });
    await withServer(app, async (base) => {
      await fetch(`${base}/api?url=${encodeURIComponent('https://example.com/a.jpg')}`);
      await fetch(`${base}/api?url=${encodeURIComponent('https://example.com/b.jpg')}`);
    });
    assert.deepEqual(seen, [true, false]);
  });

  it('MCP read_url hands extractWeb a per-request budget check', async () => {
    const seen = [];
    const llmBudget = createLlmBudget({ limiter: createRateLimiter({ windowMs: 60_000, max: 1 }), isConfigured: () => true });
    const app = createApp({
      llmBudget,
      extractWeb: async (url, opts) => {
        seen.push(opts.llmAllowed('image'));
        return { markdown: '# x', title: 'x', source: 'readability', metadata: {} };
      },
    });
    await withServer(app, async (base) => {
      for (const u of ['https://example.com/a.jpg', 'https://example.com/b.jpg']) {
        await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_url', arguments: { url: u } } }),
        }).then((r) => r.text());
      }
    });
    assert.deepEqual(seen, [true, false]);
  });

  it('/api/file hands extractFile a per-request budget check', async () => {
    const seen = [];
    const llmBudget = createLlmBudget({ limiter: createRateLimiter({ windowMs: 60_000, max: 1 }), isConfigured: () => true });
    const app = createApp({
      llmBudget,
      extractFile: async (buf, opts) => {
        seen.push(opts.llmAllowed('pdf'));
        return { markdown: '# x', title: 'x', source: 'markitdown', metadata: {} };
      },
    });
    await withServer(app, async (base) => {
      for (let i = 0; i < 2; i++) {
        await fetch(`${base}/api/file?filename=a.pdf&pdf=ocr`, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: '%PDF-1.4' });
      }
    });
    assert.deepEqual(seen, [true, false]);
  });
});

describe('share refresh while the paid tier budget is used up', () => {
  function agedImageShare() {
    const cache = createCache(':memory:');
    cache.put({ url: 'https://example.com/photo.jpg', title: 'Photo', markdown: 'caption text', source: 'image-caption', client: 'api' });
    cache.db.prepare("UPDATE conversions SET created_at = datetime('now', '-2 hours')").run();
    const shareId = cache.db.prepare('SELECT share_id FROM conversions').get().share_id;
    return { cache, shareId };
  }

  it('keeps the snapshot and waits a full hour before fetching the source again', async () => {
    const { cache, shareId } = agedImageShare();
    let fetches = 0;
    const extractWebStub = async () => {
      fetches++;
      return { markdown: 'plain fallback', title: 'Photo', source: 'image', noStore: true, budgetDeferred: true };
    };
    const app = createApp({ cache, extractWeb: extractWebStub });
    await withServer(app, async (base) => {
      for (let i = 0; i < 3; i++) {
        const r = await fetch(`${base}/s/${shareId}`);
        assert.equal(r.status, 200);
        assert.match(await r.text(), /caption text/);
      }
    });
    assert.equal(fetches, 1);
  });

  it('a transient failure that is not budget related waits too, but keeps the age of the copy', async () => {
    const { cache, shareId } = agedImageShare();
    let fetches = 0;
    const extractWebStub = async () => {
      fetches++;
      return { markdown: 'placeholder', title: 'Photo', source: 'youtube', noStore: true };
    };
    const app = createApp({ cache, extractWeb: extractWebStub });
    await withServer(app, async (base) => {
      await fetch(`${base}/s/${shareId}`);
      await fetch(`${base}/s/${shareId}`);
    });
    // The shorter wait (REFRESH_RETRY_MS) is covered in share-refresh-retry.test.js.
    assert.equal(fetches, 1);
    const age = Date.now() - new Date(cache.getByShareId(shareId).created_at + 'Z').getTime();
    assert.ok(age > 60 * 60 * 1000, 'the copy still counts as stale, so the retry is not an hour away');
  });

  it('extractWeb marks a budget fallback as budgetDeferred', async () => {
    const result = await extractWeb('https://example.com/photo.jpg', {
      fetch: async () => ({
        ok: true, status: 200,
        headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
        arrayBuffer: async () => bytesOf('JPEGBYTES'),
      }),
      captionFn: async () => ({ markdown: 'caption', usage: null }),
      llmAllowed: () => false,
    });
    assert.equal(result.budgetDeferred, true);
  });
});
