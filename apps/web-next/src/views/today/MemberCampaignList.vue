<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink } from 'vue-router';
import { z } from 'zod';
import { listCampaigns } from '@/api/domains/settings';
import { UiButton, UiDialog } from '@/components/ui';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import { formatDateTime } from '@/utils/format';

const emit = defineEmits<{ close: [] }>();
const { t, te } = useI18n();
const session = useSessionStore();
const generation = session.sessionGeneration;
const enabled = computed(() => session.isAuthenticated && !session.isIdentityOnly &&
  !session.isAdmin && generation === session.sessionGeneration);
const campaigns = z.array(z.object({
  id: z.uuid(), name: z.string(), objective: z.string().nullish(), createdAt: z.string(),
  latestRevision: z.object({ revisionNo: z.number().int().positive(), state: z.string() }).nullable(),
}));
const list = useQuery({
  queryKey: ['today', 'member-campaigns', generation],
  enabled, retry: false, staleTime: 0, gcTime: 0,
  queryFn: async ({ signal }) => campaigns.parse(await listCampaigns(signal)),
});
</script>

<template>
  <UiDialog v-if="enabled" :open="true" :title="t('actions.campaigns')" :description="t('actions.campaignHint')"
    @update:open="open => { if (!open) emit('close'); }">
    <p v-if="list.isPending.value" role="status">{{ t('common.loading') }}</p>
    <p v-else-if="list.isError.value" role="alert">{{ t('workbench.common.loadFailed') }}</p>
    <p v-else-if="!list.data.value?.length" class="text-sm text-ink-secondary">{{ t('actions.campaignEmpty') }}</p>
    <div v-else class="space-y-3">
      <p v-if="list.data.value.length >= 100" class="text-xs text-ink-muted">{{ t('actions.campaignLimit') }}</p>
      <ul class="divide-y divide-border-subtle">
        <li v-for="item in list.data.value" :key="item.id" class="py-3 first:pt-0">
          <RouterLink class="block rounded-sm text-sm hover:bg-surface-hover focus-visible:outline-2 [overflow-wrap:anywhere]"
            :to="{ path: ROUTES.TODAY, query: { panel: 'campaigns', campaignId: item.id } }">
            <b class="text-ink-primary">{{ item.name }}</b>
            <p v-if="item.objective" class="my-1 line-clamp-2 text-ink-secondary">{{ item.objective }}</p>
            <span class="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
              {{ formatDateTime(item.createdAt) }}
              <template v-if="item.latestRevision">
                <span>{{ t('actions.revision', { number: item.latestRevision.revisionNo }) }}</span>
                <span v-if="te('actions.revisionState.' + item.latestRevision.state)">
                  {{ t('actions.revisionState.' + item.latestRevision.state) }}
                </span>
              </template>
              <span v-else>{{ t('actions.noRevision') }}</span>
              <span class="ml-auto text-brand-primary">{{ t('actions.campaignOpen') }}</span>
            </span>
          </RouterLink>
        </li>
      </ul>
    </div>
    <template #footer>
      <UiButton variant="outline" @click="emit('close')">{{ t('workbench.common.close') }}</UiButton>
      <UiButton :loading="list.isFetching.value" @click="list.refetch()">{{ t('workbench.common.refresh') }}</UiButton>
    </template>
  </UiDialog>
</template>
