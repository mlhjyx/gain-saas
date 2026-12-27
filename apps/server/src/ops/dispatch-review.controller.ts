import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Inject, NotFoundException, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { frozenRequest, type FrozenRequest, lockRun, SEND_LEASE_EXPIRED, unresolved, UUID } from '../bff/discovery-dispatch-state.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { OpsGuard, type OpsRequest } from './ops.guard.js';
import { reviewDiscoveryReceipts } from '../service/discovery-receipts.js';

@Controller('api/ops/workspaces/:workspaceId/dispatch-reviews')
@UseGuards(OpsGuard)
export class DispatchReviewController {
  constructor(private readonly prisma: PrismaService, @Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private abandonAfter(since: Date | null) {
    return since ? new Date(since.getTime() + this.config.DISCOVERY_DISPATCH_ABANDON_HOURS * 3_600_000) : null;
  }

  @Get()
  async list(@Param('workspaceId') workspaceId: string, @Query('after') after?: string, @Query('view') view = 'open') {
    if (!['open','abandoned','receipts'].includes(view) || !UUID.test(workspaceId) || (after !== undefined && (typeof after !== 'string' || !UUID.test(after)))) throw new BadRequestException();
    return this.prisma.withWorkspace(workspaceId, async tx => {
      if (view === 'receipts') return reviewDiscoveryReceipts(tx, workspaceId, after);
      const rows = await tx.dispatchReview.findMany({
        where: { workspaceId, ...(view === 'open' ? { closedAt: null } : { abandonedAt: { not: null } }),
          ...(after ? { taskRunId: { gt: after } } : {}) }, orderBy: { taskRunId: 'asc' }, take: 101,
        include: { run: { select: { taskId: true, planId: true, requestedBy: true, attemptKey: true,
          dispatchState: true, dispatchSnapshot: true, engineRequestSha256: true, engineRunId: true,
          dispatchVersion: true, misses: true, checkCount: true, dispatchError: true } } },
      });
      const members = await tx.membership.findMany({ where: { workspaceId, status: 'active',
        userId: { in: rows.map(r => r.run.requestedBy) } }, select: { userId: true } });
      const active = new Set(members.map(m => m.userId));
      const data = rows.slice(0, 100).map(({ run: { dispatchSnapshot, ...run }, ...review }) => {
        const snapshot = dispatchSnapshot as unknown as FrozenRequest;
        const after = this.abandonAfter(review.reviewSince);
        const memberLeft = !active.has(run.requestedBy);
        return { ...review, memberLeft, abandonAfter: after,
          canAbandon: run.dispatchState === 'REVIEW' && !run.engineRunId && review.reason !== SEND_LEASE_EXPIRED
            && (memberLeft || (!!after && after.getTime() <= Date.now())),
          run: { ...run, effectiveAttemptId: (snapshot.body.attemptId ?? snapshot.body.taskRef.taskRunId).toLowerCase() } };
      });
      return { data, nextCursor: rows.length > 100 ? rows[99]!.taskRunId : null };
    });
  }

  @Post(':id/actions')
  async act(@Req() req: OpsRequest, @Param('workspaceId') workspaceId: string, @Param('id') id: string,
    @Body() body: { action?: string; expectedVersion?: number; originalBindingVerified?: boolean; v4KeyRetained?: boolean;
      noDeletionOrPurge?: boolean; senderStoppedVerified?: boolean; reason?: string }) {
    if (!UUID.test(workspaceId) || !UUID.test(id) || !body || !Number.isSafeInteger(body.expectedVersion)
      || !['claim', 'recheck', 'authorize-resume', 'abandon'].includes(body.action ?? '')) throw new BadRequestException();
    // Browser writes require a same-host origin. Proxies terminate TLS before passing a loopback HTTP request.
    let origin;
    try { origin = new URL(req.get('origin') ?? ''); } catch { throw new ForbiddenException(); }
    if (!['https:', 'http:'].includes(origin.protocol) || origin.host !== req.get('host')) throw new ForbiddenException();
    return this.prisma.withWorkspace(workspaceId, async tx => {
      await lockRun(tx, workspaceId, id);
      const row = await tx.taskRun.findFirst({ where: { workspaceId, id }, include: { review: true, task: true } });
      if (!row?.review || row.review.closedAt) throw new NotFoundException();
      if (!unresolved.includes(row.dispatchState ?? '') || row.engineRunId) throw new ConflictException();
      const actor = req.opsUser!.id;
      if (row.dispatchVersion !== body.expectedVersion || (body.action !== 'abandon' && row.review.claimedBy && row.review.claimedBy !== actor)) throw new ConflictException();
      const where = { workspaceId_taskRunId: { workspaceId, taskRunId: id } };
      const sendHeld = row.review.reason === SEND_LEASE_EXPIRED;
      if (sendHeld && body.action !== 'claim'
        && (body.action !== 'recheck' || row.review.claimedBy !== actor || body.senderStoppedVerified !== true)) {
        throw new ConflictException({ error: { code: SEND_LEASE_EXPIRED } });
      }
      const recheckReason = sendHeld && body.action === 'recheck'
        ? row.dispatchError === 'BINDING_CONFLICT' ? 'BINDING_CONFLICT' : 'LOOKUP_UNAVAILABLE' : null;
      if (body.action === 'abandon') {
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        if (!reason || reason.length > 500 || /[\p{Cc}\p{Cf}]/u.test(reason)) throw new BadRequestException();
        if (row.dispatchState !== 'REVIEW') throw new ConflictException();
        const membership = await tx.$queryRaw<Array<{ status: string }>>`SELECT status FROM membership
          WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${row.requestedBy}::uuid FOR SHARE`;
        const memberLeft = membership[0]?.status !== 'active';
        const now = new Date();
        const after = this.abandonAfter(row.review.reviewSince);
        if (!memberLeft && (!after || after > now)) throw new ConflictException();
        const snapshot = row.dispatchSnapshot as unknown as FrozenRequest;
        await tx.taskRun.update({ where: { workspaceId, id, dispatchVersion: row.dispatchVersion, dispatchState: 'REVIEW' },
          data: { dispatchState: 'ABANDONED_UNVERIFIED', status: 'CANCELLED', finishedAt: now,
            leaseUntil: null, nextCheckAt: now, dispatchVersion: { increment: 1 } } });
        await tx.dispatchReview.update({ where, data: { abandonedAt: now, closedAt: now, claimedBy: actor, authorizedAt: null } });
        await tx.auditLog.create({ data: { realm: 'ops', workspaceId, actorId: actor, target: id, at: now,
          action: 'discovery.dispatch.abandon', detail: { reason, memberLeft, attemptKey: row.attemptKey,
            effectiveAttemptId: (snapshot.body.attemptId ?? snapshot.body.taskRef.taskRunId).toLowerCase(),
            requestSha256: row.engineRequestSha256, duplicateRunRiskAccepted: true, expectedVersion: row.dispatchVersion } } });
        return { data: { taskRunId: id, dispatchVersion: row.dispatchVersion + 1 } };
      }
      if (body.action === 'claim') {
        await tx.dispatchReview.update({ where, data: { claimedBy: actor } });
      } else if (body.action === 'authorize-resume') {
        if (row.review.claimedBy !== actor || row.dispatchState !== 'REVIEW' || row.task.status === 'archived'
          || row.candidateEventId || row.candidateRunId || row.resumeKey || row.misses < 2 || row.dispatchError !== 'NOT_SEEN'
          || !row.engineRequestSha256 || body.originalBindingVerified !== true || body.v4KeyRetained !== true
          || body.noDeletionOrPurge !== true) throw new ConflictException();
        try {
          frozenRequest(row);
        } catch {
          throw new ConflictException({ error: { code: 'BINDING_CONFLICT' } });
        }
        await tx.dispatchReview.update({ where, data: { authorizedAt: new Date() } });
      } else if (recheckReason) {
        await tx.dispatchReview.update({ where, data: { reason: recheckReason, authorizedAt: null } });
      }
      await tx.taskRun.update({ where: { workspaceId, id, dispatchVersion: row.dispatchVersion }, data: {
        dispatchVersion: { increment: 1 }, ...(body.action === 'recheck' ? { nextCheckAt: new Date(), leaseUntil: null } : {}),
        ...(recheckReason ? { dispatchError: recheckReason, misses: 0 } : {}),
      } });
      await tx.auditLog.create({ data: { workspaceId, realm: 'ops', actorId: actor,
        action: 'discovery.dispatch.' + body.action, target: id, detail: { version: row.dispatchVersion,
          ...(body.action === 'authorize-resume' ? { originalBindingVerified: true, v4KeyRetained: true, noDeletionOrPurge: true } : {}),
          ...(recheckReason ? { senderStoppedVerified: true } : {}) } } });
      return { data: { taskRunId: id, dispatchVersion: row.dispatchVersion + 1 } };
    });
  }
}
