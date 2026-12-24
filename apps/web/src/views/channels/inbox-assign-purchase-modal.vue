<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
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
import {
  formatMessageTime,
  isAttachmentUnavailable,
  isIncomingMessage,
  messageTimestamp,
  peerDisplayTitle,
} from './inbox-helpers';

const props = defineProps<{
  open: boolean;
  conversation: ChatConversationView;
  incomingMessages: ChatMessageView[];
  initialMessageIds: string[];
  /** 可选：父组件传入是否仍有未加载的更早历史消息（如 Boolean(messageCursor)），用于细化检索范围提示。 */
  hasMoreMessages?: boolean;
  historyBusy?: boolean;
  loadHistory?: (conversationId: string) => Promise<boolean>;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
  assigned: [result: ChatAssignPurchaseResult];
}>();

const UNASSIGNABLE_MESSAGE_STATUSES = new Set([
  'cancelled',
  'deleted',
  'expired',
  'failed',
  'redacted',
  'revoked',
  'unavailable',
]);

const loadingData = ref(false);
const purchaseData = ref<PurchaseData | null>(null);
const loadError = ref('');

const messageSearchQuery = ref('');
const selectedMessageIds = ref<string[]>([]);
const targetMode = ref<'existing' | 'new'>('existing');
const existingProjectId = ref<string | undefined>(undefined);
const hasUserSelectedTarget = ref(false);
const newTitle = ref('');
const newProductsText = ref('');
const newParticipantsText = ref('');
const newNextStep = ref('');
const newBuyerId = ref<string | undefined>(undefined);

const submitting = ref(false);
let formGeneration = 0;
const submitError = ref('');
const preservedSourceIds = ref<string[]>([]);
const currentCommandId = ref<string>(crypto.randomUUID());

let loadRequestSeq = 0;
let activeConversationId = props.conversation.id;

const purchaseActive = computed(() => purchaseData.value?.mode === 'active');

function availableAttachmentsOf(msg: ChatMessageView) {
  return (msg.attachments ?? []).filter((att) => !isAttachmentUnavailable(att));
}

function isAssignableIncomingMessage(msg: ChatMessageView): boolean {
  if (!msg?.id) return false;
  if (!isIncomingMessage(msg)) return false;
  if (msg.origin === 'saas_web' || msg.origin === 'other_device') return false;
  if (msg.contentStatus === 'unavailable') return false;
  const status = (msg.deliveryStatus ?? msg.status ?? '').trim().toLowerCase();
  if (status && UNASSIGNABLE_MESSAGE_STATUSES.has(status)) return false;
  const hasReadableText = Boolean(msg.content?.trim());
  const hasReadableAttachment = availableAttachmentsOf(msg).length > 0;
  return hasReadableText || hasReadableAttachment;
}

const assignableMessages = computed(() => {
  const seen = new Set<string>();
  const list: ChatMessageView[] = [];
  for (const msg of props.incomingMessages) {
    if (!isAssignableIncomingMessage(msg) || seen.has(msg.id)) continue;
    seen.add(msg.id);
    list.push(msg);
  }
  return list;
});

const assignableMessageIdSet = computed(() => new Set(assignableMessages.value.map((m) => m.id)));

const trimmedMessageSearch = computed(() => messageSearchQuery.value.trim());

function searchableOriginalText(msg: ChatMessageView): string {
  const parts: string[] = [];
  const body = msg.content?.trim();
  if (body) parts.push(body);
  for (const att of availableAttachmentsOf(msg)) {
    const name = att.filename?.trim();
    if (name) parts.push(name);
  }
  return parts.join(' ').toLowerCase();
}

const filteredMessages = computed(() => {
  const raw = trimmedMessageSearch.value.toLowerCase();
  if (!raw) return assignableMessages.value;
  const tokens = raw.split(/\s+/).filter(Boolean);
  if (!tokens.length) return assignableMessages.value;
  return assignableMessages.value.filter((msg) => {
    const haystack = searchableOriginalText(msg);
    return tokens.every((token) => haystack.includes(token));
  });
});

const filteredMessageIdSet = computed(() => new Set(filteredMessages.value.map((m) => m.id)));

const invalidSelectedMessageIds = computed(() =>
  selectedMessageIds.value.filter((id) => !assignableMessageIdSet.value.has(id)),
);
const validSelectedMessageIds = computed(() =>
  selectedMessageIds.value.filter((id) => assignableMessageIdSet.value.has(id)),
);
const hasInvalidSelection = computed(() => invalidSelectedMessageIds.value.length > 0);
const hiddenSelectedCount = computed(
  () => validSelectedMessageIds.value.filter((id) => !filteredMessageIdSet.value.has(id)).length,
);
const allFilteredSelected = computed(
  () =>
    filteredMessages.value.length > 0 &&
    filteredMessages.value.every((m) => selectedMessageIds.value.includes(m.id)),
);
const anyFilteredSelected = computed(() =>
  filteredMessages.value.some((m) => selectedMessageIds.value.includes(m.id)),
);

const searchScopeHint = computed(() =>
  props.hasMoreMessages
    ? '检索范围：仅当前会话已加载、可读且可归单的客户入站原文；仍有更早历史消息未加载，可继续检索。'
    : '检索范围：仅当前会话已加载、可读且可归单的客户入站原文（不含出站、已删除/不可读及未加载的更早历史消息）。',
);

const searchingHistory = ref(false);
const historyError = ref('');
let searchGeneration = 0;
function stopHistorySearch() {
  searchGeneration++;
  searchingHistory.value = false;
  historyError.value = '';
}

watch([messageSearchQuery, () => props.open, () => props.conversation.id], stopHistorySearch, { flush: 'sync' });
onBeforeUnmount(stopHistorySearch);

async function searchEarlier() {
  const load = props.loadHistory;
  if (!load || props.historyBusy || searchingHistory.value || submitting.value || !props.open) return;
  const generation = ++searchGeneration;
  const known = filteredMessageIdSet.value;
  historyError.value = '';
  searchingHistory.value = true;
  try {
    // Stop at a new match or after ten pages per click. Keep the cursor for the next click.
    for (let page = 0; page < 10 && props.hasMoreMessages; page++) {
      const advanced = await load(props.conversation.id);
      await nextTick();
      if (generation !== searchGeneration) return;
      if (!advanced) {
        historyError.value = '更早消息读取失败，请重试。已选消息仍保留。';
        return;
      }
      if (!trimmedMessageSearch.value || filteredMessages.value.some((m) => !known.has(m.id))) return;
    }
  } catch {
    if (generation === searchGeneration) {
      historyError.value = '更早消息读取失败，请重试。已选消息仍保留。';
    }
  } finally {
    if (generation === searchGeneration) searchingHistory.value = false;
  }
}

function messagePreviewText(msg: ChatMessageView): string {
  const body = msg.content?.trim();
  if (body) return body;
  const availAtts = availableAttachmentsOf(msg);
  const named = availAtts.map((att) => att.filename?.trim()).filter(Boolean);
  if (named.length) return `[附件] ${named.join('、')}`;
  if (availAtts.length) return `[包含 ${availAtts.length} 个可读附件]`;
  return '[空消息]';
}

function messageAttachmentSummary(msg: ChatMessageView): string {
  if (!msg.content?.trim()) return '';
  const named = availableAttachmentsOf(msg)
    .map((att) => att.filename?.trim())
    .filter(Boolean);
  return named.length ? `可读附件：${named.join('、')}` : '';
}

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

function resetConversationState(options: { useInitialSelection: boolean }) {
  messageSearchQuery.value = '';
  submitError.value = '';
  loadError.value = '';
  purchaseData.value = null;
  preservedSourceIds.value = [];
  currentCommandId.value = crypto.randomUUID();
  targetMode.value = 'existing';
  existingProjectId.value = undefined;
  hasUserSelectedTarget.value = false;
  newTitle.value = `${peerDisplayTitle(props.conversation)} 采购咨询`;
  newProductsText.value = '';
  newParticipantsText.value = props.conversation.peer?.title ? props.conversation.peer.title : '';
  newNextStep.value = '';
  newBuyerId.value = undefined;

  if (options.useInitialSelection) {
    const dedupedInitial = Array.from(new Set(props.initialMessageIds.filter(Boolean)));
    if (dedupedInitial.length) {
      selectedMessageIds.value = dedupedInitial;
    } else if (assignableMessages.value.length) {
      const latest = assignableMessages.value[assignableMessages.value.length - 1];
      selectedMessageIds.value = latest ? [latest.id] : [];
    } else {
      selectedMessageIds.value = [];
    }
  } else {
    selectedMessageIds.value = [];
  }
}

async function loadPurchases(options?: { preserveUserInput?: boolean }) {
  const preserveUserInput = options?.preserveUserInput ?? Boolean(purchaseData.value || hasUserSelectedTarget.value);
  const seq = ++loadRequestSeq;
  const requestedConversationId = props.conversation.id;
  loadingData.value = true;
  loadError.value = '';
  try {
    const result = await purchases.read({ conversationId: requestedConversationId });
    const data = { ...result, projects: result.projects.filter((project) => !project.needsHandover) };
    if (seq !== loadRequestSeq || requestedConversationId !== activeConversationId) return;
    purchaseData.value = data;
    const existingStillValid = Boolean(
      existingProjectId.value && data.projects.some((p) => p.id === existingProjectId.value),
    );
    if (!preserveUserInput) {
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
    } else if (targetMode.value === 'existing' && existingProjectId.value && !existingStillValid) {
      existingProjectId.value = undefined;
    }
  } catch {
    if (seq !== loadRequestSeq || requestedConversationId !== activeConversationId) return;
    loadError.value = '暂时无法读取采购项目列表，请重试。';
  } finally {
    if (seq === loadRequestSeq && requestedConversationId === activeConversationId) {
      loadingData.value = false;
    }
  }
}

watch(
  () => props.conversation.id,
  (nextId, prevId) => {
    if (nextId === prevId) return;
    formGeneration++;
    submitting.value = false;
    activeConversationId = nextId;
    loadRequestSeq += 1;
    loadingData.value = false;
    resetConversationState({ useInitialSelection: false });
    if (props.open) {
      void loadPurchases({ preserveUserInput: false });
    }
  },
);

watch(
  () => props.open,
  (isOpen) => {
    formGeneration++;
    submitting.value = false;
    if (!isOpen) {
      loadRequestSeq++;
      messageSearchQuery.value = '';
      return;
    }
    activeConversationId = props.conversation.id;
    resetConversationState({ useInitialSelection: true });
    void loadPurchases({ preserveUserInput: false });
  },
);

function toggleMessage(messageId: string, checked: boolean) {
  if (checked) {
    if (!assignableMessageIdSet.value.has(messageId)) return;
    if (!selectedMessageIds.value.includes(messageId)) {
      selectedMessageIds.value = [...selectedMessageIds.value, messageId];
    }
  } else {
    selectedMessageIds.value = selectedMessageIds.value.filter((id) => id !== messageId);
  }
  submitError.value = '';
  currentCommandId.value = crypto.randomUUID();
}

function selectAllFiltered() {
  const existing = new Set(selectedMessageIds.value);
  const toAdd = filteredMessages.value.map((m) => m.id).filter((id) => !existing.has(id));
  if (!toAdd.length) return;
  selectedMessageIds.value = [...selectedMessageIds.value, ...toAdd];
  submitError.value = '';
  currentCommandId.value = crypto.randomUUID();
}

function clearFilteredSelection() {
  const visible = filteredMessageIdSet.value;
  const next = selectedMessageIds.value.filter((id) => !visible.has(id));
  if (next.length === selectedMessageIds.value.length) return;
  selectedMessageIds.value = next;
  submitError.value = '';
  currentCommandId.value = crypto.randomUUID();
}

function removeInvalidSelections() {
  if (!hasInvalidSelection.value) return;
  selectedMessageIds.value = selectedMessageIds.value.filter((id) => assignableMessageIdSet.value.has(id));
  submitError.value = '';
  currentCommandId.value = crypto.randomUUID();
}

function clearMessageSearch() {
  messageSearchQuery.value = '';
}

function handleTargetModeChange() {
  hasUserSelectedTarget.value = true;
  submitError.value = '';
}

function handleExistingProjectChange() {
  hasUserSelectedTarget.value = true;
  submitError.value = '';
}

function splitList(raw: string): string[] {
  return raw
    .split(/[,，/\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function handleSubmit() {
  if (submitting.value || searchingHistory.value || !purchaseActive.value || loadingData.value) return;
  if (hasInvalidSelection.value) {
    submitError.value = `已选中的 ${invalidSelectedMessageIds.value.length} 条来信已删除或失效，无法归入采购，请先移除失效项或重新选择。`;
    return;
  }
  if (!validSelectedMessageIds.value.length && !preservedSourceIds.value.length) {
    submitError.value = '请至少选择一条可归单的客户入站原文。';
    return;
  }
  if (targetMode.value === 'existing' && !selectedProject.value) {
    submitError.value = '请选择要归入的采购项目，或切换为「新建采购项目」。';
    return;
  }
  if (targetMode.value === 'new' && !newTitle.value.trim()) {
    submitError.value = '请填写新采购项目名称。';
    return;
  }

  const submitConversationId = props.conversation.id;
  const generation = formGeneration;
  const isCurrent = () => generation === formGeneration && props.open &&
    submitConversationId === activeConversationId && props.conversation.id === submitConversationId;
  submitting.value = true;
  submitError.value = '';
  try {
    const result = await chatApi.assignPurchase(submitConversationId, {
      commandId: currentCommandId.value,
      messageIds: validSelectedMessageIds.value,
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
    if (!isCurrent()) return;
    feedback.message.success(
      result.createdProject
        ? `已新建采购项目并归入 ${result.sourceIds.length} 条来信`
        : `已将 ${result.sourceIds.length} 条来信归入采购项目`,
    );
    emit('assigned', result);
    emit('update:open', false);
  } catch (err) {
    if (!isCurrent()) return;
    const errPayload = (err as { response?: { data?: { error?: { code?: string; message?: string; sourceIds?: string[] } } } })
      ?.response?.data?.error;
    if (Array.isArray(errPayload?.sourceIds) && errPayload.sourceIds.length > 0) {
      preservedSourceIds.value = errPayload.sourceIds;
    }
    if (errPayload?.code === 'PURCHASE_VERSION_CONFLICT') {
      submitError.value = '目标采购项目已被其他人更新，已自动刷新项目版本并保留已选来信与输入，请直接重试。';
      void loadPurchases({ preserveUserInput: true });
    } else {
      submitError.value =
        errPayload?.message ||
        (preservedSourceIds.value.length
          ? '来源已登记，但关联项目失败。已保留已登记来源与表单输入，可直接切换项目或重试续办。'
          : '归入采购失败，已保留已选来信与输入，请核对后重试。');
    }
  } finally {
    if (isCurrent()) submitting.value = false;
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
    :ok-button-props="{ disabled: !purchaseActive || loadingData || searchingHistory || hasInvalidSelection }"
    :closable="!submitting"
    :mask-closable="!submitting"
    @update:open="emit('update:open', $event)"
    @ok="handleSubmit"
  >
    <div class="grid gap-3 pt-2">
      <Skeleton v-if="loadingData" active :paragraph="{ rows: 3 }" />
      <Alert v-else-if="loadError" type="error" show-icon :message="loadError">
        <template #action>
          <Button size="small" @click="loadPurchases({ preserveUserInput: true })">重试</Button>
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

        <Alert
          v-if="hasInvalidSelection"
          type="error"
          show-icon
          :message="`已选中的 ${invalidSelectedMessageIds.length} 条来信已删除或失效，无法归入采购，请先移除失效项或重新选择。`"
        >
          <template #action>
            <Button size="small" :disabled="submitting" @click="removeInvalidSelections">移除失效项</Button>
          </template>
        </Alert>

        <div class="grid gap-1.5">
          <div class="flex flex-wrap items-center justify-between gap-1">
            <span class="text-sm font-medium">
              已选客户入站原文（{{ validSelectedMessageIds.length }} 条）
              <span v-if="hiddenSelectedCount > 0" class="text-xs font-normal text-[var(--gs-fg-muted)]">
                （其中 {{ hiddenSelectedCount }} 条不在当前检索结果中）
              </span>
            </span>
            <span class="text-xs text-[var(--gs-fg-muted)]">
              共 {{ assignableMessages.length }} 条可归单入站
              <template v-if="trimmedMessageSearch"> · 命中 {{ filteredMessages.length }} 条</template>
            </span>
          </div>

          <Input
            v-model:value="messageSearchQuery"
            data-gs="assign-message-search"
            size="small"
            allow-clear
            :disabled="submitting || (!assignableMessages.length && !hasMoreMessages)"
            placeholder="检索可归单的客户原文或可读附件名"
          />

          <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--gs-fg-muted)]">
            <span>{{ searchScopeHint }}</span>
            <Button v-if="hasMoreMessages && loadHistory" data-gs="assign-search-older" size="small"
              :disabled="submitting || (historyBusy && !searchingHistory)" @click="searchingHistory ? stopHistorySearch() : searchEarlier()">
              {{ searchingHistory ? '停止查找' : historyBusy ? '正在读取…' : trimmedMessageSearch ? '查找更早的匹配消息' : '加载更早消息' }}
            </Button>
            <span v-if="historyError" role="alert">{{ historyError }}</span>
            <div v-if="filteredMessages.length" class="flex shrink-0 items-center gap-1">
              <Button
                type="link"
                size="small"
                :disabled="submitting || allFilteredSelected"
                @click="selectAllFiltered"
              >
                全选当前结果
              </Button>
              <Button
                type="link"
                size="small"
                :disabled="submitting || !anyFilteredSelected"
                @click="clearFilteredSelection"
              >
                取消当前结果
              </Button>
            </div>
          </div>

          <div class="max-h-44 overflow-y-auto rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-2">
            <div v-if="!assignableMessages.length" class="py-3 text-center text-xs text-[var(--gs-fg-muted)]">
              当前已加载的消息中暂无可读、可归单的客户入站原文
            </div>
            <div v-else-if="!filteredMessages.length" class="grid justify-items-center gap-1 py-3 text-center text-xs text-[var(--gs-fg-muted)]">
              <span>当前已加载的可归单入站原文中未找到匹配「{{ trimmedMessageSearch }}」的消息</span>
              <Button type="link" size="small" :disabled="submitting" @click="clearMessageSearch">清空检索</Button>
            </div>
            <label
              v-for="msg in filteredMessages"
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
                  {{ messagePreviewText(msg) }}
                </span>
                <span v-if="messageAttachmentSummary(msg)" class="block truncate text-[11px] text-[var(--gs-fg-muted)]">
                  {{ messageAttachmentSummary(msg) }}
                </span>
              </span>
            </label>
          </div>
        </div>

        <div class="grid gap-2">
          <Radio.Group v-model:value="targetMode" :disabled="submitting" @change="handleTargetModeChange">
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
                @click="loadPurchases({ preserveUserInput: true })"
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
              @change="handleExistingProjectChange"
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
