import type { QualifiedLead } from '@prisma/client';
import type { PrismaService } from '../shared/prisma.service.js';
import {
  followupDeliveryInput, followupRecord, followupUuid, lockFollowupProjection,
  projectFollowupDelivery, qualificationExpiry,
} from './delivery-projection.js';

type Candidate = Exclude<ReturnType<typeof followupDeliveryInput>, string>;
type Qualification = 'confirmed' | 'ineligible' | 'unverified' | 'conflicts';

export function liveQualification(status: number, body: unknown, candidate: Candidate): Qualification {
  if (status === 404) return 'ineligible';
  if (status === 409 &&
      followupRecord(followupRecord(body)?.error)?.code === 'SYNTHETIC_PROVENANCE_QUARANTINED') return 'ineligible';
  if (status !== 200) return 'unverified';

  const pkg = followupRecord(followupRecord(body)?.data);
  if (!pkg || typeof pkg.status !== 'string') return 'unverified';
  const lead = followupUuid(pkg.lead_id);
  const company = followupUuid(followupRecord(pkg.company)?.canonical_company_id);
  if (!lead || !company) return 'unverified';
  if (lead !== candidate.leadId || company !== candidate.buyerCompanyId) return 'conflicts';
  if (!['QUALIFIED', 'CONTACTED', 'CONVERTED'].includes(pkg.status)) return 'ineligible';

  const expiry = qualificationExpiry(pkg.valid_until);
  const sanctions = followupRecord(pkg.sanctions)?.status;
  if ((expiry && expiry <= new Date()) || sanctions === 'potential_match' ||
      sanctions === 'confirmed_true_hit') return 'ineligible';
  if (!expiry || sanctions !== 'clear' && sanctions !== 'cleared_false_positive') return 'unverified';
  return 'confirmed';
}

export async function backfillFollowupDeliveries(
  prisma: PrismaService, workspaceId: string, pageSize: number,
  verify: (candidate: Candidate) => Promise<Qualification>,
) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) throw new Error('INVALID_BACKFILL_PAGE_SIZE');
  const [coverage] = await prisma.withWorkspace(workspaceId, (tx) =>
    tx.$queryRaw<Array<{ erased: number; missing: number }>>`
      SELECT
        count(*) FILTER (WHERE e.payload->>'redacted' = 'true')::integer AS erased,
        count(*) FILTER (WHERE e.payload->>'redacted' IS DISTINCT FROM 'true')::integer AS missing
      FROM event_inbox e
      WHERE e.workspace_id = ${workspaceId}::uuid AND e.type = 'LeadQualified' AND e.projection_status = 'APPLIED'
        AND NOT EXISTS (
          SELECT 1 FROM qualified_lead q WHERE q.workspace_id = e.workspace_id AND q.event_id = e.event_id
        )
    `);
  const stats = {
    total: coverage.erased + coverage.missing, linked: 0, erased: coverage.erased,
    missingKeys: coverage.missing, conflicts: 0, ineligible: 0, linkedUnverified: 0,
  };
  let cursor: Pick<QualifiedLead, 'createdAt' | 'id'> | null = null;
  for (;;) {
    const since = cursor;
    const page: QualifiedLead[] = await prisma.withWorkspace(workspaceId, (tx) =>
      tx.$queryRaw<QualifiedLead[]>`
        SELECT q.id, q.workspace_id AS "workspaceId", q.event_id AS "eventId",
          q.lead_id AS "leadId", q.icp_id AS "icpId", q.created_at AS "createdAt", q.snapshot
        FROM qualified_lead q
        JOIN event_inbox e ON (q.workspace_id, q.event_id) = (e.workspace_id, e.event_id)
        WHERE q.workspace_id = ${workspaceId}::uuid AND e.type = 'LeadQualified' AND e.projection_status = 'APPLIED'
          AND (${since?.id ?? null}::uuid IS NULL OR (q.created_at, q.id) > (${since?.createdAt ?? null}::timestamp, ${since?.id ?? null}::uuid))
        ORDER BY q.created_at, q.id LIMIT ${pageSize}
      `);
    if (!page.length) break;
    for (const row of page) {
      stats.total++;
      const input = followupDeliveryInput(row);
      if (typeof input === 'string') {
        stats[input]++;
        continue;
      }
      // The network read occurs outside the workspace lock and database transaction.
      const qualification = await verify(input);
      if (qualification === 'ineligible' || qualification === 'conflicts') {
        stats[qualification]++;
        continue;
      }

      const result = await prisma.withWorkspace(workspaceId, async (tx) => {
        await lockFollowupProjection(tx, workspaceId);
        const workspace = await tx.workspace.findUnique({
          where: { id: workspaceId }, select: { status: true, statusNote: true },
        });
        if (!workspace || workspace.statusNote === 'PURGED') return 'erased';
        if (workspace.status !== 'ACTIVE') return 'ineligible';
        const current = await tx.qualifiedLead.findFirst({
          where: { id: row.id, workspaceId, eventId: row.eventId },
        });
        if (!current) return 'erased';
        const receipt = await tx.eventInbox.findFirst({
          where: { workspaceId, eventId: row.eventId, type: 'LeadQualified', projectionStatus: 'APPLIED' },
          select: { payload: true },
        });
        if (!receipt) return 'missingKeys';
        if (followupRecord(receipt.payload)?.redacted === true) return 'erased';
        const latest = followupDeliveryInput(current);
        if (typeof latest === 'string') return latest;
        if (latest.leadId !== input.leadId || latest.buyerCompanyId !== input.buyerCompanyId ||
            latest.icpId !== input.icpId || latest.snapshotVersion !== input.snapshotVersion) return 'conflicts';
        return projectFollowupDelivery(tx, current);
      });
      stats[result]++;
      if (result === 'linked' && qualification === 'unverified') stats.linkedUnverified++;
    }
    cursor = page.at(-1)!;
  }
  return stats;
}
