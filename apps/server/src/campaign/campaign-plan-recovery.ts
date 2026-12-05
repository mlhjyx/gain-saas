import { Logger } from '@nestjs/common';
import { Prisma, type EventProjectionStatus } from '@prisma/client';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import type { PrismaService } from '../shared/prisma.service.js';

export const PLANNER_CALLBACK_OVERDUE = 'PLANNER_CALLBACK_OVERDUE';
export const PLANNER_RECOVERY_NOTIFICATION = 'CampaignPlannerCallbackOverdue';
export const PLANNER_RECOVERY_INTERVAL_MS = 5 * 60_000;

const ACTOR = 'service:campaign-plan-recovery';
const CALLBACK_REJECTED = 'CAMPAIGN_PLAN_CALLBACK_REJECTED';
const MAX_JOBS_PER_WORKSPACE = 25;
const DEFAULT_TIMEOUT_MINUTES = 75;
const MAX_TIMEOUT_MINUTES = 7 * 24 * 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const logger = new Logger('CampaignPlanRecovery');

export const planRecoveryView = {
  disposedAt: true,
  responsibleUserId: true,
  lateSuccessAt: true,
  lateFailureAt: true,
  lateFailureEventAt: true,
} satisfies Prisma.CampaignPlanJobRecoverySelect;

export function plannerTimeoutMinutes(value: string | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MINUTES;
  const minutes = Number(value);
  if (/^\d+$/.test(value) && minutes >= 1 && minutes <= MAX_TIMEOUT_MINUTES) return minutes;
  logger.warn('CAMPAIGN_PLAN_RECOVERY_TIMEOUT_MINUTES 无效，使用默认 75 分钟');
  return DEFAULT_TIMEOUT_MINUTES;
}

export async function plannerDbNow(tx: Prisma.TransactionClient): Promise<Date> {
  const [clock] = await tx.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS "now"`;
  return clock.now;
}

type LateResult =
  | { kind: 'success'; planHash: string }
  | { kind: 'failure'; error: string }
  | { kind: 'failure_event'; eventId: string; error: string };

/** Called with the workspace projection/purge fence held. Retain the first receipt per channel. */
export async function recordLatePlannerResult(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  jobId: string,
  result: LateResult,
): Promise<void> {
  const where = { workspaceId, jobId };
  const at = await plannerDbNow(tx);
  if (result.kind === 'success') {
    await tx.campaignPlanJobRecovery.updateMany({
      where: { ...where, lateSuccessAt: null },
      data: { lateSuccessAt: at, latePlanHash: result.planHash },
    });
    return;
  }
  // The current engine maps our late-success 409 to this failure code and may
  // report it via either channel. Acknowledge that receipt once under the same lock.
  if (result.error === CALLBACK_REJECTED) {
    const success = await tx.campaignPlanJobRecovery.findFirst({
      where: { ...where, lateSuccessAt: { not: null } },
      select: { lateSuccessAckAt: true },
    });
    if (success) {
      if (success.lateSuccessAckAt === null) {
        const recorded = await tx.campaignPlanJobRecovery.updateMany({
          where: { ...where, lateSuccessAckAt: null },
          data: { lateSuccessAckAt: at },
        });
        if (recorded.count === 1) {
          await tx.auditLog.create({
            data: {
              realm: 'service', actorId: ACTOR, workspaceId,
              action: 'campaign.plan_job.late_success_ack_coalesced',
              target: `campaign_plan_job_recovery/${jobId}`,
              at,
            },
          });
        }
      }
      return;
    }
  }
  const error = /^[A-Z][A-Z0-9_]{0,63}$/.test(result.error) ? result.error : 'CAMPAIGN_PLAN_JOB_FAILED';
  if (result.kind === 'failure') {
    await tx.campaignPlanJobRecovery.updateMany({
      where: { ...where, lateFailureAt: null },
      data: { lateFailureAt: at, lateFailureCode: error },
    });
    return;
  }
  await tx.campaignPlanJobRecovery.updateMany({
    where: { ...where, lateFailureEventAt: null },
    data: { lateFailureEventAt: at, lateFailureEventId: result.eventId, lateFailureEventCode: error },
  });
}

interface RecoveryOptions {
  now?: Date;
  projectReadyReceipts?: (workspaceId: string, eventIds: string[]) => Promise<void>;
}

async function recoverWorkspace(
  prisma: PrismaService,
  workspaceId: string,
  timeoutMinutes: number,
  options: RecoveryOptions,
  projected: ReadonlySet<string>,
): Promise<{ disposed: number; readyReceipts: string[] }> {
  return prisma.withWorkspace(workspaceId, async (tx) => {
    // Inbox admission, failure projection, callbacks and purge use this same fence.
    await lockFollowupProjection(tx, workspaceId);
    const now = options.now ?? await plannerDbNow(tx);
    const cutoff = new Date(now.getTime() - timeoutMinutes * 60_000);
    const jobs = await tx.campaignPlanJob.findMany({
      where: { workspaceId, state: { in: ['PENDING', 'RUNNING'] }, revisionId: null, updatedAt: { lte: cutoff } },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: MAX_JOBS_PER_WORKSPACE,
      select: {
        id: true, campaignId: true, state: true, updatedAt: true,
        createdBy: true, recoveryWaitUntil: true,
        campaign: { select: { createdBy: true } },
      },
    });
    const readyReceipts: string[] = [];
    if (!jobs.length) return { disposed: 0, readyReceipts };

    const inbox = await tx.$queryRaw<Array<{
      jobId: string; eventId: string; status: EventProjectionStatus; readyAt: Date | null;
    }>>`
      SELECT DISTINCT ON (lower(payload->>'jobId'))
             lower(payload->>'jobId') AS "jobId", event_id AS "eventId", projection_status AS status,
             projection_next_attempt_at AS "readyAt"
      FROM event_inbox
      WHERE workspace_id = ${workspaceId}::uuid AND type = 'CampaignPlanJobFailed'
        AND lower(payload->>'jobId') IN (${Prisma.join(jobs.map((job) => job.id))})
        AND projection_status IN ('PENDING', 'QUARANTINED')
        AND payload->'redacted' IS DISTINCT FROM 'true'::jsonb
      ORDER BY lower(payload->>'jobId'), projection_status,
               projection_next_attempt_at ASC NULLS LAST, created_at, id
    `;
    const byJob = new Map(inbox.map((receipt) => [receipt.jobId, receipt]));
    let disposed = 0;
    for (const job of jobs) {
      const receipt = byJob.get(job.id);
      const where = {
        id: job.id, workspaceId, state: job.state, updatedAt: job.updatedAt, revisionId: null,
      };
      if (receipt?.status === 'PENDING') {
        if (job.recoveryWaitUntil === null) {
          // Give the existing projector one scan interval, including across worker restarts.
          await tx.campaignPlanJob.updateMany({
            where,
            data: {
              recoveryWaitUntil: new Date(now.getTime() + PLANNER_RECOVERY_INTERVAL_MS),
              updatedAt: job.updatedAt,
            },
          });
          continue;
        }
        if (job.recoveryWaitUntil > now) continue;
        // Give a due, already-admitted receipt a retry even if event intake is
        // paused or its regular catch-up page was full. Retry outside this transaction.
        if (options.projectReadyReceipts && receipt.readyAt && receipt.readyAt <= now &&
            !projected.has(receipt.eventId)) {
          readyReceipts.push(receipt.eventId);
          continue;
        }
      }

      const updated = await tx.campaignPlanJob.updateMany({
        where,
        data: { state: 'NEEDS_HUMAN', error: PLANNER_CALLBACK_OVERDUE, updatedAt: now },
      });
      if (updated.count === 0) continue;

      const activeMember = { workspaceId, status: 'active', user: { status: 'active' } };
      const candidates = [job.createdBy, job.campaign.createdBy]
        .filter((id) => UUID.test(id))
        .map((id) => id.toLowerCase());
      const members = await tx.membership.findMany({
        where: { ...activeMember, userId: { in: candidates } },
        select: { userId: true },
      });
      const userId = candidates.find((id) => members.some((member) => member.userId === id));
      const responsible = userId ? { userId } : null;
      const recipients = responsible ? [responsible] : await tx.membership.findMany({
        where: { ...activeMember, role: 'admin' },
        select: { userId: true },
      });
      await tx.campaignPlanJobRecovery.create({
        data: {
          jobId: job.id, workspaceId, campaignId: job.campaignId,
          previousState: job.state, reason: PLANNER_CALLBACK_OVERDUE, actorId: ACTOR,
          lastProgressAt: job.updatedAt,
          detectedAt: job.recoveryWaitUntil === null
            ? now
            : new Date(job.recoveryWaitUntil.getTime() - PLANNER_RECOVERY_INTERVAL_MS),
          disposedAt: now,
          responsibleUserId: responsible?.userId ?? null,
          inboxEventId: receipt?.eventId ?? null,
          inboxStatus: receipt?.status ?? null,
        },
      });
      if (recipients.length > 0) {
        await tx.notification.createMany({
          data: recipients.map(({ userId }) => ({
            workspaceId, userId, type: PLANNER_RECOVERY_NOTIFICATION,
            refId: `${job.campaignId}/${job.id}`,
            title: '战役规划器未回报，请核对',
            titleEn: 'Campaign planner did not respond. Review required.',
          })),
        });
      }
      await tx.auditLog.create({
        data: {
          realm: 'service', actorId: ACTOR, workspaceId,
          action: 'campaign.plan_job.callback_overdue',
          target: `campaign_plan_job_recovery/${job.id}`,
          at: now,
        },
      });
      disposed += 1;
    }
    return { disposed, readyReceipts };
  }, { timeout: 30_000 });
}

export async function recoverOverduePlannerJobs(
  prisma: PrismaService,
  timeoutMinutes: number,
  options: RecoveryOptions = {},
): Promise<number> {
  const workspaces = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM public.app_ops_list_workspaces()
    WHERE NOT (status = 'ARCHIVED' AND status_note IS NOT DISTINCT FROM 'PURGED')
    ORDER BY id
  `;
  let disposed = 0;
  for (const workspace of workspaces) {
    try {
      const firstPass = await recoverWorkspace(prisma, workspace.id, timeoutMinutes, options, new Set());
      disposed += firstPass.disposed;
      if (firstPass.readyReceipts.length && options.projectReadyReceipts) {
        await options.projectReadyReceipts(workspace.id, firstPass.readyReceipts);
        const secondPass = await recoverWorkspace(
          prisma, workspace.id, timeoutMinutes, options, new Set(firstPass.readyReceipts),
        );
        disposed += secondPass.disposed;
      }
    } catch (error) {
      logger.warn(`规划作业巡检失败，下轮重试 workspace=${workspace.id} (${error instanceof Error ? error.name : 'UNKNOWN_ERROR'})`);
    }
  }
  return disposed;
}
