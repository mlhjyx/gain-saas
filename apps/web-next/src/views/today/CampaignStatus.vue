<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { getCampaignDetail, getCampaignPlanJob } from '@/api/domains/settings';
import { UiButton, UiDialog } from '@/components/ui';
import { useSessionStore } from '@/stores/session';
import { formatDateTime } from '@/utils/format';

const props = defineProps<{ campaignId: string; jobId?: string }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const session = useSessionStore();
const generation = session.sessionGeneration;
const enabled = computed(() => session.isAuthenticated && !session.isIdentityOnly &&
  !session.isAdmin && session.sessionGeneration === generation);
const result = useQuery({
  enabled,
  retry: false,
  gcTime: 0,
  queryKey: computed(() => ['today', 'campaign-status', generation, props.campaignId, props.jobId] as const),
  queryFn: async ({ signal, queryKey }) => {
    const [, , , campaignId, jobId] = queryKey;
    const [campaign, job] = await Promise.all([
      getCampaignDetail(campaignId, signal), getCampaignPlanJob(campaignId, jobId, signal),
    ]);
    if (campaign?.id !== campaignId || (jobId && job?.id !== jobId) || (job && job.campaignId !== campaignId)) {
      throw new Error('Campaign not available');
    }
    return { campaign, job };
  },
});
const current = computed(() => result.data.value);
const status = computed(() => {
  switch (current.value?.job?.state) {
    case 'SUCCEEDED': return t('actions.planDone');
    case 'FAILED': return t('actions.planFailed');
    case 'NEEDS_HUMAN': return t('actions.planReview');
    case 'RUNNING': case 'PENDING': return t('actions.planning');
    default: return t('actions.noPlan');
  }
});
</script>

<template>
  <UiDialog v-if="enabled" :open="true" :title="t('actions.planTitle')" :description="current?.campaign.name"
    @update:open="open => { if (!open) emit('close'); }">
    <p v-if="result.isPending.value">{{ t('common.loading') }}</p>
    <p v-else-if="result.isError.value" role="alert">{{ t('workbench.common.loadFailed') }}</p>
    <div v-else-if="current" class="space-y-3">
      <p class="font-medium">{{ status }}</p>
      <p class="break-words">{{ current.job?.objective || current.campaign.objective }}</p>
      <p v-if="current.job?.updatedAt" class="text-xs text-ink-muted">{{ formatDateTime(current.job.updatedAt) }}</p>
      <p class="text-sm text-ink-secondary">{{ t('actions.planContact') }}</p>
    </div>
    <template #footer>
      <UiButton variant="outline" @click="emit('close')">{{ t('workbench.common.close') }}</UiButton>
      <UiButton :loading="result.isFetching.value" @click="result.refetch()">{{ t('workbench.common.refresh') }}</UiButton>
    </template>
  </UiDialog>
</template>
