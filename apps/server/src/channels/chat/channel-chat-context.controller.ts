import {
  Body, Controller, Delete, Get, Header, HttpCode, HttpException, Param, Post, Put, Query, Req, UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { TenantGuard } from '../../tenant/tenant.guard.js';
import { ChatContextReferenceError, ChatContextService, ChatContextVersionError } from './chat-context.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

@Controller('api/channels/chat/conversations/:conversationId/context')
@UseGuards(TenantGuard)
export class ChannelChatContextController {
  constructor(private readonly context: ChatContextService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async read(@Req() req: Request, @Param('conversationId') conversationId: string) {
    if (!UUID.test(conversationId)) throw notFound();
    const links = await this.context.read(
      req.tenant!.workspaceId, conversationId,
      { userId: req.tenant!.userId, role: req.tenant!.role },
    );
    if (!links) throw notFound();
    return { data: links };
  }

  @Get('buyer-leads')
  @Header('Cache-Control', 'private, no-store')
  async buyerLeads(@Req() req: Request, @Param('conversationId') conversationId: string, @Query('q') search = '') {
    if (!UUID.test(conversationId)) throw notFound();
    if (typeof search !== 'string' || search.length > 160) throw invalidInput();
    const choices = await this.context.buyerChoices(
      req.tenant!.workspaceId,
      conversationId,
      search.trim(),
      { userId: req.tenant!.userId, role: req.tenant!.role },
    );
    if (!choices) throw notFound();
    return { data: choices };
  }

  @Post('buyer-leads')
  @Header('Cache-Control', 'private, no-store')
  async createBuyer(@Req() req: Request, @Param('conversationId') conversationId: string, @Body() raw: unknown) {
    if (!UUID.test(conversationId)) throw notFound();
    const parsed = buyerInput.safeParse(raw);
    if (!parsed.success) {
      throw new HttpException({ error: { code: 'CHAT_BUYER_INVALID', message: '请检查买家资料后重试' } }, 400);
    }
    const { workspaceId, userId, role } = req.tenant!;
    const { version, ...buyer } = parsed.data;
    try {
      const result = await this.context.createBuyer(workspaceId, conversationId, { userId, role }, buyer, version);
      if (!result) throw notFound();
      return { data: result };
    } catch (error) {
      this.handleWriteError(error);
    }
  }

  @Put()
  @Header('Cache-Control', 'private, no-store')
  async update(@Req() req: Request, @Param('conversationId') conversationId: string, @Body() raw: unknown) {
    if (!UUID.test(conversationId)) throw notFound();
    const { input, version } = parseInput(raw);
    try {
      const links = await this.context.update(
        req.tenant!.workspaceId, conversationId,
        { userId: req.tenant!.userId, role: req.tenant!.role }, input, version,
      );
      if (!links) throw notFound();
      return { data: links };
    } catch (error) {
      this.handleWriteError(error);
    }
  }

  @Delete()
  @HttpCode(204)
  async clear(
    @Req() req: Request, @Param('conversationId') conversationId: string,
    @Query('version') rawVersion?: string,
  ): Promise<void> {
    if (!UUID.test(conversationId)) throw notFound();
    const version = rawVersion === undefined ? undefined : parseVersion(rawVersion);
    try {
      const cleared = await this.context.clear(
        req.tenant!.workspaceId, conversationId,
        { userId: req.tenant!.userId, role: req.tenant!.role }, version,
      );
      if (!cleared) throw notFound();
    } catch (error) {
      this.handleWriteError(error);
    }
  }

  private handleWriteError(error: unknown): never {
    if (error instanceof ChatContextReferenceError) {
      throw new HttpException({ error: {
        code: 'CHAT_CONTEXT_REFERENCE_INVALID', message: '关联资料不存在或当前空间无权访问',
        referenceType: error.kind,
      } }, 422);
    }
    if (error instanceof ChatContextVersionError) {
      throw new HttpException({ error: {
        code: 'CHAT_CONTEXT_VERSION_CONFLICT', message: '关联已被其他成员更新，请刷新后重试',
      } }, 409);
    }
    throw error;
  }
}

const buyerInput = z.strictObject({
  name: z.string().trim().min(1).max(120).refine(text => !text.includes('\x00')),
  company: z.string().trim().min(1).max(160).refine(text => !text.includes('\x00')).optional(),
  email: z.email().max(254).optional(),
  phone: z.string().trim().max(40).regex(/^[\d+() .-]+$/)
    .refine(text => /^\d{6,20}$/.test(text.replace(/\D/g, ''))).optional(),
  version: z.number().int().min(1),
});

function parseInput(raw: unknown): {
  input: { leadRef?: null | string; customerRef?: null | string }; version?: number;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidInput();
  const record = raw as Record<string, unknown>;
  const allowed = ['leadRef', 'customerRef', 'version'];
  if (!Object.keys(record).some((key) => key === 'leadRef' || key === 'customerRef')) throw invalidInput();
  if (Object.keys(record).some((key) => !allowed.includes(key))) throw invalidInput();
  const input: { leadRef?: null | string; customerRef?: null | string } = {};
  for (const key of ['leadRef', 'customerRef']) {
    if (!(key in record)) continue;
    const value = record[key];
    if (value !== null && (typeof value !== 'string' || !UUID.test(value))) throw invalidInput(key);
    input[key as 'leadRef' | 'customerRef'] = value as null | string;
  }
  let version: number | undefined;
  if (record.version !== undefined) {
    if (typeof record.version !== 'number' || !Number.isSafeInteger(record.version) || record.version < 0) {
      throw invalidInput('version');
    }
    version = record.version;
  }
  return { input, version };
}

function parseVersion(raw: string): number {
  if (!/^\d+$/.test(raw)) throw invalidInput('version');
  return Number(raw);
}

function invalidInput(field?: string) {
  return new HttpException({
    error: {
      code: 'CHAT_CONTEXT_INPUT_INVALID',
      message: '关联引用必须为 UUID 或 null',
      ...(field ? { field } : {}),
    },
  }, 400);
}

function notFound() {
  return new HttpException({ error: { code: 'CHAT_CONVERSATION_NOT_FOUND', message: '会话不存在或无权访问' } }, 404);
}
