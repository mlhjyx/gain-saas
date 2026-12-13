import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

interface Snapshot {
  directory: string;
  source: string;
  attribution: string;
  snapshot: string;
  scope: string;
  checked: number;
  correct: number;
  indexSha256: string;
  sha256: string;
}

interface Index {
  scheme: string;
  db: DatabaseSync;
  entry: Snapshot;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const fold = (value: string) => value.normalize('NFC').toLowerCase().replace(/ß/g, 'ss').trim().replace(/\s+/gu, ' ');
const maxItems = 5;

// Operator-pinned immutable snapshots. Hash them once outside the request path.
export async function loadRegistry(path: string, digest: string): Promise<Index[]> {
  const bytes = await readFile(path);
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('CATALOG_DIGEST');
  const catalog: Record<string, Snapshot> = JSON.parse(bytes.toString('utf8'));
  const indexes: Index[] = [];
  try {
    for (const [scheme, entry] of Object.entries(catalog)) {
      if (!['gb_crn','ie_cro','ch_uid','nl_kvk','lei'].includes(scheme) ||
          entry.scope !== 'identity_reference' || entry.checked !== 200 ||
          !Number.isInteger(entry.correct) || entry.correct < 190 || entry.correct > 200 ||
          !entry.attribution.trim() || new URL(entry.source).protocol !== 'https:' ||
          !/^\d{4}-\d{2}-\d{2}$/.test(entry.snapshot) || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
        throw new Error('CATALOG_ENTRY');
      }
      const file = join(entry.directory, 'companies.sqlite');
      const hash = createHash('sha256');
      for await (const buf of createReadStream(file)) hash.update(buf);
      if (hash.digest('hex') !== entry.indexSha256) throw new Error('INDEX_DIGEST');
      const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
      indexes.push({ db, scheme, entry });
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;');
      if (db.prepare("SELECT v FROM metadata WHERE k='input_sha256'").get()?.v !== entry.sha256) {
        throw new Error('INDEX_INPUT');
      }
    }
    return indexes;
  } catch (error) {
    for (const { db } of indexes) db.close();
    throw error;
  }
}

let current: Index[] | null = null;
const { REGISTRY_CATALOG, REGISTRY_CATALOG_SHA256 } = process.env;
if (REGISTRY_CATALOG && REGISTRY_CATALOG_SHA256) {
  void loadRegistry(REGISTRY_CATALOG, REGISTRY_CATALOG_SHA256).then(indexes => {
    current = indexes;
    console.info('registry_reference.ready', indexes.length);
  }).catch(() => console.warn('registry_reference.unavailable'));
}

// Only the authorised package supplies lookup keys. No cross-workspace cache or writes.
export function attachRegistry(body: unknown, leadId: string, indexes = current): unknown {
  if (!indexes || !record(body) || !record(body.data)) return body;
  const pkg = body.data;
  if (pkg.lead_id !== leadId || !record(pkg.company) || !pkg.company.canonical_company_id ||
      !record(pkg.sanctions) || !['clear','cleared_false_positive','not_screened'].includes(String(pkg.sanctions.status))) return body;
  const { country, name } = pkg.company;
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country) || typeof name !== 'string' || !name.trim()) return body;
  const identifiers = record(pkg.identifiers) ? pkg.identifiers : {};
  const lei = typeof identifiers.lei === 'string' ? identifiers.lei.trim().toUpperCase() : '';
  const items = [];
  let conflict = false;
  try {
    for (const { db, entry, scheme } of indexes) {
      const known = scheme === 'lei' && /^[A-Z0-9]{20}$/.test(lei);
      const cols = 'SELECT reg_number, legal_name, city, name_key FROM company WHERE scheme=? AND country=? AND ';
      const exact = known ? db.prepare(cols + 'reg_number=?').get(scheme, country, lei) : undefined;
      const rows = exact ? [exact] : db.prepare(cols + 'name_key=? ORDER BY reg_number LIMIT ?')
        .all(scheme, country, fold(name), maxItems + 1);
      for (const row of rows) {
        if (known && (!exact || row.name_key !== fold(name))) conflict = true;
        items.push({ scheme, number: row.reg_number, name: row.legal_name, city: row.city,
          source: entry.source, snapshot: entry.snapshot, attribution: entry.attribution,
          byNumber: !!exact });
      }
    }
  } catch {
    return body;
  }
  if (!items.length) return body;
  items.sort((a,b) => Number(b.byNumber) - Number(a.byNumber));
  const status = conflict ? 'conflict' : items.length > 1 ? 'ambiguous'
    : items[0].byNumber ? 'identifier_match' : 'name_candidate';
  return { ...body, data: { ...pkg, registryReference: {
    status, items: items.slice(0, maxItems), truncated: items.length > maxItems,
  } } };
}
