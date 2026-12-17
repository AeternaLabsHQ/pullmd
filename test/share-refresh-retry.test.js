import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.js';
import { createCache } from '../lib/cache.js';
import { refreshShareEntry, REFRESH_RETRY_MS } from '../lib/share-refresh.js';

// A stale share link whose source fails must not fetch the source again on
// every view: after a bot challenge each attempt walks the whole upstream
// chain, and anyone who has the link could drive that load.

const URL_A = 'https://example.com/a';
const URL_B = 'https://example.com/b';
const OLD = '# Old\n\nOld text.';
const fresh = { title: 'New', markdown: '# New\n\nNew text.', source: 'web', metadata: {} };

function stale(cache, url = URL_A) {
  const { shareId } = cache.put({ url, title: 'Old', markdown: OLD, source: 'web' });
  cache.db.prepare("UPDATE conversions SET created_at = datetime('now', '-2 hours') WHERE url = ?").run(url);
  return shareId;
}

function setup(answer) {
  const cache = createCache(':memory:');
  const calls = [];
  let time = 1_000_000;
  const refresh = (shareId) => refreshShareEntry(cache.getByShareId(shareId), {
    cache,
    extractWeb: async (url) => { calls.push(url); return answer(calls.length); },
    isRedditUrl: () => false,
    isHnUrl: () => false,
    client: 'api',
    now: () => time,
  });
  return { cache, calls, refresh, advance: (ms) => { time += ms; } };
}

const boom = () => { throw new Error('bot challenge'); };

describe('share refresh - failed source', () => {
  it('does not fetch again until the retry time has passed', async () => {
    const t = setup((n) => (n === 1 ? boom() : fresh));
    const id = stale(t.cache);
    await assert.rejects(t.refresh(id), /bot challenge/);

    t.advance(REFRESH_RETRY_MS - 1);
    assert.deepEqual(await t.refresh(id), { markdown: OLD, source: 'web', refreshed: false });
    assert.equal(t.calls.length, 1);

    t.advance(1);
    const r = await t.refresh(id);
    assert.equal(r.refreshed, true);
    assert.equal(r.markdown, fresh.markdown);
    assert.equal(t.calls.length, 2);
  });

  it('waits after a result that must not be stored, too', async () => {
    const t = setup(() => ({ ...fresh, noStore: true }));
    const id = stale(t.cache);
    assert.equal((await t.refresh(id)).markdown, OLD);
    assert.equal((await t.refresh(id)).markdown, OLD);
    assert.equal(t.calls.length, 1);
    t.advance(REFRESH_RETRY_MS);
    await t.refresh(id);
    assert.equal(t.calls.length, 2);
  });

  it('keeps the age of the stored copy, so GET /api and retention are unaffected', async () => {
    const t = setup(boom);
    const id = stale(t.cache);
    const before = t.cache.getByShareId(id).created_at;
    await assert.rejects(t.refresh(id));
    await t.refresh(id);
    assert.equal(t.cache.getByShareId(id).created_at, before);
  });

  it('counts per page', async () => {
    const t = setup(boom);
    const a = stale(t.cache, URL_A);
    const b = stale(t.cache, URL_B);
    await assert.rejects(t.refresh(a));
    await assert.rejects(t.refresh(b));
    assert.deepEqual(t.calls, [URL_A, URL_B]);
  });

  it('fetches once for views that arrive at the same time', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const t = setup(async () => { await gate; return fresh; });
    const id = stale(t.cache);
    const views = [t.refresh(id), t.refresh(id), t.refresh(id)];
    release();
    for (const r of await Promise.all(views)) assert.equal(r.markdown, fresh.markdown);
    assert.equal(t.calls.length, 1);
  });

  it('GET /s/:id and MCP get_share share the wait', async () => {
    const cache = createCache(':memory:');
    const calls = [];
    const app = createApp({ cache, extractWeb: async (url) => { calls.push(url); boom(); } });
    const id = stale(cache);
    const server = app.listen(0);
    try {
      await new Promise((r) => server.once('listening', r));
      const base = `http://localhost:${server.address().port}`;
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${base}/s/${id}`);
        assert.equal(res.status, 200);
        assert.match(await res.text(), /Old text/);
      }
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_share', arguments: { id } } }),
      });
      assert.match(await res.text(), /Old text/);
      assert.equal(calls.length, 1);
    } finally {
      server.close();
    }
  });
});
