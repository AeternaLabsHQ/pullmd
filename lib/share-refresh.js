// Refresh a stale share-cache entry by re-extracting from its source URL.
// Shared by GET /s/:id (server.js) and the MCP get_share tool (lib/mcp.js),
// so both dispatch a row to the extractor of its source the same way.
//
// Best-effort: infers comments/lang from the cached markdown. Extraction
// errors propagate; the caller serves the stale snapshot then.
//
// Rows that cannot be re-created from their URL are snapshots and are served
// as stored: an OCR conversion (re-extracting would silently drop the OCR) and
// a row without a URL (nothing to extract from).

import { redditImageOptions, resolveEmbeddedImages, imageStoreFrom } from './embedded-images.js';

// How long a failed refresh is not repeated. Without it every view of a stale
// link fetches the failing source again, and after a bot challenge that means
// the whole upstream chain, driven by anyone who has the link.
export const REFRESH_RETRY_MS = 10 * 60 * 1000;

// Per cache instance: the pages whose refresh failed lately, and the refreshes
// running now. In memory on purpose: created_at must keep the age of the stored
// copy, because GET /api and the retention read it.
const states = new WeakMap();

function stateOf(cache) {
  let state = states.get(cache);
  if (!state) states.set(cache, state = { retryAt: new Map(), running: new Map() });
  return state;
}

/**
 * Views that arrive while a refresh of the same page runs share its outcome.
 * After a failed one, the stored copy is returned until REFRESH_RETRY_MS passed.
 *
 * @returns {Promise<{ markdown: string, source: string, refreshed: boolean }>}
 *   `refreshed` is false when the stored copy was kept.
 */
export async function refreshShareEntry(entry, { now = Date.now, ...deps }) {
  const kept = { markdown: entry.markdown, source: entry.source, refreshed: false };
  if (!entry.url || entry.source === 'pdf-ocr') return kept;

  const { retryAt, running } = stateOf(deps.cache);
  const current = running.get(entry.url);
  if (current) return current;
  if (now() < retryAt.get(entry.url)) return kept;

  const run = refreshFromSource(entry, kept, deps);
  running.set(entry.url, run);
  let refreshed = false;
  try {
    const result = await run;
    refreshed = result.refreshed;
    return result;
  } finally {
    running.delete(entry.url);
    const t = now();
    for (const [url, at] of retryAt) if (at <= t) retryAt.delete(url);
    if (refreshed) retryAt.delete(entry.url);
    else retryAt.set(entry.url, t + REFRESH_RETRY_MS);
  }
}

async function refreshFromSource(entry, kept, {
  cache,
  extract,
  extractHn,
  extractWeb,
  isRedditUrl,
  isHnUrl,
  client,
  userId = null,
  llmAllowed,
  lookup,
}) {
  const md = entry.markdown || '';
  const hadComments = md.includes('\n## Kommentare') || md.includes('\n## Comments');
  const inferredLang = md.includes('\n## Comments') ? 'en' : 'de';

  if (isRedditUrl(entry.url)) {
    const r = await extract(entry.url, {
      comments: hadComments,
      commentDepth: 3,
      lang: inferredLang,
      withMeta: true,
      ...redditImageOptions(resolveEmbeddedImages(undefined), llmAllowed, imageStoreFrom(cache)),
      ...(lookup && { ssrfOpts: { lookup } }),
    });
    // An image missed for a transient reason: keep the existing snapshot,
    // like the web path below. Always restart the refresh clock: the paid
    // transcripts are already in the image store, and without the touch
    // every later view would fetch Reddit and spend budget again.
    if (typeof r !== 'string' && r.noStore) {
      cache.touch(entry.url);
      return kept;
    }
    // Test doubles may return a bare string; production returns { markdown, meta }.
    const baseMd = typeof r === 'string' ? r : r.markdown;
    const redditMeta = typeof r === 'string' ? null : r.meta;
    const titleMatch = baseMd.match(/^#\s+(.+)$/m);
    cache.put({
      url: entry.url,
      title: titleMatch?.[1] || entry.title || 'Reddit Post',
      markdown: baseMd,
      source: 'reddit',
      client,
      user_id: userId,
      metadata: redditMeta,
    });
    return { markdown: baseMd, source: 'reddit', refreshed: true };
  }

  if (isHnUrl(entry.url)) {
    const r = await extractHn(entry.url, {
      comments: hadComments,
      commentDepth: 3,
      lang: inferredLang,
      withMeta: true,
    });
    const baseMd = typeof r === 'string' ? r : r.markdown;
    const hnMeta = typeof r === 'string' ? null : r.meta;
    const titleMatch = baseMd.match(/^#\s+(.+)$/m);
    cache.put({
      url: entry.url,
      title: titleMatch?.[1] || entry.title || 'Hacker News',
      markdown: baseMd,
      source: 'hackernews',
      client,
      user_id: userId,
      metadata: hnMeta,
    });
    return { markdown: baseMd, source: 'hackernews', refreshed: true };
  }

  const result = await extractWeb(entry.url, { comments: false, ...(llmAllowed && { llmAllowed }), ...(lookup && { lookup }) });
  // Transient failure (e.g. YouTube 429): keep the existing good snapshot
  // instead of overwriting it with a "couldn't retrieve" placeholder.
  // A paid-tier budget deferral also restarts the refresh clock: the budget
  // is hourly, so the next try waits a full hour, not just REFRESH_RETRY_MS.
  if (result.noStore) {
    if (result.budgetDeferred) cache.touch(entry.url);
    return kept;
  }
  cache.put({
    url: entry.url,
    title: result.title,
    markdown: result.markdown,
    source: result.source,
    client,
    user_id: userId,
    metadata: result.metadata,
  });
  return { markdown: result.markdown, source: result.source, refreshed: true };
}
