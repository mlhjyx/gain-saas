<script lang="ts" setup>
import { computed } from 'vue';

import type { DiscoveryQueryLoss } from '#/api/gainos';
import { $t } from '#/locales';

const props = defineProps<{ queryLoss?: DiscoveryQueryLoss | null }>();

const ROUTING_REASONS = new Set([
  'SOURCE_DISABLED',
  'SOURCE_HINT_EXCLUDED',
  'SOURCE_HINT_INVALID',
  'SOURCE_LINEAGE_UNAVAILABLE',
  'SOURCE_UNKNOWN',
]);

const SOURCE_LABELS: Record<string, string> = {
  b2b_company_person: 'b2bCompanyPerson',
  company_registry: 'companyRegistry',
  industry_data: 'industryData',
  openfda: 'openFda',
  public_intelligence: 'publicIntelligence',
  public_web: 'publicWeb',
  ted: 'ted',
  trade_data: 'tradeData',
};

function positiveCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function reasonCounts(counts?: Record<string, number>): Array<[string, number]> {
  return Object.entries(counts ?? {}).filter(([, count]) => positiveCount(count) > 0);
}

const abandoned = computed(() => positiveCount(props.queryLoss?.abandonedQueries));
const sources = computed(() => {
  const rows = props.queryLoss?.bySource;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (!row || typeof row.sourceClass !== 'string') return [];
    const dropped = positiveCount(row.rateLimitDeferrals?.dropped);
    const recovered = positiveCount(row.rateLimitDeferrals?.recovered);
    const requeued = reasonCounts(row.rateLimitDeferrals?.requeued)
      .reduce((total, [, count]) => total + count, 0);
    const skipped = reasonCounts(row.skipped);
    const groups = [
      { kind: 'abandoned', reasons: reasonCounts(row.abandoned) },
      {
        kind: 'skipped',
        reasons: skipped.filter(([code]) =>
          !ROUTING_REASONS.has(code) && !(code === 'RATE_LIMIT_DROPPED' && dropped > 0),
        ),
      },
      { kind: 'zeroYield', reasons: reasonCounts(row.zeroYield) },
      { kind: 'routing', reasons: skipped.filter(([code]) => ROUTING_REASONS.has(code)) },
    ].filter(({ reasons }) => reasons.length > 0);
    if (groups.length === 0 && !requeued && !recovered && !dropped) return [];
    return [{
      key: JSON.stringify([row.sourceClass, row.providerKey]),
      sourceClass: row.sourceClass,
      providerKey: row.providerKey,
      groups,
      requeued,
      recovered,
      dropped,
    }];
  });
});

function sourceClassLabel(sourceClass: string): string {
  const label = SOURCE_LABELS[sourceClass];
  return label ? $t(`gainos.findBuyers.querySource.${label}`) : sourceClass;
}

function providerLabel(providerKey: string): string {
  const key = `gainos.runs.traceSource.${providerKey}`;
  const label = $t(key);
  return label === key ? providerKey : label;
}

function reasonLabel(code: string): string {
  const key = ROUTING_REASONS.has(code) || code === 'LEASE_STOP'
    ? `gainos.runs.traceRejectReason.${code}`
    : `gainos.runs.queryLoss.reasons.${code}`;
  const label = $t(key);
  return label === key ? $t('gainos.runs.traceReasonUnknown') : label;
}
</script>

<template>
  <details
    v-if="abandoned || sources.length"
    class="query-loss"
    :class="{ 'query-loss--unfinished': abandoned > 0 }"
    data-gs="discovery-query-loss"
  >
    <summary>
      {{ abandoned
        ? $t('gainos.runs.queryLoss.unfinished', { count: abandoned })
        : $t('gainos.runs.queryLoss.details') }}
    </summary>
    <ul v-if="sources.length" class="query-loss__sources">
      <li v-for="source in sources" :key="source.key" class="query-loss__source">
        <p>
          <strong>{{ source.providerKey ? providerLabel(source.providerKey) : sourceClassLabel(source.sourceClass) }}</strong>
          <small>{{ source.providerKey ? sourceClassLabel(source.sourceClass) : $t('gainos.runs.queryLoss.queryLevel') }}</small>
        </p>
        <dl v-if="source.groups.length">
          <div v-for="group in source.groups" :key="group.kind">
            <dt>{{ $t(`gainos.runs.queryLoss.${group.kind}`) }}</dt>
            <dd>
              <ul>
                <li v-for="[code, count] in group.reasons" :key="code">
                  {{ $t('gainos.runs.queryLoss.reasonCount', { reason: reasonLabel(code), count }) }}
                  <code>{{ code }}</code>
                </li>
              </ul>
            </dd>
          </div>
        </dl>
        <p v-if="source.requeued || source.recovered || source.dropped" class="query-loss__deferrals">
          {{ $t('gainos.runs.queryLoss.deferrals', {
            requeued: source.requeued,
            recovered: source.recovered,
            dropped: source.dropped,
          }) }}
        </p>
      </li>
    </ul>
    <p v-else class="query-loss__deferrals">{{ $t('gainos.runs.queryLoss.noBreakdown') }}</p>
  </details>
</template>

<style scoped>
.query-loss {
  min-width: 0;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface);
  overflow-wrap: anywhere;
  font-size: 13px;
}

.query-loss > summary {
  min-height: 40px;
  padding: 10px 12px;
  border-radius: inherit;
  color: var(--gs-fg);
  font-weight: 600;
  cursor: pointer;
}

.query-loss--unfinished > summary {
  color: var(--gs-warn);
  background: var(--gs-warn-bg);
}

.query-loss[open] > summary { border-bottom: 1px solid var(--gs-border); }
.query-loss ul, .query-loss dl, .query-loss dd { margin: 0; padding: 0; list-style: none; }
.query-loss > .query-loss__sources { padding: 0 12px; }
.query-loss__source { padding: 10px 0; }
.query-loss__source + .query-loss__source { border-top: 1px solid var(--gs-border); }
.query-loss__source p { margin: 0; }
.query-loss__source small, .query-loss code {
  margin-inline-start: 6px;
  color: var(--gs-fg-muted);
  font-size: 11px;
}
.query-loss dl > div { margin-top: 6px; }
.query-loss dt { color: var(--gs-fg-muted); font-size: 12px; }
.query-loss dd { color: var(--gs-fg); }
.query-loss .query-loss__deferrals { margin-top: 6px; color: var(--gs-fg-muted); }
.query-loss > .query-loss__deferrals { padding: 0 12px 10px; }
</style>
