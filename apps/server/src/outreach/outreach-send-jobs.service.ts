import { Injectable } from '@nestjs/common';
import { Prisma, type OutreachSendJob } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { recordServiceAudit, requireServiceActor, serviceActorIdentity, type FollowupServiceActor } from '../followup/service-principals.service.js';
import { PrismaService } from '../shared/prisma.service.js';

/** 同批草稿的同一次尝试只入队一次。 */
export function sendJobKey(batchId: string, draftId: string, stepNo = 1): string {
  return createHash('sha256').update(`${batchId}|${draftId}|${stepNo}`).digest('hex');
}

export type OutreachSendJobPurpose = 'ORDINARY' | 'MANUAL_REPLY';

export interface ClaimedSendJob {
  id: string;
  workspaceId: string;
  batchId: string;
  draftId: string;
  attempts: number;
  claimToken: string;
  purpose: OutreachSendJobPurpose;
  approvalId?: string | null;
  senderAuthorityVersion?: string;
  // Set synchronously on a definite denial so even a failed commit cannot
  // send this claim through the worker's ordinary retry path.
  denied?: 'OUTREACH_REAPPROVAL_REQUIRED' | 'MANUAL_REPLY_BLOCKED';
}

function unreservedClaims(workspaceId: string, jobs: readonly ClaimedSendJob[]) {
  const owned = jobs.map(job => Prisma.sql`(
    j.id = ${job.id}::uuid AND j.batch_id = ${job.batchId}::uuid AND j.draft_id = ${job.draftId}::uuid
    AND j.purpose = ${job.purpose} AND j.claim_token = ${job.claimToken}::uuid
    AND j.attempts = ${job.attempts}::int
    ${job.approvalId === undefined ? Prisma.empty : Prisma.sql`AND j.approval_id IS NOT DISTINCT FROM ${job.approvalId}::uuid`}
  )`);
  return Prisma.sql`
    WHERE j.workspace_id = ${workspaceId}::uuid AND j.state = 'CLAIMED'::"OutreachSendJobState"
      AND (${Prisma.join(owned, ' OR ')})
      AND NOT EXISTS (
        SELECT 1 FROM public.outreach_send s
        WHERE s.workspace_id = j.workspace_id
          AND s.batch_id = j.batch_id
          AND s.draft_id = j.draft_id
          AND (
            j.purpose = 'MANUAL_REPLY'
            OR s.approval_id IS NOT DISTINCT FROM j.approval_id
            OR s.delivery_state = 'UNCONFIRMED'::"OutreachDeliveryState"
            OR (s.status = 'FAILED'::"OutreachSendStatus" AND s.delivery_state IS NULL)
          )
      )
  `;
}

export async function failDeniedClaim(tx: Prisma.TransactionClient, job: ClaimedSendJob) {
  if (!job.denied) throw new Error('OUTREACH_DENIAL_REQUIRED');
  const updated = await tx.$executeRaw`
    UPDATE public.outreach_send_job j
    SET state = 'FAILED'::"OutreachSendJobState", claim_token = NULL, claimed_at = NULL,
        last_error = ${job.denied}, updated_at = (now() AT TIME ZONE 'UTC')
    ${unreservedClaims(job.workspaceId, [job])}
  `;
  return updated === 1;
}

export type MailBinding = Pick<OutreachSendJob, 'id' | 'approvalId' | 'senderApprovalId' | 'senderPrincipalId' | 'senderAuthorityVersion'>;

// The first authorization snapshot and the bind commit together, before any
// permit check. A new claim token, lease or process never resets the binding.
export async function bindMailSender(
  tx: Prisma.TransactionClient, actor: FollowupServiceActor<'outreach_send'>, claims: readonly ClaimedSendJob[],
) {
  const sender = await serviceActorIdentity(tx, actor, 'outreach_send');
  if (!sender.authorityVersion || !claims.length) throw new Error('MAIL_SENDER_BINDING_UNAVAILABLE');
  const rows = await tx.$queryRaw<MailBinding[]>`
    SELECT j.id, j.approval_id AS "approvalId", j.sender_approval_id AS "senderApprovalId",
           j.sender_principal_id AS "senderPrincipalId", j.sender_authority_version AS "senderAuthorityVersion"
    FROM public.outreach_send_job j
    ${unreservedClaims(actor.workspaceId, claims)}
    ORDER BY j.id FOR UPDATE OF j
  `;
  const byId = new Map(rows.map(row => [row.id, row]));
  const fresh: string[] = [];
  for (const claim of claims) {
    delete claim.denied;
    delete claim.senderAuthorityVersion;
    const row = byId.get(claim.id);
    if (!row) continue; // A missing claim may still need to reconcile an existing receipt.
    claim.approvalId = row.approvalId;
    const unbound = !row.senderPrincipalId && !row.senderAuthorityVersion;
    if (!row.approvalId || row.senderApprovalId !== row.approvalId ||
        (!unbound && (row.senderPrincipalId !== sender.id || row.senderAuthorityVersion !== sender.authorityVersion))) {
      claim.denied = claim.purpose === 'MANUAL_REPLY' ? 'MANUAL_REPLY_BLOCKED' : 'OUTREACH_REAPPROVAL_REQUIRED';
      if (!(await failDeniedClaim(tx, claim))) throw new Error('MAIL_SENDER_BINDING_CHANGED');
      continue;
    }
    if (unbound) fresh.push(row.id);
    claim.senderAuthorityVersion = sender.authorityVersion;
  }
  if (fresh.length) {
    const bound = await tx.outreachSendJob.updateMany({
      where: { workspaceId: actor.workspaceId, id: { in: fresh }, state: 'CLAIMED',
        senderPrincipalId: null, senderAuthorityVersion: null },
      data: { senderPrincipalId: sender.id, senderAuthorityVersion: sender.authorityVersion },
    });
    if (bound.count !== fresh.length) throw new Error('MAIL_SENDER_BINDING_CHANGED');
  }
  return sender.revision;
}

export function claimedSenderMatches(
  job: MailBinding, claim: ClaimedSendJob, principalId: string, approvalId: string,
) {
  return !!claim.senderAuthorityVersion && claim.approvalId === approvalId && job.approvalId === approvalId &&
    job.senderApprovalId === approvalId && job.senderPrincipalId === principalId &&
    job.senderAuthorityVersion === claim.senderAuthorityVersion;
}

// An administrator may take over a queued attempt only while its original
// worker authorization remains valid. Independent manual actions have none.
export async function inheritedSenderCurrent(
  tx: Prisma.TransactionClient, workspaceId: string, approvalId: string, job: MailBinding,
) {
  if (job.approvalId !== approvalId || job.senderApprovalId !== approvalId) return false;
  if (!job.senderPrincipalId && !job.senderAuthorityVersion) return true;
  if (!job.senderPrincipalId || !job.senderAuthorityVersion) return false;
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT p.id FROM public.followup_service_principal p
    JOIN public.workspace w ON w.id = p.workspace_id
    WHERE p.workspace_id = ${workspaceId}::uuid AND p.id = ${job.senderPrincipalId}::uuid
      AND p.job_code = 'outreach_send' AND p.enabled
      AND COALESCE(p.authority_version, p.id) = ${job.senderAuthorityVersion}::uuid
      AND w.status = 'ACTIVE' AND w.status_note IS DISTINCT FROM 'PURGED'
      AND NOT EXISTS (SELECT 1 FROM public.workspace_purge_receipt r WHERE r.workspace_id = w.id)
    FOR SHARE OF w
  `;
  return !!row;
}

/**
 * 发送 job 队列（P4-04，Postgres 队列，无外部依赖）。
 * 数据库隔离领取到期 PENDING 作业。后续更新使用首次拿到的 claim_token 校验归属。
 */
@Injectable()
export class OutreachSendJobsService {
  constructor(private readonly prisma: PrismaService) {}

  async recoverStaleClaims(now: Date, claimTtlSeconds: number, limit = 50): Promise<{ recovered: number; fencedFailed: number }> {
    const ttl = Math.max(30, Math.trunc(claimTtlSeconds));
    const rows = await this.prisma.$queryRaw<Array<{ recovered: number; fenced_failed: number }>>`
      SELECT recovered, fenced_failed
      FROM public.app_recover_stale_outreach_send_jobs(${now}, ${ttl}::integer, ${limit}::integer)
    `;
    return {
      recovered: rows[0]?.recovered ?? 0,
      fencedFailed: rows[0]?.fenced_failed ?? 0,
    };
  }

  async listUnreconciledManualReplyBatches(limit = 20): Promise<Array<{ workspaceId: string; batchId: string }>> {
    const cap = Math.min(100, Math.max(1, Math.trunc(limit)));
    const rows = await this.prisma.$queryRaw<Array<{ workspace_id: string; batch_id: string }>>`
      SELECT workspace_id, batch_id
      FROM public.app_list_unreconciled_manual_reply_batches(${cap}::integer)
    `;
    return rows.map((row) => ({ workspaceId: row.workspace_id, batchId: row.batch_id }));
  }

  async claim(
    limit: number,
    now: Date,
    purposes: readonly OutreachSendJobPurpose[] = ['ORDINARY', 'MANUAL_REPLY'],
  ): Promise<ClaimedSendJob[]> {
    const token = randomUUID();
    const purposeList = [...purposes];
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        workspace_id: string;
        batch_id: string;
        draft_id: string;
        attempts: number;
        purpose?: string;
      }>
    >`SELECT id, workspace_id, batch_id, draft_id, attempts, purpose
      FROM public.app_claim_outreach_send_jobs_v2(${limit}::integer, ${now}, ${token}::uuid, ${purposeList}::text[])`;
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      batchId: row.batch_id,
      draftId: row.draft_id,
      attempts: row.attempts,
      claimToken: token,
      purpose: row.purpose === 'MANUAL_REPLY' ? 'MANUAL_REPLY' : 'ORDINARY',
    }));
  }

  async markDone(workspaceId: string, jobs: ClaimedSendJob[]): Promise<number> {
    return this.updateClaims(workspaceId, jobs, { state: 'DONE', lastError: null });
  }

  async markFailed(workspaceId: string, jobs: ClaimedSendJob[], error: string): Promise<number> {
    return this.updateClaims(workspaceId, jobs, { state: 'FAILED', lastError: error.slice(0, 1000) });
  }

  async markCancelled(workspaceId: string, jobs: ClaimedSendJob[]): Promise<number> {
    return this.updateClaims(workspaceId, jobs, { state: 'CANCELLED' });
  }

  async reschedule(workspaceId: string, jobs: ClaimedSendJob[], nextAttemptAt: Date, error: string): Promise<number> {
    if (jobs.length === 0) return 0;
    const safeError = error.slice(0, 1000);
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      let count = 0;
      for (const job of jobs) {
        // 绝不把已经存在准发/发送台账的作业重排回 PENDING，防止租约过期或超时后重发。
        const updated = await tx.$executeRaw`
          UPDATE public.outreach_send_job j
          SET state = 'PENDING'::"OutreachSendJobState",
              claim_token = NULL,
              claimed_at = NULL,
              next_attempt_at = (${nextAttemptAt}::timestamptz AT TIME ZONE 'UTC'),
              last_error = ${safeError},
              updated_at = (now() AT TIME ZONE 'UTC')
          ${unreservedClaims(workspaceId, [job])}
        `;
        count += Number(updated);
      }
      return count;
    });
  }

  async pauseClaimed(
    workspaceId: string, batchId: string, jobs: ClaimedSendJob[], now: Date, reason: string,
    actor?: FollowupServiceActor<'outreach_send'>,
  ): Promise<number> {
    if (!jobs.length) return 0;
    return this.prisma.withWorkspace(workspaceId, async tx => {
      if (actor) await requireServiceActor(tx, actor, 'outreach_send');
      const paused = await tx.outreachSendJob.updateMany({
        where: { workspaceId, batchId, state: 'CLAIMED', OR: jobs.map(({ id, claimToken }) => ({ id, claimToken })) },
        data: { state: 'PENDING', claimToken: null, claimedAt: null,
          nextAttemptAt: new Date(now.getTime() + 3_600_000), attempts: { decrement: 1 }, lastError: reason },
      });
      if (actor && paused.count) await recordServiceAudit(tx, actor, 'outreach.send.paused', batchId, reason, { jobs: paused.count });
      return paused.count;
    });
  }

  private async updateClaims(
    workspaceId: string,
    jobs: ClaimedSendJob[],
    data: Prisma.OutreachSendJobUpdateManyMutationInput,
  ): Promise<number> {
    if (jobs.length === 0) return 0;
    const updated = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.outreachSendJob.updateMany({
        where: {
          workspaceId,
          state: 'CLAIMED',
          OR: jobs.map(({ id, claimToken }) => ({ id, claimToken })),
        },
        data: { ...data, claimToken: null },
      }),
    );
    return updated.count;
  }

  async listByBatch(workspaceId: string, batchId: string) {
    return this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.outreachSendJob.findMany({
        where: { workspaceId, batchId },
        orderBy: { createdAt: 'asc' },
      }),
    );
  }
}
