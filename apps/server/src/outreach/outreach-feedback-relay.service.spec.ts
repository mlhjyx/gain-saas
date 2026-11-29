import { describe, expect, it, vi } from 'vitest';
import type { EngineHttp } from '../bff/engine-http.js';
import type { AuditService } from '../shared/audit.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { QgoService } from '../qgo/qgo.service.js';
import {
  OUTREACH_FEEDBACK_TIMEOUT_MS,
  OutreachFeedbackRelayService,
  sanitizeCompanyDomain,
} from './outreach-feedback-relay.service.js';
import { OutreachReplyService } from './outreach-reply.service.js';

const WS_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const LEAD_ID = '33333333-3333-4333-8333-333333333333';
const COMPANY_ID = '44444444-4444-4444-8444-444444444444';
const ICP_ID = '55555555-5555-4555-8555-555555555555';
const QGO_ID = '66666666-6666-4666-8666-666666666666';
const SAO_ID = '77777777-7777-4777-8777-777777777777';

const tenantCtx = (role: 'admin' | 'member' = 'admin'): TenantRequestContext =>
  ({
    userId: USER_ID,
    workspaceId: WS_ID,
    role,
    jti: 'jti-1',
    exp: 0,
    onboardingCompleted: true,
    onboardingCompanyId: null,
  }) as TenantRequestContext;

describe('OutreachFeedbackRelayService（外联正向回复 / 商机推进 / 硬退信 → 引擎 ICP 自适应反馈）', () => {
  it('sanitizeCompanyDomain：只保留企业域名，剔除个人邮箱本地部分并过滤公共免费邮箱域', () => {
    expect(sanitizeCompanyDomain('buyer.hans@sonnenkraft.de')).toBe('sonnenkraft.de');
    expect(sanitizeCompanyDomain('SOLAR-TECH.CO.UK')).toBe('solar-tech.co.uk');
    expect(sanitizeCompanyDomain('someone@gmail.com')).toBeUndefined();
    expect(sanitizeCompanyDomain('outlook.com')).toBeUndefined();
    expect(sanitizeCompanyDomain('not a domain')).toBeUndefined();
    expect(sanitizeCompanyDomain(null)).toBeUndefined();
  });

  it('正向回复中继：自动解析 QGO 关联的 leadId/icpId/canonicalCompanyId，携带正确租户上下文且绝不透出明文个人邮箱', async () => {
    const engineCall = vi.fn(async () => ({
      status: 200,
      body: { data: { deduplicated: false, icpId: ICP_ID } },
      contentType: 'application/json',
      headers: {},
    }));
    const prisma = {
      withWorkspace: vi.fn(async (_wsId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          qgo: {
            findFirst: vi.fn(async () => ({
              leadRef: LEAD_ID,
              icpRef: ICP_ID,
              canonicalCompanyRef: COMPANY_ID,
            })),
          },
          qualifiedLead: { findFirst: vi.fn(async () => null) },
        }),
      ),
    };

    const relay = new OutreachFeedbackRelayService(
      { call: engineCall } as unknown as EngineHttp,
      prisma as unknown as PrismaService,
    );

    const res = await relay.relay(tenantCtx('member'), {
      eventId: 'outreach:reply:r-1',
      eventType: 'outreach_reply_positive',
      contactRef: LEAD_ID,
      companyDomain: 'hans.mueller@sonnenkraft.de',
      occurredAt: '2026-11-29T10:00:00.000Z',
      intent: 'REQUEST_QUOTE',
      stage: 'OUTREACH_REPLY',
      note: 'buyer hans.mueller@sonnenkraft.de asked for datasheet',
    });

    expect(res).toEqual({ sent: true, status: 200, deduplicated: false });
    expect(engineCall).toHaveBeenCalledTimes(1);
    const [calledTenant, method, path, opts] = engineCall.mock.calls[0]!;
    expect(calledTenant).toMatchObject({ workspaceId: WS_ID, userId: USER_ID, role: 'member' });
    expect(method).toBe('POST');
    expect(path).toBe('/icps/outcomes/outreach');
    expect(opts.timeoutMs).toBe(OUTREACH_FEEDBACK_TIMEOUT_MS);

    const serialized = JSON.stringify(opts.body);
    expect(serialized).not.toContain('hans.mueller@sonnenkraft.de');
    expect(opts.body).toMatchObject({
      eventId: 'outreach:reply:r-1',
      eventType: 'outreach_reply_positive',
      leadId: LEAD_ID,
      icpId: ICP_ID,
      canonicalCompanyId: COMPANY_ID,
      companyDomain: 'sonnenkraft.de',
      contactRef: LEAD_ID,
      intent: 'REQUEST_QUOTE',
      stage: 'OUTREACH_REPLY',
    });
    expect(opts.body.note).not.toContain('@');
  });

  it('引擎 503、网络异常或超过 5s 超时时 fail-safe 返回失败结果且绝不抛异常', async () => {
    const prisma = { withWorkspace: vi.fn(async () => null) };

    const downRelay = new OutreachFeedbackRelayService(
      {
        call: vi.fn(async () => {
          throw new Error('ECONNREFUSED');
        }),
      } as unknown as EngineHttp,
      prisma as unknown as PrismaService,
    );
    const netRes = await downRelay.relay(tenantCtx(), {
      eventId: 'evt-down',
      eventType: 'opportunity_created',
      leadId: LEAD_ID,
      icpId: ICP_ID,
    });
    expect(netRes).toEqual({ sent: false, reason: 'network_error' });

    const err503Relay = new OutreachFeedbackRelayService(
      {
        call: vi.fn(async () => ({
          status: 503,
          body: { error: { code: 'UNAVAILABLE' } },
          contentType: 'application/json',
          headers: {},
        })),
      } as unknown as EngineHttp,
      prisma as unknown as PrismaService,
    );
    const httpRes = await err503Relay.relay(tenantCtx(), {
      eventId: 'evt-503',
      eventType: 'opportunity_won',
      leadId: LEAD_ID,
      icpId: ICP_ID,
    });
    expect(httpRes).toEqual({ sent: false, status: 503, reason: 'http_503' });

    vi.useFakeTimers();
    try {
      const hungRelay = new OutreachFeedbackRelayService(
        {
          call: vi.fn(() => new Promise(() => undefined)),
        } as unknown as EngineHttp,
        prisma as unknown as PrismaService,
      );
      const pending = hungRelay.relay(tenantCtx(), {
        eventId: 'evt-timeout',
        eventType: 'outreach_hard_bounce',
        leadId: LEAD_ID,
      });
      await vi.advanceTimersByTimeAsync(OUTREACH_FEEDBACK_TIMEOUT_MS + 50);
      await expect(pending).resolves.toEqual({ sent: false, reason: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('OutreachReplyService.record：正向回复触发 outreach_reply_positive，硬退信触发 outreach_hard_bounce，软退/中性/拒联不误发，引擎故障不阻断录回复', async () => {
    const engineCall = vi.fn(async () => {
      throw new Error('backend unreachable');
    });
    const createdReplies: Array<{ id: string }> = [];
    const prisma: Record<string, unknown> = {
      outreachReply: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const row = {
            id: `reply-${createdReplies.length + 1}`,
            ...data,
            createdAt: new Date(),
          };
          createdReplies.push(row);
          return row;
        }),
      },
      outreachConsent: { create: vi.fn(async () => ({ id: 'consent-1' })) },
      outreachDraft: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
      outreachSendJob: { updateMany: vi.fn(async () => ({ count: 0 })) },
      qgo: { findFirst: vi.fn(async () => ({ leadRef: LEAD_ID, icpRef: ICP_ID, canonicalCompanyRef: COMPANY_ID })) },
      qualifiedLead: { findFirst: vi.fn(async () => null) },
    };
    prisma.withWorkspace = vi.fn(async (_wsId: string, fn: (tx: unknown) => Promise<unknown>) => fn(prisma));
    const audit = { record: vi.fn(async () => undefined) };

    const relay = new OutreachFeedbackRelayService(
      { call: engineCall } as unknown as EngineHttp,
      prisma as unknown as PrismaService,
    );
    const spyRelayNonBlocking = vi.spyOn(relay, 'relayNonBlocking');
    const replyService = new OutreachReplyService(
      prisma as unknown as PrismaService,
      audit as unknown as AuditService,
      undefined,
      relay,
    );

    // 1) 正向回复：即使后端报错也绝不阻塞 record 返回
    const pos = await replyService.record(tenantCtx(), {
      contactRef: LEAD_ID,
      recipientEmail: 'ceo@acme-solar.de',
      kind: 'REPLY',
      classification: 'POSITIVE',
      replyIntent: 'POSITIVE_INTEREST',
      subject: 'Re: PV modules',
      snippet: 'Please share pricing',
    });
    expect(pos.id).toBe('reply-1');
    expect(spyRelayNonBlocking).toHaveBeenCalledTimes(1);
    expect(spyRelayNonBlocking).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceId: WS_ID }),
      expect.objectContaining({
        eventId: 'outreach:reply:reply-1',
        eventType: 'outreach_reply_positive',
        contactRef: LEAD_ID,
        companyDomain: 'acme-solar.de',
        intent: 'POSITIVE_INTEREST',
      }),
    );

    // 2) 硬退信：触发 outreach_hard_bounce
    await replyService.record(tenantCtx(), {
      contactRef: LEAD_ID,
      recipientEmail: 'old@acme-solar.de',
      kind: 'BOUNCE',
      hardBounce: true,
      suppress: true,
    });
    expect(spyRelayNonBlocking).toHaveBeenCalledTimes(2);
    expect(spyRelayNonBlocking).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceId: WS_ID }),
      expect.objectContaining({
        eventId: 'outreach:bounce:reply-2',
        eventType: 'outreach_hard_bounce',
        companyDomain: 'acme-solar.de',
      }),
    );

    // 3) 软退信 & OOO / NEUTRAL 回复：绝不触发中继
    await replyService.record(tenantCtx(), {
      contactRef: LEAD_ID,
      recipientEmail: 'temp@acme-solar.de',
      kind: 'BOUNCE',
      hardBounce: false,
      suppress: false,
    });
    await replyService.record(tenantCtx(), {
      contactRef: LEAD_ID,
      recipientEmail: 'ooo@acme-solar.de',
      kind: 'REPLY',
      classification: 'OUT_OF_OFFICE',
    });
    expect(spyRelayNonBlocking).toHaveBeenCalledTimes(2);
  });

  it('QgoService：promote 触发 opportunity_created，addOutcome(WON) 触发 opportunity_won，后端故障绝不阻塞商机写入', async () => {
    const engineCall = vi.fn(async () => ({
      status: 500,
      body: { error: { code: 'INTERNAL' } },
      contentType: 'application/json',
      headers: {},
    }));
    const prisma: Record<string, unknown> = {
      qgo: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: QGO_ID,
          ...data,
          createdAt: new Date('2026-11-29T09:00:00.000Z'),
          updatedAt: new Date('2026-11-29T09:00:00.000Z'),
        })),
      },
      qualifiedLead: {
        findFirst: vi.fn(async () => ({
          leadId: LEAD_ID,
          snapshot: {
            icp_id: ICP_ID,
            company_ref: { canonical_company_id: COMPANY_ID, name: 'Sonnenkraft GmbH' },
            scores: { total: 0.88 },
          },
        })),
      },
      sao: {
        findFirst: vi.fn(async () => ({
          id: SAO_ID,
          state: 'ACCEPTED',
          qgo: {
            leadRef: LEAD_ID,
            icpRef: ICP_ID,
            canonicalCompanyRef: COMPANY_ID,
          },
        })),
      },
      opportunityOutcome: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: 'out-1',
          ...data,
          createdAt: new Date('2026-11-29T10:00:00.000Z'),
        })),
      },
    };
    prisma.withWorkspace = vi.fn(async (_wsId: string, fn: (tx: unknown) => Promise<unknown>) => fn(prisma));
    const audit = { record: vi.fn(async () => undefined) };

    const relay = new OutreachFeedbackRelayService(
      { call: engineCall } as unknown as EngineHttp,
      prisma as unknown as PrismaService,
    );
    const spyRelayNonBlocking = vi.spyOn(relay, 'relayNonBlocking');
    const qgoService = new QgoService(
      prisma as unknown as PrismaService,
      audit as unknown as AuditService,
      relay,
    );

    const promoted = await qgoService.promote(tenantCtx(), {
      leadRef: LEAD_ID,
      evidence: [{ type: 'customer_reply', support: '询价 500kW 光伏逆变器' }],
      nextStep: '发送德文规格书与阶梯报价',
    });
    expect(promoted.created).toBe(true);
    expect(spyRelayNonBlocking).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: WS_ID }),
      expect.objectContaining({
        eventId: `qgo:promote:${QGO_ID}`,
        eventType: 'opportunity_created',
        leadId: LEAD_ID,
        icpId: ICP_ID,
        canonicalCompanyId: COMPANY_ID,
        stage: 'QGO',
      }),
    );

    const won = await qgoService.addOutcome(tenantCtx(), SAO_ID, {
      outcome: 'WON',
      note: 'Signed 200kW pilot PO',
    });
    expect(won.outcome).toBe('WON');
    expect(spyRelayNonBlocking).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: WS_ID }),
      expect.objectContaining({
        eventId: 'outcome:won:out-1',
        eventType: 'opportunity_won',
        leadId: LEAD_ID,
        icpId: ICP_ID,
        canonicalCompanyId: COMPANY_ID,
        stage: 'WON',
      }),
    );

    // 丢单不触发正向中继
    const lostCountBefore = spyRelayNonBlocking.mock.calls.length;
    await qgoService.addOutcome(tenantCtx(), SAO_ID, { outcome: 'LOST' });
    expect(spyRelayNonBlocking).toHaveBeenCalledTimes(lostCountBefore);
  });
});
