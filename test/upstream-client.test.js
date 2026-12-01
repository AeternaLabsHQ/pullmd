import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fetchViaUpstream } from '../lib/upstream-client.js';
import { parseUpstreamsConfig, createUpstreamRegistry, UpstreamError } from '../lib/upstreams.js';

const fixtures = JSON.parse(fs.readFileSync(new URL('./fixtures/upstream-contract.json', import.meta.url), 'utf8'));

const OK_BODY = {
  status: 200,
  final_url: 'https://example.com/final',
  content_type: 'text/html; charset=iso-8859-1',
  body: '<p>Grüße</p>',
};

function makeUpstream({ secret, timeoutMs, maxBodyBytes, maxConcurrency } = {}) {
  const cfg = {
    name: 'mine',
    type: 'http_fetcher',
    endpoint: 'https://fetch.example.test/run',
    ...(secret ? { secret_env: 'UP_SECRET' } : {}),
    ...(maxConcurrency ? { max_concurrency: maxConcurrency } : {}),
  };
  const { entries } = parseUpstreamsConfig({ upstreams: [cfg] }, { env: { UP_SECRET: secret } });
  const entry = createUpstreamRegistry(entries).get('mine');
  if (timeoutMs !== undefined) entry.timeoutMs = timeoutMs; // below the config minimum, for fast tests
  if (maxBodyBytes !== undefined) entry.maxBodyBytes = maxBodyBytes;
  return entry;
}

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function stub(responder) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts, body: opts?.body ? JSON.parse(opts.body) : undefined });
    return responder(url, opts);
  };
  fn.calls = calls;
  return fn;
}

// Honors the abort signal like the real fetch does.
function hanging() {
  return stub((_url, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener('abort', () => reject(opts.signal.reason ?? new Error('aborted')), { once: true });
  }));
}

function logger() {
  const lines = [];
  const fn = (line) => lines.push(line);
  fn.lines = lines;
  return fn;
}

async function reason(promise) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof UpstreamError, `expected UpstreamError, got ${err?.name}: ${err?.message}`);
    return err.reason;
  }
  assert.fail('expected a rejection');
}

test('utf8 body: bytes are the UTF-8 of body, content type is rewritten to utf-8', async () => {
  const fetch = stub(() => jsonRes(OK_BODY));
  const out = await fetchViaUpstream(makeUpstream(), 'https://example.com/a', { fetch, log: logger() });
  assert.deepEqual(Buffer.from(out.bytes), Buffer.from(OK_BODY.body, 'utf8'));
  assert.ok(out.bytes instanceof Uint8Array);
  assert.equal(out.contentType, 'text/html; charset=utf-8');
  assert.equal(out.status, 200);
  assert.equal(out.finalUrl, 'https://example.com/final');
  assert.equal(out.engine, null);
});

test('utf8 body with an empty content type becomes text/html', async () => {
  const fetch = stub(() => jsonRes({ ...OK_BODY, content_type: '' }));
  const out = await fetchViaUpstream(makeUpstream(), 'https://example.com/a', { fetch, log: logger() });
  assert.equal(out.contentType, 'text/html; charset=utf-8');
});

test('base64 body: bytes are decoded, content type is unchanged', async () => {
  const fetch = stub(() => jsonRes({
    ...OK_BODY,
    content_type: 'application/pdf',
    body: Buffer.from('%PDF-1.7').toString('base64'),
    body_encoding: 'base64',
  }));
  const out = await fetchViaUpstream(makeUpstream(), 'https://example.com/a.pdf', { fetch, log: logger() });
  assert.equal(Buffer.from(out.bytes).toString('latin1'), '%PDF-1.7');
  assert.equal(out.contentType, 'application/pdf');
  // Own exact-size ArrayBuffer, not a view onto Node's shared Buffer pool.
  assert.equal(out.bytes.byteOffset, 0);
  assert.equal(out.bytes.buffer.byteLength, out.bytes.byteLength);
});

test('base64 body keeps the original parameters', async () => {
  const fetch = stub(() => jsonRes({
    ...OK_BODY, content_type: 'Text/Markdown; charset=UTF-16', body: 'aGk=', body_encoding: 'base64',
  }));
  const out = await fetchViaUpstream(makeUpstream(), 'https://example.com/a', { fetch, log: logger() });
  assert.equal(out.contentType, 'text/plain; charset=UTF-16');
});

test('text/markdown becomes text/plain', async () => {
  const fetch = stub(() => jsonRes({ ...OK_BODY, content_type: 'text/markdown; charset=utf-8', body: '# Hi' }));
  const out = await fetchViaUpstream(makeUpstream(), 'https://example.com/a', { fetch, log: logger() });
  assert.ok(out.contentType.startsWith('text/plain'));
});

test('request body carries exactly the contract fields, redirects are errors', async () => {
  const fetch = stub(() => jsonRes(OK_BODY));
  await fetchViaUpstream(makeUpstream(), 'https://example.com/a', { fetch, log: logger() });
  const { opts, body, url } = fetch.calls[0];
  assert.equal(url, 'https://fetch.example.test/run');
  assert.equal(opts.method, 'POST');
  assert.equal(opts.redirect, 'error');
  assert.equal(opts.headers['Content-Type'], 'application/json');
  assert.deepEqual(Object.keys(body).sort(), ['request_id', 'timeout_ms', 'url']);
  assert.match(body.request_id, /^[0-9a-f]{12}$/);
  assert.equal(body.url, 'https://example.com/a');
});

test('request body carries the hints when they are passed', async () => {
  const fetch = stub(() => jsonRes(OK_BODY));
  await fetchViaUpstream(makeUpstream(), 'https://example.com/a', {
    fetch, log: logger(), waitFor: 'article', waitTimeoutMs: 2000, mobile: false, userAgent: 'UA/1',
  });
  const { body } = fetch.calls[0];
  assert.deepEqual(Object.keys(body).sort(), [
    'mobile', 'request_id', 'timeout_ms', 'url', 'user_agent', 'wait_for', 'wait_timeout_ms',
  ]);
  assert.equal(body.mobile, false);
  assert.equal(body.wait_timeout_ms, 2000);
});

test('Authorization header: absent without secret, Bearer with it', async () => {
  const plain = stub(() => jsonRes(OK_BODY));
  await fetchViaUpstream(makeUpstream(), 'https://example.com/a', { fetch: plain, log: logger() });
  assert.equal('Authorization' in plain.calls[0].opts.headers, false);

  const authed = stub(() => jsonRes(OK_BODY));
  await fetchViaUpstream(makeUpstream({ secret: 'tok' }), 'https://example.com/a', { fetch: authed, log: logger() });
  assert.equal(authed.calls[0].opts.headers.Authorization, 'Bearer tok');
});

test('service error: bad_response, text in the log only', async () => {
  const log = logger();
  const fetch = stub(() => jsonRes({ error: 'boom' }, 500));
  let thrown;
  try {
    await fetchViaUpstream(makeUpstream(), 'https://example.com/a', { fetch, log });
  } catch (err) { thrown = err; }
  assert.ok(thrown instanceof UpstreamError);
  assert.equal(thrown.reason, 'bad_response');
  assert.ok(!thrown.message.includes('boom'));
  assert.equal(log.lines.length, 1);
  assert.match(log.lines[0], /^\[upstreams\] mine request_id=[0-9a-f]{12} \d+ms failed: bad_response/);
  assert.ok(log.lines[0].includes('boom'));
  assert.ok(!log.lines[0].includes('fetch.example.test'));
});

test('service error text: secret redacted, control characters and length cleaned', async () => {
  const log = logger();
  const fetch = stub(() => jsonRes({ error: 'saw Bearer tok\r\nand tok again' }, 500));
  await reason(fetchViaUpstream(makeUpstream({ secret: 'tok' }), 'https://example.com/a', { fetch, log }));
  assert.ok(log.lines[0].includes('[redacted]'));
  assert.ok(!/tok/.test(log.lines[0]));
  assert.equal(log.lines[0].split('\n').length, 1);
  assert.ok(!log.lines[0].includes('\r'));

  const long = logger();
  const fetch2 = stub(() => jsonRes({ error: 'x'.repeat(5000) }, 502));
  await reason(fetchViaUpstream(makeUpstream(), 'https://example.com/a', { fetch: fetch2, log: long }));
  assert.ok(long.lines[0].length < 400);
});

test('fetch rejection is unreachable', async () => {
  const log = logger();
  const fetch = stub(() => { throw new TypeError('fetch failed'); });
  assert.equal(await reason(fetchViaUpstream(makeUpstream(), 'https://example.com/a', { fetch, log })), 'unreachable');
  assert.equal(log.lines.length, 1);
});

test('no answer within timeoutMs is timeout', async () => {
  const started = Date.now();
  const log = logger();
  assert.equal(
    await reason(fetchViaUpstream(makeUpstream({ timeoutMs: 30 }), 'https://example.com/a', { fetch: hanging(), log })),
    'timeout',
  );
  assert.ok(Date.now() - started < 500);
  assert.equal(log.lines.length, 1);
});

test('timeout applies to a transport that ignores the abort signal', async () => {
  const fetch = stub(() => new Promise(() => {}));
  assert.equal(
    await reason(fetchViaUpstream(makeUpstream({ timeoutMs: 30 }), 'https://example.com/a', { fetch, log: logger() })),
    'timeout',
  );
});

test('timer stays armed while the envelope is read', async () => {
  const stalled = new ReadableStream({ start() { /* never delivers */ } });
  const fetch = stub(() => new Response(stalled, { status: 200 }));
  assert.equal(
    await reason(fetchViaUpstream(makeUpstream({ timeoutMs: 30 }), 'https://example.com/a', { fetch, log: logger() })),
    'timeout',
  );
});

test('caller abort rejects with the abort reason and frees the slot', async () => {
  const upstream = makeUpstream({ maxConcurrency: 1 });
  const ctrl = new AbortController();
  const reasonObj = new Error('client went away');
  const log = logger();
  const pending = fetchViaUpstream(upstream, 'https://example.com/a', { fetch: hanging(), signal: ctrl.signal, log });
  setTimeout(() => ctrl.abort(reasonObj), 10);
  await assert.rejects(pending, (err) => {
    assert.equal(err, reasonObj);
    assert.ok(!(err instanceof UpstreamError));
    return true;
  });
  assert.equal(log.lines.length, 0);

  const fetch = stub(() => jsonRes(OK_BODY));
  const out = await fetchViaUpstream(upstream, 'https://example.com/a', { fetch, log: logger(), deadlineAt: Date.now() + 1000 });
  assert.equal(out.status, 200);
});

test('caller abort while waiting for a slot is rethrown as it is', async () => {
  const upstream = makeUpstream({ maxConcurrency: 1 });
  const holder = new AbortController();
  const first = fetchViaUpstream(upstream, 'https://example.com/a', { fetch: hanging(), signal: holder.signal, log: logger() });
  first.catch(() => {});
  const ctrl = new AbortController();
  const reasonObj = new Error('gone');
  const second = fetchViaUpstream(upstream, 'https://example.com/b', { fetch: hanging(), signal: ctrl.signal, log: logger() });
  setTimeout(() => ctrl.abort(reasonObj), 10);
  await assert.rejects(second, (err) => err === reasonObj);
  holder.abort(new Error('done'));
  await first.catch(() => {});
});

test('envelope above the cap is too_large', async () => {
  const upstream = makeUpstream({ maxBodyBytes: 100 });
  const huge = jsonRes({ ...OK_BODY, body: 'a'.repeat(100_000) });
  assert.equal(
    await reason(fetchViaUpstream(upstream, 'https://example.com/a', { fetch: stub(() => huge), log: logger() })),
    'too_large',
  );
});

test('decoded body above maxBodyBytes is too_large', async () => {
  const upstream = makeUpstream({ maxBodyBytes: 10 });
  const utf8 = stub(() => jsonRes({ ...OK_BODY, body: 'a'.repeat(11) }));
  assert.equal(await reason(fetchViaUpstream(upstream, 'https://example.com/a', { fetch: utf8, log: logger() })), 'too_large');

  const b64 = stub(() => jsonRes({ ...OK_BODY, body: Buffer.alloc(11).toString('base64'), body_encoding: 'base64' }));
  assert.equal(await reason(fetchViaUpstream(upstream, 'https://example.com/a', { fetch: b64, log: logger() })), 'too_large');

  const fits = stub(() => jsonRes({ ...OK_BODY, body: Buffer.alloc(10).toString('base64'), body_encoding: 'base64' }));
  const out = await fetchViaUpstream(upstream, 'https://example.com/a', { fetch: fits, log: logger() });
  assert.equal(out.bytes.length, 10);
});

test('broken JSON, missing final_url, bad base64 are bad_response', async () => {
  const cases = {
    'broken JSON': () => new Response('{not json', { status: 200 }),
    'missing final_url': () => { const { final_url: _drop, ...rest } = OK_BODY; return jsonRes(rest); },
    'bad base64': () => jsonRes({ ...OK_BODY, body: '@@@', body_encoding: 'base64' }),
    'base64 with wrong length': () => jsonRes({ ...OK_BODY, body: 'aGk', body_encoding: 'base64' }),
  };
  for (const [label, responder] of Object.entries(cases)) {
    const log = logger();
    assert.equal(await reason(fetchViaUpstream(makeUpstream(), 'https://example.com/a', { fetch: stub(responder), log })), 'bad_response', label);
    assert.equal(log.lines.length, 1, label);
  }
});

test('every invalid response fixture is bad_response', async () => {
  assert.ok(fixtures.response.invalid.length > 10);
  for (const doc of fixtures.response.invalid) {
    const out = await reason(fetchViaUpstream(makeUpstream(), 'https://example.com/a', {
      fetch: stub(() => jsonRes(doc)), log: logger(),
    }));
    assert.equal(out, 'bad_response', JSON.stringify(doc).slice(0, 80));
  }
});

test('final_url that passes the contract regex but is unusable is bad_response', async () => {
  for (const finalUrl of ['https://[', 'http://:80', 'http://x:99999999/', 'https://u:p@h/']) {
    const log = logger();
    const fetch = stub(() => jsonRes({ ...OK_BODY, final_url: finalUrl }));
    assert.equal(await reason(fetchViaUpstream(makeUpstream(), 'https://example.com/a', { fetch, log })), 'bad_response', finalUrl);
    assert.equal(log.lines.length, 1, finalUrl);
    assert.ok(!log.lines[0].includes('u:p'), finalUrl);
  }
});

test('engine: kept when it matches the pattern, otherwise null', async () => {
  const kept = await fetchViaUpstream(makeUpstream(), 'https://example.com/a', {
    fetch: stub(() => jsonRes({ ...OK_BODY, engine: 'browser-1' })), log: logger(),
  });
  assert.equal(kept.engine, 'browser-1');
  const dropped = await fetchViaUpstream(makeUpstream(), 'https://example.com/a', {
    fetch: stub(() => jsonRes({ ...OK_BODY, engine: 'x<script>' })), log: logger(),
  });
  assert.equal(dropped.engine, null);
});

test('deadline in the past is timeout and nothing is called', async () => {
  const fetch = stub(() => jsonRes(OK_BODY));
  const log = logger();
  assert.equal(await reason(fetchViaUpstream(makeUpstream(), 'https://example.com/a', {
    fetch, log, deadlineAt: Date.now() - 1,
  })), 'timeout');
  assert.equal(fetch.calls.length, 0);
  assert.equal(log.lines.length, 1);
});

test('no free slot before the deadline is busy', async () => {
  const upstream = makeUpstream({ maxConcurrency: 1 });
  const holder = new AbortController();
  const first = fetchViaUpstream(upstream, 'https://example.com/a', { fetch: hanging(), signal: holder.signal, log: logger() });
  first.catch(() => {});
  const fetch = stub(() => jsonRes(OK_BODY));
  assert.equal(await reason(fetchViaUpstream(upstream, 'https://example.com/b', {
    fetch, log: logger(), deadlineAt: Date.now() + 30,
  })), 'busy');
  assert.equal(fetch.calls.length, 0);
  holder.abort(new Error('done'));
  await first.catch(() => {});
});

test('timeout_ms in the request is the remaining budget when that is smaller', async () => {
  const fetch = stub(() => jsonRes(OK_BODY));
  await fetchViaUpstream(makeUpstream(), 'https://example.com/a', {
    fetch, log: logger(), now: () => 1_000_000, deadlineAt: 1_005_000,
  });
  assert.equal(fetch.calls[0].body.timeout_ms, 5000);

  const roomy = stub(() => jsonRes(OK_BODY));
  await fetchViaUpstream(makeUpstream(), 'https://example.com/a', {
    fetch: roomy, log: logger(), now: () => 1_000_000, deadlineAt: 1_090_000,
  });
  assert.equal(roomy.calls[0].body.timeout_ms, 30000);
});

test('the slot is released after a failure too', async () => {
  const upstream = makeUpstream({ maxConcurrency: 1 });
  const bad = stub(() => { throw new TypeError('fetch failed'); });
  await reason(fetchViaUpstream(upstream, 'https://example.com/a', { fetch: bad, log: logger() }));
  const out = await fetchViaUpstream(upstream, 'https://example.com/a', {
    fetch: stub(() => jsonRes(OK_BODY)), log: logger(), deadlineAt: Date.now() + 1000,
  });
  assert.equal(out.status, 200);
});
