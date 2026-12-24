import { Body, Controller, ForbiddenException, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { TLSSocket } from 'node:tls';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { assertInternalTls } from '../r4/internal-tls-only.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { discoveryExecutionCurrent } from './discovery-execution-authority.js';
import { cleanupBlocksDispatch } from './discovery-dispatch.service.js';
import { frozenRequest, UUID, validStatus } from './discovery-dispatch-state.js';

const id = z.string().regex(UUID).toLowerCase();
const binding = z.strictObject({
  workspaceId: id, taskId: id, taskRunId: id, planId: id, attemptId: id,
  requestSha256: z.string().regex(/^[0-9a-f]{64}$/), engineRunId: id, requestedBy: id,
  confirmationId: id, icpId: id,
});

@Controller('api/internal/v1/discovery-contact-authority')
export class DiscoveryContactAuthorityController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
  ) {}

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async check(@Req() req: Request, @Body() body: unknown) {
    assertInternalTls(req);
    const peer = req.socket as TLSSocket;
    const worker = process.env.R4_DISCOVERY_CONTACT_WORKER_CN;
    if (!this.config.R4_MTLS_PORT || peer.localPort !== this.config.R4_MTLS_PORT || peer.authorized !== true ||
        !worker || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(worker) ||
        peer.getPeerCertificate()?.subject?.CN !== worker) throw new ForbiddenException();

    const parsed = binding.safeParse(body);
    if (!parsed.success) return { allowed: false };
    const { workspaceId, taskId, taskRunId, planId, attemptId, requestSha256, engineRunId,
      requestedBy, confirmationId, icpId } = parsed.data;
    // One statement observes the current member, workspace, task and dispatch together under RLS.
    const allowed = await this.prisma.withWorkspace(workspaceId, async tx => {
      const row = await tx.taskRun.findFirst({ where: {
        workspaceId, id: taskRunId, taskId, planId, attemptKey: attemptId, engineRunId, requestedBy,
        dispatchState: 'CONFIRMED', engineRequestSha256: requestSha256,
        task: { workspaceId, status: 'active', OR: [{ icpId }, { icpId: null }] },
        workspace: { status: 'ACTIVE', memberships: { some: {
          workspaceId, userId: requestedBy, role: 'admin', status: 'active', user: { status: 'active' },
        } } },
      } });
      // DONE and PARTIAL parents can still have live L2 children.
      if (!row || !validStatus(row.status) || row.status === 'FAILED' || row.status === 'CANCELLED') return false;
      let frozen;
      try { frozen = frozenRequest(row); }
      catch { return false; }
      return frozen.body.confirmationId?.toLowerCase() === confirmationId && frozen.planIcpId?.toLowerCase() === icpId
        && await discoveryExecutionCurrent(tx, { ...row, confirmationId }, true)
        && !await cleanupBlocksDispatch(tx, workspaceId, row.createdAt);
    });
    return { allowed, engineRunId, requestSha256 };
  }
}
