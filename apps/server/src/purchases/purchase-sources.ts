import type { PurchaseSource } from '@prisma/client';
import type { EngineHttp } from '../bff/engine-http.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { followupRecord, followupUuid, followupDeliveryInput } from '../followup/delivery-projection.js';
import { canonicalDigest } from '../followup/followup-outcome.service.js';
import { conflict, missing } from './purchase-command.js';
import type { Tx } from './purchase-scope.js';

type SourceInput = Pick<PurchaseSource, 'kind' | 'origin' | 'account' | 'externalId' |
  'revision' | 'summary' | 'occurredAt'> & Partial<Pick<PurchaseSource, 'deliveryId' | 'threadId'>>;

// All callers hold lockFollowupProjection. Revisions are never upserted over the
// original source. A later revision is separate until explicitly reviewed.
export async function ingestSource(tx: Tx, workspaceId: string, sellerCompanyId: string, input: SourceInput) {
  const { kind, origin, account, externalId, revision } = input;
  const digest = canonicalDigest({ ...input, occurredAt: input.occurredAt.toISOString() });
  const key = { workspaceId, origin, kind, account, externalId, revision };
  const existing = await tx.purchaseSource.findUnique({
    where: { workspaceId_origin_kind_account_externalId_revision: key },
  });
  if (existing) {
    if (existing.digest !== digest || existing.sellerCompanyId !== sellerCompanyId) {
      conflict('PURCHASE_SOURCE_CONFLICT', '同一来源版本已有不同内容，请核对原件或登记新修订');
    }
    return existing;
  }
  return tx.purchaseSource.create({ data: { ...input, workspaceId, sellerCompanyId, digest } });
}

export type SellerProof = { deliveryId: string; icpId: string; sellerId: string };

// Older follow-up records often do not have a seller. Resolve the actual ICP
// under the current user before taking the workspace lock, then compare the
// same immutable delivery in the write transaction. A missing profile is not
// evidence that this is the currently onboarded seller.
export async function readSellerProof(db: PrismaService, engine: EngineHttp, tenant: TenantRequestContext,
  key: { deliveryId?: string; sourceId?: string; commandId: string }): Promise<SellerProof | undefined> {
  const { workspaceId } = tenant;
  const delivery = await db.withWorkspace(workspaceId, async tx => {
    if (await tx.purchaseEvent.findUnique({
      where: { workspaceId_commandId: { workspaceId, commandId: key.commandId } }, select: { id: true },
    })) return;
    const id = key.deliveryId ?? (key.sourceId && (await tx.purchaseSource.findFirst({
      where: { id: key.sourceId, workspaceId }, select: { deliveryId: true },
    }))?.deliveryId);
    if (!id) return;
    return tx.followupDelivery.findFirst({ where: { workspaceId, id }, select: {
      id: true, icpId: true, engagement: { select: { sellerCompanyId: true } },
    } });
  });
  if (!delivery || delivery.engagement.sellerCompanyId) return;
  const response = await engine.call(tenant, 'GET', '/icps/' + delivery.icpId, {
    timeoutMs: 5000, redirect: 'error',
  }).catch(() => null);
  const profile = response?.status === 200 ? followupRecord(followupRecord(response.body)?.data) : null;
  const sellerId = followupUuid(profile?.companyId);
  if (!sellerId || followupUuid(profile?.id) !== delivery.icpId) return;
  return { deliveryId: delivery.id, icpId: delivery.icpId, sellerId };
}

async function deliverySource(tx: Tx, workspaceId: string, sellerCompanyId: string, deliveryId: string, proof?: SellerProof) {
  const delivery = await tx.followupDelivery.findFirst({
    where: { workspaceId, id: deliveryId }, include: { qualifiedLead: true, engagement: true },
  });
  if (!delivery) missing();
  const seller = delivery.engagement.sellerCompanyId ??
    (proof?.deliveryId === delivery.id && proof.icpId === delivery.icpId ? proof.sellerId : null);
  const basis = followupDeliveryInput(delivery.qualifiedLead);
  if (typeof basis === 'string' || basis.suppressed || basis.leadId !== delivery.leadId ||
      delivery.qualificationEventId !== delivery.qualifiedLead.eventId ||
      basis.buyerCompanyId !== delivery.engagement.buyerCompanyId || basis.icpId !== delivery.icpId ||
      basis.evidenceDigest !== delivery.evidenceDigest || basis.icpVersion !== delivery.icpVersion ||
      basis.contactRevision !== delivery.contactRevision || basis.snapshotVersion !== delivery.snapshotVersion ||
      seller !== sellerCompanyId) {
    conflict('PURCHASE_DELIVERY_CHANGED', '请核对原交付、卖家和停联状态');
  }
  return ingestSource(tx, workspaceId, sellerCompanyId, {
    kind: 'delivery', origin: 'delivery', account: 'engine', externalId: delivery.qualificationEventId,
    revision: 1, summary: 'LeadQualified', deliveryId, occurredAt: delivery.createdAt,
  });
}

export async function resolveSource(tx: Tx, workspaceId: string, sellerCompanyId: string,
  key: { sourceId?: string; deliveryId?: string }, proof?: SellerProof) {
  if (key.deliveryId) return deliverySource(tx, workspaceId, sellerCompanyId, key.deliveryId, proof);
  if (!key.sourceId) missing();
  const source = await tx.purchaseSource.findFirst({ where: { id: key.sourceId, workspaceId, sellerCompanyId } });
  if (!source) missing();
  if (source.deliveryId) return deliverySource(tx, workspaceId, sellerCompanyId, source.deliveryId, proof);
  return source;
}

export async function linkSource(tx: Tx, workspaceId: string, projectId: string, sourceId: string) {
  const key = { workspaceId, projectId, sourceId };
  const prior = await tx.purchaseLink.findUnique({ where: { workspaceId_projectId_sourceId: key } });
  if (prior?.active) conflict('PURCHASE_ALREADY_LINKED', '该来源已经关联');
  if (prior) await tx.purchaseLink.update({ where: { workspaceId_projectId_sourceId: key }, data: { active: true } });
  else await tx.purchaseLink.create({ data: key });
}
