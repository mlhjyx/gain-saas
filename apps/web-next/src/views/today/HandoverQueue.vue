<script setup lang="ts">
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import {
  submitPurchaseHandoverAction,
  type PurchaseHandoverCommand,
  type PurchaseHandoverItem,
  type PurchaseHandoverListData,
} from '@/api/domains/notifications';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { toast, UiButton, UiDialog, UiSelect } from '@/components/ui';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import { isUnknownOutcomeError } from '@/utils/id';

const props = defineProps<{ page: PurchaseHandoverListData; item: PurchaseHandoverItem }>();
const emit = defineEmits<{ reload: [] }>();
const { t } = useI18n();
const router = useRouter();
const session = useSessionStore();
const generation = session.sessionGeneration;
const client = useQueryClient();
const write = useWriteIntent();
const admin = computed(() => session.isAdmin && props.page.admin === true);
const dialogOpen = ref(false);
const selection = ref<{ item: PurchaseHandoverItem; action: PurchaseHandoverCommand['action'] }>();
const recipientId = ref('');
type Recovery = { action: PurchaseHandoverCommand['action']; recipientId: string; name?: string };
const recovery = session.sessionResource('handover-recovery', () => reactive(new Map<string, Recovery>()));
const slotOf = (item: PurchaseHandoverItem) => 'handover:' + item.projectId + ':' + item.version;
const pendingFor = (item: PurchaseHandoverItem) => recovery.get(slotOf(item));
const locked = computed(() => selection.value ? pendingFor(selection.value.item) : undefined);
function review(item: PurchaseHandoverItem) {
  const saved = pendingFor(item);
  if (!saved || change.isPending.value) return;
  recipientId.value = saved.recipientId;
  selection.value = { item, action: saved.action };
  dialogOpen.value = true;
}
const candidates = computed(() => (props.page.candidates ?? []).map(person => ({
  value: person.id, label: person.name,
})));
const selectedRecipient = computed(() => candidates.value.find(row => row.value === recipientId.value));
const relevant = computed(() => {
  const selected = selection.value;
  if (!selected) return;
  if (props.item.projectId !== selected.item.projectId) return;
  return props.page.items.find(row => row.projectId === selected.item.projectId && row.version === selected.item.version);
});
function allowed(action: PurchaseHandoverCommand['action'], item: PurchaseHandoverItem) {
  if (action === 'accept') return item.canAccept && !item.stale && !item.blocked;
  if (!admin.value) return false;
  return action === 'offer' ? item.canOffer && !item.blocked : item.canCancel;
}
function canSubmit(action: PurchaseHandoverCommand['action'], item: PurchaseHandoverItem) {
  if (generation !== session.sessionGeneration || !props.page.enabled) return false;
  const old = pendingFor(item);
  // The service looks up the original event by requestId before checking a new recipient.
  // A frozen request must remain recoverable when that person has since left the team.
  if (old) return old.action === action && old.recipientId === recipientId.value &&
    (action === 'accept' ? item.canAccept : admin.value);
  return allowed(action, item) && (action !== 'offer' || !!selectedRecipient.value);
}
function inspect(item: PurchaseHandoverItem, action: PurchaseHandoverCommand['action']) {
  if (!allowed(action, item) || pendingFor(item) || change.isPending.value) return;
  recipientId.value = '';
  selection.value = { item, action };
  dialogOpen.value = true;
}
function titleOf(item: PurchaseHandoverItem) {
  return (admin.value && item.title) || t('todayDesk.handoverMasked', { projectId: item.projectId.slice(0, 8) });
}
function detail(projectId: string) {
  void router.push({ path: ROUTES.PURCHASES, query: { projectId, fromToday: 'handover' } });
}
watch(relevant, () => {
  if (!change.isPending.value && dialogOpen.value && !relevant.value) {
    dialogOpen.value = false;
    toast.info(t('workbench.today.member.handoverConflict'));
  }
});
async function reload() {
  dialogOpen.value = false;
  emit('reload');
  await Promise.all([queryKeys.today.all, queryKeys.handovers.all, queryKeys.purchases.all, queryKeys.customers.all]
    .map(queryKey => client.invalidateQueries({ queryKey })));
}
const change = useMutation({
  retry: false,
  networkMode: 'always',
  mutationFn: async () => {
    const item = relevant.value;
    const action = selection.value?.action;
    if (!item || !action || !canSubmit(action, item)) {
      throw new ApiError({ status: 409, code: 'HANDOVER_CHANGED', message: t('workbench.today.member.handoverConflict') });
    }
    const { projectId, version } = item;
    const command = action === 'offer'
      ? { projectId, version, action, recipientId: recipientId.value }
      : { projectId, version, action };
    // A later project revision cannot reuse the request ID for the previous revision.
    const key = slotOf(item);
    const old = pendingFor(item);
    if (old && (old.action !== action || recipientId.value !== old.recipientId)) {
      throw new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: t('actions.unknown') });
    }
    recovery.set(key, old ?? { action, recipientId: recipientId.value, name: selectedRecipient.value?.label });
    try {
      const result = await write(key, command, async (body, requestId) => {
        const receipt = await submitPurchaseHandoverAction({ ...body, requestId });
        if (receipt?.requestId !== requestId || receipt.action !== action ||
            receipt.projectId !== projectId || receipt.version !== version + 1) {
          throw new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: t('actions.unknown') });
        }
        return receipt;
      });
      recovery.delete(key);
      return result;
    } catch (error) {
      if (!isUnknownOutcomeError(error)) recovery.delete(key);
      throw error;
    }
  },
  onSuccess: async ({ action, projectId }) => {
    if (session.sessionGeneration !== generation) return;
    toast.success(action === 'accept'
      ? t('workbench.today.member.handoverAcceptSuccess', { projectId: projectId.slice(0, 8) })
      : action === 'offer' ? t('actions.offered') : t('actions.cancelled'));
    await reload();
  },
  onError: async (error) => {
    if (session.sessionGeneration !== generation) return;
    if (isUnknownOutcomeError(error)) toast.info(t('actions.unknown'));
    else if (error instanceof ApiError && error.status === 409) toast.info(t('workbench.today.member.handoverConflict'));
    else toast.error(error instanceof ApiError ? error.message : t('actions.failed'));
    await reload();
  },
});
</script>

<template>
  <div class="space-y-4" :aria-busy="change.isPending.value">
    <div class="space-y-1.5 text-sm text-ink-secondary">
      <p v-if="admin && item.formerOwnerName">{{ t('workbench.today.admin.handoverFormerOwner', { name: item.formerOwnerName }) }}</p>
      <p v-if="admin && item.recipientName">{{ t('workbench.today.admin.handoverRecipient', { name: item.recipientName }) }}</p>
      <p>{{ t('workbench.today.admin.handoverFollowups', { count: item.followupCount }) }}</p>
    </div>
    <p v-if="item.blocked || item.stale" role="status" class="text-sm text-brass-ink">
      {{ item.blocked ? t('actions.blocked') : t('actions.stale') }}
    </p>
    <p v-else class="text-sm leading-relaxed text-ink-secondary">
      {{ admin ? t('todayDesk.handoverHint') : allowed('accept', item) ? t('actions.acceptHint') : t('todayDesk.handoverPending') }}
    </p>
    <div class="flex flex-wrap gap-2 border-t border-border-subtle pt-4">
      <UiButton v-if="pendingFor(item)" size="md" class="w-full" :disabled="change.isPending.value" @click="review(item)">
        {{ t('actions.checkOriginal') }}
      </UiButton>
      <template v-else>
        <UiButton v-if="allowed('accept', item)" size="md" class="w-full" data-gs="today-handover-accept"
          :disabled="change.isPending.value" @click="inspect(item, 'accept')">
          {{ t('workbench.today.member.handoverAcceptBtn') }}
        </UiButton>
        <UiButton v-if="allowed('offer', item)" :variant="allowed('accept', item) ? 'outline' : 'primary'"
          size="md" class="w-full" :disabled="change.isPending.value" @click="inspect(item, 'offer')">
          {{ item.recipientId ? t('actions.reassign') : t('actions.offer') }}
        </UiButton>
        <UiButton v-if="allowed('cancel', item)" size="sm" variant="outline"
          :disabled="change.isPending.value" @click="inspect(item, 'cancel')">{{ t('actions.withdraw') }}</UiButton>
      </template>
      <UiButton v-if="admin" size="sm" variant="ghost" @click="detail(item.projectId)">{{ t('workbench.common.openDetail') }}</UiButton>
    </div>
    <UiDialog v-if="selection" v-model:open="dialogOpen"
      :title="selection.action === 'offer' ? t('actions.offer') : selection.action === 'cancel' ? t('actions.withdraw') : t('workbench.today.member.handoverAcceptBtn')"
      :description="titleOf(selection.item)">
      <p>{{ t('workbench.today.admin.handoverFollowups', { count: selection.item.followupCount }) }}</p>
      <div v-if="locked && !change.isPending.value" role="alert" class="mt-3 space-y-2 text-sm text-brass-ink">
        <p>{{ t('actions.uncertainHandover') }}</p>
        <p v-if="locked.name">{{ t('actions.originalReceiver', { name: locked.name }) }}</p>
        <UiButton variant="outline" size="xs" :disabled="change.isPending.value" @click="reload">{{ t('actions.checkLatest') }}</UiButton>
      </div>
      <template v-else-if="selection.action === 'offer'">
        <label for="handover-recipient" class="mb-2 mt-4 block text-sm">{{ t('actions.receiver') }}</label>
        <UiSelect v-if="candidates.length" id="handover-recipient" v-model="recipientId" class="w-full"
          :placeholder="t('actions.choose')" :options="candidates" :disabled="change.isPending.value" />
        <p v-else class="text-sm text-brass-ink">{{ t('actions.noCandidate') }}</p>
        <p v-if="selection.item.recipientName" class="mt-2 text-xs text-ink-secondary">{{ t('actions.replace', { name: selection.item.recipientName }) }}</p>
      </template>
      <p class="mt-3 text-sm text-ink-secondary">
        {{ selection.action === 'offer' ? t('actions.offerHint') : selection.action === 'cancel' ? t('actions.cancelHint') : t('actions.acceptHint') }}
      </p>
      <template #footer>
        <UiButton variant="outline" :disabled="change.isPending.value" @click="dialogOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton :loading="change.isPending.value" :disabled="!relevant || !canSubmit(selection.action, relevant)" @click="change.mutate()">
          {{ locked ? t('actions.retryOriginal') : selection.action === 'offer' ? t('actions.send') : selection.action === 'cancel' ? t('actions.withdraw') : t('workbench.today.member.handoverAcceptBtn') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
