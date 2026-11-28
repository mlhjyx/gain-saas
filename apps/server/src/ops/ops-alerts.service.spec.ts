import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateOperationalAlerts,
  OpsAlertsService,
  type OpsAlertEvaluationSignals,
} from './ops-alerts.service.js';
import { OpsService } from './ops.service.js';

const NOW = new Date('2026-11-28T02:00:00.000Z');

function healthySignals(): OpsAlertEvaluationSignals {
  const freshAt = new Date(NOW.getTime() - 6 * 3_600_000);
  return {
    now: NOW,
    sanctionsSources: [
      { key: 'eu_fsf', status: 'ENABLED', recordCount: 1798, lastRefreshedAt: freshAt, lastFetchStatus: 'DONE' },
      { key: 'ofac_sdn', status: 'ENABLED', recordCount: 10144, lastRefreshedAt: freshAt, lastFetchStatus: 'DONE' },
      { key: 'ofac_consolidated', status: 'ENABLED', recordCount: 368, lastRefreshedAt: freshAt, lastFetchStatus: 'DONE' },
    ],
    outreachHealth: {
      openBreakers: 0,
      halfOpenBreakers: 0,
      haltedMailboxes: 0,
      degradedMailboxes: 0,
    },
    providerStats24h: [
      { providerKey: 'prospeo', total: 66, errors: 15, rateLimited: 15 },
    ],
    walletStuckHolds: {
      expiredHeldCount: 0,
      oldestExpiredMinutes: null,
    },
    runtimeHealth: {
      engineReady: true,
      engineDetail: null,
      staleWorkerRoles: [],
      deadOutboxCount: 0,
      stuckSendJobsCount: 0,
    },
  };
}

describe('evaluateOperationalAlerts（5 项不可静默运维自动告警）', () => {
  it('全部指标正常时返回 OK（5 项全绿）', () => {
    const report = evaluateOperationalAlerts(healthySignals());
    expect(report.status).toBe('OK');
    expect(report.counts).toEqual({ critical: 0, warn: 0, ok: 5 });
    expect(report.alerts).toHaveLength(5);
  });

  it('制裁超 7 天、Hunter 高 429 报错、外发熔断、钱包滞留预占、引擎异常分别触发 CRITICAL', () => {
    const staleAt = new Date(NOW.getTime() - 8 * 86_400_000);
    const report = evaluateOperationalAlerts({
      now: NOW,
      sanctionsSources: [
        { key: 'eu_fsf', status: 'ENABLED', recordCount: 1798, lastRefreshedAt: staleAt, lastFetchStatus: 'DONE' },
      ],
      outreachHealth: {
        openBreakers: 1,
        halfOpenBreakers: 0,
        haltedMailboxes: 1,
        degradedMailboxes: 0,
      },
      providerStats24h: [
        { providerKey: 'hunter', total: 104, errors: 79, rateLimited: 65 },
      ],
      walletStuckHolds: {
        expiredHeldCount: 6,
        oldestExpiredMinutes: 180,
      },
      runtimeHealth: {
        engineReady: false,
        engineDetail: 'http_503',
        staleWorkerRoles: ['platform-worker'],
        deadOutboxCount: 2,
        stuckSendJobsCount: 3,
      },
    });
    expect(report.status).toBe('CRITICAL');
    expect(report.counts).toEqual({ critical: 5, warn: 0, ok: 0 });
    expect(report.alerts.find((a) => a.code === 'ENRICHMENT_PROVIDER_ERRORS')?.summary).toContain('hunter');
    expect(report.alerts.find((a) => a.code === 'SANCTIONS_FRESHNESS')?.summary).toContain('7 天');
    expect(report.alerts.find((a) => a.code === 'WALLET_STUCK_HOLDS')?.summary).toContain('6 笔');
  });

  it('边界预警档（5~7 天制裁、半开断路器、单笔刚过期预占、DEAD outbox）输出 WARN', () => {
    const warnAt = new Date(NOW.getTime() - 5.5 * 86_400_000);
    const report = evaluateOperationalAlerts({
      ...healthySignals(),
      sanctionsSources: [
        { key: 'eu_fsf', status: 'ENABLED', recordCount: 1798, lastRefreshedAt: warnAt, lastFetchStatus: 'DONE' },
      ],
      outreachHealth: {
        openBreakers: 0,
        halfOpenBreakers: 1,
        haltedMailboxes: 0,
        degradedMailboxes: 0,
      },
      providerStats24h: [
        { providerKey: 'zerobounce', total: 20, errors: 11, rateLimited: 0 },
      ],
      walletStuckHolds: {
        expiredHeldCount: 1,
        oldestExpiredMinutes: 15,
      },
      runtimeHealth: {
        engineReady: true,
        engineDetail: null,
        staleWorkerRoles: [],
        deadOutboxCount: 1,
        stuckSendJobsCount: 0,
      },
    });
    expect(report.status).toBe('WARN');
    expect(report.counts).toEqual({ critical: 0, warn: 5, ok: 0 });
  });
});

describe('运营引擎与队列读回', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function services({
    rejectDeadCount = false,
    ownerAvailable = true,
    engineOrigin = 'http://engine.test',
  } = {}) {
    const database = {
      ready: vi.fn(async () => ({})),
      db: {
        health: vi.fn(async () => ({})),
        query: vi.fn(async () => []),
        ownerPool: ownerAvailable ? {} : null,
        ownerQuery: vi.fn(async (sql: string) => {
          if (!sql.includes('outbox_delivery')) return [];
          if (rejectDeadCount) throw new Error('count unavailable');
          return [{ n: 0 }];
        }),
      },
    };
    const config = { ENGINE_ORIGIN: engineOrigin, PLATFORM_AUTHORITY_MODE: 'internal_db' };
    const temporal = { health: vi.fn(async () => true) };
    const prisma = { workspace: { findMany: vi.fn(async () => []) } };
    const alerts = new OpsAlertsService(
      config as ConstructorParameters<typeof OpsAlertsService>[0],
      prisma as unknown as ConstructorParameters<typeof OpsAlertsService>[1],
      database as unknown as ConstructorParameters<typeof OpsAlertsService>[2],
    );
    const ops = new OpsService(
      config as ConstructorParameters<typeof OpsService>[0],
      database as unknown as ConstructorParameters<typeof OpsService>[1],
      temporal as unknown as ConstructorParameters<typeof OpsService>[2],
      {} as ConstructorParameters<typeof OpsService>[3],
      prisma as unknown as ConstructorParameters<typeof OpsService>[4],
      {} as ConstructorParameters<typeof OpsService>[5],
    );
    return { alerts, ops };
  }

  it.each([
    { httpStatus: 200, body: '{"status":"ready"}', ready: true, severity: 'OK' },
    { httpStatus: 200, body: '{"status":"not_ready"}', ready: false, severity: 'CRITICAL' },
    { httpStatus: 200, body: '{}', ready: false, severity: 'CRITICAL' },
    { httpStatus: 200, body: 'malformed', ready: false, severity: 'CRITICAL' },
    { httpStatus: 503, body: '{"status":"ready"}', ready: false, severity: 'CRITICAL' },
  ])('概览与告警一致判断 HTTP $httpStatus，响应 $body', async ({ httpStatus, body, ready, severity }) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: httpStatus })));
    const { alerts, ops } = services();

    expect((await ops.overview()).engine).toMatchObject({ ready });
    expect((await alerts.evaluate(NOW)).alerts.find((item) => item.code === 'RUNTIME_ENGINE_AND_QUEUES'))
      .toMatchObject({ severity, metric: { engineReady: ready } });
  });

  it.each([
    ['http://engine.test/', 'http://engine.test/api/v1/health/ready'],
    ['http://engine.test/gateway//', 'http://engine.test/gateway/api/v1/health/ready'],
  ])('概览与告警统一使用规范化的就绪地址 %s', async (engineOrigin, expectedUrl) => {
    const fetchReady = vi.fn(async (_url: string) =>
      new Response('{"status":"ready"}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchReady);
    const { alerts, ops } = services({ engineOrigin });

    await ops.overview();
    await alerts.evaluate(NOW);

    expect(fetchReady.mock.calls.map(([url]) => url)).toEqual([expectedUrl, expectedUrl]);
  });

  it.each([
    { rejectDeadCount: true, ownerAvailable: true },
    { rejectDeadCount: false, ownerAvailable: false },
  ])('只读 DEAD 数量不可用时发出预警（$rejectDeadCount / $ownerAvailable）', async (scenario) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"status":"ready"}', { status: 200 })));
    const { alerts, ops } = services(scenario);

    expect((await ops.overview()).redLights.deadDeliveries).toBe(-1);
    expect((await alerts.evaluate(NOW)).alerts.find((item) => item.code === 'RUNTIME_ENGINE_AND_QUEUES'))
      .toMatchObject({ severity: 'WARN', metric: { deadOutboxCount: -1, engineReady: true } });
  });
});
