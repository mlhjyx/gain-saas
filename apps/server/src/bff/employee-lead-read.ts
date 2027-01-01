import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BadGatewayException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { operations } from '@gain-saas/engine-client';
import { z } from 'zod';
import { isSupplierPortalUrl } from '@gain-saas/shared';
import type { AppConfig } from '../config/configuration.js';
import {
  decodeEmployeeAvatarWebp,
  filterUnambiguousAvatarContacts,
  normalizeAvatarPersonalEmail,
  type RawEmployeeAvatarContact,
} from '../tenant/employee-contact-avatars.js';
import { employeeSharingEnabled } from '../tenant/employee-sharing-access.js';
import { heldReviewDrafts } from '../outreach/outreach-recipient-review.store.js';
import { checkLocalSuppression } from '../outreach/local-suppression-protection.js';
import type { EngineTokenSigner } from '../service/engine-token.signer.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import {
  customerId,
  customerHex,
  customerRequestExpiry,
  digestCustomer,
  CustomerReadError,
  checkEmployeeAvatarDeliveriesTx,
  isAvatarAction,
  rejectCustomer,
  issueCustomerAccess,
  recheckCustomer,
  freshCustomerRead,
  type AvatarPurpose,
  type CustomerActor,
  type CustomerCheck,
  type CustomerDecision,
  type CustomerIntent,
  type ReadAction,
} from '../tenant/employee-customer-access.js';

type ListRead = operations['EmployeeLeadController_list_v1'];
type DeliveryRead = operations['EmployeeLeadController_delivery_v1'];
type ContactRead = operations['EmployeeLeadController_contacts_v1'];
type AvatarRead = operations['EmployeeLeadController_avatars_v1'];
const deliveryMediaType = 'application/vnd.gainos.employee-delivery.v2+json';
type Payload =
  | (ListRead | ContactRead | AvatarRead)['responses'][200]['content']['application/json']
  | DeliveryRead['responses'][200]['content'][typeof deliveryMediaType];
export type EmployeeLeadPage = NonNullable<ListRead['parameters']['query']> & {
  limit: number;
  expectedScope?: string;
  expectedAuthority?: string;
  expectedSession?: string;
};
type Tx = Prisma.TransactionClient;
const count = z.int().nonnegative();
const nullableText = z.string().nullable();
const instant = z.iso.datetime({ precision: 3 });
const company = { companyName: z.string(), domain: nullableText, country: nullableText };
const summary = z.strictObject({
  leadId: customerId,
  buyerCompanyId: customerId,
  icpId: customerId,
  ...company,
  status: z.enum(['QUALIFIED', 'CONTACTED', 'CONVERTED']),
  queue: z.enum(['recommended', 'needs_review', 'rejected', 'suppressed', 'sanctions_hold']),
});
const companyChannels = z.array(
  z
    .strictObject({
      kind: z.enum(['email', 'contact_form', 'supplier_portal']),
      value: z.string().min(1),
    })
    .refine(({ kind, value }) => {
      if (kind === 'email') return z.email().safeParse(value).success;
      if (kind === 'supplier_portal') return isSupplierPortalUrl(value);
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
    }),
);
const contacts = z.strictObject({
  contacts: z.array(
    z
      .strictObject({
        contactId: customerId,
        contactPointId: customerId,
        name: nullableText,
        nameDerivedPendingReview: z.boolean(),
        email: z.email(),
      })
      .refine((c) => !c.nameDerivedPendingReview || c.name === null),
  ),
});
const avatarContact = z.strictObject({
  contactId: customerId,
  contactPointId: customerId,
  name: z.string(),
  nameDerivedPendingReview: z.literal(false),
  email: z.email(),
  avatarVersion: customerId,
});
const avatars = z.strictObject({
  contacts: z.array(avatarContact),
});
const avatar = z.strictObject({
  contacts: z.array(avatarContact.extend({ contentBase64: z.string().max(86_000) })).length(1),
});
type AvatarImageContact = RawEmployeeAvatarContact & { contentBase64: string };

function isAvatarContactRow(row: unknown): row is RawEmployeeAvatarContact {
  return (
    !!row &&
    typeof row === 'object' &&
    'avatarVersion' in row &&
    typeof (row as { avatarVersion?: unknown }).avatarVersion === 'string' &&
    (row as { nameDerivedPendingReview?: unknown }).nameDerivedPendingReview === false &&
    typeof (row as { name?: unknown }).name === 'string'
  );
}

function isAvatarImageRow(row: unknown): row is AvatarImageContact {
  return (
    isAvatarContactRow(row) &&
    'contentBase64' in row &&
    typeof (row as { contentBase64?: unknown }).contentBase64 === 'string'
  );
}

function extractAvatarContactRows(rows: ReadonlyArray<unknown>): RawEmployeeAvatarContact[] {
  return rows.filter(isAvatarContactRow);
}

function extractAvatarImageRows(rows: ReadonlyArray<unknown>): AvatarImageContact[] {
  return rows.filter(isAvatarImageRow);
}
// The generated contract is the type source. These strict decoders also
// reject unexpected fields in nested payloads at runtime.
const bodies = {
  query: z.strictObject({
    items: z.array(summary),
    totalLeads: count,
    totalBuyers: count,
    nextAfterLeadId: customerId.nullable(),
    byQueue: z.strictObject({
      recommended: count,
      needs_review: count,
      rejected: count,
      suppressed: count,
      sanctions_hold: count,
    }),
  }),
  detail: summary.extend({
    deliveries: z
      .array(z.strictObject({ qualifiedLeadId: customerId, deliveredAt: instant, validUntil: instant.nullable() }))
      .optional(),
  }),
  delivery: z.strictObject({
    leadId: customerId,
    qualifiedLeadId: customerId,
    ...company,
    validUntil: instant.nullable(),
    companyChannels,
    publicRoles: z.array(z.strictObject({ title: nullableText, department: nullableText })),
  }),
  'legacy-handoff': z.strictObject({
    lead: summary,
    hasChannel: z.boolean(),
    suppressed: z.boolean(),
    sanctionsHold: z.boolean(),
  }),
  'company-check': z.strictObject({ companyChannels }),
  candidates: contacts,
  verify: contacts,
  avatars,
  avatar,
} satisfies Record<ReadAction, z.ZodType<Payload['data']>>;
export type ScopedData = z.output<(typeof bodies)[ReadAction]>;
export type ScopedRead = {
  data: ScopedData;
  authorizationDeadline?: number;
  /** Internal compensation only. Never serialized into a customer response. */
  discardPage?: () => Promise<void>;
  /** Internal compensation when a multi-delivery or post-audit check aborts release. */
  discardRead?: () => Promise<void>;
  /** Internal check & validity bound for post-audit final verification without refetching. */
  avatarCheck?: CustomerCheck;
  metaValidUntil?: number;
  effectiveDeadline?: number;
  /** Internal pre-filter avatar rows for cross-delivery ambiguity & post-audit re-filtering; never exposed. */
  rawAvatarContacts?: RawEmployeeAvatarContact[];
  /** Internal verified WebP bytes for action='avatar'; never serialized into JSON. */
  avatarBytes?: Buffer;
  scopeVersion: string;
  authorityRef: string;
  sessionRef: string;
  orderVersion?: string;
};

export type VerifiedAvatarDelivery = {
  qualifiedLeadId: string;
  intent: CustomerIntent;
  request: CustomerCheck;
  expectedScopeVersion: string;
  metaValidUntil: number;
  effectiveDeadline: number;
  rawContacts: RawEmployeeAvatarContact[];
  discardRead: () => Promise<void>;
};

function isDeliveryAction(action: ReadAction): boolean {
  return action === 'delivery' || action === 'company-check';
}

function endpoint(intent: CustomerIntent) {
  if (intent.action === 'query' || intent.action === 'detail' || intent.action === 'legacy-handoff') {
    return '/api/v1/employee-leads';
  }
  const id = customerId.parse(intent.leadId);
  if (intent.action === 'delivery' || intent.action === 'company-check')
    return `/api/v1/employee-leads/${id}/delivery`;
  if (intent.action === 'avatars' || intent.action === 'avatar')
    return `/api/v1/employee-leads/${id}/avatars`;
  return `/api/v1/employee-leads/${id}/contacts`;
}

export function customerRequestDigest(action: ReadAction, path: string, page?: EmployeeLeadPage) {
  return digestCustomer([
    1,
    action,
    'GET',
    path,
    page?.q ?? null,
    page?.icpId ?? null,
    page?.status ?? null,
    page?.queue ?? null,
    page?.limit ?? null,
    page?.afterLeadId ?? null,
    page?.orderVersion ?? null,
  ]);
}
function contractFailure(): never {
  rejectCustomer('CUSTOMER_CONTRACT_MISMATCH');
}
function unavailable(): never {
  rejectCustomer('CUSTOMER_READ_UNAVAILABLE');
}

async function readResponse(response: Response, accept: string) {
  const mediaType = /^([^;\s]+)(?:\s*;\s*charset=utf-8)?$/i
    .exec(response.headers.get('content-type') ?? '')?.[1]?.toLowerCase();
  const deliveryV2 = response.status === 200 && accept === deliveryMediaType && mediaType === deliveryMediaType;
  if ((mediaType !== 'application/json' && !deliveryV2) || !response.body) {
    await response.body?.cancel();
    return response.ok ? contractFailure() : unavailable();
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 4 * 1024 * 1024) {
      await reader.cancel();
      return unavailable();
    }
    chunks.push(Buffer.from(value));
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  } catch {
    return response.ok ? contractFailure() : unavailable();
  }
  if (response.status === 200) return { payload, deliveryV2 };
  const reason = z.object({ error: z.object({ code: z.string() }) }).safeParse(payload);
  const code = reason.data?.error.code;
  if (response.status === 401 && code === 'AUTH_REQUIRED') rejectCustomer('AUTH_REQUIRED');
  if (response.status === 403 && code === 'CUSTOMER_ACTION_DENIED') rejectCustomer('CUSTOMER_ACTION_DENIED');
  if (response.status === 404 && code === 'EMPLOYEE_LEAD_NOT_FOUND') rejectCustomer('NOT_FOUND');
  if (response.status === 409 && code === 'CUSTOMER_VIEW_CHANGED') rejectCustomer('CUSTOMER_VIEW_CHANGED');
  if (response.status === 502 && code === 'CUSTOMER_CONTRACT_MISMATCH') contractFailure();
  // A missing route / failed service authentication is not an empty list
  // and cannot invalidate the employee's browser session.
  return unavailable();
}

const envelope = z.strictObject({
  data: z.unknown(),
  meta: z.strictObject({
    requestId: customerId,
    requestDigest: customerHex,
    workspaceId: customerId,
    membershipId: customerId,
    authorityRef: customerHex,
    scopeVersion: customerHex,
    action: z.string(),
    purpose: z.string(),
    fieldProfile: z.string(),
    validUntil: instant,
    resolvedSellerId: customerId.optional(),
    target: z.unknown().optional(),
    orderVersion: customerHex.optional(),
    staleQualifiedLeadIds: z.array(customerId).nonempty().optional(),
  }),
});

export function validateEmployeeLeadResponse(
  raw: unknown,
  request: CustomerCheck,
  current: CustomerDecision,
  page?: EmployeeLeadPage,
) {
  const { claim, workspaceId } = request;
  const result = envelope.safeParse(raw);
  if (!result.success) contractFailure();
  const { meta } = result.data;
  const { action } = claim;
  const data = bodies[action].safeParse(result.data.data);
  if (
    !data.success ||
    meta.workspaceId !== workspaceId ||
    meta.requestId !== claim.requestId ||
    meta.requestDigest !== claim.requestDigest ||
    meta.membershipId !== claim.membershipId ||
    meta.authorityRef !== claim.authorityRef ||
    meta.purpose !== claim.purpose ||
    meta.action !== action ||
    meta.fieldProfile !== action ||
    !isDeepStrictEqual(meta.target, claim.target) ||
    Date.parse(meta.validUntil) > request.exp * 1000
  )
    contractFailure();
  if (Date.parse(meta.validUntil) <= Date.now() || current.deadline <= Date.now()) unavailable();
  if (
    meta.scopeVersion !== current.scopeVersion ||
    (page?.expectedScope && page.expectedScope !== current.scopeVersion)
  ) {
    rejectCustomer('CUSTOMER_VIEW_CHANGED');
  }
  if (meta.staleQualifiedLeadIds && action !== 'detail') contractFailure();
  const value = data.data;
  const checkLead = (lead: z.infer<typeof summary>) => {
    const source = current.groups.get(lead.leadId)?.relation;
    if (!source || lead.buyerCompanyId !== source.buyerCompanyId || lead.icpId !== source.icpId) contractFailure();
  };
  if ('items' in value) {
    const { items, totalLeads, totalBuyers, byQueue, nextAfterLeadId } = value;
    if (
      !page ||
      !meta.orderVersion ||
      meta.resolvedSellerId ||
      items.length > page.limit ||
      (page.orderVersion && page.orderVersion !== meta.orderVersion) ||
      new Set(items.map((i) => i.leadId)).size !== items.length ||
      totalLeads > current.groups.size ||
      totalLeads < items.length ||
      totalBuyers > totalLeads ||
      totalBuyers < new Set(items.map((i) => i.buyerCompanyId)).size ||
      (totalLeads > 0 && (!totalBuyers || !items.length)) ||
      Object.values(byQueue).reduce((n, x) => n + x, 0) !== totalLeads ||
      (!page.afterLeadId && items.length !== Math.min(totalLeads, page.limit)) ||
      (!page.afterLeadId && Boolean(nextAfterLeadId) !== totalLeads > page.limit) ||
      (nextAfterLeadId && (items.length !== page.limit || nextAfterLeadId !== items.at(-1)?.leadId))
    )
      contractFailure();
    for (const item of items) {
      checkLead(item);
      if (
        item.leadId === page.afterLeadId ||
        (page.icpId && item.icpId !== page.icpId) ||
        (page.status && item.status !== page.status) ||
        (page.queue && item.queue !== page.queue) ||
        byQueue[item.queue] < items.filter((v) => v.queue === item.queue).length
      )
        contractFailure();
    }
  } else {
    const row = current.rows[0];
    if (
      meta.orderVersion ||
      !row ||
      !meta.resolvedSellerId ||
      (row.expectedSellerId !== null && row.expectedSellerId !== meta.resolvedSellerId)
    )
      contractFailure();
    if ('lead' in value) checkLead(value.lead);
    if ('queue' in value) {
      checkLead(value);
      // Withhold only an explicitly identified, already authorized stale
      // projection. All other omitted or additional rows are a contract error.
      const stale = new Set(meta.staleQualifiedLeadIds ?? []);
      if (
        stale.size !== (meta.staleQualifiedLeadIds?.length ?? 0) ||
        [...stale].some((id) => !row.deliveries?.some((d) => d.qualifiedLeadId === id))
      )
        contractFailure();
      const expected = row.deliveries
        ?.filter((d) => !stale.has(d.qualifiedLeadId))
        .map(({ qualifiedLeadId, deliveredAt, validUntil }) => ({ qualifiedLeadId, deliveredAt, validUntil }));
      if (!isDeepStrictEqual(expected, value.deliveries)) contractFailure();
    }
    if (action === 'delivery') {
      const delivery = bodies.delivery.parse(value);
      if (
        delivery.leadId !== row.leadId ||
        delivery.qualifiedLeadId !== row.qualifiedLeadId ||
        delivery.validUntil !== row.validUntil
      )
        contractFailure();
    }
    if ('contacts' in value) {
      const ids = new Set<string>();
      for (const point of value.contacts) {
        if (
          ids.has(point.contactPointId) ||
          !(action === 'verify' || action === 'avatar'
            ? row.contactId === point.contactId && row.contactPointId === point.contactPointId
            : row.contactIds?.includes(point.contactId))
        )
          contractFailure();
        if (
          action === 'avatar' &&
          (!('avatarVersion' in point) ||
            !claim.target ||
            !('avatarVersion' in claim.target) ||
            point.avatarVersion !== claim.target.avatarVersion)
        )
          contractFailure();
        ids.add(point.contactPointId);
      }
    }
  }
  const avatarBytes =
    action === 'avatar' && 'contacts' in value && isAvatarImageRow(value.contacts[0])
      ? decodeEmployeeAvatarWebp(value.contacts[0].contentBase64)
      : undefined;
  return { data: value, meta, ...(avatarBytes && { avatarBytes }) };
}

// Local holds are checked against the original company and each actual
// address. A denied address is indistinguishable from an absent point.
async function applyLocalRestrictions(
  tx: Tx,
  workspaceId: string,
  current: CustomerDecision,
  intent: CustomerIntent,
  data: ScopedData,
  crypto?: PiiCryptoService,
) {
  if (!('contacts' in data || 'companyChannels' in data || 'lead' in data)) return;
  if (!crypto?.enabled) unavailable();
  const group = current.groups.get(intent.leadId!);
  if (!group) contractFailure();
  const buyer = group.relation.buyerCompanyId;
  const company = 'companyName' in data ? data : 'lead' in data ? data.lead : group;
  const companyHeld = await heldReviewDrafts(
    tx,
    workspaceId,
    [
      {
        id: buyer,
        companyName: company.companyName,
        recipientEmail: company.domain ? 'probe@' + company.domain : '',
      },
    ],
    crypto,
    true,
  );
  if (companyHeld.size) rejectCustomer('NOT_FOUND');
  if ('lead' in data) return;
  const points =
    'contacts' in data
      ? data.contacts.map((c) => ({ ref: c.contactId, email: c.email, key: c.contactPointId }))
      : data.companyChannels
          .filter((c) => c.kind === 'email')
          .map((c) => ({ ref: buyer, email: c.value, key: c.value }));
  const held = await heldReviewDrafts(
    tx,
    workspaceId,
    points.map((p) => ({
      id: p.key,
      companyName: company.companyName,
      recipientEmail: p.email,
    })),
    crypto,
  );
  const allowed = new Set<string>();
  for (const point of points) {
    if (held.has(point.key)) continue;
    const consent = await tx.outreachConsent.findFirst({
      where: { workspaceId, contactRef: point.ref, channel: 'email' },
      select: { id: true, status: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    if (consent?.status === 'OPT_OUT') continue;
    if (
      (await checkLocalSuppression(tx, crypto, {
        workspaceId,
        address: point.email,
        purpose: 'OUTREACH',
        at: new Date(),
        contact: consent ? { kind: 'LOCAL_CONSENT', contactRef: point.ref, basisId: consent.id } : null,
      })) === 'NO_LOCAL_MATCH'
    )
      allowed.add(point.key);
  }
  if ('contacts' in data) {
    if (intent.action === 'avatars') {
      const avatarRows = extractAvatarContactRows(data.contacts);
      const rawSnapshot = avatarRows.map(
        ({ contactId, contactPointId, name, nameDerivedPendingReview, email, avatarVersion }) => ({
          contactId,
          contactPointId,
          name,
          nameDerivedPendingReview,
          email,
          avatarVersion,
        }),
      );
      const locallyAllowed = avatarRows.filter((c) => allowed.has(c.contactPointId));
      data.contacts = filterUnambiguousAvatarContacts(rawSnapshot, locallyAllowed);
    } else if (intent.action === 'avatar') {
      const checked = extractAvatarContactRows(data.contacts).filter(
        (c) =>
          allowed.has(c.contactPointId) &&
          c.name.trim().length > 0 &&
          normalizeAvatarPersonalEmail(c.email) !== null,
      );
      if (checked.length !== 1) rejectCustomer('NOT_FOUND');
      data.contacts = isAvatarImageRow(data.contacts[0]) ? [data.contacts[0]] : checked;
    } else {
      data.contacts = data.contacts.filter((c) => allowed.has(c.contactPointId));
      if (
        intent.action === 'verify' &&
        (data.contacts.length !== 1 || data.contacts[0]?.email !== intent.expectedEmail)
      ) {
        rejectCustomer('CUSTOMER_VIEW_CHANGED');
      }
    }
  } else {
    data.companyChannels = data.companyChannels.filter((c) => c.kind !== 'email' || allowed.has(c.value));
    if (intent.expectedEmail && !allowed.has(intent.expectedEmail)) rejectCustomer('CUSTOMER_VIEW_CHANGED');
  }
}

function audit(tx: Tx, request: CustomerCheck, outcome: 'granted' | 'discarded', count?: number) {
  const { userId, workspaceId, claim } = request;
  return tx.auditLog.create({
    data: {
      realm: 'tenant',
      workspaceId,
      actorId: userId,
      action: 'employee.customer.read.' + outcome,
      target: claim.target?.leadId ?? null,
      detail: {
        requestId: claim.requestId,
        action: claim.action,
        purpose: claim.purpose,
        membershipId: claim.membershipId,
        ...(count !== undefined && { count }),
      },
    },
    select: { id: true },
  });
}

async function discard(db: PrismaService, request: CustomerCheck) {
  try {
    await db.withWorkspace(request.workspaceId, (tx) => audit(tx, request, 'discarded'), freshCustomerRead);
  } catch {
    unavailable();
  }
}

async function reverifyAvatarDeliveryInTx(
  tx: Tx,
  config: AppConfig,
  who: CustomerActor,
  workspaceId: string,
  entry: Omit<VerifiedAvatarDelivery, 'qualifiedLeadId' | 'discardRead'>,
  crypto?: PiiCryptoService,
): Promise<{ contacts: RawEmployeeAvatarContact[]; deadline: number }> {
  const callerDeadline = customerRequestExpiry(who) * 1000;
  if (entry.request.exp * 1000 <= Date.now()) rejectCustomer('AUTH_REQUIRED');
  const last = await recheckCustomer(tx, config, entry.request);
  if (last.scopeVersion !== entry.expectedScopeVersion) {
    rejectCustomer('CUSTOMER_VIEW_CHANGED');
  }
  const freshData: ScopedData = {
    contacts: entry.rawContacts.map((c) => ({ ...c })),
  };
  await applyLocalRestrictions(tx, workspaceId, last, entry.intent, freshData, crypto);
  const deadline = Math.min(
    callerDeadline,
    entry.request.exp * 1000,
    entry.metaValidUntil,
    entry.effectiveDeadline,
    last.deadline,
  );
  if (Date.now() >= deadline) unavailable();
  return { contacts: extractAvatarContactRows(freshData.contacts), deadline };
}

export async function finalizeEmployeeAvatarList(
  db: PrismaService,
  config: AppConfig,
  who: CustomerActor,
  purpose: AvatarPurpose,
  leadId: string,
  initial: { qualifiedLeadIds: string[]; scopeVersion: string; deadline: number },
  deliveries: ReadonlyArray<VerifiedAvatarDelivery>,
  crypto?: PiiCryptoService,
): Promise<{
  deliveries: Array<{ qualifiedLeadId: string; contacts: RawEmployeeAvatarContact[] }>;
  effectiveDeadline: number;
}> {
  const result = await db.withWorkspace(
    who.workspaceId,
    async (tx) => {
      const callerDeadline = customerRequestExpiry(who) * 1000;
      const finalSet = await checkEmployeeAvatarDeliveriesTx(tx, config, who, purpose, leadId);
      if (
        finalSet.scopeVersion !== initial.scopeVersion ||
        !isDeepStrictEqual(finalSet.qualifiedLeadIds, initial.qualifiedLeadIds)
      ) {
        rejectCustomer('CUSTOMER_VIEW_CHANGED');
      }
      let effectiveDeadline = Math.min(
        callerDeadline,
        initial.deadline,
        finalSet.deadline,
        ...deliveries.map((d) => Math.min(d.request.exp * 1000, d.metaValidUntil, d.effectiveDeadline)),
      );
      if (Date.now() >= effectiveDeadline) unavailable();
      const out: Array<{ qualifiedLeadId: string; contacts: RawEmployeeAvatarContact[] }> = [];
      for (const entry of deliveries) {
        const verified = await reverifyAvatarDeliveryInTx(tx, config, who, who.workspaceId, entry, crypto);
        effectiveDeadline = Math.min(effectiveDeadline, verified.deadline);
        if (Date.now() >= effectiveDeadline) unavailable();
        out.push({ qualifiedLeadId: entry.qualifiedLeadId, contacts: verified.contacts });
      }
      // Synchronous check after all awaits inside the transaction: Delivery 1 could
      // have expired while awaiting Delivery 2's recheck queries.
      const afterLoopNow = Date.now();
      const afterLoopCaller = customerRequestExpiry(who) * 1000;
      if (afterLoopCaller <= afterLoopNow || deliveries.some((d) => d.request.exp * 1000 <= afterLoopNow)) {
        rejectCustomer('AUTH_REQUIRED');
      }
      effectiveDeadline = Math.min(
        effectiveDeadline,
        afterLoopCaller,
        initial.deadline,
        finalSet.deadline,
        ...deliveries.map((d) => Math.min(d.request.exp * 1000, d.metaValidUntil, d.effectiveDeadline)),
      );
      if (afterLoopNow >= effectiveDeadline) unavailable();
      return { deliveries: out, effectiveDeadline };
    },
    freshCustomerRead,
  );
  const postCommitNow = Date.now();
  const postCommitCallerDeadline = customerRequestExpiry(who) * 1000;
  if (postCommitCallerDeadline <= postCommitNow || deliveries.some((d) => d.request.exp * 1000 <= postCommitNow)) {
    rejectCustomer('AUTH_REQUIRED');
  }
  const effectiveDeadline = Math.min(
    result.effectiveDeadline,
    postCommitCallerDeadline,
    initial.deadline,
    ...deliveries.map((d) => Math.min(d.request.exp * 1000, d.metaValidUntil, d.effectiveDeadline)),
  );
  if (postCommitNow >= effectiveDeadline) unavailable();
  return { deliveries: result.deliveries, effectiveDeadline };
}

export async function readWithBinding(
  db: PrismaService,
  config: AppConfig,
  signer: EngineTokenSigner,
  tenant: CustomerActor,
  intent: CustomerIntent,
  crypto?: PiiCryptoService,
  page?: EmployeeLeadPage,
  options?: { deferAvatarFinalRecheck?: boolean },
): Promise<ScopedRead> {
  let attempt: CustomerCheck | undefined;
  try {
    const { userId, workspaceId } = tenant;
    if ((intent.action === 'query') !== !!page) rejectCustomer('VALIDATION_ERROR');
    if (intent.action === 'verify' && !intent.expectedEmail) rejectCustomer('CUSTOMER_ACTION_DENIED');
    const initial = await issueCustomerAccess(db, config, tenant, intent);
    const path = endpoint(intent);
    const { enterpriseId, membershipId, sessionRef, authorityRef, target } = initial;
    if (page?.afterLeadId && (page.expectedAuthority !== authorityRef || page.expectedSession !== sessionRef)) {
      rejectCustomer('CUSTOMER_VIEW_CHANGED');
    }
    const issuedAt = Math.floor(Date.now() / 1000);
    const exp = Math.min(issuedAt + 15, Math.floor(initial.deadline / 1000));
    if (exp <= issuedAt) rejectCustomer('AUTH_REQUIRED');
    const request: CustomerCheck = {
      userId,
      workspaceId,
      exp,
      claim: {
        v: 1,
        actorKind: 'employee',
        enterpriseId,
        membershipId,
        sessionRef,
        authorityRef,
        action: intent.action,
        purpose: intent.purpose,
        fieldProfile: intent.action,
        requestId: randomUUID(),
        issuedAt,
        requestDigest: customerRequestDigest(intent.action, path, page),
        ...(target && { target }),
      },
    };
    const token = await signer.mintEmployeeLeadRead(request);
    const url = new URL(path, config.ENGINE_ORIGIN);
    if (page)
      for (const k of ['q', 'icpId', 'status', 'queue', 'limit', 'afterLeadId', 'orderVersion'] as const) {
        if (page[k] !== undefined) url.searchParams.set(k, String(page[k]));
      }
    const remaining = exp * 1000 - Date.now();
    if (remaining <= 0) unavailable();
    attempt = request;
    const accept = isDeliveryAction(request.claim.action) ? deliveryMediaType : 'application/json';
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(remaining),
      headers: { authorization: 'Bearer ' + token, accept },
    });
    const { payload, deliveryV2 } = await readResponse(response, accept);
    const result = await db.withWorkspace(
      workspaceId,
      async (tx) => {
        const current = await recheckCustomer(tx, config, request);
        const { data, meta, avatarBytes } = validateEmployeeLeadResponse(payload, request, current, page);
        // Old engines can ignore Accept. Their JSON representation must stay on the original closed enum.
        if (!deliveryV2 && 'companyChannels' in data && data.companyChannels.some(row => row.kind === 'supplier_portal')) {
          contractFailure();
        }
        const metaValidUntil = Date.parse(meta.validUntil);
        const rawAvatarContacts =
          isAvatarAction(intent.action) && 'contacts' in data
            ? extractAvatarContactRows(data.contacts).map(
                ({ contactId, contactPointId, name, nameDerivedPendingReview, email, avatarVersion }) => ({
                  contactId,
                  contactPointId,
                  name,
                  nameDerivedPendingReview,
                  email,
                  avatarVersion,
                }),
              )
            : undefined;
        await applyLocalRestrictions(tx, workspaceId, current, intent, data, crypto);
        const enrolled = employeeSharingEnabled(config, workspaceId) &&
          (intent.action === 'query' || intent.action === 'detail');
        const paged = 'items' in data && !!data.nextAfterLeadId;
        const checkCursorDeadline = () => {
          if (enrolled && paged &&
              Math.floor(Math.min(initial.deadline, current.deadline) / 1000) * 1000 <= Date.now())
            rejectCustomer('CUSTOMER_VIEW_CHANGED');
        };
        checkCursorDeadline();
        await audit(
          tx,
          request,
          'granted',
          'contacts' in data ? data.contacts.length : 'items' in data ? data.items.length : 1,
        );
        // The audit can wait on another transaction. Recheck the complete
        // customer set before releasing any delegated summary or page.
        if (enrolled) {
          const last = await recheckCustomer(tx, config, request);
          if (last.scopeVersion !== current.scopeVersion) rejectCustomer('CUSTOMER_VIEW_CHANGED');
          current.deadline = Math.min(current.deadline, last.deadline);
          checkCursorDeadline();
        }
        const effectiveDeadline = Math.min(
          customerRequestExpiry(tenant) * 1000,
          request.exp * 1000,
          initial.deadline,
          current.deadline,
          metaValidUntil,
        );
        if (Date.now() >= effectiveDeadline) unavailable();
        return {
          data,
          ...(enrolled && { authorizationDeadline: Math.min(initial.deadline, current.deadline) }),
          ...(page && { discardPage: () => discard(db, request) }),
          ...(isAvatarAction(intent.action) && {
            discardRead: () => discard(db, request),
            avatarCheck: request,
            metaValidUntil,
            effectiveDeadline,
          }),
          ...(rawAvatarContacts && { rawAvatarContacts }),
          ...(avatarBytes && { avatarBytes }),
          scopeVersion: current.scopeVersion,
          authorityRef,
          sessionRef,
          orderVersion: meta.orderVersion,
        };
      },
      freshCustomerRead,
    );
    if (isAvatarAction(intent.action) && !options?.deferAvatarFinalRecheck) {
      if (
        !result.rawAvatarContacts ||
        result.metaValidUntil === undefined ||
        result.effectiveDeadline === undefined
      ) {
        contractFailure();
      }
      const verified = await db.withWorkspace(
        workspaceId,
        (tx) =>
          reverifyAvatarDeliveryInTx(
            tx,
            config,
            tenant,
            workspaceId,
            {
              intent,
              request,
              expectedScopeVersion: result.scopeVersion,
              metaValidUntil: result.metaValidUntil!,
              effectiveDeadline: result.effectiveDeadline!,
              rawContacts: result.rawAvatarContacts!,
            },
            crypto,
          ),
        freshCustomerRead,
      );
      const doneNow = Date.now();
      const callerDeadline = customerRequestExpiry(tenant) * 1000;
      if (callerDeadline <= doneNow || request.exp * 1000 <= doneNow) rejectCustomer('AUTH_REQUIRED');
      result.effectiveDeadline = Math.min(
        verified.deadline,
        callerDeadline,
        request.exp * 1000,
        initial.deadline,
        result.metaValidUntil!,
        result.effectiveDeadline!,
      );
      if (doneNow >= result.effectiveDeadline) unavailable();
      if (intent.action === 'avatars' && 'contacts' in result.data) {
        result.data.contacts = verified.contacts;
      }
    }
    if (result.authorizationDeadline !== undefined && result.authorizationDeadline <= Date.now()) unavailable();
    return result;
  } catch (err) {
    if (attempt) await discard(db, attempt);
    if (err instanceof CustomerReadError || err instanceof BadGatewayException) throw err;
    return unavailable();
  }
}

export async function executeEmployeeRead(
  db: PrismaService,
  config: AppConfig,
  signer: EngineTokenSigner,
  tenant: CustomerActor,
  intent: CustomerIntent,
  crypto?: PiiCryptoService,
) {
  if (intent.purpose !== 'legacy.assigned-draft') rejectCustomer('CUSTOMER_ACTION_DENIED');
  return (await readWithBinding(db, config, signer, tenant, intent, crypto)).data;
}
