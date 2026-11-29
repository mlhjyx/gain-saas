// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import zhOpsWave3 from '../../../../locales/langs/zh-CN/opsWave3.json';
import OpsBillingReconciliationPanel from '../ops-billing-reconciliation-panel.vue';
import OpsProviderHealthPanel from '../ops-provider-health-panel.vue';
import OpsWalletPanel from '../ops-wallet-panel.vue';

function lookupKey(key: string, params?: Record<string, unknown>): string {
  const parts = key.replace(/^opsWave3\./, '').split('.');
  let cur: unknown = zhOpsWave3;
  for (const part of parts) {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  if (typeof cur !== 'string') return key;
  if (!params) return cur;
  return cur.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ''));
}

vi.mock('#/locales', () => ({
  $t: (key: string, params?: Record<string, unknown>) => lookupKey(key, params),
}));

vi.mock('@vben/preferences', () => ({
  usePreferences: () => ({ locale: { value: 'zh-CN' } }),
}));

const WS_ID = '11111111-1111-4111-8111-111111111111';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe('GainOS /ops Wave 4 面板（供应商健康红灯预警 / new-api 人民币对账与钱包就绪 / 钱包毛利人民币化）', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('OpsProviderHealthPanel：渲染红黄绿灯、24h 402/429/熔断、制裁源健康、人民币估值与一键刷新，绝不含 $ 或原始 JSON', async () => {
    let refreshCount = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/ops/provider-health' && (!init?.method || init.method === 'GET')) {
        return jsonResponse({
          data: {
            checkedAt: '2026-11-29T10:00:00.000Z',
            fromCache: true,
            cacheTtlSeconds: 3600,
            telemetryScope: 'platform_circuit_only',
            workspaceId: null,
            fxRateCnyPerUsd: 7.3,
            summary: {
              overallSeverity: 'red',
              totalProviders: 3,
              enabledProviders: 2,
              greenCount: 1,
              warnCount: 1,
              redCount: 1,
              sanctionsTotal: 2,
              sanctionsGreenCount: 1,
              sanctionsWarnCount: 0,
              sanctionsRedCount: 1,
              totalHttp402Last24h: 4,
              totalHttp429Last24h: 12,
              totalHttp5xxLast24h: 1,
              totalCircuitOpenLast24h: 2,
              zhHeadline: '1 家外部供应商触发红灯告警，请立即检查余额或切流',
            },
            providers: [
              {
                key: 'millionverifier',
                displayName: 'MillionVerifier',
                category: 'email_verifier',
                enabled: true,
                configured: true,
                severity: 'green',
                probeStatus: 'ok',
                probeLatencyMs: 210,
                remainingCredits: 9850,
                remainingUnit: 'credits',
                estimatedRemainingCalls: 9850,
                unitCostCny: 0.0285,
                estimatedRemainingValueCny: 280.73,
                circuitStatus: 'CLOSED',
                circuitOpenedAt: null,
                telemetry24h: {
                  http402Count: 0,
                  http429Count: 0,
                  http5xxCount: 0,
                  circuitOpenCount: 0,
                  totalErrors: 0,
                  totalCalls: 40,
                },
                failoverHint: null,
                zhSummary: '余额充足，探测正常',
                checkedAt: '2026-11-29T10:00:00.000Z',
              },
              {
                key: 'zerobounce',
                displayName: 'ZeroBounce',
                category: 'email_verifier',
                enabled: true,
                configured: true,
                severity: 'red',
                probeStatus: 'error',
                probeLatencyMs: 420,
                remainingCredits: 0,
                remainingUnit: 'credits',
                estimatedRemainingCalls: 0,
                unitCostCny: 0.0942,
                estimatedRemainingValueCny: 0,
                circuitStatus: 'OPEN',
                circuitOpenedAt: '2026-11-29T09:40:00.000Z',
                telemetry24h: {
                  http402Count: 4,
                  http429Count: 0,
                  http5xxCount: 0,
                  circuitOpenCount: 2,
                  totalErrors: 4,
                  totalCalls: 4,
                },
                failoverHint: {
                  fallbackProviderKey: 'millionverifier',
                  fallbackAvailable: true,
                  zhHint: '主验真余额归零，已自动回退至 MillionVerifier + Emailable',
                },
                zhSummary: '余额已耗尽（402），已触发熔断',
                checkedAt: '2026-11-29T10:00:00.000Z',
              },
              {
                key: 'prospeo',
                displayName: 'Prospeo',
                category: 'email_finder',
                enabled: false,
                configured: true,
                severity: 'warn',
                probeStatus: 'skipped_disabled',
                probeLatencyMs: null,
                remainingCredits: 66,
                remainingUnit: 'credits',
                estimatedRemainingCalls: 66,
                unitCostCny: 0.1825,
                estimatedRemainingValueCny: 12.05,
                circuitStatus: 'HALF_OPEN',
                circuitOpenedAt: null,
                telemetry24h: {
                  http402Count: 0,
                  http429Count: 12,
                  http5xxCount: 1,
                  circuitOpenCount: 0,
                  totalErrors: 13,
                  totalCalls: 50,
                },
                failoverHint: null,
                zhSummary: '近 24 小时出现 429 限流',
                checkedAt: '2026-11-29T10:00:00.000Z',
              },
            ],
            sanctions: [
              {
                key: 'ofac_sdn',
                label: 'OFAC SDN',
                enabled: true,
                severity: 'green',
                lastFetchStatus: 'DONE',
                recordCount: 10144,
                publishDate: '2026-11-28',
                lastRefreshedAt: '2026-11-29T06:00:00.000Z',
                staleDays: 1,
                zhSummary: '名单新鲜正常',
              },
              {
                key: 'eu_fsf',
                label: 'EU FSF',
                enabled: true,
                severity: 'red',
                lastFetchStatus: 'FAILED',
                recordCount: 1798,
                publishDate: '2026-11-10',
                lastRefreshedAt: '2026-11-29T06:00:00.000Z',
                staleDays: 19,
                zhSummary: '最近同步失败，请检查欧盟制裁名单源',
              },
            ],
          },
        });
      }
      if (url === '/api/ops/provider-health/refresh' && init?.method === 'POST') {
        refreshCount += 1;
        return jsonResponse({
          data: {
            checkedAt: '2026-11-29T10:15:00.000Z',
            fromCache: false,
            cacheTtlSeconds: 3600,
            telemetryScope: 'platform_circuit_only',
            workspaceId: null,
            fxRateCnyPerUsd: 7.3,
            summary: {
              overallSeverity: 'green',
              totalProviders: 1,
              enabledProviders: 1,
              greenCount: 1,
              warnCount: 0,
              redCount: 0,
              sanctionsTotal: 1,
              sanctionsGreenCount: 1,
              sanctionsWarnCount: 0,
              sanctionsRedCount: 0,
              totalHttp402Last24h: 0,
              totalHttp429Last24h: 0,
              totalHttp5xxLast24h: 0,
              totalCircuitOpenLast24h: 0,
              zhHeadline: '全部外部供应商健康正常',
            },
            providers: [],
            sanctions: [],
          },
        });
      }
      return jsonResponse({}, 404);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const wrapper = mount(OpsProviderHealthPanel, {
      props: { workspaces: [{ id: WS_ID, name: 'Acme Solar' }] },
      global: { mocks: { $t: lookupKey } },
    });
    await flushPromises();

    const text = wrapper.text();
    expect(text).toContain('红灯告警');
    expect(text).toContain('1 家外部供应商触发红灯告警');
    expect(text).toContain('MillionVerifier');
    expect(text).toContain('ZeroBounce');
    expect(text).toContain('¥280.73');
    expect(text).toContain('主验真余额归零，已自动回退至 MillionVerifier + Emailable');
    expect(text).toContain('OFAC SDN');
    expect(text).toContain('EU FSF');
    expect(text).toContain('10,144');
    expect(text).not.toContain('$');
    expect(text).not.toContain('{"');

    // 过滤仅看红灯
    await wrapper.get('[data-gs="ops-ph-filter-red"]').trigger('click');
    expect(wrapper.find('[data-gs="ops-ph-row-zerobounce"]').exists()).toBe(true);
    expect(wrapper.find('[data-gs="ops-ph-row-millionverifier"]').exists()).toBe(false);

    // 一键刷新巡检
    await wrapper.get('[data-gs="ops-ph-refresh-btn"]').trigger('click');
    await flushPromises();
    expect(refreshCount).toBe(1);
    expect(wrapper.text()).toContain('全部外部供应商健康正常');
    expect(wrapper.emitted('notice')?.[0]?.[0]).toContain('绿灯正常');
  });

  it('OpsBillingReconciliationPanel：展示 new-api 人民币对账偏差（红标 driftAlert）与预充值钱包只读 5 表就绪状态（绝不自动开闸）', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/ops/metrics/billing-reconciliation')) {
        return jsonResponse({
          data: {
            from: '2026-11-01',
            to: '2026-11-29',
            fxRateCnyPerUsd: 7.3,
            aiTraceCostCny: 21.9,
            usageLedgerCostCny: 21.9,
            externalSettledCostCny: 21.9,
            gatewaySource: 'live',
            gatewayActualCostCny: 30.0,
            varianceCny: -8.1,
            variancePct: -27.0,
            driftThresholdPct: 15,
            driftAlert: true,
            driftAlertReason: '网关实扣高于应用记录 27.0%，请核查模型价格映射表',
            internalLedgerVarianceCny: 0,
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
              readyForWalletCutover: false,
              blockers: ['网关对账偏差超过 15% 阈值'],
              zhSummary: '请先消除对账偏差后再开启正式扣费',
            },
            saasWalletReadiness: {
              walletBillingEnabled: false,
              legacyExecutionBudgetMode: 'bypass',
              signupBonusCredits: 200,
              holdSweepEnabled: true,
              tablesHealthy: true,
              tableChecks: [
                { table: 'wallet_account', ok: true, rowCount: 3 },
                { table: 'wallet_credit_lot', ok: true, rowCount: 4 },
                { table: 'wallet_hold', ok: true, rowCount: 1 },
                { table: 'wallet_ledger', ok: true, rowCount: 18 },
                { table: 'billing_price_card', ok: true, rowCount: 5 },
              ],
              activePriceCardCount: 5,
              staleHeldCount: 0,
              checklist: [
                {
                  key: 'wallet_tables_5',
                  passed: true,
                  zhLabel: '钱包 5 张核心表（FORCE RLS）可达',
                  enLabel: 'Wallet 5 core tables reachable',
                  detail: '5/5 正常',
                },
                {
                  key: 'reconciliation_drift',
                  passed: false,
                  zhLabel: '网关成本对账无超限偏差（≤15%）',
                  enLabel: 'Gateway spend reconciliation within 15% drift',
                  detail: '存在网关对账偏差告警',
                },
              ],
              readyToEnable: false,
            },
            aiTrace: { rowCount: 30, nullCostRowCount: 0, totalMicrousd: 3_000_000, totalCny: 21.9 },
            usage: {
              totalMicrousd: 3_000_000,
              totalCny: 21.9,
              byResourceType: [{ resourceType: 'llm_tokens', rows: 30, microusd: 3_000_000, cny: 21.9 }],
            },
            settled: {
              settledMicrousd: 3_000_000,
              externalSettledMicrousd: 3_000_000,
              selfHostedExcludedMicrousd: 0,
              inFlightMicrousd: 0,
              byPurpose: [{ purpose: 'discovery', settledMicrousd: 3_000_000 }],
            },
            envelope: {
              openAccounts: 1,
              authorizedCapMicrousd: 10_000_000,
              chargedMicrousd: 3_000_000,
              reservedMicrousd: 0,
              remainingMicrousd: 7_000_000,
              lifetimeCumulative: true,
            },
            deltaAiTraceMinusUsageMicrousd: 0,
            deltaUsageMinusSettledMicrousd: 0,
            deltaUsageMinusExternalSettledMicrousd: 0,
          },
        });
      }
      return jsonResponse({ workspaces: [] });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const wrapper = mount(OpsBillingReconciliationPanel, {
      props: { workspaces: [{ id: WS_ID, name: 'Acme Solar' }] },
      global: { mocks: { $t: lookupKey } },
    });
    await flushPromises();

    const text = wrapper.text();
    expect(wrapper.find('[data-gs="ops-billing-gateway-card"]').exists()).toBe(true);
    expect(wrapper.get('[data-gs="ops-billing-drift-badge"]').classes()).toContain('is-bad');
    expect(text).toContain('¥21.90');
    expect(text).toContain('¥30.00');
    expect(text).toContain('-¥8.10');
    expect(text).toContain('-27.0%');
    expect(text).toContain('网关实扣高于应用记录 27.0%');

    expect(wrapper.find('[data-gs="ops-billing-wallet-readiness-card"]').exists()).toBe(true);
    expect(text).toContain('WALLET_BILLING_ENABLED = false');
    expect(text).toContain('硬成本熔断阀：已激活');
    expect(text).toContain('¥50.00');
    expect(text).toContain('¥200.00');
    expect(text).toContain('wallet_account');
    expect(text).toContain('billing_price_card');
    expect(text).toContain('网关对账偏差超过 15% 阈值');
    expect(text).not.toContain('$');
  });

  it('OpsWalletPanel：毛利对账全部使用人民币（¥）展示，绝不含美元符号 $', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/ops/wallet/accounts')) {
        return jsonResponse({
          data: [
            {
              workspaceId: WS_ID,
              workspaceName: 'Pilot Solar GmbH',
              availableCredits: '1200',
              heldCredits: '0',
              lifetimeToppedUp: '2000',
              lifetimeSpent: '800',
              walletStatus: 'ACTIVE',
              updatedAt: '2026-11-29T08:00:00.000Z',
            },
          ],
        });
      }
      if (url.startsWith('/api/ops/wallet/price-cards')) {
        return jsonResponse({ data: [] });
      }
      if (url.startsWith('/api/ops/wallet/profit-reconciliation')) {
        return jsonResponse({
          data: {
            engineCostStatus: 'ok',
            totals: {
              settledCredits: '800',
              paidRevenueMicros: '12000000',
              engineCostMicros: '3000000',
              grossProfitMicros: '9000000',
              grossMarginPct: 75,
            },
            rows: [
              {
                workspaceId: WS_ID,
                workspaceName: 'Pilot Solar GmbH',
                settledCredits: '800',
                paidRevenueMicros: '12000000',
                engineCostMicros: '3000000',
                grossProfitMicros: '9000000',
                grossMarginPct: 75,
                topUpCredits: '2000',
                bonusCredits: '200',
              },
            ],
          },
        });
      }
      return jsonResponse({}, 404);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const wrapper = mount(OpsWalletPanel);
    await flushPromises();

    const text = wrapper.text();
    expect(text).toContain('¥86.40');
    expect(text).toContain('¥21.60');
    expect(text).toContain('¥64.80');
    expect(text).not.toContain('$');
  });
});
