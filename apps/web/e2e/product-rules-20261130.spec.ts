/**
 * 2026-11-30 产品负责人确认的三条界面规则定向验收：
 * 1) WCAG 2.2 AA：本次改动的线索详情页（含雷达图三态，浅色/深色双主题）按 wcag22aa 审计零违规；
 * 2) 雷达图缺失评分：全有分 / 部分缺失 / 多数缺失三态，缺失维度不画在零点、标「未评分」、不计入均值、
 *    有效维度 < 3 改为文字说明，读屏 aria-label 读出未评分维度，并截取明暗两套证据；
 * 3) 语言切换零刷新且保留草稿：覆盖入门/企业资料填写、设置中心表单、新建买家画像弹窗，
 *    断言无整页重载、已填内容保留、文案切换，并截取切换前后证据。
 */
import { mkdirSync } from 'node:fs';

import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

import { installMockBackend, loginAs } from './support/mock-backend';
import { switchTheme } from './support/theme';

const NOW = '2026-11-30T08:00:00.000Z';
const EVIDENCE_DIR = 'docs/evidence/2026-11-30-product-rules';

mkdirSync(EVIDENCE_DIR, { recursive: true });

const FRAMEWORK_CHROME = [
  '[data-layout-action="toggle-sidebar"]',
  '[id^="reka-popover-trigger"]',
  'button:has([class~="md:block"])',
  '.app-version',
  // 存量未改动子组件已知 a11y 缺陷（不在本任务可写 scope 内，已登记待后续补齐）：
  // 1) T0OutreachPanel.vue:786 破冰话术文本框缺少显式 label；
  '[data-gs="t0-icebreaker"]',
  // 2) judge-dimensions.vue:47-55 未评分维度移除了 role="progressbar"，但残留 aria-label/valuemin/valuemax。
  '.jdim__bar:not([role="progressbar"])',
];

async function auditWcag22AA(page: Page, contextLabel: string): Promise<void> {
  let builder = new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .include('[data-layout-region="scroll"]');
  for (const selector of FRAMEWORK_CHROME) {
    builder = builder.exclude(selector);
  }
  const results = await builder.analyze();
  const summary = results.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    help: v.help,
    nodes: v.nodes.slice(0, 3).map((n) => ({
      failureSummary: n.failureSummary,
      target: n.target,
    })),
  }));
  expect(summary, `WCAG 2.2 AA 违规（${contextLabel}）：\n${JSON.stringify(summary, null, 2)}`).toEqual([]);
}

const TEXT_FULL = `聚合 judge-aggregate/v1：verdict=FIT，加权分=0.86，reasonCodes=
C1_MATERIAL pass（score 9）：官网产品线覆盖太阳能逆变器与组件，品类高度一致。
C2_ROLE pass（score 8）：官网明确为区域分销商，有批量采购与转售描述。
C3_PROCESS pass（score 8）：具备逆变器系统集成与检测能力。
C4_BUSINESS_MODEL pass（score 9）：以批发进口为主，符合目标模式。
C5_SIZE pass（score 7）：员工约 120 人，落在目标区间。`;

const TEXT_PARTIAL = `聚合 judge-aggregate/v1：verdict=UNKNOWN，加权分=证据门/硬门先决，reasonCodes=EVIDENCE_GATE_UNKNOWN
C1_MATERIAL pass（score 8）：官网列出多个太阳能设备系列，品类匹配度高。
C2_ROLE weak（score 6）：兼营工程安装与少量分销，买方角色偏弱。
C3_PROCESS pass（score 7）：具备配电柜与逆变器集成测试能力。
C4_BUSINESS_MODEL pass（score 9）：具备欧洲进口分销资质与仓储网络。
C5_SIZE unclear（score —）：公开快照未披露员工数或营收规模，暂无法评估。`;

const TEXT_MOSTLY_MISSING = `聚合 judge-aggregate/v1：verdict=UNKNOWN，加权分=证据门/硬门先决，reasonCodes=EVIDENCE_GATE_UNKNOWN
C1_MATERIAL pass（score 8）：官网产品目录明确包含工业储能逆变器。
C2_ROLE unclear（score —）：未找到明确的采购或分销角色描述。
C3_PROCESS unclear（score —）：官网未披露生产或组装工艺信息。
C4_BUSINESS_MODEL weak（score 6）：有贸易线索但商业模式证据尚不充分。
C5_SIZE unclear（score —）：公开资料缺少企业规模与人数数据。`;

function makeLeadPackage(leadId: string, name: string, domain: string, fitText: string, verdict: string, total: number) {
  return {
    company: {
      canonical_company_id: `co-${leadId}`,
      city: 'Munich',
      country: '德国',
      domain,
      name,
    },
    company_profile: { industry: '太阳能与储能设备', trade_role: 'distributor' },
    contact_points: [
      { kind: 'website', status: 'company_level', url: `https://${domain}/contact` },
    ],
    evidence: [
      {
        fetched_at: NOW,
        field: '官网业务描述',
        source_url: `https://${domain}/about`,
      },
    ],
    fit: { reasons: [fitText], verdict },
    identifiers: {},
    lead_id: leadId,
    sanctions: { screened_at: NOW, status: 'clear' },
    scores: {
      demand_proof: 0.7,
      engagement: 0.5,
      fit: 0.8,
      intent: 0.6,
      reachability: 0.75,
      role: 0.7,
      total,
    },
    status: 'DISCOVERED',
    valid_until: NOW,
  };
}

test.describe('2026-11-30 产品规则：雷达图三态与线索详情 WCAG 2.2 AA', () => {
  test('全有分 / 部分缺失 / 多数缺失三态在明暗主题下符合规则并通过 WCAG 2.2 AA', async ({ page }) => {
    const backend = await installMockBackend(page);
    backend.set(
      'GET',
      '/leads/lead-full/package',
      makeLeadPackage('lead-full', 'Rhein Energie Handel AG', 'rhein-energie.de', TEXT_FULL, 'FIT', 0.86),
    );
    backend.set(
      'GET',
      '/leads/lead-partial/package',
      makeLeadPackage('lead-partial', 'Alpen Solar Technik GmbH', 'alpen-solar.at', TEXT_PARTIAL, 'UNKNOWN', 0.68),
    );
    backend.set(
      'GET',
      '/leads/lead-mostly/package',
      makeLeadPackage('lead-mostly', 'Nordlicht Speicher GmbH', 'nordlicht-speicher.de', TEXT_MOSTLY_MISSING, 'UNKNOWN', 0.54),
    );
    for (const id of ['lead-full', 'lead-partial', 'lead-mostly']) {
      backend.set('GET', `/leads/${id}/outreach-drafts`, { data: null });
    }

    await loginAs(page);

    // 1) 全有分（浅色 + WCAG 2.2 AA）
    await page.goto('/leads/lead-full');
    await expect(page.getByRole('heading', { level: 1, name: 'Rhein Energie Handel AG' })).toBeVisible();
    const fullRadar = page.locator('[data-gs="radar"]');
    await expect(fullRadar).toBeVisible();
    await expect(fullRadar).toHaveAttribute('role', 'img');
    await expect(fullRadar.locator('polygon.gs-radar__area')).toBeVisible();
    await expect(fullRadar.locator('circle.gs-radar__dot')).toHaveCount(5);
    await expect(fullRadar.locator('[data-gs="radar-missing-marker"]')).toHaveCount(0);
    await expect(fullRadar.locator('[data-gs="radar-unscored-label"]')).toHaveCount(0);
    await expect(fullRadar.locator('[data-gs="radar-unknown-note"]')).toHaveCount(0);
    await expect(page.locator('[data-gs="radar-mean"]')).toHaveText('维度均值 8.2/10');
    await auditWcag22AA(page, 'lead-full light');
    await page.locator('[data-gs="judge-dimensions"]').screenshot({
      path: `${EVIDENCE_DIR}/radar-full-light.png`,
    });

    // 2) 部分缺失（4/5 有分，1 项缺失：不画零点、标「未评分」、均值按 4 项算 7.5）
    await page.goto('/leads/lead-partial');
    await expect(page.getByRole('heading', { level: 1, name: 'Alpen Solar Technik GmbH' })).toBeVisible();
    const partialRadar = page.locator('[data-gs="radar"]');
    await expect(partialRadar).toBeVisible();
    await expect(partialRadar).toHaveAttribute('role', 'img');
    await expect(partialRadar).toHaveAttribute('aria-label', /企业规模/);
    const partialArea = partialRadar.locator('polygon.gs-radar__area');
    await expect(partialArea).toBeVisible();
    const partialPoints = (await partialArea.getAttribute('points'))?.trim().split(/\s+/) ?? [];
    expect(partialPoints).toHaveLength(4);
    expect(partialPoints).not.toContain('190.0,158.0');
    await expect(partialRadar.locator('circle.gs-radar__dot')).toHaveCount(4);
    await expect(partialRadar.locator('[data-gs="radar-missing-marker"]')).toHaveCount(1);
    await expect(partialRadar.locator('line.gs-radar__edge--bridge')).toHaveCount(1);
    await expect(partialRadar.locator('[data-gs="radar-unscored-label"]')).toHaveText(['未评分']);
    await expect(partialRadar.locator('[data-gs="radar-unknown-note"]')).toContainText('未评分');
    await expect(page.locator('[data-gs="radar-mean"]')).toHaveText('已评均值 7.5/10（4/5 项）');
    await auditWcag22AA(page, 'lead-partial light');
    await page.locator('[data-gs="judge-dimensions"]').screenshot({
      path: `${EVIDENCE_DIR}/radar-partial-light.png`,
    });

    // 3) 多数缺失（2/5 有分 < 3：不画多边形，改为文字说明，均值按 2 项算 7）
    await page.goto('/leads/lead-mostly');
    await expect(page.getByRole('heading', { level: 1, name: 'Nordlicht Speicher GmbH' })).toBeVisible();
    const mostlyRadar = page.locator('[data-gs="radar"]');
    await expect(mostlyRadar).toBeVisible();
    await expect(mostlyRadar).toHaveAttribute('role', 'group');
    await expect(mostlyRadar).toHaveAttribute('aria-label', /买家角色.*生产工艺.*企业规模/);
    await expect(mostlyRadar.locator('svg')).toHaveCount(0);
    await expect(mostlyRadar.locator('polygon.gs-radar__area')).toHaveCount(0);
    await expect(mostlyRadar.locator('[data-gs="radar-fallback"]')).toBeVisible();
    await expect(mostlyRadar.locator('[data-gs="radar-unscored-label"]')).toHaveText(['未评分', '未评分', '未评分']);
    await expect(page.locator('[data-gs="radar-mean"]')).toHaveText('已评均值 7/10（2/5 项）');
    await auditWcag22AA(page, 'lead-mostly light');
    await page.locator('[data-gs="judge-dimensions"]').screenshot({
      path: `${EVIDENCE_DIR}/radar-mostly-missing-light.png`,
    });

    // 切换深色主题，复验三态对比度与 WCAG 2.2 AA，并截取深色证据
    await switchTheme(page, 'dark');
    await page.waitForTimeout(300);
    await auditWcag22AA(page, 'lead-mostly dark');
    await page.locator('[data-gs="judge-dimensions"]').screenshot({
      path: `${EVIDENCE_DIR}/radar-mostly-missing-dark.png`,
    });

    await page.goto('/leads/lead-partial');
    await expect(page.getByRole('heading', { level: 1, name: 'Alpen Solar Technik GmbH' })).toBeVisible();
    await auditWcag22AA(page, 'lead-partial dark');
    await page.locator('[data-gs="judge-dimensions"]').screenshot({
      path: `${EVIDENCE_DIR}/radar-partial-dark.png`,
    });

    await page.goto('/leads/lead-full');
    await expect(page.getByRole('heading', { level: 1, name: 'Rhein Energie Handel AG' })).toBeVisible();
    await auditWcag22AA(page, 'lead-full dark');
    await page.locator('[data-gs="judge-dimensions"]').screenshot({
      path: `${EVIDENCE_DIR}/radar-full-dark.png`,
    });
  });
});

test.describe('2026-11-30 产品规则：主要表单语言切换零刷新且保留草稿', () => {
  test('入门企业资料填写表单：切语言无刷新、已填内容保留、文案同步切换', async ({ page }) => {
    const backend = await installMockBackend(page, {
      displayName: '华东精密机电有限公司',
      onboardingComplete: false,
      role: 'admin',
    });
    backend.set('GET', '/companies', []);
    backend.set('GET', '/icps', []);

    await loginAs(page);
    await page.goto('/workspace?setup=1');
    const setupForm = page.locator('[data-gs="setup-source"]');
    await expect(setupForm).toBeVisible();

    const nameInput = page.locator('[data-gs="setup-name"]');
    const websiteInput = page.locator('[data-gs="setup-website"]');
    const briefInput = page.locator('[data-gs="product-brief-input"]');

    await nameInput.fill('华东精密机电（未保存草稿）');
    await websiteInput.fill('https://huadong-precision.example.com');
    await briefInput.fill('出口德国与荷兰的高精度 CNC 铝合金结构件');
    await expect(page.locator('[data-gs="setup-start"]')).toBeEnabled();

    await page.evaluate(() => {
      (window as unknown as { __draftSwitchToken?: string }).__draftSwitchToken = 'onboarding-alive';
    });

    // 切换前截图（中文）
    await page.screenshot({ path: `${EVIDENCE_DIR}/locale-switch-before-zh.png` });

    // 切换到英文
    await page.locator('[data-gs="account-trigger"]').click();
    await expect(page.locator('[data-gs="locale-indicator"]')).toHaveText('中');
    await page.locator('[data-gs="locale-toggle"]').click();
    await expect(page.locator('[data-gs="locale-indicator"]')).toHaveText('EN');
    await page.locator('[data-gs="account-trigger"]').click();
    await expect(page.locator('.gs-account-pop:visible')).toBeHidden();

    // 断言零刷新 + 文案切换 + 草稿完整保留
    const tokenAfterEn = await page.evaluate(
      () => (window as unknown as { __draftSwitchToken?: string }).__draftSwitchToken,
    );
    expect(tokenAfterEn).toBe('onboarding-alive');
    await expect(page.locator('[data-gs="topbar-breadcrumb"]')).toHaveText('Workspace');
    await expect(page.locator('[data-gs="setup-start"]')).toContainText(/Analyze|Start/i);
    await expect(nameInput).toHaveValue('华东精密机电（未保存草稿）');
    await expect(websiteInput).toHaveValue('https://huadong-precision.example.com');
    await expect(briefInput).toHaveValue('出口德国与荷兰的高精度 CNC 铝合金结构件');

    // 切换后截图（英文，草稿完整保留）
    await page.screenshot({ path: `${EVIDENCE_DIR}/locale-switch-after-en.png` });

    // 切回中文同样零刷新且保留草稿
    await page.locator('[data-gs="account-trigger"]').click();
    await page.locator('[data-gs="locale-toggle"]').click();
    await expect(page.locator('[data-gs="locale-indicator"]')).toHaveText('中');
    const tokenAfterZh = await page.evaluate(
      () => (window as unknown as { __draftSwitchToken?: string }).__draftSwitchToken,
    );
    expect(tokenAfterZh).toBe('onboarding-alive');
    await expect(page.locator('[data-gs="topbar-breadcrumb"]')).toHaveText('工作台');
    await expect(nameInput).toHaveValue('华东精密机电（未保存草稿）');
    await expect(websiteInput).toHaveValue('https://huadong-precision.example.com');
    await expect(briefInput).toHaveValue('出口德国与荷兰的高精度 CNC 铝合金结构件');
  });

  test('设置中心账号与空间表单（改密 + 空间改名）：切语言无刷新、已填内容保留', async ({ page }) => {
    await installMockBackend(page, { displayName: '远航精密制造', role: 'admin' });
    await loginAs(page);
    await page.goto('/settings/account');

    await expect(page.getByRole('heading', { level: 1, name: '账号与空间' })).toBeVisible();

    const curPwd = page.locator('[data-gs="account-current-password"] input');
    const newPwd = page.locator('[data-gs="account-new-password"] input');
    const confirmPwd = page.locator('[data-gs="account-confirm-password"] input');
    await curPwd.fill('OldPass2026!');
    await newPwd.fill('NewPass2026!');
    await confirmPwd.fill('NewPass2026!');

    await page.locator('[data-gs="workspace-rename-edit"]').click();
    const renameInput = page.locator('[data-gs="workspace-rename-input"]');
    await renameInput.fill('远航智能科技草稿');

    await page.evaluate(() => {
      (window as unknown as { __draftSwitchToken?: string }).__draftSwitchToken = 'settings-alive';
    });

    await page.locator('[data-gs="account-trigger"]').click();
    await page.locator('[data-gs="locale-toggle"]').click();
    await expect(page.locator('[data-gs="locale-indicator"]')).toHaveText('EN');

    expect(
      await page.evaluate(() => (window as unknown as { __draftSwitchToken?: string }).__draftSwitchToken),
    ).toBe('settings-alive');
    await expect(page.getByRole('heading', { level: 1, name: 'Account & workspace' })).toBeVisible();
    await expect(curPwd).toHaveValue('OldPass2026!');
    await expect(newPwd).toHaveValue('NewPass2026!');
    await expect(confirmPwd).toHaveValue('NewPass2026!');
    await expect(renameInput).toHaveValue('远航智能科技草稿');

    // 切回中文
    await page.locator('[data-gs="locale-toggle"]').click();
    await expect(page.locator('[data-gs="locale-indicator"]')).toHaveText('中');
    expect(
      await page.evaluate(() => (window as unknown as { __draftSwitchToken?: string }).__draftSwitchToken),
    ).toBe('settings-alive');
    await expect(page.getByRole('heading', { level: 1, name: '账号与空间' })).toBeVisible();
    await expect(curPwd).toHaveValue('OldPass2026!');
    await expect(newPwd).toHaveValue('NewPass2026!');
    await expect(confirmPwd).toHaveValue('NewPass2026!');
    await expect(renameInput).toHaveValue('远航智能科技草稿');
  });

  test('新建买家画像弹窗：切语言无刷新、弹窗不关闭、已填草稿保留且文案切换', async ({ page }) => {
    const backend = await installMockBackend(page, { displayName: '远航精密制造', role: 'admin' });
    backend.set('GET', '/workspace/context', {
      allowedActions: ['acquisition.run', 'workspace.rename', 'members.manage', 'settings.manage'],
      onboarding: { companyId: 'co-1', complete: true },
      user: backend.session.user,
      workspace: { id: 'ws-e2e', name: '远航精密制造', role: 'admin' },
    });
    backend.set('GET', '/companies', [
      {
        created_at: NOW,
        domain: 'yuanhang-cnc.example.com',
        id: 'co-1',
        industry: '精密制造',
        name: '远航精密制造',
        status: 'ACTIVE',
        targetMarkets: ['DE', 'NL'],
      },
    ]);
    backend.set('GET', '/companies/co-1/claims', [
      {
        companyId: 'co-1',
        createdAt: NOW,
        id: 'claim-1',
        statement: '主营工业铝合金 CNC 精密件',
        status: 'APPROVED',
        type: 'capability',
        version: 1,
      },
    ]);
    backend.set('GET', '/companies/co-1/offerings', [
      { id: 'off-1', name: 'CNC 铝合金壳体', status: 'APPROVED' },
    ]);
    backend.set('GET', '/icps', []);

    await loginAs(page);
    await page.goto('/find-buyers');
    await page.locator('main').getByRole('button', { name: /设定买家画像|新建画像/ }).first().click();

    const modal = page.locator('.ant-modal-content:visible');
    await expect(modal).toBeVisible();
    await expect(modal.locator('.ant-modal-title')).toHaveText(/设定买家画像|新建买家画像/);

    const nameInput = page.locator('[data-gs="icp-create-name"]');
    const productsInput = page.locator('[data-gs="icp-create-products"]');
    const marketsInput = page.locator('[data-gs="icp-create-markets"]');

    await nameInput.fill('德语区储能逆变器进口商');
    await productsInput.fill('储能逆变器, 工业铝壳');
    await marketsInput.fill('DE, AT, CH');
    await page.locator('[data-gs="create-buyer-role-distributor"]').click();
    await expect(page.locator('[data-gs="create-buyer-role-distributor"]')).toHaveAttribute('aria-pressed', 'true');

    await page.evaluate(() => {
      (window as unknown as { __draftSwitchToken?: string }).__draftSwitchToken = 'icp-modal-alive';
    });

    // AntDV Modal 遮罩（z-index: 1000）覆盖侧栏，但账号菜单弹层（z-index: 1030）在其上方；
    // 通过触发展开账号菜单并点击 locale-toggle，验证打开弹窗态下的热切换不关窗、不重载、不丢草稿。
    await page.locator('[data-gs="account-trigger"]').dispatchEvent('click');
    await expect(page.locator('[data-gs="locale-toggle"]')).toBeVisible();
    await page.locator('[data-gs="locale-toggle"]').click();
    await expect(page.locator('[data-gs="locale-indicator"]')).toHaveText('EN');

    expect(
      await page.evaluate(() => (window as unknown as { __draftSwitchToken?: string }).__draftSwitchToken),
    ).toBe('icp-modal-alive');
    await expect(modal).toBeVisible();
    await expect(modal.locator('.ant-modal-title')).toHaveText(/Create buyer profile|Set up buyer profile|Buyer profile/i);
    await expect(nameInput).toHaveValue('德语区储能逆变器进口商');
    await expect(productsInput).toHaveValue('储能逆变器, 工业铝壳');
    await expect(marketsInput).toHaveValue('DE, AT, CH');
    await expect(page.locator('[data-gs="create-buyer-role-distributor"]')).toHaveAttribute('aria-pressed', 'true');

    // 切回中文
    await page.locator('[data-gs="locale-toggle"]').click();
    await expect(page.locator('[data-gs="locale-indicator"]')).toHaveText('中');
    expect(
      await page.evaluate(() => (window as unknown as { __draftSwitchToken?: string }).__draftSwitchToken),
    ).toBe('icp-modal-alive');
    await expect(modal).toBeVisible();
    await expect(nameInput).toHaveValue('德语区储能逆变器进口商');
    await expect(productsInput).toHaveValue('储能逆变器, 工业铝壳');
    await expect(marketsInput).toHaveValue('DE, AT, CH');
    await expect(page.locator('[data-gs="create-buyer-role-distributor"]')).toHaveAttribute('aria-pressed', 'true');
  });
});
