import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp, extractWeb } from './helpers/fake-dns.js';
import { createCache } from '../lib/cache.js';
import { RecipeSchema } from '../lib/recipes.js';
import { parseUpstreamsConfig, createUpstreamRegistry } from '../lib/upstreams.js';

// A client that gives up must not keep an upstream slot busy for the rest of
// the deadline. The upstream here is a real HTTP service that never answers.
// Everything else of the conversion runs on and is cached, so a client that
// timed out gets the result on its next try.

const URL_A = 'https://example.com/a';
const ARTICLE = `<!DOCTYPE html><html><head><title>Real article</title></head><body><article>
<h1>Real article</h1>${'<p>This paragraph is ordinary prose for the extractor.</p>'.repeat(20)}
</article></body></html>`;

const later = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const within = (promise, what, ms = 3000) => {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

async function setup(run) {
  const reached = later();
  const dropped = later();
  const service = await listen((req, res) => { req.resume(); res.on('close', dropped.resolve); reached.resolve(); });
  const upstreams = createUpstreamRegistry(parseUpstreamsConfig({
    upstreams: [{ name: 'up1', type: 'http_fetcher', endpoint: `${service.base}/fetch` }],
  }, { env: {} }).entries);
  const recipes = [RecipeSchema.parse({ name: 'via-up', host: 'example.com', fetch: { upstream: 'up1' } })];
  const app = createApp({
    cache: createCache(':memory:'),
    extractWeb: (url, opts) => extractWeb(url, { ...opts, recipes, upstreams }),
  });
  const pullmd = await listen(app);
  try {
    await run({ base: pullmd.base, reached: reached.promise, dropped: dropped.promise });
  } finally {
    pullmd.close();
    service.close();
  }
}

const mcpCall = (signal) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_url', arguments: { url: URL_A } } }),
  signal,
});

describe('client disconnect during an upstream call', () => {
  const cases = {
    'GET /api': (base, signal) => fetch(`${base}/api?url=${encodeURIComponent(URL_A)}`, { signal }),
    'GET /api/stream': (base, signal) => fetch(`${base}/api/stream?url=${encodeURIComponent(URL_A)}`, { signal }).then((r) => r.text()),
    'MCP read_url': (base, signal) => fetch(`${base}/mcp`, mcpCall(signal)).then((r) => r.text()),
  };
  for (const [name, call] of Object.entries(cases)) {
    it(`${name} cancels the call`, async (t) => {
      const logged = t.mock.method(console, 'error', () => {});
      await setup(async ({ base, reached, dropped }) => {
        const ac = new AbortController();
        const answer = call(base, ac.signal).catch(() => {});
        await within(reached, 'the upstream gets the call');
        ac.abort();
        await answer;
        await within(dropped, 'the call to the upstream ends');
        await new Promise((r) => setTimeout(r, 50));
        if (name === 'GET /api') assert.equal(logged.mock.callCount(), 0, 'a client that left is not an extraction error');
      });
    });
  }

  it('GET /api without an upstream still finishes and caches the page', async () => {
    const reached = later();
    const go = later();
    const cache = createCache(':memory:');
    const directFetch = async () => {
      reached.resolve();
      await go.promise;
      return new Response(ARTICLE, { headers: { 'content-type': 'text/html' } });
    };
    const pullmd = await listen(createApp({
      cache,
      extractWeb: (url, opts) => extractWeb(url, { ...opts, recipes: [], fetch: directFetch, render: 'skip' }),
    }));
    try {
      const ac = new AbortController();
      const answer = fetch(`${pullmd.base}/api?url=${encodeURIComponent(URL_A)}`, { signal: ac.signal }).catch(() => {});
      await within(reached.promise, 'the page is fetched');
      ac.abort();
      await answer;
      await new Promise((r) => setTimeout(r, 50));
      go.resolve();
      for (let i = 0; i < 60 && !cache.get(URL_A); i++) await new Promise((r) => setTimeout(r, 50));
      assert.match(cache.get(URL_A)?.markdown ?? '', /ordinary prose/);
    } finally {
      pullmd.close();
    }
  });
});
