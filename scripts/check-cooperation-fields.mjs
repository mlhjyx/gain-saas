import { readFileSync } from 'node:fs';
import { cooperationFields, COOPERATION_BODY_BYTES } from '../apps/server/dist/cooperation/cooperation-payload.js';

// Compare only the consumer-facing contract, independent of example values and prose.
const doc = readFileSync(new URL('../docs/api/cooperation-intents.md', import.meta.url), 'utf8');
const fields = [...doc.matchAll(/^\| `(\w+)` \| string \| (是|否) \| (\d+) \|/gm)];
if (fields.length !== Object.keys(cooperationFields).length ||
    fields.length !== new Set(fields.map(m => m[1])).size) throw new Error('Cooperation field list drift');
for (const [, name, required, limit] of fields) {
  const policy = cooperationFields[name];
  if (!policy || Boolean(policy.required) !== (required === '是') || policy.max !== Number(limit)) {
    throw new Error('Cooperation input contract differs: ' + name);
  }
}
const bytes = Number(doc.match(/^\| body 上限 \| (\d+) KiB/m)?.[1]) * 1024;
if (bytes !== COOPERATION_BODY_BYTES) throw new Error('Cooperation request size drift');
console.log('Verified %d fields and body size', fields.length);
