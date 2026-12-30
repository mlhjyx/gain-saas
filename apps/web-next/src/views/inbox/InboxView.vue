<script setup lang="ts">
import { formatError } from '@/utils/api-error';
import { formatBytes } from '@/utils/format';
import { conversationScope, emptyReply, useConversationDraft, type PendingAttachmentItem } from '@/domains/inbox/drafts';
import { inboxObjectId } from '@/domains/inbox/navigation';
import { knownPeer, matchesQuoteProject, peerCompany, peerName } from './conversationLinks';
import { useInboxRows } from './useInboxRows';
import InboxInquiryFocus from './InboxInquiryFocus.vue';
import InboxConversationRow from './InboxConversationRow.vue';
import InboxPeerAvatar from './InboxPeerAvatar.vue';
import { canDispatchQuote } from '@/domains/inbox/quote';
import { useEntityGuard } from '@/composables/useEntityGuard';
import { listPurchaseQuotes, readPurchases } from '@/api/domains/purchases';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useSessionStore } from '@/stores/session';
import { createUuidV4, isUnknownOutcomeError } from '@/utils/id';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { createReusableTemplate, refDebounced, useMediaQuery } from '@vueuse/core';
import dayjs from 'dayjs';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Ellipsis,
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
import { computed, nextTick, onMounted, onUnmounted, ref, shallowReactive, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { ROUTES } from '@/router/navigation';
import {
  confirmCommitmentReminder,
  createChatManualNote,
  extractChatGuardError,
  extractCommitmentCandidate,
  fileToBase64,
  getChatAttachmentUrl,
  getChatCommandStatus,
  getChatConversation,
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
import { ChannelBrandIcon, FileTypeIcon, GainosOpticalIcon } from '@/assets/brand';
import ContactAvatar from '@/components/customers/ContactAvatar.vue';
import { VisualPrismArt } from '@/components/visual';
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
import { channelUpdate } from '@/realtime/channel-update';
import { useRealtimeStore } from '@/stores/realtime';
import InboxContextPanel from './InboxContextPanel.vue';
import InboxEmailPane from './InboxEmailPane.vue';

type InboxTopTab = 'all' | 'whatsapp' | 'email';
const [DefineChannels, ChannelHeader] = createReusableTemplate();

interface MessageTranslationEntry {
  status: 'loading' | 'translated' | 'failed';
  text?: string;
  expanded: boolean;
  version: string;
  language: 'zh' | 'en';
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
    const current = selectedConversationId.value;
    if (!current) return;
    // The runtime batches lists, reminders and identified conversations. Only
    // an unscoped channel event needs a local fallback for the open thread.
    let identified = false;
    let unscoped = false;
    for (const ev of events) {
      if (ev.type !== 'channel.resource.updated') continue;
      const { conversationId: id, publishing, legacySocial } = channelUpdate(ev.data ?? {});
      if (!publishing && !legacySocial) {
        void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === 'inbox' && query.queryKey[1] === 'lead-whatsapp' && query.queryKey[4] === 'progress' });
      }
      if (id === current) identified = true;
      if (!id && !publishing && !legacySocial) unscoped = true;
    }
    if (unscoped && !identified) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.messages(current) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.context(current) });
    }
    if ((identified || unscoped) && trackedCommandId.value) {
      void refreshCommandStatus(trackedCommandId.value);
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
const whatsappAiAvailable = computed(() => capabilitiesQuery.data.value?.whatsapp === true);

const activeTopTab = computed<InboxTopTab>(() =>
  route.query.tab === 'email' || route.query.tab === 'replies' || route.query.tab === 'batches' ||
    route.query.threadId || route.query.replyId || route.query.compose || route.query.draftId ? 'email' : route.query.tab === 'all' ? 'all' : 'whatsapp',
);

const topTabOptions = computed<TabOption[]>(() => [
  { value: 'all', label: t('inbox.tabs.all') },
  { value: 'whatsapp', label: t('inbox.tabs.whatsapp') },
  { value: 'email', label: t('inbox.tabs.email') },
]);

function handleTopTabUpdate(val: string) {
  if (val === activeTopTab.value) return;
  void router.replace({ query: { tab: val === 'email' || val === 'all' ? val : 'whatsapp' } });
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
const debouncedSearch = refDebounced(convSearch, 220);
const inChat = computed(() => activeTopTab.value !== 'email');
// Channel task flags do not grant or deny access to the user's inbox.
// Only request the two permission-scoped mail lists when "All" is opened.
const withMail = computed(() => activeTopTab.value === 'all');
const listScope = computed(() => ({
  q: debouncedSearch.value.trim(),
  filter: activeTopTab.value === 'all' ? 'all' as const : convFilter.value,
}));
const selectedConversationId = computed(() => inChat.value
  ? inboxObjectId(route.query.conversationId) : null);
const linkedQuoteId = computed(() => selectedConversationId.value ? inboxObjectId(route.query.quoteVersionId) : null);
const contextDrawerOpen = ref(false);

const conversationsQuery = useInfiniteQuery({
  queryKey: computed(() => queryKeys.inbox.conversations(listScope.value)),
  initialPageParam: undefined as string | undefined,
  queryFn: ({ pageParam, signal }) =>
    listChatConversations({
      limit: 25, before: pageParam, q: listScope.value.q || undefined, filter: listScope.value.filter,
    }, signal),
  getNextPageParam: (page, _pages, previous) =>
    page.nextBefore && page.nextBefore !== previous ? page.nextBefore : undefined,
  enabled: inChat,
});

const linkedConversationQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.conversation(selectedConversationId.value ?? '')),
  queryFn: ({ queryKey }) => getChatConversation(queryKey[2]),
  enabled: computed(() => Boolean(selectedConversationId.value)),
});

const allConversations = computed(() => {
  const rows = conversationsQuery.data.value?.pages.flatMap(page => page.items) ?? [];
  const linked = linkedConversationQuery.data.value;
  if (linked?.id === selectedConversationId.value && !rows.some(row => row.id === linked.id)) rows.unshift(linked);
  return [...new Map(rows.map(row => [row.id, row])).values()];
});

const { rows: inboxRows, mailPending, mailFailed, refreshMail } = useInboxRows(allConversations, withMail, debouncedSearch);
const markReadMutation = useMutation({
  mutationFn: ({ id, messageId }: { id: string; messageId: string }) => markChatConversationRead(id, { messageId }),
  onSuccess: () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
  },
});

function chatTitle(chat: ChatConversationView) {
  return peerName(chat, t('inbox.whatsapp.unnamedPeer'));
}

function formatConversationTime(value: string) {
  const stamp = dayjs(value);
  if (!stamp.isValid()) return '';
  return stamp.format(stamp.isSame(dayjs(), 'day') ? 'HH:mm' : stamp.isSame(dayjs(), 'year') ? 'MM-DD' : 'YYYY-MM-DD');
}

function openMail(type: 'inbound' | 'replies', id: string) {
  if (!inboxObjectId(id)) return;
  void router.push({ path: ROUTES.INBOX, query: {
    tab: 'email', pane: type, ...(type === 'inbound' ? { threadId: id } : { replyId: id }),
  } });
}

const fromCustomers = computed(() => !!selectedConversationId.value && route.query.fromCustomers === 'recent');
const chatTab = computed(() => activeTopTab.value === 'all' ? 'all' : 'whatsapp');
const linkedProjectId = computed(() => selectedConversation.value?.relatedProjects?.find(
  project => project.id === inboxObjectId(route.query.projectId),
)?.id);
const hasOriginalLink = computed(() => route.query.messageId !== undefined || route.query.sourceId !== undefined ||
  route.query.projectId !== undefined || route.query.quoteVersionId !== undefined);
const invalidProjectLink = computed(() => route.query.projectId !== undefined && !linkedProjectId.value);
async function locateProject(projectId?: string, sourceId?: string) {
  const chat = selectedConversation.value;
  if (!chat || (projectId && !chat.relatedProjects?.some(item => item.id === projectId))) return;
  if (retryPendingSameIntent.value || sendMessageMutation.isPending.value || replyPreview.value ||
      (projectId && linkedProjectId.value !== projectId && hasUnsentText(chat))) {
    toast.info(t('common.reviewDraftFirst'));
    return;
  }
  const scope = selectedScope.value;
  contextDrawerOpen.value = false;
  await router.replace({ query: {
    tab: chatTab.value, conversationId: chat.id,
    ...(fromCustomers.value ? { fromCustomers: 'recent' } : {}),
    ...(projectId ? { projectId } : {}),
    ...(projectId && sourceId ? { sourceId } : {}),
  } });
  if (!projectId) {
    await nextTick();
    if (scope !== selectedScope.value || hasOriginalLink.value || !messagePane.value) return;
    messagePane.value.scrollTop = messagePane.value.scrollHeight;
    markVisibleLatest();
  }
}

function hasUnsentText(chat: ChatConversationView) {
  const draft = drafts.get(conversationScope(chat));
  return draft && (draft.text.trim() || draft.attachments.length || draft.reference);
}

function selectConversation(conv: ChatConversationView) {
  if (selectedConversationId.value !== conv.id) {
    void router.replace({ query: { tab: chatTab.value, conversationId: conv.id } });
  }
}

function closeConversation() {
  const id = selectedConversationId.value;
  if (id && fromCustomers.value) {
    const target = { path: ROUTES.CUSTOMERS, query: { view: 'recent', conversation: id } };
    const previous = window.history.state?.back;
    if (typeof previous === 'string' && previous === router.resolve(target).fullPath) router.back();
    else void router.replace(target);
    return;
  }
  void router.replace({ query: { tab: chatTab.value } });
}

// ── 4. 当前会话消息流、更早消息、线下备注、多选归属 ──

const olderMessages = ref<ChatMessageView[]>([]);
const nextMessagesCursor = ref<string | null>(null);
const loadingOlderMessages = ref(false);
const selectedMessageIds = ref<string[]>([]);

const messagesQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.messages(selectedConversationId.value ?? '')),
  queryFn: ({ queryKey, signal }) => listChatMessages(queryKey[2], { limit: 30 }, signal),
  enabled: computed(
    () => inChat.value && Boolean(selectedConversationId.value),
  ),
});

// The messages endpoint resolves the peer and account even if the thread isn't
// on the first page. A previous list row is never an authority for sending.
const activePage = computed(() => {
  const data = messagesQuery.data.value;
  return data?.conversation?.id === selectedConversationId.value ? data : undefined;
});
const selectedConversation = computed(() => activePage.value?.conversation ?? null);
const selectedScope = computed(() => selectedConversation.value ? conversationScope(selectedConversation.value) : null);
const wideInbox = useMediaQuery('(min-width: 80rem)');
// Mount the rail only once it is visible for this conversation. Keep it alive
// during a resize so a dialog or unfinished form in the rail isn't discarded.
const railScope = ref<string | null>(null);
watch([selectedScope, wideInbox, contextDrawerOpen], ([scope, wide, drawer]) => {
  if (railScope.value !== scope) railScope.value = null;
  if (wide && !drawer) railScope.value = scope;
}, { immediate: true });
const conversationGuard = useEntityGuard(() => selectedScope.value);
const { field, drafts } = useConversationDraft(selectedConversation);
const quotedMessage = field('reference');

const messagePane = ref<HTMLElement | null>(null);
const lastSeen = new Map<string, string>();
const focusedMessage = ref<string | null>(null);
const expandedActions = ref<string | null>(null);
watch(() => route.fullPath, () => {
  focusedMessage.value = null;
  expandedActions.value = null;
  selectedMessageIds.value = [];
  replyPreview.value = null;
  if (!quoteRetry.value && !sendMessageMutation.isPending.value) {
    quoteOpen.value = false;
    quoteProject.value = '';
    quoteId.value = '';
  }
}, { flush: 'sync' });

async function revealMessage(id: string | null) {
  focusedMessage.value = id;
  if (!id) return;
  await nextTick();
  const pane = messagePane.value;
  if (!pane || focusedMessage.value !== id || !inboxObjectId(id)) return;
  const message = pane.querySelector<HTMLElement>('[data-message-id="' + id + '"]');
  if (!message) return;
  const offset = message.getBoundingClientRect().top - pane.getBoundingClientRect().top;
  pane.scrollTop += offset - Math.max(8, (pane.clientHeight - message.offsetHeight) / 2);
}

// The database cursor is newest-first. Render one chronological timeline and
// keep the reader anchored while earlier pages or live updates arrive.
function mergeMessages(...pages: ChatMessageView[][]) {
  const unique = new Map(pages.flat().map(m => [m.id, m]));
  return [...unique.values()].sort((a, b) =>
    Date.parse(a.sentAt ?? a.createdAt) - Date.parse(b.sentAt ?? b.createdAt) || a.id.localeCompare(b.id));
}

watch(activePage, async (page, previous) => {
  if (!page) return;
  void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === 'inbox' && query.queryKey[1] === 'lead-whatsapp' && query.queryKey[4] === 'progress' });
  const changed = !previous || conversationScope(previous.conversation) !== conversationScope(page.conversation);
  const pane = messagePane.value;
  const wasAtEnd = changed || !pane || pane.scrollHeight - pane.scrollTop - pane.clientHeight < 80;
  if (!changed && previous && olderMessages.value.length) {
    olderMessages.value = mergeMessages(olderMessages.value, previous.messages);
  } else {
    olderMessages.value = [];
    nextMessagesCursor.value = page.nextBefore;
  }
  await nextTick();
  if (page !== activePage.value || !messagePane.value || !wasAtEnd) return;
  if (focusedMessage.value) return;
  messagePane.value.scrollTop = messagePane.value.scrollHeight;
  markVisibleLatest();
}, { immediate: true });

// A historical source or reminder can open while the newest reply is still
// unread. Recheck visibility on explicit return and on reaching the end.
function markVisibleLatest() {
  const page = activePage.value;
  const pane = messagePane.value;
  const latest = inboxObjectId(page?.messages[0]?.id);
  if (!page || !pane || !latest || hasOriginalLink.value || focusedMessage.value ||
      contextDrawerOpen.value || previewOpen.value || document.hidden || messagesQuery.isError.value ||
      (page.conversation.unreadCount ?? 0) <= 0 || lastSeen.get(page.conversation.id) === latest ||
      !pane.clientHeight || pane.scrollHeight - pane.scrollTop - pane.clientHeight > 8) return;
  const row = pane.querySelector<HTMLElement>('[data-message-id="' + latest + '"]');
  if (!row) return;
  const viewport = pane.getBoundingClientRect();
  const message = row.getBoundingClientRect();
  if (message.bottom <= Math.max(viewport.top, 0) || message.top >= Math.min(viewport.bottom, window.innerHeight)) return;
  const id = page.conversation.id;
  lastSeen.set(id, latest);
  markReadMutation.mutate({ id, messageId: latest }, {
    onError: () => { if (lastSeen.get(id) === latest) lastSeen.delete(id); },
  });
}

const displayedMessages = computed(() =>
  mergeMessages(olderMessages.value, activePage.value?.messages ?? []));

const manualNotes = computed<ChatManualNoteView[]>(
  () => activePage.value?.manualNotes ?? [],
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
    if (!current() || conversationScope(res.conversation) !== selectedScope.value) return;
    const pane = messagePane.value;
    const height = pane?.scrollHeight ?? 0;
    const scrollTop = pane?.scrollTop ?? 0;
    olderMessages.value = mergeMessages(olderMessages.value, res.messages);
    nextMessagesCursor.value = res.nextBefore === nextMessagesCursor.value ? null : res.nextBefore;
    await nextTick();
    if (current() && pane && pane === messagePane.value) pane.scrollTop = scrollTop + pane.scrollHeight - height;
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
    if (!displayedMessages.value.some(m => m.id === messageId && m.direction === 'incoming')) return;
    if (selectedMessageIds.value.length >= 50) return toast.info(t('inbox.context.messageLimit'));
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
  const id = selectedConversationId.value;
  const current = conversationGuard('attachment');
  try {
    await retryChatInboundAttachment(id, messageId);
    if (!current()) return;
    toast.success(t('inbox.whatsapp.attachmentRetrySuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.messages(id) });
  } catch (err) {
    if (current()) toast.error(formatError(err, t('inbox.whatsapp.attachmentRetryFailed')));
  } finally {
    if (current()) retryingAttachmentMsgId.value = null;
  }
}

const showNoteComposer = ref(false);
const noteDraftSummary = field('internalNote');

function saveNote() {
  const id = selectedConversationId.value;
  const scope = selectedScope.value;
  const summary = noteDraftSummary.value.trim();
  if (!id || !scope || !summary || createNoteMutation.isPending.value) return;
  createNoteMutation.mutate({ id, scope, summary, generation: sessionStore.sessionGeneration });
}

const createNoteMutation = useMutation({
  mutationFn: ({ id, summary, generation }: { id: string; scope: string; summary: string; generation: number }) => {
    if (generation !== sessionStore.sessionGeneration) throw new Error(t('inbox.whatsapp.conversationChanged'));
    return createChatManualNote(id, { occurredAt: new Date().toISOString(), summary });
  },
  onSuccess: (_, { id, scope, summary, generation }) => {
    if (sessionStore.sessionGeneration !== generation) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.messages(id) });
    const note = drafts.get(scope);
    if (note?.internalNote.trim() === summary) note.internalNote = '';
    if (selectedScope.value !== scope) return;
    toast.success(t('inbox.whatsapp.noteSuccess'));
    if (!noteDraftSummary.value) showNoteComposer.value = false;
  },
  onError: (err, { scope }) => {
    if (selectedScope.value === scope) toast.error(formatError(err, t('inbox.whatsapp.noteFailed')));
  },
});

// ── 6. 消息级 AI：翻译、回复建议、提取承诺提醒 ──

const translationTargetLang = ref<'zh' | 'en'>(locale.value === 'en-US' ? 'en' : 'zh');
const translationsMap = ref<Record<string, MessageTranslationEntry>>({});

watch(displayedMessages, messages => {
  if (!Object.keys(translationsMap.value).length) return;
  const versions = new Map(messages.map(msg => [msg.id, msg.textVersion]));
  const entries = Object.entries(translationsMap.value);
  const current = entries.filter(([id, value]) => versions.get(id) === value.version);
  if (entries.length !== current.length) translationsMap.value = Object.fromEntries(current);
});

async function handleTranslateMessage(msg: ChatMessageView, retryFailed = false) {
  if (!selectedConversationId.value || translationsMap.value[msg.id]?.status === 'loading') return;
  if (!msg.textVersion) {
    toast.error(t('inbox.whatsapp.translationNoVersion'));
    return;
  }
  const source = { version: msg.textVersion, language: translationTargetLang.value };
  const previous = translationsMap.value[msg.id];
  if (previous?.status === 'translated' && previous.version === source.version && previous.language === source.language) {
    toggleTranslationExpanded(msg.id);
    return;
  }
  translationsMap.value = {
    ...translationsMap.value,
    [msg.id]: { ...source, status: 'loading', expanded: true },
  };
  const id = selectedConversationId.value;
  const current = conversationGuard(`translate:${msg.id}`);
  try {
    const res = await write(`translate:${id}:${msg.id}:${translationTargetLang.value}`, {
      items: [{ messageId: msg.id, textVersion: msg.textVersion }],
      targetLanguage: translationTargetLang.value,
      ...(retryFailed ? { retryFailed: true } : {}),
    }, (body, requestId, startedAt) => translateChatMessage(id, { ...body, requestId, startedAt }, requestId));
    if (!current() || !displayedMessages.value.some(item => item.id === msg.id && item.textVersion === msg.textVersion)) return;
    const items = Array.isArray(res.items) ? (res.items as Array<Record<string, unknown>>) : [];
    const matched = items.find((item) => item.messageId === msg.id);
    if (matched && matched.status === 'translated' && typeof matched.translation === 'string') {
      translationsMap.value = {
        ...translationsMap.value,
        [msg.id]: { ...source, status: 'translated', text: matched.translation, expanded: true },
      };
    } else {
      translationsMap.value = {
        ...translationsMap.value,
        [msg.id]: { ...source, status: 'failed', expanded: true },
      };
      toast.error(t('inbox.whatsapp.translationFailed'));
    }
  } catch (err) {
    if (!current() || !displayedMessages.value.some(item => item.id === msg.id && item.textVersion === msg.textVersion)) return;
    translationsMap.value = {
      ...translationsMap.value,
      [msg.id]: { ...source, status: 'failed', expanded: true },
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

const composerText = field('text');
const pendingAttachments = field('attachments');
const attachmentInputRef = ref<HTMLInputElement | null>(null);
const draftIdempotencyKey = field('key');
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
    if (status.conversationId !== selectedConversationId.value) {
      trackedCommandId.value = null;
      stopCommandPollTimer();
      return;
    }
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
  if (!input || input !== attachmentInputRef.value) return;
  const files = input.files ? Array.from(input.files) : [];
  input.value = '';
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
    if (canResolveMessage.value) {
      pendingMessages.delete(pendingMessage.value.snapshot.conversationId);
      restoreComposer();
    }
    return;
  }
  quoteRetry.value = false;
  sendGuardError.value = null;
  draftIdempotencyKey.value = createUuidV4();
}

const quoteOpen = ref(false);
const quoteId = ref('');
const quoteProject = ref('');

// A link from an inquiry opens a preview once. Clear its routing intent only
// on a deliberate dismissal or a confirmed submission of that exact version.
function closeQuotePreview() {
  quoteOpen.value = false;
  if (route.query.quoteVersionId === undefined || !selectedConversationId.value) return;
  const query = { ...route.query };
  delete query.quoteVersionId;
  delete query.projectId;
  return router.replace({ query });
}

async function composeProjectQuote(projectId: string) {
  const chat = selectedConversation.value;
  if (!chat || (projectId && !chat.relatedProjects?.some(item => item.id === projectId))) return;
  if (sendMessageMutation.isPending.value || retryPendingSameIntent.value || hasUnsentText(chat) ||
      replyPreview.value) return toast.info(t('common.reviewDraftFirst'));
  const current = conversationGuard('choose-quote');
  if (projectId !== (linkedProjectId.value ?? '') || linkedQuoteId.value || route.query.messageId || invalidProjectLink.value) {
    await locateProject(projectId || undefined);
    if (!current() || (linkedProjectId.value ?? '') !== projectId || linkedQuoteId.value ||
        invalidProjectLink.value || composerLocked.value || hasUnsentText(chat)) return;
  }
  selectedMessageIds.value = [];
  contextDrawerOpen.value = false;
  quoteProject.value = projectId;
  quoteId.value = '';
  quoteOpen.value = true;
}
// Share the focused board across source lookups and the quote picker. A
// plain conversation or reminder does not need to load the purchasing board.
const readingOriginal = computed(() => !!linkedProjectId.value &&
  route.query.quoteVersionId === undefined && route.query.messageId === undefined &&
  (route.query.sourceId === undefined || !!inboxObjectId(route.query.sourceId)));
const preparingPurchase = computed(() => selectedMessageIds.value.length > 0 || quoteOpen.value);
const boardQuery = useQuery({
  queryKey: computed(() => [...queryKeys.purchases.list({ conversationId: selectedConversationId.value, focusId: linkedProjectId.value }), 'inbox'] as const),
  enabled: computed(() => !!selectedConversation.value && !invalidProjectLink.value &&
    (preparingPurchase.value || readingOriginal.value)),
  queryFn: async ({ signal }) => {
    const id = selectedConversationId.value!;
    const record = sessionStore.boardRead();
    const generation = sessionStore.sessionGeneration;
    const focusId = linkedProjectId.value;
    const board = await readPurchases({ conversationId: id, focusId }, signal);
    if (!signal.aborted && sessionStore.sessionGeneration === generation) record(board.mode);
    return { id, board, focusId };
  },
  staleTime: 0,
});
const visibleBoard = computed(() => {
  const result = boardQuery.data.value;
  if (!result || result.id !== selectedConversationId.value || result.focusId !== linkedProjectId.value ||
      invalidProjectLink.value || boardQuery.isError.value || boardQuery.isFetching.value) return null;
  return result.board;
});
const activeBoard = computed(() => sessionStore.modeFence === null && visibleBoard.value?.mode === 'active'
  ? visibleBoard.value : null);
watch(preparingPurchase, preparing => {
  // A source may have been open a long time. Revalidate before a new write
  // intent, and join the in-flight read if the project is still loading.
  if (preparing && readingOriginal.value && visibleBoard.value) {
    void boardQuery.refetch({ cancelRefetch: false });
  }
});
const quoteQuery = useQuery({
  queryKey: computed(() => queryKeys.purchases.quotesByConversation(selectedConversationId.value ?? '')),
  queryFn: ({ queryKey }) => listPurchaseQuotes({ conversationId: queryKey[2], includeFileDrafts: false }),
  enabled: computed(() => quoteOpen.value && !!activeBoard.value),
  staleTime: 0,
});
const availableQuotes = computed(() => {
  const board = activeBoard.value;
  if (!board || quoteQuery.isError.value || quoteQuery.isFetching.value) return [];
  return (quoteQuery.data.value?.quotes ?? []).filter(q =>
    (!quoteProject.value || q.projectId === quoteProject.value) &&
    (!linkedProjectId.value || q.projectId === linkedProjectId.value) &&
    (!linkedQuoteId.value || q.id === linkedQuoteId.value) &&
    matchesQuoteProject(board, q) && canDispatchQuote(q, selectedConversation.value));
});
const selectedQuote = computed(() => availableQuotes.value.find(q => q.id === quoteId.value));
const activeInquiryId = computed(() => linkedProjectId.value ?? selectedQuote.value?.projectId);
const assignmentBlocked = computed(() => invalidProjectLink.value || quoteOpen.value || composerLocked.value || !!replyPreview.value);
watch(quoteOpen, open => {
  quoteId.value = '';
  if (!open) quoteProject.value = '';
  else aiSuggestOpen.value = false;
}, { flush: 'sync' });
const canSubmitMessage = computed(
  () =>
    selectedConversation.value?.connectionStatus === 'connected' && !messagesQuery.isError.value && (!pendingMessage.value || canResolveMessage.value) &&
    (quoteOpen.value ? !!selectedQuote.value && !quoteQuery.isFetching.value && !quoteQuery.isError.value
      : composerText.value.trim().length > 0 || pendingAttachments.value.length > 0),
);

let composerMounted = true;
onUnmounted(() => { composerMounted = false; });

function sendComposer() {
  const conversation = selectedConversation.value;
  if (!conversation || !canSubmitMessage.value || sendMessageMutation.isPending.value) return;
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
    recipientBindingHash: conversation.peer?.recipientBindingHash,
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
  recipientBindingHash?: string;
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
    selectedConversation.value.peer?.recipientBindingHash === s.recipientBindingHash &&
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
    if (snapshot.quoteVersionId && (selectedQuote.value?.id !== snapshot.quoteVersionId ||
        selectedQuote.value.renderedSummary !== snapshot.content || !canSubmitMessage.value ||
        !canDispatchQuote(selectedQuote.value, selectedConversation.value))) {
      throw new Error(t('common.quoteUnavailable'));
    }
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
    const sent = drafts.get(conversationScope(snapshot));
    if (sent?.key === snapshot.key) Object.assign(sent, emptyReply());
    if (!current) return;
    sendGuardError.value = null;
    checkedMessage.value = undefined;
    if (snapshot.quoteVersionId) {
      quoteRetry.value = false;
      if (!linkedQuoteId.value || linkedQuoteId.value === snapshot.quoteVersionId) {
        void closeQuotePreview();
      }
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
      const saved = drafts.get(conversationScope(snapshot));
      if (!unknown && saved?.key === snapshot.key) saved.key = createUuidV4();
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

// Normal replies use an explicit recipient and text preview. A quotation
// already has its own confirmation screen and uncertain sends retain their key.
const replyPreview = shallowRef<ComposerSnapshot | null>(null);
const previewOpen = computed({
  get: () => !!replyPreview.value,
  set: (value: boolean) => { if (!value) replyPreview.value = null; },
});
function requestSend() {
  const chat = selectedConversation.value;
  if (!chat || !canSubmitMessage.value || sendMessageMutation.isPending.value || replyPreview.value) return;
  if (quoteOpen.value || retryPendingSameIntent.value) {
    sendComposer();
    return;
  }
  replyPreview.value = {
    conversationId: chat.id,
    channelAccountId: chat.channelAccountId,
    recipientBindingHash: chat.peer?.recipientBindingHash,
    generation: sessionStore.sessionGeneration,
    key: draftIdempotencyKey.value,
    content: composerText.value.trim(),
    attachments: [...pendingAttachments.value],
    quotedSourceMessageId: quotedMessage.value?.id,
    quotedContent: quotedMessage.value?.content ?? undefined,
  };
}

function confirmReply() {
  const preview = replyPreview.value;
  replyPreview.value = null;
  if (!preview || !currentComposer(preview) || !canSubmitMessage.value || composerLocked.value || quoteOpen.value ||
      preview.content !== composerText.value.trim() || preview.quotedSourceMessageId !== quotedMessage.value?.id ||
      preview.attachments.length !== pendingAttachments.value.length ||
      !preview.attachments.every((entry, i) => pendingAttachments.value[i]?.id === entry.id)) {
    toast.info(t('inbox.whatsapp.conversationChanged'));
    return;
  }
  sendComposer();
}

function handleComposerKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    if (canSubmitMessage.value && !sendMessageMutation.isPending.value) {
      requestSend();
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

watch(selectedScope, resetConversationTransientState, { flush: 'sync' });
function resetConversationTransientState(_next: string | null, previous: string | null) {
  // Cancel pending encodes even on A → B → A, without replacing an in-flight or uncertain request key.
  if (previous) {
    const previousDraft = drafts.get(previous);
    if (previousDraft && !pendingMessages.has(previousDraft.conversationId)) previousDraft.key = createUuidV4();
  }
  contextDrawerOpen.value = false;
  replyPreview.value = null;
  focusedMessage.value = null;
  expandedActions.value = null;
  quoteOpen.value = false;
  sendGuardError.value = null;
  checkedMessage.value = undefined;
  retryingAttachmentMsgId.value = null;
  loadingOlderMessages.value = false;
  extractingCommitmentMsgId.value = null;
  commitmentDraft.value = null;
  commitmentDialogOpen.value = false;
  olderMessages.value = [];
  nextMessagesCursor.value = activePage.value?.nextBefore ?? null;
  selectedMessageIds.value = [];
  quoteRetry.value = false;
  translationsMap.value = {};
  aiSuggestResult.value = null;
  aiSuggestIntent.value = '';
  aiSuggestLang.value = '';
  aiSuggestNeedsLang.value = false;
  aiSuggestOpen.value = false;
  showNoteComposer.value = Boolean(noteDraftSummary.value);
  trackedCommandId.value = null;
  trackedCommandStatus.value = null;
  stopCommandPollTimer();
}

watch([selectedScope, () => route.query.commandId], ([scope, rawCommandId]) => {
  const commandId = inboxObjectId(rawCommandId);
  if (scope && commandId && trackedCommandId.value !== commandId) startTrackingCommand(commandId);
}, { immediate: true });

// Only preview an explicitly requested version after checking the recipient,
// current project link and the fresh quote response. Never dispatch on navigation.
watch([selectedScope, linkedQuoteId, () => route.query.projectId], ([scope, id]) => {
  if (!id || !scope) return;
  if (composerLocked.value || composerText.value.trim() || pendingAttachments.value.length || quotedMessage.value) {
    toast.info(t('common.reviewDraftFirst'));
    return;
  }
  if (invalidProjectLink.value || route.query.sourceId !== undefined || route.query.messageId !== undefined) {
    toast.info(t('common.quoteUnavailable'));
    return;
  }
  selectedMessageIds.value = [];
  quoteProject.value = linkedProjectId.value ?? '';
  quoteOpen.value = true;
  quoteId.value = id;
}, { immediate: true });

function handleGlobalRefresh() {
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.capabilities() });
  if (inChat.value) {
    refreshMail();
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
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.emails() });
  }
}
</script>

<template>
  <DefineChannels>
    <header class="flex min-h-[50px] min-w-0 flex-wrap items-center gap-x-5 border-b border-border-subtle px-4 sm:px-6">
      <h1 class="font-display text-xl font-semibold tracking-tight text-ink-primary">{{ t('inbox.header.title') }}</h1>
      <UiTabs :model-value="activeTopTab" :items="topTabOptions" variant="underline"
        data-gs="inbox-top-tabs" @update:model-value="handleTopTabUpdate" />
      <div class="ml-auto flex min-w-0 items-center gap-1.5">
        <span v-if="inChat" class="inline-flex items-center gap-1.5 text-xs text-ink-secondary"
          data-gs="inbox-sse-status" role="status" :title="sseHealthLabel">
          <span class="gs-dot" :class="'gs-dot-' + sseBadgeTone" />
          <span :class="{ 'sr-only': realtimeStore.health === 'connected' }">{{ sseHealthLabel }}</span>
        </span>
        <UiButton v-if="realtimeStore.health === 'degraded' || realtimeStore.health === 'maintenance'"
          variant="secondary" size="xs" @click="sseBus.retryRealtime()">
          <Radio class="size-3.5" />
          {{ t('inbox.header.retryRealtime') }}
        </UiButton>
        <UiButton variant="ghost" size="xs" class="size-8 p-0" :title="t('inbox.header.refresh')"
          :aria-label="t('inbox.header.refresh')" @click="handleGlobalRefresh">
          <RefreshCw class="size-4" />
        </UiButton>
      </div>
      <div v-if="capabilitiesQuery.data.value" class="flex w-full flex-wrap gap-x-3 gap-y-1 text-xs text-ink-secondary empty:hidden">
        <span v-if="activeTopTab !== 'whatsapp' && capabilitiesQuery.data.value.mailPause" class="text-brass-ink">
          {{ t('inbox.header.capMailPaused') }}
        </span>
        <span v-if="activeTopTab === 'email' && sessionStore.isAdmin" class="inline-flex items-center gap-1.5">
          <span class="gs-dot" :class="capabilitiesQuery.data.value.manualReplyMode === 'formal' ? 'gs-dot-info' : capabilitiesQuery.data.value.manualReplyMode === 'stub' ? 'gs-dot-warning' : 'gs-dot-neutral'" />
          {{ capabilitiesQuery.data.value.manualReplyMode === 'formal' ? t('inbox.header.capManualFormal')
            : capabilitiesQuery.data.value.manualReplyMode === 'stub' ? t('inbox.header.capManualStub') : t('inbox.header.capManualDisabled') }}
        </span>
      </div>
      <p v-if="capabilitiesQuery.isError.value" role="status" class="text-xs text-brass-ink">
        {{ t('inbox.header.capUnavailable') }}
      </p>
    </header>
  </DefineChannels>
  <section class="mx-auto min-w-0 bg-surface" data-gs="inbox-workspace">
    <ChannelHeader />
    <div v-if="inChat" class="chat-workspace grid min-w-0 [--chat-bottom:calc(68px+env(safe-area-inset-bottom)+var(--chat-extra,0px))] md:[--chat-bottom:0px] grid-cols-1 lg:grid-cols-[320px_minmax(0,1fr)] xl:grid-cols-[320px_minmax(0,1fr)_minmax(360px,380px)]"
      data-gs="inbox-whatsapp-workspace">
      <aside class="min-h-0 min-w-0 flex-col overflow-hidden lg:border-r lg:border-border-subtle"
        :class="selectedConversationId ? 'hidden lg:flex' : 'flex'" data-gs="inbox-conversation-list">
        <div class="space-y-2 px-4 pt-1 pb-3 sm:px-5">
          <div class="relative">
            <UiInput
              v-model="convSearch"
              maxlength="120"
              :aria-label="t('inbox.whatsapp.searchPlaceholder')"
              :placeholder="t('inbox.whatsapp.searchPlaceholder')"
              class="h-8.5 pl-8 text-xs"
            />
            <Search
              class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted"
            />
          </div>

          <div v-if="activeTopTab === 'whatsapp'" class="flex flex-wrap gap-0.5">
            <UiButton
              v-for="f in (['all', 'unread', 'awaiting', 'issue'] as const)"
              :key="f"
              variant="ghost"
              :class="convFilter === f ? 'px-2 bg-surface-subtle font-semibold text-ink-primary' : 'px-2'"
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

        <div class="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3">
          <div v-if="withMail" class="mb-1 flex items-center justify-between gap-1 px-2 text-[11px] text-ink-muted">
            <span>{{ t('inbox.tabs.recent') }}</span>
            <UiButton size="xs" variant="ghost" @click="handleTopTabUpdate('email')">
              {{ t('inbox.tabs.allMail') }} <ChevronRight class="size-3.5" />
            </UiButton>
          </div>
          <div v-if="mailFailed" role="alert" class="mb-2 flex items-center justify-between gap-2 rounded-sm bg-brass-bg px-3 py-2 text-xs text-brass-ink">
            {{ t('inbox.tabs.mailRetry') }}
            <UiButton size="xs" variant="outline" @click="refreshMail">{{ t('common.retry') }}</UiButton>
          </div>
          <div v-if="conversationsQuery.isError.value" role="alert" class="flex items-center justify-between gap-2 rounded-sm bg-brass-bg px-3 py-2 text-xs text-brass-ink">
            {{ t('inbox.tabs.chatRetry') }}
            <UiButton size="xs" variant="outline" @click="conversationsQuery.refetch()">{{ t('common.retry') }}</UiButton>
          </div>
          <p v-if="(conversationsQuery.isLoading.value || mailPending) && !inboxRows.length" class="p-4 text-xs text-ink-muted">
            {{ t('common.loading') }}
          </p>
          <div
            v-else-if="!inboxRows.length && !conversationsQuery.isError.value && !mailFailed"
            class="flex flex-col items-center justify-center px-4 py-12 text-center"
          >
            <VisualPrismArt variant="plane" class="w-32 lg:hidden" />
            <p class="mt-3 text-sm font-semibold text-ink-primary">
              {{ t(activeTopTab === 'all' ? 'inbox.tabs.empty' : 'inbox.whatsapp.emptyConversationsTitle') }}
            </p>
            <p class="mt-1 max-w-xs text-xs leading-relaxed text-ink-secondary">
              {{ t('inbox.whatsapp.emptyConversationsDesc') }}
            </p>
          </div>

          <ul v-else class="space-y-1">
            <li v-for="row in inboxRows" :key="row.type + row.id"
              v-memo="[row.type === 'whatsapp' ? row.chat : row, locale, selectedConversationId === row.id,
                row.type === 'whatsapp' && !!hasUnsentText(row.chat)]">
              <InboxConversationRow v-if="row.type === 'whatsapp'" :chat="row.chat"
                :selected="selectedConversationId === row.id" :has-draft="!!hasUnsentText(row.chat)"
                :time="formatConversationTime(row.time)" @click="selectConversation(row.chat)" />
              <button v-else type="button"
                class="flex w-full cursor-pointer items-start gap-3 rounded-md px-3 py-3.5 text-left hover:bg-surface-hover focus-visible:-outline-offset-2"
                @click="openMail(row.type, row.id)">
                <ContactAvatar badge-channel="email" :person="row.contactAvatar"
                  :fallback="row.title || '?'" />
                <span class="min-w-0 flex-1">
                  <span class="flex items-baseline justify-between gap-1.5">
                    <span class="truncate text-[13px] font-semibold">{{ row.title || t('inbox.tabs.email') }}</span>
                    <span class="gs-tabular shrink-0 text-[11px] text-ink-muted">{{ formatConversationTime(row.time) }}</span>
                  </span>
                  <span class="mt-1 line-clamp-2 text-xs leading-relaxed text-ink-secondary [overflow-wrap:anywhere]">
                    {{ row.subject || row.snippet || t('inbox.email.noSubject') }}
                  </span>
                  <span v-if="row.held" class="text-[11px] text-brass-ink">{{ t('inbox.tabs.mailHeld') }}</span>
                </span>
              </button>
            </li>
          </ul>

          <div v-if="conversationsQuery.hasNextPage.value" class="p-2">
            <UiButton
              variant="outline"
              size="xs"
              class="w-full"
              :loading="conversationsQuery.isFetchingNextPage.value"
              :disabled="conversationsQuery.isFetching.value"
              @click="conversationsQuery.fetchNextPage()"
            >
              {{ t('inbox.whatsapp.loadMoreConversations') }}
            </UiButton>
          </div>
        </div>
      </aside>

      <!-- 中栏：消息流 + AI 工具 + 线下备注 + 幂等发送框 -->
      <main
        class="@container min-h-0 min-w-0 flex-col overflow-hidden bg-surface"
        :class="selectedConversationId ? 'flex' : 'hidden lg:flex xl:col-span-2'"
        data-gs="inbox-message-pane"
      >
        <div
          v-if="selectedConversationId && !selectedConversation"
          class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm"
        >
          <p v-if="messagesQuery.isFetching.value">{{ t('inbox.whatsapp.loadingMessages') }}</p>
          <template v-else>
            <p role="alert">{{ t('inbox.whatsapp.unavailableConversation') }}</p>
            <UiButton variant="outline" size="xs" @click="messagesQuery.refetch()">{{ t('common.retry') }}</UiButton>
          </template>
          <UiButton variant="ghost" size="xs" @click="closeConversation">{{ t('inbox.whatsapp.backToList') }}</UiButton>
        </div>
        <div
          v-else-if="!selectedConversation"
          class="flex flex-1 flex-col items-center justify-center p-6 text-center"
        >
          <VisualPrismArt variant="plane" class="w-48" />
          <h2 class="mt-3 font-display text-base font-semibold text-ink-primary">
            {{ t('inbox.whatsapp.emptySelectTitle') }}
          </h2>
          <p class="mt-1 max-w-md text-xs leading-relaxed text-ink-secondary">
            {{ t('inbox.whatsapp.emptySelectDesc') }}
          </p>
        </div>

        <template v-else>
          <header class="flex min-h-16 shrink-0 items-center gap-2 px-3 py-3 sm:min-h-[76px] sm:px-5">
            <UiButton v-if="fromCustomers" variant="ghost" size="xs" class="min-h-9 px-1.5" @click="closeConversation">
              <ArrowLeft class="size-4" />
              <span class="hidden sm:inline">{{ t('inbox.whatsapp.backToCustomers') }}</span>
              <span class="sr-only sm:hidden">{{ t('inbox.whatsapp.backToCustomers') }}</span>
            </UiButton>
            <UiButton v-else variant="ghost" size="xs" class="size-9 p-0 lg:hidden"
              :aria-label="t('inbox.whatsapp.backToList')" @click="closeConversation">
              <ArrowLeft class="size-4" />
            </UiButton>
            <InboxPeerAvatar :chat="selectedConversation" size="sm" />
            <div class="min-w-0 flex-1">
              <h2 class="truncate text-sm font-semibold text-ink-primary" :title="chatTitle(selectedConversation)">{{ chatTitle(selectedConversation) }}</h2>
              <p v-if="!knownPeer(selectedConversation)" class="text-xs text-brass-ink">
                {{ t('inbox.whatsapp.unverifiedPeer') }}
              </p>
              <p v-else class="truncate text-xs text-ink-secondary">
                {{ peerCompany(selectedConversation) || selectedConversation.peer?.maskedIdentifier || t('inbox.tabs.whatsapp') }}
              </p>
            </div>
            <div class="flex shrink-0 items-center gap-1">
              <UiButton variant="ghost" size="xs" class="min-h-9 px-1.5"
                :title="t(translationTargetLang === 'zh' ? 'inbox.whatsapp.translationLangZh' : 'inbox.whatsapp.translationLangEn')"
                @click="translationTargetLang = translationTargetLang === 'zh' ? 'en' : 'zh'">
                <Languages class="size-4" />
                <span class="sr-only sm:not-sr-only">{{ t(translationTargetLang === 'zh' ? 'inbox.whatsapp.translationLangZh' : 'inbox.whatsapp.translationLangEn') }}</span>
                <span class="text-[11px] sm:hidden" aria-hidden="true">{{ t(translationTargetLang === 'zh' ? 'inbox.whatsapp.targetChinese' : 'inbox.whatsapp.targetEnglish') }}</span>
              </UiButton>
              <UiButton variant="ghost" size="xs" class="size-9 p-0" :aria-pressed="showNoteComposer" :aria-label="t('inbox.whatsapp.addNoteBtn')"
                :title="t('inbox.whatsapp.addNoteBtn')" @click="showNoteComposer = !showNoteComposer">
                <StickyNote class="size-4" />
              </UiButton>
              <UiButton variant="ghost" size="xs" class="size-9 p-0 xl:hidden" data-gs="inbox-open-context-drawer"
                :aria-label="t('inbox.whatsapp.openContextDrawer')" :title="t('inbox.whatsapp.openContextDrawer')" @click="contextDrawerOpen = true">
                <PanelRight class="size-4" />
              </UiButton>
            </div>
          </header>

          <InboxInquiryFocus v-if="!messagesQuery.isError.value" :key="selectedScope ?? undefined" :conversation="selectedConversation"
            :quote-project-id="selectedQuote?.projectId" :source-board="visibleBoard"
            :checking-board="boardQuery.isFetching.value" @retry-board="boardQuery.refetch()"
            :messages="displayedMessages" :has-older="!!nextMessagesCursor" :loading-older="loadingOlderMessages"
            @focus="revealMessage" @locate="locateProject" @older="loadOlderMessages" />
          <button v-if="selectedMessageIds.length" type="button" class="mx-3 flex shrink-0 cursor-pointer items-center justify-between rounded-sm bg-brand-tint px-3 py-2 text-xs font-medium text-brand-ink xl:hidden"
            @click="contextDrawerOpen = true">
            {{ t('inbox.context.selectedMessagesHint', { count: selectedMessageIds.length }) }}
            <ChevronRight class="size-4" />
          </button>

          <p v-if="selectedConversation.connectionStatus !== 'connected'" role="status"
            class="flex flex-wrap items-center gap-2 bg-brass-bg px-4 py-2 text-xs text-brass-ink">
            {{ t('inbox.whatsapp.connectionProblem') }}
            <RouterLink v-if="sessionStore.isAdmin" :to="ROUTES.SETTINGS_CHANNELS" class="font-semibold underline">
              {{ t('inbox.whatsapp.reconnect') }}
            </RouterLink>
            <span v-else>{{ t('inbox.whatsapp.notifyAdmin') }}</span>
          </p>
          <!-- 线下备注输入折叠栏 -->
          <form
            v-if="showNoteComposer"
            class="max-h-[32%] shrink-0 space-y-2 overflow-auto border-b border-border-subtle bg-brand-tint/35 px-4 py-3"
            @submit.prevent="saveNote"
          >
            <textarea
              v-model="noteDraftSummary"
              maxlength="2000"
              :readonly="createNoteMutation.isPending.value"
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
          <div ref="messagePane" class="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-3 pt-4 pb-5 sm:px-5" @scroll.passive="markVisibleLatest">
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
              v-else-if="messagesQuery.isError.value"
              class="space-y-2 text-center text-sm"
            >
              <p role="alert">{{ t('inbox.whatsapp.unavailableConversation') }}</p>
              <UiButton variant="outline" size="xs" @click="messagesQuery.refetch()">{{ t('common.retry') }}</UiButton>
            </div>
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

            <ul v-else class="space-y-4">
              <li
                v-for="msg in displayedMessages"
                :key="msg.id"
                v-memo="[
                  msg, selectedScope, locale, whatsappAiAvailable, translationTargetLang, translationsMap[msg.id], focusedMessage === msg.id,
                  expandedActions === msg.id, selectedConversation.peer?.title, selectedConversation.peer?.titleSource,
                  selectedConversation.peer?.unverified, selectedConversation.peer?.companyName, selectedConversation.peer?.contactAvatar,
                  retryingAttachmentMsgId === msg.id, extractingCommitmentMsgId === msg.id,
                  composerLocked || quoteOpen, selectedMessageIds.includes(msg.id),
                ]"
                class="flex min-w-0 items-start gap-2 scroll-my-2 rounded-md"
                :data-message-id="msg.id"
                :class="[isOutgoingMessage(msg) ? 'justify-end' : 'justify-start', focusedMessage === msg.id && 'bg-brand-tint/30 ring-2 ring-brand-border ring-offset-2 ring-offset-surface']"
              >
                <InboxPeerAvatar v-if="!isOutgoingMessage(msg)" :chat="selectedConversation" size="xs" />
                <article class="group min-w-0 max-w-[88%] space-y-1 text-sm [overflow-wrap:anywhere] sm:max-w-[85%]">
                  <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-muted"
                    :class="isOutgoingMessage(msg) ? 'justify-end' : 'justify-start'">
                    <span v-if="focusedMessage === msg.id" class="font-medium text-brand-primary">{{ t('inbox.focus.located') }}</span>
                    <span v-if="msg.authorDisplayName && msg.authorDisplayName !== chatTitle(selectedConversation)" class="max-w-36 truncate font-medium">
                      {{ msg.authorDisplayName }}
                    </span>
                    <span v-if="msg.origin === 'other_device'">{{ t('inbox.whatsapp.originOtherDevice') }}</span>
                    <span class="gs-tabular">{{ dayjs(msg.sentAt || msg.createdAt).format('MM-DD HH:mm') }}</span>
                    <UiBadge v-if="msg.deliveryStatus" :tone="deliveryTone(msg.deliveryStatus)">
                      {{ deliveryStatusLabel(msg.deliveryStatus) }}
                    </UiBadge>
                  </div>
                  <div class="w-fit max-w-full space-y-2 rounded-lg px-3.5 py-2.5"
                    :class="isOutgoingMessage(msg) ? 'ml-auto rounded-tr-xs bg-brand-tint' : 'rounded-tl-xs bg-surface-subtle'">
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

                  </div>

                  <!-- 译文展示 -->
                  <div
                    v-if="translationsMap[msg.id] && translationsMap[msg.id]?.version === msg.textVersion"
                    class="space-y-1 px-1 py-0.5 text-xs text-ink-secondary"
                  >
                    <div class="flex items-center justify-between gap-2">
                      <span class="inline-flex items-center gap-1 text-[11px] font-medium text-ink-muted">
                        <Languages class="size-3.5" />
                        {{ t(translationsMap[msg.id]?.language === 'zh' ? 'inbox.whatsapp.translatedZh' : 'inbox.whatsapp.translatedEn') }}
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
                  <div class="flex min-h-7 flex-wrap items-center gap-1 text-[11px] text-ink-muted"
                    :class="isOutgoingMessage(msg) ? 'justify-end' : ''">
                    <button
                      v-if="whatsappAiAvailable && msg.content && msg.textVersion && (translationsMap[msg.id]?.status !== 'translated' || translationsMap[msg.id]?.language !== translationTargetLang)"
                      :disabled="translationsMap[msg.id]?.status === 'loading'"
                      type="button"
                      class="inline-flex cursor-pointer items-center gap-1 rounded-xs px-1.5 py-0.5 text-ink-secondary transition-colors hover:bg-surface-hover hover:text-ink-primary"
                      @click="handleTranslateMessage(msg)"
                    >
                      <Languages class="size-3" />
                      {{ t(translationsMap[msg.id]?.status === 'loading' ? 'inbox.whatsapp.translatingBtn' : 'inbox.whatsapp.translateBtn') }}
                    </button>

                    <button
                      v-if="whatsappAiAvailable && msg.content && (expandedActions === msg.id || extractingCommitmentMsgId === msg.id)"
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
                      @click="quotedMessage = { id: msg.id, content: msg.content }"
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
                      v-if="msg.direction === 'incoming' && (expandedActions === msg.id || selectedMessageIds.length)"
                      :aria-pressed="selectedMessageIds.includes(msg.id)"
                      @click="toggleSelectMessage(msg.id)"
                    >
                      <CheckSquare v-if="selectedMessageIds.includes(msg.id)" class="size-3" />
                      <Square v-else class="size-3" />
                      {{ t('inbox.whatsapp.selectForPurchase') }}
                    </button>
                    <button v-if="msg.content || msg.direction === 'incoming'" type="button"
                      class="inline-flex min-h-7 min-w-7 cursor-pointer items-center justify-center rounded-sm text-ink-secondary hover:bg-surface-hover"
                      :aria-expanded="expandedActions === msg.id"
                      :aria-label="t('inbox.whatsapp.moreActions')" :title="t('inbox.whatsapp.moreActions')"
                      @click="expandedActions = expandedActions === msg.id ? null : msg.id">
                      <Ellipsis class="size-4" />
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
          <div class="max-h-[52%] shrink-0 space-y-2.5 overflow-y-auto px-3 py-3 sm:px-5 sm:pb-5">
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
              v-if="whatsappAiAvailable && aiSuggestOpen"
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

            <UiButton v-if="quoteOpen" variant="outline" size="xs"
              :disabled="sendMessageMutation.isPending.value || retryPendingSameIntent || !!composerText.trim() || pendingAttachments.length > 0 || !!quotedMessage"
              @click="closeQuotePreview">
              <GainosOpticalIcon name="quotes" :size="15" />
              {{ t('common.cancel') }}
            </UiButton>
            <div v-if="quoteOpen" class="space-y-2.5 rounded-md border border-border-tray-warm bg-tray-warm p-3 text-xs">
              <div class="flex items-center gap-2 font-semibold text-ink-primary">
                <ChannelBrandIcon name="whatsapp" :size="18" />
                {{ t('common.waDispatch') }}
              </div>
              <p class="break-words font-medium">{{ chatTitle(selectedConversation) }}
                {{ selectedConversation.peer?.maskedIdentifier }}</p>
              <p class="leading-relaxed text-ink-secondary">{{ t('common.waDispatchNotice') }}</p>
              <p v-if="boardQuery.isFetching.value || quoteQuery.isFetching.value">{{ t('common.loading') }}</p>
              <UiButton v-else-if="boardQuery.isError.value" variant="outline" size="xs" @click="boardQuery.refetch()">{{ t('common.retry') }}</UiButton>
              <p v-else-if="!activeBoard">{{ t('common.lockedMode') }}</p>
              <UiButton v-else-if="quoteQuery.isError.value" variant="outline" size="xs" @click="quoteQuery.refetch()">{{ t('common.retry') }}</UiButton>
              <p v-else-if="!availableQuotes.length">{{ t('common.quoteUnavailable') }}</p>
              <select v-else v-model="quoteId" class="w-full rounded-sm border border-border-control bg-surface p-2" :aria-label="t('common.chooseQuote')"
                :disabled="retryPendingSameIntent || sendMessageMutation.isPending.value">
                <option value="">{{ t('common.chooseQuote') }}</option>
                <option v-for="q in availableQuotes" :key="q.id" :value="q.id">
                  {{ q.projectTitle }} · {{ t('inbox.whatsapp.quoteRevision', { revision: q.revision }) }} {{ q.currency }} {{ q.priceTerms?.totalPrice || q.priceTerms?.unitPrice }}
                </option>
              </select>
              <p v-if="quoteId && !selectedQuote && !quoteQuery.isFetching.value && availableQuotes.length" role="alert">
                {{ t('common.quoteUnavailable') }}
              </p>
              <template v-if="selectedQuote">
                <p class="[overflow-wrap:anywhere] text-ink-muted">{{ selectedQuote.projectTitle }} · {{ t('inbox.whatsapp.quoteRevision', { revision: selectedQuote.revision }) }}</p>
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
            <div class="space-y-1.5 rounded-md border border-border-default bg-surface p-2 shadow-warm-sm focus-within:border-brand-primary sm:p-3">
              <div v-if="!quoteOpen" class="flex min-w-0 items-center gap-1.5 px-1 text-xs text-ink-secondary">
                <ChannelBrandIcon name="whatsapp" :size="17" :title="t('inbox.tabs.whatsapp')" />
                <span class="truncate">{{ t('inbox.tabs.whatsapp') }} · {{ chatTitle(selectedConversation) }}</span>
                <span v-if="!knownPeer(selectedConversation)" class="shrink-0 text-[11px] font-medium text-brass-ink">{{ t('inbox.whatsapp.unverifiedPeer') }}</span>
              </div>
              <textarea
                v-if="!quoteOpen"
                v-model="composerText"
                :readonly="composerLocked"
                rows="2"
                :aria-label="t('inbox.whatsapp.composerPlaceholder')"
                :placeholder="t('inbox.whatsapp.writeTo', { name: chatTitle(selectedConversation) })"
                class="block w-full resize-none bg-transparent px-2 py-1 text-sm leading-relaxed text-ink-primary placeholder:text-ink-muted focus-visible:outline-none"
                @keydown="handleComposerKeydown"
              />

              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-1">
                  <input
                    ref="attachmentInputRef"
                    type="file"
                    multiple
                    class="hidden"
                    :disabled="composerLocked || quoteOpen"
                    :key="selectedScope ?? undefined"
                    @change="handleAttachmentFileChange"
                  />
                  <UiButton
                    v-if="whatsappAiAvailable && !quoteOpen"
                    variant="ghost"
                    size="xs"
                    class="min-h-9 min-w-8 px-1.5"
                    :title="t('inbox.whatsapp.attachBtn')"
                    :disabled="composerLocked || quoteOpen || pendingAttachments.length >= MAX_ATTACHMENT_COUNT"
                    @click="attachmentInputRef?.click()"
                  >
                    <Paperclip class="size-3.5" />
                    <span class="sr-only @min-[30rem]:not-sr-only">{{ t('inbox.whatsapp.attachBtn') }}</span>
                    <span v-if="pendingAttachments.length" class="gs-tabular">({{ pendingAttachments.length }}/{{ MAX_ATTACHMENT_COUNT }})</span>
                  </UiButton>

                  <UiButton
                    v-if="!quoteOpen"
                    variant="ghost"
                    size="xs"
                    class="min-h-9 min-w-8 px-1.5"
                    :title="t('inbox.whatsapp.aiSuggestToggle')"
                    :aria-pressed="aiSuggestOpen"
                    :disabled="composerLocked || quoteOpen" @click="aiSuggestOpen = !aiSuggestOpen"
                  >
                    <Sparkles class="size-3.5 text-brand-vivid" />
                    <span class="sr-only @min-[32rem]:not-sr-only">{{ t('inbox.whatsapp.aiSuggestToggle') }}</span>
                  </UiButton>
                  <RouterLink v-if="!quoteOpen && !composerLocked" :to="ROUTES.CATALOG"
                    :title="t('nav.items.catalog')"
                    class="inline-flex min-h-9 min-w-8 items-center justify-center gap-1.5 rounded-sm px-1.5 text-xs text-ink-secondary hover:bg-surface-hover">
                    <GainosOpticalIcon name="catalog" :size="16" />
                    <span class="sr-only @min-[30rem]:not-sr-only">{{ t('nav.items.catalog') }}</span>
                  </RouterLink>
                  <UiButton v-if="!quoteOpen && selectedConversation.relatedProjects?.length"
                    :title="t('inbox.whatsapp.reviewQuote')"
                    variant="ghost" size="xs" class="min-h-9 min-w-8 px-1.5" :disabled="composerLocked || !!composerText.trim() || pendingAttachments.length > 0 || !!quotedMessage"
                    @click="composeProjectQuote(linkedProjectId ?? '')">
                    <GainosOpticalIcon name="quotes" :size="15" />
                    <span class="sr-only @min-[30rem]:not-sr-only">{{ t('inbox.whatsapp.quoteAction') }}</span>
                  </UiButton>
                </div>

                <UiButton
                  variant="primary"
                  size="sm"
                  data-gs="inbox-send-btn"
                  class="ml-auto min-h-9 min-w-9 rounded-md px-2.5"
                  :disabled="!canSubmitMessage"
                  :loading="sendMessageMutation.isPending.value"
                  @click="requestSend"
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
                    <span v-else>{{ t('inbox.whatsapp.previewReply') }}</span>
                  </template>
                </UiButton>
              </div>
            </div>
            <p v-if="!quoteOpen && pendingAttachments.length" class="text-[11px] text-ink-muted">
              {{ t('inbox.whatsapp.attachmentRuleHint', { maxCount: MAX_ATTACHMENT_COUNT }) }}
            </p>
          </div>
        </template>
      </main>

      <!-- 右栏（1440px xl 三栏常驻展示买家/采购单/个人提醒上下文） -->
      <aside v-if="selectedConversation && railScope === selectedScope" class="gs-split-inspector hidden overflow-y-auto xl:block" data-gs="inbox-context-rail">
        <InboxContextPanel
          :key="selectedScope ?? undefined"
          :conversation="selectedConversation"
          :active-project-id="activeInquiryId"
          :assignment-scope="route.fullPath" :assignment-blocked="assignmentBlocked"
          @locate="locateProject"
          :selected-message-ids="selectedMessageIds"
          :purchase-board="activeBoard"
          :checking-purchases="boardQuery.isFetching.value"
          :purchase-error="boardQuery.isError.value"
          @retry-purchases="boardQuery.refetch()"
          :quotes="quoteOpen && quoteQuery.isSuccess.value ? availableQuotes : []"
          @clear-selected-messages="selectedMessageIds = []"
          @compose-quote="composeProjectQuote"
        />
      </aside>
    </div>

    <!-- ================================================================ -->
    <!-- 通道 B：开发信邮件回复 + 10s 同步 + 纯入站改挂 + Admin 裁决       -->
    <!-- ================================================================ -->
    <template v-else>
      <InboxEmailPane class="px-4 sm:px-6" />
    </template>

    <!-- 移动端与中小屏买家上下文抽屉 -->
    <UiDrawer
      v-model:open="contextDrawerOpen"
      :title="t('inbox.whatsapp.contextDrawerTitle')"
      :description="t('inbox.whatsapp.contextDrawerDesc')"
      size="md"
    >
      <InboxContextPanel
        v-if="selectedConversation"
        :key="selectedScope ?? undefined"
        :conversation="selectedConversation"
        :active-project-id="activeInquiryId"
        :assignment-scope="route.fullPath" :assignment-blocked="assignmentBlocked"
        @locate="locateProject"
        :selected-message-ids="selectedMessageIds"
        :purchase-board="activeBoard"
        :checking-purchases="boardQuery.isFetching.value"
        :purchase-error="boardQuery.isError.value"
        @retry-purchases="boardQuery.refetch()"
        :quotes="quoteOpen && quoteQuery.isSuccess.value ? availableQuotes : []"
        @clear-selected-messages="selectedMessageIds = []"
        @compose-quote="composeProjectQuote"
      />
    </UiDrawer>

    <UiDialog v-model:open="previewOpen" :title="t('inbox.whatsapp.previewReply')" :description="t('inbox.whatsapp.previewHint')">
      <div v-if="replyPreview && selectedConversation" class="space-y-3 [overflow-wrap:anywhere]">
        <div class="flex items-center gap-3">
          <InboxPeerAvatar :chat="selectedConversation" badge />
          <div class="min-w-0">
            <p class="font-semibold">{{ chatTitle(selectedConversation) }}</p>
            <p class="text-xs text-ink-secondary">{{ selectedConversation.peer?.maskedIdentifier }}</p>
          </div>
        </div>
        <p v-if="!knownPeer(selectedConversation)" class="text-xs text-brass-ink">{{ t('inbox.whatsapp.reviewIdentity') }}</p>
        <p v-if="selectedConversation.channelDisplayName" class="text-xs text-ink-secondary">
          {{ t('inbox.whatsapp.sendingFrom', { account: selectedConversation.channelDisplayName }) }}
        </p>
        <p v-if="replyPreview.quotedSourceMessageId" class="rounded-sm bg-shell p-3 text-xs text-ink-secondary">
          {{ t('inbox.whatsapp.quotingBanner', { preview: replyPreview.quotedContent || t('inbox.whatsapp.contentUnavailable') }) }}
        </p>
        <p v-if="replyPreview.content" class="rounded-md rounded-tr-xs bg-brand-tint p-3 leading-relaxed whitespace-pre-wrap">{{ replyPreview.content }}</p>
        <p v-for="file in replyPreview.attachments" :key="file.id" class="flex items-center gap-2 text-xs">
          <Paperclip class="size-4 shrink-0" /> {{ file.name }} · {{ formatBytes(file.size) }}
        </p>
      </div>
      <template #footer>
        <UiButton variant="outline" @click="previewOpen = false">{{ t('inbox.whatsapp.backToEdit') }}</UiButton>
        <UiButton :disabled="!canSubmitMessage || composerLocked || quoteOpen || !replyPreview"
          data-gs="inbox-send-confirm" @click="confirmReply">
          <Send class="size-4" /> {{ t('inbox.whatsapp.sendBtn') }}
        </UiButton>
      </template>
    </UiDialog>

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

<style scoped>
:global(.gs-workbench[data-running="true"] [data-gs="inbox-whatsapp-workspace"]) {
  --chat-extra: 52px;
}
.chat-workspace {
  height: calc(100dvh - var(--gs-topbar-h) - 50px - var(--chat-bottom, 0px));
  min-height: 30rem;
}
.chat-workspace :deep(.gs-underline-tabs) {
  gap: 1.125rem;
  overflow-x: auto;
}
.chat-workspace :deep(.gs-underline-tab) {
  min-height: 2.25rem;
  font-size: 0.8125rem;
}
.chat-workspace [data-message-id] article button {
  min-height: 1.75rem;
}
@container (width < 38rem) {
  .chat-workspace [data-message-id] article button {
    min-height: 2rem;
  }
}
</style>
