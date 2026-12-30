<script setup lang="ts">
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { RefreshCw } from '@lucide/vue';
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { syncChannelAccounts } from '@/api/domains/settings';
import type { SocialChannelAccount } from '@/api/domains/social';
import { queryKeys } from '@/api/query-keys';
import { UiButton, UiDialog } from '@/components/ui';
import { useSessionStore } from '@/stores/session';

const props = defineProps<{ accounts: SocialChannelAccount[]; ready: boolean }>();
const { t } = useI18n();
const session = useSessionStore();
const generation = session.sessionGeneration;
const queryClient = useQueryClient();
const open = ref(false);
const receipt = ref<Awaited<ReturnType<typeof syncChannelAccounts>> | null>(null);
const failed = ref(false);
const isAdmin = computed(() => generation === session.sessionGeneration && session.isAdmin);
const eligible = computed(() => props.ready && isAdmin.value && props.accounts.some(account =>
  ['facebook', 'instagram', 'linkedin', 'tiktok', 'x'].includes(account.provider) &&
  ['connected', 'action_required', 'disconnected'].includes(account.connectionStatus) &&
  !account.unbindPending && !account.profileMissing && account.riskStatus !== 'disabled'));
const unverified = computed(() => receipt.value?.unverifiedAccountIds.map(id => {
  const account = props.accounts.find(item => item.id === id);
  return account ? account.displayName + ' (' + account.provider + ')' : id;
}) ?? []);
const sync = useMutation({
  retry: false,
  networkMode: 'always',
  mutationFn: () => {
    if (!eligible.value) throw new Error(t('social.accounts.syncFailed'));
    receipt.value = null;
    failed.value = false;
    return syncChannelAccounts();
  },
  onSettled: async (data, error) => {
    if (!isAdmin.value) return;
    open.value = false;
    try {
      await queryClient.invalidateQueries({ queryKey: queryKeys.social.accounts() }, { throwOnError: true });
      if (!isAdmin.value) return;
      if (!error && data && Number.isSafeInteger(data.checked) && data.checked >= 0 &&
          Number.isSafeInteger(data.changed) && data.changed >= 0 && data.changed <= data.checked &&
          Array.isArray(data.unverifiedAccountIds) && data.unverifiedAccountIds.every(id => typeof id === 'string')) {
        receipt.value = data;
      } else failed.value = true;
    } catch {
      failed.value = true;
    }
  },
});
</script>

<template>
  <div v-if="isAdmin" class="space-y-2">
    <UiButton v-if="eligible" variant="outline" size="xs" :loading="sync.isPending.value"
      data-gs="social-sync-accounts" @click="open = true">
      <RefreshCw class="size-3.5" /> {{ t('social.accounts.sync') }}
    </UiButton>
    <p v-if="failed" role="alert" class="text-xs text-cinnabar-ink">{{ t('social.accounts.syncFailed') }}</p>
    <div v-else-if="receipt" role="status" class="space-y-1 text-xs text-ink-secondary">
      <p>{{ t('social.accounts.syncSummary', { checked: receipt.checked, changed: receipt.changed, unknown: unverified.length }) }}</p>
      <p v-if="unverified.length" class="break-words text-brass-ink">
        {{ t('social.accounts.syncUnknown', { accounts: unverified.join(', ') }) }}
      </p>
    </div>
    <UiDialog v-model:open="open" :title="t('social.accounts.sync')" :description="t('social.accounts.syncDescription')">
      <template #footer>
        <UiButton variant="outline" @click="open = false">{{ t('common.cancel') }}</UiButton>
        <UiButton :loading="sync.isPending.value" :disabled="!eligible" @click="sync.mutate()">
          {{ t('social.accounts.sync') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
