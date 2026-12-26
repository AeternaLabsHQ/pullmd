import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { RecipeSchema } from '../lib/recipes.js';
import { BotChallengeError } from '../lib/challenge.js';
import { extractWeb } from './helpers/fake-dns.js';

const URL_ = 'https://records.example.com/list';
const PAGE = `<html><head><title>Records</title></head><body><article><h1>Records</h1>
${'<p>An ordinary paragraph of the page body, long enough to count.</p>'.repeat(10)}</article></body></html>`;
const INTERSTITIAL = `<!doctype html><html><head><title>Making sure you&#39;re not a bot!</title>
<link rel="stylesheet" href="/.within.website/x/xess/xess.min.css"><script id="anubis_version" type="application/json">"v1"</script>
</head><body><p>Loading...</p></body></html>`;

describe('recipe fetch.user_agent', () => {
  let saved;
  before(() => { saved = process.env.PULLMD_USER_AGENT; delete process.env.PULLMD_USER_AGENT; });
  after(() => { if (saved !== undefined) process.env.PULLMD_USER_AGENT = saved; });

  // A site that challenges only clients claiming to be a browser.
  function site() {
    const seen = [];
    const fetch = async (url, init) => {
      const ua = init.headers['User-Agent'];
      seen.push(ua);
      return new Response(/Mozilla/.test(ua) ? INTERSTITIAL : PAGE, { headers: { 'content-type': 'text/html' } });
    };
    return { seen, fetch };
  }

  it('"pullmd" sends the PullMD user agent and gets the page', async () => {
    const { seen, fetch } = site();
    const recipes = [RecipeSchema.parse({ name: 'r', host: 'records.example.com', fetch: { user_agent: 'pullmd' } })];
    const r = await extractWeb(URL_, { fetch, render: 'skip', recipes });
    assert.match(r.markdown, /ordinary paragraph/);
    assert.match(seen[0], /^PullMD\//);
  });

  it('without it the browser user agent stays and the challenge is reported', async () => {
    const { seen, fetch } = site();
    await assert.rejects(extractWeb(URL_, { fetch, render: 'skip', recipes: [] }), BotChallengeError);
    assert.match(seen[0], /^Mozilla\//);
  });

  it('reaches the browser render as well', async () => {
    const { fetch } = site();
    const recipes = [RecipeSchema.parse({ name: 'r', host: 'records.example.com', fetch: { user_agent: 'pullmd', render: 'force' } })];
    let ua;
    await extractWeb(URL_, { fetch, recipes, renderClient: async (u, o) => { ua = o.userAgent; return PAGE; } });
    assert.match(ua, /^PullMD\//);
  });
});
