<script setup lang="ts">
import { formatError } from '@/utils/api-error';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  Bell,
  Check,
  Clock,
  ChevronRight,
  FileText,
  LocateFixed,
  Link2,
  Plus,
  RotateCcw,
  Search,
  Unlink2,
  UserPlus,
  X,
} from '@lucide/vue';
import { computed, onScopeDispose, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { defaultReminderTime, useConversationDraft } from '@/domains/inbox/drafts';
import { leadFromChat, projectFromChat } from '@/domains/inbox/navigation';
import { useSessionStore } from '@/stores/session';
import { useI18n } from 'vue-i18n';
import { inquiryStageKey } from '@/domains/inbox/inquiry-stage';
import {
  assignChatMessagesToPurchase,
  createChatBuyerLead,
  createChatReminder,
  getChatContext,
  listChatReminders,
  searchChatBuyerLeads,
  updateChatContext,
  updateChatReminder,
  type ChatAssignPurchaseInput,
  type ChatBuyerLead,
  type ChatConversationView,
  type ChatPersonalReminderStatus,
  type ChatPersonalReminderView,
} from '@/api/domains/inbox';
import { queryKeys } from '@/api/query-keys';
import { ChannelBrandIcon, GainosOpticalIcon } from '@/assets/brand';
import InboxPeerAvatar from './InboxPeerAvatar.vue';
import { canWriteChatProject, knownPeer, peerCompany, peerName } from './conversationLinks';
import type { PurchasesBoardResponse, PurchaseQuoteVersionView } from '@/api/domains/purchases';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiInput,
  UiSelect,
  type SelectOption,
} from '@/components/ui';

const props = defineProps<{
  conversation: ChatConversationView;
  purchaseBoard: PurchasesBoardResponse | null;
  checkingPurchases: boolean;
  purchaseError: boolean;
  activeProjectId?: string;
  assignmentScope: string;
  assignmentBlocked: boolean;
  selectedMessageIds: string[];
  quotes: PurchaseQuoteVersionView[];
}>();

const emit = defineEmits<{
  clearSelectedMessages: [];
  retryPurchases: [];
  composeQuote: [projectId: string];
  locate: [projectId: string];
}>();

const write = useWriteIntent();
const { t } = useI18n();
const queryClient = useQueryClient();

// Both the desktop rail and mobile drawer are keyed by conversation, sender
// and recipient. A late write may refresh its original cache, never another panel.
const session = useSessionStore();
const generation = session.sessionGeneration;
let mounted = true;
onScopeDispose(() => { mounted = false; });
const conversationId = computed(() => props.conversation.id);
const { draft, field } = useConversationDraft(computed(() => props.conversation));
const currentSession = () => generation === session.sessionGeneration;
const activePanel = () => mounted && currentSession();
const hasConversation = computed(() => Boolean(conversationId.value));
const relatedProjects = computed(() => {
  const all = props.conversation.relatedProjects ?? [];
  const active = all.find(project => project.id === props.activeProjectId);
  return active ? [active, ...all.filter(project => project.id !== active.id)] : all;
});

function projectStageLabel(state: string) {
  return t(inquiryStageKey(state));
}

function getLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

// ── 1. 买家上下文查询与绑定 / 新建 / 解绑 ──

const contextQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.context(conversationId.value)),
  queryFn: () => getChatContext(conversationId.value),
  enabled: hasConversation,
});

const buyer = computed(() => {
  const context = contextQuery.data.value;
  return !contextQuery.isError.value && context?.conversationId === conversationId.value ? context.buyerLead : null;
});
const title = computed(() => buyer.value?.name?.trim() || peerName(props.conversation, t('inbox.whatsapp.unnamedPeer')));
const company = computed(() => buyer.value?.company?.trim() || peerCompany(props.conversation));
const linkedLead = computed(() => {
  const context = contextQuery.data.value;
  const lead = context?.buyerLead;
  return !contextQuery.isError.value && context?.conversationId === conversationId.value && lead?.source === 'confirmed' && context.leadRef === lead.id
    ? lead.id : null;
});

function currentVersion() {
  const context = contextQuery.data.value;
  if (!activePanel() || !context || context.conversationId !== conversationId.value || contextQuery.isError.value || contextQuery.isFetching.value) {
    throw new Error(t('inbox.whatsapp.conversationChanged'));
  }
  return context.version;
}

function refreshContext() {
  if (!currentSession()) return;
  const id = conversationId.value;
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.context(id) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.messages(id) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
}

const leadSearchInput = ref('');
const submittedLeadSearch = ref('');
const leadSearchOpen = ref(false);

const buyerLeadSearchQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.inbox.buyerLeads(conversationId.value, submittedLeadSearch.value),
  ),
  queryFn: () => searchChatBuyerLeads(conversationId.value, submittedLeadSearch.value),
  enabled: computed(() => hasConversation.value && leadSearchOpen.value),
});

function triggerLeadSearch() {
  submittedLeadSearch.value = leadSearchInput.value.trim();
  leadSearchOpen.value = true;
}

const bindLeadMutation = useMutation({
  mutationFn: async (lead: ChatBuyerLead) => {
    return updateChatContext(conversationId.value, { leadRef: lead.id, version: currentVersion() });
  },
  onSuccess: () => {
    refreshContext();
    if (!activePanel()) return;
    toast.success(t('inbox.context.bindSuccess'));
    leadSearchOpen.value = false;
    leadSearchInput.value = '';
  },
  onError: (err) => {
    refreshContext();
    if (!activePanel()) return;
    toast.error(formatError(err, t('inbox.context.bindFailed')));
  },
});

const unbindDialogOpen = ref(false);
const unbindMutation = useMutation({
  mutationFn: async () => {
    return updateChatContext(conversationId.value, { leadRef: null, version: currentVersion() });
  },
  onSuccess: () => {
    refreshContext();
    if (!activePanel()) return;
    unbindDialogOpen.value = false;
    toast.success(t('inbox.context.unbindSuccess'));
  },
  onError: (err) => {
    refreshContext();
    if (!activePanel()) return;
    toast.error(formatError(err, t('inbox.context.unbindFailed')));
  },
});

const createLeadDialogOpen = ref(false);
const newLeadName = ref('');
const newLeadCompany = ref('');
const newLeadEmail = ref('');
const newLeadPhone = ref('');

function openCreateLeadDialog() {
  newLeadName.value = '';
  newLeadCompany.value = props.conversation?.peer?.companyName ?? '';
  newLeadEmail.value = '';
  newLeadPhone.value = '';
  createLeadDialogOpen.value = true;
}

const createLeadMutation = useMutation({
  mutationFn: async () => {
    const version = currentVersion();
    return createChatBuyerLead(conversationId.value, {
      name: newLeadName.value.trim(),
      ...(newLeadCompany.value.trim() ? { company: newLeadCompany.value.trim() } : {}),
      ...(newLeadEmail.value.trim() ? { email: newLeadEmail.value.trim() } : {}),
      ...(newLeadPhone.value.trim() ? { phone: newLeadPhone.value.trim() } : {}),
      version,
    });
  },
  onSuccess: () => {
    refreshContext();
    if (!activePanel()) return;
    createLeadDialogOpen.value = false;
    toast.success(t('inbox.context.createLeadSuccess'));
  },
  onError: (err) => {
    refreshContext();
    if (!activePanel()) return;
    toast.error(formatError(err, t('inbox.context.createLeadFailed')));
  },
});

// ── 2. 消息归属采购单（assignChatMessagesToPurchase） ──

const assignMode = ref<'existing' | 'new'>('existing');
const targetProjectId = ref('');
const newProjectTitle = field('projectTitle');
const newProjectNextStep = field('projectNextStep');
const lastLinkedProjectId = ref('');
const writableProjects = computed(() => {
  const board = props.purchaseBoard;
  if (!board || props.assignmentBlocked) return [];
  return board.projects.filter(project => canWriteChatProject(board, project) &&
    (!props.activeProjectId || project.id === props.activeProjectId) &&
    relatedProjects.value.some(related => related.id === project.id));
});

// Multiple active orders for one buyer must remain an explicit choice.
const projectOptions = computed<SelectOption[]>(() =>
  writableProjects.value.map(p => ({
    value: p.id,
    label: p.buyerName ? p.title + ' (' + p.buyerName + ')' : p.title,
  })),
);
const selectedProject = computed(() => writableProjects.value.find(p => p.id === targetProjectId.value));
let assignmentEpoch = 0;
function resetAssignment() {
  ++assignmentEpoch;
  targetProjectId.value = '';
  assignMode.value = 'existing';
}
watch([() => props.activeProjectId, () => props.assignmentScope], () => {
  resetAssignment();
  lastLinkedProjectId.value = '';
}, { flush: 'sync' });
watch(() => props.selectedMessageIds.length, count => {
  if (!count) resetAssignment();
}, { flush: 'sync' });
watch(writableProjects, list => {
  if (!props.purchaseBoard) return;
  if (!selectedProject.value) targetProjectId.value = '';
  if (!list.length && !props.activeProjectId && !props.assignmentBlocked) assignMode.value = 'new';
}, { immediate: true });

const canSubmitAssign = computed(() => {
  if (props.assignmentBlocked || !props.purchaseBoard || props.purchaseBoard.mode !== 'active' ||
      !props.selectedMessageIds.length || props.selectedMessageIds.length > 50) return false;
  if (assignMode.value === 'existing') return !!selectedProject.value;
  return !!newProjectTitle.value.trim() && newProjectTitle.value.trim().length <= 120 && newProjectNextStep.value.trim().length <= 500;
});

function assignMessages() {
  if (!activePanel() || !canSubmitAssign.value || assignPurchaseMutation.isPending.value) return;
  const project = selectedProject.value;
  const target = assignMode.value === 'existing' && project
    ? { mode: 'existing' as const, projectId: project.id, expectedVersion: project.version }
    : { mode: 'new' as const, title: newProjectTitle.value.trim(),
        ...(newProjectNextStep.value.trim() ? { nextStep: newProjectNextStep.value.trim() } : {}) };
  assignPurchaseMutation.mutate({ epoch: assignmentEpoch, body: { messageIds: [...props.selectedMessageIds], target } });
}

const assignPurchaseMutation = useMutation({
  mutationFn: ({ body: input, epoch }: { epoch: number; body: Omit<ChatAssignPurchaseInput, 'commandId'> }) => {
    const id = conversationId.value;
    if (!activePanel() || session.modeFence || epoch !== assignmentEpoch || !canSubmitAssign.value ||
        input.messageIds.length !== props.selectedMessageIds.length ||
        !input.messageIds.every(messageId => props.selectedMessageIds.includes(messageId)) ||
        input.target.mode !== assignMode.value ||
        (input.target.mode === 'existing' && (input.target.projectId !== selectedProject.value?.id ||
          input.target.expectedVersion !== selectedProject.value?.version))) throw new Error(t('common.lockedMode'));
    return write('chat:link:' + id, input,
      (body, commandId) => assignChatMessagesToPurchase(id, { ...body, commandId }, commandId));
  },
  onSuccess: (result, { body: input, epoch }) => {
    if (!currentSession()) return;
    refreshContext();
    void queryClient.invalidateQueries({ queryKey: queryKeys.purchases.all });
    if (!activePanel() || epoch !== assignmentEpoch) return;
    if (input.target.mode === 'new' && draft.value.projectTitle.trim() === input.target.title &&
        draft.value.projectNextStep.trim() === (input.target.nextStep ?? '')) {
      newProjectTitle.value = '';
      newProjectNextStep.value = '';
    }
    lastLinkedProjectId.value = result.projectId;
    toast.success(t('inbox.context.assignSuccess'));
    if (input.messageIds.length === props.selectedMessageIds.length &&
      input.messageIds.every(id => props.selectedMessageIds.includes(id))) emit('clearSelectedMessages');
  },
  onError: (err, { epoch }) => {
    if (!activePanel() || epoch !== assignmentEpoch) return;
    emit('retryPurchases');
    toast.error(formatError(err, t('inbox.context.assignFailed')));
  },
});

// ── 3. 个人跟进提醒 CRUD（list / create / update） ──

const reminderFilter = ref<ChatPersonalReminderStatus>('open');
const newReminderNote = field('reminder');
const newReminderDueLocal = field('dueLocal');
const showCreateReminder = ref(Boolean(newReminderNote.value));

const remindersQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.inbox.reminders({
      conversationId: conversationId.value,
      status: reminderFilter.value,
    }),
  ),
  queryFn: () =>
    listChatReminders({
      conversationId: conversationId.value,
      status: reminderFilter.value,
    }),
  enabled: hasConversation,
});

function addReminder() {
  const note = newReminderNote.value.trim();
  const dueLocal = newReminderDueLocal.value;
  if (!activePanel() || !note || !dayjs(dueLocal).isValid() || createReminderMutation.isPending.value) return;
  createReminderMutation.mutate({ note, dueLocal });
}

const createReminderMutation = useMutation({
  mutationFn: ({ note, dueLocal }: { note: string; dueLocal: string }) => {
    const id = conversationId.value;
    if (!activePanel()) throw new Error(t('inbox.whatsapp.conversationChanged'));
    return write('chat:reminder:' + id, {
      conversationId: id, dueAt: dayjs(dueLocal).toISOString(), timeZone: getLocalTimeZone(), note,
    }, (body, commandId) => createChatReminder({ ...body, commandId }, commandId));
  },
  onSuccess: (_, input) => {
    if (!currentSession()) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.reminders() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.today.reminders() });
    if (newReminderNote.value.trim() === input.note && newReminderDueLocal.value === input.dueLocal) {
      newReminderNote.value = '';
      newReminderDueLocal.value = defaultReminderTime();
      showCreateReminder.value = false;
    }
    if (!activePanel()) return;
    toast.success(t('inbox.context.reminderCreateSuccess'));
    reminderFilter.value = 'open';
  },
  onError: (err) => {
    if (activePanel()) toast.error(formatError(err, t('inbox.context.reminderCreateFailed')));
  },
});

const updateReminderMutation = useMutation({
  mutationFn: async (input: {
    reminder: ChatPersonalReminderView;
    nextStatus: ChatPersonalReminderStatus;
  }) => {
    if (!activePanel() || input.reminder.conversationId !== conversationId.value) throw new Error(t('inbox.whatsapp.conversationChanged'));
    return write(`chat:update:${input.reminder.id}`, {
      version: input.reminder.version, status: input.nextStatus,
    }, (body, key) => updateChatReminder(input.reminder.id, body, key));
  },
  onSuccess: () => {
    if (!currentSession()) return;
    if (activePanel()) toast.success(t('inbox.context.reminderUpdateSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.reminders() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.today.reminders() });
  },
  onError: (err) => {
    if (!activePanel()) return;
    void remindersQuery.refetch();
    toast.error(formatError(err, t('inbox.context.reminderUpdateFailed')));
  },
});

</script>

<template>
  <div class="min-w-0 divide-y divide-border-subtle bg-surface [overflow-wrap:anywhere]" data-gs="inbox-context-panel">
    <!-- 1. 关联买家与联系人 -->
    <section class="border-b border-border-subtle bg-surface-subtle/50" data-gs="inbox-context-buyer" :aria-label="t('inbox.context.buyerSectionTitle')">
      <div class="px-5 py-4">
        <div class="mb-3 flex items-center justify-between gap-2">
          <InboxPeerAvatar :chat="conversation" size="lg" class="ring-2 ring-surface" />
          <UiBadge v-if="!knownPeer(conversation)" tone="warning">{{ t('inbox.whatsapp.unverifiedPeer') }}</UiBadge>
          <UiBadge v-else-if="buyer?.source === 'manual'" tone="neutral">{{ t('inbox.context.boundManual') }}</UiBadge>
        </div>
        <h2 class="font-display text-[21px] leading-tight font-semibold tracking-tight text-ink-primary">{{ title }}</h2>
        <p v-if="company && company !== title" class="mt-1.5 w-fit max-w-full rounded-md border border-border-subtle bg-surface px-2 py-1 text-xs font-medium text-ink-secondary">{{ company }}</p>
        <p class="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-ink-secondary">
          <ChannelBrandIcon name="whatsapp" :size="16" />
          {{ t('inbox.tabs.whatsapp') }}
          <span v-if="conversation.peer?.maskedIdentifier && conversation.peer.maskedIdentifier !== title">
            · {{ conversation.peer.maskedIdentifier }}
          </span>
        </p>
        <p v-if="buyer?.hint" class="mt-1 text-xs text-ink-muted">{{ buyer.hint }}</p>
        <p v-if="contextQuery.isPending.value" class="mt-3 text-xs text-ink-secondary">{{ t('common.loading') }}</p>
        <UiButton v-else-if="contextQuery.isError.value" class="mt-3" variant="outline" size="xs"
          @click="contextQuery.refetch()">{{ t('common.retry') }}</UiButton>
        <template v-else-if="buyer">
          <RouterLink v-if="linkedLead" :to="leadFromChat(linkedLead, conversationId)"
            class="mt-3 inline-flex min-h-8 items-center gap-1 text-[13px] font-medium text-brand-primary hover:underline">
            {{ t('inbox.context.openBuyer') }} <ChevronRight class="size-3.5" />
          </RouterLink>
          <details class="mt-1 text-xs text-ink-secondary">
            <summary class="cursor-pointer py-2 hover:text-ink-primary">{{ t('inbox.context.manageLink') }}</summary>
            <div class="flex flex-wrap items-center gap-2">
              <UiButton variant="outline" size="xs" @click="leadSearchOpen = !leadSearchOpen">
                <Link2 class="size-3.5" />{{ t('inbox.context.searchLeadBtn') }}
              </UiButton>
              <UiButton variant="ghost" size="xs" class="text-cinnabar-ink hover:bg-cinnabar-bg hover:text-cinnabar-ink"
                @click="unbindDialogOpen = true">
                <Unlink2 class="size-3.5" />{{ t('inbox.context.unbindBtn') }}
              </UiButton>
            </div>
          </details>
        </template>
        <div v-else class="mt-3 space-y-2">
          <p class="text-xs leading-relaxed text-ink-secondary">{{ t('inbox.context.unboundDesc') }}</p>
          <div class="flex flex-wrap gap-2">
            <UiButton variant="outline" size="xs" @click="leadSearchOpen = !leadSearchOpen">
              <Search class="size-3.5" />{{ t('inbox.context.searchLeadBtn') }}
            </UiButton>
            <UiButton variant="secondary" size="xs" @click="openCreateLeadDialog">
              <UserPlus class="size-3.5" />{{ t('inbox.context.createLeadToggle') }}
            </UiButton>
          </div>
        </div>
      </div>

      <!-- 搜索并绑定已有买家线索 -->
      <div v-if="leadSearchOpen" class="space-y-2.5 border-t border-border-subtle px-5 py-3">
        <form class="flex items-center gap-1.5" @submit.prevent="triggerLeadSearch">
          <UiInput
            v-model="leadSearchInput"
            :placeholder="t('inbox.context.searchLeadPlaceholder')"
            class="h-8 text-xs"
          />
          <UiButton type="submit" variant="secondary" size="xs" :aria-label="t('inbox.context.searchLeadBtn')">
            <Search class="size-3.5" />
          </UiButton>
        </form>

        <p v-if="buyerLeadSearchQuery.isFetching.value" class="text-xs text-ink-muted">
          {{ t('inbox.context.searchingLeads') }}
        </p>
        <UiButton v-else-if="buyerLeadSearchQuery.isError.value" size="xs" variant="outline" @click="buyerLeadSearchQuery.refetch()">
          {{ t('common.retry') }}
        </UiButton>
        <div
          v-else-if="(buyerLeadSearchQuery.data.value?.choices ?? []).length === 0"
          class="text-xs text-ink-muted"
        >
          {{ t('inbox.context.noLeadResults') }}
        </div>
        <ul v-else class="max-h-44 space-y-1.5 overflow-y-auto">
          <li
            v-for="choice in buyerLeadSearchQuery.data.value?.choices ?? []"
            :key="choice.id"
            class="flex items-center justify-between gap-2 rounded-sm border border-border-subtle bg-surface px-2.5 py-2"
          >
            <div class="min-w-0 flex-1">
              <p class="truncate text-xs font-semibold text-ink-primary">
                {{ choice.company || choice.name || t('inbox.whatsapp.unnamedPeer') }}
              </p>
              <p v-if="choice.name || choice.hint" class="truncate text-[11px] text-ink-muted">
                {{ [choice.name, choice.hint].filter(Boolean).join(' · ') }}
              </p>
            </div>
            <UiButton
              variant="outline"
              size="xs"
              :loading="bindLeadMutation.isPending.value"
              @click="bindLeadMutation.mutate(choice)"
            >
              {{ t('inbox.context.bindLeadBtn') }}
            </UiButton>
          </li>
        </ul>
      </div>
    </section>

    <!-- 2. 关联采购单与消息归属 -->
    <section class="space-y-3 px-5 py-4" data-gs="inbox-context-purchases">
      <div class="flex items-center justify-between gap-2">
        <h3 class="text-sm font-semibold">{{ t('inbox.context.purchasesSectionTitle') }}</h3>
        <span v-if="relatedProjects.length" class="gs-tabular text-xs text-ink-muted">{{ relatedProjects.length }}</span>
      </div>
      <RouterLink v-if="lastLinkedProjectId" :to="projectFromChat(lastLinkedProjectId, conversationId)"
        class="block text-xs font-medium text-brand-primary underline underline-offset-2">
        {{ t('inbox.context.openLinkedProject') }}
      </RouterLink>
      <ul v-if="relatedProjects.length" class="divide-y divide-border-subtle">
        <li v-for="proj in relatedProjects" :key="proj.id" class="space-y-2 py-3 first:pt-0 last:pb-0">
          <RouterLink :to="projectFromChat(proj.id, conversationId)"
            class="group flex min-w-0 items-center gap-3 rounded-sm focus-visible:outline-focus-ring">
            <span class="inline-flex size-9 shrink-0 items-center justify-center rounded-md"
              :class="proj.id === activeProjectId ? 'bg-brand-tint text-brand-primary' : 'bg-surface-subtle text-ink-secondary'">
              <FileText class="size-4" aria-hidden="true" />
            </span>
            <span class="min-w-0 flex-1">
              <span class="block text-[13px] font-semibold group-hover:text-brand-primary">{{ proj.title }}</span>
              <span class="mt-0.5 block text-xs text-ink-secondary">
                {{ projectStageLabel(proj.state) }}
                <span v-if="proj.buyerName && proj.buyerName !== company && proj.buyerName !== title"> · {{ proj.buyerName }}</span>
              </span>
            </span>
            <ChevronRight class="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
          </RouterLink>
          <div v-for="q in quotes.filter(item => item.projectId === proj.id)" :key="q.id"
            class="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span class="flex min-w-0 items-center gap-1.5">
              <GainosOpticalIcon name="quotes" :size="15" />
              {{ t('inbox.whatsapp.quoteRevision', { revision: q.revision }) }}
            </span>
            <strong v-if="q.priceTerms?.totalPrice" class="gs-tabular text-right text-brand-primary">
              {{ q.currency }} {{ q.priceTerms.totalPrice }}
            </strong>
          </div>
          <div class="flex flex-wrap items-center gap-1">
            <UiButton variant="ghost" size="xs" class="px-1.5 text-brand-primary" @click="emit('locate', proj.id)">
              <LocateFixed class="size-3.5" /> {{ t('inbox.focus.showOriginal') }}
            </UiButton>
            <UiButton variant="ghost" size="xs" class="px-1.5" @click="emit('composeQuote', proj.id)">
              {{ t('inbox.whatsapp.reviewQuote') }}
            </UiButton>
          </div>
        </li>
      </ul>
      <p v-else class="text-xs text-ink-muted">{{ t('inbox.context.noRelatedProjects') }}</p>

      <!-- 勾选消息归属到采购单 -->
      <div class="space-y-2.5" :class="selectedMessageIds.length > 0 ? 'border-t border-border-subtle pt-3' : ''">
        <div
          v-if="selectedMessageIds.length > 0"
          class="flex items-center justify-between gap-2 rounded-sm border border-brand-border bg-brand-tint/70 px-2.5 py-1.5 text-xs text-brand-ink"
        >
          <span class="font-medium">
            {{ t('inbox.context.selectedMessagesHint', { count: selectedMessageIds.length }) }}
          </span>
          <button
            type="button"
            class="cursor-pointer text-[11px] underline underline-offset-2 hover:opacity-80"
            @click="emit('clearSelectedMessages')"
          >
            {{ t('inbox.whatsapp.clearMessageSelection') }}
          </button>
        </div>
        <p v-else-if="!relatedProjects.length" class="text-xs leading-relaxed text-ink-muted">
          {{ t('inbox.context.noSelectedMessagesHint') }}
        </p>

        <template v-if="selectedMessageIds.length">
          <p v-if="assignmentBlocked" role="status" class="text-xs text-brass-ink">{{ t('common.reviewDraftFirst') }}</p>
          <p v-else-if="checkingPurchases" class="text-xs text-ink-muted">{{ t('common.loading') }}</p>
          <UiButton v-else-if="purchaseError" size="xs" variant="outline" @click="emit('retryPurchases')">{{ t('common.retry') }}</UiButton>
          <p v-else-if="!purchaseBoard" class="text-xs text-ink-secondary">{{ t('common.lockedMode') }}</p>
        </template>
        <div v-if="selectedMessageIds.length > 0 && purchaseBoard && !assignmentBlocked" class="space-y-2.5">
          <div class="grid grid-cols-2 gap-1.5">
            <UiButton
              :variant="assignMode === 'existing' ? 'secondary' : 'ghost'"
              size="xs"
              :disabled="projectOptions.length === 0"
              @click="assignMode = 'existing'"
            >
              {{ t('inbox.context.assignModeExisting') }}
            </UiButton>
            <UiButton
              :variant="assignMode === 'new' ? 'secondary' : 'ghost'"
              size="xs"
              @click="assignMode = 'new'"
            >
              {{ t('inbox.context.assignModeNew') }}
            </UiButton>
          </div>

          <p v-if="assignMode === 'existing' && !projectOptions.length" class="text-xs text-brass-ink">
            {{ t('inbox.context.noWritableInquiry') }}
          </p>
          <div v-else-if="assignMode === 'existing'">
            <UiSelect
              v-model="targetProjectId"
              :options="projectOptions"
              :placeholder="t('inbox.context.assignSelectProject')"
              class="w-full"
            />
          </div>

          <div v-else class="space-y-2">
            <UiInput
              v-model="newProjectTitle"
              maxlength="120"
              :placeholder="t('inbox.context.assignNewTitlePlaceholder')"
              class="h-8 text-xs"
            />
            <UiInput
              v-model="newProjectNextStep"
              maxlength="500"
              :placeholder="t('inbox.context.assignNewNextStepPlaceholder')"
              class="h-8 text-xs"
            />
          </div>

          <UiButton
            variant="primary"
            size="xs"
            class="w-full"
            :disabled="!canSubmitAssign"
            :loading="assignPurchaseMutation.isPending.value"
            @click="assignMessages"
          >
            {{ t('inbox.context.assignSubmitBtn') }}
          </UiButton>
        </div>
      </div>
    </section>

    <!-- 3. 个人跟进提醒 CRUD -->
    <section class="space-y-3 px-5 py-4" data-gs="inbox-context-reminders">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <Bell class="size-4 shrink-0 text-brand-vivid" />
          <h3 class="truncate text-[13px] font-semibold text-ink-primary">
            {{ t('inbox.context.remindersSectionTitle') }}
          </h3>
        </div>
        <UiButton
          variant="ghost"
          size="xs"
          @click="showCreateReminder = !showCreateReminder"
        >
          <Plus class="size-3.5" />
          {{ t('inbox.context.reminderAddToggle') }}
        </UiButton>
      </div>

      <div class="flex flex-wrap items-center gap-1">
        <UiButton
          v-for="st in (['open', 'done', 'cancelled'] as const)"
          :key="st"
          :variant="reminderFilter === st ? 'secondary' : 'ghost'"
          size="xs"
          :aria-pressed="reminderFilter === st"
          @click="reminderFilter = st"
        >
          {{
            st === 'open'
              ? t('inbox.context.reminderFilterOpen')
              : st === 'done'
                ? t('inbox.context.reminderFilterDone')
                : t('inbox.context.reminderFilterCancelled')
          }}
        </UiButton>
      </div>

      <!-- 新建提醒表单 -->
      <form
        v-if="showCreateReminder"
        class="space-y-3 rounded-md bg-shell p-3"
        @submit.prevent="addReminder"
      >
        <textarea
          v-model="newReminderNote"
          maxlength="400"
          rows="2"
          required
          :placeholder="t('inbox.context.reminderNotePlaceholder')"
          class="w-full resize-none rounded-sm border border-border-default bg-surface px-2.5 py-2 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
        />
        <label class="block space-y-1">
          <span class="text-[11px] font-medium text-ink-secondary">
            {{ t('inbox.context.reminderDueAtLabel') }} · {{ getLocalTimeZone() }}
          </span>
          <input
            v-model="newReminderDueLocal"
            type="datetime-local"
            required
            class="h-8 w-full rounded-sm border border-border-default bg-surface px-2.5 text-xs text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
          />
        </label>
        <div class="flex items-center justify-end gap-1.5">
          <UiButton variant="ghost" size="xs" @click="showCreateReminder = false; newReminderNote = ''; newReminderDueLocal = defaultReminderTime()">
            {{ t('inbox.context.cancelBtn') }}
          </UiButton>
          <UiButton
            type="submit"
            variant="primary"
            size="xs"
            :disabled="!newReminderNote.trim() || !newReminderDueLocal"
            :loading="createReminderMutation.isPending.value"
          >
            {{ t('inbox.context.reminderCreateBtn') }}
          </UiButton>
        </div>
      </form>

      <UiButton v-if="remindersQuery.isError.value" variant="outline" size="xs" @click="remindersQuery.refetch()">{{ t('common.retry') }}</UiButton>
      <ul v-else-if="(remindersQuery.data.value ?? []).length > 0" class="space-y-2">
        <li
          v-for="rem in remindersQuery.data.value ?? []"
          :key="rem.id"
          class="space-y-2 border-t border-border-subtle py-3"
        >
          <p class="text-xs leading-relaxed text-ink-primary">{{ rem.note }}</p>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="gs-tabular inline-flex items-center gap-1 text-xs font-medium text-brand-primary">
              <Clock class="size-3" />
              {{ dayjs(rem.dueAt).format('MM-DD HH:mm') }} · {{ getLocalTimeZone() }}
            </span>
            <div class="flex items-center gap-1">
              <UiButton
                v-if="rem.status === 'open'"
                variant="ghost"
                size="xs"
                :loading="updateReminderMutation.isPending.value"
                @click="updateReminderMutation.mutate({ reminder: rem, nextStatus: 'done' })"
              >
                <Check class="size-3 text-pine-accent" />
                {{ t('inbox.context.reminderMarkDone') }}
              </UiButton>
              <UiButton
                v-if="rem.status === 'open'"
                variant="ghost"
                size="xs"
                :loading="updateReminderMutation.isPending.value"
                @click="updateReminderMutation.mutate({ reminder: rem, nextStatus: 'cancelled' })"
              >
                <X class="size-3 text-ink-muted" />
                {{ t('inbox.context.reminderCancel') }}
              </UiButton>
              <UiButton
                v-if="rem.status !== 'open'"
                variant="ghost"
                size="xs"
                :loading="updateReminderMutation.isPending.value"
                @click="updateReminderMutation.mutate({ reminder: rem, nextStatus: 'open' })"
              >
                <RotateCcw class="size-3" />
                {{ t('inbox.context.reminderReopen') }}
              </UiButton>
            </div>
          </div>
        </li>
      </ul>
      <p v-else class="text-xs text-ink-muted">
        {{ t('inbox.context.remindersEmpty') }}
      </p>
    </section>

    <!-- 新建线索弹窗 -->
    <UiDialog
      v-model:open="createLeadDialogOpen"
      :title="t('inbox.context.createLeadToggle')"
    >
      <form class="space-y-3" @submit.prevent="createLeadMutation.mutate()">
        <label class="block space-y-1">
          <span class="text-xs font-medium text-ink-secondary">
            {{ t('inbox.context.createLeadName') }} *
          </span>
          <UiInput
            v-model="newLeadName"
            required
            :placeholder="t('inbox.context.createLeadNamePlaceholder')"
          />
        </label>
        <label class="block space-y-1">
          <span class="text-xs font-medium text-ink-secondary">
            {{ t('inbox.context.createLeadCompany') }}
          </span>
          <UiInput
            v-model="newLeadCompany"
            :placeholder="t('inbox.context.createLeadCompanyPlaceholder')"
          />
        </label>
        <label class="block space-y-1">
          <span class="text-xs font-medium text-ink-secondary">
            {{ t('inbox.context.createLeadEmail') }}
          </span>
          <UiInput v-model="newLeadEmail" type="email" />
        </label>
        <label class="block space-y-1">
          <span class="text-xs font-medium text-ink-secondary">
            {{ t('inbox.context.createLeadPhone') }}
          </span>
          <UiInput v-model="newLeadPhone" type="tel" />
        </label>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="createLeadDialogOpen = false">
          {{ t('inbox.context.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :disabled="!newLeadName.trim()"
          :loading="createLeadMutation.isPending.value"
          @click="createLeadMutation.mutate()"
        >
          {{ t('inbox.context.createLeadSubmit') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 解绑确认弹窗 -->
    <UiDialog
      v-model:open="unbindDialogOpen"
      :title="t('inbox.context.unbindConfirmTitle')"
      :description="t('inbox.context.unbindConfirmDesc')"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" @click="unbindDialogOpen = false">
          {{ t('inbox.context.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="unbindMutation.isPending.value"
          @click="unbindMutation.mutate()"
        >
          {{ t('inbox.context.unbindConfirmBtn') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
