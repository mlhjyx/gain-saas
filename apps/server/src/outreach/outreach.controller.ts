import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { PUBLISHED_NUMBER_CHANNELS } from '@gain-saas/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { handoffInput } from './outreach-handoff.js';
import { OutreachSendService } from './outreach-send.service.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { OutreachConsentService } from './outreach-consent.service.js';
import { OutreachFooterService } from './outreach-footer.service.js';
import { OutreachT0Service } from './outreach-t0.service.js';
import { OutreachUnsubscribeService } from './outreach-unsubscribe.service.js';

const recordConsentBody = z.object({
  contactRef: z.string().uuid(),
  status: z.enum(['OPT_IN', 'OPT_OUT', 'UNKNOWN']),
  source: z.string().trim().min(1).max(64),
  lawfulBasis: z.string().trim().min(1).max(64),
  evidence: z.unknown().optional(),
});

const eligibilityBody = z.object({
  contactRef: z.string().uuid(),
  countryCode: z.string().trim().min(2).max(3),
  email: z.string().trim().min(3).max(320),
  companyName: z.string().trim().max(200).optional(),
});

const publishedNumberActionBody = z.object({
  id: z.string().uuid(),
  action: z.enum(['open', 'copy']),
  target: z.string().trim().min(1).max(500),
  confirmedSourceUrl: z.string().trim().url().regex(/^https?:\/\//iu).max(2048).optional(),
});

const t0CheckBody = z.object({
  leadId: z.string().uuid(),
  contactRef: z.string().uuid().nullish(),
  countryCode: z.string().trim().max(8).nullish(),
  companyName: z.string().trim().max(200).nullish(),
  contactName: z.string().trim().max(200).nullish(),
  nameDerivedPendingReview: z.boolean().optional(),
  email: z.string().trim().max(320).nullish(),
  phone: z.string().trim().max(64).nullish(),
  whatsappUrl: z.string().trim().max(500).nullish(),
  linkedinUrl: z.string().trim().max(500).nullish(),
  formUrl: z.string().trim().max(500).nullish(),
  leadStatus: z.string().trim().max(32).nullish(),
  sanctionsHold: z.boolean().optional(),
  publishedNumber: publishedNumberActionBody.optional(),
});

const t0TouchBody = z.object({
  actionId: z.string().uuid().optional(),
  leadId: z.string().uuid(),
  channel: z.enum(['mailto', 'linkedin', 'form', ...PUBLISHED_NUMBER_CHANNELS]),
  publishedNumber: publishedNumberActionBody.optional(),
  target: z.string().trim().max(500).nullish(),
  note: z.string().trim().max(500).nullish(),
  outcome: z.enum(['OPENED', 'COPIED', 'SENT', 'REPLIED']).optional(),
});

const issueTokenBody = z.object({ contactRef: z.string().uuid() });

const updateFooterSettingsBody = z
  .object({
    usPostalAddress: z.string().max(300).nullable().optional(),
    resetUsPostalAddressToAuto: z.boolean().optional(),
    frSourceNoticeTemplate: z.string().max(1500).nullable().optional(),
  })
  .strict();

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

/** M2 步 11-1 合规底座 + Phase 1 T0 四通道轻外联门禁与留痕。 */
@Controller('api/outreach')
@UseGuards(TenantGuard)
export class OutreachController {
  constructor(
    private readonly consents: OutreachConsentService,
    private readonly unsubscribe: OutreachUnsubscribeService,
    private readonly t0: OutreachT0Service,
    private readonly sender: OutreachSendService,
    private readonly footers: OutreachFooterService,
  ) {}

  @Get('footer-settings')
  @Header('Cache-Control', 'private, no-store')
  async getFooterSettings(@Req() req: Request) {
    return { data: await this.footers.getSettings(req.tenant!) };
  }

  @Patch('footer-settings')
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async updateFooterSettings(@Req() req: Request, @Body() body: unknown) {
    const parsed = updateFooterSettingsBody.safeParse(body);
    if (!parsed.success) invalid('页脚配置参数不合法');
    return { data: await this.footers.updateSettings(req.tenant!, parsed.data) };
  }

  @Get('batches/:batchId/handoffs')
  @UseGuards(AdminGuard)
  @Header('Cache-Control', 'private, no-store')
  async pendingHandoffs(@Req() req: Request, @Param('batchId') batchId: string) {
    return { data: await this.sender.listHandoffs(req.tenant!, batchId) };
  }

  @Post('batches/:batchId/handoffs')
  @UseGuards(AdminGuard)
  @OwnsRequestIdempotency()
  @Header('Cache-Control', 'private, no-store')
  @HttpCode(200)
  async reviewHandoff(@Req() req: Request, @Param('batchId') batchId: string, @Body() body: unknown) {
    const parsed = handoffInput.safeParse(body);
    if (!parsed.success) invalid('请填写原发件信箱、完整 Message-ID 和核对方式。');
    return { data: await this.sender.reviewHandoff(req.tenant!, batchId, parsed.data) };
  }

  @Post('consents')
  @UseGuards(AdminGuard)
  async recordConsent(@Req() req: Request, @Body() body: unknown) {
    const parsed = recordConsentBody.safeParse(body);
    if (!parsed.success) invalid('contactRef/status/source/lawfulBasis 不合法');
    const data = await this.consents.record(req.tenant!, parsed.data);
    return { data };
  }

  @Get('consents/:contactRef')
  async latest(@Req() req: Request, @Param('contactRef') contactRef: string) {
    const data = await this.consents.getLatest(req.tenant!, contactRef);
    return { data };
  }

  @Post('eligibility')
  async eligibility(@Req() req: Request, @Body() body: unknown) {
    const parsed = eligibilityBody.safeParse(body);
    if (!parsed.success) invalid('contactRef/countryCode/email 不合法');
    const data = await this.consents.eligibility(req.tenant!, parsed.data);
    return { data };
  }

  @Post('unsubscribe-tokens')
  @UseGuards(AdminGuard)
  async issueUnsubscribeToken(@Req() req: Request, @Body() body: unknown) {
    const parsed = issueTokenBody.safeParse(body);
    if (!parsed.success) invalid('contactRef 不合法');
    const data = await this.unsubscribe.issue(req.tenant!, parsed.data.contactRef);
    return { data };
  }

  @Post('t0/check')
  async checkT0(@Req() req: Request, @Body() body: unknown) {
    const parsed = t0CheckBody.safeParse(body);
    if (!parsed.success) invalid('T0 合规预检参数不合法');
    const data = await this.t0.check(req.tenant!, parsed.data);
    return { data };
  }

  @Post('t0/touches')
  async recordT0Touch(@Req() req: Request, @Body() body: unknown) {
    const parsed = t0TouchBody.safeParse(body);
    if (!parsed.success) invalid('轻触达留痕参数不合法');
    const data = await this.t0.recordTouch(req.tenant!, parsed.data);
    return { data };
  }

  @Get('t0/touches')
  async listT0Touches(@Req() req: Request, @Query('leadId') leadId: string) {
    if (!leadId) invalid('leadId 必填');
    const data = await this.t0.listTouches(req.tenant!, leadId);
    return { data };
  }
}
