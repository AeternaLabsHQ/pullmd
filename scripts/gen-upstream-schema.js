// Regenerates website/static/schemas/upstream-http-fetcher.schema.json from the
// zod schemas in lib/upstream-client.js. Run after changing the contract.
import fs from 'node:fs';
import { buildContractJsonSchema } from '../lib/upstream-client.js';

const target = new URL('../website/static/schemas/upstream-http-fetcher.schema.json', import.meta.url);
fs.mkdirSync(new URL('./', target), { recursive: true });
fs.writeFileSync(target, JSON.stringify(buildContractJsonSchema(), null, 2) + '\n');
console.log(`wrote ${target.pathname}`);
