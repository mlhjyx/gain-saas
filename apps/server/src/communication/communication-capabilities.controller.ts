import { mailPauseEnabled } from '../outreach/isolated-mail-pause.service.js';
import { Controller, Get, Header, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { communicationEnabled } from './communication-client.js';

@Controller('api/communication')
@UseGuards(TenantGuard)
export class CommunicationCapabilitiesController {
  @Get('capabilities')
  @Header('Cache-Control', 'private, no-store')
  read(@Req() req: Request) {
    const { role, workspaceId } = req.tenant!;
    return { data: {
      ...(mailPauseEnabled(req.tenant!) ? { mailPause: true } : {}),
      manualReply: role === 'admin' && communicationEnabled('reply', workspaceId),
      mail: communicationEnabled('mail', workspaceId),
      whatsapp: communicationEnabled('whatsapp', workspaceId),
    } };
  }
}
