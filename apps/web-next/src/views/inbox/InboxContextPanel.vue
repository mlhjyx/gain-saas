<script setup lang="ts">
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  Bell,
  Building2,
  Check,
  Clock,
  FolderKanban,
  Link2,
  Plus,
  RotateCcw,
  Search,
  Unlink2,
  UserPlus,
  X,
} from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  assignChatMessagesToPurchase,
  clearChatContext,
  createChatBuyerLead,
  createChatReminder,
  getChatContext,
  listChatReminders,
  searchChatBuyerLeads,
  updateChatContext,
  updateChatReminder,
  type ChatBuyerLead,
  type ChatConversationView,
  type ChatPersonalReminderStatus,
  type ChatPersonalReminderView,
} from '@/api/domains/inbox';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { GainosOpticalIcon } from '@/assets/brand';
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
  conversation: ChatConversationView | null;
  selectedMessageIds: string[];
}>();

const emit = defineEmits<{
  clearSelectedMessages: [];
  contextChanged: [];
}>();

const { t } = useI18n();
const queryClient = useQueryClient();

const conversationId = computed(() => props.conversation?.id ?? '');
const hasConversation = computed(() => Boolean(conversationId.value));
const relatedProjects = computed(() => props.conversation?.relatedProjects ?? []);

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function getLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function formatError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    return err.userCopy?.title || err.message || fallback;
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

// ── 1. 买家上下文查询与绑定 / 新建 / 解绑 ──

const contextQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.context(conversationId.value)),
  queryFn: () => getChatContext(conversationId.value),
  enabled: hasConversation,
});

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
    const currentVersion = contextQuery.data.value?.version;
    return updateChatContext(conversationId.value, {
      leadRef: lead.id,
      ...(currentVersion !== undefined ? { version: currentVersion } : {}),
    });
  },
  onSuccess: () => {
    toast.success(t('inbox.context.bindSuccess'));
    leadSearchOpen.value = false;
    leadSearchInput.value = '';
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.context(conversationId.value) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
    emit('contextChanged');
  },
  onError: (err) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.context(conversationId.value) });
    toast.error(formatError(err, t('inbox.context.bindFailed')));
  },
});

const unbindDialogOpen = ref(false);
const unbindMutation = useMutation({
  mutationFn: async () => {
    const currentVersion = contextQuery.data.value?.version;
    return clearChatContext(conversationId.value, currentVersion);
  },
  onSuccess: () => {
    unbindDialogOpen.value = false;
    toast.success(t('inbox.context.unbindSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.context(conversationId.value) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
    emit('contextChanged');
  },
  onError: (err) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.context(conversationId.value) });
    toast.error(formatError(err, t('inbox.context.unbindFailed')));
  },
});

const createLeadDialogOpen = ref(false);
const newLeadName = ref('');
const newLeadCompany = ref('');
const newLeadEmail = ref('');
const newLeadPhone = ref('');

function openCreateLeadDialog() {
  newLeadName.value = props.conversation?.peer?.pushName ?? '';
  newLeadCompany.value = props.conversation?.peer?.companyName ?? '';
  newLeadEmail.value = '';
  newLeadPhone.value = '';
  createLeadDialogOpen.value = true;
}

const createLeadMutation = useMutation({
  mutationFn: async () => {
    const version = contextQuery.data.value?.version ?? 0;
    return createChatBuyerLead(conversationId.value, {
      name: newLeadName.value.trim(),
      ...(newLeadCompany.value.trim() ? { company: newLeadCompany.value.trim() } : {}),
      ...(newLeadEmail.value.trim() ? { email: newLeadEmail.value.trim() } : {}),
      ...(newLeadPhone.value.trim() ? { phone: newLeadPhone.value.trim() } : {}),
      version,
    });
  },
  onSuccess: () => {
    createLeadDialogOpen.value = false;
    toast.success(t('inbox.context.createLeadSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.context(conversationId.value) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
    emit('contextChanged');
  },
  onError: (err) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.context(conversationId.value) });
    toast.error(formatError(err, t('inbox.context.createLeadFailed')));
  },
});

// ── 2. 消息归属采购单（assignChatMessagesToPurchase） ──

const assignMode = ref<'existing' | 'new'>('existing');
const targetProjectId = ref('');
const newProjectTitle = ref('');
const newProjectNextStep = ref('');

watch(
  relatedProjects,
  (list) => {
    if (list.length > 0 && !list.some((item) => item.id === targetProjectId.value)) {
      targetProjectId.value = list[0]!.id;
    }
    if (list.length === 0) {
      assignMode.value = 'new';
      targetProjectId.value = '';
    }
  },
  { immediate: true },
);

const projectOptions = computed<SelectOption[]>(() =>
  relatedProjects.value.map((p) => ({
    value: p.id,
    label: p.buyerName ? `${p.title} (${p.buyerName})` : p.title,
  })),
);

const canSubmitAssign = computed(() => {
  if (!hasConversation.value || props.selectedMessageIds.length === 0) return false;
  if (assignMode.value === 'existing') return Boolean(targetProjectId.value);
  return newProjectTitle.value.trim().length > 0;
});

const assignPurchaseMutation = useMutation({
  mutationFn: async () => {
    const commandId = generateUuid();
    if (assignMode.value === 'existing') {
      return assignChatMessagesToPurchase(
        conversationId.value,
        {
          commandId,
          messageIds: [...props.selectedMessageIds],
          target: { mode: 'existing', projectId: targetProjectId.value },
        },
        commandId,
      );
    }
    return assignChatMessagesToPurchase(
      conversationId.value,
      {
        commandId,
        messageIds: [...props.selectedMessageIds],
        target: {
          mode: 'new',
          title: newProjectTitle.value.trim(),
          ...(newProjectNextStep.value.trim()
            ? { nextStep: newProjectNextStep.value.trim() }
            : {}),
        },
      },
      commandId,
    );
  },
  onSuccess: () => {
    toast.success(t('inbox.context.assignSuccess'));
    newProjectTitle.value = '';
    newProjectNextStep.value = '';
    emit('clearSelectedMessages');
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.purchases.all });
    emit('contextChanged');
  },
  onError: (err) => {
    toast.error(formatError(err, t('inbox.context.assignFailed')));
  },
});

// ── 3. 个人跟进提醒 CRUD（list / create / update） ──

const reminderFilter = ref<ChatPersonalReminderStatus>('open');
const showCreateReminder = ref(false);
const newReminderNote = ref('');
const newReminderDueLocal = ref(dayjs().add(1, 'day').hour(10).minute(0).format('YYYY-MM-DDTHH:mm'));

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

const createReminderMutation = useMutation({
  mutationFn: async () => {
    const commandId = generateUuid();
    const dueIso = dayjs(newReminderDueLocal.value).toISOString();
    return createChatReminder(
      {
        commandId,
        conversationId: conversationId.value,
        dueAt: dueIso,
        timeZone: getLocalTimeZone(),
        note: newReminderNote.value.trim(),
      },
      commandId,
    );
  },
  onSuccess: () => {
    toast.success(t('inbox.context.reminderCreateSuccess'));
    newReminderNote.value = '';
    showCreateReminder.value = false;
    reminderFilter.value = 'open';
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.reminders() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.today.reminders() });
  },
  onError: (err) => {
    toast.error(formatError(err, t('inbox.context.reminderCreateFailed')));
  },
});

const updateReminderMutation = useMutation({
  mutationFn: async (input: {
    reminder: ChatPersonalReminderView;
    nextStatus: ChatPersonalReminderStatus;
  }) => {
    const key = generateUuid();
    return updateChatReminder(
      input.reminder.id,
      {
        version: input.reminder.version,
        status: input.nextStatus,
      },
      key,
    );
  },
  onSuccess: () => {
    toast.success(t('inbox.context.reminderUpdateSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.reminders() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.today.reminders() });
  },
  onError: (err) => {
    toast.error(formatError(err, t('inbox.context.reminderUpdateFailed')));
  },
});

watch(conversationId, () => {
  leadSearchOpen.value = false;
  leadSearchInput.value = '';
  submittedLeadSearch.value = '';
  showCreateReminder.value = false;
});
</script>

<template>
  <div class="flex h-full min-w-0 flex-col gap-4" data-gs="inbox-context-panel">
    <!-- 1. 关联买家与联系人 -->
    <section class="gs-card space-y-3.5 p-4" data-gs="inbox-context-buyer">
      <div class="flex items-center justify-between gap-2 border-b border-border-subtle pb-2.5">
        <div class="flex min-w-0 items-center gap-2">
          <GainosOpticalIcon name="buyers" :size="18" />
          <h3 class="truncate text-[13px] font-semibold text-ink-primary">
            {{ t('inbox.context.buyerSectionTitle') }}
          </h3>
        </div>
        <UiBadge
          v-if="contextQuery.data.value?.buyerLead"
          :tone="contextQuery.data.value.buyerLead.source === 'confirmed' ? 'success' : 'warning'"
        >
          {{
            contextQuery.data.value.buyerLead.source === 'confirmed'
              ? t('inbox.context.boundConfirmed')
              : t('inbox.context.boundManual')
          }}
        </UiBadge>
      </div>

      <div v-if="contextQuery.data.value?.buyerLead" class="space-y-3">
        <div class="rounded-sm border border-border-subtle bg-shell/80 p-3">
          <div class="flex items-start gap-2.5">
            <Building2 class="mt-0.5 size-4 shrink-0 text-brand-vivid" />
            <div class="min-w-0 flex-1 space-y-0.5">
              <p class="truncate text-sm font-semibold text-ink-primary">
                {{
                  contextQuery.data.value.buyerLead.company ||
                  contextQuery.data.value.buyerLead.name ||
                  conversation?.peer?.title
                }}
              </p>
              <p
                v-if="contextQuery.data.value.buyerLead.name"
                class="truncate text-xs text-ink-secondary"
              >
                {{ contextQuery.data.value.buyerLead.name }}
              </p>
              <p
                v-if="contextQuery.data.value.buyerLead.hint"
                class="truncate text-[11px] text-ink-muted"
              >
                {{ contextQuery.data.value.buyerLead.hint }}
              </p>
            </div>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <UiButton
            variant="outline"
            size="xs"
            @click="leadSearchOpen = !leadSearchOpen"
          >
            <Link2 class="size-3.5" />
            {{ t('inbox.context.searchLeadBtn') }}
          </UiButton>
          <UiButton
            variant="ghost"
            size="xs"
            class="text-cinnabar-ink hover:bg-cinnabar-bg hover:text-cinnabar-ink"
            @click="unbindDialogOpen = true"
          >
            <Unlink2 class="size-3.5" />
            {{ t('inbox.context.unbindBtn') }}
          </UiButton>
        </div>
      </div>

      <div v-else class="space-y-2.5">
        <div class="rounded-sm border border-dashed border-border-default bg-shell/60 p-3">
          <p class="text-xs font-semibold text-ink-primary">
            {{ t('inbox.context.unboundTitle') }}
          </p>
          <p class="mt-1 text-xs leading-relaxed text-ink-secondary">
            {{ t('inbox.context.unboundDesc') }}
          </p>
        </div>
        <div class="flex flex-wrap gap-2">
          <UiButton variant="outline" size="xs" @click="leadSearchOpen = !leadSearchOpen">
            <Search class="size-3.5" />
            {{ t('inbox.context.searchLeadBtn') }}
          </UiButton>
          <UiButton variant="secondary" size="xs" @click="openCreateLeadDialog">
            <UserPlus class="size-3.5" />
            {{ t('inbox.context.createLeadToggle') }}
          </UiButton>
        </div>
      </div>

      <!-- 搜索并绑定已有买家线索 -->
      <div v-if="leadSearchOpen" class="space-y-2.5 border-t border-border-subtle pt-3">
        <form class="flex items-center gap-1.5" @submit.prevent="triggerLeadSearch">
          <UiInput
            v-model="leadSearchInput"
            :placeholder="t('inbox.context.searchLeadPlaceholder')"
            class="h-8 text-xs"
          />
          <UiButton type="submit" variant="secondary" size="xs">
            <Search class="size-3.5" />
          </UiButton>
        </form>

        <p v-if="buyerLeadSearchQuery.isFetching.value" class="text-xs text-ink-muted">
          {{ t('inbox.context.searchingLeads') }}
        </p>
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
                {{ choice.company || choice.name || choice.id }}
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
    <section class="gs-card space-y-3.5 p-4" data-gs="inbox-context-purchases">
      <div class="flex items-center justify-between gap-2 border-b border-border-subtle pb-2.5">
        <div class="flex min-w-0 items-center gap-2">
          <GainosOpticalIcon name="quotes" :size="18" />
          <h3 class="truncate text-[13px] font-semibold text-ink-primary">
            {{ t('inbox.context.purchasesSectionTitle') }}
          </h3>
        </div>
        <span class="gs-tabular text-xs font-medium text-ink-muted">
          {{ relatedProjects.length }}
        </span>
      </div>

      <ul v-if="relatedProjects.length > 0" class="space-y-1.5">
        <li
          v-for="proj in relatedProjects"
          :key="proj.id"
          class="flex items-center justify-between gap-2 rounded-sm border border-border-subtle bg-shell/75 px-3 py-2"
        >
          <div class="flex min-w-0 items-center gap-2">
            <FolderKanban class="size-3.5 shrink-0 text-brand-vivid" />
            <div class="min-w-0">
              <p class="truncate text-xs font-medium text-ink-primary">{{ proj.title }}</p>
              <p v-if="proj.buyerName" class="truncate text-[11px] text-ink-muted">
                {{ proj.buyerName }}
              </p>
            </div>
          </div>
          <UiBadge tone="neutral">{{ proj.state }}</UiBadge>
        </li>
      </ul>
      <p v-else class="text-xs text-ink-muted">
        {{ t('inbox.context.noRelatedProjects') }}
      </p>

      <!-- 勾选消息归属到采购单 -->
      <div class="space-y-2.5 border-t border-border-subtle pt-3">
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
        <p v-else class="text-[11px] leading-relaxed text-ink-muted">
          {{ t('inbox.context.noSelectedMessagesHint') }}
        </p>

        <div v-if="selectedMessageIds.length > 0" class="space-y-2.5">
          <div class="grid grid-cols-2 gap-1.5">
            <UiButton
              :variant="assignMode === 'existing' ? 'secondary' : 'ghost'"
              size="xs"
              :disabled="relatedProjects.length === 0"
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

          <div v-if="assignMode === 'existing' && projectOptions.length > 0">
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
              :placeholder="t('inbox.context.assignNewTitlePlaceholder')"
              class="h-8 text-xs"
            />
            <UiInput
              v-model="newProjectNextStep"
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
            @click="assignPurchaseMutation.mutate()"
          >
            {{ t('inbox.context.assignSubmitBtn') }}
          </UiButton>
        </div>
      </div>
    </section>

    <!-- 3. 个人跟进提醒 CRUD -->
    <section class="gs-card space-y-3.5 p-4" data-gs="inbox-context-reminders">
      <div class="flex items-center justify-between gap-2 border-b border-border-subtle pb-2.5">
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
        class="space-y-2 rounded-sm border border-border-subtle bg-shell/75 p-3"
        @submit.prevent="createReminderMutation.mutate()"
      >
        <textarea
          v-model="newReminderNote"
          rows="2"
          required
          :placeholder="t('inbox.context.reminderNotePlaceholder')"
          class="w-full resize-none rounded-sm border border-border-default bg-surface px-2.5 py-2 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
        />
        <label class="block space-y-1">
          <span class="text-[11px] font-medium text-ink-secondary">
            {{ t('inbox.context.reminderDueAtLabel') }}
          </span>
          <input
            v-model="newReminderDueLocal"
            type="datetime-local"
            required
            class="h-8 w-full rounded-sm border border-border-default bg-surface px-2.5 text-xs text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
          />
        </label>
        <div class="flex items-center justify-end gap-1.5">
          <UiButton variant="ghost" size="xs" @click="showCreateReminder = false">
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

      <ul v-if="(remindersQuery.data.value ?? []).length > 0" class="space-y-2">
        <li
          v-for="rem in remindersQuery.data.value ?? []"
          :key="rem.id"
          class="space-y-2 rounded-sm border border-border-subtle bg-surface p-2.5"
        >
          <p class="text-xs leading-relaxed text-ink-primary">{{ rem.note }}</p>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="gs-tabular inline-flex items-center gap-1 text-[11px] text-ink-muted">
              <Clock class="size-3" />
              {{ dayjs(rem.dueAt).format('MM-DD HH:mm') }}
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
