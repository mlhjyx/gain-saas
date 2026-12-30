<script setup lang="ts">
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import dayjs from 'dayjs';
import { readFollowupOwner, updateFollowupOwner, type FollowupOwnerAction } from '@/api/domains/customers';
import { listTeamMembers } from '@/api/domains/settings';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { UiButton, UiSelect, toast } from '@/components/ui';
import { useDeliverySelection } from './use-delivery-selection';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useEntityGuard } from '@/composables/useEntityGuard';
import { useSessionStore } from '@/stores/session';
import { isUnknownOutcomeError } from '@/utils/id';

const props = defineProps<{ leadId: string; companyId: string }>();
const { t } = useI18n();
const session = useSessionStore();
const queryClient = useQueryClient();
const write = useWriteIntent();
const chosenDelivery = useDeliverySelection(() => props.leadId, () => props.companyId);
const delivery = ref(chosenDelivery.value);
const expanded = ref(!!delivery.value);
const assigning = ref(false);
const assignedTo = ref('');
const guard = useEntityGuard(() => JSON.stringify([props.leadId, props.companyId, delivery.value]));

function cancelAssignment() {
  assigning.value = false;
  assignedTo.value = '';
}
watch([() => props.leadId, () => props.companyId], () => {
  delivery.value = chosenDelivery.value;
  expanded.value = !!delivery.value;
}, { flush: 'sync' });
watch(delivery, id => { if (id) chosenDelivery.value = id; }, { flush: 'sync' });
watch([delivery, expanded], cancelAssignment, { flush: 'sync' });

// Open on demand. The real endpoint also performs recipient checks and may audit a read.
const ownership = useQuery({
  queryKey: computed(() => [...queryKeys.customers.all, 'owner', props.leadId, props.companyId, delivery.value]),
  queryFn: ({ signal }) => readFollowupOwner(props.leadId, props.companyId, delivery.value, signal),
  enabled: computed(() => expanded.value && !!props.leadId && !!props.companyId),
  retry: false,
  staleTime: 0,
  gcTime: 0,
});
const data = computed(() => ownership.isSuccess.value && !ownership.isFetching.value ? ownership.data.value : undefined);
const selected = computed(() => data.value?.selected);
watch(() => selected.value?.qualifiedLeadId, id => {
  if (id && data.value?.leadId === props.leadId) chosenDelivery.value = id;
});
watch(() => selected.value?.engagementVersion, cancelAssignment);
const options = computed(() => (data.value?.options ?? []).map((row, index) => ({
  value: row.id,
  label: t('workbench.customers.delivery', { n: index + 1, time: dayjs(row.createdAt).format('YYYY-MM-DD HH:mm') }),
})));
const members = useQuery({
  queryKey: queryKeys.settings.members(),
  queryFn: ({ signal }) => listTeamMembers(signal),
  enabled: computed(() => session.isAdmin && expanded.value && (assigning.value || selected.value?.ownerState === 'assigned')),
  staleTime: 0,
  retry: false,
});
const availableMembers = computed(() => session.isAdmin && members.isSuccess.value ? members.data.value?.members ?? [] : []);
const targets = computed(() => {
  const options = availableMembers.value
    .filter(item => item.id !== selected.value?.ownerMembershipId)
    .map(item => ({ value: item.id, label: item.email }));
  if (selected.value?.ownerMembershipId) options.push({ value: 'unassign', label: t('workbench.customers.unassign') });
  return options;
});
const ownerLabel = computed(() => {
  const current = selected.value;
  if (current?.ownerState === 'mine') return t('workbench.customers.ownedByMe');
  if (current?.ownerState === 'inactive') return t('workbench.customers.inactiveOwner');
  if (current?.ownerState === 'unassigned') return t('workbench.customers.unassigned');
  return availableMembers.value.find(member => member.id === current?.ownerMembershipId)?.email
    ?? t('workbench.customers.ownedByColleague');
});
const canChange = computed(() => selected.value && !['paused', 'conflict', 'projectionFailed'].includes(data.value?.issue ?? '') &&
  ['mine', 'assigned', 'unassigned'].includes(selected.value.ownerState));
const canClaim = computed(() => canChange.value && selected.value?.ownerState === 'unassigned' &&
  selected.value.ownerMembershipId === null);
const canAssign = computed(() => canChange.value && session.isAdmin && selected.value &&
  Number.isSafeInteger(selected.value.engagementVersion) && selected.value.engagementVersion > 0);
const validTarget = computed(() => members.isSuccess.value && !members.isFetching.value && targets.value.some(member => member.value === assignedTo.value));
function chooseAgain() {
  delivery.value = '';
  chosenDelivery.value = '';
  cancelAssignment();
}
const unavailable = computed(() => ownership.error.value instanceof ApiError && ownership.error.value.status === 404);

async function reload() {
  cancelAssignment();
  await ownership.refetch();
}

const change = useMutation({
  mutationFn: ({ input, current }: { input: FollowupOwnerAction; current: () => boolean }) => {
    if (!current()) throw new Error('Stale');
    return write('followup-owner:' + input.engagementId, input, async (payload, key) => {
      const receipt = await updateFollowupOwner(payload, key);
      if (receipt.id !== payload.engagementId || (payload.action === 'claim'
        ? !receipt.ownerMembershipId : receipt.ownerMembershipId !== payload.ownerMembershipId)) {
        throw new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: t('common.pendingWrite') });
      }
      return receipt;
    });
  },
  onSuccess: (_, { current }) => {
    if (current()) toast.success(t('workbench.customers.ownerUpdated'));
  },
  onError: (err, { current }) => {
    if (!current()) return;
    toast.error(isUnknownOutcomeError(err) ? t('common.pendingWrite') : t('workbench.customers.ownerChanged'));
  },
  onSettled: async (_, __, { current }) => {
    if (!current()) return;
    cancelAssignment();
    const lead = props.leadId;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: [...queryKeys.customers.all, 'owner', lead] }),
      queryClient.invalidateQueries({ queryKey: queryKeys.customers.memberContacts(lead), refetchType: 'none' }),
      queryClient.invalidateQueries({ queryKey: queryKeys.customers.leadPackage(lead) }),
    ]);
  },
});

function submit(action: 'claim' | 'owner') {
  const row = selected.value;
  if (!row || change.isPending.value) return;
  const current = guard('change');
  const { engagementId } = row;
  if (action === 'claim' && canClaim.value) {
    change.mutate({ input: { action, engagementId }, current });
  } else if (action === 'owner' && canAssign.value && validTarget.value && assigning.value) {
    change.mutate({ input: {
      action, engagementId, version: row.engagementVersion,
      ownerMembershipId: assignedTo.value === 'unassign' ? null : assignedTo.value,
    }, current });
  }
}
</script>

<template>
  <section class="space-y-2 text-xs text-ink-secondary" data-gs="customer-followup-owner">
    <div class="flex flex-wrap items-center justify-between gap-1.5">
      <h3 class="font-semibold text-ink-primary">{{ t('workbench.customers.followupOwner') }}</h3>
      <UiButton v-if="!expanded" variant="outline" size="xs" @click="expanded = true">
        {{ t('workbench.customers.checkOwner') }}
      </UiButton>
      <UiButton v-else variant="ghost" size="xs" :disabled="ownership.isFetching.value || change.isPending.value" @click="reload">
        {{ t('workbench.common.refresh') }}
      </UiButton>
    </div>
    <template v-if="expanded">
      <p v-if="ownership.isFetching.value" role="status">{{ t('workbench.customers.readingOwner') }}</p>
      <p v-else-if="ownership.isError.value" role="status">
        {{ t(unavailable ? 'workbench.customers.followupUnavailable' : 'workbench.customers.ownerRetry') }}
        <UiButton v-if="delivery" size="xs" variant="ghost" @click="chooseAgain">{{ t('workbench.customers.chooseDelivery') }}</UiButton>
      </p>
      <template v-else-if="data">
        <UiSelect
          v-if="options.length > 1"
          v-model="delivery"
          class="w-full"
          :options="options"
          :aria-label="t('workbench.customers.chooseDelivery')"
          :placeholder="t('workbench.customers.chooseDelivery')"
          :disabled="change.isPending.value"
        />
        <p v-if="!selected">{{ t(data.issue === 'choose' ? 'workbench.customers.chooseDelivery' : 'workbench.customers.noFollowup') }}</p>
        <template v-else>
          <div class="flex flex-wrap items-center gap-2">
            <span class="min-w-0 break-all">{{ ownerLabel }}</span>
            <UiButton v-if="canClaim && !assigning" variant="primary" size="xs" :disabled="change.isPending.value" @click="submit('claim')">
              {{ t('workbench.customers.claim') }}
            </UiButton>
            <UiButton v-if="canAssign && !assigning" variant="outline" size="xs" :disabled="change.isPending.value" @click="assigning = true">
              {{ t('workbench.customers.assign') }}
            </UiButton>
          </div>
          <p v-if="data.issue === 'paused'" class="text-ink-muted">{{ t('workbench.customers.followupPaused') }}</p>
          <div v-if="assigning && canAssign" class="flex flex-wrap items-center gap-2">
            <p v-if="members.isError.value">{{ t('workbench.customers.ownerRetry') }}</p>
            <UiSelect
              v-else
              v-model="assignedTo"
              class="min-w-0 max-w-full flex-1"
              :options="targets"
              :disabled="members.isFetching.value || change.isPending.value"
              :aria-label="t('workbench.customers.chooseOwner')"
              :placeholder="t('workbench.customers.chooseOwner')"
            />
            <UiButton size="xs" variant="ghost" :disabled="change.isPending.value" @click="cancelAssignment">
              {{ t('workbench.customers.cancel') }}
            </UiButton>
            <UiButton size="xs" variant="primary" :disabled="change.isPending.value || !validTarget" @click="submit('owner')">
              {{ t(assignedTo === 'unassign' ? 'workbench.customers.confirmUnassign' : 'workbench.customers.confirmOwner') }}
            </UiButton>
          </div>
        </template>
      </template>
    </template>
  </section>
</template>
