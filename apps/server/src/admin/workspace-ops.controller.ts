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
import { AdminGuard, type AdminRequest } from './access.guard.js';
import { AdminWorkspaceOpsService } from './workspace-ops.service.js';

@Controller('workspaces')
@UseGuards(AdminGuard)
export class AdminWorkspaceOpsController {
  constructor(private readonly workspaces: AdminWorkspaceOpsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() req: AdminRequest) {
    return this.workspaces.list(req.admin);
  }

  @Get(':workspaceId/detail')
  @Header('Cache-Control', 'no-store')
  detail(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) workspaceId: string) {
    return this.workspaces.detail(req.admin, workspaceId.toLowerCase());
  }

  @Get(':workspaceId/diagnose')
  @Header('Cache-Control', 'no-store')
  diagnose(@Req() req: AdminRequest, @Param('workspaceId', ParseUUIDPipe) workspaceId: string) {
    return this.workspaces.diagnose(req.admin, workspaceId.toLowerCase());
  }

  @Post(':workspaceId/status')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  updateStatus(
    @Req() req: AdminRequest,
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() body: unknown,
  ) {
    return this.workspaces.updateStatus(req.admin, workspaceId.toLowerCase(), body);
  }
}
