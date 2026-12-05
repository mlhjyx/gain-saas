import { Prisma, type AuditLog } from '@prisma/client';

const ERASED = '[ERASED]';
const PAGE_SIZE = 250;
const CONTACT_KEYS = ['contact_id', 'contactId', 'contact_ref', 'contactRef'] as const;
const COMPANY_KEYS = ['canonical_company_id', 'canonicalCompanyId', 'company_id', 'companyId'] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function subjectRef(data: Record<string, unknown> | undefined, keys: readonly string[]): unknown {
  return keys.map(key => data?.[key]).find(value => typeof value === 'string');
}

export async function historicalAuditSubjects(tx: Prisma.TransactionClient, workspaceId: string) {
  const keys = [...CONTACT_KEYS, ...COMPANY_KEYS];
  return tx.$queryRaw<Array<{ detail: Prisma.JsonObject }>>`
    SELECT detail FROM public.audit_log
    WHERE workspace_id = ${workspaceId}::uuid AND jsonb_typeof(detail) = 'object'
      AND detail ?| ${keys}::text[]
  `;
}

/**
 * Use aliases only from fields already bound to a subject. Track other
 * owners in the same workspace so a known shared name/address cannot turn
 * an unlinked historical row into another subject's record.
 */
export function historicalProjectionRedactor(input: {
  subjectRefs: ReadonlySet<string>;
  recordRefs: ReadonlySet<string>;
  snapshots: readonly { snapshot: Prisma.JsonValue }[];
  addresses: readonly { ref: string; email: string }[];
  auditSubjects: readonly { detail: Prisma.JsonObject }[];
}) {
  const aliases = new Map<string, Set<string>>();
  const add = (ref: unknown, ...values: unknown[]) => {
    if (typeof ref !== 'string' || !ref) return;
    for (const value of values) {
      if (typeof value !== 'string') continue;
      const alias = value.trim().toLowerCase();
      if (alias.length < 2 || alias.length > 320 || alias === ERASED.toLowerCase()) continue;
      const owners = aliases.get(alias) ?? new Set<string>();
      owners.add(ref.toLowerCase());
      aliases.set(alias, owners);
    }
  };
  for (const { snapshot } of input.snapshots) {
    const data = record(snapshot);
    const company = record(data?.company_ref);
    add(company?.canonical_company_id, company?.name, company?.domain);
    for (const key of ['contact_refs', 'contacts']) {
      const contacts = data?.[key];
      if (!Array.isArray(contacts)) continue;
      for (const value of contacts) {
        const contact = record(value);
        add(subjectRef(contact, CONTACT_KEYS) ?? contact?.id,
          contact?.full_name ?? contact?.fullName ?? contact?.name, contact?.email);
      }
    }
  }
  for (const { ref, email } of input.addresses) add(ref, email);
  for (const { detail } of input.auditSubjects) {
    add(subjectRef(detail, CONTACT_KEYS), detail.full_name ?? detail.fullName ?? detail.contactName,
      detail.contactEmail ?? detail.email);
    add(subjectRef(detail, COMPANY_KEYS), detail.company_name ?? detail.companyName,
      detail.company_domain ?? detail.companyDomain);
  }

  // Match complete tokens and prefer longer aliases. A longer alias owned
  // by another record shields its text from a shorter matching name.
  const terms = new Map([...aliases].map(([alias, owners]) => [
    alias, [...owners].every(owner => input.subjectRefs.has(owner)),
  ]));
  if (![...terms.values()].some(Boolean)) terms.clear();
  for (const ref of input.recordRefs) terms.set(ref.toLowerCase(), true);

  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const alternatives = [...terms.keys()].sort((a, b) => b.length - a.length).map(escape);
  const token = '[\\p{L}\\p{N}\\p{M}_@+%\\-]';
  const pattern = alternatives.length > 0
    ? new RegExp(`(?<!${token})(?<![\\p{L}\\p{N}]\\.)(?:${alternatives.join('|')})(?!${token}|\\.[\\p{L}\\p{N}])`, 'giu')
    : null;
  const text = (value: string) => pattern
    ? value.replace(pattern, match => terms.get(match.toLowerCase()) ? ERASED : match)
    : value;

  function json(value: Prisma.JsonValue): Prisma.JsonValue {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) {
      const next = value.map(json);
      return next.some((item, i) => item !== value[i]) ? next : value;
    }
    if (value && typeof value === 'object') {
      const entries = Object.entries(value);
      // Drop matching keys so redacting two different keys cannot overwrite
      // an unrelated value under a shared placeholder.
      const next = entries.flatMap(([key, item]) =>
        text(key) === key ? [[key, json(item ?? null)] as const] : [],
      );
      return next.length !== entries.length || next.some((entry, i) => entry[1] !== entries[i]?.[1])
        ? Object.fromEntries(next)
        : value;
    }
    return value;
  }

  return { text, json };
}

export async function eraseHistoricalNotificationsAndAudit(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  refs: ReadonlySet<string>,
  redact: ReturnType<typeof historicalProjectionRedactor>,
): Promise<number> {
  let affected = 0;
  let after: string | undefined;
  for (;;) {
    const page = await tx.notification.findMany({
      where: { workspaceId, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: 'asc' }, take: PAGE_SIZE,
      select: { id: true, refId: true, title: true, titleEn: true },
    });
    if (!page.length) break;
    const ids = page.filter(row => [row.refId, row.title, row.titleEn].some(value =>
      value !== null && redact.text(value) !== value,
    )).map(row => row.id);
    if (ids.length) affected += (await tx.notification.deleteMany({ where: { workspaceId, id: { in: ids } } })).count;
    after = page[page.length - 1]!.id;
  }

  after = undefined;
  for (;;) {
    const page: Pick<AuditLog, 'id' | 'target' | 'detail'>[] = await tx.auditLog.findMany({
      where: { workspaceId, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: 'asc' }, take: PAGE_SIZE,
      select: { id: true, target: true, detail: true },
    });
    if (!page.length) break;
    for (const row of page) {
      const bound = row.target !== null && refs.has(row.target.toLowerCase());
      const target = bound || (row.target !== null && redact.text(row.target) !== row.target) ? null : row.target;
      const data = record(row.detail);
      const detailBound = [subjectRef(data, CONTACT_KEYS), subjectRef(data, COMPANY_KEYS)].some(
        ref => typeof ref === 'string' && refs.has(ref.toLowerCase()),
      );
      const detail = bound || detailBound ? { erased: true } : redact.json(row.detail);
      if (target === row.target && detail === row.detail) continue;
      affected += (await tx.auditLog.updateMany({
        where: { id: row.id, workspaceId },
        data: { target, detail: detail === null ? Prisma.DbNull : detail as Prisma.InputJsonValue },
      })).count;
    }
    after = page[page.length - 1]!.id;
  }
  return affected;
}
