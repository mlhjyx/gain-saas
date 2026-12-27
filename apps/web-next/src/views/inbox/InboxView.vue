<script setup lang="ts">
import { formatError } from '@/utils/api-error';
import { formatBytes } from '@/utils/format';
import { canDispatchQuote } from '@/domains/inbox/quote';
import { useEntityGuard } from '@/composables/useEntityGuard';
import { listPurchaseQuotes } from '@/api/domains/purchases';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useSessionStore } from '@/stores/session';
import { createUuidV4, isUnknownOutcomeError } from '@/utils/id';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckSquare,
  Clock,
  Download,
  FileText,
  Languages,
  MessageSquarePlus,
  PanelRight,
  Paperclip,
  Quote,
  Radio,
  RefreshCw,
  Reply,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Square,
  StickyNote,
  X,
} from '@lucide/vue';
import { computed, onMounted, onUnmounted, ref, shallowReactive, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  confirmCommitmentReminder,
  createChatManualNote,
  extractChatGuardError,
  extractCommitmentCandidate,
  fileToBase64,
  getChatAttachmentUrl,
  getChatCommandStatus,
  getCommunicationCapabilities,
  listChatConversations,
  listChatMessages,
  markChatConversationRead,
  MAX_ATTACHMENT_COUNT,
  retryChatInboundAttachment,
  submitChatMessage,
  suggestChatReply,
  translateChatMessage,
  validateAttachmentBatch,
  type ChatCommandStatusView,
  type ChatConversationFilter,
  type ChatConversationView,
  type ChatGuardErrorDetail,
  type ChatManualNoteView,
  type ChatMessageView,
} from '@/api/domains/inbox';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { ChannelBrandIcon, EntityAvatar, FileTypeIcon, GainosOpticalIcon } from '@/assets/brand';
import { atelierMedia } from '@/assets/generated';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiDrawer,
  UiInput,
  UiTabs,
  type TabOption,
} from '@/components/ui';
import { sseBus } from '@/realtime/sse-bus';
import { useRealtimeStore } from '@/stores/realtime';
import InboxContextPanel from './InboxContextPanel.vue';
import InboxEmailPane from './InboxEmailPane.vue';

type InboxTopTab = 'whatsapp' | 'email';

interface PendingAttachmentItem {
  id: string;
  file: File;
  name: string;
  size: number;
  mimeType: string;
}

interface MessageTranslationEntry {
  status: 'loading' | 'translated' | 'failed';
  text?: string;
  expanded: boolean;
}

interface CommitmentDraftState {
  messageId: string;
  version: string;
  proof: string;
  expiresAt: string;
  quote: string;
  note: string;
  dueLocal: string;
  timeZone: string;
}

const write = useWriteIntent();
const { t, locale } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const realtimeStore = useRealtimeStore();

function getLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

// ── 1. 单轨 channels SSE 生命周期（严禁裸建 EventSource） ──

let releaseChannelsStream: (() => void) | null = null;
let unsubscribeSseEvents: (() => void) | null = null;

onMounted(() => {
  releaseChannelsStream = sseBus.acquireChannelsStream();
  unsubscribeSseEvents = sseBus.subscribeEvents((events) => {
    let touchesChannels = false;
    let touchesCurrentConv = false;
    for (const ev of events) {
      if (ev.type === 'channel.resource.updated') {
        touchesChannels = true;
        const evConvId = typeof ev.data?.conversationId === 'string' ? ev.data.conversationId : '';
        if (!evConvId || evConvId === selectedConversationId.value) {
          touchesCurrentConv = true;
        }
      }
    }
    if (touchesChannels) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.reminders() });
    }
    if (touchesCurrentConv && selectedConversationId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.messages(selectedConversationId.value),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.context(selectedConversationId.value),
      });
      if (trackedCommandId.value) {
        void refreshCommandStatus(trackedCommandId.value);
      }
    }
  });
});

onUnmounted(() => {
  stopCommandPollTimer();
  unsubscribeSseEvents?.();
  unsubscribeSseEvents = null;
  releaseChannelsStream?.();
  releaseChannelsStream = null;
});

// ── 2. 通道能力与顶切 Tab ──

const capabilitiesQuery = useQuery({
  queryKey: queryKeys.inbox.capabilities(),
  queryFn: () => getCommunicationCapabilities(),
});

const activeTopTab = ref<InboxTopTab>(route.query.tab === 'email' ? 'email' : 'whatsapp');

watch(
  () => route.query.tab,
  (val) => {
    if (val === 'email' && activeTopTab.value !== 'email') activeTopTab.value = 'email';
    if (val === 'whatsapp' && activeTopTab.value !== 'whatsapp') activeTopTab.value = 'whatsapp';
  },
);

const topTabOptions = computed<TabOption[]>(() => [
  { value: 'whatsapp', label: t('inbox.tabs.whatsapp') },
  { value: 'email', label: t('inbox.tabs.email') },
]);

function handleTopTabUpdate(val: string) {
  const next: InboxTopTab = val === 'email' ? 'email' : 'whatsapp';
  activeTopTab.value = next;
  if (route.query.tab !== next) {
    void router.replace({ query: { ...route.query, tab: next } });
  }
}

const sseBadgeTone = computed<'success' | 'warning' | 'danger' | 'neutral'>(() => {
  switch (realtimeStore.health) {
    case 'connected':
      return 'success';
    case 'reconnecting':
    case 'degraded':
      return 'warning';
    case 'maintenance':
      return 'danger';
    default:
      return 'neutral';
  }
});

const sseHealthLabel = computed(() => {
  switch (realtimeStore.health) {
    case 'connected':
      return t('inbox.header.sseConnected');
    case 'reconnecting':
      return t('inbox.header.sseConnecting');
    case 'degraded':
      return t('inbox.header.sseDegraded');
    case 'maintenance':
      return t('inbox.header.sseMaintenance');
    default:
      return t('inbox.header.sseIdle');
  }
});

// ── 3. WhatsApp 会话列表与分页 ──

const convSearch = ref('');
const convFilter = ref<ChatConversationFilter>('all');
const extraConversations = ref<ChatConversationView[]>([]);
const nextConversationsCursor = ref<string | null>(null);
const loadingMoreConversations = ref(false);
const selectedConversationId = ref<string | null>(null);
const contextDrawerOpen = ref(false);

const conversationsQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.inbox.conversations({
      q: convSearch.value.trim(),
      filter: convFilter.value,
    }),
  ),
  queryFn: () =>
    listChatConversations({
      limit: 25,
      q: convSearch.value.trim() || undefined,
      filter: convFilter.value,
    }),
  enabled: computed(() => activeTopTab.value === 'whatsapp'),
});

watch(
  () => conversationsQuery.data.value,
  (data) => {
    extraConversations.value = [];
    nextConversationsCursor.value = data?.nextBefore ?? null;
  },
);

const allConversations = computed<ChatConversationView[]>(() => {
  const base = conversationsQuery.data.value?.items ?? [];
  if (extraConversations.value.length === 0) return base;
  const seen = new Set(base.map((c) => c.id));
  const merged = [...base];
  for (const item of extraConversations.value) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
});

async function loadMoreConversations() {
  if (!nextConversationsCursor.value || loadingMoreConversations.value) return;
  loadingMoreConversations.value = true;
  try {
    const res = await listChatConversations({
      limit: 25,
      before: nextConversationsCursor.value,
      q: convSearch.value.trim() || undefined,
      filter: convFilter.value,
    });
    extraConversations.value = [...extraConversations.value, ...res.items];
    nextConversationsCursor.value = res.nextBefore;
  } catch (err) {
    toast.error(formatError(err, t('inbox.whatsapp.loadingConversations')));
  } finally {
    loadingMoreConversations.value = false;
  }
}

const selectedConversation = computed<ChatConversationView | null>(() => {
  if (!selectedConversationId.value) return null;
  return (
    allConversations.value.find((c) => c.id === selectedConversationId.value) ??
    messagesQuery.data.value?.conversation ??
    null
  );
});

const markReadMutation = useMutation({
  mutationFn: (conversationId: string) => markChatConversationRead(conversationId, {}),
  onSuccess: () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
  },
});

function peerAvatar(item: ChatConversationView): string | undefined {
  const url = (item.peer as { avatarUrl?: unknown } | undefined)?.avatarUrl;
  return typeof url === 'string' ? url.trim() || undefined : undefined;
}

function selectConversation(conv: ChatConversationView) {
  if (selectedConversationId.value !== conv.id) {
    selectedConversationId.value = conv.id;
  }
  if ((conv.unreadCount ?? 0) > 0) {
    markReadMutation.mutate(conv.id);
  }
}

// ── 4. 当前会话消息流、更早消息、线下备注、多选归属 ──

const conversationGuard = useEntityGuard(() => selectedConversationId.value);
const olderMessages = ref<ChatMessageView[]>([]);
const nextMessagesCursor = ref<string | null>(null);
const loadingOlderMessages = ref(false);
const selectedMessageIds = ref<string[]>([]);
const quotedMessage = ref<Pick<ChatMessageView, 'id' | 'content'> | null>(null);

const messagesQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.messages(selectedConversationId.value ?? '')),
  queryFn: () => listChatMessages(selectedConversationId.value!, { limit: 30 }),
  enabled: computed(
    () => activeTopTab.value === 'whatsapp' && Boolean(selectedConversationId.value),
  ),
});

watch(
  () => messagesQuery.data.value,
  (data) => {
    olderMessages.value = [];
    nextMessagesCursor.value = data?.nextBefore ?? null;
  },
);

const displayedMessages = computed<ChatMessageView[]>(() => {
  const latest = messagesQuery.data.value?.messages ?? [];
  if (olderMessages.value.length === 0) return latest;
  const seen = new Set<string>();
  const combined: ChatMessageView[] = [];
  for (const m of [...olderMessages.value, ...latest]) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      combined.push(m);
    }
  }
  return combined;
});

const manualNotes = computed<ChatManualNoteView[]>(
  () => messagesQuery.data.value?.manualNotes ?? [],
);

async function loadOlderMessages() {
  if (!selectedConversationId.value || !nextMessagesCursor.value || loadingOlderMessages.value) {
    return;
  }
  const current = conversationGuard('older');
  loadingOlderMessages.value = true;
  try {
    const res = await listChatMessages(selectedConversationId.value, {
      limit: 30,
      before: nextMessagesCursor.value,
    });
    if (!current()) return;
    olderMessages.value = [...res.messages, ...olderMessages.value];
    nextMessagesCursor.value = res.nextBefore;
  } catch (err) {
    if (current()) toast.error(formatError(err, t('inbox.whatsapp.loadingMessages')));
  } finally {
    if (current()) loadingOlderMessages.value = false;
  }
}

function toggleSelectMessage(messageId: string) {
  if (selectedMessageIds.value.includes(messageId)) {
    selectedMessageIds.value = selectedMessageIds.value.filter((id) => id !== messageId);
  } else {
    selectedMessageIds.value = [...selectedMessageIds.value, messageId];
  }
}

function isOutgoingMessage(msg: ChatMessageView): boolean {
  return msg.direction === 'outgoing' || msg.direction === 'outbound';
}

function deliveryStatusLabel(status?: string): string {
  switch (status?.trim().toLowerCase()) {
    case 'pending':
    case 'queued': return t('inbox.whatsapp.deliveryPending');
    case 'submitted': return t('inbox.whatsapp.deliverySubmitted');
    case 'sent': return t('inbox.whatsapp.deliverySent');
    case 'delivered': return t('inbox.whatsapp.deliveryDelivered');
    case 'read': return t('inbox.whatsapp.deliveryRead');
    case 'failed': return t('inbox.whatsapp.deliveryFailed');
    case 'not_attempted': return t('inbox.whatsapp.deliveryNotAttempted');
    default: return t('inbox.whatsapp.deliveryUnknown');
  }
}

function attachmentReason(reason: string) {
  switch (reason) {
    case 'MEDIA_TOO_LARGE': return t('inbox.whatsapp.attachmentLimit');
    case 'MEDIA_CONTENT_MISMATCH': return t('inbox.whatsapp.attachmentMismatch');
    case 'MEDIA_TYPE_UNSUPPORTED': return t('inbox.whatsapp.attachmentUnsupported');
    case 'MEDIA_DOWNLOAD_FAILED': return t('inbox.whatsapp.attachmentDownloadFailed');
    default: return t('inbox.whatsapp.attachmentUnavailable');
  }
}

function deliveryTone(status?: string | null) {
  switch (status?.trim().toLowerCase()) {
    case 'failed': return 'danger';
    case 'delivered':
    case 'read': return 'success';
    case 'sent':
    case 'submitted': return 'info';
    default: return 'warning';
  }
}

// ── 5. 附件重试 & 线下沟通备注 ──

const retryingAttachmentMsgId = ref<string | null>(null);

async function handleRetryAttachment(messageId: string) {
  if (!selectedConversationId.value || retryingAttachmentMsgId.value) return;
  retryingAttachmentMsgId.value = messageId;
  try {
    await retryChatInboundAttachment(selectedConversationId.value, messageId);
    toast.success(t('inbox.whatsapp.attachmentRetrySuccess'));
    void queryClient.invalidateQueries({
      queryKey: queryKeys.inbox.messages(selectedConversationId.value),
    });
  } catch (err) {
    toast.error(formatError(err, t('inbox.whatsapp.attachmentRetryFailed')));
  } finally {
    retryingAttachmentMsgId.value = null;
  }
}

const showNoteComposer = ref(false);
const noteDraftSummary = ref('');

const createNoteMutation = useMutation({
  mutationFn: async () => {
    if (!selectedConversationId.value) throw new Error(t('inbox.whatsapp.conversationChanged'));
    return createChatManualNote(selectedConversationId.value, {
      occurredAt: new Date().toISOString(),
      summary: noteDraftSummary.value.trim(),
    });
  },
  onSuccess: () => {
    toast.success(t('inbox.whatsapp.noteSuccess'));
    noteDraftSummary.value = '';
    showNoteComposer.value = false;
    if (selectedConversationId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.messages(selectedConversationId.value),
      });
    }
  },
  onError: (err) => {
    toast.error(formatError(err, t('inbox.whatsapp.noteFailed')));
  },
});

// ── 6. 消息级 AI：翻译、回复建议、提取承诺提醒 ──

const translationTargetLang = ref<'zh' | 'en'>(locale.value === 'en-US' ? 'en' : 'zh');
const translationsMap = ref<Record<string, MessageTranslationEntry>>({});

async function handleTranslateMessage(msg: ChatMessageView, retryFailed = false) {
  if (!selectedConversationId.value) return;
  if (!msg.textVersion) {
    toast.error(t('inbox.whatsapp.translationNoVersion'));
    return;
  }
  translationsMap.value = {
    ...translationsMap.value,
    [msg.id]: { status: 'loading', expanded: true },
  };
  const id = selectedConversationId.value;
  const current = conversationGuard(`translate:${msg.id}`);
  try {
    const res = await write(`translate:${id}:${msg.id}:${translationTargetLang.value}`, {
      items: [{ messageId: msg.id, textVersion: msg.textVersion }],
      targetLanguage: translationTargetLang.value,
      ...(retryFailed ? { retryFailed: true } : {}),
    }, (body, requestId, startedAt) => translateChatMessage(id, { ...body, requestId, startedAt }, requestId));
    if (!current()) return;
    const items = Array.isArray(res.items) ? (res.items as Array<Record<string, unknown>>) : [];
    const matched = items.find((item) => item.messageId === msg.id) ?? items[0];
    if (matched && matched.status === 'translated' && typeof matched.translation === 'string') {
      translationsMap.value = {
        ...translationsMap.value,
        [msg.id]: { status: 'translated', text: matched.translation, expanded: true },
      };
    } else {
      translationsMap.value = {
        ...translationsMap.value,
        [msg.id]: { status: 'failed', expanded: true },
      };
      toast.error(t('inbox.whatsapp.translationFailed'));
    }
  } catch (err) {
    if (!current()) return;
    translationsMap.value = {
      ...translationsMap.value,
      [msg.id]: { status: 'failed', expanded: true },
    };
    toast.error(formatError(err, t('inbox.whatsapp.translationFailed')));
  }
}

function toggleTranslationExpanded(msgId: string) {
  const entry = translationsMap.value[msgId];
  if (!entry) return;
  translationsMap.value = {
    ...translationsMap.value,
    [msgId]: { ...entry, expanded: !entry.expanded },
  };
}

// AI 回复建议
const aiSuggestOpen = ref(false);
const aiSuggestIntent = ref('');
const aiSuggestLang = ref('');
const aiSuggestResult = ref<{ reply: string; displayReply: string; language: string } | null>(null);
const aiSuggestNeedsLang = ref(false);

const suggestReplyMutation = useMutation({
  mutationFn: async (current: () => boolean) => {
    const id = selectedConversationId.value;
    if (!id || !current()) throw new Error(t('inbox.whatsapp.conversationChanged'));
    return write(`suggest:${id}`, {
      language: locale.value,
      ...(aiSuggestIntent.value.trim() ? { userIntent: aiSuggestIntent.value.trim() } : {}),
      ...(aiSuggestLang.value.trim() ? { targetLanguage: aiSuggestLang.value.trim() } : {}),
    }, ({ language, ...body }, requestId, startedAt) =>
      suggestChatReply(id, { ...body, requestId, startedAt }, language, requestId));
  },
  onSuccess: (res, current) => {
    if (!current()) return;
    if (res.kind === 'needs_language') {
      aiSuggestNeedsLang.value = true;
      aiSuggestResult.value = null;
      return;
    }
    if (res.kind === 'suggestion' && typeof res.reply === 'string') {
      aiSuggestNeedsLang.value = false;
      aiSuggestResult.value = {
        reply: res.reply,
        displayReply: typeof res.displayReply === 'string' ? res.displayReply : res.reply,
        language: typeof res.language === 'string' ? res.language : '',
      };
    }
  },
  onError: (err, current) => {
    if (current()) toast.error(formatError(err, t('inbox.whatsapp.aiSuggestFailed')));
  },
});

function applyAiSuggestion() {
  if (!aiSuggestResult.value || quoteOpen.value || composerLocked.value) return;
  composerText.value = aiSuggestResult.value.reply;
  aiSuggestOpen.value = false;
}

// 提取承诺提醒 -> 弹窗确认 -> confirmCommitmentReminder
const extractingCommitmentMsgId = ref<string | null>(null);
const commitmentDialogOpen = ref(false);
const commitmentDraft = ref<CommitmentDraftState | null>(null);

async function handleExtractCommitment(msg: ChatMessageView) {
  if (!selectedConversationId.value || extractingCommitmentMsgId.value) return;
  extractingCommitmentMsgId.value = msg.id;
  const id = selectedConversationId.value;
  const current = conversationGuard('commitment');
  try {
    const version = msg.commitmentVersion ?? msg.textVersion ?? 'v1';
    const res = await write(`extract:${id}:${msg.id}`, { messageId: msg.id, version },
      (body, requestId, startedAt) => extractCommitmentCandidate(id, { ...body, requestId, startedAt }, requestId));
    if (!current()) return;
    if (res.kind !== 'candidate' || typeof res.proof !== 'string' || typeof res.expiresAt !== 'string') {
      toast.info(t('inbox.whatsapp.commitmentNone'));
      return;
    }
    const hint = typeof res.dateHint === 'string' && res.dateHint ? dayjs(res.dateHint) : null;
    const defaultDue =
      hint && hint.isValid()
        ? hint.format('YYYY-MM-DDTHH:mm')
        : dayjs().add(1, 'day').hour(10).minute(0).format('YYYY-MM-DDTHH:mm');

    commitmentDraft.value = {
      messageId: msg.id,
      version,
      proof: res.proof,
      expiresAt: res.expiresAt,
      quote: typeof res.quote === 'string' ? res.quote : msg.content ?? '',
      note: typeof res.note === 'string' ? res.note : '',
      dueLocal: defaultDue,
      timeZone: getLocalTimeZone(),
    };
    commitmentDialogOpen.value = true;
  } catch (err) {
    if (current()) toast.error(formatError(err, t('inbox.whatsapp.commitmentErrorGeneric')));
  } finally {
    if (current()) extractingCommitmentMsgId.value = null;
  }
}

const confirmCommitmentMutation = useMutation({
  mutationFn: async (current: () => boolean) => {
    if (!current()) throw new Error(t('inbox.whatsapp.conversationChanged'));
    if (!selectedConversationId.value || !commitmentDraft.value) {
      throw new Error(t('inbox.whatsapp.commitmentErrorChanged'));
    }
    const d = commitmentDraft.value;
    const id = selectedConversationId.value;
    return write(`confirm:${id}:${d.messageId}`, {
        messageId: d.messageId,
        version: d.version,
        proof: d.proof,
        expiresAt: d.expiresAt,
        confirmed: true,
        dueAt: dayjs(d.dueLocal).toISOString(),
        timeZone: d.timeZone || getLocalTimeZone(),
        note: d.note.trim(),
    }, (body, requestId) => confirmCommitmentReminder(id, { ...body, requestId }, requestId));
  },
  onSuccess: (_res, current) => {
    if (!current()) return;
    commitmentDialogOpen.value = false;
    commitmentDraft.value = null;
    toast.success(t('inbox.whatsapp.commitmentSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.reminders() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.today.reminders() });
  },
  onError: (err, current) => {
    if (!current()) return;
    if (err instanceof ApiError && err.status === 410) {
      toast.error(t('inbox.whatsapp.commitmentErrorExpired'));
      return;
    }
    if (err instanceof ApiError && (err.status === 409 || err.status === 422)) {
      toast.error(t('inbox.whatsapp.commitmentErrorChanged'));
      return;
    }
    toast.error(formatError(err, t('inbox.whatsapp.commitmentErrorGeneric')));
  },
});

// ── 7. 发送区：严格附件批次校验 + 稳定 UUID Idempotency-Key + 异步投递追踪 ──

const composerText = ref('');
const pendingAttachments = ref<PendingAttachmentItem[]>([]);
const attachmentInputRef = ref<HTMLInputElement | null>(null);
const draftIdempotencyKey = ref<string>(createUuidV4());
const sessionStore = useSessionStore();
interface PendingMessage {
  snapshot: ComposerSnapshot;
  sending: boolean;
}
const pendingMessages = sessionStore.sessionResource('wa-regular-sends', () =>
  shallowReactive(new Map<string, PendingMessage>()));
const pendingMessage = computed(() => pendingMessages.get(selectedConversationId.value ?? ''));
const checkedMessage = shallowRef<PendingMessage>();
const quoteRetry = ref(false);
const retryPendingSameIntent = computed(() => quoteRetry.value || !!pendingMessage.value);
const composerLocked = computed(() => retryPendingSameIntent.value || sendMessageMutation.isPending.value);
const canResolveMessage = computed(() => {
  const intent = pendingMessage.value;
  return !!intent && !intent.sending && checkedMessage.value === intent && currentComposer(intent.snapshot);
});
const sendGuardError = ref<ChatGuardErrorDetail | null>(null);

const trackedCommandId = ref<string | null>(null);
const trackedCommandStatus = ref<ChatCommandStatusView | null>(null);
let commandPollTimer: ReturnType<typeof setInterval> | null = null;
let commandPollAttempts = 0;

function stopCommandPollTimer() {
  if (commandPollTimer) {
    clearInterval(commandPollTimer);
    commandPollTimer = null;
  }
}

async function refreshCommandStatus(commandId: string) {
  try {
    const status = await getChatCommandStatus(commandId);
    if (trackedCommandId.value !== commandId) return;
    trackedCommandStatus.value = status;
    const isTerminal =
      status.deliveryStatus === 'submitted' ||
      status.deliveryStatus === 'failed' ||
      status.status === 'completed' ||
      status.status === 'failed';
    if (isTerminal) {
      stopCommandPollTimer();
      if (selectedConversationId.value) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.inbox.messages(selectedConversationId.value),
        });
        void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
      }
    }
  } catch {
    // 轮询出错静默等待下次或手动刷新
  }
}

function startTrackingCommand(commandId: string) {
  trackedCommandId.value = commandId;
  trackedCommandStatus.value = null;
  commandPollAttempts = 0;
  stopCommandPollTimer();
  void refreshCommandStatus(commandId);
  commandPollTimer = setInterval(() => {
    commandPollAttempts += 1;
    if (commandPollAttempts > 12 || !trackedCommandId.value) {
      stopCommandPollTimer();
      return;
    }
    void refreshCommandStatus(trackedCommandId.value);
  }, 2500);
}

const existingAttachmentBytes = computed(() =>
  pendingAttachments.value.reduce((acc, item) => acc + item.size, 0),
);

function handleAttachmentFileChange(event: Event) {
  const input = event.target as HTMLInputElement | null;
  const files = input?.files ? Array.from(input.files) : [];
  if (input) input.value = '';
  if (composerLocked.value || files.length === 0) return;

  const check = validateAttachmentBatch(
    files.map((f) => ({ name: f.name, size: f.size, type: f.type })),
    {
      existingCount: pendingAttachments.value.length,
      existingTotalBytes: existingAttachmentBytes.value,
    },
  );

  if (!check.ok) {
    switch (check.code) {
      case 'TOO_MANY_FILES':
        toast.error(
          t('inbox.whatsapp.attachmentErrTooMany', { maxCount: MAX_ATTACHMENT_COUNT }),
        );
        break;
      case 'EMPTY_FILE':
        toast.error(t('inbox.whatsapp.attachmentErrEmpty', { name: check.fileName ?? '' }));
        break;
      case 'SINGLE_FILE_TOO_LARGE':
        toast.error(
          t('inbox.whatsapp.attachmentErrSingleTooLarge', { name: check.fileName ?? '' }),
        );
        break;
      case 'TOTAL_SIZE_TOO_LARGE':
        toast.error(t('inbox.whatsapp.attachmentErrTotalTooLarge'));
        break;
      case 'UNSUPPORTED_MIME_TYPE':
        toast.error(
          t('inbox.whatsapp.attachmentErrUnsupportedMime', { name: check.fileName ?? '' }),
        );
        break;
    }
    return;
  }

  pendingAttachments.value = [
    ...pendingAttachments.value,
    ...files.map((f) => ({
      id: createUuidV4(),
      file: f,
      name: f.name,
      size: f.size,
      mimeType: f.type || 'application/octet-stream',
    })),
  ];
}

function removePendingAttachment(id: string) {
  if (composerLocked.value) return;
  pendingAttachments.value = pendingAttachments.value.filter((a) => a.id !== id);
}

async function checkMessageHistory() {
  const intent = pendingMessage.value;
  if (!intent || intent.sending || !currentComposer(intent.snapshot)) return;
  const current = conversationGuard('check-send');
  checkedMessage.value = undefined;
  const result = await messagesQuery.refetch();
  if (!current() || pendingMessage.value !== intent || !currentComposer(intent.snapshot)) return;
  if (result.isError || result.data?.conversation.id !== intent.snapshot.conversationId ||
      result.data.conversation.channelAccountId !== intent.snapshot.channelAccountId) {
    toast.error(t('inbox.whatsapp.historyCheckFailed'));
    return;
  }
  checkedMessage.value = intent;
}

function discardRetryIntent() {
  if (sendMessageMutation.isPending.value) return;
  if (pendingMessage.value) {
    if (canResolveMessage.value) pendingMessages.delete(pendingMessage.value.snapshot.conversationId);
    return;
  }
  quoteRetry.value = false;
  sendGuardError.value = null;
  draftIdempotencyKey.value = createUuidV4();
}

const quoteOpen = ref(false);
const quoteId = ref('');
const quoteProject = ref('');
function composeProjectQuote(projectId: string) {
  if (sendMessageMutation.isPending.value || retryPendingSameIntent.value || composerText.value.trim() ||
      pendingAttachments.value.length || quotedMessage.value) return toast.info(t('common.reviewDraftFirst'));
  contextDrawerOpen.value = false;
  quoteProject.value = projectId;
  quoteId.value = '';
  quoteOpen.value = true;
}
const quoteQuery = useQuery({
  queryKey: computed(() => queryKeys.purchases.quotesByConversation(selectedConversationId.value ?? '')),
  queryFn: () => listPurchaseQuotes({ conversationId: selectedConversationId.value!, includeFileDrafts: false }),
  enabled: computed(() => quoteOpen.value && !!selectedConversationId.value && activeTopTab.value === 'whatsapp'),
  staleTime: 0,
});
const availableQuotes = computed(() => (quoteQuery.data.value?.quotes ?? [])
  .filter(q => (!quoteProject.value || q.projectId === quoteProject.value) && canDispatchQuote(q, selectedConversation.value)));
const selectedQuote = computed(() => availableQuotes.value.find(q => q.id === quoteId.value));
watch(quoteOpen, open => {
  quoteId.value = '';
  if (!open) quoteProject.value = '';
  else aiSuggestOpen.value = false;
}, { flush: 'sync' });
const canSubmitMessage = computed(
  () =>
    Boolean(selectedConversationId.value) && (!pendingMessage.value || canResolveMessage.value) &&
    (quoteOpen.value ? !!selectedQuote.value && !quoteQuery.isFetching.value && !quoteQuery.isError.value
      : composerText.value.trim().length > 0 || pendingAttachments.value.length > 0),
);

let composerMounted = true;
onUnmounted(() => { composerMounted = false; });

function sendComposer() {
  const conversation = selectedConversation.value;
  if (!conversation || conversation.id !== selectedConversationId.value || sendMessageMutation.isPending.value) return;
  const intent = pendingMessage.value;
  if (intent) {
    if (!canResolveMessage.value || !currentComposer(intent.snapshot)) return;
    checkedMessage.value = undefined;
    pendingMessages.set(conversation.id, { snapshot: intent.snapshot, sending: true });
    sendMessageMutation.mutate(intent.snapshot);
    return;
  }
  const quote = quoteOpen.value ? selectedQuote.value : undefined;
  if (quoteOpen.value && (!quote || !canDispatchQuote(quote, conversation) || !canSubmitMessage.value)) return;
  sendMessageMutation.mutate(Object.freeze({
    conversationId: conversation.id,
    channelAccountId: conversation.channelAccountId,
    generation: sessionStore.sessionGeneration,
    key: draftIdempotencyKey.value,
    content: quote ? quote.renderedSummary : composerText.value.trim(),
    quoteVersionId: quote?.id,
    quotedSourceMessageId: quote ? undefined : quotedMessage.value?.id,
    quotedContent: quote ? undefined : quotedMessage.value?.content,
    attachments: Object.freeze(quote ? [] : pendingAttachments.value.map(item => Object.freeze({ ...item }))),
  }));
}

interface ComposerSnapshot {
  conversationId: string;
  channelAccountId: string;
  generation: number;
  key: string;
  quoteVersionId?: string;
  content: string;
  quotedSourceMessageId?: string;
  quotedContent?: string | null;
  attachments: readonly PendingAttachmentItem[];
}

function currentComposer(s: ComposerSnapshot) {
  return composerMounted && sessionStore.sessionGeneration === s.generation &&
    selectedConversationId.value === s.conversationId && selectedConversation.value?.id === s.conversationId &&
    selectedConversation.value.channelAccountId === s.channelAccountId && draftIdempotencyKey.value === s.key;
}

function refreshSentConversation(s: ComposerSnapshot) {
  if (sessionStore.sessionGeneration !== s.generation) return;
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.messages(s.conversationId) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
}

const sendMessageMutation = useMutation({
  mutationFn: async (snapshot: ComposerSnapshot) => {
    // 发送前再次做批次强校验
    if (snapshot.attachments.length > 0) {
      const check = validateAttachmentBatch(
        snapshot.attachments.map((a) => ({ name: a.name, size: a.size, type: a.mimeType })),
      );
      if (!check.ok) {
        throw new ApiError({
          status: 400,
          code: check.code ?? 'ATTACHMENT_INVALID',
          message: t('inbox.whatsapp.attachmentRuleHint', { maxCount: MAX_ATTACHMENT_COUNT }),
        });
      }
    }

    const encodedAttachments = await Promise.all(
      snapshot.attachments.map(async (item) => ({
        filename: item.name,
        mimeType: item.mimeType,
        dataBase64: await fileToBase64(item.file),
      })),
    );

    if (!currentComposer(snapshot)) throw new Error('Composer changed');
    if (snapshot.quoteVersionId) {
      const { conversationId, channelAccountId, quoteVersionId, content } = snapshot;
      return write(`wa:quote:${conversationId}:${channelAccountId}:${quoteVersionId}`,
        { content, quoteVersionId, useQuoteAttachments: true },
        (body, key) => submitChatMessage(conversationId, body, key));
    }
    // Only a dispatched request can have an unknown outcome. Keep the original File objects.
    pendingMessages.set(snapshot.conversationId, { snapshot, sending: true });
    return submitChatMessage(
      snapshot.conversationId,
      {
        content: snapshot.content,
        ...(encodedAttachments.length > 0 ? { attachments: encodedAttachments } : {}),
        ...(snapshot.quotedSourceMessageId ? { quotedSourceMessageId: snapshot.quotedSourceMessageId } : {}),
      },
      snapshot.key,
    );
  },
  onSuccess: (res, snapshot) => {
    refreshSentConversation(snapshot);
    if (snapshot.quoteVersionId && snapshot.generation === sessionStore.sessionGeneration) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.purchases.all });
    }
    const current = currentComposer(snapshot);
    if (pendingMessages.get(snapshot.conversationId)?.snapshot === snapshot) pendingMessages.delete(snapshot.conversationId);
    if (!current) return;
    if (snapshot.quoteVersionId) {
      quoteOpen.value = false;
      quoteRetry.value = false;
      restoreComposer();
    }

    toast.success(
      res.replayed
        ? t('inbox.whatsapp.sendReplayedToast')
        : t('inbox.whatsapp.sendQueuedToast'),
    );
    startTrackingCommand(res.commandId);
  },
  onError: (err, snapshot) => {
    const current = currentComposer(snapshot);
    const intent = pendingMessages.get(snapshot.conversationId);
    const unknown = isUnknownOutcomeError(err);
    if (intent?.snapshot === snapshot) {
      if (unknown) pendingMessages.set(snapshot.conversationId, { snapshot, sending: false });
      else pendingMessages.delete(snapshot.conversationId);
    }
    if (!current) {
      refreshSentConversation(snapshot);
      return;
    }
    if (snapshot.quoteVersionId) quoteRetry.value = unknown;
    if (!unknown) {
      // A definite rejection allows editing, but never reuse its key for the corrected payload.
      if (intent?.snapshot === snapshot) restoreComposer(snapshot);
      draftIdempotencyKey.value = createUuidV4();
    }
    sendGuardError.value = extractChatGuardError(err);
    if (sendGuardError.value) return;
    toast.error(unknown ? t('inbox.whatsapp.retryBannerTitle') : t('inbox.whatsapp.sendFailedToast'));
  },
});

function handleComposerKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    if (canSubmitMessage.value && !sendMessageMutation.isPending.value) {
      sendComposer();
    }
  }
}

function restoreComposer(snapshot?: ComposerSnapshot) {
  quotedMessage.value = snapshot?.quotedSourceMessageId
    ? { id: snapshot.quotedSourceMessageId, content: snapshot.quotedContent ?? null } : null;
  composerText.value = snapshot?.content ?? '';
  pendingAttachments.value = snapshot ? [...snapshot.attachments] : [];
  draftIdempotencyKey.value = snapshot?.key ?? createUuidV4();
  sendGuardError.value = null;
  checkedMessage.value = undefined;
}

// A request can settle in the component that unmounted while this one shows its snapshot.
watch(pendingMessage, (next, previous) => {
  if (!next && previous?.snapshot.conversationId === selectedConversationId.value &&
      previous?.snapshot.key === draftIdempotencyKey.value) restoreComposer();
}, { flush: 'sync' });
watch(selectedConversationId, resetConversationTransientState, { flush: 'sync' });
function resetConversationTransientState() {
  quoteOpen.value = false;
  loadingOlderMessages.value = false;
  extractingCommitmentMsgId.value = null;
  commitmentDraft.value = null;
  commitmentDialogOpen.value = false;
  olderMessages.value = [];
  nextMessagesCursor.value = null;
  selectedMessageIds.value = [];
  quoteRetry.value = false;
  restoreComposer(pendingMessage.value?.snapshot);
  translationsMap.value = {};
  aiSuggestResult.value = null;
  aiSuggestIntent.value = '';
  aiSuggestLang.value = '';
  aiSuggestNeedsLang.value = false;
  aiSuggestOpen.value = false;
  showNoteComposer.value = false;
  noteDraftSummary.value = '';
  trackedCommandId.value = null;
  trackedCommandStatus.value = null;
  stopCommandPollTimer();
}

function handleGlobalRefresh() {
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.capabilities() });
  if (activeTopTab.value === 'whatsapp') {
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
    if (selectedConversationId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.messages(selectedConversationId.value),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.context(selectedConversationId.value),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.reminders() });
    }
  } else {
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.replies() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.inboundThreads() });
  }
}
</script>

<template>
  <section
    class="mx-auto min-w-0 max-w-[1600px] bg-surface px-3 sm:px-5"
    data-gs="inbox-workspace"
  >
    <header class="flex flex-wrap items-center justify-between gap-2 py-3">
      <h1 class="font-display text-[24px] font-semibold tracking-tight text-ink-primary">
        {{ t('inbox.header.title') }}
      </h1>
      <div class="flex flex-wrap items-center gap-2">
        <UiButton
          v-if="realtimeStore.health === 'degraded' || realtimeStore.health === 'maintenance'"
          variant="secondary"
          size="sm"
          @click="sseBus.retryRealtime()"
        >
          <Radio class="size-3.5" />
          {{ t('inbox.header.retryRealtime') }}
        </UiButton>
        <UiButton variant="ghost" size="sm" @click="handleGlobalRefresh">
          <RefreshCw class="size-3.5" />
          {{ t('inbox.header.refresh') }}
        </UiButton>
      </div>
    </header>

    <div class="flex flex-wrap-reverse items-center justify-between gap-x-4 border-b border-border-subtle">
      <UiTabs
        variant="underline"
        class="-mb-px"
        :model-value="activeTopTab"
        :items="topTabOptions"
        data-gs="inbox-top-tabs"
        @update:model-value="handleTopTabUpdate"
      />
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 py-1 text-[11px] text-ink-muted">
        <span class="inline-flex items-center gap-1.5" data-gs="inbox-sse-status" role="status">
          <span class="gs-dot" :class="'gs-dot-' + sseBadgeTone" />
          {{ sseHealthLabel }}
        </span>
        <template v-if="capabilitiesQuery.data.value">
          <span class="inline-flex items-center gap-1.5">
            <span class="gs-dot" :class="capabilitiesQuery.data.value.whatsapp ? 'gs-dot-success' : 'gs-dot-neutral'" />
            {{ capabilitiesQuery.data.value.whatsapp ? t('inbox.header.capWhatsappOn') : t('inbox.header.capWhatsappOff') }}
          </span>
          <span class="inline-flex items-center gap-1.5">
            <span class="gs-dot" :class="capabilitiesQuery.data.value.mailPause ? 'gs-dot-warning' : capabilitiesQuery.data.value.mail ? 'gs-dot-success' : 'gs-dot-neutral'" />
            {{ capabilitiesQuery.data.value.mailPause ? t('inbox.header.capMailPaused')
              : capabilitiesQuery.data.value.mail ? t('inbox.header.capMailOn') : t('inbox.header.capMailOff') }}
          </span>
          <span v-if="activeTopTab === 'email'" class="inline-flex items-center gap-1.5">
            <span class="gs-dot" :class="capabilitiesQuery.data.value.manualReplyMode === 'formal' ? 'gs-dot-info' : capabilitiesQuery.data.value.manualReplyMode === 'stub' ? 'gs-dot-warning' : 'gs-dot-neutral'" />
            {{ capabilitiesQuery.data.value.manualReplyMode === 'formal' ? t('inbox.header.capManualFormal')
              : capabilitiesQuery.data.value.manualReplyMode === 'stub' ? t('inbox.header.capManualStub') : t('inbox.header.capManualDisabled') }}
          </span>
        </template>
      </div>
    </div>

    <!-- ================================================================ -->
    <!-- 通道 A：WhatsApp 实时三栏工作台                                  -->
    <!-- ================================================================ -->
    <div
      v-if="activeTopTab === 'whatsapp'"
      class="grid min-w-0 grid-cols-1 lg:h-[calc(100dvh-174px)] lg:min-h-[540px] lg:grid-cols-[minmax(264px,28%)_minmax(0,1fr)] xl:grid-cols-[minmax(272px,24%)_minmax(0,1fr)_minmax(280px,25%)]"
      data-gs="inbox-whatsapp-workspace"
    >
      <!-- 左栏：会话列表（移动端选中会话后自动收起，支持返回切换） -->
      <aside
        class="min-h-[520px] min-w-0 flex-col overflow-hidden lg:min-h-0 lg:border-r lg:border-border-subtle"
        :class="selectedConversationId ? 'hidden lg:flex' : 'flex'"
        data-gs="inbox-conversation-list"
      >
        <div class="space-y-2.5 border-b border-border-subtle p-3.5">
          <div class="flex items-center justify-between gap-2">
            <h2 class="text-xs font-semibold tracking-wide text-ink-primary">
              {{ t('inbox.whatsapp.listTitle') }}
            </h2>
            <span class="gs-tabular text-[11px] text-ink-muted">
              {{ allConversations.length }}
            </span>
          </div>

          <div class="relative">
            <UiInput
              v-model="convSearch"
              :aria-label="t('inbox.whatsapp.searchPlaceholder')"
              :placeholder="t('inbox.whatsapp.searchPlaceholder')"
              class="h-8.5 pl-8 text-xs"
            />
            <Search
              class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted"
            />
          </div>

          <div class="flex flex-wrap gap-1">
            <UiButton
              v-for="f in (['all', 'unread', 'awaiting', 'issue'] as const)"
              :key="f"
              :variant="convFilter === f ? 'secondary' : 'ghost'"
              size="xs"
              :aria-pressed="convFilter === f"
              @click="convFilter = f"
            >
              {{
                f === 'all'
                  ? t('inbox.whatsapp.filterAll')
                  : f === 'unread'
                    ? t('inbox.whatsapp.filterUnread')
                    : f === 'awaiting'
                      ? t('inbox.whatsapp.filterAwaiting')
                      : t('inbox.whatsapp.filterIssue')
              }}
            </UiButton>
          </div>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto">
          <p v-if="conversationsQuery.isLoading.value" class="p-4 text-xs text-ink-muted">
            {{ t('inbox.whatsapp.loadingConversations') }}
          </p>

          <div
            v-else-if="allConversations.length === 0"
            class="flex flex-col items-center justify-center px-4 py-12 text-center"
          >
            <img :src="atelierMedia.emptyInboxClear" alt="" class="w-32 max-w-full lg:hidden" />
            <p class="mt-3 text-sm font-semibold text-ink-primary">
              {{ t('inbox.whatsapp.emptyConversationsTitle') }}
            </p>
            <p class="mt-1 max-w-xs text-xs leading-relaxed text-ink-secondary">
              {{ t('inbox.whatsapp.emptyConversationsDesc') }}
            </p>
          </div>

          <ul v-else class="divide-y divide-border-subtle">
            <li v-for="conv in allConversations" :key="conv.id">
              <button
                type="button"
                class="flex w-full cursor-pointer items-start gap-3 px-3.5 py-3 text-left transition-colors focus-visible:-outline-offset-2"
                :aria-pressed="selectedConversationId === conv.id"
                :class="selectedConversationId === conv.id ? 'gs-row-selected' : 'hover:bg-surface-hover'"
                @click="selectConversation(conv)"
              >
                <EntityAvatar kind="person" badge-channel="whatsapp"
                  :src="peerAvatar(conv)"
                  :name="conv.peer?.title || conv.channelDisplayName || conv.id" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-baseline justify-between gap-2">
                    <p class="truncate text-[13px] font-semibold text-ink-primary">
                      {{ conv.peer?.title || conv.channelDisplayName || conv.id }}
                    </p>
                    <span
                      v-if="conv.lastMessageAt"
                      class="gs-tabular shrink-0 text-[11px] text-ink-muted"
                    >
                      {{ dayjs(conv.lastMessageAt).format('MM-DD HH:mm') }}
                    </span>
                  </div>

                  <p v-if="conv.peer?.companyName" class="mt-0.5 truncate text-[11px] text-ink-muted">
                    {{ conv.peer.companyName }}
                  </p>

                  <p class="mt-1 truncate text-xs text-ink-secondary">
                    {{ conv.lastMessage?.preview || t('inbox.whatsapp.noPreview') }}
                  </p>

                  <div class="mt-1.5 flex flex-wrap items-center gap-1.5 empty:hidden">
                    <UiBadge v-if="(conv.unreadCount ?? 0) > 0" tone="warning">
                      {{ t('inbox.whatsapp.unreadBadge', { count: conv.unreadCount }) }}
                    </UiBadge>
                    <UiBadge v-if="conv.awaitingSince" tone="info">
                      {{ t('inbox.whatsapp.awaitingTag') }}
                    </UiBadge>
                    <UiBadge v-if="conv.hasDeliveryIssue" tone="danger">
                      {{ t('inbox.whatsapp.issueTag') }}
                    </UiBadge>
                    <UiBadge v-if="conv.peer?.unverified" tone="neutral">
                      {{ t('inbox.whatsapp.unverifiedPeer') }}
                    </UiBadge>
                  </div>
                </div>
              </button>
            </li>
          </ul>

          <div v-if="nextConversationsCursor" class="p-2">
            <UiButton
              variant="outline"
              size="xs"
              class="w-full"
              :loading="loadingMoreConversations"
              @click="loadMoreConversations"
            >
              {{ t('inbox.whatsapp.loadMoreConversations') }}
            </UiButton>
          </div>
        </div>
      </aside>

      <!-- 中栏：消息流 + AI 工具 + 线下备注 + 幂等发送框 -->
      <main
        class="h-[calc(100dvh-258px)] min-h-[510px] min-w-0 flex-col overflow-hidden bg-surface lg:h-auto lg:min-h-0"
        :class="selectedConversationId ? 'flex' : 'hidden lg:flex xl:col-span-2'"
        data-gs="inbox-message-pane"
      >
        <div
          v-if="!selectedConversation"
          class="flex flex-1 flex-col items-center justify-center p-6 text-center"
        >
          <img :src="atelierMedia.emptyInboxClear" alt="" class="w-48 max-w-full" />
          <h2 class="mt-3 font-display text-base font-semibold text-ink-primary">
            {{ t('inbox.whatsapp.emptySelectTitle') }}
          </h2>
          <p class="mt-1 max-w-md text-xs leading-relaxed text-ink-secondary">
            {{ t('inbox.whatsapp.emptySelectDesc') }}
          </p>
        </div>

        <template v-else>
          <!-- 会话顶栏 -->
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-3 py-3 sm:px-5">
            <div class="flex min-w-0 items-center gap-2">
              <UiButton
                variant="ghost"
                size="xs"
                class="lg:hidden"
                @click="selectedConversationId = null"
              >
                <ArrowLeft class="size-3.5" />
                {{ t('inbox.whatsapp.backToList') }}
              </UiButton>

              <EntityAvatar kind="person" size="sm" badge-channel="whatsapp"
                :src="peerAvatar(selectedConversation)"
                :name="selectedConversation.peer?.title || selectedConversation.channelDisplayName || selectedConversation.id" />
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-1.5">
                  <h2 class="truncate text-sm font-semibold text-ink-primary">
                    {{
                      selectedConversation.peer?.title ||
                      selectedConversation.channelDisplayName ||
                      selectedConversation.id
                    }}
                  </h2>
                  <UiBadge
                    v-if="selectedConversation.peer?.unverified"
                    tone="warning"
                  >
                    {{ t('inbox.whatsapp.unverifiedPeer') }}
                  </UiBadge>
                </div>
                <p class="truncate text-[11px] text-ink-muted">
                  {{
                    [
                      selectedConversation.peer?.companyName,
                      selectedConversation.peer?.maskedIdentifier,
                      selectedConversation.channelDisplayName,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  }}
                </p>
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-1.5">
              <!-- 翻译语种切换 -->
              <UiButton
                variant="ghost"
                size="xs"
                @click="translationTargetLang = translationTargetLang === 'zh' ? 'en' : 'zh'"
              >
                <Languages class="size-3.5 text-brand-vivid" />
                {{
                  translationTargetLang === 'zh'
                    ? t('inbox.whatsapp.translationLangZh')
                    : t('inbox.whatsapp.translationLangEn')
                }}
              </UiButton>

              <!-- 线下沟通备注开关 -->
              <UiButton
                variant="ghost"
                size="xs"
                @click="showNoteComposer = !showNoteComposer"
              >
                <StickyNote class="size-3.5 text-brand-vivid" />
                {{ t('inbox.whatsapp.addNoteBtn') }}
              </UiButton>

              <!-- 移动端与中小屏打开右侧买家上下文抽屉 -->
              <UiButton
                variant="outline"
                size="xs"
                class="xl:hidden"
                data-gs="inbox-open-context-drawer"
                @click="contextDrawerOpen = true"
              >
                <PanelRight class="size-3.5" />
                {{ t('inbox.whatsapp.openContextDrawer') }}
              </UiButton>
            </div>
          </div>

          <!-- 线下备注输入折叠栏 -->
          <form
            v-if="showNoteComposer"
            class="space-y-2 border-b border-border-subtle bg-brand-tint/35 px-4 py-3"
            @submit.prevent="createNoteMutation.mutate()"
          >
            <textarea
              v-model="noteDraftSummary"
              rows="2"
              required
              :placeholder="t('inbox.whatsapp.notePlaceholder')"
              class="w-full resize-none rounded-sm border border-border-default bg-surface px-3 py-2 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
            />
            <div class="flex items-center justify-end gap-2">
              <UiButton variant="ghost" size="xs" @click="showNoteComposer = false">
                {{ t('inbox.context.cancelBtn') }}
              </UiButton>
              <UiButton
                type="submit"
                variant="primary"
                size="xs"
                :disabled="!noteDraftSummary.trim()"
                :loading="createNoteMutation.isPending.value"
              >
                {{ t('inbox.whatsapp.noteSubmitBtn') }}
              </UiButton>
            </div>
          </form>

          <!-- 消息流滚动区域 -->
          <div class="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-5 sm:px-5">
            <div v-if="nextMessagesCursor" class="flex justify-center">
              <UiButton
                variant="outline"
                size="xs"
                :loading="loadingOlderMessages"
                @click="loadOlderMessages"
              >
                {{ t('inbox.whatsapp.loadOlderMessages') }}
              </UiButton>
            </div>

            <p v-if="messagesQuery.isLoading.value" class="text-center text-xs text-ink-muted">
              {{ t('inbox.whatsapp.loadingMessages') }}
            </p>

            <div
              v-else-if="displayedMessages.length === 0"
              class="flex flex-col items-center justify-center py-12 text-center"
            >
              <MessageSquarePlus class="size-8 text-ink-muted" />
              <p class="mt-3 text-sm font-semibold text-ink-primary">
                {{ t('inbox.whatsapp.emptyMessagesTitle') }}
              </p>
              <p class="mt-1 max-w-xs text-xs text-ink-secondary">
                {{ t('inbox.whatsapp.emptyMessagesDesc') }}
              </p>
            </div>

            <ul v-else class="space-y-3">
              <li
                v-for="msg in displayedMessages"
                :key="msg.id"
                class="flex flex-col"
                :class="isOutgoingMessage(msg) ? 'items-end' : 'items-start'"
              >
                <article
                  class="max-w-[94%] space-y-2 rounded-lg px-3.5 py-2.5 [overflow-wrap:anywhere] sm:max-w-[86%]"
                  :class="
                    isOutgoingMessage(msg)
                      ? 'rounded-br-xs border border-border-tray-warm bg-tray-warm'
                      : 'rounded-bl-xs bg-shell'
                  "
                >
                  <!-- 消息元信息 -->
                  <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-muted">
                    <div class="flex items-center gap-1.5">
                      <span class="font-semibold text-ink-secondary">
                        {{
                          msg.authorDisplayName ||
                          (isOutgoingMessage(msg)
                            ? t('inbox.whatsapp.dirOutgoing')
                            : t('inbox.whatsapp.dirIncoming'))
                        }}
                      </span>
                      <span v-if="msg.origin === 'other_device'">
                        · {{ t('inbox.whatsapp.originOtherDevice') }}
                      </span>
                      <span v-else-if="msg.origin === 'saas_web'">
                        · {{ t('inbox.whatsapp.originSaasWeb') }}
                      </span>
                    </div>
                    <div class="flex items-center gap-1.5">
                      <span class="gs-tabular">
                        {{ dayjs(msg.sentAt || msg.createdAt).format('MM-DD HH:mm') }}
                      </span>
                      <UiBadge
                        v-if="msg.deliveryStatus"
                        :tone="deliveryTone(msg.deliveryStatus)"
                      >
                        {{ deliveryStatusLabel(msg.deliveryStatus) }}
                      </UiBadge>
                    </div>
                  </div>

                  <!-- 正文 -->
                  <p
                    v-if="msg.content"
                    class="text-sm leading-relaxed whitespace-pre-wrap break-words text-ink-primary"
                  >
                    {{ msg.content }}
                  </p>
                  <p
                    v-else-if="msg.contentStatus === 'unavailable'"
                    class="text-xs italic text-ink-muted"
                  >
                    {{ t('inbox.whatsapp.contentUnavailable') }}
                  </p>

                  <!-- 译文展示 -->
                  <div
                    v-if="translationsMap[msg.id]"
                    class="rounded-sm border border-border-subtle bg-surface/90 p-2 text-xs"
                  >
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-[11px] font-semibold text-brand-ink">
                        {{ t('inbox.whatsapp.translationLabel') }}
                      </span>
                      <button
                        v-if="translationsMap[msg.id]?.status === 'translated'"
                        type="button"
                        class="cursor-pointer text-[11px] text-ink-muted hover:text-ink-primary"
                        @click="toggleTranslationExpanded(msg.id)"
                      >
                        {{
                          translationsMap[msg.id]?.expanded
                            ? t('inbox.whatsapp.translationHide')
                            : t('inbox.whatsapp.translationShow')
                        }}
                      </button>
                    </div>
                    <p
                      v-if="translationsMap[msg.id]?.status === 'loading'"
                      class="mt-1 text-[11px] text-ink-muted"
                    >
                      {{ t('inbox.whatsapp.translatingBtn') }}
                    </p>
                    <p
                      v-else-if="
                        translationsMap[msg.id]?.status === 'translated' &&
                        translationsMap[msg.id]?.expanded
                      "
                      class="mt-1 leading-relaxed whitespace-pre-wrap break-words text-ink-primary"
                    >
                      {{ translationsMap[msg.id]?.text }}
                    </p>
                    <div
                      v-else-if="translationsMap[msg.id]?.status === 'failed'"
                      class="mt-1 flex items-center justify-between gap-2 text-[11px] text-cinnabar-ink"
                    >
                      <span>{{ t('inbox.whatsapp.translationFailed') }}</span>
                      <button
                        type="button"
                        class="cursor-pointer underline"
                        @click="handleTranslateMessage(msg, true)"
                      >
                        {{ t('inbox.whatsapp.attachmentRetry') }}
                      </button>
                    </div>
                  </div>

                  <!-- 附件列表与失败重试 -->
                  <div v-if="msg.attachments.length > 0" class="space-y-1.5">
                    <div
                      v-for="att in msg.attachments"
                      :key="att.id"
                      class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border-subtle bg-surface px-2.5 py-1.5 text-xs"
                    >
                      <div class="flex min-w-0 items-center gap-1.5">
                        <FileTypeIcon v-if="att.mimeType === 'application/pdf' || att.filename?.toLowerCase().endsWith('.pdf')" name="pdf" class="shrink-0" />
                        <FileText v-else class="size-5 shrink-0 text-ink-muted" />
                        <span class="truncate font-medium text-ink-primary">
                          {{ att.filename || att.mimeType || att.id }}
                        </span>
                        <span v-if="att.fileSize" class="gs-tabular shrink-0 text-[11px] text-ink-muted">
                          ({{ formatBytes(att.fileSize) }})
                        </span>
                      </div>

                      <div class="flex items-center gap-1.5">
                        <a
                          v-if="!att.availabilityStatus || att.availabilityStatus === 'available'"
                          :href="getChatAttachmentUrl(selectedConversation.id, msg.id, att.id, true)"
                          target="_blank"
                          rel="noopener noreferrer"
                          class="inline-flex items-center gap-1 text-[11px] font-medium text-brand-ink hover:underline"
                        >
                          <Download class="size-3" />
                          {{ t('inbox.whatsapp.attachmentDownload') }}
                        </a>
                        <UiButton
                          v-else-if="att.retryable"
                          variant="outline"
                          size="xs"
                          :loading="retryingAttachmentMsgId === msg.id"
                          @click="handleRetryAttachment(msg.id)"
                        >
                          <RotateCcw class="size-3" />
                          {{
                            retryingAttachmentMsgId === msg.id
                              ? t('inbox.whatsapp.attachmentRetrying')
                              : t('inbox.whatsapp.attachmentRetry')
                          }}
                        </UiButton>
                        <span v-else class="text-[11px] text-ink-muted">
                          {{ t('inbox.whatsapp.attachmentUnavailable') }}
                        </span>
                      </div>
                    </div>
                  </div>

                  <!-- 缺失附件提示 -->
                  <div
                    v-if="(msg.missingAttachments ?? []).length > 0"
                    class="space-y-1 rounded-sm border border-brass-border bg-brass-bg/70 px-2.5 py-1.5 text-[11px] text-brass-ink"
                  >
                    <div
                      v-for="(miss, mIdx) in msg.missingAttachments"
                      :key="mIdx"
                      class="flex flex-wrap items-center justify-between gap-2"
                    >
                      <span>
                        {{
                          t('inbox.whatsapp.missingAttachmentLabel', {
                            name: miss.filename || t('inbox.whatsapp.attachmentFile'),
                            reason: attachmentReason(miss.reason),
                          })
                        }}
                      </span>
                      <UiButton
                        v-if="miss.retryable"
                        variant="outline"
                        size="xs"
                        :loading="retryingAttachmentMsgId === msg.id"
                        @click="handleRetryAttachment(msg.id)"
                      >
                        {{ t('inbox.whatsapp.attachmentRetry') }}
                      </UiButton>
                    </div>
                  </div>

                  <!-- 消息级操作条：翻译 / 提取承诺 / 引用 / 勾选归属采购单 -->
                  <div class="flex flex-wrap items-center gap-1 text-[11px] text-ink-muted">
                    <button
                      v-if="msg.content"
                      type="button"
                      class="inline-flex cursor-pointer items-center gap-1 rounded-xs px-1.5 py-0.5 text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
                      @click="handleTranslateMessage(msg)"
                    >
                      <Languages class="size-3" />
                      {{ t('inbox.whatsapp.translateBtn') }}
                    </button>

                    <button
                      v-if="msg.content"
                      type="button"
                      class="inline-flex cursor-pointer items-center gap-1 rounded-xs px-1.5 py-0.5 text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
                      :disabled="extractingCommitmentMsgId === msg.id"
                      @click="handleExtractCommitment(msg)"
                    >
                      <Clock class="size-3" />
                      {{
                        extractingCommitmentMsgId === msg.id
                          ? t('inbox.whatsapp.commitmentExtracting')
                          : t('inbox.whatsapp.commitmentBtn')
                      }}
                    </button>

                    <button
                      type="button"
                      class="inline-flex cursor-pointer items-center gap-1 rounded-xs px-1.5 py-0.5 text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
                      :disabled="composerLocked || quoteOpen"
                      @click="quotedMessage = msg"
                    >
                      <Reply class="size-3" />
                      {{ t('inbox.whatsapp.quoteMessageBtn') }}
                    </button>

                    <button
                      type="button"
                      class="inline-flex cursor-pointer items-center gap-1 rounded-xs px-1.5 py-0.5 transition-colors"
                      :class="
                        selectedMessageIds.includes(msg.id)
                          ? 'bg-brand-tint font-semibold text-brand-ink'
                          : 'text-ink-secondary hover:bg-surface-hover hover:text-ink-primary'
                      "
                      @click="toggleSelectMessage(msg.id)"
                    >
                      <CheckSquare v-if="selectedMessageIds.includes(msg.id)" class="size-3" />
                      <Square v-else class="size-3" />
                      {{ t('inbox.whatsapp.selectForPurchase') }}
                    </button>
                  </div>
                </article>
              </li>
            </ul>

            <!-- 线下沟通备注汇总 -->
            <div
              v-if="manualNotes.length > 0"
              class="space-y-2 rounded-md border border-border-subtle bg-shell/70 p-3"
            >
              <p class="flex items-center gap-1.5 text-[11px] font-semibold text-ink-secondary">
                <StickyNote class="size-3.5 text-brand-vivid" />
                {{ t('inbox.whatsapp.manualNotesTitle') }} ({{ manualNotes.length }})
              </p>
              <ul class="space-y-1.5">
                <li
                  v-for="note in manualNotes"
                  :key="note.id"
                  class="rounded-sm border border-border-subtle bg-surface px-2.5 py-2 text-xs"
                >
                  <div class="flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                    <span class="font-medium text-ink-secondary">{{ note.actorDisplayName }}</span>
                    <span class="gs-tabular">{{ dayjs(note.occurredAt).format('MM-DD HH:mm') }}</span>
                  </div>
                  <p class="mt-1 leading-relaxed text-ink-primary">{{ note.summary }}</p>
                </li>
              </ul>
            </div>
          </div>

          <!-- 底部发送区：异步命令追踪 + 幂等重试提醒 + 合规护栏 + AI 建议 + 附件与输入框 -->
          <div class="max-h-[58%] shrink-0 space-y-2.5 overflow-y-auto px-2 pb-3 sm:px-4">
            <!-- 异步投递指令状态追踪条 -->
            <div
              v-if="trackedCommandId"
              class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border-subtle bg-surface px-3 py-2 text-xs"
              data-gs="inbox-command-tracker"
            >
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-semibold text-ink-primary">
                  {{ t('inbox.whatsapp.commandTrackerTitle') }}
                </span>
                <UiBadge
                  :tone="deliveryTone(trackedCommandStatus?.deliveryStatus)"
                >
                  {{
                    t('inbox.whatsapp.commandDeliveryStatus', {
                      status: deliveryStatusLabel(
                        trackedCommandStatus?.deliveryStatus ?? 'pending',
                      ),
                    })
                  }}
                </UiBadge>
                <span v-if="trackedCommandStatus?.errorCode" class="text-[11px] text-cinnabar-ink">
                  {{ t('inbox.whatsapp.checkChat') }}
                </span>
              </div>
              <UiButton
                variant="ghost"
                size="xs"
                @click="refreshCommandStatus(trackedCommandId)"
              >
                <RefreshCw class="size-3" />
                {{ t('inbox.whatsapp.commandRefresh') }}
              </UiButton>
            </div>

            <!-- 幂等防重重试条（超时/网络异常时保留原 Idempotency-Key！） -->
            <div
              v-if="retryPendingSameIntent && !pendingMessage?.sending"
              role="alert"
              class="space-y-2.5 rounded-md border border-brass-border bg-brass-bg px-4 py-3 text-xs leading-relaxed text-brass-ink"
              data-gs="inbox-idempotent-retry-banner"
            >
              <div class="flex items-start gap-2">
                <AlertTriangle class="mt-0.5 size-4 shrink-0" />
                <div>
                  <p class="text-sm font-semibold">{{ t('inbox.whatsapp.retryBannerTitle') }}</p>
                  <p class="opacity-90">{{ pendingMessage ? t('inbox.whatsapp.checkHistoryHint') : t('inbox.whatsapp.retryBannerDesc') }}</p>
                </div>
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                <UiButton v-if="pendingMessage" variant="secondary" size="xs" :loading="messagesQuery.isFetching.value"
                  @click="checkMessageHistory">
                  {{ t('inbox.whatsapp.checkHistory') }}
                </UiButton>
                <UiButton variant="primary" size="xs" :disabled="!canSubmitMessage"
                  :loading="sendMessageMutation.isPending.value" @click="sendComposer">
                  {{ t('inbox.whatsapp.retrySameIntentBtn') }}
                </UiButton>
                <UiButton variant="outline" size="xs"
                  :disabled="sendMessageMutation.isPending.value || (!!pendingMessage && !canResolveMessage)"
                  @click="discardRetryIntent">
                  {{ pendingMessage ? t('inbox.whatsapp.checkedDiscard') : t('inbox.whatsapp.resetIntentBtn') }}
                </UiButton>
              </div>
            </div>

            <!-- 合规与证据护栏报错详情 -->
            <div
              v-if="sendGuardError"
              class="space-y-1.5 rounded-sm border border-cinnabar-border bg-cinnabar-bg px-3 py-2.5 text-xs text-cinnabar-ink"
              data-gs="inbox-send-guard-alert"
            >
              <div class="flex items-start justify-between gap-2">
                <p class="flex items-center gap-1.5 font-semibold">
                  <AlertCircle class="size-4 shrink-0" />
                  {{ t('inbox.whatsapp.guardTitle') }} · {{ sendGuardError.message }}
                </p>
                <button
                  type="button"
                  class="cursor-pointer opacity-80 hover:opacity-100"
                  @click="sendGuardError = null"
                >
                  <X class="size-3.5" />
                </button>
              </div>
              <ul v-if="sendGuardError.issues.length > 0" class="list-disc space-y-0.5 pl-5">
                <li v-for="(issue, idx) in sendGuardError.issues" :key="idx">
                  {{ issue.message }}
                </li>
              </ul>
            </div>

            <!-- AI 回复建议折叠面板 -->
            <div
              v-if="aiSuggestOpen"
              class="space-y-2 rounded-sm border border-brand-border bg-surface p-3"
              data-gs="inbox-ai-suggest-panel"
            >
              <div class="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_170px_auto]">
                <UiInput
                  v-model="aiSuggestIntent"
                  :placeholder="t('inbox.whatsapp.aiSuggestIntentPlaceholder')"
                  class="h-8 text-xs"
                />
                <UiInput
                  v-model="aiSuggestLang"
                  :placeholder="t('inbox.whatsapp.aiSuggestLangPlaceholder')"
                  class="h-8 text-xs"
                />
                <UiButton
                  variant="secondary"
                  size="xs"
                  :loading="suggestReplyMutation.isPending.value"
                  @click="suggestReplyMutation.mutate(conversationGuard('suggest'))"
                >
                  <Sparkles class="size-3.5" />
                  {{
                    suggestReplyMutation.isPending.value
                      ? t('inbox.whatsapp.aiSuggestGenerating')
                      : t('inbox.whatsapp.aiSuggestGenerate')
                  }}
                </UiButton>
              </div>

              <p v-if="aiSuggestNeedsLang" class="text-xs text-brass-ink">
                {{ t('inbox.whatsapp.aiSuggestNeedsLang') }}
              </p>

              <div
                v-if="aiSuggestResult"
                class="space-y-2 rounded-sm border border-border-subtle bg-shell/75 p-2.5 text-xs"
              >
                <p class="leading-relaxed whitespace-pre-wrap break-words text-ink-primary">
                  {{ aiSuggestResult.displayReply }}
                </p>
                <div class="flex items-center justify-end gap-2">
                  <UiButton variant="primary" size="xs" :disabled="composerLocked || quoteOpen" @click="applyAiSuggestion">
                    <Check class="size-3.5" />
                    {{ t('inbox.whatsapp.aiSuggestApply') }}
                  </UiButton>
                </div>
              </div>
            </div>

            <!-- 引用消息条 -->
            <div
              v-if="quotedMessage"
              class="flex items-center justify-between gap-2 rounded-sm border border-border-subtle bg-surface px-2.5 py-1.5 text-xs text-ink-secondary"
            >
              <span class="flex min-w-0 items-center gap-1.5 truncate">
                <Quote class="size-3.5 shrink-0 text-brand-vivid" />
                <span class="truncate">
                  {{
                    t('inbox.whatsapp.quotingBanner', {
                      preview: quotedMessage.content || quotedMessage.id,
                    })
                  }}
                </span>
              </span>
              <button
                type="button"
                class="shrink-0 cursor-pointer text-[11px] text-ink-muted hover:text-ink-primary"
                :disabled="composerLocked"
                @click="quotedMessage = null"
              >
                {{ t('inbox.whatsapp.cancelQuote') }}
              </button>
            </div>

            <UiButton v-if="selectedConversation.relatedProjects?.length || quoteOpen" variant="outline" size="xs"
              :disabled="sendMessageMutation.isPending.value || retryPendingSameIntent || !!composerText.trim() || pendingAttachments.length > 0 || !!quotedMessage"
              @click="quoteOpen = !quoteOpen">
              <GainosOpticalIcon name="quotes" :size="15" />
              {{ quoteOpen ? t('common.cancel') : t('inbox.whatsapp.reviewQuote') }}
            </UiButton>
            <div v-if="quoteOpen" class="space-y-2.5 rounded-md border border-border-tray-warm bg-tray-warm p-3 text-xs">
              <div class="flex items-center gap-2 font-semibold text-ink-primary">
                <ChannelBrandIcon name="whatsapp" :size="18" />
                {{ t('common.waDispatch') }}
              </div>
              <p class="break-words font-medium">{{ selectedConversation.peer?.title || selectedConversation.channelDisplayName || selectedConversation.id }}
                {{ selectedConversation.peer?.maskedIdentifier }}</p>
              <p class="leading-relaxed text-ink-secondary">{{ t('common.waDispatchNotice') }}</p>
              <p v-if="quoteQuery.isFetching.value">{{ t('common.loading') }}</p>
              <UiButton v-else-if="quoteQuery.isError.value" variant="outline" size="xs" @click="quoteQuery.refetch()">{{ t('common.retry') }}</UiButton>
              <p v-else-if="!availableQuotes.length">{{ t('common.quoteUnavailable') }}</p>
              <select v-else v-model="quoteId" class="w-full rounded-sm border border-border-control bg-surface p-2" :aria-label="t('common.chooseQuote')"
                :disabled="retryPendingSameIntent || sendMessageMutation.isPending.value">
                <option value="">{{ t('common.chooseQuote') }}</option>
                <option v-for="q in availableQuotes" :key="q.id" :value="q.id">
                  {{ q.projectTitle }} · {{ q.buyerName }} · {{ q.quoteId }} · {{ t('inbox.whatsapp.quoteRevision', { revision: q.revision }) }}
                </option>
              </select>
              <template v-if="selectedQuote">
                <p class="break-all text-ink-muted">{{ selectedQuote.quoteId }} · {{ t('inbox.whatsapp.quoteRevision', { revision: selectedQuote.revision }) }}</p>
                <p class="max-h-40 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{{ selectedQuote.renderedSummary }}</p>
                <p v-for="att in selectedQuote.attachments" :key="att.id" class="flex items-center gap-2 rounded-sm bg-surface p-2">
                  <FileTypeIcon v-if="att.mimeType === 'application/pdf' || att.filename.toLowerCase().endsWith('.pdf')" name="pdf" />
                  <FileText v-else class="size-4 shrink-0" />
                  <span class="min-w-0 break-all">{{ att.filename }}</span>
                  <span class="gs-tabular ml-auto shrink-0 text-ink-muted">{{ formatBytes(att.byteLength) }}</span>
                </p>
                <p v-if="selectedQuote.priceTerms?.totalPrice" class="flex justify-between border-t border-border-tray-warm pt-2">
                  {{ t('inbox.whatsapp.versionTotal') }}
                  <strong class="gs-tabular text-sm text-brand-primary">{{ selectedQuote.currency }} {{ selectedQuote.priceTerms.totalPrice }}</strong>
                </p>
              </template>
            </div>
            <!-- 待发附件列表 -->
            <div v-if="pendingAttachments.length > 0" class="flex flex-wrap gap-1.5">
              <div
                v-for="att in pendingAttachments"
                :key="att.id"
                class="inline-flex items-center gap-1.5 rounded-sm border border-border-default bg-surface px-2 py-1 text-xs"
              >
                <Paperclip class="size-3 text-brand-vivid" />
                <span class="max-w-[160px] truncate text-ink-primary">{{ att.name }}</span>
                <span class="gs-tabular text-[11px] text-ink-muted">{{ formatBytes(att.size) }}</span>
                <button
                  type="button"
                  class="cursor-pointer text-ink-muted hover:text-cinnabar-ink"
                  :aria-label="t('inbox.whatsapp.attachmentRemove')"
                  :disabled="composerLocked"
                  @click="removePendingAttachment(att.id)"
                >
                  <X class="size-3" />
                </button>
              </div>
            </div>

            <!-- 输入框与工具按钮行 -->
            <div class="space-y-1 rounded-lg border border-border-control bg-surface p-2 focus-within:border-brand-primary">
              <textarea
                v-if="!quoteOpen"
                v-model="composerText"
                :readonly="composerLocked"
                rows="2"
                :aria-label="t('inbox.whatsapp.composerPlaceholder')"
                :placeholder="t('inbox.whatsapp.composerPlaceholder')"
                class="block w-full resize-none bg-transparent px-2 py-1 text-sm leading-relaxed text-ink-primary placeholder:text-ink-muted focus-visible:outline-none"
                @keydown="handleComposerKeydown"
              />

              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-1.5">
                  <ChannelBrandIcon name="whatsapp" :size="18" :title="t('inbox.tabs.whatsapp')" />
                  <input
                    ref="attachmentInputRef"
                    type="file"
                    multiple
                    class="hidden"
                    :disabled="composerLocked || quoteOpen"
                    @change="handleAttachmentFileChange"
                  />
                  <UiButton
                    v-if="!quoteOpen"
                    variant="ghost"
                    size="xs"
                    :disabled="composerLocked || quoteOpen || pendingAttachments.length >= MAX_ATTACHMENT_COUNT"
                    @click="attachmentInputRef?.click()"
                  >
                    <Paperclip class="size-3.5" />
                    {{ t('inbox.whatsapp.attachBtn') }}
                    <span class="gs-tabular">({{ pendingAttachments.length }}/{{ MAX_ATTACHMENT_COUNT }})</span>
                  </UiButton>

                  <UiButton
                    v-if="!quoteOpen"
                    variant="ghost"
                    size="xs"
                    :disabled="composerLocked || quoteOpen" @click="aiSuggestOpen = !aiSuggestOpen"
                  >
                    <Sparkles class="size-3.5 text-brand-vivid" />
                    {{ t('inbox.whatsapp.aiSuggestToggle') }}
                  </UiButton>
                </div>

                <UiButton
                  variant="primary"
                  size="sm"
                  data-gs="inbox-send-btn"
                  class="ml-auto min-h-9 min-w-9 rounded-md"
                  :disabled="!canSubmitMessage"
                  :loading="sendMessageMutation.isPending.value"
                  @click="sendComposer"
                >
                  <Send class="size-3.5" />
                  <template v-if="sendMessageMutation.isPending.value">
                    {{ t('inbox.whatsapp.sendingBtn') }}
                  </template>
                  <template v-else-if="retryPendingSameIntent">
                    {{ t('inbox.whatsapp.retrySameIntentBtn') }}
                  </template>
                  <template v-else>
                    <span v-if="quoteOpen">{{ t('inbox.whatsapp.confirmQuote') }}</span>
                    <span v-else class="sr-only">{{ t('inbox.whatsapp.sendBtn') }}</span>
                  </template>
                </UiButton>
              </div>
            </div>
            <p v-if="!quoteOpen" class="text-[11px] text-ink-muted">
              {{ t('inbox.whatsapp.attachmentRuleHint', { maxCount: MAX_ATTACHMENT_COUNT }) }}
            </p>
          </div>
        </template>
      </main>

      <!-- 右栏（1440px xl 三栏常驻展示买家/采购单/个人提醒上下文） -->
      <aside v-if="selectedConversation" class="gs-split-inspector hidden overflow-y-auto xl:block" data-gs="inbox-context-rail">
        <InboxContextPanel
          :conversation="selectedConversation"
          :avatar-url="peerAvatar(selectedConversation)"
          :selected-message-ids="selectedMessageIds"
          :quotes="quoteOpen && quoteQuery.isSuccess.value ? availableQuotes : []"
          @clear-selected-messages="selectedMessageIds = []"
          @compose-quote="composeProjectQuote" @context-changed="handleGlobalRefresh"
        />
      </aside>
    </div>

    <!-- ================================================================ -->
    <!-- 通道 B：开发信邮件回复 + 10s 同步 + 纯入站改挂 + Admin 裁决       -->
    <!-- ================================================================ -->
    <InboxEmailPane v-else />

    <!-- 移动端与中小屏买家上下文抽屉 -->
    <UiDrawer
      v-model:open="contextDrawerOpen"
      :title="t('inbox.whatsapp.contextDrawerTitle')"
      :description="t('inbox.whatsapp.contextDrawerDesc')"
      size="md"
    >
      <InboxContextPanel
        v-if="selectedConversation"
        :conversation="selectedConversation"
        :avatar-url="peerAvatar(selectedConversation)"
        :selected-message-ids="selectedMessageIds"
        :quotes="quoteOpen && quoteQuery.isSuccess.value ? availableQuotes : []"
        @clear-selected-messages="selectedMessageIds = []"
        @compose-quote="composeProjectQuote" @context-changed="handleGlobalRefresh"
      />
    </UiDrawer>

    <!-- AI 承诺提醒确认弹窗 -->
    <UiDialog
      v-model:open="commitmentDialogOpen"
      :title="t('inbox.whatsapp.commitmentModalTitle')"
      :description="t('inbox.whatsapp.commitmentModalDesc')"
    >
      <div v-if="commitmentDraft" class="space-y-3">
        <div class="rounded-sm border border-border-subtle bg-shell/75 p-3">
          <p class="text-[11px] font-medium text-ink-secondary">
            {{ t('inbox.whatsapp.commitmentQuoteLabel') }}
          </p>
          <p class="mt-1 text-xs leading-relaxed text-ink-primary">
            {{ commitmentDraft.quote }}
          </p>
        </div>

        <label class="block space-y-1">
          <span class="text-xs font-medium text-ink-secondary">
            {{ t('inbox.whatsapp.commitmentNoteLabel') }}
          </span>
          <textarea
            v-model="commitmentDraft.note"
            rows="3"
            class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-xs text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
          />
        </label>

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label class="block space-y-1">
            <span class="text-xs font-medium text-ink-secondary">
              {{ t('inbox.whatsapp.commitmentDueAtLabel') }}
            </span>
            <input
              v-model="commitmentDraft.dueLocal"
              type="datetime-local"
              class="h-9 w-full rounded-sm border border-border-default bg-surface px-2.5 text-xs text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
            />
          </label>
          <label class="block space-y-1">
            <span class="text-xs font-medium text-ink-secondary">
              {{ t('inbox.whatsapp.commitmentTimezoneLabel') }}
            </span>
            <UiInput v-model="commitmentDraft.timeZone" class="h-9 text-xs" />
          </label>
        </div>
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="commitmentDialogOpen = false">
          {{ t('inbox.context.cancelBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :disabled="!commitmentDraft?.note.trim() || !commitmentDraft?.dueLocal"
          :loading="confirmCommitmentMutation.isPending.value"
          @click="confirmCommitmentMutation.mutate(conversationGuard('confirm'))"
        >
          {{ t('inbox.whatsapp.commitmentConfirmBtn') }}
        </UiButton>
      </template>
    </UiDialog>
  </section>
</template>
