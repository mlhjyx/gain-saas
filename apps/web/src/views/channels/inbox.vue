<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import {
  channelsApi,
  chatApi,
  type ChatCommandView,
  type ChatConversationView,
  type ChatMessageView,
} from '#/api/channels';

import { useReviewedComposer } from '#/api/reviewed-drafts';
import ReviewedDraftPicker from '#/views/outreach/reviewed-draft-picker.vue';
import PurchasePanel from '#/views/purchases/PurchasePanel.vue';
import InboxBuyerLead from './inbox-buyer-lead.vue';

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

const sortedMessages = computed(() => [...messages.value].sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime()));
const selectedId = computed(() => selected.value?.id ?? null);
const disconnected = computed(() => selected.value !== null && selected.value.connectionStatus !== 'connected');
const drafts = new Map<string, string>();
const conversationKey = () => JSON.stringify([selectedId.value, selected.value?.channelAccountId]);
const reviewed = useReviewedComposer('whatsapp', replyText, conversationKey);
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
    if (selectedId.value && !reviewed.active.value && !reviewed.edited.value) drafts.set(conversationKey(), replyText.value);
    selected.value = conversation;
    selectedFiles.value = [];
    replyText.value = drafts.get(conversationKey()) ?? '';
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
  } catch {
    if (requestVersion === messageRequestVersion) error.value = '消息读取失败，请重试';
  } finally {
    if (requestVersion === messageRequestVersion) messagesLoading.value = false;
  }
}

async function onFilesSelected(event: Event) {
  fileError.value = null;
  const input = event.target as HTMLInputElement;
  const key = conversationKey();
  const files = Array.from(input.files ?? []).slice(0, 3);
  const allowed = ['image/jpeg','image/png','image/webp','image/gif','application/pdf','text/plain','text/csv','application/zip','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'];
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
  <div v-if="featureEnabled" class="inbox">
    <header class="inbox__header">
      <div>
        <h1>共享收件箱</h1>
        <p class="muted">查看和回复工作空间的 WhatsApp 消息。</p>
      </div>
      <p v-if="updatesInterrupted" class="inbox__sync muted" role="status">
        消息自动更新暂不可用。
        <button class="link" type="button" @click="refreshInbox">手动刷新</button>
      </p>
    </header>

    <p v-if="error" class="alert" role="alert">{{ error }}</p>

    <div class="inbox__grid">
      <aside class="conversations">
        <button
          v-for="conversation in conversations"
          :key="conversation.id"
          type="button"
          :class="['conversation', { active: conversation.id === selectedId }]"
          :aria-current="conversation.id === selectedId ? 'true' : undefined"
          @click="selectConversation(conversation.id)"
        >
          <span class="conversation__title">{{ conversation.channelDisplayName ?? 'WhatsApp 会话' }}</span>
          <span class="muted">更新 {{ new Date(conversation.updatedAt).toLocaleString() }}</span>
          <span class="badge device-status" :class="{ connected: conversation.connectionStatus === 'connected' }">
            {{ whatsappStatus(conversation.connectionStatus) }}
          </span>
        </button>
        <button v-if="nextCursor" class="link" :disabled="loading" @click="loadMoreConversations">加载更多</button>
        <p v-if="!conversations.length && !loading" class="muted">暂无会话</p>
      </aside>

      <section v-if="selected" class="thread">
        <header class="thread__header">
          <div class="thread__identity">
            <strong>{{ selected.channelDisplayName ?? 'WhatsApp 会话' }}</strong>
            <span class="badge device-status" :class="{ connected: selected.connectionStatus === 'connected' }">
              {{ whatsappStatus(selected.connectionStatus) }}
            </span>
          </div>
          <PurchasePanel :key="selected.id" :conversation-id="selected.id"
            :chat="{ conversationId: selected.id, messages: sortedMessages.filter(m => m.direction === 'incoming' || m.direction === 'inbound') }" />
          <button class="link" type="button" @click="refreshInbox">刷新</button>
        </header>
        <p v-if="disconnected" class="alert" role="status">暂时无法发送回复，已输入的文字会保留。</p>
        <button v-if="messageCursor" class="link" :disabled="messagesLoading" @click="loadOlderMessages">加载更早消息</button>
        <div class="messages">
          <article v-for="message in sortedMessages" :key="message.id" :class="['message', isMine(message) ? 'outgoing' : 'incoming']">
            <div class="message__meta">
              <span>{{ isMine(message) ? '我方' : '对方' }}</span>
              <span>{{ new Date(message.createdAt).toLocaleString() }}</span>
              <span v-if="message.direction === 'outbound'" class="badge">{{ message.status }}</span>
            </div>
            <p v-if="showContent(message)">{{ showContent(message) }}</p>
            <p v-if="message.contentStatus === 'unavailable'" class="alert">
              正文暂不可用，可稍后重试
              <button class="link" type="button" @click="loadMessages(selected.id)">重试</button>
            </p>
            <ul v-if="message.attachments.length" class="attachments">
              <li v-for="attachment in message.attachments" :key="attachment.id">
                <a :href="chatApi.attachmentPath(selected.id, message.id, attachment.id)" target="_blank" rel="noopener">
                  <img v-if="isImageAttachment(attachment)" :src="chatApi.attachmentPath(selected.id, message.id, attachment.id)" :alt="attachment.filename ?? '图片'" class="message__image" />
                  <span v-else>{{ attachment.filename ?? '附件' }} ({{ attachment.mimeType ?? '未知类型' }})</span>
                </a>
              </li>
            </ul>
          </article>
          <p v-if="!messages.length && !messagesLoading" class="muted">暂无消息</p>
        </div>

        <div class="composer">
          <ReviewedDraftPicker purpose="whatsapp" :options="reviewed.options.value" :active="reviewed.active.value"
            :edited="reviewed.edited.value" :disabled="disconnected || sending"
            @choose="reviewed.choose" @clear="reviewed.clear" />
          <textarea
            v-model="replyText"
            :disabled="disconnected || sending"
            maxlength="20000"
            placeholder="回复文字（最多 20000 字符）"
            rows="3"
          />
          <div class="composer__actions">
            <label class="file-pick">附件<input type="file" multiple accept="image/*,.pdf,.txt,.csv,.zip,.docx,.xlsx" :disabled="disconnected || sending" @change="onFilesSelected" /></label>
            <span v-if="selectedFiles.length" class="muted">{{ selectedFiles.map((file) => file.filename).join('、') }}</span>
            <span v-if="commandLabel" class="muted">{{ commandLabel }}</span>
            <button :disabled="reviewed.edited.value || disconnected || sending || (!replyText.trim() && !selectedFiles.length)" @click="sendReply">
              {{ sending ? '发送中…' : '发送回复' }}
            </button>
          </div>
          <p v-if="fileError" class="muted">{{ fileError }}</p>
          <p v-if="command?.errorCode" class="muted">状态码：{{ command.errorCode }}</p>
        </div>

        <InboxBuyerLead :key="selected.id" :conversation-id="selected.id" />
      </section>
      <p v-else class="muted">选择左侧会话开始</p>
    </div>
  </div>
  <div v-else class="inbox">
    <h1>共享收件箱</h1>
    <p class="muted">当前工作空间尚未开通个人 WhatsApp 试点，收件箱不可用。</p>
  </div>
</template>

<style scoped>
.inbox { display: flex; flex-direction: column; gap: 16px; padding: 20px; }
.inbox__header { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; }
.inbox__header h1 { margin: 0; font-size: 20px; }
.inbox__sync { margin: 0; }
.inbox__grid { display: grid; grid-template-columns: 280px minmax(0, 1fr); gap: 16px; min-height: 60vh; }
.conversations, .thread { border: 1px solid var(--gs-border-strong); border-radius: 10px; padding: 12px; background: var(--gs-surface); color: var(--gs-fg); }
.conversations { display: flex; flex-direction: column; gap: 8px; max-height: 72vh; overflow: auto; }
.conversation { display: flex; align-items: flex-start; flex-direction: column; gap: 4px; text-align: left; padding: 10px; border: 1px solid var(--gs-border-strong); border-radius: 8px; background: var(--gs-surface); color: var(--gs-fg); cursor: pointer; }
.conversation:hover { background: var(--gs-surface-2); }
.conversation.active { border-color: var(--gs-accent-fg); background: var(--gs-accent-soft); }
.conversation:focus-visible { outline: 2px solid var(--gs-accent-fg); outline-offset: 2px; }
.conversation__title { color: var(--gs-fg); font-weight: 650; overflow-wrap: anywhere; }
.thread { display: flex; flex-direction: column; gap: 12px; }
.thread__header { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.thread__identity { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.messages { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; max-height: 52vh; overflow: auto; padding: 4px; }
.message { border-radius: 12px; padding: 8px 12px; background: var(--gs-surface-2); max-width: 75%; align-self: flex-start; }
.message.outgoing { align-self: flex-end; background: var(--gs-success-bg); }
.message__meta { display: flex; gap: 8px; font-size: 12px; color: var(--gs-fg-2); flex-wrap: wrap; }
.message p { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; }
.attachments { margin: 6px 0 0; padding-left: 18px; }
.message__image { display: block; max-width: min(320px, 100%); max-height: 240px; border-radius: 8px; margin-top: 4px; }
.composer { display: flex; flex-direction: column; gap: 8px; border-top: 1px solid #e5e7eb; padding-top: 12px; }
.composer textarea { width: 100%; resize: vertical; padding: 8px; border: 1px solid #d1d5db; border-radius: 8px; }
.file-pick { position: relative; overflow: hidden; display: inline-block; padding: 6px 12px; border: 1px solid #d1d5db; border-radius: 8px; cursor: pointer; }
.file-pick input { position: absolute; left: -9999px; }
.composer__actions { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
button:not(.conversation) { padding: 6px 12px; border-radius: 8px; border: 1px solid #d1d5db; background: #2563eb; color: #fff; cursor: pointer; }
button.link { background: none; border: none; color: var(--gs-accent-fg); padding: 0; }
button:disabled { opacity: 0.55; cursor: not-allowed; }
.badge { display: inline-block; padding: 0 6px; border-radius: 999px; font-size: 12px; color: var(--gs-fg); background: var(--gs-surface-2); }
.device-status { padding: 1px 8px; border: 1px solid var(--gs-danger-fg); color: var(--gs-fg); background: var(--gs-danger-bg); font-weight: 600; }
.device-status.connected { border-color: var(--gs-success-fg); background: var(--gs-success-bg); }
.muted { color: var(--gs-fg-2); font-size: 13px; }
.alert { padding: 8px 12px; border: 1px solid var(--gs-warn-fg); border-radius: 8px; background: var(--gs-warn-bg); color: var(--gs-fg); }
@media (max-width: 860px) {
  .inbox { padding: 12px; }
  .inbox__header, .inbox__grid { display: block; }
  .conversations { max-height: 30vh; margin-bottom: 12px; }
}
</style>
