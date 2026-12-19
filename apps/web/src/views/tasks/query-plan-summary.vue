<script lang="ts" setup>
import type { ConfirmationProjection, ConfirmationReceipt, ConfirmationSummary, QueryPlan } from '#/api/gainos';

import { computed } from 'vue';

import { Alert, Button } from 'ant-design-vue';
import { BUYER_ROLE_CODES, formatDateTime } from '@gain-saas/shared';

import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { $t } from '#/locales';
import { regionName } from '#/utils/region-name';
import { preferences } from '@vben/preferences';

import ErrorNotice from '#/components/error-notice.vue';

import { differences, dispatchFailure, planActionError, sourceName } from './plan-action-error';

const props = defineProps<{
  plan?: QueryPlan;
  previewOnly?: boolean;
  managed?: boolean;
  review?: ConfirmationProjection | null;
  receipt?: ConfirmationReceipt | null;
  failure?: unknown;
  checking?: boolean;
  confirming?: boolean;
  canConfirm?: boolean;
  confirmationUnknown?: boolean;
}>();
const emit = defineEmits<{ confirm: []; refresh: [] }>();

const current = computed(() => props.review?.currentConfirmation);
const confirmedDiff = computed(() => differences(current.value));
const notice = computed(() => props.failure ? planActionError(props.failure, 'confirm') : null);
const key = 'gainosBuyerJourney.sourcing.managed';
const scopes = computed(() => {
  const entries: Array<{ id: string; summary: ConfirmationSummary; version: number }> = [];
  if (current.value?.summary && current.value.confirmedVersion !== undefined) {
    entries.push({ id: 'confirmedScope', summary: current.value.summary, version: current.value.confirmedVersion });
  }
  if (props.review?.summary && (props.canConfirm || !entries.length)) {
    entries.push({ id: 'proposedScope', summary: props.review.summary, version: props.review.planVersion });
  }
  return entries;
});

function scopeRows(scope: ConfirmationSummary) {
  const unknown = $t('gainosBuyerJourney.sourcing.confirmation.unknown');
  const unrestricted = $t('gainosBuyerJourney.sourcing.confirmation.unrestricted');
  const roles = scope.buyerRoleLimit?.map((role) =>
    BUYER_ROLE_CODES.some((code) => code === role) ? $t(`gainos.threeLayer.role.${role}`) : role);
  return [
    ['seller', scope.sellerCompanyId],
    ['products', scope.confirmedProducts.join(' · ') || unrestricted],
    ['markets', localized(scope.markets) || unknown],
    ['roles', roles ? roles.join(' · ') || unknown : unrestricted],
    ['sources', scope.sources.map(sourceName).join(' · ') || unknown],
    ['queries', scope.queryCount],
    ['rules', scope.ruleCount],
    ['exclusions', scope.exclusionCount],
    ['volume', scope.estimatedVolume ?? unknown],
    ['cost', scope.estimatedCostCents === null ? unknown : new Intl.NumberFormat(preferences.app.locale, {
      style: 'currency', currency: 'USD', currencyDisplay: 'code',
    }).format(scope.estimatedCostCents / 100)],
  ];
}

const SOURCES: Record<string, string> = {
  b2b_company_person: 'b2bCompanyPerson',
  company_registry: 'companyRegistry',
  industry_data: 'industryData',
  openfda: 'openFda',
  public_intelligence: 'publicIntelligence',
  public_web: 'publicWeb',
  ted: 'ted',
  trade_data: 'tradeData',
};
const MARKET_FIELDS = ['country', 'region', 'area_name'];
const FILTERS: Record<string, string> = { area_name: 'area', country: 'country', industry: 'industry', region: 'region', sub_industry: 'subIndustry' };
const INTERNAL_CODE = /(^|[^A-Za-z0-9])[a-z]+(?:_[a-z0-9]+)+(?![A-Za-z0-9])|\b[A-Z][A-Z_]{2,}\b/;

function textList(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  return values
    .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
    .map((value) => value.trim());
}

function localized(values: string[]): string {
  return values.map(regionName).join(' · ');
}

function filterItems(filters: Record<string, unknown>) {
  const items = Object.entries(FILTERS).flatMap(([key, label]) => {
    const values = textList(filters[key]);
    if (!values.length) return [];
    return [{ label: $t(`gainos.findBuyers.queryFilter.${label}`), value: MARKET_FIELDS.includes(key) ? localized(values) : values.join(' · ') }];
  });
  const trade = String(filters.trade_side ?? '');
  if (['manufacturer', 'distributor', 'buyer'].includes(trade)) {
    items.push({ label: $t('gainos.findBuyers.queryFilter.tradeSide'), value: $t(`gainos.findBuyers.tradeSide.${trade}`) });
  }
  return items;
}

function splitRationale(value: unknown) {
  const notes: string[] = [];
  const technical: string[] = [];
  if (typeof value !== 'string') return { notes, technical };
  for (const raw of value.replace(/\[(?:source_filter|hypothesis_preview)\]/gi, '').split(/[;；。\n]/)) {
    const line = raw.trim();
    if (!line) continue;
    const warning = /^icp_fit_warning\s*[:：]\s*(.+)$/i.exec(line)?.[1];
    if (warning && !/[a-z]+(?:_[a-z0-9]+)+/.test(warning)) {
      notes.push(`${$t('gainos.findBuyers.noteWarning')}：${warning}`);
    } else if (INTERNAL_CODE.test(line)) {
      technical.push(line);
    } else {
      notes.push(line);
    }
  }
  return { notes, technical };
}

const queries = computed(() => (Array.isArray(props.plan?.queries) ? props.plan.queries : []));
const isHypothesisPreview = computed(
  () =>
    Boolean(props.previewOnly) ||
    queries.value.some(
      (q) => typeof q.rationale === 'string' && q.rationale.includes('[hypothesis_preview]'),
    ),
);
const groups = computed(() => {
  const grouped = new Map<string, Array<{
    filters: ReturnType<typeof filterItems>;
    keywords: string[];
    priority: string;
    rationale: ReturnType<typeof splitRationale>;
  }>>();
  for (const query of queries.value) {
    const source = SOURCES[String(query.source_class ?? '')] ?? 'other';
    const group = grouped.get(source) ?? [];
    group.push({
      filters: filterItems((query.filters ?? {}) as Record<string, unknown>),
      keywords: textList(query.keywords),
      priority: typeof query.priority === 'number' ? String(query.priority) : '',
      rationale: splitRationale(query.rationale),
    });
    grouped.set(source, group);
  }
  return [...grouped.entries()];
});
const markets = computed(() => [...new Set(queries.value.flatMap((query) => {
  const filters = (query.filters ?? {}) as Record<string, unknown>;
  return MARKET_FIELDS.flatMap((key) => textList(filters[key]).map(regionName));
}))].join(' · '));
const state = computed(() => {
  const status = props.plan?.status;
  if (status === 'READY') return { label: $t('gainos.findBuyers.planStatus.READY'), tone: 'info' } as const;
  if (status === 'EXECUTED') return { label: $t('gainos.findBuyers.planStatus.EXECUTED'), tone: 'success' } as const;
  if (status === 'DRAFT') return { label: $t('gainos.findBuyers.planStatus.DRAFT'), tone: 'warning' } as const;
  return { label: $t('gainosBuyerJourney.sourcing.unknownStatus'), tone: 'neutral' } as const;
});
</script>

<template>
  <article v-if="managed" class="plan-summary" data-gs="managed-confirmation-summary">
    <p v-if="checking" role="status">{{ $t(`${key}.checking`) }}</p>
    <ErrorNotice v-if="notice" v-bind="notice" />
    <p v-if="current" data-gs="managed-confirmation-state" role="status">
      {{ $t(`${key}.state.${current.state}`) }}
      <template v-if="current.availability"> · {{ $t(`${key}.availability.${current.availability}`) }}</template>
    </p>
    <p v-if="current?.invalidationReason">{{ dispatchFailure({ dispatchError: current.invalidationReason }).title }}</p>
    <p v-if="review && !current && !notice" role="status">{{ $t(`${key}.previewUnavailable`) }}</p>
    <p v-if="review?.canExecute && !review.canConfirm && current?.state !== 'VALID'" role="status">
      {{ $t(`${key}.awaitColleague`) }}
    </p>
    <p v-if="current?.confirmedAt">{{ formatDateTime(current.confirmedAt) }}</p>
    <p v-if="confirmedDiff" data-gs="managed-confirmation-difference">{{ confirmedDiff }}</p>
    <p v-if="current?.sourceDegradations?.length" data-gs="managed-confirmation-degradations">
      {{ $t(`${key}.degradations`, { values: current.sourceDegradations.map(sourceName).join(' · ') }) }}
    </p>
    <section v-for="scope in scopes" :key="scope.id" :data-gs="scope.id">
      <h3>{{ $t(`${key}.${scope.id}`) }} · {{ $t('gainos.findBuyers.version', { version: scope.version }) }}</h3>
      <dl class="plan-summary-data">
        <div v-for="[field, value] in scopeRows(scope.summary)" :key="field">
          <dt>{{ $t(`${key}.fields.${field}`) }}</dt><dd>{{ value }}</dd>
        </div>
      </dl>
      <p v-if="scope.summary.estimatedCostCents !== null">{{ $t('gainosBuyerJourney.sourcing.confirmation.costNote') }}</p>
    </section>
    <details v-if="receipt" data-gs="managed-confirmation-receipt">
      <summary>{{ $t(`${key}.ownReceipt`) }} · {{ formatDateTime(receipt.confirmedAt) }} ·
        {{ $t('gainos.findBuyers.version', { version: receipt.confirmedVersion }) }}</summary>
      <dl class="plan-summary-data">
        <div v-for="[field, value] in scopeRows(receipt.summary)" :key="field">
          <dt>{{ $t(`${key}.fields.${field}`) }}</dt><dd>{{ value }}</dd>
        </div>
      </dl>
    </details>
    <p v-if="confirmationUnknown && notice?.code !== 'confirmationUnknown'" role="status">{{ $t(`${key}.confirmationUnknown`) }}</p>
    <div class="plan-summary-head">
      <Button v-if="canConfirm" :disabled="checking" :loading="confirming"
        type="primary" data-gs="managed-confirmation-action" @click="emit('confirm')">
        {{ $t(review?.status === 'DRAFT' ? 'gainos.findBuyers.confirmPlan' : `${key}.reconfirm`) }}
      </Button>
      <Button :disabled="checking || confirming" data-gs="managed-confirmation-check"
        @click="emit('refresh')">{{ $t(`${key}.checkStatus`) }}</Button>
    </div>
  </article>
  <article v-else-if="plan" class="plan-summary">
    <header class="plan-summary-head">
      <div>
        <h3>{{ $t('gainos.findBuyers.version', { version: plan.version }) }}</h3>
        <p v-if="plan.createdAt">{{ formatDateTime(plan.createdAt) }}</p>
      </div>
      <GsTag :tone="isHypothesisPreview ? 'info' : state.tone">
        {{ isHypothesisPreview ? $t('gainos.findBuyers.planPreviewBadge') : state.label }}
      </GsTag>
    </header>
    <Alert
      v-if="isHypothesisPreview"
      :description="$t('gainos.findBuyers.planPreviewBannerDesc')"
      :message="$t('gainos.findBuyers.previewNoSaveNoSend')"
      data-gs="query-plan-preview-banner"
      show-icon
      type="info"
    />
    <p>{{ $t('gainos.findBuyers.planLead', { channels: groups.length, queries: queries.length }) }}</p>
    <dl class="plan-summary-data">
      <div>
        <dt>{{ $t('gainosBuyerJourney.sourcing.planFilters') }}</dt>
        <dd data-gs="plan-market-scope">{{ markets || $t('gainosBuyerJourney.sourcing.planFiltersUnknown') }}</dd>
      </div>
      <div v-if="typeof plan.estimatedVolume === 'number'">
        <dt>{{ $t('gainos.findBuyers.planEstimated', { count: plan.estimatedVolume }) }}</dt>
      </div>
    </dl>
    <details v-for="[source, group] in groups" :key="source" class="plan-source">
      <summary>
        <strong>{{ $t(`gainos.findBuyers.querySource.${source}`) }}</strong>
        <span>{{ $t('gainos.findBuyers.planSearchCount', { count: group.length }) }}</span>
      </summary>
      <ol class="plan-queries">
        <li v-for="(query, index) in group" :key="index">
          <p v-if="query.priority">{{ $t('gainos.findBuyers.planPriority', { priority: query.priority }) }}</p>
          <p v-if="query.keywords.length"><strong>{{ query.keywords.join(' · ') }}</strong></p>
          <dl v-if="query.filters.length" class="plan-summary-data">
            <div v-for="entry in query.filters" :key="entry.label">
              <dt>{{ entry.label }}</dt><dd>{{ entry.value }}</dd>
            </div>
          </dl>
          <ul v-if="query.rationale.notes.length">
            <li v-for="(note, i) in query.rationale.notes" :key="i">{{ note }}</li>
          </ul>
          <details v-if="query.rationale.technical.length">
            <summary>{{ $t('gainos.findBuyers.technicalDetails') }}</summary>
            <ul><li v-for="(note, i) in query.rationale.technical" :key="i">{{ note }}</li></ul>
          </details>
        </li>
      </ol>
    </details>
    <details v-if="queries.length">
      <summary>{{ $t('gainos.findBuyers.planRaw') }}</summary>
      <pre>{{ JSON.stringify(queries, null, 2) }}</pre>
    </details>
  </article>
</template>

<style scoped>
.plan-summary { display: grid; gap: 12px; overflow-wrap: anywhere; }
.plan-summary-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.plan-summary h3 { margin: 0; font-size: 16px; font-weight: 600; }
.plan-summary p { margin: 0; color: var(--gs-fg-muted); }
.plan-summary-data { display: grid; gap: 6px; margin: 0; }
.plan-summary-data div { display: flex; flex-wrap: wrap; gap: 4px 10px; }
.plan-summary-data dt { color: var(--gs-fg-muted); }
.plan-summary-data dd { margin: 0; font-weight: 500; }
.plan-source { padding: 8px 12px; border: 1px solid var(--gs-border); border-radius: 8px; }
.plan-summary summary { padding: 4px 0; cursor: pointer; color: var(--gs-accent-fg); }
.plan-source summary span { margin-inline-start: 8px; color: var(--gs-fg-muted); font-size: 12px; }
.plan-queries { display: grid; gap: 10px; margin: 8px 0 0; padding-inline-start: 20px; }
.plan-queries > li { padding: 6px 0; }
.plan-queries > li + li { border-top: 1px solid var(--gs-divider); }
.plan-summary pre { overflow: auto; max-height: 240px; margin: 8px 0 0; padding: 10px; background: var(--gs-surface-2); font-size: 12px; }
</style>
