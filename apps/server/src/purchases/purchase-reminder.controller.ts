import { Body, Controller, Get, Header, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { PurchaseReminderService } from './purchase-reminder.service.js';

@Controller('api/channels/chat/reminders')
@UseGuards(TenantGuard)
export class PurchaseReminderController {
  constructor(private readonly service: PurchaseReminderService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(
    @Req() request: Request,
    @Query('conversationId') conversationId?: string,
    @Query('status') status?: string,
  ) {
    return { data: await this.service.list(request.tenant!, { conversationId, status }) };
  }

  @Post()
  @OwnsRequestIdempotency()
  async create(@Req() request: Request, @Body() body: unknown) {
    return { data: await this.service.create(request.tenant!, body) };
  }

  @Patch(':reminderId')
  @OwnsRequestIdempotency()
  async update(
    @Req() request: Request,
    @Param('reminderId') reminderId: string,
    @Body() body: unknown,
  ) {
    return { data: await this.service.update(request.tenant!, reminderId, body) };
  }
}
