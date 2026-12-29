import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { enterpriseOperator } from './mailbox-receipts.js';
import { CheckDispatchReceipt } from './mailbox-send-receipts.js';
import { z } from 'zod';
import { AdminGuard } from '../tenant/admin.guard.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { draftBody } from './outreach-batch.controller.js';
import { OutreachEmailsService } from './outreach-emails.service.js';

const createEmailBody = draftBody.extend({
  campaignId: z.string().uuid().optional(),
  experimentId: z.string().uuid().optional(),
  mailboxId: z.string().uuid().optional(),
  clientRequestId: z.string().uuid().optional(),
});

const preflightEmailsBody = z
  .object({
    draftIds: z.array(z.string().uuid()).min(1).max(200),
    mailboxId: z.string().uuid().optional(),
  })
  .strict();

const sendEmailsBody = z
  .object({
    draftIds: z.array(z.string().uuid()).min(1).max(200),
    mailboxId: z.string().uuid().optional(),
    overrideSendWindow: z.boolean().optional(),
    overrideDraftIds: z.array(z.string().uuid()).max(200).optional(),
    deferDraftIds: z.array(z.string().uuid()).max(200).optional(),
  })
  .strict();

const submitEmailsBody = z
  .object({
    draftIds: z.array(z.string().uuid()).min(1).max(200),
  })
  .strict();

const listEmailsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().trim().min(1).max(256).optional(),
});

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

/**
 * 单封邮件直接建稿、可视化列表读取与勾选一键统一发送接口（零 DB 迁移）。
 * 底层完整复用 OutreachBatch / OutreachDraft / FollowupTouch / ExecutionAuthorization v2 与既有发送合规门禁。
 */
@Controller('api/outreach/emails')
@UseGuards(TenantGuard)
export class OutreachEmailsController {
  constructor(private readonly emails: OutreachEmailsService) {}

  @Get()
  async list(@Req() req: Request, @Query() query: Record<string, unknown>) {
    const parsed = listEmailsQuery.safeParse(query ?? {});
    if (!parsed.success) invalid('列表分页参数不合法');
    return { data: await this.emails.listEmails(req.tenant!, parsed.data) };
  }

  @Post()
  async create(@Req() req: Request, @Body() body: unknown) {
    const parsed = createEmailBody.safeParse(body);
    if (!parsed.success) invalid('草稿字段不合法');
    return { data: await this.emails.createEmail(req.tenant!, parsed.data) };
  }

  @Patch(':draftId')
  async update(
    @Req() req: Request,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
  ) {
    const parsed = draftBody.safeParse(body);
    if (!parsed.success) invalid('草稿字段不合法');
    return { data: await this.emails.updateEmail(req.tenant!, draftId, parsed.data) };
  }

  @Delete(':draftId')
  async remove(@Req() req: Request, @Param('draftId') draftId: string) {
    return { data: await this.emails.deleteEmail(req.tenant!, draftId) };
  }

  @Post(':draftId/marketing-evidence')
  @UseGuards(AdminGuard)
  async marketingEvidence(@Req() req: Request, @Param('draftId') draftId: string, @Body() body: unknown) {
    return { data: await this.emails.recordMarketingEvidence(req.tenant!, draftId, body) };
  }

  // Do not serve a previous preflight for a different person or mailbox version.
  @Post('preflight')
  @OwnsRequestIdempotency()
  async preflight(@Req() req: Request, @Body() body: unknown) {
    const parsed = preflightEmailsBody.safeParse(body ?? {});
    if (!parsed.success) {
      invalid(parsed.error.issues[0]?.message ?? '请至少勾选一封有效邮件进行发送前预检');
    }
    return { data: await this.emails.preflightEmails(req.tenant!, parsed.data) };
  }

  @Post('send')
  @CheckDispatchReceipt()
  @UseGuards(AdminGuard)
  async send(@Req() req: Request, @Body() body: unknown) {
    const parsed = sendEmailsBody.safeParse(body ?? {});
    if (!parsed.success) {
      invalid(parsed.error.issues[0]?.message ?? '发送请求参数不合法');
    }
    if (parsed.data.overrideSendWindow && parsed.data.deferDraftIds?.length) {
      invalid('不能同时指定跳过发送窗口与延缓推送列表');
    }
    return { data: await this.emails.sendEmails(enterpriseOperator(req), parsed.data) };
  }

  @Post('submit')
  async submit(@Req() req: Request, @Body() body: unknown) {
    const parsed = submitEmailsBody.safeParse(body ?? {});
    if (!parsed.success) {
      invalid(parsed.error.issues[0]?.message ?? '请至少勾选一封待审批邮件');
    }
    return { data: await this.emails.submitEmails(req.tenant!, parsed.data) };
  }
}
