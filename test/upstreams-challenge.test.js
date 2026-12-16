import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractWeb } from './helpers/fake-dns.js';
import { parseUpstreamsConfig, createUpstreamRegistry, UpstreamError } from '../lib/upstreams.js';
import { SsrfError } from '../lib/ssrf.js';
import { BotChallengeError } from '../lib/challenge.js';

const CF_BODY = `<!DOCTYPE html><html><head><title>Just a moment...</title>
<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></head>
<body><div id="challenge-running">Checking your browser</div></body></html>`;

const ARTICLE = `<!DOCTYPE html><html><head><title>Real article</title></head><body><article>
<h1>Real article</h1>${'<p>Cloudflare is a CDN vendor. This paragraph is ordinary prose about it.</p>'.repeat(20)}
</article></body></html>`;

const THIN = `<!DOCTYPE html><html><head><title>Thin</title></head><body><div id="app">Loading</div></body></html>`;

const URL_A = 'https://example.com/article';

const utf8 = (s) => new TextEncoder().encode(s);

// Entries are names or partial config objects, in file order.
function registry(...items) {
  const upstreams = items.map((item) => {
    const cfg = typeof item === 'string' ? { name: item } : item;
    return { type: 'http_fetcher', endpoint: `http://${cfg.name}.upstream.test/fetch`, ...cfg };
  });
  return createUpstreamRegistry(parseUpstreamsConfig({ upstreams }, { env: {} }).entries);
}

const headerChallenge = async () => new Response(CF_BODY, {
  status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
});
const bodyChallenge = async () => new Response(CF_BODY, { status: 200, headers: { 'content-type': 'text/html' } });

// answers: { name: answer } where answer is an Error to throw, a function
// (upstream, url, opts) => answer, or fields overriding a good page.
function stubClient(answers = {}) {
  const calls = [];
  const fn = async (upstream, url, opts) => {
    calls.push(upstream.name);
    let answer = answers[upstream.name] ?? {};
    if (typeof answer === 'function') answer = await answer(upstream, url, opts);
    if (answer instanceof Error) throw answer;
    return {
      status: 200,
      contentType: 'text/html; charset=utf-8',
      bytes: utf8(ARTICLE),
      finalUrl: url,
      engine: null,
      ...answer,
    };
  };
  fn.calls = calls;
  return fn;
}

function run(fetch, upstreams, client, extra = {}) {
  const logs = [];
  const p = extractWeb(URL_A, {
    fetch, upstreams, upstreamClient: client, upstreamLog: (l) => logs.push(l), render: 'skip', ...extra,
  });
  return { p, logs };
}

const isChainFailure = (e) => e instanceof BotChallengeError
  && e.vendor === 'Cloudflare' && e.status === 403 && e.upstreamsTried === true;

describe('challenge chain', () => {
  it('a header challenge on the direct fetch tries the upstreams', async () => {
    const client = stubClient();
    const { p } = run(headerChallenge, registry('a'), client);
    const r = await p;
    assert.equal(r.metadata.upstream, 'a');
    assert.equal(r.metadata.statusCode, 200);
    assert.match(r.markdown, /ordinary prose/);
    assert.deepEqual(client.calls, ['a']);
  });

  it('a body challenge on the direct fetch tries the upstreams', async () => {
    const client = stubClient();
    const { p } = run(bodyChallenge, registry('a'), client);
    const r = await p;
    assert.equal(r.metadata.upstream, 'a');
    assert.deepEqual(client.calls, ['a']);
  });

  it('tries the upstreams in file order until one succeeds', async () => {
    const client = stubClient({ a: new UpstreamError('a', 'unreachable') });
    const { p, logs } = run(headerChallenge, registry('a', 'b'), client);
    const r = await p;
    assert.deepEqual(client.calls, ['a', 'b']);
    assert.equal(r.metadata.upstream, 'b');
    assert.ok(
      r.metadata.extractorReason.startsWith('bot challenge (Cloudflare) on direct fetch | fetched via upstream b'),
      r.metadata.extractorReason,
    );
    assert.deepEqual(logs, ['[upstreams] a failed in challenge chain: unreachable']);
  });

  it('stops at the first success', async () => {
    const client = stubClient();
    const { p } = run(headerChallenge, registry('a', 'b'), client);
    assert.equal((await p).metadata.upstream, 'a');
    assert.deepEqual(client.calls, ['a']);
  });

  it('skips an upstream with on_challenge false', async () => {
    const client = stubClient();
    const { p } = run(headerChallenge, registry({ name: 'a', on_challenge: false }, 'b'), client);
    assert.equal((await p).metadata.upstream, 'b');
    assert.deepEqual(client.calls, ['b']);
  });

  it('counts a challenge page from an upstream as a failure', async () => {
    const client = stubClient({ a: { status: 403, contentType: 'text/html', bytes: utf8(CF_BODY) } });
    const { p, logs } = run(headerChallenge, registry('a', 'b'), client);
    assert.equal((await p).metadata.upstream, 'b');
    assert.deepEqual(client.calls, ['a', 'b']);
    assert.deepEqual(logs, ['[upstreams] a failed in challenge chain: challenge']);
  });

  it('counts a blocked final URL as a failure and never surfaces the SsrfError', async () => {
    const blocked = { finalUrl: 'http://localhost/admin' };
    const ok = stubClient({ a: blocked });
    const first = run(headerChallenge, registry('a', 'b'), ok);
    assert.equal((await first.p).metadata.upstream, 'b');
    assert.deepEqual(first.logs, ['[upstreams] a failed in challenge chain: ssrf']);

    const all = stubClient({ a: blocked, b: blocked });
    const { p } = run(headerChallenge, registry('a', 'b'), all);
    await assert.rejects(p, (e) => !(e instanceof SsrfError) && isChainFailure(e));
    assert.deepEqual(all.calls, ['a', 'b']);
  });

  it('counts a target status outside 2xx as a failure', async () => {
    const client = stubClient({ a: { status: 500 } });
    const { p, logs } = run(headerChallenge, registry('a', 'b'), client);
    assert.equal((await p).metadata.upstream, 'b');
    assert.deepEqual(logs, ['[upstreams] a failed in challenge chain: status 500']);
  });

  it('logs any other error as error', async () => {
    const client = stubClient({ a: new TypeError('secret detail') });
    const { p, logs } = run(headerChallenge, registry('a', 'b'), client);
    assert.equal((await p).metadata.upstream, 'b');
    assert.deepEqual(logs, ['[upstreams] a failed in challenge chain: error']);
  });

  it('rejects with the original challenge when every upstream fails', async () => {
    const client = stubClient({ a: new UpstreamError('a', 'timeout'), b: new UpstreamError('b', 'busy') });
    const { p, logs } = run(headerChallenge, registry('a', 'b'), client);
    await assert.rejects(p, (e) => {
      assert.ok(isChainFailure(e));
      assert.match(e.message, /could not fetch it either/);
      assert.match(e.message, /POST \/api\/html/);
      return true;
    });
    assert.deepEqual(logs, [
      '[upstreams] a failed in challenge chain: timeout',
      '[upstreams] b failed in challenge chain: busy',
    ]);
  });

  it('counts a URL with embedded credentials as a failed attempt without calling an upstream', async () => {
    const client = stubClient();
    const logs = [];
    const p = extractWeb('https://user:pw@example.com/article', {
      fetch: headerChallenge, upstreams: registry('a', 'b'), upstreamClient: client,
      upstreamLog: (l) => logs.push(l), render: 'skip',
    });
    await assert.rejects(p, isChainFailure);
    assert.deepEqual(client.calls, []);
    assert.deepEqual(logs, [
      '[upstreams] a failed in challenge chain: error',
      '[upstreams] b failed in challenge chain: error',
    ]);
  });

  it('cancels the unread body of the challenge response before the chain runs', async () => {
    let cancelled = false;
    const fetch = async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(utf8(CF_BODY)); },
      cancel() { cancelled = true; },
    }), { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } });
    let cancelledAtCall = null;
    const client = stubClient({ a: () => { cancelledAtCall = cancelled; return {}; } });
    const { p } = run(fetch, registry('a'), client);
    assert.equal((await p).metadata.upstream, 'a');
    assert.equal(cancelledAtCall, true);
  });

  it('rethrows the original challenge unchanged without upstreams', async () => {
    const client = stubClient();
    const { p, logs } = run(headerChallenge, createUpstreamRegistry([]), client);
    await assert.rejects(p, (e) => {
      assert.ok(e instanceof BotChallengeError);
      assert.equal(e.message, new BotChallengeError('Cloudflare', 403).message);
      assert.equal(e.upstreamsTried, false);
      return true;
    });
    assert.deepEqual(client.calls, []);
    assert.deepEqual(logs, []);
  });

  it('rethrows the original challenge when no upstream has on_challenge', async () => {
    const client = stubClient();
    const { p } = run(headerChallenge, registry({ name: 'a', on_challenge: false }), client);
    await assert.rejects(p, (e) => e instanceof BotChallengeError && e.upstreamsTried === false);
    assert.deepEqual(client.calls, []);
  });

  it('stops trying when the total deadline has passed', async () => {
    let t = 1_000_000;
    const client = stubClient({
      a: () => { t += 90_001; return new UpstreamError('a', 'timeout'); },
    });
    const { p } = run(headerChallenge, registry('a', 'b'), client, { upstreamNow: () => t });
    await assert.rejects(p, isChainFailure);
    assert.deepEqual(client.calls, ['a']);
  });

  it('tries nothing when the budget is gone before the first attempt', async () => {
    const client = stubClient();
    const { p } = run(headerChallenge, registry('a', 'b'), client, { upstreamDeadlineMs: 0 });
    await assert.rejects(p, isChainFailure);
    assert.deepEqual(client.calls, []);
  });

  it('ends the chain on an abort of the caller signal and rethrows it as is', async () => {
    const ctrl = new AbortController();
    const reason = new Error('caller went away');
    const client = stubClient({
      a: () => { ctrl.abort(reason); return ctrl.signal.reason; },
    });
    const { p, logs } = run(headerChallenge, registry('a', 'b'), client, { signal: ctrl.signal });
    await assert.rejects(p, (e) => e === reason);
    assert.deepEqual(client.calls, ['a']);
    assert.deepEqual(logs, []);
  });

  it('uses the chain for a YouTube URL like for any page', async () => {
    const prev = process.env.MARKITDOWN_YOUTUBE; process.env.MARKITDOWN_YOUTUBE = 'true';
    try {
      const client = stubClient();
      const r = await extractWeb('https://www.youtube.com/watch?v=abc123', {
        fetch: headerChallenge, upstreams: registry('a'), upstreamClient: client, upstreamLog: () => {},
        youtubeClient: async () => ({ markdown: 'transcript text', title: 'Video', fields: {} }),
      });
      assert.deepEqual(client.calls, ['a']);
      assert.equal(r.source, 'youtube');
      assert.equal(r.metadata.upstream, 'a');
    } finally {
      if (prev === undefined) delete process.env.MARKITDOWN_YOUTUBE; else process.env.MARKITDOWN_YOUTUBE = prev;
    }
  });

  it('does not use the chain for a challenge at render time', async () => {
    const client = stubClient();
    let renders = 0;
    const r = await extractWeb(URL_A, {
      fetch: async () => new Response(THIN, { headers: { 'content-type': 'text/html' } }),
      renderClient: async () => { renders++; return CF_BODY; },
      upstreams: registry('a'), upstreamClient: client, upstreamLog: () => {},
    });
    assert.equal(renders, 1);
    assert.deepEqual(client.calls, []);
    assert.equal(r.metadata.upstream, undefined);
    assert.match(r.metadata.extractorReason, /bot-protection challenge/);
  });
});
