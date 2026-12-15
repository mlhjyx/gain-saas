<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Alert, Button, Input, Skeleton } from 'ant-design-vue';

import {
  channelsApi,
  chatApi,
  type ChatCommandView,
  type ChatConversationView,
  type ChatMessageView,
} from '#/api/channels';
import PageContainer from '#/components/gainos/page-container.vue';
import PageHeader from '#/components/gainos/page-header.vue';

import { useReviewedComposer } from '#/api/reviewed-drafts';
import ReviewedDraftPicker from '#/views/outreach/reviewed-draft-picker.vue';
import PurchasePanel from '#/views/purchases/PurchasePanel.vue';
import InboxBuyerLead from './inbox-buyer-lead.vue';

defineOptions({ name: 'ChannelsInbox' });

const route = useRoute();
const router = useRouter();
const conversations = ref<ChatConversationView[]>([]);
const nextCursor = ref<null | string>(null);
const messages = ref<ChatMessageView[]>([]);
const messageCursor = ref<null | string>(null);
let messageRequestVersion = 0;
const selected = ref<ChatConversationView | null>(null);
const loading = ref(false);
const messagesLoading = ref(false);
const error = ref<null | string>(null);
const replyText = ref('');
const selectedFiles = ref<Array<{ filename: string; mimeType: string; dataBase64: string }>>([]);
const fileError = ref<null | string>(null);
const sending = ref(false);
const command = ref<ChatCommandView | null>(null);
const updatesInterrupted = ref(false);
const featureEnabled = ref(true);
const fileInputRef = ref<HTMLInputElement | null>(null);
const messagesPaneRef = ref<HTMLElement | null>(null);
let source: EventSource | null = null;
let hasLoadedMore = false;

function whatsappStatus(status: string) {
  switch (status) {
    case 'connected': return 'WhatsApp 已连接';
    case 'disconnected': return 'WhatsApp 已断线';
    case 'disabled': return 'WhatsApp 已停用';
    case 'pending': return 'WhatsApp 连接待确认';
    case 'action_required': return 'WhatsApp 连接异常';
    default: return 'WhatsApp 连接状态未知';
  }
}

function whatsappCompactStatus(status: string) {
  switch (status) {
    case 'connected': return '已连接';
    case 'disconnected': return '已断线';
    case 'disabled': return '已停用';
    case 'pending': return '待确认';
    case 'action_required': return '连接异常';
    default: return '状态未知';
  }
}

function statusTone(status: string): 'danger' | 'neutral' | 'success' | 'warning' {
  if (status === 'connected') return 'success';
  if (status === 'pending') return 'warning';
  if (status === 'disconnected' || status === 'action_required') return 'danger';
  return 'neutral';
}

function deliveryStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'submitted_to_device': return '已提交设备';
    case 'sent': return '已发送';
    case 'delivered': return '已送达';
    case 'read': return '已读';
    case 'accepted': return '已受理';
    case 'pending': return '发送中';
    case 'action_required': return '待处理';
    case 'result_unknown': return '结果待核';
    case 'failed': return '发送失败';
    default: return status ?? '';
  }
}

function initialsOf(name: string | null | undefined): string {
  const cleaned = (name ?? '').trim();
  if (!cleaned) return 'WA';
  const asciiWord = cleaned.match(/[A-Za-z0-9]+/);
  if (asciiWord && asciiWord[0]!.length >= 2 && cleaned.startsWith(asciiWord[0]!)) {
    return asciiWord[0]!.slice(0, 2).toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

function formatStamp(raw: string): string {
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  const pad = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  if (sameDay) return `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  return `${dt.getFullYear()}/${pad(dt.getMonth() + 1)}/${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function formatMessageTime(raw: string): string {
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}/${pad(dt.getMonth() + 1)}/${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}

function showContent(message: ChatMessageView): string {
  const content = message.content ?? '';
  if (content.trim() === '[附件]') return '';
  return content;
}

function isMine(message: ChatMessageView): boolean {
  return message.direction === 'outgoing' || message.direction === 'outbound';
}

function isImageAttachment(attachment: { mimeType: null | string }): boolean {
  return Boolean(attachment.mimeType && (attachment.mimeType.startsWith('image/') || attachment.mimeType === 'image'));
}

const sortedMessages = computed(() =>
  [...messages.value].sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime()),
);
const incomingMessages = computed(() =>
  sortedMessages.value.filter((m) => m.direction === 'incoming' || m.direction === 'inbound'),
);
const selectedId = computed(() => selected.value?.id ?? null);
const disconnected = computed(() => selected.value !== null && selected.value.connectionStatus !== 'connected');
const drafts = new Map<string, { text: string; needsReview: boolean }>();
const conversationKey = () => JSON.stringify([selectedId.value, selected.value?.channelAccountId]);
const reviewed = useReviewedComposer('whatsapp', replyText, conversationKey);
const sendDisabled = computed(
  () =>
    reviewed.edited.value ||
    disconnected.value ||
    sending.value ||
    (!replyText.value.trim() && !selectedFiles.value.length),
);

watch(reviewed.seller, () => {
  for (const [key, draft] of drafts) if (draft.needsReview) drafts.delete(key);
}, { flush: 'sync' });

watch(reviewed.identity, () => {
  drafts.clear();
  replyText.value = '';
  selectedFiles.value = [];
  selected.value = null;
  conversations.value = [];
  messages.value = [];
  messageRequestVersion++;
}, { flush: 'sync' });

const commandDeliveryStatus = computed(() => {
  if (!command.value) return null;
  const since = new Date(command.value.createdAt).getTime() - 2000;
  const outgoing = messages.value
    .filter((message) => message.direction === 'outgoing' && new Date(message.createdAt).getTime() >= since)
    .sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime());
  return outgoing.at(-1)?.status ?? null;
});

const commandLabel = computed(() => {
  if (!command.value) return null;
  if (command.value.status === 'accepted') {
    if (commandDeliveryStatus.value === 'submitted_to_device') return '设备已提交';
    if (commandDeliveryStatus.value === 'action_required') return '需要处理（设备或禁联）';
    if (commandDeliveryStatus.value === 'result_unknown') return '结果待确认（不会自动重发）';
    if (commandDeliveryStatus.value === 'failed') return '设备投递失败';
    return 'Chatwoot 已接收，正在投递到设备';
  }
  if (command.value.status === 'submitted') return '设备已提交';
  if (command.value.status === 'action_required') return '需要处理（设备或禁联）';
  if (command.value.status === 'result_unknown') return '结果待确认（不会自动重发）';
  if (command.value.status === 'failed') return '发送失败';
  return '处理中';
});

async function scrollToLatestMessage() {
  await nextTick();
  const pane = messagesPaneRef.value;
  if (pane) pane.scrollTop = pane.scrollHeight;
}

async function loadConversations(loadMore = false) {
  if (loading.value) return;
  const owner = reviewed.identity.value;
  loading.value = true;
  error.value = null;
  try {
    const page = await chatApi.conversations(loadMore ? nextCursor.value : null);
    if (owner !== reviewed.identity.value) return;
    const rows = page.conversations ?? [];
    if (loadMore) {
      const existingIds = new Set(conversations.value.map(({ id }) => id));
      conversations.value = [...conversations.value, ...rows.filter(({ id }) => !existingIds.has(id))];
      hasLoadedMore = true;
    } else {
      const refreshedIds = new Set(rows.map(({ id }) => id));
      conversations.value = hasLoadedMore
        ? [...rows, ...conversations.value.filter(({ id }) => !refreshedIds.has(id))]
        : rows;
    }
    if (loadMore || !hasLoadedMore) nextCursor.value = page.nextCursor ?? null;
    if (!selected.value && conversations.value[0]) await selectConversation(conversations.value[0].id, false);
  } catch {
    error.value = '收件箱暂时不可用，请稍后重试';
  } finally {
    loading.value = false;
  }
}

async function selectConversation(conversationId: string, navigate = true) {
  const owner = reviewed.identity.value;
  const conversation = conversations.value.find((item) => item.id === conversationId)
    ?? (await chatApi.conversations()).conversations.find((item) => item.id === conversationId);
  if (owner !== reviewed.identity.value) return;
  if (!conversation) {
    error.value = '会话不存在或无权访问';
    return;
  }
  if (selectedId.value !== conversationId || selected.value?.channelAccountId !== conversation.channelAccountId) {
    if (selectedId.value) drafts.set(conversationKey(), {
      text: replyText.value, needsReview: !!reviewed.active.value || reviewed.edited.value,
    });
    selected.value = conversation;
    selectedFiles.value = [];
    fileError.value = null;
    const saved = drafts.get(conversationKey());
    replyText.value = saved?.text ?? '';
    reviewed.edited.value = saved?.needsReview ?? false;
    if (!drafts.has(conversationKey())) {
      // Legacy manual replies can still be recovered. New text stays in memory.
      try { replyText.value = localStorage.getItem(`gainos:inbox:draft:${conversationId}`) ?? ''; } catch { /* storage disabled */ }
    }
  }
  command.value = null;
  await loadMessages(conversationId);
  if (selectedId.value !== conversationId) return;
  if (navigate && route.params.conversationId !== conversationId) {
    void router.replace(`/inbox/${conversationId}`);
  }
}

async function loadMessages(conversationId = selectedId.value, append = false) {
  if (!conversationId) return;
  const requestVersion = ++messageRequestVersion;
  messagesLoading.value = true;
  try {
    const page = await chatApi.messages(conversationId, append ? messageCursor.value : null);
    // 切换会话或收到更晚的请求时，丢弃旧响应，避免覆盖当前会话。
    if (requestVersion !== messageRequestVersion || selectedId.value !== conversationId) return;
    if (append) {
      const seen = new Set<string>();
      messages.value = [...(page.messages ?? []), ...messages.value].filter((message) => {
        if (seen.has(message.id)) return false;
        seen.add(message.id);
        return true;
      });
    } else {
      messages.value = page.messages ?? [];
    }
    messageCursor.value = page.nextCursor ?? null;
    if (page.conversation) {
      const current = page.conversation;
      selected.value = current;
      conversations.value = conversations.value.map((conversation) => {
        if (conversation.id === current.id) return current;
        if (conversation.channelAccountId !== current.channelAccountId) return conversation;
        return { ...conversation, connectionStatus: current.connectionStatus };
      });
    }
    if (!append) await scrollToLatestMessage();
  } catch {
    if (requestVersion === messageRequestVersion) error.value = '消息读取失败，请重试';
  } finally {
    if (requestVersion === messageRequestVersion) messagesLoading.value = false;
  }
}

function triggerFilePick() {
  if (disconnected.value || sending.value) return;
  fileInputRef.value?.click();
}

function removeSelectedFile(index: number) {
  selectedFiles.value = selectedFiles.value.filter((_, idx) => idx !== index);
}

async function onFilesSelected(event: Event) {
  fileError.value = null;
  const input = event.target as HTMLInputElement;
  const key = conversationKey();
  const files = Array.from(input.files ?? []).slice(0, 3);
  const allowed = [
    'image/jpeg', 'image/png', 'image/webp', 'image/gif',
    'application/pdf', 'text/plain', 'text/csv', 'application/zip',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ];
  const next: Array<{ filename: string; mimeType: string; dataBase64: string }> = [];
  let total = 0;
  for (const file of files) {
    if (!allowed.includes(file.type)) { fileError.value = '不支持的文件类型：' + (file.type || file.name); continue; }
    if (file.size > 10 * 1024 * 1024) { fileError.value = '单个附件不能超过 10 MiB'; continue; }
    total += file.size;
    if (total > 20 * 1024 * 1024) { fileError.value = '附件合计不能超过 20 MiB'; break; }
    const buffer = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < buffer.length; i += 0x8000) binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
    next.push({ filename: file.name, mimeType: file.type, dataBase64: btoa(binary) });
  }
  if (key === conversationKey()) selectedFiles.value = next;
  input.value = '';
}

function handleComposerKeydown(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !sendDisabled.value) {
    event.preventDefault();
    void sendReply();
  }
}

async function sendReply() {
  if (!selectedId.value || disconnected.value || sending.value) return;
  if (reviewed.edited.value) return;
  const key = conversationKey();
  const conversationId = selectedId.value;
  const content = replyText.value.trim();
  if (!content && !selectedFiles.value.length) return;
  sending.value = true;
  error.value = null;
  try {
    const result = await chatApi.send(conversationId, content, crypto.randomUUID(), selectedFiles.value, reviewed.evidenceDraftId.value);
    drafts.delete(key);
    try { localStorage.removeItem(`gainos:inbox:draft:${conversationId}`); } catch { /* already accepted */ }
    if (key !== conversationKey()) return;
    replyText.value = '';
    selectedFiles.value = [];
    const sent = await chatApi.command(result.commandId).catch(() => null);
    if (key !== conversationKey()) return;
    command.value = sent;
    if (!sent) error.value = '回复已受理，暂时无法读取状态，请勿重复发送。';
    void pollCommand(result.commandId, key);
    void loadMessages();
  } catch (errorValue) {
    if (key !== conversationKey()) return;
    const code = (errorValue as { response?: { data?: { error?: { code?: string } } } })?.response?.data?.error?.code;
    error.value = code === 'CHAT_NOT_CONNECTED' ? 'WhatsApp 连接不可用，草稿已保留，连接恢复后可重新发送'
      : code === 'CHANNEL_DNC_SUPPRESSED' ? '该对端在本空间禁联，无法发送'
        : code === 'CHANNEL_DNC_UNAVAILABLE' ? '禁联状态无法判定，已阻止发送'
          : '发送失败，草稿已保留';
  } finally {
    sending.value = false;
  }
}

async function pollCommand(commandId: string, key: string) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      if (key !== conversationKey() || (command.value && command.value.id !== commandId)) return;
      const result = await chatApi.command(commandId);
      if (key !== conversationKey() || (command.value && command.value.id !== commandId)) return;
      command.value = result;
    } catch { return; }
    if (['failed', 'result_unknown'].includes(command.value.status)) break;
    if (command.value.status === 'accepted') {
      await loadMessages();
      if (['submitted_to_device', 'action_required', 'result_unknown', 'failed'].includes(commandDeliveryStatus.value ?? '')) break;
    }
  }
}

async function refreshInbox() {
  await loadConversations();
  await loadMessages();
}

function openStream() {
  if (typeof EventSource === 'undefined') {
    updatesInterrupted.value = true;
    return;
  }
  source = new EventSource('/api/channels/events', { withCredentials: true });
  source.onopen = () => {
    if (updatesInterrupted.value) void refreshInbox();
    updatesInterrupted.value = false;
  };
  source.onerror = () => { updatesInterrupted.value = true; };
  source.addEventListener('channel.resource.updated', refreshInbox);
}

function loadMoreConversations() { if (nextCursor.value) void loadConversations(true); }
function loadOlderMessages() { if (messageCursor.value) void loadMessages(selectedId.value, true); }

onMounted(async () => {
  try {
    const capabilities = await channelsApi.capabilities();
    featureEnabled.value = capabilities.personalWhatsApp?.enabled === true;
  } catch { featureEnabled.value = false; }
  if (!featureEnabled.value) return;
  await loadConversations();
  const deepLink = typeof route.params.conversationId === 'string' ? route.params.conversationId : null;
  if (deepLink) await selectConversation(deepLink, false);
  openStream();
});
onBeforeUnmount(() => { source?.close(); source = null; });
</script>

<template>
  <PageContainer compact>
    <PageHeader
      title="共享收件箱"
      subtitle="查看和回复工作空间的 WhatsApp 消息，并在会话底部关联买家线索与采购项目。"
    >
      <template v-if="featureEnabled" #actions>
        <Button :loading="loading || messagesLoading" @click="refreshInbox">
          <template #icon>
            <svg aria-hidden="true" class="inbox__btn-icon" fill="none" height="14" viewBox="0 0 16 16" width="14">
              <path d="M13.2 8a5.2 5.2 0 1 1-1.35-3.5M13.2 2.8v2.6h-2.6" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.4" />
            </svg>
          </template>
          刷新会话
        </Button>
      </template>
    </PageHeader>

    <template v-if="featureEnabled">
      <Alert
        v-if="updatesInterrupted"
        message="消息自动更新暂不可用，可点击右上角「刷新会话」手动同步。"
        role="status"
        show-icon
        type="warning"
      />
      <Alert v-if="error" :message="error" role="alert" show-icon type="error" />

      <div class="inbox__shell" data-gs="inbox-shell">
        <aside class="inbox__sidebar" aria-label="会话列表">
          <div class="inbox__sidebar-head">
            <span class="inbox__sidebar-title">会话列表</span>
            <span class="inbox__count">{{ conversations.length }}</span>
          </div>

          <div class="inbox__conv-list">
            <div v-if="loading && !conversations.length" class="inbox__skeleton">
              <Skeleton active :paragraph="{ rows: 2 }" :title="{ width: '60%' }" />
              <Skeleton active :paragraph="{ rows: 2 }" :title="{ width: '52%' }" />
            </div>

            <template v-else-if="conversations.length">
              <button
                v-for="conversation in conversations"
                :key="conversation.id"
                type="button"
                class="inbox__conv"
                :class="{ 'is-active': conversation.id === selectedId }"
                :aria-current="conversation.id === selectedId ? 'true' : undefined"
                @click="selectConversation(conversation.id)"
              >
                <span class="inbox__avatar" aria-hidden="true">
                  {{ initialsOf(conversation.channelDisplayName) }}
                </span>
                <span class="inbox__conv-body">
                  <span class="inbox__conv-top">
                    <span class="inbox__conv-name" :title="conversation.channelDisplayName ?? 'WhatsApp 会话'">
                      {{ conversation.channelDisplayName ?? 'WhatsApp 会话' }}
                    </span>
                    <span class="inbox__conv-time">{{ formatStamp(conversation.updatedAt) }}</span>
                  </span>
                  <span class="inbox__conv-status">
                    <span class="inbox__dot" :class="`inbox__dot--${statusTone(conversation.connectionStatus)}`" aria-hidden="true" />
                    <span>WhatsApp {{ whatsappCompactStatus(conversation.connectionStatus) }}</span>
                  </span>
                </span>
              </button>

              <Button
                v-if="nextCursor"
                block
                size="small"
                type="link"
                :loading="loading"
                @click="loadMoreConversations"
              >
                加载更多会话
              </Button>
            </template>

            <div v-else class="inbox__empty-side">
              <p class="inbox__empty-title">暂无 WhatsApp 会话</p>
              <p class="inbox__empty-desc">已连接账号收到买家消息后，会自动显示在这里。</p>
            </div>
          </div>
        </aside>

        <section v-if="selected" class="inbox__main" aria-label="当前会话">
          <header class="inbox__thread-head" data-gs="inbox-thread-header">
            <div class="inbox__thread-id">
              <span class="inbox__avatar inbox__avatar--head" aria-hidden="true">
                {{ initialsOf(selected.channelDisplayName) }}
              </span>
              <div class="inbox__thread-meta">
                <strong class="inbox__thread-name">{{ selected.channelDisplayName ?? 'WhatsApp 会话' }}</strong>
                <span class="gs-badge" :class="`gs-badge--${statusTone(selected.connectionStatus)}`">
                  <span class="inbox__dot" :class="`inbox__dot--${statusTone(selected.connectionStatus)}`" aria-hidden="true" />
                  {{ whatsappStatus(selected.connectionStatus) }}
                </span>
              </div>
            </div>
            <div class="inbox__thread-actions">
              <Button
                class="inbox__thread-refresh"
                type="text"
                size="small"
                :loading="messagesLoading"
                @click="loadMessages(selected.id)"
              >
                刷新消息
              </Button>
            </div>
          </header>

          <Alert
            v-if="disconnected"
            banner
            message="当前 WhatsApp 通道未连接，暂时无法发送回复；你已输入的草稿会保留。"
            role="status"
            type="warning"
          />

          <div ref="messagesPaneRef" class="inbox__messages">
            <div v-if="messageCursor" class="inbox__older">
              <Button size="small" :loading="messagesLoading" @click="loadOlderMessages">加载更早消息</Button>
            </div>

            <div v-if="messagesLoading && !sortedMessages.length" class="inbox__msg-skeleton">
              <Skeleton active :paragraph="{ rows: 3 }" />
            </div>

            <template v-else-if="sortedMessages.length">
              <article
                v-for="message in sortedMessages"
                :key="message.id"
                class="inbox__msg"
                :class="isMine(message) ? 'inbox__msg--out' : 'inbox__msg--in'"
              >
                <div class="inbox__msg-meta">
                  <span class="inbox__msg-role">{{ isMine(message) ? '我方' : '对方' }}</span>
                  <span class="inbox__msg-time">{{ formatMessageTime(message.createdAt) }}</span>
                  <span
                    v-if="isMine(message) && message.status"
                    class="inbox__msg-state"
                  >
                    {{ deliveryStatusLabel(message.status) }}
                  </span>
                </div>

                <p v-if="showContent(message)" class="inbox__msg-text">{{ showContent(message) }}</p>

                <div v-if="message.contentStatus === 'unavailable'" class="inbox__msg-unavail">
                  <span>正文暂不可用，可稍后重试</span>
                  <Button type="link" size="small" @click="loadMessages(selected.id)">重试</Button>
                </div>

                <ul v-if="message.attachments.length" class="inbox__att-list">
                  <li v-for="attachment in message.attachments" :key="attachment.id">
                    <a
                      v-if="isImageAttachment(attachment)"
                      class="inbox__img-link"
                      :href="chatApi.attachmentPath(selected.id, message.id, attachment.id)"
                      target="_blank"
                      rel="noopener"
                    >
                      <img
                        :src="chatApi.attachmentPath(selected.id, message.id, attachment.id)"
                        :alt="attachment.filename ?? '图片'"
                        class="inbox__img"
                      />
                    </a>
                    <a
                      v-else
                      class="inbox__file-chip"
                      :href="chatApi.attachmentPath(selected.id, message.id, attachment.id)"
                      target="_blank"
                      rel="noopener"
                    >
                      <svg aria-hidden="true" fill="none" height="14" viewBox="0 0 16 16" width="14">
                        <path d="M11.6 4.8 6.4 10a1.5 1.5 0 1 0 2.12 2.12l5.2-5.2a3 3 0 1 0-4.24-4.24l-5.6 5.6a4.5 4.5 0 1 0 6.36 6.36l4.6-4.6" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.35" />
                      </svg>
                      <span>{{ attachment.filename ?? '附件' }}</span>
                    </a>
                  </li>
                </ul>
              </article>
            </template>

            <div v-else class="inbox__empty-chat">
              <p class="inbox__empty-title">暂无消息记录</p>
              <p class="inbox__empty-desc">在下方输入文字或添加附件即可回复买家。</p>
            </div>
          </div>

          <div class="inbox__composer">
            <ReviewedDraftPicker
              purpose="whatsapp"
              :options="reviewed.options.value"
              :active="reviewed.active.value"
              :edited="reviewed.edited.value"
              :disabled="disconnected || sending"
              @choose="reviewed.choose"
              @clear="reviewed.clear"
            />

            <Input.TextArea
              v-model:value="replyText"
              :auto-size="{ minRows: 2, maxRows: 5 }"
              :disabled="disconnected || sending"
              :maxlength="20000"
              class="inbox__textarea"
              placeholder="输入回复内容（Ctrl + Enter 快速发送，最多 20000 字符）"
              @keydown="handleComposerKeydown"
            />

            <div v-if="selectedFiles.length" class="inbox__picked-files">
              <span v-for="(file, idx) in selectedFiles" :key="`${file.filename}-${idx}`" class="inbox__picked-chip">
                <span class="inbox__picked-name">{{ file.filename }}</span>
                <button
                  type="button"
                  class="inbox__picked-remove"
                  :aria-label="`移除附件 ${file.filename}`"
                  @click="removeSelectedFile(idx)"
                >
                  ×
                </button>
              </span>
            </div>

            <div class="inbox__composer-bar">
              <div class="inbox__composer-left">
                <input
                  ref="fileInputRef"
                  class="inbox__file-input"
                  type="file"
                  multiple
                  accept="image/*,.pdf,.txt,.csv,.zip,.docx,.xlsx"
                  :disabled="disconnected || sending"
                  @change="onFilesSelected"
                />
                <Button size="small" :disabled="disconnected || sending" @click="triggerFilePick">
                  <template #icon>
                    <svg aria-hidden="true" class="inbox__btn-icon" fill="none" height="14" viewBox="0 0 16 16" width="14">
                      <path d="M11.6 4.8 6.4 10a1.5 1.5 0 1 0 2.12 2.12l5.2-5.2a3 3 0 1 0-4.24-4.24l-5.6 5.6a4.5 4.5 0 1 0 6.36 6.36l4.6-4.6" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.35" />
                    </svg>
                  </template>
                  添加附件
                </Button>
                <span v-if="fileError" class="inbox__composer-err" role="alert">{{ fileError }}</span>
                <span v-else-if="commandLabel" class="inbox__composer-status" role="status">
                  {{ commandLabel }}{{ command?.errorCode ? `（${command.errorCode}）` : '' }}
                </span>
              </div>

              <div class="inbox__composer-right">
                <span class="inbox__shortcut">Ctrl+Enter 发送</span>
                <Button
                  type="primary"
                  :disabled="sendDisabled"
                  :loading="sending"
                  data-gs="inbox-send-btn"
                  @click="sendReply"
                >
                  {{ sending ? '发送中…' : '发送回复' }}
                </Button>
              </div>
            </div>
          </div>

          <section
            class="inbox__context"
            aria-label="买家线索与采购项目"
            data-gs="inbox-context-bar"
          >
            <div class="inbox__context-lead">
              <InboxBuyerLead :key="selected.id" :conversation-id="selected.id" />
            </div>
            <div class="inbox__context-sep" aria-hidden="true" />
            <div class="inbox__context-purchase" data-gs="inbox-purchase-entry">
              <PurchasePanel
                :key="selected.id"
                button-size="small"
                :conversation-id="selected.id"
                :chat="{ conversationId: selected.id, messages: incomingMessages }"
              />
            </div>
          </section>
        </section>

        <section v-else class="inbox__main inbox__main--empty">
          <div class="inbox__empty-chat">
            <svg aria-hidden="true" class="inbox__empty-icon" fill="none" height="32" viewBox="0 0 24 24" width="32">
              <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7A2.5 2.5 0 0 1 17.5 16H9l-4.2 3.2A.5.5 0 0 1 4 18.8V6.5Z" stroke="currentColor" stroke-linejoin="round" stroke-width="1.5" />
            </svg>
            <p class="inbox__empty-title">选择左侧会话开始沟通</p>
            <p class="inbox__empty-desc">选中任意 WhatsApp 对话即可查看历史消息、回复买家并维护线索与采购项目关联。</p>
          </div>
        </section>
      </div>
    </template>

    <section v-else class="inbox__disabled" data-gs="inbox-disabled">
      <p class="inbox__empty-title">当前工作空间尚未开通个人 WhatsApp 试点</p>
      <p class="inbox__empty-desc">开通并绑定 WhatsApp 账号后，可在此统一收发买家消息并关联线索与采购项目。</p>
    </section>
  </PageContainer>
</template>

<style scoped>
.inbox__btn-icon {
  display: inline-block;
  vertical-align: -2px;
}

.inbox__shell {
  display: grid;
  grid-template-columns: clamp(248px, 28%, 300px) minmax(0, 1fr);
  height: clamp(520px, calc(100vh - 236px), 780px);
  border: 1px solid var(--gs-border);
  border-radius: var(--gs-radius-10);
  background: var(--gs-surface);
  box-shadow: var(--gs-shadow-card);
  overflow: hidden;
}

/* ── 左侧会话栏 ── */
.inbox__sidebar {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--gs-border);
  background: var(--gs-bg-soft);
}

.inbox__sidebar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 13px 16px;
  border-bottom: 1px solid var(--gs-border);
  background: var(--gs-bg-soft);
}

.inbox__sidebar-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}

.inbox__count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 20px;
  padding: 0 6px;
  border-radius: var(--gs-radius-pill);
  background: var(--gs-surface);
  border: 1px solid var(--gs-border);
  font-size: 11.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--gs-fg-muted);
}

.inbox__conv-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  scrollbar-width: thin;
}

.inbox__skeleton {
  padding: 8px;
  display: grid;
  gap: 16px;
}

.inbox__conv {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  padding: 10px;
  border: 1px solid transparent;
  border-radius: var(--gs-radius-8);
  background: transparent;
  color: var(--gs-fg);
  text-align: left;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}

.inbox__conv:hover {
  background: var(--gs-surface);
  border-color: var(--gs-border);
}

.inbox__conv.is-active {
  background: var(--gs-surface);
  border-color: var(--gs-accent-soft-border);
  box-shadow: var(--gs-shadow-xs);
}

.inbox__conv:focus-visible {
  outline: none;
  box-shadow: var(--gs-shadow-focus);
}

.inbox__avatar {
  flex-shrink: 0;
  width: 34px;
  height: 34px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.inbox__avatar--head {
  width: 36px;
  height: 36px;
  font-size: 13px;
}

.inbox__conv-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.inbox__conv-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.inbox__conv-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--gs-fg);
}

.inbox__conv-time {
  flex-shrink: 0;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--gs-fg-muted);
}

.inbox__conv-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.inbox__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--gs-fg-subtle);
}

.inbox__dot--success { background: var(--gs-success); }
.inbox__dot--warning { background: var(--gs-warn); }
.inbox__dot--danger { background: var(--gs-danger); }
.inbox__dot--neutral { background: var(--gs-fg-subtle); }

/* ── 右侧会话主区 ── */
.inbox__main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--gs-surface);
}

.inbox__main--empty {
  align-items: center;
  justify-content: center;
  background: var(--gs-surface-3);
}

.inbox__thread-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 20px;
  border-bottom: 1px solid var(--gs-border);
  background: var(--gs-surface);
}

.inbox__thread-id {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.inbox__thread-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.inbox__thread-name {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--gs-fg);
  overflow-wrap: anywhere;
}

.inbox__thread-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.inbox__thread-refresh {
  color: var(--gs-fg-muted);
}

.inbox__thread-refresh:hover {
  color: var(--gs-fg);
}

/* ── 消息流 ── */
.inbox__messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  background: var(--gs-surface-3);
  scrollbar-width: thin;
}

.inbox__older {
  display: flex;
  justify-content: center;
  margin-bottom: 4px;
}

.inbox__msg-skeleton {
  max-width: 420px;
  padding: 12px;
}

.inbox__msg {
  max-width: min(560px, 76%);
  padding: 10px 14px;
  border-radius: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.inbox__msg--in {
  align-self: flex-start;
  border-bottom-left-radius: 4px;
  background: var(--gs-surface);
  border: 1px solid var(--gs-border);
  box-shadow: var(--gs-shadow-xs);
}

.inbox__msg--out {
  align-self: flex-end;
  border-bottom-right-radius: 4px;
  background: var(--gs-success-bg);
  border: 1px solid color-mix(in srgb, var(--gs-success) 22%, transparent);
}

.inbox__msg-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--gs-fg-muted);
}

.inbox__msg-role {
  font-weight: 600;
  color: var(--gs-fg-2);
}

.inbox__msg-time {
  font-variant-numeric: tabular-nums;
}

.inbox__msg-state {
  padding: 0 6px;
  border-radius: var(--gs-radius-pill);
  background: var(--gs-surface);
  border: 1px solid var(--gs-border);
  font-size: 11px;
  color: var(--gs-fg-2);
}

.inbox__msg-text {
  margin: 0;
  font-size: 14px;
  line-height: 1.55;
  color: var(--gs-fg);
  white-space: pre-wrap;
  word-break: break-word;
}

.inbox__msg-unavail {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: var(--gs-radius-8);
  background: var(--gs-warn-bg);
  color: var(--gs-warn-fg);
  font-size: 12.5px;
}

.inbox__att-list {
  list-style: none;
  margin: 2px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.inbox__img-link {
  display: inline-block;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface);
}

.inbox__img {
  display: block;
  max-width: min(280px, 100%);
  max-height: 220px;
  object-fit: cover;
}

.inbox__file-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: var(--gs-radius-8);
  border: 1px solid var(--gs-border);
  background: var(--gs-surface);
  color: var(--gs-accent-fg);
  font-size: 12.5px;
  text-decoration: none;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.inbox__file-chip:hover {
  border-color: var(--gs-accent-soft-border);
  background: var(--gs-accent-soft);
}

/* ── 回复输入区 ── */
.inbox__composer {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 18px;
  border-top: 1px solid var(--gs-border);
  background: var(--gs-surface);
}

.inbox__textarea {
  font-size: 14px;
  line-height: 1.5;
  border-radius: var(--gs-radius-8);
}

.inbox__picked-files {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.inbox__picked-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: var(--gs-radius-pill);
  border: 1px solid var(--gs-border);
  background: var(--gs-surface-2);
  font-size: 12px;
  color: var(--gs-fg);
  max-width: 240px;
}

.inbox__picked-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.inbox__picked-remove {
  border: 0;
  background: transparent;
  color: var(--gs-fg-muted);
  cursor: pointer;
  padding: 0 2px;
  line-height: 1;
  font-size: 14px;
}

.inbox__picked-remove:hover {
  color: var(--gs-danger-fg);
}

.inbox__composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.inbox__composer-left,
.inbox__composer-right {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.inbox__composer-right {
  margin-left: auto;
}

.inbox__file-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.inbox__composer-err {
  font-size: 12px;
  color: var(--gs-danger-fg);
}

.inbox__composer-status {
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.inbox__shortcut {
  font-size: 12px;
  color: var(--gs-fg-muted);
}

/* ── 底部统一模块：买家线索 + 采购项目 ── */
.inbox__context {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px 16px;
  flex-wrap: wrap;
  padding: 11px 20px;
  border-top: 1px solid var(--gs-border);
  background: var(--gs-bg-soft);
}

.inbox__context-lead {
  flex: 1 1 260px;
  min-width: 0;
}

.inbox__context-sep {
  width: 1px;
  height: 18px;
  background: var(--gs-border-strong);
  flex-shrink: 0;
}

.inbox__context-purchase {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}

/* ── 空态与未开通态 ── */
.inbox__empty-side,
.inbox__empty-chat {
  margin: auto;
  padding: 28px 20px;
  text-align: center;
  max-width: 340px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}

.inbox__empty-icon {
  color: var(--gs-fg-muted);
  margin-bottom: 4px;
}

.inbox__empty-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--gs-fg);
}

.inbox__empty-desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--gs-fg-muted);
}

.inbox__disabled {
  border: 1px solid var(--gs-border);
  border-radius: var(--gs-radius-10);
  background: var(--gs-surface);
  box-shadow: var(--gs-shadow-card);
  padding: 40px 24px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}

@media (max-width: 900px) {
  .inbox__shell {
    grid-template-columns: minmax(0, 1fr);
    height: auto;
    min-height: 0;
  }

  .inbox__sidebar {
    border-right: 0;
    border-bottom: 1px solid var(--gs-border);
    max-height: 240px;
  }

  .inbox__messages {
    min-height: 320px;
    max-height: 52vh;
  }

  .inbox__context-sep {
    display: none;
  }

  .inbox__shortcut {
    display: none;
  }
}
</style>
