import { maskEmailLocalPart } from '@gain-saas/shared';
import { Prisma } from '@prisma/client';
import { isRoleMailbox, type ErasureAddress } from '../followup/mail-erasure.js';
import { WORKSPACE_PURGE_AUDIT_REFERENCES } from '../shared/audit.service.js';

const ERASED = '[ERASED]';
const PAGE_SIZE = 250;
const CONTACT_KEYS = ['contact_id', 'contactId', 'contact_ref', 'contactRef'] as const;
const COMPANY_KEYS = ['canonical_company_id', 'canonicalCompanyId', 'company_id', 'companyId', 'company_ref', 'companyRef'] as const;
const SEQUENCE_ACTION = 'outreach.t1.sequence';
const REFERRAL_ACTION = 'outreach.t1.referral_draft_created';
const T0_TOUCH_ACTION = 'outreach.t0.touch';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const COMMON_CJK = new Set(['客户', '公司', '联系', '回复', '回信', '通知', '目标', '审批', '系统', '删除', '清理', '买家', '跟进', '状态', '原因']);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function uuid(value: unknown): string | undefined {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined;
}

function subjectRefs(data: Record<string, unknown> | undefined, keys: readonly string[]): string[] {
  return keys.flatMap(key => uuid(data?.[key]) ?? []);
}

function auditContactRefs(row: { action: string; target: string | null }, data: Record<string, unknown> | undefined) {
  const refs = subjectRefs(data, CONTACT_KEYS);
  const target = uuid(row.target);
  if (!refs.length && target && (row.action === SEQUENCE_ACTION || typeof data?.contactName === 'string')) refs.push(target);
  if (row.action === REFERRAL_ACTION) refs.push(...subjectRefs(data, ['sourceContactRef', 'newContactRef']));
  return refs;
}

export async function* erasurePages<T extends { id: string }>(load: (after: string | undefined, take: number) => Promise<T[]>) {
  let after: string | undefined;
  for (;;) {
    const rows = await load(after, PAGE_SIZE);
    yield* rows;
    if (rows.length < PAGE_SIZE) return;
    after = rows[rows.length - 1]!.id;
  }
}

export async function historicalAuditSubjects(tx: Prisma.TransactionClient, workspaceId: string) {
  const keys = [...CONTACT_KEYS, ...COMPANY_KEYS, 'contactName', 'companyName'];
  const subjects: { action: string; target: string | null; detail: Prisma.JsonObject }[] = [];
  for await (const row of erasurePages((after, take) => tx.$queryRaw<{
    id: string; action: string; target: string | null; detail: Prisma.JsonObject;
  }[]>(Prisma.sql`
    SELECT id, action, target, detail FROM public.audit_log
    WHERE workspace_id = ${workspaceId}::uuid AND realm IN ('tenant', 'service') AND jsonb_typeof(detail) = 'object'
      AND (action IN (${SEQUENCE_ACTION}, ${REFERRAL_ACTION}) OR detail ?| ${keys}::text[])
      ${after ? Prisma.sql`AND id > ${after}::uuid` : Prisma.empty}
    ORDER BY id LIMIT ${take}
  `))) subjects.push(row);
  return subjects;
}

export function historicalReferrals(rows: Awaited<ReturnType<typeof historicalAuditSubjects>>) {
  return rows.flatMap(({ action, detail }) => {
    if (action !== REFERRAL_ACTION) return [];
    const sourceRef = uuid(detail.sourceContactRef);
    const newRef = uuid(detail.newContactRef);
    const draftId = uuid(detail.draftId);
    const replyId = uuid(detail.replyId);
    return sourceRef && newRef && draftId ? [{ sourceRef, newRef, draftId, replyId }] : [];
  });
}

function* snapshotContacts(snapshot: Prisma.JsonValue) {
  const data = record(snapshot);
  for (const key of ['contact_refs', 'contacts']) {
    const contacts = data?.[key];
    if (!Array.isArray(contacts)) continue;
    for (const value of contacts) {
      const contact = record(value);
      const ref = subjectRefs(contact, CONTACT_KEYS)[0] ?? uuid(contact?.id);
      if (ref && contact) yield { ref, contact };
    }
  }
}

export function historicalContactAddresses(
  snapshots: readonly { snapshot: Prisma.JsonValue }[],
  auditSubjects: Awaited<ReturnType<typeof historicalAuditSubjects>>,
): ErasureAddress[] {
  const addresses: ErasureAddress[] = [];
  const add = (ref: string | undefined, value: unknown) => {
    if (!ref || typeof value !== 'string') return;
    const email = value.trim().toLowerCase();
    if (email.length <= 320 && /^[^*\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
      addresses.push({ ref, email, shared: isRoleMailbox(email) });
    }
  };
  for (const { snapshot } of snapshots) {
    for (const { ref, contact } of snapshotContacts(snapshot)) add(ref, contact.email);
  }
  for (const row of auditSubjects) add(auditContactRefs(row, row.detail)[0], row.detail.contactEmail ?? row.detail.email);
  return addresses;
}

/** Terms in unbound historical text are usable only when every known owner is being erased. */
export function historicalProjectionRedactor(input: {
  companyRef: string | null;
  subjectRefs: ReadonlySet<string>;
  recordRefs: ReadonlySet<string>;
  snapshots: readonly { snapshot: Prisma.JsonValue }[];
  addresses: readonly ErasureAddress[];
  companyNames: readonly { contactRef: string; companyName: string | null }[];
  auditSubjects: Awaited<ReturnType<typeof historicalAuditSubjects>>;
}) {
  const names = new Map<string, boolean>();
  const emails = new Map<string, boolean>();
  const domains = new Map<string, boolean>();
  const contactCompanies = new Map<string, string | null>();
  const setOwner = (terms: Map<string, boolean>, alias: string, owned: boolean) => {
    terms.set(alias, (terms.get(alias) ?? true) && owned);
  };
  const addName = (ref: string | undefined, value: unknown, companyName = false) => {
    if (!ref || typeof value !== 'string') return;
    const alias = value.trim().toLowerCase();
    // Single Latin words collide with ordinary prose and headings. Exact IDs
    // still cover bound records even when the name cannot resolve unbound text.
    const cjk = CJK.test(alias);
    if (alias.length > 320 || (cjk ? [...alias].length < 2 || COMMON_CJK.has(alias)
      : alias.length < 5 || !/\p{L}[\s-]+\p{L}/u.test(alias))) return;
    setOwner(names, alias, companyName ? ref === input.companyRef : input.subjectRefs.has(ref));
  };
  const addEmail = (ref: string | undefined, value: unknown, shared = false) => {
    if (!ref || typeof value !== 'string') return;
    const alias = value.trim().toLowerCase();
    const [local, domain, extra] = alias.split('@');
    if (!local || !domain || extra !== undefined || alias.length > 320 || /\s/u.test(local) || !DOMAIN.test(domain)) return;
    const owned = !shared && !isRoleMailbox(alias) && input.subjectRefs.has(ref);
    setOwner(emails, alias, owned);
    if (!local.includes('*')) setOwner(emails, maskEmailLocalPart(alias), owned);
  };
  const addCompany = (ref: string | undefined, name: unknown, domain: unknown) => {
    if (!ref) return;
    addName(ref, name, true);
    if (typeof domain === 'string' && DOMAIN.test(domain.trim().toLowerCase())) {
      setOwner(domains, domain.trim().toLowerCase(), ref === input.companyRef);
    }
  };
  for (const { snapshot } of input.snapshots) {
    const data = record(snapshot);
    const company = record(data?.company_ref);
    const companyRef = uuid(company?.canonical_company_id);
    addCompany(companyRef, company?.name, company?.domain);
    for (const { ref, contact } of snapshotContacts(snapshot)) {
      if (companyRef) {
        const owner = contactCompanies.get(ref);
        contactCompanies.set(ref, owner === undefined || owner === companyRef ? companyRef : null);
      }
      addName(ref, contact.full_name ?? contact.fullName ?? contact.name);
    }
  }
  for (const { ref, email, shared } of input.addresses) addEmail(ref, email, shared);
  const companyForContact = (ref: string) => {
    const owner = contactCompanies.get(ref);
    if (owner !== undefined) return owner ?? ref;
    return input.subjectRefs.has(ref) ? input.companyRef ?? ref : ref;
  };
  for (const { contactRef, companyName } of input.companyNames) {
    addName(companyForContact(contactRef), companyName, true);
  }
  for (const row of input.auditSubjects) {
    const { detail } = row;
    const ref = auditContactRefs(row, detail)[0];
    addName(ref, detail.full_name ?? detail.fullName ?? detail.contactName);
    addEmail(ref, detail.recipientMasked);
    if (row.action === REFERRAL_ACTION) addEmail(uuid(detail.newContactRef), detail.referredEmailMasked);
    const companyRef = subjectRefs(detail, COMPANY_KEYS)[0] ?? (ref ? companyForContact(ref) : uuid(row.target));
    addCompany(companyRef, detail.company_name ?? detail.companyName, detail.company_domain ?? detail.companyDomain);
  }

  for (const ref of input.recordRefs) names.set(ref, true);
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const word = '[\\p{L}\\p{N}\\p{M}_@+%\\-]';
  const alternatives = [...names.keys()].sort((a, b) => b.length - a.length).map(alias =>
    CJK.test(alias) ? escape(alias) : `(?<!${word})${escape(alias)}(?!${word})`,
  );
  // Capture the entire address or URL before considering names. The most
  // specific known domain wins, and a known foreign address shields its domain.
  const local = "[a-z0-9.!#$%&'*+/=?^_`{|}~\\-]";
  const host = '[a-z0-9-]+(?:\\.[a-z0-9-]+)+';
  const hostEnd = '(?![a-z0-9_-]|\\.[a-z0-9-])';
  const address = `(?<!${local})(?:mailto:)?(?<email>${local}+@(?<emailHost>${host}))${hostEnd}`;
  const website = `(?<![a-z0-9.@_-])(?:https?://)?(?<host>${host})${hostEnd}(?::[0-9]+)?(?:[/?#][^\\s"'<>]*)?`;
  const pattern = new RegExp([address, website, ...alternatives].join('|'), 'giu');
  const domainOwned = (value: string | undefined) => {
    while (value) {
      const owned = domains.get(value);
      if (owned !== undefined) return owned;
      const dot = value.indexOf('.');
      value = dot < 0 ? undefined : value.slice(dot + 1);
    }
    return false;
  };
  const text = (value: string, replacement = ERASED) => value.replace(pattern, (match, email, emailHost, hostname) => {
    const owned = email ? emails.get(email.toLowerCase()) ?? domainOwned(emailHost.toLowerCase())
      : hostname ? domainOwned(hostname.toLowerCase()) : names.get(match.toLowerCase());
    return owned ? replacement : match;
  });

  const foreignSubject = (contacts: string[], companies: string[]) => {
    if (input.companyRef && companies.length > 0) return !companies.includes(input.companyRef);
    return contacts.length > 0 && !contacts.some(ref => input.subjectRefs.has(ref));
  };

  const belongsToOtherSubject = (value: Prisma.JsonValue) => {
    const data = record(value);
    return foreignSubject(subjectRefs(data, CONTACT_KEYS), subjectRefs(data, COMPANY_KEYS));
  };

  function json(value: Prisma.JsonValue): Prisma.JsonValue {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) {
      const next = value.map(json);
      return next.some((item, i) => item !== value[i]) ? next : value;
    }
    if (!record(value) || belongsToOtherSubject(value)) return value;
    const entries = Object.entries(value as Prisma.JsonObject);
    const next = entries.map(([key, item]) => [key, json(item ?? null)] as const);
    return next.some((entry, i) => entry[1] !== entries[i]?.[1]) ? Object.fromEntries(next) : value;
  }

  return { text, json, foreignSubject, belongsToOtherSubject };
}

export async function eraseHistoricalNotificationsAndAudit(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  refs: ReadonlySet<string>,
  contactLeadRefs: ReadonlySet<string> | null,
  redact: ReturnType<typeof historicalProjectionRedactor>,
): Promise<number> {
  let affected = 0;
  const refList = [...refs];
  for (let start = 0; start < refList.length; start += PAGE_SIZE) {
    affected += (await tx.notification.deleteMany({
      where: { workspaceId, refId: { in: refList.slice(start, start + PAGE_SIZE), mode: 'insensitive' } },
    })).count;
  }

  const rows = erasurePages((after, take) => tx.auditLog.findMany({
    where: {
      workspaceId,
      NOT: WORKSPACE_PURGE_AUDIT_REFERENCES,
      ...(after ? { id: { gt: after } } : {}),
    },
    orderBy: { id: 'asc' }, take,
    select: { id: true, action: true, target: true, detail: true },
  }));
  for await (const row of rows) {
    const targetRef = uuid(row.target);
    const targetBound = targetRef !== undefined && refs.has(targetRef);
    const data = record(row.detail);
    const contacts = auditContactRefs(row, data);
    const companies = subjectRefs(data, COMPANY_KEYS);
    const detailBound = [...contacts, ...companies].some(ref => refs.has(ref));
    if (!targetBound && !detailBound && redact.foreignSubject(contacts, companies)) continue;
    if (!targetBound && !detailBound && row.action === T0_TOUCH_ACTION && contactLeadRefs &&
      (!targetRef || !contactLeadRefs.has(targetRef))) continue;
    const target = targetBound || (row.target !== null && redact.text(row.target) !== row.target) ? null : row.target;
    let detail = row.detail;
    if (targetBound || detailBound) {
      detail = { erased: true };
    } else if (row.action === T0_TOUCH_ACTION && contactLeadRefs && data) {
      for (const key of ['targetMasked', 'note']) {
        const value = data[key];
        if (typeof value !== 'string') continue;
        const sanitized = redact.text(value);
        if (sanitized !== value) detail = { ...detail as Prisma.JsonObject, [key]: sanitized };
      }
    } else {
      detail = redact.json(detail);
    }
    if (target === row.target && detail === row.detail) continue;
    affected += (await tx.auditLog.updateMany({
      where: { id: row.id, workspaceId },
      data: { target, detail: detail === null ? Prisma.DbNull : detail as Prisma.InputJsonValue },
    })).count;
  }
  return affected;
}

export async function eraseHistoricalPurgeReasons(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  redact: ReturnType<typeof historicalProjectionRedactor>,
): Promise<number> {
  // The approval table and receipt column arrive together in a later migration.
  const [schema] = await tx.$queryRaw<{ available: boolean }[]>`
    SELECT to_regclass('public.workspace_purge_approval') IS NOT NULL AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute
      WHERE attrelid = 'public.workspace_purge_receipt'::regclass
        AND attname = 'exception_reason' AND NOT attisdropped
    ) AS available
  `;
  if (!schema?.available) return 0;

  let affected = 0;
  const sources = [
    [Prisma.sql`public.workspace_purge_approval`, Prisma.sql`reason`],
    [Prisma.sql`public.workspace_purge_receipt`, Prisma.sql`exception_reason`],
  ] as const;
  for (const [table, column] of sources) {
    for await (const row of erasurePages((after, take) => tx.$queryRaw<{ id: string; reason: string }[]>(Prisma.sql`
      SELECT id, ${column} AS reason FROM ${table}
      WHERE workspace_id = ${workspaceId}::uuid AND ${column} IS NOT NULL
        ${after ? Prisma.sql`AND id > ${after}::uuid` : Prisma.empty}
      ORDER BY id LIMIT ${take}
    `))) {
      const erased = redact.text(row.reason);
      if (erased === row.reason) continue;
      // Both reason columns hold at most 500 characters. Use a shorter
      // replacement when expanding matches would exceed the database limit.
      const reason = [...erased].length <= 500 ? erased : redact.text(row.reason, '…');
      affected += await tx.$executeRaw(Prisma.sql`
        UPDATE ${table} SET ${column} = ${reason}
        WHERE workspace_id = ${workspaceId}::uuid AND id = ${row.id}::uuid AND ${column} = ${row.reason}
      `);
    }
  }
  return affected;
}
