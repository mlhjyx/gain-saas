<script setup lang="ts">
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { computed, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink } from 'vue-router';
import { ROUTES } from '@/router/navigation';
import dayjs from 'dayjs';
import { replaceDerivedNameGreeting } from '../../../../../packages/shared/src/outreach-t0';
import { customersApi, type CustomerDraft, type LeadPackageData } from '@/api/domains/customers';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { UiButton, UiDialog, UiSelect, toast } from '@/components/ui';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useEntityGuard } from '@/composables/useEntityGuard';
import { CONFIRMED_STATUSES } from '@/domains/outreach/compose-handoff';
import { isUnknownOutcomeError } from '@/utils/id';
import type { OutreachTarget } from './outreach-targets';

const props = defineProps<{
  lead: LeadPackageData; targets: OutreachTarget[]; derivedNames: string[];
  blocked: boolean; canCompose: boolean;
}>();
const emit = defineEmits<{ compose: [email: string, subject: string, body: string, contactPointId?: string] }>();
const { t } = useI18n();
const client = useQueryClient();
const write = useWriteIntent();
const expanded = ref(false);
const confirm = ref(false);
const email = ref('');
const preview = shallowRef<CustomerDraft | null>(null);
const accepted = computed(() => CONFIRMED_STATUSES.includes(props.lead.status));
const sourceKey = computed(() => [...queryKeys.customers.all, 'lead-draft', props.lead.lead_id]);
const guard = useEntityGuard(() => JSON.stringify([props.lead.lead_id, props.lead.status, props.blocked]));
const latest = useQuery({
  queryKey: sourceKey,
  queryFn: ({ signal }) => customersApi.latestDraft(props.lead.lead_id, signal),
  enabled: computed(() => expanded.value && accepted.value),
  gcTime: 0, staleTime: 0, retry: false,
});
const draft = computed(() => {
  const row = accepted.value ? latest.data.value : preview.value;
  return row?.leadId === props.lead.lead_id ? row : null;
});
const emailOptions = computed(() => props.targets.filter(target => target.channel === 'mailto')
  .map(target => ({
    value: target.contactPointId ?? target.value,
    label: target.value + ' · ' + t(target.contactRef ? 'workbench.customers.namedEmail' : 'workbench.customers.companyEmail'),
    target,
  })));
watch([draft, emailOptions], () => { email.value = ''; });
const canUse = computed(() => accepted.value && props.canCompose && !props.blocked && !!draft.value &&
  !draft.value.preview && draft.value.stale === false && !draft.value.superseded &&
  latest.isSuccess.value && !latest.isFetching.value);
const canGenerate = computed(() => !props.blocked && (!accepted.value ||
  (latest.isSuccess.value && !latest.isFetching.value && (!draft.value || draft.value.stale || draft.value.superseded))));
const actionLabel = computed(() => t(!accepted.value ? 'workbench.customers.draft.preview'
  : draft.value ? 'workbench.customers.draft.regenerate' : 'workbench.customers.draft.generate'));
const facts = computed(() => [...new Set((draft.value?.usedFacts ?? []).map(key => {
  if (key.startsWith('seller.claim:')) return t('workbench.customers.draft.claim');
  if (key.startsWith('seller.offering:')) return t('workbench.customers.draft.offering');
  if (key.startsWith('seller.')) return t('workbench.customers.draft.seller');
  if (key.startsWith('buyer.')) return t('workbench.customers.draft.buyer');
  return t('workbench.customers.draft.match');
}))]);
const staleHints = computed(() => [...new Set((draft.value?.staleReasons ?? []).map(key => {
  if (key.startsWith('referenced_claim_')) return t('workbench.customers.draft.claimChanged');
  if (key.startsWith('referenced_offering_')) return t('workbench.customers.draft.productChanged');
  if (key === 'seller_reply_contact_changed') return t('workbench.customers.draft.replyChanged');
  return t('workbench.customers.draft.updated');
}))]);
function clean(raw: string) {
  return props.derivedNames.reduce((value, name) =>
    replaceDerivedNameGreeting(value, name, props.lead.company.country), raw);
}

const generate = useMutation({
  mutationFn: async ({ current, previewOnly }: { current: () => boolean; previewOnly: boolean }) => {
    if (!current() || !canGenerate.value || previewOnly === accepted.value) return;
    const leadId = props.lead.lead_id;
    return write('lead-draft:' + leadId, { leadId, previewOnly }, async (body, key) => {
      const row = await customersApi.writeDraft(body.leadId, body.previewOnly, key);
      if (row.leadId !== body.leadId || !row.subject || !row.body ||
        (body.previewOnly ? row.preview !== true || row.sent !== false || row.delivered !== false : row.preview)) {
        throw new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: t('common.pendingWrite') });
      }
      return row;
    });
  },
  onSuccess: (row, { current, previewOnly }) => {
    if (!row || !current()) return;
    if (previewOnly) preview.value = row;
    else client.setQueryData(sourceKey.value, row);
  },
  onError: (err, { current }) => {
    if (!current()) return;
    toast.error(isUnknownOutcomeError(err) ? t('common.pendingWrite') : t('workbench.customers.draft.failed'));
  },
});
function generateConfirmed() {
  if (!confirm.value || generate.isPending.value || !canGenerate.value) return;
  confirm.value = false;
  generate.mutate({ current: guard('generate'), previewOnly: !accepted.value });
}

// A preview is never transferred. A formal draft must still match the server's
// current version, subject and body immediately before opening the email editor.
async function continueWriting() {
  const previous = draft.value;
  const destination = emailOptions.value.find(item => item.value === email.value)?.target;
  if (!canUse.value || !previous || !destination) return;
  const current = guard('use');
  const originalTargets = props.targets;
  const result = await latest.refetch();
  if (!current() || !props.canCompose || props.targets !== originalTargets) return;
  const row = result.data;
  if (!result.isSuccess || !row || row.leadId !== props.lead.lead_id || row.stale !== false || row.superseded ||
    row.preview || previous.id !== row.id || previous.version !== row.version ||
    previous.body !== row.body || previous.subject !== row.subject || !emailOptions.value.some(item => item.target === destination)) {
    toast.info(t('workbench.customers.draft.reviewAgain'));
    return;
  }
  emit('compose', destination.value, clean(row.subject), clean(row.body), destination.contactPointId);
}
</script>

<template>
  <section class="space-y-3 border-b border-border-subtle pb-4 text-xs text-ink-secondary" data-gs="customer-draft-review">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-sm font-semibold text-ink-primary">{{ t('workbench.customers.draft.title') }}</h2>
      <div class="flex flex-wrap gap-2">
        <UiButton v-if="expanded && accepted" variant="ghost" size="xs" :disabled="latest.isFetching.value || generate.isPending.value" @click="latest.refetch()">
          {{ t('workbench.common.refresh') }}
        </UiButton>
        <UiButton variant="outline" size="xs" :aria-expanded="expanded" @click="expanded = !expanded">
          {{ t(expanded ? 'workbench.detail.collapse' : 'workbench.customers.draft.open') }}
        </UiButton>
      </div>
    </div>
    <template v-if="expanded">
      <p>{{ t(accepted ? 'workbench.customers.draft.hint' : 'workbench.customers.draft.previewHint') }}</p>
      <p v-if="generate.isPending.value || (accepted && latest.isFetching.value)" role="status">
        {{ t('workbench.customers.draft.checking') }}
      </p>
      <p v-else-if="accepted && latest.isError.value" role="alert">{{ t('workbench.common.loadFailedHint') }}</p>
      <article v-else-if="draft" class="space-y-3 break-words rounded-lg bg-shell p-4">
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-medium text-ink-primary">{{ draft.preview ? t('workbench.customers.draft.previewOnly') :
            t('workbench.customers.draft.version', { n: draft.version }) }}</span>
          <span>{{ dayjs(draft.createdAt).format('YYYY-MM-DD HH:mm') }}</span>
        </div>
        <p v-if="draft.stale || draft.superseded" role="alert" class="font-medium text-cinnabar-ink">
          {{ t('workbench.customers.draft.stale') }} {{ staleHints.join(' · ') }}
        </p>
        <h3 class="text-sm font-semibold text-ink-primary">{{ clean(draft.subject) }}</h3>
        <p class="whitespace-pre-wrap leading-relaxed" :lang="draft.language">{{ clean(draft.body) }}</p>
        <p v-if="draft.translationStatus === 'pending_review'">{{ t('workbench.customers.draft.translationPending') }}</p>
        <details v-else-if="draft.bodyZh && draft.bodyZh !== draft.body">
          <summary class="cursor-pointer font-medium">{{ t('workbench.customers.draft.translation') }}</summary>
          <p class="mt-2 whitespace-pre-wrap leading-relaxed" lang="zh">{{ clean(draft.bodyZh) }}</p>
        </details>
        <p>{{ t('workbench.customers.draft.sources') }} · {{ facts.join(' · ') || t('workbench.detail.noSources') }}</p>
        <RouterLink
          v-if="draft.usedFacts?.some(fact => fact.startsWith('seller.'))"
          :to="{ path: ROUTES.CATALOG, query: { tab: 'claims' } }"
          target="_blank" rel="noopener noreferrer" class="inline-block font-medium text-brand-ink underline underline-offset-2"
        >{{ t('workbench.customers.draft.checkCatalog') }}</RouterLink>
        <div v-if="canUse && emailOptions.length" class="flex flex-wrap items-center gap-2">
          <UiSelect v-model="email" class="max-w-full flex-1 [&_span]:truncate" :options="emailOptions"
            :placeholder="t('workbench.customers.draft.recipient')" :aria-label="t('workbench.customers.draft.recipient')" />
          <UiButton variant="outline" size="sm" :disabled="!email" @click="continueWriting">{{ t('workbench.customers.draft.continue') }}</UiButton>
        </div>
      </article>
      <p v-else-if="accepted">{{ t('workbench.customers.draft.empty') }}</p>
      <UiButton v-if="canGenerate" size="sm" variant="outline" :disabled="generate.isPending.value" @click="confirm = true">{{ actionLabel }}</UiButton>
      <p v-if="blocked">{{ t('workbench.customers.draft.unavailable') }}</p>
    </template>
    <UiDialog v-model:open="confirm" :title="actionLabel" :description="lead.company.name">
      <p>{{ t('workbench.customers.draft.confirm') }}</p>
      <template #footer>
        <UiButton variant="ghost" @click="confirm = false">{{ t('workbench.customers.cancel') }}</UiButton>
        <UiButton variant="primary" :disabled="!canGenerate || generate.isPending.value" @click="generateConfirmed">{{ actionLabel }}</UiButton>
      </template>
    </UiDialog>
  </section>
</template>
