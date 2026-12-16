import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractWeb } from './helpers/fake-dns.js';
import { RecipeSchema } from '../lib/recipes.js';
import { parseUpstreamsConfig, createUpstreamRegistry, UpstreamError } from '../lib/upstreams.js';
import { fetchViaUpstream } from '../lib/upstream-client.js';
import { SsrfError } from '../lib/ssrf.js';
import { BotChallengeError } from '../lib/challenge.js';

const CF_BODY = `<!DOCTYPE html><html><head><title>Just a moment...</title>
<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></head>
<body><div id="challenge-running">Checking your browser</div></body></html>`;

const ARTICLE = `<!DOCTYPE html><html><head><title>Real article</title></head><body><article>
<h1>Real article</h1>${'<p>Cloudflare is a CDN vendor. This paragraph is ordinary prose about it.</p>'.repeat(20)}
</article></body></html>`;

const THIN = `<!DOCTYPE html><html><head><title>Thin</title></head><body><div id="app">Loading</div></body></html>`;

function registry(...names) {
  const upstreams = names.map((name) => ({ name, type: 'http_fetcher', endpoint: `http://${name}.upstream.test/fetch` }));
  return createUpstreamRegistry(parseUpstreamsConfig({ upstreams }, { env: {} }).entries);
}

function recipes(fetch = { upstream: 'up1' }, host = 'example.com') {
  return [RecipeSchema.parse({ name: 'via-up', host, fetch })];
}

const utf8 = (s) => new TextEncoder().encode(s);

function stubClient(answer = {}) {
  const calls = [];
  const fn = async (upstream, url, opts) => {
    calls.push({ upstream, url, opts });
    if (answer instanceof Error) throw answer;
    return {
      status: 200,
      contentType: 'text/html; charset=utf-8',
      bytes: utf8(ARTICLE),
      finalUrl: url,
      engine: 'eng-1',
      ...answer,
    };
  };
  fn.calls = calls;
  return fn;
}

function forbiddenFetch() {
  let n = 0;
  const fn = async () => { n++; throw new Error('direct fetch must not be called'); };
  fn.count = () => n;
  return fn;
}

function forbiddenRender() {
  let n = 0;
  const fn = async () => { n++; return ARTICLE; };
  fn.count = () => n;
  return fn;
}

// The real client against a stub transport answering one JSON envelope.
function realClient(envelope) {
  const transport = async () => new Response(JSON.stringify(envelope), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  const calls = [];
  const fn = (upstream, url, opts) => {
    calls.push({ upstream, url, opts });
    return fetchViaUpstream(upstream, url, { ...opts, fetch: transport, log: () => {} });
  };
  fn.calls = calls;
  return fn;
}

const URL_A = 'https://example.com/article';

describe('recipe upstream in the web pipeline', () => {
  it('replaces the direct fetch with the upstream', async () => {
    const fetch = forbiddenFetch();
    const client = stubClient();
    const r = await extractWeb(URL_A, {
      fetch,
      upstreams: registry('up1'),
      upstreamClient: client,
      recipes: recipes({ upstream: 'up1', wait_for: '#main', wait_timeout_ms: 5000, mobile_ua: true }),
    });
    assert.match(r.markdown, /ordinary prose/);
    assert.equal(r.metadata.upstream, 'up1');
    assert.ok(r.metadata.extractorReason.startsWith('fetched via upstream up1 (eng-1)'), r.metadata.extractorReason);
    assert.equal(fetch.count(), 0);
    assert.equal(client.calls.length, 1);
    const { opts } = client.calls[0];
    assert.equal(opts.waitFor, '#main');
    assert.equal(opts.waitTimeoutMs, 5000);
    assert.equal(opts.mobile, true);
    assert.equal(typeof opts.userAgent, 'string');
    assert.ok(opts.userAgent.length > 0);
    // The endpoint is operator-configured: the client gets the unguarded fetch.
    assert.equal(opts.fetch, fetch);
  });

  it('sends a trailing-dot hostname through the recipe upstream too', async () => {
    const fetch = forbiddenFetch();
    const client = stubClient();
    const r = await extractWeb('https://example.com./x', {
      fetch, upstreams: registry('up1'), upstreamClient: client, recipes: recipes(),
    });
    assert.equal(r.metadata.upstream, 'up1');
    assert.equal(client.calls.length, 1);
    assert.equal(fetch.count(), 0);
  });

  it('does not send a URL with embedded credentials to the upstream', async () => {
    const fetch = forbiddenFetch();
    const client = stubClient();
    for (const url of ['https://user:pw@example.com/x', 'https://user@example.com/x', 'https://:pw@example.com/x']) {
      await assert.rejects(extractWeb(url, {
        fetch, upstreams: registry('up1'), upstreamClient: client, recipes: recipes(),
      }), (e) => e.constructor === Error && e.message === 'URLs with embedded credentials are not sent to an upstream');
    }
    assert.equal(client.calls.length, 0);
    assert.equal(fetch.count(), 0);
  });

  it('emits fetching with the upstream name', async () => {
    const events = [];
    await extractWeb(URL_A, {
      fetch: forbiddenFetch(),
      upstreams: registry('up1'),
      upstreamClient: stubClient(),
      recipes: recipes(),
      emit: (stage, data) => events.push([stage, data]),
    });
    assert.deepEqual(events.find(([s]) => s === 'fetching'), ['fetching', { url: URL_A, upstream: 'up1' }]);
  });

  it('rejects with the client error and does not fall back to a direct fetch', async () => {
    const fetch = forbiddenFetch();
    const err = new UpstreamError('up1', 'timeout');
    await assert.rejects(extractWeb(URL_A, {
      fetch, upstreams: registry('up1'), upstreamClient: stubClient(err), recipes: recipes(),
    }), (e) => e === err);
    assert.equal(fetch.count(), 0);
  });

  it('rejects with not_configured when the recipe names an unknown upstream', async () => {
    const fetch = forbiddenFetch();
    const client = stubClient();
    await assert.rejects(extractWeb(URL_A, {
      fetch, upstreams: registry('up1'), upstreamClient: client, recipes: recipes({ upstream: 'nope' }),
    }), (e) => e instanceof UpstreamError && e.reason === 'not_configured' && e.upstream === 'nope');
    assert.equal(client.calls.length, 0);
    assert.equal(fetch.count(), 0);
  });

  it('rejects a final URL the address policy blocks', async () => {
    await assert.rejects(extractWeb(URL_A, {
      fetch: forbiddenFetch(), upstreams: registry('up1'),
      upstreamClient: stubClient({ finalUrl: 'http://localhost/admin' }), recipes: recipes(),
    }), SsrfError);
  });

  it('rejects a target status outside 2xx', async () => {
    await assert.rejects(extractWeb(URL_A, {
      fetch: forbiddenFetch(), upstreams: registry('up1'),
      upstreamClient: stubClient({ status: 404 }), recipes: recipes(),
    }), /Page fetch failed with status 404/);
  });

  it('detects a challenge page in the upstream body', async () => {
    const client = stubClient({ status: 403, contentType: 'text/html', bytes: utf8(CF_BODY) });
    await assert.rejects(extractWeb(URL_A, {
      fetch: forbiddenFetch(), upstreams: registry('up1'), upstreamClient: client, recipes: recipes(),
    }), (e) => e instanceof BotChallengeError && e.vendor === 'Cloudflare');
    assert.equal(client.calls.length, 1);
  });

  it('reads a markdown file as a file, never as native markdown', async () => {
    const md = `# Title\n\n${'text that is long enough to count. '.repeat(5)}\n`;
    const r = await extractWeb('https://example.com/notes.md', {
      fetch: forbiddenFetch(), upstreams: registry('up1'), recipes: recipes(),
      upstreamClient: stubClient({ contentType: 'text/plain; charset=utf-8', bytes: utf8(md) }),
    });
    assert.equal(r.source, 'markdown');
    assert.equal(r.metadata.upstream, 'up1');
  });

  it('reads text/markdown from the real client as a file too', async () => {
    const md = `# Title\n\n${'text that is long enough to count. '.repeat(5)}\n`;
    const client = realClient({
      status: 200, final_url: 'https://example.com/notes.md', content_type: 'text/markdown', body: md,
    });
    const r = await extractWeb('https://example.com/notes.md', {
      fetch: forbiddenFetch(), upstreams: registry('up1'), recipes: recipes(), upstreamClient: client,
    });
    assert.equal(client.calls.length, 1);
    assert.equal(r.source, 'markdown');
  });

  it('hands PDF bytes from the upstream to the document converter', async () => {
    const pdf = utf8('%PDF-1.4\n% fake\n');
    const received = [];
    const r = await extractWeb('https://example.com/doc.pdf', {
      fetch: forbiddenFetch(), upstreams: registry('up1'), recipes: recipes(),
      upstreamClient: stubClient({ contentType: 'application/pdf', bytes: pdf }),
      markitdownClient: async (buf) => { received.push(buf); return { markdown: '# Doc\n\nbody text', title: 'Doc' }; },
    });
    assert.equal(received.length, 1);
    assert.deepEqual(Buffer.from(received[0]), Buffer.from(pdf));
    assert.equal(r.source, 'markitdown');
    assert.equal(r.metadata.upstream, 'up1');
  });

  it('decodes a utf8 envelope as UTF-8 despite a different declared charset', async () => {
    const html = `<!DOCTYPE html><html><head><meta charset="iso-8859-1"><title>Gruss</title></head><body><article>
<h1>Gruss</h1>${'<p>Viele Grüße aus dem Text, ein ganz normaler Absatz mit Inhalt.</p>'.repeat(10)}</article></body></html>`;
    const r = await extractWeb(URL_A, {
      fetch: forbiddenFetch(), upstreams: registry('up1'), recipes: recipes(),
      upstreamClient: realClient({
        status: 200, final_url: URL_A, content_type: 'text/html; charset=iso-8859-1',
        body_encoding: 'utf8', body: html,
      }),
    });
    assert.match(r.markdown, /Grüße/);
  });

  it('skips a forced render and says so', async () => {
    for (const opts of [{ render: 'force' }, { extractor: 'playwright' }]) {
      const renderClient = forbiddenRender();
      const r = await extractWeb(URL_A, {
        ...opts, renderClient,
        fetch: forbiddenFetch(), upstreams: registry('up1'), upstreamClient: stubClient(), recipes: recipes(),
      });
      assert.equal(renderClient.count(), 0, JSON.stringify(opts));
      assert.match(r.metadata.extractorReason, /render skipped: content came from an upstream/);
    }
  });

  it('does not render a thin page that came from an upstream', async () => {
    // Control: the same page from a direct fetch does trigger a render.
    const control = forbiddenRender();
    await extractWeb(URL_A, {
      renderClient: control,
      fetch: async () => new Response(THIN, { headers: { 'content-type': 'text/html' } }),
    });
    assert.equal(control.count(), 1);

    const renderClient = forbiddenRender();
    const r = await extractWeb(URL_A, {
      renderClient,
      fetch: forbiddenFetch(), upstreams: registry('up1'), recipes: recipes(),
      upstreamClient: stubClient({ bytes: utf8(THIN) }),
    });
    assert.equal(renderClient.count(), 0);
    assert.doesNotMatch(r.metadata.extractorReason, /render skipped/);
  });

  it('uses the upstream in comments mode too', async () => {
    const fetch = forbiddenFetch();
    const r = await extractWeb(URL_A, {
      comments: true,
      fetch, upstreams: registry('up1'), upstreamClient: stubClient(), recipes: recipes(),
    });
    assert.equal(r.metadata.upstream, 'up1');
    assert.equal(fetch.count(), 0);
  });

  it('fetches the page of a YouTube URL through the upstream, transcript from the sidecar', async () => {
    const prev = process.env.MARKITDOWN_YOUTUBE; process.env.MARKITDOWN_YOUTUBE = 'true';
    try {
      let direct = 0;
      let sidecarHtml = null;
      const client = stubClient();
      const url = 'https://www.youtube.com/watch?v=abc123';
      const r = await extractWeb(url, {
        fetch: async () => { direct++; return new Response(ARTICLE, { headers: { 'content-type': 'text/html' } }); },
        upstreams: registry('up1'), upstreamClient: client,
        recipes: recipes({ upstream: 'up1' }, 'www.youtube.com'),
        youtubeClient: async (html) => {
          sidecarHtml = html;
          return { markdown: 'transcript text', title: 'Video', fields: {} };
        },
      });
      assert.equal(client.calls.length, 1);
      assert.equal(direct, 0);
      assert.equal(sidecarHtml, ARTICLE);
      assert.equal(r.source, 'youtube');
      assert.match(r.markdown, /transcript text/);
      assert.equal(r.metadata.upstream, 'up1');
    } finally {
      if (prev === undefined) delete process.env.MARKITDOWN_YOUTUBE; else process.env.MARKITDOWN_YOUTUBE = prev;
    }
  });

  it('accepts a 204 answer with a body', async () => {
    const r = await extractWeb(URL_A, {
      fetch: forbiddenFetch(), upstreams: registry('up1'), recipes: recipes(),
      upstreamClient: stubClient({ status: 204 }),
    });
    assert.equal(r.metadata.statusCode, 204);
  });

  it('accepts a 205 answer with a body', async () => {
    const r = await extractWeb(URL_A, {
      fetch: forbiddenFetch(), upstreams: registry('up1'), recipes: recipes(),
      upstreamClient: stubClient({ status: 205 }),
    });
    assert.equal(r.metadata.statusCode, 205);
    assert.match(r.markdown, /ordinary prose/);
  });

  it('rejects a 304 answer', async () => {
    await assert.rejects(extractWeb(URL_A, {
      fetch: forbiddenFetch(), upstreams: registry('up1'), recipes: recipes(),
      upstreamClient: stubClient({ status: 304 }),
    }), /Page fetch failed with status 304/);
  });

  it('rejects a target the address policy blocks without calling the upstream', async () => {
    const client = stubClient();
    await assert.rejects(extractWeb('http://localhost/x', {
      fetch: forbiddenFetch(), upstreams: registry('up1'), upstreamClient: client,
      recipes: recipes({ upstream: 'up1' }, 'localhost'),
    }), SsrfError);
    assert.equal(client.calls.length, 0);
  });

  it('hands the log sink to the client', async () => {
    const log = () => {};
    const client = stubClient();
    await extractWeb(URL_A, {
      fetch: forbiddenFetch(), upstreams: registry('up1'), recipes: recipes(), upstreamClient: client, upstreamLog: log,
    });
    assert.equal(client.calls[0].opts.log, log);
  });

  it('changes nothing without an upstream', async () => {
    const r = await extractWeb(URL_A, {
      fetch: async () => new Response(ARTICLE, { headers: { 'content-type': 'text/html' } }),
      recipes: [RecipeSchema.parse({ name: 'plain', host: 'example.com' })],
      render: 'skip',
    });
    assert.equal(r.metadata.upstream, undefined);
    assert.doesNotMatch(r.metadata.extractorReason || '', /upstream/);
  });
});
