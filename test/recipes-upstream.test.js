import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.js';
import {
  loadRecipes, mergeRecipes, matchRecipesAgainst, getRecipes,
  getRecipeStatus, checkRecipeUpstreams,
} from '../lib/recipes.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const NO_DEFAULT = path.join(here, 'fixtures/recipes/does-not-exist.json');

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pullmd-recipes-up-')); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function recipeFile(name, recipes) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, JSON.stringify(recipes));
  return p;
}

function load(t, recipes) {
  t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  const state = loadRecipes({
    defaultPath: NO_DEFAULT,
    userPath: recipeFile(`r-${Math.random().toString(36).slice(2)}.json`, recipes),
  });
  return { state, warns: () => warn.mock.calls.map((c) => String(c.arguments[0])) };
}

describe('recipe fetch.upstream schema', () => {
  it('accepts a valid upstream name', (t) => {
    const { state } = load(t, [{ name: 'ok', host: 'a.example', fetch: { upstream: 'my-fetcher' } }]);
    assert.equal(state.status.rejected, 0);
    assert.equal(state.recipes[0].fetch.upstream, 'my-fetcher');
  });

  it('rejects an invalid upstream name like any invalid recipe', (t) => {
    const { state } = load(t, [{ name: 'bad', host: 'a.example', fetch: { upstream: 'Bad Name' } }]);
    assert.equal(state.status.rejected, 1);
    assert.equal(state.recipes.length, 0);
  });
});

describe('mergeRecipes fetch.upstream', () => {
  it('later recipe wins and other fetch keys merge', () => {
    const merged = mergeRecipes([{ fetch: { upstream: 'a' } }, { fetch: { upstream: 'b', render: 'skip' } }]);
    assert.deepEqual(merged.fetch, { upstream: 'b', render: 'skip' });
  });
});

describe('matchRecipesAgainst with a trailing-dot hostname', () => {
  const recipes = [
    { name: 'apex', host: 'example.com', fetch: { upstream: 'a' } },
    { name: 'sub', host: '*.example.com', fetch: { upstream: 'b' } },
  ];

  for (const [dotted, plain] of [
    ['https://example.com./x', 'https://example.com/x'],
    ['https://www.example.com./x', 'https://www.example.com/x'],
    ['https://EXAMPLE.com./x', 'https://example.com/x'],
    ['https://example.com../x', 'https://example.com/x'],
  ]) {
    it(`${dotted} matches like ${plain}`, () => {
      const viaDot = matchRecipesAgainst(recipes, new URL(dotted));
      assert.deepEqual(viaDot, matchRecipesAgainst(recipes, new URL(plain)));
      assert.ok(viaDot.fetch.upstream, 'a recipe matched');
    });
  }

  it('a recipe for example.com alone matches example.com. but not www.example.com.', () => {
    const only = [{ name: 'apex', host: 'example.com', fetch: { upstream: 'a' } }];
    assert.equal(matchRecipesAgainst(only, new URL('https://example.com./x')).fetch.upstream, 'a');
    assert.equal(matchRecipesAgainst(only, new URL('https://www.example.com./x')).fetch.upstream, undefined);
    assert.equal(matchRecipesAgainst(only, new URL('https://www.example.com/x')).fetch.upstream, undefined);
  });
});

describe('checkRecipeUpstreams', () => {
  const recipes = [
    { name: 'uses-a', host: 'a.example', fetch: { upstream: 'a' } },
    { name: 'uses-zz', host: 'z.example', select: { content: ['article'] }, fetch: { upstream: 'zz' } },
    { name: 'plain', host: 'p.example' },
  ];

  it('reports unknown names, warns once each, and keeps the recipe matching', (t) => {
    const { warns } = load(t, recipes);
    const out = [];
    const unknown = checkRecipeUpstreams(['a'], (m) => out.push(m));
    assert.deepEqual(unknown, [{ recipe: 'uses-zz', upstream: 'zz' }]);
    assert.deepEqual(out, [
      '[recipes] recipe "uses-zz": fetch.upstream "zz" is not a loaded upstream; requests for this site will fail',
    ]);
    assert.deepEqual(getRecipeStatus().unknownUpstreams, unknown);
    const merged = matchRecipesAgainst(getRecipes(), new URL('https://z.example/x'));
    assert.equal(merged.fetch.upstream, 'zz');
    assert.deepEqual(merged.contentSelectors, ['article']);
    assert.equal(warns().length, 0);
  });

  it('returns an empty list when every name is loaded', (t) => {
    load(t, recipes);
    const unknown = checkRecipeUpstreams(new Set(['a', 'zz']), () => assert.fail('no warning expected'));
    assert.deepEqual(unknown, []);
    assert.deepEqual(getRecipeStatus().unknownUpstreams, []);
  });

  it('status has unknownUpstreams [] by default and after a reload', (t) => {
    load(t, recipes);
    checkRecipeUpstreams([], () => {});
    assert.equal(getRecipeStatus().unknownUpstreams.length, 2);
    load(t, recipes);
    assert.deepEqual(getRecipeStatus().unknownUpstreams, []);
  });
});

describe('GET /api/recipes/status unknownUpstreams', () => {
  async function status(t, recipes, known) {
    load(t, recipes);
    if (known) checkRecipeUpstreams(known, () => {});
    const server = createApp({ cache: null }).listen(0);
    try {
      const res = await fetch(`http://localhost:${server.address().port}/api/recipes/status`);
      assert.equal(res.status, 200);
      return await res.json();
    } finally {
      server.close();
    }
  }

  it('is [] and ok stays true when nothing is unknown', async (t) => {
    const body = await status(t, [{ name: 'r', host: 'a.example', fetch: { upstream: 'a' } }], ['a']);
    assert.deepEqual(body.unknownUpstreams, []);
    assert.equal(body.ok, true);
  });

  it('lists unknown upstreams and sets ok=false', async (t) => {
    const body = await status(t, [{ name: 'r', host: 'a.example', fetch: { upstream: 'zz' } }], ['a']);
    assert.deepEqual(body.unknownUpstreams, [{ recipe: 'r', upstream: 'zz' }]);
    assert.equal(body.ok, false);
  });

  it('has the key even when checkRecipeUpstreams was never called', async (t) => {
    const body = await status(t, [{ name: 'r', host: 'a.example' }], null);
    assert.deepEqual(body.unknownUpstreams, []);
    assert.equal(body.ok, true);
  });
});
