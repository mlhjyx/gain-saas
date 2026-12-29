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
import { OwnsRequestIdempotency } from '../shared/idempotency.interceptor.js';
import { enterpriseOperator, EnterpriseMailboxReceipt, MailboxReceipt } from './mailbox-receipts.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { OutreachMailboxService } from './outreach-mailbox.service.js';

function strictIntRangeSchema(min: number, max: number) {
  return z.union([
    z.number().int().min(min).max(max),
    z
      .string()
      .trim()
      .regex(/^[1-9]\d{0,4}$/)
      .transform((v) => Number(v))
      .refine((v) => v >= min && v <= max),
  ]);
}

const strictPortSchema = strictIntRangeSchema(1, 65535);

const mailboxBody = z.object({
  address: z.string().trim().email().max(320).optional(),
  displayName: z.string().trim().min(1).max(200).optional(),
  provider: z.string().trim().max(32).optional(),
  warmupStage: z.enum(['W1', 'W2', 'W3', 'MATURE']).optional(),
  dailyCap: strictIntRangeSchema(1, 500).optional(),
  weeklyCap: strictIntRangeSchema(1, 2000).optional(),
  timezone: z.string().trim().max(64).optional(),
  state: z.enum(['ACTIVE', 'PAUSED', 'RETIRED']).optional(),
});

const createMailboxBody = z
  .object({
    address: z.string().trim().email().max(320),
    displayName: z.string().trim().min(1).max(200),
  })
  .merge(mailboxBody)
  .extend({
    kind: z.enum(['shared', 'assigned']).optional(),
    membershipId: z.uuid().optional(),
  })
  .strict();

const expectedVersion = z.int().min(1).max(2_147_483_646);
const personalCreate = z.strictObject({
  address: z.string().trim().email().max(320),
  displayName: z.string().trim().min(1).max(200),
  provider: z.string().trim().min(1).max(32).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
});
const personalUpdate = personalCreate
  .omit({ address: true, provider: true })
  .partial()
  .extend({
    expectedVersion,
    state: z.enum(['ACTIVE', 'PAUSED']).optional(),
  })
  .refine((v) => v.displayName !== undefined || v.timezone !== undefined || v.state !== undefined);

const configureCredentialsBody = z
  .object({
    authMode: z.enum(['password', 'oauth_google', 'oauth_m365']).optional().default('password'),
    smtpHost: z.string().trim().min(1).max(253),
    smtpPort: strictPortSchema,
    smtpSecure: z.boolean().optional(),
    imapHost: z.string().trim().max(253).nullable().optional(),
    imapPort: strictPortSchema.nullable().optional(),
    imapSecure: z.boolean().optional(),
    imapMailbox: z.string().trim().min(1).max(128).optional(),
    username: z.string().trim().max(320).optional(),
    password: z.string().min(1).max(1024).optional(),
    imapUsername: z.string().trim().max(320).optional(),
    imapPassword: z.string().min(1).max(1024).optional(),
    oauthAccessToken: z.string().min(1).max(4096).optional(),
    oauthRefreshToken: z.string().min(1).max(4096).optional(),
    oauthTokenExpiresAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

/**
 * 发件资产与 BYO 发信箱加密托管端点（P4-02 + M9-PR2）：
 * - GET /api/outreach/mailboxes & /usage：返回脱敏元数据（绝不回显密码或密文）；
 * - 企业连接由工作空间管理员配置。个人箱的独立入口只办理本人的连接。
 * - 个人箱受企业暂停限制，管理员不能代连、转交或替本人重新启用。
 */
@Controller('api/outreach/mailboxes')
@UseGuards(TenantGuard)
export class OutreachMailboxController {
  constructor(private readonly mailboxes: OutreachMailboxService) {}

  @Get()
  async list(@Req() req: Request) {
    return { data: await this.mailboxes.listMailboxes(req.tenant!) };
  }

  @Get('personal')
  async personal(@Req() req: Request) {
    return { data: await this.mailboxes.listPersonal(req.tenant!) };
  }

  @Get('management')
  @UseGuards(AdminGuard)
  async management(@Req() req: Request) {
    return { data: await this.mailboxes.management(req.tenant!) };
  }

  @Post('personal')
  @MailboxReceipt('personal')
  async createPersonal(@Req() req: Request, @Body() body: unknown) {
    const parsed = personalCreate.safeParse(body);
    if (!parsed.success) invalid('请填写自己的邮箱地址和名称');
    return { data: await this.mailboxes.createMailbox(req.tenant!, { ...parsed.data, kind: 'personal' }, true) };
  }

  @Patch('personal/:mailboxId')
  @MailboxReceipt('personal')
  async updatePersonal(@Req() req: Request, @Param('mailboxId') id: string, @Body() body: unknown) {
    const parsed = personalUpdate.safeParse(body);
    if (!parsed.success) invalid('请核对邮箱状态和当前版本');
    const { expectedVersion, ...changes } = parsed.data;
    return { data: await this.mailboxes.updateMailbox(req.tenant!, id, changes, true, expectedVersion) };
  }

  @Post('personal/:mailboxId/credentials')
  @MailboxReceipt('personal')
  async personalCredentials(@Req() req: Request, @Param('mailboxId') id: string, @Body() body: unknown) {
    // OAuth accounts use the existing verified-address callback.
    const parsed = configureCredentialsBody
      .extend({
        expectedVersion,
        authMode: z.literal('password').optional(),
        oauthAccessToken: z.never().optional(),
        oauthRefreshToken: z.never().optional(),
        oauthTokenExpiresAt: z.never().optional(),
      })
      .safeParse(body);
    if (!parsed.success) invalid('请核对个人邮箱连接信息和当前版本');
    const { expectedVersion: version, ...data } = parsed.data;
    return { data: await this.mailboxes.configureCredentials(req.tenant!, id, data, true, version) };
  }

  @Post('personal/:mailboxId/test-connection')
  @OwnsRequestIdempotency()
  async personalTest(@Req() req: Request, @Param('mailboxId') id: string) {
    return { data: await this.mailboxes.testConnection(req.tenant!, id, true) };
  }

  @Delete('personal/:mailboxId')
  @MailboxReceipt('delete-personal')
  async removePersonal(@Req() req: Request, @Param('mailboxId') id: string) {
    return { data: await this.mailboxes.deleteMailbox(req.tenant!, id, true) };
  }

  @Post(':mailboxId/assignment')
  @MailboxReceipt('assignment')
  @UseGuards(AdminGuard)
  async assign(@Req() req: Request, @Param('mailboxId') id: string, @Body() body: unknown) {
    const parsed = z
      .discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('assigned'), membershipId: z.uuid(), expectedVersion }),
        z.strictObject({ kind: z.literal('shared'), expectedVersion }),
      ])
      .safeParse(body);
    if (!parsed.success) invalid('请核对企业邮箱类型、成员和当前版本');
    return { data: await this.mailboxes.assignMailbox(req.tenant!, id, parsed.data) };
  }

  @Post(':mailboxId/personal-hold')
  @MailboxReceipt('hold')
  @UseGuards(AdminGuard)
  async hold(@Req() req: Request, @Param('mailboxId') id: string, @Body() body: unknown) {
    const parsed = z.strictObject({ paused: z.boolean(), expectedVersion }).safeParse(body);
    if (!parsed.success) invalid('请核对个人邮箱的企业连接和当前版本');
    return { data: await this.mailboxes.holdPersonalConnection(req.tenant!, id, parsed.data) };
  }

  @Get('usage')
  async usage(@Req() req: Request) {
    return { data: await this.mailboxes.summary(req.tenant!) };
  }

  @Post()
  @EnterpriseMailboxReceipt('created')
  @UseGuards(AdminGuard)
  async create(@Req() req: Request, @Body() body: unknown) {
    const parsed = createMailboxBody.safeParse(body);
    if (!parsed.success) invalid('信箱字段不合法');
    return { data: await this.mailboxes.createMailbox(enterpriseOperator(req), parsed.data) };
  }

  @Patch(':mailboxId')
  @EnterpriseMailboxReceipt('updated')
  @UseGuards(AdminGuard)
  async update(
    @Req() req: Request,
    @Param('mailboxId') mailboxId: string,
    @Body() body: unknown,
  ) {
    const parsed = mailboxBody.strict().safeParse(body);
    if (!parsed.success) invalid('信箱字段不合法');
    return { data: await this.mailboxes.updateMailbox(enterpriseOperator(req), mailboxId, parsed.data) };
  }

  @Patch(':mailboxId/sent-sync')
  @EnterpriseMailboxReceipt('sent_sync')
  @UseGuards(AdminGuard)
  async sentSync(@Req() req: Request, @Param('mailboxId') id: string, @Body() body: unknown) {
    const parsed = z.object({
      folder: z.string().max(128).refine(v => !!v.trim() && !/[\x00-\x1f\x7f]/u.test(v)).nullable(),
      scope: z.enum(['threads', 'contacts']),
      credentialsUpdatedAt: z.string().datetime().nullable(),
    }).strict().safeParse(body);
    if (!parsed.success) invalid('已发送目录或同步范围不合法');
    return { data: await this.mailboxes.configureSent(enterpriseOperator(req), id, parsed.data) };
  }

  @Post(':mailboxId/sent-repair')
  @EnterpriseMailboxReceipt('sent_repair')
  @UseGuards(AdminGuard)
  async repairSent(@Req() req: Request, @Param('mailboxId') id: string, @Body() body: unknown) {
    const parsed = z.object({ credentialsUpdatedAt: z.string().datetime().nullable() }).strict().safeParse(body);
    if (!parsed.success) invalid('请刷新邮箱绑定信息');
    return { data: await this.mailboxes.configureSent(enterpriseOperator(req), id, { ...parsed.data, repair: true }) };
  }

  @Post(':mailboxId/credentials')
  @EnterpriseMailboxReceipt('credentials_updated')
  @UseGuards(AdminGuard)
  async configureCredentials(
    @Req() req: Request,
    @Param('mailboxId') mailboxId: string,
    @Body() body: unknown,
  ) {
    const parsed = configureCredentialsBody.safeParse(body);
    if (!parsed.success) invalid('发信箱凭据或服务器参数不合法');
    return {
      data: await this.mailboxes.configureCredentials(enterpriseOperator(req), mailboxId, parsed.data),
    };
  }

  @Delete(':mailboxId')
  @EnterpriseMailboxReceipt('deleted')
  @UseGuards(AdminGuard)
  async remove(@Req() req: Request, @Param('mailboxId') mailboxId: string) {
    return { data: await this.mailboxes.deleteMailbox(enterpriseOperator(req), mailboxId) };
  }

  @Post(':mailboxId/test-connection')
  @OwnsRequestIdempotency()
  @UseGuards(AdminGuard)
  async testConnection(@Req() req: Request, @Param('mailboxId') mailboxId: string) {
    return { data: await this.mailboxes.testConnection(req.tenant!, mailboxId) };
  }
}
