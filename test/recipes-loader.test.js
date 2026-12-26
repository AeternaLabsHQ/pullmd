import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RecipeSchema } from '../lib/recipes.js';
import { loadRecipes } from '../lib/recipes.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
const fix = (rel) => path.join(here, 'fixtures/recipes', rel);
// An explicit path to a missing file switches the user overlay off. Leaving
// userPath out (or null) falls back to PULLMD_SITE_RECIPES or
// ./data/site-recipes.json, which would tie the counts to the checkout.
const NO_USER = fix('does-not-exist.json');

describe('RecipeSchema', () => {
  it('accepts a minimal recipe with name + host', () => {
    const result = RecipeSchema.safeParse({ name: 'r1', host: 'example.com' });
    assert.equal(result.success, true);
  });

  it('accepts host as string array', () => {
    const result = RecipeSchema.safeParse({ name: 'r1', host: ['a.com', 'b.com'] });
    assert.equal(result.success, true);
  });

  it('rejects when name is missing', () => {
    const result = RecipeSchema.safeParse({ host: 'example.com' });
    assert.equal(result.success, false);
  });

  it('rejects when host is missing', () => {
    const result = RecipeSchema.safeParse({ name: 'r1' });
    assert.equal(result.success, false);
  });

  it('accepts each of the seven preprocess actions', () => {
    const actions = [
      { action: 'remove-attr', selector: 'p', attr: 'aria-hidden' },
      { action: 'remove-class', selector: 'p', class: 'paywall' },
      { action: 'remove-element', selector: 'aside.ads' },
      { action: 'unwrap', selector: 'span.wrapper' },
      { action: 'replace-with-text', selector: '.yes', text: 'ja' },
      { action: 'prepend-text', selector: 'td.pro', text: '+ ' },
      { action: 'grid-to-table', selector: '#cmp' },
    ];
    for (const a of actions) {
      const result = RecipeSchema.safeParse({ name: 'r1', host: 'a.com', preprocess: [a] });
      assert.equal(result.success, true, `${a.action} should be accepted`);
    }
    const all = RecipeSchema.safeParse({ name: 'r1', host: 'a.com', preprocess: actions });
    assert.equal(all.success, true);
  });

  it('accepts the attr form of replace-with-text and grid-to-table with columns', () => {
    const recipe = {
      name: 'r1', host: 'a.com',
      preprocess: [
        { action: 'replace-with-text', selector: '.yes', text: 'ja' },
        { action: 'replace-with-text', selector: '[role=img]', attr: 'aria-label' },
        { action: 'grid-to-table', selector: '#cmp' },
        { action: 'grid-to-table', selector: '#cmp .g', columns: 4 },
      ],
    };
    assert.equal(RecipeSchema.safeParse(recipe).success, true);
  });

  it('rejects replace-with-text without exactly one of text/attr', () => {
    for (const bad of [
      { action: 'replace-with-text', selector: '.x' },
      { action: 'replace-with-text', selector: '.x', text: 'a', attr: 'b' },
    ]) {
      assert.equal(RecipeSchema.safeParse({ name: 'r1', host: 'a.com', preprocess: [bad] }).success, false);
    }
  });

  it('rejects grid-to-table with a bad columns value', () => {
    for (const columns of [0, 2.5, 101]) {
      const recipe = { name: 'r1', host: 'a.com', preprocess: [{ action: 'grid-to-table', selector: '#c', columns }] };
      assert.equal(RecipeSchema.safeParse(recipe).success, false);
    }
  });

  it('rejects unknown preprocess action', () => {
    const recipe = {
      name: 'r1', host: 'a.com',
      preprocess: [{ action: 'acton', selector: 'p', attr: 'x' }],
    };
    assert.equal(RecipeSchema.safeParse(recipe).success, false);
  });

  it('accepts fetch options', () => {
    const recipe = {
      name: 'r1', host: 'a.com',
      fetch: { render: 'force', wait_for: '.x', wait_timeout_ms: 5000, mobile_ua: true },
    };
    assert.equal(RecipeSchema.safeParse(recipe).success, true);
  });

  it('accepts fetch.user_agent "pullmd" and no free string', () => {
    const recipe = (user_agent) => ({ name: 'r1', host: 'a.com', fetch: { user_agent } });
    assert.equal(RecipeSchema.safeParse(recipe('pullmd')).success, true);
    assert.equal(RecipeSchema.safeParse(recipe('Mozilla/5.0')).success, false);
  });

  it('rejects fetch.render outside the enum', () => {
    const recipe = { name: 'r1', host: 'a.com', fetch: { render: 'auto' } };
    assert.equal(RecipeSchema.safeParse(recipe).success, false);
  });

  it('caps fetch.wait_timeout_ms at 15000', () => {
    const recipe = { name: 'r1', host: 'a.com', fetch: { wait_timeout_ms: 99999 } };
    assert.equal(RecipeSchema.safeParse(recipe).success, false);
  });

  it('accepts select.remove as string array', () => {
    const recipe = { name: 'r1', host: 'a.com', select: { remove: ['aside', '.ads'] } };
    assert.equal(RecipeSchema.safeParse(recipe).success, true);
  });

  it('accepts extractor enum', () => {
    for (const x of ['readability', 'trafilatura', 'playwright']) {
      assert.equal(RecipeSchema.safeParse({ name: 'r1', host: 'a.com', extractor: x }).success, true);
    }
  });

  it('rejects unknown extractor', () => {
    assert.equal(
      RecipeSchema.safeParse({ name: 'r1', host: 'a.com', extractor: 'magic' }).success,
      false,
    );
  });
});

describe('loadRecipes - default file only', () => {
  it('loads recipes from the default file', () => {
    const { recipes, status } = loadRecipes({ defaultPath: fix('default.json'), userPath: NO_USER });
    assert.equal(recipes.length, 2);
    assert.equal(recipes[0].name, 'fixture-paywall');
    assert.equal(status.loaded, 2);
    assert.equal(status.rejected, 0);
    assert.equal(status.sources.length, 1);
    assert.equal(status.sources[0].loaded, 2);
  });

  it('returns empty + warning when default file is absent', () => {
    const { recipes, status } = loadRecipes({ defaultPath: NO_USER, userPath: NO_USER });
    assert.equal(recipes.length, 0);
    assert.equal(status.loaded, 0);
    assert.equal(status.sources.length, 0);
  });
});

describe('loadRecipes - user file not provided', () => {
  // Runs in an empty temp cwd with the env override cleared, so the result
  // does not depend on what the checkout holds.
  function inTempCwd(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pullmd-recipes-'));
    const cwd = process.cwd();
    const savedEnv = process.env.PULLMD_SITE_RECIPES;
    delete process.env.PULLMD_SITE_RECIPES;
    process.chdir(dir);
    try {
      return fn(dir);
    } finally {
      process.chdir(cwd);
      if (savedEnv !== undefined) process.env.PULLMD_SITE_RECIPES = savedEnv;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('loads only the default file when no overlay exists', () => {
    inTempCwd(() => {
      const { status } = loadRecipes({ defaultPath: fix('default.json') });
      assert.equal(status.sources.length, 1);
      assert.equal(status.loaded, 2);
    });
  });

  it('picks up ./data/site-recipes.json from the working directory', () => {
    inTempCwd((dir) => {
      fs.mkdirSync(path.join(dir, 'data'));
      fs.copyFileSync(fix('user.json'), path.join(dir, 'data', 'site-recipes.json'));
      const { status } = loadRecipes({ defaultPath: fix('default.json') });
      assert.equal(status.sources.length, 2);
      assert.equal(status.loaded, 4);
    });
  });

  it('prefers PULLMD_SITE_RECIPES over the working directory', () => {
    inTempCwd((dir) => {
      fs.mkdirSync(path.join(dir, 'data'));
      fs.copyFileSync(fix('user.json'), path.join(dir, 'data', 'site-recipes.json'));
      process.env.PULLMD_SITE_RECIPES = fix('invalid.json');
      try {
        const { status } = loadRecipes({ defaultPath: fix('default.json') });
        assert.equal(status.sources[1].path, fix('invalid.json'));
        assert.equal(status.rejected, 1);
      } finally {
        delete process.env.PULLMD_SITE_RECIPES;
      }
    });
  });
});

describe('loadRecipes - user overlay', () => {
  it('loads default + user, concatenates in order', () => {
    const { recipes } = loadRecipes({
      defaultPath: fix('default.json'),
      userPath: fix('user.json'),
    });
    assert.equal(recipes.length, 4);
    assert.equal(recipes[0].name, 'fixture-paywall');
    assert.equal(recipes[1].name, 'fixture-extractor');
    assert.equal(recipes[2].name, 'fixture-extractor');  // user override (same name)
    assert.equal(recipes[3].name, 'fixture-user-only');
  });

  it('reports per-source counts in status', () => {
    const { status } = loadRecipes({
      defaultPath: fix('default.json'),
      userPath: fix('user.json'),
    });
    assert.equal(status.sources.length, 2);
    assert.equal(status.sources[0].loaded, 2);
    assert.equal(status.sources[1].loaded, 2);
    assert.equal(status.rejected, 0);
  });

  it('skips user file silently when absent', () => {
    const { status } = loadRecipes({
      defaultPath: fix('default.json'),
      userPath: fix('does-not-exist.json'),
    });
    assert.equal(status.sources.length, 1);
  });

  it('rejects malformed recipe per-recipe, loads the rest', () => {
    const { recipes, status } = loadRecipes({
      defaultPath: fix('default.json'),
      userPath: fix('invalid.json'),
    });
    assert.equal(recipes.length, 3);  // 2 default + 1 valid from invalid.json
    assert.equal(status.rejected, 1);
    assert.equal(status.sources[1].rejected, 1);
  });
});

describe('shipped site-recipes.default.json', () => {
  const shippedPath = path.resolve(here, '..', 'site-recipes.default.json');

  it('loads with zero rejections (every entry passes RecipeSchema)', () => {
    const { recipes, status } = loadRecipes({ defaultPath: shippedPath, userPath: NO_USER });
    assert.equal(status.rejected, 0, 'a shipped recipe failed schema validation');
    assert.ok(recipes.length >= 1);
  });

  it('includes the sciencedaily lead-image recipe', () => {
    const { recipes } = loadRecipes({ defaultPath: shippedPath, userPath: NO_USER });
    const sd = recipes.find((r) => r.name === 'sciencedaily-lead-image');
    assert.ok(sd, 'sciencedaily-lead-image recipe is present');
    assert.deepEqual(sd.preprocess, [{ action: 'unwrap', selector: '#text' }]);
  });
});
