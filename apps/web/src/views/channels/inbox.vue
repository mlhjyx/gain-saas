<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Drawer,
  Input,
  Modal,
  Progress,
  Radio,
  Skeleton,
  Space,
  Switch,
  Tabs,
  Tag,
} from 'ant-design-vue';

import {
  channelsApi,
  chatApi,
  extractChatGuardError,
  type ChatAssignPurchaseResult,
  type ChatAttachmentView,
  type ChatCommandView,
  type ChatConversationFilter,
  type ChatConversationView,
  type ChatGuardErrorDetail,
  type ChatManualNoteView,
  type ChatMessageView,
} from '#/api/channels';
import type { PurchaseQuoteVersionView } from '#/api/purchases';
import { useReviewedComposer } from '#/api/reviewed-drafts';
import PageContainer from '#/components/gainos/page-container.vue';
import PageHeader from '#/components/gainos/page-header.vue';
import { feedback } from '#/feedback';
import ReviewedDraftPicker from '#/views/outreach/reviewed-draft-picker.vue';
import PurchasePanel from '#/views/purchases/PurchasePanel.vue';
import { label as purchaseLabel } from '#/views/purchases/labels';

import InboxAssignPurchaseModal from './inbox-assign-purchase-modal.vue';
import InboxBuyerLead from './inbox-buyer-lead.vue';
import {
  buildTimeline,
  CHAT_FILE_ACCEPT,
  CHAT_MAX_ATTACHMENTS,
  CHAT_MAX_TOTAL_BYTES,
  conversationTimestamp,
  deliveryItemTagColor,
  deliveryStatusLabel,
  evaluateAttachmentsAppend,
  formatBytes,
  formatMessageTime,
  formatStamp,
  hasUncertainOrPartialDelivery,
  initialsOf,
  isAttachmentUnavailable,
  isIncomingMessage,
  isOutgoingMessage,
  mediaCategoryLabel,
  mediaCategoryOf,
  mergeManualNotesById,
  mergeMessagesById,
  messageAuthorLabel,
  messageDeliveryStatus,
  messageTimestamp,
  missingAttachmentReasonLabel,
  peerDisplayTitle,
  peerSubLabel,
  quoteStatusMeta,
  recoveryActionLabel,
  type PendingChatAttachment,
  type RejectedChatAttachment,
} from './inbox-helpers';
import InboxManualNoteModal from './inbox-manual-note-modal.vue';
import InboxQuotesPanel from './inbox-quotes-panel.vue';
import InboxRemindersPanel from './inbox-reminders-panel.vue';

defineOptions({ name: 'ChannelsInbox' });

const route = useRoute();
const router = useRouter();

// Conversation list & filter state (A1)
const conversations = ref<ChatConversationView[]>([]);
const nextBefore = ref<null | string>(null);
const searchQuery = ref('');
const activeFilter = ref<ChatConversationFilter>('all');
const hidePreview = ref(false);
const loading = ref(false);
const featureEnabled = ref(true);
const error = ref<null | string>(null);
const updatesInterrupted = ref(false);

// Active thread state (A1/A2/A3)
const selected = ref<ChatConversationView | null>(null);
const messages = ref<ChatMessageView[]>([]);
const manualNotes = ref<ChatManualNoteView[]>([]);
const messageCursor = ref<null | string>(null);
const messagesLoading = ref(false);
const loadingOlder = ref(false);
const hasNewMessagesBelow = ref(false);
const hasUnseenIncomingForSend = ref(false);
const confirmSendDespiteNewIncoming = ref(false);
let latestKnownIncomingId: string | null = null;
let messageRequestVersion = 0;
let listRequestVersion = 0;
let hasLoadedMore = false;
let searchDebounceTimer: ReturnType<typeof setTimeout> | undefined;
let markReadTimer: ReturnType<typeof setTimeout> | undefined;
let source: EventSource | null = null;

// Composer state (A3/A4)
const replyText = ref('');
const selectedFiles = ref<PendingChatAttachment[]>([]);
const rejectedFiles = ref<RejectedChatAttachment[]>([]);
const quotedSourceMessage = ref<ChatMessageView | null>(null);
const boundQuote = ref<PurchaseQuoteVersionView | null>(null);
const useQuoteAttachments = ref(false);
const guardError = ref<ChatGuardErrorDetail | null>(null);
const sending = ref(false);
const command = ref<ChatCommandView | null>(null);
const currentIdempotencyKey = ref<string>(crypto.randomUUID());

// Refs for DOM & child panels
const fileInputRef = ref<HTMLInputElement | null>(null);
const textareaRef = ref<{ focus?: () => void } | null>(null);
const messagesPaneRef = ref<HTMLElement | null>(null);
const quotesPanelRef = ref<InstanceType<typeof InboxQuotesPanel> | null>(null);
const remindersPanelRef = ref<InstanceType<typeof InboxRemindersPanel> | null>(null);
const purchasePanelRef = ref<InstanceType<typeof PurchasePanel> | null>(null);

// Right sidebar & narrow screen controls
const rightTab = ref<'customer' | 'quotes' | 'reminders'>('customer');
const narrowDrawerOpen = ref(false);
const narrowView = ref<'list' | 'thread'>('list');

// Modals & media preview
const manualNoteModalOpen = ref(false);
const assignModalOpen = ref(false);
const assignInitialMessageIds = ref<string[]>([]);
const multiSelectMode = ref(false);
const multiSelectedMessageIds = ref<string[]>([]);
const imagePreviewUrl = ref<string | null>(null);
const imagePreviewName = ref('');
const videoPreviewUrl = ref<string | null>(null);
const videoPreviewName = ref('');
const retryingKey = ref<string | null>(null);

const selectedId = computed(() => selected.value?.id ?? null);
const disconnected = computed(
  () => selected.value !== null && selected.value.connectionStatus !== 'connected',
);

const drafts = new Map<string, { text: string; needsReview: boolean }>();
const conversationKey = () => JSON.stringify([selectedId.value, selected.value?.channelAccountId]);
const reviewed = useReviewedComposer('whatsapp', replyText, conversationKey);

const timelineEntries = computed(() => buildTimeline(messages.value, manualNotes.value));
const incomingMessages = computed(() => messages.value.filter(isIncomingMessage));

const totalSelectedBytes = computed(() =>
  selectedFiles.value.reduce((sum, item) => sum + item.size, 0),
);
const totalBytesPercent = computed(() =>
  Math.min(100, Math.round((totalSelectedBytes.value / CHAT_MAX_TOTAL_BYTES) * 100)),
);

const sendUncertainOrPartial = computed(() =>
  hasUncertainOrPartialDelivery(
    command.value?.status,
    command.value?.deliveryStatus,
    command.value?.deliveryItems,
  ),
);

const hasAnyAttachmentsToSend = computed(
  () =>
    selectedFiles.value.length > 0 ||
    Boolean(boundQuote.value && useQuoteAttachments.value && boundQuote.value.attachments.length > 0),
);

const sendDisabled = computed(
  () =>
    reviewed.edited.value ||
    disconnected.value ||
    sending.value ||
    (!replyText.value.trim() && !hasAnyAttachmentsToSend.value),
);

// Regenerate stable idempotency key whenever send intent changes
watch(
  [
    replyText,
    () => selectedFiles.value.map((f) => `${f.filename}:${f.size}`).join('|'),
    () => boundQuote.value?.id ?? '',
    useQuoteAttachments,
    () => quotedSourceMessage.value?.id ?? '',
    () => reviewed.evidenceDraftId.value ?? '',
    selectedId,
  ],
  () => {
    currentIdempotencyKey.value = crypto.randomUUID();
  },
);

watch(
  reviewed.seller,
  () => {
    for (const [key, draft] of drafts) if (draft.needsReview) drafts.delete(key);
  },
  { flush: 'sync' },
);

watch(
  reviewed.identity,
  () => {
    drafts.clear();
    replyText.value = '';
    selectedFiles.value = [];
    rejectedFiles.value = [];
    quotedSourceMessage.value = null;
    boundQuote.value = null;
    useQuoteAttachments.value = false;
    guardError.value = null;
    selected.value = null;
    conversations.value = [];
    messages.value = [];
    manualNotes.value = [];
    messageRequestVersion++;
    listRequestVersion++;
  },
  { flush: 'sync' },
);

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

function showContent(message: ChatMessageView): string {
  const content = message.content ?? '';
  if (content.trim() === '[附件]') return '';
  return content;
}

function lastMessageDirectionPrefix(conv: ChatConversationView): string {
  const lm = conv.lastMessage;
  if (!lm) return '';
  if (lm.origin === 'manual_phone_note') return '手机补记 · ';
  if (lm.direction === 'incoming') return '← ';
  if (lm.direction === 'outgoing') return '→ ';
  return '';
}

function lastMessagePreviewText(conv: ChatConversationView): string {
  const lm = conv.lastMessage;
  if (!lm) return '点击查看消息记录';
  if (hidePreview.value) {
    if (lm.mediaKind) return `[${mediaCategoryLabel(lm.mediaKind)}]（已隐藏预览）`;
    return '已隐藏消息预览';
  }
  const text = lm.preview?.trim();
  if (text) return text;
  if (lm.mediaKind) return `[${mediaCategoryLabel(lm.mediaKind)}]`;
  return '暂无消息摘要';
}

function isNearBottom(): boolean {
  const pane = messagesPaneRef.value;
  if (!pane) return true;
  return pane.scrollHeight - pane.scrollTop - pane.clientHeight < 80;
}

async function scrollToLatestMessage() {
  await nextTick();
  const pane = messagesPaneRef.value;
  if (pane) pane.scrollTop = pane.scrollHeight;
  hasNewMessagesBelow.value = false;
}

function onMessagesScroll() {
  if (isNearBottom()) {
    hasNewMessagesBelow.value = false;
    if (selected.value) scheduleMarkRead(selected.value.id);
  }
}

function scheduleMarkRead(conversationId: string) {
  clearTimeout(markReadTimer);
  markReadTimer = setTimeout(async () => {
    if (selectedId.value !== conversationId) return;
    const latestMsg = messages.value[messages.value.length - 1];
    try {
      await chatApi.markRead(conversationId, {
        ...(latestMsg ? { messageId: latestMsg.id, readAt: messageTimestamp(latestMsg) } : {}),
      });
      conversations.value = conversations.value.map((c) =>
        c.id === conversationId ? { ...c, unreadCount: 0 } : c,
      );
      if (selected.value?.id === conversationId) {
        selected.value = { ...selected.value, unreadCount: 0 };
      }
    } catch {
      // Non-blocking personal read watermark update
    }
  }, 400);
}

function upsertConversationInList(conv: ChatConversationView, moveToTop = false) {
  const idx = conversations.value.findIndex((item) => item.id === conv.id);
  if (idx === -1) {
    conversations.value = [conv, ...conversations.value];
    return;
  }
  if (moveToTop) {
    conversations.value = [conv, ...conversations.value.filter((item) => item.id !== conv.id)];
  } else {
    conversations.value = conversations.value.map((item) => {
      if (item.id === conv.id) return conv;
      if (item.channelAccountId === conv.channelAccountId) {
        return { ...item, connectionStatus: conv.connectionStatus };
      }
      return item;
    });
  }
}

async function loadConversations(loadMore = false, background = false) {
  if (loading.value && !background) return;
  const owner = reviewed.identity.value;
  const reqVer = ++listRequestVersion;
  if (!background) loading.value = true;
  if (!background) error.value = null;
  try {
    const page = await chatApi.conversations({
      limit: 20,
      before: loadMore ? nextBefore.value : null,
      q: searchQuery.value.trim() || undefined,
      filter: activeFilter.value,
    });
    if (owner !== reviewed.identity.value || reqVer !== listRequestVersion) return;
    const rows = page.items ?? [];
    if (loadMore) {
      const existingIds = new Set(conversations.value.map(({ id }) => id));
      conversations.value = [...conversations.value, ...rows.filter(({ id }) => !existingIds.has(id))];
      hasLoadedMore = true;
    } else if (hasLoadedMore && background && !searchQuery.value.trim() && activeFilter.value === 'all') {
      const refreshedIds = new Set(rows.map(({ id }) => id));
      conversations.value = [...rows, ...conversations.value.filter(({ id }) => !refreshedIds.has(id))];
    } else {
      conversations.value = rows;
      hasLoadedMore = false;
    }
    if (loadMore || !hasLoadedMore) nextBefore.value = page.nextBefore ?? null;
    if (selected.value) {
      const freshSelected = rows.find((c) => c.id === selected.value?.id);
      if (freshSelected) selected.value = freshSelected;
    }
  } catch {
    if (!background) error.value = '收件箱暂时不可用，请稍后重试';
  } finally {
    if (!background && reqVer === listRequestVersion) loading.value = false;
  }
}

function onSearchInput() {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    void loadConversations(false);
  }, 300);
}

watch(activeFilter, () => {
  void loadConversations(false);
});

async function refreshSelectedConversationHeader() {
  if (!selectedId.value) return;
  try {
    const fresh = await chatApi.conversation(selectedId.value);
    if (selectedId.value === fresh.id) {
      selected.value = fresh;
      upsertConversationInList(fresh, false);
    }
  } catch {
    // Ignore transient header refresh error
  }
}

async function selectConversation(conversationId: string, navigate = true) {
  const owner = reviewed.identity.value;
  let conversation = conversations.value.find((item) => item.id === conversationId) ?? null;
  if (!conversation) {
    // Deep link direct lookup via GET /api/channels/chat/conversations/:id
    try {
      conversation = await chatApi.conversation(conversationId);
      if (owner !== reviewed.identity.value) return;
      upsertConversationInList(conversation, true);
    } catch {
      if (owner === reviewed.identity.value) {
        error.value = '会话不存在或当前账号无权访问';
      }
      return;
    }
  }

  const switching =
    selectedId.value !== conversationId ||
    selected.value?.channelAccountId !== conversation.channelAccountId;

  if (switching) {
    if (selectedId.value) {
      drafts.set(conversationKey(), {
        text: replyText.value,
        needsReview: Boolean(reviewed.active.value) || reviewed.edited.value,
      });
    }
    selected.value = conversation;
    // A3/A4: Strictly clear attachments, rejected files, quote binding, quoted message, guard error on switch
    selectedFiles.value = [];
    rejectedFiles.value = [];
    quotedSourceMessage.value = null;
    boundQuote.value = null;
    useQuoteAttachments.value = false;
    guardError.value = null;
    command.value = null;
    multiSelectMode.value = false;
    multiSelectedMessageIds.value = [];
    hasNewMessagesBelow.value = false;
    hasUnseenIncomingForSend.value = false;
    confirmSendDespiteNewIncoming.value = false;
    latestKnownIncomingId = null;
    messages.value = [];
    manualNotes.value = [];
    messageCursor.value = null;

    const saved = drafts.get(conversationKey());
    replyText.value = saved?.text ?? '';
    reviewed.edited.value = saved?.needsReview ?? false;
    if (!drafts.has(conversationKey())) {
      try {
        replyText.value = localStorage.getItem(`gainos:inbox:draft:${conversationId}`) ?? '';
      } catch {
        /* storage disabled */
      }
    }
  }

  narrowView.value = 'thread';
  await loadMessages(conversationId, { mode: 'initial' });
  if (selectedId.value !== conversationId) return;
  scheduleMarkRead(conversationId);
  if (navigate && route.params.conversationId !== conversationId) {
    void router.replace(`/inbox/${conversationId}`);
  }
}

async function loadMessages(
  conversationId = selectedId.value,
  options: { mode: 'initial' | 'older' | 'incremental' } = { mode: 'incremental' },
) {
  if (!conversationId) return;
  const requestVersion = ++messageRequestVersion;
  const wasNearBottom = isNearBottom();
  const pane = messagesPaneRef.value;
  const prevScrollHeight = pane?.scrollHeight ?? 0;
  const prevScrollTop = pane?.scrollTop ?? 0;

  if (options.mode === 'initial') messagesLoading.value = true;
  if (options.mode === 'older') loadingOlder.value = true;

  try {
    const page = await chatApi.messages(conversationId, {
      limit: 30,
      before: options.mode === 'older' ? messageCursor.value : null,
    });
    if (requestVersion !== messageRequestVersion || selectedId.value !== conversationId) return;

    const prevLatestIncoming = latestKnownIncomingId;
    if (options.mode === 'initial') {
      messages.value = mergeMessagesById([], page.messages);
      manualNotes.value = mergeManualNotesById([], page.manualNotes);
      messageCursor.value = page.nextBefore ?? null;
    } else if (options.mode === 'older') {
      messages.value = mergeMessagesById(messages.value, page.messages);
      manualNotes.value = mergeManualNotesById(manualNotes.value, page.manualNotes);
      messageCursor.value = page.nextBefore ?? null;
    } else {
      // A2 incremental merge: never discard older loaded messages or jump scroll position
      const prevIds = new Set(messages.value.map((m) => m.id));
      const merged = mergeMessagesById(messages.value, page.messages);
      const newlyArrived = page.messages.filter((m) => !prevIds.has(m.id));
      messages.value = merged;
      manualNotes.value = mergeManualNotesById(manualNotes.value, page.manualNotes);
      if (newlyArrived.length > 0 && !wasNearBottom) {
        hasNewMessagesBelow.value = true;
      }
      const newIncoming = newlyArrived.filter(isIncomingMessage);
      if (newIncoming.length > 0 && prevLatestIncoming !== null) {
        if (replyText.value.trim() || hasAnyAttachmentsToSend.value) {
          hasUnseenIncomingForSend.value = true;
        }
      }
    }

    const latestIncoming = [...messages.value].reverse().find(isIncomingMessage);
    latestKnownIncomingId = latestIncoming?.id ?? null;

    if (page.conversation) {
      selected.value = page.conversation;
      upsertConversationInList(page.conversation, false);
    }

    if (options.mode === 'initial') {
      await scrollToLatestMessage();
    } else if (options.mode === 'older') {
      await nextTick();
      if (pane) {
        pane.scrollTop = pane.scrollHeight - prevScrollHeight + prevScrollTop;
      }
    } else if (wasNearBottom) {
      await scrollToLatestMessage();
      scheduleMarkRead(conversationId);
    }
  } catch {
    if (requestVersion === messageRequestVersion && options.mode !== 'incremental') {
      error.value = '消息读取失败，请重试';
    }
  } finally {
    if (requestVersion === messageRequestVersion) {
      messagesLoading.value = false;
      loadingOlder.value = false;
    }
  }
}

// A3 Attachment append mode
function triggerFilePick() {
  if (disconnected.value || sending.value) return;
  fileInputRef.value?.click();
}

function removeSelectedFile(attId: string) {
  selectedFiles.value = selectedFiles.value.filter((item) => item.id !== attId);
}

function clearRejectedFiles() {
  rejectedFiles.value = [];
}

async function onFilesSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const key = conversationKey();
  const files = Array.from(input.files ?? []);
  if (!files.length) return;
  const { accepted, rejected } = await evaluateAttachmentsAppend(selectedFiles.value, files);
  if (key !== conversationKey()) return;
  if (accepted.length) {
    selectedFiles.value = [...selectedFiles.value, ...accepted];
  }
  if (rejected.length) {
    rejectedFiles.value = [...rejectedFiles.value, ...rejected];
  }
  input.value = '';
}

// A3 Missing attachment retry & polite resend draft
async function retryMissingAttachment(message: ChatMessageView, attachment?: ChatAttachmentView) {
  if (!selectedId.value || retryingKey.value) return;
  const key = `${message.id}:${attachment?.id ?? 'missing'}`;
  retryingKey.value = key;
  try {
    const res = await chatApi.retryAttachment(selectedId.value, message.id, attachment?.id);
    if (res.retried) {
      feedback.message.success('附件已重新获取并补回原消息');
      await loadMessages(selectedId.value, { mode: 'incremental' });
    } else {
      feedback.message.warning(res.message || '暂时无法重新获取该附件，可请对方重新发送');
    }
  } catch (err) {
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    feedback.message.error(serverMsg || '重新获取失败，请稍后重试或请对方重发');
  } finally {
    retryingKey.value = null;
  }
}

function fillRequestResendDraft(filename?: string | null, kind?: string | null) {
  const target = filename ? `「${filename}」` : kind ? `刚才的${mediaCategoryLabel(kind)}` : '刚才的文件';
  const line = `您好，${target}这边未能完整接收，麻烦您重新发送一下，谢谢！`;
  replyText.value = replyText.value.trim() ? `${replyText.value.trim()}\n${line}` : line;
  textareaRef.value?.focus?.();
}

// A4 Quote client message & confirm specs
function quoteClientMessage(message: ChatMessageView) {
  quotedSourceMessage.value = message;
  const snippet = (message.content ?? '').trim().replace(/\r?\n+/g, ' ').slice(0, 180);
  const quoteLine = snippet ? `> ${snippet}\n` : '';
  const current = replyText.value;
  if (quoteLine && !current.startsWith(quoteLine)) {
    replyText.value = current ? `${quoteLine}${current}` : `${quoteLine}请问您确认上述参数吗？`;
  }
  textareaRef.value?.focus?.();
}

function clearQuotedSource() {
  quotedSourceMessage.value = null;
}

function handleUseQuote(quote: PurchaseQuoteVersionView) {
  boundQuote.value = quote;
  useQuoteAttachments.value = quote.attachments.length > 0;
  guardError.value = null;
  if (!replyText.value.trim() && quote.renderedSummary) {
    replyText.value = quote.renderedSummary;
  } else if (quote.renderedSummary && replyText.value.trim() !== quote.renderedSummary.trim()) {
    replyText.value = quote.renderedSummary;
  }
  if (useQuoteAttachments.value && selectedFiles.value.length > 0) {
    selectedFiles.value = [];
  }
  feedback.message.success(
    quote.attachments.length
      ? `已选用单客报价 v${quote.revision} 并自动携带 ${quote.attachments.length} 个专属报价附件`
      : `已选用单客报价 v${quote.revision}`,
  );
  narrowDrawerOpen.value = false;
  textareaRef.value?.focus?.();
}

function clearBoundQuote() {
  boundQuote.value = null;
  useQuoteAttachments.value = false;
}

// A4 Recovery actions from 409 structured error
function executeRecoveryAction(action: string) {
  switch (action) {
    case 'select_evidence_draft': {
      feedback.message.info('请在输入区上方选择已复核的产品资料稿');
      break;
    }
    case 'attach_quote':
    case 'select_quote':
    case 'select_latest_quote':
    case 'confirm_quote':
    case 'request_admin_approval': {
      rightTab.value = 'quotes';
      narrowDrawerOpen.value = true;
      void quotesPanelRef.value?.refresh();
      break;
    }
    case 'create_quote':
    case 'create_quote_revision': {
      rightTab.value = 'quotes';
      narrowDrawerOpen.value = true;
      void nextTick(() => {
        quotesPanelRef.value?.openCreateModal(
          action === 'create_quote_revision' ? (boundQuote.value ?? undefined) : undefined,
        );
      });
      break;
    }
    case 'add_attachment': {
      triggerFilePick();
      break;
    }
    case 'sync_quote_attachments': {
      if (boundQuote.value) {
        useQuoteAttachments.value = true;
        selectedFiles.value = [];
        rejectedFiles.value = [];
        guardError.value = null;
        feedback.message.success('已切换为自动携带该单客报价绑定的专属附件，可直接重新发送');
      } else {
        rightTab.value = 'quotes';
        narrowDrawerOpen.value = true;
      }
      break;
    }
    case 'rewrite': {
      textareaRef.value?.focus?.();
      break;
    }
    case 'refresh_session': {
      window.location.reload();
      break;
    }
  }
}

// A5 Assign purchase & reminders triggers
function openAssignSingleMessage(message: ChatMessageView) {
  assignInitialMessageIds.value = [message.id];
  assignModalOpen.value = true;
}

function toggleMultiSelectMode() {
  multiSelectMode.value = !multiSelectMode.value;
  if (!multiSelectMode.value) multiSelectedMessageIds.value = [];
}

function toggleMessageMultiSelect(messageId: string, checked: boolean) {
  if (checked) {
    if (!multiSelectedMessageIds.value.includes(messageId)) {
      multiSelectedMessageIds.value = [...multiSelectedMessageIds.value, messageId];
    }
  } else {
    multiSelectedMessageIds.value = multiSelectedMessageIds.value.filter((id) => id !== messageId);
  }
}

function openAssignMultiMessages() {
  assignInitialMessageIds.value = [...multiSelectedMessageIds.value];
  assignModalOpen.value = true;
}

function handlePurchaseAssigned(_result: ChatAssignPurchaseResult) {
  multiSelectMode.value = false;
  multiSelectedMessageIds.value = [];
  void refreshSelectedConversationHeader();
  void quotesPanelRef.value?.refresh();
  void purchasePanelRef.value?.load();
}

function openReminderForMessage(message: ChatMessageView) {
  rightTab.value = 'reminders';
  narrowDrawerOpen.value = true;
  void nextTick(() => {
    remindersPanelRef.value?.openCreateModal({
      messageId: message.id,
      messageExcerpt: (message.content ?? '').trim().slice(0, 280) || '[附件消息]',
    });
  });
}

function handleManualNoteCreated(payload: { note: ChatManualNoteView; reminderCreated: boolean }) {
  manualNotes.value = mergeManualNotesById(manualNotes.value, [payload.note]);
  if (payload.reminderCreated) {
    void remindersPanelRef.value?.refresh();
  }
  void scrollToLatestMessage();
}

function handleComposerKeydown(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !sendDisabled.value) {
    event.preventDefault();
    void attemptSend();
  }
}

function attemptSend() {
  if (sendDisabled.value) return;
  if (hasUnseenIncomingForSend.value && !confirmSendDespiteNewIncoming.value) {
    confirmSendDespiteNewIncoming.value = true;
    return;
  }
  void sendReply();
}

function cancelSendAndViewNew() {
  confirmSendDespiteNewIncoming.value = false;
  hasUnseenIncomingForSend.value = false;
  void scrollToLatestMessage();
}

async function sendReply() {
  if (!selectedId.value || disconnected.value || sending.value) return;
  if (reviewed.edited.value) return;
  const key = conversationKey();
  const conversationId = selectedId.value;
  const content = replyText.value.trim();
  if (!content && !hasAnyAttachmentsToSend.value) return;

  confirmSendDespiteNewIncoming.value = false;
  hasUnseenIncomingForSend.value = false;
  sending.value = true;
  error.value = null;
  guardError.value = null;

  const usingQuoteAtts = Boolean(boundQuote.value && useQuoteAttachments.value);
  const manualAttachments = usingQuoteAtts
    ? []
    : selectedFiles.value.map((f) => ({
        filename: f.filename,
        mimeType: f.mimeType,
        dataBase64: f.dataBase64,
      }));

  try {
    const result = await chatApi.submitMessage(
      conversationId,
      {
        content,
        attachments: manualAttachments,
        evidenceDraftId: reviewed.evidenceDraftId.value,
        quoteVersionId: boundQuote.value?.id,
        quotedSourceMessageId: quotedSourceMessage.value?.id,
        useQuoteAttachments: boundQuote.value ? usingQuoteAtts : undefined,
      },
      currentIdempotencyKey.value,
    );

    drafts.delete(key);
    try {
      localStorage.removeItem(`gainos:inbox:draft:${conversationId}`);
    } catch {
      /* already accepted */
    }
    if (key !== conversationKey()) return;

    replyText.value = '';
    selectedFiles.value = [];
    rejectedFiles.value = [];
    quotedSourceMessage.value = null;
    boundQuote.value = null;
    useQuoteAttachments.value = false;
    currentIdempotencyKey.value = crypto.randomUUID();

    const sent = await chatApi.commandStatus(result.commandId).catch(() => null);
    if (key !== conversationKey()) return;
    command.value = sent;
    if (!sent) error.value = '回复已受理，暂时无法读取状态，请勿重复发送。';
    void pollCommand(result.commandId, key);
    void loadMessages(conversationId, { mode: 'incremental' });
    if (result.quoteDispatchId) void quotesPanelRef.value?.refresh();
  } catch (errorValue) {
    if (key !== conversationKey()) return;
    const structured = extractChatGuardError(errorValue);
    if (structured) {
      guardError.value = structured;
      return;
    }
    const code = (errorValue as { response?: { data?: { error?: { code?: string } } } })?.response?.data?.error?.code;
    error.value =
      code === 'CHAT_NOT_CONNECTED'
        ? 'WhatsApp 连接不可用，草稿与附件已保留，连接恢复后可重新发送'
        : code === 'CHANNEL_DNC_SUPPRESSED'
          ? '该对端在本空间禁联，无法发送'
          : code === 'CHANNEL_DNC_UNAVAILABLE'
            ? '禁联状态无法判定，已阻止发送'
            : '发送失败，草稿与附件已保留';
  } finally {
    sending.value = false;
  }
}

async function pollCommand(commandId: string, key: string) {
  for (let attempt = 0; attempt < 24; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      if (key !== conversationKey() || (command.value && command.value.id !== commandId)) return;
      const result = await chatApi.commandStatus(commandId);
      if (key !== conversationKey() || (command.value && command.value.id !== commandId)) return;
      command.value = result;
    } catch {
      return;
    }
    const terminalStatuses = new Set(['failed', 'result_unknown', 'submitted', 'action_required']);
    const terminalDelivery = new Set(['submitted_to_device', 'partially_submitted', 'action_required', 'result_unknown', 'failed']);
    if (
      terminalStatuses.has(command.value.status) ||
      terminalDelivery.has(command.value.deliveryStatus ?? '')
    ) {
      await loadMessages(selectedId.value, { mode: 'incremental' });
      if (command.value.quoteVersionId) void quotesPanelRef.value?.refresh();
      break;
    }
    if (command.value.status === 'accepted' && attempt % 3 === 0) {
      await loadMessages(selectedId.value, { mode: 'incremental' });
    }
  }
}

async function refreshInbox(background = false) {
  await loadConversations(false, background);
  if (selectedId.value) {
    await loadMessages(selectedId.value, { mode: 'incremental' });
  }
}

function openStream() {
  if (typeof EventSource === 'undefined') {
    updatesInterrupted.value = true;
    return;
  }
  source = new EventSource('/api/channels/events', { withCredentials: true });
  source.onopen = () => {
    if (updatesInterrupted.value) void refreshInbox(true);
    updatesInterrupted.value = false;
  };
  source.onerror = () => {
    updatesInterrupted.value = true;
  };
  source.addEventListener('channel.resource.updated', () => {
    void refreshInbox(true);
  });
}

function loadMoreConversations() {
  if (nextBefore.value) void loadConversations(true);
}
function loadOlderMessages() {
  if (messageCursor.value) void loadMessages(selectedId.value, { mode: 'older' });
}

function deepLinkConversationId(): string | null {
  if (typeof route.params.conversationId === 'string' && route.params.conversationId.trim()) {
    return route.params.conversationId.trim();
  }
  if (typeof route.query.conversationId === 'string' && route.query.conversationId.trim()) {
    return route.query.conversationId.trim();
  }
  return null;
}

watch(
  () => [route.params.conversationId, route.query.conversationId],
  () => {
    const targetId = deepLinkConversationId();
    if (featureEnabled.value && targetId && targetId !== selectedId.value) {
      void selectConversation(targetId, false);
    }
  },
);

function openImageModal(url: string, name: string | null) {
  imagePreviewUrl.value = url;
  imagePreviewName.value = name || '图片原图';
}

function openVideoModal(url: string, name: string | null) {
  videoPreviewUrl.value = url;
  videoPreviewName.value = name || '视频预览';
}

onMounted(async () => {
  try {
    const capabilities = await channelsApi.capabilities();
    featureEnabled.value = capabilities.personalWhatsApp?.enabled === true;
  } catch {
    featureEnabled.value = false;
  }
  if (!featureEnabled.value) return;
  await loadConversations(false);
  const deepLink = deepLinkConversationId();
  if (deepLink) {
    await selectConversation(deepLink, false);
  } else if (conversations.value[0]) {
    await selectConversation(conversations.value[0].id, false);
  }
  openStream();
});

onBeforeUnmount(() => {
  clearTimeout(searchDebounceTimer);
  clearTimeout(markReadTimer);
  source?.close();
  source = null;
});
</script>

<template>
  <PageContainer compact>
    <PageHeader
      title="共享收件箱"
      subtitle="识别客户与业务号码、查看手机与网页同步消息、核验澄清与单客报价，并直接归入采购项目与个人提醒。"
    >
      <template v-if="featureEnabled" #actions>
        <Space :size="8">
          <label class="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--gs-fg-muted)]">
            <Switch v-model:checked="hidePreview" size="small" />
            <span>隐藏预览</span>
          </label>
          <Button :loading="loading || messagesLoading" @click="refreshInbox(false)">刷新会话</Button>
        </Space>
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
      <Alert v-if="error" :message="error" closable role="alert" show-icon type="error" @close="error = null" />

      <div class="inbox-grid @container" data-gs="inbox-shell">
        <div
          class="inbox__shell"
          :class="{
            'is-narrow-thread': narrowView === 'thread' && selected,
          }"
        >
          <!-- 左栏：工作清单 (A1) -->
          <aside class="inbox__sidebar" aria-label="会话列表">
            <div class="inbox__sidebar-head">
              <div class="flex items-center justify-between gap-2">
                <span class="inbox__sidebar-title">工作清单</span>
                <span class="inbox__count">{{ conversations.length }}</span>
              </div>
              <Input
                v-model:value="searchQuery"
                allow-clear
                size="small"
                placeholder="搜客户、公司、项目、短号"
                aria-label="搜索会话"
                @change="onSearchInput"
              />
              <Radio.Group v-model:value="activeFilter" size="small" button-style="solid" class="w-full">
                <Radio.Button value="all" class="w-1/3 text-center">全部</Radio.Button>
                <Radio.Button value="unread" class="w-1/3 text-center">未读</Radio.Button>
                <Radio.Button value="issue" class="w-1/3 text-center">异常</Radio.Button>
              </Radio.Group>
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
                    {{ initialsOf(peerDisplayTitle(conversation)) }}
                  </span>
                  <span class="inbox__conv-body">
                    <span class="inbox__conv-top">
                      <span class="inbox__conv-title-wrap">
                        <span class="inbox__conv-name" :title="peerDisplayTitle(conversation)">
                          {{ peerDisplayTitle(conversation) }}
                        </span>
                        <span v-if="conversation.peer?.unverified" class="inbox__pill inbox__pill--warn">
                          未核实
                        </span>
                      </span>
                      <span class="inbox__conv-time">{{ formatStamp(conversationTimestamp(conversation)) }}</span>
                    </span>

                    <span class="inbox__conv-sub">
                      <span v-if="peerSubLabel(conversation)" class="truncate">
                        {{ peerSubLabel(conversation) }}
                      </span>
                      <span v-if="conversation.channelDisplayName" class="inbox__conv-acct truncate">
                        号：{{ conversation.channelDisplayName }}
                      </span>
                      <span
                        v-if="conversation.connectionStatus !== 'connected'"
                        class="inbox__pill inbox__pill--warn"
                      >
                        {{ whatsappCompactStatus(conversation.connectionStatus) }}
                      </span>
                    </span>

                    <span class="inbox__conv-preview-row">
                      <span class="inbox__conv-preview">
                        <span class="inbox__dir">{{ lastMessageDirectionPrefix(conversation) }}</span>
                        <span>{{ lastMessagePreviewText(conversation) }}</span>
                      </span>
                      <span class="inbox__conv-badges">
                        <span
                          v-if="conversation.hasDeliveryIssue"
                          class="inbox__pill inbox__pill--danger"
                          title="该会话存在投递异常或结果待核"
                        >
                          异常
                        </span>
                        <Badge
                          v-if="(conversation.unreadCount ?? 0) > 0"
                          :count="conversation.unreadCount"
                          :overflow-count="99"
                        />
                      </span>
                    </span>

                    <span v-if="conversation.relatedProjects?.length" class="inbox__conv-projects">
                      <span
                        v-for="proj in conversation.relatedProjects.slice(0, 2)"
                        :key="proj.id"
                        class="inbox__proj-chip"
                        :title="proj.title"
                      >
                        {{ proj.title }}
                      </span>
                      <span v-if="conversation.relatedProjects.length > 2" class="inbox__proj-more">
                        +{{ conversation.relatedProjects.length - 2 }}
                      </span>
                    </span>
                  </span>
                </button>

                <Button
                  v-if="nextBefore"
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
                <p class="inbox__empty-title">
                  {{ searchQuery.trim() || activeFilter !== 'all' ? '未找到匹配会话' : '暂无 WhatsApp 会话' }}
                </p>
                <p class="inbox__empty-desc">
                  {{
                    searchQuery.trim() || activeFilter !== 'all'
                      ? '可清空搜索词或切换回「全部」查看。'
                      : '已连接账号收到买家消息后，会自动显示在这里。'
                  }}
                </p>
                <Button
                  v-if="searchQuery.trim() || activeFilter !== 'all'"
                  size="small"
                  @click="
                    searchQuery = '';
                    activeFilter = 'all';
                    loadConversations(false);
                  "
                >
                  重置筛选
                </Button>
              </div>
            </div>
          </aside>

          <!-- 中栏：会话消息流与输入区 (A2/A3/A4/A5) -->
          <section v-if="selected" class="inbox__main" aria-label="当前会话">
            <header class="inbox__thread-head" data-gs="inbox-thread-header">
              <div class="inbox__thread-id">
                <Button class="inbox__back-btn" size="small" @click="narrowView = 'list'">列表</Button>
                <span class="inbox__avatar inbox__avatar--head" aria-hidden="true">
                  {{ initialsOf(peerDisplayTitle(selected)) }}
                </span>
                <div class="inbox__thread-meta">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <strong class="inbox__thread-name">{{ peerDisplayTitle(selected) }}</strong>
                    <Tag v-if="selected.peer?.unverified" color="orange">未核实</Tag>
                    <span v-if="peerSubLabel(selected)" class="text-xs text-[var(--gs-fg-muted)]">
                      {{ peerSubLabel(selected) }}
                    </span>
                  </div>
                  <div class="flex flex-wrap items-center gap-2 text-xs text-[var(--gs-fg-muted)]">
                    <span v-if="selected.channelDisplayName">业务号：{{ selected.channelDisplayName }}</span>
                    <span class="gs-badge" :class="`gs-badge--${statusTone(selected.connectionStatus)}`">
                      <span
                        class="inbox__dot"
                        :class="`inbox__dot--${statusTone(selected.connectionStatus)}`"
                        aria-hidden="true"
                      />
                      {{ whatsappStatus(selected.connectionStatus) }}
                    </span>
                  </div>
                </div>
              </div>

              <div class="inbox__thread-actions">
                <Button size="small" @click="manualNoteModalOpen = true">已在手机处理</Button>
                <Button
                  size="small"
                  :type="multiSelectMode ? 'primary' : 'default'"
                  :disabled="!incomingMessages.length"
                  @click="toggleMultiSelectMode"
                >
                  {{ multiSelectMode ? '退出多选' : '多选归单' }}
                </Button>
                <Button
                  class="inbox__drawer-trigger"
                  size="small"
                  @click="narrowDrawerOpen = true"
                >
                  资料/报价/提醒
                </Button>
                <Button
                  class="inbox__thread-refresh"
                  type="text"
                  size="small"
                  :loading="messagesLoading"
                  @click="loadMessages(selected.id, { mode: 'incremental' })"
                >
                  刷新
                </Button>
              </div>
            </header>

            <Alert
              v-if="disconnected"
              banner
              message="当前 WhatsApp 通道未连接，暂时无法发送回复；你已输入的草稿与附件会保留。"
              role="status"
              type="warning"
            />

            <!-- 多选归入采购栏 (A5) -->
            <div
              v-if="multiSelectMode"
              class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--gs-border)] bg-[var(--gs-accent-soft)] px-4 py-2 text-xs"
            >
              <span>已选择 {{ multiSelectedMessageIds.length }} 条客户入站消息准备归入采购项目</span>
              <Space :size="6">
                <Button
                  size="small"
                  type="primary"
                  :disabled="!multiSelectedMessageIds.length"
                  @click="openAssignMultiMessages"
                >
                  归入采购（{{ multiSelectedMessageIds.length }}）
                </Button>
                <Button size="small" @click="toggleMultiSelectMode">取消</Button>
              </Space>
            </div>

            <!-- 消息时间线 -->
            <div class="inbox__messages-wrap">
              <div ref="messagesPaneRef" class="inbox__messages" @scroll="onMessagesScroll">
                <div v-if="messageCursor" class="inbox__older">
                  <Button size="small" :loading="loadingOlder" @click="loadOlderMessages">加载更早消息</Button>
                </div>

                <div v-if="messagesLoading && !timelineEntries.length" class="inbox__msg-skeleton">
                  <Skeleton active :paragraph="{ rows: 3 }" />
                </div>

                <template v-else-if="timelineEntries.length">
                  <template v-for="entry in timelineEntries" :key="entry.id">
                    <!-- 手工补记卡片 (A2) -->
                    <article
                      v-if="entry.kind === 'manual_note'"
                      class="inbox__manual-note"
                      data-gs="inbox-manual-note"
                    >
                      <div class="inbox__msg-meta">
                        <Tag color="gold">已在手机处理 · 手工补记</Tag>
                        <span class="inbox__msg-role">{{ entry.note.actorDisplayName }}</span>
                        <span class="inbox__msg-time">{{ formatMessageTime(entry.note.occurredAt) }}</span>
                        <Tag v-if="entry.note.reconciledMessageId" color="green">已与设备回显核对</Tag>
                      </div>
                      <p class="inbox__msg-text">{{ entry.note.summary }}</p>
                      <span class="text-[11px] text-[var(--gs-fg-muted)]">
                        人工补记记录，非 WhatsApp 平台设备回执
                      </span>
                    </article>

                    <!-- 消息气泡 -->
                    <article
                      v-else
                      class="inbox__msg"
                      :class="isOutgoingMessage(entry.message) ? 'inbox__msg--out' : 'inbox__msg--in'"
                    >
                      <div class="inbox__msg-meta">
                        <Checkbox
                          v-if="multiSelectMode && isIncomingMessage(entry.message)"
                          :checked="multiSelectedMessageIds.includes(entry.message.id)"
                          @change="(e) => toggleMessageMultiSelect(entry.message.id, Boolean(e.target.checked))"
                        />
                        <span class="inbox__msg-role">
                          {{ messageAuthorLabel(entry.message, peerDisplayTitle(selected)) }}
                        </span>
                        <Tag v-if="entry.message.origin === 'other_device'" color="cyan">手机/其他设备</Tag>
                        <span class="inbox__msg-time">{{ formatMessageTime(messageTimestamp(entry.message)) }}</span>
                        <span
                          v-if="isOutgoingMessage(entry.message) && messageDeliveryStatus(entry.message)"
                          class="inbox__msg-state"
                        >
                          {{ deliveryStatusLabel(messageDeliveryStatus(entry.message)) }}
                        </span>
                      </div>

                      <p v-if="showContent(entry.message)" class="inbox__msg-text">
                        {{ showContent(entry.message) }}
                      </p>

                      <div v-if="entry.message.contentStatus === 'unavailable'" class="inbox__msg-unavail">
                        <span>正文暂不可用，可稍后重试</span>
                        <Button type="link" size="small" @click="loadMessages(selected.id, { mode: 'incremental' })">
                          重试
                        </Button>
                      </div>

                      <!-- 正常附件与不可用附件渲染 (A3) -->
                      <ul v-if="entry.message.attachments.length" class="inbox__att-list">
                        <li v-for="att in entry.message.attachments" :key="att.id">
                          <!-- 不可用附件占位卡 -->
                          <div v-if="isAttachmentUnavailable(att)" class="inbox__missing-card">
                            <div class="flex flex-wrap items-center justify-between gap-2">
                              <span class="font-medium text-[var(--gs-warn-fg)]">
                                附件暂缺 · {{ mediaCategoryLabel(att.mediaCategory) }}
                                <span v-if="att.filename">（{{ att.filename }}）</span>
                              </span>
                              <span class="text-[11px] text-[var(--gs-fg-muted)]">
                                {{ missingAttachmentReasonLabel(att.failureCode ?? att.availabilityStatus) }}
                              </span>
                            </div>
                            <div class="flex flex-wrap items-center gap-2 pt-1">
                              <Button
                                v-if="att.retryable"
                                size="small"
                                type="primary"
                                :loading="retryingKey === `${entry.message.id}:${att.id}`"
                                @click="retryMissingAttachment(entry.message, att)"
                              >
                                重新获取
                              </Button>
                              <Button
                                v-else
                                size="small"
                                @click="fillRequestResendDraft(att.filename, att.mediaCategory)"
                              >
                                填入「请对方重发」草稿
                              </Button>
                            </div>
                          </div>

                          <!-- 图片预览 + 放大 + 下载 -->
                          <div
                            v-else-if="mediaCategoryOf(att.mimeType, att.mediaCategory) === 'image'"
                            class="grid gap-1"
                          >
                            <button
                              type="button"
                              class="inbox__img-btn"
                              :title="att.filename ?? '点击放大查看原图'"
                              @click="openImageModal(chatApi.attachmentPath(selected.id, entry.message.id, att.id), att.filename)"
                            >
                              <img
                                :src="chatApi.attachmentPath(selected.id, entry.message.id, att.id)"
                                :alt="att.filename ?? '图片'"
                                class="inbox__img"
                              />
                            </button>
                            <div class="flex flex-wrap items-center gap-2 text-[11px] text-[var(--gs-fg-muted)]">
                              <span>{{ att.filename ?? '图片' }} · {{ formatBytes(att.fileSize) }}</span>
                              <a
                                :href="chatApi.attachmentPath(selected.id, entry.message.id, att.id, { download: true })"
                                class="text-[var(--gs-accent-fg)]"
                              >
                                下载原图
                              </a>
                            </div>
                          </div>

                          <!-- 语音/音频内联播放 + 下载 -->
                          <div
                            v-else-if="mediaCategoryOf(att.mimeType, att.mediaCategory) === 'audio'"
                            class="inbox__media-card"
                          >
                            <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <span class="font-medium">{{ att.filename ?? '语音/音频消息' }}</span>
                              <span class="text-[var(--gs-fg-muted)]">{{ formatBytes(att.fileSize) }}</span>
                            </div>
                            <audio
                              controls
                              preload="metadata"
                              class="w-full max-w-[300px]"
                              :src="chatApi.attachmentPath(selected.id, entry.message.id, att.id)"
                            />
                            <a
                              :href="chatApi.attachmentPath(selected.id, entry.message.id, att.id, { download: true })"
                              class="text-[11px] text-[var(--gs-accent-fg)]"
                            >
                              下载音频
                            </a>
                          </div>

                          <!-- 视频信息 + 弹窗预览 + 下载 -->
                          <div
                            v-else-if="mediaCategoryOf(att.mimeType, att.mediaCategory) === 'video'"
                            class="inbox__media-card"
                          >
                            <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <span class="font-medium">视频 · {{ att.filename ?? '未命名视频' }}</span>
                              <span class="text-[var(--gs-fg-muted)]">{{ formatBytes(att.fileSize) }}</span>
                            </div>
                            <Space :size="8">
                              <Button
                                size="small"
                                @click="openVideoModal(chatApi.attachmentPath(selected.id, entry.message.id, att.id), att.filename)"
                              >
                                预览视频
                              </Button>
                              <a
                                :href="chatApi.attachmentPath(selected.id, entry.message.id, att.id, { download: true })"
                                class="text-xs text-[var(--gs-accent-fg)]"
                              >
                                下载
                              </a>
                            </Space>
                          </div>

                          <!-- 文档（PDF / Excel / Word / PPT / CSV / TXT / ZIP） -->
                          <div v-else class="inbox__media-card">
                            <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <span class="font-medium break-all">{{ att.filename ?? '附件文件' }}</span>
                              <span class="text-[var(--gs-fg-muted)]">
                                {{ att.mimeType || '文件' }} · {{ formatBytes(att.fileSize) }}
                              </span>
                            </div>
                            <Space :size="10">
                              <a
                                v-if="att.mimeType === 'application/pdf'"
                                :href="chatApi.attachmentPath(selected.id, entry.message.id, att.id)"
                                target="_blank"
                                rel="noopener"
                                class="text-xs text-[var(--gs-accent-fg)]"
                              >
                                预览 PDF
                              </a>
                              <a
                                :href="chatApi.attachmentPath(selected.id, entry.message.id, att.id, { download: true })"
                                class="text-xs text-[var(--gs-accent-fg)]"
                              >
                                下载文件
                              </a>
                            </Space>
                          </div>
                        </li>
                      </ul>

                      <!-- 缺失附件占位卡片 (A3: missingAttachments) -->
                      <div v-if="entry.message.missingAttachments?.length" class="grid gap-1.5 pt-1">
                        <div
                          v-for="(miss, missIdx) in entry.message.missingAttachments"
                          :key="missIdx"
                          class="inbox__missing-card"
                        >
                          <div class="flex flex-wrap items-center justify-between gap-2">
                            <span class="font-medium text-[var(--gs-warn-fg)]">
                              缺失附件 · {{ mediaCategoryLabel(miss.kind) }}
                              <span v-if="miss.filename">（{{ miss.filename }}）</span>
                            </span>
                            <span v-if="miss.byteLength" class="text-[11px] text-[var(--gs-fg-muted)]">
                              {{ formatBytes(miss.byteLength) }}
                            </span>
                          </div>
                          <div class="text-[11px] text-[var(--gs-fg-2)]">
                            原因：{{ missingAttachmentReasonLabel(miss.reason) }}
                          </div>
                          <div class="flex flex-wrap items-center gap-2 pt-1">
                            <Button
                              v-if="miss.retryable"
                              size="small"
                              type="primary"
                              :loading="retryingKey === `${entry.message.id}:missing`"
                              @click="retryMissingAttachment(entry.message)"
                            >
                              重新获取
                            </Button>
                            <Button
                              v-else
                              size="small"
                              @click="fillRequestResendDraft(miss.filename, miss.kind)"
                            >
                              填入「请对方重发」草稿
                            </Button>
                          </div>
                        </div>
                      </div>

                      <!-- 逐件投递明细（多件或存在异常时展示） -->
                      <div
                        v-if="isOutgoingMessage(entry.message) && entry.message.deliveryItems && entry.message.deliveryItems.length > 0"
                        class="grid gap-1 border-t border-[var(--gs-border)] pt-1.5 text-[11px]"
                      >
                        <div
                          v-for="item in entry.message.deliveryItems"
                          :key="item.itemIndex"
                          class="flex flex-wrap items-center justify-between gap-2"
                        >
                          <span class="truncate text-[var(--gs-fg-2)]">
                            #{{ item.itemIndex + 1 }} {{ item.filename || item.itemKind }}
                          </span>
                          <Tag :color="deliveryItemTagColor(item.status)">
                            {{ deliveryStatusLabel(item.status) }}{{ item.errorCode ? ` (${item.errorCode})` : '' }}
                          </Tag>
                        </div>
                      </div>

                      <!-- 消息操作菜单 (A4/A5) -->
                      <div class="inbox__msg-actions">
                        <template v-if="isIncomingMessage(entry.message)">
                          <button
                            type="button"
                            class="inbox__msg-act"
                            @click="quoteClientMessage(entry.message)"
                          >
                            引用并确认参数
                          </button>
                          <button
                            type="button"
                            class="inbox__msg-act"
                            @click="openAssignSingleMessage(entry.message)"
                          >
                            归入采购
                          </button>
                        </template>
                        <button
                          type="button"
                          class="inbox__msg-act"
                          @click="openReminderForMessage(entry.message)"
                        >
                          设个人提醒
                        </button>
                      </div>
                    </article>
                  </template>
                </template>

                <div v-else class="inbox__empty-chat">
                  <p class="inbox__empty-title">暂无消息记录</p>
                  <p class="inbox__empty-desc">在下方输入文字或添加附件即可回复买家。</p>
                </div>
              </div>

              <!-- 翻看历史时收到新消息浮条 (A2) -->
              <Button
                v-if="hasNewMessagesBelow"
                type="primary"
                size="small"
                class="inbox__new-pill"
                @click="scrollToLatestMessage"
              >
                有新消息 ↓
              </Button>
            </div>

            <!-- 回复输入区 (A3/A4) -->
            <div class="inbox__composer">
              <!-- 发送前新来信确认条 (A2) -->
              <Alert
                v-if="confirmSendDespiteNewIncoming"
                type="warning"
                show-icon
                message="刚收到对方新消息，确认继续发送当前草稿吗？（正文与已选附件均已保留）"
              >
                <template #action>
                  <Space :size="6">
                    <Button size="small" @click="cancelSendAndViewNew">先看新消息</Button>
                    <Button size="small" type="primary" @click="sendReply">确认继续发送</Button>
                  </Space>
                </template>
              </Alert>

              <!-- A4 结构化 409 拦截反馈与一键恢复 -->
              <div
                v-if="guardError"
                class="grid gap-2 rounded-lg border border-[var(--gs-warn)] bg-[var(--gs-warn-bg)] p-3 text-xs"
                role="alert"
                data-gs="inbox-guard-error"
              >
                <div class="flex items-start justify-between gap-2">
                  <strong class="text-[var(--gs-warn-fg)]">{{ guardError.message }}</strong>
                  <Button type="text" size="small" @click="guardError = null">关闭</Button>
                </div>
                <ul v-if="guardError.issues.length" class="m-0 grid gap-1.5 pl-4">
                  <li v-for="(issue, idx) in guardError.issues" :key="idx" class="text-[var(--gs-fg)]">
                    <mark class="rounded bg-amber-200/70 px-1 text-[var(--gs-fg)]">{{ issue.sentence }}</mark>
                    <span class="ml-1 text-[var(--gs-fg-2)]">—— {{ issue.message }}</span>
                  </li>
                </ul>
                <div v-if="guardError.recoveryActions.length" class="flex flex-wrap items-center gap-1.5 pt-1">
                  <Button
                    v-for="act in guardError.recoveryActions"
                    :key="act"
                    size="small"
                    :type="act === 'sync_quote_attachments' || act === 'attach_quote' ? 'primary' : 'default'"
                    @click="executeRecoveryAction(act)"
                  >
                    {{ recoveryActionLabel(act) }}
                  </Button>
                </div>
              </div>

              <!-- 逐件发送结果与未知结果防重发警示 (A3) -->
              <div
                v-if="command"
                class="grid gap-1.5 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-2.5 text-xs"
                role="status"
                data-gs="inbox-command-status"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <Space :size="6">
                    <span>发送状态：</span>
                    <Tag :color="deliveryItemTagColor(command.deliveryStatus || command.status)">
                      {{ deliveryStatusLabel(command.deliveryStatus || command.status) }}
                    </Tag>
                    <span v-if="command.errorCode" class="text-[var(--gs-danger-fg)]">{{ command.errorCode }}</span>
                  </Space>
                  <Button type="text" size="small" @click="command = null">收起</Button>
                </div>
                <Alert
                  v-if="sendUncertainOrPartial"
                  type="warning"
                  show-icon
                  message="部分或全部发送结果待核实，请先查看手机或等待回执，切勿整包重发。"
                />
                <div v-if="command.deliveryItems?.length" class="grid gap-1">
                  <div
                    v-for="item in command.deliveryItems"
                    :key="item.itemIndex"
                    class="flex flex-wrap items-center justify-between gap-2 rounded bg-[var(--gs-surface)] px-2 py-1"
                  >
                    <span class="truncate">#{{ item.itemIndex + 1 }} · {{ item.filename || item.itemKind }}</span>
                    <Space :size="4">
                      <Tag :color="deliveryItemTagColor(item.status)">{{ deliveryStatusLabel(item.status) }}</Tag>
                      <span v-if="item.errorCode" class="text-[var(--gs-danger-fg)]">{{ item.errorCode }}</span>
                    </Space>
                  </div>
                </div>
              </div>

              <!-- 已引用的客户原话条 (A4) -->
              <div
                v-if="quotedSourceMessage"
                class="flex items-center justify-between gap-2 rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-2.5 py-1.5 text-xs"
              >
                <span class="truncate text-[var(--gs-fg-2)]">
                  <strong>引用原话：</strong>{{ (quotedSourceMessage.content ?? '').slice(0, 120) || '[附件消息]' }}
                </span>
                <Button type="link" size="small" @click="clearQuotedSource">移除引用</Button>
              </div>

              <!-- 已绑定的单客报价条 (A4) -->
              <div
                v-if="boundQuote"
                class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--gs-accent-soft-border)] bg-[var(--gs-accent-soft)] px-2.5 py-1.5 text-xs"
              >
                <div class="flex flex-wrap items-center gap-2">
                  <strong>单客报价 v{{ boundQuote.revision }}</strong>
                  <Tag :color="quoteStatusMeta(boundQuote.status, boundQuote.expired).color">
                    {{ quoteStatusMeta(boundQuote.status, boundQuote.expired).label }}
                  </Tag>
                  <span>
                    {{ boundQuote.currency }} {{ boundQuote.priceTerms.unitPrice }} · {{ boundQuote.incoterm }}
                    {{ boundQuote.namedPlace }}
                  </span>
                  <Checkbox
                    v-if="boundQuote.attachments.length"
                    v-model:checked="useQuoteAttachments"
                    @change="
                      () => {
                        if (useQuoteAttachments) selectedFiles = [];
                      }
                    "
                  >
                    自动附带报价专属附件（{{ boundQuote.attachments.length }} 件）
                  </Checkbox>
                </div>
                <Button type="link" size="small" @click="clearBoundQuote">取消关联</Button>
              </div>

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
                ref="textareaRef"
                v-model:value="replyText"
                :auto-size="{ minRows: 2, maxRows: 5 }"
                :disabled="disconnected || sending"
                :maxlength="20000"
                class="inbox__textarea"
                placeholder="输入回复内容（Ctrl + Enter 快速发送；澄清问句或引用客户原话可直接确认参数）"
                @keydown="handleComposerKeydown"
              />

              <!-- A3 选件清单：已加入 + 未加入及原因 -->
              <div
                v-if="selectedFiles.length || rejectedFiles.length"
                class="grid gap-2 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-2.5 text-xs"
                data-gs="inbox-attachment-manifest"
              >
                <div v-if="selectedFiles.length" class="grid gap-1.5">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <span class="font-medium text-[var(--gs-fg)]">
                      已加入发送清单（{{ selectedFiles.length }} / {{ CHAT_MAX_ATTACHMENTS }} 件 ·
                      {{ formatBytes(totalSelectedBytes) }} / 20 MiB）
                    </span>
                    <div class="w-28">
                      <Progress :percent="totalBytesPercent" size="small" :show-info="false" />
                    </div>
                  </div>
                  <div class="grid gap-1">
                    <div
                      v-for="file in selectedFiles"
                      :key="file.id"
                      class="flex items-center justify-between gap-2 rounded bg-[var(--gs-surface)] px-2 py-1"
                    >
                      <span class="min-w-0 truncate">
                        <strong>{{ file.filename }}</strong>
                        <span class="ml-1.5 text-[var(--gs-fg-muted)]">
                          {{ mediaCategoryLabel(file.category) }} · {{ formatBytes(file.size) }}
                        </span>
                      </span>
                      <Button
                        type="link"
                        size="small"
                        danger
                        :disabled="sending"
                        @click="removeSelectedFile(file.id)"
                      >
                        移除
                      </Button>
                    </div>
                  </div>
                </div>

                <div
                  v-if="rejectedFiles.length"
                  class="grid gap-1 rounded-md border border-[var(--gs-danger)]/30 bg-[var(--gs-danger-bg)] p-2"
                >
                  <div class="flex items-center justify-between gap-2">
                    <strong class="text-[var(--gs-danger-fg)]">未加入清单（{{ rejectedFiles.length }} 件）</strong>
                    <Button type="link" size="small" @click="clearRejectedFiles">清空提示</Button>
                  </div>
                  <div
                    v-for="rej in rejectedFiles"
                    :key="rej.id"
                    class="flex flex-wrap items-center justify-between gap-1 text-[var(--gs-danger-fg)]"
                  >
                    <span class="truncate">{{ rej.filename }}（{{ formatBytes(rej.size) }}）</span>
                    <span>原因：{{ rej.reason }}</span>
                  </div>
                </div>
              </div>

              <div class="inbox__composer-bar">
                <div class="inbox__composer-left">
                  <input
                    ref="fileInputRef"
                    class="inbox__file-input"
                    type="file"
                    multiple
                    :accept="CHAT_FILE_ACCEPT"
                    :disabled="disconnected || sending || Boolean(boundQuote && useQuoteAttachments)"
                    @change="onFilesSelected"
                  />
                  <Button
                    size="small"
                    :disabled="disconnected || sending || Boolean(boundQuote && useQuoteAttachments)"
                    @click="triggerFilePick"
                  >
                    添加附件（{{ selectedFiles.length }}/{{ CHAT_MAX_ATTACHMENTS }}）
                  </Button>
                  <Button
                    size="small"
                    @click="
                      rightTab = 'quotes';
                      narrowDrawerOpen = true;
                    "
                  >
                    单客报价
                  </Button>
                </div>

                <div class="inbox__composer-right">
                  <span class="inbox__shortcut">Ctrl+Enter 发送</span>
                  <Button
                    type="primary"
                    :disabled="sendDisabled || sendUncertainOrPartial"
                    :loading="sending"
                    data-gs="inbox-send-btn"
                    @click="attemptSend"
                  >
                    {{ sending ? '发送中…' : sendUncertainOrPartial ? '待核回执（禁整包重发）' : '发送回复' }}
                  </Button>
                </div>
              </div>
            </div>
          </section>

          <section v-else class="inbox__main inbox__main--empty">
            <div class="inbox__empty-chat">
              <p class="inbox__empty-title">选择左侧会话开始沟通</p>
              <p class="inbox__empty-desc">
                选中任意 WhatsApp 对话即可查看手机与网页消息、发送授权报价并管理个人跟进提醒。
              </p>
            </div>
          </section>

          <!-- 右栏：客户/采购、单客报价、我的提醒 (A1/A4/A5) -->
          <aside v-if="selected" class="inbox__right" aria-label="客户资料、单客报价与个人提醒">
            <Tabs v-model:activeKey="rightTab" size="small" class="inbox__right-tabs">
              <Tabs.TabPane key="customer" tab="客户与采购">
                <div class="grid gap-3">
                  <div class="grid gap-1 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface)] p-3 text-xs">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <strong class="text-sm text-[var(--gs-fg)]">{{ peerDisplayTitle(selected) }}</strong>
                      <Tag v-if="selected.peer?.unverified" color="orange">未核实</Tag>
                    </div>
                    <div v-if="selected.peer?.companyName" class="text-[var(--gs-fg-2)]">
                      公司：{{ selected.peer.companyName }}
                    </div>
                    <div v-if="selected.peer?.maskedIdentifier" class="text-[var(--gs-fg-muted)]">
                      对端标识：{{ selected.peer.maskedIdentifier }}
                    </div>
                    <div v-if="selected.peer?.stableShortCode" class="text-[var(--gs-fg-muted)]">
                      短号：{{ selected.peer.stableShortCode }}
                    </div>
                    <div v-if="selected.channelDisplayName" class="text-[var(--gs-fg-muted)]">
                      我方业务号：{{ selected.channelDisplayName }}
                    </div>
                  </div>

                  <div class="rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface)] p-3">
                    <InboxBuyerLead
                      :key="selected.id"
                      :conversation-id="selected.id"
                      @updated="refreshSelectedConversationHeader"
                    />
                  </div>

                  <div class="grid gap-2 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface)] p-3">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <strong class="text-xs">关联采购项目</strong>
                      <Space :size="4">
                        <Button
                          size="small"
                          type="primary"
                          :disabled="!incomingMessages.length"
                          @click="
                            assignInitialMessageIds = incomingMessages.length
                              ? [incomingMessages[incomingMessages.length - 1]!.id]
                              : [];
                            assignModalOpen = true;
                          "
                        >
                          一步归单
                        </Button>
                      </Space>
                    </div>

                    <div v-if="selected.relatedProjects?.length" class="grid gap-1.5">
                      <div
                        v-for="proj in selected.relatedProjects"
                        :key="proj.id"
                        class="flex flex-wrap items-center justify-between gap-1 rounded bg-[var(--gs-surface-2)] px-2 py-1.5 text-xs"
                      >
                        <span class="font-medium text-[var(--gs-fg)]">{{ proj.title }}</span>
                        <Space :size="4">
                          <Tag>{{ purchaseLabel(proj.state) }}</Tag>
                          <span v-if="proj.buyerName" class="text-[var(--gs-fg-muted)]">{{ proj.buyerName }}</span>
                        </Space>
                      </div>
                    </div>
                    <p v-else class="m-0 text-xs text-[var(--gs-fg-muted)]">
                      暂未关联采购项目，可在入站消息上点击「归入采购」一步归单。
                    </p>

                    <div data-gs="inbox-purchase-entry">
                      <PurchasePanel
                        ref="purchasePanelRef"
                        :key="selected.id"
                        button-size="small"
                        :conversation-id="selected.id"
                        :chat="{ conversationId: selected.id, messages: incomingMessages }"
                        @updated="
                          refreshSelectedConversationHeader();
                          quotesPanelRef?.refresh();
                        "
                      />
                    </div>
                  </div>
                </div>
              </Tabs.TabPane>

              <Tabs.TabPane key="quotes" tab="单客报价">
                <InboxQuotesPanel
                  ref="quotesPanelRef"
                  :conversation="selected"
                  :active-quote-version-id="boundQuote?.id ?? null"
                  @use-quote="handleUseQuote"
                  @updated="
                    refreshSelectedConversationHeader();
                    purchasePanelRef?.load();
                  "
                  @reminder-created="remindersPanelRef?.refresh()"
                />
              </Tabs.TabPane>

              <Tabs.TabPane key="reminders" tab="我的提醒">
                <InboxRemindersPanel
                  ref="remindersPanelRef"
                  :conversation-id="selected.id"
                  @open-conversation="(cid) => selectConversation(cid)"
                />
              </Tabs.TabPane>
            </Tabs>
          </aside>
        </div>
      </div>

      <!-- 窄屏右侧资料抽屉 -->
      <Drawer
        v-if="selected"
        v-model:open="narrowDrawerOpen"
        title="客户资料、单客报价与个人提醒"
        :width="420"
        destroy-on-close
      >
        <Tabs v-model:activeKey="rightTab" size="small">
          <Tabs.TabPane key="customer" tab="客户与采购">
            <div class="grid gap-3">
              <div class="rounded-lg border border-[var(--gs-border)] p-3">
                <InboxBuyerLead
                  :key="`drawer-${selected.id}`"
                  :conversation-id="selected.id"
                  @updated="refreshSelectedConversationHeader"
                />
              </div>
              <PurchasePanel
                :key="`drawer-purchase-${selected.id}`"
                button-size="small"
                :conversation-id="selected.id"
                :chat="{ conversationId: selected.id, messages: incomingMessages }"
                @updated="refreshSelectedConversationHeader()"
              />
            </div>
          </Tabs.TabPane>
          <Tabs.TabPane key="quotes" tab="单客报价">
            <InboxQuotesPanel
              :conversation="selected"
              :active-quote-version-id="boundQuote?.id ?? null"
              @use-quote="handleUseQuote"
              @updated="refreshSelectedConversationHeader()"
            />
          </Tabs.TabPane>
          <Tabs.TabPane key="reminders" tab="我的提醒">
            <InboxRemindersPanel
              :conversation-id="selected.id"
              @open-conversation="
                (cid) => {
                  narrowDrawerOpen = false;
                  selectConversation(cid);
                }
              "
            />
          </Tabs.TabPane>
        </Tabs>
      </Drawer>

      <!-- 手工补记弹窗 (A2) -->
      <InboxManualNoteModal
        v-if="selected"
        v-model:open="manualNoteModalOpen"
        :conversation-id="selected.id"
        @created="handleManualNoteCreated"
      />

      <!-- 一步归入采购弹窗 (A5) -->
      <InboxAssignPurchaseModal
        v-if="selected"
        v-model:open="assignModalOpen"
        :conversation="selected"
        :incoming-messages="incomingMessages"
        :initial-message-ids="assignInitialMessageIds"
        @assigned="handlePurchaseAssigned"
      />

      <!-- 图片放大预览弹窗 (A3) -->
      <Modal
        :open="Boolean(imagePreviewUrl)"
        :title="imagePreviewName"
        :footer="null"
        :width="760"
        @cancel="imagePreviewUrl = null"
      >
        <div v-if="imagePreviewUrl" class="flex flex-col items-center gap-3 pt-2">
          <img :src="imagePreviewUrl" :alt="imagePreviewName" class="max-h-[70vh] max-w-full rounded object-contain" />
          <a :href="`${imagePreviewUrl}?download=1`" class="text-sm text-[var(--gs-accent-fg)]">下载原图</a>
        </div>
      </Modal>

      <!-- 视频预览弹窗 (A3) -->
      <Modal
        :open="Boolean(videoPreviewUrl)"
        :title="videoPreviewName"
        :footer="null"
        :width="760"
        destroy-on-close
        @cancel="videoPreviewUrl = null"
      >
        <div v-if="videoPreviewUrl" class="flex flex-col items-center gap-3 pt-2">
          <video :src="videoPreviewUrl" controls class="max-h-[70vh] max-w-full rounded" />
          <a :href="`${videoPreviewUrl}?download=1`" class="text-sm text-[var(--gs-accent-fg)]">下载视频</a>
        </div>
      </Modal>
    </template>

    <section v-else class="inbox__disabled" data-gs="inbox-disabled">
      <p class="inbox__empty-title">当前工作空间尚未开通个人 WhatsApp 试点</p>
      <p class="inbox__empty-desc">开通并绑定 WhatsApp 账号后，可在此统一收发买家消息、管理报价并设个人跟进提醒。</p>
    </section>
  </PageContainer>
</template>

<style scoped>
.inbox-grid {
  width: 100%;
  min-width: 0;
}

.inbox__shell {
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr) 330px;
  height: clamp(580px, calc(100vh - 210px), 840px);
  border: 1px solid var(--gs-border);
  border-radius: var(--gs-radius-10);
  background: var(--gs-surface);
  box-shadow: var(--gs-shadow-card);
  overflow: hidden;
}

/* 左栏：工作清单 */
.inbox__sidebar {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--gs-border);
  background: var(--gs-bg-soft);
}

.inbox__sidebar-head {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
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
  gap: 3px;
}

.inbox__conv-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.inbox__conv-title-wrap {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.inbox__conv-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}

.inbox__conv-time {
  flex-shrink: 0;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--gs-fg-muted);
}

.inbox__conv-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--gs-fg-muted);
  min-width: 0;
}

.inbox__conv-acct {
  color: var(--gs-fg-subtle);
}

.inbox__conv-preview-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.inbox__conv-preview {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--gs-fg-2);
}

.inbox__dir {
  color: var(--gs-fg-muted);
  font-weight: 500;
}

.inbox__conv-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.inbox__pill {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  height: 17px;
  border-radius: var(--gs-radius-pill);
  font-size: 10.5px;
  font-weight: 500;
  flex-shrink: 0;
}

.inbox__pill--warn {
  background: var(--gs-warn-bg);
  color: var(--gs-warn-fg);
}

.inbox__pill--danger {
  background: var(--gs-danger-bg);
  color: var(--gs-danger-fg);
}

.inbox__conv-projects {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 2px;
}

.inbox__proj-chip {
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface-2);
  font-size: 10.5px;
  color: var(--gs-fg-2);
}

.inbox__proj-more {
  font-size: 10.5px;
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

/* 中栏：消息区 */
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
  gap: 10px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--gs-border);
  background: var(--gs-surface);
  flex-wrap: wrap;
}

.inbox__thread-id {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.inbox__thread-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.inbox__thread-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--gs-fg);
}

.inbox__thread-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.inbox__back-btn,
.inbox__drawer-trigger {
  display: none;
}

.inbox__messages-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.inbox__messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  background: var(--gs-surface-3);
  scrollbar-width: thin;
}

.inbox__new-pill {
  position: absolute;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  box-shadow: var(--gs-shadow-float);
}

.inbox__older {
  display: flex;
  justify-content: center;
}

.inbox__msg-skeleton {
  max-width: 420px;
  padding: 12px;
}

.inbox__manual-note {
  align-self: center;
  width: min(520px, 92%);
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px dashed var(--gs-warn);
  background: var(--gs-warn-bg);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.inbox__msg {
  max-width: min(560px, 84%);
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
  gap: 6px;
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
  font-size: 13.5px;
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
  font-size: 12px;
}

.inbox__att-list {
  list-style: none;
  margin: 2px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.inbox__img-btn {
  padding: 0;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  overflow: hidden;
  background: var(--gs-surface);
  cursor: pointer;
  display: inline-block;
  width: fit-content;
}

.inbox__img {
  display: block;
  max-width: min(260px, 100%);
  max-height: 200px;
  object-fit: cover;
}

.inbox__media-card {
  display: grid;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--gs-border);
  background: var(--gs-surface);
}

.inbox__missing-card {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px dashed var(--gs-warn);
  background: var(--gs-warn-bg);
  font-size: 12px;
}

.inbox__msg-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 2px;
}

.inbox__msg-act {
  border: 0;
  background: transparent;
  padding: 0;
  font-size: 11.5px;
  color: var(--gs-fg-muted);
  cursor: pointer;
}

.inbox__msg-act:hover {
  color: var(--gs-accent-fg);
  text-decoration: underline;
}

/* 输入区 */
.inbox__composer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  border-top: 1px solid var(--gs-border);
  background: var(--gs-surface);
}

.inbox__textarea {
  font-size: 13.5px;
  line-height: 1.5;
  border-radius: var(--gs-radius-8);
}

.inbox__composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.inbox__composer-left,
.inbox__composer-right {
  display: flex;
  align-items: center;
  gap: 8px;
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

.inbox__shortcut {
  font-size: 11.5px;
  color: var(--gs-fg-muted);
}

/* 右栏：客户/采购/报价/提醒 */
.inbox__right {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-left: 1px solid var(--gs-border);
  background: var(--gs-bg-soft);
  padding: 6px 12px 12px;
  overflow-y: auto;
  scrollbar-width: thin;
}

.inbox__right-tabs {
  min-width: 0;
}

/* 空态 */
.inbox__empty-side,
.inbox__empty-chat {
  margin: auto;
  padding: 24px 16px;
  text-align: center;
  max-width: 320px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}

.inbox__empty-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--gs-fg);
}

.inbox__empty-desc {
  margin: 0;
  font-size: 12.5px;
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

/* 容器响应式断点 */
@container (max-width: 1120px) {
  .inbox__shell {
    grid-template-columns: 260px minmax(0, 1fr);
  }

  .inbox__right {
    display: none;
  }

  .inbox__drawer-trigger {
    display: inline-flex;
  }
}

@container (max-width: 760px) {
  .inbox__shell {
    grid-template-columns: minmax(0, 1fr);
    height: clamp(540px, calc(100vh - 190px), 800px);
  }

  .inbox__shell:not(.is-narrow-thread) .inbox__main {
    display: none;
  }

  .inbox__shell.is-narrow-thread .inbox__sidebar {
    display: none;
  }

  .inbox__back-btn {
    display: inline-flex;
  }

  .inbox__shortcut {
    display: none;
  }
}
</style>
