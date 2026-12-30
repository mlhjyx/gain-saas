<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { useI18n } from 'vue-i18n';
import dayjs from 'dayjs';
import { customersApi } from '@/api/domains/customers';
import { fetchLeadMailEvents, fetchLeadWhatsAppProgress, leadWhatsAppStatusKey } from '@/api/domains/lead-whatsapp';
import { listPurchaseQuotes, readPurchases } from '@/api/domains/purchases';
import { queryKeys } from '@/api/query-keys';
import { IridescentBadge, type GainIconName } from '@/components/visual';
import { UiButton } from '@/components/ui';
import { inquiryStageKey } from '@/domains/inbox/inquiry-stage';
import { inboxObjectId } from '@/domains/inbox/navigation';
import { ROUTES, routeBuilders } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import { useContactChannel } from './contact-channel';

// The parent keys this panel to a verified lead, buyer and login generation.
const props = defineProps<{ leadId: string }>();
const session = useSessionStore();
const id = props.leadId.trim().toLowerCase();
const { t } = useI18n();
const channel = useContactChannel();
const workspace = session.workspaceId!;
const user = session.snapshot!.userId;
const generation = session.sessionGeneration;
const scope = [...queryKeys.inbox.leadWhatsAppScope(workspace, user), 'activity', id, generation];
const options = { retry: false, gcTime: 0, staleTime: 0 } as const;
const chats = useQuery({
  ...options, queryKey: [...queryKeys.inbox.leadWhatsAppProgress(workspace, user, [id]), generation, 'history'],
  queryFn: async ({ signal }) => {
    const data = await fetchLeadWhatsAppProgress([id], signal);
    if (!data.allowedLeadIds.includes(id)) throw new Error('Lead unavailable');
    return data.items.filter(item => item.leadId.toLowerCase() === id);
  },
});
const mail = useQuery({
  ...options, queryKey: [...queryKeys.inbox.leadMailEvents(workspace, user, id), generation],
  queryFn: ({ signal }) => fetchLeadMailEvents(id, signal),
});
const mailEvents = computed(() => [...(mail.data.value ?? [])].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)));
const mailLimited = computed(() => {
  const inbound = mailEvents.value.filter(event => event.direction === 'inbound').length;
  return inbound >= 50 || mailEvents.value.length - inbound >= 50;
});
const touches = useQuery({
  ...options, queryKey: [...scope, 'manual'],
  queryFn: ({ signal }) => customersApi.listT0Touches(id, signal),
});
const board = useQuery({
  ...options, queryKey: [...scope, 'projects'],
  queryFn: ({ signal }) => readPurchases({ leadId: id }, signal),
});
const conversations = computed(() => [...new Set((chats.isSuccess.value ? chats.data.value : [])
  ?.flatMap(row => inboxObjectId(row.conversationId) ? [row.conversationId] : []) ?? [])]);
const projects = computed(() => {
  const data = board.isSuccess.value && board.data.value;
  if (!data || data.mode === 'legacy') return [];
  const sources = new Set(data.sources.filter(s => s.origin === 'chat' && s.threadId && conversations.value.includes(s.threadId)).map(s => s.id));
  return data.projects.filter(p => p.directLead || p.sourceIds.some(source => sources.has(source)));
});
const showQuotes = computed(() => board.isSuccess.value && board.data.value?.mode !== 'legacy' && conversations.value.length > 0);
const quotes = useQuery({
  ...options, queryKey: computed(() => [...scope, 'quotes', conversations.value.slice(0, 10)]),
  enabled: showQuotes,
  queryFn: async ({ signal }) => {
    const ids = conversations.value.slice(0, 10);
    const replies = await Promise.allSettled(ids.map(async conversationId => {
      const result = await listPurchaseQuotes({ conversationId, includeFileDrafts: false });
      signal.throwIfAborted();
      return result.quotes.filter(q => q.conversationId === conversationId);
    }));
    const all = replies.flatMap(r => r.status === 'fulfilled' ? r.value : []);
    return { items: [...new Map(all.map(q => [q.id, q])).values()], partial: replies.some(r => r.status === 'rejected') };
  },
});
const date = (at?: string | null) => at && dayjs(at).isValid() ? dayjs(at).format('YYYY-MM-DD HH:mm') : '—';
const label = (key: string) => t('workbench.customers.follow.' + key);
const manual = computed(() => touches.data.value?.filter(row => row.leadId.toLowerCase() === id) ?? []);
const blocks = computed(() => [
  { key: 'status', icon: 'whatsapp', query: chats, count: chats.data.value?.length },
  { key: 'mail', icon: 'email', query: mail, count: mailEvents.value.length },
  { key: 'manual', icon: 'clock', query: touches, count: manual.value.length },
  { key: 'projects', icon: 'purchases', query: board, count: projects.value.length, partial: board.data.value?.nextCursor || board.data.value?.nextSourceCursor },
  ...(showQuotes.value
    ? [{ key: 'quotes', icon: 'quote', query: quotes, count: quotes.data.value?.items.length,
      partial: conversations.value.length > 10 || quotes.data.value?.partial }] : []),
]);
</script>

<template>
  <div class="divide-y divide-border-subtle" data-gs="customer-followup">
    <section v-for="block in blocks" :key="block.key" class="space-y-2 py-3 text-xs text-ink-secondary">
      <div class="flex items-center gap-2">
        <IridescentBadge :size="32" :icon="block.icon as GainIconName" />
        <h3 class="mr-auto text-sm font-semibold text-ink-primary">{{ label(block.key) }}</h3>
        <UiButton variant="ghost" size="xs" :loading="block.query.isFetching.value" @click="block.query.refetch()">
          {{ t(block.query.isError.value || block.partial ? 'workbench.common.retry' : 'workbench.common.refresh') }}
        </UiButton>
      </div>
      <p v-if="block.query.isError.value" role="alert">{{ label('failed') }}</p>
      <p v-else-if="block.query.isPending.value">{{ t('common.loading') }}</p>
      <p v-else-if="block.key === 'projects' && board.data.value?.mode === 'legacy'">{{ label('disabled') }}</p>
      <template v-else>
        <p v-if="block.partial" role="status">{{ label('limited') }}</p>
        <p v-else-if="!block.count">{{ label('empty') }} · {{ label('emptyHint') }}</p>
        <template v-if="block.key === 'status'">
          <div v-for="chat in chats.data.value" :key="chat.conversationId" class="activity">
            <span>{{ t(leadWhatsAppStatusKey(chat.status)) }} · {{ chat.phoneMasked }}<br />{{ date(chat.at) }}</span>
            <RouterLink v-if="inboxObjectId(chat.conversationId)" :to="{ path: ROUTES.INBOX, query: { tab: 'whatsapp', conversationId: chat.conversationId } }">{{ label('open') }}</RouterLink>
          </div>
        </template>
        <template v-else-if="block.key === 'mail'">
          <p v-if="mailLimited" role="status">{{ label('mailLimited') }}</p>
          <div v-for="event in mailEvents" :key="event.id" class="activity">
            {{ label(event.direction) }}<time>{{ date(event.at) }}</time>
          </div>
        </template>
        <template v-else-if="block.key === 'manual'">
          <div v-for="touch in manual" :key="touch.id" class="activity">
            <span>{{ channel(touch.channel === 'mailto' ? 'email' : touch.channel).label }} · {{ t('workbench.customers.touch.' + touch.outcome) }} {{ touch.targetMasked }}</span>
            <time>{{ date(touch.createdAt) }}</time>
          </div>
        </template>
        <template v-else-if="block.key === 'projects'">
          <div v-for="project in projects" :key="project.id" class="activity">
            <RouterLink :to="{ path: ROUTES.PURCHASES, query: { leadId: id, projectId: project.id } }">{{ project.title || t('workbench.customers.chats.untitled') }}</RouterLink>
            <span>{{ [t(inquiryStageKey(project.state)), project.nextStep].filter(Boolean).join(' · ') }}</span>
          </div>
        </template>
        <template v-else>
          <div v-for="quote in quotes.data.value?.items" :key="quote.id" class="activity">
            <RouterLink :to="{ path: routeBuilders.purchaseQuotes(quote.projectId), query: { quoteVersionId: quote.id } }">
              {{ quote.projectTitle }} · {{ t('workbench.customers.follow.revision', { n: quote.revision }) }}
            </RouterLink>
            <span>{{ label(quote.status) }} · {{ date(quote.createdAt) }}</span>
          </div>
        </template>
      </template>
    </section>
  </div>
</template>

<style scoped>
.activity { display: flex; flex-wrap: wrap; justify-content: space-between; gap: .5rem; align-items: center; padding-block: .375rem; }
.activity a { color: var(--gs-brand-ink); font-weight: 500; }
.activity a:hover { text-decoration: underline; }
</style>
