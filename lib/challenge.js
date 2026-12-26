/**
 * Bot-protection challenge detection (issues #67, #68).
 *
 * Some CDNs answer a plain fetch with an interstitial that a browser would
 * solve with JavaScript (Cloudflare "Just a moment...", Bunny Shield
 * proof-of-work). PullMD does not try to solve these - the headless sidecar
 * is rejected by them as well - but it must not pass the interstitial off as
 * the article (gocomics.com returned it with HTTP 200, so the extractor
 * happily produced "Establishing a secure connection ... Request ID: ...").
 *
 * Detection is header-first (the vendors label their challenges) with a
 * narrow body fallback for the cases where the header is missing.
 *
 * Centinel tags every response with x-centinel-request-id, robots.txt
 * included, so its header only counts together with a blocking status.
 */

export class BotChallengeError extends Error {
  /**
   * @param {string} vendor  Human-readable vendor name, e.g. "Cloudflare".
   * @param {number} status
   * @param {{upstreamsTried?: boolean}} [opts]  true when the configured
   *   upstreams were tried after the direct fetch and failed as well
   */
  constructor(vendor, status, { upstreamsTried = false } = {}) {
    super(`Site is behind a bot-protection challenge (${vendor}); PullMD does not solve these. Workaround: save the page from your browser and upload the HTML via POST /api/html.`
      + (upstreamsTried ? ' The configured upstreams could not fetch it either.' : ''));
    this.name = 'BotChallengeError';
    this.vendor = vendor;
    this.status = status;
    this.upstreamsTried = upstreamsTried;
  }
}

/**
 * Inspect response headers for a vendor challenge marker.
 * @param {{ get(name: string): string | null }} headers
 * @param {number} [status]  HTTP status; markers that ride on every response
 *   of a site only count on a blocking status (403/429)
 * @returns {string | null} vendor name, or null when no marker is present
 */
export function challengeVendorFromHeaders(headers, status) {
  const cf = (headers.get('cf-mitigated') || '').toLowerCase();
  if (cf === 'challenge') return 'Cloudflare';
  const bunny = (headers.get('cdn-challenge') || '').toLowerCase();
  if (bunny === 'true') return 'Bunny Shield';
  if ((status === 403 || status === 429) && headers.get('x-centinel-request-id')) return 'Centinel';
  return null;
}

/**
 * Body fallback. Only the first few KB matter - both interstitials announce
 * themselves in <head>. Patterns are deliberately specific so a page that
 * merely mentions Cloudflare in its text is never mistaken for a challenge.
 * @param {string} html
 * @returns {string | null}
 */
export function challengeVendorFromBody(html) {
  if (typeof html !== 'string' || !html) return null;
  const head = html.slice(0, 8192);
  if (/<title>\s*Just a moment\.\.\.\s*<\/title>/i.test(head) && /cdn-cgi\/challenge-platform|cf-chl|_cf_chl_opt/i.test(head)) {
    return 'Cloudflare';
  }
  if (/\/\.bunny-shield\//i.test(head) && /data-pow=|shield-challenge\.js/i.test(head)) {
    return 'Bunny Shield';
  }
  // The interstitial sets its session cookie and state inline; an article on
  // the same site only loads the collector script, never this pair.
  if (/window\.__centinel\s*=/.test(head) && /document\.cookie\s*=\s*["']_centinel=/.test(head)) {
    return 'Centinel';
  }
  // Served with HTTP 200 and no marker header. Its proxy puts the version tag
  // and its own asset path on the pages it generates itself, never on the
  // proxied site. The title is translated and configurable, so it is not used.
  if (/<script\b[^>]*\bid=["']anubis_version["']/i.test(head) && /\/\.within\.website\//i.test(head)) {
    return 'Anubis';
  }
  return null;
}
