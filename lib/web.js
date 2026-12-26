import { isMainThread } from 'node:worker_threads';
import { Readability } from '@mozilla/readability';
import { isEmlFile, extractEml } from './eml.js';
import { isMsgFile, extractMsg } from './msg.js';
import { isMhtmlFile, extractMhtml } from './mhtml.js';
import { plainTextKind, extractPlainText } from './plaintext.js';
import { isSubtitleFile, extractSubtitles } from './subtitles.js';
import { isOpenDocumentFile, extractOpenDocument } from './opendocument.js';
import { isRtfFile, extractRtf } from './rtf.js';
import { isCalendarFile, extractCalendar } from './calendar.js';
import { isVcardFile, extractVcard } from './vcard.js';
import { isNotebookFile, extractNotebook } from './notebook.js';
import { dataFileKind, extractDataFile } from './datafile.js';
import { codeLanguage, extractCodeFile } from './codefile.js';
import { NodeHtmlMarkdown } from 'node-html-markdown';
import { compactTables } from './markdown-tables.js';
import { extractMetadata } from './metadata.js';
import { safeFetch, SsrfError } from './ssrf.js';
import { readBodyCapped, maxFetchBytes, ResponseTooLargeError } from './fetch-body.js';
import { pickBest, qualityScore } from './scoring.js';
import { renderDecision } from './render-decision.js';
import { BotChallengeError, challengeVendorFromHeaders, challengeVendorFromBody } from './challenge.js';
import {
  GUARD_LIMITS,
  bodyTextLength,
  shouldAttempt,
  findDominantContainer,
  acceptCandidate,
  guardReason,
} from './coverage-guard.js';
import {
  SERIES_LIMITS,
  isEnabled as isSeriesEnabled,
  mayContainSeries,
  findArticleSeries,
  seriesToMarkdown,
  seriesReason,
} from './article-series.js';
import { renderViaSidecar } from './playwright-client.js';
import { pickUserAgent, maybeRefreshUaPool } from './user-agent.js';
import { preprocess } from './preprocess.js';
import { parseHtmlDocument, tooComplexError } from './parse-guard.js';
import { getRecipes, matchRecipes, matchRecipesAgainst, applyPreprocessActions, mergeRecipes } from './recipes.js';
import { convertWorkers, isConversionLimit, isConverterBusy, runInPool } from './convert-pool.js';
import { extractRecipeFrontmatter } from './jsonld.js';
import { queryExtract } from './query-extract.js';
import { renderAppendBlocks } from './append-data.js';
import { convertViaMarkitdown, convertYoutubeViaSidecar } from './markitdown-client.js';
import { isYoutubeUrl, isYoutubeEnabled, normalizeYoutubeWatchUrl } from './youtube.js';
import { captionImage } from './llm/vision.js';
import { transcribeAudio } from './llm/stt.js';
import { ocrPdf } from './llm/pdf-ocr.js';
import { rewriteOcrImages } from './ocr-images.js';
import { applyMediaUsage } from './media-usage.js';
import { getUpstreams, UpstreamError } from './upstreams.js';
import { fetchViaUpstream } from './upstream-client.js';
import { fetchPageViaUpstream, fetchViaChallengeChain, UPSTREAM_TOTAL_DEADLINE_MS } from './upstream-fetch.js';

const MARKITDOWN_CONTENT_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/epub+zip',
  'application/zip',
  'text/csv',
  'application/json',
  'application/xml',
  'text/xml',
]);

const MARKITDOWN_EXT_RE = /\.(pdf|docx|pptx|xlsx?|epub|zip|csv|json|xml)$/i;

/**
 * Decide whether a fetched resource is a document markitdown should convert
 * (rather than an HTML page for the Readability pipeline). Matches on the
 * content-type allowlist; for missing / octet-stream content-types it falls
 * back to sniffing the URL path extension.
 *
 * Only matches document types (MARKITDOWN_CONTENT_TYPES / MARKITDOWN_EXT_RE).
 * Image/audio are handled by the Node LLM layer (mediaKindFor).
 */
function isMarkitdownTarget(contentType, url) {
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  if (MARKITDOWN_CONTENT_TYPES.has(ct)) return true;
  if (ct === '' || ct === 'application/octet-stream') {
    let pathname;
    try { pathname = new URL(url).pathname; } catch { return false; }
    if (MARKITDOWN_EXT_RE.test(pathname)) return true;
  }
  return false;
}

const IMAGE_CONTENT_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff']);
const AUDIO_CONTENT_TYPES = new Set(['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/ogg', 'audio/flac', 'audio/aac', 'audio/webm']);
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|ogg|flac|aac)$/i;

/** 'image' | 'audio' | null. pathHint is a URL pathname or a filename. */
function mediaKindFor(contentType, pathHint) {
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  if (IMAGE_CONTENT_TYPES.has(ct)) return 'image';
  if (AUDIO_CONTENT_TYPES.has(ct)) return 'audio';
  if (ct === '' || ct === 'application/octet-stream') {
    const p = pathHint || '';
    if (IMAGE_EXT_RE.test(p)) return 'image';
    if (AUDIO_EXT_RE.test(p)) return 'audio';
  }
  return null;
}

const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|mkv|avi)$/i;

/**
 * 'image' | 'audio' | 'video' | null for any binary media, wider than
 * mediaKindFor (which only names what the LLM layer accepts). Used to keep
 * media bytes out of the text pipeline when nothing could describe them.
 */
function binaryMediaKind(contentType, pathHint) {
  const known = mediaKindFor(contentType, pathHint);
  if (known) return known;
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  if (ct.startsWith('image/') && ct !== 'image/svg+xml') return 'image';
  if (ct.startsWith('audio/')) return 'audio';
  if (ct.startsWith('video/')) return 'video';
  if ((ct === '' || ct === 'application/octet-stream') && VIDEO_EXT_RE.test(pathHint || '')) return 'video';
  return null;
}

/** True when a body starts (after whitespace / BOM) with '<', i.e. HTML or XML text. */
function looksLikeMarkup(body) {
  if (body == null) return false;
  const head = typeof body === 'string'
    ? body.slice(0, 64)
    : new TextDecoder('utf-8', { fatal: false }).decode(body.subarray(0, 64));
  return /^[\s\uFEFF]*</.test(head);
}

/** A PDF by content-type or by .pdf path/filename hint. */
function isPdf(contentType, pathHint) {
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  if (ct === 'application/pdf') return true;
  if (ct === '' || ct === 'application/octet-stream') return /\.pdf$/i.test(pathHint || '');
  return false;
}

function emptyMetadata() {
  return {
    title: null, description: null, canonical: null, author: null,
    publishedTime: null, modifiedTime: null,
    ogTitle: null, ogDescription: null, ogImage: null,
    ogSiteName: null, ogType: null,
    twitterCard: null, twitterTitle: null, twitterDescription: null, twitterImage: null,
    language: null, sourceUrl: null, statusCode: null,
  };
}

const TRAFILATURA_URL = process.env.TRAFILATURA_URL;
const TRAFILATURA_TIMEOUT_MS = 8_000;

async function runTrafilatura(html, fetchFn = globalThis.fetch) {
  if (!TRAFILATURA_URL) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TRAFILATURA_TIMEOUT_MS);
  try {
    const res = await fetchFn(TRAFILATURA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ html }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const text = await res.text();
    return text || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// GFM task-list markers. `markTaskCheckboxes` swaps a leading checkbox for one
// of these elements because Readability deletes every <input> and
// node-html-markdown ignores it. The brackets come from a translator with
// noEscape: as text they would be escaped to `\[x\]`.
const nhm = new NodeHtmlMarkdown({
  codeBlockStyle: 'fenced',
  bulletMarker: '-',
}, {
  'pullmd-task-done': { content: '[x]', noEscape: true, preserveIfEmpty: true },
  'pullmd-task-open': { content: '[ ]', noEscape: true, preserveIfEmpty: true },
});

// Is `input` the first content of its list item? Only whitespace may precede
// it, directly in the <li> or inside a leading <label>/<p> wrapper (the
// markup GitHub and most Markdown renderers produce).
function isLeadingInListItem(input) {
  const li = input.closest('li');
  if (!li) return false;
  let node = input;
  while (node !== li) {
    for (let prev = node.previousSibling; prev; prev = prev.previousSibling) {
      if (prev.nodeType === 8) continue;
      if (prev.nodeType === 3 && !prev.textContent.trim()) continue;
      return false;
    }
    node = node.parentNode;
    if (node !== li && !['LABEL', 'P'].includes(node.nodeName)) return false;
  }
  return true;
}

// Language of a code block, from the class of the <pre> or of a wrapper up to
// two levels out: `language-x` / `lang-x` (Prism, highlight.js), `highlight-x`
// (Sphinx/Pygments: div.highlight-python > div.highlight > pre) and
// `highlight-source-x` (GitHub READMEs). GitHub's `highlight-text-*` scopes
// and Sphinx's `highlight-default` / `highlight-none` name no language.
const CODE_LANG_CLASS_RE = /^(?:language-|lang-|highlight-source-|highlight-)(.+)$/;
const CODE_LANG_TOKEN_RE = /^[a-z0-9][a-z0-9+#._-]*$/i;
const CODE_LANG_SKIP = new Set(['default', 'none']);

function codeBlockLanguage(pre) {
  let el = pre;
  for (let depth = 0; el && depth < 3; depth++, el = el.parentElement) {
    for (const cls of (el.getAttribute('class') || '').split(/\s+/)) {
      const lang = CODE_LANG_CLASS_RE.exec(cls)?.[1];
      if (!lang || lang.startsWith('text-') || CODE_LANG_SKIP.has(lang.toLowerCase())) continue;
      if (CODE_LANG_TOKEN_RE.test(lang)) return lang;
    }
  }
  return null;
}

/**
 * node-html-markdown fences only a <pre> that contains <code>; a bare <pre>
 * (Sphinx/Pygments docs, GitHub READMEs) came out as loose lines, `# comment`
 * turned into a heading. Wrap its content in <code class="language-x">.
 */
function wrapBarePreInCode(document) {
  for (const pre of [...document.querySelectorAll('pre')]) {
    if (pre.querySelector('code')) continue;
    const code = document.createElement('code');
    const lang = codeBlockLanguage(pre);
    if (lang) code.setAttribute('class', `language-${lang}`);
    while (pre.firstChild) code.appendChild(pre.firstChild);
    // A trailing newline before </pre> would become a blank last line.
    const last = code.lastChild;
    if (last?.nodeType === 3) last.textContent = last.textContent.replace(/\n+$/, '');
    pre.appendChild(code);
  }
}

// Readability strips every class; these are the ones node-html-markdown reads
// the fence language from.
function codeLanguageClasses(document) {
  const classes = new Set();
  for (const code of document.querySelectorAll('pre > code[class]')) {
    for (const cls of code.getAttribute('class').split(/\s+/)) {
      if (cls.startsWith('language-')) classes.add(cls);
    }
  }
  return [...classes];
}

function markTaskCheckboxes(document) {
  for (const input of document.querySelectorAll('li input[type="checkbox" i]')) {
    if (!isLeadingInListItem(input)) continue;
    const marker = document.createElement(input.hasAttribute('checked') ? 'pullmd-task-done' : 'pullmd-task-open');
    input.replaceWith(marker);
    // The brackets must not run into the label text (`<input>Done`).
    if (!/^\s/.test(marker.nextSibling?.textContent ?? ' ')) marker.after(document.createTextNode(' '));
  }
}

/**
 * Convert an HTML fragment straight to Markdown - no Readability, nothing
 * dropped (used for short HTML-only e-mails the extraction would reject).
 */
export function htmlFragmentToMarkdown(html) {
  let src = String(html || '');
  // Bare fragments ("<meta ...>Hello") would otherwise land in <head> and vanish.
  if (!/<body[\s>]/i.test(src)) src = `<!DOCTYPE html><html><body>${src}</body></html>`;
  // Raw mail markup: nothing has normalised it, so the raw-input check. A
  // chain inside that budget can still overflow node-html-markdown's stack.
  return stackSafe(() => {
    const { document } = parseHtmlDocument(src, { raw: true });
    for (const el of document.querySelectorAll('script, style, head, noscript, template')) el.remove();
    markTaskCheckboxes(document);
    wrapBarePreInCode(document);
    const root = document.querySelector('body') || document.documentElement;
    return nhm.translate(root ? root.innerHTML : String(html || ''));
  });
}

function extractDate(document) {
  const selectors = [
    'meta[property="article:published_time"]',
    'meta[name="date"]',
    'meta[name="publish_date"]',
    'meta[property="og:published_time"]',
    'time[datetime]',
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    const value = el?.getAttribute('content') || el?.getAttribute('datetime');
    if (value) {
      const d = new Date(value);
      if (!isNaN(d)) {
        return d.toLocaleDateString('de-DE', { day: 'numeric', month: 'long', year: 'numeric' });
      }
    }
  }
  return null;
}

function formatHeader(title, url, date, filename) {
  // Clean body by default: just the H1 title. Source/date live in the frontmatter.
  // Set PULLMD_SOURCE_HEADER=true to restore the legacy inline source header.
  if (!process.env.PULLMD_SOURCE_HEADER) {
    return `# ${title}\n\n`;
  }
  const now = new Date();
  const fetched = now.toISOString().slice(0, 16).replace('T', ' ');
  if (!url) {
    let header = `# ${title}\n\n**${filename || 'local file'}** · ${fetched}`;
    if (date) header += ` · ${date}`;
    return header + '\n\n';
  }
  const domain = new URL(url).hostname.replace(/^www\./, '');
  let header = `# ${title}\n\n**${domain}** · ${fetched}`;
  if (date) header += ` · ${date}`;
  header += `\n${url}\n\n`;
  return header;
}

/**
 * Detect the source charset of an HTTP body when the Content-Type header
 * doesn't carry a charset= parameter. Many ISO-8859-1 / Windows-1252 sites
 * (e.g. winfuture.de) only declare encoding inside the document.
 *
 * Resolution order: Content-Type header → BOM → <meta charset> →
 * <meta http-equiv="Content-Type"> → utf-8 fallback.
 */
function detectCharset(buffer, contentTypeHeader = '') {
  const ctMatch = contentTypeHeader.match(/charset\s*=\s*"?([\w-]+)"?/i);
  if (ctMatch) return ctMatch[1].toLowerCase();

  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return 'utf-8';
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return 'utf-16le';
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return 'utf-16be';

  // Sniff the head as latin1 so high bytes don't break the regex; we only
  // care about ASCII tokens (<meta>, charset=, http-equiv=).
  const head = Buffer.from(buffer.subarray(0, Math.min(buffer.length, 2048))).toString('latin1');

  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    if (/http-equiv\s*=\s*["']?content-type/i.test(tag)) {
      const cs = tag.match(/content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i);
      if (cs) return cs[1].toLowerCase();
    }
    const cs = tag.match(/\bcharset\s*=\s*["']?([\w-]+)/i);
    if (cs) return cs[1].toLowerCase();
  }

  return 'utf-8';
}

/**
 * Decode a pre-read buffer to a string, honoring the source charset.
 * `res` is only used to access headers (not consumed).
 */
function decodeBytes(buffer, contentTypeHeader = '') {
  const charset = detectCharset(buffer, contentTypeHeader);
  try {
    return new TextDecoder(charset, { fatal: false }).decode(buffer);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  }
}

/**
 * Read an HTTP response body as a string, honoring the source charset.
 *
 * Real `fetch()` Responses expose a body stream / `arrayBuffer()`; some test
 * mocks only provide `text()` - for those we trust the pre-decoded string
 * (UTF-8). Size-limit and deadline errors are passed on, never retried.
 */
async function decodeBody(res, contentTypeHeader = '', limits = {}) {
  let buffer = null;
  try {
    buffer = await readBodyCapped(res, limits);
  } catch (err) {
    if (err instanceof ResponseTooLargeError || limits.signal?.aborted) throw err;
    // arrayBuffer() rejected - fall through to text()
  }
  if (buffer != null) return decodeBytes(buffer, contentTypeHeader);
  return await res.text();
}

// Time allowed until the response headers arrive, and the overall limit for
// headers plus body. The body may arrive slower than the headers, but not forever.
const FETCH_TIMEOUT_MS = 15_000;
const FETCH_DEADLINE_MS = 60_000;

export class FetchDeadlineError extends Error {
  constructor(ms) {
    super(`response body not received within ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}`);
    this.name = 'FetchDeadlineError';
  }
}

/**
 * One abort controller for a page fetch: aborts when the headers take longer
 * than `headerMs`, or when headers plus body take longer than `deadlineMs`.
 * Call `clear()` once the body has been read.
 */
function fetchDeadline({ headerMs = FETCH_TIMEOUT_MS, deadlineMs = FETCH_DEADLINE_MS } = {}) {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new FetchDeadlineError(deadlineMs)), deadlineMs);
  return {
    signal: controller.signal,
    async fetch(fetchFn, url, opts = {}) {
      const timer = setTimeout(() => controller.abort(), headerMs);
      try {
        return await fetchFn(url, { ...opts, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    },
    clear() { clearTimeout(deadline); },
  };
}

const REMOVE_SELECTORS = [
  'nav', 'footer', 'aside',
  '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[role="search"]',
  '.nav', '.navbar', '.menu', '.sidebar', '.breadcrumb', '.breadcrumbs',
  '.search', '.search-form', '.site-header', '.site-footer', '.site-nav',
  '.mega-menu', '.megamenu', '[class*="mega-menu"]', '[class*="megamenu"]',
  '[class*="global-nav"]', '[class*="search-panel"]',
  '#nav', '#header', '#footer', '#sidebar', '#menu',
  '.cookie-banner', '.cookie-notice',
  '.share-buttons', '.social-share', '[class*="share"]',
  '.related-posts', '.recommended',
  '.blog-sidebar', '.mobile-credits', '[id*="blog-name"]',
  '.post-author', '.post-date', '.category-link',
  'style', 'script', 'noscript', 'link', 'meta',
].join(', ');

// Strict UUID v4 — used to detect CMS-asset-ID leakage in <img alt>.
const UUID_ALT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Remove <header> elements that are page chrome, keep the ones that are content.
 * A header whose nearest sectioning ancestor is <main> or <section> heads a
 * content block: some page builders wrap whole content sections in
 * <header> elements, and dropping them lost the body of the page.
 * Everything else still goes: a header directly in <body> (the site banner),
 * and an <article> header (title, byline, date, which Readability and the
 * page title already cover). [role="banner"], #header and .site-header stay
 * in REMOVE_SELECTORS either way.
 */
function removePageHeaders(document) {
  for (const header of [...document.querySelectorAll('header')]) {
    const scope = header.parentElement?.closest('article, aside, main, nav, section');
    const tag = scope?.tagName?.toLowerCase();
    if (tag !== 'main' && tag !== 'section') header.remove();
  }
}

function cleanDom(document, extraRemoveSelectors = []) {
  const allRemove = extraRemoveSelectors.length > 0
    ? REMOVE_SELECTORS + ', ' + extraRemoveSelectors.join(', ')
    : REMOVE_SELECTORS;
  [...document.querySelectorAll(allRemove)].forEach(el => el.remove());
  removePageHeaders(document);

  markTaskCheckboxes(document);
  wrapBarePreInCode(document);

  // Surface readonly text-input values as <code> so click-to-copy slugs
  // (API model names, embed snippets, share links, …) survive extraction.
  for (const input of document.querySelectorAll('input[type="text"][readonly]')) {
    const value = input.getAttribute('value');
    if (value) {
      const code = document.createElement('code');
      code.textContent = value;
      input.replaceWith(code);
    }
  }

  // Drop CMS-asset-ID leakage in <img alt>: when the alt is a bare UUID,
  // it's a CMS slug, not a description. Keep the image (operator can still
  // see the URL) but stop the UUID from polluting the markdown.
  for (const img of document.querySelectorAll('img[alt]')) {
    if (UUID_ALT_RE.test(img.getAttribute('alt'))) {
      img.removeAttribute('alt');
    }
  }

  // Drop tracking pixels: a 1x1 (or smaller) image with both dimensions
  // declared is an invisible analytics beacon, not content. Readability keeps
  // these when they ride inline inside a content paragraph (e.g. theconversation
  // republish counter), so they'd otherwise surface as bogus markdown images.
  // Require BOTH width and height ≤ 1 so genuine 1xN/Nx1 banners are spared.
  for (const img of document.querySelectorAll('img[width][height]')) {
    const w = parseInt(img.getAttribute('width'), 10);
    const h = parseInt(img.getAttribute('height'), 10);
    if (Number.isFinite(w) && Number.isFinite(h) && w <= 1 && h <= 1) {
      img.remove();
    }
  }
}

// Minimum length a recipe-selected body must reach before it is trusted. Below
// this the selectors are treated as stale (CMS redesign renamed the classes)
// and the caller falls back to the normal Readability/Trafilatura pipeline.
// Same threshold Readability itself falls back at, further down.
const RECIPE_CONTENT_MIN_CHARS = 200;

/**
 * Recipe `select.content`: positive article selection. Collects every match in
 * document order and joins them into one synthetic <article>, which lets a
 * recipe state "THIS is the body" instead of nudging Readability's scoring
 * until it happens to guess right.
 *
 * Nested matches are dropped: a selector list like `.article, .article p`
 * would otherwise emit the same prose twice, once via the container and once
 * via each child. Only the outermost match of any nesting chain survives.
 *
 * Selectors are evaluated one at a time so a single invalid selector (recipes
 * are contributor-editable) skips only itself.
 *
 * @returns {string|null} joined HTML, or null if nothing usable matched
 */
function selectRecipeContent(document, selectors) {
  const matches = [];
  for (const sel of selectors) {
    try {
      matches.push(...document.querySelectorAll(sel));
    } catch { /* invalid recipe selector must never break extraction */ }
  }
  if (matches.length === 0) return null;

  // De-duplicate identical nodes matched by several selectors, then drop any
  // node contained in another match. `contains` returns true for the node
  // itself, hence the identity guard.
  const unique = [...new Set(matches)];
  const outermost = unique.filter(
    (el) => !unique.some((other) => other !== el && other.contains(el)),
  );
  if (outermost.length === 0) return null;

  // Document order: querySelectorAll is ordered per selector, but matches from
  // a second selector can precede those from the first. Indexed by one
  // tree-order walk instead of compareDocumentPosition, which linkedom gets
  // backwards when the earlier node sits deeper inside a preceding wrapper.
  const order = new Map();
  let index = 0;
  for (const el of document.querySelectorAll('*')) order.set(el, index++);
  outermost.sort((a, b) => order.get(a) - order.get(b));

  return `<article>${outermost.map((el) => el.outerHTML).join('\n')}</article>`;
}

// Recipe `select.remove` selectors, applied one at a time so a single
// invalid selector (recipes are contributor-editable) skips only itself
// instead of throwing out of the joined querySelectorAll and killing
// extraction for the whole page.
function removeRecipeSelectors(document, selectors) {
  for (const sel of selectors) {
    try {
      [...document.querySelectorAll(sel)].forEach(el => el.remove());
    } catch { /* invalid recipe selector must never break extraction */ }
  }
}

// URL-bearing attributes per element. Relative values break once the
// markdown leaves the source origin (share page, PWA, MCP clients), and
// neither Readability (linkedom has no baseURI) nor Trafilatura (images
// stay relative even with url=) resolves them — so we do it here, once,
// before any extractor sees the HTML.
const URL_ATTRS = [
  ['img', ['src', 'srcset']],
  ['source', ['src', 'srcset']],
  ['a', ['href']],
  ['video', ['src', 'poster']],
  ['audio', ['src']],
];

const NON_RESOLVABLE_RE = /^(data:|mailto:|javascript:|tel:|#)/i;

function resolveAgainst(value, baseUrl) {
  const v = value.trim();
  if (!v || NON_RESOLVABLE_RE.test(v)) return null;
  try { return new URL(v, baseUrl).href; } catch { return null; }
}

function absolutifySrcset(value, baseUrl) {
  return value.split(',').map(part => {
    const m = part.trim().match(/^(\S+)(\s+\S+)?$/);
    if (!m) return part.trim();
    return (resolveAgainst(m[1], baseUrl) || m[1]) + (m[2] || '');
  }).join(', ');
}

function absolutifyUrls(document, baseUrl) {
  for (const [tag, attrs] of URL_ATTRS) {
    for (const el of document.querySelectorAll(tag)) {
      for (const attr of attrs) {
        const value = el.getAttribute(attr);
        if (!value) continue;
        if (attr === 'srcset') {
          el.setAttribute(attr, absolutifySrcset(value, baseUrl));
        } else {
          const abs = resolveAgainst(value, baseUrl);
          if (abs && abs !== value) el.setAttribute(attr, abs);
        }
      }
    }
  }
}

// A stack overflow while parsing or serializing a document is a document
// too complex to convert: 422, not 500.
function stackSafe(fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof RangeError) throw tooComplexError('stack');
    throw err;
  }
}

// `trafilatura` is `(html) => Promise<string|null>`, or null when no sidecar
// is configured. In a conversion worker it is the round-trip to the main
// thread (lib/convert-pool.js).
async function convertWithReadability(url, html, comments, statusCode, trafilatura, extractor, recipe, filename) {
  // Every parse below goes through loadHtml() (raw-input check, parse5) or
  // parseHtmlDocument() (strict check, linkedom), see lib/parse-guard.js.
  // preprocess() hands on parse5's normalised markup; its serializer recurses
  // and overflows the stack on a chain the raw check still admits.
  let cleanedHtml = stackSafe(() => {
    const out = preprocess(html);
    return recipe?.preprocess?.length ? applyPreprocessActions(out, recipe.preprocess) : out;
  });
  const { document } = parseHtmlDocument(cleanedHtml);

  if (url) {
    absolutifyUrls(document, url);
    // Re-serialize so the Trafilatura sidecar and the readability-fallback
    // re-parse see absolute URLs too.
    cleanedHtml = document.toString();
  }

  const title = document.querySelector('title')?.textContent?.trim()
    || (url ? new URL(url).hostname : (filename || 'Untitled'));
  const date = extractDate(document);

  const metadata = extractMetadata(cleanedHtml);
  metadata.sourceUrl = url ?? null;
  metadata.statusCode = statusCode;

  // Recipe-defined frontmatter fields (JSON-LD / CSS selectors) are computed from
  // the same HTML this pass extracts — after preprocess actions, and BEFORE
  // cleanDom strips <script> tags. On the two-pass pipeline the rendered pass
  // recomputes them from the rendered DOM. Never throws out into extraction.
  if (recipe?.frontmatter?.fields) {
    try {
      const recipeFields = extractRecipeFrontmatter(cleanedHtml, recipe.frontmatter);
      if (recipeFields && Object.keys(recipeFields).length > 0) {
        metadata.recipeFields = recipeFields;
      }
    } catch { /* extraction must never break the content pipeline */ }
  }

  // Recipe `append` blocks: computed from the SAME html this pass extracts and
  // BEFORE cleanDom() strips <script> tags (see REMOVE_SELECTORS) - after that
  // the state blob is gone. Rendered here, stashed on result.append by
  // finish() below, and attached by the callers via attachAppendBlock() once
  // the render decision is settled. Never throws out into extraction.
  let appendMd = '';
  let appendNotes = [];
  if (recipe?.appendBlocks?.length) {
    try {
      const rendered = renderAppendBlocks(cleanedHtml, recipe.appendBlocks);
      appendMd = rendered.markdown;
      appendNotes = rendered.notes;
    } catch { /* extraction must never break the content pipeline */ }
  }

  // Single exit point for this function. It does NOT attach the append block
  // to the markdown here - renderDecision() (called by extractWeb() after this
  // function returns) measures result.markdown length to decide whether to
  // fall back to Playwright, and a data block sitting there already would let
  // a thin static extraction look long enough to skip that fallback on
  // exactly the SPA pages this feature targets. Instead the block is stashed
  // on the result for the caller to attach once the render decision is
  // settled, via attachAppendBlock() below.
  const finish = (result) => {
    if (appendMd || appendNotes.length) {
      result.append = { markdown: appendMd, notes: appendNotes };
    }
    return result;
  };

  // Recipe select.remove: apply to the shared DOM and re-serialize so ALL
  // downstream consumers see the removals — in particular the Trafilatura
  // sidecar, which receives cleanedHtml. Previously cleanedHtml was serialized
  // before removal, making select.remove a silent no-op whenever the quality
  // auto-pick chose Trafilatura. Deliberately runs AFTER metadata + recipe
  // frontmatter extraction (documented: frontmatter selector sources see the
  // page before boilerplate stripping) and BEFORE the Trafilatura call.
  if (recipe?.removeSelectors?.length) {
    removeRecipeSelectors(document, recipe.removeSelectors);
    cleanedHtml = document.toString();
  }

  cleanDom(document);

  // Comments path: skip Readability and Trafilatura, use cleaned body
  if (comments) {
    const contentHtml = document.querySelector('body')?.innerHTML || cleanedHtml;
    const markdown = nhm.translate(contentHtml);
    metadata.quality = qualityScore(markdown, { rawHtml: cleanedHtml });
    metadata.contentLength = markdown.trim().length;
    return finish({ markdown: formatHeader(title, url, date, filename) + markdown, title, source: 'readability', metadata });
  }

  let recipeContentFellBack = null;

  // Recipe `select.content`: the recipe names the article outright, so neither
  // Readability's candidate scoring nor the Trafilatura auto-pick runs. Guarded
  // by a length floor — if the selectors have gone stale the page degrades to
  // the normal pipeline instead of returning a near-empty document.
  if (recipe?.contentSelectors?.length) {
    const contentHtml = selectRecipeContent(document, recipe.contentSelectors);
    const selectedMd = contentHtml ? nhm.translate(contentHtml) : '';
    if (selectedMd.trim().length >= RECIPE_CONTENT_MIN_CHARS) {
      metadata.quality = qualityScore(selectedMd, { rawHtml: cleanedHtml });
      metadata.extractorReason = `recipe select.content (${recipe.contentSelectors.length} selector(s))`;
      metadata.contentLength = selectedMd.trim().length;
      return finish({
        markdown: formatHeader(title, url, date, filename) + selectedMd,
        title,
        source: 'recipe-content',
        metadata,
      });
    }
    recipeContentFellBack = selectedMd.trim().length === 0
      ? 'matched nothing'
      : `matched only ${selectedMd.trim().length}c`;
  }

  // The coverage guard needs the cleaned body size BEFORE Readability runs:
  // Readability.parse() mutates the document it is handed (measured on a
  // page-builder one-pager: 336670c of body text down to 310722c), so measuring
  // afterwards would compare against an already-stripped denominator. Skipped
  // when the caller forced a STATIC extractor (readability/trafilatura) - the
  // guard will not run either. `extractor === 'playwright'` still takes this
  // (default pickBest) path on the static pass, so it must not disable the
  // guard here: doing so would silently drop the guard's coverage on every
  // page-builder one-pager fetched with extractor=playwright.
  // Serialized HTML is always at least as long as the text it contains, so a
  // document under the floor cannot possibly reach it — skip the textContent
  // walk entirely on the ordinary small page rather than on every request.
  const staticForced = extractor === 'readability' || extractor === 'trafilatura';
  const guardBodyLen = (staticForced || cleanedHtml.length < GUARD_LIMITS.MIN_BODY_TEXT)
    ? 0
    : bodyTextLength(document);

  const reader = new Readability(document, { classesToPreserve: codeLanguageClasses(document) });
  // linkedom spreads the children of a re-parsed innerHTML into one call,
  // which overflows the stack past about 125k siblings. The budgets keep the
  // document below that; should the engine change, answer 422, not 500.
  const article = stackSafe(() => reader.parse());

  let readabilityMd;
  let readabilityFellBack = false;
  if (article && article.content && article.content.length >= 200) {
    readabilityMd = nhm.translate(article.content);
  } else {
    // cleanedHtml already has recipe removeSelectors baked in (see above).
    const { document: doc2 } = parseHtmlDocument(cleanedHtml);
    cleanDom(doc2);
    readabilityMd = nhm.translate(doc2.querySelector('body')?.innerHTML || cleanedHtml);
    readabilityFellBack = true;
  }

  // Skip the Trafilatura sidecar entirely when the caller forced readability.
  const trafilaturaMd = extractor === 'readability' || !trafilatura
    ? null
    : await trafilatura(cleanedHtml);

  let chosenMd;
  let source;
  let extractorReason;

  if (extractor === 'readability') {
    chosenMd = readabilityMd;
    source = readabilityFellBack ? 'readability-fallback' : 'readability';
    extractorReason = 'forced via extractor=readability';
  } else if (extractor === 'trafilatura' && trafilaturaMd) {
    chosenMd = trafilaturaMd;
    source = 'trafilatura';
    extractorReason = 'forced via extractor=trafilatura';
  } else {
    if (extractor === 'trafilatura' && !trafilaturaMd) {
      // Forced trafilatura but the sidecar is unavailable / returned empty —
      // fall through to pickBest and surface the fallback in the reason.
      const decision = pickBest(readabilityMd, '', readabilityFellBack);
      chosenMd = readabilityMd;
      source = readabilityFellBack ? 'readability-fallback' : 'readability';
      extractorReason = `extractor=trafilatura unavailable, fell back to ${source}: ${decision.reason}`;
    } else {
      const decision = pickBest(readabilityMd, trafilaturaMd || '', readabilityFellBack);
      chosenMd = decision.winner === 'trafilatura' ? trafilaturaMd : readabilityMd;
      source = decision.winner === 'trafilatura'
        ? 'trafilatura'
        : (readabilityFellBack ? 'readability-fallback' : 'readability');
      extractorReason = decision.reason;
    }
  }

  // Coverage guard: Readability commits to a single best candidate, so on pages
  // whose body is one wrapper full of flat sibling blocks it can keep one block
  // and silently drop the rest. When the chosen extract covers only a sliver of
  // the cleaned body AND a single container holds nearly all of that body,
  // re-convert that container instead — effectively an auto-written
  // `select.content`, using the same conversion path a recipe would take.
  //
  // Runs only on the default path: a forced static `extractor=` skips it
  // (explicit beats heuristic), and a recipe `select.content` that matched has
  // already returned above. `extractor === 'playwright'` does NOT skip it (see
  // the guardBodyLen comment above). It can only grow the result, never shrink it.
  if (!staticForced && shouldAttempt(guardBodyLen, chosenMd.trim().length)) {
    try {
      const extractLen = chosenMd.trim().length;
      // cleanedHtml already carries preprocess + recipe removeSelectors; re-parse
      // because Readability mutated the working document.
      const { document: guardDoc } = parseHtmlDocument(cleanedHtml);
      cleanDom(guardDoc);
      const container = findDominantContainer(guardDoc.querySelector('body'));
      if (container) {
        const candidateMd = nhm.translate(container.innerHTML);
        if (acceptCandidate(candidateMd, extractLen)) {
          extractorReason = guardReason(guardBodyLen, extractLen, container, candidateMd.trim().length, extractorReason);
          chosenMd = candidateMd;
          source = 'coverage-guard';
        }
      }
    } catch { /* the guard must never break extraction */ }
  }

  // Article series: a page of short <article> blocks by one author (a thread,
  // serial posts). Readability keeps one block, and the guard above never sees
  // these pages because they are short. Same contract as the guard: default
  // path only, can only grow the result, must never break extraction.
  if (!staticForced && source !== 'coverage-guard' && isSeriesEnabled() && mayContainSeries(cleanedHtml)) {
    try {
      const { document: seriesDoc } = parseHtmlDocument(cleanedHtml);
      cleanDom(seriesDoc);
      const series = findArticleSeries(seriesDoc);
      if (series) {
        const extractLen = chosenMd.trim().length;
        const seriesMd = seriesToMarkdown(series.blocks, (html) => nhm.translate(html));
        if (seriesMd.length >= SERIES_LIMITS.MIN_GAIN * Math.max(extractLen, 1)) {
          extractorReason = seriesReason(series, seriesMd.length, extractLen, extractorReason);
          chosenMd = seriesMd;
          source = 'article-series';
        }
      }
    } catch { /* the series check must never break extraction */ }
  }

  metadata.quality = qualityScore(chosenMd, { rawHtml: cleanedHtml });
  // A stale select.content must never fail silently — the operator wrote those
  // selectors expecting them to win, so say that they did not.
  metadata.extractorReason = recipeContentFellBack
    ? `recipe select.content ${recipeContentFellBack}, fell back to ${source}: ${extractorReason}`
    : extractorReason;
  metadata.contentLength = chosenMd.trim().length;

  return finish({
    markdown: formatHeader(title, url, date, filename) + chosenMd,
    title,
    source,
    metadata,
  });
}

/**
 * Attach a recipe `append` block stashed by convertWithReadability() (see
 * `finish()` above) once the caller's render decision is settled. No-op when
 * `result.append` is absent - which is every path that never called
 * convertWithReadability (cloudflare markdown, markitdown, youtube, pdf-ocr,
 * image/audio captioning) as well as recipes with no append blocks.
 *
 * Mirrors what `finish()` used to do directly: append the markdown, recompute
 * `contentLength` from the OUTPUT (quality is deliberately left untouched -
 * it drives renderDecision() and must reflect the extraction, not a data
 * block glued on afterwards), and append `append: <notes>` to
 * `extractorReason`, preserving any reason already there. Always deletes
 * `result.append` afterward so the stash never leaks past this point (into
 * callers, the HTTP layer, or the cache).
 *
 * Also strips the column padding from pipe tables (see compactTables()).
 *
 * @param {object} result  Output of convertWithReadability, possibly carrying `.append`
 * @returns {object} the same result, mutated in place
 */
function attachAppendBlock(result) {
  // Table padding goes here, after the render decision, so neither pickBest()
  // nor renderDecision() sees different lengths than before.
  const padded = result.markdown.length;
  result.markdown = compactTables(result.markdown);
  if (result.metadata?.contentLength) result.metadata.contentLength -= padded - result.markdown.length;
  const append = result.append;
  if (!append) return result;
  delete result.append;
  if (append.markdown) {
    result.markdown += append.markdown;
    result.metadata.contentLength = result.markdown.trim().length;
  }
  if (append.notes && append.notes.length) {
    const prev = result.metadata.extractorReason;
    result.metadata.extractorReason =
      (prev ? prev + ' | ' : '') + `append: ${append.notes.join(', ')}`;
  }
  return result;
}

/**
 * Orchestrate web extraction: fetch → static extract → optionally Playwright re-render.
 *
 * Pipeline:
 *   1. Fetch the URL (Cloudflare-markdown short-circuit if Accept negotiates that).
 *   2. Run Readability+Trafilatura+pickBest on the static HTML.
 *   3. Consult `renderDecision`. If it says yes, call the Playwright sidecar via
 *      `renderClient(url, { signal })` and re-run extraction on the rendered DOM.
 *   4. On sidecar failure, return the degraded static result with a fallback note
 *      appended to `metadata.extractorReason` — the system is degradable, not breakable.
 *
 * @param {string} url
 * @param {object} [options]
 * @param {boolean} [options.comments=false]            Reddit-style comment formatting (skips Readability+Trafilatura)
 * @param {(stage: string, data?: object) => void} [options.emit]    Status callback ('fetching'|'extracting'|'rendering')
 * @param {AbortSignal} [options.signal]                Forwarded only to the sidecar call (not the initial fetch)
 * @param {AbortSignal} [options.upstreamSignal]        Cancels the upstream calls only; defaults to `signal`
 * @param {'force'|'skip'} [options.render]             Manual override of renderDecision
 * @param {(url: string, opts: object) => Promise<string>} [options.renderClient]   Defaults to renderViaSidecar; injectable for tests
 * @param {(buf: Buffer, opts: object) => Promise<{markdown:string,title:string|null}|null>} [options.markitdownClient]  Defaults to convertViaMarkitdown; injectable for tests
 * @param {(html: string, opts: object) => Promise<{markdown:string,title:string|null,fields?:object}|null>} [options.youtubeClient]  Defaults to convertYoutubeViaSidecar; injectable for tests
 * @param {'links'|'plain'|'none'} [options.ytTimecodes]  YouTube transcript timecode style (per-request override)
 * @param {number} [options.ytChunk]  YouTube transcript block size in seconds; 0 = per original snippet
 * @param {typeof fetch} [options.fetch]                Injectable fetch
 * @param {Function} [options.lookup]                   Injectable DNS lookup for the SSRF guard (dns.promises.lookup shape)
 * @param {number} [options.maxFetchBytes]              Body size limit; defaults to PULLMD_MAX_FETCH_BYTES (50 MB)
 * @param {number} [options.fetchDeadlineMs]            Limit for headers plus body of the page fetch (default 60 s)
 * @param {(kind: 'image'|'audio'|'pdf') => boolean} [options.llmAllowed]  Budget check before a paid provider call; false = use the non-provider path
 * @param {object} [options.upstreams]                  Upstream registry; defaults to getUpstreams()
 * @param {Function} [options.upstreamClient]           Defaults to fetchViaUpstream; injectable for tests
 * @param {number} [options.upstreamDeadlineMs]         Total time for upstream work (default 90 s)
 * @param {() => number} [options.upstreamNow]          Clock for the upstream deadline; injectable for tests
 * @param {(line: string) => void} [options.upstreamLog] Sink for upstream failure lines (default console.warn)
 */
export async function extractWeb(url, options = {}) {
  // Over budget, a provider tier falls back to the regular path. That
  // stand-in result is served but not cached, so a later request within
  // budget still gets the provider result for the same URL.
  const { llmAllowed = () => true, youtubeClient = convertYoutubeViaSidecar } = options;
  let deferred = false;
  const budget = (kind) => {
    if (llmAllowed(kind)) return true;
    deferred = true;
    return false;
  };
  // No answer from the configured sidecar: the page extraction stands in for
  // this request, but the cache would keep a video without its transcript.
  let youtubeMissed = false;
  const youtube = async (...args) => {
    const answer = await youtubeClient(...args);
    if (!answer && process.env.MARKITDOWN_URL) youtubeMissed = true;
    return answer;
  };
  const result = await extractWebImpl(url, { ...options, llmAllowed: budget, youtubeClient: youtube });
  if (deferred && result) {
    result.noStore = true;
    result.budgetDeferred = true;
  }
  if (youtubeMissed && result) result.noStore = true;
  return result;
}

async function extractWebImpl(url, options = {}) {
  const ctx = { via: null, challenge: null, renderAsked: false };
  const result = await extractWebPipeline(url, options, ctx);
  if (ctx.via) annotateUpstream(result, ctx);
  return result;
}

// Records on the result that the page came through an upstream.
function annotateUpstream(result, ctx) {
  const { via } = ctx;
  result.metadata.upstream = via.name;
  const parts = [
    ctx.challenge ? `bot challenge (${ctx.challenge.vendor}) on direct fetch` : '',
    `fetched via upstream ${via.name}${via.engine ? ` (${via.engine})` : ''}`,
    ctx.renderAsked ? 'render skipped: content came from an upstream' : '',
    result.metadata.extractorReason || '',
  ];
  result.metadata.extractorReason = parts.filter(Boolean).join(' | ');
}

async function extractWebPipeline(url, options, ctx) {
  const {
    comments = false,
    emit = () => {},
    signal,
    upstreamSignal = signal,
    render,                                 // 'force' | 'skip' | undefined
    extractor,                              // 'readability' | 'trafilatura' | 'playwright' | undefined
    renderClient = renderViaSidecar,        // injectable for tests
    markitdownClient = convertViaMarkitdown, // injectable for tests
    youtubeClient,                          // always set by extractWeb
    captionFn = captionImage,               // injectable for tests
    transcribeFn = transcribeAudio,         // injectable for tests
    pdfOcr,                                 // opt-in PDF OCR (query param)
    ocrFn = ocrPdf,                         // injectable for tests
    pdfImages,                              // OCR figures: 'strip' (default) | 'caption' | 'hosted'
    hostImages,                             // (images) => Promise<Map id -> URL>, used by 'hosted'
    lang,                                   // label language for OCR figures ('en', else 'de')
    llmAllowed,                             // budget check (always set by extractWeb)
    ytTimecodes,
    ytChunk,
  } = options;

  // Resolve recipes: tests may pass options.recipes directly; production reads
  // from the module-level cache populated by loadRecipes() at server boot.
  const recipe = options.recipes
    ? matchRecipesAgainst(options.recipes, new URL(url))
    : matchRecipes(new URL(url));

  // Hook 1: query-param wins over recipe; recipe wins over no-default
  const queryRender = (render === 'force' || render === 'skip') ? render : undefined;
  const effectiveExtractor = extractor || recipe.extractor;
  const effectiveRender = effectiveExtractor === 'playwright'
    ? 'force'
    : (queryRender ?? recipe.fetch.render);
  const effectivePdfOcr = pdfOcr || recipe.fetch.pdf === 'ocr';
  const rawFetchFn = options.fetch || globalThis.fetch;
  // SSRF guard: validate the target (and every redirect hop) before fetching
  // and pin the socket to the validated address. Blocked hosts throw SsrfError.
  // rawFetchFn stays for the sidecar calls, which are not user-addressable.
  const fetchFn = safeFetch(options.fetch, { lookup: options.lookup });

  // Refresh the UA pool in the background if the TTL has expired. Synchronous
  // TTL check; the actual refresh (if any) does not block this request.
  void maybeRefreshUaPool();

  const userAgent = pickUserAgent({ identify: recipe.fetch.user_agent === 'pullmd' });
  const headers = { 'User-Agent': userAgent };
  if (!comments) {
    headers['Accept'] = 'text/markdown, text/html;q=0.9, */*;q=0.8';
  }

  // A recipe can assign the site to an upstream (an operator's own fetch
  // service). Its answer replaces the direct fetch; there is no fallback.
  const upstreamName = recipe.fetch.upstream;
  const upstreamRegistry = () => options.upstreams ?? getUpstreams();
  let upstream = null;
  if (upstreamName) {
    upstream = upstreamRegistry().get(upstreamName);
    if (!upstream) throw new UpstreamError(upstreamName, 'not_configured');
  }
  const now = options.upstreamNow ?? Date.now;
  const upstreamDeadlineMs = options.upstreamDeadlineMs ?? UPSTREAM_TOTAL_DEADLINE_MS;
  const upstreamOpts = {
    client: options.upstreamClient ?? fetchViaUpstream,
    fetch: rawFetchFn,
    lookup: options.lookup,
    signal: upstreamSignal,
    emit,
    recipeFetch: recipe.fetch,
    userAgent,
    now,
    log: options.upstreamLog ?? console.warn,
  };

  let res, bodyBytes = null, bodyText = null, upstreamStatus = null;
  let directChallenge = null;
  if (upstream) {
    const page = await fetchPageViaUpstream(upstream, url, {
      ...upstreamOpts,
      deadlineAt: now() + upstreamDeadlineMs,
    });
    ({ res, bodyBytes } = page);
    upstreamStatus = page.statusCode;
    ctx.via = page.via;
    ctx.renderAsked = effectiveRender === 'force';
  } else {
    emit('fetching', { url });
    // The deadline stays armed until the body has been read; the body is read
    // with a size limit (PULLMD_MAX_FETCH_BYTES, default 50 MB).
    const deadline = fetchDeadline({ deadlineMs: options.fetchDeadlineMs });
    const limits = { maxBytes: options.maxFetchBytes ?? maxFetchBytes(), signal: deadline.signal };
    try {
      res = await deadline.fetch(fetchFn, url, { headers });

      // Bot-protection interstitial (issues #67/#68). Checked before the
      // status gate because the vendors answer 403, and before Playwright
      // because the headless sidecar is rejected by these walls as well.
      const challengeVendor = challengeVendorFromHeaders(res.headers, res.status);
      if (challengeVendor) throw new BotChallengeError(challengeVendor, res.status);

      if (!res.ok) {
        throw new Error(`Page fetch failed with status ${res.status}`);
      }

      // Read the body bytes ONCE upfront (when the response offers raw bytes and
      // we're not in comments mode). The media branch, the markitdown-document
      // branch, and the normal decode all reuse these same bytes - the body is
      // never read a second time on any code path.
      if (!comments) bodyBytes = await readBodyCapped(res, limits);
      if (bodyBytes == null) bodyText = await decodeBody(res, res.headers.get('content-type') || '', limits);

      // A challenge served as a regular 200 HTML page without the header:
      // sniff the head of the body so the interstitial is not extracted as the
      // article. Only text bodies - media/documents never carry an interstitial.
      if (!comments && /html/i.test(res.headers.get('content-type') || '')) {
        const probe = bodyBytes != null
          ? new TextDecoder('utf-8', { fatal: false }).decode(bodyBytes.subarray(0, 8192))
          : (bodyText ?? '');
        const bodyVendor = challengeVendorFromBody(probe);
        if (bodyVendor) throw new BotChallengeError(bodyVendor, res.status || 200);
      }
    } catch (err) {
      // A challenge on the direct fetch goes on to the on_challenge upstreams.
      if (!(err instanceof BotChallengeError)
        || upstreamRegistry().onChallenge.length === 0) throw err;
      directChallenge = err;
      // The chain does not read the challenge page; release its connection.
      res?.body?.cancel().catch(() => {});
    } finally {
      deadline.clear();
    }
  }

  if (directChallenge) {
    const chainCtx = { ...upstreamOpts, deadlineMs: upstreamDeadlineMs };
    const page = await fetchViaChallengeChain(upstreamRegistry(), url, directChallenge, chainCtx);
    ({ res, bodyBytes } = page);
    bodyText = null;
    upstreamStatus = page.statusCode;
    ctx.via = page.via;
    ctx.challenge = chainCtx.challenge;
    ctx.renderAsked = effectiveRender === 'force';
  }

  const statusCode = upstreamStatus ?? (res.status || 200);
  const ct = res.headers.get('content-type') || '';

  // Image / audio → Node LLM layer (when a provider is configured). Falls
  // through to normal extraction when no provider is set (no behaviour change).
  if (!comments) {
    let pathHint = '';
    try { pathHint = new URL(url).pathname; } catch { pathHint = ''; }
    const kind = mediaKindFor(ct, pathHint);
    if ((kind === 'image' || kind === 'audio') && bodyBytes != null && llmAllowed(kind)) {
      const buf = bodyBytes;
      let media = null;
      try {
        media = kind === 'image'
          ? await captionFn(buf, { mimetype: ct, signal })
          : await transcribeFn(buf, { mimetype: ct, filename: pathHint.split('/').pop() || undefined, signal });
      } catch (e) {
        // Provider error (rate-limit, 5xx, oversized) → fall back to normal
        // extraction instead of failing the whole request. Mirrors the
        // null-provider fall-through below and the PDF-OCR branch.
        console.warn(`${kind} captioning failed, falling back to normal extraction:`, String(e?.message ?? e));
      }
      if (media) {
        const source = kind === 'image' ? 'image-caption' : 'audio-transcript';
        emit('extracting', { source });
        const title = (() => { try { return new URL(url).hostname; } catch { return kind === 'image' ? 'Image' : 'Audio'; } })();
        const trimmedMd = media.markdown.trim();
        const metadata = { ...emptyMetadata(), sourceUrl: url, statusCode, quality: qualityScore(trimmedMd) };
        metadata.contentLength = trimmedMd.length;
        applyMediaUsage(metadata, media);
        return { markdown: formatHeader(title, url, null) + trimmedMd, title, source, metadata };
      }
      // provider unset / returned null / failed → link to the file below
    }
    // Media nothing could describe: link to the file instead of decoding its
    // bytes as text (#98). Images embed, audio and video get a plain link.
    // A markup body under a media content-type is a mislabelled page, not a
    // file: leave it to the normal extraction.
    const mediaKind = kind || binaryMediaKind(ct, pathHint);
    if (mediaKind && !looksLikeMarkup(bodyBytes ?? bodyText)) {
      const title = (() => { try { return new URL(url).hostname; } catch { return 'Media'; } })();
      const base = pathHint.split('/').pop() || '';
      let name; try { name = decodeURIComponent(base); } catch { name = base; }
      const linkText = (name || mediaKind).replace(/[[\]\\]/g, '');
      const href = url.replace(/\(/g, '%28').replace(/\)/g, '%29');
      const body = mediaKind === 'image' ? `![${linkText}](${href})` : `[${linkText}](${href})`;
      const metadata = { ...emptyMetadata(), sourceUrl: url, statusCode, quality: qualityScore(body) };
      metadata.contentLength = body.length;
      emit('extracting', { source: 'media-link' });
      return { markdown: formatHeader(title, url, null) + body + '\n', title, source: 'media-link', metadata };
    }
  }

  // High-quality PDF → OCR (opt-in + provider configured). Falls back to the
  // markitdown branch below on no-provider (null) or OCR failure.
  let pdfPathHint = '';
  try { pdfPathHint = new URL(url).pathname; } catch { pdfPathHint = ''; }
  if (!comments && bodyBytes != null && effectivePdfOcr && isPdf(ct, pdfPathHint) && llmAllowed('pdf')) {
    let ocr = null;
    let ocrErr = null;
    const imageMode = ocrImageMode(pdfImages);
    try { ocr = await ocrFn({ buffer: bodyBytes, mimetype: 'application/pdf', signal, images: imageMode, lang }); }
    catch (e) { ocrErr = String(e?.message ?? e); }
    if (ocr && ocr.markdown.trim()) {
      emit('extracting', { source: 'pdf-ocr' });
      let title; try { title = new URL(url).pathname.split('/').pop() || new URL(url).hostname; } catch { title = 'Document'; }
      const { markdown: ocrMd, fallbackMarkdown } = await rewriteOcrOutput(ocr, { mode: imageMode, hostImages, lang });
      const build = (md) => {
        const trimmedMd = md.trim();
        const metadata = { ...emptyMetadata(), sourceUrl: url, statusCode, quality: qualityScore(trimmedMd) };
        metadata.contentLength = trimmedMd.length;
        applyMediaUsage(metadata, ocr);
        return { markdown: formatHeader(title, url, null) + trimmedMd, title, source: 'pdf-ocr', metadata };
      };
      const result = build(ocrMd);
      if (fallbackMarkdown !== null) result.ocrFallbackMarkdown = build(fallbackMarkdown).markdown;
      return result;
    }
    // null (unconfigured) or failed → fall through to markitdown
    if (ocrErr) emit('extracting', { source: 'markitdown', note: `pdf-ocr failed: ${ocrErr}` });
  }

  // Non-HTML document → markitdown sidecar (PDF, Office, EPUB, ZIP, CSV/JSON/XML).
  if (!comments && isMarkitdownTarget(ct, url) && bodyBytes != null) {
    emit('extracting', { source: 'markitdown' });
    // Pass just the basename (no query string) as the extension hint, not the full URL.
    let filename;
    try { filename = new URL(url).pathname.split('/').pop() || undefined; } catch { filename = undefined; }
    const converted = await markitdownClient(bodyBytes, { filename, contentType: ct, signal });
    if (!converted) {
      throw new Error('markitdown sidecar unavailable or could not convert this document');
    }
    const title = converted.title || (url ? new URL(url).hostname : 'Document');
    const trimmedMd = converted.markdown.trim();
    const markdown = formatHeader(title, url, null) + trimmedMd;
    const metadata = { ...emptyMetadata(), sourceUrl: url, statusCode, quality: qualityScore(trimmedMd) };
    metadata.contentLength = trimmedMd.length;
    applyMediaUsage(metadata, converted);
    return { markdown, title, source: 'markitdown', metadata };
  }

  const body = bodyBytes != null ? decodeBytes(bodyBytes, ct) : bodyText;

  // Cloudflare returned native markdown
  if (!comments && ct.includes('text/markdown') && body.trim().length >= 20 && !ctx.via) {
    const titleMatch = body.match(/^#\s+(.+)$/m);
    const title = titleMatch ? titleMatch[1].trim() : new URL(url).hostname;
    const markdown = formatHeader(title, url, null) + body.trim();
    const metadata = {
      title, description: null, canonical: null, author: null,
      publishedTime: null, modifiedTime: null,
      ogTitle: null, ogDescription: null, ogImage: null,
      ogSiteName: null, ogType: null,
      twitterCard: null, twitterTitle: null, twitterDescription: null, twitterImage: null,
      language: null, sourceUrl: url, statusCode,
      quality: qualityScore(body),
    };
    emit('extracting', { source: 'cloudflare' });
    return { markdown, title, source: 'cloudflare', metadata };
  }

  // A file served as text/plain (raw.githubusercontent.com & co., #113) is
  // read like an upload of that file: Markdown, text, code or data, and as
  // plain text when no reader knows the name or the reader refuses it. A
  // "<name" in it is text, not a tag for the HTML pipeline.
  const textName = plainTextFileName(ct, url, body);
  if (textName !== null) {
    const job = {
      op: 'file', buffer: new Uint8Array(Buffer.from(body, 'utf8')), filename: textName,
      contentType: ct, lang, recipes: options.recipes || getRecipes(),
    };
    let read;
    if (selfReader(ct, textName)) {
      try { read = await convertIsolated(job, rawFetchFn); }
      catch (err) {
        if (err?.status !== 422 || err.code === 'conversion_timeout') throw err;
      }
    }
    if (!read) read = await convertIsolated({ ...job, asText: true }, rawFetchFn);
    emit('extracting', { source: read.source });
    const metadata = {
      ...emptyMetadata(), ...read.metadata,
      title: read.title, sourceUrl: url, statusCode, quality: qualityScore(read.markdown),
    };
    return { ...read, metadata };
  }

  // YouTube → dedicated sidecar endpoint. Degrades to the HTML pipeline below
  // if the sidecar is unreachable (no hard failure).
  if (!comments && isYoutubeEnabled() && isYoutubeUrl(url)) {
    const yt = await youtubeClient(body, {
      sourceUrl: normalizeYoutubeWatchUrl(url),
      timecodes: ytTimecodes,
      chunk: ytChunk,
      signal,
    });
    if (yt) {
      emit('extracting', { source: 'youtube' });
      const f = yt.fields || {};
      const title = yt.title || new URL(url).hostname;
      const trimmedMd = yt.markdown.trim();
      const metadata = {
        ...emptyMetadata(),
        sourceUrl: url, statusCode,
        author: f.channel || null,
        publishedTime: f.published || null,
        quality: qualityScore(trimmedMd),
      };
      metadata.contentLength = trimmedMd.length;
      metadata.ytDuration = f.duration || null;
      metadata.ytViews = f.views || null;
      const markdown = formatHeader(title, url, null) + trimmedMd;
      const result = { markdown, title, source: 'youtube', metadata };
      // Surface the transcript state (ok|none|blocked|error) so the HTTP layer
      // can expose it via the X-Transcript-Status header for programmatic
      // consumers (e.g. the collector pipeline) that need to tell a transient
      // 429 block from a genuinely absent transcript.
      if (yt.transcriptStatus) result.transcriptStatus = yt.transcriptStatus;
      // Transient transcript failures (YouTube 429 / fetch error) must not be
      // cached as if they were the final answer — flag for the caller to skip
      // persistence so a later retry can pick up the now-available transcript.
      if (yt.transcriptStatus === 'blocked' || yt.transcriptStatus === 'error') {
        result.noStore = true;
      }
      return result;
    }
    // sidecar down → fall through to the normal HTML extraction below
  }

  // First pass: static extraction (Readability + Trafilatura + pickBest)
  const result = await convertIsolated({
    op: 'page', url, html: body, comments, statusCode, extractor: effectiveExtractor, recipe,
  }, rawFetchFn);
  emit('extracting', { source: result.source });

  // Content from an upstream is final: no render pass.
  if (ctx.via) return attachAppendBlock(result);

  // Decide whether to render via Playwright sidecar. This MUST run before any
  // recipe append block is attached to result.markdown - see attachAppendBlock().
  const decision = renderDecision(result, effectiveRender);
  if (!decision.yes) return attachAppendBlock(result);

  emit('rendering', { reason: decision.reason });

  // Second pass: render via sidecar, re-extract on rendered HTML
  try {
    const renderedHtml = await renderClient(url, {
      signal,
      waitFor:       recipe?.fetch?.wait_for,
      waitTimeoutMs: recipe?.fetch?.wait_timeout_ms,
      mobileUa:      recipe?.fetch?.mobile_ua,
      userAgent,
      ...(options.lookup && { lookup: options.lookup }),
    });
    // The static fetch may pass a bot wall that the headless browser does
    // not (gocomics.com, #68): the sidecar then returns the interstitial,
    // which must not be extracted as the article. Keep the static result.
    const renderedVendor = challengeVendorFromBody(renderedHtml);
    if (renderedVendor) {
      throw new BotChallengeError(renderedVendor, statusCode);
    }
    const rendered = await convertIsolated({
      op: 'page', url, html: renderedHtml, comments, statusCode, extractor: effectiveExtractor, recipe,
    }, rawFetchFn);
    const renderReason = effectiveExtractor === 'playwright'
      ? 'forced via extractor=playwright'
      : `${decision.reason} → rendered via playwright`;
    // The coverage guard can fire on THIS (rendered) pass too. When it does,
    // keep its 'coverage-guard' source and reason instead of overwriting them
    // with 'playwright' - the guard's intervention on the rendered DOM is more
    // specific and more useful to an operator than the generic render note.
    // Both facts (that a render happened, and that the guard then intervened)
    // are kept, not just one.
    if (rendered.source === 'coverage-guard' || rendered.source === 'article-series') {
      rendered.metadata.extractorReason = `${renderReason} | ${rendered.metadata.extractorReason}`;
    } else {
      rendered.source = 'playwright';
      rendered.metadata.extractorReason = renderReason;
    }
    // Attach AFTER the extractorReason assignments above, so the append note
    // lands after the render note instead of being overwritten by it.
    attachAppendBlock(rendered);
    emit('extracting', { source: 'playwright' });
    return rendered;
  } catch (err) {
    // The sidecar refused a navigation to a blocked host (the page redirected
    // inward after the first hop). When the caller asked for the render
    // explicitly, that is the answer: 403, nothing cached. On the automatic
    // fallback the static result of the first hop is still a valid document.
    if (err instanceof SsrfError && effectiveRender === 'force') throw err;
    // A rendered page over a conversion limit (budget, memory, time), or no
    // free converter: same rule as a blocked hop. Refused when the render was
    // asked for, otherwise the static result stands.
    if ((isConversionLimit(err) || isConverterBusy(err)) && effectiveRender === 'force') throw err;
    const errMsg = err instanceof BotChallengeError
      ? `playwright hit a bot-protection challenge (${err.vendor}), kept static extraction`
      : err instanceof SsrfError
        ? `playwright render refused, URL not allowed: ${err.message}; kept static extraction`
        : `playwright fallback failed: ${String(err?.message ?? err)}`;
    console.warn('Playwright fallback:', errMsg);
    // No free converter is a passing condition: serve the static result but do
    // not cache it, so a later request gets its rendered pass. A conversion
    // limit is the page's own and stays cacheable.
    if (isConverterBusy(err)) result.noStore = true;
    const prevReason = result.metadata?.extractorReason || '';
    result.metadata.extractorReason = (prevReason ? prevReason + ' | ' : '') + errMsg;
    return attachAppendBlock(result);
  }
}

/**
 * Convert uploaded document bytes (PDF/Office/EPUB/…) to Markdown via the
 * markitdown sidecar. No URL → the header shows the file name (like the
 * local-HTML path). No cache, no share link (privacy is enforced at the
 * route layer).
 *
 * @param {Buffer} buffer
 * @param {object} [options]
 * @param {string} [options.filename]
 * @param {string} [options.contentType]
 * @param {function} [options.markitdownClient]  injectable (tests)
 */
export async function extractFile(buffer, options = {}) {
  const {
    filename, contentType,
    markitdownClient = convertViaMarkitdown,
    captionFn = captionImage,
    transcribeFn = transcribeAudio,
    pdfOcr,
    ocrFn = ocrPdf,
    pdfImages,
    hostImages,
    llmAllowed = () => true,
    lang,
  } = options;

  // Formats pullmd reads itself - no sidecar needed. They are converted in a
  // conversion worker (see convertDocument()).
  if (selfReader(contentType, filename)) {
    // A Buffer may view a larger pooled ArrayBuffer; send only its bytes.
    const bytes = buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength
      ? buffer
      : new Uint8Array(buffer);
    return convertIsolated({ op: 'file', buffer: bytes, filename, contentType, lang, recipes: getRecipes() }, globalThis.fetch);
  }

  const kind = mediaKindFor(contentType, filename || '');
  // Why the model step failed, if it did. Reported instead of the markitdown
  // error when markitdown can't convert the file either (#98).
  let mediaError = null;

  // Over the paid-tier budget, media and PDFs go straight to markitdown.
  if (kind === 'image' && llmAllowed('image')) {
    let media = null;
    try { media = await captionFn(buffer, { mimetype: contentType, filename }); }
    catch (err) {
      mediaError = String(err?.message ?? err);
      console.warn('image captioning failed, falling back to markitdown:', mediaError);
    }
    if (media) return fileResult(media, filename || 'Image', filename, 'image-caption');
  } else if (kind === 'audio' && llmAllowed('audio')) {
    let media = null;
    try { media = await transcribeFn(buffer, { mimetype: contentType, filename }); }
    catch (err) {
      mediaError = String(err?.message ?? err);
      console.warn('audio transcription failed, falling back to markitdown:', mediaError);
    }
    if (media) return fileResult(media, filename || 'Audio', filename, 'audio-transcript');
  }

  if (pdfOcr && isPdf(contentType, filename || '') && llmAllowed('pdf')) {
    let ocr = null;
    const imageMode = ocrImageMode(pdfImages);
    try { ocr = await ocrFn({ buffer, mimetype: contentType || 'application/pdf', images: imageMode, lang }); }
    catch (err) { console.warn('PDF-OCR failed, falling back to markitdown:', String(err?.message ?? err)); ocr = null; }
    if (ocr && ocr.markdown.trim()) {
      const { markdown: ocrMd, fallbackMarkdown } = await rewriteOcrOutput(ocr, { mode: imageMode, hostImages, lang });
      const result = fileResult({ ...ocr, markdown: ocrMd }, filename || 'Document', filename, 'pdf-ocr');
      if (fallbackMarkdown !== null) {
        result.ocrFallbackMarkdown = fileResult({ ...ocr, markdown: fallbackMarkdown }, filename || 'Document', filename, 'pdf-ocr').markdown;
      }
      return result;
    }
  }

  // document (or media with no provider configured) → markitdown sidecar
  const converted = await markitdownClient(buffer, { filename, contentType });
  if (!converted) {
    if (mediaError) throw new Error(mediaError);
    throw new Error('markitdown sidecar unavailable or could not convert this document');
  }
  return fileResult(converted, converted.title || filename || 'Document', filename, 'markitdown');
}

/** Normalize the pdf_images option: anything but 'caption' / 'hosted' means 'strip'. */
function ocrImageMode(value) {
  return value === 'caption' || value === 'hosted' ? value : 'strip';
}

/**
 * Rewrite the OCR image placeholders in an OCR result's markdown. In 'hosted'
 * mode the optional hostImages callback maps placeholder ids to URLs (a throw
 * or a non-Map result counts as no URLs; rewriteOcrImages then degrades each
 * image to a caption or a text line). When at least one URL came back,
 * fallbackMarkdown is the same text in 'caption' form, for callers that fail
 * to store the hosted images; otherwise it is null.
 */
async function rewriteOcrOutput(ocr, { mode, hostImages, lang }) {
  const images = Array.isArray(ocr.images) ? ocr.images : [];
  const label = lang === 'en' ? 'en' : 'de';
  let urlById = null;
  if (mode === 'hosted' && typeof hostImages === 'function' && images.length > 0) {
    try {
      const hosted = await hostImages(images);
      if (hosted instanceof Map && hosted.size > 0) urlById = hosted;
    } catch (err) {
      console.warn('hosting OCR images failed, falling back to captions:', String(err?.message ?? err));
    }
  }
  return {
    markdown: rewriteOcrImages(ocr.markdown, images, { mode, lang: label, urlById }),
    fallbackMarkdown: urlById ? rewriteOcrImages(ocr.markdown, images, { mode: 'caption', lang: label }) : null,
  };
}

/** Build the {markdown,title,source,metadata} shape shared by all extractFile paths. */
function fileResult(media, title, filename, source) {
  const trimmedMd = media.markdown.trim();
  const markdown = formatHeader(title, null, null, filename) + trimmedMd;
  const metadata = { ...emptyMetadata(), quality: qualityScore(trimmedMd) };
  metadata.contentLength = trimmedMd.length;
  applyMediaUsage(metadata, media);
  return { markdown, title, source, metadata };
}

/**
 * Replace base64-inlined images (SingleFile exports etc.) with their alt
 * text — a single inlined photo would otherwise bloat the markdown by
 * hundreds of KB of data: URI.
 */
function stripDataUriImages(html) {
  if (!html.includes('data:')) return html;
  // The upload as it came in, before preprocess(): the raw-input check.
  const { document } = parseHtmlDocument(html, { raw: true });
  const imgs = [...document.querySelectorAll('img[src^="data:"]')];
  if (imgs.length === 0) return html;
  for (const img of imgs) {
    const alt = (img.getAttribute('alt') || '').trim();
    if (alt) img.replaceWith(document.createTextNode(alt));
    else img.remove();
  }
  return document.toString();
}

/**
 * Convert pre-fetched / locally saved HTML to markdown.
 *
 * Skips the fetch step of extractWeb() and — by design — the Playwright
 * sidecar (user-supplied HTML must never run in a server-side browser) and
 * the Cloudflare markdown shortcut. Recipes apply only when the original
 * URL is known.
 *
 * @param {string} html
 * @param {object} [options]
 * @param {string} [options.url]       Original source URL (enables recipes + linked header)
 * @param {string} [options.filename]  Shown in the header when no URL is given
 * @param {'readability'|'trafilatura'} [options.extractor]
 * @param {Array}  [options.recipes]   Injectable for tests (defaults to module cache)
 * @param {typeof fetch} [options.fetch]  Injectable fetch (only reaches the Trafilatura sidecar)
 */
export async function extractHtml(html, options = {}) {
  const { url, filename, extractor } = options;
  const recipe = htmlRecipe(url, options.recipes);
  return convertIsolated({ op: 'html', html, url: url || null, filename, extractor, recipe }, options.fetch || globalThis.fetch);
}

function htmlRecipe(url, recipes) {
  if (!url) return mergeRecipes([]);
  return recipes ? matchRecipesAgainst(recipes, new URL(url)) : matchRecipes(new URL(url));
}

// extractHtml() never goes through renderDecision() (there is no fetch, no
// Playwright fallback to protect), so the append block attaches right away.
async function convertHtml({ html, url, filename, extractor, recipe }, trafilatura) {
  const effectiveExtractor = (extractor === 'readability' || extractor === 'trafilatura')
    ? extractor
    : recipe.extractor;
  const result = await convertWithReadability(url, stripDataUriImages(html), false, null, trafilatura, effectiveExtractor, recipe, filename);
  return attachAppendBlock(result);
}

/**
 * The file name to read a text/plain response as (see selfReader()), or null
 * when it goes to the HTML pipeline: other content types, and HTML labelled
 * as text/plain (by extension or by its first tag).
 */
function plainTextFileName(contentType, url, body) {
  if ((contentType || '').split(';')[0].trim().toLowerCase() !== 'text/plain') return null;
  let filename = '';
  try { filename = decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); } catch { filename = ''; }
  if (/\.(html?|xhtml)$/i.test(filename)) return null;
  if (/^\s*<(!doctype\s+html|html[\s>])/i.test(body.slice(0, 1024))) return null;
  return filename;
}

/**
 * The extractor for a format pullmd reads itself (mail, MHTML, subtitles,
 * OpenDocument, RTF, calendar, vCard, notebook, data, code, plain text), or
 * null. The file extension decides first (browsers send odd or empty types
 * for these). The reader takes (buffer, { lang, extractHtml }).
 */
function selfReader(contentType, filename) {
  if (isEmlFile(contentType, filename)) {
    return (buf, o) => extractEml(buf, { filename, lang: o.lang, extractHtml: o.extractHtml, htmlFragmentToMarkdown });
  }
  if (isMsgFile(contentType, filename)) {
    return (buf, o) => extractMsg(buf, { filename, lang: o.lang, extractHtml: o.extractHtml, htmlFragmentToMarkdown });
  }
  if (isMhtmlFile(contentType, filename)) {
    return (buf, o) => extractMhtml(buf, { filename, extractHtml: o.extractHtml });
  }
  if (isSubtitleFile(contentType, filename)) return (buf) => extractSubtitles(buf, { filename });
  if (isOpenDocumentFile(contentType, filename)) return (buf, o) => extractOpenDocument(buf, { filename, lang: o.lang });
  if (isRtfFile(contentType, filename)) {
    return (buf, o) => extractRtf(buf, { filename, extractHtml: o.extractHtml, htmlFragmentToMarkdown });
  }
  if (isCalendarFile(contentType, filename)) {
    return (buf, o) => extractCalendar(buf, { filename, lang: o.lang, htmlFragmentToMarkdown });
  }
  if (isVcardFile(contentType, filename)) return (buf, o) => extractVcard(buf, { filename, lang: o.lang });
  // .ipynb is JSON - before the data files.
  if (isNotebookFile(contentType, filename)) return (buf, o) => extractNotebook(buf, { filename, lang: o.lang });
  const dataKind = dataFileKind(contentType, filename);
  if (dataKind) {
    return (buf, o) => extractDataFile(buf, { filename, kind: dataKind, lang: o.lang, htmlFragmentToMarkdown });
  }
  // Code before plain text, so CMakeLists.txt comes out as cmake.
  // '' (e.g. .log) is a valid answer, only null means "not code".
  const language = codeLanguage(contentType, filename);
  if (language !== null) return (buf) => extractCodeFile(buf, { filename, language });
  const textKind = plainTextKind(contentType, filename);
  if (textKind) return (buf) => extractPlainText(buf, { filename, kind: textKind });
  return null;
}

/**
 * Run one conversion job: the CPU part of a page, an HTML upload or a file
 * pullmd reads itself. Called in a conversion worker (lib/convert-worker.js)
 * or, with PULLMD_CONVERT_WORKERS=0, in-process. Never opens a connection
 * itself: the only network step, the Trafilatura sidecar, is `trafilatura`.
 * Everything nested (the HTML body of a mail, an MHTML page) runs right here.
 *
 * @param {object} job  { op: 'page'|'html'|'file'|'query', trafilatura: boolean, ... }
 * @param {((html: string) => Promise<string|null>)|null} trafilatura
 */
export async function convertDocument(job, trafilatura) {
  const traf = job.trafilatura ? trafilatura : null;
  if (job.op === 'page') {
    return convertWithReadability(job.url, job.html, job.comments, job.statusCode, traf, job.extractor, job.recipe);
  }
  if (job.op === 'html') return convertHtml(job, traf);
  if (job.op === 'query') return queryExtract(job.markdown, job.query, job.opts);
  if (job.op === 'file') {
    // asText: a text/plain URL no reader takes (or that its reader refused).
    const reader = job.asText
      ? (buf) => extractPlainText(buf, { filename: job.filename, kind: 'text' })
      : selfReader(job.contentType, job.filename);
    if (!reader) throw new Error('not a format pullmd reads itself');
    // Structured clone delivers a plain Uint8Array.
    const buffer = Buffer.isBuffer(job.buffer)
      ? job.buffer
      : Buffer.from(job.buffer.buffer, job.buffer.byteOffset, job.buffer.byteLength);
    const recipes = job.recipes || [];
    const nestedHtml = (html, options = {}) => convertHtml({
      html,
      url: options.url || null,
      filename: options.filename,
      extractor: options.extractor,
      recipe: htmlRecipe(options.url, recipes),
    }, traf);
    return reader(buffer, { lang: job.lang, extractHtml: nestedHtml });
  }
  throw new Error(`unknown conversion job: ${job.op}`);
}

// Convert in the worker pool, or in-process with PULLMD_CONVERT_WORKERS=0.
// Environment inside the worker: the worker loads its own copy of this module
// when it is spawned, so env constants read at load time reflect the
// environment of that moment; env read per call is shared live with the main
// thread (SHARE_ENV). TRAFILATURA_URL is this module copy's (read at load), so
// the job says whether a sidecar is configured and the round-trip uses
// `fetchFn` on the main thread.
function convertIsolated(job, fetchFn) {
  const trafilatura = TRAFILATURA_URL ? (html) => runTrafilatura(html, fetchFn) : null;
  const fullJob = { ...job, trafilatura: Boolean(trafilatura) };
  // Inside a worker (a nested call that missed the injected extractHtml):
  // convert right here and never reach the network.
  if (!isMainThread) return convertDocument(fullJob, null);
  if (convertWorkers() === 0) return convertDocument(fullJob, trafilatura);
  return runInPool(fullJob, { trafilatura });
}

/**
 * queryExtract() behind the same boundary as a conversion. Its input is the
 * markdown of a foreign page (as served by the origin, or from the cache), so
 * the block parse gets the worker's time and heap limit instead of the main
 * thread. Rejects with the pool's 422 / 503 errors.
 *
 * @param {string} markdown
 * @param {string} query
 * @param {object} [opts]  as queryExtract()
 */
export async function queryExtractIsolated(markdown, query, opts = {}) {
  if (!isMainThread || convertWorkers() === 0) return queryExtract(markdown, query, opts);
  return runInPool({ op: 'query', markdown, query, opts });
}
