<script setup lang="ts">
import { ref, watch } from 'vue';
import { Alert, Checkbox, Input, Modal, Select } from 'ant-design-vue';

import { chatApi, chatRemindersApi, type ChatManualNoteView } from '#/api/channels';
import { feedback } from '#/feedback';
import { COMMON_TIME_ZONES, defaultTimeZone, toLocalDateTimeInputValue } from './inbox-helpers';

const props = defineProps<{
  open: boolean;
  conversationId: string;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
  created: [payload: { note: ChatManualNoteView; reminderCreated: boolean }];
}>();

const occurredAtLocal = ref('');
const summary = ref('');
const addReminder = ref(false);
const reminderDueLocal = ref('');
const reminderTimeZone = ref(defaultTimeZone());
const reminderNote = ref('');
const saving = ref(false);
const errorText = ref('');

function resetForm() {
  const now = new Date();
  const nextMorning = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  nextMorning.setHours(10, 0, 0, 0);
  occurredAtLocal.value = toLocalDateTimeInputValue(now);
  summary.value = '';
  addReminder.value = false;
  reminderDueLocal.value = toLocalDateTimeInputValue(nextMorning);
  reminderTimeZone.value = defaultTimeZone();
  reminderNote.value = '';
  errorText.value = '';
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) resetForm();
  },
);

async function handleSubmit() {
  if (saving.value) return;
  const conversationId = props.conversationId;
  const trimmedSummary = summary.value.trim();
  if (!trimmedSummary) {
    errorText.value = '请填写手机端已处理的内容摘要。';
    return;
  }
  const occurredDate = new Date(occurredAtLocal.value);
  if (!occurredAtLocal.value || Number.isNaN(occurredDate.getTime())) {
    errorText.value = '请选择有效的发生时间。';
    return;
  }

  let reminderDueDate: Date | null = null;
  if (addReminder.value) {
    reminderDueDate = new Date(reminderDueLocal.value);
    if (!reminderDueLocal.value || Number.isNaN(reminderDueDate.getTime())) {
      errorText.value = '请填写有效的个人提醒时间。';
      return;
    }
    if (!reminderNote.value.trim()) {
      errorText.value = '请填写个人提醒事项内容。';
      return;
    }
  }

  saving.value = true;
  errorText.value = '';
  try {
    const note = await chatApi.createManualNote(conversationId, {
      occurredAt: occurredDate.toISOString(),
      summary: trimmedSummary,
    });
    if (conversationId !== props.conversationId) return;
    let reminderCreated = false;
    if (addReminder.value && reminderDueDate) {
      try {
        await chatRemindersApi.create({
          commandId: crypto.randomUUID(),
          conversationId,
          dueAt: reminderDueDate.toISOString(),
          timeZone: reminderTimeZone.value,
          note: reminderNote.value.trim(),
        });
        reminderCreated = true;
      } catch {
        feedback.message.warning('手工补记已保存，但顺带创建个人提醒失败，可在右侧「我的提醒」中重试。');
      }
    }
    if (conversationId !== props.conversationId) return;
    feedback.message.success(reminderCreated ? '已记录手机处理摘要并创建个人提醒' : '已记录手机处理摘要');
    emit('created', { note, reminderCreated });
    emit('update:open', false);
  } catch (err) {
    if (conversationId !== props.conversationId) return;
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    errorText.value = serverMsg || '保存手工补记失败，请稍后重试。';
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <Modal
    :open="open"
    title="已在手机处理 · 手工补记"
    ok-text="保存补记"
    cancel-text="取消"
    :confirm-loading="saving"
    :closable="!saving"
    :mask-closable="!saving"
    @update:open="emit('update:open', $event)"
    @ok="handleSubmit"
  >
    <div class="grid gap-3 pt-2">
      <Alert
        type="info"
        show-icon
        message="手机回复仅同步到已有业务会话，完整历史不会自动导入。补记只记录处理情况，不向客户发消息，也不代表平台回执。"
      />

      <label class="grid gap-1 text-sm">
        <span class="font-medium">实际发生时间（浏览器时间 {{ defaultTimeZone() }}）</span>
        <input
          v-model="occurredAtLocal"
          type="datetime-local"
          class="rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface)] px-3 py-1.5 text-sm"
          :disabled="saving"
        />
      </label>

      <label class="grid gap-1 text-sm">
        <span class="font-medium">处理摘要</span>
        <Input.TextArea
          v-model:value="summary"
          :rows="3"
          :maxlength="1000"
          :disabled="saving"
          placeholder="例如：已在手机回复客户，答应次日上午 10 点前补发 CIF 运费核算。"
        />
      </label>

      <div class="rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-3">
        <Checkbox v-model:checked="addReminder" :disabled="saving">
          顺带设一条个人跟进提醒（仅本人可见）
        </Checkbox>

        <div v-if="addReminder" class="mt-3 grid gap-2.5">
          <label class="grid gap-1 text-xs">
            <span class="font-medium">提醒时间（浏览器时间 {{ defaultTimeZone() }}）</span>
            <input
              v-model="reminderDueLocal"
              type="datetime-local"
              class="rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface)] px-2.5 py-1.5 text-sm"
              :disabled="saving"
            />
          </label>
          <label class="grid gap-1 text-xs">
            <span class="font-medium">显示时区（仅调整显示，不改变提醒时刻）</span>
            <Select
              v-model:value="reminderTimeZone"
              show-search
              size="small"
              :options="COMMON_TIME_ZONES"
              :disabled="saving"
            />
          </label>
          <label class="grid gap-1 text-xs">
            <span class="font-medium">提醒事项</span>
            <Input
              v-model:value="reminderNote"
              :maxlength="400"
              :disabled="saving"
              placeholder="例如：给客户发 60Hz CIF 运费与更新报价"
            />
          </label>
        </div>
      </div>

      <Alert v-if="errorText" type="error" show-icon :message="errorText" />
    </div>
  </Modal>
</template>
