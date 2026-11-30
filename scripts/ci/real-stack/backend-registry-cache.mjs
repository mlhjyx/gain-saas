// pnpm 9 deploy re-resolves injected workspace links even after a frozen
// install. Supply only the lock's versions and hashes to its offline resolver.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const registry = 'https://registry.npmjs.org';
const [, , lockPath, cachePath] = process.argv;
const lock = await readFile(lockPath, 'utf8');
const packageSection = lock.split('\npackages:\n')[1]?.split('\nsnapshots:\n')[0];
if (!packageSection) throw Error('missing pnpm v9 lock packages');

const packages = new Map();
let name;
let version;
for (const line of packageSection.split('\n')) {
  if (/^  \S/.test(line)) {
    const key = /^  '?((?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+)@(\d+\.\d+\.\d+(?:[+-][0-9A-Za-z.+-]+)?)'?:$/u.exec(line);
    if (!key || version) throw Error('unsupported pinned registry package key');
    [, name, version] = key;
    continue;
  }
  if (!line.startsWith('    resolution:')) continue;
  const integrity = /^    resolution: \{integrity: (sha(?:1|256|384|512)-[\w+/=]+)\}$/u.exec(line)?.[1];
  if (!name || !version || !integrity) throw Error('unsupported pinned registry package resolution');
  const entries = packages.get(name) ?? new Map();
  if (entries.has(version)) throw Error('duplicate pinned registry package');
  entries.set(version, integrity);
  packages.set(name, entries);
  version = undefined;
}
if (version || !packages.size) throw Error('incomplete registry package list');

async function fetchVersion(name, version, integrity) {
  const path = `/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  for (let retry = 0; retry < 3; retry++) {
    let response;
    try {
      response = await fetch(registry + path, { redirect: 'error', signal: AbortSignal.timeout(8000) });
    } catch {
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel();
      continue;
    }
    if (!response.ok) throw Error(`LOCKED_METADATA_UNAVAILABLE ${name}@${version}`);
    const entry = await response.json();
    if (entry.name !== name || entry.version !== version ||
        entry.dist?.integrity !== integrity || new URL(entry.dist.tarball).origin !== registry) {
      throw Error(`LOCKED_METADATA_MISMATCH ${name}@${version}`);
    }
    return entry;
  }
  throw Error(`LOCKED_METADATA_REQUEST_FAILED ${name}@${version}`);
}

const pending = [...packages];
await Promise.all(Array.from({ length: 24 }, async () => {
  let pkg;
  while ((pkg = pending.pop())) {
    const [name, locked] = pkg;
    const versions = {};
    for (const [version, integrity] of locked) versions[version] = await fetchVersion(name, version, integrity);
    const latest = [...locked.keys()].at(-1);
    const path = join(cachePath, 'pnpm', 'metadata-v1.3', 'registry.npmjs.org', name + '.json');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ name, versions, 'dist-tags': { latest } }), { flag: 'wx' });
  }
}));
console.log(`Prepared pinned resolver metadata for ${packages.size} lock entries`);
