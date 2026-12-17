import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './helpers/fake-dns.js';
import { createCache } from '../lib/cache.js';
import { UpstreamError } from '../lib/upstreams.js';

// A page fetched through an upstream says so (X-Upstream header, frontmatter
// field upstream), fresh and cached. A failing upstream answers 502
// upstream_failed and leaves nothing in the cache.

const URL_A = 'https://example.com/a';
const PAGE_MD = '# Page A\n\nBody text.';

async function request(app, path, opts = {}) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, opts);
    return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const api = (url, extra = '') => `/api?url=${encodeURIComponent(url)}${extra}`;
const stream = (url, extra = '') => `/api/stream?url=${encodeURIComponent(url)}${extra}`;

function parseSse(body) {
  return body.split('\n\n').filter(Boolean).map((block) => {
    const lines = block.split('\n');
    const event = (lines.find((l) => l.startsWith('event: ')) || '').slice(7).trim();
    const data = (lines.find((l) => l.startsWith('data: ')) || '').slice(6).trim();
    return { event, data: data ? JSON.parse(data) : null };
  });
}

const MCP_HEADERS = { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' };

async function callTool(app, name, args) {
  const res = await request(app, '/mcp', {
    method: 'POST',
    headers: MCP_HEADERS,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const m = res.body.match(/^data: (.+)$/m);
  assert.ok(m, 'expected an SSE data line');
  return JSON.parse(m[1]);
}

function webResult(metadata) {
  return { markdown: PAGE_MD, title: 'Page A', source: 'readability', metadata: { title: 'Page A', quality: 0.9, ...metadata } };
}

function makeApp(extractWebImpl) {
  const cache = createCache(':memory:');
  const calls = { web: 0 };
  const extractWeb = async (...args) => { calls.web++; return extractWebImpl(...args); };
  const app = createApp({ cache, extractWeb });
  return { app, cache, calls };
}

const failing = () => { throw new UpstreamError('up1', 'timeout'); };

describe('GET /api - upstream visibility', () => {
  it('a fresh answer carries X-Upstream and the frontmatter field', async () => {
    const { app } = makeApp(async () => webResult({ upstream: 'up1' }));
    const res = await request(app, api(URL_A, '&frontmatter=true'));
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-upstream'], 'up1');
    assert.equal(res.headers['x-source'], 'readability');
    assert.match(res.body, /^upstream: up1$/m);
  });

  it('a cached answer still carries header and field', async () => {
    const { app, calls } = makeApp(async () => webResult({ upstream: 'up1' }));
    await request(app, api(URL_A, '&frontmatter=true'));
    const res = await request(app, api(URL_A, '&frontmatter=true'));
    assert.equal(calls.web, 1, 'second request is a cache hit');
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-upstream'], 'up1');
    assert.equal(res.headers['x-source'], 'readability');
    assert.match(res.body, /^upstream: up1$/m);
  });

  it('a result without metadata.upstream has neither header nor field', async () => {
    const { app } = makeApp(async () => webResult({}));
    for (let i = 0; i < 2; i++) {
      const res = await request(app, api(URL_A, '&frontmatter=true'));
      assert.equal(res.status, 200);
      assert.equal(res.headers['x-upstream'], undefined);
      assert.doesNotMatch(res.body, /^upstream:/m);
    }
  });

  it('an invalid upstream name never reaches the header', async () => {
    const { app } = makeApp(async () => webResult({ upstream: 'bad name\n' }));
    for (let i = 0; i < 2; i++) {
      const res = await request(app, api(URL_A));
      assert.equal(res.status, 200);
      assert.equal(res.headers['x-upstream'], undefined);
    }
  });

  it('a failing upstream answers 502 upstream_failed and caches nothing', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const { app, cache, calls } = makeApp(failing);
    const res = await request(app, api(URL_A));
    assert.equal(res.status, 502);
    assert.deepEqual(JSON.parse(res.body), {
      error: 'Upstream "up1" failed: timeout',
      code: 'upstream_failed',
      upstream: 'up1',
      reason: 'timeout',
    });
    assert.equal(res.headers['x-upstream'], undefined);
    assert.equal(cache.get(URL_A), null);
    assert.deepEqual(warn.mock.calls[0].arguments, ['Upstream failed:', 'up1', 'timeout', URL_A]);

    const again = await request(app, api(URL_A));
    assert.equal(again.status, 502);
    assert.equal(calls.web, 2, 'nothing cached: the second request extracts again');
  });
});

describe('GET /api/stream - upstream', () => {
  it('a failing upstream arrives as the error event message', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { app } = makeApp(failing);
    const res = await request(app, stream(URL_A));
    const err = parseSse(res.body).find((e) => e.event === 'error');
    assert.ok(err);
    assert.equal(err.data.message, 'Upstream "up1" failed: timeout');
  });

  it('a cached hit with frontmatter carries the upstream field', async () => {
    const { app, calls } = makeApp(async () => webResult({ upstream: 'up1' }));
    await request(app, api(URL_A));
    const res = await request(app, stream(URL_A, '&frontmatter=true'));
    assert.equal(calls.web, 1, 'the stream request is a cache hit');
    const result = parseSse(res.body).find((e) => e.event === 'result');
    assert.ok(result);
    assert.match(result.data.markdown, /^upstream: up1$/m);
  });
});

describe('MCP read_url - upstream', () => {
  it('a failing upstream is a tool error with the message', async () => {
    const { app, cache } = makeApp(failing);
    const j = await callTool(app, 'read_url', { url: URL_A });
    assert.equal(j.result.isError, true);
    assert.equal(j.result.content[0].text, 'Upstream "up1" failed: timeout');
    assert.equal(cache.get(URL_A), null);
  });

  it('a cached answer with frontmatter carries the upstream field', async () => {
    const { app, calls } = makeApp(async () => webResult({ upstream: 'up1' }));
    await callTool(app, 'read_url', { url: URL_A });
    const j = await callTool(app, 'read_url', { url: URL_A, frontmatter: true });
    assert.equal(calls.web, 1, 'second call is a cache hit');
    assert.match(j.result.content[0].text, /^cached: true$/m);
    assert.match(j.result.content[0].text, /^upstream: up1$/m);
  });
});

describe('share refresh - upstream failure', () => {
  function staleRow(cache) {
    const shareId = cache.put({ url: URL_A, title: 'Old A', markdown: '# Old A\n\nOld body.', source: 'readability' }).shareId;
    cache.db.prepare("UPDATE conversions SET created_at = datetime('now', '-2 hours') WHERE url = ?").run(URL_A);
    return shareId;
  }

  it('GET /s/:id serves the stored snapshot', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { app, cache, calls } = makeApp(failing);
    const shareId = staleRow(cache);
    const res = await request(app, `/s/${shareId}`);
    assert.equal(calls.web, 1);
    assert.equal(res.status, 200);
    assert.equal(res.body, '# Old A\n\nOld body.');
  });

  it('MCP get_share serves the stored snapshot', async () => {
    const { app, cache, calls } = makeApp(failing);
    const shareId = staleRow(cache);
    const j = await callTool(app, 'get_share', { id: shareId });
    assert.equal(calls.web, 1);
    assert.equal(j.result.isError, undefined);
    assert.match(j.result.content[0].text, /^refreshed: false$/m);
    assert.match(j.result.content[0].text, /Old body\./);
  });
});
