<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Alert, Button, Input, Modal, Radio, Select, Skeleton, Space, Tag } from 'ant-design-vue';

import {
  chatRemindersApi,
  type ChatPersonalReminderStatus,
  type ChatPersonalReminderView,
} from '#/api/channels';
import { feedback } from '#/feedback';
import {
  COMMON_TIME_ZONES,
  defaultTimeZone,
  formatDateTimeInTz,
  toLocalDateTimeInputValue,
} from './inbox-helpers';

const props = defineProps<{
  conversationId: string;
}>();

const emit = defineEmits<{
  openConversation: [conversationId: string];
}>();

const scope = ref<'current' | 'all'>('current');
const statusFilter = ref<'all' | ChatPersonalReminderStatus>('open');
const loading = ref(false);
const error = ref('');
const reminders = ref<ChatPersonalReminderView[]>([]);
const busyId = ref<string | null>(null);

// Create modal
const createOpen = ref(false);
const createSaving = ref(false);
const createError = ref('');
const createCommandId = ref(crypto.randomUUID());
const createDueLocal = ref('');
const createTimeZone = ref(defaultTimeZone());
const createNote = ref('');
const createMessageId = ref<string | undefined>(undefined);
const createMessageExcerpt = ref<string | undefined>(undefined);
const createProjectId = ref<string | undefined>(undefined);
const createQuoteVersionId = ref<string | undefined>(undefined);

// Reschedule modal
const rescheduleOpen = ref(false);
const rescheduleSaving = ref(false);
const rescheduleError = ref('');
const rescheduleTarget = ref<ChatPersonalReminderView | null>(null);
const rescheduleDueLocal = ref('');
const rescheduleTimeZone = ref(defaultTimeZone());
const rescheduleNote = ref('');

const openCount = computed(() => reminders.value.filter((r) => r.status === 'open').length);

function isOverdue(item: ChatPersonalReminderView): boolean {
  return item.status === 'open' && new Date(item.dueAt).getTime() < Date.now();
}

function statusTag(status: ChatPersonalReminderStatus): { label: string; color: string } {
  switch (status) {
    case 'open': return { label: '待办', color: 'blue' };
    case 'done': return { label: '已完成', color: 'green' };
    case 'cancelled': return { label: '已取消', color: 'default' };
  }
}

async function loadReminders() {
  loading.value = true;
  error.value = '';
  try {
    reminders.value = await chatRemindersApi.list({
      conversationId: scope.value === 'current' ? props.conversationId : undefined,
      status: statusFilter.value === 'all' ? undefined : statusFilter.value,
    });
  } catch {
    error.value = '暂时无法读取个人提醒，请重试。';
  } finally {
    loading.value = false;
  }
}

watch([() => props.conversationId, scope, statusFilter], () => {
  void loadReminders();
}, { immediate: true });

function openCreateModal(prefill?: {
  messageId?: string;
  messageExcerpt?: string;
  projectId?: string;
  quoteVersionId?: string;
  note?: string;
}) {
  const defaultDue = new Date(Date.now() + 2 * 60 * 60 * 1000);
  defaultDue.setMinutes(0, 0, 0);
  createCommandId.value = crypto.randomUUID();
  createDueLocal.value = toLocalDateTimeInputValue(defaultDue);
  createTimeZone.value = defaultTimeZone();
  createNote.value = prefill?.note ?? '';
  createMessageId.value = prefill?.messageId;
  createMessageExcerpt.value = prefill?.messageExcerpt?.slice(0, 280);
  createProjectId.value = prefill?.projectId;
  createQuoteVersionId.value = prefill?.quoteVersionId;
  createError.value = '';
  createOpen.value = true;
}

async function submitCreate() {
  if (createSaving.value) return;
  const dueDate = new Date(createDueLocal.value);
  if (!createDueLocal.value || Number.isNaN(dueDate.getTime())) {
    createError.value = '请选择有效的提醒日期与时间。';
    return;
  }
  if (!createNote.value.trim()) {
    createError.value = '请填写提醒内容。';
    return;
  }
  createSaving.value = true;
  createError.value = '';
  try {
    await chatRemindersApi.create({
      commandId: createCommandId.value,
      conversationId: props.conversationId,
      messageId: createMessageId.value,
      messageExcerpt: createMessageExcerpt.value?.trim() || undefined,
      projectId: createProjectId.value,
      quoteVersionId: createQuoteVersionId.value,
      dueAt: dueDate.toISOString(),
      timeZone: createTimeZone.value,
      note: createNote.value.trim(),
    });
    feedback.message.success('已设置个人提醒（仅本人可见）');
    createOpen.value = false;
    await loadReminders();
  } catch (err) {
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    createError.value = serverMsg || '创建个人提醒失败，请重试。';
  } finally {
    createSaving.value = false;
  }
}

async function updateStatus(item: ChatPersonalReminderView, nextStatus: ChatPersonalReminderStatus) {
  if (busyId.value) return;
  busyId.value = item.id;
  try {
    await chatRemindersApi.update(item.id, {
      version: item.version,
      status: nextStatus,
    });
    feedback.message.success(
      nextStatus === 'done'
        ? '已标记完成'
        : nextStatus === 'cancelled'
          ? '已取消提醒'
          : '已重新打开提醒',
    );
    await loadReminders();
  } catch (err) {
    const code = (err as { response?: { data?: { error?: { code?: string } } } })?.response?.data?.error?.code;
    feedback.message.error(code === 'REMINDER_VERSION_CONFLICT' ? '提醒版本已变化，已自动刷新' : '更新提醒状态失败');
    await loadReminders();
  } finally {
    busyId.value = null;
  }
}

function openReschedule(item: ChatPersonalReminderView) {
  rescheduleTarget.value = item;
  rescheduleDueLocal.value = toLocalDateTimeInputValue(new Date(item.dueAt));
  rescheduleTimeZone.value = item.timeZone || defaultTimeZone();
  rescheduleNote.value = item.note;
  rescheduleError.value = '';
  rescheduleOpen.value = true;
}

async function submitReschedule() {
  const target = rescheduleTarget.value;
  if (!target || rescheduleSaving.value) return;
  const dueDate = new Date(rescheduleDueLocal.value);
  if (!rescheduleDueLocal.value || Number.isNaN(dueDate.getTime())) {
    rescheduleError.value = '请选择有效的提醒时间。';
    return;
  }
  if (!rescheduleNote.value.trim()) {
    rescheduleError.value = '提醒事项不能为空。';
    return;
  }
  rescheduleSaving.value = true;
  rescheduleError.value = '';
  try {
    await chatRemindersApi.update(target.id, {
      version: target.version,
      dueAt: dueDate.toISOString(),
      timeZone: rescheduleTimeZone.value,
      note: rescheduleNote.value.trim(),
    });
    feedback.message.success('已改期个人提醒');
    rescheduleOpen.value = false;
    await loadReminders();
  } catch (err) {
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    rescheduleError.value = serverMsg || '改期失败，请刷新后重试。';
    await loadReminders();
  } finally {
    rescheduleSaving.value = false;
  }
}

defineExpose({
  openCreateModal,
  refresh: loadReminders,
});
</script>

<template>
  <div class="grid gap-3" data-gs="inbox-reminders-panel">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-1.5">
        <strong class="text-sm">我的提醒</strong>
        <Tag v-if="openCount > 0" color="blue">{{ openCount }} 待办</Tag>
      </div>
      <Space :size="4">
        <Button size="small" type="primary" @click="openCreateModal()">新建提醒</Button>
        <Button size="small" :loading="loading" @click="loadReminders">刷新</Button>
      </Space>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-2">
      <Radio.Group v-model:value="scope" size="small" button-style="solid">
        <Radio.Button value="current">当前会话</Radio.Button>
        <Radio.Button value="all">全部会话</Radio.Button>
      </Radio.Group>
      <Select
        v-model:value="statusFilter"
        size="small"
        style="width: 96px"
        :options="[
          { label: '待办', value: 'open' },
          { label: '已完成', value: 'done' },
          { label: '已取消', value: 'cancelled' },
          { label: '全部', value: 'all' },
        ]"
      />
    </div>

    <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
      个人提醒仅本人可见，未开通采购功能时也可随时使用。
    </p>

    <Skeleton v-if="loading && !reminders.length" active :paragraph="{ rows: 3 }" />
    <Alert v-else-if="error" type="error" show-icon :message="error">
      <template #action>
        <Button size="small" @click="loadReminders">重试</Button>
      </template>
    </Alert>

    <div v-else-if="reminders.length" class="grid gap-2">
      <article
        v-for="item in reminders"
        :key="item.id"
        class="grid gap-1.5 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface)] p-2.5 text-xs"
      >
        <div class="flex flex-wrap items-center justify-between gap-1">
          <div class="flex flex-wrap items-center gap-1">
            <Tag :color="statusTag(item.status).color">{{ statusTag(item.status).label }}</Tag>
            <Tag v-if="isOverdue(item)" color="red">已逾期</Tag>
          </div>
          <span class="font-medium tabular-nums text-[var(--gs-fg)]">
            {{ formatDateTimeInTz(item.dueAt, item.timeZone) }}
          </span>
        </div>

        <div class="text-[11px] text-[var(--gs-fg-muted)]">时区：{{ item.timeZone }}</div>

        <p class="m-0 whitespace-pre-wrap break-words text-sm text-[var(--gs-fg)]">{{ item.note }}</p>

        <blockquote
          v-if="item.messageExcerpt"
          class="m-0 border-l-2 border-[var(--gs-border-strong)] bg-[var(--gs-surface-2)] px-2 py-1 text-xs text-[var(--gs-fg-muted)]"
        >
          原话引用：{{ item.messageExcerpt }}
        </blockquote>

        <div class="flex flex-wrap items-center gap-1 pt-1">
          <Button
            v-if="item.status === 'open'"
            size="small"
            type="link"
            :loading="busyId === item.id"
            @click="updateStatus(item, 'done')"
          >
            完成
          </Button>
          <Button
            v-if="item.status === 'open'"
            size="small"
            type="link"
            :disabled="busyId === item.id"
            @click="openReschedule(item)"
          >
            改期
          </Button>
          <Button
            v-if="item.status === 'open'"
            size="small"
            type="link"
            danger
            :loading="busyId === item.id"
            @click="updateStatus(item, 'cancelled')"
          >
            取消
          </Button>
          <Button
            v-else
            size="small"
            type="link"
            :loading="busyId === item.id"
            @click="updateStatus(item, 'open')"
          >
            重新打开
          </Button>
          <Button
            v-if="scope === 'all' && item.conversationId !== conversationId"
            size="small"
            type="link"
            @click="emit('openConversation', item.conversationId)"
          >
            打开会话
          </Button>
        </div>
      </article>
    </div>

    <div
      v-else
      class="rounded-lg border border-dashed border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-4 text-center text-xs text-[var(--gs-fg-muted)]"
    >
      <p class="m-0 mb-2 font-medium text-[var(--gs-fg)]">暂无个人提醒</p>
      <p class="m-0 mb-3">可在任意消息上点击「设个人提醒」，或点击下方按钮记录客户承诺与跟进时间。</p>
      <Button size="small" @click="openCreateModal()">立即新建提醒</Button>
    </div>

    <!-- 新建提醒弹窗 -->
    <Modal
      v-model:open="createOpen"
      title="新建个人消息提醒"
      ok-text="保存提醒"
      cancel-text="取消"
      :confirm-loading="createSaving"
      :closable="!createSaving"
      :mask-closable="!createSaving"
      @ok="submitCreate"
    >
      <div class="grid gap-3 pt-2">
        <blockquote
          v-if="createMessageExcerpt"
          class="m-0 rounded-md border-l-2 border-[var(--gs-accent)] bg-[var(--gs-surface-2)] px-3 py-2 text-xs text-[var(--gs-fg-muted)]"
        >
          关联原话：{{ createMessageExcerpt }}
        </blockquote>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">提醒时间</span>
          <input
            v-model="createDueLocal"
            type="datetime-local"
            class="rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface)] px-3 py-1.5 text-sm"
            :disabled="createSaving"
          />
        </label>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">显示时区（IANA）</span>
          <Select
            v-model:value="createTimeZone"
            show-search
            :options="COMMON_TIME_ZONES"
            :disabled="createSaving"
          />
        </label>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">提醒事项</span>
          <Input.TextArea
            v-model:value="createNote"
            :rows="3"
            :maxlength="400"
            :disabled="createSaving"
            placeholder="例如：周二上午 10 点前回复运费与 CIF 报价"
          />
        </label>
        <Alert v-if="createError" type="error" show-icon :message="createError" />
      </div>
    </Modal>

    <!-- 改期弹窗 -->
    <Modal
      v-model:open="rescheduleOpen"
      title="改期个人提醒"
      ok-text="保存修改"
      cancel-text="取消"
      :confirm-loading="rescheduleSaving"
      :closable="!rescheduleSaving"
      :mask-closable="!rescheduleSaving"
      @ok="submitReschedule"
    >
      <div class="grid gap-3 pt-2">
        <label class="grid gap-1 text-sm">
          <span class="font-medium">新的提醒时间</span>
          <input
            v-model="rescheduleDueLocal"
            type="datetime-local"
            class="rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface)] px-3 py-1.5 text-sm"
            :disabled="rescheduleSaving"
          />
        </label>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">显示时区（IANA）</span>
          <Select
            v-model:value="rescheduleTimeZone"
            show-search
            :options="COMMON_TIME_ZONES"
            :disabled="rescheduleSaving"
          />
        </label>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">提醒事项</span>
          <Input.TextArea
            v-model:value="rescheduleNote"
            :rows="3"
            :maxlength="400"
            :disabled="rescheduleSaving"
          />
        </label>
        <Alert v-if="rescheduleError" type="error" show-icon :message="rescheduleError" />
      </div>
    </Modal>
  </div>
</template>
