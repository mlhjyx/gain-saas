import { Controller, Get, Header, HttpCode, Optional, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { OwnsRequestIdempotency } from '../../shared/idempotency.interceptor.js';
import { AdminGuard } from '../../tenant/admin.guard.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { requireChannelSameOrigin } from '../channel-origin.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import { PublishResultService } from './publish-result.service.js';

@Controller('api/channels/content/publish-tasks')
@UseGuards(TenantGuard)
export class PublishResultController {
  constructor(private readonly results: PublishResultService, @Optional() private readonly changes?: ChannelChanges) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(
    @Req() req: Request, @Query('batchId') batchId: unknown, @Query('cursor') cursor: unknown, @Query('limit') limit: unknown,
  ) {
    const page = await this.results.list(req.tenant!.workspaceId, batchId, cursor, limit);
    return { data: page.items, page: { next_cursor: page.nextCursor, has_more: page.nextCursor !== null } };
  }

  @Get(':taskId')
  @Header('Cache-Control', 'private, no-store')
  async get(@Req() req: Request, @Param('taskId') taskId: string) {
    return { data: await this.results.get(req.tenant!.workspaceId, taskId) };
  }

  @Post(':taskId/reconcile')
  @UseGuards(AdminGuard)
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async reconcile(@Req() req: Request, @Param('taskId') taskId: string) {
    requireChannelSameOrigin(req);
    const data = await this.results.reconcile(req.tenant!, taskId);
    this.changes?.task(req.tenant!.workspaceId, data.taskId);
    return { data };
  }
}
