import { Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { IdempotencyPerActor } from '../shared/idempotency.interceptor.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { OutreachRecipientReviewService } from './outreach-recipient-review.service.js';

/** 疑似拒联待核：仅当前空间管理员，服务端在事务内再次核对管理员身份。 */
@Controller('api/outreach/recipient-reviews')
@UseGuards(TenantGuard, AdminGuard)
export class OutreachRecipientReviewController {
  constructor(private readonly reviews: OutreachRecipientReviewService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() req: Request, @Query() query: unknown) {
    return { data: await this.reviews.list(req.tenant!, query) };
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  async detail(@Req() req: Request, @Param('id', new ParseUUIDPipe()) id: string) {
    return { data: await this.reviews.detail(req.tenant!, id) };
  }

  @Get(':id/original')
  @Header('Cache-Control', 'private, no-store')
  async original(@Req() req: Request, @Param('id', new ParseUUIDPipe()) id: string) {
    return { data: await this.reviews.original(req.tenant!, id) };
  }

  // A previous decision receipt is specific to the acting reviewer.
  @Post(':id/release-company')
  @IdempotencyPerActor()
  async releaseCompany(@Req() req: Request, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: unknown) {
    return { data: await this.reviews.releaseCompany(req.tenant!, id, body) };
  }

  @Post(':id/decision')
  @IdempotencyPerActor()
  async decide(@Req() req: Request, @Param('id', new ParseUUIDPipe()) id: string, @Body() body: unknown) {
    return { data: await this.reviews.decide(req.tenant!, id, body) };
  }
}
