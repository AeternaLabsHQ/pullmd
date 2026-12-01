import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { extractWeb } from './helpers/fake-dns.js';
import { RecipeSchema } from '../lib/recipes.js';
import { parseUpstreamsConfig, createUpstreamRegistry, UpstreamError } from '../lib/upstreams.js';
import { fetchViaUpstream, UpstreamResponseSchema } from '../lib/upstream-client.js';
import { createFetcher, startupProblem } from '../examples/upstream-fetcher/server.js';

const schemaFile = JSON.parse(fs.readFileSync(
  new URL('../website/static/schemas/upstream-http-fetcher.schema.json', import.meta.url), 'utf8',
));

const ARTICLE = `<!DOCTYPE html><html><head><title>Real article</title></head><body><article>
<h1>Real article</h1>${'<p>This paragraph is ordinary prose about a perfectly ordinary subject.</p>'.repeat(20)}
</article></body></html>`;
const BINARY = Buffer.from([0x00, 0xff, 0x10, 0x80, 0x7f, 0xc3, 0x28]);

const TABLE = {
  'https://example.com/article': { body: ARTICLE, type: 'text/html; charset=utf-8' },
  'https://example.com/old': { redirectTo: 'https://example.com/article' },
  'https://example.com/blob': { body: BINARY, type: 'application/octet-stream' },
  'https://example.com/missing': { status: 404, body: 'gone', type: 'text/plain' },
  'https://example.com/huge': { body: Buffer.alloc(2048, 0x61), type: 'text/plain' },
};

// Answers from the table like fetch would: a redirect is followed, so the
// response reports the final URL.
async function tableFetch(url) {
  let entry = TABLE[url];
  let finalUrl = url;
  if (entry?.redirectTo) {
    finalUrl = entry.redirectTo;
    entry = TABLE[finalUrl];
  }
  if (!entry) throw new TypeError('fetch failed');
  const res = new Response(entry.body, {
    status: entry.status ?? 200,
    headers: { 'content-type': entry.type },
  });
  Object.defineProperty(res, 'url', { value: finalUrl });
  return res;
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

const close = (server) => new Promise((resolve) => {
  server.close(resolve);
  server.closeAllConnections();
});

function entryFor(port, extra = {}, env = {}) {
  const upstreams = [{ name: 'ref', type: 'http_fetcher', endpoint: `http://127.0.0.1:${port}/fetch`, ...extra }];
  return parseUpstreamsConfig({ upstreams }, { env }).entries[0];
}

const post = (port, body, headers = {}) => fetch(`http://127.0.0.1:${port}/fetch`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

const REQ = { timeout_ms: 5000, request_id: '0123456789ab' };
const quiet = { log: () => {} };

describe('reference upstream service', () => {
  let server;
  let port;
  before(async () => {
    server = createFetcher({ fetch: tableFetch, maxBodyBytes: 1024 * 1024 });
    port = await listen(server);
  });
  after(() => close(server));

  it('answers with a document that fits the contract schemas', async () => {
    const res = await post(port, { ...REQ, url: 'https://example.com/article' });
    assert.equal(res.status, 200);
    const doc = await res.json();
    assert.equal(UpstreamResponseSchema.safeParse(doc).success, true);
    assert.equal(z.fromJSONSchema(schemaFile.$defs.response).safeParse(doc).success, true);
    assert.equal(doc.engine, 'node-fetch');
    assert.equal(doc.body_encoding, 'base64');
    assert.equal(Buffer.from(doc.body, 'base64').toString('utf8'), ARTICLE);
  });

  it('is read by the real client: bytes, redirect target and engine', async () => {
    const upstream = entryFor(port);
    const page = await fetchViaUpstream(upstream, 'https://example.com/old', quiet);
    assert.equal(page.status, 200);
    assert.equal(page.finalUrl, 'https://example.com/article');
    assert.equal(page.engine, 'node-fetch');
    assert.equal(Buffer.from(page.bytes).toString('utf8'), ARTICLE);

    const blob = await fetchViaUpstream(upstream, 'https://example.com/blob', quiet);
    assert.deepEqual(Buffer.from(blob.bytes), BINARY);
    assert.equal(blob.contentType, 'application/octet-stream');
  });

  it('reports a target status outside 2xx as data', async () => {
    const page = await fetchViaUpstream(entryFor(port), 'https://example.com/missing', quiet);
    assert.equal(page.status, 404);
  });

  it('forwards the requested user agent to the target', async () => {
    let seen;
    const s = createFetcher({ fetch: async (url, init) => { seen = init.headers['User-Agent']; return tableFetch(url); } });
    const p = await listen(s);
    try {
      await fetchViaUpstream(entryFor(p), 'https://example.com/article', { ...quiet, userAgent: 'Test-UA/1.0' });
      assert.equal(seen, 'Test-UA/1.0');
    } finally {
      await close(s);
    }
  });

  it('serves /health without a header', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('answers 400 on an invalid request, 502 when the target fetch throws', async () => {
    assert.equal((await post(port, '{nope')).status, 400);
    assert.equal((await post(port, { ...REQ })).status, 400);
    assert.equal((await post(port, { ...REQ, url: 'ftp://example.com/x' })).status, 400);
    assert.equal((await post(port, { ...REQ, url: 'https://example.com/article', extra: 1 })).status, 400);
    assert.equal((await post(port, { url: 'https://example.com/article', timeout_ms: 0, request_id: REQ.request_id })).status, 400);

    const down = await post(port, { ...REQ, url: 'https://unknown.example.com/' });
    assert.equal(down.status, 502);
    assert.deepEqual(await down.json(), { error: 'fetch failed', retryable: true });
  });

  it('answers 413 when the target body exceeds maxBodyBytes', async () => {
    const small = createFetcher({ fetch: tableFetch, maxBodyBytes: 1024 });
    const p = await listen(small);
    try {
      const res = await post(p, { ...REQ, url: 'https://example.com/huge' });
      assert.equal(res.status, 413);
      await assert.rejects(
        fetchViaUpstream(entryFor(p), 'https://example.com/huge', quiet),
        (e) => e instanceof UpstreamError && e.reason === 'bad_response',
      );
    } finally {
      await close(small);
    }
  });
});

describe('reference upstream service with a token', () => {
  const TOKEN = 'example-token-0123';
  let server;
  let port;
  before(async () => {
    server = createFetcher({ fetch: tableFetch, token: TOKEN });
    port = await listen(server);
  });
  after(() => close(server));

  it('rejects a wrong or missing bearer and accepts the right one', async () => {
    const wrong = entryFor(port, { secret_env: 'EX_TOKEN' }, { EX_TOKEN: 'not-the-token' });
    await assert.rejects(
      fetchViaUpstream(wrong, 'https://example.com/article', quiet),
      (e) => e instanceof UpstreamError && e.reason === 'bad_response',
    );
    const none = await post(port, { ...REQ, url: 'https://example.com/article' });
    assert.equal(none.status, 401);
    assert.deepEqual(await none.json(), { error: 'unauthorized', retryable: false });

    const right = entryFor(port, { secret_env: 'EX_TOKEN' }, { EX_TOKEN: TOKEN });
    const page = await fetchViaUpstream(right, 'https://example.com/article', quiet);
    assert.equal(page.status, 200);
  });

  it('serves /health without a header', async () => {
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  });
});

describe('reference upstream service in the web pipeline', () => {
  let server;
  let port;
  before(async () => {
    server = createFetcher({ fetch: tableFetch });
    port = await listen(server);
  });
  after(() => close(server));

  it('extractWeb returns the article through a recipe-assigned upstream', async () => {
    const upstreams = createUpstreamRegistry([entryFor(port)]);
    const recipes = [RecipeSchema.parse({ name: 'via-ref', host: 'example.com', fetch: { upstream: 'ref' } })];
    const r = await extractWeb('https://example.com/old', {
      fetch: globalThis.fetch, upstreams, recipes, upstreamLog: () => {},
    });
    assert.match(r.markdown, /ordinary prose/);
    assert.equal(r.metadata.upstream, 'ref');
    assert.match(r.metadata.extractorReason, /fetched via upstream ref \(node-fetch\)/);
  });
});

describe('reference upstream service start check', () => {
  it('refuses to start without a token unless explicitly allowed', () => {
    assert.match(startupProblem({}), /UPSTREAM_TOKEN/);
    assert.match(startupProblem({ UPSTREAM_TOKEN: '' }), /UPSTREAM_ALLOW_NO_TOKEN=1/);
    assert.match(startupProblem({ UPSTREAM_ALLOW_NO_TOKEN: 'yes' }), /UPSTREAM_TOKEN/);
    assert.equal(startupProblem({ UPSTREAM_TOKEN: 'change-me' }), null);
    assert.equal(startupProblem({ UPSTREAM_ALLOW_NO_TOKEN: '1' }), null);
  });

  it('exits with the message when started directly without a token', () => {
    const script = fileURLToPath(new URL('../examples/upstream-fetcher/server.js', import.meta.url));
    const run = spawnSync(process.execPath, [script], {
      env: { PATH: process.env.PATH, PORT: '0' }, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /UPSTREAM_TOKEN is not set/);
    assert.equal(run.stdout, '');
  });
});
