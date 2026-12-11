import { Controller, Get, Header, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AdminGuard } from '../../tenant/admin.guard.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { ChatProvisioningService } from './chat-provisioning.service.js';

@Controller('api/channels/chat')
@UseGuards(TenantGuard)
export class ChannelChatProvisioningController {
  constructor(private readonly provisioning: ChatProvisioningService) {}

  @Get('provisioning')
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async status(@Req() req: Request) {
    return { data: await this.provisioning.status(req.tenant!.workspaceId) };
  }

  @Post('provision')
  @UseGuards(AdminGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async provision(@Req() req: Request) {
    return { data: await this.provisioning.provision(req.tenant!.workspaceId, req.tenant!.userId) };
  }
}
