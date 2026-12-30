<script setup lang="ts">
import { ChevronLeft, ChevronRight, FileText, MessageCircle, RefreshCw, Search } from '@lucide/vue';
import { useInfiniteQuery, useQuery } from '@tanstack/vue-query';
import { useDebounceFn, useMediaQuery } from '@vueuse/core';
import dayjs from 'dayjs';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { inquiryStageKey } from '@/domains/inbox/inquiry-stage';
import { useRoute, useRouter } from 'vue-router';
import { getChatContext, getChatConversation, listChatConversations, type ChatConversationView } from '@/api/domains/inbox';
import { queryKeys } from '@/api/query-keys';
import { VisualPrismArt, IridescentBadge } from '@/components/visual';
import InboxPeerAvatar from '@/views/inbox/InboxPeerAvatar.vue';
import { ChannelBrandIcon } from '@/assets/brand';
import { UiButton, UiDrawer, UiInput } from '@/components/ui';
import { SHORTCUT_KEYS, useShortcuts } from '@/composables/useShortcuts';
import { recentChatsRoute } from '@/domains/customers/customer-navigation';
import { inboxObjectId } from '@/domains/inbox/navigation';
import { ROUTES, routeBuilders } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import CustomerDirectoryHeader from './CustomerDirectoryHeader.vue';
import CustomerInspectorHero from './CustomerInspectorHero.vue';
import { chatCompanyLead, chatIdentity, chatProjects } from './recent-chats';

const { t, locale } = useI18n();
const session = useSessionStore();
const route = useRoute();
const router = useRouter();
const desktop = useMediaQuery('(min-width: 64rem)');
const previewPane = ref<HTMLElement | null>(null);
const pane = ref<HTMLElement | null>(null);
const activeId = computed(() => inboxObjectId(route.query.conversation));
// Keep searches in this login only. Do not put names, search terms or message text in history.
const filters = session.sessionResource('customers-recent', () => ref({
  q: '', filter: 'all' as 'all' | 'awaiting',
}));
const typed = ref(filters.value.q);
const allowed = computed(() => route.path === ROUTES.CUSTOMERS && route.query.view === 'recent' &&
  session.isAuthenticated && !session.isIdentityOnly && !!session.workspaceId);
const conversations = useInfiniteQuery({
  queryKey: computed(() => queryKeys.inbox.conversations({ ...filters.value })),
  initialPageParam: undefined as string | undefined,
  queryFn: ({ signal, pageParam }) => listChatConversations({
    limit: 25, before: pageParam, q: filters.value.q || undefined, filter: filters.value.filter,
  }, signal),
  getNextPageParam: (page, _pages, _before, cursors) =>
    page.nextBefore && !cursors.includes(page.nextBefore) ? page.nextBefore : undefined,
  enabled: allowed,
  staleTime: 20_000,
});
const cursorStalled = computed(() =>
  !!conversations.data.value?.pages.at(-1)?.nextBefore && !conversations.hasNextPage.value);
const rows = computed(() => {
  const items = conversations.data.value?.pages.flatMap(page => page.items) ?? [];
  return [...new Map(items.filter(row => inboxObjectId(row.id)).map(row => [row.id, row])).values()]
    .map(chat => ({ chat, identity: chatIdentity(chat) }));
});
const listed = computed(() => rows.value.find(row => row.chat.id === activeId.value)?.chat);
// Return links can refer to a later page. Fetch just that chat without reading messages or marking it read.
const requested = useQuery({
  queryKey: computed(() => queryKeys.inbox.conversation(activeId.value ?? '')),
  queryFn: ({ queryKey }) => getChatConversation(queryKey[2]),
  enabled: computed(() => allowed.value && !!activeId.value && !listed.value && conversations.isSuccess.value &&
    !conversations.isFetching.value),
  retry: false,
  staleTime: 20_000,
});
const activeChat = computed(() => {
  if (!allowed.value || !activeId.value || (!conversations.isSuccess.value && !conversations.isFetchNextPageError.value)) return;
  if (listed.value) return listed.value;
  return requested.isSuccess.value && requested.data.value?.id === activeId.value ? requested.data.value : undefined;
});
const identity = computed(() => activeChat.value && chatIdentity(activeChat.value));
const context = useQuery({
  queryKey: computed(() => queryKeys.inbox.context(activeChat.value?.id ?? '')),
  queryFn: ({ queryKey }) => getChatContext(queryKey[2]),
  enabled: computed(() => !!activeChat.value && identity.value?.unconfirmed === false),
  retry: false,
  staleTime: 0,
});
const leadId = computed(() => activeChat.value && context.isSuccess.value && !context.isFetching.value
  ? chatCompanyLead(activeChat.value, context.data.value) : null);
const projects = computed(() => activeChat.value ? chatProjects(activeChat.value) : []);
const open = computed({
  get: () => !!activeId.value,
  set: (visible) => {
    if (visible || !allowed.value) return;
    const list = recentChatsRoute();
    if (router.options.history.state.back === router.resolve(list).fullPath) router.back();
    else void router.replace(list);
  },
});
useShortcuts([{
  combo: SHORTCUT_KEYS.CLOSE_OVERLAY, priority: 10, enabled: open,
  handler: () => { open.value = false; },
}]);
watch([activeId, pane, desktop, listed], ([id, list, wide]) => {
  if (id && wide) list?.querySelector('[data-gs="customers-conversation"][aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
}, { flush: 'post' });

watch([activeId, previewPane], () => {
  if (previewPane.value?.parentElement) previewPane.value.parentElement.scrollTop = 0;
}, { flush: 'post' });

function selectChat(id: string) {
  const next = recentChatsRoute(id);
  if (open.value) void router.replace(next);
  else void router.push(next);
}
function updateFilters(q: string, filter: 'all' | 'awaiting') {
  if (!allowed.value || (filters.value.q === q && filters.value.filter === filter)) return;
  if (open.value) void router.replace(recentChatsRoute());
  filters.value = { q, filter };
  if (pane.value) pane.value.scrollTop = 0;
}
const applySearch = useDebounceFn((value: string) => {
  if (typed.value === value && pane.value) updateFilters(value.trim(), filters.value.filter);
}, 320);

function chatTime(chat: ChatConversationView) {
  const raw = chat.lastMessage?.at ?? chat.lastMessageAt;
  if (!raw) return '';
  const date = dayjs(raw);
  if (!date.isValid()) return '';
  if (date.isSame(dayjs(), 'day')) return date.format('HH:mm');
  return new Intl.DateTimeFormat(locale.value, {
    month: 'short', day: 'numeric', ...(!date.isSame(dayjs(), 'year') && { year: 'numeric' }),
  }).format(date.toDate());
}
function preview(chat: ChatConversationView) {
  return chat.lastMessage?.preview?.trim() ||
    t(chat.lastMessage?.mediaKind ? 'workbench.customers.chats.attachment' : 'workbench.customers.chats.noPreview');
}
function projectStatus(state: string) {
  return t(inquiryStageKey(state));
}
function viewConversation(id: string) {
  void router.push({ path: ROUTES.INBOX, query: { tab: 'whatsapp', conversationId: id, fromCustomers: 'recent' } });
}
</script>

<template>
  <section class="grid min-w-0 grid-cols-1 bg-surface md:h-[calc(100dvh-var(--gs-topbar-h))]"
    :class="{ 'lg:grid-cols-[minmax(0,1fr)_clamp(20rem,30%,25rem)]': open }" data-gs="customers-recent-view">
    <div class="@container flex min-h-0 min-w-0 flex-col">
      <CustomerDirectoryHeader recent />
      <div ref="pane" class="min-h-0 px-4 pb-5 md:overflow-y-auto md:px-7">
        <div class="mt-4 flex items-center gap-2 text-xs text-ink-secondary">
          <IridescentBadge icon="whatsapp" variant="mint" :size="32" />{{ t('workbench.customers.chats.channel') }}
          <UiButton size="xs" variant="ghost" class="ml-auto" :aria-label="t('workbench.common.refresh')"
            :disabled="conversations.isFetching.value" @click="conversations.refetch()">
            <RefreshCw class="size-4" />
          </UiButton>
        </div>
        <div class="chat-tools flex flex-wrap items-center justify-between gap-3 py-4">
          <div class="flex flex-wrap items-center gap-1">
            <button v-for="filter in (['all', 'awaiting'] as const)" :key="filter" type="button"
              class="gs-motion-press cursor-pointer rounded-md px-2.5 py-2 text-[13px] text-ink-secondary hover:bg-surface-hover aria-pressed:bg-surface-subtle aria-pressed:font-semibold aria-pressed:text-ink-primary"
              :aria-pressed="filters.filter === filter" @click="updateFilters(typed.trim(), filter)">
              {{ t(filter === 'all' ? 'workbench.customers.tabs.all' : 'workbench.customers.chats.awaiting') }}
            </button>
          </div>
          <div class="search relative w-52">
            <Search class="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-ink-muted" />
            <UiInput v-model="typed" :maxlength="120" type="search" class="h-9 rounded-lg pl-9 text-[13px] shadow-none"
              :placeholder="t('workbench.customers.chats.search')" :aria-label="t('workbench.customers.chats.search')"
              @update:model-value="applySearch" />
          </div>
        </div>
        <div v-if="conversations.isPending.value" class="space-y-3" role="status">
          <span class="sr-only">{{ t('workbench.customers.chats.loading') }}</span>
          <div v-for="n in 3" :key="n" class="h-16 rounded-lg bg-shell" />
        </div>
        <div v-else-if="conversations.isError.value && !conversations.isFetchNextPageError.value"
          role="status" class="flex flex-wrap items-center gap-3 py-6 text-sm text-ink-secondary">
          {{ t('workbench.customers.chats.unavailable') }}
          <UiButton size="sm" variant="outline" @click="conversations.refetch()">{{ t('workbench.common.retry') }}</UiButton>
        </div>
        <div v-else-if="!rows.length" class="py-14 text-center text-sm text-ink-secondary" role="status">
          <VisualPrismArt variant="compass" class="mx-auto mb-4 size-32" />
          <h2 class="mb-2 font-display text-lg font-semibold text-ink-primary">
            {{ t(filters.q || filters.filter !== 'all' ? 'workbench.customers.chats.filtered' : 'workbench.customers.chats.empty') }}
          </h2>
          <UiButton v-if="filters.q || filters.filter !== 'all'" variant="outline" size="sm"
            @click="typed = ''; updateFilters('', 'all')">{{ t('workbench.common.clearFilters') }}</UiButton>
          <p v-else>{{ t('workbench.customers.chats.emptyHint') }}</p>
        </div>
        <div v-else class="text-sm">
          <div class="chat-grid chat-head mb-1 border-b border-border-subtle bg-surface text-xs text-ink-muted">
            <span>{{ t('workbench.customers.chats.peer') }}</span>
            <span>{{ t('workbench.customers.chats.last') }}</span>
            <span>{{ t('workbench.customers.chats.time') }}</span>
          </div>
          <button v-for="{ chat, identity: who } in rows" :key="chat.id" type="button"
            data-gs="customers-conversation" class="chat-grid chat-row gs-table-row cursor-pointer text-left"
            :aria-current="activeId === chat.id ? 'true' : undefined"
            :data-selected="activeId === chat.id ? 'true' : undefined" @click="selectChat(chat.id)">
            <span class="flex min-w-0 items-center gap-2.5">
              <InboxPeerAvatar :chat="chat" size="md" />
              <span class="min-w-0 space-y-1">
                <span class="block truncate font-semibold text-ink-primary">{{ who.title ?? t('workbench.customers.chats.unknown') }}</span>
                <span class="block truncate text-xs" :class="who.unconfirmed ? 'text-brass-ink' : 'text-ink-muted'">
                  {{ who.unconfirmed ? t(who.isNickname ? 'workbench.customers.chats.nickname' : 'workbench.customers.chats.pending') :
                    who.subtitle || chat.channelDisplayName || 'WhatsApp' }}
                </span>
              </span>
            </span>
            <span class="chat-preview min-w-0 text-[13px] text-ink-primary">
              <span class="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{{ preview(chat) }}</span>
              <span v-if="chat.awaitingSince" class="mt-1 inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-brand-primary">
                <span class="size-1.5 rounded-full bg-current" />{{ t('workbench.customers.chats.awaiting') }}
              </span>
            </span>
            <span class="chat-time text-xs text-ink-muted">{{ chatTime(chat) }}</span>
            <ChevronRight class="row-cue size-4 text-brand-primary" :class="{ 'opacity-0': activeId !== chat.id }" />
          </button>
          <div class="flex flex-wrap items-center justify-between gap-3 py-4 text-xs text-ink-muted">
            {{ t('workbench.customers.chats.loaded', { count: rows.length }) }}
            <UiButton v-if="open && desktop" size="xs" variant="ghost" @click="open = false">
              {{ t('workbench.customers.expandList') }}
            </UiButton>
            <UiButton v-if="conversations.hasNextPage.value" variant="outline" size="sm" :loading="conversations.isFetchingNextPage.value"
              :disabled="conversations.isFetching.value" @click="conversations.fetchNextPage()">
              {{ t(conversations.isFetchNextPageError.value ? 'workbench.common.retry' : 'workbench.customers.chats.more') }}
            </UiButton>
          </div>
          <p v-if="cursorStalled || conversations.isFetchNextPageError.value" role="status" class="text-sm text-brass-ink">
            {{ t('workbench.customers.chats.partial') }}
            <UiButton v-if="cursorStalled" variant="ghost" size="xs" @click="conversations.refetch()">{{ t('workbench.common.refresh') }}</UiButton>
          </p>
        </div>
      </div>
    </div>
    <UiDrawer v-if="open" v-model:open="open" :docked="desktop" :title="t('workbench.customers.chats.peer')">
      <template #header-actions>
        <UiButton v-if="!desktop" size="xs" variant="ghost" @click="open = false">
          <ChevronLeft class="size-4" />{{ t('workbench.common.backToList') }}
        </UiButton>
      </template>
      <div v-if="activeChat && identity" ref="previewPane" :key="activeChat.id" data-gs="customers-conversation-preview">
        <CustomerInspectorHero :title="identity.title ?? t('workbench.customers.chats.unknown')"
          :subtitle="identity.unconfirmed ? t(identity.isNickname ? 'workbench.customers.chats.nickname' : 'workbench.customers.chats.pending') : identity.subtitle">
          <InboxPeerAvatar :chat="activeChat" size="lg" />
          <template #channel>
            <span class="mt-2 flex items-center gap-1.5 text-xs text-ink-secondary">
              <ChannelBrandIcon name="whatsapp" :size="16" />WhatsApp
              <span v-if="activeChat.channelDisplayName" class="truncate">· {{ activeChat.channelDisplayName }}</span>
            </span>
          </template>
        </CustomerInspectorHero>
        <div class="flex flex-wrap gap-2">
          <UiButton class="flex-1" size="sm" @click="viewConversation(activeChat.id)">
            <MessageCircle class="size-4" />{{ t('workbench.customers.chats.open') }}
          </UiButton>
          <UiButton v-if="leadId" size="sm" class="flex-1" variant="outline"
            @click="router.push({ path: routeBuilders.customerLead(leadId), query: { fromRecent: activeChat.id } })">
            {{ t('workbench.customers.chats.company') }}
          </UiButton>
        </div>
        <section class="mt-5 border-t border-border-subtle pt-5">
          <div class="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h4 class="font-semibold">{{ t('workbench.customers.chats.recent') }}</h4>
            <span class="text-xs text-ink-muted">{{ chatTime(activeChat) }}</span>
          </div>
          <p class="text-xs text-ink-secondary">{{ t(activeChat.lastMessage?.direction === 'outgoing'
            ? 'workbench.customers.chats.outgoing' : activeChat.lastMessage?.direction === 'incoming'
              ? 'workbench.customers.chats.incoming' : 'workbench.customers.chats.last') }}</p>
          <p dir="auto" class="mt-2 whitespace-pre-wrap text-[15px] leading-relaxed [overflow-wrap:anywhere]">{{ preview(activeChat) }}</p>
        </section>
        <section class="mt-5 border-t border-border-subtle pt-5">
          <h4 class="mb-3 font-semibold">{{ t('workbench.customers.chats.inquiries') }}</h4>
          <p v-if="!projects.length" class="text-sm text-ink-secondary">{{ t('workbench.customers.chats.noInquiries') }}</p>
          <RouterLink v-for="project in projects" :key="project.id"
            class="flex items-center gap-3 border-b border-border-subtle py-3 text-sm last:border-b-0 hover:text-brand-primary"
            :to="{ path: ROUTES.PURCHASES, query: { projectId: project.id, fromRecent: activeChat.id } }">
            <span class="grid size-9 shrink-0 place-content-center rounded-lg bg-surface-subtle text-ink-secondary"><FileText class="size-4" /></span>
            <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <span class="block font-medium">{{ project.title || t('workbench.customers.chats.untitled') }}</span>
              <span class="text-xs text-ink-secondary">{{ projectStatus(project.state) }}</span>
            </span>
            <ChevronRight class="size-4 text-ink-muted" />
          </RouterLink>
        </section>
      </div>
      <p v-else-if="conversations.isPending.value || conversations.isFetching.value || requested.isFetching.value"
        role="status" class="text-sm text-ink-muted">{{ t('workbench.customers.chats.loading') }}</p>
      <div v-else role="status" class="space-y-3">
        <p>{{ t('workbench.customers.chats.unavailable') }}</p>
        <UiButton variant="outline" size="sm" @click="open = false">{{ t('workbench.common.backToList') }}</UiButton>
      </div>
    </UiDrawer>
  </section>
</template>

<style scoped>
.chat-grid {
  display: grid;
  width: 100%;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr) minmax(5rem, .33fr) 1rem;
  align-items: center;
  gap: .875rem;
  padding: .625rem .75rem;
}
.chat-row { min-height: 5rem; }
.chat-row[aria-current] { border-radius: .5rem; }
@container (max-width: 39rem) {
  .chat-head { display: none; }
  .chat-tools { flex-direction: column-reverse; align-items: stretch; }
  .chat-tools .search { width: 100%; }
  .chat-grid.chat-row {
    grid-template-columns: minmax(0, 1fr) auto;
    padding: .875rem .5rem;
    gap: .45rem .75rem;
  }
  .chat-preview { grid-column: 1 / -1; display: flex; align-items: center; gap: .75rem; padding-left: 3.125rem; }
  .chat-preview > :first-child { flex: 1; }
  .chat-time { grid-area: 1 / 2; }
  .row-cue { display: none; }
}
</style>
