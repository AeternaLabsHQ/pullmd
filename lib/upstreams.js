import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { maxFetchBytes } from './fetch-body.js';

export const UPSTREAM_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

// Closed list of failure reasons an upstream call may report.
export const UPSTREAM_REASONS = [
  'timeout', 'unreachable', 'bad_response', 'too_large', 'busy', 'not_configured',
];

export class UpstreamError extends Error {
  constructor(upstream, reason) {
    super(`Upstream "${upstream}" failed: ${reason}`);
    this.name = 'UpstreamError';
    this.upstream = upstream;
    this.reason = reason;
    this.code = 'upstream_failed';
  }
}

export class LimiterTimeoutError extends Error {
  constructor(waitMs) {
    super(`limiter wait exceeded ${waitMs} ms`);
    this.name = 'LimiterTimeoutError';
  }
}

/**
 * Counting limiter: at most `max` holders, waiters are served FIFO.
 * acquire() resolves with an idempotent release function. It rejects with a
 * LimiterTimeoutError after `waitMs` and with `signal.reason` on abort; in both
 * cases the waiter leaves the queue.
 */
export function createLimiter(max) {
  let active = 0;
  const queue = [];

  function makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active -= 1;
      pump();
    };
  }

  function pump() {
    while (active < max && queue.length > 0) {
      const waiter = queue.shift();
      waiter.cleanup();
      active += 1;
      waiter.resolve(makeRelease());
    }
  }

  function acquire({ signal, waitMs } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (active < max && queue.length === 0) {
      active += 1;
      return Promise.resolve(makeRelease());
    }
    return new Promise((resolve, reject) => {
      let timer = null;
      const waiter = {
        resolve,
        cleanup() {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        },
      };
      function leave(err) {
        const i = queue.indexOf(waiter);
        if (i !== -1) queue.splice(i, 1);
        waiter.cleanup();
        reject(err);
      }
      function onAbort() { leave(signal.reason); }
      if (waitMs !== undefined && waitMs !== null) {
        timer = setTimeout(() => leave(new LimiterTimeoutError(waitMs)), waitMs);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(waiter);
    });
  }

  return { acquire };
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// A secret goes into an HTTP header: printable ASCII without spaces only.
const SECRET_RE = /^[\x21-\x7e]+$/;

// Messages here never echo the endpoint value: it may carry credentials.
const EndpointSchema = z.string().superRefine((value, ctx) => {
  let url;
  try {
    url = new URL(value);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'must be a valid URL' });
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    ctx.addIssue({ code: 'custom', message: 'must use http or https' });
    return;
  }
  if (url.username !== '' || url.password !== '') {
    ctx.addIssue({ code: 'custom', message: 'must not contain credentials' });
  }
});

const UpstreamSchema = z.object({
  name:            z.string().regex(UPSTREAM_NAME_RE),
  type:            z.literal('http_fetcher'),
  endpoint:        EndpointSchema,
  secret_env:      z.string().regex(ENV_NAME_RE).optional(),
  timeout_ms:      z.number().int().min(1000).max(60000).default(30000),
  max_body_bytes:  z.number().int().positive().optional(),
  max_concurrency: z.number().int().min(1).max(32).default(2),
  on_challenge:    z.boolean().default(true),
}).strict();

const FileSchema = z.object({
  upstreams: z.array(UpstreamSchema),
}).strict();

function describeIssue(issue, raw) {
  const [, index, ...rest] = issue.path;
  const rawName = Array.isArray(raw?.upstreams) ? raw.upstreams[index]?.name : undefined;
  const who = typeof rawName === 'string' && UPSTREAM_NAME_RE.test(rawName)
    ? `upstream "${rawName}"`
    : typeof index === 'number' ? `upstream #${index + 1}` : 'file';
  const field = rest.length ? rest.join('.') : (issue.path.length ? String(issue.path[0]) : 'root');
  let message = issue.message;
  if (issue.code === 'unrecognized_keys' && Array.isArray(issue.keys)) {
    message = `unknown field ${issue.keys.map((k) => `"${k}"`).join(', ')}`;
  }
  return `${who} field ${field}: ${message}`;
}

/**
 * Validate a parsed upstreams file. Resolves secrets from `env`.
 * Throws an Error whose message names the field and the upstream and never
 * contains a secret value or the credentials of an endpoint.
 */
export function parseUpstreamsConfig(raw, { env = process.env, maxBytes = maxFetchBytes() } = {}) {
  const parsed = FileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(describeIssue(parsed.error.issues[0], raw));

  const seen = new Set();
  const entries = [];
  const notes = [];
  for (const cfg of parsed.data.upstreams) {
    if (seen.has(cfg.name)) {
      throw new Error(`upstream "${cfg.name}" field name: duplicate name`);
    }
    seen.add(cfg.name);

    let secret = null;
    if (cfg.secret_env !== undefined) {
      const value = env[cfg.secret_env];
      if (typeof value !== 'string' || value === '') {
        throw new Error(`upstream "${cfg.name}" field secret_env: variable ${cfg.secret_env} is not set or empty`);
      }
      if (!SECRET_RE.test(value)) {
        throw new Error(`upstream "${cfg.name}" field secret_env: variable ${cfg.secret_env} must contain printable ASCII characters only, no spaces`);
      }
      secret = value;
    }

    let maxBodyBytes = cfg.max_body_bytes ?? maxBytes;
    if (maxBodyBytes > maxBytes) {
      notes.push(`upstream "${cfg.name}": max_body_bytes clamped to ${maxBytes}`);
      maxBodyBytes = maxBytes;
    }

    const entry = {
      name: cfg.name,
      type: cfg.type,
      endpoint: cfg.endpoint,
      timeoutMs: cfg.timeout_ms,
      maxBodyBytes,
      maxConcurrency: cfg.max_concurrency,
      onChallenge: cfg.on_challenge,
      limiter: createLimiter(cfg.max_concurrency),
    };
    // Non-enumerable: JSON.stringify and Object.keys never see the secret.
    Object.defineProperty(entry, 'secret', { value: secret, enumerable: false });
    entries.push(entry);
  }
  return { entries, notes };
}

export function createUpstreamRegistry(entries) {
  const byName = new Map(entries.map((e) => [e.name, e]));
  return {
    all: entries,
    get: (name) => byName.get(name),
    onChallenge: entries.filter((e) => e.onChallenge),
  };
}

/** PULLMD_UPSTREAMS_FILE if set, else <cwd>/data/upstreams.json if present, else null. */
export function resolveUpstreamsPath(env = process.env, cwd = process.cwd()) {
  if (env.PULLMD_UPSTREAMS_FILE) return env.PULLMD_UPSTREAMS_FILE;
  const auto = path.join(cwd, 'data', 'upstreams.json');
  return fs.existsSync(auto) ? auto : null;
}

let current = createUpstreamRegistry([]);

/**
 * Load the upstreams file once at boot. A missing file at the default path is
 * normal (empty registry); one that PULLMD_UPSTREAMS_FILE names (`explicit`)
 * yields one warning. Any other problem yields one warning and an empty
 * registry: nothing is half-loaded.
 */
export function loadUpstreams({
  path: filePath, explicit = false, env = process.env, warn = console.warn, log = console.log,
} = {}) {
  current = createUpstreamRegistry([]);
  if (!filePath) return current;

  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') warn(`[upstreams] cannot read ${filePath}: ${err.message}`);
    else if (explicit) warn(`[upstreams] PULLMD_UPSTREAMS_FILE is set but ${filePath} does not exist; no upstreams loaded`);
    return current;
  }

  let entries;
  let notes;
  try {
    ({ entries, notes } = parseUpstreamsConfig(JSON.parse(text), { env }));
  } catch (err) {
    const why = err instanceof SyntaxError ? 'is not valid JSON' : err.message;
    warn(`[upstreams] ${filePath}: ${why}`);
    return current;
  }

  current = createUpstreamRegistry(entries);
  const suffix = notes.length ? `; note: ${notes.join('; ')}` : '';
  log(`[upstreams] loaded ${filePath}: ${entries.length} upstream(s)${suffix}`);
  for (const e of entries) {
    log(`[upstreams]   ${e.name} type=${e.type} endpoint=${e.endpoint} on_challenge=${e.onChallenge}`);
  }
  return current;
}

export function getUpstreams() {
  return current;
}
