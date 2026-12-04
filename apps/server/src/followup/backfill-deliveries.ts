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
  if (sanctions === 'potential_match' || sanctions === 'confirmed_true_hit') return 'ineligible';
  if (!expiry || expiry <= new Date() ||
      (sanctions !== 'clear' && sanctions !== 'cleared_false_positive')) return 'unverified';
  return 'confirmed';
}

type ProjectionKey = Pick<QualifiedLead, 'id' | 'workspaceId' | 'eventId' | 'createdAt'>;
type ProjectionSource = 'appliedProjected' | 'legacyProjected' | null;
type DeliveryOutcome = Exclude<Awaited<ReturnType<typeof projectFollowupDelivery>>, 'unlinked'>;
type BackfillStep = { source: ProjectionSource } & ({ candidate: Candidate } | { outcome: DeliveryOutcome });
type Verification = { candidate: Candidate; qualification: Qualification };

async function reconcileDelivery(
  prisma: PrismaService, row: ProjectionKey, verified?: Verification,
): Promise<BackfillStep> {
  const { workspaceId, eventId, id } = row;
  return prisma.withWorkspace(workspaceId, async (tx) => {
    await lockFollowupProjection(tx, workspaceId);
    const workspace = await tx.workspace.findUnique({
      where: { id: workspaceId }, select: { status: true, statusNote: true },
    });
    if (!workspace || workspace.statusNote === 'PURGED') return { source: null, outcome: 'erased' };
    if (workspace.status !== 'ACTIVE') return { source: null, outcome: 'ineligible' };
    const current = await tx.qualifiedLead.findFirst({ where: { id, workspaceId, eventId } });
    if (!current) return { source: null, outcome: 'erased' };

    const receipt = await tx.eventInbox.findFirst({
      where: { workspaceId, eventId, type: 'LeadQualified' },
      select: { payload: true, projectionStatus: true },
    });
    if (!receipt) return { source: null, outcome: 'missingKeys' };
    if (receipt.projectionStatus !== 'APPLIED' && receipt.projectionStatus !== null) {
      return { source: null, outcome: 'conflicts' };
    }
    // Before projection_status existed, the qualified_lead row was the proof of a successful projection.
    const source = receipt.projectionStatus === null ? 'legacyProjected' : 'appliedProjected';
    if (followupRecord(receipt.payload)?.redacted === true) return { source, outcome: 'erased' };
    const candidate = followupDeliveryInput(current);
    if (typeof candidate === 'string') return { source, outcome: candidate };

    if (verified && (candidate.leadId !== verified.candidate.leadId ||
        candidate.buyerCompanyId !== verified.candidate.buyerCompanyId ||
        candidate.icpId !== verified.candidate.icpId ||
        candidate.snapshotVersion !== verified.candidate.snapshotVersion)) {
      return { source, outcome: 'conflicts' };
    }

    const qualification = verified?.qualification;
    const outcome = await projectFollowupDelivery(tx, current,
      qualification === 'confirmed' || qualification === 'unverified');
    if (outcome !== 'unlinked') return { source, outcome };
    if (qualification === 'ineligible' || qualification === 'conflicts') return { source, outcome: qualification };
    return { source, candidate };
  });
}

export function emptyFollowupBackfillCounts() {
  return {
    total: 0, appliedProjected: 0, legacyProjected: 0, legacyErasedReceipts: 0,
    linked: 0, erased: 0, missingKeys: 0, invalidExpiry: 0, conflicts: 0, ineligible: 0, linkedUnverified: 0,
  };
}

export async function backfillFollowupDeliveries(
  prisma: PrismaService, workspaceId: string, pageSize: number,
  verify: (candidate: Candidate) => Promise<Qualification>,
) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) throw new Error('INVALID_BACKFILL_PAGE_SIZE');
  const [coverage] = await prisma.withWorkspace(workspaceId, (tx) =>
    tx.$queryRaw<Array<{ erased: number; missing: number; legacyErased: number }>>`
      SELECT
        count(*) FILTER (WHERE e.payload->>'redacted' = 'true')::integer AS erased,
        count(*) FILTER (WHERE e.payload->>'redacted' IS DISTINCT FROM 'true')::integer AS missing,
        count(*) FILTER (WHERE e.projection_status IS NULL)::integer AS "legacyErased"
      FROM event_inbox e
      WHERE e.workspace_id = ${workspaceId}::uuid AND e.type = 'LeadQualified'
        AND (e.projection_status = 'APPLIED' OR (e.projection_status IS NULL AND e.payload->>'redacted' = 'true'))
        AND NOT EXISTS (
          SELECT 1 FROM qualified_lead q WHERE q.workspace_id = e.workspace_id AND q.event_id = e.event_id
        )
    `);
  const stats = emptyFollowupBackfillCounts();
  stats.total = coverage.erased + coverage.missing;
  stats.erased = coverage.erased;
  stats.legacyErasedReceipts = coverage.legacyErased;
  stats.missingKeys = coverage.missing;

  let cursor: ProjectionKey | null = null;
  for (;;) {
    const since: ProjectionKey | null = cursor;
    const page: ProjectionKey[] = await prisma.withWorkspace(workspaceId, (tx) =>
      tx.$queryRaw<ProjectionKey[]>`
        SELECT q.id, q.workspace_id AS "workspaceId", q.event_id AS "eventId", q.created_at AS "createdAt"
        FROM qualified_lead q
        WHERE q.workspace_id = ${workspaceId}::uuid
          AND (${since?.id ?? null}::uuid IS NULL OR (q.created_at, q.id) >
            (${since?.createdAt.toISOString() ?? null}::timestamptz AT TIME ZONE 'UTC', ${since?.id ?? null}::uuid))
        ORDER BY q.created_at, q.id LIMIT ${pageSize}
      `);
    if (!page.length) break;

    for (const row of page) {
      stats.total++;
      let result = await reconcileDelivery(prisma, row);
      if ('candidate' in result) {
        // Only unlinked, eligible rows reach the engine. The network read never holds the workspace fence.
        const candidate = result.candidate;
        const qualification = await verify(candidate);
        result = await reconcileDelivery(prisma, row, { candidate, qualification });
        if ('candidate' in result) throw new Error('FOLLOWUP_BACKFILL_VERIFICATION_INCOMPLETE');
        if (result.outcome === 'created' && qualification === 'unverified') stats.linkedUnverified++;
      }
      if (result.source) stats[result.source]++;
      stats[result.outcome === 'created' ? 'linked' : result.outcome]++;
    }
    cursor = page.at(-1)!;
  }
  return stats;
}
