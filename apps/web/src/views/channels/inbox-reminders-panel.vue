<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Alert, Button, Input, Modal, Select, Skeleton, Tag } from 'ant-design-vue';

import {
  chatRemindersApi,
  type ChatPersonalReminderStatus,
  type ChatPersonalReminderView,
} from '#/api/channels';
import InboxReminderNotice from './inbox-reminder-notice.vue';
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
const reminderList = ref<HTMLElement>();
function focusReminder(id: string) {
  const card = [...(reminderList.value?.querySelectorAll<HTMLElement>('[data-reminder-id]') ?? [])]
    .find(el => el.dataset.reminderId === id);
  card?.focus();
}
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
const rescheduleReason = ref('');

const openCount = computed(() => reminders.value.filter((r) => r.status === 'open').length);

// datetime-local has minute precision. Preserve the original instant through a
// DST fold or a note/display-zone edit, and reject normalized spring gaps.
function browserDeadline(local: string, original?: string): Date | null {
  if (!local) return null;
  if (original && toLocalDateTimeInputValue(new Date(original)) === local) return new Date(original);
  const date = new Date(local);
  return Number.isFinite(date.getTime()) && toLocalDateTimeInputValue(date) === local ? date : null;
}

function deadlinePreview(local: string, zone: string, original?: string): string {
  const date = browserDeadline(local, original);
  return date ? formatDateTimeInTz(date.toISOString(), zone) + ' · ' + date.toISOString() : '';
}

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

let remindersRequestSeq = 0;
async function loadReminders() {
  const seq = ++remindersRequestSeq;
  loading.value = true;
  error.value = '';
  try {
    const items = await chatRemindersApi.list({
      conversationId: scope.value === 'current' ? props.conversationId : undefined,
      status: statusFilter.value === 'all' ? undefined : statusFilter.value,
    });
    if (seq === remindersRequestSeq) reminders.value = items;
  } catch {
    if (seq === remindersRequestSeq) error.value = '暂时无法读取个人提醒，请重试。';
  } finally {
    if (seq === remindersRequestSeq) loading.value = false;
  }
}

function resetConversationScopedState() {
  remindersRequestSeq += 1;
  reminders.value = [];
  error.value = '';
  busyId.value = null;

  createOpen.value = false;
  createSaving.value = false;
  createError.value = '';
  createCommandId.value = crypto.randomUUID();
  createDueLocal.value = '';
  createTimeZone.value = defaultTimeZone();
  createNote.value = '';
  createMessageId.value = undefined;
  createMessageExcerpt.value = undefined;
  createProjectId.value = undefined;
  createQuoteVersionId.value = undefined;

  rescheduleOpen.value = false;
  rescheduleSaving.value = false;
  rescheduleError.value = '';
  rescheduleTarget.value = null;
  rescheduleDueLocal.value = '';
  rescheduleTimeZone.value = defaultTimeZone();
  rescheduleNote.value = '';
  rescheduleReason.value = '';
}

watch(
  () => props.conversationId,
  (nextId, prevId) => {
    if (prevId && nextId !== prevId) {
      resetConversationScopedState();
    }
  },
);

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
  const dueDate = browserDeadline(createDueLocal.value);
  if (!dueDate) {
    createError.value = '请选择有效的提醒日期与时间。';
    return;
  }
  if (!createNote.value.trim()) {
    createError.value = '请填写提醒内容。';
    return;
  }
  const conversationId = props.conversationId;
  createSaving.value = true;
  createError.value = '';
  try {
    await chatRemindersApi.create({
      commandId: createCommandId.value,
      conversationId,
      messageId: createMessageId.value,
      messageExcerpt: createMessageExcerpt.value?.trim() || undefined,
      projectId: createProjectId.value,
      quoteVersionId: createQuoteVersionId.value,
      dueAt: dueDate.toISOString(),
      timeZone: createTimeZone.value,
      note: createNote.value.trim(),
    });
    feedback.message.success('已设置个人提醒（仅本人可见）');
    if (conversationId !== props.conversationId) return;
    createOpen.value = false;
    await loadReminders();
  } catch (err) {
    if (conversationId !== props.conversationId) return;
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    createError.value = serverMsg || '创建个人提醒失败，请重试。';
  } finally {
    if (conversationId === props.conversationId) {
      createSaving.value = false;
    }
  }
}

async function updateStatus(item: ChatPersonalReminderView, nextStatus: ChatPersonalReminderStatus) {
  if (busyId.value) return;
  const conversationId = props.conversationId;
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
    if (conversationId !== props.conversationId) return;
    await loadReminders();
  } catch (err) {
    if (conversationId !== props.conversationId) return;
    const code = (err as { response?: { data?: { error?: { code?: string } } } })?.response?.data?.error?.code;
    feedback.message.error(code === 'REMINDER_VERSION_CONFLICT' ? '提醒版本已变化，已自动刷新' : '更新提醒状态失败');
    await loadReminders();
  } finally {
    if (conversationId === props.conversationId) {
      busyId.value = null;
    }
  }
}

function openReschedule(item: ChatPersonalReminderView) {
  rescheduleTarget.value = item;
  rescheduleDueLocal.value = toLocalDateTimeInputValue(new Date(item.dueAt));
  rescheduleTimeZone.value = item.timeZone || defaultTimeZone();
  rescheduleNote.value = item.note;
  if (typeof rescheduleReason !== 'undefined') rescheduleReason.value = '';
  rescheduleError.value = '';
  rescheduleOpen.value = true;
}

async function submitReschedule() {
  const target = rescheduleTarget.value;
  if (!target || rescheduleSaving.value) return;
  const dueDate = browserDeadline(rescheduleDueLocal.value, target.dueAt);
  if (!dueDate) {
    rescheduleError.value = '请选择有效的提醒时间。';
    return;
  }
  if (!rescheduleNote.value.trim()) {
    rescheduleError.value = '提醒事项不能为空。';
    return;
  }
  const trimmedReason = typeof rescheduleReason !== 'undefined' ? rescheduleReason.value.trim() : '';
  const dueChanged = dueDate.getTime() !== new Date(target.dueAt).getTime();
  const timeZoneChanged = rescheduleTimeZone.value !== target.timeZone;
  if (trimmedReason && !dueChanged && !timeZoneChanged) {
    rescheduleError.value = '填写改期原因时请调整提醒时间或显示时区。';
    return;
  }
  const conversationId = props.conversationId;
  rescheduleSaving.value = true;
  rescheduleError.value = '';
  try {
    await chatRemindersApi.update(target.id, {
      version: target.version,
      dueAt: dueDate.toISOString(),
      timeZone: rescheduleTimeZone.value,
      note: rescheduleNote.value.trim(),
      ...(trimmedReason ? { rescheduleReason: trimmedReason } : {}),
    });
    feedback.message.success('已改期个人提醒');
    if (conversationId !== props.conversationId) return;
    rescheduleOpen.value = false;
    await loadReminders();
  } catch (err) {
    if (conversationId !== props.conversationId) return;
    const errData = (err as { response?: { data?: { error?: { code?: string; message?: string } } } })?.response?.data?.error;
    const serverMsg = errData?.message;
    await loadReminders();
    if (conversationId !== props.conversationId) return;
    if (errData?.code === 'REMINDER_VERSION_CONFLICT') {
      const refreshed = reminders.value.find((item) => item.id === target.id);
      if (refreshed && refreshed.status === 'open') {
        rescheduleTarget.value = refreshed;
        rescheduleError.value = `提醒已在其他页面更新（最新截止：${formatDateTimeInTz(refreshed.dueAt, refreshed.timeZone)}），已同步最新版本，请核对后再次保存。`;
      } else {
        rescheduleOpen.value = false;
        rescheduleTarget.value = null;
        feedback.message.error('该提醒已在其他页面完成或取消，列表已刷新。');
      }
    } else {
      rescheduleError.value = serverMsg || '改期失败，请刷新后重试。';
    }
  } finally {
    if (conversationId === props.conversationId) {
      rescheduleSaving.value = false;
    }
  }
}

defineExpose({
  openCreateModal,
  refresh: loadReminders,
});
</script>

<template>
  <div class="irp" data-gs="inbox-reminders-panel">
    <div class="irp__head">
      <div class="irp__title-group">
        <strong class="irp__title">我的提醒</strong>
        <span v-if="openCount > 0" class="irp__badge">{{ openCount }} 待办</span>
      </div>
      <Button size="small" type="primary" class="irp__create-btn" @click="openCreateModal()">
        新建提醒
      </Button>
    </div>

    <div class="irp__filters">
      <div class="irp__seg" role="tablist" aria-label="提醒范围">
        <button
          type="button"
          role="tab"
          class="irp__seg-btn"
          :class="{ 'is-active': scope === 'current' }"
          :aria-selected="scope === 'current'"
          @click="scope = 'current'"
        >
          当前会话
        </button>
        <button
          type="button"
          role="tab"
          class="irp__seg-btn"
          :class="{ 'is-active': scope === 'all' }"
          :aria-selected="scope === 'all'"
          @click="scope = 'all'"
        >
          全部会话
        </button>
      </div>
      <Select
        v-model:value="statusFilter"
        size="small"
        style="width: 92px"
        :options="[
          { label: '待办', value: 'open' },
          { label: '已完成', value: 'done' },
          { label: '已取消', value: 'cancelled' },
          { label: '全部', value: 'all' },
        ]"
      />
    </div>

    <p class="irp__hint">
      个人提醒仅本人可见，未开通采购功能时也可随时使用。
    </p>

    <Skeleton v-if="loading && !reminders.length" active :paragraph="{ rows: 3 }" />
    <Alert v-else-if="error" type="error" show-icon :message="error">
      <template #action>
        <Button size="small" @click="loadReminders">重试</Button>
      </template>
    </Alert>

    <div v-else-if="reminders.length" ref="reminderList" class="irp__list">
      <InboxReminderNotice
        v-if="!loading"
        :conversation-id="conversationId"
        :reminders="reminders"
        :scope="scope"
        @focus-reminder="focusReminder"
        @open-conversation="emit('openConversation', $event)"
      />
      <article
        v-for="item in reminders"
        :key="item.id"
        class="irp__card"
        tabindex="-1"
        :data-reminder-id="item.id"
        :class="{ 'is-busy': busyId === item.id }"
      >
        <div class="irp__card-top">
          <div class="flex flex-wrap items-center gap-1">
            <Tag :color="statusTag(item.status).color">{{ statusTag(item.status).label }}</Tag>
            <Tag v-if="isOverdue(item)" color="red">已逾期</Tag>
          </div>
          <span class="irp__due">
            {{ formatDateTimeInTz(item.dueAt, item.timeZone) }}
          </span>
        </div>

        <div class="irp__tz">时区：{{ item.timeZone }}</div>

        <p class="irp__note">{{ item.note }}</p>

        <div v-if="item.messageExcerpt" class="irp__excerpt">
          原话引用：{{ item.messageExcerpt }}
        </div>

        <div
          v-if="item.rescheduleHistory?.length || (item.originalDueAt && item.originalDueAt !== item.dueAt)"
          class="grid gap-1 rounded-[10px] bg-[var(--gs-surface)] px-2.5 py-1.5 text-[11px] leading-snug text-[var(--gs-fg-muted)]"
        >
          <div class="font-medium tabular-nums text-[var(--gs-fg-2)]">
            原截止：{{ formatDateTimeInTz(item.originalDueAt || item.dueAt, item.originalTimeZone || item.timeZone) }}
            （{{ item.originalTimeZone || item.timeZone }}）
          </div>
          <div v-if="item.rescheduleHistory?.length" class="grid gap-1">
            <div>
              改期历史（{{ item.rescheduleHistory.length }} 次，仅本人可见）
            </div>
            <div
              v-for="entry in item.rescheduleHistory"
              :key="`${item.id}-v${entry.toVersion}`"
              class="grid gap-0.5 tabular-nums"
            >
              <span>
                {{ formatDateTimeInTz(entry.previousDueAt, entry.previousTimeZone) }}
                →
                {{ formatDateTimeInTz(entry.newDueAt, entry.newTimeZone) }}
              </span>
              <span v-if="entry.reason" class="text-[var(--gs-fg-2)]">
                原因：{{ entry.reason }}
              </span>
            </div>
          </div>
        </div>

        <div class="irp__actions">
          <button
            v-if="item.status === 'open'"
            type="button"
            class="irp__act irp__act--primary"
            :disabled="busyId === item.id"
            @click="updateStatus(item, 'done')"
          >
            完成
          </button>
          <button
            v-if="item.status === 'open'"
            type="button"
            class="irp__act"
            :disabled="busyId === item.id"
            @click="openReschedule(item)"
          >
            改期
          </button>
          <button
            v-if="item.status === 'open'"
            type="button"
            class="irp__act irp__act--danger"
            :disabled="busyId === item.id"
            @click="updateStatus(item, 'cancelled')"
          >
            取消
          </button>
          <button
            v-else
            type="button"
            class="irp__act irp__act--primary"
            :disabled="busyId === item.id"
            @click="updateStatus(item, 'open')"
          >
            重新打开
          </button>
          <button
            v-if="scope === 'all' && item.conversationId !== conversationId"
            type="button"
            class="irp__act"
            @click="emit('openConversation', item.conversationId)"
          >
            打开会话
          </button>
        </div>
      </article>
    </div>

    <div v-else class="irp__empty">
      <p class="m-0 mb-1.5 font-medium text-[var(--gs-fg)]">暂无个人提醒</p>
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
        <div
          v-if="createMessageExcerpt"
          class="rounded-xl bg-[var(--gs-surface-2)] px-3 py-2 text-xs text-[var(--gs-fg-muted)]"
        >
          关联原话：{{ createMessageExcerpt }}
        </div>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">提醒时间（浏览器时间 {{ defaultTimeZone() }}）</span>
          <input
            v-model="createDueLocal"
            type="datetime-local"
            class="rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface)] px-3 py-1.5 text-sm"
            :disabled="createSaving"
          />
        </label>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">显示时区（仅调整显示，不改变提醒时刻）</span>
          <Select
            v-model:value="createTimeZone"
            show-search
            :options="COMMON_TIME_ZONES"
            :disabled="createSaving"
          />
          <span class="text-xs text-[var(--gs-fg-muted)]" aria-live="polite">
            {{ deadlinePreview(createDueLocal, createTimeZone) || '请选择有效的浏览器当地时间，请避开夏令时跳过的时段。' }}
          </span>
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
        <div
          v-if="rescheduleTarget"
          class="rounded-xl bg-[var(--gs-surface-2)] px-3 py-2 text-xs text-[var(--gs-fg-muted)]"
        >
          原约定截止：{{
            formatDateTimeInTz(
              rescheduleTarget.originalDueAt || rescheduleTarget.dueAt,
              rescheduleTarget.originalTimeZone || rescheduleTarget.timeZone,
            )
          }}（{{ rescheduleTarget.originalTimeZone || rescheduleTarget.timeZone }}）
        </div>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">新的提醒时间（浏览器时间 {{ defaultTimeZone() }}）</span>
          <input
            v-model="rescheduleDueLocal"
            type="datetime-local"
            class="rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface)] px-3 py-1.5 text-sm"
            :disabled="rescheduleSaving"
          />
        </label>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">显示时区（仅调整显示，不改变提醒时刻）</span>
          <Select
            v-model:value="rescheduleTimeZone"
            show-search
            :options="COMMON_TIME_ZONES"
            :disabled="rescheduleSaving"
          />
          <span class="text-xs text-[var(--gs-fg-muted)]" aria-live="polite">
            {{ deadlinePreview(rescheduleDueLocal, rescheduleTimeZone, rescheduleTarget?.dueAt) || '请选择有效的浏览器当地时间，请避开夏令时跳过的时段。' }}
          </span>
        </label>
        <label class="grid gap-1 text-sm">
          <span class="font-medium">改期原因（仅本人可见，不进管理员审计，选填）</span>
          <Input
            v-model:value="rescheduleReason"
            :maxlength="300"
            :disabled="rescheduleSaving"
            placeholder="例如：客户推迟至下周确认目的港运费"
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

<style scoped>
.irp {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.irp__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.irp__title-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.irp__title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--gs-fg);
}

.irp__badge {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 8px;
  border-radius: 9999px;
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.irp__create-btn {
  border-radius: 9999px;
  padding-inline: 12px;
}

.irp__filters {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.irp__seg {
  display: inline-flex;
  padding: 2px;
  border-radius: 9999px;
  background: var(--gs-surface-2);
  border: 1px solid var(--gs-border);
}

.irp__seg-btn {
  border: 0;
  background: transparent;
  padding: 3px 10px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 500;
  color: var(--gs-fg-muted);
  cursor: pointer;
  transition: background-color 150ms cubic-bezier(0.2, 0, 0, 1), color 150ms cubic-bezier(0.2, 0, 0, 1);
}

.irp__seg-btn.is-active {
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
}

.irp__seg-btn:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

.irp__hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--gs-fg-muted);
}

.irp__list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.irp__card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  border-radius: 14px;
  background: var(--gs-surface-2);
  border: 1px solid transparent;
  font-size: 12px;
  transition: background-color 150ms cubic-bezier(0.2, 0, 0, 1), border-color 150ms cubic-bezier(0.2, 0, 0, 1), opacity 150ms ease;
}

.irp__card:hover {
  border-color: var(--gs-border);
}

.irp__card.is-busy {
  opacity: 0.6;
  pointer-events: none;
}

.irp__card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}

.irp__due {
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--gs-fg);
}

.irp__tz {
  font-size: 11px;
  color: var(--gs-fg-muted);
}

.irp__note {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--gs-fg);
  white-space: pre-wrap;
  word-break: break-word;
}

.irp__excerpt {
  padding: 6px 10px;
  border-radius: 10px;
  background: var(--gs-surface);
  color: var(--gs-fg-muted);
  font-size: 11.5px;
  line-height: 1.45;
}

.irp__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding-top: 2px;
}

.irp__act {
  border: 0;
  background: transparent;
  padding: 4px 10px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 500;
  color: var(--gs-fg-2);
  cursor: pointer;
  transition: background-color 150ms cubic-bezier(0.2, 0, 0, 1), color 150ms cubic-bezier(0.2, 0, 0, 1);
}

.irp__act:hover:not(:disabled) {
  background: color-mix(in srgb, var(--gs-fg) 6%, transparent);
  color: var(--gs-fg);
}

.irp__act--primary {
  color: var(--gs-accent-fg);
}

.irp__act--primary:hover:not(:disabled) {
  background: var(--gs-accent-soft);
}

.irp__act--danger {
  color: var(--gs-danger-fg);
}

.irp__act--danger:hover:not(:disabled) {
  background: var(--gs-danger-bg);
}

.irp__act:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.irp__act:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

.irp__empty {
  padding: 20px 14px;
  border-radius: 14px;
  background: var(--gs-surface-2);
  text-align: center;
  font-size: 12px;
  color: var(--gs-fg-muted);
}

@media (prefers-reduced-motion: reduce) {
  .irp__seg-btn,
  .irp__card,
  .irp__act {
    transition: none;
  }
}
</style>
