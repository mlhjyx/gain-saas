import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/configuration.js';
import type { PrismaService } from '../shared/prisma.service.js';
import type { OutreachIngestOutcome } from './outreach-ingest.service.js';
import {
  OutreachImapPoller,
  type OutreachImapCallOptions,
  type OutreachImapClient,
  type OutreachImapMessage,
} from './outreach-imap.poller.js';

const WS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

interface MailboxRow {
  id?: string;
  address: string;
  workspaceId: string;
  imapConsecutiveFailures?: number;
  imapBackoffUntil?: Date | null;
}

interface ReleaseCall {
  mailboxId: string;
  leaseToken: string;
  now: Date;
  success: boolean;
  backoffUntil: Date | null;
  error: string | null;
}

class FakePollerPrisma {
  mailboxes: MailboxRow[] = [];
  claimSqls: string[] = [];
  releaseCalls: ReleaseCall[] = [];

  readonly outreachMailbox = {
    findMany: async () => this.mailboxes.map((row) => ({ ...row })),
  };

  readonly $queryRaw = async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    this.claimSqls.push(strings.join('?'));
    return this.mailboxes.map((row) => ({
      id: row.id,
      workspace_id: row.workspaceId,
      address: row.address,
      imap_consecutive_failures: row.imapConsecutiveFailures ?? 0,
      imap_backoff_until: row.imapBackoffUntil ?? null,
    }));
  };

  readonly $executeRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    if (sql.includes('app_release_byo_imap_mailbox')) {
      this.releaseCalls.push({
        mailboxId: String(values[0]),
        leaseToken: String(values[1]),
        now: values[2] as Date,
        success: Boolean(values[3]),
        backoffUntil: (values[4] as Date | null) ?? null,
        error: (values[5] as string | null) ?? null,
      });
    }
    return 1;
  };
}

function client(
  messagesByMailbox: Record<string, OutreachImapMessage[] | Error>,
  seen: Array<{ mailbox: string; uid: number }> = [],
): OutreachImapClient {
  return {
    fetchUnseen: async (mailbox: string) => {
      const value = messagesByMailbox[mailbox];
      if (value instanceof Error) throw value;
      return value ?? [];
    },
    markSeen: async (mailbox: string, uid: number) => {
      seen.push({ mailbox, uid });
    },
  };
}

function poller(
  prisma: FakePollerPrisma,
  imapClient: OutreachImapClient,
  ingestResult: (raw: string) => OutreachIngestOutcome = () => ({
    outcome: 'REPLY',
    replyId: 'r1',
    contactRef: 'c1',
  }),
  configOverrides: Partial<AppConfig> = {},
) {
  const ingest = { ingest: vi.fn(async (_tenant, raw: string) => ingestResult(raw)) };
  const config = {
    OUTREACH_IMAP_ENABLED: false,
    OUTREACH_IMAP_HOST: 'imap.example.test',
    OUTREACH_IMAP_CONCURRENCY: 20,
    OUTREACH_MAILBOX_TIMEOUT_MS: 15_000,
    OUTREACH_IMAP_BACKOFF_BASE_MS: 30_000,
    OUTREACH_IMAP_BACKOFF_MAX_MS: 3_600_000,
    ...configOverrides,
  } as AppConfig;
  return {
    ingest,
    instance: new OutreachImapPoller(
      prisma as unknown as PrismaService,
      ingest as never,
      imapClient,
      config,
    ),
  };
}

describe('OutreachImapPoller（P4-06 + Wave 3 I3 并发池/超时/SKIP LOCKED/退避）', () => {
  it('遍历 ACTIVE 信箱：走 app_claim_byo_imap_mailboxes 认领，成功 ingest 后标记已读', async () => {
    const prisma = new FakePollerPrisma();
    prisma.mailboxes = [
      { id: '11111111-1111-4111-8111-111111111111', address: 'outreach@example.test', workspaceId: WS },
    ];
    const seen: Array<{ mailbox: string; uid: number }> = [];
    const imapClient = client(
      {
        'outreach@example.test': [
          { uid: 1, raw: 'raw-1' },
          { uid: 2, raw: 'raw-2' },
          { uid: 3, raw: 'raw-3' },
        ],
      },
      seen,
    );
    const { instance, ingest } = poller(prisma, imapClient, (raw) =>
      raw === 'raw-2'
        ? { outcome: 'DUPLICATE', externalId: 'x' }
        : raw === 'raw-3'
          ? { outcome: 'UNMATCHED', reason: 'SEND_NOT_FOUND' }
          : { outcome: 'REPLY', replyId: 'r1', contactRef: 'c1' },
    );

    const summary = await instance.pollOnce();

    expect(summary).toEqual({ processed: 1, duplicates: 1, unmatched: 1, errors: 0 });
    expect(ingest.ingest).toHaveBeenCalledTimes(3);
    expect(seen).toEqual([
      { mailbox: 'outreach@example.test', uid: 1 },
      { mailbox: 'outreach@example.test', uid: 2 },
      { mailbox: 'outreach@example.test', uid: 3 },
    ]);
    expect(prisma.claimSqls[0]).toContain('app_claim_byo_imap_mailboxes');
    expect(prisma.releaseCalls).toHaveLength(1);
    expect(prisma.releaseCalls[0]!.success).toBe(true);
  });

  it('单个信箱取信失败不阻塞其他信箱', async () => {
    const prisma = new FakePollerPrisma();
    prisma.mailboxes = [
      { address: 'bad@example.test', workspaceId: WS },
      { address: 'good@example.test', workspaceId: WS },
    ];
    const imapClient = client({
      'bad@example.test': new Error('IMAP down'),
      'good@example.test': [{ uid: 9, raw: 'raw-9' }],
    });
    const { instance } = poller(prisma, imapClient);

    const summary = await instance.pollOnce();
    expect(summary).toEqual({ processed: 1, duplicates: 0, unmatched: 0, errors: 1 });
  });

  it('单封 ingest 抛错计入 errors 且不标记已读', async () => {
    const prisma = new FakePollerPrisma();
    prisma.mailboxes = [{ address: 'outreach@example.test', workspaceId: WS }];
    const seen: Array<{ mailbox: string; uid: number }> = [];
    const imapClient = client(
      { 'outreach@example.test': [{ uid: 7, raw: 'raw-7' }] },
      seen,
    );
    const ingest = {
      ingest: vi.fn(async () => {
        throw new Error('boom');
      }),
    };
    const instance = new OutreachImapPoller(
      prisma as unknown as PrismaService,
      ingest as never,
      imapClient,
      { OUTREACH_IMAP_ENABLED: false, OUTREACH_IMAP_HOST: 'imap.example.test' } as AppConfig,
    );

    const summary = await instance.pollOnce();
    expect(summary.errors).toBe(1);
    expect(seen).toHaveLength(0);
  });

  it('多租户并存时 UNMATCHED 不抢先标 \\Seen，避免跨租户吞信', async () => {
    const prisma = new FakePollerPrisma();
    prisma.mailboxes = [
      { address: 'ws-a@sub1.example.test', workspaceId: WS },
      { address: 'ws-b@sub2.example.test', workspaceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    ];
    const seen: Array<{ mailbox: string; uid: number }> = [];
    const imapClient = client(
      {
        'ws-a@sub1.example.test': [{ uid: 10, raw: 'for-ws-b' }],
        'ws-b@sub2.example.test': [{ uid: 10, raw: 'for-ws-b' }],
      },
      seen,
    );
    const ingest = {
      ingest: vi.fn(async (tenant: { workspaceId: string }) =>
        tenant.workspaceId === WS
          ? { outcome: 'UNMATCHED' as const, reason: 'SEND_NOT_FOUND' }
          : { outcome: 'REPLY' as const, replyId: 'r-b', contactRef: 'c-b' },
      ),
    };
    const instance = new OutreachImapPoller(
      prisma as unknown as PrismaService,
      ingest as never,
      imapClient,
      { OUTREACH_IMAP_ENABLED: false, OUTREACH_IMAP_HOST: 'imap.example.test' } as AppConfig,
    );

    const summary = await instance.pollOnce();
    expect(summary).toEqual({ processed: 1, duplicates: 0, unmatched: 1, errors: 0 });
    expect(seen).toEqual([{ mailbox: 'ws-b@sub2.example.test', uid: 10 }]);
  });

  it('有界并发池：OUTREACH_IMAP_CONCURRENCY=4 时并行拉取 12 个信箱且峰值在飞数不超过 4', async () => {
    const prisma = new FakePollerPrisma();
    prisma.mailboxes = Array.from({ length: 12 }, (_, idx) => ({
      id: `11111111-1111-4111-8111-${String(idx + 1).padStart(12, '0')}`,
      address: `tenant-${idx}@example.test`,
      workspaceId: WS,
    }));

    let inFlight = 0;
    let maxInFlight = 0;
    const imapClient: OutreachImapClient = {
      fetchUnseen: async (mailbox) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return [{ uid: 1, raw: `raw-${mailbox}` }];
      },
      markSeen: async () => undefined,
    };

    const { instance } = poller(prisma, imapClient, undefined, {
      OUTREACH_IMAP_CONCURRENCY: 4,
    });

    const summary = await instance.pollOnce();
    expect(summary).toEqual({ processed: 12, duplicates: 0, unmatched: 0, errors: 0 });
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
  });

  it('单箱硬超时隔离：1 个挂死的海外 Exchange 在超时阈值被中止，不影响其余健康租户完成拉取', async () => {
    const prisma = new FakePollerPrisma();
    prisma.mailboxes = [
      { id: '22222222-2222-4222-8222-000000000001', address: 'hang@slow-exchange.test', workspaceId: WS },
      { id: '22222222-2222-4222-8222-000000000002', address: 'fast-1@good.test', workspaceId: WS },
      { id: '22222222-2222-4222-8222-000000000003', address: 'fast-2@good.test', workspaceId: WS },
    ];

    let hangAborted = false;
    const imapClient: OutreachImapClient = {
      fetchUnseen: async (mailbox, _creds, options?: OutreachImapCallOptions) => {
        if (mailbox === 'hang@slow-exchange.test') {
          return new Promise<OutreachImapMessage[]>((resolve) => {
            options?.signal?.addEventListener('abort', () => {
              hangAborted = true;
            });
            setTimeout(() => resolve([]), 5_000);
          });
        }
        return [{ uid: 1, raw: `ok-${mailbox}` }];
      },
      markSeen: async () => undefined,
    };

    const { instance } = poller(prisma, imapClient, undefined, {
      OUTREACH_IMAP_CONCURRENCY: 3,
      OUTREACH_MAILBOX_TIMEOUT_MS: 40,
    });

    const startedAt = Date.now();
    const summary = await instance.pollOnce(new Date('2026-11-29T06:00:00Z'));
    const elapsed = Date.now() - startedAt;

    expect(summary).toEqual({ processed: 2, duplicates: 0, unmatched: 0, errors: 1 });
    expect(hangAborted).toBe(true);
    expect(elapsed).toBeLessThan(500);

    const failedRelease = prisma.releaseCalls.find(
      (c) => c.mailboxId === '22222222-2222-4222-8222-000000000001',
    );
    expect(failedRelease?.success).toBe(false);
    expect(failedRelease?.backoffUntil?.toISOString()).toBe('2026-11-29T06:00:30.000Z');
  });

  it('单箱指数退避：连续失败触发 30s -> 60s 冷却并在冷却期内跳过，恢复后清零退避', async () => {
    const prisma = new FakePollerPrisma();
    const badId = '33333333-3333-4333-8333-000000000001';
    const goodId = '33333333-3333-4333-8333-000000000002';
    prisma.mailboxes = [
      { id: badId, address: 'flaky@exchange.test', workspaceId: WS },
      { id: goodId, address: 'healthy@good.test', workspaceId: WS },
    ];

    let flakyShouldFail = true;
    let flakyAttempts = 0;
    const imapClient: OutreachImapClient = {
      fetchUnseen: async (mailbox) => {
        if (mailbox === 'flaky@exchange.test') {
          flakyAttempts += 1;
          if (flakyShouldFail) throw new Error('ECONNRESET');
          return [{ uid: 42, raw: 'recovered-msg' }];
        }
        return [{ uid: 1, raw: 'healthy-msg' }];
      },
      markSeen: async () => undefined,
    };

    const { instance } = poller(prisma, imapClient, undefined, {
      OUTREACH_IMAP_BACKOFF_BASE_MS: 30_000,
      OUTREACH_IMAP_BACKOFF_MAX_MS: 300_000,
    });

    const t0 = new Date('2026-11-29T06:00:00Z');
    // 第 1 次失败：进入 30s 退避
    const s1 = await instance.pollOnce(t0);
    expect(s1).toEqual({ processed: 1, duplicates: 0, unmatched: 0, errors: 1 });
    expect(flakyAttempts).toBe(1);
    expect(instance.getBackoffState(`id:${badId}`)?.consecutiveFailures).toBe(1);

    // 10s 后仍在冷却期：直接跳过 flaky，不浪费连接；healthy 照常拉取
    const s2 = await instance.pollOnce(new Date(t0.getTime() + 10_000));
    expect(s2).toEqual({ processed: 1, duplicates: 0, unmatched: 0, errors: 0 });
    expect(flakyAttempts).toBe(1);

    // 31s 后冷却到期，第 2 次仍失败：指数扩大到 60s 退避
    const s3 = await instance.pollOnce(new Date(t0.getTime() + 31_000));
    expect(s3).toEqual({ processed: 1, duplicates: 0, unmatched: 0, errors: 1 });
    expect(flakyAttempts).toBe(2);
    expect(instance.getBackoffState(`id:${badId}`)?.consecutiveFailures).toBe(2);
    expect(instance.getBackoffState(`id:${badId}`)?.backoffUntilMs).toBe(t0.getTime() + 91_000);

    // 50s 后（总共 +81s < +91s）仍在 60s 冷却期内，继续跳过
    const s4 = await instance.pollOnce(new Date(t0.getTime() + 81_000));
    expect(s4).toEqual({ processed: 1, duplicates: 0, unmatched: 0, errors: 0 });
    expect(flakyAttempts).toBe(2);

    // 冷却期过且信箱恢复正常：成功拉取并清零退避
    flakyShouldFail = false;
    const s5 = await instance.pollOnce(new Date(t0.getTime() + 92_000));
    expect(s5).toEqual({ processed: 2, duplicates: 0, unmatched: 0, errors: 0 });
    expect(flakyAttempts).toBe(3);
    expect(instance.getBackoffState(`id:${badId}`)).toBeUndefined();
  });
});
