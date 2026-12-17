<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Button, Tag } from 'ant-design-vue';

import type { ChatPersonalReminderView } from '#/api/channels';
import {
  selectDueReminderNotices,
  summarizeDueReminderNotices,
  type DueReminderNoticeItem,
} from './inbox-reminder-notice';

const props = withDefaults(
  defineProps<{
    /** Existing authorized personal reminders already loaded by the parent reminders panel. */
    reminders: ChatPersonalReminderView[];
    /** Current active conversation ID in the inbox. */
    conversationId?: string;
    /** Active panel scope; controls whether cross-conversation jump actions are shown. */
    scope?: 'all' | 'current';
    /** Optional reference timestamp (ms / Date / ISO); defaults to current render time without polling. */
    now?: Date | number | string;
    /** Optional upcoming look-ahead window in ms; defaults to 0 (due reminders only). */
    soonWindowMs?: number;
  }>(),
  {
    conversationId: '',
    scope: 'current',
    now: undefined,
    soonWindowMs: 0,
  },
);

const emit = defineEmits<{
  openConversation: [conversationId: string];
  focusReminder: [reminderId: string];
}>();

const revealedIds = ref<string[]>([]);

const noticeItems = computed<DueReminderNoticeItem[]>(() =>
  selectDueReminderNotices(props.reminders, {
    now: props.now,
    currentConversationId: props.conversationId,
    soonWindowMs: props.soonWindowMs,
  }),
);

const summary = computed(() => summarizeDueReminderNotices(noticeItems.value));

const anyRevealed = computed(() => revealedIds.value.length > 0);

function isRevealed(id: string): boolean {
  return revealedIds.value.includes(id);
}

function toggleItemReveal(id: string) {
  if (isRevealed(id)) {
    revealedIds.value = revealedIds.value.filter((item) => item !== id);
  } else {
    revealedIds.value = [...revealedIds.value, id];
  }
}

function hideAll() {
  revealedIds.value = [];
}

// Always restore hidden-by-default state when switching conversations or filter scope.
watch([() => props.conversationId, () => props.scope], () => {
  revealedIds.value = [];
});

// Prune revealed IDs that are no longer in the active due notice list.
watch(noticeItems, (next) => {
  if (!revealedIds.value.length) return;
  const active = new Set(next.map((item) => item.id));
  revealedIds.value = revealedIds.value.filter((id) => active.has(id));
});

defineExpose({
  hideAll,
});
</script>

<template>
  <section
    v-if="noticeItems.length > 0"
    class="grid gap-2 rounded-xl border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-3 text-xs text-[var(--gs-fg)]"
    data-gs="inbox-reminder-notice"
    role="status"
    aria-live="polite"
    aria-label="个人到期提醒站内通知"
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-1.5">
        <Tag :color="summary.dueCount > 0 ? 'red' : 'orange'">到期通知</Tag>
        <strong class="text-[12.5px] font-semibold text-[var(--gs-fg)]">
          {{ summary.headline }}
        </strong>
      </div>
      <Button
        v-if="anyRevealed"
        size="small"
        type="link"
        data-gs="inbox-reminder-notice-hide-all"
        @click="hideAll"
      >
        全部隐藏
      </Button>
    </div>

    <p class="m-0 leading-relaxed text-[var(--gs-fg-muted)]">
      默认已隐藏原文、名称、号码与价格，仅在当前已授权的个人提醒面板内显示，不发送外部推送。
    </p>

    <div class="grid gap-2">
      <div
        v-for="item in noticeItems"
        :key="item.id"
        class="grid gap-1.5 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface)] px-2.5 py-2"
        data-gs="inbox-reminder-notice-item"
      >
        <div class="flex flex-wrap items-center justify-between gap-1.5">
          <div class="flex flex-wrap items-center gap-1.5">
            <Tag :color="item.urgencyColor">{{ item.urgencyLabel }}</Tag>
            <span class="font-medium text-[var(--gs-fg)]">{{ item.maskedLabel }}</span>
            <Tag v-if="scope === 'all'">{{ item.scopeLabel }}</Tag>
          </div>
          <span class="tabular-nums text-[var(--gs-fg-2)]">
            {{ item.dueTimeText }}（{{ item.timeZone }}）
          </span>
        </div>

        <div
          v-if="!isRevealed(item.id)"
          class="text-[var(--gs-fg-muted)]"
          data-gs="inbox-reminder-notice-masked"
        >
          {{ item.maskedDetailText }}
        </div>

        <div
          v-else
          class="grid gap-1 rounded-md bg-[var(--gs-surface-2)] px-2 py-1.5"
          data-gs="inbox-reminder-notice-revealed"
        >
          <p class="m-0 whitespace-pre-wrap break-words text-[var(--gs-fg)]">
            {{ item.note }}
          </p>
          <p
            v-if="item.messageExcerpt"
            class="m-0 whitespace-pre-wrap break-words text-[11px] text-[var(--gs-fg-muted)]"
          >
            原话引用：{{ item.messageExcerpt }}
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-1">
          <Button
            size="small"
            type="link"
            data-gs="inbox-reminder-notice-toggle"
            @click="toggleItemReveal(item.id)"
          >
            {{ isRevealed(item.id) ? '隐藏内容' : '查看内容' }}
          </Button>
          <Button
            size="small"
            type="link"
            data-gs="inbox-reminder-notice-focus"
            @click="emit('focusReminder', item.id)"
          >
            定位卡片
          </Button>
          <Button
            v-if="scope === 'all' && !item.isCurrentConversation"
            size="small"
            type="link"
            data-gs="inbox-reminder-notice-open-conv"
            @click="emit('openConversation', item.conversationId)"
          >
            打开会话
          </Button>
        </div>
      </div>
    </div>
  </section>
</template>
