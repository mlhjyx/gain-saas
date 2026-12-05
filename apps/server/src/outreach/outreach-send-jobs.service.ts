import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { recordServiceAudit, requireServiceActor, type FollowupServiceActor } from '../followup/service-principals.service.js';
import { PrismaService } from '../shared/prisma.service.js';

/** 同批草稿的同一次尝试只入队一次。 */
export function sendJobKey(batchId: string, draftId: string, stepNo = 1): string {
  return createHash('sha256').update(`${batchId}|${draftId}|${stepNo}`).digest('hex');
}

export interface ClaimedSendJob {
  id: string;
  workspaceId: string;
  batchId: string;
  draftId: string;
  attempts: number;
  claimToken: string;
}

/**
 * 发送 job 队列（P4-04，Postgres 队列，无外部依赖）。
 * 数据库隔离领取到期 PENDING 作业。后续更新使用首次拿到的 claim_token 校验归属。
 */
@Injectable()
export class OutreachSendJobsService {
  constructor(private readonly prisma: PrismaService) {}

  async claim(limit: number, now: Date): Promise<ClaimedSendJob[]> {
    const token = randomUUID();
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        workspace_id: string;
        batch_id: string;
        draft_id: string;
        attempts: number;
      }>
    >`SELECT id, workspace_id, batch_id, draft_id, attempts FROM public.app_claim_outreach_send_jobs(${limit}::integer, ${now}, ${token}::uuid)`;
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      batchId: row.batch_id,
      draftId: row.draft_id,
      attempts: row.attempts,
      claimToken: token,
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
    return this.updateClaims(workspaceId, jobs, {
      state: 'PENDING',
      nextAttemptAt,
      lastError: error.slice(0, 1000),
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
