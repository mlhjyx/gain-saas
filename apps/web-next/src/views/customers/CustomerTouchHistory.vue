<script setup lang="ts">
import { useMutation, useQuery } from '@tanstack/vue-query';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import dayjs from 'dayjs';
import { customersApi, type CustomerTouchInput, type LeadPackageData } from '@/api/domains/customers';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { UiButton, UiInput, UiSelect, toast } from '@/components/ui';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useEntityGuard } from '@/composables/useEntityGuard';
import { sanctionsHeld } from '@/domains/customers/lead-eligibility';
import { isUnknownOutcomeError } from '@/utils/id';
import { useContactChannel } from './contact-channel';
import { targetFields, type OutreachTarget } from './outreach-targets';

const props = defineProps<{ lead: LeadPackageData; targets: OutreachTarget[]; blocked: boolean }>();
const { t } = useI18n();
const contactChannel = useContactChannel();
const expanded = ref(false);
const editing = ref(false);
const targetIndex = ref('');
const result = ref('');
const note = ref('');
const write = useWriteIntent();
const guard = useEntityGuard(() => JSON.stringify([props.lead.lead_id, props.targets, props.blocked, targetIndex.value]));
const history = useQuery({
  queryKey: computed(() => queryKeys.customers.t0Touches(props.lead.lead_id)),
  queryFn: ({ signal }) => customersApi.listT0Touches(props.lead.lead_id, signal),
  enabled: expanded, staleTime: 0, gcTime: 0, retry: false,
});
const rows = computed(() => history.data.value?.filter(row => row.leadId === props.lead.lead_id) ?? []);
function channelLabel(channel: string) {
  return contactChannel(channel === 'mailto' ? 'email' : channel).label;
}
const options = computed(() => props.targets.map((target, index) => ({
  label: [channelLabel(target.channel), target.value].join(' · '), value: String(index),
})));
const target = computed(() => targetIndex.value ? props.targets[Number(targetIndex.value)] : undefined);
const outcomes = ['OPENED', 'COPIED', 'SENT', 'REPLIED'] as const;
const resultOptions = computed(() => outcomes.map(value => ({
  value, label: t('workbench.customers.touch.' + value),
})));
const outcome = computed(() => outcomes.find(value => value === result.value));
function reset() {
  editing.value = false;
  targetIndex.value = '';
  result.value = '';
  note.value = '';
}
watch([() => props.lead.lead_id, () => JSON.stringify(props.targets)], reset, { flush: 'sync' });
const record = useMutation({
  mutationFn: async ({ item, input, current }: {
    item: OutreachTarget; input: CustomerTouchInput; current: () => boolean;
  }) => {
    if (!current() || props.blocked) return;
    const { lead } = props;
    // Only an explicit save checks the exact selected destination and records the past action.
    const checked = await customersApi.checkT0Eligibility({
      leadId: input.leadId, leadStatus: lead.status, countryCode: lead.company.country ?? undefined,
      companyName: lead.company.name?.slice(0, 200), sanctionsHold: sanctionsHeld(lead.sanctions?.status),
      ...targetFields(item),
    }).catch(() => null);
    if (!current() || props.blocked) return;
    const verdict = checked?.channels?.[input.channel];
    if (checked?.blockedAll !== false || checked.consentStatus === 'OPT_OUT' || verdict?.allowed !== true ||
      (input.channel === 'whatsapp' && checked.channels.whatsapp.replyOnly && input.outcome === 'SENT')) {
      throw new ApiError({ status: 403, code: 'CHANNEL_BLOCKED', message: t('workbench.customers.touch.blocked') });
    }
    return write('manual-touch:' + input.leadId, input, async (body, key) => {
      const receipt = await customersApi.recordTouch(body, key);
      if (receipt.leadId !== body.leadId || receipt.outcome !== body.outcome || receipt.channel !== body.channel) {
        throw new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: t('common.pendingWrite') });
      }
      return receipt;
    });
  },
  onSuccess: (receipt, { current }) => {
    if (!receipt || !current()) return;
    reset();
    toast.success(t('workbench.customers.touch.saved'));
    void history.refetch();
  },
  onError: (error, { current }) => {
    if (!current()) return;
    toast.error(isUnknownOutcomeError(error) ? t('common.pendingWrite')
      : t('workbench.customers.touch.blocked'));
    void history.refetch();
  },
});
function save() {
  const item = target.value;
  if (record.isPending.value || props.blocked || !item || !outcome.value || !editing.value) return;
  record.mutate({
    current: guard('record'), item,
    input: {
      leadId: props.lead.lead_id, channel: item.channel, target: item.value,
      outcome: outcome.value, note: note.value.trim() || undefined,
    },
  });
}
</script>

<template>
  <section class="space-y-3 border-b border-border-subtle pb-4 text-xs text-ink-secondary" data-gs="customer-touch-history">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-sm font-semibold text-ink-primary">{{ t('workbench.customers.touch.title') }}</h2>
      <div class="flex flex-wrap gap-2">
        <UiButton v-if="expanded" variant="ghost" size="xs" :disabled="history.isFetching.value || record.isPending.value" @click="history.refetch()">
          {{ t('workbench.common.refresh') }}
        </UiButton>
        <UiButton variant="outline" size="xs" :aria-expanded="expanded" :disabled="record.isPending.value" @click="expanded = !expanded">
          {{ t(expanded ? 'workbench.detail.collapse' : 'workbench.customers.touch.open') }}
        </UiButton>
      </div>
    </div>
    <template v-if="expanded">
      <p>{{ t('workbench.customers.touch.hint') }}</p>
      <p v-if="history.isFetching.value" role="status">{{ t('workbench.customers.touch.loading') }}</p>
      <p v-else-if="history.isError.value" role="alert">{{ t('workbench.common.loadFailedHint') }}</p>
      <ul v-else-if="rows.length" class="gs-clean-list max-h-64 overflow-y-auto">
        <li v-for="row in rows" :key="row.id" class="space-y-1 py-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="font-medium text-ink-primary">{{ channelLabel(row.channel) }} · {{ t('workbench.customers.touch.' + row.outcome) }}</span>
            <time class="text-ink-muted">{{ dayjs(row.createdAt).format('YYYY-MM-DD HH:mm') }}</time>
          </div>
          <p v-if="row.targetMasked" class="break-all">{{ row.targetMasked }}</p>
          <p v-if="row.note" class="break-words">{{ row.note }}</p>
        </li>
      </ul>
      <p v-else>{{ t('workbench.customers.touch.empty') }}</p>
      <p v-if="blocked || !targets.length">{{ t('workbench.customers.touch.unavailable') }}</p>
      <UiButton v-else-if="!editing" size="sm" variant="outline" @click="editing = true">{{ t('workbench.customers.touch.add') }}</UiButton>
      <div v-else class="space-y-2">
        <UiSelect v-model="targetIndex" :options="options" class="w-full max-w-full [&_span]:truncate"
          :aria-label="t('workbench.customers.touch.target')" :placeholder="t('workbench.customers.touch.target')" :disabled="record.isPending.value" />
        <UiSelect v-model="result" :options="resultOptions" class="w-full"
          :aria-label="t('workbench.customers.touch.result')" :placeholder="t('workbench.customers.touch.result')" :disabled="record.isPending.value" />
        <UiInput v-model="note" maxlength="500" :disabled="record.isPending.value"
          :aria-label="t('workbench.customers.touch.note')" :placeholder="t('workbench.customers.touch.note')" />
        <div class="flex flex-wrap justify-end gap-2">
          <UiButton size="sm" variant="ghost" :disabled="record.isPending.value" @click="reset">{{ t('workbench.customers.cancel') }}</UiButton>
          <UiButton size="sm" variant="primary" :disabled="!target || !outcome || record.isPending.value" @click="save">{{ t('workbench.customers.touch.save') }}</UiButton>
        </div>
      </div>
    </template>
  </section>
</template>
