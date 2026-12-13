import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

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
  byId: StatementSync;
  byName: StatementSync;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const fold = (value: string) => value.normalize('NFC').toLowerCase().replace(/ß/g, 'ss').trim().replace(/\s+/gu, ' ');
const maxItems = 5;

// Operator-pinned immutable snapshots. Hash them once outside the request path.
export async function loadRegistry(path: string, digest: string): Promise<Index[]> {
  const bytes = await readFile(path);
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('CATALOG_DIGEST');
  const catalog: Record<string, Snapshot> = JSON.parse(bytes.toString('utf8'));
  if (!Object.keys(catalog).length) throw new Error('EMPTY_CATALOG');
  const indexes: Index[] = [];
  try {
    for (const [scheme, entry] of Object.entries(catalog)) {
      const url = new URL(entry.source);
      if (!isAbsolute(entry.directory) || url.username || url.password || !['gb_crn','ie_cro','ch_uid','nl_kvk','lei'].includes(scheme) ||
          entry.scope !== 'identity_reference' || entry.checked !== 200 ||
          !Number.isInteger(entry.correct) || entry.correct < 190 || entry.correct > 200 ||
          !entry.attribution.trim() || url.protocol !== 'https:' ||
          !/^\d{4}-\d{2}-\d{2}$/.test(entry.snapshot) || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
        throw new Error('CATALOG_ENTRY');
      }
      const file = await realpath(join(entry.directory, 'companies.sqlite'));
      const hash = createHash('sha256');
      for await (const buf of createReadStream(file)) hash.update(buf);
      if (hash.digest('hex') !== entry.indexSha256) throw new Error('INDEX_DIGEST');
      const db = new DatabaseSync(pathToFileURL(file).href + '?immutable=1&mode=ro', { readOnly: true, allowExtension: false });
      try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;');
        if (db.prepare("SELECT v FROM metadata WHERE k='input_sha256'").get()?.v !== entry.sha256) {
          throw new Error('INDEX_INPUT');
        }
        const cols = 'SELECT country, reg_number, legal_name, city, name_key FROM company WHERE scheme=? AND ';
        const byId = db.prepare(cols + 'reg_number=?');
        const byName = db.prepare(cols + 'country=? AND name_key=? ORDER BY reg_number LIMIT ?');
        indexes.push({ db, scheme, entry, byId, byName });
      } catch (error) {
        db.close();
        throw error;
      }
    }
    return indexes;
  } catch (error) {
    for (const { db } of indexes) db.close();
    throw error;
  }
}

let current: Index[] | null = null;
export function startWebRegistry(server: import('node:http').Server) {
  const { REGISTRY_CATALOG, REGISTRY_CATALOG_SHA256 } = process.env;
  if (!REGISTRY_CATALOG && !REGISTRY_CATALOG_SHA256) return;
  if (!REGISTRY_CATALOG || !REGISTRY_CATALOG_SHA256) {
    console.warn('registry_reference.incomplete_config');
    return;
  }
  let closed = false;
  server.once('close', () => {
    closed = true;
    for (const { db } of current ?? []) db.close();
    current = null;
  });
  void loadRegistry(REGISTRY_CATALOG, REGISTRY_CATALOG_SHA256).then(indexes => {
    if (closed) {
      for (const { db } of indexes) db.close();
      return;
    }
    current = indexes;
    console.info('registry_reference.ready', indexes.length);
  }).catch((error: unknown) => {
    const reason = error instanceof Error && /^(INDEX|CATALOG|EMPTY)_[A-Z_]+$/.test(error.message)
      ? error.message : 'LOAD_FAILED';
    console.warn('registry_reference.unavailable', reason);
  });
}

// Only the authorised package supplies lookup keys. No cross-workspace cache or writes.
export function attachRegistry(body: unknown, leadId: string, indexes = current): unknown {
  if (!indexes || !record(body) || !record(body.data)) return body;
  const pkg = body.data;
  if (pkg.status === 'SUPPRESSED' || pkg.lead_id !== leadId || !record(pkg.company) || !pkg.company.canonical_company_id ||
      !record(pkg.sanctions) || !['clear','cleared_false_positive','not_screened'].includes(String(pkg.sanctions.status))) return body;
  const { country, name } = pkg.company;
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country) || typeof name !== 'string' || !name.trim()) return body;
  const identifiers = record(pkg.identifiers) ? pkg.identifiers : {};
  const lei = typeof identifiers.lei === 'string' ? identifiers.lei.trim().toUpperCase() : '';
  const items = [];
  let conflict = false;
  try {
    for (const { byName, byId, entry, scheme } of indexes) {
      const known = scheme === 'lei' && /^[A-Z0-9]{20}$/.test(lei);
      const exact = known ? byId.get(scheme, lei) : undefined;
      const rows: Record<string, unknown>[] = exact ? [exact] : byName.all(scheme, country, fold(name), maxItems + 1);
      for (const row of rows) {
        if (known && (!exact || row.country !== country || row.name_key !== fold(name))) conflict = true;
        items.push({ scheme, number: row.reg_number, country: row.country, name: row.legal_name, city: row.city,
          source: entry.source, snapshot: entry.snapshot, attribution: entry.attribution,
          byNumber: !!exact });
      }
    }
  } catch {
    return body;
  }
  if (!items.length) return body;
  items.sort((a, b) => Number(b.byNumber) - Number(a.byNumber) ||
    (conflict ? Number(b.scheme === 'lei') - Number(a.scheme === 'lei') : 0));
  const status = conflict ? 'conflict' : items.length > 1 ? 'ambiguous'
    : items[0].byNumber ? 'identifier_match' : 'name_candidate';
  return { ...body, data: { ...pkg, registryReference: {
    status, items: items.slice(0, maxItems), truncated: items.length > maxItems,
  } } };
}
