<script setup lang="ts">
import { computed, provide, onDeactivated, reactive, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ChevronLeft, PanelLeft, RotateCw, Settings } from '@vben/icons';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import OutreachBatches from '../outreach/index.vue';
import OutreachReplies from '../outreach/replies.vue';
import { type InboxEdit, inboxEdits, inboxMailCapabilities, inboxReplyRefresh, useMailCapabilities } from '../outreach/communication';
import InboxChannelIcon from './inbox-channel-icon.vue';
import InboxLetter from './inbox-letter.vue';
import InboxMailDetails from './inbox-mail-details.vue';
import InboxMailPanel from './inbox-mail-panel.vue';
import { canStartMailReply, conversationRows, mailItems, mailEvent, type InboxMail, type ReplyAccess } from './inbox-mail';
import { useRoute, useRouter } from 'vue-router';
import { useElementSize, usePreferredReducedMotion } from '@vueuse/core';
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Drawer,
  Input,
  Modal,
  Progress,
  Skeleton,
  Space,
  Tabs,
  Tag,
  Tooltip,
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
import { feedback } from '#/feedback';
import { copyText } from '#/utils/clipboard';
import { $t } from '#/locales';
import { useInboxCommunication } from './inbox-communication';
import CommunicationMessage from './inbox-communication-message.vue';
import ReviewedDraftPicker from '#/views/outreach/reviewed-draft-picker.vue';
import PurchasePanel from '#/views/purchases/PurchasePanel.vue';
import { label as purchaseLabel } from '#/views/purchases/labels';

import InboxAssignPurchaseModal from './inbox-assign-purchase-modal.vue';
import InboxBuyerLead from './inbox-buyer-lead.vue';
import {
  bubbleDeliveryVisualState,
  buildTimeline,
  calendarDayKey,
  CHAT_FILE_ACCEPT,
  CHAT_MAX_ATTACHMENTS,
  CHAT_MAX_TOTAL_BYTES,
  deliveryItemTagColor,
  deliveryStatusLabel,
  evaluateAttachmentsAppend,
  formatBubbleClock,
  formatBytes,
  formatDateDivider,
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
  messageTimestamp,
  missingAttachmentReasonLabel,
  peerCompanyLabel,
  peerDisplayTitle,
  peerSubLabel,
  quoteStatusMeta,
  recoveryActionLabel,
  shouldShowBubbleDeliveryItems,
  type BubbleDeliveryVisualState,
  type PendingChatAttachment,
  type RejectedChatAttachment,
  type TimelineEntry,
} from './inbox-helpers';
import InboxMailPause from './inbox-mail-pause.vue';
import InboxCommitment from './inbox-commitment.vue';
import InboxManualNoteModal from './inbox-manual-note-modal.vue';
import InboxQuotesPanel from './inbox-quotes-panel.vue';
import InboxRemindersPanel from './inbox-reminders-panel.vue';

defineOptions({ name: 'ChannelsInbox' });

const reducedMotion = usePreferredReducedMotion();
const route = useRoute();
const router = useRouter();

// Conversation list & filter state (A1)
const conversations = ref<ChatConversationView[]>([]);
const nextBefore = ref<null | string>(null);
const searchQuery = ref('');
const conversationFilters = [
  { key: 'all', label: '全部' },
  { key: 'unread', label: '未读' },
  { key: 'awaiting', label: '待回复', hint: '客户有新来信，我方尚未提交回复。已读和个人提醒单独记录。' },
  { key: 'issue', label: '异常' },
] as const satisfies ReadonlyArray<{ key: ChatConversationFilter; label: string; hint?: string }>;

const activeFilter = ref<ChatConversationFilter>('all');
const loading = ref(false);
const refreshingAll = ref(false);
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
let messageRequestVersion = 0;
let historyVersion = 0;
let refreshAfterInitial = false;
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

// Collapsible panels & narrow screen controls
function readStoredFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeStoredFlag(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    /* storage disabled */
  }
}

const inboxGrid = ref<HTMLElement | null>(null);
const leftCollapsed = ref(readStoredFlag('gainos:inbox:left-collapsed'));
const rightCollapsed = ref(readStoredFlag('gainos:inbox:right-collapsed'));
const rightTab = ref<'customer' | 'quotes' | 'reminders'>('customer');
const narrowDrawerOpen = ref(false);
const narrowView = ref<'list' | 'thread'>('list');
const { width: inboxWidth } = useElementSize(inboxGrid);
// Match the container breakpoint. A hidden thread must not continue a pending send.
const threadVisible = computed(() => inboxWidth.value >= 761 || narrowView.value === 'thread');

function toggleLeftSidebar() {
  leftCollapsed.value = !leftCollapsed.value;
  writeStoredFlag('gainos:inbox:left-collapsed', leftCollapsed.value);
}

function toggleRightPanel() {
  rightCollapsed.value = !rightCollapsed.value;
  writeStoredFlag('gainos:inbox:right-collapsed', rightCollapsed.value);
}

function openRightTab(tab: 'customer' | 'quotes' | 'reminders', allowNarrowDrawer = false) {
  rightTab.value = tab;
  if (rightCollapsed.value) {
    rightCollapsed.value = false;
    writeStoredFlag('gainos:inbox:right-collapsed', false);
  }
  if (allowNarrowDrawer && inboxGrid.value && inboxGrid.value.clientWidth < 1121) {
    narrowDrawerOpen.value = true;
  }
}

const totalUnreadCount = computed(() =>
  conversations.value.reduce((sum, conv) => sum + (conv.unreadCount ?? 0), 0),
);

// Failed outgoing message retry overrides (turns failed × into pending -> ✓ upon success)
const retryingMessageId = ref<string | null>(null);
const retriedVisualState = ref<Record<string, 'pending' | 'sent' | 'warning'>>({});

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

const { isAdmin, role, loaded: accessLoaded, can, ensureLoaded } = useWorkspaceAccess();
const localMailEdits = new Map<string, InboxEdit>();
provide(inboxEdits, localMailEdits);
const replyRefresh = ref(0);
provide(inboxReplyRefresh, replyRefresh);
const mailPanel = ref<InstanceType<typeof InboxMailPanel>>();
const retryAccess = ref(0);
const checkingRole = ref(false);
const mailCapabilities = useMailCapabilities(reviewed.identity, retryAccess);
provide(inboxMailCapabilities, mailCapabilities);
const attachedFiles = computed(() => messages.value.flatMap(m =>
  (m.attachments ?? []).filter(a => a.availabilityStatus === 'available').map(a => ({ file: a, message: m }))));
const replyAccess = computed<ReplyAccess>(() => {
  if (role.value === 'member') return 'readOnly';
  if (!accessLoaded.value || checkingRole.value || mailCapabilities.value.checking) return 'checking';
  if (!isAdmin.value || mailCapabilities.value.unavailable) return 'error';
  return mailCapabilities.value.manualReply ? 'ready' : 'disabled';
});
const canReply = computed(() => replyAccess.value === 'ready');
async function recheckMailAccess() {
  if (replyAccess.value !== 'error' && replyAccess.value !== 'disabled') return;
  checkingRole.value = true;
  const check = ++retryAccess.value;
  try {
    await ensureLoaded(true);
  } finally {
    if (check === retryAccess.value) checkingRole.value = false;
  }
}
const outbox = ref<InstanceType<typeof OutreachBatches>>();
const replies = ref<InstanceType<typeof OutreachReplies>>();
const headerHost = ref<HTMLElement | null>(null);
const channelTabs = [
  { key: 'all', label: '全部会话' },
  { key: 'email', label: '邮件' },
  { key: 'whatsapp', label: 'WhatsApp' },
  { key: 'batches', label: '邮件发件箱' },
];
const channel = computed(() => String(route.query.tab || 'all'));
const showChat = computed(() => !['email', 'batches', 'replies'].includes(channel.value));
const showMail = computed(() => !['whatsapp', 'batches', 'replies'].includes(channel.value));
const mailSelection = ref('');
const chatListReady = ref(false);
const mailDrawerOpen = ref(false);
// WhatsApp search cannot match email subjects. Keep the unfiltered page's confirmed
// links while searching, scoped to the active identity and updated by fresh responses.
const unfilteredChats = ref<ChatConversationView[]>([]);
const searchableChats = computed(() => {
  const byId = new Map(unfilteredChats.value.map(chat => [chat.id, chat]));
  for (const chat of conversations.value) byId.set(chat.id, chat);
  if (selected.value) byId.set(selected.value.id, selected.value);
  return [...byId.values()];
});
const replyTarget = ref('');
const writingMail = ref(false);
const mail = computed(() => mailItems(replies.value?.rows ?? [], replies.value?.inboundSectionRef?.feedRows ?? []));
const mailError = computed(() => replies.value?.error?.title || replies.value?.inboundSectionRef?.error?.title);
const matchedChat = computed(() => {
  const lead = singleMail.value?.lead;
  if (!lead) return;
  const matches = searchableChats.value.filter(c => c.qualifiedLeadId === lead);
  return matches.length === 1 ? matches[0] : undefined;
});
const visibleMail = computed(() => {
  if (!showMail.value) return [];
  const query = searchQuery.value.trim().toLowerCase();
  return mail.value.filter(m => (activeFilter.value === 'all' || (activeFilter.value === 'issue' && m.event !== 'REPLY'))
    && [m.name, m.sender, m.subject, m.text].join(' ').toLowerCase().includes(query));
});
const rows = computed(() => {
  if (!showChat.value || !featureEnabled.value) return conversationRows([], visibleMail.value);
  const includeMatches = showMail.value && activeFilter.value === 'all' && !!searchQuery.value.trim();
  const chats = includeMatches ? searchableChats.value : conversations.value;
  const results = conversationRows(chats, visibleMail.value, includeMatches);
  if (!includeMatches) return results;
  const found = new Set(conversations.value.map(chat => chat.id));
  return results.filter(row => row.mail || (row.chat && found.has(row.chat.id)));
});
// A shared name and even the same company can correspond to different contacts.
const conversationLabels = computed(() => {
  // Include chats matched by mail subject even when WhatsApp search omitted them.
  const visibleChats = rows.value.flatMap(row => row.chat ? [row.chat] : []);
  const duplicates = new Map<string, number>();
  const key = (row: ChatConversationView) => peerDisplayTitle(row).trim().toLowerCase();
  for (const row of visibleChats) duplicates.set(key(row), (duplicates.get(key(row)) ?? 0) + 1);
  return new Map(visibleChats.map((row) => {
    const code = row.peer?.stableShortCode?.trim();
    const sub = peerSubLabel(row);
    const distinguish = (duplicates.get(key(row)) ?? 0) > 1 && code && code !== sub && code !== peerDisplayTitle(row);
    return [row.id, distinguish ? [code, sub].filter(Boolean).join(' · ') : sub];
  }));
});

const singleMail = computed(() => {
  if (!showMail.value) return;
  const direct = rows.value.find(row => !row.chat && row.id === mailSelection.value);
  if (direct) return direct.mail;
  // First paint must not depend on which channel finishes first.
  if (!replies.value || replies.value.loading || replies.value.inboundSectionRef?.loading) return;
  // Never load an unrelated draft while a WhatsApp deep link is resolving.
  if (!showChat.value || !featureEnabled.value ||
      (chatListReady.value && !selected.value && !deepLinkConversationId() && !conversations.value.length)) {
    return rows.value.find(row => !row.chat)?.mail;
  }
});
// A background refresh must not move an open editor to a newer message.
watch(() => singleMail.value?.id, id => {
  if (id && !mailSelection.value) mailSelection.value = id;
  mailDrawerOpen.value = false;
});
// A previously standalone mail may acquire a visible chat after clearing a filter.
watch(rows, items => {
  const id = mailSelection.value;
  if (!id || items.some(row => row.id === id)) return;
  mailSelection.value = '';
  const lead = visibleMail.value.find(item => item.id === id)?.lead;
  if (!lead) return;
  const linked = items.filter(row => row.chat?.qualifiedLeadId === lead);
  if (linked.length === 1 && linked[0]?.chat) pickChat(linked[0].chat.id);
});
const activeChat = computed(() => showChat.value && !singleMail.value && !!selected.value);
const relatedMail = computed(() => {
  const lead = selected.value?.qualifiedLeadId;
  if (!showMail.value || !lead || searchableChats.value.some(c => c.id !== selectedId.value && c.qualifiedLeadId === lead)) return [];
  return mail.value.filter(m => m.lead === lead);
});
const replyMail = computed(() => relatedMail.value.find(m => m.id === replyTarget.value && m.reply && m.event === 'REPLY'));
const recentReply = computed(() => {
  const recent = relatedMail.value.find(m => m.reply && m.event === 'REPLY');
  return recent && canStartMailReply(recent) ? recent : undefined;
});
const mailModeTarget = computed(() => replyMail.value ?? recentReply.value);
const mailMode = computed(() => writingMail.value && !!replyMail.value && canReply.value);

function openMatchedChat() {
  const chat = matchedChat.value;
  if (!chat) return;
  mailDrawerOpen.value = false;
  mailSelection.value = '';
  void router.replace({ path: '/inbox', query: { conversationId: chat.id } });
}
function openLetter(item: InboxMail) {
  if (item.reply) void replies.value?.openReply(item.reply);
  else if (item.inbound) void replies.value?.inboundSectionRef?.openThread(item.inbound.id);
}
async function replyByMail(item: InboxMail) {
  if (!canReply.value) return;
  if (!singleMail.value) {
    replyTarget.value = item.id;
    writingMail.value = true;
  }
  await nextTick();
  if (singleMail.value?.id === item.id || (mailMode.value && replyMail.value?.id === item.id)) {
    mailPanel.value?.focusReply();
  }
}
function pickMail(item: InboxMail) {
  narrowView.value = 'thread';
  mailSelection.value = item.id;
  if (deepLinkConversationId()) void router.replace({ path: '/inbox', query: { ...route.query, conversationId: undefined } });
}
function pickChat(id: string) {
  mailSelection.value = '';
  writingMail.value = false;
  void selectConversation(id);
}
async function goTab(tab: string) {
  if (tab === channel.value) return;
  await router.replace({ path: '/inbox', query: {
    tab: tab === 'all' ? undefined : tab,
    conversationId: ['all', 'whatsapp'].includes(tab) && selected.value ? selected.value.id : undefined,
  } });
}
async function openOutbox(action: 'openCompose' | 'openSettings') {
  await goTab('batches');
  await nextTick();
  outbox.value?.[action]();
}
async function refreshWorkspace() {
  if (channel.value === 'batches') return outbox.value?.refresh();
  if (showChat.value && featureEnabled.value) void refreshAllWorkspace();
  if (channel.value === 'replies' || showMail.value) {
    const current = replies.value;
    if (!current || current.syncing || current.loading) return;
    await current.refreshInbox();
    if (current === replies.value) replyRefresh.value++;
  }
}

const assistance = reactive(useInboxCommunication(
  reviewed.identity, selectedId, messages, replyText, sending,
));
const commitmentTarget = ref<{ id: string; version: string; source: string } | null>(null);
const commitmentVisible = computed(() => {
  const target = commitmentTarget.value;
  if (!target || !assistance.available || !selectedId.value) return false;
  return messages.value.some(m => m.id === target.id && m.commitmentVersion === target.version && m.content === target.source);
});
function openCommitment(message: ChatMessageView) {
  if (!assistance.available || !message.commitmentVersion || !message.content?.trim()) return;
  commitmentTarget.value = { id: message.id, version: message.commitmentVersion, source: message.content };
}
function closeCommitment() { commitmentTarget.value = null; }
function commitmentCreated() {
  closeCommitment();
  void remindersPanelRef.value?.refresh();
}
watch([reviewed.identity, conversationKey], closeCommitment, { flush: 'sync' });
watch(commitmentVisible, (visible) => { if (!visible) closeCommitment(); }, { flush: 'sync' });
onDeactivated(closeCommitment);

const replyLanguages = computed(() => {
  const names = new Intl.DisplayNames([assistance.locale], { type: 'language' });
  return ['en-US', 'zh-CN', 'es', 'fr', 'de', 'pt-BR', 'it', 'ar', 'ja', 'ko', 'ru', 'tr', 'id', 'vi', 'hi']
    .map(value => ({ value, label: names.of(value) }));
});

function adoptSuggestion() {
  const suggestion = assistance.suggestion;
  const before = replyText.value;
  const id = selectedId.value;
  if (!before) return assistance.adopt(() => false);
  feedback.confirm({
    title: $t('communicationChat.replace'),
    onOk: () => {
      if (suggestion === assistance.suggestion && before === replyText.value && id === selectedId.value) {
        assistance.adopt(() => true);
      }
    },
  });
}

async function copySuggestion() {
  const result = assistance.suggestion;
  if (!result) return;
  try {
    await copyText(result.reply);
    if (result === assistance.suggestion) assistance.notice = 'copied';
  } catch {
    if (result === assistance.suggestion) assistance.notice = 'copyFailed';
  }
}

type MailEntry = { kind: 'email'; id: string; sortMs: number; mail: InboxMail };
type TimelineRenderItem =
  | MailEntry
  | { kind: 'date'; id: string; label: string }
  | TimelineEntry;

const timelineEntries = computed(() => buildTimeline(messages.value, manualNotes.value));
const timelineItems = computed<TimelineRenderItem[]>(() => {
  const result: TimelineRenderItem[] = [];
  let lastDay = '';
  const entries: Array<TimelineEntry | MailEntry> = [...timelineEntries.value];
  for (const item of relatedMail.value) {
    entries.push({ kind: 'email', id: item.id, sortMs: Date.parse(item.at), mail: item });
  }
  for (const entry of entries.sort((a,b) => a.sortMs - b.sortMs)) {
    const rawTs = entry.kind === 'email' ? entry.mail.at : entry.kind === 'manual_note' ? entry.note.occurredAt : messageTimestamp(entry.message);
    const dayKey = calendarDayKey(rawTs);
    if (dayKey && dayKey !== lastDay) {
      const label = formatDateDivider(rawTs);
      if (label) {
        result.push({ kind: 'date', id: `d:${dayKey}`, label });
      }
      lastDay = dayKey;
    }
    result.push(entry);
  }
  return result;
});
const incomingMessages = computed(() => messages.value.filter(isIncomingMessage));

const showCommandBanner = computed(() => {
  if (!command.value) return false;
  if (sendUncertainOrPartial.value) return true;
  const st = command.value.deliveryStatus || command.value.status;
  return st === 'failed' || st === 'action_required';
});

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
    sendUncertainOrPartial.value ||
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
    checkingRole.value = false;
    localMailEdits.clear();
    // A leaving editor can still run its unmount hook in this render pass.
    void nextTick(() => localMailEdits.clear());
    mailSelection.value = '';
    replyTarget.value = '';
    writingMail.value = false;
    retryingMessageId.value = null;
    retriedVisualState.value = {};
    replyText.value = '';
    selectedFiles.value = [];
    rejectedFiles.value = [];
    quotedSourceMessage.value = null;
    boundQuote.value = null;
    useQuoteAttachments.value = false;
    guardError.value = null;
    selected.value = null;
    conversations.value = [];
    unfilteredChats.value = [];
    chatListReady.value = false;
    messages.value = [];
    manualNotes.value = [];
    messageRequestVersion++;
    historyVersion++;
    refreshAfterInitial = false;
    messagesLoading.value = false;
    loadingOlder.value = false;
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
  const text = lm.preview?.trim();
  if (text) return text;
  if (lm.mediaKind) return `[${mediaCategoryLabel(lm.mediaKind)}]`;
  return '暂无消息摘要';
}

function effectiveDeliveryState(message: ChatMessageView): BubbleDeliveryVisualState {
  const override = retriedVisualState.value[message.id];
  if (override) return override;
  return bubbleDeliveryVisualState(message);
}

function bubbleFooterTooltip(message: ChatMessageView): string {
  const parts: string[] = [];
  const fullTime = formatMessageTime(messageTimestamp(message));
  if (fullTime) parts.push(fullTime);
  if (isOutgoingMessage(message)) {
    const author = messageAuthorLabel(message);
    if (author) parts.push(author);
    const visual = effectiveDeliveryState(message);
    if (visual === 'sent') {
      parts.push('已提交设备');
    } else if (visual === 'pending') {
      parts.push('发送中…');
    } else if (visual === 'warning') {
      parts.push('部分或结果待核，请核对手机，勿整包重发');
    } else if (visual === 'failed') {
      parts.push('发送失败，请先核对手机记录，再重试失败项');
    }
  } else if (selected.value) {
    parts.push(peerDisplayTitle(selected.value));
  }
  return parts.join(' · ');
}

async function retryFailedMessage(message: ChatMessageView) {
  if (!selectedId.value || disconnected.value || retryingMessageId.value) return;
  if (effectiveDeliveryState(message) !== 'failed') return;

  const content = (message.content ?? '').trim();
  if (message.attachments.length > 0) {
    if (content) replyText.value = content;
    textareaRef.value?.focus?.();
    feedback.message.info('原消息包含附件，已将正文填入输入框，请重新确认附件后发送');
    return;
  }
  if (!content) {
    feedback.message.warning('该消息缺少可重试正文内容');
    return;
  }

  const conversationId = selectedId.value;
  const key = conversationKey();
  retryingMessageId.value = message.id;
  retriedVisualState.value = { ...retriedVisualState.value, [message.id]: 'pending' };
  guardError.value = null;

  const markUncertain = () => {
    retriedVisualState.value[message.id] = 'warning';
    feedback.message.warning('重试结果待核，请核对原命令和手机记录，勿重复发送');
  };

  try {
    const result = await chatApi.submitMessage(
      conversationId,
      { content },
      crypto.randomUUID(),
    );
    if (key !== conversationKey()) return;

    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 900));
      if (key !== conversationKey()) return;
      const status = await chatApi.commandStatus(result.commandId).catch(() => null);
      if (key !== conversationKey()) return;
      if (!status) break;
      if (hasUncertainOrPartialDelivery(status.status, status.deliveryStatus, status.deliveryItems)) {
        command.value = status;
        break;
      }
      const ds = status.deliveryStatus ?? status.status;
      if (ds === 'submitted_to_device' || ds === 'submitted' || ds === 'sent' || ds === 'delivered') {
        retriedVisualState.value[message.id] = 'sent';
        feedback.message.success('消息已重新发送');
        await loadMessages(conversationId, { mode: 'incremental' });
        return;
      }
      if (ds === 'failed' || ds === 'action_required') {
        delete retriedVisualState.value[message.id];
        feedback.message.error(ds === 'action_required' ? '请先检查账号连接和消息内容' : '重试发送失败，请核对手机记录');
        return;
      }
    }
    markUncertain();
  } catch (errorValue) {
    if (key !== conversationKey() || retriedVisualState.value[message.id] === 'sent') return;
    const structured = extractChatGuardError(errorValue);
    const statusCode = (errorValue as { response?: { status?: number } })?.response?.status;
    if (!structured && (!statusCode || statusCode >= 500 || statusCode === 408)) {
      markUncertain();
      return;
    }
    delete retriedVisualState.value[message.id];
    if (structured) {
      guardError.value = structured;
      replyText.value = content;
      return;
    }
    feedback.message.error('重试发送失败，请稍后重试');
  } finally {
    if (retryingMessageId.value === message.id) {
      retryingMessageId.value = null;
    }
  }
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
    if (!replyText.value.trim() && !hasAnyAttachmentsToSend.value) {
      hasUnseenIncomingForSend.value = false;
    }
    if (selected.value) scheduleMarkRead(selected.value.id);
  }
}

function scheduleMarkRead(conversationId: string) {
  clearTimeout(markReadTimer);
  markReadTimer = setTimeout(async () => {
    if (!activeChat.value || selectedId.value !== conversationId) return;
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
  unfilteredChats.value = unfilteredChats.value.map(item => item.id === conv.id ? conv : item);
  const idx = conversations.value.findIndex((item) => item.id === conv.id);
  if (activeFilter.value === 'awaiting' && !conv.awaitingSince) {
    if (idx !== -1) conversations.value = conversations.value.filter((item) => item.id !== conv.id);
    return;
  }
  if (idx === -1) {
    if (searchQuery.value.trim()) return;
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
  if (!featureEnabled.value || (!showMail.value && !showChat.value)) return;
  const owner = reviewed.identity.value;
  const reqVer = ++listRequestVersion;
  const query = searchQuery.value.trim();
  const filter = activeFilter.value;
  if (!background) loading.value = true;
  if (!background) error.value = null;
  try {
    const page = await chatApi.conversations({
      limit: 20,
      before: loadMore ? nextBefore.value : null,
      q: query || undefined,
      filter,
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
    if (!query && filter === 'all') unfilteredChats.value = conversations.value;
    if (loadMore || !hasLoadedMore) nextBefore.value = page.nextBefore ?? null;
    if (selected.value) {
      const freshSelected = rows.find((c) => c.id === selected.value?.id);
      if (freshSelected) selected.value = freshSelected;
    }
  } catch {
    if (reqVer !== listRequestVersion || owner !== reviewed.identity.value) return;
    unfilteredChats.value = [];
    if (!background) error.value = '收件箱暂时不可用，请稍后重试';
  } finally {
    if (reqVer === listRequestVersion) {
      loading.value = false;
      chatListReady.value = true;
    }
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
  const id = selectedId.value;
  const owner = reviewed.identity.value;
  if (!id) return;
  try {
    const fresh = await chatApi.conversation(id);
    if (selectedId.value === fresh.id) {
      selected.value = fresh;
      upsertConversationInList(fresh, false);
    }
  } catch (cause) {
    if (selectedId.value === id && reviewed.identity.value === owner) assistance.deny(cause);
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

  if (!switching) selected.value = conversation;
  if (switching) {
    replyTarget.value = '';
    writingMail.value = false;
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
    // 切走时仍可能已受理。返回原会话不能将待核结果重新显示为可重试。
    if (retryingMessageId.value && retriedVisualState.value[retryingMessageId.value] === 'pending') {
      retriedVisualState.value[retryingMessageId.value] = 'warning';
    }
    retryingMessageId.value = null;
    multiSelectMode.value = false;
    multiSelectedMessageIds.value = [];
    hasNewMessagesBelow.value = false;
    hasUnseenIncomingForSend.value = false;
    confirmSendDespiteNewIncoming.value = false;
    manualNoteModalOpen.value = false;
    assignModalOpen.value = false;
    assignInitialMessageIds.value = [];
    messages.value = [];
    manualNotes.value = [];
    messageCursor.value = null;

    // Only the current identity's in-memory drafts have a verified owner.
    // Legacy browser entries were keyed by conversation alone.
    const saved = drafts.get(conversationKey());
    replyText.value = saved?.text ?? '';
    reviewed.edited.value = saved?.needsReview ?? false;
  }

  narrowView.value = 'thread';
  await loadMessages(conversationId, { mode: 'initial' });
  if (selectedId.value !== conversationId) return;
  scheduleMarkRead(conversationId);
  // Keep the route path stable so the tab retains its per-conversation drafts and event stream.
  if (navigate && activeChat.value && deepLinkConversationId() !== conversationId) {
    void router.replace({ path: '/inbox', query: { ...route.query, conversationId } });
  }
}

// Re-read the page that supplied the source, including older history.
const sourcePages = new Map<string, null | string>();
watch(selectedId, () => sourcePages.clear(), { flush: 'sync' });

async function refreshSource(message: ChatMessageView) {
  const id = selectedId.value;
  if (!id) return;
  if (!assistance.available) return loadMessages(id, { mode: 'incremental' });
  const before = sourcePages.get(message.id);
  const version = messageRequestVersion;
  try {
    const page = await chatApi.messages(id, { limit: 30, before });
    if (version !== messageRequestVersion || selectedId.value !== id || page.conversation.id !== id) return;
    const fresh = page.messages.find(item => item.id === message.id);
    if (fresh) messages.value = mergeMessagesById(messages.value, [fresh]);
    else await loadMessages(id, { mode: 'initial' });
  } catch (cause) {
    if (version === messageRequestVersion && selectedId.value === id) assistance.deny(cause);
  }
}

async function loadMessages(
  conversationId = selectedId.value,
  options: { mode: 'initial' | 'older' | 'incremental' } = { mode: 'incremental' },
) {
  if (!conversationId || conversationId !== selectedId.value) return;
  const older = options.mode === 'older';
  if (options.mode === 'initial') {
    historyVersion++;
    refreshAfterInitial = false;
    loadingOlder.value = false;
    messagesLoading.value = true;
  } else if (messagesLoading.value) {
    if (!older) refreshAfterInitial = true;
    return;
  }
  // History and live updates can complete in either order. Neither invalidates the other.
  if (older && (loadingOlder.value || !messageCursor.value)) return;
  if (older) loadingOlder.value = true;
  const requestVersion = older ? ++historyVersion : ++messageRequestVersion;
  const active = () => selectedId.value === conversationId &&
    requestVersion === (older ? historyVersion : messageRequestVersion);
  try {
    const before = older ? messageCursor.value : null;
    const page = await chatApi.messages(conversationId, { limit: 30, before });
    if (!active()) return;
    if (page.conversation?.id !== conversationId) {
      error.value = '会话已变化，请重新读取';
      return;
    }
    // Sample the reading position after network latency and any intervening live updates.
    const wasNearBottom = isNearBottom();
    const pane = messagesPaneRef.value;
    const prevScrollHeight = pane?.scrollHeight ?? 0;
    const prevScrollTop = pane?.scrollTop ?? 0;

    if (options.mode === 'initial') sourcePages.clear();
    for (const message of page.messages) {
      if (!older || !sourcePages.has(message.id)) sourcePages.set(message.id, before);
    }
    if (options.mode === 'initial') {
      messages.value = mergeMessagesById([], page.messages);
      manualNotes.value = mergeManualNotesById([], page.manualNotes);
      messageCursor.value = page.nextBefore ?? null;
    } else if (options.mode === 'older') {
      messages.value = mergeMessagesById(page.messages, messages.value);
      manualNotes.value = mergeManualNotesById(page.manualNotes, manualNotes.value);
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
      if (newlyArrived.some(isIncomingMessage) && (!wasNearBottom || replyText.value.trim() || hasAnyAttachmentsToSend.value)) {
        hasUnseenIncomingForSend.value = true;
        confirmSendDespiteNewIncoming.value = false;
      }
    }

    if (!older) {
      selected.value = page.conversation;
      upsertConversationInList(page.conversation, false);
    }

    if (options.mode === 'initial') {
      await scrollToLatestMessage();
    } else if (options.mode === 'older') {
      await nextTick();
      if (active() && pane && pane === messagesPaneRef.value) {
        pane.scrollTop = pane.scrollHeight - prevScrollHeight + prevScrollTop;
      }
    } else if (wasNearBottom) {
      await scrollToLatestMessage();
      scheduleMarkRead(conversationId);
    }
  } catch (cause) {
    if (active()) {
      assistance.deny(cause);
      if (options.mode !== 'incremental') error.value = '消息读取失败，请重试';
    }
  } finally {
    if (active()) {
      if (older) loadingOlder.value = false;
      if (options.mode === 'initial') {
        messagesLoading.value = false;
        if (refreshAfterInitial) {
          refreshAfterInitial = false;
          await loadMessages(conversationId, { mode: 'incremental' });
        }
      }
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
  const conversationId = selectedId.value;
  const scope = conversationKey();
  const key = `${message.id}:${attachment?.id ?? 'missing'}`;
  retryingKey.value = key;
  try {
    const res = await chatApi.retryAttachment(conversationId, message.id, attachment?.id);
    if (scope !== conversationKey()) return;
    // 增量刷新仅覆盖最近一页。旧页直接合并服务端返回的附件，避免重复 SSE 再次移除占位。
    const current = messages.value.find((item) => item.id === message.id);
    if (current && (current.resourceVersion ?? current.version) === (message.resourceVersion ?? message.version)) {
      const missing = current.missingAttachments ?? [];
      const index = missing.findIndex((item) => item.retryable);
      if (res.retried && res.attachment) {
        const restored = res.attachment;
        if (!current.attachments.some((item) => item.id === restored.id)) {
          current.attachments = [...current.attachments, restored];
          current.missingAttachments = missing.filter((_, i) => i !== index);
        }
      } else if (res.reason && ['MEDIA_RETRY_CACHE_MISS', 'MEDIA_TOO_LARGE', 'MEDIA_TYPE_UNSUPPORTED', 'MEDIA_CONTENT_MISMATCH'].includes(res.reason)) {
        const reason = res.reason;
        current.missingAttachments = missing.map((item, i) => i === index ? { ...item, reason, retryable: false } : item);
      }
    }
    if (res.retried) {
      feedback.message.success('附件已重新获取并补回原消息');
      await loadMessages(conversationId, { mode: 'incremental' });
    } else {
      feedback.message.warning(res.message || '暂时无法重新获取该附件，可请对方重新发送');
    }
  } catch (err) {
    if (scope !== conversationKey()) return;
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    feedback.message.error(serverMsg || '重新获取失败，请稍后重试或请对方重发');
  } finally {
    if (retryingKey.value === key) retryingKey.value = null;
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
  const key = conversationKey();
  const text = replyText.value;
  const fileIds = selectedFiles.value.map((file) => file.id).join(',');
  const replaceText = Boolean(quote.renderedSummary && text.trim() && text.trim() !== quote.renderedSummary.trim());
  const replaceFiles = quote.attachments.length > 0 && selectedFiles.value.length > 0;
  const applyQuote = () => {
    if (key !== conversationKey() || replyText.value !== text ||
        selectedFiles.value.map((file) => file.id).join(',') !== fileIds) return;
    boundQuote.value = quote;
    useQuoteAttachments.value = quote.attachments.length > 0;
    guardError.value = null;
    if (quote.renderedSummary) replyText.value = quote.renderedSummary;
    if (replaceFiles) selectedFiles.value = [];
    feedback.message.success(
      quote.attachments.length
        ? `已选用单客报价 v${quote.revision} 并自动携带 ${quote.attachments.length} 个专属报价附件`
        : `已选用单客报价 v${quote.revision}`,
    );
    narrowDrawerOpen.value = false;
    textareaRef.value?.focus?.();
  };
  if (replaceText || replaceFiles) {
    feedback.confirm({
      title: '替换当前回复内容？',
      content: [
        replaceText && '报价摘要将覆盖已输入的文字。',
        replaceFiles && '报价专属附件将替换已选文件。',
        '选用后仍需确认发送。',
      ].filter(Boolean).join(''),
      okText: '选用报价',
      cancelText: '保留原稿',
      onOk: applyQuote,
    });
    return;
  }
  applyQuote();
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
      openRightTab('quotes', true);
      void quotesPanelRef.value?.refresh();
      break;
    }
    case 'create_quote':
    case 'create_quote_revision': {
      openRightTab('quotes', true);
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
        openRightTab('quotes', true);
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

async function loadAssignmentHistory(conversationId: string) {
  const cursor = messageCursor.value;
  if (!cursor || !assignModalOpen.value || selectedId.value !== conversationId ||
      loadingOlder.value || messagesLoading.value) return false;
  await loadMessages(conversationId, { mode: 'older' });
  return selectedId.value === conversationId && cursor !== messageCursor.value;
}

function handlePurchaseAssigned(_result: ChatAssignPurchaseResult) {
  multiSelectMode.value = false;
  multiSelectedMessageIds.value = [];
  void refreshSelectedConversationHeader();
  void quotesPanelRef.value?.refresh();
  void purchasePanelRef.value?.load();
}

function openReminderForMessage(message: ChatMessageView) {
  openRightTab('reminders', true);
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
  if (event.isComposing || event.keyCode === 229) return;
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !sendDisabled.value) {
    event.preventDefault();
    void attemptSend();
  }
}

function attemptSend() {
  if (sendDisabled.value) return;
  if (hasUnseenIncomingForSend.value) {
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
  if (!selectedId.value || sendDisabled.value) return;
  const owner = reviewed.identity.value;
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

    if (reviewed.identity.value !== owner) return;
    drafts.delete(key);
    if (key !== conversationKey()) return;

    replyText.value = '';
    selectedFiles.value = [];
    rejectedFiles.value = [];
    quotedSourceMessage.value = null;
    boundQuote.value = null;
    useQuoteAttachments.value = false;
    currentIdempotencyKey.value = crypto.randomUUID();

    const sent = await chatApi.commandStatus(result.commandId).catch(() => null);
    if (reviewed.identity.value !== owner || key !== conversationKey()) return;
    command.value = sent;
    if (!sent) error.value = '回复已受理，暂时无法读取状态，请勿重复发送。';
    void pollCommand(result.commandId, key);
    void loadMessages(conversationId, { mode: 'incremental' });
    if (result.quoteDispatchId) void quotesPanelRef.value?.refresh();
  } catch (errorValue) {
    if (reviewed.identity.value !== owner || key !== conversationKey()) return;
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

async function refreshAllWorkspace() {
  if (refreshingAll.value) return;
  refreshingAll.value = true;
  try {
    await Promise.allSettled([
      loadConversations(false, false),
      selectedId.value ? loadMessages(selectedId.value, { mode: 'incremental' }) : Promise.resolve(),
      quotesPanelRef.value?.refresh() ?? Promise.resolve(),
      remindersPanelRef.value?.refresh() ?? Promise.resolve(),
      purchasePanelRef.value?.load() ?? Promise.resolve(),
    ]);
  } finally {
    refreshingAll.value = false;
  }
}

function openStream() {
  if (typeof EventSource === 'undefined') {
    updatesInterrupted.value = true;
    return;
  }
  source = new EventSource('/api/channels/events', { withCredentials: true });
  source.onopen = () => {
    if (updatesInterrupted.value && showChat.value) void refreshInbox(true);
    updatesInterrupted.value = false;
  };
  source.onerror = () => {
    updatesInterrupted.value = true;
  };
  source.addEventListener('channel.resource.updated', () => {
    if (showChat.value) void refreshInbox(true);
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
    if (targetId) mailSelection.value = '';
    if (showChat.value && featureEnabled.value && targetId && targetId !== selectedId.value) {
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

watch(channel, () => {
  if (channel.value === 'email') narrowView.value = 'list';
  mailSelection.value = '';
  writingMail.value = false;
  activeFilter.value = 'all';
  searchQuery.value = '';
  if ((!showMail.value && !showChat.value) || !featureEnabled.value) return;
  void loadConversations().then(() => {
    if (showChat.value && !selected.value && conversations.value[0] && !deepLinkConversationId())
      void selectConversation(conversations.value[0].id, false);
  });
});
watch(activeChat, (active) => {
  if (active && selectedId.value && !messagesLoading.value && messages.value.length) scheduleMarkRead(selectedId.value);
});

onMounted(async () => {
  headerHost.value = document.getElementById('inbox-header');
  void ensureLoaded();
  try {
    const capabilities = await channelsApi.capabilities();
    featureEnabled.value = capabilities.personalWhatsApp?.enabled === true;
  } catch {
    featureEnabled.value = false;
  }
  if (!featureEnabled.value) return;
  if (showChat.value || showMail.value) await loadConversations(false);
  const deepLink = deepLinkConversationId();
  if (showChat.value && deepLink) {
    await selectConversation(deepLink, false);
  } else if (showChat.value && conversations.value[0]) {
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
  <div class="inbox-workspace" data-gs="inbox-workspace">
    <Teleport :to="headerHost || 'body'" :disabled="!headerHost">
    <header class="shared-head">
      <h1>{{ $t('gainosChannels.inbox.title') }}</h1>
      <nav aria-label="渠道">
        <button v-for="tab in channelTabs" :key="tab.key" type="button"
          :data-gs="'inbox-tab-' + tab.key" :aria-pressed="channel === tab.key" @click="goTab(tab.key)">
          <InboxChannelIcon :channel="tab.key" :class="tab.key" /> {{ tab.label }}
        </button>
      </nav>
      <div class="shared-actions">
        <button type="button" title="刷新当前列表和会话" aria-label="刷新" :aria-busy="refreshingAll || loading || replies?.syncing" :data-gs="channel === 'batches' ? 'email-refresh' : 'inbox-refresh'" @click="refreshWorkspace"><RotateCw :size="16" /></button>
        <button type="button" :aria-pressed="channel === 'replies'" title="来信归属、收件人审核、转介与回信" @click="goTab('replies')">邮件处理</button>
        <button type="button" @click="openOutbox('openSettings')"><Settings :size="16" /> 发信设置</button>
        <button v-if="isAdmin || can('outreach.draft')" type="button" class="write" data-gs="add-lead-draft" @click="openOutbox('openCompose')"><InboxChannelIcon channel="compose" /> 写邮件</button>
      </div>
    </header>
    </Teleport>
    <div v-if="channel === 'batches'" class="mail-workspace outbox">
      <OutreachBatches :key="reviewed.identity.value ?? ''" ref="outbox" embedded inbox />
    </div>
    <div v-if="showMail || channel === 'replies'" v-show="channel === 'replies'" class="mail-workspace">
      <OutreachReplies :key="reviewed.identity.value ?? ''" ref="replies" :feed="showMail" embedded />
    </div>
    <template v-if="showMail || (showChat && featureEnabled)">
      <div v-if="showMail && replies?.syncNotice" role="status" class="mail-sync-status">
        {{ replies.syncNotice }}
      </div>
      <Alert v-if="showMail && mailError" :message="'部分邮件暂时无法读取 · ' + mailError" type="warning" show-icon />

      <!-- 顶部非阻塞状态提示条（仅在异常/断连时显示，常态零占用） -->
      <div v-if="showChat && featureEnabled && (updatesInterrupted || error)" class="inbox__banners">
        <Alert
          v-if="updatesInterrupted"
          message="消息自动更新暂不可用，可点击右上角刷新图标手动同步。"
          role="status"
          show-icon
          type="warning"
        />
        <Alert
          v-if="error"
          :message="error"
          closable
          role="alert"
          show-icon
          type="error"
          @close="error = null"
        />
      </div>

      <div ref="inboxGrid" class="inbox-grid @container" data-gs="inbox-shell">
        <div
          class="inbox__shell"
          :class="{
            'is-narrow-thread': narrowView === 'thread' && (singleMail || activeChat),
            'is-left-collapsed': leftCollapsed,
            'is-right-collapsed': rightCollapsed,
          }"
        >
          <!-- 左栏：工作清单 (可折叠至左侧) -->
          <aside
            class="inbox__sidebar"
            :class="{ 'is-collapsed': leftCollapsed }"
            aria-label="会话列表"
          >
            <div class="inbox__sidebar-head">
              <div class="inbox__sidebar-bar">
                <div class="inbox__sidebar-title-wrap">
                  <h2 class="inbox__sidebar-title">工作清单</h2>
                  <span class="inbox__count">{{ conversations.length }}</span>
                </div>
                <Tooltip title="收起会话列表" placement="right">
                  <button
                    type="button"
                    class="m3-icon-btn inbox__collapse-left-btn"
                    aria-label="收起会话列表"
                    @click="toggleLeftSidebar"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" stroke-width="1.75" />
                      <path d="M9 4v16" stroke="currentColor" stroke-width="1.75" />
                      <path d="M15 9.5L12.5 12l2.5 2.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </button>
                </Tooltip>
              </div>

              <!-- M3 胶囊搜索框 -->
              <div class="m3-search">
                <svg class="m3-search__icon" width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="1.8" />
                  <path d="M20 20l-3.8-3.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
                </svg>
                <input
                  v-model="searchQuery"
                  type="text"
                  class="m3-search__input"
                  placeholder="搜索客户、公司、邮件主题或短号"
                  aria-label="搜索会话"
                  @input="onSearchInput"
                />
                <button
                  v-if="searchQuery"
                  type="button"
                  class="m3-search__clear"
                  aria-label="清空搜索"
                  @click="
                    searchQuery = '';
                    loadConversations(false);
                  "
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
                  </svg>
                </button>
              </div>

              <!-- M3 分段筛选胶囊 -->
              <div class="m3-segmented" role="tablist" aria-label="会话筛选">
                <button
                  v-for="filter in conversationFilters.filter(f => showChat && featureEnabled || f.key === 'all' || f.key === 'issue')"
                  :key="filter.key"
                  type="button"
                  role="tab"
                  class="m3-segmented__item"
                  :title="'hint' in filter ? filter.hint : undefined"
                  :class="{ 'is-active': activeFilter === filter.key }"
                  :aria-selected="activeFilter === filter.key"
                  @click="activeFilter = filter.key"
                >
                  {{ filter.label }}
                </button>
              </div>
              <small v-if="showMail && (activeFilter === 'unread' || activeFilter === 'awaiting')">未读与待回复仅统计 WhatsApp</small>
            </div>

            <div class="inbox__conv-list">
              <div v-if="(loading || replies?.loading) && !rows.length" class="inbox__skeleton">
                <Skeleton :active="reducedMotion !== 'reduce'" :paragraph="{ rows: 2 }" :title="{ width: '60%' }" />
                <Skeleton :active="reducedMotion !== 'reduce'" :paragraph="{ rows: 2 }" :title="{ width: '52%' }" />
              </div>

              <template v-else-if="rows.length || (showChat && nextBefore)">
                <template v-for="row in rows" :key="row.id">
                  <button v-if="row.mail && !row.chat" class="inbox__conv" type="button"
                    :class="{ 'is-active': singleMail?.id === row.id }" @click="pickMail(row.mail)">
                    <span class="inbox__avatar">{{ initialsOf(row.mail.name) }}<InboxChannelIcon class="channel-dot email" channel="email" /></span>
                    <span class="inbox__conv-body">
                      <span class="inbox__conv-top">
                        <span class="inbox__conv-name">{{ row.mail.name }}</span>
                        <span class="inbox__conv-time">{{ formatStamp(row.at) }}</span>
                      </span>
                      <span class="inbox__conv-sub truncate">{{ row.mail.subject }}</span>
                      <span class="inbox__conv-preview-row">
                        <span class="inbox__conv-preview">{{ row.mail.text || row.mail.sender }}</span>
                        <span v-if="row.mail.answered" class="inbox__pill">已在外部回复</span>
                        <span v-else-if="row.mail.event !== 'REPLY'" class="inbox__pill inbox__pill--warn">{{ mailEvent(row.mail.event) }}</span>
                      </span>
                    </span>
                  </button>

                <button
                  v-for="conversation in row.chat ? [row.chat] : []"
                  :key="conversation.id"
                  type="button"
                  class="inbox__conv"
                  :class="{ 'is-active': activeChat && conversation.id === selectedId }"
                  :aria-current="activeChat && conversation.id === selectedId ? 'true' : undefined"
                  @click="pickChat(conversation.id)"
                >
                  <span class="inbox__avatar" aria-hidden="true">
                    {{ initialsOf(peerDisplayTitle(conversation)) }}
                    <InboxChannelIcon class="channel-dot" :class="row.mail ? 'email' : 'whatsapp'" :channel="row.mail ? 'email' : 'whatsapp'" />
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
                      <span class="inbox__conv-time">{{ formatStamp(row.at) }}</span>
                    </span>

                    <span v-if="conversationLabels.get(conversation.id) || conversation.connectionStatus !== 'connected'" class="inbox__conv-sub">
                      <span
                        v-if="conversationLabels.get(conversation.id)"
                        class="inbox__conv-company truncate"
                        :title="conversationLabels.get(conversation.id)"
                      >
                        {{ conversationLabels.get(conversation.id) }}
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
                        <span v-if="!row.mail" class="inbox__dir">{{ lastMessageDirectionPrefix(conversation) }}</span>
                        <span>{{ row.mail?.subject || lastMessagePreviewText(conversation) }}</span>
                      </span>
                      <span class="inbox__conv-badges">
                        <span v-if="conversation.awaitingSince" class="inbox__pill inbox__pill--warn"
                          :title="'等待回复，自 ' + new Date(conversation.awaitingSince).toLocaleString()">
                          待答
                        </span>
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

                </template>
                <button
                  v-if="showChat && nextBefore"
                  type="button"
                  class="inbox__load-more"
                  :disabled="loading"
                  @click="loadMoreConversations"
                >
                  {{ loading ? '正在加载…' : '加载更多会话' }}
                </button>
              </template>

              <div v-else class="inbox__empty-side">
                <p class="inbox__empty-title">
                  {{ searchQuery.trim() || activeFilter !== 'all' ? '未找到匹配会话' : '暂无会话' }}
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
            <div v-if="showMail && (replies?.moreReplies || replies?.inboundSectionRef?.hasMore)" class="flex flex-wrap justify-center gap-2 py-1">
              <Button v-if="replies.moreReplies" size="small" data-gs="more-replies"
                :loading="replies.loading" @click="replies.loadMore()">{{ $t('gainos.replies.more') }}</Button>
              <Button v-if="replies.inboundSectionRef?.hasMore" size="small" data-gs="more-inbound"
                :loading="replies.inboundSectionRef.loading" @click="replies.inboundSectionRef.loadMore()">{{ $t('gainos.replies.moreInbound') }}</Button>
            </div>
            <button v-if="showMail" type="button" class="mail-history" @click="goTab('replies')">
              所有来信、归属与审核 →
            </button>
          </aside>

          <!-- 中栏：会话消息流与输入区 -->
          <section v-if="singleMail" class="inbox__main" aria-label="当前邮件">
            <header class="inbox__thread-head">
              <div class="inbox__thread-id">
                <button type="button" class="m3-icon-btn inbox__back-btn" aria-label="返回会话列表" @click="narrowView = 'list'">
                  <ChevronLeft :size="18" />
                </button>
                <button v-if="leftCollapsed" class="m3-icon-btn inbox__expand-left-btn" type="button" aria-label="展开会话列表" @click="toggleLeftSidebar"><PanelLeft :size="17" /></button>
                <span class="inbox__avatar">{{ initialsOf(singleMail.name) }}</span>
                <div class="inbox__thread-meta">
                  <strong class="inbox__thread-name">{{ singleMail.name }}</strong>
                  <div class="inbox__thread-sub-row">{{ singleMail.sender }}</div>
                </div>
              </div>
              <Button class="inbox__drawer-trigger" size="small" @click="mailDrawerOpen = true">邮件资料</Button>
            </header>
            <div class="inbox__messages">
              <InboxLetter :mail="singleMail" :access="replyAccess" @open="openLetter(singleMail)"
                @reply="replyByMail(singleMail)" @recheck="recheckMailAccess"
                @advise="singleMail.reply && replies?.openCopilot(singleMail.reply)" />
            </div>
            <InboxMailPanel v-if="threadVisible" ref="mailPanel" :key="singleMail.id" :mail="singleMail" :can-reply="canReply" :admin="isAdmin" active />
          </section>
          <section v-else-if="selected && showChat" class="inbox__main" aria-label="当前会话">
            <header class="inbox__thread-head" data-gs="inbox-thread-header">
              <div class="inbox__thread-id">
                <button
                  type="button"
                  class="m3-icon-btn inbox__back-btn"
                  aria-label="返回会话列表"
                  @click="narrowView = 'list'"
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M15 18l-6-6 6-6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </button>

                <Tooltip v-if="leftCollapsed" title="展开会话列表" placement="bottom">
                  <button
                    type="button"
                    class="m3-icon-btn inbox__expand-left-btn"
                    aria-label="展开会话列表"
                    @click="toggleLeftSidebar"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" stroke-width="1.75" />
                      <path d="M9 4v16" stroke="currentColor" stroke-width="1.75" />
                      <path d="M13 9.5L15.5 12 13 14.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                    <span v-if="totalUnreadCount > 0" class="inbox__expand-dot" aria-hidden="true" />
                  </button>
                </Tooltip>

                <span class="inbox__avatar inbox__avatar--head" aria-hidden="true">
                  {{ initialsOf(peerDisplayTitle(selected)) }}
                </span>

                <div class="inbox__thread-meta">
                  <div class="inbox__thread-title-row">
                    <strong class="inbox__thread-name" :title="peerDisplayTitle(selected)">
                      {{ peerDisplayTitle(selected) }}
                    </strong>
                    <span
                      v-if="peerSubLabel(selected)"
                      class="inbox__thread-company"
                      :title="peerSubLabel(selected)"
                    >
                      {{ peerSubLabel(selected) }}
                    </span>
                    <span v-if="selected.peer?.unverified" class="inbox__pill inbox__pill--warn">
                      未核实
                    </span>
                  </div>
                  <div class="inbox__thread-sub-row">
                    <span
                      class="inbox__conn-chip"
                      :class="`inbox__conn-chip--${statusTone(selected.connectionStatus)}`"
                    >
                      <span
                        class="inbox__dot"
                        :class="`inbox__dot--${statusTone(selected.connectionStatus)}`"
                        aria-hidden="true"
                      />
                      {{ whatsappStatus(selected.connectionStatus) }}
                    </span>
                    <Checkbox v-if="assistance.available" :checked="assistance.enabled" @change="assistance.toggle">
                      {{ $t('communicationChat.show') }}
                    </Checkbox>
                    <span v-if="selected.channelDisplayName" class="inbox__thread-acct">
                      业务号：{{ selected.channelDisplayName }}
                    </span>
                  </div>
                </div>
              </div>

              <div class="inbox__thread-actions">
                <button
                  type="button"
                  class="m3-tonal-btn"
                  @click="manualNoteModalOpen = true"
                >
                  已在手机处理
                </button>
                <button
                  type="button"
                  class="m3-tonal-btn"
                  :class="{ 'is-active': multiSelectMode }"
                  :disabled="!incomingMessages.length"
                  @click="toggleMultiSelectMode"
                >
                  {{ multiSelectMode ? '退出多选' : '多选归单' }}
                </button>
                <button
                  type="button"
                  class="m3-tonal-btn inbox__drawer-trigger"
                  @click="narrowDrawerOpen = true"
                >
                  资料/报价/提醒
                </button>
              </div>
            </header>

            <Alert
              v-if="disconnected"
              banner
              message="当前 WhatsApp 通道未连接，暂时无法发送回复；你已输入的草稿与附件会保留。"
              role="status"
              type="warning"
            />

            <!-- 多选归入采购栏 -->
            <div v-if="multiSelectMode" class="inbox__multiselect-bar">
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
                  <button
                    type="button"
                    class="inbox__older-btn"
                    :disabled="loadingOlder"
                    @click="loadOlderMessages"
                  >
                    {{ loadingOlder ? '加载中…' : '加载更早消息' }}
                  </button>
                </div>

                <div v-if="messagesLoading && !timelineEntries.length" class="inbox__msg-skeleton">
                  <Skeleton :active="reducedMotion !== 'reduce'" :paragraph="{ rows: 3 }" />
                </div>

                <template v-else-if="timelineItems.length">
                  <template v-for="entry in timelineItems" :key="entry.id">
                    <!-- 日期分隔胶囊 -->
                    <div v-if="entry.kind === 'date'" class="inbox__date-divider" role="separator">
                      <span>{{ entry.label }}</span>
                    </div>

                    <InboxLetter
                      v-else-if="entry.kind === 'email'"
                      :mail="entry.mail" :access="replyAccess"
                      @recheck="recheckMailAccess"
                      @open="openLetter(entry.mail)"
                      @advise="entry.mail.reply && replies?.openCopilot(entry.mail.reply)"
                      @reply="replyByMail(entry.mail)"
                    />
                    <!-- 手工补记卡片 -->
                    <article
                      v-else-if="entry.kind === 'manual_note'"
                      class="inbox__manual-note"
                      data-gs="inbox-manual-note"
                    >
                      <div class="inbox__manual-meta">
                        <Tag color="gold">已在手机处理 · 手工补记</Tag>
                        <span class="inbox__manual-actor">{{ entry.note.actorDisplayName }}</span>
                        <span class="inbox__manual-time">{{ formatMessageTime(entry.note.occurredAt) }}</span>
                        <Tag v-if="entry.note.reconciledMessageId" color="green">已与设备回显核对</Tag>
                      </div>
                      <p class="inbox__msg-text">{{ entry.note.summary }}</p>
                      <span class="inbox__manual-footnote">
                        人工补记记录，非 WhatsApp 平台设备回执
                      </span>
                    </article>

                    <!-- 消息气泡行（去除气泡内发件人/对方姓名栏，按左右区分方向） -->
                    <div
                      v-else
                      class="inbox__msg-row"
                      :class="isOutgoingMessage(entry.message) ? 'is-out' : 'is-in'"
                    >
                      <Checkbox
                        v-if="multiSelectMode && isIncomingMessage(entry.message)"
                        class="inbox__msg-check"
                        :checked="multiSelectedMessageIds.includes(entry.message.id)"
                        @change="(e) => toggleMessageMultiSelect(entry.message.id, Boolean(e.target.checked))"
                      />

                      <span class="inbox__avatar chat-avatar" aria-hidden="true">
                        {{ initialsOf(messageAuthorLabel(entry.message, peerDisplayTitle(selected))) }}
                      </span>
                      <div class="inbox__msg-col">
                        <div class="chat-author">
                          <strong>{{ messageAuthorLabel(entry.message, peerDisplayTitle(selected)) }}</strong>
                          <InboxChannelIcon class="whatsapp" channel="whatsapp" /> WhatsApp
                          <span>{{ formatBubbleClock(messageTimestamp(entry.message)) }}</span>
                        </div>
                        <article
                          class="inbox__msg"
                          :class="[
                            isOutgoingMessage(entry.message) ? 'inbox__msg--out' : 'inbox__msg--in',
                            effectiveDeliveryState(entry.message) === 'failed' ? 'is-failed' : '',
                          ]"
                        >
                          <CommunicationMessage
                            v-if="assistance.rows.has(entry.message.id)"
                            :row="assistance.rows.get(entry.message.id)!"
                            :original="showContent(entry.message)"
                            @expand="assistance.rows.get(entry.message.id)!.expanded = !assistance.rows.get(entry.message.id)!.expanded"
                            @retry="assistance.retry(entry.message.id)"
                            @refresh="refreshSource(entry.message)"
                          />
                          <p v-else-if="showContent(entry.message)" class="inbox__msg-text">
                            {{ showContent(entry.message) }}
                          </p>

                          <div v-if="entry.message.contentStatus === 'unavailable'" class="inbox__msg-unavail">
                            <span>正文暂不可用，可稍后重试</span>
                            <Button type="link" size="small" @click="refreshSource(entry.message)">
                              重试
                            </Button>
                          </div>

                          <!-- 正常附件与不可用附件渲染 -->
                          <ul v-if="entry.message.attachments.length" class="inbox__att-list">
                            <li v-for="att in entry.message.attachments" :key="att.id">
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
                                    :disabled="retryingKey === `${entry.message.id}:${att.id}`"
                                    @click="retryMissingAttachment(entry.message, att)"
                                  >
                                    {{ retryingKey === `${entry.message.id}:${att.id}` ? '获取中…' : '重新获取' }}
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
                                  <span class="truncate">{{ att.filename ?? '图片' }} · {{ formatBytes(att.fileSize) }}</span>
                                  <a
                                    :href="chatApi.attachmentPath(selected.id, entry.message.id, att.id, { download: true })"
                                    class="text-[var(--gs-accent-fg)]"
                                  >
                                    下载原图
                                  </a>
                                </div>
                              </div>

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

                          <!-- 缺失附件占位卡片 -->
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
                                  :disabled="retryingKey === `${entry.message.id}:missing`"
                                  @click="retryMissingAttachment(entry.message)"
                                >
                                  {{ retryingKey === `${entry.message.id}:missing` ? '获取中…' : '重新获取' }}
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

                          <!-- 逐件投递明细：仅在存在失败/未知/未尝试项时展示，成功消息零冗余 -->
                          <div
                            v-if="shouldShowBubbleDeliveryItems(entry.message)"
                            class="inbox__delivery-issues"
                          >
                            <div
                              v-for="item in entry.message.deliveryItems"
                              :key="item.itemIndex"
                              class="inbox__delivery-issue-row"
                            >
                              <span class="truncate">
                                #{{ item.itemIndex + 1 }} {{ item.filename || (item.itemKind === 'text' ? '正文' : mediaCategoryLabel(item.itemKind)) }}
                              </span>
                              <Tag :color="deliveryItemTagColor(item.status)">
                                {{ deliveryStatusLabel(item.status) }}
                              </Tag>
                            </div>
                          </div>

                          <!-- 气泡右下角极简脚注：时间 + 极简 ✓ / 发送中 / ×+重试 -->
                          <div class="inbox__bubble-foot" :title="bubbleFooterTooltip(entry.message)">
                            <span
                              v-if="entry.message.origin === 'other_device'"
                              class="inbox__device-mark"
                              title="由手机/其他设备同步发出"
                            >
                              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                <rect x="7" y="2.5" width="10" height="19" rx="2.2" stroke="currentColor" stroke-width="1.8" />
                                <circle cx="12" cy="18" r="0.9" fill="currentColor" />
                              </svg>
                            </span>



                            <template v-if="isOutgoingMessage(entry.message)">
                              <!-- 成功：极简小对勾 ✓ -->
                              <span
                                v-if="effectiveDeliveryState(entry.message) === 'sent'"
                                class="inbox__status-icon inbox__status-icon--sent"
                                aria-label="已发送"
                              >
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                  <path d="M5 13l4.2 4.2L19 7.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
                                </svg>
                              </span>

                              <!-- 发送中：轻微旋转圆环 -->
                              <span
                                v-else-if="effectiveDeliveryState(entry.message) === 'pending'"
                                class="inbox__status-icon inbox__status-icon--pending"
                                aria-label="发送中"
                              >
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                  <circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="2" stroke-dasharray="32 16" stroke-linecap="round" />
                                </svg>
                              </span>

                              <!-- 部分或待核：警示标（禁止盲目整包重发） -->
                              <span
                                v-else-if="effectiveDeliveryState(entry.message) === 'warning'"
                                class="inbox__status-icon inbox__status-icon--warn"
                                aria-label="结果待核实"
                              >
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                  <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.9" />
                                  <path d="M12 8v5" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
                                  <circle cx="12" cy="16" r="1" fill="currentColor" />
                                </svg>
                              </span>

                              <!-- 发送失败：红色 × + 点击重试 -->
                              <span
                                v-else-if="effectiveDeliveryState(entry.message) === 'failed'"
                                class="inbox__failed-group"
                              >
                                <span class="inbox__status-icon inbox__status-icon--failed" aria-label="发送失败">
                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                    <path d="M7 7l10 10M17 7L7 17" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
                                  </svg>
                                </span>
                                <button
                                  type="button"
                                  class="inbox__retry-chip"
                                  :disabled="disconnected || Boolean(retryingMessageId)"
                                  @click="retryFailedMessage(entry.message)"
                                >
                                  重试
                                </button>
                              </span>
                            </template>
                          </div>
                        </article>

                        <!-- 轻量悬浮操作条（悬停或键盘聚焦时平滑浮现，常态零视觉噪音） -->
                        <div class="inbox__msg-actions">
                          <template v-if="isIncomingMessage(entry.message)">
                            <button
                              type="button"
                              class="inbox__msg-act"
                              @click="quoteClientMessage(entry.message)"
                            >
                              引用确认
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
                            设提醒
                          </button>
                          <Button
                            v-if="assistance.available && entry.message.commitmentVersion && entry.message.content"
                            type="text" size="small"
                            class="inbox__msg-act"
                            data-gs="commitment-extract"
                            @click="openCommitment(entry.message)"
                          >
                            {{ $t('communicationChat.extractCommitment') }}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </template>
                </template>

                <div v-else class="inbox__empty-chat">
                  <p class="inbox__empty-title">暂无消息记录</p>
                  <p class="inbox__empty-desc">在下方输入文字或添加附件即可回复买家。</p>
                </div>
              </div>

              <!-- 翻看历史时收到新消息浮条 -->
              <button
                v-if="hasNewMessagesBelow"
                type="button"
                class="inbox__new-pill"
                @click="cancelSendAndViewNew"
              >
                有新消息
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M12 5v14M6 13l6 6 6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
            </div>

            <!-- 回复输入区 -->
            <div class="reply-mode">
              <button type="button" :aria-pressed="!mailMode" @click="writingMail = false">
                <InboxChannelIcon channel="whatsapp" /> WhatsApp
              </button>
              <button v-if="mailModeTarget && canReply" type="button" :aria-pressed="mailMode"
                @click="replyByMail(mailModeTarget)">
                <InboxChannelIcon channel="email" /> 邮件
              </button>
              <span>{{ mailMode && replyMail ? replyMail.sender : selected.peer?.maskedIdentifier }}</span>
            </div>
            <InboxMailPanel v-if="replyMail && canReply && threadVisible" v-show="mailMode" ref="mailPanel" joined :active="mailMode"
              :key="replyMail.id" :mail="replyMail" :can-reply="canReply" :admin="isAdmin" />
            <div v-show="!mailMode" class="inbox__composer">

              <!-- 发送前新来信确认条 -->
              <Alert
                v-if="confirmSendDespiteNewIncoming"
                type="warning"
                show-icon
                message="刚收到对方新消息，确认继续发送当前草稿吗？（正文与已选附件均已保留）"
              >
                <template #action>
                  <Space :size="6">
                    <Button size="small" @click="cancelSendAndViewNew">先看新消息</Button>
                    <Button size="small" type="primary" :disabled="sendDisabled" @click="sendReply">确认继续发送</Button>
                  </Space>
                </template>
              </Alert>

              <!-- 结构化 409 拦截反馈与一键恢复 -->
              <div
                v-if="guardError"
                class="inbox__guard-card"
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

              <!-- 仅在发送失败或结果待核/部分失败时展示警示条，成功发送零弹窗噪音 -->
              <div
                v-if="showCommandBanner && command"
                class="inbox__cmd-alert"
                role="status"
                data-gs="inbox-command-status"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <Space :size="6">
                    <span>发送异常：</span>
                    <Tag :color="deliveryItemTagColor(command.deliveryStatus || command.status)">
                      {{ deliveryStatusLabel(command.deliveryStatus || command.status) }}
                    </Tag>
                    <span v-if="command.errorCode" class="text-[var(--gs-danger-fg)]">{{ sendUncertainOrPartial ? '请核对手机记录' : '请检查账号连接和消息内容' }}</span>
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
                    class="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--gs-surface)] px-2.5 py-1"
                  >
                    <span class="truncate">#{{ item.itemIndex + 1 }} · {{ item.filename || (item.itemKind === 'text' ? '正文' : mediaCategoryLabel(item.itemKind)) }}</span>
                    <Space :size="4">
                      <Tag :color="deliveryItemTagColor(item.status)">{{ deliveryStatusLabel(item.status) }}</Tag>
                      <span v-if="item.errorCode" class="text-[var(--gs-danger-fg)]">{{ item.status === 'failed' ? '请检查内容和账号连接' : '请先核对手机记录' }}</span>
                    </Space>
                  </div>
                </div>
              </div>

              <!-- 已引用的客户原话条 -->
              <div v-if="quotedSourceMessage" class="inbox__context-pill">
                <span class="truncate text-[var(--gs-fg-2)]">
                  <strong>引用原话：</strong>{{ (quotedSourceMessage.content ?? '').slice(0, 120) || '[附件消息]' }}
                </span>
                <Button type="link" size="small" @click="clearQuotedSource">移除引用</Button>
              </div>

              <!-- 已绑定的单客报价条 -->
              <div v-if="boundQuote" class="inbox__quote-pill">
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

              <details v-if="assistance.available" :key="selected.id" class="max-h-56 overflow-auto text-sm">
                <summary class="cursor-pointer">{{ $t('communicationChat.suggest') }}</summary>
                <p>{{ $t('communicationChat.stub') }}</p>
                <div class="flex flex-wrap items-center gap-2">
                  <Input v-model:value="assistance.intent" :maxlength="2000" class="min-w-40 flex-1"
                    :aria-label="$t('communicationChat.intent')" :placeholder="$t('communicationChat.intent')" />
                  <select v-model="assistance.language" :aria-label="$t('communicationChat.language')">
                    <option value="">{{ $t('communicationChat.auto') }}</option>
                    <option v-for="option in replyLanguages" :key="option.value" :value="option.value">
                      {{ option.label }}
                    </option>
                  </select>
                  <Button :loading="assistance.generating" @click="assistance.generate">
                    {{ $t('communicationChat.generate') }}
                  </Button>
                </div>
                <p v-if="assistance.notice" role="status">{{ $t('communicationChat.' + assistance.notice) }}</p>
                <template v-if="assistance.suggestion">
                  <small v-if="assistance.suggestion.coverage === 'partial'">{{ $t('communicationChat.partial') }}</small>
                  <p class="whitespace-pre-wrap break-words" dir="auto" :lang="assistance.suggestion.language">{{ assistance.suggestion.reply }}</p>
                  <strong>{{ $t('communicationChat.display') }}</strong>
                  <p class="whitespace-pre-wrap break-words" dir="auto">{{ assistance.suggestion.displayReply }}</p>
                  <Button size="small" @click="copySuggestion">{{ $t('communicationChat.copy') }}</Button>
                  <Button size="small" :disabled="sending" @click="adoptSuggestion">{{ $t('communicationChat.use') }}</Button>
                </template>
              </details>

              <ReviewedDraftPicker
                purpose="whatsapp"
                :options="reviewed.options.value"
                :active="reviewed.active.value"
                :edited="reviewed.edited.value"
                :disabled="disconnected || sending"
                @choose="reviewed.choose"
                @clear="reviewed.clear"
              />

              <!-- 已选附件清单 -->
              <div
                v-if="selectedFiles.length || rejectedFiles.length"
                class="inbox__manifest"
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
                      class="flex items-center justify-between gap-2 rounded-lg bg-[var(--gs-surface)] px-2.5 py-1"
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
                  class="grid gap-1 rounded-lg bg-[var(--gs-danger-bg)] p-2"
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

              <!-- M3 组合输入胶囊 -->
              <div class="inbox__composer-box">
                <Input.TextArea
                  ref="textareaRef"
                  v-model:value="replyText"
                  :auto-size="{ minRows: 2, maxRows: 5 }"
                  :bordered="false"
                  :disabled="disconnected || sending"
                  :maxlength="20000"
                  class="inbox__textarea"
                  placeholder="输入 WhatsApp 消息…"
                  @keydown="handleComposerKeydown"
                />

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
                    <button
                      type="button"
                      class="m3-chip-btn"
                      :disabled="disconnected || sending || Boolean(boundQuote && useQuoteAttachments)"
                      @click="triggerFilePick"
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <path d="M21.44 11.05l-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 0 1 4.95 4.95l-8.49 8.48a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                      <span>附件 ({{ selectedFiles.length }}/{{ CHAT_MAX_ATTACHMENTS }})</span>
                    </button>
                    <button
                      type="button"
                      class="m3-chip-btn"
                      @click="openRightTab('quotes', true)"
                    >
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <path d="M7 3h10a2 2 0 0 1 2 2v16l-3.5-2-3.5 2-3.5-2L5 21V5a2 2 0 0 1 2-2z" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
                        <path d="M9 9h6M9 13h4" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
                      </svg>
                      <span>单客报价</span>
                    </button>
                  </div>

                  <div class="inbox__composer-right">
                    <span class="inbox__shortcut">Ctrl+Enter</span>
                    <button
                      type="button"
                      class="m3-send-btn"
                      :aria-busy="sending"
                      :class="{ 'is-sending': sending }"
                      :disabled="sendDisabled"
                      data-gs="inbox-send-btn"
                      @click="attemptSend"
                    >
                      <svg
                        v-if="sending"
                        width="15"
                        height="15"
                        viewBox="0 0 24 24"
                        fill="none"
                        aria-hidden="true"
                      >
                        <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2.2" stroke-dasharray="36 20" stroke-linecap="round" />
                      </svg>
                      <svg
                        v-else
                        width="15"
                        height="15"
                        viewBox="0 0 24 24"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                      <span>{{ sending ? '发送中…' : sendUncertainOrPartial ? '待核回执' : '发送回复' }}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- 未选中会话时的空态主区 -->
          <section v-else class="inbox__main inbox__main--empty">
            <div class="inbox__empty-topbar">
              <Tooltip v-if="leftCollapsed" title="展开会话列表" placement="bottom">
                <button
                  type="button"
                  class="m3-icon-btn"
                  aria-label="展开会话列表"
                  @click="toggleLeftSidebar"
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" stroke-width="1.75" />
                    <path d="M9 4v16" stroke="currentColor" stroke-width="1.75" />
                    <path d="M13 9.5L15.5 12 13 14.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </button>
              </Tooltip>
              <span class="flex-1" />
            </div>
            <div class="inbox__empty-chat">
              <p class="inbox__empty-title">选择左侧会话开始沟通</p>
              <p class="inbox__empty-desc">
                选中任意 WhatsApp 对话即可查看手机与网页消息、发送授权报价并管理个人跟进提醒。
              </p>
            </div>
          </section>

          <!-- 右栏：客户与采购 / 单客报价 / 我的提醒（展开态 + M3 折叠导航轨） -->
          <aside v-if="singleMail" class="inbox__right" aria-label="邮件资料">
            <div class="inbox__right-body">
              <InboxMailDetails :mail="singleMail" :linked="!!matchedChat" @chat="openMatchedChat" @open="openLetter(singleMail)" />
            </div>
          </aside>
          <aside
            v-if="selected && activeChat"
            class="inbox__right"
            :class="{ 'is-collapsed': rightCollapsed }"
            aria-label="客户资料、单客报价与个人提醒"
          >
            <!-- 折叠态：52px M3 垂直导航轨 -->
            <div v-if="rightCollapsed" class="inbox__rail">
              <div class="inbox__rail-top">
                <Tooltip title="展开右侧面板" placement="left">
                  <button
                    type="button"
                    class="m3-icon-btn"
                    aria-label="展开右侧面板"
                    @click="toggleRightPanel"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" stroke-width="1.75" />
                      <path d="M15 4v16" stroke="currentColor" stroke-width="1.75" />
                      <path d="M11 9.5L8.5 12l2.5 2.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </button>
                </Tooltip>
              </div>

              <div class="inbox__rail-divider" aria-hidden="true" />

              <div class="inbox__rail-nav" role="tablist" aria-orientation="vertical" aria-label="右侧功能面板">
                <Tooltip title="客户与采购" placement="left">
                  <button
                    type="button"
                    role="tab"
                    class="m3-rail-btn"
                    :class="{ 'is-active': rightTab === 'customer' }"
                    :aria-selected="rightTab === 'customer'"
                    aria-label="客户与采购"
                    @click="openRightTab('customer')"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <circle cx="12" cy="8" r="4" stroke="currentColor" stroke-width="1.75" />
                      <path d="M4.5 20c1.2-3.6 4.1-5.5 7.5-5.5s6.3 1.9 7.5 5.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
                    </svg>
                  </button>
                </Tooltip>
                <Tooltip title="单客报价" placement="left">
                  <button
                    type="button"
                    role="tab"
                    class="m3-rail-btn"
                    :class="{ 'is-active': rightTab === 'quotes' }"
                    :aria-selected="rightTab === 'quotes'"
                    aria-label="单客报价"
                    @click="openRightTab('quotes')"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M7 3h10a2 2 0 0 1 2 2v16l-3.5-2-3.5 2-3.5-2L5 21V5a2 2 0 0 1 2-2z" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
                      <path d="M9 9h6M9 13h4" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
                    </svg>
                  </button>
                </Tooltip>
                <Tooltip title="我的提醒" placement="left">
                  <button
                    type="button"
                    role="tab"
                    class="m3-rail-btn"
                    :class="{ 'is-active': rightTab === 'reminders' }"
                    :aria-selected="rightTab === 'reminders'"
                    aria-label="我的提醒"
                    @click="openRightTab('reminders')"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M18 16H6l1.4-2.1A6 6 0 0 0 8.5 10.5V9a3.5 3.5 0 1 1 7 0v1.5c0 1.2.4 2.4 1.1 3.4L18 16z" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
                      <path d="M10 19a2 2 0 0 0 4 0" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
                    </svg>
                  </button>
                </Tooltip>
              </div>
            </div>

            <!-- 展开态：顶栏（页签 + 收起图标）+ 内容区 -->
            <template v-else>
              <div class="inbox__right-head">
                <div class="m3-tabs" role="tablist" aria-label="右侧功能切换">
                  <button
                    type="button"
                    role="tab"
                    class="m3-tabs__btn"
                    :class="{ 'is-active': rightTab === 'customer' }"
                    :aria-selected="rightTab === 'customer'"
                    @click="rightTab = 'customer'"
                  >
                    客户资料
                  </button>
                  <button
                    type="button"
                    role="tab"
                    class="m3-tabs__btn"
                    :class="{ 'is-active': rightTab === 'quotes' }"
                    :aria-selected="rightTab === 'quotes'"
                    @click="rightTab = 'quotes'"
                  >
                    单客报价
                  </button>
                  <button
                    type="button"
                    role="tab"
                    class="m3-tabs__btn"
                    :class="{ 'is-active': rightTab === 'reminders' }"
                    :aria-selected="rightTab === 'reminders'"
                    @click="rightTab = 'reminders'"
                  >
                    我的提醒
                  </button>
                </div>

                <div class="inbox__right-tools">
                  <Tooltip title="收起右侧面板" placement="bottom">
                    <button
                      type="button"
                      class="m3-icon-btn"
                      aria-label="收起右侧面板"
                      @click="toggleRightPanel"
                    >
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" stroke-width="1.75" />
                        <path d="M15 4v16" stroke="currentColor" stroke-width="1.75" />
                        <path d="M9.5 9.5L12 12l-2.5 2.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
                      </svg>
                    </button>
                  </Tooltip>
                </div>
              </div>

              <div class="inbox__right-body">
                <!-- Tab 1: 客户与采购 -->
                <div v-show="rightTab === 'customer'" class="inbox__right-stack">
                  <div class="m3-card">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <strong class="text-[14px] font-semibold text-[var(--gs-fg)]">
                        {{ peerDisplayTitle(selected) }}
                      </strong>
                      <span v-if="selected.peer?.unverified" class="inbox__pill inbox__pill--warn">
                        未核实
                      </span>
                    </div>
                    <dl class="inbox__kv-list">
                      <div v-if="recentReply?.sender" class="inbox__kv-row">
                        <dt>邮件</dt><dd>{{ recentReply.sender }}</dd>
                      </div>
                      <div v-if="peerCompanyLabel(selected)" class="inbox__kv-row">
                        <dt>关联公司</dt>
                        <dd>{{ peerCompanyLabel(selected) }}</dd>
                      </div>
                      <div v-if="selected.peer?.maskedIdentifier" class="inbox__kv-row">
                        <dt>对端标识</dt>
                        <dd class="tabular-nums">{{ selected.peer.maskedIdentifier }}</dd>
                      </div>
                      <div v-if="selected.peer?.stableShortCode" class="inbox__kv-row">
                        <dt>会话短号</dt>
                        <dd class="tabular-nums">{{ selected.peer.stableShortCode }}</dd>
                      </div>
                      <div v-if="selected.channelDisplayName" class="inbox__kv-row">
                        <dt>我方业务号</dt>
                        <dd class="tabular-nums">{{ selected.channelDisplayName }}</dd>
                      </div>
                    </dl>
                  </div>

                  <div class="m3-card">
                    <InboxBuyerLead
                      :key="selected.id"
                      :conversation-id="selected.id"
                      @updated="refreshSelectedConversationHeader"
                    />
                  </div>

                  <div class="m3-card">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <strong class="text-[13px] font-semibold text-[var(--gs-fg)]">关联采购项目</strong>
                      <Button
                        size="small"
                        type="primary"
                        class="inbox__pill-btn"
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
                    </div>

                    <div v-if="selected.relatedProjects?.length" class="grid gap-1.5">
                      <div
                        v-for="proj in selected.relatedProjects"
                        :key="proj.id"
                        class="project-row"
                      >
                        <span class="font-medium text-[var(--gs-fg)]">{{ proj.title }}</span>
                        <Space :size="4">
                          <Tag>{{ purchaseLabel(proj.state) }}</Tag>
                          <span v-if="proj.buyerName" class="text-[var(--gs-fg-muted)]">{{ proj.buyerName }}</span>
                        </Space>
                      </div>
                    </div>
                    <p v-else class="m-0 text-xs leading-relaxed text-[var(--gs-fg-muted)]">
                      暂未关联采购项目，可在客户消息上点击「归入采购」一步归单。
                    </p>

                    <InboxMailPause
                      v-if="assistance.mailPause && !narrowDrawerOpen && rightTab === 'customer'"
                      :key="selected.id"
                      :conversation-id="selected.id"
                    />
                    <div class="project-links" data-gs="inbox-purchase-entry">
                      <Button size="small" @click="openRightTab('quotes')">单客报价</Button>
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
                  <div class="m3-card">
                    <div class="flex items-center justify-between">
                      <button type="button" @click="openRightTab('reminders')"><strong>我的提醒</strong></button>
                      <Button type="text" size="small" aria-label="新建提醒" @click="remindersPanelRef?.openCreateModal()">＋</Button>
                    </div>
                    <button v-if="remindersPanelRef?.nextReminder" type="button" class="reminder-preview" @click="openRightTab('reminders')">
                      {{ remindersPanelRef.nextReminder.note }}
                      <small>{{ formatStamp(remindersPanelRef.nextReminder.dueAt) }}</small>
                    </button>
                  </div>
                  <div v-if="attachedFiles.length" class="m3-card">
                    <strong>共享文件 · {{ attachedFiles.length }}</strong>
                    <a v-for="{ file, message } in attachedFiles" :key="file.id"
                      :href="chatApi.attachmentPath(selected.id, message.id, file.id, { download: true })">
                      {{ file.filename || mediaCategoryLabel(mediaCategoryOf(file.mimeType, file.mediaCategory)) }}
                    </a>
                  </div>
                </div>

                <!-- Tab 2: 单客报价 -->
                <div v-show="rightTab === 'quotes'">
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
                </div>

                <!-- Tab 3: 我的提醒 -->
                <div v-show="rightTab === 'reminders'">
                  <InboxRemindersPanel
                    ref="remindersPanelRef"
                    :conversation-id="selected.id"
                    @open-conversation="(cid) => selectConversation(cid)"
                  />
                </div>
              </div>
            </template>
          </aside>
        </div>
      </div>

      <Drawer v-if="singleMail" v-model:open="mailDrawerOpen" title="邮件资料" :width="380" destroy-on-close>
        <InboxMailDetails :mail="singleMail" :linked="!!matchedChat" @chat="openMatchedChat" @open="openLetter(singleMail)" />
      </Drawer>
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
              <div class="m3-card">
                <InboxBuyerLead
                  :key="`drawer-${selected.id}`"
                  :conversation-id="selected.id"
                  @updated="refreshSelectedConversationHeader"
                />
              </div>
              <InboxMailPause
                v-if="assistance.mailPause && narrowDrawerOpen && rightTab === 'customer'"
                :key="selected.id"
                :conversation-id="selected.id"
              />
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

      <!-- 手工补记弹窗 -->
      <InboxManualNoteModal
        v-if="selected"
        v-model:open="manualNoteModalOpen"
        :conversation-id="selected.id"
        @created="handleManualNoteCreated"
      />

      <!-- 一步归入采购弹窗 -->
      <InboxAssignPurchaseModal
        v-if="selected"
        v-model:open="assignModalOpen"
        :conversation="selected"
        :incoming-messages="incomingMessages"
        :has-more-messages="Boolean(messageCursor)"
        :load-history="loadAssignmentHistory"
        :history-busy="loadingOlder || messagesLoading"
        :initial-message-ids="assignInitialMessageIds"
        @assigned="handlePurchaseAssigned"
      />

      <!-- 图片放大预览弹窗 -->
      <Modal
        :open="Boolean(imagePreviewUrl)"
        :title="imagePreviewName"
        :footer="null"
        :width="760"
        @cancel="imagePreviewUrl = null"
      >
        <div v-if="imagePreviewUrl" class="flex flex-col items-center gap-3 pt-2">
          <img :src="imagePreviewUrl" :alt="imagePreviewName" class="max-h-[70vh] max-w-full rounded-xl object-contain" />
          <a :href="`${imagePreviewUrl}?download=1`" class="text-sm text-[var(--gs-accent-fg)]">下载原图</a>
        </div>
      </Modal>

      <!-- 视频预览弹窗 -->
      <InboxCommitment
        v-if="commitmentVisible && commitmentTarget && selectedId"
        :key="commitmentTarget.version"
        :conversation-id="selectedId"
        :message-id="commitmentTarget.id"
        :source="commitmentTarget.source"
        :version="commitmentTarget.version"
        @close="closeCommitment"
        @created="commitmentCreated"
      />
      <Modal
        :open="Boolean(videoPreviewUrl)"
        :title="videoPreviewName"
        :footer="null"
        :width="760"
        destroy-on-close
        @cancel="videoPreviewUrl = null"
      >
        <div v-if="videoPreviewUrl" class="flex flex-col items-center gap-3 pt-2">
          <video :src="videoPreviewUrl" controls class="max-h-[70vh] max-w-full rounded-xl" />
          <a :href="`${videoPreviewUrl}?download=1`" class="text-sm text-[var(--gs-accent-fg)]">下载视频</a>
        </div>
      </Modal>
    </template>

    <section v-else-if="channel === 'whatsapp'" class="inbox__disabled" data-gs="inbox-disabled">
      <p class="inbox__empty-title">当前工作空间尚未开通个人 WhatsApp 试点</p>
      <p class="inbox__empty-desc">开通并绑定 WhatsApp 账号后，可在此统一收发买家消息、管理报价并设个人跟进提醒。</p>
    </section>
  </div>
</template>

<style scoped>
.inbox-workspace {
  width: 100%;
  height: calc(100dvh - 48px);
  min-height: 520px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px;
  background: var(--gs-inbox-canvas);
  overflow: hidden;
}

.inbox__banners {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
}

.inbox-grid {
  flex: 1;
  min-height: 0;
  width: 100%;
  min-width: 0;
  display: flex;
}

.inbox__shell {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  gap: 8px;
}

/* ==========================================================================
   Shared M3 Interactive Controls (Zero Layout Shift)
   ========================================================================== */
.m3-icon-btn {
  position: relative;
  width: 32px;
  height: 32px;
  flex-shrink: 0;
  border: 0;
  border-radius: 9999px;
  background: transparent;
  color: var(--gs-fg-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 150ms var(--gs-inbox-ease), color 150ms var(--gs-inbox-ease);
}

.m3-icon-btn:hover {
  background: var(--gs-inbox-surface-high);
  color: var(--gs-fg);
}

.m3-icon-btn:active {
  opacity: 0.85;
}

.m3-icon-btn:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

.m3-icon-btn[aria-busy='true'] {
  color: var(--gs-accent);
  background: var(--gs-accent-soft);
}

.m3-tonal-btn {
  height: 30px;
  padding: 0 12px;
  border: 0;
  border-radius: 9999px;
  background: var(--gs-inbox-surface-high);
  color: var(--gs-fg-2);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background-color 150ms var(--gs-inbox-ease), color 150ms var(--gs-inbox-ease);
}

.m3-tonal-btn:hover:not(:disabled) {
  background: var(--gs-inbox-primary-container);
  color: var(--gs-inbox-on-primary-container);
}

.m3-tonal-btn.is-active {
  background: var(--gs-accent);
  color: var(--gs-accent-cta-fg);
}

.m3-tonal-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.m3-tonal-btn:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

/* ==========================================================================
   左栏：工作清单 (Smooth Collapsible)
   ========================================================================== */
.inbox__sidebar {
  width: 100%;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-radius: 16px;
  border: 1px solid var(--gs-inbox-outline-variant);
  background: var(--gs-inbox-surface);
  overflow: hidden;
  transition: opacity 150ms var(--gs-inbox-ease), border-color 150ms var(--gs-inbox-ease);
}

.inbox__sidebar-head {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 12px 10px;
  border-bottom: 1px solid var(--gs-inbox-outline-variant);
  background: var(--gs-inbox-surface);
}

.inbox__sidebar-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.inbox__sidebar-title-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.inbox__sidebar-title {
  margin: 0;
  line-height: inherit;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--gs-fg);
}

.inbox__count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 20px;
  padding: 0 7px;
  border-radius: 9999px;
  background: var(--gs-inbox-surface-high);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--gs-fg-muted);
}

/* M3 胶囊搜索框 */
.m3-search {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 12px;
  border-radius: 9999px;
  background: var(--gs-inbox-surface-high);
  border: 1.5px solid transparent;
  transition: background-color 150ms var(--gs-inbox-ease), border-color 150ms var(--gs-inbox-ease);
}

.m3-search:focus-within {
  background: var(--gs-inbox-surface);
  border-color: var(--gs-accent);
}

.m3-search__icon {
  flex-shrink: 0;
  color: var(--gs-fg-muted);
}

.m3-search__input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  font-size: 12.5px;
  color: var(--gs-fg);
}

.m3-search__input::placeholder {
  color: var(--gs-fg-placeholder);
}

.m3-search__clear {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  border: 0;
  border-radius: 9999px;
  background: transparent;
  color: var(--gs-fg-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.m3-search__clear:hover {
  background: color-mix(in srgb, var(--gs-fg) 8%, transparent);
  color: var(--gs-fg);
}

/* M3 分段筛选器 */
.m3-segmented {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  padding: 3px;
  border-radius: 9999px;
  background: var(--gs-inbox-surface-high);
  gap: 2px;
}

.m3-segmented__item {
  height: 28px;
  border: 0;
  border-radius: 9999px;
  background: transparent;
  font-size: 12px;
  font-weight: 500;
  color: var(--gs-fg-muted);
  cursor: pointer;
  transition: background-color 150ms var(--gs-inbox-ease), color 150ms var(--gs-inbox-ease), box-shadow 150ms var(--gs-inbox-ease);
}

.m3-segmented__item:hover:not(.is-active) {
  color: var(--gs-fg);
}

.m3-segmented__item.is-active {
  background: var(--gs-inbox-surface);
  color: var(--gs-accent-fg);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}

.m3-segmented__item:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

.inbox__conv-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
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
  border: 0;
  border-radius: 14px;
  background: transparent;
  color: var(--gs-fg);
  text-align: left;
  cursor: pointer;
  transition: background-color 150ms var(--gs-inbox-ease);
}

.inbox__conv:hover {
  background: var(--gs-inbox-surface-low);
}

.inbox__conv:active {
  opacity: 0.85;
}

.inbox__conv.is-active {
  background: var(--gs-inbox-primary-container);
}

.inbox__conv:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: -2px;
}

.inbox__avatar {
  flex-shrink: 0;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--gs-inbox-primary-container);
  color: var(--gs-inbox-on-primary-container);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.01em;
}

.inbox__conv.is-active .inbox__avatar {
  background: var(--gs-accent);
  color: var(--gs-accent-cta-fg);
}

.inbox__avatar--head {
  width: 38px;
  height: 38px;
  font-size: 13.5px;
}

.inbox__conv-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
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
  gap: 5px;
  min-width: 0;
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

.inbox__conv-company {
  min-width: 0;
  color: var(--gs-fg-muted);
}

.inbox__conv-preview-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  margin-top: 1px;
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
  padding: 0 6px;
  height: 18px;
  border-radius: 9999px;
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
  margin-top: 3px;
}

.inbox__proj-chip {
  max-width: 116px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--gs-inbox-surface-high);
  font-size: 10.5px;
  color: var(--gs-fg-2);
}

.inbox__proj-more {
  font-size: 10.5px;
  color: var(--gs-fg-muted);
}

.inbox__load-more {
  margin-top: 4px;
  height: 32px;
  border: 0;
  border-radius: 9999px;
  background: var(--gs-inbox-surface-low);
  color: var(--gs-accent-fg);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 150ms var(--gs-inbox-ease);
}

.inbox__load-more:hover:not(:disabled) {
  background: var(--gs-inbox-primary-container);
}

.inbox__load-more:disabled {
  opacity: 0.6;
  cursor: wait;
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

/* ==========================================================================
   中栏：核心消息区 (Primary Elevated Surface)
   ========================================================================== */
.inbox__main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-radius: 16px;
  border: 1px solid var(--gs-inbox-outline-variant);
  background: var(--gs-inbox-surface);
  overflow: hidden;
}

.inbox__main--empty {
  position: relative;
  background: var(--gs-inbox-surface);
}

.inbox__empty-topbar {
  display: flex;
  align-items: center;
  padding: 10px 14px;
}

.inbox__thread-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 58px;
  padding: 9px 16px;
  border-bottom: 1px solid var(--gs-inbox-outline-variant);
  background: var(--gs-inbox-surface);
  flex-shrink: 0;
}

.inbox__thread-id {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.inbox__expand-left-btn {
  position: relative;
}

.inbox__expand-dot {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--gs-accent);
  box-shadow: 0 0 0 2px var(--gs-inbox-surface);
}

.inbox__thread-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.inbox__thread-title-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.inbox__thread-name {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--gs-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.inbox__thread-company {
  font-size: 12px;
  font-weight: 500;
  color: var(--gs-fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 280px;
}

.inbox__thread-sub-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--gs-fg-muted);
}

.inbox__conn-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 500;
}

.inbox__conn-chip--success { color: var(--gs-success-fg); }
.inbox__conn-chip--warning { color: var(--gs-warn-fg); }
.inbox__conn-chip--danger { color: var(--gs-danger-fg); }
.inbox__conn-chip--neutral { color: var(--gs-fg-muted); }

.inbox__thread-acct {
  font-variant-numeric: tabular-nums;
  color: var(--gs-fg-muted);
}

.inbox__thread-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.inbox__back-btn,
.inbox__drawer-trigger {
  display: inline-flex;
}

.inbox__multiselect-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 16px;
  background: var(--gs-inbox-primary-container);
  color: var(--gs-inbox-on-primary-container);
  font-size: 12px;
  font-weight: 500;
  border-bottom: 1px solid var(--gs-inbox-outline-variant);
}

/* ==========================================================================
   消息流画布与极简气泡 (WhatsApp × Material Design 3)
   ========================================================================== */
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
  scrollbar-gutter: stable;
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  background: var(--gs-inbox-chat-bg);
  scrollbar-width: thin;
}

.inbox__date-divider {
  display: flex;
  justify-content: center;
  margin: 6px 0 2px;
}

.inbox__date-divider span {
  padding: 3px 12px;
  border-radius: 9999px;
  background: var(--gs-inbox-surface-high);
  color: var(--gs-fg-muted);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.inbox__older {
  display: flex;
  justify-content: center;
  margin-bottom: 4px;
}

.inbox__older-btn {
  min-width: 112px;
  height: 28px;
  padding: 0 14px;
  border: 1px solid var(--gs-inbox-outline-variant);
  border-radius: 9999px;
  background: var(--gs-inbox-surface);
  color: var(--gs-fg-2);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 150ms var(--gs-inbox-ease), color 150ms var(--gs-inbox-ease);
}

.inbox__older-btn:hover:not(:disabled) {
  background: var(--gs-inbox-primary-container);
  color: var(--gs-inbox-on-primary-container);
  border-color: transparent;
}

.inbox__older-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}

.inbox__msg-skeleton {
  max-width: 420px;
  padding: 12px;
}

.inbox__manual-note {
  align-self: center;
  width: min(520px, 92%);
  padding: 10px 14px;
  border-radius: 14px;
  border: 1px dashed var(--gs-warn);
  background: var(--gs-warn-bg);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.inbox__manual-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--gs-fg-muted);
}

.inbox__manual-actor {
  font-weight: 600;
  color: var(--gs-fg-2);
}

.inbox__manual-time {
  font-variant-numeric: tabular-nums;
}

.inbox__manual-footnote {
  font-size: 11px;
  color: var(--gs-fg-muted);
}

.inbox__msg-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
}

.inbox__msg-row.is-in {
  justify-content: flex-start;
}

.inbox__msg-row.is-out {
  justify-content: flex-end;
}

.inbox__msg-check {
  margin-top: 10px;
  flex-shrink: 0;
}

.inbox__msg-col {
  display: flex;
  flex-direction: column;
  max-width: min(560px, 80%);
  min-width: 0;
}

.inbox__msg-row.is-in .inbox__msg-col {
  align-items: flex-start;
}

.inbox__msg-row.is-out .inbox__msg-col {
  align-items: flex-end;
}

.inbox__msg {
  position: relative;
  min-width: 72px;
  max-width: 100%;
  padding: 9px 13px 7px;
  border-radius: 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: box-shadow 150ms var(--gs-inbox-ease), border-color 150ms var(--gs-inbox-ease);
}

.inbox__msg--in {
  border-bottom-left-radius: 4px;
  background: var(--gs-inbox-surface);
  border: 1px solid var(--gs-inbox-outline-variant);
  color: var(--gs-fg);
}

.inbox__msg--out {
  border-bottom-right-radius: 4px;
  background: var(--gs-inbox-out-bubble);
  border: 1px solid var(--gs-inbox-out-bubble-border);
  color: var(--gs-inbox-out-text);
}

.inbox__msg--out.is-failed {
  border-color: var(--gs-danger-border);
}

.inbox__msg-text {
  margin: 0;
  font-size: 14px;
  line-height: 1.55;
  color: inherit;
  white-space: pre-wrap;
  word-break: break-word;
}

.inbox__bubble-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  margin-top: -1px;
  line-height: 1;
  user-select: none;
}

.inbox__device-mark {
  display: inline-flex;
  align-items: center;
  color: var(--gs-inbox-out-muted);
  opacity: 0.8;
}

.inbox__bubble-time {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--gs-fg-muted);
}

.inbox__msg--out .inbox__bubble-time {
  color: var(--gs-inbox-out-muted);
}

.inbox__status-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.inbox__status-icon--sent {
  color: var(--gs-success-fg);
}

.inbox__status-icon--pending {
  color: var(--gs-inbox-out-muted);
}

.inbox__status-icon--warn {
  color: var(--gs-warn-fg);
}

.inbox__status-icon--failed {
  color: var(--gs-danger-fg);
}

.inbox__failed-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.inbox__retry-chip {
  height: 20px;
  padding: 0 8px;
  border: 1px solid var(--gs-danger-border);
  border-radius: 9999px;
  background: var(--gs-inbox-surface);
  color: var(--gs-danger-fg);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 140ms var(--gs-inbox-ease), color 140ms var(--gs-inbox-ease);
}

.inbox__retry-chip:hover:not(:disabled) {
  background: var(--gs-danger);
  border-color: var(--gs-danger);
  color: var(--gs-on-overlay);
}

.inbox__retry-chip:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.inbox__delivery-issues {
  display: grid;
  gap: 4px;
  padding-top: 6px;
  border-top: 1px solid color-mix(in srgb, var(--gs-fg) 10%, transparent);
  font-size: 11px;
}

.inbox__delivery-issue-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.inbox__msg-unavail {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: 10px;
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
  border: 1px solid var(--gs-inbox-outline-variant);
  border-radius: 12px;
  overflow: hidden;
  background: var(--gs-inbox-surface);
  cursor: pointer;
  display: inline-block;
  width: fit-content;
  transition: opacity 150ms var(--gs-inbox-ease);
}

.inbox__img-btn:hover {
  opacity: 0.85;
}

.inbox__img {
  display: block;
  max-width: min(260px, 100%);
  max-height: 210px;
  object-fit: cover;
}

.inbox__media-card {
  display: grid;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 12px;
  border: 1px solid var(--gs-inbox-outline-variant);
  background: var(--gs-inbox-surface);
  color: var(--gs-fg);
}

.inbox__missing-card {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 12px;
  border: 1px dashed var(--gs-warn);
  background: var(--gs-warn-bg);
  font-size: 12px;
}

/* 气泡下方悬浮操作条：常态淡隐，悬停/聚焦即现 */
.inbox__msg-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 3px;
  padding: 0 2px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 150ms var(--gs-inbox-ease);
}

.inbox__msg-row:hover .inbox__msg-actions,
.inbox__msg-row:focus-within .inbox__msg-actions {
  opacity: 1;
  pointer-events: auto;
}

@media (hover: none) {
  .inbox__msg-actions {
    opacity: 1;
    pointer-events: auto;
  }
}

.inbox__msg-act {
  border: 0;
  background: transparent;
  padding: 2px 8px;
  border-radius: 9999px;
  font-size: 11px;
  font-weight: 500;
  color: var(--gs-fg-muted);
  cursor: pointer;
  transition: background-color 140ms var(--gs-inbox-ease), color 140ms var(--gs-inbox-ease);
}

.inbox__msg-act:hover {
  background: var(--gs-inbox-surface-high);
  color: var(--gs-accent-fg);
}

.inbox__msg-act:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

.inbox__new-pill {
  position: absolute;
  bottom: 14px;
  left: 50%;
  transform: translateX(-50%);
  height: 30px;
  padding: 0 14px;
  border: 0;
  border-radius: 9999px;
  background: var(--gs-accent);
  color: var(--gs-accent-cta-fg);
  font-size: 12px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  box-shadow: 0 4px 14px rgba(51, 92, 255, 0.28);
  transition: background-color 150ms var(--gs-inbox-ease);
}

.inbox__new-pill:hover {
  background: var(--gs-accent-strong);
}

/* ==========================================================================
   输入区 (M3 Elevated Capsule Composer)
   ========================================================================== */
.inbox__composer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px 12px;
  border-top: 1px solid var(--gs-inbox-outline-variant);
  background: var(--gs-inbox-surface);
  flex-shrink: 0;
}

.inbox__guard-card {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 14px;
  border: 1px solid var(--gs-warn);
  background: var(--gs-warn-bg);
  font-size: 12px;
}

.inbox__cmd-alert {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 14px;
  border: 1px solid var(--gs-inbox-outline-variant);
  background: var(--gs-inbox-surface-low);
  font-size: 12px;
}

.inbox__context-pill {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 12px;
  background: var(--gs-inbox-surface-high);
  font-size: 12px;
}

.inbox__quote-pill {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 12px;
  border-radius: 12px;
  background: var(--gs-inbox-primary-container);
  color: var(--gs-inbox-on-primary-container);
  font-size: 12px;
}

.inbox__manifest {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 14px;
  background: var(--gs-inbox-surface-low);
  border: 1px solid var(--gs-inbox-outline-variant);
  font-size: 12px;
}

.inbox__composer-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 18px;
  background: var(--gs-inbox-surface-low);
  border: 1.5px solid var(--gs-inbox-outline-variant);
  transition: border-color 150ms var(--gs-inbox-ease), background-color 150ms var(--gs-inbox-ease);
}

.inbox__composer-box:focus-within {
  background: var(--gs-inbox-surface);
  border-color: var(--gs-accent);
}

.inbox__textarea {
  font-size: 13.5px;
  line-height: 1.5;
  padding: 2px 4px;
  background: transparent;
}

.inbox__composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 2px;
}

.inbox__composer-left,
.inbox__composer-right {
  display: flex;
  align-items: center;
  gap: 6px;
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

.m3-chip-btn {
  height: 30px;
  padding: 0 11px;
  border: 0;
  border-radius: 9999px;
  background: transparent;
  color: var(--gs-fg-2);
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  transition: background-color 150ms var(--gs-inbox-ease), color 150ms var(--gs-inbox-ease);
}

.m3-chip-btn:hover:not(:disabled) {
  background: var(--gs-inbox-surface-high);
  color: var(--gs-fg);
}

.m3-chip-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.m3-chip-btn:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

.inbox__shortcut {
  font-size: 11px;
  color: var(--gs-fg-muted);
  padding-right: 2px;
}

/* 固定最小宽度发送胶囊，点击发送时仅替换图标，绝对零跳动 */
.m3-send-btn {
  min-width: 98px;
  height: 34px;
  padding: 0 16px;
  border: 0;
  border-radius: 9999px;
  background: var(--gs-accent);
  color: var(--gs-accent-cta-fg);
  font-size: 12.5px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  cursor: pointer;
  transition: background-color 150ms var(--gs-inbox-ease), opacity 150ms ease;
}

.m3-send-btn:hover:not(:disabled) {
  background: var(--gs-accent-strong);
}

.m3-send-btn:active:not(:disabled) {
  opacity: 0.85;
}

.m3-send-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.m3-send-btn:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 2px;
}

/* ==========================================================================
   右栏：客户与采购 / 单客报价 / 我的提醒 + 折叠 M3 导航轨
   ========================================================================== */
.inbox__right {
  width: 344px;
  flex-shrink: 0;
  display: none;
  flex-direction: column;
  min-height: 0;
  border-radius: 16px;
  border: 1px solid var(--gs-inbox-outline-variant);
  background: var(--gs-inbox-surface);
  overflow: hidden;
}

.inbox__right.is-collapsed {
  width: 52px;
}

.inbox__right-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  height: 52px;
  padding: 0 8px 0 10px;
  border-bottom: 1px solid var(--gs-inbox-outline-variant);
  flex-shrink: 0;
}

.m3-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}

.m3-tabs__btn {
  position: relative;
  height: 34px;
  padding: 0 10px;
  border: 0;
  border-radius: 9999px;
  background: transparent;
  color: var(--gs-fg-muted);
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 150ms var(--gs-inbox-ease), color 150ms var(--gs-inbox-ease);
}

.m3-tabs__btn:hover:not(.is-active) {
  background: var(--gs-inbox-surface-low);
  color: var(--gs-fg);
}

.m3-tabs__btn.is-active {
  background: var(--gs-inbox-primary-container);
  color: var(--gs-inbox-on-primary-container);
  font-weight: 600;
}

.m3-tabs__btn:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

.inbox__right-tools {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.inbox__right-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding: 12px;
  scrollbar-width: thin;
}

.inbox__right-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.m3-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: 14px;
  background: var(--gs-inbox-surface-low);
}

.inbox__kv-list {
  margin: 2px 0 0;
  display: grid;
  gap: 5px;
}

.inbox__kv-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
}

.inbox__kv-row dt {
  margin: 0;
  color: var(--gs-fg-muted);
  flex-shrink: 0;
}

.inbox__kv-row dd {
  margin: 0;
  color: var(--gs-fg);
  text-align: right;
  word-break: break-all;
}

.inbox__pill-btn {
  border-radius: 9999px;
  padding-inline: 12px;
}

/* M3 垂直折叠导航轨 */
.inbox__rail {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 10px 0;
  gap: 8px;
}

.inbox__rail-top,
.inbox__rail-nav {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}

.inbox__rail-divider {
  width: 24px;
  height: 1px;
  background: var(--gs-inbox-outline-variant);
  margin: 2px 0;
}

.m3-rail-btn {
  width: 36px;
  height: 32px;
  border: 0;
  border-radius: 9999px;
  background: transparent;
  color: var(--gs-fg-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 150ms var(--gs-inbox-ease), color 150ms var(--gs-inbox-ease);
}

.m3-rail-btn:hover {
  background: var(--gs-inbox-surface-high);
  color: var(--gs-fg);
}

.m3-rail-btn.is-active {
  background: var(--gs-inbox-primary-container);
  color: var(--gs-inbox-on-primary-container);
}

.m3-rail-btn:active {
  opacity: 0.85;
}

.m3-rail-btn:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

/* ==========================================================================
   空态与未开通态
   ========================================================================== */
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
  line-height: 1.55;
  color: var(--gs-fg-muted);
}

.inbox__disabled {
  margin: auto;
  max-width: 460px;
  border: 1px solid var(--gs-inbox-outline-variant);
  border-radius: 20px;
  background: var(--gs-inbox-surface);
  padding: 40px 28px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

/* ==========================================================================
   容器响应式断点
   ========================================================================== */
.inbox__thread-head { flex-wrap: wrap; }
.inbox__thread-id { flex: 1 1 auto; min-width: min(60%, 12rem); }
.inbox__thread-actions { width: 100%; justify-content: flex-end; flex-wrap: wrap; }
.inbox__collapse-left-btn,
.inbox__expand-left-btn,
.inbox__shell:not(.is-narrow-thread) .inbox__main,
.inbox__shell.is-narrow-thread .inbox__sidebar,
.inbox__shortcut {
  display: none;
}

@container (min-width: 761px) {
  .inbox__thread-head { flex-wrap: nowrap; }
  .inbox__thread-id { flex: 0 1 auto; min-width: 0; }
  .inbox__thread-actions { width: auto; justify-content: normal; flex-wrap: nowrap; }
  .inbox__sidebar { width: 260px; }
  .inbox__sidebar.is-collapsed {
    visibility: hidden;
    width: 0;
    opacity: 0;
    margin-right: -8px;
    border-color: transparent;
    pointer-events: none;
  }
  .inbox__collapse-left-btn, .inbox__expand-left-btn { display: inline-flex; }
  .inbox__shell:not(.is-narrow-thread) .inbox__main,
  .inbox__shell.is-narrow-thread .inbox__sidebar { display: flex; }
  .inbox__back-btn { display: none; }
  .inbox__shortcut { display: inline; }
}

@container (min-width: 1121px) {
  .inbox__sidebar { width: 288px; }
  .inbox__right { display: flex; }
  .inbox__drawer-trigger { display: none; }
}

@media (prefers-reduced-motion: reduce) {
  .inbox__sidebar,
  .inbox__msg-actions,
  .inbox__load-more,
  .inbox__older-btn,
  .inbox__msg,
  .inbox__retry-chip,
  .inbox__img-btn,
  .inbox__msg-act,
  .inbox__new-pill,
  .inbox__composer-box,
  .inbox__conv,
  .m3-tabs__btn,
  .m3-rail-btn,
  .m3-segmented__item,
  .m3-search,
  .m3-icon-btn,
  .m3-tonal-btn,
  .m3-chip-btn,
  .m3-send-btn {
    transition: none;
  }
}
</style>

<style scoped src="./inbox-desktop.css"></style>
