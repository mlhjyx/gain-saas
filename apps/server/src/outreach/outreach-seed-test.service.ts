import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../shared/audit.service.js';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { missingOperationalDomain, operationalMailboxScope } from './mailbox-operational-scope.js';
import type { OutreachTenant } from './outreach-consent.service.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PROVIDERS = ['glockapps', 'inboxally', 'mailtester', 'manual'] as const;
const HASH_RE = /^[0-9a-f]{64}$/;

export interface SeedTestInput {
  domain: unknown;
  provider: unknown;
  testedAt?: unknown;
  inboxPct?: unknown;
  spamPct?: unknown;
  missingPct?: unknown;
  gmailInboxPct?: unknown;
  outlookInboxPct?: unknown;
  reportRef: unknown;
  contentHash: unknown;
  raw?: unknown;
}

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

function percent(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const num = typeof value === 'string' ? Number(value) : value;
  if (typeof num !== 'number' || Number.isNaN(num) || num < 0 || num > 100) {
    invalid(`${field} 必须是 0..100 的数字`);
  }
  return Math.round(num * 100) / 100;
}

/**
 * 种子放置测试记录（P4-12 warmup/seed 周清单的后端支撑，ch05 §5.3.3.4）。
 * 只做记录与查询；「连续两周不达标暂停该域」的判定读取这里的行（判定在 ops 清单）。
 */
@Injectable()
export class OutreachSeedTestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async record(tenant: OutreachTenant, input: SeedTestInput) {
    const domain =
      typeof input.domain === 'string' ? input.domain.trim().toLowerCase() : '';
    if (!domain || !EMAIL_RE.test(`outreach@${domain}`)) invalid('domain 不合法');
    if (
      typeof input.provider !== 'string' ||
      !(PROVIDERS as readonly string[]).includes(input.provider)
    ) {
      invalid('provider 必须是 glockapps/inboxally/mailtester/manual');
    }
    const reportRef = typeof input.reportRef === 'string' ? input.reportRef.trim() : '';
    if (!reportRef || reportRef.length > 256) invalid('reportRef 必填且不超过 256 字');
    const contentHash =
      typeof input.contentHash === 'string' ? input.contentHash.trim().toLowerCase() : '';
    if (!HASH_RE.test(contentHash)) invalid('contentHash 必须是 64 位十六进制');
    const testedAt =
      input.testedAt === undefined || input.testedAt === null
        ? new Date()
        : new Date(String(input.testedAt));
    if (Number.isNaN(testedAt.getTime())) invalid('testedAt 不是合法时间');

    const inboxPct = percent(input.inboxPct, 'inboxPct');
    const spamPct = percent(input.spamPct, 'spamPct');
    const missingPct = percent(input.missingPct, 'missingPct');
    const gmailInboxPct = percent(input.gmailInboxPct, 'gmailInboxPct');
    const outlookInboxPct = percent(input.outlookInboxPct, 'outlookInboxPct');

    const row = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const access = await operationalMailboxScope(tx, tenant, this.config);
      // Preserve first-time registration for legacy workspaces. Once private
      // domains exist, an unknown name and a hidden name must behave alike.
      if (!access.reader && access.hiddenLegacyDomains.length === 0) {
        await tx.outreachDomain.upsert({
          where: { workspaceId_domain: { workspaceId: tenant.workspaceId, domain } },
          create: { workspaceId: tenant.workspaceId, domain, kind: 'cold_outbound', state: 'ACTIVE' },
          update: {},
        });
      }
      const domainRow = await tx.outreachDomain.findFirst({
        where: { ...access.domains, domain },
        select: { id: true },
      });
      if (!domainRow) missingOperationalDomain();
      return tx.outreachSeedTest.create({
        data: {
          workspaceId: tenant.workspaceId,
          domainId: domainRow.id,
          provider: input.provider as string,
          testedAt,
          inboxPct,
          spamPct,
          missingPct,
          gmailInboxPct,
          outlookInboxPct,
          reportRef,
          contentHash,
          ...(input.raw !== undefined ? { raw: input.raw as Prisma.InputJsonValue } : {}),
        },
      });
    });
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.seed_test.recorded',
      target: row.id,
      detail: {
        ...(this.config.OUTREACH_MAILBOX_OWNERSHIP_ENABLED ? {} : { domain }),
        provider: row.provider,
        spamPct: row.spamPct,
      },
    });
    return row;
  }

  async list(tenant: OutreachTenant, domain?: string) {
    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const access = await operationalMailboxScope(tx, tenant, this.config);
      const where: Prisma.OutreachSeedTestWhereInput = {
        workspaceId: tenant.workspaceId,
        domain: { is: access.domains },
      };
      if (domain) {
        const domainRow = await tx.outreachDomain.findFirst({
          where: { ...access.domains, domain: domain.trim().toLowerCase() },
          select: { id: true },
        });
        if (!domainRow) missingOperationalDomain();
        where.domainId = domainRow.id;
      }
      return tx.outreachSeedTest.findMany({
        where,
        orderBy: { testedAt: 'desc' },
        take: 100,
      });
    });
  }
}
