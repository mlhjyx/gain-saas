import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { EngineHttp } from '../bff/engine-http.js';
import type { OutreachTenant } from '../outreach/outreach-consent.service.js';
import { EngineOutreachDncChecker, localEmailSuppression } from '../outreach/outreach-dnc.checker.js';
import { heldReviewDrafts } from '../outreach/outreach-recipient-review.store.js';
import type { AuditService } from '../shared/audit.service.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { followupDeliveryInput, followupRecord, followupUuid, qualificationExpiry } from './delivery-projection.js';
import { scopeSupplierPortals } from './member-lead-access.js';
import { requireDraftSession, verifyLeadHandoff } from './lead-handoff-verify.js';
import { availableEngagementWhere } from './ownership.js';
import { assertLegacyDelivery, freshCustomerRead } from '../tenant/employee-customer-access.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const draftSourceSchema = z.strictObject({
  workspaceId: z.uuid(),
  leadId: z.uuid(),
  qualifiedLeadId: z.uuid(),
  qualificationEventId: z.uuid(),
  buyerCompanyId: z.uuid(),
  sellerCompanyId: z.uuid(),
  icpId: z.uuid(),
  icpVersion: z.int().positive(),
  // Keep the accepted version immutable. A later product scope needs fresh confirmation.
  productIcpVersion: z.int().positive().optional(),
  productDigest: digest,
  productRefs: z.array(z.strictObject({ offeringId: z.uuid(), coreDigest: digest })),
  targetMarkets: z.array(z.string().min(1).max(120)),
  buyerRoles: z.array(z.string().min(1).max(120)),
  snapshotVersion: z.int().positive(),
  contactRevision: z.int().positive().nullable(),
  evidenceDigest: digest.nullable(),
  ownerMembershipId: z.uuid().nullable(),
  validUntil: z.iso.datetime(),
});
export type DraftSource = z.infer<typeof draftSourceSchema>;

const includeDelivery = {
  engagement: { select: {
    id: true, workspaceId: true, productLineId: true, buyerCompanyId: true, sellerCompanyId: true,
    ownerMembershipId: true, version: true, state: true, holdReason: true,
    ownerMembership: { select: {
      id: true, workspaceId: true, status: true, userId: true, user: { select: { status: true } },
    } },
  } },
  qualifiedLead: true,
  touches: {
    orderBy: { createdAt: 'desc' }, take: 5,
    select: { draftId: true, draft: { select: { batchId: true, status: true } } },
  },
  contactPlans: {
    orderBy: { revision: 'desc' }, take: 1,
    select: { status: true, missingReason: true, upstreamPlanRef: true, validUntil: true },
  },
} satisfies Prisma.FollowupDeliveryInclude;
type Delivery = Prisma.FollowupDeliveryGetPayload<{ include: typeof includeDelivery }>;
type Row = Record<string, unknown>;
function rows(input: unknown): Row[] {
  return Array.isArray(input) ? input.map(followupRecord).filter((row): row is Row => row !== null) : [];
}
function text(input: unknown) {
  return typeof input === 'string' ? input.trim() : '';
}

type ProductFacts = Pick<DraftSource, 'productIcpVersion' | 'productDigest' | 'productRefs' | 'targetMarkets' | 'buyerRoles'>;

function normalized(value: unknown) {
  return text(value).normalize('NFC').replace(/\s+/gu, ' ');
}

function strings(value: unknown) {
  return Array.isArray(value) ? value.map(text).filter(Boolean) : [];
}

function activeOffering(offering: Row) {
  const attributes = followupRecord(offering.attributes);
  return attributes?.selectedByUser !== false && attributes?.verifiedSupply !== false &&
    attributes?.selectionStatus !== 'exploratory';
}

function sha(value: object) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Match the engine's offering-core/v1 canonical key order.
function offeringDigest(companyId: unknown, offering: Row) {
  return sha({
    companyId, contract: 'offering-core/v1',
    description: normalized(offering.description), name: normalized(offering.name),
  });
}

/** The versioned engine scope takes precedence. An unknown or incomplete scope
 * must never fall through to names from a previous profile. */
export function sourceProducts(icp: Row, live: Row[], confirmCurrentProducts = false) {
  const attrs = followupRecord(icp.companyAttributes);
  if (!attrs || attrs.inputBasis === 'selection_canceled_all') return null;
  const legacyOfferingIds: string[] = [];
  const productRefs: ProductFacts['productRefs'] = [];
  const frozen = followupRecord(attrs.product_scope);
  let products: string[] = [];
  if (attrs.product_scope !== undefined) {
    if (frozen?.schemaVersion !== 'icp-product-scope/v1' || frozen.sellerCompanyId !== icp.companyId ||
        !['explicit_override', 'profile_selected', 'legacy_unscoped'].includes(String(frozen.selectionMode)) ||
        frozen.offeringBasis === 'selection_canceled_all' || !Array.isArray(frozen.confirmedOfferingIds) ||
        !Array.isArray(frozen.items) || !frozen.items.length) return null;
    const entries = rows(frozen.items);
    if (entries.length !== frozen.items.length) return null;
    const legacy = frozen.selectionMode === 'legacy_unscoped';
    if (legacy && (frozen.offeringBasis !== 'legacy_all_offerings' || frozen.rawInputs !== null ||
        frozen.confirmedOfferingIds.length !== 0)) return null;
    for (const item of entries) {
      // An unbound exploration is never evidence of a product we sell.
      if (!legacy && item.status === 'exploratory' && item.bindingState === 'unbound' &&
          item.matchKind === 'unverified_text' && item.offeringId === null && item.coreDigest === null) continue;
      if (legacy ? item.status !== 'suggested' || item.bindingState !== 'suggested' ||
          item.matchKind !== 'legacy_profile_suggestion'
        : item.status !== 'confirmed' || item.bindingState !== 'confirmed') return null;
      const offeringId = followupUuid(item.offeringId);
      if (!offeringId) return null;
      const matches = live.filter(row => row.id === offeringId);
      const offering = matches[0];
      if (matches.length !== 1 || (offering.companyId != null && offering.companyId !== icp.companyId) ||
          !activeOffering(offering) || !text(item.name) ||
          normalized(offering.name) !== normalized(item.name)) return null;
      const coreDigest = offeringDigest(icp.companyId, offering);
      if (coreDigest !== item.coreDigest) return null;
      if (!productRefs.some(ref => ref.offeringId === offeringId)) {
        productRefs.push({ offeringId, coreDigest });
        products.push(text(item.name));
      }
    }
    if (!productRefs.length || (!legacy && !isDeepStrictEqual(
      productRefs.map(ref => ref.offeringId).sort(), [...frozen.confirmedOfferingIds].sort(),
    ))) return null;
  } else {
    // Historical profiles have no stable IDs. Carry only the recorded inputs,
    // never a best match against another seller or today's full catalogue.
    const names = attrs.inputProducts ?? attrs.confirmed_products ?? followupRecord(attrs.buyer_spec)?.confirmed_products;
    if (!Array.isArray(names) || !names.length || names.some(name => !text(name))) return null;
    products = names.map(text);
    for (const name of products) {
      const matches = live.filter(item => normalized(item.name) === normalized(name));
      const offering = matches[0];
      if (matches.length !== 1 || !offering || !activeOffering(offering) ||
          (offering.companyId != null && offering.companyId !== icp.companyId)) return null;
      const liveId = followupUuid(offering.id);
      if (confirmCurrentProducts) {
        // This is a new confirmation of today's scope, not a backfill of the acceptance.
        if (!liveId) return null;
        productRefs.push({ offeringId: liveId, coreDigest: offeringDigest(icp.companyId, offering) });
      } else if (liveId) {
        // Preserve the original digest for old, unchanged profiles.
        legacyOfferingIds.push(liveId);
      }
    }
  }
  const targetMarkets = strings(frozen?.targetMarkets ?? icp.targetMarkets);
  const buyerRoles = strings(frozen?.selectedBuyerRoles);
  const productDigest = sha({
    seller: icp.companyId, profile: icp.id, version: icp.version, basis: attrs.inputBasis ?? null,
    products, productRefs, targetMarkets, buyerRoles,
  });
  return { products, legacyOfferingIds, facts: { productDigest, productRefs, targetMarkets, buyerRoles } };
}

function ownerState(delivery: Delivery, userId: string) {
  const { ownerMembershipId, ownerMembership } = delivery.engagement;
  if (!ownerMembershipId) return 'unassigned';
  if (ownerMembership?.id !== ownerMembershipId || ownerMembership.workspaceId !== delivery.workspaceId ||
      ownerMembership.status !== 'active' || ownerMembership.user.status !== 'active') return 'inactive';
  return ownerMembership.userId === userId ? 'mine' : 'assigned';
}

function localIssue(delivery: Delivery) {
  const qualified = delivery.qualifiedLead;
  const input = followupDeliveryInput(qualified);
  const engagement = delivery.engagement;
  if (typeof input === 'string' || qualified.workspaceId !== delivery.workspaceId ||
      qualified.id !== delivery.qualifiedLeadId || qualified.eventId !== delivery.qualificationEventId ||
      engagement.workspaceId !== delivery.workspaceId || engagement.id !== delivery.engagementId ||
      input.buyerCompanyId !== engagement.buyerCompanyId || input.leadId !== delivery.leadId ||
      input.icpId !== delivery.icpId || engagement.productLineId !== delivery.icpId ||
      input.icpVersion !== delivery.icpVersion || input.snapshotVersion !== delivery.snapshotVersion ||
      input.contactRevision !== delivery.contactRevision || input.evidenceDigest !== delivery.evidenceDigest ||
      input.validUntil?.getTime() !== delivery.validUntil?.getTime()) return 'conflict';
  if (input.suppressed || ['paused', 'closed'].includes(engagement.state) ||
      (engagement.holdReason && engagement.holdReason !== 'live_qualification_required')) return 'paused';
  if (!delivery.validUntil) return 'missingExpiry';
  if (delivery.validUntil.getTime() <= Date.now()) return 'expired';
  if (!delivery.icpVersion) return 'missingProfile';
  return null;
}

function sourceIdentity(delivery: Delivery, sellerCompanyId: string, facts: ProductFacts): DraftSource {
  return {
    workspaceId: delivery.workspaceId, leadId: delivery.leadId,
    qualifiedLeadId: delivery.qualifiedLeadId, qualificationEventId: delivery.qualificationEventId,
    buyerCompanyId: delivery.engagement.buyerCompanyId, sellerCompanyId,
    icpId: delivery.icpId, icpVersion: delivery.icpVersion!,
    ...(facts.productIcpVersion !== undefined ? { productIcpVersion: facts.productIcpVersion } : {}),
    productDigest: facts.productDigest, productRefs: facts.productRefs,
    targetMarkets: facts.targetMarkets, buyerRoles: facts.buyerRoles,
    snapshotVersion: delivery.snapshotVersion, contactRevision: delivery.contactRevision,
    evidenceDigest: delivery.evidenceDigest, ownerMembershipId: delivery.engagement.ownerMembershipId,
    validUntil: delivery.validUntil!.toISOString(),
  };
}

async function readEngine(engine: EngineHttp, tenant: OutreachTenant, path: string) {
  try {
    const result = await engine.call(tenant, 'GET', path, { timeoutMs: 5000, redirect: 'error' });
    return result.status === 200 ? followupRecord(followupRecord(result.body)?.data) : null;
  } catch {
    return null;
  }
}

interface Candidate {
  kind: 'contact' | 'company_channel';
  contactRef: string;
  contactPointId: string | null;
  email: string;
  name: string;
  title: string;
  nameDerivedPendingReview: boolean;
}

function usable(row: Row) {
  const verificationState = text(row.verificationState).toUpperCase();
  const outreachMode = text(row.outreachMode).toUpperCase();
  const pendingImageOcr =
    row.pageLocation === 'image_ocr' &&
    verificationState !== 'VALID' &&
    (verificationState !== '' && verificationState !== 'UNKNOWN' ? true : row.status !== 'VALID');
  return row.status === 'VALID' &&
    verificationState !== 'INVALID' &&
    outreachMode !== 'BLOCKED' &&
    !pendingImageOcr &&
    row.subject_verified !== false &&
    !row.review &&
    followupRecord(row.suppression)?.suppressed !== true;
}

// 历史交付和线索包可能同时保留隐私告知邮箱，也可能曾误挂在个人名下。
// 与引擎 isPrivacyNoticeMailbox 保持一致，只匹配完整账号，忽略加号标签。
function isPrivacyNoticeMailbox(email: string) {
  return /^aviso[._-]?(?:de[._-]?)?privacidad(?:\+[^@]*)?@/.test(email);
}

function matchesDeliveredAttribution(item: Row, buyerId: string) {
  const itemCompanyId = followupUuid(item.company_id ?? item.companyId);
  return item.subject_verified !== false && (!itemCompanyId || itemCompanyId === buyerId);
}

function collectTargets(
  delivery: Delivery,
  pkg: Row,
  company: Row | null,
  inspectAdminContacts: boolean,
) {
  const snapshot = followupRecord(delivery.qualifiedLead.snapshot)!;
  const buyerId = delivery.engagement.buyerCompanyId;
  const candidates: Candidate[] = [];
  const checks = new Set<string>();
  // Portals and their legacy aliases cannot become a contact form check.
  pkg = scopeSupplierPortals({ ...pkg, qualifiedDelivery: snapshot }, false);
  const channels = rows(pkg.company_channels);
  const contacts = rows(company?.contacts);
  const delivered = rows(snapshot.company_channels);
  const forms = [
    ...channels.filter(item => item.channel === 'form_url'),
    ...rows(pkg.contact_points).filter(item => item.kind === 'contact_form').map(item => ({ ...item, value: item.url })),
  ];
  const sameUrl = (left: unknown, right: unknown) =>
    /^https?:\/\//i.test(text(left)) && text(left).replace(/\/$/, '') === text(right).replace(/\/$/, '');
  if (forms.length) {
    checks.add(forms.some(form => usable(form) && matchesDeliveredAttribution(form, buyerId) && delivered.some(item =>
      item.channel === 'form' && matchesDeliveredAttribution(item, buyerId) &&
      sameUrl(item.value, form.value))) ? 'form' : 'verifyForm');
  } else if (followupRecord(pkg.company)?.domain || rows(pkg.contact_points).length) checks.add('website');
  if (channels.some(item => item.channel === 'phone' && item.review) ||
      Number(followupRecord(pkg.published_number_summary)?.unverified_count) > 0) checks.add('verifyNumber');
  if (channels.some(item => item.channel === 'phone' && usable(item) && matchesDeliveredAttribution(item, buyerId) &&
      delivered.some(previous => previous.channel === 'phone' && matchesDeliveredAttribution(previous, buyerId) &&
        text(previous.value) === text(item.value)))) {
    checks.add('phone');
  }
  if (inspectAdminContacts) {
    for (const ref of rows(snapshot.contact_refs)) {
      const contactId = followupUuid(ref.contact_id);
      if (!contactId || ref.has_verified_contact_point !== true) {
        checks.add('verifyPerson');
        continue;
      }
      if (!company) {
        checks.add('verifyPerson');
        continue;
      }
      const contact = contacts.find(item => followupUuid(item.id) === contactId);
      if (!contact || (contact.companyId != null && followupUuid(contact.companyId) !== buyerId) ||
          (text(ref.title) && normalized(ref.title) !== normalized(contact.title)) ||
          (text(ref.department) && normalized(ref.department) !== normalized(contact.department))) {
        checks.add('verifyPerson');
        continue;
      }
      const emails = rows(contact.contactPoints).filter(point => point.type === 'email');
      if (!emails.length) checks.add('verifyPerson');
      for (const point of emails) {
        const email = text(point.value).toLowerCase();
        if (isPrivacyNoticeMailbox(email)) continue;
        const contactPointId = followupUuid(point.id);
        if (!usable(point) || !contactPointId || !z.email().safeParse(email).success ||
            (point.contactId != null && followupUuid(point.contactId) !== contactId)) {
          checks.add('verifyEmail');
          continue;
        }
        candidates.push({
          kind: 'contact', contactRef: contactId, contactPointId, email, name: text(contact.fullName),
          title: text(contact.title) || text(ref.title), nameDerivedPendingReview: contact.nameDerivedPendingReview === true,
        });
      }
    }
  }
  for (const channel of channels.filter(item => item.channel === 'email')) {
    const email = text(channel.value).toLowerCase();
    if (isPrivacyNoticeMailbox(email)) continue;
    // 以实时渠道的当前核验状态为准；快照仅用于比对同一渠道（值与归属一致），不再要求快照本身为 VALID。
    if (!usable(channel) || !matchesDeliveredAttribution(channel, buyerId) ||
        channel.email_type === 'personal' || !z.email().safeParse(email).success ||
        !delivered.some(item => item.channel === 'email' && item.email_type !== 'personal' &&
          matchesDeliveredAttribution(item, buyerId) && text(item.value).toLowerCase() === email)) {
      checks.add('verifyEmail');
      continue;
    }
    candidates.push({
      kind: 'company_channel', contactRef: buyerId, contactPointId: null,
      email, name: '', title: '', nameDerivedPendingReview: false,
    });
  }
  return { candidates, checks };
}

async function pendingProjection(tx: Prisma.TransactionClient, delivery: Delivery) {
  const { workspaceId, qualificationEventId, leadId, contactRevision } = delivery;
  const outstanding = await tx.eventInbox.findMany({
    where: {
      workspaceId, aggregateId: leadId, projectionStatus: { in: ['PENDING', 'QUARANTINED'] },
      OR: [
        { type: 'LeadQualified', eventId: qualificationEventId },
        { type: 'LeadQualifiedContactsRefreshed' },
      ],
    },
    select: { projectionStatus: true, type: true, payload: true },
  });
  const relevant = outstanding.filter(event => {
    const payload = followupRecord(event.payload);
    if (event.type === 'LeadQualified' || !payload?.qualification_event_id) return true;
    return payload.qualification_event_id === qualificationEventId &&
      (typeof payload.revision !== 'number' || payload.revision > (contactRevision ?? 0));
  });
  if (relevant.some(event => event.projectionStatus === 'QUARANTINED')) return 'projectionFailed';
  return relevant.length ? 'received' : null;
}

export async function localDraftSource(
  tx: Prisma.TransactionClient, workspaceId: string, leadId: string, qualifiedLeadId: string, draftAuthor?: string,
) {
  const delivery = await tx.followupDelivery.findFirst({
    where: { workspaceId, leadId, qualifiedLeadId },
    include: draftAuthor ? {
      ...includeDelivery, touches: { ...includeDelivery.touches, where: { draft: { createdBy: draftAuthor } } },
    } : includeDelivery,
  });
  if (!delivery) return null;
  const issue = await pendingProjection(tx, delivery) ?? localIssue(delivery);
  return { delivery, issue };
}

type DeliveryOption = { id: string; icpId: string; createdAt: Date };
type BoundRecipient = {
  contactRef: string;
  contactPointId: string | null;
  email: string;
  deliveryId: string;
  engagementId: string;
  source?: DraftSource;
};

export function emptyHandoff(leadId: string, issue: string, options: DeliveryOption[] = []) {
  return {
    leadId, options, issue, candidates: [] as Candidate[], checks: [] as string[], selected: null,
    companyName: '', countryCode: '', sellerCompanyId: null, products: [] as string[], legacyOfferingIds: [] as string[],
    source: null, liveValidUntil: null, sanctionsStatus: null,
  };
}

export async function readDraftHandoff(
  prisma: PrismaService, engine: EngineHttp, tenant: OutreachTenant, leadId: string,
  requested: string | null, linksEnabled: boolean, crypto?: PiiCryptoService,
  bound?: BoundRecipient, audit?: AuditService, purpose: 'OUTREACH' | 'MANUAL_REPLY' = 'OUTREACH',
) {
  if (tenant.senderActor || tenant.role === 'admin') {
    return loadHandoff(prisma, engine, tenant, leadId, requested, linksEnabled, crypto, bound, audit, purpose);
  }
  requireDraftSession(tenant);
  if (!linksEnabled) return emptyHandoff(leadId, 'disabled');
  if (!crypto?.enabled) return emptyHandoff(leadId, 'checkFailed');
  try {
    const options: DeliveryOption[] = await engine.legacyDeliveryOptions(prisma, tenant, leadId);
    if (!options.length) return emptyHandoff(leadId, 'unreceived');
    const selected = requested ?? (options.length === 1 ? options[0].id : null);
    if (!selected) return emptyHandoff(leadId, 'choose', options);
    if (!options.some(option => option.id === selected)) return emptyHandoff(leadId, 'conflict', options);
    const result = await loadHandoff(prisma, engine, tenant, leadId, selected, linksEnabled, crypto,
      bound, audit, purpose, options);
    if (!result.selected) return result;
    const { engagementId, engagementVersion, deliveryId, contactRevision } = result.selected;
    // DNC and audit can outlive the scoped read. Discard the entire response on change.
    const current = await engine.legacyDeliveryOptions(prisma, tenant, leadId);
    if (!isDeepStrictEqual(current, options)) return emptyHandoff(leadId, 'conflict');
    const unchanged = await prisma.withWorkspace(tenant.workspaceId, async tx => {
      await assertLegacyDelivery(tx, tenant, leadId, selected, engagementId);
      const local = await localDraftSource(tx, tenant.workspaceId, leadId, selected, tenant.userId);
      return local && local.delivery.id === deliveryId && local.delivery.engagementId === engagementId &&
        local.delivery.engagement.version === engagementVersion && local.delivery.contactRevision === contactRevision &&
        (!local.issue || local.issue === result.issue) && ownerState(local.delivery, tenant.userId) === 'mine' &&
        (!result.source || (result.liveValidUntil && result.liveValidUntil.getTime() > Date.now() &&
          sameDraftSource(result.source, sourceIdentity(local.delivery, result.source.sellerCompanyId, result.source))));
    }, freshCustomerRead);
    return unchanged ? result : emptyHandoff(leadId, 'conflict');
  } catch (error) {
    if (error instanceof HttpException) {
      switch (error.getStatus()) {
        case 401: throw error;
        case 403: return emptyHandoff(leadId, 'admin');
        case 404: return emptyHandoff(leadId, 'unreceived');
        case 409: return emptyHandoff(leadId, 'conflict');
      }
    }
    return emptyHandoff(leadId, 'unavailable');
  }
}

async function loadHandoff(
  prisma: PrismaService, engine: EngineHttp, tenant: OutreachTenant, leadId: string,
  requested: string | null, linksEnabled: boolean, crypto: PiiCryptoService | undefined,
  bound: BoundRecipient | undefined, audit: AuditService | undefined, purpose: 'OUTREACH' | 'MANUAL_REPLY',
  assignedOptions?: DeliveryOption[],
) {
  const { workspaceId, userId, role } = tenant;
  const { options, selected, issue: localIssueCode } = await prisma.withWorkspace(workspaceId, async tx => {
    const options = assignedOptions ?? await tx.qualifiedLead.findMany({
      where: {
        workspaceId, leadId,
        ...(role === 'admin' ? {} : { OR: [
          { followupDelivery: null },
          { followupDelivery: { engagement: availableEngagementWhere(workspaceId, false) } },
        ] }),
      }, select: { id: true, createdAt: true, icpId: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const qualifiedLeadId = requested ?? (options.length === 1 ? options[0].id : null);
    if (!options.length) {
      if (role !== 'admin' && await tx.followupDelivery.findFirst({
        where: { workspaceId, leadId }, select: { id: true },
      })) return { options, selected: null, issue: 'unreceived' };
      const received = await tx.eventInbox.findMany({
        where: { workspaceId, aggregateId: leadId, type: { in: ['LeadQualified', 'LeadQualifiedContactsRefreshed'] } },
        select: { projectionStatus: true }, distinct: ['projectionStatus'],
      });
      const issue = received.some(event => event.projectionStatus === 'QUARANTINED')
        ? 'projectionFailed' : received.some(event => event.projectionStatus === 'APPLIED')
          ? 'unlinked' : received.length ? 'received' : 'unreceived';
      return { options, selected: null, issue };
    }
    if (!qualifiedLeadId) return { options, selected: null, issue: 'choose' };
    if (!options.some(row => row.id === qualifiedLeadId)) return { options, selected: null, issue: 'conflict' };
    const selected = await localDraftSource(tx, workspaceId, leadId, qualifiedLeadId, assignedOptions ? userId : undefined);
    if (assignedOptions && !selected) return { options: [], selected: null, issue: 'unreceived' };
    if (assignedOptions && selected) {
      await assertLegacyDelivery(tx, tenant, leadId, qualifiedLeadId, selected.delivery.engagementId);
      if (ownerState(selected.delivery, userId) !== 'mine') {
        return { options: [], selected: null, issue: 'unreceived' };
      }
    }
    return { options, selected, issue: selected ? selected.issue : 'unlinked' };
  }, assignedOptions ? freshCustomerRead : { isolationLevel: 'RepeatableRead' });

  const delivery = selected?.delivery;
  const queueVerification = !selected || selected.issue
    ? null
    : await verifyLeadHandoff(prisma, engine, tenant, leadId, crypto);
  if (assignedOptions && queueVerification && !queueVerification.confirmed) {
    return emptyHandoff(leadId, queueVerification.reason === 'not_found' ? 'unreceived' : 'notQualified');
  }
  const issue = localIssueCode ?? (selected && !queueVerification?.confirmed ? 'notQualified' : null);
  const plan = delivery?.contactPlans[0];
  const result = {
    leadId, options, issue: issue as string | null, candidates: [] as Candidate[], checks: [] as string[],
    selected: delivery ? {
      deliveryId: delivery.id, engagementId: delivery.engagementId, qualifiedLeadId: delivery.qualifiedLeadId,
      icpId: delivery.icpId, icpVersion: delivery.icpVersion, buyerCompanyId: delivery.engagement.buyerCompanyId,
      contactRevision: delivery.contactRevision, validUntil: delivery.validUntil, createdAt: delivery.createdAt,
      engagementVersion: delivery.engagement.version,
      ownerMembershipId: delivery.engagement.ownerMembershipId, ownerState: ownerState(delivery, userId),
      planStatus: plan?.status === 'available' && plan.validUntil && plan.validUntil.getTime() <= Date.now()
        ? 'expired' : plan?.status ?? null,
      missingReason: plan?.missingReason ?? null,
      recentDrafts: linksEnabled ? delivery.touches.map(touch => ({
        id: touch.draftId, batchId: touch.draft.batchId, status: touch.draft.status,
      })) : [],
      roles: (role !== 'admin' && !['mine', 'unassigned'].includes(ownerState(delivery, userId))) ? [] : [...new Set(rows(followupRecord(delivery.qualifiedLead.snapshot)?.contact_refs)
        .map(item => text(item.title) || text(item.department)).filter(Boolean))],
    } : null,
    companyName: '', countryCode: '', sellerCompanyId: null as string | null, products: [] as string[], legacyOfferingIds: [] as string[],
    source: null as DraftSource | null, liveValidUntil: null as Date | null, sanctionsStatus: null as string | null,
  };
  if (!delivery || issue === 'conflict' || (assignedOptions && issue)) return result;
  const [icp, pkg] = await Promise.all([
    readEngine(engine, tenant, '/icps/' + delivery.icpId),
    readEngine(engine, tenant, '/leads/' + delivery.leadId + '/package'),
  ]);
  const buyer = followupRecord(pkg?.company);
  const seller = followupUuid(icp?.companyId);
  if (!icp || !pkg) return { ...result, issue: issue ?? 'unavailable' };
  if (followupUuid(pkg.lead_id) !== delivery.leadId ||
      followupUuid(buyer?.canonical_company_id) !== delivery.engagement.buyerCompanyId ||
      followupUuid(icp.id) !== delivery.icpId || !seller ||
      (delivery.engagement.sellerCompanyId && delivery.engagement.sellerCompanyId !== seller)) {
    return { ...result, issue: 'conflict' };
  }
  result.companyName = text(buyer?.name);
  const country = text(buyer?.country).toUpperCase();
  result.countryCode = /^[A-Z]{2}$/.test(country) ? country : '';
  result.sellerCompanyId = seller;
  result.liveValidUntil = qualificationExpiry(pkg.valid_until);
  const liveVersion = z.int().positive().safeParse(icp.version);
  if (!liveVersion.success || !delivery.icpVersion || liveVersion.data < delivery.icpVersion ||
      icp.status === 'ARCHIVED' || icp.status === 'SUPERSEDED') {
    return { ...result, issue: issue ?? 'changedProfile' };
  }
  const response = await engine.call(tenant, 'GET', '/companies/' + seller + '/offerings',
    { timeoutMs: 5000, redirect: 'error' }).catch(() => null);
  if (response?.status !== 200) return { ...result, issue: issue ?? 'unavailable' };
  const profileUpdated = liveVersion.data !== delivery.icpVersion;
  const scope = sourceProducts(icp, rows(followupRecord(response.body)?.data), profileUpdated);
  result.products = scope?.products ?? [];
  if (issue) return result;
  if (!scope) return { ...result, issue: 'missingProducts' };
  if (!['QUALIFIED', 'CONTACTED', 'CONVERTED'].includes(String(pkg.status))) return { ...result, issue: 'notQualified' };
  const sanctionsStatus = String(followupRecord(pkg.sanctions)?.status ?? '').trim() || null;
  result.sanctionsStatus = sanctionsStatus;
  if (!['clear', 'cleared_false_positive'].includes(sanctionsStatus ?? '')) {
    return { ...result, issue: 'screening' };
  }
  if (!result.liveValidUntil) return { ...result, issue: 'missingExpiry' };
  if (result.liveValidUntil.getTime() <= Date.now()) return { ...result, issue: 'expired' };
  const canDraftAsAssignee =
    (role === 'admin' && !tenant.senderActor) ||
    !!assignedOptions;
  const canReadFullCompany = role === 'admin' && !tenant.senderActor;
  const contactRefs = rows(followupRecord(delivery.qualifiedLead.snapshot)?.contact_refs);
  const hasPeople = contactRefs.length > 0;
  const hasVerifiedPersonalContact = contactRefs.some(
    ref => Boolean(followupUuid(ref.contact_id)) && ref.has_verified_contact_point === true,
  );
  let company: Row | null = null;
  if (hasPeople && canReadFullCompany) {
    company = followupRecord((await readEngine(
      engine, tenant, '/canonical-companies/' + delivery.engagement.buyerCompanyId,
    ))?.company);
    if (company && (followupUuid(company.id) !== delivery.engagement.buyerCompanyId || company.status === 'SUPPRESSED')) {
      return { ...result, issue: 'conflict' };
    }
  }
  let { candidates, checks } = collectTargets(delivery, pkg, company, canReadFullCompany);
  if (!linksEnabled) return { ...result, checks: [...checks], issue: 'disabled' };
  if (!canDraftAsAssignee && !tenant.senderActor) return { ...result, issue: 'admin' };
  const source = sourceIdentity(delivery, seller, {
    ...scope.facts,
    ...(profileUpdated ? { productIcpVersion: liveVersion.data } : {}),
  });
  if (assignedOptions) {
    if (bound && (bound.deliveryId !== delivery.id || bound.engagementId !== delivery.engagementId ||
        (bound.source && !sameDraftSource(source, bound.source)))) return emptyHandoff(leadId, 'conflict');
    const target = {
      purpose: 'legacy.assigned-draft' as const, leadId,
      engagementId: delivery.engagementId, qualifiedLeadId: delivery.qualifiedLeadId,
    };
    if (bound?.contactPointId) {
      // Never offer a different address or a company fallback for an existing personal selection.
      candidates = [];
    } else if (bound || candidates.length) {
      if (bound && bound.contactRef !== delivery.engagement.buyerCompanyId) return emptyHandoff(leadId, 'conflict');
      const companyResult = await engine.employeeLeadRead(prisma, tenant, {
        ...target, action: 'company-check', ...(bound ? { expectedEmail: bound.email } : {}),
      }, crypto);
      if (!('companyChannels' in companyResult)) return emptyHandoff(leadId, 'unavailable');
      const allowedEmails = new Set<string>();
      for (const channel of companyResult.companyChannels) {
        if (channel.kind === 'email') allowedEmails.add(channel.value);
      }
      candidates = candidates.filter(item => (!bound || item.email === bound.email) && allowedEmails.has(item.email));
      if (bound && candidates.length !== 1) return emptyHandoff(leadId, 'conflict');
    }
    if (bound?.contactPointId || (!bound && hasVerifiedPersonalContact)) {
      if (bound && !contactRefs.some(ref => ref.contact_id === bound.contactRef &&
          ref.has_verified_contact_point === true)) return emptyHandoff(leadId, 'conflict');
      if (!audit || !crypto) return emptyHandoff(leadId, 'checkFailed');
      let auditFailed = false;
      await audit.record({
        realm: 'tenant', actorId: userId, workspaceId, target: delivery.id,
        action: 'followup.assigned_personal_email.request',
        detail: { leadId, engagementId: delivery.engagementId, action: bound ? 'verify' : 'candidates' },
      }, () => { auditFailed = true; });
      if (auditFailed) return emptyHandoff(leadId, 'checkFailed');
      const personal = await engine.employeeLeadRead(prisma, tenant, bound?.contactPointId
        ? { ...target, action: 'verify', contactId: bound.contactRef,
            contactPointId: bound.contactPointId, expectedEmail: bound.email }
        : { ...target, action: 'candidates' }, crypto);
      if (!('contacts' in personal)) return emptyHandoff(leadId, 'unavailable');
      if (bound && personal.contacts.length !== 1) return emptyHandoff(leadId, 'conflict');
      for (const point of personal.contacts) {
        const ref = contactRefs.find(row => followupUuid(row.contact_id) === point.contactId &&
          row.has_verified_contact_point === true);
        if (!ref || !followupUuid(point.contactPointId) || !z.email().safeParse(point.email).success ||
            isPrivacyNoticeMailbox(point.email.toLowerCase()) ||
            (bound && (point.contactId !== bound.contactRef || point.contactPointId !== bound.contactPointId ||
              point.email !== bound.email))) return emptyHandoff(leadId, 'conflict');
        candidates.push({
          kind: 'contact', contactRef: point.contactId, contactPointId: point.contactPointId,
          email: point.email, name: point.nameDerivedPendingReview ? '' : text(point.name),
          title: text(ref.title), nameDerivedPendingReview: point.nameDerivedPendingReview,
        });
      }
    }
  }
  result.checks = [...checks];
  if (tenant.senderActor && bound?.contactPointId) {
    const ref = contactRefs
      .find(row => row.contact_id === bound.contactRef && row.has_verified_contact_point === true);
    if (!ref || isPrivacyNoticeMailbox(bound.email)) return { ...result, issue: 'conflict' };
    const allowed = await new EngineOutreachDncChecker(engine).checkBoundRecipient(tenant, bound.email, {
      companyId: delivery.engagement.buyerCompanyId,
      contactId: bound.contactRef, contactPointId: bound.contactPointId,
      title: text(ref.title), department: text(ref.department),
    }).catch(() => false);
    if (!allowed) return { ...result, issue: 'checkFailed' };
    candidates.push({
      kind: 'contact', contactRef: bound.contactRef, contactPointId: bound.contactPointId, email: bound.email,
      name: '', title: text(ref.title), nameDerivedPendingReview: false,
    });
  }
  if (result.selected?.ownerState === 'inactive') return { ...result, issue: 'inactiveOwner' };
  if (!candidates.length) {
    if (canReadFullCompany && hasPeople && !company) {
      return { ...result, issue: 'unavailable' };
    }
    return { ...result, issue: 'noEmail' };
  }
  try {
    const blocked = await new EngineOutreachDncChecker(engine).check(tenant, candidates.map(item => item.email));
    result.candidates = await prisma.withWorkspace(workspaceId, async tx => {
      const consents = await tx.outreachConsent.findMany({
        where: { workspaceId, channel: 'email', contactRef: { in: candidates.map(item => item.contactRef) } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], distinct: ['contactRef'],
        select: { id: true, contactRef: true, status: true },
      });
      const byContact = new Map(consents.map(row => [row.contactRef, row]));
      const reviewHeld = await heldReviewDrafts(tx, workspaceId,
        candidates.map(item => ({ id: item.email, recipientEmail: item.email, companyName: result.companyName })), crypto);
      const available: typeof candidates = [];
      for (const item of candidates) {
        const consent = byContact.get(item.contactRef);
        if (blocked.has(item.email) || consent?.status === 'OPT_OUT' || reviewHeld.has(item.email)) continue;
        if (await localEmailSuppression(tx, workspaceId, crypto, item.email,
          { contactRef: item.contactRef, consentId: consent?.id ?? null }, purpose) === 'NO_LOCAL_MATCH') available.push(item);
      }
      return available;
    });
    if (result.candidates.length < candidates.length) result.checks.push('suppressed');
    if (!result.candidates.length) return { ...result, issue: 'suppressed' };
  } catch {
    return { ...result, issue: 'checkFailed' };
  }
  if (assignedOptions) {
    const personalCount = result.candidates.filter(item => item.kind === 'contact').length;
    if (personalCount > 0) {
      if (!audit) return emptyHandoff(leadId, 'checkFailed');
      let auditFailed = false;
      await audit.record({
        realm: 'tenant', actorId: userId, workspaceId, action: 'followup.assigned_personal_email.read',
        target: delivery.id, detail: {
          leadId, engagementId: delivery.engagementId, buyerCompanyId: delivery.engagement.buyerCompanyId,
          contactCandidateCount: personalCount,
        },
      }, () => { auditFailed = true; });
      if (auditFailed) return emptyHandoff(leadId, 'checkFailed');
    }
  }
  result.legacyOfferingIds = scope.legacyOfferingIds;
  result.source = source;
  return result;
}

// Re-read under the projection and recipient locks before committing the touch.
export async function currentDraftDelivery(
  tx: Prisma.TransactionClient, source: DraftSource, deliveryId: string, engagementId: string, contactRef: string,
) {
  const { workspaceId, leadId, qualifiedLeadId, sellerCompanyId } = source;
  const local = await localDraftSource(tx, workspaceId, leadId, qualifiedLeadId);
  if (!local || local.issue) return null;
  const delivery = local.delivery;
  if (delivery.id !== deliveryId || delivery.engagementId !== engagementId ||
      (delivery.engagement.sellerCompanyId && delivery.engagement.sellerCompanyId !== sellerCompanyId) ||
      ownerState(delivery, '') === 'inactive') return null;
  const expected = sourceIdentity(delivery, sellerCompanyId, source);
  if (!sameDraftSource(expected, source)) return null;
  const consent = await tx.outreachConsent.findFirst({
    where: { workspaceId, contactRef, channel: 'email' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { status: true },
  });
  return consent?.status === 'OPT_OUT' ? null : delivery;
}

export function sameDraftSource(expected: DraftSource, supplied: DraftSource) {
  return isDeepStrictEqual(expected, supplied);
}
