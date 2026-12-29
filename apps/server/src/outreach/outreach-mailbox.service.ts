import { chooseMailbox } from './mailbox-binding.js';
import { enterpriseReceiptDetail, type MailboxOperator } from './mailbox-receipts.js';
import { mailboxProgress, resetSentSync } from './sent-settings.js';
import {
  assignmentMember,
  lockManagedMailbox,
  mailboxChanged,
  mailboxDenied,
  mailboxOwnershipEnabled,
  mailboxUseScope,
  ownerContinuous,
  ownsPersonalMailbox,
  requireMailboxActor,
  requireMailboxManager,
  verifyMailboxDeadline,
  type MailboxKind,
} from './mailbox-ownership.js';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { evaluateDomainDnsAdvice } from '@gain-saas/shared';
import { resolveMx, resolveTxt } from 'node:dns/promises';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { AuditService } from '../shared/audit.service.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import {
  dnsRecordTemplate,
  inspectSenderDomain,
  type DnsResolver,
} from './outreach-domain-dns.js';
import { assertSafeMailHost, mailCheckFailure } from './outreach-host-guard.js';
import {
  OUTREACH_IMAP_CLIENT,
  type OutreachImapClient,
  type OutreachImapCredentials,
} from './outreach-imap.poller.js';
import { OutreachOAuthService } from './outreach-oauth.service.js';
import {
  MAILBOX_AUTH_MODES,
  OUTREACH_PII_PURPOSE,
  sanitizeMailboxRow,
  type MailboxAuthMode,
  type SanitizedMailboxView,
  type StoredMailboxCredentials,
} from './outreach-pii.constants.js';
import {
  OUTREACH_TRANSPORT,
  type OutreachSmtpCredentials,
  type OutreachTransport,
} from './outreach-smtp.transport.js';

export const OUTREACH_MAILBOX_DNS_RESOLVER = Symbol('OUTREACH_MAILBOX_DNS_RESOLVER');

const DEFAULT_DNS_RESOLVER: DnsResolver = {
  resolveTxt: (name) => resolveTxt(name),
  resolveMx: (name) => resolveMx(name),
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DKIM_SELECTOR_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/i;

export const WARMUP_STAGES = ['W1', 'W2', 'W3', 'MATURE'] as const;
export type WarmupStage = (typeof WARMUP_STAGES)[number];
const MAILBOX_STATES = ['ACTIVE', 'PAUSED', 'RETIRED'] as const;
type MailboxState = (typeof MAILBOX_STATES)[number];

/** warmup 阶梯的默认日/周上限（ch05 §5.3.3.3；扩量靠加信箱，不提高单箱上限）。 */
export const WARMUP_STAGE_CAPS: Record<WarmupStage, { daily: number; weekly: number }> = {
  W1: { daily: 10, weekly: 50 },
  W2: { daily: 20, weekly: 100 },
  W3: { daily: 30, weekly: 150 },
  MATURE: { daily: 40, weekly: 200 },
};

export interface OutreachMailboxInput {
  kind?: MailboxKind;
  membershipId?: string;
  address?: unknown;
  displayName?: unknown;
  provider?: unknown;
  warmupStage?: unknown;
  dailyCap?: unknown;
  weeklyCap?: unknown;
  timezone?: unknown;
  state?: unknown;
}

export interface ConfigureMailboxCredentialsInput {
  authMode?: MailboxAuthMode;
  smtpHost: string;
  smtpPort: number;
  smtpSecure?: boolean;
  imapHost?: string | null;
  imapPort?: number | null;
  imapSecure?: boolean;
  imapMailbox?: string;
  username?: string;
  password?: string;
  imapUsername?: string;
  imapPassword?: string;
  oauthAccessToken?: string;
  oauthRefreshToken?: string;
  oauthTokenExpiresAt?: string;
}

export interface OutboxUsage {
  dailySent: number;
  weeklySent: number;
}

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}
function notFound(): never {
  throw new NotFoundException({
    error: { code: 'OUTREACH_MAILBOX_NOT_FOUND', message: '发件信箱不存在' },
  });
}
function domainNotFound(): never {
  throw new NotFoundException({
    error: { code: 'OUTREACH_DOMAIN_NOT_FOUND', message: '发信域名不存在' },
  });
}
function conflict(code: string, message: string): never {
  throw new ConflictException({ error: { code, message } });
}

function utcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function domainOf(address: string): string {
  return address.split('@')[1]?.toLowerCase() ?? '';
}

function recipientDomainOf(email: string): string {
  return email.split('@')[1]?.toLowerCase() ?? '';
}

/**
 * 发件资产与 BYO 邮箱加密凭据托管服务（P4-02 + M9-PR2）：
 * - 域名/信箱/日周配额计数/warmup 阶梯；
 * - 信封加密（enc:v2 + workspaceId AAD）托管租户自定义 SMTP/IMAP 密码或 OAuth2 令牌，绝不明文回显；
 * - 实时 SMTP/IMAP 连通性自检与域名 SPF/DKIM/DMARC/MX 核验落库。
 */
@Injectable()
export class OutreachMailboxService {
  private readonly dns: DnsResolver;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly crypto?: PiiCryptoService,
    @Optional() @Inject(OUTREACH_TRANSPORT) private readonly transport?: OutreachTransport,
    @Optional() @Inject(OUTREACH_IMAP_CLIENT) private readonly imapClient?: OutreachImapClient,
    @Optional() @Inject(OUTREACH_MAILBOX_DNS_RESOLVER) dnsResolver?: DnsResolver,
    @Optional() private readonly oauth?: OutreachOAuthService,
  ) {
    this.dns = dnsResolver ?? DEFAULT_DNS_RESOLVER;
  }

  /** 当前默认发件信箱 + 今日/本周用量 + warmup 阶梯上限（优先返回已配凭据的 BYO 信箱）。 */
  async summary(tenant: OutreachTenant, now: Date = new Date()) {
    if (mailboxOwnershipEnabled(this.config)) {
      if (tenant.identityOnly) throw mailboxDenied();
      return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
        const selected = await chooseMailbox(tx, tenant, null, now);
        if (!selected) return { mailbox: null, usage: null, warmupCaps: null };
        const { box: current } = selected;
        return {
          mailbox: sanitizeMailboxRow(current),
          usage: await this.usage(tenant.workspaceId, current.id, now),
          warmupCaps: WARMUP_STAGE_CAPS[current.warmupStage as WarmupStage] ?? WARMUP_STAGE_CAPS.MATURE,
        };
      });
    }
    const byo = await this.findActiveByoMailbox(tenant.workspaceId).catch(() => null);
    const mailbox =
      byo ??
      (await this.ensureDefaultMailbox(
        tenant.workspaceId,
        this.config.OUTREACH_SMTP_FROM_ADDRESS,
        {
          dailyCap: this.config.OUTREACH_MAILBOX_DAILY_CAP,
          weeklyCap: this.config.OUTREACH_MAILBOX_WEEKLY_CAP,
        },
      ));
    if (!mailbox) return { mailbox: null, usage: null, warmupCaps: null };
    const usage = await this.usage(tenant.workspaceId, mailbox.id, now);
    return {
      mailbox: sanitizeMailboxRow(mailbox),
      usage,
      warmupCaps:
        WARMUP_STAGE_CAPS[mailbox.warmupStage as WarmupStage] ?? WARMUP_STAGE_CAPS.MATURE,
    };
  }

  /** 查找工作空间中已配置加密凭据的活跃 BYO 信箱（支持按指定 mailboxId 精确加载）。 */
  async findActiveByoMailbox(workspaceId: string, preferredMailboxId?: string | null, actor?: OutreachTenant) {
    if (mailboxOwnershipEnabled(this.config)) {
      if (!actor || actor.workspaceId !== workspaceId) return null;
      return this.prisma.withWorkspace(workspaceId, async (tx) =>
        (await chooseMailbox(tx, actor, preferredMailboxId))?.box ?? null);
    }
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      if (preferredMailboxId) {
        if (!UUID_RE.test(preferredMailboxId)) return null;
        return tx.outreachMailbox.findFirst({
          where: { id: preferredMailboxId, workspaceId },
        });
      }
      const list = await tx.outreachMailbox.findMany({
        where: { workspaceId },
        orderBy: { createdAt: 'asc' },
      });
      return (
        list.find(
          (row) =>
            row.state === 'ACTIVE' &&
            Boolean((row as { credentialsCiphertext?: string | null }).credentialsCiphertext) &&
            Boolean((row as { smtpHost?: string | null }).smtpHost),
        ) ?? null
      );
    });
  }

  /** 解析指定信箱的动态 SMTP 发信凭据（仅内存中解密，若为 OAuth2 则自动续期）。 */
  async resolveSmtpCredentialsForMailbox(
    workspaceId: string,
    mailbox: {
      id: string;
      address: string;
      displayName: string;
      authMode?: string;
      smtpHost?: string | null;
      smtpPort?: number | null;
      smtpSecure?: boolean;
      credentialsCiphertext?: string | null;
    },
    snapshot?: {
      ciphertext: string;
      ownershipVersion?: number;
      verifyInitiator?: (tx: Prisma.TransactionClient) => Promise<void>;
    },
  ): Promise<OutreachSmtpCredentials | null> {
    if (!mailbox.smtpHost || !mailbox.credentialsCiphertext) return null;
    if (!this.crypto) {
      throw new Error('PiiCryptoService 不可用，无法解密 BYO 发信箱凭据');
    }
    const raw = this.crypto.decryptSecret(
      workspaceId,
      mailbox.credentialsCiphertext,
      OUTREACH_PII_PURPOSE.MAILBOX_CREDENTIALS,
    );
    let bundle = JSON.parse(raw) as StoredMailboxCredentials;
    if (
      this.oauth &&
      (bundle.authMode === 'oauth_google' || bundle.authMode === 'oauth_m365')
    ) {
      bundle = await this.oauth.refreshOAuthCredentialsIfNeeded(
        workspaceId, mailbox.id, bundle, undefined, snapshot ?? { ciphertext: mailbox.credentialsCiphertext },
      );
    }
    return {
      host: mailbox.smtpHost,
      port: mailbox.smtpPort ?? (mailbox.smtpSecure ? 465 : 587),
      secure: Boolean(mailbox.smtpSecure),
      starttls: !mailbox.smtpSecure,
      fromAddress: mailbox.address,
      fromName: mailbox.displayName || mailbox.address.split('@')[0] || '',
      authMode: bundle.authMode,
      user: bundle.username || mailbox.address,
      password: bundle.password,
      accessToken: bundle.accessToken,
    };
  }

  /** 懒创建并返回当前发件信箱（单信箱降级模式的落库化）；未配置地址时返回 null。 */
  async ensureDefaultMailbox(
    workspaceId: string,
    fromAddress: string | undefined,
    options: { dailyCap?: number; weeklyCap?: number } = {},
  ) {
    if (mailboxOwnershipEnabled(this.config) || !fromAddress || !EMAIL_RE.test(fromAddress)) return null;
    const address = fromAddress.trim().toLowerCase();
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const domain = await this.ensureDomainTx(tx, workspaceId, domainOf(address), 'cold_outbound');
      const existing = await tx.outreachMailbox.findUnique({
        where: { workspaceId_address: { workspaceId, address } },
      });
      if (existing) return existing;
      try {
        return await tx.outreachMailbox.create({
          data: {
            workspaceId,
            domainId: domain.id,
            address,
            displayName: address.split('@')[0] ?? address,
            provider: 'smtp',
            warmupStage: 'MATURE',
            dailyCap: options.dailyCap ?? 30,
            weeklyCap: options.weeklyCap ?? 120,
            timezone: 'Europe/Berlin',
            state: 'ACTIVE',
            healthState: 'CLOSED',
          },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          return tx.outreachMailbox.findUnique({
            where: { workspaceId_address: { workspaceId, address } },
          });
        }
        throw error;
      }
    });
  }

  /** 当前日/周已发送数（来自落库计数，P4-02）。 */
  async usage(workspaceId: string, mailboxId: string, now: Date): Promise<OutboxUsage> {
    const day = utcDay(now);
    const weekStart = new Date(day.getTime() - 6 * 86_400_000);
    const [today, week] = await this.prisma.withWorkspace(workspaceId, (tx) =>
      Promise.all([
        tx.outreachMailboxCounter.findFirst({
          where: { workspaceId, mailboxId, day },
        }),
        tx.outreachMailboxCounter.aggregate({
          where: { workspaceId, mailboxId, day: { gte: weekStart } },
          _sum: { sent: true },
        }),
      ]),
    );
    return { dailySent: today?.sent ?? 0, weeklySent: week._sum.sent ?? 0 };
  }

  /** 一封发送成功后原子递增日计数与「发件域×收件域」小时计数。 */
  async recordSend(
    mailbox: { id: string; domainId: string; workspaceId: string },
    recipientEmail: string,
    now: Date,
  ): Promise<void> {
    const day = utcDay(now);
    const hour = new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        now.getUTCHours(),
      ),
    );
    const recipientDomain = recipientDomainOf(recipientEmail);
    await this.prisma.withWorkspace(mailbox.workspaceId, (tx) =>
      Promise.all([
        tx.outreachMailboxCounter.upsert({
          where: { mailboxId_day: { mailboxId: mailbox.id, day } },
          create: { workspaceId: mailbox.workspaceId, mailboxId: mailbox.id, day, sent: 1 },
          update: { sent: { increment: 1 } },
        }),
        tx.outreachDomainCounter.upsert({
          where: {
            domainId_hour_recipientDomain: {
              domainId: mailbox.domainId,
              hour,
              recipientDomain,
            },
          },
          create: {
            workspaceId: mailbox.workspaceId,
            domainId: mailbox.domainId,
            hour,
            recipientDomain,
            sent: 1,
          },
          update: { sent: { increment: 1 } },
        }),
        tx.outreachMailbox.update({
          where: { id: mailbox.id },
          data: { lastSendAt: now },
        }),
      ]),
    );
  }

  /** 硬拒绝（5xx）记入信箱当日计数，供未来按信箱熔断读取。 */
  async recordHardBounce(workspaceId: string, mailboxId: string, now: Date): Promise<void> {
    const day = utcDay(now);
    await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.outreachMailboxCounter.upsert({
        where: { mailboxId_day: { mailboxId, day } },
        create: { workspaceId, mailboxId, day, hardBounces: 1 },
        update: { hardBounces: { increment: 1 } },
      }),
    );
  }

  private requireOwnershipMode() {
    if (!mailboxOwnershipEnabled(this.config)) throw mailboxDenied();
  }

  async listPersonal(tenant: OutreachTenant) {
    this.requireOwnershipMode();
    const issuedAt = new Date();
    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const { member, deadline } = await requireMailboxActor(tx, tenant, issuedAt);
      const rows = await tx.outreachMailbox.findMany({
        where: {
          workspaceId: tenant.workspaceId,
          kind: 'personal',
          membershipId: member.id,
          ownerUserId: member.userId,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      verifyMailboxDeadline(deadline);
      return rows.map(sanitizeMailboxRow);
    });
  }

  async management(tenant: OutreachTenant) {
    this.requireOwnershipMode();
    const issuedAt = new Date();
    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const { deadline } = await requireMailboxActor(tx, tenant, issuedAt, true);
      const rows = await tx.outreachMailbox.findMany({
        where: { workspaceId: tenant.workspaceId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      verifyMailboxDeadline(deadline);
      return {
        pending: rows.filter((box) => !box.kind).map(({ id, address, state }) => ({ id, address, state })),
        enterprise: rows.filter((box) => box.kind === 'shared' || box.kind === 'assigned').map(sanitizeMailboxRow),
        personal: rows
          .filter((box) => box.kind === 'personal')
          .map(({ id, membershipId, state, managementPaused, ownershipVersion }) => ({
            id,
            membershipId,
            state,
            managementPaused,
            ownershipVersion,
          })),
      };
    });
  }

  async assignMailbox(
    tenant: OutreachTenant,
    id: string,
    input:
      | { kind: 'assigned'; membershipId: string; expectedVersion: number }
      | { kind: 'shared'; expectedVersion: number },
  ) {
    this.requireOwnershipMode();
    const issuedAt = new Date();
    const { workspaceId } = tenant;
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const { deadline } = await requireMailboxActor(tx, tenant, issuedAt, true);
      const next =
        input.kind === 'assigned' ? await assignmentMember(tx, workspaceId, input.membershipId, issuedAt) : null;
      const old = await lockManagedMailbox(tx, workspaceId, id, deadline);
      if ((old.kind !== 'assigned' && old.kind !== 'shared') || old.state === 'RETIRED') throw mailboxDenied();
      if (old.ownershipVersion !== input.expectedVersion) throw mailboxChanged();
      const box = await tx.outreachMailbox.update({
        where: { id, workspaceId },
        data: {
          kind: input.kind,
          membershipId: next?.id ?? null,
          ownerUserId: next?.userId ?? null,
          ownershipSince: new Date(),
          ownershipVersion: { increment: 1 },
          imapLeaseToken: null,
          imapLeaseUntil: null,
        },
      });
      await tx.auditLog.create({
        data: {
          realm: 'tenant',
          actorId: tenant.userId,
          workspaceId,
          action: 'outreach.mailbox.assigned',
          target: id,
          detail: {
            before: { kind: old.kind, membershipId: old.membershipId, version: old.ownershipVersion },
            after: { kind: box.kind, membershipId: box.membershipId, version: box.ownershipVersion },
          },
        },
      });
      return sanitizeMailboxRow(box);
    });
  }

  async holdPersonalConnection(
    tenant: OutreachTenant,
    id: string,
    input: { paused: boolean; expectedVersion: number },
  ) {
    this.requireOwnershipMode();
    const issuedAt = new Date();
    const { workspaceId } = tenant;
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const { deadline } = await requireMailboxActor(tx, tenant, issuedAt, true);
      const old = await lockManagedMailbox(tx, workspaceId, id, deadline);
      if (old.kind !== 'personal' || old.state === 'RETIRED') throw mailboxDenied();
      if (old.ownershipVersion !== input.expectedVersion || old.managementPaused === input.paused)
        throw mailboxChanged();
      // Releasing a company hold cannot reconnect somebody else's mailbox.
      const box = await tx.outreachMailbox.update({
        where: { id, workspaceId },
        data: { state: 'PAUSED', managementPaused: input.paused, imapLeaseToken: null, imapLeaseUntil: null },
        select: { id: true, membershipId: true, state: true, managementPaused: true, ownershipVersion: true },
      });
      await tx.auditLog.create({
        data: {
          realm: 'tenant',
          actorId: tenant.userId,
          workspaceId,
          action: 'outreach.mailbox.personal_hold',
          target: id,
          detail: { paused: input.paused, version: box.ownershipVersion },
        },
      });
      return box;
    });
  }

  async listMailboxes(tenant: OutreachTenant): Promise<SanitizedMailboxView[]> {
    if (mailboxOwnershipEnabled(this.config)) {
      if (tenant.identityOnly) throw mailboxDenied();
      const issuedAt = new Date();
      return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
        const { member, deadline } = await requireMailboxActor(tx, tenant, issuedAt);
        const boxes = await tx.outreachMailbox.findMany({
          where: { workspaceId: tenant.workspaceId, ...mailboxUseScope(member) },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });
        const visible = [];
        for (const box of boxes) {
          if (await ownerContinuous(tx, box)) visible.push({ ...sanitizeMailboxRow(box), ...mailboxProgress(box) });
        }
        verifyMailboxDeadline(deadline);
        return visible;
      });
    }
    const rows = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachMailbox.findMany({
        where: { workspaceId: tenant.workspaceId },
        orderBy: { createdAt: 'asc' },
      }),
    );
    return rows.map(row => ({ ...sanitizeMailboxRow(row), ...mailboxProgress(row) }));
  }

  async configureSent(
    tenant: MailboxOperator, id: string, input: ({ folder: string | null; scope: 'threads' | 'contacts' } | { repair: true }) & { credentialsUpdatedAt: string | null },
  ) {
    if (tenant.role !== 'admin' || !UUID_RE.test(id)) notFound();
    const workspaceId = tenant.workspaceId;
    const issuedAt = new Date();
    const versioned = mailboxOwnershipEnabled(this.config);
    const updated = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      if (versioned) await requireMailboxManager(tx, tenant, id, { personal: false, issuedAt });
      await tx.$queryRaw`SELECT id FROM outreach_mailbox WHERE workspace_id=${workspaceId}::uuid AND id=${id}::uuid FOR UPDATE`;
      const box = await tx.outreachMailbox.findFirst({ where: { id, workspaceId } });
      if (!box) notFound();
      if ((box.credentialsUpdatedAt?.toISOString() ?? null) !== input.credentialsUpdatedAt) invalid('邮箱绑定已变化，请刷新后重新确认');
      const folder = 'repair' in input ? box.sentFolder : (input.folder?.trim() ?? null);
      if (folder !== null && (!folder || folder.length > 128 || /[\x00-\x1f\x7f]/u.test(folder)
        || folder.toLowerCase() === 'inbox' || folder.toLowerCase() === (box.imapMailbox || 'INBOX').trim().toLowerCase())) invalid('请选择独立的已发送目录');
      if ('repair' in input && !folder) invalid('请先启用已发送目录同步');
      if (folder && (!box.credentialsCiphertext || !box.imapHost || box.state !== 'ACTIVE')) invalid('请先启用并绑定收件邮箱');
      const unchanged = 'repair' in input
        ? !!box.sentRepairAt
        : box.sentFolder === folder && box.sentScope === input.scope;
      const saved = unchanged ? box : await tx.outreachMailbox.update({
        where: { id, workspaceId },
        data: {
          imapLeaseToken: null, imapLeaseUntil: null,
          ...('repair' in input ? {
            sentRepairAt: new Date(), sentRepairUid: null, sentRepairValidity: null,
            sentRepairSince: null, sentRepairThroughUid: null,
          } : { ...resetSentSync, sentFolder: folder, sentScope: folder ? input.scope : 'threads' }),
        },
      });
      if (versioned && (!unchanged || tenant.mailboxRequest))
        await tx.auditLog.create({
          data: {
            realm: 'tenant',
            actorId: tenant.userId,
            workspaceId,
            target: id,
            action: 'repair' in input ? 'outreach.mailbox.sent_repair' : 'outreach.mailbox.sent_sync',
            detail: {
              enabled: !!saved.sentFolder,
              scope: saved.sentScope,
              version: saved.ownershipVersion,
              ...(unchanged && { unchanged: true }),
              ...await enterpriseReceiptDetail(tx, tenant),
            },
          },
        });
      return saved;
    });
    if (!versioned)
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId,
        target: id,
        action: 'repair' in input ? 'outreach.mailbox.sent_repair' : 'outreach.mailbox.sent_sync',
        detail: { enabled: !!updated.sentFolder, scope: updated.sentScope },
      });
    return { ...sanitizeMailboxRow(updated), ...mailboxProgress(updated) };
  }

  async createMailbox(
    tenant: MailboxOperator,
    input: OutreachMailboxInput,
    personal = false,
  ): Promise<SanitizedMailboxView> {
    const versioned = mailboxOwnershipEnabled(this.config);
    if (personal || input.kind !== undefined || input.membershipId !== undefined) this.requireOwnershipMode();
    if (
      versioned &&
      ((personal ? input.kind !== 'personal' : input.kind !== 'assigned' && input.kind !== 'shared') ||
        (input.kind === 'assigned' ? !input.membershipId : input.membershipId !== undefined))
    )
      invalid('请明确选择企业共用、企业分配或本人的个人邮箱');
    const issuedAt = new Date();
    const normalized = this.normalize(input, { partial: false });
    try {
      const mailbox = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
        const actor = versioned ? await requireMailboxActor(tx, tenant, issuedAt, !personal) : null;
        const member = personal
          ? actor?.member
          : input.kind === 'assigned'
            ? await assignmentMember(tx, tenant.workspaceId, input.membershipId!, issuedAt)
            : null;
        const domain = await this.ensureDomainTx(tx, tenant.workspaceId, domainOf(normalized.address));
        if (actor) verifyMailboxDeadline(actor.deadline);
        const created = await tx.outreachMailbox.create({
          data: {
            workspaceId: tenant.workspaceId,
            domainId: domain.id,
            ...(versioned
              ? {
                  kind: input.kind,
                  membershipId: member?.id ?? null,
                  ownerUserId: member?.userId ?? null,
                  ownershipSince: new Date(),
                  ownershipVersion: 1,
                }
              : {}),
            address: normalized.address,
            displayName: normalized.displayName ?? '',
            provider: normalized.provider ?? 'smtp',
            warmupStage: normalized.warmupStage ?? 'W1',
            dailyCap: normalized.dailyCap ?? this.config.OUTREACH_MAILBOX_DAILY_CAP,
            weeklyCap: normalized.weeklyCap ?? this.config.OUTREACH_MAILBOX_WEEKLY_CAP,
            timezone: normalized.timezone ?? 'Europe/Berlin',
            state: normalized.state ?? 'ACTIVE',
          },
        });
        if (actor) {
          verifyMailboxDeadline(actor.deadline);
          await tx.auditLog.create({
            data: {
              realm: 'tenant',
              actorId: tenant.userId,
              workspaceId: tenant.workspaceId,
              action: 'outreach.mailbox.created',
              target: created.id,
              detail: {
                kind: created.kind,
                membershipId: created.membershipId,
                version: created.ownershipVersion,
                state: created.state,
                ...await enterpriseReceiptDetail(tx, tenant),
              },
            },
          });
        }
        return created;
      });
      if (!versioned)
        await this.audit.record({
          realm: 'tenant',
          actorId: tenant.userId,
          workspaceId: tenant.workspaceId,
          action: 'outreach.mailbox.created',
          target: mailbox.id,
          detail: { address: mailbox.address, warmupStage: mailbox.warmupStage },
        });
      return sanitizeMailboxRow(mailbox);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        conflict('OUTREACH_MAILBOX_DUPLICATE', '该发件信箱已存在');
      }
      throw error;
    }
  }

  async updateMailbox(
    tenant: MailboxOperator,
    mailboxId: string,
    input: OutreachMailboxInput,
    personal = false,
    expectedVersion?: number,
  ): Promise<SanitizedMailboxView> {
    if (!UUID_RE.test(mailboxId)) notFound();
    const issuedAt = new Date();
    const versioned = mailboxOwnershipEnabled(this.config);
    if (personal) {
      this.requireOwnershipMode();
      if (
        !expectedVersion ||
        Object.keys(input).some((key) => !['state', 'displayName', 'timezone'].includes(key)) ||
        (input.state !== undefined && input.state !== 'PAUSED' && input.state !== 'ACTIVE')
      )
        throw mailboxDenied();
    }
    if (input.kind !== undefined || input.membershipId !== undefined) throw mailboxDenied();
    const updated = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const existing = versioned
        ? await requireMailboxManager(tx, tenant, mailboxId, {
            personal,
            issuedAt,
            expectedVersion,
            activating: input.state === 'ACTIVE',
          })
        : await tx.outreachMailbox.findFirst({ where: { id: mailboxId, workspaceId: tenant.workspaceId } });
      if (!existing) notFound();
      const normalized = this.normalize(input, { partial: true });
      if (normalized.address && normalized.address !== existing.address) {
        invalid('不允许修改发件地址；请新建信箱并停用旧信箱');
      }
      const result = await tx.outreachMailbox.update({
        where: { id: mailboxId, workspaceId: tenant.workspaceId },
        data: {
          ...(normalized.displayName !== undefined
            ? { displayName: normalized.displayName }
            : {}),
          ...(normalized.provider !== undefined ? { provider: normalized.provider } : {}),
          ...(normalized.warmupStage !== undefined
            ? { warmupStage: normalized.warmupStage }
            : {}),
          ...(normalized.dailyCap !== undefined ? { dailyCap: normalized.dailyCap } : {}),
          ...(normalized.weeklyCap !== undefined ? { weeklyCap: normalized.weeklyCap } : {}),
          ...(normalized.timezone !== undefined ? { timezone: normalized.timezone } : {}),
          ...(normalized.state !== undefined ? { state: normalized.state } : {}),
          ...(normalized.state && normalized.state !== 'ACTIVE' ? {
            imapLeaseToken: null, imapLeaseUntil: null, ...(normalized.state === 'RETIRED' ? resetSentSync : {}),
          } : {}),
        },
      });
      if (versioned)
        await tx.auditLog.create({
          data: {
            realm: 'tenant',
            actorId: tenant.userId,
            workspaceId: tenant.workspaceId,
            action: 'outreach.mailbox.updated',
            target: mailboxId,
            detail: {
              before: { state: existing.state, version: existing.ownershipVersion },
              after: { state: result.state, version: result.ownershipVersion },
              dailyCap: result.dailyCap,
              weeklyCap: result.weeklyCap,
              ...await enterpriseReceiptDetail(tx, tenant),
            },
          },
        });
      return result;
    });
    if (!versioned)
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.mailbox.updated',
        target: mailboxId,
        detail: {
          warmupStage: updated.warmupStage,
          state: updated.state,
          dailyCap: updated.dailyCap,
          weeklyCap: updated.weeklyCap,
        },
      });
    return sanitizeMailboxRow(updated);
  }

  /**
   * 加密存储租户 BYO 发信箱凭据（POST /api/outreach/mailboxes/:id/credentials）：
   * 校验主机与端口防 SSRF → 按租户 HKDF DEK + workspaceId AAD 加密 → 永不回显明文或密文。
   */
  async configureCredentials(
    tenant: MailboxOperator,
    mailboxId: string,
    input: ConfigureMailboxCredentialsInput,
    personal = false,
    expectedVersion?: number,
  ): Promise<SanitizedMailboxView> {
    if (!UUID_RE.test(mailboxId)) notFound();
    const versioned = mailboxOwnershipEnabled(this.config);
    const issuedAt = new Date();
    if (personal) {
      this.requireOwnershipMode();
      if (!expectedVersion || (input.authMode ?? 'password') !== 'password') throw mailboxDenied();
    }
    if (!this.crypto) {
      throw new BadRequestException({
        error: { code: 'PII_CRYPTO_NOT_CONFIGURED', message: '未初始化加密服务' },
      });
    }
    this.crypto.requireKeyring();

    const authMode: MailboxAuthMode = input.authMode ?? 'password';
    if (!(MAILBOX_AUTH_MODES as readonly string[]).includes(authMode)) {
      invalid('authMode 必须是 password / oauth_google / oauth_m365');
    }

    const allowPrivate = this.config.OUTREACH_BYO_ALLOW_PRIVATE_HOSTS === true;
    const safeSmtp = assertSafeMailHost(input.smtpHost, input.smtpPort, 'smtp', { allowPrivate });
    const smtpSecure = input.smtpSecure ?? safeSmtp.port === 465;

    let safeImap: { host: string; port: number } | null = null;
    if (input.imapHost && input.imapHost.trim()) {
      const imapPort = input.imapPort ?? 993;
      safeImap = assertSafeMailHost(input.imapHost, imapPort, 'imap', { allowPrivate });
    }
    const imapSecure = input.imapSecure ?? (safeImap ? safeImap.port === 993 : true);
    const imapMailbox = (input.imapMailbox?.trim() || 'INBOX').slice(0, 128);

    if (authMode === 'password') {
      if (!input.password || !input.password.trim()) {
        invalid('密码模式下 SMTP 密码/应用专用密码必填');
      }
    } else if (!input.oauthAccessToken?.trim() && !input.oauthRefreshToken?.trim()) {
      invalid('OAuth 模式必须提供访问令牌或刷新令牌');
    }

    const oauthTokenExpiresAt = input.oauthTokenExpiresAt
      ? new Date(input.oauthTokenExpiresAt)
      : null;
    if (oauthTokenExpiresAt && Number.isNaN(oauthTokenExpiresAt.getTime())) {
      invalid('oauthTokenExpiresAt 不是合法时间');
    }

    const now = new Date();
    const updated = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const existing = versioned
        ? await requireMailboxManager(tx, tenant, mailboxId, { personal, issuedAt, expectedVersion })
        : await tx.outreachMailbox.findFirst({ where: { id: mailboxId, workspaceId: tenant.workspaceId } });
      if (!existing) notFound();
      if (
        personal &&
        [input.username, input.imapUsername].some(
          (value) => value && value.trim().toLowerCase() !== existing.address.toLowerCase(),
        )
      ) {
        invalid('个人邮箱只能连接本人登记的地址');
      }

      const bundle: StoredMailboxCredentials = {
        authMode,
        username: (input.username?.trim() || existing.address).slice(0, 320),
        ...(authMode === 'password'
          ? {
              password: input.password,
              ...(input.imapUsername?.trim() ? { imapUsername: input.imapUsername.trim().slice(0, 320) } : {}),
              ...(input.imapPassword ? { imapPassword: input.imapPassword } : {}),
            }
          : {
              accessToken: input.oauthAccessToken,
              refreshToken: input.oauthRefreshToken,
              expiresAt: oauthTokenExpiresAt?.toISOString(),
            }),
      };

      const { ciphertext, keyId } = this.crypto!.encryptSecret(
        tenant.workspaceId,
        JSON.stringify(bundle),
        OUTREACH_PII_PURPOSE.MAILBOX_CREDENTIALS,
      );

      const canonicalFolder = (value: string | null | undefined): string => {
        const trimmed = (value?.trim() || 'INBOX').slice(0, 128);
        return trimmed.toLowerCase() === 'inbox' ? 'INBOX' : trimmed;
      };
      let prevImapUser = existing.address.trim().toLowerCase();
      if (existing.credentialsCiphertext) {
        try {
          const prevRaw = this.crypto!.decryptSecret(
            tenant.workspaceId,
            existing.credentialsCiphertext,
            OUTREACH_PII_PURPOSE.MAILBOX_CREDENTIALS,
          );
          const prevBundle = JSON.parse(prevRaw) as StoredMailboxCredentials;
          prevImapUser = (prevBundle.imapUsername || prevBundle.username || existing.address)
            .trim()
            .toLowerCase();
        } catch {
          prevImapUser = '';
        }
      }
      const nextImapUser = (bundle.imapUsername || bundle.username || existing.address)
        .trim()
        .toLowerCase();
      const imapTargetChanged =
        existing.authMode !== authMode ||
        (existing.imapHost ?? null)?.toLowerCase() !== (safeImap?.host ?? null)?.toLowerCase() ||
        (existing.imapPort ?? null) !== (safeImap?.port ?? null) ||
        canonicalFolder(existing.imapMailbox) !== canonicalFolder(imapMailbox) ||
        prevImapUser !== nextImapUser;

      const saved = await tx.outreachMailbox.update({
        where: { id: existing.id, workspaceId: tenant.workspaceId },
        data: {
          authMode,
          ...(versioned
            ? { ownershipVersion: { increment: 1 }, ...(personal ? { ownershipSince: new Date() } : {}) }
            : {}),
          smtpHost: safeSmtp.host,
          smtpPort: safeSmtp.port,
          smtpSecure,
          imapHost: safeImap?.host ?? null,
          imapPort: safeImap?.port ?? null,
          imapSecure,
          imapMailbox: canonicalFolder(imapMailbox),
          credentialsCiphertext: ciphertext,
          credentialsKeyId: keyId,
          credentialsUpdatedAt: now,
          oauthTokenExpiresAt,
          lastVerifiedAt: null,
          lastVerifyStatus: null,
          lastVerifyError: null,
          imapConsecutiveFailures: 0,
          imapBackoffUntil: null,
          imapLastError: null,
          // Rebinding invalidates in-flight polls even when the folder cursor remains valid.
          imapLeaseToken: null,
          imapLeaseUntil: null,
          ...(imapTargetChanged
            ? {
                ...resetSentSync,
                imapUidValidity: null,
                imapLastUid: null,
                imapCursorFolder: null,
                imapCursorSince: null,
              }
            : {}),
        },
      });
      if (versioned) {
        await tx.auditLog.create({
          data: {
            realm: 'tenant',
            actorId: tenant.userId,
            workspaceId: tenant.workspaceId,
            action: 'outreach.mailbox.credentials_updated',
            target: mailboxId,
            detail: {
              kind: saved.kind,
              membershipId: saved.membershipId,
              authMode,
              version: saved.ownershipVersion,
              imapConfigured: Boolean(safeImap),
              ...await enterpriseReceiptDetail(tx, tenant),
            },
          },
        });
      }
      return saved;
    });

    if (!versioned)
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.mailbox.credentials_updated',
        target: mailboxId,
        detail: personal
          ? { authMode, version: updated.ownershipVersion }
          : {
              authMode,
              smtpHost: safeSmtp.host,
              smtpPort: safeSmtp.port,
              imapConfigured: Boolean(safeImap),
              keyId: updated.credentialsKeyId,
            },
      });

    return sanitizeMailboxRow(updated);
  }

  /** 删除租户 BYO 发信箱（同时清除关联密文凭据与计数），仅管理员可调用。 */
  async deleteMailbox(
    tenant: MailboxOperator,
    mailboxId: string,
    personal = false,
  ): Promise<{ deleted: true; id: string }> {
    if (!UUID_RE.test(mailboxId)) notFound();
    if (personal) this.requireOwnershipMode();
    const issuedAt = new Date();
    const { workspaceId } = tenant;
    const versioned = mailboxOwnershipEnabled(this.config);
    const deletedAddress = await this.prisma.withWorkspace(
      workspaceId,
      async (tx) => {
        // Use the sender's projection lock for attempts that chose a default box.
        // FOR UPDATE also fences new FK references. Read them in a fresh statement
        // after any wait, before SET NULL can turn an explicit choice into a default.
        await lockFollowupProjection(tx, workspaceId);
        let deletedDetail: Prisma.InputJsonObject | undefined;
        if (versioned) {
          const { member, deadline } = await requireMailboxActor(tx, tenant, issuedAt, !personal);
          const record = await lockManagedMailbox(tx, workspaceId, mailboxId, deadline);
          if (personal ? !ownsPersonalMailbox(record, member) : record.kind === 'personal') notFound();
          if (record.managementPaused) throw mailboxDenied();
          if (!record.kind) throw mailboxChanged();
          deletedDetail = {
            kind: record.kind,
            membershipId: record.membershipId,
            version: record.ownershipVersion,
            ...await enterpriseReceiptDetail(tx, tenant),
          };
          // A personal connection cannot be deleted to detach its persisting private material.
          if (
            personal &&
            ((await tx.followupMessage.findFirst({ where: { workspaceId, mailboxId }, select: { id: true } })) ||
              (await tx.followupThread.findFirst({ where: { workspaceId, mailboxId }, select: { id: true } })) ||
              (await tx.outreachSentRecord.findFirst({ where: { workspaceId, mailboxId }, select: { id: true } })) ||
              (await tx.outreachRecipientReview.findFirst({ where: { workspaceId, mailboxId }, select: { id: true } })) ||
              (await tx.outreachBatch.findFirst({ where: { workspaceId, mailboxId }, select: { id: true } })))
          ) {
            conflict('OUTREACH_MAILBOX_IN_USE', '个人邮箱仍有关联记录，不能删除。可先暂停连接。');
          }
        }
        const [existing] = await tx.$queryRaw<{ id: string; address: string }[]>`
        SELECT id, address FROM public.outreach_mailbox
        WHERE workspace_id = ${workspaceId}::uuid AND id = ${mailboxId}::uuid
        FOR UPDATE`;
      if (!existing) notFound();
      const [usage] = await tx.$queryRaw<{ inUse: boolean }[]>`
        SELECT (
          EXISTS (
            SELECT FROM public.outreach_batch b
            WHERE b.workspace_id = ${workspaceId}::uuid AND b.mailbox_id = ${existing.id}::uuid
              AND (b.status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'QUEUED') OR b.legacy_handoff_unconfirmed)
          ) OR EXISTS (
            SELECT FROM public.outreach_send s
            WHERE s.workspace_id = ${workspaceId}::uuid
              AND (s.delivery_state = 'UNCONFIRMED' OR (s.status = 'FAILED' AND s.delivery_state IS NULL))
              AND (
                lower(btrim(s.mailbox_address)) = lower(btrim(${existing.address}))
                OR EXISTS (SELECT FROM public.outreach_batch b
                  WHERE b.workspace_id = s.workspace_id AND b.id = s.batch_id AND b.mailbox_id = ${existing.id}::uuid)
                OR EXISTS (SELECT FROM public.followup_message m
                  WHERE m.workspace_id = s.workspace_id AND m.send_id = s.id AND m.mailbox_id = ${existing.id}::uuid)
              )
          ) OR EXISTS (
            SELECT FROM public.outreach_manual_reply r
            WHERE r.workspace_id = ${workspaceId}::uuid AND r.mailbox_id = ${existing.id}::uuid
          )
        ) AS "inUse"`;
        if (usage?.inUse !== false) {
          conflict(
            'OUTREACH_MAILBOX_IN_USE',
            '仍有关联的邮件批次、待核发送或人工回复。邮箱未删除，如需停发请先暂停。',
          );
        }
        await tx.outreachMailbox.delete({ where: { id: existing.id, workspaceId } });
        if (deletedDetail)
          await tx.auditLog.create({
            data: {
              realm: 'tenant',
              actorId: tenant.userId,
              workspaceId,
              action: 'outreach.mailbox.deleted',
              target: mailboxId,
              detail: deletedDetail,
            },
          });
        return existing.address;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, requireTopLevel: true },
    );
    if (!versioned)
      await this.audit.record({
        realm: 'tenant',
        actorId: tenant.userId,
        workspaceId: tenant.workspaceId,
        action: 'outreach.mailbox.deleted',
        target: mailboxId,
        detail: personal ? { kind: 'personal' } : { address: deletedAddress },
      });
    return { deleted: true, id: mailboxId };
  }

  /**
   * BYO 发信箱实时连通性自检（POST /api/outreach/mailboxes/:id/test-connection）：
   * 校验 SMTP 握手+认证（不发邮件）及可选 IMAP 登录，记录核验时间与结果并绝不回显凭据。
   */
  async testConnection(
    tenant: OutreachTenant,
    mailboxId: string,
    personal = false,
  ): Promise<{
    mailboxId: string;
    ready: boolean;
    smtp: { ok: boolean; latencyMs?: number; error?: string };
    imap: { ok: boolean; skipped?: boolean; latencyMs?: number; error?: string };
    verifiedAt: string;
  }> {
    if (!UUID_RE.test(mailboxId)) notFound();
    if (personal) this.requireOwnershipMode();
    const issuedAt = new Date();
    const versioned = mailboxOwnershipEnabled(this.config);
    const mailbox = await this.prisma.withWorkspace(
      tenant.workspaceId,
      (tx) =>
        versioned
          ? requireMailboxManager(tx, tenant, mailboxId, { personal, issuedAt, connectionTest: true })
          : tx.outreachMailbox.findFirst({ where: { id: mailboxId, workspaceId: tenant.workspaceId } }),
      { requireTopLevel: versioned },
    );
    if (!mailbox) notFound();
    if (!mailbox.smtpHost || !mailbox.credentialsCiphertext) {
      throw new BadRequestException({ error: { code: 'OUTREACH_SMTP_CREDENTIALS_REQUIRED' } });
    }

    const snapshot = {
      ciphertext: mailbox.credentialsCiphertext,
      ownershipVersion: mailbox.ownershipVersion,
      verifyInitiator: versioned ? (tx: Prisma.TransactionClient): Promise<void> => recheck(tx) : undefined,
    };
    const recheck = async (tx: Prisma.TransactionClient) => {
      const box = await requireMailboxManager(tx, tenant, mailboxId, {
        personal,
        issuedAt,
        expectedVersion: mailbox.ownershipVersion,
        connectionTest: true,
      });
      if (box.credentialsCiphertext !== snapshot.ciphertext || box.state !== 'ACTIVE') throw mailboxChanged();
    };
    if (versioned && mailbox.state !== 'ACTIVE') throw mailboxChanged();
    const smtpCreds = await this.resolveSmtpCredentialsForMailbox(tenant.workspaceId, mailbox, snapshot);
    if (!smtpCreds) {
      throw new BadRequestException({ error: { code: 'OUTREACH_SMTP_CREDENTIALS_UNREADABLE' } });
    }

    if (versioned) await this.prisma.withWorkspace(tenant.workspaceId, recheck, { requireTopLevel: true });
    let smtpOutcome: { ok: boolean; latencyMs?: number; error?: string };
    if (!this.transport?.testConnection) {
      smtpOutcome = { ok: false, error: 'UNAVAILABLE' };
    } else {
      try {
        const res = await this.transport.testConnection(smtpCreds);
        smtpOutcome = { ok: true, latencyMs: res.latencyMs };
      } catch (err) {
        smtpOutcome = {
          ok: false,
          error: mailCheckFailure(err),
        };
      }
    }

    if (versioned) await this.prisma.withWorkspace(tenant.workspaceId, recheck, { requireTopLevel: true });
    let imapOutcome: { ok: boolean; skipped?: boolean; latencyMs?: number; error?: string };
    if (!mailbox.imapHost) {
      imapOutcome = { ok: true, skipped: true };
    } else if (!this.imapClient?.testConnection) {
      imapOutcome = { ok: false, error: 'UNAVAILABLE' };
    } else {
      try {
        const raw = this.crypto!.decryptSecret(
          tenant.workspaceId,
          snapshot.ciphertext,
          OUTREACH_PII_PURPOSE.MAILBOX_CREDENTIALS,
        );
        const bundle = JSON.parse(raw) as StoredMailboxCredentials;
        const imapCreds: OutreachImapCredentials = {
          host: mailbox.imapHost,
          port: mailbox.imapPort ?? 993,
          secure: mailbox.imapSecure,
          mailbox: mailbox.imapMailbox || 'INBOX',
          authMode: smtpCreds.authMode,
          user: bundle.imapUsername || smtpCreds.user || mailbox.address,
          password: bundle.imapPassword ?? smtpCreds.password,
          accessToken: smtpCreds.accessToken,
        };
        const res = await this.imapClient.testConnection(imapCreds);
        imapOutcome = { ok: true, latencyMs: res.latencyMs };
      } catch (err) {
        imapOutcome = {
          ok: false,
          error: mailCheckFailure(err),
        };
      }
    }

    const ready = smtpOutcome.ok && imapOutcome.ok;
    const now = new Date();
    const combinedError = [
      !smtpOutcome.ok ? `SMTP: ${smtpOutcome.error}` : null,
      !imapOutcome.ok ? `IMAP: ${imapOutcome.error}` : null,
    ]
      .filter(Boolean)
      .join(' | ')
      .slice(0, 500);

    const resultAudit = {
      realm: 'tenant' as const,
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.mailbox.connection_tested',
      target: mailbox.id,
      detail: { ready, smtpOk: smtpOutcome.ok, imapOk: imapOutcome.ok, imapSkipped: Boolean(imapOutcome.skipped) },
    };
    await this.prisma.withWorkspace(
      tenant.workspaceId,
      async (tx) => {
        if (versioned) await recheck(tx);
        const verified = await tx.outreachMailbox.updateMany({
          where: { id: mailbox.id, workspaceId: tenant.workspaceId, credentialsCiphertext: snapshot.ciphertext },
          data: {
            lastVerifiedAt: now,
            lastVerifyStatus: ready ? 'OK' : 'FAILED',
            lastVerifyError: ready ? null : combinedError || 'CONNECT_FAILED',
          },
        });
        if (verified.count !== 1) conflict('OUTREACH_MAILBOX_CHANGED', '信箱配置已更新，请重新检测连接');
        if (versioned) await tx.auditLog.create({ data: resultAudit });
      },
      { requireTopLevel: versioned },
    );
    if (!versioned) await this.audit.record(resultAudit);

    return {
      mailboxId: mailbox.id,
      ready,
      smtp: smtpOutcome,
      imap: imapOutcome,
      verifiedAt: now.toISOString(),
    };
  }

  // A personal address may be the only reason this domain exists. Neither
  // private-only domains nor their orphaned records are company DNS assets.
  private enterpriseDomains(workspaceId: string): Prisma.OutreachDomainWhereInput {
    if (!mailboxOwnershipEnabled(this.config)) {
      return {
        workspaceId,
        OR: [{ requiresMailbox: false }, { mailboxes: { some: { workspaceId, kind: null } } }],
      };
    }
    return { workspaceId, mailboxes: { some: { workspaceId, kind: { in: ['shared', 'assigned'] } } } };
  }

  /** 列出企业邮箱使用的发信域及最近 DNS 核验快照。 */
  async listDomains(tenant: OutreachTenant) {
    return this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachDomain.findMany({
        omit: { requiresMailbox: true },
        where: this.enterpriseDomains(tenant.workspaceId),
        orderBy: { createdAt: 'asc' },
      }),
    );
  }

  /**
   * 真实 DNS 核验（POST /api/outreach/domains/:id/verify-dns）：
   * 复用 #214 `inspectSenderDomain` + `evaluateDomainDnsAdvice` + `dnsRecordTemplate`，
   * 并将 SPF/DKIM/DMARC/MX 检查快照落库到 `outreach_domain`。
   */
  async verifyDomainDns(
    tenant: OutreachTenant,
    domainId: string,
    rawSelector?: string,
  ) {
    if (!UUID_RE.test(domainId)) domainNotFound();
    const domainRow = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachDomain.findFirst({
        where: { ...this.enterpriseDomains(tenant.workspaceId), id: domainId },
      }),
    );
    if (!domainRow) domainNotFound();

    const selector = rawSelector?.trim() ?? (domainRow.dkimSelector === 'google' && !domainRow.dnsVerifiedAt ? '' : domainRow.dkimSelector ?? '');
    if (selector && !DKIM_SELECTOR_RE.test(selector)) {
      invalid('dkimSelector 格式不合法');
    }

    const report = await inspectSenderDomain(domainRow.domain, this.dns, { dkimSelector: selector });
    const advice = evaluateDomainDnsAdvice(report);
    const template = dnsRecordTemplate(domainRow.domain, { dkimSelector: selector });
    const now = new Date();

    const updated = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachDomain.update({
        omit: { requiresMailbox: true },
        where: { ...this.enterpriseDomains(tenant.workspaceId), id: domainRow.id },
        data: {
          dkimSelector: selector || null,
          dnsVerifiedAt: now,
          dnsReady: report.ready,
          dnsReport: report as unknown as Prisma.InputJsonValue,
        },
      }).catch((error: unknown) => {
        // The final company mailbox can disappear while checking DNS.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') domainNotFound();
        throw error;
      }),
    );

    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.domain.dns_verified',
      target: domainRow.id,
      detail: { domain: domainRow.domain, selector, ready: report.ready, ok: report.ok },
    });

    return {
      domain: updated,
      report,
      advice,
      template,
    };
  }

  private async ensureDomainTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    domain: string,
    kind = 'cold_outbound',
  ) {
    return tx.outreachDomain.upsert({
      where: { workspaceId_domain: { workspaceId, domain } },
      create: {
        workspaceId, domain, kind, state: 'ACTIVE',
        ...(mailboxOwnershipEnabled(this.config) ? { requiresMailbox: true } : {}),
      },
      update: {},
    });
  }

  private normalize(input: OutreachMailboxInput, options: { partial: boolean }) {
    const address = typeof input.address === 'string' ? input.address.trim().toLowerCase() : '';
    if (!options.partial || input.address !== undefined) {
      if (!EMAIL_RE.test(address) || address.length > 320) invalid('发件邮箱不合法');
    }
    const displayName =
      typeof input.displayName === 'string' ? input.displayName.trim() : undefined;
    if (!options.partial || input.displayName !== undefined) {
      if (!displayName || displayName.length > 200) invalid('显示名必填且不超过 200 字');
    }
    let provider: string | undefined;
    if (input.provider !== undefined) {
      provider = typeof input.provider === 'string' ? input.provider.trim().slice(0, 32) : '';
      if (!provider) invalid('provider 不合法');
    } else if (!options.partial) {
      provider = 'smtp';
    }

    let warmupStage: WarmupStage | undefined;
    if (input.warmupStage !== undefined) {
      if (
        typeof input.warmupStage !== 'string' ||
        !(WARMUP_STAGES as readonly string[]).includes(input.warmupStage)
      ) {
        invalid('warmupStage 必须是 W1/W2/W3/MATURE');
      }
      warmupStage = input.warmupStage as WarmupStage;
    } else if (!options.partial) {
      warmupStage = 'W1';
    }
    const stageCaps = WARMUP_STAGE_CAPS[warmupStage ?? 'W1'];
    const capsDefault = options.partial && warmupStage === undefined ? undefined : stageCaps;
    const dailyCap =
      input.dailyCap !== undefined
        ? this.positiveInt(input.dailyCap, stageCaps.daily, 'dailyCap', 500)
        : capsDefault?.daily;
    const weeklyCap =
      input.weeklyCap !== undefined
        ? this.positiveInt(input.weeklyCap, stageCaps.weekly, 'weeklyCap', 2000)
        : capsDefault?.weekly;
    let timezone: string | undefined;
    if (input.timezone !== undefined) {
      if (typeof input.timezone !== 'string' || !input.timezone.trim()) {
        invalid('timezone 不合法');
      }
      timezone = input.timezone.trim().slice(0, 64);
    } else if (!options.partial) {
      timezone = 'Europe/Berlin';
    }
    let state: MailboxState | undefined;
    if (input.state !== undefined) {
      if (
        typeof input.state !== 'string' ||
        !(MAILBOX_STATES as readonly string[]).includes(input.state)
      ) {
        invalid('state 必须是 ACTIVE/PAUSED/RETIRED');
      }
      state = input.state as MailboxState;
    } else if (!options.partial) {
      state = 'ACTIVE';
    }
    return {
      address,
      displayName,
      provider,
      warmupStage,
      dailyCap,
      weeklyCap,
      timezone,
      state,
    };
  }

  private positiveInt(value: unknown, fallback: number, name: string, max: number): number {
    if (value === undefined || value === null) return fallback;
    const num = Number(value);
    if (!Number.isInteger(num) || num < 1 || num > max) {
      invalid(`${name} 必须是 1..${max} 的整数`);
    }
    return num;
  }
}
