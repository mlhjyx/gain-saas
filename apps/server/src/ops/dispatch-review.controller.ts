import { Body, Controller, ForbiddenException, Get, Inject, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { OpsGuard, type OpsRequest } from './ops.guard.js';
import { DispatchReviewService, type DispatchAction } from './dispatch-review.service.js';

@Controller('api/ops/workspaces/:workspaceId/dispatch-reviews')
@UseGuards(OpsGuard)
export class DispatchReviewController {
  private readonly reviews: DispatchReviewService;

  constructor(prisma: PrismaService, @Inject(APP_CONFIG) config: AppConfig) {
    this.reviews = new DispatchReviewService(prisma, config);
  }

  @Get()
  list(@Param('workspaceId') workspaceId: string, @Query('after') after?: string, @Query('view') view = 'open') {
    return this.reviews.listReviews(workspaceId, after, view);
  }

  @Post(':id/actions')
  async act(@Req() req: OpsRequest, @Param('workspaceId') workspaceId: string, @Param('id') id: string,
    @Body() body: DispatchAction) {
    // Browser writes require a same-host origin. Proxies terminate TLS before passing a loopback HTTP request.
    let origin;
    try { origin = new URL(req.get('origin') ?? ''); } catch { throw new ForbiddenException(); }
    if (!['https:', 'http:'].includes(origin.protocol) || origin.host !== req.get('host')) throw new ForbiddenException();
    return this.reviews.decide(req.opsUser!.id, workspaceId, id, body);
  }
}
