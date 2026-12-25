import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadHtml } from './parse-guard.js';
import { rawFrontmatterAllowlist, RESERVED_FRONTMATTER_FIELDS } from './frontmatter.js';
import { UPSTREAM_NAME_RE } from './upstreams.js';

const ActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('remove-attr'),    selector: z.string().min(1), attr:  z.string().min(1) }),
  z.object({ action: z.literal('remove-class'),   selector: z.string().min(1), class: z.string().min(1) }),
  z.object({ action: z.literal('remove-element'), selector: z.string().min(1) }),
  z.object({ action: z.literal('unwrap'),         selector: z.string().min(1) }),
  z.object({
    action:   z.literal('replace-with-text'),
    selector: z.string().min(1),
    text:     z.string().optional(),
    attr:     z.string().min(1).optional(),
  }).refine(
    (v) => (v.text === undefined) !== (v.attr === undefined),
    { message: 'replace-with-text needs exactly one of "text" or "attr"' },
  ),
  z.object({ action: z.literal('prepend-text'),   selector: z.string().min(1), text: z.string().min(1) }),
  z.object({
    action:   z.literal('grid-to-table'),
    selector: z.string().min(1),
    columns:  z.number().int().min(1).max(100).optional(),
  }),
]);

const FetchSchema = z.object({
  render:          z.enum(['force', 'skip']).optional(),
  wait_for:        z.string().min(1).optional(),
  wait_timeout_ms: z.number().int().min(0).max(15000).optional(),
  mobile_ua:       z.boolean().optional(),
  // Not a free string: a recipe can identify PullMD, not pose as someone else.
  user_agent:      z.enum(['pullmd']).optional(),
  pdf:             z.enum(['ocr']).optional(),
  upstream:        z.string().regex(UPSTREAM_NAME_RE).optional(),
}).strict();

// `remove` is subtractive (drop these elements); `content` is positive (THIS is
// the article). A non-empty `content` bypasses Readability's candidate scoring
// entirely — see selectRecipeContent in lib/web.js.
const SelectSchema = z.object({
  remove:  z.array(z.string().min(1)).default([]),
  content: z.array(z.string().min(1)).default([]),
}).strict();

// A single frontmatter field descriptor: exactly one of `jsonld` (dot-path into
// the selected JSON-LD node) or `selector` (CSS selector; text of first match).
const FrontmatterFieldSchema = z.object({
  jsonld:   z.string().min(1).optional(),
  selector: z.string().min(1).optional(),
}).strict().refine(
  (v) => (v.jsonld === undefined) !== (v.selector === undefined),
  { message: 'field must have exactly one of "jsonld" or "selector"' },
);

// Field names: letter-led, letters/digits/underscore/hyphen, <=64 chars.
// Shared by recipe frontmatter fields and append-block field names.
const RecipeFieldName = z.string().regex(
  /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/,
  { message: 'invalid recipe field name' },
);

const FrontmatterSchema = z.object({
  jsonld: z.object({ type: z.string().min(1) }).strict().optional(),
  fields: z.record(RecipeFieldName, FrontmatterFieldSchema)
    .refine((o) => Object.keys(o).length > 0, { message: 'frontmatter.fields must be non-empty' }),
}).strict().superRefine((v, ctx) => {
  const usesJsonld = Object.values(v.fields).some((f) => f && f.jsonld !== undefined);
  if (usesJsonld && !v.jsonld) {
    ctx.addIssue({
      code: 'custom',
      path: ['jsonld'],
      message: 'frontmatter.jsonld.type is required when a field uses a "jsonld" source',
    });
  }
  // A recipe cannot redefine a pipeline-computed field (provenance, share/cache
  // bookkeeping, media/LLM-usage fields) — only metadata-derived fields
  // (title/author/published/...) are legitimately overridable. See
  // RESERVED_FRONTMATTER_FIELDS in lib/frontmatter.js for the exact set.
  for (const key of Object.keys(v.fields)) {
    if (RESERVED_FRONTMATTER_FIELDS.has(key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['fields', key],
        message: `frontmatter field name "${key}" is reserved`,
      });
    }
  }
});

// A path into a parsed JSON blob, as an ARRAY OF SEGMENTS rather than a
// dot-path: real state blobs use keys like `p_city_local/forecast` and whole
// API URLs, so dots, slashes and query strings appear INSIDE keys. Segment
// arrays need no escaping grammar. Integers index arrays.
const PathSegment = z.union([z.string().min(1), z.number().int().min(0)]);

// `append` blocks pull structured data out of an embedded JSON <script> and
// hang it on the end of the document as a fenced JSON block. Byte caps live in
// lib/append-data.js and are deliberately not configurable from a recipe.
const AppendBlockSchema = z.object({
  // No line breaks: `title` is rendered behind a `## ` heading prefix in the
  // fenced JSON block, and a bare newline would let the title carry its own
  // fence-opener line, opening the code fence early and leaving the JSON body
  // unfenced in the output markdown.
  title:  z.string().min(1).max(120).regex(/^[^\r\n]+$/, {
    message: 'title must not contain line breaks (would open a code fence early)',
  }),
  script: z.string().min(1),
  path:   z.array(PathSegment).min(1),
  fields: z.record(RecipeFieldName, z.array(PathSegment).min(1)).optional(),
  limit:  z.number().int().min(1).max(1000).default(200),
}).strict();

export const RecipeSchema = z.object({
  name:       z.string().min(1),
  host:       z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  path:       z.string().min(1).default('/**'),
  preprocess: z.array(ActionSchema).default([]),
  select:     SelectSchema.default({ remove: [], content: [] }),
  extractor:  z.enum(['readability', 'trafilatura', 'playwright']).optional(),
  fetch:      FetchSchema.default({}),
  frontmatter: FrontmatterSchema.optional(),
  append:      z.array(AppendBlockSchema).default([]),
}).strict();

let cachedState = null;

function loadOneFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { loaded: [], rejected: [], present: false };
  }
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    console.warn(`[recipes] cannot read ${filePath}: ${err.message}`);
    return { loaded: [], rejected: [], present: true };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn(`[recipes] ${filePath} is not valid JSON: ${err.message}`);
    return { loaded: [], rejected: [], present: true };
  }
  if (!Array.isArray(parsed)) {
    console.warn(`[recipes] ${filePath} root must be an array`);
    return { loaded: [], rejected: [], present: true };
  }

  const loaded = [];
  const rejected = [];
  const seenNames = new Set();
  parsed.forEach((entry, index) => {
    const result = RecipeSchema.safeParse(entry);
    if (!result.success) {
      const msg = result.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      console.warn(`[recipes] ${filePath} — recipe #${index} rejected: ${msg}`);
      rejected.push({ index, name: entry?.name ?? null, message: msg });
      return;
    }
    if (seenNames.has(result.data.name)) {
      console.warn(`[recipes] ${filePath} — duplicate name "${result.data.name}", later entry wins`);
      const existingIdx = loaded.findIndex((r) => r.name === result.data.name);
      if (existingIdx >= 0) loaded.splice(existingIdx, 1);
    }
    seenNames.add(result.data.name);
    loaded.push(result.data);
  });
  return { loaded, rejected, present: true };
}

function resolveUserPath() {
  const env = process.env.PULLMD_SITE_RECIPES;
  if (env) return env;  // explicit always wins
  const auto = path.resolve(process.cwd(), 'data/site-recipes.json');
  return fs.existsSync(auto) ? auto : null;
}

export function loadRecipes(opts = {}) {
  const defaultPath = opts.defaultPath ?? path.resolve(process.cwd(), 'site-recipes.default.json');
  // An explicit null means "no user overlay"; only an absent option searches.
  const userPath = opts.userPath === undefined ? resolveUserPath() : opts.userPath;

  const sources = [];
  let allLoaded = [];
  let totalRejected = 0;

  for (const filePath of [defaultPath, userPath]) {
    if (!filePath) continue;
    const { loaded, rejected, present } = loadOneFile(filePath);
    if (!present) continue;
    sources.push({ path: filePath, loaded: loaded.length, rejected: rejected.length });
    allLoaded = allLoaded.concat(loaded);
    totalRejected += rejected.length;
    console.log(`[recipes] loaded ${filePath}: ${loaded.length} ok, ${rejected.length} rejected`);
  }

  // When PULLMD_FRONTMATTER_FIELDS is set it is a strict allowlist: recipe
  // frontmatter fields not on it are dropped from the output. Surface which
  // fields that affects (log + status) so a contributor can see WHY a field
  // vanished. Computable at boot: the allowlist is env, the fields are static.
  const rawAllow = rawFrontmatterAllowlist();
  const filteredFrontmatterFields = [];
  if (rawAllow) {
    for (const r of allLoaded) {
      if (!r.frontmatter?.fields) continue;
      const dropped = Object.keys(r.frontmatter.fields).filter((k) => !rawAllow.has(k));
      if (dropped.length) {
        filteredFrontmatterFields.push({ recipe: r.name, fields: dropped });
        console.warn(`[recipes] recipe "${r.name}": frontmatter field(s) dropped by PULLMD_FRONTMATTER_FIELDS allowlist: ${dropped.join(', ')}`);
      }
    }
  }

  cachedState = {
    recipes: allLoaded,
    status: {
      loaded: allLoaded.length,
      rejected: totalRejected,
      sources,
      filteredFrontmatterFields,
      unknownUpstreams: [],
    },
  };
  return cachedState;
}

export function getRecipeStatus() {
  if (!cachedState) return { loaded: 0, rejected: 0, sources: [], filteredFrontmatterFields: [], unknownUpstreams: [] };
  return cachedState.status;
}

/**
 * Reports loaded recipes whose fetch.upstream names an upstream that is not
 * loaded. The recipe stays active: the pipeline fails requests for its site
 * (fail closed) instead of silently fetching them another way. The result is
 * stored in the recipe status and warned about once per entry. Call it again
 * after every loadRecipes(), which resets the list to [].
 */
export function checkRecipeUpstreams(knownNames, warn = console.warn) {
  const known = new Set(knownNames);
  const unknown = [];
  for (const r of getRecipes()) {
    const upstream = r.fetch?.upstream;
    if (upstream === undefined || known.has(upstream)) continue;
    unknown.push({ recipe: r.name, upstream });
    warn(`[recipes] recipe "${r.name}": fetch.upstream "${upstream}" is not a loaded upstream; requests for this site will fail`);
  }
  if (cachedState) cachedState.status.unknownUpstreams = unknown;
  return unknown;
}

function globToRegex(glob) {
  // Escape every regex-special char EXCEPT '*'; then translate '*' to '.*'.
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$', 'i');
}

export function hostMatches(pattern, host) {
  const patterns = Array.isArray(pattern) ? pattern : [pattern];
  return patterns.some((p) => globToRegex(p).test(host));
}

function pathGlobToRegex(glob) {
  // Translate ** before *, escape regex-specials in between.
  // Strategy: walk char-by-char, recognize ** and * tokens, escape literals.
  let result = '';
  let i = 0;
  while (i < glob.length) {
    if (glob[i] === '*' && glob[i + 1] === '*') {
      result += '.*';
      i += 2;
    } else if (glob[i] === '*') {
      result += '[^/]+';
      i += 1;
    } else {
      result += glob[i].replace(/[.+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp('^' + result + '$');
}

export function pathMatches(pattern, urlPath) {
  return pathGlobToRegex(pattern).test(urlPath);
}

export function mergeRecipes(recipes) {
  const result = {
    preprocess: [],
    removeSelectors: [],
    contentSelectors: [],
    extractor: undefined,
    fetch: {},
    appendBlocks: [],
  };
  let fmFields = null;      // key-wise merge; later recipe wins on collision
  let fmJsonld;             // scalar last-wins
  for (const r of recipes) {
    result.preprocess = result.preprocess.concat(r.preprocess || []);
    result.removeSelectors = result.removeSelectors.concat(r.select?.remove || []);
    result.contentSelectors = result.contentSelectors.concat(r.select?.content || []);
    result.appendBlocks = result.appendBlocks.concat(r.append || []);
    if (r.extractor !== undefined) result.extractor = r.extractor;
    if (r.fetch) {
      for (const key of ['render', 'wait_for', 'wait_timeout_ms', 'mobile_ua', 'user_agent', 'pdf', 'upstream']) {
        if (r.fetch[key] !== undefined) result.fetch[key] = r.fetch[key];
      }
    }
    if (r.frontmatter) {
      if (r.frontmatter.fields) fmFields = { ...(fmFields || {}), ...r.frontmatter.fields };
      if (r.frontmatter.jsonld !== undefined) fmJsonld = r.frontmatter.jsonld;
    }
  }
  if (fmFields) {
    result.frontmatter = { fields: fmFields };
    if (fmJsonld !== undefined) result.frontmatter.jsonld = fmJsonld;
  }
  return result;
}

export function matchRecipesAgainst(recipes, url) {
  // "example.com." is the same host as "example.com" and must match its recipes.
  const host = url.hostname.replace(/\.+$/, '');
  const urlPath = url.pathname || '/';
  const matched = recipes.filter(
    (r) => hostMatches(r.host, host) && pathMatches(r.path || '/**', urlPath),
  );
  return mergeRecipes(matched);
}

/** The loaded recipe list (plain data), e.g. to hand to a conversion worker. */
export function getRecipes() {
  return cachedState ? cachedState.recipes : [];
}

export function matchRecipes(url) {
  if (!cachedState) return mergeRecipes([]);
  return matchRecipesAgainst(cachedState.recipes, url);
}

export function computeRecipesHash(filePaths) {
  const hash = createHash('sha256');
  for (const p of filePaths) {
    if (!p) continue;
    if (fs.existsSync(p)) {
      hash.update(p, 'utf8');
      hash.update('\n', 'utf8');
      hash.update(fs.readFileSync(p));
      hash.update('\n', 'utf8');
    }
  }
  return hash.digest('hex');
}

export function applyRecipesInvalidation(cache, newHash) {
  const oldHash = cache.getMeta('recipes_hash');
  if (oldHash !== newHash) {
    if (oldHash !== null) {
      // Hash truly changed across reboots — bump invalidation timestamp.
      // First boot (oldHash === null) does NOT bump: existing cache rows stay valid
      // until the operator actually changes recipes.
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
      cache.setRecipesInvalidatedAt(now);
    }
    cache.setMeta('recipes_hash', newHash);
  }
}

export function applyPreprocessActions(html, actions) {
  if (!html || typeof html !== 'string') return html;
  if (!actions || actions.length === 0) return html;

  const $ = loadHtml(html, { decodeEntities: false });
  for (const action of actions) {
    switch (action.action) {
      case 'remove-attr':
        $(action.selector).removeAttr(action.attr);
        break;
      case 'remove-class':
        $(action.selector).each((_, el) => {
          const $el = $(el);
          const cls = $el.attr('class');
          if (!cls) return;
          const tokens = cls.split(/\s+/).filter((t) => t && t !== action.class);
          if (tokens.length === 0) $el.removeAttr('class');
          else $el.attr('class', tokens.join(' '));
        });
        break;
      case 'remove-element':
        $(action.selector).remove();
        break;
      case 'unwrap':
        $(action.selector).each((_, el) => {
          const $el = $(el);
          $el.replaceWith($el.contents());
        });
        break;
      case 'replace-with-text':
        $(action.selector).each((_, el) => {
          const $el = $(el);
          const text = action.attr !== undefined ? ($el.attr(action.attr) ?? '') : action.text;
          $el.replaceWith(escapeHtml(text));
        });
        break;
      case 'prepend-text':
        $(action.selector).prepend(escapeHtml(action.text));
        break;
      case 'grid-to-table':
        $(action.selector).each((_, el) => {
          const table = gridToTable($, $(el), action.columns);
          if (table) $(el).replaceWith(table);
        });
        break;
    }
  }
  return $.html();
}

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const GRID_STYLE_RE = /grid-template-columns\s*:\s*([^;]+)/i;

// Column count from an inline `grid-template-columns`: `repeat(N, …)` wins,
// otherwise the number of top-level track tokens (parentheses kept together,
// so `minmax(0, 2fr)` counts once). Returns 0 when nothing usable is there.
function gridColumnCount(style) {
  const m = GRID_STYLE_RE.exec(style || '');
  if (!m) return 0;
  const value = m[1].trim();
  const rep = /^repeat\(\s*(\d+)\s*,/i.exec(value);
  if (rep) return parseInt(rep[1], 10);
  let depth = 0;
  let tokens = 0;
  let inToken = false;
  for (const ch of value) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (depth === 0 && /\s/.test(ch)) {
      inToken = false;
    } else if (!inToken) {
      inToken = true;
      tokens++;
    }
  }
  return tokens;
}

const BLOCK_TAGS = new Set([
  'address', 'article', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'figcaption',
  'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li',
  'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'td', 'th', 'tr', 'ul',
]);

// Cell text with a space at every block boundary, so `<p>GmbH</p><p>UG</p>`
// reads "GmbH UG" instead of "GmbHUG".
function cellText(node) {
  const parts = [];
  const walk = (n) => {
    if (n.type === 'text') {
      parts.push(n.data);
    } else if (n.type === 'tag') {
      const block = BLOCK_TAGS.has(n.name);
      if (block) parts.push(' ');
      for (const child of n.children || []) walk(child);
      if (block) parts.push(' ');
    }
  };
  walk(node);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

// Recipe `grid-to-table`: a comparison "table" built from CSS-grid <div>s has
// no row or column structure in the markup, so every extractor renders it as
// a run of loose words. The grids are the matched element itself or its
// outermost descendants with an inline `grid-template-columns`; with an
// explicit `columns` the matched elements are the grids. Their cells (direct
// children) are chunked into rows and all grids of one match are merged, in
// document order, into a single table whose first row is the header - page
// builders often render the sticky header row as a separate grid.
function gridToTable($, $root, columnsOverride) {
  let grids;
  if (columnsOverride) {
    grids = [$root];
  } else if (gridColumnCount($root.attr('style'))) {
    grids = [$root];
  } else {
    const found = $root.find('[style*="grid-template-columns"]').toArray()
      .filter((el) => gridColumnCount($(el).attr('style')) > 0);
    grids = found
      .filter((el) => !found.some((other) => other !== el && $(other).find(el).length > 0))
      .map((el) => $(el));
  }

  const rows = [];
  for (const $grid of grids) {
    const cols = columnsOverride || gridColumnCount($grid.attr('style'));
    if (!cols) continue;
    const cells = $grid.children().toArray().map((el) => cellText(el));
    for (let i = 0; i < cells.length; i += cols) {
      const row = cells.slice(i, i + cols);
      while (row.length < cols) row.push('');
      rows.push(row);
    }
  }
  if (rows.length === 0) return null;

  const width = Math.max(...rows.map((r) => r.length));
  const renderRow = (row, tag) => {
    const padded = [...row];
    while (padded.length < width) padded.push('');
    return `<tr>${padded.map((c) => `<${tag}>${escapeHtml(c)}</${tag}>`).join('')}</tr>`;
  };
  const [head, ...body] = rows;
  return `<table><thead>${renderRow(head, 'th')}</thead><tbody>${body.map((r) => renderRow(r, 'td')).join('')}</tbody></table>`;
}
