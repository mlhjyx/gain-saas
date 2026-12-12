import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EngineHttp } from '../bff/engine-http.js';
import { EngineTokenSigner } from '../service/engine-token.signer.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OutreachTenant } from '../outreach/outreach-consent.service.js';
import { followupRecord, followupUuid, qualificationExpiry } from './delivery-projection.js';
import { draftSourceSchema, readDraftHandoff, sameDraftSource, currentDraftDelivery, type DraftSource } from './draft-source.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';

export interface FollowupDraftChoice {
  origin?: 'manual' | 'delivery';
  source?: DraftSource;
  engagementId?: string;
  deliveryId?: string;
  contactId?: string;
  contactPointId?: string | null;
  companyChannelRef?: string;
}

type DraftChoice = FollowupDraftChoice & {
  companyName?: string | null;
  countryCode?: string | null;
  attachments?: readonly { documentId: string }[];
};

type Selection = {
  engagementId: string;
  deliveryId: string;
  contactId: string | null;
  contactPointId: string | null;
  companyChannelRef: string | null;
};

export type VerifiedSelection = Selection & {
  source: DraftSource;
  liveValidUntil: Date;
  legacyOfferingIds: string[];
  email: string;
};

export function isSourcedDraft(choice: FollowupDraftChoice) {
  return choice.origin === 'delivery' || choice.source !== undefined ||
    choice.deliveryId !== undefined || choice.engagementId !== undefined ||
    choice.contactId !== undefined || choice.companyChannelRef !== undefined;
}

type ProjectedDelivery = Prisma.FollowupDeliveryGetPayload<{
  include: { engagement: { select: { buyerCompanyId: true } }; qualifiedLead: { select: { snapshot: true } } };
}>;

function rejectLink(): never {
  throw new ConflictException({ error: { code: 'FOLLOWUP_DELIVERY_NOT_VERIFIED', message: '无法确认交付与收件地址的归属或有效期' } });
}

function records(value: unknown) {
  return Array.isArray(value) ? value.flatMap(item => {
    const record = followupRecord(item);
    return record ? [record] : [];
  }) : [];
}

function emailValue(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function containsCompanyEmail(value: unknown, email: string): boolean {
  return records(value).some(channel => channel.channel === 'email' &&
    channel.status === 'VALID' && emailValue(channel.value) === email);
}

function hasDeliveredContact(snapshot: Record<string, unknown>, id: string): boolean {
  return records(snapshot.contact_refs).some(ref => followupUuid(ref.contact_id) === id &&
    ref.has_verified_contact_point === true);
}

function checkedSnapshot(delivery: ProjectedDelivery) {
  const snapshot = followupRecord(delivery.qualifiedLead.snapshot);
  if (!snapshot || snapshot.redacted === true || snapshot.suppression_state === 'suppressed' ||
      !delivery.validUntil || delivery.validUntil.getTime() <= Date.now()) rejectLink();
  return snapshot;
}

const deliveryRelations = {
  engagement: { select: { buyerCompanyId: true } }, qualifiedLead: { select: { snapshot: true } },
} as const;

@Injectable()
export class FollowupDraftEvidenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engine: EngineHttp,
    private readonly signer: EngineTokenSigner,
    private readonly crypto: PiiCryptoService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async select(
    tenant: OutreachTenant, choice: DraftChoice, contactRef: string, email: string,
  ): Promise<VerifiedSelection> {
    if (!choice.source) rejectLink();
    return this.verifySelection(tenant, choice, contactRef, email);
  }

  private async verifySelection(
    tenant: OutreachTenant, choice: DraftChoice, contactRef: string, email: string,
    legacyDelivery?: ProjectedDelivery,
  ): Promise<VerifiedSelection> {
    const original = choice.source ?? legacyDelivery;
    const deliveryId = followupUuid(choice.deliveryId);
    const engagementId = followupUuid(choice.engagementId);
    if (!original || !deliveryId || !engagementId || choice.origin !== 'delivery' ||
        original.workspaceId !== tenant.workspaceId || tenant.role !== 'admin' ||
        !this.config.FOLLOWUP_ENGAGEMENTS_ENABLED || !this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED) rejectLink();
    const keyring = this.crypto.requireKeyring();
    const current = await readDraftHandoff(this.prisma, this.engine, tenant,
      original.leadId, original.qualifiedLeadId, this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED);
    const source = current.source;
    if (!source || !current.selected || !current.liveValidUntil || current.issue ||
        current.selected.deliveryId !== deliveryId || current.selected.engagementId !== engagementId ||
        (choice.source && !sameDraftSource(source, choice.source)) ||
        (choice.countryCode?.trim().toUpperCase() ?? '') !== current.countryCode ||
        (choice.companyName?.trim() ?? '') !== current.companyName) rejectLink();
    const target = current.candidates.find(item => item.contactRef === followupUuid(contactRef) &&
      item.contactPointId === (choice.contactPointId ?? null) && item.email === email);
    if (!target) rejectLink();
    if (choice.attachments?.length) {
      const result = await this.engine.call(tenant, 'GET', '/companies/' + source.sellerCompanyId + '/seller-documents',
        { timeoutMs: 5000, redirect: 'error' }).catch(() => null);
      const docs = records(followupRecord(result?.body)?.data);
      if (result?.status !== 200 || !choice.attachments.every(attachment =>
        docs.some(doc => doc.id === attachment.documentId && String(doc.status).toLowerCase() === 'ready'))) rejectLink();
    }
    const verified = { deliveryId, engagementId, source, legacyOfferingIds: current.legacyOfferingIds, liveValidUntil: current.liveValidUntil, email };
    if (target.kind === 'company_channel') {
      if (choice.contactId !== undefined || choice.contactPointId != null) rejectLink();
      const value = source.buyerCompanyId + ':email:' + email;
      const purpose = 'followup.company_email';
      const allowed = computeAllPiiBlindIndexes(keyring, tenant.workspaceId, value, purpose);
      const companyChannelRef = choice.companyChannelRef ?? this.crypto.blindIndex(tenant.workspaceId, value, purpose);
      if (!companyChannelRef || !allowed.includes(companyChannelRef)) rejectLink();
      return { ...verified, contactId: null, contactPointId: null, companyChannelRef };
    }
    if (!target.contactPointId || followupUuid(choice.contactId) !== target.contactRef ||
        choice.companyChannelRef !== undefined) rejectLink();
    return { ...verified, contactId: target.contactRef, contactPointId: target.contactPointId, companyChannelRef: null };
  }

  /** Package read uses the existing scoped service identity, including in the sender worker. */
  private async readPackage(delivery: ProjectedDelivery): Promise<Record<string, unknown>> {
    try {
      const token = await this.signer.mint({
        subjectId: 'saas-event-consumer', workspaceId: delivery.workspaceId, roles: ['saas-event-consumer'],
      });
      const response = await fetch(new URL(`/api/v1/leads/${delivery.leadId}/package`, this.config.ENGINE_ORIGIN), {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000), redirect: 'error',
      });
      const pkg = followupRecord(followupRecord(await response.json())?.data);
      const expiry = qualificationExpiry(pkg?.valid_until);
      const sanctions = followupRecord(pkg?.sanctions)?.status;
      if (response.ok && pkg && followupUuid(pkg.lead_id) === delivery.leadId &&
          followupUuid(followupRecord(pkg.company)?.canonical_company_id) === delivery.engagement.buyerCompanyId &&
          ['QUALIFIED', 'CONTACTED', 'CONVERTED'].includes(String(pkg.status)) &&
          (sanctions === 'clear' || sanctions === 'cleared_false_positive') && expiry && expiry.getTime() > Date.now()) {
        return pkg;
      }
    } catch {
      // Do not carry upstream payloads or addresses into user-visible errors.
    }
    return rejectLink();
  }

  async verifySend(
    workspaceId: string,
    draftId: string,
    email: string,
    context: {
      tenant: OutreachTenant;
      batchId: string;
      draft: { contactRef: string; contactPointId?: string | null; companyName?: string | null; countryCode?: string | null };
    },
  ): Promise<(VerifiedSelection & { touchId: string }) | null> {
    const { tenant, batchId, draft } = context;
    if (tenant.workspaceId !== workspaceId) rejectLink();
    const { touch, proof, legacy } = await this.prisma.withWorkspace(workspaceId, async tx => {
      const touch = await tx.followupTouch.findUnique({
        where: { workspaceId_draftId: { workspaceId, draftId } },
        include: { delivery: { include: deliveryRelations } },
      });
      // A deleted delivery can cascade to its touch. The immutable draft event
      // keeps this from silently turning a sourced message into a manual one.
      const proof = await tx.outreachBatchEvent.findFirst({
        where: {
          workspaceId, batchId, type: { in: ['DRAFT_ADDED', 'DRAFT_EDITED'] },
          AND: [
            { detail: { path: ['draftId'], equals: draftId } },
            { detail: { path: ['source'], not: Prisma.AnyNull } },
          ],
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { detail: true },
      });
      // Before source snapshots were recorded, DRAFT_ADDED contained exactly
      // these two identifiers. Missing events and partial proofs cannot qualify.
      const legacy = touch && !proof ? await tx.outreachBatchEvent.findFirst({
        where: { workspaceId, batchId, type: 'DRAFT_ADDED', detail: { path: ['draftId'], equals: draftId } },
        select: { detail: true },
      }) : null;
      return { touch, proof, legacy };
    });
    if (!touch && !proof) return null;
    const detail = followupRecord(proof?.detail ?? legacy?.detail);
    if (!touch || !detail || detail.draftId !== draftId || detail.contactRef !== draft.contactRef ||
        (!touch.contactId && !touch.companyChannelRef) ||
        touch.contactPointId !== (draft.contactPointId ?? null) ||
        touch.delivery.id !== touch.deliveryId || touch.delivery.engagementId !== touch.engagementId) rejectLink();
    let source: DraftSource | undefined;
    if (proof) {
      const parsed = draftSourceSchema.safeParse(detail.source);
      if (!parsed.success || detail.deliveryId !== touch.deliveryId || detail.engagementId !== touch.engagementId) rejectLink();
      source = parsed.data;
    } else if (Object.keys(detail).length !== 2 || touch.operationKey !== draftId ||
        touch.origin !== 'seller_draft' || touch.channel !== 'email') rejectLink();
    this.requireCurrentLink(touch, email);
    // Reuse the creation-time validation against the current seller, product
    // revision, buyer, person, point and address. Never auto-substitute a target.
    const verified = await this.verifySelection(tenant, {
      origin: 'delivery', source, deliveryId: touch.deliveryId,
      engagementId: touch.engagementId, contactPointId: touch.contactPointId,
      contactId: touch.contactId ?? undefined, companyChannelRef: touch.companyChannelRef ?? undefined,
      companyName: draft.companyName, countryCode: draft.countryCode,
    }, draft.contactRef, email, touch.delivery);
    const pkg = await this.readPackage(touch.delivery);
    if (touch.companyChannelRef && !containsCompanyEmail(pkg.company_channels, email)) rejectLink();
    return { ...verified, touchId: touch.id };
  }

  requireCurrentLink(selection: Selection & { delivery: ProjectedDelivery }, email: string) {
    const snapshot = checkedSnapshot(selection.delivery);
    if (selection.contactId ? !hasDeliveredContact(snapshot, selection.contactId)
      : !containsCompanyEmail(snapshot.company_channels, email)) rejectLink();
  }

  async recheckDraft(tx: Prisma.TransactionClient, workspaceId: string, selection: VerifiedSelection) {
    const { source, deliveryId, engagementId, contactId, liveValidUntil } = selection;
    if (source.workspaceId !== workspaceId || liveValidUntil.getTime() <= Date.now()) rejectLink();
    const delivery = await currentDraftDelivery(tx, source, deliveryId, engagementId, contactId ?? source.buyerCompanyId);
    if (!delivery) rejectLink();
    this.requireCurrentLink({ ...selection, delivery }, selection.email);
  }

  async bindDraft(tx: Prisma.TransactionClient, workspaceId: string, draftId: string, selection: VerifiedSelection) {
    await this.recheckDraft(tx, workspaceId, selection);
    const { deliveryId, engagementId, contactId, contactPointId, companyChannelRef } = selection;
    await tx.followupTouch.create({ data: {
      workspaceId, draftId, deliveryId, engagementId, contactId, contactPointId, companyChannelRef, operationKey: draftId,
    } });
  }
}
