import { Inject, Injectable } from '@nestjs/common';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { OutreachMailboxService } from './outreach-mailbox.service.js';
import { operationalMailboxScope } from './mailbox-operational-scope.js';
import type { OutreachTenant } from './outreach-consent.service.js';

/**
 * warmup/seed 周检查清单（P4-12 后端支撑，ch05 §5.3.3.4）：
 * 每个发件域给出「最近 7 天是否做过种子测试 / 种子结果是否达标 / 信箱是否全部 ACTIVE / 今日与本周用量」，
 * 判定规则按计划写死：连续两周 Inbox ≥80%、Spam ≤10% 且每周有测试才算合格——这里输出周快照，
 * 「连续两周」的跨周判定由运营台读取多周快照完成（不在服务端做时序推断）。
 */
@Injectable()
export class OutreachWarmupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mailboxes: OutreachMailboxService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async checklist(tenant: OutreachTenant, now: Date = new Date()) {
    const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const access = await operationalMailboxScope(tx, tenant, this.config);
      const domains = await tx.outreachDomain.findMany({
        where: access.domains,
        select: { id: true, domain: true, state: true },
        orderBy: { createdAt: 'asc' },
      });
      const items = [];
      for (const domain of domains) {
        const [mailboxRows, lastSeed] = await Promise.all([
          tx.outreachMailbox.findMany({
            where: { ...access.mailboxes, domainId: domain.id },
            select: { id: true, address: true, state: true, warmupStage: true, dailyCap: true, weeklyCap: true },
            orderBy: { createdAt: 'asc' },
          }),
          tx.outreachSeedTest.findFirst({
            where: { workspaceId: tenant.workspaceId, domainId: domain.id, testedAt: { gte: weekAgo } },
            select: { testedAt: true, provider: true, inboxPct: true, spamPct: true, reportRef: true },
            orderBy: { testedAt: 'desc' },
          }),
        ]);
        const mailboxes = [];
        for (const mailbox of mailboxRows) {
          const usage = await this.mailboxes.usage(tenant.workspaceId, mailbox.id, now);
          mailboxes.push({
            address: mailbox.address,
            state: mailbox.state,
            warmupStage: mailbox.warmupStage,
            dailyCap: mailbox.dailyCap,
            weeklyCap: mailbox.weeklyCap,
            dailySent: usage.dailySent,
            weeklySent: usage.weeklySent,
            dailyRemaining: Math.max(mailbox.dailyCap - usage.dailySent, 0),
            weeklyRemaining: Math.max(mailbox.weeklyCap - usage.weeklySent, 0),
          });
        }
        const seedFresh = Boolean(lastSeed);
        const inboxOk = lastSeed?.inboxPct == null ? null : lastSeed.inboxPct >= 80;
        const spamOk = lastSeed?.spamPct == null ? null : lastSeed.spamPct <= 10;
        const mailboxesOk =
          mailboxes.length > 0 && mailboxes.every((mailbox) => mailbox.state === 'ACTIVE');
        items.push({
          domain: domain.domain,
          domainState: domain.state,
          mailboxes,
          lastSeedTest: lastSeed
            ? {
                testedAt: lastSeed.testedAt,
                provider: lastSeed.provider,
                inboxPct: lastSeed.inboxPct,
                spamPct: lastSeed.spamPct,
                reportRef: lastSeed.reportRef,
              }
            : null,
          checks: {
            seedFresh,
            inboxOk,
            spamOk,
            mailboxesOk,
            // 种子测试缺 inboxPct/spamPct 时视为未验证，不得判为合格（缺测不全绿）。
            ok: seedFresh && inboxOk === true && spamOk === true && mailboxesOk,
          },
        });
      }
      return {
        generatedAt: now,
        windowDays: 7,
        thresholds: { inboxPctMin: 80, spamPctMax: 10 },
        domains: items,
      };
    });
  }
}
