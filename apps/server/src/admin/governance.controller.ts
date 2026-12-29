import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { AdminGovernanceService } from './governance.service.js';

@Controller('ops/governance')
@UseGuards(AdminGuard)
export class AdminGovernanceController {
  constructor(private readonly service: AdminGovernanceService) {}

  @Get('audit')
  @Header('Cache-Control', 'no-store')
  audit(@Req() req: AdminRequest, @Query() query: unknown) {
    return this.service.read(req.admin, { op: 'audit', query });
  }

  @Get('agents')
  @Header('Cache-Control', 'no-store')
  agents(@Req() req: AdminRequest) {
    return this.service.read(req.admin, { op: 'agents' });
  }

  @Post('agents/:agentKey/status')
  @HttpCode(200)
  status(@Req() req: AdminRequest, @Param('agentKey') agentKey: string, @Body() input: unknown) {
    return this.service.manage(req.admin, { op: 'agent.status', agentKey, input });
  }

  @Get('workspaces/:workspaceId/purge')
  @Header('Cache-Control', 'no-store')
  purge(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string) {
    return this.service.read(req.admin, { op: 'purge', workspaceId });
  }

  @Post('workspaces/:workspaceId/purge/approvals')
  @HttpCode(201)
  request(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Body() input: unknown) {
    return this.service.manage(req.admin, { op: 'purge.request', workspaceId, input });
  }

  @Post('workspaces/:workspaceId/purge/approvals/:approvalId/approve')
  @HttpCode(200)
  approve(
    @Req() req: AdminRequest,
    @Param('workspaceId') workspaceId: string,
    @Param('approvalId') approvalId: string,
    @Body() input: unknown,
  ) {
    return this.service.manage(req.admin, { op: 'purge.approve', workspaceId, approvalId, input });
  }

  @Post('workspaces/:workspaceId/purge')
  @HttpCode(200)
  execute(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Body() input: unknown) {
    return this.service.manage(req.admin, { op: 'purge.execute', workspaceId, input });
  }

  @Post('workspaces/:workspaceId/purge/retry')
  @HttpCode(200)
  retry(@Req() req: AdminRequest, @Param('workspaceId') workspaceId: string, @Body() input: unknown) {
    return this.service.manage(req.admin, { op: 'purge.retry', workspaceId, input });
  }
}
