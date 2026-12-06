import {
  Body, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Query, Req, Res, UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { EventQuarantineService } from './event-quarantine.service.js';
import { OpsGuard, type OpsRequest } from './ops.guard.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ids(workspaceId: string, eventId?: string) {
  // Unknown or malformed targets share the not-found response.
  if (!UUID.test(workspaceId) || (eventId !== undefined && !UUID.test(eventId))) {
    throw new NotFoundException({ error: { code: 'EVENT_NOT_FOUND', message: '事件不存在' } });
  }
  return { workspaceId: workspaceId.toLowerCase(), eventId: eventId?.toLowerCase() ?? '' };
}

/** Workspace-scoped operator view and replay of quarantined inbox events. Tenant and service credentials are rejected by OpsGuard. */
@Controller('api/ops/workspaces/:workspaceId/event-quarantine')
@UseGuards(OpsGuard)
export class EventQuarantineController {
  constructor(private readonly service: EventQuarantineService) {}

  @Get()
  list(@Req() req: OpsRequest, @Param('workspaceId') workspaceId: string, @Query() query: Record<string, unknown>) {
    return this.service.list(req.opsUser!.id, ids(workspaceId).workspaceId, query);
  }

  @Get(':eventId')
  detail(@Req() req: OpsRequest, @Param('workspaceId') workspaceId: string, @Param('eventId') eventId: string) {
    const target = ids(workspaceId, eventId);
    return this.service.detail(req.opsUser!.id, target.workspaceId, target.eventId);
  }

  @Get(':eventId/replays')
  replays(@Req() req: OpsRequest, @Param('workspaceId') workspaceId: string, @Param('eventId') eventId: string) {
    const target = ids(workspaceId, eventId);
    return this.service.replays(req.opsUser!.id, target.workspaceId, target.eventId);
  }

  @Post(':eventId/replays')
  async replay(
    @Req() req: OpsRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('workspaceId') workspaceId: string,
    @Param('eventId') eventId: string,
    @Body() body: unknown,
  ) {
    // Browser writes require a same-host origin. Proxies terminate TLS before passing a loopback HTTP request;
    // when the trusted proxy reports HTTPS, an http: origin on the same host is refused as a downgrade.
    let origin: URL;
    try { origin = new URL(req.get('origin') ?? ''); } catch { throw new ForbiddenException({ error: { code: 'UNTRUSTED_ORIGIN', message: '来源不受信任' } }); }
    const protocols = req.secure ? ['https:'] : ['https:', 'http:'];
    if (!protocols.includes(origin.protocol) || origin.host !== req.get('host')) {
      throw new ForbiddenException({ error: { code: 'UNTRUSTED_ORIGIN', message: '来源不受信任' } });
    }
    const target = ids(workspaceId, eventId);
    const request = this.service.parseReplay(body);
    const result = await this.service.replay(req.opsUser!.id, target.workspaceId, target.eventId, request);
    res.status(result.status);
    return result.body;
  }
}
