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

import { buildConfirmationProductRequirementsView } from './confirmation-product-requirements';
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
  const products = scope.confirmedProducts.map(product => confirmedProductName(product) ?? unknown);
  const roles = Array.isArray(scope.buyerRoleLimit) ? scope.buyerRoleLimit.map((role) => {
    if (typeof role !== 'string' || !role || privateText(role)) return unknown;
    if (BUYER_ROLE_CODES.some(code => code === role)) return $t(`gainos.threeLayer.role.${role}`);
    const raw = role === role.trim() ? role : JSON.stringify(role);
    return `${raw} · ${$t('gainos.companies.statusReview')}`;
  }) : [];
  return [
    ['seller', scope.sellerCompanyId],
    ['products', products.length ? products.join(' · ') : unrestricted],
    ['markets', localized(scope.markets) || unknown],
    ['roles', scope.buyerRoleLimit === null ? unrestricted : roles.join(' · ') || unknown],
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

function scopeProductRequirements(scope: ConfirmationSummary) {
  return buildConfirmationProductRequirementsView(
    scope.productRequirements,
    confirmedProductName,
    $t('gainosBuyerJourney.sourcing.confirmation.unknown'),
  );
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
// Only these producer tags introduce user-facing rationale. Untagged legacy prose is business text.
const BUSINESS_TAGS = new Set([
  'coverage_ledger', 'history_unavailable', 'hypothesis_preview', 'icp_fit_warning',
  'market_coverage', 'naics_refine', 'product_language', 'source_filter',
]);
const INTERNAL_FIELD = /\b(?:trace_?id|token|debug|api_?key|request_?id|discovery_cheap_first|icp_seed_gap)\s*[:：=]|\b(?:plan|source|query|discovery|icp)_[a-z0-9_]+\b|^\[?\s*\{\s*"/i;
const STATUS_FIELD = /^(?:event|error|code)\s*[:：=]\s*(?:[a-z0-9_]+_)?(?:failed|error|timeout)$/i;
const WARNING_PREFIX = /^icp_fit_warning\s*[:：]\s*/i;

// A local number can also be a set of dimensions. In a confirmed product
// field, match the entire value. In free text, check each occurrence.
const LOCAL_PHONE = /(?<![\w.-])(?:1[3-9]\d{9}|\(?\d{3}\)?[ .-]\d{3,4}[ .-]\d{4})(?!\w)/u;

function explicitContact(text: string): boolean {
  if (/@\s*[\w.-]+\.[a-z]{2,}\b|https?:\/\/|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i.test(text)) return true;
  // A dialling prefix can be separated from the country code. Neither a
  // product suffix nor a signed range with a unit is a dialling prefix.
  if (/(?<![a-z\d+])\+\s*[1-9](?:\d{7,14}|\d{0,2}[ (.-]+(?:\d[ ().-]*){6,12}\d)(?:(?:x|ext\.?)[\s-]*\d+)?(?![a-z\d°])/i.test(text)) return true;
  // A labelled phone number can have exactly the same grouping as a tariff code.
  if (/(?:\b(?:tel|call|whatsapp)\b|联系方式|(?:联系|客服|销售)(?:手机|电话)|(?:\b(?:mobile|phone)\b|手机|电话)\s*:)[:\s.-]*\(?(?:\d[ ().-]*){7,}/i.test(text)) return true;
  if (/联系[:\s.-]*\(?(?:\d[ ().-]*){9,}/u.test(text)) return true;

  // Only ambiguous product labels need tariff filtering. Inspect any digits after the code.
  const tariffCode = /\b\d{4}\.\d{2}(?:\.\d{2,4}){0,2}\b/gu;
  if (/(?<![\p{L}\p{N}])(?:mobile|phone)[:\s.-]*\(?(?:\d[ ().-]*){9,}/iu.test(text.replace(tariffCode, ' '))) return true;
  for (const match of text.matchAll(/(?:手机|电话)[\s.-]*(\(?\d[\d ().-]*)/gu)) {
    const suffix = text.slice((match.index ?? 0) + match[0].trimEnd().length);
    if (/^[a-z°]/i.test(suffix) && !/^(?:x|ext\.?)[\s-]*\d+/i.test(suffix)) continue;
    const raw = match[1]!.trim();
    const number = raw.replace(tariffCode, '').trim();
    // After a compound name, a sequence of numbers alone may be a specification.
    // Look for a local phone layout or an area code and subscriber number.
    if (number === raw && /\p{L}$/u.test(text.slice(0, match.index)) &&
        !LOCAL_PHONE.test(raw) && !/^\(?\d{2,4}[) .-]+\d{7,8}$/u.test(raw)) continue;
    if (number.replace(/\D/gu, '').length >= 9) return true;
  }
  return false;
}

function confirmedProductName(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return;
  const text = value.normalize('NFKC').trim();
  if (explicitContact(text) || LOCAL_PHONE.exec(text)?.[0] === text || /^@[a-z][\w.-]*$/i.test(text)) return;
  return value;
}

function privateText(value: string): boolean {
  const text = value.normalize('NFKC');
  return explicitContact(text) || LOCAL_PHONE.test(text) || /(?:^|\s)@[a-z]\w+/i.test(text);
}

function displayText(text: string): boolean {
  if (text.includes('_') && (Object.hasOwn(SOURCES, text) || BUSINESS_TAGS.has(text) ||
    text === 'buyer_roles' || text === 'bandit_allocator')) return false;
  return !INTERNAL_FIELD.test(text) && !STATUS_FIELD.test(text) && !privateText(text);
}

function textList(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  return values
    .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
    .map((value) => value.trim())
    .filter(displayText);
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

function rationaleNotes(value: unknown): string[] {
  const notes: string[] = [];
  if (typeof value !== 'string') return notes;
  let allocator: 'unknown' | 'rows' | undefined;
  for (const raw of value.split(/[;；。\n]|(?=\[(?:[a-z]+(?:_[a-z][a-z0-9]*)+|cheap-first shadow)\])/i)) {
    let line = raw.trim();
    const tag = /^\[([a-z]+(?:_[a-z][a-z0-9]*)+|cheap-first shadow)\]\s*/i.exec(line);
    const field = tag?.[1]?.toLowerCase();
    if (tag && field) {
      // Keep unrecognized diagnostic blocks private until the next marker.
      allocator = field === 'bandit_allocator' ? 'unknown' : undefined;
      if (!BUSINESS_TAGS.has(field)) continue;
      line = line.slice(tag[0].length);
    }
    // The current producer emits a header and one quota row per source.
    // Buyer warnings follow the last row without a new tag.
    if (WARNING_PREFIX.test(line)) allocator = undefined;
    if (allocator === 'unknown') {
      if (/^Thompson Sampling 源收益 Bandit 配额/u.test(line)) allocator = 'rows';
      continue;
    }
    if (allocator === 'rows') {
      if (!line || /^- .+[:：]\s*配额\s*\d+\/\d+/u.test(line)) continue;
      allocator = undefined;
    }
    if (field === 'history_unavailable') line = line.replace(/\s+(?:source_yield|query_coverage)(?:,\s*(?:source_yield|query_coverage))*$/u, '');
    if (field === 'source_filter') line = line.replace(/^(已移出\s*\d+\s*条规划查询)[:：].*$/, '$1');
    const isWarning = field === 'icp_fit_warning' || WARNING_PREFIX.test(line);
    line = line.replace(WARNING_PREFIX, '').trim();
    if (!line || !displayText(line)) continue;
    if (/^(?:已识别的买家角色暂缺专属检索方向|未识别贸易侧)/u.test(line)) {
      line = line.replace(/(?<=未识别贸易侧「)[a-z_]+(?=」)|\b[a-z]+(?:_[a-z]+)+\b/gu, (role) => {
        for (const prefix of ['gainos.threeLayer.role', 'gainos.leads.buyerVerification.roles']) {
          const key = `${prefix}.${role}`;
          const label = $t(key);
          if (label !== key) return label;
        }
        return role;
      });
    }
    notes.push(isWarning ? `${$t('gainos.findBuyers.noteWarning')}：${line}` : line);
  }
  return notes;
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
    notes: string[];
  }>>();
  for (const query of queries.value) {
    const source = SOURCES[String(query.source_class ?? '')] ?? 'other';
    const group = grouped.get(source) ?? [];
    group.push({
      filters: filterItems((query.filters ?? {}) as Record<string, unknown>),
      keywords: textList(query.keywords),
      priority: typeof query.priority === 'number' ? String(query.priority) : '',
      notes: rationaleNotes(query.rationale),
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
        <div v-if="scopeProductRequirements(scope.summary).state === 'invalid'" data-gs="confirmation-product-requirements-invalid">
          <dt>{{ $t(`${key}.fields.productRequirements`) }}</dt>
          <dd>{{ $t('gainosBuyerJourney.sourcing.confirmation.unknown') }}</dd>
        </div>
      </dl>
      <div
        v-if="scopeProductRequirements(scope.summary).state === 'present'"
        class="mt-2 grid gap-1.5 border-t border-[var(--gs-divider)] pt-2"
        data-gs="confirmation-product-requirements"
      >
        <p class="text-xs font-semibold text-[var(--gs-fg-muted)]">{{ $t(`${key}.fields.productRequirements`) }}</p>
        <ul class="m-0 grid list-none gap-2 p-0">
          <li
            v-for="item in scopeProductRequirements(scope.summary).items"
            :key="item.offeringId"
            class="grid gap-1 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-2.5 py-2"
            data-gs="confirmation-product-requirement-item"
          >
            <strong>{{ item.productName }}</strong>
            <dl class="plan-summary-data">
              <div>
                <dt>{{ $t(`${key}.fields.targetCategory`) }}</dt>
                <dd>{{ item.targetCategory }}</dd>
              </div>
              <div v-if="item.representativeModel">
                <dt>{{ $t(`${key}.fields.representativeModel`) }}</dt>
                <dd>{{ item.representativeModel }}</dd>
              </div>
              <div v-if="item.acceptableAlternatives.length">
                <dt>{{ $t(`${key}.fields.acceptableAlternatives`) }}</dt>
                <dd>{{ item.acceptableAlternatives.join(' · ') }}</dd>
              </div>
              <div v-if="item.mustHave.length">
                <dt>{{ $t(`${key}.fields.mustHave`) }}</dt>
                <dd>{{ item.mustHave.join(' · ') }}</dd>
              </div>
              <div v-if="item.verifyLater.length">
                <dt>{{ $t(`${key}.fields.verifyLater`) }}</dt>
                <dd>{{ item.verifyLater.join(' · ') }}</dd>
              </div>
            </dl>
          </li>
        </ul>
      </div>
      <p v-if="scope.summary.estimatedCostCents !== null">{{ $t('gainosBuyerJourney.sourcing.confirmation.costNote') }}</p>
    </section>
    <details v-if="receipt" data-gs="managed-confirmation-receipt">
      <summary>{{ $t(`${key}.ownReceipt`) }} · {{ formatDateTime(receipt.confirmedAt) }} ·
        {{ $t('gainos.findBuyers.version', { version: receipt.confirmedVersion }) }}</summary>
      <dl class="plan-summary-data">
        <div v-for="[field, value] in scopeRows(receipt.summary)" :key="field">
          <dt>{{ $t(`${key}.fields.${field}`) }}</dt><dd>{{ value }}</dd>
        </div>
        <div v-if="scopeProductRequirements(receipt.summary).state === 'invalid'" data-gs="confirmation-product-requirements-invalid">
          <dt>{{ $t(`${key}.fields.productRequirements`) }}</dt>
          <dd>{{ $t('gainosBuyerJourney.sourcing.confirmation.unknown') }}</dd>
        </div>
      </dl>
      <div
        v-if="scopeProductRequirements(receipt.summary).state === 'present'"
        class="mt-2 grid gap-1.5 border-t border-[var(--gs-divider)] pt-2"
        data-gs="confirmation-product-requirements"
      >
        <p class="text-xs font-semibold text-[var(--gs-fg-muted)]">{{ $t(`${key}.fields.productRequirements`) }}</p>
        <ul class="m-0 grid list-none gap-2 p-0">
          <li
            v-for="item in scopeProductRequirements(receipt.summary).items"
            :key="item.offeringId"
            class="grid gap-1 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-2.5 py-2"
            data-gs="confirmation-product-requirement-item"
          >
            <strong>{{ item.productName }}</strong>
            <dl class="plan-summary-data">
              <div>
                <dt>{{ $t(`${key}.fields.targetCategory`) }}</dt>
                <dd>{{ item.targetCategory }}</dd>
              </div>
              <div v-if="item.representativeModel">
                <dt>{{ $t(`${key}.fields.representativeModel`) }}</dt>
                <dd>{{ item.representativeModel }}</dd>
              </div>
              <div v-if="item.acceptableAlternatives.length">
                <dt>{{ $t(`${key}.fields.acceptableAlternatives`) }}</dt>
                <dd>{{ item.acceptableAlternatives.join(' · ') }}</dd>
              </div>
              <div v-if="item.mustHave.length">
                <dt>{{ $t(`${key}.fields.mustHave`) }}</dt>
                <dd>{{ item.mustHave.join(' · ') }}</dd>
              </div>
              <div v-if="item.verifyLater.length">
                <dt>{{ $t(`${key}.fields.verifyLater`) }}</dt>
                <dd>{{ item.verifyLater.join(' · ') }}</dd>
              </div>
            </dl>
          </li>
        </ul>
      </div>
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
          <ul v-if="query.notes.length">
            <li v-for="(note, i) in query.notes" :key="i">{{ note }}</li>
          </ul>
        </li>
      </ol>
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
</style>
