<script setup lang="ts">
import { MailCheck, RefreshCw } from '@lucide/vue';
import { useInfiniteQuery } from '@tanstack/vue-query';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { listSentHistory } from '@/api/domains/sent-history';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { UiBadge, UiButton } from '@/components/ui';
import { useSessionStore } from '@/stores/session';
import { formatDateTime } from '@/utils/format';

const { t } = useI18n();
const session = useSessionStore();
const generation = session.sessionGeneration;
const allowed = computed(() => session.isAdmin && session.sessionGeneration === generation);
const history = useInfiniteQuery({
  queryKey: [...queryKeys.inbox.all, 'sent-history', generation],
  enabled: allowed,
  gcTime: 0,
  retry: false,
  initialPageParam: undefined as string | undefined,
  queryFn: ({ pageParam, signal }) => listSentHistory(pageParam, signal),
  getNextPageParam: (page, _pages, before) => {
    const lastId = page.at(-1)?.id;
    return page.length === 50 && lastId !== before ? lastId : undefined;
  },
});
const denied = computed(() => history.error.value instanceof ApiError && [401, 403].includes(history.error.value.status));
const rows = computed(() => denied.value ? [] : history.data.value?.pages.flat() ?? []);
</script>

<template>
  <section v-if="allowed" class="min-w-0" data-gs="sent-history" :aria-busy="history.isFetching.value">
    <header class="flex items-start justify-between gap-3 border-b border-border-subtle p-4 sm:px-6">
      <div>
        <h3 class="text-sm font-semibold">{{ t('mailHistory.title') }}</h3>
        <p class="mt-1 max-w-2xl text-xs leading-relaxed text-ink-secondary">{{ t('mailHistory.privacy') }}</p>
      </div>
      <UiButton variant="outline" size="xs" :disabled="history.isFetching.value"
        :loading="history.isRefetching.value" @click="history.refetch()">
        <RefreshCw v-if="!history.isRefetching.value" class="size-3.5" aria-hidden="true" />
        {{ t('mailHistory.refresh') }}
      </UiButton>
    </header>
    <p v-if="history.isPending.value" role="status" class="p-6 text-sm text-ink-muted">{{ t('mailHistory.loading') }}</p>
    <div v-else-if="!rows.length && !history.isError.value" class="px-5 py-12 text-center">
      <MailCheck class="mx-auto mb-3 size-6 text-ink-muted" aria-hidden="true" />
      <p class="text-sm font-semibold">{{ t('mailHistory.empty') }}</p>
      <p class="mt-1 text-xs text-ink-secondary">{{ t('mailHistory.emptyHint') }}</p>
    </div>
    <ul v-if="rows.length" class="divide-y divide-border-subtle">
      <li v-for="item in rows" :key="item.id" class="grid gap-2 px-4 py-5 sm:px-6 md:grid-cols-[1fr_auto] md:gap-6"
        data-gs="sent-item">
        <div class="min-w-0 space-y-1.5 text-xs text-ink-secondary [overflow-wrap:anywhere]">
          <div class="flex flex-wrap items-center gap-2">
            <strong class="text-sm text-ink-primary">{{ item.customer || t('mailHistory.customer') }}</strong>
            <UiBadge :tone="item.kind === 'reply' ? 'info' : 'neutral'">
              {{ t(item.kind === 'reply' ? 'mailHistory.reply' : 'mailHistory.outbound') }}
            </UiBadge>
          </div>
          <p v-if="item.subject" class="text-sm text-ink-primary">{{ item.subject }}</p>
          <p>{{ t('mailHistory.from') }} · {{ item.account }}</p>
        </div>
        <dl class="gs-tabular space-y-1 text-xs text-ink-secondary">
          <div v-if="item.sourceAt" class="flex justify-between gap-4">
            <dt>{{ t('mailHistory.sourceAt') }}</dt><dd>{{ formatDateTime(item.sourceAt) }}</dd>
          </div>
          <div v-if="item.inboundAt" class="flex justify-between gap-4">
            <dt>{{ t('mailHistory.inboundAt') }}</dt><dd>{{ formatDateTime(item.inboundAt) }}</dd>
          </div>
          <div class="flex justify-between gap-4 font-medium text-ink-primary">
            <dt>{{ t('mailHistory.sentAt') }}</dt><dd>{{ formatDateTime(item.at) }}</dd>
          </div>
        </dl>
      </li>
    </ul>
    <p v-if="history.isError.value" role="alert" class="p-4 text-center text-xs text-cinnabar-ink">
      {{ t(history.isFetchNextPageError.value ? 'mailHistory.moreFailed' : 'mailHistory.loadFailed') }}
    </p>
    <div v-if="!denied && history.hasNextPage.value" class="flex justify-center border-t border-border-subtle p-4">
      <UiButton variant="outline" :disabled="history.isFetching.value" :loading="history.isFetchingNextPage.value"
        @click="history.fetchNextPage()">{{ t('mailHistory.more') }}</UiButton>
    </div>
  </section>
</template>
