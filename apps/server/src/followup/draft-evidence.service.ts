import { ConflictException, Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { EngineHttp } from '../bff/engine-http.js';
import { EngineTokenSigner } from '../service/engine-token.signer.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OutreachTenant } from '../outreach/outreach-consent.service.js';
import { followupRecord, followupUuid, qualificationExpiry } from './delivery-projection.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';

export interface FollowupDraftChoice {
  engagementId?: string;
  deliveryId?: string;
  contactId?: string;
  contactPointId?: string | null;
  companyChannelRef?: string;
}

type Selection = {
  engagementId: string;
  deliveryId: string;
  contactId: string | null;
  contactPointId: string | null;
  companyChannelRef: string | null;
};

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
    tenant: OutreachTenant, choice: FollowupDraftChoice, contactRef: string, email: string,
  ): Promise<Selection | null> {
    if (choice.deliveryId === undefined && choice.engagementId === undefined &&
        choice.contactId === undefined && choice.companyChannelRef === undefined) return null;
    const deliveryId = followupUuid(choice.deliveryId);
    const engagementId = followupUuid(choice.engagementId);
    if (!deliveryId || !engagementId || tenant.role !== 'admin' || !this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED) rejectLink();
    const keyring = this.crypto.requireKeyring();
    const delivery = await this.prisma.withWorkspace(tenant.workspaceId, tx => tx.followupDelivery.findFirst({
      where: { workspaceId: tenant.workspaceId, id: deliveryId, engagementId }, include: deliveryRelations,
    }));
    if (!delivery) rejectLink();
    const snapshot = checkedSnapshot(delivery);
    const pkg = await this.readPackage(delivery);
    if (choice.contactId === undefined) {
      const buyerId = delivery.engagement.buyerCompanyId;
      const value = `${buyerId}:email:${email}`;
      const purpose = 'followup.company_email';
      const allowed = computeAllPiiBlindIndexes(keyring, tenant.workspaceId, value, purpose);
      const companyChannelRef = choice.companyChannelRef ?? this.crypto.blindIndex(tenant.workspaceId, value, purpose);
      if (followupUuid(contactRef) !== buyerId || choice.contactPointId != null || !companyChannelRef ||
          !allowed.includes(companyChannelRef) ||
          !containsCompanyEmail(snapshot.company_channels, email) || !containsCompanyEmail(pkg.company_channels, email)) rejectLink();
      return { deliveryId, engagementId, contactId: null, contactPointId: null, companyChannelRef };
    }

    const contactId = followupUuid(choice.contactId);
    const contactPointId = followupUuid(choice.contactPointId);
    if (!contactId || !contactPointId || followupUuid(contactRef) !== contactId ||
        choice.companyChannelRef !== undefined || !hasDeliveredContact(snapshot, contactId)) rejectLink();
    const result = await this.engine.call(tenant, 'GET', `/canonical-companies/${delivery.engagement.buyerCompanyId}`, { timeoutMs: 5000 });
    const company = followupRecord(followupRecord(followupRecord(result.body)?.data)?.company);
    const contact = records(company?.contacts).find(row => followupUuid(row.id) === contactId);
    if (result.status !== 200 || followupUuid(company?.id) !== delivery.engagement.buyerCompanyId ||
        !records(contact?.contactPoints).some(point => followupUuid(point.id) === contactPointId &&
          point.type === 'email' && point.status === 'VALID' && emailValue(point.value) === email)) rejectLink();
    return { deliveryId, engagementId, contactId, contactPointId, companyChannelRef: null };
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

  async verifySend(workspaceId: string, draftId: string, email: string): Promise<string | null> {
    const touch = await this.prisma.withWorkspace(workspaceId, tx => tx.followupTouch.findUnique({
      where: { workspaceId_draftId: { workspaceId, draftId } },
      include: { delivery: { include: deliveryRelations } },
    }));
    if (!touch) return null;
    if (!this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED) rejectLink();
    this.requireCurrentLink(touch, email);
    const pkg = await this.readPackage(touch.delivery);
    if (touch.companyChannelRef && !containsCompanyEmail(pkg.company_channels, email)) rejectLink();
    return touch.id;
  }

  requireCurrentLink(selection: Selection & { delivery: ProjectedDelivery }, email: string) {
    const snapshot = checkedSnapshot(selection.delivery);
    if (selection.contactId ? !hasDeliveredContact(snapshot, selection.contactId)
      : !containsCompanyEmail(snapshot.company_channels, email)) rejectLink();
  }

  async bindDraft(tx: Prisma.TransactionClient, workspaceId: string, draftId: string, selection: Selection, email: string) {
    const delivery = await tx.followupDelivery.findFirst({
      where: { workspaceId, id: selection.deliveryId, engagementId: selection.engagementId }, include: deliveryRelations,
    });
    if (!delivery) rejectLink();
    this.requireCurrentLink({ ...selection, delivery }, email);
    await tx.followupTouch.create({ data: { workspaceId, draftId, ...selection, operationKey: draftId } });
  }
}
