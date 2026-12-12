import { Controller, Get, Header, HttpCode, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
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
  constructor(private readonly query: ChatQueryService) {}

  @Get('conversations')
  @Header('Cache-Control', 'private, no-store')
  async conversations(@Req() req: Request, @Query('limit') limit?: string, @Query('before') before?: string) {
    return { data: await this.query.listConversations(req.tenant!.workspaceId, { limit, before }) };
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
