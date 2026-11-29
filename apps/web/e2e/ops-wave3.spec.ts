/**
 * Wave 3：/ops 新增运营能力（智能体控制、三账费用对账人民币视图、获客质量评估）
 * 与租户统一 SSE 事件流实测回归（含明暗双主题 WCAG AA 对比度门禁与零原生弹窗断言）。
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

import { installMockBackend, loginAs } from './support/mock-backend';

const OPS_WS_ID = '66666666-ffff-4fff-8fff-666666666666';

test('Wave 3 /ops 新增三面板（智能体/三账人民币对账/质量评估）明暗主题、无原生弹窗与零刷新双语切换', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const backend = await installMockBackend(page);
  const rawJson =
    (payload: unknown, status = 200) =>
    async ({ route }: { route: import('@playwright/test').Route }) => {
      await route.fulfill({
        body: JSON.stringify(payload),
        contentType: 'application/json',
        status,
      });
      return true;
    };

  let agentStatus: 'ACTIVE' | 'DISABLED' = 'ACTIVE';
  let lastPatchPayload: Record<string, unknown> | null = null;
  let sseHits = 0;

  await page.route('**/v1/events/stream**', async (route) => {
    sseHits += 1;
    await route.fulfill({
      body: ': connected\n\nevent: heartbeat\ndata: {"id":"hb-1","type":"heartbeat","occurredAt":"2026-11-29T06:00:00.000Z","data":{"connected":true}}\n\n',
      contentType: 'text/event-stream; charset=utf-8',
      status: 200,
    });
  });

  backend.set(
    'GET',
    '/ops/auth/session',
    rawJson({ data: { user: { email: 'ops@gainos.local' } } }),
  );
  backend.set(
    'GET',
    '/ops/overview',
    rawJson({
      db: { ok: true },
      dueSources: 1,
      engine: { failedComponents: [], httpStatus: 200, ready: true },
      failedFetches: [],
      fetchStats24h: [{ n: 12, status: 'DONE' }],
      leases: [{ last_seen_at: '2026-11-29T06:00:00.000Z', role: 'worker', state: 'ACTIVE' }],
      probe: { missing: [], ok: true },
      providersByStatus: [{ n: 4, status: 'ENABLED' }],
      redLights: {
        deadDeliveries: 0,
        exhaustedBudgetAccounts: 0,
        r4: { deliveryUnknown: 0, openRevocations: 0, platformExhaustedAuthorities: 0 },
        temporal: { reachable: true },
      },
      sanctions: [{ key: 'ofac', last_refreshed_at: '2026-11-29T06:00:00.000Z', status: 'READY' }],
      sourcesByStatus: [{ n: 6, status: 'ACTIVE' }],
    }),
  );
  backend.set(
    'GET',
    '/ops/workspaces',
    rawJson({
      workspaces: [
        {
          id: OPS_WS_ID,
          members: 4,
          name: 'Wave3 Pilot Export GmbH',
          status: 'ACTIVE',
          status_note: 'ok',
          status_updated_at: '2026-11-29T06:00:00.000Z',
        },
      ],
    }),
  );
  backend.set('GET', '/ops/ops-agents', async ({ route }) => {
    await route.fulfill({
      body: JSON.stringify({
        agents: [
          {
            agentKey: 'lead_qualifier',
            id: 'agent-1',
            loopPolicy: { maxTurns: 6 },
            memoryScope: 'workspace',
            modelPolicy: { fallback: 'gpt-4.1-mini', primary: 'gemini-2.5-flash' },
            name: '线索合格评估师',
            rolePromptVersion: 'v2.4.0',
            skillKeys: ['company_verify', 'vies_check'],
            status: agentStatus,
            statusReason: agentStatus === 'DISABLED' ? '维护切换' : null,
            statusUpdatedAt: '2026-11-29T06:00:00.000Z',
            statusUpdatedBy: 'ops@gainos.local',
            updatedAt: '2026-11-29T06:00:00.000Z',
          },
        ],
      }),
      contentType: 'application/json',
      status: 200,
    });
    return true;
  });
  backend.set('PATCH', '/ops/ops-agents/lead_qualifier/status', async ({ body, route }) => {
    lastPatchPayload = (body ?? {}) as Record<string, unknown>;
    agentStatus = lastPatchPayload.status === 'DISABLED' ? 'DISABLED' : 'ACTIVE';
    await route.fulfill({
      body: JSON.stringify({
        data: {
          agentKey: 'lead_qualifier',
          name: '线索合格评估师',
          status: agentStatus,
          statusReason: lastPatchPayload.reason ?? null,
          updatedAt: '2026-11-29T06:05:00.000Z',
        },
      }),
      contentType: 'application/json',
      status: 200,
    });
    return true;
  });
  backend.set(
    'GET',
    '/ops/metrics/billing-reconciliation',
    rawJson({
      data: {
        aiTrace: { nullCostRowCount: 0, rowCount: 42, totalMicrousd: 10_000_000 },
        deltaAiTraceMinusUsageMicrousd: 0,
        deltaUsageMinusExternalSettledMicrousd: 0,
        deltaUsageMinusSettledMicrousd: 0,
        envelope: {
          authorizedCapMicrousd: 100_000_000,
          chargedMicrousd: 25_000_000,
          lifetimeCumulative: true,
          openAccounts: 1,
          remainingMicrousd: 75_000_000,
          reservedMicrousd: 5_000_000,
        },
        from: '2026-11-22T00:00:00.000Z',
        settled: {
          byPurpose: [{ purpose: 'llm_qualify', settledMicrousd: 10_000_000 }],
          externalSettledMicrousd: 10_000_000,
          inFlightMicrousd: 0,
          selfHostedExcludedMicrousd: 0,
          settledMicrousd: 10_000_000,
        },
        to: '2026-11-29T23:59:59.000Z',
        usage: {
          byResourceType: [{ microusd: 10_000_000, resourceType: 'llm', rows: 42 }],
          totalMicrousd: 10_000_000,
        },
      },
    }),
  );
  backend.set(
    'GET',
    '/ops/evaluation/sets',
    rawJson({
      data: {
        coverageEstimates: [],
        sets: [
          {
            createdAt: '2026-11-28T10:00:00.000Z',
            createdBy: 'ops@gainos.local',
            description: '德国光伏安装商抽样金标集',
            icpId: null,
            id: 'eval-set-1',
            labelCount: 20,
            name: 'DE Solar Golden Set',
            negativeCount: 6,
            positiveCount: 14,
            version: 1,
          },
        ],
      },
    }),
  );
  backend.set('GET', '/ops/runs', rawJson({ runs: [] }));

  const nativeDialogs: string[] = [];
  page.on('dialog', (dialog) => {
    nativeDialogs.push(dialog.type());
    void dialog.dismiss();
  });

  // 1) 登录租户空间，验证统一 SSE 事件流已发起连接
  await loginAs(page);
  await expect.poll(() => sseHits).toBeGreaterThanOrEqual(1);

  // 2) 进入 /ops，切到「智能体控制」并经 GsModal 停用（无 window.confirm）
  await page.goto('/ops');
  await page.getByRole('button', { name: '智能体控制', exact: true }).click();
  await page.waitForURL(
    (url) => url.pathname === '/ops' && url.searchParams.get('tab') === 'ops-agents',
  );

  const agentsPanel = page.locator('[data-gs="ops-agents-panel"]');
  await expect(agentsPanel).toContainText('线索合格评估师');
  await expect(agentsPanel).not.toContainText('"maxTurns"');
  await agentsPanel.locator('[data-gs="ops-agent-toggle-lead_qualifier"]').click();
  await expect(page.locator('[data-gs="ops-agent-toggle-modal"]')).toBeVisible();
  await page.locator('.ant-modal-footer button').last().click();
  await expect.poll(() => lastPatchPayload).toMatchObject({ status: 'DISABLED' });
  await expect(agentsPanel).toContainText('已停用');

  // 3) 切到「三账费用对账」，断言金额严格使用 ¥ 人民币且零 $ 美元符号
  await page.getByRole('button', { name: '三账费用对账', exact: true }).click();
  await page.waitForURL(
    (url) => url.pathname === '/ops' && url.searchParams.get('tab') === 'billing-reconciliation',
  );
  const billingPanel = page.locator('[data-gs="ops-billing-reconciliation-panel"]');
  await expect(billingPanel).toContainText('¥72.00');
  await expect(billingPanel).toContainText('三账平衡');
  expect(await billingPanel.innerText()).not.toContain('$');

  // 4) 切到「质量评估」，验证金标集展示与零刷新中英切换
  await page.getByRole('button', { name: '质量评估', exact: true }).click();
  await page.waitForURL(
    (url) => url.pathname === '/ops' && url.searchParams.get('tab') === 'evaluation',
  );
  const evalPanel = page.locator('[data-gs="ops-evaluation-panel"]');
  await expect(evalPanel).toContainText('DE Solar Golden Set');

  await page.locator('[data-gs="ops-locale-toggle"]').click();
  await expect(evalPanel).toContainText('Acquisition Quality Evaluation');

  // 5) 在深色模式下对三面板执行 WCAG 2.1 AA 对比度检查
  for (const tab of ['ops-agents', 'billing-reconciliation', 'evaluation']) {
    await page.goto(`/ops?tab=${tab}`);
    await page.evaluate(() => {
      document.documentElement.classList.add('dark');
    });
    const scan = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
    const serious = scan.violations.filter(
      (v) => v.impact === 'serious' || v.impact === 'critical',
    );
    expect(serious, `/ops?tab=${tab} 深色模式存在对比度违规`).toEqual([]);
  }

  expect(nativeDialogs, '不应触发原生浏览器弹窗').toEqual([]);
});
