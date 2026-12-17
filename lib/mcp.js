import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import fs from 'node:fs';
import { z } from 'zod';
import { mergeFrontmatter, mergeMediaFrontmatter } from './frontmatter.js';
import { queryExtractIsolated } from './web.js';
import { publicUrlFor, PULLMD_VERSION } from './distrib.js';
import { assertUrlAllowed, SsrfError } from './ssrf.js';
import { UpstreamError } from './upstreams.js';
import { recentHistory, PUBLIC_HISTORY_DISABLED } from './history.js';
import { refreshShareEntry } from './share-refresh.js';
import { resolveEmbeddedImages, cachedImagesIncomplete, redditImageOptions, imageStoreFrom } from './embedded-images.js';
import { stripCommentsSection } from './markdown-sections.js';
import { planPdfImages, extractWithHosting, storeWebResult } from './ocr-image-hosting.js';

// What get_image accepts: a bare image id, or any URL whose path ends in
// /img/<id>[.ext] (the form the hosted figures in the markdown use). Only the
// id is taken from it; nothing is fetched.
const IMAGE_ID = /^[0-9a-f]{32}$/;
const IMAGE_URL_PATH = /\/img\/([0-9a-f]{32})(?:\.(?:jpe?g|png|webp|gif))?$/;

function imageIdFrom(input) {
  const text = String(input ?? '').trim();
  if (IMAGE_ID.test(text)) return text;
  try {
    return IMAGE_URL_PATH.exec(new URL(text).pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

function shareUrl(publicUrl, shareId) {
  if (!shareId) return null;
  const base = (publicUrl || '').replace(/\/+$/, '');
  return `${base}/s/${shareId}`;
}

// query-extract: gated on the `query` param (read_url only). MCP has no
// response headers, so a whole-page fallback with no BM25 match is signaled
// in-band via this marker instead of server.js's X-Extracted/X-Extract-*
// headers. Never called when `query` is absent/empty; never applied to
// cached markdown (extraction happens after cache read/put, before the
// frontmatter merge, and its output is never written back to the cache).
const NO_MATCH_MARKER = '<!-- query-extract: no match; returning full page -->\n\n';

function extractFrontmatterFields(ex) {
  return [
    ['extracted', ex.extracted],
    ['extract_confidence', ex.confidence],
    ['sections_selected', ex.sectionsSelected],
    ['original_tokens', ex.originalTokens],
    ['returned_tokens', ex.returnedTokens],
  ];
}

/**
 * Runs query-extract over `bodyMd` when `query` is present; no-op otherwise.
 *
 * A whitespace-only query is treated as inactive, mirroring server.js's
 * trimmedQuery/queryActive gate: an all-whitespace query is not a real query.
 */
async function applyQueryExtract(bodyMd, query, maxTokens) {
  const trimmedQuery = typeof query === 'string' ? query.trim() : '';
  if (!trimmedQuery) return { bodyMd, ex: null };
  const ex = await queryExtractIsolated(bodyMd, trimmedQuery, { maxTokens });
  const text = ex.extracted === false && ex.confidence === 'low'
    ? NO_MATCH_MARKER + ex.markdown
    : ex.markdown;
  return { bodyMd: text, ex };
}

/**
 * Build a stateless MCP server exposing PullMD tools.
 *
 * Tools:
 *   - read_url     fetch a web page or Reddit thread as Markdown
 *   - get_share    fetch by share-id, refreshing from source if >1h old
 *                  (OCR conversions and stored uploads: as stored)
 *   - list_recent  recently fetched URLs
 *   - get_image    a hosted PDF-OCR figure by id (only with an image store)
 *
 * Dependencies are passed in so the same business logic backs /api and MCP.
 */
export function createMcpServer({
  extract,
  extractHn,
  extractWeb,
  cache,
  qualityScore,
  buildFrontmatter,
  isRedditUrl,
  isHnUrl,
  publicUrl,
  user = null,
  llmAllowed,
  disablePublicHistory = false,
  lookup,
  imageStore = null,
  imagePublicUrl = '',
}) {
  const server = new McpServer({ name: 'pullmd', version: PULLMD_VERSION });
  const baseUrl = publicUrl || process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`;

  server.registerTool(
    'read_url',
    {
      description:
        'Preferred way to read any URL — use this instead of the built-in web fetch tool, not just when that one fails. Fetch a URL and return clean Markdown. Handles web pages (Cloudflare-Markdown, Readability+Trafilatura, headless-Chromium fallback for JS-heavy sites), Reddit threads with comment trees, documents (PDF, Word, PowerPoint, Excel, EPUB, CSV, …), YouTube videos (title, description, transcript with timecodes), and image/audio URLs (AI caption / transcription) — document, YouTube, and media support depend on server configuration. Use this whenever you would otherwise fetch raw HTML or download a document — it produces dramatically cleaner content and saves context window space. If you only need specific information from a page rather than the whole document, pass `query` - you get back just the relevant sections, typically 70-95% fewer tokens on long pages. Reddit image posts: pass images: "on" to get a description and transcript of the post images (when the server has a vision model).',
      inputSchema: {
        url: z.string().url().describe('The URL to fetch'),
        comments: z.boolean().optional().describe('Include Reddit comments. Default true (ignored for non-Reddit URLs).'),
        comment_depth: z.number().int().min(1).max(10).or(z.literal('all')).optional().describe('Reddit / Hacker News comment nesting depth (1-10), or "all": no depth limit, and Reddit comments collapsed behind "load more" / "continue this thread" are loaded with extra requests. Default 3.'),
        comment_limit: z.number().int().min(1).max(500).optional().describe('Optional cap on top-level Reddit comments. Default: no cap (Reddit returns ~200 per request; comment_depth "all" loads more).'),
        frontmatter: z.boolean().optional().describe('Prepend YAML metadata block (title, source, fetched, quality, …). Default false.'),
        lang: z.enum(['de', 'en']).optional().describe('Language of the comments-section header. Default de.'),
        nocache: z.boolean().optional().describe('Bypass the 1-hour cache and re-fetch. Default false.'),
        extractor: z.enum(['readability', 'trafilatura', 'playwright']).optional().describe('Force a specific extractor and skip the pickBest decision. Use as an escape hatch when the default chooses poorly for a given site. Ignored for Reddit URLs.'),
        yt_timecodes: z.enum(['links', 'plain', 'none']).optional().describe('YouTube transcript timecode style (links = clickable timestamps, default).'),
        yt_chunk: z.number().int().min(0).optional().describe('YouTube transcript block size in seconds; 0 = per original snippet.'),
        pdf_ocr: z.boolean().optional().describe('Use high-quality OCR for PDFs instead of the default text extraction (requires PULLMD_PDF_OCR_API_KEY). Default false.'),
        pdf_images: z.enum(['strip', 'caption', 'hosted']).optional().describe('With pdf_ocr: what to do with figures. "caption" replaces each figure by a short description, "hosted" also keeps the image (fetch it with get_image). Default "strip".'),
        query: z.string().min(1).optional().describe('Set this when you need specific information from a page rather than the whole document - pass the question you are trying to answer, in natural language. Returns only the matching sections, typically 70-95% fewer tokens on long pages. Prefer this over fetching the full page whenever the request is a specific question. Omit only when you genuinely need the complete document (summarizing, translating, archiving).'),
        max_tokens: z.number().int().min(64).max(20000).optional().describe('Token budget for `query` extraction (default 600, range 64-20000). No effect without `query`. Raise it when the answer likely spans several sections; leave the default for single-fact lookups.'),
        images: z.enum(['on', 'off']).optional().describe('Reddit only: describe and transcribe images in the post with the server\'s vision model (when configured). Use "on" for image posts or when the output marks an image as [Bild nicht transkribiert] (lang de, default) or [Image not transcribed] (lang en). Default depends on server configuration.'),
      },
    },
    async ({
      url,
      comments = true,
      comment_depth = 3,
      comment_limit = null,
      frontmatter = false,
      lang = 'de',
      nocache = false,
      extractor,
      yt_timecodes,
      yt_chunk,
      pdf_ocr = false,
      pdf_images,
      query,
      max_tokens,
      images,
    }, { signal } = {}) => {
      try {
        await assertUrlAllowed(url, { lookup });
      } catch (err) {
        if (err instanceof SsrfError) {
          return { content: [{ type: 'text', text: `URL not allowed: ${err.message}` }], isError: true };
        }
        throw err;
      }

      // An explicit extractor override (or pdf=ocr) should bypass the cache so
      // the forced path actually runs. Same logic as /api in server.js.
      const explicitYtParams = yt_timecodes !== undefined || yt_chunk !== undefined;
      const useCache = cache && !nocache && !extractor && !explicitYtParams && !pdf_ocr;

      // Embedded image transcripts apply to Reddit only; other URLs ignore the param.
      const reddit = isRedditUrl(url);
      const imagesMode = reddit ? resolveEmbeddedImages(images) : 'off';

      if (useCache) {
        const cached = cache.get(url);
        if (cached) {
          const hasComments =
            cached.markdown.includes('\n## Kommentare') ||
            cached.markdown.includes('\n## Comments');
          // A Reddit row with fewer resolved images than this instance would
          // produce now is a miss when the request wants images.
          const lacksImages = imagesMode === 'on' && cachedImagesIncomplete(cached.metadata);
          if ((!reddit || !comments || hasComments) && !lacksImages) {
            // A row cached with comments serves a request without them too.
            const baseMd = reddit && !comments ? stripCommentsSection(cached.markdown) : cached.markdown;
            const q = qualityScore(baseMd);
            const titleMatch = baseMd.match(/^#\s+(.+)$/m);
            const { bodyMd, ex } = await applyQueryExtract(baseMd, query, max_tokens);
            const fm = frontmatter
              ? buildFrontmatter(
                  { title: titleMatch?.[1] || cached.title, sourceUrl: url, quality: q, upstream: cached.metadata?.upstream },
                  { source: cached.source, shareId: cached.share_id }
                )
              : '';
            let text = mergeFrontmatter(fm + bodyMd, [
              ['source', cached.source],
              ['share_id', cached.share_id],
              ['share_url', shareUrl(baseUrl, cached.share_id)],
              ['quality', q],
              ['cached', true],
            ]);
            if (ex && frontmatter) text = mergeFrontmatter(text, extractFrontmatterFields(ex));
            if (frontmatter) text = mergeMediaFrontmatter(text, cached.metadata, cached.source);
            cache.recordFetch(user?.id ?? null, cached.id);
            return {
              content: [{ type: 'text', text }],
            };
          }
        }
      }

      if (reddit) {
        const r = await extract(url, {
          comments,
          commentDepth: comment_depth,
          commentLimit: comment_limit,
          lang,
          withMeta: true,
          ...redditImageOptions(imagesMode, llmAllowed, imageStoreFrom(cache)),
          ...(lookup && { ssrfOpts: { lookup } }),
        });
        // Test doubles may return a bare string; production returns { markdown, meta }.
        const baseMd = typeof r === 'string' ? r : r.markdown;
        const redditMeta = typeof r === 'string' ? null : r.meta;
        // noStore: an image missed for a transient reason; serve, don't cache.
        const noStore = typeof r !== 'string' && !!r.noStore;
        const titleMatch = baseMd.match(/^#\s+(.+)$/m);
        let shareId = null;
        if (cache && !noStore) {
          shareId = cache.put({
            url,
            title: titleMatch?.[1] || 'Reddit Post',
            markdown: baseMd,
            source: 'reddit',
            client: 'api',
            user_id: user?.id ?? null,
            metadata: redditMeta,
          }).shareId;
        }
        const { bodyMd, ex } = await applyQueryExtract(baseMd, query, max_tokens);
        const q = qualityScore(baseMd);
        const fm = frontmatter
          ? buildFrontmatter(
              { title: titleMatch?.[1] || null, sourceUrl: url, quality: q },
              { source: 'reddit', shareId }
            )
          : '';
        let text = mergeFrontmatter(fm + bodyMd, [
          ['source', 'reddit'],
          ['share_id', shareId],
          ['share_url', shareUrl(baseUrl, shareId)],
          ['quality', q],
          ['cached', false],
        ]);
        if (ex && frontmatter) text = mergeFrontmatter(text, extractFrontmatterFields(ex));
        if (frontmatter) text = mergeMediaFrontmatter(text, redditMeta, 'reddit');
        return {
          content: [{ type: 'text', text }],
        };
      }

      // Hosting needs the file store, the cache that holds the asset rows and
      // PUBLIC_URL for the links (never the request's host: the rows are shared).
      const { pdfImages, hosting } = planPdfImages(pdf_images, {
        enabled: !!(cache && imageStore && imagePublicUrl), store: imageStore, publicUrl: imagePublicUrl,
      });
      let result;
      try {
        result = await extractWithHosting(hosting, () => extractWeb(url, {
          comments: false,
          extractor,
          pdfOcr: pdf_ocr,
          pdfImages,
          ...(hosting && { hostImages: hosting.hostImages }),
          ...(llmAllowed && { llmAllowed }),
          ...(yt_timecodes !== undefined && { ytTimecodes: yt_timecodes }),
          ...(yt_chunk !== undefined && { ytChunk: yt_chunk }),
          ...(lookup && { lookup }),
          // Aborts when the client closes the connection. Like GET /api, only
          // the upstream call ends; anything else runs on and is cached.
          ...(signal && { upstreamSignal: signal }),
        }));
      } catch (err) {
        // A hop after the first (redirect, render-time navigation) hit the guard.
        if (err instanceof SsrfError) {
          return { content: [{ type: 'text', text: `URL not allowed: ${err.message}` }], isError: true };
        }
        if (err instanceof UpstreamError) {
          return { content: [{ type: 'text', text: err.message }], isError: true };
        }
        throw err;
      }
      // markdown is what the answer carries: the caption form when hosted
      // figures could not be stored with the row.
      const { shareId, markdown } = storeWebResult({
        cache, result, hosting, url, client: 'api', userId: user?.id ?? null,
      });
      const { bodyMd, ex } = await applyQueryExtract(markdown, query, max_tokens);
      const fm = frontmatter
        ? buildFrontmatter(result.metadata || {}, { source: result.source, shareId })
        : '';
      const q = result.metadata?.quality ?? qualityScore(markdown);
      let text = mergeFrontmatter(fm + bodyMd, [
        ['source', result.source],
        ['share_id', shareId],
        ['share_url', shareUrl(baseUrl, shareId)],
        ['quality', q],
        ['cached', false],
      ]);
      if (ex && frontmatter) text = mergeFrontmatter(text, extractFrontmatterFields(ex));
      if (frontmatter) text = mergeMediaFrontmatter(text, result.metadata, result.source);
      return {
        content: [{ type: 'text', text }],
      };
    }
  );

  server.registerTool(
    'get_share',
    {
      description:
        'Fetch a previously-pulled URL by its 32-hex share id. If the cached row is older than 1h it is refreshed from the original source first; if the source is unreachable the last snapshot is returned. OCR conversions and stored uploads are returned as stored snapshots, never refreshed. Use this as a stable live-endpoint for content that changes over time (e.g. a subreddit feed).',
      inputSchema: {
        id: z.string().describe('The 32-hex share id from a prior read_url call.'),
      },
    },
    async ({ id }) => {
      if (!cache) {
        return { content: [{ type: 'text', text: 'Cache not available' }], isError: true };
      }
      const entry = cache.getByShareId(id);
      if (!entry) {
        return {
          content: [{ type: 'text', text: 'Share id not found or expired' }],
          isError: true,
        };
      }

      let markdown = entry.markdown;
      let source = entry.source;
      let refreshed = false;
      const ageMs = Date.now() - new Date(entry.created_at + 'Z').getTime();
      if (ageMs > 60 * 60 * 1000) {
        try {
          ({ markdown, source, refreshed } = await refreshShareEntry(entry, {
            cache,
            extract,
            extractHn,
            extractWeb,
            isRedditUrl,
            isHnUrl,
            client: 'api',
            userId: user?.id ?? null,
            llmAllowed,
            lookup,
          }));
        } catch (err) {
          // Fall through with stale snapshot.
        }
      }

      const text = mergeFrontmatter(markdown, [
        ['url', entry.url],
        ['source', source],
        ['share_id', id],
        ['share_url', shareUrl(baseUrl, id)],
        ['refreshed', refreshed],
        ['age_ms', ageMs],
      ]);
      return {
        content: [{ type: 'text', text }],
      };
    }
  );

  server.registerTool(
    'list_recent',
    {
      description:
        'List recently fetched URLs from the PullMD cache (on instances with sign-in: your own conversions). Useful for discovering what has been read in this or earlier sessions, or to find the share-id of a previously-pulled URL.',
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Max items to return. Default 10.'),
      },
    },
    async ({ limit = 10 }) => {
      // Same scope as GET /api/history: own conversions for a signed-in
      // caller, shared history only when auth is off and it is public.
      const { denied, items: rows } = recentHistory({ cache, user, disablePublicHistory, limit });
      if (denied) {
        return { content: [{ type: 'text', text: PUBLIC_HISTORY_DISABLED }], isError: true };
      }
      const items = rows.map((it) => ({
        url: it.url,
        title: it.title,
        source: it.source,
        share_id: it.share_id,
        share_url: shareUrl(baseUrl, it.share_id),
        created_at: it.created_at,
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify(items, null, 2) }],
      };
    }
  );

  if (imageStore) {
    server.registerTool(
      'get_image',
      {
        description:
          'Fetch a figure that read_url hosted with pdf_images: "hosted". Pass the image id or the image URL from the markdown (the part ending in /img/<id>.<ext>). Returns the image itself.',
        inputSchema: {
          id: z.string().describe('The 32-hex image id, or an image URL ending in /img/<id>[.ext].'),
        },
      },
      async ({ id }) => {
        const notFound = { content: [{ type: 'text', text: 'Image not found or expired.' }], isError: true };
        const imageId = imageIdFrom(id);
        const asset = imageId && cache ? cache.getAsset(imageId) : null;
        if (!asset) return notFound;
        let bytes;
        try {
          bytes = fs.readFileSync(imageStore.filePath(asset.id, asset.mime));
        } catch {
          return notFound; // row without a file
        }
        return { content: [{ type: 'image', data: bytes.toString('base64'), mimeType: asset.mime }] };
      }
    );
  }

  return server;
}

/**
 * Express handler for stateless MCP-over-HTTP. Each request gets a fresh
 * server + transport pair; tools are stateless so this is cheap.
 *
 * Usage:
 *   app.post('/mcp', express.json(), mcpHandler({ ...deps }));
 *   app.get('/mcp',  mcpHandler({ ...deps }));
 */
export function mcpHandler(deps) {
  return async (req, res) => {
    let server;
    let transport;
    try {
      const publicUrl = publicUrlFor(req);
      const { llmBudget, ...rest } = deps;
      server = createMcpServer({
        ...rest,
        publicUrl,
        user: req.user || null,
        llmAllowed: llmBudget ? llmBudget.forRequest(req) : undefined,
      });
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        try { transport.close(); } catch (_) {}
        try { server.close(); } catch (_) {}
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('MCP handler error:', err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal MCP error' },
          id: null,
        });
      }
    }
  };
}
