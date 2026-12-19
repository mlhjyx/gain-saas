import { Body, Controller, Get, Header, HttpCode, Optional, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { OwnsRequestIdempotency } from '../../shared/idempotency.interceptor.js';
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
    @Req() req: Request,
    @Query('batchId') batchId: unknown,
    @Query('mine') mine: unknown,
    @Query('provider') provider: unknown,
    @Query('accountId') accountId: unknown,
    @Query('status') status: unknown,
    @Query('from') from: unknown,
    @Query('to') to: unknown,
    @Query('cursor') cursor: unknown,
    @Query('limit') limit: unknown,
    @Query('groupBy') groupBy?: unknown,
    @Query('view') view?: unknown,
  ) {
    const page = await this.results.list(req.tenant!.workspaceId, req.tenant!.userId, {
      batchId, mine, provider, accountId, status, from, to, cursor, limit, groupBy, view,
    });
    return {
      data: page.items,
      counts: page.counts,
      page: { next_cursor: page.nextCursor, has_more: page.nextCursor !== null },
    };
  }

  @Get(':taskId')
  @Header('Cache-Control', 'private, no-store')
  async get(@Req() req: Request, @Param('taskId') taskId: string) {
    return { data: await this.results.get(req.tenant!.workspaceId, taskId) };
  }

  @Post(':taskId/reconcile')
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async reconcile(@Req() req: Request, @Param('taskId') taskId: string) {
    requireChannelSameOrigin(req);
    const data = await this.results.reconcile(req.tenant!, taskId);
    this.changes?.task(req.tenant!.workspaceId, data.taskId);
    return { data };
  }

  @Post(':taskId/withdraw')
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async withdraw(@Req() req: Request, @Param('taskId') taskId: string) {
    requireChannelSameOrigin(req);
    const data = await this.results.withdraw(req.tenant!, taskId);
    this.changes?.task(req.tenant!.workspaceId, data.taskId);
    return { data };
  }

  @Post(':taskId/delete')
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async deletePost(@Req() req: Request, @Param('taskId') taskId: string) {
    requireChannelSameOrigin(req);
    const data = await this.results.deletePost(req.tenant!, taskId);
    this.changes?.task(req.tenant!.workspaceId, data.taskId);
    return { data };
  }

  @Post(':taskId/manual-delete')
  @OwnsRequestIdempotency()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async setManualDeleted(@Req() req: Request, @Param('taskId') taskId: string, @Body() body?: unknown) {
    requireChannelSameOrigin(req);
    const data = await this.results.setManualDeleted(req.tenant!, taskId, body);
    this.changes?.task(req.tenant!.workspaceId, data.taskId);
    return { data };
  }
}
