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

  /** P0-01：只读判定 fromMe=true 对端是否属于当前账号下已有业务会话，绝不写 webhook_receipts、绝不落密文。 */
  @Post('personal-whatsapp/from-me-eligibility')
  @HttpCode(200)
  async personalWhatsappFromMeEligibility(@Req() req: Request) {
    return { data: await this.hooks.checkPersonalWhatsappFromMeEligibility(rawBody(req), req.headers) };
  }
}

@Controller('api/channels/chat')
@UseGuards(TenantGuard)
export class ChannelChatQueryController {
  constructor(
    private readonly query: ChatQueryService,
    private readonly repository: ChatReadRepository,
    private readonly prisma: PrismaService,
  ) {}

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
    const account = conversation.channel_account_id;
    const occurredAt = message.sent_at ?? message.created_at;
    const verifiedAccounts = await this.query.verifiedPurchaseAccounts(workspaceId, account);
    const source = await this.prisma.withWorkspace(workspaceId, async tx => {
      const space = await lockScope(tx, workspaceId);
      const actor = await actorForWrite(tx, req.tenant!);
      if (!space.purchaseMode) missing();
      requireActive(space.purchaseMode.mode);
      const seller = await intakeSeller(tx, workspaceId, space.purchaseMode.sellerCompanyId, actor, input.data.projectId);
      const [existing, duplicate] = await tx.purchaseSource.findMany({
        where: { workspaceId, origin: 'chat', kind: 'whatsapp', externalId: message.id, revision: 1 },
        take: 2,
      });
      if (existing) {
        if (duplicate || existing.sellerCompanyId !== seller ||
            existing.threadId !== conversation.id || existing.deliveryId !== null ||
            existing.occurredAt.getTime() !== occurredAt.getTime() ||
            (existing.account !== account && !verifiedAccounts.includes(existing.account))) {
          conflict('PURCHASE_SOURCE_CONFLICT', '同一来源版本已有不同内容，请核对原件或登记新修订');
        }
      }
      return ingestSource(tx, workspaceId, seller, {
        origin: 'chat', kind: 'whatsapp', externalId: message.id, account: existing?.account ?? account,
        threadId: conversation.id, occurredAt, revision: 1,
        summary: existing?.summary ?? 'WHATSAPP_INBOUND',
      });
    });
    return { data: { sourceId: source.id, projectId: null } };
  }

  /** A5：多条已核实入站消息一步归入已有或新建采购项目。 */
  @Post('conversations/:conversationId/messages/assign-purchase')
  @OwnsRequestIdempotency()
  @Header('Cache-Control', 'private, no-store')
  async assignPurchase(
    @Req() req: Request,
    @Param('conversationId') conversationId: string,
    @Body() raw: unknown = {},
  ) {
    return {
      data: await this.query.assignMessagesToPurchase(req.tenant!, conversationId, raw),
    };
  }

  /** A5：采购来源安全回看原消息（严格核验同号重绑连续性证明）。 */
  @Get('purchase-sources/:sourceId/message')
  @Header('Cache-Control', 'private, no-store')
  async purchaseSourceMessage(
    @Req() req: Request,
    @Param('sourceId') sourceId: string,
  ) {
    return {
      data: await this.query.readPurchaseSourceMessage(req.tenant!, sourceId),
    };
  }

  @Get('conversations')
  @Header('Cache-Control', 'private, no-store')
  async conversations(
    @Req() req: Request,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
    @Query('q') q?: string,
    @Query('filter') filter?: string,
  ) {
    return {
      data: await this.query.listConversations(req.tenant!, { limit, before, q, filter }),
    };
  }

  /** A1：深链直达单条会话。 */
  @Get('conversations/:conversationId')
  @Header('Cache-Control', 'private, no-store')
  async conversation(
    @Req() req: Request,
    @Param('conversationId') conversationId: string,
  ) {
    return {
      data: await this.query.getConversation(req.tenant!, conversationId),
    };
  }

  /** A1：更新当前登录成员个人已读水位。 */
  @Post('conversations/:conversationId/read')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async markRead(
    @Req() req: Request,
    @Param('conversationId') conversationId: string,
    @Body() raw: unknown = {},
  ) {
    return {
      data: await this.query.markRead(req.tenant!, conversationId, raw),
    };
  }

  /** A2：手机端处理手工补记（独立于 chat_messages，不伪造设备回执）。 */
  @Post('conversations/:conversationId/manual-notes')
  @Header('Cache-Control', 'private, no-store')
  async createManualNote(
    @Req() req: Request,
    @Param('conversationId') conversationId: string,
    @Body() raw: unknown = {},
  ) {
    return {
      data: await this.query.createManualNote(req.tenant!, conversationId, raw),
    };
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
      data: await this.query.findVerifiedInboundWhatsapp(req.tenant!, { leadId, phone }),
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
    return {
      data: await this.query.listMessages(req.tenant!, conversationId, { limit, before }),
    };
  }

  /** A3：重取入站缺失媒体并补回原消息附件。 */
  @Post('conversations/:conversationId/messages/:messageId/attachments/retry')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async retryAttachment(
    @Req() req: Request,
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
  ) {
    return {
      data: await this.query.retryInboundAttachment(req.tenant!, conversationId, messageId),
    };
  }

  @Get('conversations/:conversationId/messages/:messageId/attachments/:attachmentId')
  async attachment(
    @Req() req: Request,
    @Res() res: Response,
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
    @Param('attachmentId') attachmentId: string,
    @Query('download') download?: string,
  ) {
    const forceDownload = download === '1' || download === 'true';
    const stream = await this.query.readAttachment(
      req.tenant!.workspaceId, conversationId, messageId, attachmentId, forceDownload,
    );
    res.setHeader('Content-Type', stream.contentType);
    res.setHeader('Content-Length', String(stream.contentLength));
    res.setHeader('Content-Disposition', stream.contentDisposition);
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
