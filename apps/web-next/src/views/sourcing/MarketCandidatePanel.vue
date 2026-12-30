<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { UiButton, UiDialog } from '@/components/ui';
import { useMarketWorkflow } from '@/domains/sourcing/market-workflow';
import { formatDateTime } from '@/utils/format';
import MarketCandidateItem from './MarketCandidateItem.vue';

const props = defineProps<{ companyId: string }>();
const emit = defineEmits<{ select: [code: string] }>();
const { t } = useI18n();
const {
  busy, error, showCatalog, readDenied, writeDenied, reviewDenied, volatile, selected, preview, generation, pending,
  prepared, finished, canWrite, canReview, saved, retry, previewUnknown, history, cursor, historical,
  prepare, execute, lookup, runPreview, refresh, loadHistory, inspect, current, feedback,
} = useMarketWorkflow(props.companyId);
const doc = computed(() => selected.value?.document);
const sources = computed(() => doc.value?.basisSnapshot.sources ?? []);
const sourceKeys = computed(() => sources.value.map(s => s.key));
const availability = computed(() => new Map(selected.value?.basisAvailability.map(s => [s.key, s.status])));
const pendingDispatch = computed(() => pending.value?.attempted && (!generation.value || generation.value.phase === 'PREPARED'));
const confirmation = ref<'preview' | 'execute' | 'prepare'>();
const confirming = computed({ get: () => !!confirmation.value, set: (open) => { if (!open) confirmation.value = undefined; } });
function confirm() {
  const operation = confirmation.value;
  confirmation.value = undefined;
  if (operation === 'preview') void runPreview();
  if (operation === 'execute') void execute();
  if (operation === 'prepare') void prepare();
}
</script>

<template>
  <div class="min-w-0 space-y-3 rounded-lg border border-border-subtle bg-surface p-4 text-xs leading-relaxed text-ink-secondary">
    <p>{{ t('markets.scope') }}</p>
    <div class="flex flex-wrap items-center gap-2">
      <UiButton size="xs" variant="outline" :disabled="!!busy" @click="refresh">{{ t('markets.refresh') }}</UiButton>
      <template v-if="!readDenied">
        <UiButton size="xs" variant="outline" :disabled="!canWrite" @click="confirmation = 'preview'">{{ t('markets.preview') }}</UiButton>
        <UiButton v-if="!pending?.generationId || finished" size="xs" variant="secondary"
          :disabled="!canWrite" @click="finished ? confirmation = 'prepare' : prepare()">
          {{ t(finished ? 'markets.another' : pending ? 'markets.resume' : 'markets.prepare') }}
        </UiButton>
        <UiButton v-if="prepared" size="xs" :disabled="!canWrite" @click="confirmation = 'execute'">{{ t('markets.execute') }}</UiButton>
      </template>
    </div>
    <p v-if="busy" role="status">{{ t(busy === 'preview' || busy === 'execute' ? 'markets.wait' : 'markets.loading') }}</p>
    <p v-if="error" role="alert" class="text-cinnabar-ink">{{ error }}</p>
    <template v-if="!readDenied">
      <div v-if="showCatalog || preview?.requiresApprovedClaimsForExecution" class="flex flex-wrap gap-3">
        <RouterLink v-for="tab in ['claims', 'documents']" :key="tab" class="font-medium text-brand-ink underline"
          :to="{ name: 'workbench-catalog', query: { tab } }">{{ t('markets.' + tab) }}</RouterLink>
      </div>
      <p v-if="volatile" role="alert" class="text-brass-ink">{{ t('markets.volatile') }}</p>
      <p v-if="writeDenied || reviewDenied" class="text-brass-ink">{{ t(writeDenied ? 'markets.noWrite' : 'markets.noReview') }}</p>
      <p v-if="previewUnknown && !busy" role="alert" class="text-brass-ink">{{ t('markets.previewUnknown') }}</p>
      <div v-if="pending?.generationId" class="space-y-2 rounded-md bg-surface-subtle p-3">
        <p v-if="pendingDispatch" class="text-brass-ink">{{ t('markets.RESULT_UNKNOWN') }}</p>
        <template v-else-if="generation">
          <p><strong>{{ t('markets.' + generation.phase) }}</strong> · {{ formatDateTime(generation.updatedAt) }}</p>
          <p v-if="generation.reasonCode && generation.phase !== generation.reasonCode">{{ t('markets.' + generation.reasonCode) }}</p>
        </template>
        <p v-else>{{ t('markets.unchecked') }}</p>
        <div class="flex flex-wrap gap-2">
          <UiButton size="xs" variant="outline" :disabled="!!busy" @click="lookup()">{{ t('markets.query') }}</UiButton>
          <UiButton v-if="!finished && !prepared" size="xs" variant="outline" :disabled="!canWrite" @click="lookup(true)">
            {{ t('markets.recover') }}
          </UiButton>
          <UiButton v-if="generation?.set && generation.set.setId !== doc?.setId && !retry" size="xs"
            variant="outline" :disabled="!!busy" @click="current">{{ t('markets.generated') }}</UiButton>
        </div>
      </div>
      <div v-if="preview" class="space-y-2 rounded-md bg-surface-subtle p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <strong>{{ t('markets.draft') }}</strong>
          <UiButton size="xs" variant="ghost" @click="preview = undefined">{{ t('markets.dismiss') }}</UiButton>
        </div>
        <p>{{ t('markets.counts', preview.basisSummary) }}</p>
        <p v-if="preview.requiresApprovedClaimsForExecution" class="text-brass-ink">{{ t('markets.approval') }}</p>
        <p v-if="!preview.draft.candidates.length">{{ t('markets.empty') }}</p>
        <MarketCandidateItem v-for="(item, i) in preview.draft.candidates" :key="i" :proposal="item.proposal" />
      </div>
      <details v-if="saved" class="space-y-1 [overflow-wrap:anywhere]">
        <summary class="cursor-pointer font-medium text-pine-ink">{{ t('markets.saved', { n: saved.recordedRevision }) }}</summary>
        <p>{{ t('markets.' + saved.action) }} · {{ formatDateTime(saved.createdAt) }}</p>
        <p v-if="saved.reason" class="whitespace-pre-wrap">{{ saved.reason }}</p>
        <p v-for="(value, key) in saved.correction" :key="key">
          {{ t('markets.' + key) }} · {{ (Array.isArray(value) ? value.join(' · ') : value) || t('markets.cleared') }}
        </p>
      </details>
      <div v-if="retry && !busy" class="space-y-2">
        <p role="alert" class="text-brass-ink">{{ t('markets.uncertainFeedback', { n: retry.body.expectedRevision }) }}</p>
        <div class="flex flex-wrap gap-2">
          <UiButton size="xs" variant="outline" @click="current">{{ t('markets.check') }}</UiButton>
          <UiButton size="xs" variant="outline" :disabled="reviewDenied" @click="feedback()">{{ t('markets.retry') }}</UiButton>
        </div>
      </div>
      <p v-if="selected === null">{{ t('markets.noSet') }}</p>
      <template v-if="doc && selected">
        <header class="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3">
          <div>
            <strong class="text-sm text-ink-primary">{{ t(historical ? 'markets.readOnly' : 'markets.latest') }} ·
              {{ t('markets.version', { n: doc.revision }) }}</strong>
            <p>{{ formatDateTime(selected.createdAt) }}</p>
          </div>
          <UiButton size="xs" variant="outline" :disabled="!!busy" @click="loadHistory()">{{ t('markets.history') }}</UiButton>
        </header>
        <div v-if="history.length" class="flex flex-wrap gap-1">
          <UiButton v-for="row in history" :key="row.revision" size="xs" :disabled="!!busy"
            :variant="row.revision === doc.revision ? 'secondary' : 'ghost'" @click="inspect(row)">
            {{ t('markets.version', { n: row.revision }) }} · {{ formatDateTime(row.createdAt) }}
          </UiButton>
          <UiButton v-if="cursor" size="xs" variant="outline" :disabled="!!busy" @click="loadHistory(true)">{{ t('markets.more') }}</UiButton>
        </div>
        <p v-if="historical" class="text-brass-ink">{{ t('markets.historyHint') }}</p>
        <p v-if="selected.basisAvailability.some(s => s.status !== 'CURRENT')" class="text-brass-ink">{{ t('markets.changed') }}</p>
        <details>
          <summary class="cursor-pointer font-medium text-brand-ink">{{ t('markets.sources', { n: sources.length }) }}</summary>
          <p>{{ t('markets.company') }} · {{ t('markets.version', { n: doc.basisSnapshot.company.version }) }}
            · {{ t('markets.' + (availability.get('COMPANY:' + companyId) ?? 'UNKNOWN')) }}</p>
          <ol class="list-decimal space-y-1 py-2 pl-5">
            <li v-for="source in sources" :key="source.key" class="[overflow-wrap:anywhere]">
              {{ t('markets.' + source.kind) }} · {{ t('markets.' + (availability.get(source.key) ?? 'UNKNOWN')) }}
              <span v-if="source.version"> · {{ t('markets.version', { n: source.version }) }}</span>
              <span v-if="source.sourceDate"> · {{ formatDateTime(source.sourceDate) }}</span>
              <span v-if="source.position?.page"> · {{ t('markets.page', { n: source.position.page }) }}</span>
              {{ source.position?.section }}
              <details class="text-ink-muted">
                <summary class="cursor-pointer">{{ t('markets.sourceId') }}</summary>
                <p>{{ source.key }}</p>
                <p v-if="source.position?.seq != null">{{ t('markets.fragment', { n: source.position.seq }) }}</p>
                <p v-if="source.position?.quoteStart != null || source.position?.quoteEnd != null">
                  {{ t('markets.range') }} · {{ source.position?.quoteStart ?? '—' }} – {{ source.position?.quoteEnd ?? '—' }}
                </p>
              </details>
            </li>
          </ol>
        </details>
        <p v-if="!doc.candidates.length">{{ t('markets.empty') }}</p>
        <MarketCandidateItem v-for="candidate in doc.candidates" :key="candidate.candidateId + ':' + doc.revision"
          :proposal="candidate.proposal" :candidate="candidate" :revision="doc.revision" :source-keys="sourceKeys"
          :editable="canReview" :selectable="!historical && !busy && !retry" @select="emit('select', $event)" @feedback="feedback" />
      </template>
    </template>
    <UiDialog v-model:open="confirming" :title="t('markets.' + (confirmation ?? 'prepare'))" :description="t('markets.scope')">
      <p>{{ t('markets.' + (confirmation ?? 'prepare') + 'Hint') }}</p>
      <p v-if="confirmation === 'preview' && previewUnknown" class="mt-2 text-brass-ink">{{ t('markets.previewUnknown') }}</p>
      <p v-if="confirmation && confirmation !== 'prepare'" class="mt-2 font-medium text-brass-ink">{{ t('markets.cost') }}</p>
      <template #footer>
        <UiButton variant="outline" @click="confirming = false">{{ t('markets.cancel') }}</UiButton>
        <UiButton :disabled="!canWrite" @click="confirm">{{ t(confirmation === 'prepare' ? 'markets.another' : 'markets.confirmCost') }}</UiButton>
      </template>
    </UiDialog>
  </div>
</template>
