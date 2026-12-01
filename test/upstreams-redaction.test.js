import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { extractWeb } from './helpers/fake-dns.js';
import { RecipeSchema } from '../lib/recipes.js';
import { parseUpstreamsConfig, createUpstreamRegistry, loadUpstreams, UpstreamError } from '../lib/upstreams.js';
import { createStatusChecker } from '../lib/status.js';

// Secrets and endpoint hosts must stay out of logs, errors and /api/status.
// The default log sinks are the point: no upstreamLog or log is injected, the
// console is captured instead.
const SECRET = 's3cr3t-token-value';
const HOST = 'fetcher.internal.test';
const ENDPOINT = `http://${HOST}/fetch`;
const TARGET = 'https://example.com/article';

const ARTICLE = `<!DOCTYPE html><html><head><title>Real article</title></head><body><article>
<h1>Real article</h1>${'<p>This paragraph is ordinary prose about a perfectly ordinary subject.</p>'.repeat(20)}
</article></body></html>`;
const CHALLENGE = `<!DOCTYPE html><html><head><title>Just a moment...</title>
<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></head>
<body><div id="challenge-running">Checking your browser</div></body></html>`;

const lines = [];
const errors = [];
const sentHeaders = [];
const originals = {};

function capture(level) {
  return (...args) => { lines.push(`${level}: ${util.format(...args)}`); };
}

before(() => {
  for (const level of ['log', 'warn', 'error']) {
    originals[level] = console[level];
    console[level] = capture(level);
  }
});
after(() => {
  for (const [level, fn] of Object.entries(originals)) console[level] = fn;
});

function entries(extra = {}) {
  const upstreams = [{
    name: 'up1', type: 'http_fetcher', endpoint: ENDPOINT, secret_env: 'UP1_TOKEN', ...extra,
  }];
  return parseUpstreamsConfig({ upstreams }, { env: { UP1_TOKEN: SECRET } }).entries;
}

const envelope = (over = {}) => ({
  status: 200,
  final_url: TARGET,
  content_type: 'text/html; charset=utf-8',
  body: Buffer.from(ARTICLE).toString('base64'),
  body_encoding: 'base64',
  engine: 'node-fetch',
  ...over,
});

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

const challengeResponse = () => new Response(CHALLENGE, {
  status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' },
});

// One fetch for everything: the endpoint host is the upstream, anything else
// is the direct fetch of the target.
function stub(upstreamAnswer, direct = challengeResponse) {
  return async (url, init = {}) => {
    if (new URL(url).hostname === HOST) {
      sentHeaders.push(init.headers?.Authorization);
      return upstreamAnswer(url, init);
    }
    return direct(url, init);
  };
}

const recipe = [RecipeSchema.parse({ name: 'via-up', host: 'example.com', fetch: { upstream: 'up1' } })];

async function run(fetch, registryEntries, extra = {}) {
  try {
    const result = await extractWeb(TARGET, {
      fetch, upstreams: createUpstreamRegistry(registryEntries), recipes: recipe, render: 'skip', ...extra,
    });
    return { result };
  } catch (err) {
    errors.push(err);
    return { err };
  }
}

const never = () => new Promise(() => {});

describe('secrets and endpoints stay out of logs, errors and status', () => {
  it('success', async () => {
    const { result, err } = await run(stub(() => json(envelope())), entries());
    assert.equal(err, undefined);
    assert.match(result.markdown, /ordinary prose/);
  });

  it('timeout', async () => {
    const [entry] = entries();
    entry.timeoutMs = 50;
    const { err } = await run(stub(never), [entry]);
    assert.ok(err instanceof UpstreamError && err.reason === 'timeout', String(err));
  });

  it('unreachable', async () => {
    const { err } = await run(stub(() => { throw new TypeError(`connect ECONNREFUSED ${HOST}:80 (${SECRET})`); }), entries());
    assert.ok(err instanceof UpstreamError && err.reason === 'unreachable', String(err));
  });

  it('bad_response from invalid JSON', async () => {
    const { err } = await run(stub(() => new Response(`not json ${SECRET}`, { status: 200 })), entries());
    assert.ok(err instanceof UpstreamError && err.reason === 'bad_response', String(err));
  });

  it('bad_response from a service error echoing the token', async () => {
    const answer = () => json({ error: `bad token ${SECRET}`, retryable: false }, 401);
    const { err } = await run(stub(answer), entries());
    assert.ok(err instanceof UpstreamError && err.reason === 'bad_response', String(err));
  });

  it('too_large', async () => {
    const [entry] = entries({ max_body_bytes: 10 });
    const { err } = await run(stub(() => json(envelope())), [entry]);
    assert.ok(err instanceof UpstreamError && err.reason === 'too_large', String(err));
  });

  it('busy', async () => {
    const [entry] = entries({ max_concurrency: 1 });
    entry.timeoutMs = 400;
    const registryEntries = [entry];
    const fetch = stub(never);
    const first = run(fetch, registryEntries);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await run(fetch, registryEntries, { upstreamDeadlineMs: 50 });
    assert.ok(second.err instanceof UpstreamError && second.err.reason === 'busy', String(second.err));
    const held = await first;
    assert.ok(held.err instanceof UpstreamError && held.err.reason === 'timeout', String(held.err));
  });

  it('a failed challenge chain', async () => {
    const answer = () => json({ error: `bad token ${SECRET}` }, 500);
    const { err } = await run(stub(answer), entries(), { recipes: [] });
    assert.ok(err && /could not fetch it either/.test(err.message), String(err));
  });

  it('status with the upstream down', async () => {
    const down = async () => { throw new TypeError(`getaddrinfo ENOTFOUND ${HOST}`); };
    const checker = createStatusChecker({ fetch: down, env: {}, upstreams: () => entries() });
    const status = await checker();
    assert.deepEqual(status.upstreams, [{ name: 'up1', type: 'http_fetcher', status: 'down', error: 'unreachable' }]);
    const text = JSON.stringify(status);
    assert.equal(text.includes(SECRET), false);
    assert.equal(text.includes(HOST), false);
  });

  it('startup: loading a config file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upstreams-redaction-'));
    try {
      const good = path.join(dir, 'upstreams.json');
      fs.writeFileSync(good, JSON.stringify({
        upstreams: [{ name: 'up1', type: 'http_fetcher', endpoint: ENDPOINT, secret_env: 'UP1_TOKEN' }],
      }));
      const before = lines.length;
      loadUpstreams({ path: good, env: { UP1_TOKEN: SECRET } });
      const startup = lines.slice(before).join('\n');
      assert.match(startup, /loaded/);
      assert.equal(startup.includes(SECRET), false);

      const bad = path.join(dir, 'bad.json');
      fs.writeFileSync(bad, JSON.stringify({
        upstreams: [{ name: 'up1', type: 'http_fetcher', endpoint: ENDPOINT, secret_env: 'UP1_TOKEN', timeout_ms: 'slow' }],
      }));
      const mark = lines.length;
      loadUpstreams({ path: bad, env: { UP1_TOKEN: SECRET } });
      const rejected = lines.slice(mark).join('\n');
      assert.match(rejected, /timeout_ms/);
      assert.equal(rejected.includes(SECRET), false);
      assert.equal(rejected.includes(HOST), false);
    } finally {
      loadUpstreams({});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the secret reached the service, and appears nowhere else', () => {
    // Guards the test itself: the secret was really in play.
    assert.ok(sentHeaders.length >= 7, `only ${sentHeaders.length} upstream calls were made`);
    assert.ok(sentHeaders.every((h) => h === `Bearer ${SECRET}`));

    assert.ok(errors.length >= 7, `only ${errors.length} errors were collected`);
    for (const err of errors) {
      const shown = [err.message, String(err), err.stack ?? '', JSON.stringify(err, Object.getOwnPropertyNames(err))].join('\n');
      assert.equal(shown.includes(SECRET), false, `secret in error: ${err.message}`);
      assert.equal(shown.includes(HOST), false, `endpoint host in error: ${err.message}`);
    }

    const startupLines = lines.filter((l) => l.includes('loaded') || l.includes('endpoint='));
    const runtime = lines.filter((l) => !startupLines.includes(l));
    assert.ok(runtime.some((l) => l.includes('[upstreams]')), 'expected upstream failure lines');
    for (const line of lines) assert.equal(line.includes(SECRET), false, `secret in log: ${line}`);
    for (const line of runtime) assert.equal(line.includes(HOST), false, `endpoint host in log: ${line}`);
  });
});
