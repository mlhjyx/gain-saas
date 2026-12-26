import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { optionalIdempotencyKey } from '../shared/idempotency.service.js';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { PurchaseQuoteService } from './purchase-quote.service.js';

@Controller('api/purchases/quotes')
@UseGuards(TenantGuard)
export class PurchaseQuoteController {
  constructor(private readonly service: PurchaseQuoteService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(
    @Req() request: Request,
    @Query('projectId') projectId?: string,
    @Query('conversationId') conversationId?: string,
    @Query('includeFileDrafts') includeFileDrafts?: string,
  ) {
    return { data: await this.service.listQuotes(request.tenant!, {
      projectId, conversationId, includeFileDrafts: includeFileDrafts === 'true',
    }) };
  }

  @Post()
  @OwnsRequestIdempotency()
  async create(@Req() request: Request, @Body() body: unknown) {
    return { data: await this.service.createQuoteVersion(request.tenant!, body, optionalIdempotencyKey(request.get('Idempotency-Key'))) };
  }

  @Post(':quoteVersionId/confirm')
  @OwnsRequestIdempotency()
  async confirm(@Req() request: Request, @Param('quoteVersionId') quoteVersionId: string) {
    return { data: await this.service.confirmQuoteVersion(request.tenant!, quoteVersionId) };
  }

  @Post(':quoteVersionId/approve')
  @OwnsRequestIdempotency()
  async approve(@Req() request: Request, @Param('quoteVersionId') quoteVersionId: string) {
    return { data: await this.service.approveQuoteVersion(request.tenant!, quoteVersionId) };
  }

  @Post(':quoteVersionId/revoke')
  @OwnsRequestIdempotency()
  async revoke(
    @Req() request: Request,
    @Param('quoteVersionId') quoteVersionId: string,
    @Body() body: unknown,
  ) {
    return { data: await this.service.revokeQuoteVersion(request.tenant!, quoteVersionId, body) };
  }

  @Post(':quoteVersionId/external-dispatch')
  @OwnsRequestIdempotency()
  async recordExternalDispatch(
    @Req() request: Request,
    @Param('quoteVersionId') quoteVersionId: string,
    @Body() body: unknown,
  ) {
    return {
      data: await this.service.recordExternalDispatch(request.tenant!, quoteVersionId, body),
    };
  }

  @Post(':quoteVersionId/record-outcome')
  @OwnsRequestIdempotency()
  async recordOutcome(
    @Req() request: Request,
    @Param('quoteVersionId') quoteVersionId: string,
    @Body() body: unknown,
  ) {
    return { data: await this.service.recordQuoteOutcome(request.tenant!, quoteVersionId, body) };
  }

  @Post('dispatches/:dispatchId/customer-confirmed')
  @OwnsRequestIdempotency()
  async markCustomerConfirmed(
    @Req() request: Request,
    @Param('dispatchId') dispatchId: string,
  ) {
    return { data: await this.service.markCustomerConfirmed(request.tenant!, dispatchId) };
  }

  @Get(':quoteVersionId/attachments/:attachmentId')
  async downloadAttachment(
    @Req() request: Request,
    @Param('quoteVersionId') quoteVersionId: string,
    @Param('attachmentId') attachmentId: string,
    @Res() response: Response,
  ) {
    const file = await this.service.downloadQuoteAttachment(
      request.tenant!,
      quoteVersionId,
      attachmentId,
    );
    const asciiFallback = file.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(file.filename);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Type', file.mimeType);
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`,
    );
    response.send(file.bytes);
  }
}
