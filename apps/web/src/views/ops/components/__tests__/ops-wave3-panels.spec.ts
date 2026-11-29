// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import zhOpsWave3 from '../../../../locales/langs/zh-CN/opsWave3.json';
import OpsAgentsPanel from '../ops-agents-panel.vue';
import OpsBillingReconciliationPanel from '../ops-billing-reconciliation-panel.vue';
import OpsEvaluationPanel from '../ops-evaluation-panel.vue';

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

const GsModalStub = {
  name: 'GsModal',
  props: ['open', 'title', 'okText', 'cancelText', 'danger', 'confirmLoading', 'subtitle'],
  emits: ['update:open', 'ok', 'cancel'],
  template: `
    <div v-if="open" data-stub="gs-modal">
      <h4>{{ title }}</h4>
      <slot />
      <button type="button" data-stub="modal-ok" @click="$emit('ok')">{{ okText }}</button>
    </div>
  `,
};

const WS_ID = '11111111-1111-4111-8111-111111111111';
const SET_ID = '22222222-2222-4222-8222-222222222222';
const RUN_ID = '33333333-3333-4333-8333-333333333333';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe('GainOS /ops Wave 3 面板（Agents / Billing CNY / Evaluation）', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('OpsAgentsPanel：展示结构化技能与策略（无原始 JSON），经 GsModal 提交启停（不用 window.confirm）', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/ops/ops-agents' && (!init?.method || init.method === 'GET')) {
        return jsonResponse({
          agents: [
            {
              id: 'a1',
              agentKey: 'lead-qualifier',
              name: '线索精判智能体',
              rolePromptVersion: 'v2.4',
              skillKeys: ['fit.judge', 'company.extract'],
              modelPolicy: { primary: 'deepseek-v4.1-flash', fallback: 'gpt-6.2-sol' },
              memoryScope: 'workspace',
              loopPolicy: { maxTurns: 4 },
              status: 'ACTIVE',
              statusReason: null,
              statusUpdatedAt: '2026-11-29T05:00:00.000Z',
              statusUpdatedBy: 'op-1',
              updatedAt: '2026-11-29T05:00:00.000Z',
            },
          ],
        });
      }
      if (url === '/api/ops/ops-agents/lead-qualifier/status' && init?.method === 'PATCH') {
        return jsonResponse({ data: { agentKey: 'lead-qualifier', status: 'DISABLED' } });
      }
      return jsonResponse({}, 404);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const confirmSpy = vi.fn(() => true);
    Object.defineProperty(window, 'confirm', {
      value: confirmSpy,
      configurable: true,
      writable: true,
    });

    const wrapper = mount(OpsAgentsPanel, {
      global: {
        mocks: { $t: lookupKey },
        stubs: { GsModal: GsModalStub },
      },
    });
    await flushPromises();

    const text = wrapper.text();
    expect(text).toContain('线索精判智能体');
    expect(text).toContain('fit.judge');
    expect(text).toContain('主模型：deepseek-v4.1-flash');
    expect(text).toContain('上限 4 轮');
    expect(text).not.toContain('{"primary"');

    await wrapper.get('[data-gs="ops-agent-toggle-lead-qualifier"]').trigger('click');
    await flushPromises();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(wrapper.find('[data-stub="gs-modal"]').exists()).toBe(true);

    await wrapper.get('[data-stub="modal-ok"]').trigger('click');
    await flushPromises();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/ops/ops-agents/lead-qualifier/status',
      expect.objectContaining({ method: 'PATCH' }),
    );
    expect(wrapper.emitted('notice')?.[0]?.[0]).toContain('线索精判智能体');
  });

  it('OpsBillingReconciliationPanel：所有金额严格展示为人民币（¥），绝不出现美元符号 $', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/ops/metrics/billing-reconciliation')) {
        return jsonResponse({
          data: {
            from: '2026-11-01',
            to: '2026-11-29',
            aiTrace: { rowCount: 42, nullCostRowCount: 0, totalMicrousd: 2_000_000 },
            usage: {
              totalMicrousd: 2_000_000,
              byResourceType: [{ resourceType: 'llm_tokens', rows: 42, microusd: 2_000_000 }],
            },
            settled: {
              settledMicrousd: 2_050_000,
              externalSettledMicrousd: 2_000_000,
              selfHostedExcludedMicrousd: 50_000,
              inFlightMicrousd: 100_000,
              byPurpose: [{ purpose: 'discovery', settledMicrousd: 2_000_000 }],
            },
            envelope: {
              openAccounts: 2,
              authorizedCapMicrousd: 10_000_000,
              chargedMicrousd: 2_000_000,
              reservedMicrousd: 100_000,
              remainingMicrousd: 7_900_000,
              lifetimeCumulative: true,
            },
            deltaAiTraceMinusUsageMicrousd: 0,
            deltaUsageMinusSettledMicrousd: -50_000,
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
    expect(text).toContain('三账平衡');
    expect(text).toContain('¥14.40'); // $2.00 * 7.2 = ¥14.40
    expect(text).toContain('¥72.00'); // $10.00 * 7.2 = ¥72.00
    expect(text).toContain('¥0.36'); // $0.05 * 7.2 = ¥0.36
    expect(text).not.toContain('$');
  });

  it('OpsEvaluationPanel：支持评估集列表、Top-K 精确率报告与 Chapman 双源覆盖估计', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/ops/evaluation/sets?')) {
        return jsonResponse({
          data: {
            sets: [
              {
                id: SET_ID,
                name: 'DE-Solar',
                version: 1,
                icpId: null,
                description: '德国光伏安装商金标',
                createdBy: 'ops:op-1',
                createdAt: '2026-11-28T10:00:00.000Z',
                labelCount: 12,
                positiveCount: 9,
                negativeCount: 3,
              },
            ],
            coverageHistory: [],
            dbAvailable: true,
          },
        });
      }
      if (url === `/api/ops/workspaces/${WS_ID}/runs`) {
        return jsonResponse({
          runs: [{ id: RUN_ID, status: 'DONE', created_at: '2026-11-28T12:00:00.000Z' }],
        });
      }
      if (url.startsWith(`/api/ops/evaluation/sets/${SET_ID}/report`)) {
        return jsonResponse({
          data: {
            set: { id: SET_ID, name: 'DE-Solar', version: 1 },
            runId: RUN_ID,
            providerKey: null,
            k: 10,
            candidateCount: 25,
            evaluated: 10,
            hits: 8,
            negatives: 2,
            unlabeled: 0,
            precisionAtK: 0.8,
            precisionAtLabeledK: 0.8,
            top: [
              {
                canonicalCompanyId: 'c-1',
                name: 'Sonnenkraft GmbH',
                domain: 'sonnenkraft.de',
                country: 'DE',
                verdict: 'match',
                score: 0.94,
                label: 'POSITIVE',
              },
            ],
          },
        });
      }
      if (url.startsWith('/api/ops/evaluation/coverage')) {
        return jsonResponse({
          data: {
            region: 'DE',
            category: 'solar',
            sourceA: 'serper',
            sourceB: 'exa',
            countA: 120,
            countB: 90,
            overlap: 30,
            estimator: 'chapman/v1',
            estimable: true,
            reason: null,
            observedUnion: 180,
            estimate: 356,
            ciLow: 290,
            ciHigh: 422,
            recallEstimate: 0.505,
            warning: null,
            computedAt: '2026-11-29T06:00:00.000Z',
          },
        });
      }
      return jsonResponse({}, 404);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const wrapper = mount(OpsEvaluationPanel, {
      props: { workspaces: [{ id: WS_ID, name: 'Acme Solar' }] },
      global: {
        mocks: { $t: lookupKey },
        stubs: { GsModal: GsModalStub },
      },
    });
    await flushPromises();

    expect(wrapper.text()).toContain('DE-Solar');
    expect(wrapper.text()).toContain('总计 12（正例 9 / 负例 3）');

    // 切换到精确率报告并生成
    await wrapper.get('[data-gs="ops-eval-tab-report"]').trigger('click');
    await wrapper.get('[data-gs="ops-eval-run-report-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('80.0%');
    expect(wrapper.text()).toContain('Sonnenkraft GmbH');

    // 切换到双源覆盖估计并计算
    await wrapper.get('[data-gs="ops-eval-tab-coverage"]').trigger('click');
    await wrapper.get('[data-gs="ops-eval-cov-category"]').setValue('solar');
    await wrapper.get('[data-gs="ops-eval-cov-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('356');
    expect(wrapper.text()).toContain('50.5%');
  });
});
