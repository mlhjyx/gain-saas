import { Body, Controller, Get, Header, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { IsolatedMailPause } from '../outreach/isolated-mail-pause.service.js';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { TenantGuard } from '../tenant/tenant.guard.js';

/** Purchase views can request a decision, but only the mail adapter can change its own synthetic job. */
@Controller('api/channels/chat/conversations/:conversationId/mail-pause')
@UseGuards(TenantGuard, AdminGuard)
export class MailPauseController {
  constructor(private readonly mail: IsolatedMailPause) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async preview(@Req() req: Request, @Param('conversationId') id: string) {
    return { data: await this.mail.preview(req.tenant!, id) };
  }

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @OwnsRequestIdempotency()
  async pause(@Req() req: Request, @Param('conversationId') id: string, @Body() body: unknown) {
    return { data: await this.mail.pause(req.tenant!, id, body) };
  }
}
