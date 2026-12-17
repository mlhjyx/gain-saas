// Separate test-host snapshot. The normal generation command and runtime pin are not modified.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'isolated');
const sha = text => createHash('sha256').update(text).digest('hex').match(/.{8}/g).join('-');
const file = join(root, 'communication.json');
const types = join(root, 'communication.d.ts');
const pin = join(root, 'communication.lock.json');
const barrel = join(root, 'index.d.ts');
const publicTypes = 'export type { operations } from "./communication";\n';
const route = '/api/v1/communication/ai/tasks';
const source = process.argv[2];
const generate = process.argv[1] === fileURLToPath(import.meta.url) && source !== undefined;

function inspect(doc) {
  const operation = doc.paths?.[route]?.post;
  if (Object.keys(doc.paths ?? {}).length !== 1 || Object.keys(doc.paths?.[route] ?? {}).join(',') !== 'post' ||
      operation?.operationId !== 'isolatedCommunicationTask' ||
      operation['x-required-scopes']?.join(',') !== 'communication:infer' ||
      !operation.security?.some(s => Array.isArray(s.bearer)) || !operation.responses?.['202']) {
    throw new Error('Unexpected isolated communication contract');
  }
  // No references are needed in this self-contained, generated snapshot.
  JSON.stringify(doc, (k, v) => {
    if (k === '$ref' || k === 'externalDocs' || k === 'servers' && v?.length) {
      throw new Error('External dependencies are not allowed in the isolated schema');
    }
    return v;
  });
}

function regenerate(schema) {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve('openapi-typescript/package.json');
  const tool = join(dirname(manifest), JSON.parse(readFileSync(manifest, 'utf8')).bin['openapi-typescript']);
  const dir = mkdtempSync(join(tmpdir(), 'communication-types-'));
  try {
    const input = join(dir, 'communication.json');
    const output = join(dir, 'communication.d.ts');
    writeFileSync(input, schema);
    execFileSync(process.execPath, [tool, input, '-o', output], { stdio: 'pipe' });
    return readFileSync(output, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const spec = JSON.parse(readFileSync(generate ? source : file, 'utf8'));
inspect(spec);
if (Object.hasOwn(JSON.parse(readFileSync(join(root, '..', 'src', 'openapi.json'), 'utf8')).paths, route)) {
  throw new Error('Isolated route cannot be registered in the ordinary client');
}
const snapshot = JSON.stringify(spec, null, 2) + '\n';
const generated = regenerate(snapshot);
const lock = JSON.stringify({ schemaVersion: 'isolated-communication/v1', specDigest: sha(snapshot), typesDigest: sha(generated), entryDigest: sha(publicTypes) }, null, 2) + '\n';
if (generate) {
  mkdirSync(root, { recursive: true });
  writeFileSync(file, snapshot);
  writeFileSync(types, generated);
  writeFileSync(barrel, publicTypes);
  writeFileSync(pin, lock);
} else if (readFileSync(file, 'utf8') !== snapshot || readFileSync(types, 'utf8') !== generated ||
           readFileSync(barrel, 'utf8') !== publicTypes || readFileSync(pin, 'utf8') !== lock) {
  throw new Error('Isolated communication schema, types or pin have drifted');
}
console.log('Isolated communication pin and regenerated types OK');
