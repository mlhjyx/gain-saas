import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { AdminResourcesService } from './resources.service.js';

@Controller('ops/resources')
@UseGuards(AdminGuard)
export class AdminResourcesController {
  constructor(private readonly service: AdminResourcesService) {}

  @Get('providers')
  providers(@Req() req: AdminRequest) {
    return this.service.read(req.admin, {op:'providers'});
  }
  @Post('providers/:key/status') @HttpCode(200)
  providerStatus(@Req() req: AdminRequest, @Param('key') key: string, @Body() input: unknown) {
    return this.service.manage(req.admin, {op:'provider.status', key, input});
  }

  @Get('sources')
  sources(@Req() req: AdminRequest, @Query() query: unknown) {
    return this.service.read(req.admin, {op:'sources', query});
  }
  @Get('sources/:id')
  source(@Req() req: AdminRequest, @Param('id') id: string) {
    return this.service.read(req.admin, {op:'source', id});
  }
  @Post('sources')
  createSource(@Req() req: AdminRequest, @Body() input: unknown) {
    return this.service.manage(req.admin, {op:'source.create', input});
  }
  @Patch('sources/:id')
  updateSource(@Req() req: AdminRequest, @Param('id') id: string, @Body() input: unknown) {
    return this.service.manage(req.admin, {op:'source.update', id, input});
  }
  @Post('sources/:id/status') @HttpCode(200)
  sourceStatus(@Req() req: AdminRequest, @Param('id') id: string, @Body() input: unknown) {
    return this.service.manage(req.admin, {op:'source.status', id, input});
  }
  @Post('sources/:id/delete') @HttpCode(200)
  deleteSource(@Req() req: AdminRequest, @Param('id') id: string, @Body() input: unknown) {
    return this.service.manage(req.admin, {op:'source.delete', id, input});
  }

  @Get('channels')
  channels(@Req() req: AdminRequest) {
    return this.service.read(req.admin, {op:'channels'});
  }
  @Get('channels/:id')
  channel(@Req() req: AdminRequest, @Param('id') id: string) {
    return this.service.read(req.admin, {op:'channel', id});
  }
  @Post('channels')
  createChannel(@Req() req: AdminRequest, @Body() input: unknown) {
    return this.service.manage(req.admin, {op:'channel.create', input});
  }
  @Patch('channels/:id')
  updateChannel(@Req() req: AdminRequest, @Param('id') id: string, @Body() input: unknown) {
    return this.service.manage(req.admin, {op:'channel.update', id, input});
  }
  @Post('channels/:id/test') @HttpCode(200)
  testChannel(@Req() req: AdminRequest, @Param('id') id: string, @Body() input: unknown) {
    return this.service.manage(req.admin, {op:'channel.test', id, input: input ?? {}});
  }
  @Get('channels/:id/records')
  records(@Req() req: AdminRequest, @Param('id') id: string, @Query() query: unknown) {
    return this.service.read(req.admin, {op:'records', id, query});
  }
  @Post('channels/:id/records/review') @HttpCode(200)
  reviewRecords(@Req() req: AdminRequest, @Param('id') id: string, @Body() input: unknown) {
    return this.service.review(req.admin, {id, input});
  }

  @Get('schedules')
  schedules(@Req() req: AdminRequest) {
    return this.service.read(req.admin, {op:'schedules'});
  }
  @Get('workflows')
  workflows(@Req() req: AdminRequest, @Query() query: unknown) {
    return this.service.read(req.admin, {op:'workflows', query});
  }
  @Post('schedules')
  createSchedule(@Req() req: AdminRequest, @Body() input: unknown) {
    return this.service.manage(req.admin, {op:'schedule.create', input});
  }
  @Post('schedules/:id/:action') @HttpCode(200)
  scheduleAction(@Req() req: AdminRequest, @Param('id') id: string, @Param('action') action: string, @Body() input: unknown) {
    return this.service.manage(req.admin, {op:'schedule.action', id, action, input});
  }

  @Get('channel-runtime/summary')
  runtime(@Req() req: AdminRequest) {
    return this.service.read(req.admin, {op:'runtime'});
  }
  @Get('workspaces/:workspaceId/provider-attribution')
  attribution(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string) {
    return this.service.workspace(req.admin, {op:'attribution', workspaceId});
  }
  @Get('workspaces/:workspaceId/candidate-batches')
  batches(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Query() query: unknown) {
    return this.service.workspace(req.admin, {op:'batches', workspaceId, query});
  }
  @Get('workspaces/:workspaceId/channel-runtime/diagnostics')
  diagnostics(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string) {
    return this.service.workspace(req.admin, {op:'diagnostics', workspaceId});
  }
  @Get('workspaces/:workspaceId/channel-runtime/cleanup/:id')
  cleanup(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Param('id') id: string) {
    return this.service.workspace(req.admin, {op:'cleanup', workspaceId, id});
  }
  @Get('workspaces/:workspaceId/channel-runtime/publish-tasks/:id')
  publish(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Param('id') id: string) {
    return this.service.workspace(req.admin, {op:'publish', workspaceId, id});
  }
  @Get('workspaces/:workspaceId/dispatch-reviews')
  reviews(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Query() query: unknown) {
    return this.service.dispatch(req.admin, {op:'list', workspaceId, query});
  }
  @Post('workspaces/:workspaceId/dispatch-reviews/:id/actions') @HttpCode(200)
  decide(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Param('id') id: string, @Body() input: unknown) {
    return this.service.dispatch(req.admin, {op:'act', workspaceId, id, input});
  }
}
