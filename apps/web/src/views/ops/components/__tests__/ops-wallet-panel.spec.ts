import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import OpsWalletPanel from '../ops-wallet-panel.vue';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpsWalletPanel 毛利对账状态', () => {
  it.each([
    { state: 'ok', cost: '3000000', profit: '9000000', margin: 75, expected: ['¥21.60', '¥64.80', '75%'] },
    { state: 'unavailable', cost: null, profit: null, margin: null, expected: ['待核对', '待核对', '待核对'] },
    { state: 'ok', cost: null, profit: null, margin: null, expected: ['待核对', '待核对', '待核对'] },
  ])('按现有引擎成本状态 $state 展示毛利', async ({ state, cost, profit, margin, expected }) => {
    const row = {
      workspaceId: 'workspace-fixture',
      workspaceName: 'Fixture Company',
      settledCredits: '20',
      paidRevenueMicros: '12000000',
      engineCostMicros: cost,
      grossProfitMicros: profit,
      grossMarginPct: margin,
      topUpCredits: '50',
      bonusCredits: '0',
    };
    vi.stubGlobal('fetch', vi.fn(async (path: string) => new Response(JSON.stringify({
      data: path === '/api/ops/wallet/profit-reconciliation'
        ? { engineCostStatus: state, totals: row, rows: [row] }
        : [],
    }))));

    const wrapper = mount(OpsWalletPanel);
    try {
      await flushPromises();
      const totals = wrapper.get('[data-gs="ops-profit-totals"]').text();
      expect(totals).toContain('¥86.40');
      expect(totals).not.toContain('$');
      expect(totals).toMatch(cost === null ? /毛利：\s*待核对/ : /毛利率 75%/);
      const cells = wrapper.findAll('[data-gs="ops-profit-table"] tbody td');
      expect(cells.slice(3, 6).map((cell) => cell.text())).toEqual(expected);
    } finally {
      wrapper.unmount();
    }
  });
});
