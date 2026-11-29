import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import GsRadar from '#/components/gainos/ui/gs-radar.vue';

const FULL_DIMS = [
  { id: 'c1', name: '产品品类', score: 9 },
  { id: 'c2', name: '买家角色', score: 8 },
  { id: 'c3', name: '生产工艺', score: 8 },
  { id: 'c4', name: '经营模式', score: 9 },
  { id: 'c5', name: '企业规模', score: 7 },
];

const PARTIAL_DIMS = [
  { id: 'c1', name: '产品品类', score: 8 },
  { id: 'c2', name: '买家角色', score: 6 },
  { id: 'c3', name: '生产工艺', score: 7 },
  { id: 'c4', name: '经营模式', score: 9 },
  { id: 'c5', name: '企业规模', score: null },
];

const MOSTLY_MISSING_DIMS = [
  { id: 'c1', name: '产品品类', score: 8 },
  { id: 'c2', name: '买家角色', score: null },
  { id: 'c3', name: '生产工艺', score: Number.NaN },
  { id: 'c4', name: '经营模式', score: 6 },
  { id: 'c5', name: '企业规模', score: Number.POSITIVE_INFINITY },
];

describe('GsRadar', () => {
  it('draws a full polygon and omits unknown figcaption when all dimensions have numeric scores', () => {
    const wrapper = mount(GsRadar, {
      props: {
        ariaLabel: '五维匹配图：完整数据',
        dims: FULL_DIMS,
      },
    });

    const figure = wrapper.find('figure');
    expect(figure.attributes('role')).toBe('img');
    expect(figure.attributes('aria-label')).toBe('五维匹配图：完整数据');
    expect(figure.attributes('data-gs')).toBe('radar');

    const area = wrapper.find('polygon.gs-radar__area');
    expect(area.exists()).toBe(true);
    expect(area.attributes('fill')).toBe('rgba(51, 92, 255, 0.14)');
    expect(area.attributes('points')?.trim().split(/\s+/)).toHaveLength(5);

    expect(wrapper.findAll('circle.gs-radar__dot')).toHaveLength(5);
    expect(wrapper.findAll('[data-gs="radar-missing-marker"]')).toHaveLength(0);
    expect(wrapper.findAll('[data-gs="radar-unscored-label"]')).toHaveLength(0);
    expect(wrapper.find('figcaption.gs-radar__note').exists()).toBe(false);
    expect(wrapper.find('[data-gs="radar-fallback"]').exists()).toBe(false);
    expect(wrapper.find('[data-gs="radar-mean"]').exists()).toBe(false);
    expect('scoredAverage' in wrapper.vm).toBe(false);
    expect(wrapper.vm.canDrawPolygon).toBe(true);
  });

  it('omits null dimensions from the polygon instead of plotting at zero and renders no extra summary metric', () => {
    const wrapper = mount(GsRadar, {
      props: {
        ariaLabel: '五维匹配图：4 项有分',
        dims: PARTIAL_DIMS,
      },
    });

    const figure = wrapper.find('figure');
    expect(figure.attributes('role')).toBe('img');
    // Screen reader label explicitly names unscored dimensions
    expect(figure.attributes('aria-label')).toContain('五维匹配图：4 项有分');
    expect(figure.attributes('aria-label')).toContain('企业规模');

    // Polygon only connects the 4 scored vertices and does not dip to center (190.0,158.0)
    const area = wrapper.find('polygon.gs-radar__area');
    expect(area.exists()).toBe(true);
    expect(area.attributes('fill')).toBe('rgba(51, 92, 255, 0.14)');
    const points = area.attributes('points')?.trim().split(/\s+/) ?? [];
    expect(points).toHaveLength(4);
    expect(points).not.toContain('190.0,158.0');

    // 4 solid dots on scored vertices, 1 outer-rim missing marker on missing axis, 1 dashed bridge edge
    expect(wrapper.findAll('circle.gs-radar__dot')).toHaveLength(4);
    expect(wrapper.findAll('[data-gs="radar-missing-marker"]')).toHaveLength(1);
    expect(wrapper.findAll('line.gs-radar__axis--missing')).toHaveLength(1);
    expect(wrapper.findAll('line.gs-radar__edge--bridge')).toHaveLength(1);

    // Label displays unscored text instead of em-dash or 0
    const unscoredLabels = wrapper.findAll('[data-gs="radar-unscored-label"]');
    expect(unscoredLabels).toHaveLength(1);
    expect(unscoredLabels[0]!.text()).toBe('未评分');
    expect(unscoredLabels[0]!.text()).not.toBe('—');
    expect(unscoredLabels[0]!.text()).not.toBe('0');

    // Figcaption note explains missing dimensions without mentioning unrendered average
    const note = wrapper.find('figcaption.gs-radar__note');
    expect(note.exists()).toBe(true);
    expect(note.text()).toContain('未评分');
    expect(note.text()).toContain('证据不足');
    expect(note.text()).not.toContain('均值');
    expect(figure.attributes('aria-label')).not.toContain('均值');

    // Missing dimensions do not participate in polygon vertices or any rendered summary average
    expect(wrapper.vm.canDrawPolygon).toBe(true);
    expect(wrapper.find('[data-gs="radar-mean"]').exists()).toBe(false);
    expect('scoredAverage' in wrapper.vm).toBe(false);
    expect(wrapper.html()).not.toMatch(/<a-[a-z-]+/i);
  });

  it('plots a real 0 score at the center while omitting a missing dimension in the same polygon', () => {
    const dims = [
      { id: 'c1', name: '产品品类', score: 8 },
      { id: 'c2', name: '买家角色', score: 0 },
      { id: 'c3', name: '生产工艺', score: 7 },
      { id: 'c4', name: '经营模式', score: 9 },
      { id: 'c5', name: '企业规模', score: null },
    ];
    const wrapper = mount(GsRadar, {
      props: {
        ariaLabel: '五维匹配图：含真实 0 分与缺失维度',
        dims,
      },
    });

    const figure = wrapper.find('figure');
    expect(figure.attributes('role')).toBe('img');
    expect(figure.attributes('aria-label')).toContain('企业规模');
    expect(figure.attributes('aria-label')).not.toContain('买家角色');
    expect(figure.attributes('aria-label')).not.toContain('均值');

    // 4 scored vertices (including real 0 at index 1 plotted at center 190.0,158.0); null dimension omitted
    const area = wrapper.find('polygon.gs-radar__area');
    expect(area.exists()).toBe(true);
    const points = area.attributes('points')?.trim().split(/\s+/) ?? [];
    expect(points).toHaveLength(4);
    expect(points[1]).toBe('190.0,158.0');

    const dots = wrapper.findAll('circle.gs-radar__dot');
    expect(dots).toHaveLength(4);
    expect(Number(dots[1]!.attributes('cx'))).toBeCloseTo(190, 1);
    expect(Number(dots[1]!.attributes('cy'))).toBeCloseTo(158, 1);

    // Missing dimension gets outer-rim marker, dashed axis, and bridge edge instead of a center point
    expect(wrapper.findAll('[data-gs="radar-missing-marker"]')).toHaveLength(1);
    expect(wrapper.findAll('line.gs-radar__axis--missing')).toHaveLength(1);
    expect(wrapper.findAll('line.gs-radar__edge--bridge')).toHaveLength(1);

    const scoreLabels = wrapper.findAll('[data-gs="radar-score-label"]').map((el) => el.text());
    expect(scoreLabels).toEqual(['8', '0', '7', '9']);
    const unscoredLabels = wrapper.findAll('[data-gs="radar-unscored-label"]').map((el) => el.text());
    expect(unscoredLabels).toEqual(['未评分']);
  });

  it('replaces the polygon with text fallback when fewer than 3 dimensions have finite scores', () => {
    const wrapper = mount(GsRadar, {
      props: {
        ariaLabel: '五维匹配图：多数缺失',
        dims: MOSTLY_MISSING_DIMS,
      },
    });

    const figure = wrapper.find('figure');
    expect(figure.attributes('role')).toBe('group');
    expect(figure.attributes('aria-label')).toContain('买家角色');
    expect(figure.attributes('aria-label')).toContain('生产工艺');
    expect(figure.attributes('aria-label')).toContain('企业规模');

    // No SVG polygon when < 3 scored dimensions
    expect(wrapper.find('svg').exists()).toBe(false);
    expect(wrapper.find('polygon.gs-radar__area').exists()).toBe(false);

    const fallback = wrapper.find('[data-gs="radar-fallback"]');
    expect(fallback.exists()).toBe(true);
    expect(fallback.findAll('li')).toHaveLength(5);

    const scoredLabels = fallback.findAll('[data-gs="radar-score-label"]');
    expect(scoredLabels.map((label) => label.text())).toEqual(['8/10', '6/10']);

    const unscoredLabels = fallback.findAll('[data-gs="radar-unscored-label"]');
    expect(unscoredLabels).toHaveLength(3);
    for (const label of unscoredLabels) {
      expect(label.text()).toBe('未评分');
      expect(label.text()).not.toBe('—');
      expect(label.text()).not.toBe('0');
    }

    // Missing dimensions (null/NaN/Infinity) are excluded from polygon vertices and no summary average is rendered
    expect(wrapper.vm.canDrawPolygon).toBe(false);
    expect(wrapper.find('[data-gs="radar-mean"]').exists()).toBe(false);
    expect('scoredAverage' in wrapper.vm).toBe(false);
    expect(wrapper.find('figcaption.gs-radar__note').exists()).toBe(true);
  });

  it('renders text fallback without polygon or summary average when no dimensions have finite scores', () => {
    const wrapper = mount(GsRadar, {
      props: {
        ariaLabel: '五维匹配图：全部缺失',
        dims: PARTIAL_DIMS.map((d) => ({ ...d, score: null })),
      },
    });

    expect(wrapper.vm.canDrawPolygon).toBe(false);
    expect(wrapper.find('svg').exists()).toBe(false);
    expect(wrapper.find('[data-gs="radar-fallback"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-gs="radar-unscored-label"]')).toHaveLength(5);
    expect(wrapper.find('[data-gs="radar-mean"]').exists()).toBe(false);
    expect('scoredAverage' in wrapper.vm).toBe(false);
  });
});
