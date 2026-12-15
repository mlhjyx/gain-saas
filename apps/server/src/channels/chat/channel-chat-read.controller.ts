import { OwnsRequestIdempotency } from '../../shared/idempotency.interceptor.js';
import { PrismaService } from '../../shared/prisma.service.js';
import { actorForWrite, intakeSeller, lockScope, requireActive } from '../../purchases/purchase-scope.js';
import { ingestSource } from '../../purchases/purchase-sources.js';
import { conflict, invalid, missing, uuid } from '../../purchases/purchase-command.js';
import { ChatReadRepository } from './chat-read.repository.js';
import { z } from 'zod';
import { Body, Controller, Get, Header, HttpCode, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { ChatHooksService } from './chat-hooks.service.js';
import { ChatQueryService } from './chat-query.service.js';

@Controller('api/channels/hooks')
export class ChannelChatHooksController {
  constructor(private readonly hooks: ChatHooksService) {}

  @Post('chatwoot')
  @HttpCode(202)
  async chatwoot(@Req() req: Request) {
    return { data: await this.hooks.handleChatwoot(rawBody(req), req.headers) };
  }

  @Post('personal-whatsapp')
  @HttpCode(202)
  async personalWhatsapp(@Req() req: Request) {
    return { data: await this.hooks.handlePersonalWhatsapp(rawBody(req), req.headers) };
  }
}

@Controller('api/channels/chat')
@UseGuards(TenantGuard)
export class ChannelChatQueryController {
  constructor(private readonly query: ChatQueryService, private readonly repository: ChatReadRepository,
    private readonly prisma: PrismaService) {}

  @Post('conversations/:conversationId/messages/:messageId/purchase-source')
  @OwnsRequestIdempotency()
  async purchaseSource(@Req() req: Request, @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string, @Body() raw: unknown = {}) {
    const input = z.strictObject({ projectId: uuid.optional() }).safeParse(raw);
    if (!input.success) invalid();
    const { workspaceId } = req.tenant!;
    if (!uuid.safeParse(conversationId).success || !uuid.safeParse(messageId).success) invalid();
    const conversation = await this.repository.getConversation(workspaceId, conversationId);
    const message = await this.repository.getMessage(workspaceId, conversationId, messageId);
    if (!conversation || !message || message.conversation_id !== conversation.id || message.direction !== 'incoming') missing();
    const source = await this.prisma.withWorkspace(workspaceId, async tx => {
      const space = await lockScope(tx, workspaceId);
      await actorForWrite(tx, req.tenant!);
      if (!space.purchaseMode) missing();
      requireActive(space.purchaseMode.mode);
      const seller = await intakeSeller(tx, workspaceId, space.purchaseMode.sellerCompanyId, input.data.projectId);
      const existing = await tx.purchaseSource.findFirst({
        where: { workspaceId, origin: 'chat', kind: 'whatsapp', externalId: message.id, revision: 1 },
        orderBy: { createdAt: 'asc' },
      });
      if (existing) {
        if (existing.sellerCompanyId !== seller) {
          conflict('PURCHASE_SOURCE_CONFLICT', '同一来源版本已有不同内容，请核对原件或登记新修订');
        }
        return existing;
      }
      return ingestSource(tx, workspaceId, seller, {
        origin: 'chat', kind: 'whatsapp', externalId: message.id, account: conversation.channel_account_id,
        threadId: conversation.id, occurredAt: message.sent_at ?? message.created_at, revision: 1,
        summary: 'WHATSAPP_INBOUND',
      });
    });
    return { data: { sourceId: source.id, projectId: null } };
  }

  @Get('conversations')
  @Header('Cache-Control', 'private, no-store')
  async conversations(@Req() req: Request, @Query('limit') limit?: string, @Query('before') before?: string) {
    return { data: await this.query.listConversations(req.tenant!.workspaceId, { limit, before }) };
  }

  /** S-114：查询线索/号码在当前空间是否已有已核实客户来询的 WhatsApp 原会话（仅用于原会话回复判断）。 */
  @Get('verified-inbound')
  @Header('Cache-Control', 'private, no-store')
  async verifiedInbound(
    @Req() req: Request,
    @Query('leadId') leadId?: string,
    @Query('phone') phone?: string,
  ) {
    return {
      data: await this.query.findVerifiedInboundWhatsapp(req.tenant!.workspaceId, { leadId, phone }),
    };
  }

  @Get('conversations/:conversationId/messages')
  @Header('Cache-Control', 'private, no-store')
  async messages(
    @Req() req: Request,
    @Param('conversationId') conversationId: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    return { data: await this.query.listMessages(req.tenant!.workspaceId, conversationId, { limit, before }) };
  }

  @Get('conversations/:conversationId/messages/:messageId/attachments/:attachmentId')
  async attachment(
    @Req() req: Request,
    @Res() res: Response,
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
    @Param('attachmentId') attachmentId: string,
  ) {
    const stream = await this.query.readAttachment(
      req.tenant!.workspaceId, conversationId, messageId, attachmentId,
    );
    res.setHeader('Content-Type', stream.contentType);
    res.setHeader('Content-Length', String(stream.contentLength));
    res.setHeader('Content-Disposition', 'inline; filename="' + stream.filename + '"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(stream.body);
  }
}

function rawBody(req: Request): Buffer {
  const body: unknown = req.body;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body);
  return Buffer.alloc(0);
}
