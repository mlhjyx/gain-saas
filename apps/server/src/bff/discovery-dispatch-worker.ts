import { Injectable, Logger } from '@nestjs/common';
import type { components } from '@gain-saas/engine-client';
import type { TaskRun } from '@prisma/client';
import { PrismaService } from '../shared/prisma.service.js';
import { abandoned, bindAdmission, frozenRequest, lateCheckClosed, lockRun, matchesAdmission, openReview } from './discovery-dispatch-state.js';
import { EngineHttp } from './engine-http.js';

const REVIEW_AFTER = 15 * 60_000;
const INITIAL_CHECKS = [0, 5_000, 15_000, 30_000, 60_000];
const logger = new Logger('DiscoveryAdmission');

export function nextCheck(start: Date, count: number, now: Date) {
  const offset = INITIAL_CHECKS[count];
  return new Date(offset === undefined ? now.getTime() + 270_000 + Math.floor(Math.random() * 30_001)
    : Math.max(now.getTime(), start.getTime() + offset));
}

type Observation = { receipt: components['schemas']['DiscoveryAdmissionDto'] } | { reason: string };

@Injectable()
export class DiscoveryDispatchWorker {
  constructor(private readonly prisma: PrismaService, private readonly engine: EngineHttp) {}

  async drain() {
    const spaces = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public.app_ops_list_workspaces() WHERE NOT (status = 'ARCHIVED' AND status_note IS NOT DISTINCT FROM 'PURGED') ORDER BY id`;
    for (const { id } of spaces) {
      const now = new Date();
      const due = await this.prisma.withWorkspace(id, tx => tx.taskRun.findMany({
        where: { workspaceId: id, AND: [
          { OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
          { OR: [{ nextCheckAt: { lte: now } }, { dispatchState: 'VERIFYING', verifySince: { lte: new Date(now.getTime() - REVIEW_AFTER) } }] },
        ] },
        orderBy: [{ nextCheckAt: 'asc' }, { id: 'asc' }], take: 8,
      }));
      await Promise.all(due.map(row => this.check(row).catch(() => logger.warn('寻源核对未写回，租期结束后重新读取'))));
    }
  }

  private async observe(row: TaskRun): Promise<Observation> {
    let frozen;
    try { frozen = frozenRequest(row); }
    catch { return { reason: 'BINDING_CONFLICT' }; }
    try {
      const result = await this.engine.executionAdmission(row.workspaceId, frozen.planId,
        frozen.body.attemptId ?? frozen.body.taskRef.taskRunId, row.engineRequestSha256!);
      const data = result.body?.data;
      if (result.status === 200 && matchesAdmission(data, row, frozen)) return { receipt: data };
      if (result.status === 404 && result.body?.error?.code === 'NOT_FOUND' && result.headers.get('cache-control')?.includes('no-store')) {
        return { reason: 'NOT_SEEN' };
      }
      if (result.status === 401 || result.status === 403) return { reason: 'AUTH_REJECTED' };
      if (result.status === 409 || result.status === 200) return { reason: 'BINDING_CONFLICT' };
    } catch { /* Network failures leave the original dispatch unresolved. */ }
    return { reason: 'LOOKUP_UNAVAILABLE' };
  }

  private async check(original: TaskRun) {
    const { workspaceId, id } = original;
    const now = new Date();
    const until = new Date(now.getTime() + 15_000);
    const start = original.verifySince ?? original.nextCheckAt ?? now;
    // Upgrade at 15 minutes even when the next allowed engine read is later.
    if (original.dispatchState === 'VERIFYING' && now.getTime() - start.getTime() >= REVIEW_AFTER) {
      await this.prisma.withWorkspace(workspaceId, async tx => {
        const moved = await tx.taskRun.updateMany({ where: { id, workspaceId, dispatchState: 'VERIFYING',
          dispatchVersion: original.dispatchVersion }, data: { dispatchState: 'REVIEW', dispatchVersion: { increment: 1 } } });
        if (moved.count) await openReview(tx, original, original.dispatchError ?? 'LOOKUP_UNAVAILABLE', true);
      });
      return;
    }
    const claimed = await this.prisma.withWorkspace(workspaceId, tx => tx.taskRun.updateMany({
      where: { id, workspaceId, dispatchVersion: original.dispatchVersion, nextCheckAt: { lte: now },
        OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
      data: { dispatchVersion: { increment: 1 }, leaseUntil: until, verifySince: start,
        ...(original.dispatchState === 'DISPATCHING' ? { dispatchState: 'VERIFYING' } : {}) },
    }));
    if (!claimed.count) return;
    const where = { id, workspaceId, dispatchVersion: original.dispatchVersion + 1, leaseUntil: until };
    const observation = await this.observe(original);
    let reason: string;
    if ('receipt' in observation) {
      try {
        await this.prisma.withWorkspace(workspaceId, async tx => {
          await lockRun(tx, workspaceId, id);
          const row = await tx.taskRun.findFirst({ where });
          if (row) await bindAdmission(tx, row, observation.receipt, true);
        });
        return;
      } catch (error) {
        // An RLS-hidden conflicting link can surface only as a write failure. Roll back before recording it.
        const code = (error as { code?: string })?.code;
        reason = code === 'P2002' || code === 'P2025' ? 'BINDING_CONFLICT' : 'LOCAL_WRITE_UNAVAILABLE';
      }
    } else {
      reason = observation.reason;
    }
    const unseen = reason === 'NOT_SEEN';
    await this.prisma.withWorkspace(workspaceId, async tx => {
      await lockRun(tx, workspaceId, id);
      const row = await tx.taskRun.findFirst({ where });
      if (!row) return;
      const at = new Date();
      const alert = reason === 'AUTH_REJECTED' || reason === 'BINDING_CONFLICT';
      const review = row.dispatchState === 'REVIEW' || at.getTime() - start.getTime() >= REVIEW_AFTER;
      const settled = row.dispatchState === 'CONFIRMED' || abandoned(row.dispatchState);
      if (alert && row.dispatchError !== reason) logger.error('寻源受理核对告警 ' + reason + ' ' + id);
      if (!settled && (alert || review)) {
        const existing = await tx.dispatchReview.findFirst({ where: { workspaceId, taskRunId: id, closedAt: null } });
        if (!existing || !unseen || (review && !existing.reviewSince)) await openReview(tx, row, reason, review && !existing?.reviewSince);
      }
      const stop = await lateCheckClosed(tx, row, at, reason);
      await tx.taskRun.update({ where: { id, workspaceId, dispatchVersion: row.dispatchVersion }, data: {
        dispatchState: settled ? row.dispatchState : review ? 'REVIEW' : 'VERIFYING',
        dispatchError: reason, checkCount: { increment: 1 }, misses: unseen ? { increment: 1 } : 0,
        nextCheckAt: stop ? null : nextCheck(start, row.checkCount + 1, at), leaseUntil: null, dispatchVersion: { increment: 1 },
      } });
    });
  }
}
