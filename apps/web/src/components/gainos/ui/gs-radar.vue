<script lang="ts" setup>
/**
 * 判定维度雷达图（2026-11-30 修订）。
 *
 * 纯 SVG、无第三方图表依赖：五维（或任意 3–8 维）0–10 分画在同心多边形上，
 * 多边形使用半透明品牌蓝填充（rgba(51, 92, 255, 0.14)）以免遮挡底层网格；
 * 颜色走 --gs-* 令牌，明暗主题均满足 WCAG 2.2 AA 文本与非文本对比度。
 *
 * 缺失评分规则（见 docs/engineering/ui-design-guidelines.md#31-信息架构与组件）：
 * - score 为 null 或非有限值的维度，不再画在零点；
 * - 有效评分维度 ≥ 3 时，多边形只连接有分维度（跨过缺失轴的连线用虚线提示空缺），
 *   缺失轴改画虚线并在外圈放空缺标记，标签处显示「未评分」而非「—」或 0；
 * - 有效评分维度 < 3 时，不画多边形，改为结构化文字清单呈现各维度得分与「未评分」；
 * - 维度均值与读屏说明均排除缺失维度，并明确读出哪些维度未评分。
 */
import { computed } from 'vue';

import { $t } from '#/locales';

defineOptions({ name: 'GsRadar' });

export interface RadarDim {
  id: string;
  label?: string;
  name: string;
  score: null | number;
}

const props = withDefaults(
  defineProps<{ ariaLabel: string; dims: RadarDim[]; max?: number }>(),
  { max: 10 },
);

const W = 380;
const H = 310;
const CX = 190;
const CY = 158;
const R = 90;
const RINGS = [0.2, 0.4, 0.6, 0.8, 1];
const AREA_FILL = 'rgba(51, 92, 255, 0.14)';

function isValidScore(score: null | number): score is number {
  return typeof score === 'number' && Number.isFinite(score);
}

function formatScore(score: number): string {
  return `${Math.round(score * 10) / 10}`;
}

function translate(
  key: string,
  fallback: string,
  params?: Record<string, number | string>,
): string {
  const translated = params ? $t(key, params) : $t(key);
  return translated === key ? fallback : translated;
}

const angles = computed(() =>
  props.dims.map(
    (_, index) => -Math.PI / 2 + (index * 2 * Math.PI) / Math.max(1, props.dims.length),
  ),
);

function polar(angle: number, radius: number): { x: number; y: number } {
  return { x: CX + radius * Math.cos(angle), y: CY + radius * Math.sin(angle) };
}

function ratio(score: number): number {
  return Math.min(1, Math.max(0, score / props.max));
}

const rings = computed(() =>
  RINGS.map((ring) =>
    angles.value
      .map((angle) => {
        const point = polar(angle, R * ring);
        return `${point.x.toFixed(1)},${point.y.toFixed(1)}`;
      })
      .join(' '),
  ),
);

const axes = computed(() =>
  props.dims.map((dim, index) => {
    const point = polar(angles.value[index]!, R);
    return {
      dim,
      missing: !isValidScore(dim.score),
      ...point,
    };
  }),
);

const scoredVertices = computed(() =>
  props.dims
    .map((dim, index) => {
      if (!isValidScore(dim.score)) return null;
      const point = polar(angles.value[index]!, R * ratio(dim.score));
      return {
        dim,
        index,
        score: dim.score,
        ...point,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null),
);

const missingDims = computed(() =>
  props.dims.filter((dim) => !isValidScore(dim.score)),
);

const hasUnknown = computed(() => missingDims.value.length > 0);
const canDrawPolygon = computed(() => scoredVertices.value.length >= 3);

const scoredAverage = computed<number | null>(() => {
  if (scoredVertices.value.length === 0) return null;
  const total = scoredVertices.value.reduce((sum, item) => sum + item.score, 0);
  return Math.round((total / scoredVertices.value.length) * 10) / 10;
});

const areaPoints = computed(() =>
  scoredVertices.value
    .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
    .join(' '),
);

/**
 * 轮廓边：相邻有分轴之间画实线；跨越缺失轴的桥接边画虚线，
 * 让读者一眼区分「相邻维度连线」和「跨过未评分维度的空缺」。
 */
const polygonEdges = computed(() => {
  if (!canDrawPolygon.value) return [];
  const total = props.dims.length;
  const list = scoredVertices.value;
  return list.map((current, idx) => {
    const next = list[(idx + 1) % list.length]!;
    const step = (next.index - current.index + total) % total;
    return {
      bridge: step > 1,
      key: `edge-${current.dim.id}-${next.dim.id}`,
      x1: current.x,
      x2: next.x,
      y1: current.y,
      y2: next.y,
    };
  });
});

const unscoredText = computed(() =>
  translate('gainos.leads.radarUnscored', '未评分'),
);

const unknownNoteText = computed(() =>
  translate(
    'gainos.leads.radarUnknown',
    '缺失维度以空缺并标「未评分」呈现，不计入均值',
  ),
);

const insufficientTitleText = computed(() =>
  translate(
    'gainos.leads.radarInsufficientTitle',
    `已评分维度不足 3 项（${scoredVertices.value.length}/${props.dims.length}），暂不绘制多边形`,
    {
      scored: scoredVertices.value.length,
      total: props.dims.length,
    },
  ),
);

const labels = computed(() =>
  props.dims.map((dim, index) => {
    const angle = angles.value[index]!;
    const point = polar(angle, R + 24);
    const cos = Math.cos(angle);
    const anchor = cos > 0.3 ? 'start' : cos < -0.3 ? 'end' : 'middle';
    const rawScore = dim.score;
    const missing = !isValidScore(rawScore);
    return {
      anchor,
      id: dim.id,
      missing,
      name: dim.name,
      scoreText: isValidScore(rawScore) ? formatScore(rawScore) : unscoredText.value,
      x: point.x,
      y: point.y,
    };
  }),
);

const fallbackRows = computed(() =>
  props.dims.map((dim) => {
    const rawScore = dim.score;
    const missing = !isValidScore(rawScore);
    return {
      id: dim.id,
      missing,
      name: dim.name,
      scoreText: isValidScore(rawScore)
        ? `${formatScore(rawScore)}/${props.max}`
        : unscoredText.value,
    };
  }),
);

const accessibleLabel = computed(() => {
  const parts = [props.ariaLabel];
  if (!canDrawPolygon.value) {
    parts.push(
      translate(
        'gainos.leads.radarInsufficientAria',
        `有效评分维度仅 ${scoredVertices.value.length}/${props.dims.length} 项，不绘制多边形，以文字呈现各维度评分`,
        {
          scored: scoredVertices.value.length,
          total: props.dims.length,
        },
      ),
    );
  }
  if (missingDims.value.length > 0) {
    const sep = translate('gainos.leads.radarListSep', '、');
    const names = missingDims.value.map((dim) => dim.name).join(sep);
    parts.push(
      translate(
        'gainos.leads.radarUnscoredAria',
        `未评分维度：${names}（空缺，不计入均值）`,
        { names },
      ),
    );
  }
  return parts.join('；');
});

defineExpose({
  canDrawPolygon,
  scoredAverage,
});
</script>

<template>
  <figure
    class="gs-radar"
    :class="{ 'gs-radar--fallback': !canDrawPolygon }"
    data-gs="radar"
    :role="canDrawPolygon ? 'img' : 'group'"
    :aria-label="accessibleLabel"
  >
    <svg v-if="canDrawPolygon" aria-hidden="true" :viewBox="`0 0 ${W} ${H}`">
      <polygon
        v-for="(ring, index) in rings"
        :key="`ring-${index}`"
        class="gs-radar__ring"
        :class="{ 'gs-radar__ring--outer': index === rings.length - 1 }"
        :points="ring"
      />
      <line
        v-for="(axis, index) in axes"
        :key="`axis-${index}`"
        class="gs-radar__axis"
        :class="{ 'gs-radar__axis--missing': axis.missing }"
        :x1="CX"
        :x2="axis.x"
        :y1="CY"
        :y2="axis.y"
      />
      <polygon
        class="gs-radar__area"
        :class="{ 'gs-radar__area--partial': hasUnknown }"
        :fill="AREA_FILL"
        :points="areaPoints"
      />
      <line
        v-for="edge in polygonEdges"
        v-show="hasUnknown"
        :key="edge.key"
        class="gs-radar__edge"
        :class="{ 'gs-radar__edge--bridge': edge.bridge }"
        :x1="edge.x1"
        :x2="edge.x2"
        :y1="edge.y1"
        :y2="edge.y2"
      />
      <circle
        v-for="vertex in scoredVertices"
        :key="`vertex-${vertex.dim.id}`"
        class="gs-radar__dot"
        :cx="vertex.x"
        :cy="vertex.y"
        r="3.4"
      />
      <circle
        v-for="axis in axes.filter((item) => item.missing)"
        :key="`missing-${axis.dim.id}`"
        class="gs-radar__missing-mark"
        data-gs="radar-missing-marker"
        :cx="axis.x"
        :cy="axis.y"
        r="3.8"
      />
      <g v-for="label in labels" :key="`label-${label.id}`">
        <text
          class="gs-radar__name"
          :text-anchor="label.anchor"
          :x="label.x"
          :y="label.y"
        >
          {{ label.name }}
        </text>
        <text
          class="gs-radar__score"
          :class="{ 'gs-radar__score--missing': label.missing }"
          :data-gs="label.missing ? 'radar-unscored-label' : 'radar-score-label'"
          :text-anchor="label.anchor"
          :x="label.x"
          :y="label.y + 15"
        >
          {{ label.scoreText }}
        </text>
      </g>
    </svg>

    <div v-else class="gs-radar__fallback" data-gs="radar-fallback">
      <p class="gs-radar__fallback-title">
        {{ insufficientTitleText }}
      </p>
      <ul class="gs-radar__fallback-list">
        <li v-for="row in fallbackRows" :key="row.id" class="gs-radar__fallback-item">
          <span class="gs-radar__fallback-name">{{ row.name }}</span>
          <span
            class="gs-radar__fallback-score"
            :class="{ 'gs-radar__fallback-score--missing': row.missing }"
            :data-gs="row.missing ? 'radar-unscored-label' : 'radar-score-label'"
          >
            {{ row.scoreText }}
          </span>
        </li>
      </ul>
    </div>

    <figcaption v-if="hasUnknown" class="gs-radar__note" data-gs="radar-unknown-note">
      {{ unknownNoteText }}
    </figcaption>
  </figure>
</template>

<style scoped>
.gs-radar {
  margin: 0;
  min-width: 0;
}
.gs-radar svg {
  display: block;
  /* 内容区变宽（单列堆叠的平板/桌面）时不要跟着拉满：图表保持可读的大小并居中 */
  width: 100%;
  max-width: 420px;
  height: auto;
  margin: 0 auto;
  overflow: visible;
}
.gs-radar__ring {
  fill: none;
  stroke: var(--gs-fg-muted);
  stroke-opacity: 0.3;
  stroke-width: 1;
}
.gs-radar__ring--outer {
  stroke-opacity: 0.52;
}
.gs-radar__axis {
  stroke: var(--gs-fg-muted);
  stroke-opacity: 0.28;
  stroke-width: 1;
}
.gs-radar__axis--missing {
  stroke: var(--gs-fg-muted);
  stroke-dasharray: 3 3;
  stroke-opacity: 0.7;
  stroke-width: 1.25;
}
.gs-radar__area {
  fill: rgba(51, 92, 255, 0.14);
  stroke: var(--gs-accent-fg);
  stroke-linejoin: round;
  stroke-width: 1.5;
}
.gs-radar__area--partial {
  stroke: none;
}
.gs-radar__edge {
  stroke: var(--gs-accent-fg);
  stroke-linecap: round;
  stroke-width: 1.5;
}
.gs-radar__edge--bridge {
  stroke-dasharray: 4 3;
  stroke-opacity: 0.85;
}
.gs-radar__dot {
  fill: var(--gs-accent-fg);
  stroke: var(--gs-surface);
  stroke-width: 1.25;
}
.gs-radar__missing-mark {
  fill: var(--gs-surface);
  stroke: var(--gs-fg-muted);
  stroke-dasharray: 2.5 1.8;
  stroke-width: 1.5;
}
.gs-radar__name {
  fill: var(--gs-fg-muted);
  font-size: 11px;
  font-weight: 500;
}
.gs-radar__score {
  fill: var(--gs-fg);
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.gs-radar__score--missing {
  fill: var(--gs-fg-muted);
  font-size: 11px;
  font-weight: 500;
}
.gs-radar__fallback {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px dashed var(--gs-border-strong);
  border-radius: 8px;
  background: var(--gs-surface);
}
.gs-radar__fallback-title {
  margin: 0;
  color: var(--gs-fg);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.5;
}
.gs-radar__fallback-list {
  display: grid;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.gs-radar__fallback-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  line-height: 1.5;
}
.gs-radar__fallback-name {
  color: var(--gs-fg-muted);
}
.gs-radar__fallback-score {
  color: var(--gs-fg);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.gs-radar__fallback-score--missing {
  color: var(--gs-fg-muted);
  font-weight: 500;
}
.gs-radar__note {
  margin: 6px 0 0;
  color: var(--gs-fg-muted);
  font-size: 11px;
  line-height: 1.5;
  text-align: center;
}
</style>
