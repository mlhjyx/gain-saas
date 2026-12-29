import { Controller, Get, Header, Param, Query, UseGuards } from '@nestjs/common';
import { OpsGuard } from '../../ops/ops.guard.js';
import { ChannelOpsDiagnosticsService } from './channel-ops-diagnostics.service.js';

@Controller('api/ops/channel-runtime')
@UseGuards(OpsGuard)
export class ChannelOpsDiagnosticsController {
  constructor(private readonly diagnosticsService: ChannelOpsDiagnosticsService) {}

  @Get('summary')
  @Header('Cache-Control', 'private, no-store')
  async summary() {
    return this.diagnosticsService.summary();
  }

  @Get('diagnostics')
  @Header('Cache-Control', 'private, no-store')
  async diagnostics(@Query('workspaceId') requestedWorkspace: unknown) {
    return this.diagnosticsService.diagnostics(requestedWorkspace);
  }

  @Get('cleanup/:requestId')
  @Header('Cache-Control', 'private, no-store')
  async cleanup(@Query('workspaceId') requestedWorkspace: unknown, @Param('requestId') rawId: string) {
    return this.diagnosticsService.cleanup(requestedWorkspace, rawId);
  }

  @Get('publish-tasks/:taskId')
  @Header('Cache-Control', 'private, no-store')
  async publishTask(@Query('workspaceId') requestedWorkspace: unknown, @Param('taskId') rawId: string) {
    return this.diagnosticsService.publishTask(requestedWorkspace, rawId);
  }
}
