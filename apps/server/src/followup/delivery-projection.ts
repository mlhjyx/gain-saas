import type { Prisma, QualifiedLead } from '@prisma/client';
import { z } from 'zod';
import { previouslyErasedRefs } from '../service/qualified-contact-refresh.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function followupUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null;
}

export function followupRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function version(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2_147_483_647
    ? value : null;
}

const qualificationExpirySchema = z.iso.datetime({ offset: true });

export function qualificationExpiry(value: unknown): Date | null {
  const parsed = qualificationExpirySchema.safeParse(value);
  return parsed.success ? new Date(parsed.data) : null;
}

/** The same fence is used by qualification, refresh, Art.17, purge and backfill. */
export async function lockFollowupProjection(tx: Prisma.TransactionClient, workspaceId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('qualified-contact-projection'), hashtext(${workspaceId.toLowerCase()}))`;
}

type Exclusion = 'erased' | 'missingKeys' | 'invalidExpiry' | 'conflicts' | 'ineligible';

export function followupDeliveryInput(row: QualifiedLead) {
  const snapshot = followupRecord(row.snapshot);
  if (snapshot?.redacted === true) return 'erased' as const;

  const snapshotWorkspaceId = followupUuid(snapshot?.workspace_id);
  const snapshotLeadId = followupUuid(snapshot?.lead_id);
  const snapshotIcpId = followupUuid(snapshot?.icp_id);
  const leadId = followupUuid(row.leadId);
  const icpId = row.icpId === null ? snapshotIcpId : followupUuid(row.icpId);
  const buyerCompanyId = followupUuid(followupRecord(snapshot?.company_ref)?.canonical_company_id);
  const snapshotVersion = snapshot?.snapshot_version;
  if (!snapshot || !snapshotWorkspaceId || !snapshotLeadId || !snapshotIcpId ||
      !leadId || !icpId || !buyerCompanyId || !followupUuid(row.eventId) ||
      (snapshotVersion !== 1 && snapshotVersion !== 2)) return 'missingKeys' as const;

  if (snapshotWorkspaceId !== row.workspaceId || snapshotLeadId !== leadId || snapshotIcpId !== icpId) {
    return 'conflicts' as const;
  }

  const validUntil = qualificationExpiry(snapshot.valid_until);
  if (snapshot.valid_until != null && validUntil === null) return 'invalidExpiry' as const;

  const { evidence_digest, candidate_batch_ref } = snapshot;
  return {
    buyerCompanyId,
    leadId,
    icpId,
    icpVersion: version(snapshot.icp_version),
    snapshotVersion,
    contactRevision: version(snapshot.contact_refresh_revision),
    evidenceDigest: typeof evidence_digest === 'string' && /^[a-f0-9]{64}$/.test(evidence_digest)
      ? evidence_digest : null,
    candidateBatchRef: typeof candidate_batch_ref === 'string' && /^qualify:[\w:-]{1,140}$/.test(candidate_batch_ref)
      ? candidate_batch_ref : null,
    validUntil,
    suppressed: snapshot.suppression_state === 'suppressed',
  };
}

export async function advanceDeliveryContactRevision(
  tx: Prisma.TransactionClient, workspaceId: string, qualifiedLeadId: string, revision: number,
) {
  if (version(revision) === null) return;
  await tx.followupDelivery.updateMany({
    where: { workspaceId, qualifiedLeadId, OR: [{ contactRevision: null }, { contactRevision: { lt: revision } }] },
    data: { contactRevision: revision },
  });
}

/** Caller holds the workspace fence and has verified that a successful qualification exists. */
export async function projectFollowupDelivery(
  tx: Prisma.TransactionClient, row: QualifiedLead, createIfMissing = true,
): Promise<'linked' | 'created' | 'unlinked' | Exclusion> {
  const input = followupDeliveryInput(row);
  if (typeof input === 'string') return input;
  const { buyerCompanyId, suppressed, ...delivery } = input;
  const workspaceId = row.workspaceId;
  const erased = await previouslyErasedRefs(tx, workspaceId, [buyerCompanyId]);
  if (erased.size) return 'erased';

  const existing = await tx.followupDelivery.findUnique({
    where: { workspaceId_qualificationEventId: { workspaceId, qualificationEventId: row.eventId } },
    include: { engagement: { select: { buyerCompanyId: true } } },
  });
  if (existing) {
    if (existing.qualifiedLeadId !== row.id || existing.leadId !== delivery.leadId ||
        existing.icpId !== delivery.icpId || existing.engagement.buyerCompanyId !== buyerCompanyId ||
        existing.snapshotVersion !== delivery.snapshotVersion || existing.icpVersion !== delivery.icpVersion ||
        existing.evidenceDigest !== delivery.evidenceDigest || existing.candidateBatchRef !== delivery.candidateBatchRef ||
        existing.validUntil?.getTime() !== delivery.validUntil?.getTime()) {
      return 'conflicts';
    }
    if (delivery.contactRevision !== null) {
      await advanceDeliveryContactRevision(tx, workspaceId, row.id, delivery.contactRevision);
    }
    return 'linked';
  }

  if (suppressed) return 'ineligible';
  if (!createIfMissing) return 'unlinked';

  const identity = { workspaceId, buyerCompanyId, productLineId: delivery.icpId };
  // We never upsert mutable state: a later delivery must leave ownership and status intact.
  await tx.followupEngagement.createMany({ data: identity, skipDuplicates: true });
  const engagement = await tx.followupEngagement.findUniqueOrThrow({
    where: { workspaceId_buyerCompanyId_productLineId: identity }, select: { id: true },
  });
  const linked = await tx.followupDelivery.create({
    data: {
      ...delivery, workspaceId, engagementId: engagement.id, qualifiedLeadId: row.id,
      qualificationEventId: row.eventId, createdAt: row.createdAt,
    },
    select: { id: true },
  });
  await tx.followupContactPlanRef.create({
    data: {
      workspaceId, deliveryId: linked.id, sourceEventId: row.eventId, revision: 0,
      status: 'pending_upstream', missingReason: 'upstream_contract_unavailable',
    },
  });
  return 'created';
}

export async function eraseFollowupCompany(
  tx: Prisma.TransactionClient, workspaceId: string, buyerCompanyId: string,
): Promise<number> {
  const engagement = { workspaceId, buyerCompanyId };
  const plans = await tx.followupContactPlanRef.deleteMany({ where: { workspaceId, delivery: { engagement } } });
  const deliveries = await tx.followupDelivery.deleteMany({ where: { workspaceId, engagement } });
  const engagements = await tx.followupEngagement.deleteMany({ where: engagement });
  return plans.count + deliveries.count + engagements.count;
}
