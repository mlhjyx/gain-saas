import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { OutreachInboundThreadsService } from './outreach-inbound-threads.service.js';

/**
 * 纯入站多轮会话收件箱与归属纠偏接口（B3-3）：
 * - 工作空间管理员与成员均可查看「站外首次来询」多轮会话并将归错会话改挂到正确客户或线索；
 * - 每次归属与改挂均在工作空间事务内做版本并发校验并写入租户审计日志，不虚构寻源来源或引擎采纳。
 */
@Controller('api/outreach/inbound-threads')
@UseGuards(TenantGuard)
export class OutreachInboundThreadsController {
  constructor(private readonly inboundThreads: OutreachInboundThreadsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() req: Request, @Query() query: Record<string, unknown>) {
    return { data: await this.inboundThreads.listPage(req.tenant!, query) };
  }

  @Get(':threadId')
  @Header('Cache-Control', 'private, no-store')
  async detail(@Req() req: Request, @Param('threadId', new ParseUUIDPipe()) threadId: string) {
    return { data: await this.inboundThreads.detail(req.tenant!, threadId) };
  }

  @Get(':threadId/targets')
  @Header('Cache-Control', 'private, no-store')
  async targets(
    @Req() req: Request,
    @Param('threadId', new ParseUUIDPipe()) threadId: string,
    @Query('q') q?: string,
  ) {
    return { data: await this.inboundThreads.listTargets(req.tenant!, threadId, q ?? '') };
  }

  // The transaction locks the thread and consumes expectedVersion once. Never replay stored message content.
  @Post(':threadId/attribution')
  @OwnsRequestIdempotency()
  @Header('Cache-Control', 'private, no-store')
  async updateAttribution(
    @Req() req: Request,
    @Param('threadId', new ParseUUIDPipe()) threadId: string,
    @Body() body: unknown,
  ) {
    return { data: await this.inboundThreads.updateAttribution(req.tenant!, threadId, body) };
  }
}
