import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { RecipeSchema, matchRecipesAgainst } from '../lib/recipes.js';
import { extractHtml } from '../lib/web.js';
import { BotChallengeError } from '../lib/challenge.js';
import { extractWeb } from './helpers/fake-dns.js';

const recipes = JSON.parse(fs.readFileSync(new URL('../site-recipes.default.json', import.meta.url), 'utf8'))
  .map((r) => RecipeSchema.parse(r));

const LIST_URL = 'https://gedbas.genealogy.net/person/database/1?page=1';
const PERSON_URL = 'https://gedbas.genealogy.net/person/show/11';

// Skeletons of the two page types (ids and classes as served in December
// 2026, all persons invented).
const FILE_BOX = `<div><div id="gedbas-database"><h2>files</h2><table class="table"><tbody>
  <tr><th class="name">Submitter</th><td class="value"><span>SUBMITTER</span></td></tr>
  <tr><th class="name">email</th><td class="value"><a>someone@example.org</a></td></tr></tbody></table></div></div>`;

const LIST_PAGE = `<html><head><title>GEDBAS - FILLER file</title></head><body><div id="content"><div id="bodyContent">
<h1>FILLER file</h1><section><div class="body">
  <div><p>DESCRIPTION of the file.</p></div>
  <div>Show names starting with the letter</div>
  <div><div class="buttons"><span class="menuButton"><a href="?begin=A">A</a></span></div></div>
  <form action="/person/database/1"><p><label>Show lastnames starting with</label><input name="begin"></p></form>
  <div><table class="table table-striped"><thead><tr><th>First name</th><th>Family name</th><th>Details</th><th>Parents</th></tr></thead><tbody>
    <tr><td><a href="/person/show/11">Anna</a></td><td><a href="/person/show/11">Muster</a></td><td><a href="/person/show/11">* 1801 Musterdorf</a></td><td>Muster - Beispiel</td></tr>
    <tr><td><a href="/person/show/12">Bernd</a></td><td><a href="/person/show/12">Muster</a></td><td><a href="/person/show/12">+ 1870</a></td><td> - </td></tr>
  </tbody></table></div>
  <div class="paginateButtons"><nav><ul class="pagination"><li><a href="https://gedbas.genealogy.net/person/database/1?page=2">3</a></li></ul></nav></div>
  ${FILE_BOX}</div></section></div></div></body></html>`;

const PERSON_PAGE = `<html><head><title>GEDBAS: Anna MUSTER</title></head><body><div id="content"><div id="bodyContent">
<h1>Anna MUSTER</h1><section>
  <div id="gedbas-events"><h2>Events</h2><table id="events"><thead><tr><th>Type</th><th>Date</th><th>Place</th></tr></thead><tbody>
    <tr><td>birth</td><td><span>2. February 1801</span></td><td><div><span>Musterdorf</span> <small><a href="/search/simple?placename=Musterdorf">Find persons in this place</a></small></div></td></tr></tbody></table></div>
  <div id="gedbas-parents"><h2>Parents</h2><table id="parents"><tr><td><a href="/person/show/21">Carl MUSTER</a></td><td><a href="/person/show/22">Dora BEISPIEL</a></td></tr></table></div>
  <div id="gedbas-families"><h2>Spouses</h2><table id="spouses-and-children"><tr><th>Marriage</th><th>Spouse</th><th>Children</th></tr>
    <tr><td>1825</td><td><a href="/person/show/31">Emil PROBE</a></td><td><ul><li><a href="/person/show/41">Frieda PROBE</a></li></ul></td></tr></table></div>
  <div id="gedbas-notes"><h2>Notes for this person</h2><p>NOTE text</p></div>
  <div id="gedbas-sources"><h2>Sources</h2><table><tbody><tr><td>1</td><td>Kirchenbuch MUSTER 1801</td></tr></tbody></table></div>
  ${FILE_BOX}
  <div id="gedbas-download"><h2>Download</h2><p>DOWNLOAD hint</p></div>
  <div id="gedbas-comments"><h2>Comments</h2><form><label>COMMENT form</label></form></div>
  <div id="gedbas-metadata"><h2>Metadaten zur Person</h2><table><tr><th>XREF</th><td>I1</td></tr></table></div>
</section></div></div></body></html>`;

const INTERSTITIAL = `<!doctype html><html><head><title>Making sure you&#39;re not a bot!</title>
<link rel="stylesheet" href="/.within.website/x/xess/xess.min.css"><script id="anubis_version" type="application/json">"v1"</script>
</head><body><p>Loading...</p></body></html>`;

describe('gedbas built-in recipes', () => {
  let saved;
  before(() => { saved = process.env.PULLMD_USER_AGENT; delete process.env.PULLMD_USER_AGENT; });
  after(() => { if (saved !== undefined) process.env.PULLMD_USER_AGENT = saved; });

  it('keeps the person list with its page links and drops the file box', async () => {
    const { markdown, source } = await extractHtml(LIST_PAGE, { url: LIST_URL, recipes });
    assert.equal(source, 'recipe-content');
    assert.match(markdown, /DESCRIPTION of the file/);
    assert.match(markdown, /\| First name \| Family name \| Details \| Parents \|/);
    assert.match(markdown, /\[Bernd\]\(https:\/\/gedbas\.genealogy\.net\/person\/show\/12\)/);
    assert.match(markdown, /page=2/);
    assert.doesNotMatch(markdown, /someone@example\.org|SUBMITTER|starting with|begin=A/);
  });

  it('keeps the facts and relatives of a person and drops the page furniture', async () => {
    const { markdown } = await extractHtml(PERSON_PAGE, { url: PERSON_URL, recipes });
    for (const kept of [/February 1801/, /Musterdorf/, /Carl MUSTER/, /Dora BEISPIEL/, /Emil PROBE/, /Frieda PROBE/, /NOTE text/, /Kirchenbuch MUSTER 1801/]) {
      assert.match(markdown, kept);
    }
    assert.doesNotMatch(markdown, /someone@example\.org|DOWNLOAD|COMMENT|XREF|Find persons in this place/);
  });

  it('sends the PullMD user agent, which the site answers with the page', async () => {
    const seen = [];
    const fetch = async (url, init) => {
      const ua = init.headers['User-Agent'];
      seen.push(ua);
      return new Response(/Mozilla/.test(ua) ? INTERSTITIAL : LIST_PAGE, { headers: { 'content-type': 'text/html' } });
    };
    const opts = { fetch, render: 'skip' };
    const r = await extractWeb(LIST_URL, { ...opts, recipes });
    assert.match(r.markdown, /Bernd/);
    assert.match(seen[0], /^PullMD\//);
    await assert.rejects(extractWeb(LIST_URL, { ...opts, recipes: [] }), BotChallengeError);
    assert.match(seen[1], /^Mozilla\//);
  });

  it('never renders a person page: the static page is complete', async () => {
    const r = await extractWeb(PERSON_URL, {
      recipes,
      fetch: async () => new Response(PERSON_PAGE, { headers: { 'content-type': 'text/html' } }),
      renderClient: async () => { throw new Error('must not render'); },
    });
    assert.equal(r.source, 'recipe-content');
    assert.match(r.markdown, /Emil PROBE/);
    assert.doesNotMatch(r.metadata.extractorReason, /render/);
  });

  it('leaves the views robots.txt closes to crawlers alone', () => {
    for (const p of ['ancestors', 'descendants']) {
      assert.deepEqual(matchRecipesAgainst(recipes, new URL(`https://gedbas.genealogy.net/person/${p}/11`)).fetch, {});
    }
  });
});
