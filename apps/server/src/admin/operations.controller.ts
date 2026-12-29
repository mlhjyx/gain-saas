import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { AdminOperationsService } from './operations.service.js';

@Controller('ops/operations')
@UseGuards(AdminGuard)
export class AdminOperationsController {
  constructor(private readonly service: AdminOperationsService) {}

  @Get('overview')
  overview(@Req() req: AdminRequest) {
    return this.service.read(req.admin, { op: 'overview' });
  }

  @Get('alerts')
  alerts(@Req() req: AdminRequest) {
    return this.service.read(req.admin, { op: 'alerts' });
  }

  @Get('reconcile')
  reconcile(@Req() req: AdminRequest) {
    return this.service.read(req.admin, { op: 'reconcile' });
  }

  // A partial account address is confined to the request body, never a URL.
  @Post('users')
  @HttpCode(200)
  users(@Req() req: AdminRequest, @Body() query: unknown) {
    return this.service.read(req.admin, { op: 'users', query });
  }

  @Get('campaign-metrics')
  metrics(@Req() req: AdminRequest, @Query() query: unknown) {
    return this.service.read(req.admin, { op: 'campaign-metrics', query });
  }

  @Get('changes')
  changes(@Req() req: AdminRequest, @Query() query: unknown) {
    return this.service.read(req.admin, { op: 'changes', query });
  }

  @Get('fetches')
  fetches(@Req() req: AdminRequest, @Query() query: unknown) {
    return this.service.read(req.admin, { op: 'fetches', query });
  }

  @Post('export/:kind')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  download(@Req() req: AdminRequest, @Param('kind') kind: string, @Body() query: unknown) {
    return this.service.download(req.admin, { kind, query });
  }

  @Get('workspaces/:workspaceId/attribution')
  attribution(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string) {
    return this.service.read(req.admin, { op: 'attribution', workspaceId });
  }

  @Get('workspaces/:workspaceId/followup-class')
  followup(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string) {
    return this.service.read(req.admin, { op: 'followup-class', workspaceId });
  }

  @Get('workspaces/:workspaceId/leads')
  leads(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string) {
    return this.service.read(req.admin, { op: 'leads', workspaceId });
  }

  @Get('workspaces/:workspaceId/outbox')
  outbox(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string) {
    return this.service.read(req.admin, { op: 'outbox', workspaceId });
  }

  @Get('workspaces/:workspaceId/runs')
  runs(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string) {
    return this.service.read(req.admin, { op: 'runs', workspaceId });
  }

  @Get('workspaces/:workspaceId/traces')
  traces(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Query() query: unknown) {
    return this.service.read(req.admin, { op: 'traces', workspaceId, query });
  }

  @Get('workspaces/:workspaceId/campaign-plan-recoveries')
  recoveries(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Query() query: unknown) {
    return this.service.read(req.admin, { op: 'campaign-plan-recoveries', workspaceId, query });
  }

  @Get('workspaces/:workspaceId/event-quarantine')
  events(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Query() query: unknown) {
    return this.service.read(req.admin, { op: 'events', workspaceId, query });
  }

  @Get('workspaces/:workspaceId/event-quarantine/:eventId')
  event(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Param('eventId') eventId: string) {
    return this.service.read(req.admin, { op: 'event', workspaceId, eventId });
  }

  @Get('workspaces/:workspaceId/event-quarantine/:eventId/replays')
  history(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Param('eventId') eventId: string) {
    return this.service.read(req.admin, { op: 'history', workspaceId, eventId });
  }
}
