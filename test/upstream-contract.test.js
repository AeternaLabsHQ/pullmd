import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { z } from 'zod';
import {
  UpstreamRequestSchema, UpstreamResponseSchema, UpstreamErrorBodySchema, buildContractJsonSchema,
} from '../lib/upstream-client.js';

const schemaPath = new URL('../website/static/schemas/upstream-http-fetcher.schema.json', import.meta.url);
const fixtures = JSON.parse(fs.readFileSync(new URL('./fixtures/upstream-contract.json', import.meta.url), 'utf8'));

test('committed JSON Schema equals the one built from the zod schemas', () => {
  const committed = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  assert.deepEqual(committed, buildContractJsonSchema(), 'schema file is stale: run `node scripts/gen-upstream-schema.js`');
});

test('exported schema has request, response and error definitions', () => {
  const schema = buildContractJsonSchema();
  assert.deepEqual(Object.keys(schema.$defs).sort(), ['error', 'request', 'response']);
});

for (const [side, zodSchema, def] of [
  ['response', UpstreamResponseSchema, 'response'],
  ['request', UpstreamRequestSchema, 'request'],
]) {
  for (const [bucket, expected] of [['valid', true], ['invalid', false]]) {
    fixtures[side][bucket].forEach((doc, i) => {
      test(`${side} fixture ${bucket} #${i}: zod and exported JSON Schema agree`, () => {
        const file = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
        const viaZod = zodSchema.safeParse(doc).success;
        const viaJson = z.fromJSONSchema(file.$defs[def]).safeParse(doc).success;
        assert.equal(viaZod, expected, 'zod verdict');
        assert.equal(viaJson, expected, 'JSON Schema verdict');
      });
    });
  }
}

test('error body schema accepts error with optional retryable and extra fields', () => {
  assert.equal(UpstreamErrorBodySchema.safeParse({ error: 'boom' }).success, true);
  assert.equal(UpstreamErrorBodySchema.safeParse({ error: 'boom', retryable: true, x: 1 }).success, true);
  assert.equal(UpstreamErrorBodySchema.safeParse({ retryable: true }).success, false);
  assert.equal(UpstreamErrorBodySchema.safeParse({ error: 'boom', retryable: 'yes' }).success, false);
});
