import { Body, Controller, Get, Header, Headers, HttpCode, Optional, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { OwnsRequestIdempotency } from '../../shared/idempotency.interceptor.js';
import { AdminGuard } from '../../tenant/admin.guard.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { requireChannelSameOrigin } from '../channel-origin.js';
import { ChannelChanges } from '../events/channel-changes.service.js';
import { PublishBatchService } from './publish-batch.service.js';

@Controller('api/channels/content/publish-batches')
@UseGuards(TenantGuard)
export class PublishBatchController {
  constructor(private readonly batches: PublishBatchService, @Optional() private readonly changes?: ChannelChanges) {}

  @Post()
  @UseGuards(AdminGuard)
  @OwnsRequestIdempotency()
  @HttpCode(202)
  @Header('Cache-Control', 'private, no-store')
  async accept(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
  ) {
    requireChannelSameOrigin(req);
    const batch = await this.batches.accept(req.tenant!, body, key);
    this.changes?.batch(req.tenant!.workspaceId, batch);
    res.location('/api/channels/content/publish-batches/' + batch.batchId);
    return { data: batch };
  }

  @Get(':batchId')
  @Header('Cache-Control', 'private, no-store')
  async get(@Req() req: Request, @Param('batchId') id: string) {
    return { data: await this.batches.get(req.tenant!.workspaceId, id) };
  }
}
