import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AdminBridgeAction, AdminBridgeGuard, type AdminBridgeRequest } from './admin-bridge.guard.js';
import { AdminBridgeWorkspaceService } from './admin-bridge-workspace.service.js';

@Controller('api/internal/admin-bridge/ops/workspaces')
@UseGuards(AdminBridgeGuard)
export class AdminBridgeWorkspaceController {
  constructor(private readonly workspaces: AdminBridgeWorkspaceService) {}

  @Get()
  @AdminBridgeAction('workspace.list.read')
  @Header('Cache-Control', 'no-store')
  list() {
    return this.workspaces.list();
  }

  @Get(':workspaceId/detail')
  @AdminBridgeAction('workspace.detail.read')
  @Header('Cache-Control', 'no-store')
  detail(@Param('workspaceId', ParseUUIDPipe) workspaceId: string) {
    return this.workspaces.detail(workspaceId.toLowerCase());
  }

  @Get(':workspaceId/diagnose')
  @AdminBridgeAction('workspace.diagnose.read')
  @Header('Cache-Control', 'no-store')
  diagnose(@Param('workspaceId', ParseUUIDPipe) workspaceId: string) {
    return this.workspaces.diagnose(workspaceId.toLowerCase());
  }

  @Post(':workspaceId/status')
  @HttpCode(200)
  @AdminBridgeAction('workspace.status.update')
  @Header('Cache-Control', 'no-store')
  updateStatus(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() rawBody: unknown,
    @Req() req: AdminBridgeRequest,
  ) {
    return this.workspaces.updateStatus(workspaceId.toLowerCase(), req.adminBridge.actorId, rawBody);
  }
}
