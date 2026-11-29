import { HttpException, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { describe, expect, it, vi } from 'vitest';
import { OpsGuard } from './ops.guard.js';
import { OpsPlatformCapabilitiesController } from './ops-platform-capabilities.controller.js';
import { OpsPlatformCapabilitiesService } from './ops-platform-capabilities.service.js';

const WS_1 = '11111111-1111-4111-8111-111111111111';
const SET_1 = '22222222-2222-4222-8222-222222222222';
const RUN_1 = '33333333-3333-4333-8333-333333333333';

function makeService(overrides: {
  engineCall?: (actorId: string, method: string, path: string, options?: { body?: unknown; timeoutMs?: number }) => Promise<{ status: number; body: unknown }>;
  engineWorkspaceCall?: (actorId: string, workspaceId: string, method: string, path: string, options?: { body?: unknown; timeoutMs?: number }) => Promise<{ status: number; body: unknown }>;
  workspaceExists?: boolean;
  walletTables?: {
    accounts?: number;
    lots?: number;
    holds?: number;
    ledgers?: number;
    priceCards?: number;
    activePriceCards?: number;
    staleHolds?: number;
  };
  config?: Partial<{
    WALLET_BILLING_ENABLED: boolean;
    LEGACY_EXECUTION_BUDGET_MODE: 'bypass' | 'enforce';
    WALLET_SIGNUP_BONUS_CREDITS: number;
    WALLET_HOLD_SWEEP_ENABLED: boolean;
  }>;
} = {}) {
  const engine = {
    call: vi.fn(
      overrides.engineCall ??
        (async () => ({
          status: 200,
          body: { data: [{ agentKey: 'icp-designer', status: 'ACTIVE' }] },
        })),
    ),
    callForWorkspace: vi.fn(
      overrides.engineWorkspaceCall ??
        (async () => ({
          status: 200,
          body: { data: { ok: true } },
        })),
    ),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const wt = overrides.walletTables;
  const prisma: Record<string, unknown> = {
    workspace: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        overrides.workspaceExists === false ? null : { id: where.id },
      ),
    },
    ...(wt
      ? {
          withWorkspace: vi.fn(async (_wsId: string, fn: (tx: unknown) => Promise<unknown>) =>
            fn({
              walletAccount: { count: vi.fn(async () => wt.accounts ?? 1) },
              walletCreditLot: { count: vi.fn(async () => wt.lots ?? 2) },
              walletHold: {
                count: vi.fn(async (args?: { where?: { status?: string } }) =>
                  args?.where?.status === 'HELD' ? (wt.staleHolds ?? 0) : (wt.holds ?? 3),
                ),
              },
              walletLedger: { count: vi.fn(async () => wt.ledgers ?? 10) },
              billingPriceCard: {
                count: vi.fn(async (args?: { where?: { active?: boolean } }) =>
                  args?.where?.active ? (wt.activePriceCards ?? 5) : (wt.priceCards ?? 5),
                ),
              },
            }),
          ),
        }
      : {}),
  };
  const service = new OpsPlatformCapabilitiesService(
    engine as never,
    audit as never,
    prisma as never,
    undefined,
    overrides.config as never,
  );
  return { service, engine, audit, prisma };
}

describe('OpsPlatformCapabilitiesController & Service（Wave 3：ops-agents / billing-reconciliation / evaluation）', () => {
  it('Controller 强制挂载 OpsGuard，未认证或仅持租户 Cookie（无 ops_session）时 fail-closed 401', async () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, OpsPlatformCapabilitiesController);
    expect(guards).toContain(OpsGuard);

    const guard = new OpsGuard(
      { verify: vi.fn(async () => null) } as never,
      { opsUser: { findUnique: vi.fn() } } as never,
    );
    const reqWithOnlyTenantCookie = {
      cookies: { saas_session: 'valid-looking-tenant-jwt' },
    };
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => reqWithOnlyTenantCookie,
      }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('ops-agents：列表透传 GET /ops-agents，启停校验路径与枚举并落 ops 审计', async () => {
    const { service, engine, audit } = makeService({
      engineCall: async (_actor, method, path, opts) => {
        if (method === 'GET' && path === '/ops-agents') {
          return {
            status: 200,
            body: { data: [{ agentKey: 'lead-qualifier', name: 'Lead Qualifier', status: 'ACTIVE' }] },
          };
        }
        return { status: 200, body: { data: { agentKey: 'lead-qualifier', ...(opts?.body as object) } } };
      },
    });

    const list = await service.listOpsAgents('op-1');
    expect(list).toEqual([{ agentKey: 'lead-qualifier', name: 'Lead Qualifier', status: 'ACTIVE' }]);

    // 路径穿越与非法状态一律 400 且不发引擎调用
    await expect(service.setOpsAgentStatus('op-1', '../escape', { status: 'DISABLED' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(service.setOpsAgentStatus('op-1', 'lead-qualifier', { status: 'PAUSED' })).rejects.toMatchObject({
      status: 400,
    });
    expect(engine.call).toHaveBeenCalledTimes(1);

    const updated = await service.setOpsAgentStatus('op-1', 'lead-qualifier', {
      status: 'DISABLED',
      reason: '维护窗口暂停',
    });
    expect(updated).toEqual({ agentKey: 'lead-qualifier', status: 'DISABLED', reason: '维护窗口暂停' });
    expect(engine.call).toHaveBeenLastCalledWith('op-1', 'PATCH', '/ops-agents/lead-qualifier/status', {
      body: { status: 'DISABLED', reason: '维护窗口暂停' },
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        realm: 'ops',
        actorId: 'op-1',
        action: 'ops_agent.status',
        target: 'lead-qualifier',
      }),
    );
  });

  it('billing-reconciliation：校验 workspaceId 与 YYYY-MM-DD 日期窗口，并透传三账对账视图', async () => {
    const { service, engine } = makeService({
      engineWorkspaceCall: async (_actor, _ws, _method, path) => ({
        status: 200,
        body: {
          data: {
            pathEcho: path,
            aiTrace: { rowCount: 12, nullCostRowCount: 0, totalMicrousd: 1_500_000 },
            usage: { totalMicrousd: 1_500_000, byResourceType: [] },
            settled: {
              settledMicrousd: 1_500_000,
              externalSettledMicrousd: 1_500_000,
              selfHostedExcludedMicrousd: 0,
              inFlightMicrousd: 0,
              byPurpose: [],
            },
            deltaAiTraceMinusUsageMicrousd: 0,
            deltaUsageMinusSettledMicrousd: 0,
            deltaUsageMinusExternalSettledMicrousd: 0,
          },
        },
      }),
    });

    await expect(
      service.billingReconciliation('op-1', { workspaceId: 'bad-id' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.billingReconciliation('op-1', { workspaceId: WS_1, from: '2026-11-30', to: '2026-11-01' }),
    ).rejects.toMatchObject({ status: 400 });

    const res = await service.billingReconciliation('op-1', {
      workspaceId: WS_1,
      from: '2026-11-01',
      to: '2026-11-29',
    });
    expect(res).toMatchObject({
      pathEcho: '/metrics/billing-reconciliation?from=2026-11-01&to=2026-11-29',
      deltaAiTraceMinusUsageMicrousd: 0,
    });
    expect(engine.callForWorkspace).toHaveBeenCalledWith(
      'op-1',
      WS_1,
      'GET',
      '/metrics/billing-reconciliation?from=2026-11-01&to=2026-11-29',
    );

    const missing = makeService({ workspaceExists: false });
    await expect(
      missing.service.billingReconciliation('op-1', { workspaceId: WS_1 }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('evaluation/*：校验创建评估集、批量标注、precision@k 报告与 Chapman 覆盖估计并写审计', async () => {
    const { service, engine, audit } = makeService({
      engineWorkspaceCall: async (_actor, _ws, method, path) => {
        if (method === 'POST' && path === '/evaluation/sets') {
          return { status: 201, body: { data: { id: SET_1, name: 'DE-Solar', version: 1 } } };
        }
        if (method === 'POST' && path === `/evaluation/sets/${SET_1}/labels`) {
          return { status: 201, body: { data: { setId: SET_1, upserted: 2 } } };
        }
        if (method === 'GET' && path.startsWith(`/evaluation/sets/${SET_1}/report`)) {
          return {
            status: 200,
            body: { data: { set: { id: SET_1 }, runId: RUN_1, k: 10, precisionAtK: 0.8 } },
          };
        }
        if (method === 'GET' && path.startsWith('/evaluation/coverage')) {
          return {
            status: 200,
            body: { data: { sourceA: 'serper', sourceB: 'exa', estimate: 420, estimable: true } },
          };
        }
        return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'not found' } } };
      },
    });

    const created = await service.createEvaluationSet('op-1', {
      workspaceId: WS_1,
      name: 'DE-Solar',
      version: 1,
      description: '德国光伏金标集',
    });
    expect(created).toEqual({ id: SET_1, name: 'DE-Solar', version: 1 });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'evaluation.set.create', workspaceId: WS_1 }),
    );

    // 缺少候选标识（domain/name/canonicalCompanyId）400 拒绝
    await expect(
      service.addEvaluationLabels('op-1', SET_1, {
        workspaceId: WS_1,
        labels: [{ label: 'POSITIVE' }],
      }),
    ).rejects.toMatchObject({ status: 400 });

    const labeled = await service.addEvaluationLabels('op-1', SET_1, {
      workspaceId: WS_1,
      labels: [
        { domain: 'acme-solar.de', label: 'POSITIVE', note: '核心安装商' },
        { name: 'Noise Ltd', country: 'DE', label: 'NEGATIVE' },
      ],
    });
    expect(labeled).toEqual({ setId: SET_1, upserted: 2 });

    const report = await service.evaluationReport('op-1', SET_1, {
      workspaceId: WS_1,
      runId: RUN_1,
      k: '10',
    });
    expect(report).toMatchObject({ runId: RUN_1, precisionAtK: 0.8 });

    // sourceA === sourceB 拒绝
    await expect(
      service.evaluationCoverage('op-1', {
        workspaceId: WS_1,
        sourceA: 'serper',
        sourceB: 'serper',
        region: 'DE',
        category: 'solar',
      }),
    ).rejects.toMatchObject({ status: 400 });

    const coverage = await service.evaluationCoverage('op-1', {
      workspaceId: WS_1,
      sourceA: 'serper',
      sourceB: 'exa',
      region: 'DE',
      category: 'solar',
    });
    expect(coverage).toMatchObject({ estimate: 420, estimable: true });

    // 引擎错误原样透传状态码与错误码
    const failed = makeService({
      engineWorkspaceCall: async () => ({
        status: 409,
        body: { error: { code: 'EVALUATION_SET_EXISTS', message: 'duplicate' } },
      }),
    });
    const err = await failed.service
      .createEvaluationSet('op-1', { workspaceId: WS_1, name: 'DE-Solar' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(409);
    expect(engine.callForWorkspace).toHaveBeenCalledTimes(4);
  });

  it('provider-health：受 OpsGuard 保护，支持只读查询与手动刷新、校验 workspaceId、剥离敏感密钥字段并透传 403', async () => {
    const { service, engine, audit } = makeService({
      engineCall: async (_actor, method, path) => {
        if (method === 'GET' && path === '/ops/provider-health') {
          return {
            status: 200,
            body: {
              data: {
                checkedAt: '2026-11-29T10:00:00.000Z',
                fromCache: true,
                cacheTtlSeconds: 3600,
                telemetryScope: 'platform_circuit_only',
                workspaceId: null,
                fxRateCnyPerUsd: 7.3,
                apiKey: 'should-never-leak',
                summary: { overallSeverity: 'warn', greenCount: 3, warnCount: 1, redCount: 0 },
                providers: [
                  {
                    key: 'millionverifier',
                    displayName: 'MillionVerifier',
                    severity: 'green',
                    remainingCredits: 9800,
                    secretToken: 'must-be-stripped',
                  },
                ],
                sanctions: [],
              },
            },
          };
        }
        if (method === 'POST' && path === `/ops/provider-health/refresh?workspaceId=${WS_1}`) {
          return {
            status: 200,
            body: {
              data: {
                checkedAt: '2026-11-29T10:05:00.000Z',
                fromCache: false,
                cacheTtlSeconds: 3600,
                telemetryScope: 'workspace',
                workspaceId: WS_1,
                fxRateCnyPerUsd: 7.3,
                summary: { overallSeverity: 'red', greenCount: 2, warnCount: 1, redCount: 1 },
                providers: [],
                sanctions: [],
              },
            },
          };
        }
        return {
          status: 403,
          body: { error: { code: 'FORBIDDEN', message: 'ops scope required' } },
        };
      },
    });

    const snap = (await service.getProviderHealth('op-1')) as Record<string, unknown>;
    expect(snap).toMatchObject({
      fromCache: true,
      fxRateCnyPerUsd: 7.3,
      summary: { overallSeverity: 'warn' },
    });
    expect('apiKey' in snap).toBe(false);
    expect('secretToken' in ((snap.providers as Array<Record<string, unknown>>)[0] ?? {})).toBe(false);

    // 非法 workspaceId 400 拒绝且不发引擎请求
    await expect(service.getProviderHealth('op-1', 'not-a-uuid')).rejects.toMatchObject({
      status: 400,
    });

    const refreshed = (await service.refreshProviderHealth('op-1', WS_1)) as Record<string, unknown>;
    expect(refreshed).toMatchObject({
      fromCache: false,
      workspaceId: WS_1,
      summary: { overallSeverity: 'red', redCount: 1 },
    });
    expect(engine.call).toHaveBeenCalledWith(
      'op-1',
      'POST',
      `/ops/provider-health/refresh?workspaceId=${WS_1}`,
      expect.objectContaining({ body: {} }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        realm: 'ops',
        actorId: 'op-1',
        workspaceId: WS_1,
        action: 'ops.provider_health.refresh',
        detail: expect.objectContaining({ overallSeverity: 'red', redCount: 1 }),
      }),
    );

    // 非 ops 身份/引擎 403 fail-closed 透传
    const forbidden = makeService({
      engineCall: async () => ({
        status: 403,
        body: { error: { code: 'FORBIDDEN', message: 'missing ops:read' } },
      }),
    });
    const err403 = await forbidden.service.getProviderHealth('op-1').catch((e: unknown) => e);
    expect(err403).toBeInstanceOf(HttpException);
    expect((err403 as HttpException).getStatus()).toBe(403);
  });

  it('billing-reconciliation：透传 Wave 4 new-api 人民币对账字段并附加只读 SaaS 钱包 5 表就绪状态（绝不自动开闸）', async () => {
    const { service } = makeService({
      walletTables: {
        accounts: 3,
        lots: 4,
        holds: 2,
        ledgers: 20,
        priceCards: 5,
        activePriceCards: 5,
        staleHolds: 0,
      },
      config: {
        WALLET_BILLING_ENABLED: false,
        LEGACY_EXECUTION_BUDGET_MODE: 'bypass',
        WALLET_SIGNUP_BONUS_CREDITS: 200,
        WALLET_HOLD_SWEEP_ENABLED: true,
      },
      engineWorkspaceCall: async () => ({
        status: 200,
        body: {
          data: {
            from: '2026-11-01',
            to: '2026-11-29',
            fxRateCnyPerUsd: 7.3,
            aiTraceCostCny: 14.6,
            usageLedgerCostCny: 14.6,
            externalSettledCostCny: 14.6,
            gatewaySource: 'live',
            gatewayActualCostCny: 14.8,
            varianceCny: -0.2,
            variancePct: -1.35,
            driftThresholdPct: 15,
            driftAlert: false,
            walletReadiness: {
              walletBillingMode: 'disabled',
              walletBillingEnabled: false,
              legacyExecutionBudgetMode: 'bypass',
              hardCostBreakerActive: true,
              hardCostBreakerMode: 'hard',
              hardCostHourlyCapCny: 50,
              hardCostDailyCapCny: 200,
              staleReservedCount: 0,
              nullCostAiTraceCount: 0,
              readyForWalletCutover: true,
              blockers: [],
              zhSummary: '硬成本熔断与对账正常，具备切流条件',
            },
            aiTrace: { rowCount: 10, nullCostRowCount: 0, totalMicrousd: 2_000_000 },
            usage: { totalMicrousd: 2_000_000, byResourceType: [] },
            settled: {
              settledMicrousd: 2_000_000,
              externalSettledMicrousd: 2_000_000,
              selfHostedExcludedMicrousd: 0,
              inFlightMicrousd: 0,
              byPurpose: [],
            },
            deltaAiTraceMinusUsageMicrousd: 0,
            deltaUsageMinusSettledMicrousd: 0,
            deltaUsageMinusExternalSettledMicrousd: 0,
          },
        },
      }),
    });

    const data = (await service.billingReconciliation('op-1', { workspaceId: WS_1 })) as Record<
      string,
      unknown
    >;
    expect(data.fxRateCnyPerUsd).toBe(7.3);
    expect(data.gatewayActualCostCny).toBe(14.8);
    expect(data.driftAlert).toBe(false);
    expect(data.saasWalletReadiness).toMatchObject({
      walletBillingEnabled: false,
      legacyExecutionBudgetMode: 'bypass',
      signupBonusCredits: 200,
      holdSweepEnabled: true,
      tablesHealthy: true,
      activePriceCardCount: 5,
      staleHeldCount: 0,
      readyToEnable: true,
    });
    const tableChecks = (data.saasWalletReadiness as { tableChecks: Array<{ table: string; ok: boolean }> }).tableChecks;
    expect(tableChecks).toHaveLength(5);
    expect(tableChecks.every((t) => t.ok)).toBe(true);

    // fail-closed：引擎未上报 walletReadiness（hardCostBreakerActive 缺失）时，熔断检查必须失败且 readyToEnable=false
    const unreported = makeService({
      walletTables: {
        accounts: 1,
        lots: 1,
        holds: 0,
        ledgers: 5,
        priceCards: 5,
        activePriceCards: 5,
        staleHolds: 0,
      },
      config: { WALLET_BILLING_ENABLED: false },
      engineWorkspaceCall: async () => ({
        status: 200,
        body: { data: { aiTrace: { rowCount: 0, nullCostRowCount: 0, totalMicrousd: 0 } } },
      }),
    });
    const degraded = (await unreported.service.billingReconciliation('op-1', {
      workspaceId: WS_1,
    })) as {
      saasWalletReadiness: {
        readyToEnable: boolean;
        checklist: Array<{ key: string; passed: boolean; detail: string }>;
      };
    };
    const breakerCheck = degraded.saasWalletReadiness.checklist.find(
      (item) => item.key === 'hard_cost_breaker',
    );
    expect(breakerCheck).toMatchObject({ passed: false, detail: '未上报' });
    expect(degraded.saasWalletReadiness.readyToEnable).toBe(false);
  });
});
