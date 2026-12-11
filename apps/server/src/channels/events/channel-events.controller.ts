import { Controller, Get, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { RealtimeEventsService } from '../../tenant/realtime-events.service.js';
import { openTenantRealtimeStream } from '../../tenant/realtime-stream.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';

@Controller('api/channels/events')
@UseGuards(TenantGuard)
export class ChannelEventsController {
  constructor(private readonly events: RealtimeEventsService) {}

  @Get()
  async stream(@Req() req: Request, @Res() res: Response): Promise<void> {
    await openTenantRealtimeStream(this.events, req, res, 'channels');
  }
}
