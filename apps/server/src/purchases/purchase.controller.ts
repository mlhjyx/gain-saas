import { Body, Controller, Get, Header, Optional, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { PrismaService } from '../shared/prisma.service.js';
import { ContactAvatarsService } from '../tenant/contact-avatars.service.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { readPurchases } from './purchase-read.js';
import { PurchaseService } from './purchase.service.js';

@Controller('api/purchases')
@UseGuards(TenantGuard)
export class PurchaseController {
  constructor(
    private readonly db: PrismaService,
    private readonly service: PurchaseService,
    @Optional() private readonly contactAvatars?: ContactAvatarsService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async read(@Req() request: Request, @Query() query: unknown) {
    return { data: await readPurchases(this.db, request.tenant!, query, this.contactAvatars) };
  }

  @Post('actions')
  @OwnsRequestIdempotency()
  async action(@Req() request: Request, @Body() body: unknown) {
    return { data: await this.service.act(request.tenant!, body) };
  }
}
