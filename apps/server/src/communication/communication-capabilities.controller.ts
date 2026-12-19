import { mailPauseEnabled } from '../outreach/isolated-mail-pause.service.js';
import { Controller, Get, Header, Inject, Optional, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import type { AppConfig } from '../config/configuration.js';
import {
  formalManualReplyEnabled,
  MANUAL_REPLY_STUB,
  type ManualReplyMode,
  type ManualReplyStub,
} from '../outreach/manual-reply.types.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { communicationEnabled } from './communication-client.js';

@Controller('api/communication')
@UseGuards(TenantGuard)
export class CommunicationCapabilitiesController {
  constructor(
    @Optional() @Inject(APP_CONFIG) private readonly config?: Partial<AppConfig>,
    @Optional() @Inject(MANUAL_REPLY_STUB) private readonly stub?: ManualReplyStub,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  @Get('capabilities')
  @Header('Cache-Control', 'private, no-store')
  async read(@Req() req: Request) {
    const tenant = req.tenant!;
    const { role, workspaceId, userId } = tenant;
    if (this.stub?.mode === 'stub') {
      const manualReply = role === 'admin' && communicationEnabled('reply', workspaceId);
      const manualReplyMode: ManualReplyMode = manualReply ? 'stub' : 'disabled';
      return {
        data: {
          ...(mailPauseEnabled(tenant) ? { mailPause: true } : {}),
          manualReply,
          manualReplyMode,
          mail: communicationEnabled('mail', workspaceId),
          whatsapp: communicationEnabled('whatsapp', workspaceId),
        },
      };
    }

    let manualReply = false;
    if (role === 'admin' && formalManualReplyEnabled(this.config, workspaceId)) {
      if (this.prisma) {
        const activeAdmin = await this.prisma
          .withWorkspace(workspaceId, (tx) =>
            tx.$queryRaw<{ id: string }[]>`
              SELECT m.id FROM public.membership m
              JOIN public.users u ON u.id = m.user_id
              JOIN public.workspace w ON w.id = m.workspace_id
              WHERE m.workspace_id = ${workspaceId}::uuid
                AND m.user_id = ${userId}::uuid
                AND m.role = 'admin'
                AND m.status = 'active'
                AND u.status = 'active'
                AND w.status = 'ACTIVE'
              LIMIT 1`,
          )
          .catch(() => []);
        manualReply = activeAdmin.length === 1;
      } else {
        manualReply = true;
      }
    }

    const manualReplyMode: ManualReplyMode = manualReply ? 'formal' : 'disabled';
    return {
      data: {
        manualReply,
        manualReplyMode,
        mail: false,
        whatsapp: false,
      },
    };
  }
}
