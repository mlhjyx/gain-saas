<script setup lang="ts">
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { sourcingApi, type ReviewStatus, type ReviewTask, type ReviewVerdict } from '@/api/domains/sourcing';
import { queryKeys } from '@/api/query-keys';
import { UiButton, UiDialog, toast } from '@/components/ui';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useSessionStore } from '@/stores/session';
import { formatDateTime } from '@/utils/format';
import { safeExternalHref } from '@/utils/url';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const session = useSessionStore();
const generation = session.sessionGeneration;
const write = useWriteIntent();
const client = useQueryClient();
const expanded = computed(() => route.query.view === 'reviews');
const states: ReviewStatus[] = ['queued', 'in_review', 'resolved', 'expired'];
const verdicts: ReviewVerdict[] = ['FIT', 'NOT_FIT', 'UNKNOWN'];
const status = ref<ReviewStatus>('queued');
const history = ref<string[]>([]);
const prefix = [...queryKeys.sourcing.all, 'judgment-reviews'];
const queue = useQuery({
  queryKey: computed(() => [...prefix, status.value, history.value.at(-1)]),
  enabled: expanded,
  retry: false,
  queryFn: async ({ signal }) => {
    const page = await sourcingApi.listReviews(status.value, history.value.at(-1), signal);
    if (!Array.isArray(page?.items)) throw new Error('Invalid review queue');
    return page;
  },
});
function changeStatus(next: ReviewStatus) {
  history.value = [];
  status.value = next;
}

const active = ref<ReviewTask>();
const claimed = ref(false);
const verdict = ref<ReviewVerdict>();
const note = ref('');
const busy = ref(false);
const error = ref('');
function inspect(task: ReviewTask) {
  active.value = task;
  claimed.value = false;
  verdict.value = undefined;
  note.value = '';
  error.value = '';
}
const detail = useQuery({
  queryKey: computed(() => [...queryKeys.sourcing.all, 'judgment', active.value?.judgmentRecordId]),
  enabled: computed(() => !!active.value?.judgmentRecordId),
  retry: false,
  staleTime: 0,
  queryFn: async ({ signal }) => {
    const id = active.value!.judgmentRecordId;
    const record = await sourcingApi.reviewDetail(id, signal);
    if (record?.id !== id || !Array.isArray(record.criteria)) throw new Error('Invalid judgment');
    return record;
  },
});
const editable = computed(() => active.value && ['queued', 'in_review'].includes(active.value.status)
  && detail.isSuccess.value && !detail.isFetching.value && detail.data.value?.id === active.value.judgmentRecordId);
async function submit() {
  const task = active.value;
  if (!task || !editable.value || busy.value || generation !== session.sessionGeneration) return;
  busy.value = true;
  error.value = '';
  const resolving = claimed.value;
  try {
    if (!resolving) {
      // An in_review row does not expose its assignee. Only a successful same-user claim proves ownership.
      const receipt = await write('review:claim:' + task.id, {}, (_, key) => sourcingApi.claimReview(task.id, key));
      if (receipt?.status !== 'in_review') throw new Error('Unconfirmed review claim');
      if (active.value?.id === task.id) claimed.value = true;
    } else {
      if (!verdict.value) return;
      const body = { verdict: verdict.value, ...(note.value.trim() ? { note: note.value.trim() } : {}) };
      await write('review:resolve:' + task.id, body, (snapshot, key) => sourcingApi.resolveReview(task.id, snapshot, key));
      if (generation !== session.sessionGeneration) return;
      active.value = undefined;
      toast.success(t('sourcing.reviews.saved'));
    }
  } catch {
    error.value = t(resolving ? 'sourcing.reviews.resolveError' : 'sourcing.reviews.claimError');
    claimed.value = false;
  } finally {
    busy.value = false;
    if (generation === session.sessionGeneration) void client.invalidateQueries({ queryKey: prefix });
  }
}
</script>

<template>
  <div class="space-y-3" data-gs="sourcing-judgment-reviews">
    <UiButton variant="outline" size="xs" :aria-expanded="expanded"
      @click="router.replace({ query: { ...route.query, view: expanded ? undefined : 'reviews' } })">
      {{ t(expanded ? 'sourcing.reviews.hide' : 'sourcing.reviews.title') }}
    </UiButton>
    <section v-if="expanded" class="space-y-3 rounded-lg border border-border-subtle bg-surface p-4 text-xs text-ink-secondary">
      <p>{{ t('sourcing.reviews.scope') }}</p>
      <div class="flex flex-wrap gap-2">
        <UiButton v-for="state in states" :key="state" :variant="status === state ? 'secondary' : 'ghost'" size="xs"
          :aria-pressed="status === state" @click="changeStatus(state)">{{ t('sourcing.reviews.' + state) }}</UiButton>
        <UiButton variant="outline" size="xs" :loading="queue.isFetching.value" @click="queue.refetch()">{{ t('sourcing.header.refresh') }}</UiButton>
      </div>
      <p v-if="queue.isError.value" role="alert">{{ t('sourcing.reviews.error') }}</p>
      <p v-else-if="queue.isPending.value" role="status">{{ t('sourcing.reviews.loading') }}</p>
      <template v-else>
        <p v-if="!queue.data.value?.items.length">{{ t('sourcing.reviews.empty') }}</p>
        <div v-for="task in queue.data.value?.items" :key="task.id" class="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3">
          <div class="min-w-0 space-y-1">
            <strong class="break-words text-sm text-ink-primary">{{ task.companyName || t('sourcing.leads.unknownCompany') }}</strong>
            <p>P{{ task.priority }} · {{ t('sourcing.reviews.reason.' + task.reason) }} · {{ t('sourcing.reviews.due', { date: formatDateTime(task.dueAt) }) }}</p>
          </div>
          <UiButton variant="outline" size="xs" :disabled="busy || queue.isFetching.value" @click="inspect(task)">{{ t('sourcing.reviews.inspect') }}</UiButton>
        </div>
      </template>
      <div v-if="history.length || queue.data.value?.nextCursor" class="flex gap-2">
        <UiButton variant="outline" size="xs" :disabled="!history.length" @click="history.pop()">{{ t('sourcing.leads.prevPage') }}</UiButton>
        <UiButton v-if="queue.data.value?.nextCursor" variant="outline" size="xs" :disabled="queue.isFetching.value || queue.isError.value"
          @click="history.push(queue.data.value.nextCursor)">{{ t('sourcing.leads.nextPage') }}</UiButton>
      </div>
    </section>
    <UiDialog :open="!!active" :title="active?.companyName || t('sourcing.reviews.title')" :description="t('sourcing.reviews.hint')"
      @update:open="value => { if (!value && !busy) active = undefined }">
      <p v-if="detail.isError.value" role="alert">{{ t('sourcing.reviews.error') }}
        <UiButton size="xs" variant="outline" @click="detail.refetch()">{{ t('sourcing.leads.retryBtn') }}</UiButton>
      </p>
      <p v-else-if="detail.isPending.value">{{ t('sourcing.reviews.loading') }}</p>
      <div v-else-if="detail.data.value" class="space-y-3 text-sm">
        <p>{{ t('sourcing.reviews.original') }} · {{ t('sourcing.reviews.' + detail.data.value.verdict) }} · {{ formatDateTime(detail.data.value.createdAt) }}</p>
        <p v-if="!detail.data.value.criteria.length">{{ t('sourcing.reviews.noCriteria') }}</p>
        <div v-for="criterion in detail.data.value.criteria" :key="criterion.id" class="space-y-1 border-t border-border-subtle pt-2">
          <strong>{{ t('sourcing.reviews.criteria.' + criterion.id) }} · {{ criterion.score ?? '—' }}</strong>
          <p class="break-words text-xs leading-relaxed text-ink-secondary">{{ criterion.rationale }}</p>
          <div v-for="(proof, index) in criterion.evidence" :key="index" class="break-words text-xs text-ink-secondary">
            {{ proof.span }}
            <a v-if="safeExternalHref(proof.url)" :href="safeExternalHref(proof.url)" target="_blank" rel="noopener noreferrer" class="text-brand-ink underline">{{ t('sourcing.drawer.openSourceLink') }}</a>
          </div>
        </div>
        <fieldset v-if="claimed" :disabled="busy" class="space-y-2">
          <legend>{{ t('sourcing.reviews.verdict') }}</legend>
          <div class="flex flex-wrap gap-3">
            <label v-for="choice in verdicts" :key="choice"><input v-model="verdict" type="radio" :value="choice" /> {{ t('sourcing.reviews.' + choice) }}</label>
          </div>
          <textarea v-model="note" :placeholder="t('sourcing.reviews.note')" :aria-label="t('sourcing.reviews.note')" maxlength="2000"
            class="w-full rounded-sm border border-border-control bg-surface p-2" />
        </fieldset>
      </div>
      <p v-if="error" class="mt-2 text-xs text-cinnabar-ink" role="alert">{{ error }}</p>
      <template #footer>
        <UiButton size="sm" variant="outline" :disabled="busy" @click="active = undefined">{{ t('sourcing.drawer.closeBtn') }}</UiButton>
        <UiButton v-if="editable" size="sm" variant="primary" :disabled="claimed && !verdict" :loading="busy" @click="submit">
          {{ t(claimed ? 'sourcing.reviews.resolve' : active?.status === 'in_review' ? 'sourcing.reviews.resume' : 'sourcing.reviews.claim') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
