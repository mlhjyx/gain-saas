import { LeadWaService } from './lead-wa.service.js';
import {
  Controller, Get, Header, Headers, HttpCode, HttpException, Param, Post, Req, Res, UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { OwnsRequestIdempotency } from '../../shared/idempotency.interceptor.js';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { ChatCommandService } from './chat-command.service.js';

const MAX_ENCODED_BODY_BYTES = 30 * 1024 * 1024;

@Controller('api/channels/chat')
@UseGuards(TenantGuard)
export class ChannelChatCommandController {
  constructor(private readonly commands: ChatCommandService, private readonly leads: LeadWaService) {}

  @Post('conversations/:conversationId/messages')
  @OwnsRequestIdempotency()
  @HttpCode(202)
  @Header('Cache-Control', 'private, no-store')
  async submit(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param('conversationId') conversationId: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const raw = await readJsonBody(req);
    await this.leads.recheckOrigin(req.tenant!, conversationId);
    const result = await this.commands.submit(req.tenant!, conversationId, raw, idempotencyKey ?? '');
    res.status(202);
    return {
      data: {
        commandId: result.commandId,
        replayed: result.replayed,
        replyMode: result.replyMode,
        ...(result.quoteDispatchId ? { quoteDispatchId: result.quoteDispatchId } : {}),
      },
    };
  }

  @Get('commands/:commandId')
  @Header('Cache-Control', 'private, no-store')
  async status(@Req() req: Request, @Param('commandId') commandId: string) {
    return { data: await this.commands.status(req.tenant!, commandId) };
  }
}

async function readJsonBody(req: Request): Promise<unknown> {
  const contentType = String(req.headers['content-type'] ?? '');
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw badRequest('CHAT_COMMAND_CONTENT_TYPE_INVALID', '请求必须为 application/json');
  }
  const declared = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_ENCODED_BODY_BYTES) {
    throw payloadTooLarge();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > MAX_ENCODED_BODY_BYTES) throw payloadTooLarge();
    chunks.push(buffer);
  }
  if (total === 0) throw badRequest('CHAT_COMMAND_EMPTY', '请求体为空');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw badRequest('CHAT_COMMAND_INVALID', '请求体不是合法 JSON');
  }
}

function badRequest(code: string, message: string) {
  return new HttpException({ error: { code, message } }, 400);
}

function payloadTooLarge() {
  return new HttpException({ error: { code: 'CHAT_COMMAND_PAYLOAD_TOO_LARGE', message: '请求体超过 30 MiB' } }, 413);
}
