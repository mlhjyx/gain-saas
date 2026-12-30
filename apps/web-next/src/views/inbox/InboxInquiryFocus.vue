<script setup lang="ts">
import { ArrowRightLeft, ChevronRight, FileText, LocateFixed, X } from '@lucide/vue';
import { useQuery } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRoute } from 'vue-router';
import type { ChatConversationView, ChatMessageView } from '@/api/domains/inbox';
import { readPurchaseSourceMessage, type PurchasesBoardResponse } from '@/api/domains/purchases';
import { queryKeys } from '@/api/query-keys';
import { UiButton, UiDialog } from '@/components/ui';
import { inboxObjectId } from '@/domains/inbox/navigation';
import { chatInquirySources, inquiryRoute, originalForChat } from './conversationLinks';

const props = defineProps<{
  conversation: ChatConversationView;
  quoteProjectId?: string;
  sourceBoard: PurchasesBoardResponse | null;
  checkingBoard: boolean;
  messages: ChatMessageView[];
  hasOlder: boolean;
  loadingOlder: boolean;
}>();
const emit = defineEmits<{
  focus: [id: string | null];
  locate: [projectId?: string, sourceId?: string];
  older: [];
  retryBoard: [];
}>();
const route = useRoute();
const { t } = useI18n();
const projects = computed(() => props.conversation.relatedProjects ?? []);
const picking = ref(false);
const choosingSource = ref(false);
const conversationId = computed(() => props.conversation.id);
const fromQuote = computed(() => route.query.quoteVersionId !== undefined);
const projectId = computed(() => route.query.projectId === undefined ? props.quoteProjectId : inboxObjectId(route.query.projectId));
const sourceId = computed(() => inboxObjectId(route.query.sourceId));
const reminderId = computed(() => inboxObjectId(route.query.messageId));
const fromReminder = computed(() => !fromQuote.value && route.query.messageId !== undefined && route.query.sourceId === undefined);
const fromInquiry = computed(() => !fromQuote.value && !fromReminder.value &&
  (route.query.sourceId !== undefined || route.query.projectId !== undefined));
const selected = computed(() => projects.value.find(item => item.id === projectId.value));
const invalidLink = computed(() => fromInquiry.value && (
  !selected.value || (route.query.sourceId !== undefined && !sourceId.value)
));
const activeProject = computed(() => fromInquiry.value && !invalidLink.value ? selected.value : undefined);
const otherProjects = computed(() => projects.value.filter(item => item.id !== activeProject.value?.id));
const visibleProject = computed(() => {
  if (fromQuote.value || props.quoteProjectId) return selected.value;
  if (fromInquiry.value) return activeProject.value;
  if (!fromReminder.value && projects.value.length === 1) return projects.value[0];
  return undefined;
});

const sources = computed(() => activeProject.value && props.sourceBoard
  ? chatInquirySources(props.sourceBoard, conversationId.value, activeProject.value.id) : []);
const targetSource = computed(() => sourceId.value
  ? sources.value.find(item => item.id === sourceId.value)
  : sources.value.length === 1 ? sources.value[0] : undefined);
const originalQuery = useQuery({
  queryKey: computed(() => [
    ...queryKeys.purchases.sourceMessage(targetSource.value?.id ?? ''), 'chat', conversationId.value,
    props.conversation.channelAccountId, projectId.value,
  ] as const),
  enabled: computed(() => !!targetSource.value),
  queryFn: ({ queryKey }) => readPurchaseSourceMessage(queryKey[2]),
  retry: false,
  staleTime: 0,
});
const original = computed(() => {
  const response = originalQuery.data.value;
  const source = targetSource.value;
  if (!source || !response || originalQuery.isFetching.value || originalQuery.isError.value) return null;
  return originalForChat(response, source, conversationId.value);
});
const busy = computed(() => !!activeProject.value && (props.checkingBoard ||
  (!!targetSource.value && originalQuery.isFetching.value)));
const needsChoice = computed(() => !sourceId.value && sources.value.length > 1);
const missing = computed(() => fromInquiry.value && !busy.value && !original.value && !needsChoice.value);
const requestedMessageId = computed(() => fromReminder.value ? reminderId.value : original.value?.id);
const loadedMessage = computed(() => {
  const id = requestedMessageId.value;
  if (!id) return null;
  return props.messages.find(message => message.id === id && (fromReminder.value || message.direction === 'incoming')) ?? null;
});
const projectLink = computed(() => visibleProject.value
  ? inquiryRoute(visibleProject.value.id, conversationId.value, original.value ? targetSource.value?.id : undefined)
  : undefined);
watch(() => loadedMessage.value?.id, id => emit('focus', id ?? null), { immediate: true, flush: 'post' });
watch([projectId, sourceId], () => { choosingSource.value = false; picking.value = false; });
function locate(project?: string, source?: string) {
  picking.value = false;
  choosingSource.value = false;
  emit('locate', project, source);
}
</script>

<template>
  <section v-if="projects.length || fromInquiry || fromReminder" class="shrink-0 space-y-1 border-b border-border-subtle bg-surface px-3 pb-3 text-xs sm:px-5" data-gs="inbox-inquiry-focus">
    <div v-if="projects.length" class="flex min-h-10 min-w-0 items-center gap-2 rounded-sm bg-shell px-3 py-2">
      <FileText class="size-4 shrink-0 text-ink-secondary" aria-hidden="true" />
      <template v-if="visibleProject && projectLink">
        <span class="min-w-0 flex-1 truncate text-[13px] font-medium" :title="visibleProject.title">{{ visibleProject.title }}</span>
        <RouterLink :to="projectLink" class="inline-flex shrink-0 items-center gap-1 font-medium text-brand-primary hover:underline">
          {{ t('inbox.focus.openProject') }} <ChevronRight class="size-3.5" aria-hidden="true" />
        </RouterLink>
      </template>
      <template v-else>
        <span class="min-w-0 flex-1">{{ t('inbox.focus.linkedCount', { count: projects.length }) }}</span>
        <button class="inline-flex cursor-pointer items-center gap-1 font-medium text-brand-primary hover:underline" type="button" @click="picking = true">
          {{ t('inbox.focus.chooseProject') }} <ChevronRight class="size-3.5" aria-hidden="true" />
        </button>
      </template>
    </div>
    <div v-if="!fromQuote && (fromInquiry || fromReminder || (visibleProject && !quoteProjectId))" class="flex min-w-0 flex-wrap items-center justify-end gap-x-1 text-ink-secondary @min-[28rem]:gap-x-3">
      <span v-if="busy" class="mr-auto" role="status">{{ t('inbox.focus.checking') }}</span>
      <template v-else-if="loadedMessage">
        <button type="button" class="mr-auto inline-flex min-h-8 cursor-pointer items-center gap-1 text-brand-primary"
          @click="emit('focus', loadedMessage.id)">
          <LocateFixed class="size-3.5" /> {{ t('inbox.focus.showOriginal') }}
        </button>
      </template>
      <button v-if="!busy && (needsChoice || sources.length > 1)" type="button"
        class="inline-flex min-h-8 cursor-pointer items-center gap-1 text-brand-primary hover:underline" @click="choosingSource = true">
        {{ t('inbox.focus.chooseSource', { count: sources.length }) }}
      </button>
      <button v-if="otherProjects.length === 1 && otherProjects[0]" type="button"
        class="inline-flex min-h-8 min-w-0 max-w-[52%] cursor-pointer items-center gap-1 hover:text-brand-primary"
        :title="t('inbox.focus.locateProject', { title: otherProjects[0].title })" @click="locate(otherProjects[0].id)">
        <span class="truncate">{{ t('inbox.focus.locateProject', { title: otherProjects[0].title }) }}</span>
        <ArrowRightLeft class="size-3.5 shrink-0" />
      </button>
      <button v-else-if="otherProjects.length > 1" type="button"
        class="inline-flex min-h-8 cursor-pointer items-center gap-1 hover:text-brand-primary" @click="picking = true">
        {{ t('inbox.focus.switchProject') }} <ArrowRightLeft class="size-3.5" />
      </button>
      <button v-if="fromInquiry || fromReminder" type="button" class="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-sm hover:bg-surface-hover"
        :aria-label="t('inbox.focus.exit')" :title="t('inbox.focus.exit')" @click="locate()">
        <X class="size-3.5" />
      </button>
    </div>
    <div v-if="missing || (fromReminder && !loadedMessage)" role="status"
      class="flex flex-wrap items-center gap-1.5 rounded-sm border border-border-subtle bg-surface-subtle px-3 py-2 leading-relaxed text-ink-secondary">
      <span class="flex-1 basis-40">{{ t(fromReminder && reminderId && hasOlder ? 'inbox.focus.olderReminder' : 'inbox.focus.missing') }}</span>
      <UiButton v-if="fromReminder && reminderId && hasOlder" variant="outline" size="xs" :loading="loadingOlder" @click="emit('older')">
        {{ t('inbox.whatsapp.loadOlderMessages') }}
      </UiButton>
      <UiButton v-else-if="activeProject && !invalidLink" size="xs" variant="outline" @click="emit('retryBoard')">
        {{ t('common.retry') }}
      </UiButton>
    </div>
    <div v-else-if="original && !loadedMessage" class="rounded-sm border-l-2 border-brand-vivid bg-surface-subtle px-3 py-2" role="status">
      <span class="text-ink-muted">{{ t('inbox.focus.earlierOriginal') }} · {{ dayjs(original.at).format('MM-DD HH:mm') }}</span>
      <p class="mt-1 max-h-20 overflow-auto text-[13px] whitespace-pre-wrap [overflow-wrap:anywhere]">
        {{ original.text || t('inbox.whatsapp.contentUnavailable') }}
      </p>
    </div>
    <UiDialog v-model:open="picking" :title="t('inbox.focus.chooseProject')" :description="t('inbox.focus.chooseProjectHint')">
      <div class="divide-y divide-border-subtle">
        <div v-for="project in projects" :key="project.id" class="flex flex-wrap items-center justify-between gap-2 py-3">
          <button type="button" class="flex min-h-10 flex-1 cursor-pointer items-center gap-2 text-left [overflow-wrap:anywhere] hover:text-brand-primary"
            @click="locate(project.id)">
            <LocateFixed class="size-4 shrink-0 text-ink-secondary" />{{ project.title }}
          </button>
          <RouterLink :to="inquiryRoute(project.id, conversationId)" class="text-xs font-medium text-brand-primary hover:underline">
            {{ t('inbox.focus.openProject') }}
          </RouterLink>
        </div>
      </div>
    </UiDialog>
    <UiDialog v-model:open="choosingSource" :title="t('inbox.focus.chooseSource', { count: sources.length })" :description="activeProject?.title">
      <button v-for="source in sources" :key="source.id" type="button"
        class="block w-full cursor-pointer border-b border-border-subtle px-2 py-3 text-left hover:bg-surface-hover" @click="locate(projectId ?? undefined, source.id)">
        <span class="text-xs text-ink-secondary">{{ dayjs(source.occurredAt).format('YYYY-MM-DD HH:mm') }}</span>
        <span class="mt-1 line-clamp-2 text-sm [overflow-wrap:anywhere]">{{ source.summary && source.summary !== 'WHATSAPP_INBOUND' ? source.summary : t('inbox.focus.showOriginal') }}</span>
      </button>
    </UiDialog>
  </section>
</template>
