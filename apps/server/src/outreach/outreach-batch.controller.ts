import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { OutreachAuthorizationIssuer } from '../campaign/outreach-authorization.issuer.js';
import { draftSourceSchema } from '../followup/draft-source.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { OutreachBatchService } from './outreach-batch.service.js';

const createBatchBody = z.object({
  name: z.string().trim().min(1).max(200),
  campaignId: z.string().uuid().optional(),
  experimentId: z.string().uuid().optional(),
  mailboxId: z.string().uuid().optional(),
});

const submitBatchBody = z.object({
  draftIds: z.array(z.string().uuid()).min(1).max(200).optional(),
}).strict();

const attachmentRefBody = z.object({
  documentId: z.string().uuid(),
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(120),
  sizeBytes: z.coerce.number().int().positive(),
  status: z.string().trim().min(1).max(32),
});

export const draftBody = z.strictObject({
  origin: z.enum(['delivery', 'unbound']).optional(),
  source: draftSourceSchema.optional(),
  deliveryId: z.uuid().optional(),
  engagementId: z.uuid().optional(),
  confirmedProductDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  contactId: z.string().uuid().optional(),
  companyChannelRef: z.string().trim().min(1).max(180).optional(),
  contactRef: z.string().uuid().optional(),
  contactPointId: z.string().uuid().nullish(),
  recipientEmail: z.string().trim().email().max(320),
  companyName: z.string().trim().max(200).optional(),
  subject: z.string().trim().min(1).max(300),
  evidenceDraftId: z.uuid().optional(),
  body: z.string().trim().min(1).max(20_000),
  /** 收件人国家（P4-01 法域同意门输入；缺失可存草稿，营销发送须登记本封用途依据）。 */
  countryCode: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{2}$/)
    .transform((value) => value.toUpperCase())
    .optional(),
  /** Phase 3 T1：关联的公司已就绪 PDF / HTML 产品画册引用（最多 3 份，每份 ≤10MB）。 */
  attachments: z.array(attachmentRefBody).max(5).optional(),
});

const decideBody = z.object({
  decision: z.enum(['approve', 'decline']),
  reason: z.string().trim().max(500).optional(),
  approvedDraftIds: z.array(z.string().uuid()).optional(),
});

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

/** M2 步 11-2：触达批次、草稿编辑与批次审批；批准后只入待发队列（发送在 11-3，默认关）。 */
@Controller('api/outreach/batches')
@UseGuards(TenantGuard)
export class OutreachBatchController {
  constructor(
    private readonly batches: OutreachBatchService,
    private readonly authorizations: OutreachAuthorizationIssuer,
  ) {}

  /**
   * 手动签发/绑定 ExecutionAuthorization v2（P4-03 签发侧）。幂等：已绑定未过期授权时原样返回。
   * 真实发送仍受 OUTREACH_SEND_ENABLED / 影子 / 授权校验多重门保护。
   */
  @Post(':batchId/authorize')
  @UseGuards(AdminGuard)
  async authorize(@Req() req: Request, @Param('batchId') batchId: string) {
    return { data: await this.authorizations.issue(req.tenant!, batchId) };
  }

  @Get()
  async list(@Req() req: Request) {
    return { data: await this.batches.listBatches(req.tenant!) };
  }

  @Get(':batchId')
  async detail(@Req() req: Request, @Param('batchId') batchId: string) {
    return { data: await this.batches.getBatch(req.tenant!, batchId) };
  }

  @Post()
  @UseGuards(AdminGuard)
  async create(@Req() req: Request, @Body() body: unknown) {
    const parsed = createBatchBody.safeParse(body);
    if (!parsed.success) invalid('批次名称必填且不超过 200 字');
    return { data: await this.batches.createBatch(req.tenant!, parsed.data) };
  }

  @Post(':batchId/drafts')
  async addDraft(
    @Req() req: Request,
    @Param('batchId') batchId: string,
    @Body() body: unknown,
  ) {
    const parsed = draftBody.safeParse(body);
    if (!parsed.success) invalid('草稿字段不合法');
    return { data: await this.batches.addDraft(req.tenant!, batchId, parsed.data) };
  }

  @Patch(':batchId/drafts/:draftId')
  async updateDraft(
    @Req() req: Request,
    @Param('batchId') batchId: string,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
  ) {
    const parsed = draftBody.safeParse(body);
    if (!parsed.success) invalid('草稿字段不合法');
    return {
      data: await this.batches.updateDraft(req.tenant!, batchId, draftId, parsed.data),
    };
  }

  @Delete(':batchId/drafts/:draftId')
  async removeDraft(
    @Req() req: Request,
    @Param('batchId') batchId: string,
    @Param('draftId') draftId: string,
  ) {
    return { data: await this.batches.removeDraft(req.tenant!, batchId, draftId) };
  }

  @Post(':batchId/submit')
  async submit(
    @Req() req: Request,
    @Param('batchId') batchId: string,
    @Body() body?: unknown,
  ) {
    const parsed = submitBatchBody.safeParse(body ?? {});
    if (!parsed.success) invalid('提交审批的草稿列表不合法');
    return { data: await this.batches.submitBatch(req.tenant!, batchId, parsed.data) };
  }

  @Post(':batchId/sends/:sendId/retry-approval')
  @UseGuards(AdminGuard)
  async submitRetryApproval(
    @Req() req: Request,
    @Param('batchId') batchId: string,
    @Param('sendId') sendId: string,
  ) {
    return { data: await this.batches.submitRetryApproval(req.tenant!, batchId, sendId) };
  }

  @Post(':batchId/approvals/:approvalId/decide')
  @UseGuards(AdminGuard)
  async decide(
    @Req() req: Request,
    @Param('batchId') batchId: string,
    @Param('approvalId') approvalId: string,
    @Body() body: unknown,
  ) {
    const parsed = decideBody.safeParse(body);
    if (!parsed.success) invalid('审批决定、所选邮件或原因格式不正确');
    return {
      data: await this.batches.decideApproval(
        req.tenant!,
        batchId,
        approvalId,
        parsed.data,
      ),
    };
  }

  @Post(':batchId/withdraw')
  async withdraw(@Req() req: Request, @Param('batchId') batchId: string) {
    return { data: await this.batches.withdrawBatch(req.tenant!, batchId) };
  }

  @Post(':batchId/reopen')
  async reopen(@Req() req: Request, @Param('batchId') batchId: string) {
    return { data: await this.batches.reopenBatch(req.tenant!, batchId) };
  }
}
