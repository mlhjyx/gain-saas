<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Alert, Button, Checkbox, Input, Modal, Radio, Select, Skeleton, Tag } from 'ant-design-vue';

import {
  chatApi,
  type ChatAssignPurchaseResult,
  type ChatConversationView,
  type ChatMessageView,
} from '#/api/channels';
import { purchases, type PurchaseData } from '#/api/purchases';
import { feedback } from '#/feedback';
import { label as purchaseLabel } from '#/views/purchases/labels';
import { formatMessageTime, messageTimestamp, peerDisplayTitle } from './inbox-helpers';

const props = defineProps<{
  open: boolean;
  conversation: ChatConversationView;
  incomingMessages: ChatMessageView[];
  initialMessageIds: string[];
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
  assigned: [result: ChatAssignPurchaseResult];
}>();

const loadingData = ref(false);
const purchaseData = ref<PurchaseData | null>(null);
const loadError = ref('');

const selectedMessageIds = ref<string[]>([]);
const targetMode = ref<'existing' | 'new'>('existing');
const existingProjectId = ref<string | undefined>(undefined);
const newTitle = ref('');
const newProductsText = ref('');
const newParticipantsText = ref('');
const newNextStep = ref('');
const newBuyerId = ref<string | undefined>(undefined);

const submitting = ref(false);
const submitError = ref('');
const preservedSourceIds = ref<string[]>([]);
const currentCommandId = ref<string>(crypto.randomUUID());

const purchaseActive = computed(() => purchaseData.value?.mode === 'active');

const existingProjectOptions = computed(() => {
  const list = purchaseData.value?.projects ?? [];
  return list
    .map((p) => ({
      value: p.id,
      label: [
        p.relatedConversation ? '本会话关联' : '',
        p.title,
        p.buyerName || '买家待确认',
        purchaseLabel(p.state),
      ]
        .filter(Boolean)
        .join(' · '),
      relatedConversation: Boolean(p.relatedConversation),
      version: p.version,
    }))
    .sort((a, b) => Number(b.relatedConversation) - Number(a.relatedConversation));
});

const buyerCandidateOptions = computed(() => {
  const map = new Map<string, string>();
  for (const d of purchaseData.value?.deliveries ?? []) {
    if (d.buyerCompanyId) {
      map.set(d.buyerCompanyId, d.companyName || `买家 ${d.buyerCompanyId.slice(0, 8)}`);
    }
  }
  for (const p of purchaseData.value?.projects ?? []) {
    if (p.buyerId) {
      map.set(p.buyerId, p.buyerName || `买家 ${p.buyerId.slice(0, 8)}`);
    }
  }
  return Array.from(map.entries()).map(([value, label]) => ({ value, label }));
});

const selectedProject = computed(() =>
  purchaseData.value?.projects.find((p) => p.id === existingProjectId.value),
);

async function loadPurchases() {
  loadingData.value = true;
  loadError.value = '';
  try {
    const data = await purchases.read({ conversationId: props.conversation.id });
    purchaseData.value = data;
    const related = data.projects.filter((p) => p.relatedConversation);
    if (related.length === 1) {
      targetMode.value = 'existing';
      existingProjectId.value = related[0]!.id;
    } else if (data.projects.length > 0 && !existingProjectId.value) {
      targetMode.value = 'existing';
    } else if (data.projects.length === 0) {
      targetMode.value = 'new';
    }
    if (buyerCandidateOptions.value.length === 1 && !newBuyerId.value) {
      newBuyerId.value = buyerCandidateOptions.value[0]!.value;
    }
  } catch {
    loadError.value = '暂时无法读取采购项目列表，请重试。';
  } finally {
    loadingData.value = false;
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) return;
    selectedMessageIds.value = [...props.initialMessageIds];
    if (!selectedMessageIds.value.length && props.incomingMessages.length) {
      const latest = props.incomingMessages[props.incomingMessages.length - 1];
      if (latest) selectedMessageIds.value = [latest.id];
    }
    submitError.value = '';
    preservedSourceIds.value = [];
    currentCommandId.value = crypto.randomUUID();
    newTitle.value = `${peerDisplayTitle(props.conversation)} 采购咨询`;
    newProductsText.value = '';
    newParticipantsText.value = props.conversation.peer?.title ? props.conversation.peer.title : '';
    newNextStep.value = '';
    newBuyerId.value = undefined;
    existingProjectId.value = undefined;
    void loadPurchases();
  },
);

function toggleMessage(messageId: string, checked: boolean) {
  if (checked) {
    if (!selectedMessageIds.value.includes(messageId)) {
      selectedMessageIds.value = [...selectedMessageIds.value, messageId];
    }
  } else {
    selectedMessageIds.value = selectedMessageIds.value.filter((id) => id !== messageId);
  }
  currentCommandId.value = crypto.randomUUID();
}

function splitList(raw: string): string[] {
  return raw
    .split(/[,，/\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function handleSubmit() {
  if (submitting.value || !purchaseActive.value) return;
  if (!selectedMessageIds.value.length && !preservedSourceIds.value.length) {
    submitError.value = '请至少选择一条客户来信。';
    return;
  }
  if (targetMode.value === 'existing' && !existingProjectId.value) {
    submitError.value = '请选择要归入的采购项目，或切换为「新建采购项目」。';
    return;
  }
  if (targetMode.value === 'new' && !newTitle.value.trim()) {
    submitError.value = '请填写新采购项目名称。';
    return;
  }

  submitting.value = true;
  submitError.value = '';
  try {
    const result = await chatApi.assignPurchase(props.conversation.id, {
      commandId: currentCommandId.value,
      messageIds: selectedMessageIds.value,
      ...(preservedSourceIds.value.length ? { existingSourceIds: preservedSourceIds.value } : {}),
      target:
        targetMode.value === 'existing'
          ? {
              mode: 'existing',
              projectId: existingProjectId.value!,
              ...(selectedProject.value ? { expectedVersion: selectedProject.value.version } : {}),
            }
          : {
              mode: 'new',
              title: newTitle.value.trim(),
              products: splitList(newProductsText.value),
              participants: splitList(newParticipantsText.value),
              nextStep: newNextStep.value.trim() || undefined,
              buyerId: newBuyerId.value || undefined,
            },
    });
    feedback.message.success(
      result.createdProject
        ? `已新建采购项目并归入 ${result.sourceIds.length} 条来信`
        : `已将 ${result.sourceIds.length} 条来信归入采购项目`,
    );
    emit('assigned', result);
    emit('update:open', false);
  } catch (err) {
    const errPayload = (err as { response?: { data?: { error?: { code?: string; message?: string; sourceIds?: string[] } } } })
      ?.response?.data?.error;
    if (Array.isArray(errPayload?.sourceIds) && errPayload.sourceIds.length > 0) {
      preservedSourceIds.value = errPayload.sourceIds;
    }
    if (errPayload?.code === 'PURCHASE_VERSION_CONFLICT') {
      submitError.value = '目标采购项目已被其他人更新，请点击「刷新项目」后重试（已保留已选来信）。';
      void loadPurchases();
    } else {
      submitError.value =
        errPayload?.message ||
        (preservedSourceIds.value.length
          ? '来源已登记，但关联项目失败。已保留已登记来源，可直接切换项目或重试续办。'
          : '归入采购失败，请核对后重试。');
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <Modal
    :open="open"
    title="将客户来信一步归入采购项目"
    ok-text="确认归入"
    cancel-text="取消"
    :width="640"
    :confirm-loading="submitting"
    :ok-button-props="{ disabled: !purchaseActive || loadingData }"
    :closable="!submitting"
    :mask-closable="!submitting"
    @update:open="emit('update:open', $event)"
    @ok="handleSubmit"
  >
    <div class="grid gap-3 pt-2">
      <Skeleton v-if="loadingData" active :paragraph="{ rows: 3 }" />
      <Alert v-else-if="loadError" type="error" show-icon :message="loadError">
        <template #action>
          <Button size="small" @click="loadPurchases">重试</Button>
        </template>
      </Alert>
      <Alert
        v-else-if="!purchaseActive"
        type="warning"
        show-icon
        message="当前工作空间尚未启用采购项目管理，暂不可归入采购；普通回复与个人提醒不受影响。"
      />

      <template v-else>
        <Alert
          v-if="preservedSourceIds.length"
          type="warning"
          show-icon
          :message="`已保留上次成功登记的 ${preservedSourceIds.length} 条来源，本次确认将直接续办关联，不会重复登记。`"
        />

        <div class="grid gap-1.5">
          <div class="flex items-center justify-between">
            <span class="text-sm font-medium">已选客户入站消息（{{ selectedMessageIds.length }} 条）</span>
            <span class="text-xs text-[var(--gs-fg-muted)]">可勾选本会话中的多条来信一并归单</span>
          </div>
          <div class="max-h-44 overflow-y-auto rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-2">
            <div v-if="!incomingMessages.length" class="py-3 text-center text-xs text-[var(--gs-fg-muted)]">
              当前加载的消息中暂无客户入站消息
            </div>
            <label
              v-for="msg in incomingMessages"
              :key="msg.id"
              class="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 hover:bg-[var(--gs-surface)]"
            >
              <Checkbox
                :checked="selectedMessageIds.includes(msg.id)"
                :disabled="submitting"
                @change="(e) => toggleMessage(msg.id, Boolean(e.target.checked))"
              />
              <span class="min-w-0 flex-1 text-xs">
                <span class="block text-[var(--gs-fg-muted)]">{{ formatMessageTime(messageTimestamp(msg)) }}</span>
                <span class="line-clamp-2 text-[var(--gs-fg)]">
                  {{ msg.content?.trim() || (msg.attachments.length ? `[包含 ${msg.attachments.length} 个附件]` : '[空消息]') }}
                </span>
              </span>
            </label>
          </div>
        </div>

        <div class="grid gap-2">
          <Radio.Group v-model:value="targetMode" :disabled="submitting">
            <Radio value="existing">归入已有采购项目</Radio>
            <Radio value="new">新建采购项目</Radio>
          </Radio.Group>

          <div v-if="targetMode === 'existing'" class="grid gap-1.5">
            <div class="flex items-center justify-between">
              <span class="text-xs font-medium text-[var(--gs-fg-muted)]">选择目标项目</span>
              <Button
                type="link"
                size="small"
                class="min-w-[68px] text-right"
                :disabled="loadingData"
                @click="loadPurchases"
              >
                {{ loadingData ? '刷新中…' : '刷新项目' }}
              </Button>
            </div>
            <Select
              v-model:value="existingProjectId"
              show-search
              allow-clear
              option-filter-prop="label"
              placeholder="搜索项目名称、买家或状态"
              :options="existingProjectOptions"
              :disabled="submitting"
            />
            <div v-if="selectedProject" class="flex flex-wrap items-center gap-1.5 text-xs text-[var(--gs-fg-muted)]">
              <Tag>{{ purchaseLabel(selectedProject.state) }}</Tag>
              <span>买家：{{ selectedProject.buyerName || '待确认' }}</span>
              <span>· v{{ selectedProject.version }}</span>
            </div>
          </div>

          <div v-else class="grid gap-2.5 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-3">
            <label class="grid gap-1 text-xs">
              <span class="font-medium">项目名称（必填）</span>
              <Input v-model:value="newTitle" :maxlength="120" :disabled="submitting" />
            </label>
            <label v-if="buyerCandidateOptions.length" class="grid gap-1 text-xs">
              <span class="font-medium">关联买方候选（选填，不自动当作已成交）</span>
              <Select
                v-model:value="newBuyerId"
                allow-clear
                show-search
                option-filter-prop="label"
                placeholder="可暂不指定，稍后在采购项目中确认买方"
                :options="buyerCandidateOptions"
                :disabled="submitting"
              />
            </label>
            <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label class="grid gap-1 text-xs">
                <span class="font-medium">意向产品（逗号分隔，选填）</span>
                <Input v-model:value="newProductsText" :maxlength="200" :disabled="submitting" placeholder="例如：60Hz 水泵, 备用叶轮" />
              </label>
              <label class="grid gap-1 text-xs">
                <span class="font-medium">买方参与人（逗号分隔，选填）</span>
                <Input v-model:value="newParticipantsText" :maxlength="200" :disabled="submitting" placeholder="例如：Ana" />
              </label>
            </div>
            <label class="grid gap-1 text-xs">
              <span class="font-medium">下一步计划（选填）</span>
              <Input v-model:value="newNextStep" :maxlength="200" :disabled="submitting" placeholder="例如：确认目的港后出 CIF 报价" />
            </label>
          </div>
        </div>

        <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
          归入采购只登记真实来询与项目关联，不会向客户发送任何消息，也不自动代表已接手或已授权联系。
        </p>

        <Alert v-if="submitError" type="error" show-icon :message="submitError" />
      </template>
    </div>
  </Modal>
</template>
