<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query';
import { computed, defineAsyncComponent, onUnmounted, ref, watch } from 'vue';
import { ensureFeatureLocale } from '@/i18n';
import { useI18n } from 'vue-i18n';
import { catalogApi } from '@/api/domains/catalog';
import { formatDateTime } from '@/utils/format';
import { useReviewedCopies, type ReviewedCopy } from './reviewed-copy';
import { listSocialReviews, reviewSocialEvidence, type SocialEvidence, type SocialReviewRecord } from '@/api/domains/social';
import { queryKeys } from '@/api/query-keys';
import { UiButton, UiDrawer, UiSelect } from '@/components/ui';
import { GainIcon, IridescentBadge } from '@/components/visual';
import { formatError } from '@/utils/api-error';

const open = defineModel<boolean>('open', { default: false });
const props = defineProps<{ companyId: string | null; text: string; reviewOnly: boolean }>();
const emit = defineEmits<{
  insert: [statement: string];
  reviewing: [];
  approved: [id: string];
  replace: [text: string, id?: string];
}>();
const { t } = useI18n();
const offering = ref('company');
const result = ref<SocialEvidence | null>(null);
const { remember, available } = useReviewedCopies();
const generated = ref<ReviewedCopy>();
const history = ref<SocialReviewRecord[] | null>(null);
const recent = computed(() => history.value?.map(row => ({
  row, copy: available(row, props.companyId),
})));
function chooseCopy(text: string, copy?: ReviewedCopy) {
  if (props.reviewOnly || busy.value || !text.trim() || !props.companyId || (copy && copy.companyId !== props.companyId)) return;
  emit('replace', text, copy?.id);
  open.value = false;
}
async function showHistory() {
  if (!props.companyId || busy.value) return;
  const token = ++request;
  busy.value = true;
  message.value = '';
  history.value = null;
  try {
    const rows = await listSocialReviews(props.companyId);
    if (token === request) history.value = rows.filter(row => row.purpose === 'social');
  } catch (err) {
    if (token === request) message.value = formatError(err, t('social.compose.readFailed'));
  } finally {
    if (token === request) busy.value = false;
  }
}
const busy = ref(false);
const message = ref('');
const offerings = useQuery({
  queryKey: computed(() => queryKeys.catalog.offerings(props.companyId ?? '__none__')),
  queryFn: ({ signal }) => catalogApi.listOfferings(props.companyId, signal),
  enabled: computed(() => open.value && Boolean(props.companyId)),
});
const choices = computed(() => [
  { value: 'company', label: t('social.evidence.company') },
  ...(offerings.data.value ?? []).map(item => ({ value: item.id, label: item.name })),
]);
const facts = computed(() => (result.value?.facts ?? []).filter(fact =>
  fact.allowedPurposes.includes('social') && (!fact.offeringId || fact.offeringId === offering.value)));
// Catalog metadata only locates a source. The social review defines which facts are usable.
const DocumentPreviewDrawer = defineAsyncComponent(() => import('../catalog/DocumentPreviewDrawer.vue'));
const preview = ref<{ documentId: string; page: number } | null>(null);
const claims = useQuery({
  queryKey: computed(() => queryKeys.catalog.claims(props.companyId ?? '__none__', 'APPROVED')),
  queryFn: ({ signal }) => catalogApi.listClaims(props.companyId, 'APPROVED', signal),
  enabled: computed(() => open.value && Boolean(props.companyId) &&
    facts.value.some(fact => fact.evidence.some(source => source.documentId))),
});
const sources = computed(() => {
  const result = new Map<string, { documentId: string; page: number }>();
  const byId = new Map((claims.data.value ?? []).map(claim => [claim.id, claim]));
  for (const fact of facts.value) {
    const claim = byId.get(fact.id);
    const source = claim?.documentSource;
    const page = source?.pageNumber ?? source?.pages?.[0];
    if (claim?.status === 'APPROVED' && claim.version === fact.version && source?.status === 'CURRENT' &&
        source.documentId && source.parseRevision && page && fact.evidence.some(item =>
          item.documentId === source.documentId && item.parseRevision === source.parseRevision)) {
      result.set(fact.id, { documentId: source.documentId, page });
    }
  }
  return result;
});
async function showSource(id: string) {
  const token = request;
  try {
    await ensureFeatureLocale('catalog');
    if (token === request) preview.value = sources.value.get(id) ?? null;
  } catch (error) {
    if (token === request) message.value = formatError(error, t('social.compose.readFailed'));
  }
}
let request = 0;
onUnmounted(() => { request++; });
watch(() => props.companyId, () => { offering.value = 'company'; });
watch([() => props.companyId, offering], () => {
  result.value = null;
  generated.value = undefined;
  message.value = '';
});
watch([open, offering, () => props.companyId, () => props.text], () => {
  request++;
  history.value = null;
  preview.value = null;
  busy.value = false;
  message.value = '';
}, { flush: 'sync' });

async function check(review: boolean) {
  const text = props.text.normalize('NFC').trim();
  if (!props.companyId || busy.value || (review && !text) || (!review && props.reviewOnly)) return;
  const token = ++request;
  busy.value = true;
  message.value = '';
  if (review) emit('reviewing');
  history.value = null;
  try {
    const prior = review ? result.value : null;
    const data = await reviewSocialEvidence(props.companyId, {
      offeringIds: offering.value === 'company' ? [] : [offering.value],
      ...(review ? { text } : {}),
      ...(prior ? { expectedCacheKey: prior.cacheKey, expectedEvidenceRevision: prior.evidenceRevision } : {}),
    });
    if (token !== request) return;
    result.value = data;
    const copy = remember(props.companyId, review ? text : data.draft ?? '', data, facts.value);
    generated.value = review ? undefined : copy;
    if (!review) return;
    if (copy) {
      emit('approved', copy.id);
      open.value = false;
    } else {
      message.value = data.review.issues.map(issue => issue.message).join(' ') || t('social.evidence.failed');
    }
  } catch (err) {
    if (token === request) message.value = formatError(err, t('social.evidence.failed'));
  } finally {
    if (token === request) busy.value = false;
  }
}
</script>

<template>
  <UiDrawer v-model:open="open" :title="t('social.evidence.title')" :description="t('social.evidence.description')">
    <p v-if="!companyId" class="text-sm text-ink-secondary">{{ t('social.evidence.noCompany') }}</p>
    <div v-else class="space-y-4 text-sm">
      <p v-if="reviewOnly" class="text-xs text-ink-secondary">{{ t('social.copy.reviewOnly') }}</p>
      <UiSelect v-model="offering" :options="choices" :disabled="busy" class="w-full"
        :aria-label="t('social.evidence.product')" />
      <UiButton v-if="offerings.isError.value" variant="outline" size="sm" @click="offerings.refetch()">
        {{ t('social.evidence.retryProducts') }}
      </UiButton>
      <div class="flex flex-wrap items-center gap-2">
        <UiButton v-if="!reviewOnly" variant="secondary" size="sm" :disabled="busy" @click="check(false)">
          <GainIcon name="aiSpark" :size="14" />
          {{ t('social.evidence.load') }}
        </UiButton>
        <UiButton variant="outline" size="sm" :disabled="busy" @click="showHistory">
          {{ t('social.evidence.history') }}
        </UiButton>
      </div>
      <div v-if="result?.draft && !reviewOnly" class="rounded-xl border border-brand-border/70 bg-brand-tint/30 p-3.5 space-y-2.5">
        <div class="flex items-center gap-2.5">
          <IridescentBadge variant="lavender" icon="aiSpark" :size="32" />
          <h3 class="text-xs font-semibold text-brand-ink">{{ t('social.evidence.generated') }}</h3>
        </div>
        <p class="whitespace-pre-wrap break-words text-sm leading-relaxed text-ink-primary">{{ result.draft }}</p>
        <p class="text-xs text-ink-secondary">{{ t(generated ? 'social.evidence.approved' : 'social.evidence.required') }}</p>
        <UiButton variant="outline" size="xs" :disabled="busy" @click="chooseCopy(result.draft, generated)">
          {{ t('social.evidence.useCopy') }}
        </UiButton>
      </div>
      <div v-if="recent" class="space-y-2">
        <p class="text-xs text-ink-secondary">{{ t('social.evidence.historyScope') }}</p>
        <p v-if="!recent.length">{{ t('social.evidence.noHistory') }}</p>
        <article v-for="{ row, copy } in recent" :key="row.id" class="gs-tray space-y-2 p-3">
          <p class="text-xs">{{ formatDateTime(row.createdAt) }} · {{ t('social.evidence.status.' + row.availabilityStatus) }}</p>
          <p class="break-all text-xs text-ink-muted">{{ row.facts.map(fact => fact.versionedRef).join(', ') }}</p>
          <template v-if="copy">
            <p class="whitespace-pre-wrap break-words">{{ copy.text }}</p>
            <UiButton v-if="!reviewOnly" variant="outline" size="xs" :disabled="busy" @click="chooseCopy(copy.text, copy)">
              {{ t('social.evidence.useCopy') }}
            </UiButton>
          </template>
          <p v-else-if="row.currentlyAvailable" class="text-xs">{{ t('social.evidence.noBody') }}</p>
        </article>
      </div>
      <p v-if="busy" role="status">{{ t('social.evidence.checking') }}</p>
      <p v-if="message" class="text-cinnabar-ink" role="alert">{{ message }}</p>
      <p v-if="result && !facts.length" class="text-ink-secondary">{{ t('social.evidence.empty') }}</p>
      <p v-for="(gap, index) in result?.gaps" :key="index" class="text-xs text-ink-secondary">{{ gap.message }}</p>
      <ul class="divide-y divide-border-subtle">
        <li v-for="fact in facts" :key="fact.id" class="space-y-2 py-3">
          <p class="whitespace-pre-wrap break-words">{{ fact.statement }}</p>
          <p class="break-all text-xs text-ink-muted">{{ t('social.evidence.source', { ref: fact.versionedRef }) }}</p>
          <UiButton v-if="sources.has(fact.id)" size="xs" variant="ghost" :disabled="busy" @click="showSource(fact.id)">
            {{ t('social.evidence.page', { page: sources.get(fact.id)?.page }) }}
          </UiButton>
          <UiButton v-if="!reviewOnly" size="xs" variant="outline" :disabled="busy" @click="emit('insert', fact.statement)">
            {{ t('social.evidence.insert') }}
          </UiButton>
        </li>
      </ul>
      <div class="gs-tray space-y-1 p-3">
        <h3 class="font-semibold">{{ t('social.compose.textLabel') }}</h3>
        <p class="whitespace-pre-wrap break-words">{{ text || '—' }}</p>
      </div>
    </div>
    <template #footer>
      <UiButton variant="outline" @click="open = false">{{ t('common.close') }}</UiButton>
      <UiButton :disabled="busy || !companyId || !text.trim()" @click="check(true)">
        {{ t('social.evidence.review') }}
      </UiButton>
    </template>
  </UiDrawer>
  <DocumentPreviewDrawer v-if="preview" :open="true" :document-id="preview.documentId"
    :initial-page="preview.page" @update:open="value => { if (!value) preview = null }" />
</template>
