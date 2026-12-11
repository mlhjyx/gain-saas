import { Controller, Get, Header, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { ChannelCapabilitiesService } from './channel-capabilities.service.js';

@Controller('api/channels')
@UseGuards(TenantGuard)
export class ChannelCapabilitiesController {
  constructor(private readonly capabilities: ChannelCapabilitiesService) {}

  @Get('capabilities')
  @Header('Cache-Control', 'private, no-store')
  async getCapabilities(@Req() request: Request) {
    const { workspaceId, userId } = request.tenant!;
    return { data: await this.capabilities.getCapabilities({ workspaceId, userId }) };
  }
}
