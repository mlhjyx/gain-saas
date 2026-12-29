import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { IdempotencyPerActor } from '../shared/idempotency.interceptor.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { OutreachIngestService } from './outreach-ingest.service.js';
import { OutreachImapPoller } from './outreach-imap.poller.js';
import { OutreachReplyService } from './outreach-reply.service.js';

const replyBody = z.object({
  commandId: z.string().uuid().optional(),
  contactRef: z.string().uuid(),
  recipientEmail: z.string().trim().email().max(320).optional(),
  // COMPLAINT：ARF 投诉报告或人工录入，进投诉率熔断（P4-02 v1）。
  kind: z.enum(['REPLY', 'BOUNCE', 'UNSUBSCRIBE', 'COMPLAINT']).optional(),
  classification: z
    .enum(['POSITIVE', 'NEUTRAL', 'NEGATIVE', 'DELETION_REQUEST', 'OUT_OF_OFFICE', 'UNKNOWN'])
    .optional(),
  subject: z.string().trim().max(300).optional(),
  snippet: z.string().trim().max(500).optional(),
  externalId: z.string().trim().max(256).optional(),
  receivedAt: z.string().datetime().optional(),
  saoId: z.string().uuid().optional(),
});

const ingestBody = z.object({
  /** 入站邮件原文（RFC822；默认 ≤256KB，开启 allowExtendedReview 时受控放宽至 2MB 供完整复核）。 */
  raw: z.string().min(1),
  /** 可选：显式关联已接受商机 SAO（缺省时自动按联系人归因）。 */
  saoId: z.string().uuid().optional(),
  /** S-98：截断或大邮件受控完整复核（上限 2MB、MIME 深度 12）。 */
  allowExtendedReview: z.boolean().optional(),
});

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

/** M2 步 11-4：入站回复/退信/退订回写（append-only，按意图决定是否停发）。 */
@Controller('api/outreach/replies')
@UseGuards(TenantGuard)
export class OutreachReplyController {
  constructor(
    private readonly replies: OutreachReplyService,
    private readonly ingestService: OutreachIngestService,
    private readonly imap: OutreachImapPoller,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() req: Request, @Query('before') before?: string) {
    if (before !== undefined && !z.string().uuid().safeParse(before).success) invalid('无效的回信分页标识');
    return { data: await this.replies.list(req.tenant!, 100, before) };
  }

  @Get('sent-history')
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async history(@Req() req: Request, @Query('before') before?: string) {
    if (before !== undefined && !z.string().uuid().safeParse(before).success) invalid('无效的分页标识');
    return { data: await this.replies.sentHistory(req.tenant!, before) };
  }

  @Get(':replyId/body')
  @Header('Cache-Control', 'private, no-store')
  async body(
    @Req() req: Request,
    @Param('replyId', new ParseUUIDPipe()) replyId: string,
    @Query('full') full?: string,
  ) {
    const fullReview = full === 'true' || full === '1';
    return {
      data: await this.imap.readReplyBody(req.tenant!.workspaceId, replyId, {
        ...(fullReview ? { full: true } : {}),
      }, req.tenant!),
    };
  }

  /** 回复建议和可复制的草稿。 */
  @Get(':replyId/copilot')
  @Header('Cache-Control', 'private, no-store')
  async copilot(@Req() req: Request, @Param('replyId') replyId: string) {
    return { data: await this.replies.getCopilotDraft(req.tenant!, replyId) };
  }

  @Post()
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async record(@Req() req: Request, @Body() body: unknown) {
    const parsed = replyBody.safeParse(body);
    if (!parsed.success) invalid('回复字段不合法');
    return { data: await this.replies.record(req.tenant!, parsed.data) };
  }

  /**
   * 手动触发当前工作空间信箱的一次增量 IMAP 同步（供「回复」页刷新按钮联动）：
   * S-163：工作空间成员也可请求一次受防抖冷却（OUTREACH_IMAP_MANUAL_SYNC_COOLDOWN_MS）与 DB 租约锁保护的增量同步；
   * 人工录入（POST /replies）与原信导入（POST /replies/ingest）仍限管理员。
   */
  @Post('sync')
  @HttpCode(200)
  @IdempotencyPerActor()
  @Header('Cache-Control', 'private, no-store')
  async sync(@Req() req: Request) {
    return { data: await this.imap.syncWorkspaceMailboxes(req.tenant!.workspaceId, undefined, req.tenant!) };
  }

  /**
   * 入站邮件 ingest（P4-06 + S-98）：解析回复/DSN 退信/ARF 投诉，按原始 Message-ID 归因到发送台账，
   * 写 outreach_reply 并按「回复即停」语义压制（软退信只计数不压制）。IMAP 轮询走同一服务。
   */
  @Post('ingest')
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async ingest(@Req() req: Request, @Body() body: unknown) {
    const parsed = ingestBody.safeParse(body);
    if (!parsed.success) invalid('raw 必填（邮件原文）');
    return {
      data: await this.ingestService.ingest(req.tenant!, parsed.data.raw, {
        saoId: parsed.data.saoId,
        allowExtendedReview: parsed.data.allowExtendedReview,
      }),
    };
  }
}
