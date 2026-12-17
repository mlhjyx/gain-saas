import { PurchaseReminderService } from '../../purchases/purchase-reminder.service.js';
import { Body, Inject, Controller, Header, Headers, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { OwnsRequestIdempotency } from '../../shared/idempotency.interceptor.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { ChatCommunicationService } from './chat-communication.service.js';

@Controller('api/channels/chat/conversations/:conversationId')
@UseGuards(TenantGuard)
export class ChatCommunicationController {
  constructor(@Inject(ChatCommunicationService) private readonly service: ChatCommunicationService,
    @Inject(PurchaseReminderService) private readonly reminders: PurchaseReminderService) {}

  @Post('commitment-candidate')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @OwnsRequestIdempotency()
  async candidate(@Req() req: Request, @Param('conversationId') id: string, @Body() body: unknown) {
    return { data: await this.service.commitment(req.tenant!, id, body) };
  }

  @Post('commitment-reminder')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @OwnsRequestIdempotency()
  async reminder(@Req() req: Request, @Param('conversationId') id: string, @Body() body: unknown) {
    return { data: await this.service.confirmCommitment(req.tenant!, id, body, this.reminders) };
  }

  @Post('translations')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @OwnsRequestIdempotency()
  async translate(@Req() req: Request, @Param('conversationId') id: string, @Body() body: unknown) {
    return { data: await this.service.translate(req.tenant!, id, body) };
  }

  @Post('reply-suggestion')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @OwnsRequestIdempotency()
  async suggest(
    @Req() req: Request,
    @Param('conversationId') id: string,
    @Body() body: unknown,
    @Headers('x-communication-locale') locale?: string,
  ) {
    return { data: await this.service.suggest(req.tenant!, id, body, locale) };
  }
}
