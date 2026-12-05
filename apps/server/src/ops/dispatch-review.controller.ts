import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { type FrozenRequest, lockRun, UUID } from '../bff/discovery-dispatch-state.js';
import { PrismaService } from '../shared/prisma.service.js';
import { OpsGuard, type OpsRequest } from './ops.guard.js';

@Controller('api/ops/workspaces/:workspaceId/dispatch-reviews')
@UseGuards(OpsGuard)
export class DispatchReviewController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async list(@Param('workspaceId') workspaceId: string, @Query('after') after?: string) {
    if (!UUID.test(workspaceId) || (after !== undefined && (typeof after !== 'string' || !UUID.test(after)))) throw new BadRequestException();
    const rows = await this.prisma.withWorkspace(workspaceId, tx => tx.dispatchReview.findMany({
      where: { workspaceId, closedAt: null }, orderBy: { taskRunId: 'asc' }, take: 101,
      ...(after ? { cursor: { workspaceId_taskRunId: { workspaceId, taskRunId: after } }, skip: 1 } : {}),
      include: { run: { select: { taskId: true, planId: true, requestedBy: true, attemptKey: true,
        dispatchState: true, dispatchSnapshot: true, engineRequestSha256: true, engineRunId: true,
        dispatchVersion: true, misses: true, checkCount: true, dispatchError: true } } },
    }));
    const data = rows.slice(0, 100).map(({ run: { dispatchSnapshot, ...run }, ...review }) => {
      const snapshot = dispatchSnapshot as unknown as FrozenRequest;
      return { ...review, run: { ...run, effectiveAttemptId: (snapshot.body.attemptId ?? snapshot.body.taskRef.taskRunId).toLowerCase() } };
    });
    return { data, nextCursor: rows.length > 100 ? rows[99]!.taskRunId : null };
  }

  @Post(':id/actions')
  async act(@Req() req: OpsRequest, @Param('workspaceId') workspaceId: string, @Param('id') id: string,
    @Body() body: { action?: string; expectedVersion?: number; originalBindingVerified?: boolean; v4KeyRetained?: boolean; noDeletionOrPurge?: boolean }) {
    if (!UUID.test(workspaceId) || !UUID.test(id) || !body || !Number.isSafeInteger(body.expectedVersion)
      || !['claim', 'recheck', 'authorize-resume'].includes(body.action ?? '')) throw new BadRequestException();
    // Browser writes require a same-host origin. Proxies terminate TLS before passing a loopback HTTP request.
    let origin;
    try { origin = new URL(req.get('origin') ?? ''); } catch { throw new ForbiddenException(); }
    if (!['https:', 'http:'].includes(origin.protocol) || origin.host !== req.get('host')) throw new ForbiddenException();
    return this.prisma.withWorkspace(workspaceId, async tx => {
      await lockRun(tx, workspaceId, id);
      const row = await tx.taskRun.findFirst({ where: { workspaceId, id }, include: { review: true, task: true } });
      if (!row?.review || row.review.closedAt) throw new NotFoundException();
      const actor = req.opsUser!.id;
      if (row.dispatchVersion !== body.expectedVersion || (row.review.claimedBy && row.review.claimedBy !== actor)) throw new ConflictException();
      const where = { workspaceId_taskRunId: { workspaceId, taskRunId: id } };
      if (body.action === 'claim') {
        await tx.dispatchReview.update({ where, data: { claimedBy: actor } });
      } else if (body.action === 'authorize-resume') {
        if (row.review.claimedBy !== actor || row.dispatchState !== 'REVIEW' || row.task.status === 'archived'
          || row.engineRunId || row.candidateEventId || row.resumeKey || row.misses < 2 || row.dispatchError !== 'NOT_SEEN'
          || !row.engineRequestSha256 || body.originalBindingVerified !== true || body.v4KeyRetained !== true
          || body.noDeletionOrPurge !== true) throw new ConflictException();
        await tx.dispatchReview.update({ where, data: { authorizedAt: new Date() } });
      }
      await tx.taskRun.update({ where: { workspaceId, id, dispatchVersion: row.dispatchVersion }, data: {
        dispatchVersion: { increment: 1 }, ...(body.action === 'recheck' ? { nextCheckAt: new Date(), leaseUntil: null } : {}),
      } });
      await tx.auditLog.create({ data: { workspaceId, realm: 'ops', actorId: actor,
        action: 'discovery.dispatch.' + body.action, target: id, detail: { version: row.dispatchVersion,
          ...(body.action === 'authorize-resume' ? { originalBindingVerified: true, v4KeyRetained: true, noDeletionOrPurge: true } : {}) } } });
      return { data: { taskRunId: id, dispatchVersion: row.dispatchVersion + 1 } };
    });
  }
}
