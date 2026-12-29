<script lang="ts" setup>
import { listExplanation, buyerState, displayVerdict, readOnlyCandidate } from './buyer-verification';
import LeadWaQuick from './LeadWaQuick.vue';
import LeadContactFlags from './lead-contact-flags.vue';
/**
 * 买家线索卡（参考商业名录卡片：公司 / 评分 / 判断结果 / 判定维度 / 操作）。
 *
 * 卡片自己解析引擎的聚合文本（C1–C5），只把业务语言放上屏；聚合原文与
 * 机器码收进「技术详情」折叠区。页面只负责数据、队列与动作，不持有卡片样式。
 *
 * 宽屏五列并排；≤1511px 时判定维度折成一行横排放到卡片底部；手机单列。
 */
import type { MenuProps } from 'ant-design-vue';
import type { Lead } from '#/api/gainos';

import { computed } from 'vue';

import { evaluateT0Channels, isSafeLinkedinUrl } from '@gain-saas/shared';
import { Ellipsis } from '@vben/icons';

import { Button, Checkbox, Dropdown, Menu, Tag } from 'ant-design-vue';

import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsStatusIcon from '#/components/gainos/ui/gs-status-icon.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { $t } from '#/locales';
import { tr as purchaseText } from '#/views/purchases/labels';

import JudgeDimensions from './judge-dimensions.vue';
import {
  displayLeadScore,
  isMachineAggregate,
  judgeCounts,
  keyDimension,
  leadScoreDimension,
  parseJudge,
  scoreGrade,
  shortRationale,
} from './judge';
import {
  dimName,
  dimStatus,
  humanizeRationale,
  verdictLabel,
  verdictTone,
} from './judge-labels';
import { leadQualificationBadges } from './qualification-reasons';

defineOptions({ name: 'LeadCard' });

const props = defineProps<{
  basisLabel?: string;
  /** 当前队列/状态是否允许裁决（与列表页 canAct 同口径）。 */
  canAct: boolean;
  expanded: boolean;
  lead: Lead;
  selectable?: boolean;
  selected?: boolean;
}>();

const emit = defineEmits<{
  accept: [];
  copy: [];
  package: [];
  promote: [];
  reject: [];
  select: [checked: boolean];
  toggle: [];
}>();

const judge = computed(() => parseJudge(listExplanation(props.lead)));
const dims = computed(() => judge.value.dims);

const verification = computed(() => buyerState(props.lead));
const verdict = computed(() => displayVerdict(verification.value, props.lead.fitVerdict));

function reasonsOf(): string[] {
  const raw = listExplanation(props.lead);
  if (Array.isArray(raw)) return raw.map((item) => String(item)).filter(Boolean);
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    for (const field of ['reasons', 'matched', 'notes']) {
      const value = record[field];
      if (Array.isArray(value)) return value.map((item) => String(item)).filter(Boolean);
    }
    const text = record.summary ?? record.reason;
    if (typeof text === 'string' && text.trim()) return [text];
  }
  return [];
}

/** 判断原因：优先引用决定性维度的人话理由，绝不把机器聚合原文直接上屏。 */
const humanReasons = computed(() =>
  reasonsOf().filter((item) => !isMachineAggregate(item)),
);
const reason = computed(() => {
  const dim = keyDimension(dims.value);
  if (dim) {
    const text = shortRationale(humanizeRationale(dim.rationale));
    return text ? `${dimName(dim.id)}：${text}` : dimName(dim.id);
  }
  if (humanReasons.value.length > 0) return humanReasons.value.slice(0, 2).join(' · ');
  return $t('gainos.leads.reasonNone');
});

/** 「1 项符合 · 3 项不符 · 1 项证据不足」——只列非零项。 */
const summary = computed(() => {
  const counts = judgeCounts(dims.value);
  return [
    counts.pass ? $t('gainos.leads.criteriaPass', { count: counts.pass }) : '',
    counts.weak ? $t('gainos.leads.criteriaWeak', { count: counts.weak }) : '',
    counts.fail ? $t('gainos.leads.criteriaFail', { count: counts.fail }) : '',
    counts.unclear
      ? $t('gainos.leads.criteriaUnclear', { count: counts.unclear })
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
});

const score = computed(() => displayLeadScore(props.lead.totalScore));
const grade = computed(() => scoreGrade(score.value));
const buyerRoleNote = computed(() => {
  const status = props.lead.scoreDetail?.buyerRoleStatus;
  if (status === 'unknown') return $t('gainos.findBuyers.strictBuyerRoleUnknown');
  if (status === 'other') return $t('gainos.findBuyers.strictBuyerRoleOther');
  return '';
});

/** 没有 logo 数据时用首字母牌位：3 个语义色按公司名散列（不用红，避免读成告警）。 */
const LOGO_TONES = ['brand', 'success', 'warning'] as const;
const logoTone = computed(() => {
  const name = props.lead.company?.name ?? props.lead.id;
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) % 997;
  return LOGO_TONES[hash % LOGO_TONES.length]!;
});
const initial = computed(
  () => Array.from(props.lead.company?.name ?? '?')[0]?.toUpperCase() ?? '?',
);
const meta = computed(() =>
  [props.lead.company?.country, props.lead.company?.domain].filter(Boolean).join(' · '),
);
const tags = computed(() =>
  [
    props.lead.company?.industry ?? '',
    props.lead.company?.employeeCount ? `${props.lead.company.employeeCount} 人` : '',
  ].filter(Boolean),
);

function safeHttpUrl(value: string): string {
  return /^https?:\/\//i.test(value) ? value : '';
}

function socialPlatformLabel(platform: string): string {
  const key = `gainos.leads.socialPlatform.${platform.toLowerCase()}` as Parameters<typeof $t>[0];
  const translated = $t(key);
  return translated === key ? platform : translated;
}

const channelSummary = computed(() => props.lead.channelSummary ?? null);
const channelSocials = computed(() =>
  (channelSummary.value?.socials ?? [])
    .map((item) => ({
      platform: item.platform,
      label: socialPlatformLabel(item.platform),
      url:
        item.platform.toLowerCase() === 'linkedin'
          ? isSafeLinkedinUrl(item.url)
            ? item.url.trim()
            : ''
          : safeHttpUrl(item.url),
    }))
    .filter((item) => Boolean(item.url))
    .slice(0, 5),
);
const channelPrimaryForm = computed(() => safeHttpUrl(channelSummary.value?.forms?.[0] ?? ''));
const t0CardVerdict = computed(() =>
  evaluateT0Channels({
    countryCode: props.lead.company?.country,
    companyName: props.lead.company?.name,
    email: channelSummary.value?.emails?.[0],
    phone: channelSummary.value?.phones?.[0],
    formUrl: channelPrimaryForm.value,
    suppressed:
      props.lead.status === 'SUPPRESSED' || props.lead.queue === 'suppressed',
    sanctionsHold: props.lead.queue === 'sanctions_hold',
  }),
);
const hasChannelSummary = computed(() => {
  const s = channelSummary.value;
  if (!s) return false;
  return (
    s.verifiedEmailCount > 0 ||
    s.decisionMakerCount > 0 ||
    s.emails.length > 0 ||
    s.phones.length > 0 ||
    s.forms.length > 0 ||
    channelSocials.value.length > 0
  );
});

/**
 * 没有 C1–C5 聚合文本时的降级：用引擎八维评分的前五项画小条。
 * （新线索通常有聚合文本；历史线索可能只有 scores，不能让这一列空着。）
 */
const SCORE_FALLBACK_DIMS = ['fit', 'role', 'intent', 'demand_proof', 'reachability'] as const;
const scoreRows = computed(() => {
  const scores = props.lead.scores;
  if (!scores || typeof scores !== 'object') return [];
  const record = scores as Record<string, unknown>;
  return SCORE_FALLBACK_DIMS.map((dim) => ({ dim, value: leadScoreDimension(record, dim) }))
    .filter(
      (row): row is { dim: (typeof SCORE_FALLBACK_DIMS)[number]; value: number } =>
        typeof row.value === 'number' && Number.isFinite(row.value),
    )
    .map((row) => ({
      id: row.dim,
      name: $t(`gainos.leads.dim.${row.dim}`),
      value: Math.round(Math.min(1, Math.max(0, row.value)) * 100),
    }));
});
const dimsLabel = computed(() =>
  dims.value.length > 0
    ? $t('gainos.leads.criteriaTitle')
    : $t('gainos.leads.scoresTitle'),
);

type MenuItem = NonNullable<MenuProps['items']>[number];
type MenuClickInfo = Parameters<NonNullable<MenuProps['onClick']>>[0];

/**
 * 「⋯」里只留低频动作（复制官网）。主动作都在卡片上，这里不重复；
 * 「查看档案包」也是卡片上的可见按钮——判断前要看联系人和证据，藏进菜单里用户找不到。
 */
const menuItems = computed<MenuItem[]>(() => {
  const items: MenuItem[] = [];
  if (props.lead.company?.domain) {
    items.push({ key: 'copy', label: $t('gainos.leads.copyDomain') });
  }
  return items;
});

function onMenu(info: MenuClickInfo): void {
  const key = String(info.key);
  if (key === 'package') emit('package');
  if (key === 'copy') emit('copy');
}
</script>

<template>
  <GsCard class="lead-card" :class="{ 'lead-card--selected': selected }" data-gs="lead-card">
    <div class="lead-card__grid">
      <!-- 公司 -->
      <div class="lead-card__identity">
        <div v-if="selectable" class="lead-card__check" @click.stop>
          <Checkbox
            :aria-label="$t('gainosB4.leadsBulk.selectLeadAria', { name: lead.company?.name || $t('gainos.leads.unknownCompany') })"
            :checked="Boolean(selected)"
            data-gs="lead-select-checkbox"
            @change="(e: { target?: { checked?: boolean } }) => emit('select', Boolean(e?.target?.checked))"
          />
        </div>
        <span aria-hidden="true" class="lead-logo" :class="`lead-logo--${logoTone}`">
          {{ initial }}
        </span>
        <div class="min-w-0">
          <h2 class="lead-card__title">
            <RouterLink :to="{ name: 'LeadDetail', params: { leadId: lead.id } }">
              {{ lead.company?.name || $t('gainos.leads.unknownCompany') }}
            </RouterLink>
          </h2>
          <LeadContactFlags :lead="lead" />
          <LeadWaQuick :id="lead.id" />
          <p v-if="meta" class="lead-card__meta">
            <svg
              aria-hidden="true"
              class="lead-card__pin"
              fill="none"
              stroke="currentColor"
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="1.5"
              viewBox="0 0 16 16"
            >
              <path d="M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 1 0-9 0C3.5 9.8 8 14 8 14z" />
              <circle cx="8" cy="6.5" r="1.6" />
            </svg>
            <span>{{ meta }}</span>
          </p>
          <div v-if="tags.length > 0" class="lead-card__tags">
            <Tag v-for="tag in tags" :key="tag" :bordered="false" class="lead-tag">
              {{ tag }}
            </Tag>
          </div>
        </div>
      </div>

      <!-- 评分 -->
      <div class="lead-score">
        <div class="lead-score__value">{{ score ?? '—' }}</div>
        <div class="lead-score__label">{{ $t('gainos.leads.scoreLabel') }}</div>
        <span class="lead-grade" :class="`lead-grade--${grade}`">
          {{ $t(`gainos.leads.scoreGrade.${grade}`) }}
        </span>
      </div>

      <!-- 判断结果 / 原因 -->
      <div class="lead-verdict">
        <p class="lead-block-label">{{ $t('gainos.leads.verdictTitle') }}</p>
        <div class="lead-verdict__row">
          <GsTag :tone="verdictTone(verdict)">{{ verdictLabel(verdict) }}</GsTag>
          <GsTag v-if="buyerRoleNote" tone="warning">{{ buyerRoleNote }}</GsTag>
          <span v-if="basisLabel" class="lead-verdict__basis">{{ basisLabel }}</span>
        </div>
        <p class="lead-block-label lead-block-label--spaced">
          {{ $t('gainos.leads.reasonTitle') }}
        </p>
        <p class="lead-reason" :title="reason">{{ reason }}</p>
        <div
          v-if="leadQualificationBadges(lead).length > 0"
          class="mt-1.5 flex flex-wrap gap-1"
          data-gs="lead-qualify-reasons"
        >
          <GsTag
            v-for="badge in leadQualificationBadges(lead)"
            :key="badge.code"
            :data-reason-code="badge.code"
            :tone="badge.tone"
          >
            {{ badge.label }}
          </GsTag>
        </div>
        <button
          v-if="dims.length > 0"
          :aria-controls="`lead-dims-${lead.id}`"
          :aria-expanded="expanded"
          class="lead-expand"
          type="button"
          @click="emit('toggle')"
        >
          {{ expanded ? $t('gainos.leads.collapse') : $t('gainos.leads.expand') }}
          <svg
            aria-hidden="true"
            class="lead-expand__chevron"
            fill="none"
            stroke="currentColor"
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="1.6"
            viewBox="0 0 16 16"
          >
            <path d="M3.5 6l4.5 4 4.5-4" />
          </svg>
        </button>
      </div>

      <!-- 判定维度（缺聚合文本时降级为八维评分前五项） -->
      <div class="lead-dims">
        <p class="lead-block-label">{{ dimsLabel }}</p>
        <ul v-if="dims.length > 0" class="lead-dims__list">
          <li v-for="dim in dims" :key="dim.id" class="lead-dims__row">
            <GsStatusIcon :label="dim.label" :tone="dimStatus(dim).tone" />
            <span class="lead-dims__name">{{ dimName(dim.id) }}</span>
            <span class="lead-dims__state" :class="`is-${dimStatus(dim).tone}`">
              {{ dimStatus(dim).label }}
            </span>
            <span class="lead-dims__score">{{ dim.score ?? '—' }}</span>
          </li>
        </ul>
        <ul v-else-if="scoreRows.length > 0" class="lead-dims__list">
          <li v-for="row in scoreRows" :key="row.id" class="lead-dims__row">
            <span class="lead-dims__name">{{ row.name }}</span>
            <span aria-hidden="true" class="lead-dims__bar">
              <span class="lead-dims__bar-fill" :style="{ width: `${row.value}%` }" />
            </span>
            <span class="lead-dims__score">{{ row.value }}</span>
          </li>
        </ul>
        <p v-else class="lead-card__meta m-0">{{ $t('gainos.leads.criteriaNone') }}</p>
      </div>

      <!-- 操作 -->
      <div class="lead-actions">
        <template v-if="canAct">
          <Button
            class="lead-actions__btn"
            data-gs="lead-accept"
            :disabled="!!buyerRoleNote"
            type="primary"
            @click="emit('accept')"
          >
            {{ $t('gainos.leads.cardAccept') }}
          </Button>
          <Button class="lead-actions__btn" data-gs="lead-reject" @click="emit('reject')">
            {{ $t('gainos.leads.cardReject') }}
          </Button>
        </template>
        <Button
          v-else-if="lead.status === 'QUALIFIED'"
          class="lead-actions__btn"
          type="primary"
          @click="emit('promote')"
        >
          {{ purchaseText('商机与采购','Opportunities and purchases') }}
        </Button>
        <Button class="lead-actions__btn" data-gs="lead-package" @click="emit('package')">
          {{ $t('gainos.leads.viewPackage') }}
        </Button>
        <!-- antdv 的 Dropdown 没有 menu 属性（那是 React 版的 API）：菜单必须走 #overlay -->
        <Dropdown v-if="menuItems.length > 0" :trigger="['click']" placement="bottomRight">
          <Button :aria-label="$t('gainos.leads.moreActions')" class="lead-actions__more" type="text">
            <Ellipsis :size="18" />
          </Button>
          <template #overlay>
            <Menu :items="menuItems" @click="onMenu" />
          </template>
        </Dropdown>
      </div>
    </div>

    <!-- 触达通道速览条（公司级公开邮箱/电话/社媒/表单 + 联系人数与合规门禁） -->
    <div v-if="!readOnlyCandidate(verification) && hasChannelSummary && channelSummary" class="lead-channels" data-gs="lead-channels">
      <span class="lead-channels__label">{{ $t('gainos.leads.channelsLabel') }}</span>
      <template v-if="t0CardVerdict.blockedAll">
        <GsTag data-gs="lead-channel-blocked" tone="danger">
          {{ $t('gainos.leads.t0.cardBlocked') }}
        </GsTag>
      </template>
      <template v-else>
        <GsTag v-if="channelSummary.verifiedEmailCount > 0" tone="success">
          {{ $t('gainos.leads.channelVerifiedEmails', { count: channelSummary.verifiedEmailCount }) }}
        </GsTag>
        <Tag v-if="channelSummary.decisionMakerCount > 0" :bordered="false" class="lead-channel-chip">
          {{ $t('gainos.leads.channelDecisionMakers', { count: channelSummary.decisionMakerCount }) }}
        </Tag>
        <!-- Summary values have no per-address verification or delivery status. -->
        <span v-if="channelSummary.emails.length" class="lead-channel-muted" :title="channelSummary.emails.join(', ')">
          {{ channelSummary.emails[0] }}
          <span v-if="channelSummary.emails.length > 1" class="lead-channel-more">
            +{{ channelSummary.emails.length - 1 }}
          </span>
        </span>
        <a
          v-if="channelSummary.phones.length > 0"
          class="lead-channel-link"
          :href="`tel:${channelSummary.phones[0]}`"
          :title="channelSummary.phones.join(', ')"
        >
          {{ channelSummary.phones[0] }}
          <span v-if="channelSummary.phones.length > 1" class="lead-channel-more">
            +{{ channelSummary.phones.length - 1 }}
          </span>
        </a>
        <a
          v-for="social in channelSocials"
          :key="`${social.platform}-${social.url}`"
          class="lead-channel-social"
          :href="social.url"
          rel="noreferrer"
          target="_blank"
          :title="social.url"
        >
          {{ social.label }}
        </a>
        <span v-if="channelPrimaryForm" class="lead-channel-muted" :title="channelSummary.forms.join(', ')">
          {{ $t('gainos.leads.channelFormCount', { count: channelSummary.forms.length }) }}
        </span>
        <RouterLink
          class="lead-channel-t0"
          data-gs="lead-quick-outreach"
          :to="{ name: 'LeadDetail', params: { leadId: lead.id }, hash: '#t0-outreach' }"
        >
          {{ $t('gainos.leads.t0.quickEntry') }}
        </RouterLink>
      </template>
    </div>

    <!-- 展开：完整五维理由 + 技术详情（机器码只进折叠区） -->
    <div
      v-if="expanded"
      :id="`lead-dims-${lead.id}`"
      class="lead-detail"
      data-gs="lead-detail"
    >
      <p class="lead-block-label">{{ summary }}</p>
      <JudgeDimensions compact :dims="dims" :show-bars="false" />
      <details v-if="judge.raw" class="lead-tech">
        <summary>{{ $t('gainos.findBuyers.technicalDetails') }}</summary>
        <dl class="lead-tech__grid">
          <template v-if="judge.verdict">
            <dt>{{ $t('gainos.leads.techVerdict') }}</dt>
            <dd>{{ judge.verdict }}</dd>
          </template>
          <template v-if="judge.reasonCodes.length > 0">
            <dt>{{ $t('gainos.leads.techReasonCodes') }}</dt>
            <dd>{{ judge.reasonCodes.join(' · ') }}</dd>
          </template>
          <template v-if="judge.weightedNote">
            <dt>{{ $t('gainos.leads.techWeighted') }}</dt>
            <dd>{{ judge.weightedNote }}</dd>
          </template>
        </dl>
        <pre class="lead-tech__raw">{{ judge.raw }}</pre>
      </details>
    </div>
  </GsCard>
</template>

<style scoped>
/*
 * 窄屏优先：按「内容区实际宽度」分级（容器查询，容器是页面根节点）。
 * 侧栏展开/折叠、手机/平板/桌面都会改变内容区宽度，按视口设断点会排错。
 *   < 520px            单列堆叠
 *   ≥ 520px            两列：评分 | 判断结果，维度与操作各占一行
 *   ≥ 810px            四列 + 维度横排到底部
 *   ≥ 1180px           五列并排
 * 卡片内边距 24×2，所以每档的最小宽度都要加 48。
 */
.lead-card {
  transition: border-color 0.15s ease;
}
.lead-card:hover {
  border-color: var(--gs-accent-soft-border);
}
.lead-card--selected {
  border-color: var(--gs-accent);
  box-shadow: 0 0 0 1px var(--gs-accent-soft-border);
}
.lead-card__check {
  display: flex;
  flex: none;
  align-items: center;
  padding-top: 4px;
}
.lead-card__grid {
  display: grid;
  grid-template-areas:
    'identity'
    'score'
    'verdict'
    'dims'
    'actions';
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}
.lead-card__identity {
  grid-area: identity;
  display: flex;
  min-width: 0;
  gap: 14px;
  align-items: flex-start;
}
.lead-card__title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 24px;
}
.lead-card__title a {
  color: var(--gs-fg);
  text-decoration: none;
}
.lead-card__title a:hover {
  color: var(--gs-accent-fg);
}
.lead-card__meta {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 2px 0 0;
  color: var(--gs-fg-muted);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.lead-card__pin {
  flex: none;
  width: 12px;
  height: 12px;
  color: var(--gs-fg-subtle);
}
.lead-card__tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.lead-logo {
  display: grid;
  flex: none;
  place-items: center;
  width: 56px;
  height: 56px;
  border-radius: 12px;
  font-size: 20px;
  font-weight: 600;
  line-height: 1;
}
.lead-logo--brand {
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
}
.lead-logo--success {
  background: var(--gs-success-bg);
  color: var(--gs-success-fg);
}
.lead-logo--warning {
  background: var(--gs-warn-bg);
  color: var(--gs-warn-fg);
}
.lead-tag {
  margin: 0;
  padding-inline: 8px;
  border-radius: 6px;
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
  font-size: 12px;
  line-height: 22px;
}

/* 评分：窄内容区横排一行（分数 · 线索评分 · 档位），≥520px 回到竖排 */
.lead-score {
  grid-area: score;
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 2px 8px;
}
.lead-score__value {
  color: var(--gs-fg);
  font-size: 28px;
  font-weight: 600;
  line-height: 32px;
  font-variant-numeric: tabular-nums;
}
.lead-score__label {
  color: var(--gs-fg-muted);
  font-size: 12px;
  line-height: 18px;
}
.lead-grade {
  align-self: center;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 11.5px;
  line-height: 20px;
  font-weight: 500;
}
.lead-grade--high {
  background: var(--gs-success-bg);
  color: var(--gs-success-fg);
}
.lead-grade--medium {
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
}
.lead-grade--low {
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
}
.lead-grade--none {
  background: var(--gs-surface-2);
  color: var(--gs-fg-subtle);
}

.lead-block-label {
  margin: 0;
  color: var(--gs-fg-muted);
  font-size: 12px;
  line-height: 18px;
}
.lead-block-label--spaced {
  margin-top: 10px;
}
.lead-verdict {
  grid-area: verdict;
  min-width: 0;
}
.lead-verdict__row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 26px;
  margin-top: 4px;
}
.lead-verdict__basis {
  color: var(--gs-fg-subtle);
  font-size: 12px;
}
.lead-reason {
  margin: 2px 0 0;
  color: var(--gs-fg-muted);
  font-size: 12.5px;
  line-height: 20px;
  overflow-wrap: anywhere;
}
.lead-expand {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-top: 2px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--gs-fg-muted);
  font: inherit;
  font-size: 12px;
  line-height: 20px;
  cursor: pointer;
}
.lead-expand:hover {
  color: var(--gs-accent-fg);
}
.lead-expand:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 2px;
  border-radius: 4px;
}
.lead-expand__chevron {
  width: 14px;
  height: 14px;
}
.lead-expand[aria-expanded='true'] .lead-expand__chevron {
  transform: rotate(180deg);
}

.lead-dims {
  grid-area: dims;
  min-width: 0;
}
.lead-dims__list {
  display: grid;
  gap: 1px;
  margin: 4px 0 0;
  padding: 0;
  list-style: none;
}
.lead-dims__row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12.5px;
  line-height: 20px;
}
.lead-dims__name {
  color: var(--gs-fg);
  white-space: nowrap;
}
.lead-dims__state {
  font-size: 12px;
}
.lead-dims__state.is-success {
  color: var(--gs-success-fg);
}
.lead-dims__state.is-warning {
  color: var(--gs-warn-fg);
}
.lead-dims__state.is-danger {
  color: var(--gs-danger-fg);
}
.lead-dims__state.is-info {
  color: var(--gs-accent-fg);
}
.lead-dims__state.is-neutral {
  color: var(--gs-fg-subtle);
}
.lead-dims__score {
  margin-left: auto;
  min-width: 16px;
  color: var(--gs-fg-subtle);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.lead-dims__bar {
  display: block;
  flex: 1 1 40px;
  max-width: 96px;
  height: 4px;
  margin-left: auto;
  border-radius: 9999px;
  background: var(--gs-surface-2);
  overflow: hidden;
}
.lead-dims__bar-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--gs-accent-cta);
}
.lead-dims__bar + .lead-dims__score {
  margin-left: 8px;
}

.lead-actions {
  grid-area: actions;
  /* 卡片上现在有三个按钮加「⋯」：放不下时换行，不把卡片撑出横向滚动。 */
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.lead-actions__btn {
  min-width: 68px;
}
.lead-actions__more {
  flex: none;
  padding-inline: 8px;
}

/* 堆叠时各段之间用分割线分隔 */
.lead-verdict,
.lead-dims {
  padding-top: 12px;
  border-top: 1px solid var(--gs-divider);
}

.lead-detail {
  display: grid;
  gap: 14px;
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--gs-divider);
}
.lead-channels {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px dashed var(--gs-divider);
  font-size: 12px;
  line-height: 20px;
}
.lead-channels__label {
  color: var(--gs-fg-subtle);
  font-size: 11.5px;
}
.lead-channel-chip {
  margin: 0;
  padding-inline: 8px;
  border-radius: 6px;
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
  font-size: 12px;
  line-height: 20px;
}
.lead-channel-link {
  color: var(--gs-fg-2);
  text-decoration: none;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lead-channel-link:hover {
  color: var(--gs-accent-fg);
  text-decoration: underline;
}
.lead-channel-more {
  margin-left: 2px;
  color: var(--gs-fg-subtle);
}
.lead-channel-social {
  padding: 0 8px;
  border-radius: 6px;
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
  font-size: 11.5px;
  line-height: 20px;
  text-decoration: none;
}
.lead-channel-social:hover {
  text-decoration: underline;
}
.lead-channel-muted {
  color: var(--gs-fg-subtle);
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lead-channel-t0 {
  margin-left: auto;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--gs-accent-soft-border);
  background: var(--gs-surface);
  color: var(--gs-accent-fg);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 20px;
  text-decoration: none;
}
.lead-channel-t0:hover {
  background: var(--gs-accent-soft);
}
.lead-tech {
  color: var(--gs-fg-subtle);
  font-size: 12px;
}
.lead-tech summary {
  cursor: pointer;
}
.lead-tech__grid {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 4px 12px;
  margin: 8px 0 0;
}
.lead-tech__grid dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.lead-tech__raw {
  max-height: 220px;
  overflow: auto;
  margin: 8px 0 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
  font-size: 11.5px;
  white-space: pre-wrap;
  word-break: break-word;
}

/* ── ≥ 520px：两列（评分 | 判断结果），维度与操作各占一行 ─────────────── */
@container (min-width: 520px) {
  .lead-card__grid {
    grid-template-areas:
      'identity identity'
      'score verdict'
      'dims dims'
      'actions actions';
    grid-template-columns: 104px minmax(0, 1fr);
    column-gap: 24px;
  }
  .lead-score {
    display: grid;
    align-items: baseline;
    justify-items: start;
    gap: 2px;
  }
  .lead-grade {
    align-self: auto;
    margin-top: 4px;
  }
  .lead-verdict {
    padding-top: 0;
    border-top: 0;
  }
  .lead-reason {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lead-dims {
    display: flex;
    align-items: baseline;
    gap: 12px;
  }
  .lead-dims__list {
    display: flex;
    flex: 1 1 0;
    flex-wrap: wrap;
    gap: 2px 20px;
    margin-top: 0;
  }
  .lead-dims__row {
    flex: 0 1 auto;
  }
  .lead-dims__score {
    min-width: 18px;
    margin-left: 2px;
  }
  .lead-dims__bar {
    flex: 0 0 56px;
    max-width: none;
    margin-left: 0;
  }
  .lead-actions {
    display: flex;
    align-self: center;
    justify-self: end;
  }
}

/* ── ≥ 810px：四列 + 维度横排到底部 ───────────────────────────────────── */
@container (min-width: 810px) {
  .lead-card__grid {
    grid-template-areas:
      'identity score verdict actions'
      'dims dims dims dims';
    /* 操作列最窄按「两个判断按钮」算，更窄时里面的按钮自己换行。 */
    grid-template-columns: minmax(220px, 1.3fr) 104px minmax(200px, 1fr) minmax(232px, auto);
  }
}

/* ── ≥ 1180px：五列并排 ───────────────────────────────────────────────── */
@container (min-width: 1180px) {
  .lead-card__grid {
    grid-template-areas: 'identity score verdict dims actions';
    grid-template-columns: minmax(240px, 1.2fr) 104px minmax(280px, 1.3fr) minmax(210px, 1fr) minmax(232px, auto);
  }
  .lead-dims {
    display: block;
    padding-top: 0;
    border-top: 0;
  }
  .lead-dims__list {
    display: grid;
    gap: 1px;
    margin-top: 4px;
  }
  .lead-dims__row {
    flex: initial;
  }
  .lead-dims__score {
    min-width: 0;
    margin-left: 0;
  }
  .lead-dims__bar {
    flex: 1 1 40px;
    max-width: 96px;
    margin-left: auto;
  }
}
</style>
