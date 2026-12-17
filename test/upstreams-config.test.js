import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  UPSTREAM_NAME_RE,
  UPSTREAM_REASONS,
  UpstreamError,
  LimiterTimeoutError,
  createLimiter,
  resolveUpstreamsPath,
  parseUpstreamsConfig,
  createUpstreamRegistry,
  loadUpstreams,
  getUpstreams,
} from '../lib/upstreams.js';

const MAX = 1024 * 1024;

function up(extra = {}) {
  return { name: 'a', type: 'http_fetcher', endpoint: 'https://fetch.example/run', ...extra };
}

describe('upstreams: constants and errors', () => {
  it('exposes the name pattern and the closed reason list', () => {
    assert.ok(UPSTREAM_NAME_RE.test('a'));
    assert.ok(UPSTREAM_NAME_RE.test('my-fetcher-2'));
    assert.ok(!UPSTREAM_NAME_RE.test('Bad_Name'));
    assert.ok(!UPSTREAM_NAME_RE.test('-x'));
    assert.ok(!UPSTREAM_NAME_RE.test('a'.repeat(33)));
    assert.deepEqual(UPSTREAM_REASONS, [
      'timeout', 'unreachable', 'bad_response', 'too_large', 'busy', 'not_configured',
    ]);
  });

  it('UpstreamError carries upstream, reason and a stable code', () => {
    const e = new UpstreamError('a', 'busy');
    assert.ok(e instanceof Error);
    assert.equal(e.name, 'UpstreamError');
    assert.equal(e.upstream, 'a');
    assert.equal(e.reason, 'busy');
    assert.equal(e.code, 'upstream_failed');
    assert.equal(e.message, 'Upstream "a" failed: busy');
  });
});

describe('parseUpstreamsConfig', () => {
  it('maps a valid file with all fields and keeps the secret off the enumerable surface', () => {
    const { entries, notes } = parseUpstreamsConfig({
      upstreams: [up({
        timeout_ms: 5000,
        max_body_bytes: 2048,
        max_concurrency: 4,
        on_challenge: false,
        secret_env: 'UP_TOKEN',
      })],
    }, { env: { UP_TOKEN: 'tok' }, maxBytes: MAX });
    const registry = createUpstreamRegistry(entries);
    assert.equal(registry.all.length, 1);
    const e = registry.get('a');
    assert.equal(e.name, 'a');
    assert.equal(e.type, 'http_fetcher');
    assert.equal(e.endpoint, 'https://fetch.example/run');
    assert.equal(e.timeoutMs, 5000);
    assert.equal(e.maxBodyBytes, 2048);
    assert.equal(e.maxConcurrency, 4);
    assert.equal(e.onChallenge, false);
    assert.equal(typeof e.limiter.acquire, 'function');
    assert.equal(e.secret, 'tok');
    assert.ok(!Object.keys(e).includes('secret'));
    assert.ok(!JSON.stringify(e).includes('tok'));
    assert.deepEqual(notes, []);
  });

  it('applies defaults when only name, type and endpoint are given', () => {
    const { entries } = parseUpstreamsConfig({ upstreams: [up()] }, { env: {}, maxBytes: MAX });
    const e = entries[0];
    assert.equal(e.timeoutMs, 30000);
    assert.equal(e.maxConcurrency, 2);
    assert.equal(e.onChallenge, true);
    assert.equal(e.maxBodyBytes, MAX);
    assert.equal(e.secret, null);
  });

  it('clamps max_body_bytes above maxBytes and notes the upstream', () => {
    const { entries, notes } = parseUpstreamsConfig(
      { upstreams: [up({ max_body_bytes: MAX * 10 })] },
      { env: {}, maxBytes: MAX },
    );
    assert.equal(entries[0].maxBodyBytes, MAX);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /"a"/);
  });

  const bad = [
    ['unknown field', { upstreams: [up({ extra: 1 })] }],
    ['unknown top-level field', { upstreams: [up()], more: true }],
    ['type proxy', { upstreams: [up({ type: 'proxy' })] }],
    ['duplicate name', { upstreams: [up(), up()] }],
    ['bad name', { upstreams: [up({ name: 'Bad_Name' })] }],
    ['credentials in endpoint', { upstreams: [up({ endpoint: 'http://user:pw@host/fetch' })] }],
    ['username only in endpoint', { upstreams: [up({ endpoint: 'http://user@host/fetch' })] }],
    ['ftp endpoint', { upstreams: [up({ endpoint: 'ftp://host/x' })] }],
    ['unparsable endpoint', { upstreams: [up({ endpoint: 'not a url' })] }],
    ['secret_env with unset variable', { upstreams: [up({ secret_env: 'UP_MISSING' })] }],
    ['secret_env with empty variable', { upstreams: [up({ secret_env: 'UP_EMPTY' })] }],
    ['secret_env with control chars', { upstreams: [up({ secret_env: 'UP_CTRL' })] }],
    ['secret_env bad name', { upstreams: [up({ secret_env: '1BAD' })] }],
    ['timeout_ms 999', { upstreams: [up({ timeout_ms: 999 })] }],
    ['timeout_ms 60001', { upstreams: [up({ timeout_ms: 60001 })] }],
    ['max_concurrency 0', { upstreams: [up({ max_concurrency: 0 })] }],
    ['max_concurrency 33', { upstreams: [up({ max_concurrency: 33 })] }],
    ['max_body_bytes 0', { upstreams: [up({ max_body_bytes: 0 })] }],
    ['root is an array', []],
  ];
  for (const [label, raw] of bad) {
    it(`rejects: ${label}`, () => {
      assert.throws(
        () => parseUpstreamsConfig(raw, {
          env: { UP_EMPTY: '', UP_CTRL: 'a\nb' },
          maxBytes: MAX,
        }),
        Error,
      );
    });
  }

  for (const [label, value] of [
    ['a character above U+00FF', 'tok\u20acen'],
    ['a character in U+0080..U+00FF', 'tok\u00e9n'],
    ['a space', 'tok en'],
    ['DEL', 'tok\u007fen'],
  ]) {
    it(`rejects a secret with ${label}, naming field and upstream but not the value`, () => {
      assert.throws(
        () => parseUpstreamsConfig({ upstreams: [up({ secret_env: 'UP_ODD' })] }, { env: { UP_ODD: value }, maxBytes: MAX }),
        (err) => {
          assert.match(err.message, /upstream "a" field secret_env/);
          assert.match(err.message, /UP_ODD/);
          assert.ok(!err.message.includes(value), err.message);
          assert.ok(!err.message.includes('tok'), err.message);
          return true;
        },
      );
    });
  }

  it('accepts a secret of printable ASCII', () => {
    const value = '!Az09-._~+/=#$%&*@^|';
    const { entries } = parseUpstreamsConfig({ upstreams: [up({ secret_env: 'UP_OK' })] }, { env: { UP_OK: value }, maxBytes: MAX });
    assert.equal(entries[0].secret, value);
  });

  it('error messages never contain secret or credential values', () => {
    const env = { UP_CTRL: 'supersecret\nvalue' };
    for (const raw of [
      { upstreams: [up({ endpoint: 'http://user:pw@host/fetch' })] },
      { upstreams: [up({ secret_env: 'UP_CTRL' })] },
    ]) {
      try {
        parseUpstreamsConfig(raw, { env, maxBytes: MAX });
        assert.fail('should have thrown');
      } catch (err) {
        assert.ok(!err.message.includes('pw'), err.message);
        assert.ok(!err.message.includes('supersecret'), err.message);
        assert.match(err.message, /"a"/);
      }
    }
  });
});

describe('createUpstreamRegistry', () => {
  it('keeps file order for onChallenge, skips on_challenge false, get() misses are undefined', () => {
    const { entries } = parseUpstreamsConfig({
      upstreams: [
        up({ name: 'one' }),
        up({ name: 'two', on_challenge: false }),
        up({ name: 'three' }),
      ],
    }, { env: {}, maxBytes: MAX });
    const registry = createUpstreamRegistry(entries);
    assert.deepEqual(registry.all.map((e) => e.name), ['one', 'two', 'three']);
    assert.deepEqual(registry.onChallenge.map((e) => e.name), ['one', 'three']);
    assert.equal(registry.get('two').name, 'two');
    assert.equal(registry.get('nope'), undefined);
  });
});

describe('resolveUpstreamsPath', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pullmd-up-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('env wins, even when the file is absent', () => {
    fs.mkdirSync(path.join(dir, 'data'));
    fs.writeFileSync(path.join(dir, 'data', 'upstreams.json'), '{}');
    assert.equal(
      resolveUpstreamsPath({ PULLMD_UPSTREAMS_FILE: '/x/y.json' }, dir),
      '/x/y.json',
    );
  });

  it('uses <cwd>/data/upstreams.json only when it exists, else null', () => {
    assert.equal(resolveUpstreamsPath({}, dir), null);
    fs.mkdirSync(path.join(dir, 'data'));
    fs.writeFileSync(path.join(dir, 'data', 'upstreams.json'), '{}');
    assert.equal(resolveUpstreamsPath({}, dir), path.join(dir, 'data', 'upstreams.json'));
  });
});

describe('loadUpstreams', () => {
  let dir;
  let warns;
  let logs;
  const warn = (m) => warns.push(m);
  const log = (m) => logs.push(m);
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pullmd-up-'));
    warns = [];
    logs = [];
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const write = (content) => {
    const p = path.join(dir, 'upstreams.json');
    fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
    return p;
  };
  const env = { UP_EMPTY: '', UP_CTRL: 'a\nb' };

  it('loads a valid file, logs one line per file and one per upstream, sets module state', () => {
    const p = write({
      upstreams: [up({ name: 'one' }), up({ name: 'two', on_challenge: false, secret_env: 'UP_OK' })],
    });
    const registry = loadUpstreams({ path: p, env: { UP_OK: 'tok' }, warn, log });
    assert.equal(registry.all.length, 2);
    assert.equal(getUpstreams(), registry);
    assert.deepEqual(warns, []);
    assert.equal(logs.length, 3);
    assert.equal(logs[0], `[upstreams] loaded ${p}: 2 upstream(s)`);
    assert.match(logs[1], /^\[upstreams\] .*one.*http_fetcher.*https:\/\/fetch\.example\/run.*on_challenge/);
    assert.match(logs[2], /on_challenge.*false/);
    assert.ok(!logs.join('\n').includes('tok'));
  });

  it('mentions a clamped max_body_bytes in the startup line', () => {
    const p = write({ upstreams: [up({ max_body_bytes: 2 ** 40 })] });
    loadUpstreams({ path: p, env: {}, warn, log });
    assert.match(logs[0], /"a"/);
    assert.match(logs[0], /clamp/);
  });

  it('missing file at the default path gives an empty registry and no warning', () => {
    const r = loadUpstreams({ path: path.join(dir, 'nope.json'), env: {}, warn, log });
    assert.equal(r.all.length, 0);
    assert.equal(getUpstreams(), r);
    assert.deepEqual(warns, []);
  });

  it('missing file named by PULLMD_UPSTREAMS_FILE gives an empty registry and one warning', () => {
    const missing = path.join(dir, 'nope.json');
    const r = loadUpstreams({ path: missing, explicit: true, env: {}, warn, log });
    assert.equal(r.all.length, 0);
    assert.equal(getUpstreams(), r);
    assert.deepEqual(warns, [
      `[upstreams] PULLMD_UPSTREAMS_FILE is set but ${missing} does not exist; no upstreams loaded`,
    ]);
    assert.deepEqual(logs, []);
  });

  it('warns once for a secret that is not printable ASCII, without the value', () => {
    const p = write({ upstreams: [up({ secret_env: 'UP_ODD' })] });
    const r = loadUpstreams({ path: p, env: { UP_ODD: 'tok\u20acen' }, warn, log });
    assert.equal(r.all.length, 0);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /upstream "a" field secret_env/);
    assert.ok(!warns[0].includes('tok'), warns[0]);
    assert.deepEqual(logs, []);
  });

  it('null path gives an empty registry and no warning', () => {
    const r = loadUpstreams({ path: null, env: {}, warn, log });
    assert.equal(r.all.length, 0);
    assert.deepEqual(warns, []);
  });

  it('getUpstreams returns an empty registry shape before any load', () => {
    loadUpstreams({ path: null, env: {}, warn, log });
    const r = getUpstreams();
    assert.deepEqual(r.all, []);
    assert.deepEqual(r.onChallenge, []);
    assert.equal(r.get('x'), undefined);
  });

  const failures = [
    ['broken JSON', () => write('{ nope')],
    ['unknown field', () => write({ upstreams: [up({ extra: 1 })] })],
    ['type proxy', () => write({ upstreams: [up({ type: 'proxy' })] })],
    ['duplicate name', () => write({ upstreams: [up(), up()] })],
    ['bad name', () => write({ upstreams: [up({ name: 'Bad_Name' })] })],
    ['credentials in endpoint', () => write({ upstreams: [up({ endpoint: 'http://user:pw@host/fetch' })] })],
    ['ftp endpoint', () => write({ upstreams: [up({ endpoint: 'ftp://host/x' })] })],
    ['secret_env unset', () => write({ upstreams: [up({ secret_env: 'UP_MISSING' })] })],
    ['secret_env empty', () => write({ upstreams: [up({ secret_env: 'UP_EMPTY' })] })],
    ['timeout_ms 999', () => write({ upstreams: [up({ timeout_ms: 999 })] })],
    ['timeout_ms 60001', () => write({ upstreams: [up({ timeout_ms: 60001 })] })],
    ['max_concurrency 0', () => write({ upstreams: [up({ max_concurrency: 0 })] })],
    ['max_concurrency 33', () => write({ upstreams: [up({ max_concurrency: 33 })] })],
    ['path is a directory', () => dir],
    ['valid entry next to an invalid one', () => write({
      upstreams: [up({ name: 'good' }), up({ name: 'bad', timeout_ms: 1 })],
    })],
  ];
  for (const [label, make] of failures) {
    it(`fails closed with exactly one warning: ${label}`, () => {
      const p = make();
      const r = loadUpstreams({ path: p, env, warn, log });
      assert.equal(r.all.length, 0);
      assert.equal(r.onChallenge.length, 0);
      assert.equal(getUpstreams(), r);
      assert.equal(warns.length, 1, warns.join('\n'));
      assert.ok(warns[0].startsWith('[upstreams] '), warns[0]);
      assert.deepEqual(logs, []);
    });
  }

  it('warning names the field and the upstream and hides credentials', () => {
    const p = write({ upstreams: [up({ name: 'svc', endpoint: 'http://user:pw@host/fetch' })] });
    loadUpstreams({ path: p, env, warn, log });
    assert.match(warns[0], /"svc"/);
    assert.match(warns[0], /endpoint/);
    assert.ok(!warns[0].includes('pw'));
    warns.length = 0;
    const p2 = write({ upstreams: [up({ name: 'svc', timeout_ms: 999 })] });
    loadUpstreams({ path: p2, env, warn, log });
    assert.match(warns[0], /"svc"/);
    assert.match(warns[0], /timeout_ms/);
  });
});

describe('createLimiter', () => {
  it('never runs more than max tasks at once and finishes all of them', async () => {
    const limiter = createLimiter(2);
    let running = 0;
    let peak = 0;
    let done = 0;
    const task = async () => {
      const release = await limiter.acquire({});
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 10));
      running -= 1;
      done += 1;
      release();
    };
    await Promise.all([task(), task(), task(), task(), task()]);
    assert.equal(done, 5);
    assert.equal(peak, 2);
  });

  it('serves waiters in FIFO order', async () => {
    const limiter = createLimiter(1);
    const order = [];
    const first = await limiter.acquire({});
    const w = [1, 2, 3].map((n) => limiter.acquire({}).then((rel) => { order.push(n); rel(); }));
    first();
    await Promise.all(w);
    assert.deepEqual(order, [1, 2, 3]);
  });

  it('an aborted waiter rejects with the signal reason and the next waiter still gets the slot', async () => {
    const limiter = createLimiter(1);
    const first = await limiter.acquire({});
    const ac = new AbortController();
    const reason = new Error('gone');
    const aborted = limiter.acquire({ signal: ac.signal });
    const next = limiter.acquire({});
    ac.abort(reason);
    await assert.rejects(aborted, (e) => e === reason);
    first();
    const rel = await next;
    assert.equal(typeof rel, 'function');
    rel();
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const limiter = createLimiter(1);
    const ac = new AbortController();
    ac.abort(new Error('early'));
    await assert.rejects(limiter.acquire({ signal: ac.signal }), /early/);
    // slot is untouched
    const rel = await limiter.acquire({});
    rel();
  });

  it('waitMs rejects with LimiterTimeoutError and leaves the queue', async () => {
    const limiter = createLimiter(1);
    const first = await limiter.acquire({});
    await assert.rejects(limiter.acquire({ waitMs: 20 }), LimiterTimeoutError);
    const next = limiter.acquire({});
    first();
    const rel = await next;
    rel();
  });

  it('release is idempotent: a double release frees one slot only', async () => {
    const limiter = createLimiter(1);
    const a = await limiter.acquire({});
    a();
    a();
    const b = await limiter.acquire({});
    let third = false;
    const pending = limiter.acquire({}).then((rel) => { third = true; return rel; });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(third, false);
    b();
    (await pending)();
  });
});
