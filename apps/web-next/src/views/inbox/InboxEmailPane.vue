<script setup lang="ts">
import { useRoute } from 'vue-router';
import { sourcingApi } from '@/api/domains/sourcing';
import { memberCustomersApi } from '@/api/domains/customers-member';
import { createOutreachEmail } from '@/api/domains/inbox';
import { consumeOutreachComposeHandoff, restoreTarget, isConfirmedRecommendedLead,
  requiresOutreachSourceNotice, CONFIRMED_STATUSES, type ComposeHandoff } from '@/domains/outreach/compose-handoff';
import { ApiError } from '@/api/http';
import { formatError } from '@/utils/api-error';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Clock,
  FileText,
  GitBranch,
  Mail,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Unlock,
  XCircle,
} from '@lucide/vue';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { formatCountryLabel } from '@/utils/country';
import {
  decideManualReplyApproval,
  decideRecipientReview,
  editManualReplyDraft,
  getInboundThreadDetail,
  getManualReplyDraft,
  getOutreachReplyBody,
  getOutreachReplyCopilot,
  getRecipientReviewDetail,
  getRecipientReviewOriginal,
  listInboundThreads,
  listInboundThreadTargets,
  listOutreachReplies,
  listRecipientReviews,
  OUTREACH_IMAP_MANUAL_SYNC_COOLDOWN_MS,
  releaseRecipientReviewCompany,
  sendManualReplyDraft,
  submitManualReplyDraft,
  syncOutreachReplies,
  updateInboundThreadAttribution,
  type ExternalMail,
  type InboundAttributionTargetKind,
  type OutreachReplyItem,
  type RecipientReviewItem,
  type WorkspaceImapSyncSummary,
} from '@/api/domains/inbox';
import { queryKeys } from '@/api/query-keys';
import { EntityAvatar, GainosOpticalIcon } from '@/assets/brand';
import { atelierMedia } from '@/assets/generated';
import {
  toast,
  UiBadge,
  UiButton,
  UiInput,
  UiSelect,
  type SelectOption,
} from '@/components/ui';
import { useSessionStore } from '@/stores/session';
import { createIdempotencyLocker, isUnknownOutcomeError } from '@/utils/id';

type EmailSubPane = 'replies' | 'inbound' | 'reviews';

const write = useWriteIntent();
const { t, te, locale } = useI18n();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();

/** 严格基于会话角色裁剪 Admin 能力，普通 Member 彻底隐藏且绝不发出 403 请求。 */
const isAdmin = computed(() => sessionStore.isAdmin);

const route = useRoute();
const compose = ref<ComposeHandoff | null>(null);
const recipient = ref('');
const requireManualSelection = ref(false);
const checkingTarget = ref(false);
const composeGeneration = sessionStore.sessionGeneration;
const needsNotice = computed(() => requiresOutreachSourceNotice(compose.value?.countryCode?.toUpperCase() ?? ''));

watch(() => route.query.compose, async (token, _, cleanup) => {
  if (typeof token !== 'string') return;
  let stale = false;
  cleanup(() => { stale = true; });
  const leadId = String(route.query.leadId ?? '');
  const handoff = consumeOutreachComposeHandoff(token, {
    workspaceId: sessionStore.workspaceId ?? '', userId: sessionStore.snapshot?.userId ?? '', leadId,
  });
  compose.value = handoff;
  recipient.value = '';
  requireManualSelection.value = true;
  if (!handoff) return toast.error(t('common.handoffExpired'));
  checkingTarget.value = true;
  try {
    const pkg = await memberCustomersApi.fetchLeadPackage(leadId);
    if (stale || composeGeneration !== sessionStore.sessionGeneration || pkg.lead_id !== leadId) return;
    if (!isAdmin.value && pkg.memberContactAccess?.canAccessLead !== true) return;
    const status = pkg.status;
    if (handoff.internalDraft || !CONFIRMED_STATUSES.includes(status)) return;
    const page = await sourcingApi.listLeads({ queue: 'recommended', status, limit: 100 });
    if (stale || composeGeneration !== sessionStore.sessionGeneration) return;
    const confirmed = page.data.some(lead => lead.id === leadId && isConfirmedRecommendedLead(lead));
    const addresses = (pkg.company_channels ?? []).filter(c => c.channel === 'email').map(c => c.value);
    const target = restoreTarget(handoff.recipientEmail, addresses, confirmed);
    requireManualSelection.value = target.requireManualSelection;
    recipient.value = target.recipient;
  } catch {
    if (!stale) requireManualSelection.value = true;
  } finally {
    if (!stale) checkingTarget.value = false;
  }
}, { immediate: true });

const saveCompose = useMutation({
  mutationFn: async () => {
    const draft = compose.value;
    if (!draft || checkingTarget.value || !recipient.value.trim()) throw new Error(t('common.manualSelection'));
    const country = draft.countryCode?.toUpperCase() ?? '';
    await write(`compose:${draft.leadId}`, {
      origin: 'unbound', recipientEmail: recipient.value.trim(), subject: draft.subject.trim(), body: draft.body.trim(),
      ...(/^[A-Z]{2}$/.test(country) ? { countryCode: country } : {}),
    }, (body, clientRequestId) => createOutreachEmail({ ...body, clientRequestId }, clientRequestId));
    return draft;
  },
  onSuccess: draft => {
    if (compose.value !== draft || composeGeneration !== sessionStore.sessionGeneration) return;
    toast.success(t('common.savedEmail'));
    compose.value = null;
  },
  onError: err => toast.error(formatError(err, t('common.unknownError'))),
});

const activePane = ref<EmailSubPane>('replies');

watch(isAdmin, (admin) => {
  if (!admin && activePane.value === 'reviews') {
    activePane.value = 'replies';
  }
});

/** 安全将后端可能返回的 HTML 邮件正文剥离为可读纯文本，杜绝不安全 HTML 注入风险。 */
function formatSafeEmailBody(format: 'text' | 'html' | 'excerpt' | 'unavailable', raw: string | null): string {
  if (!raw || format === 'unavailable') return '';
  if (format !== 'html') return raw;
  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(raw, 'text/html');
      doc.querySelectorAll('script, style, iframe, object').forEach((el) => el.remove());
      return (doc.body?.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
    } catch {
      // fallback below
    }
  }
  return raw.replace(/<[^>]+>/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

// ── 1. 手动 IMAP 同步（严格 10s 冷却防抖倒计时） ──

const cooldownUntilMs = ref(0);
const cooldownSeconds = ref(0);
const lastSyncSummary = ref<WorkspaceImapSyncSummary | null>(null);
let cooldownTimer: ReturnType<typeof setInterval> | null = null;

function stopCooldownTimer() {
  if (cooldownTimer) {
    clearInterval(cooldownTimer);
    cooldownTimer = null;
  }
}

function startSyncCooldown() {
  cooldownUntilMs.value = Date.now() + OUTREACH_IMAP_MANUAL_SYNC_COOLDOWN_MS;
  cooldownSeconds.value = Math.ceil(OUTREACH_IMAP_MANUAL_SYNC_COOLDOWN_MS / 1000);
  stopCooldownTimer();
  cooldownTimer = setInterval(() => {
    const remaining = cooldownUntilMs.value - Date.now();
    if (remaining <= 0) {
      cooldownSeconds.value = 0;
      cooldownUntilMs.value = 0;
      stopCooldownTimer();
      return;
    }
    cooldownSeconds.value = Math.ceil(remaining / 1000);
  }, 250);
}

onUnmounted(() => {
  stopCooldownTimer();
});

const syncMutation = useMutation({
  mutationFn: () => syncOutreachReplies(),
  onMutate: () => {
    startSyncCooldown();
  },
  onSuccess: (summary) => {
    lastSyncSummary.value = summary;
    toast.success(
      t('inbox.email.syncSuccessToast', {
        checked: summary.mailboxesChecked,
        processed: summary.processed,
        duplicates: summary.duplicates,
      }),
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.replies() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.inboundThreads() });
    if (selectedInboundId.value) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.inboundThreadDetail(selectedInboundId.value) });
    }
    if (isAdmin.value) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.recipientReviews() });
    }
  },
  onError: (err) => {
    toast.error(formatError(err, t('inbox.email.syncFailedToast')));
  },
});

function handleManualSync() {
  if (cooldownSeconds.value > 0 || syncMutation.isPending.value) return;
  syncMutation.mutate();
}

// ── 2. 分区一：开发信邮件回复流 + 正文 + AI Copilot + 仅 Admin 人工回信 ──

const replySearch = ref('');
const replyKindFilter = ref<'ALL' | OutreachReplyItem['kind']>('ALL');
const selectedReplyId = ref<string | null>(null);
const loadFullReplyBody = ref(false);
const copilotRequestedForId = ref<string | null>(null);

const repliesQuery = useInfiniteQuery({
  queryKey: queryKeys.inbox.replies(),
  initialPageParam: undefined as string | undefined,
  queryFn: ({ pageParam }) => listOutreachReplies(pageParam),
  getNextPageParam: (page, _pages, before) => {
    const lastId = page.at(-1)?.id;
    return page.length === 100 && lastId !== before ? lastId : undefined;
  },
});
const replies = computed(() => repliesQuery.data.value?.pages.flat() ?? []);

function externalMailLabel(mail: ExternalMail) {
  return mail.kind === 'reply' ? t('inbox.email.externalReply') : t('inbox.email.externalSent');
}

const filteredReplies = computed(() => {
  const list = replies.value;
  const q = replySearch.value.trim().toLowerCase();
  return list.filter((item) => {
    if (replyKindFilter.value !== 'ALL' && item.kind !== replyKindFilter.value) return false;
    if (!q) return true;
    const hay = [item.recipientEmail, item.subject, item.snippet, item.contactRef]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
});

const selectedReply = computed<OutreachReplyItem | null>(() => {
  if (!selectedReplyId.value) return null;
  return replies.value.find((r) => r.id === selectedReplyId.value) ?? null;
});

function selectReply(reply: OutreachReplyItem) {
  selectedReplyId.value = reply.id;
  loadFullReplyBody.value = false;
  copilotRequestedForId.value = null;
}

const replyBodyQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.inbox.replyBody(selectedReplyId.value ?? '', loadFullReplyBody.value),
  ),
  queryFn: () => getOutreachReplyBody(selectedReplyId.value!, loadFullReplyBody.value),
  enabled: computed(() => activePane.value === 'replies' && Boolean(selectedReplyId.value)),
});

const safeReplyBodyText = computed(() => {
  const data = replyBodyQuery.data.value;
  if (!data) return '';
  return formatSafeEmailBody(data.format, data.body);
});

const replyCopilotQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.replyCopilot(selectedReplyId.value ?? '')),
  queryFn: () => getOutreachReplyCopilot(selectedReplyId.value!),
  enabled: computed(
    () =>
      activePane.value === 'replies' &&
      Boolean(selectedReplyId.value) &&
      copilotRequestedForId.value === selectedReplyId.value,
  ),
});

// ── 仅 Admin 人工回信（Member 严格禁用，enabled 绑定 isAdmin） ──

const manualDraftSubject = ref('');
const manualDraftBody = ref('');

// A queued or uncertain receipt is not permission to create a new send intent.
const manualSends = sessionStore.sessionResource('manual-send-snapshots',
  () => new Map<string, Parameters<typeof sendManualReplyDraft>[1]>());
const manualKeys = sessionStore.sessionResource('manual-send-keys', createIdempotencyLocker);
function releaseManualSend(id: string) {
  manualSends.delete(id);
  manualKeys.release(id);
}

const manualReplyQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.manualReplyDraft(selectedReplyId.value ?? '')),
  queryFn: () => getManualReplyDraft(selectedReplyId.value!),
  enabled: computed(
    () => isAdmin.value && activePane.value === 'replies' && Boolean(selectedReplyId.value),
  ),
});

watch(
  () => manualReplyQuery.data.value,
  (view) => {
    if (!view) return;
    const id = selectedReplyId.value;
    if (id && (view.status === 'ACCEPTED' || (view.status === 'NOT_SENT' && view.sendId &&
        view.sendId !== manualSends.get(id)?.retryOfSendId))) releaseManualSend(id);
    manualDraftSubject.value = view.draft?.subject ?? view.defaultSubject ?? '';
    manualDraftBody.value = view.draft?.body ?? '';
  },
);

function applyCopilotToManualDraft() {
  const copilot = replyCopilotQuery.data.value;
  if (!copilot) return;
  if (copilot.suggestedSubject) manualDraftSubject.value = copilot.suggestedSubject;
  if (copilot.suggestedBody) manualDraftBody.value = copilot.suggestedBody;
}

const saveManualDraftMutation = useMutation({
  mutationFn: async () => {
    const view = manualReplyQuery.data.value;
    if (!selectedReplyId.value || !view) throw new Error(t('inbox.email.refreshMail'));
    const id = selectedReplyId.value;
    return write(`manual:save:${id}`, {
      expectedVersion: view.draft?.version ?? 0,
      subject: manualDraftSubject.value.trim(), body: manualDraftBody.value.trim(),
    }, (body, requestId) => editManualReplyDraft(id, { ...body, requestId }, requestId));
  },
  onSuccess: () => {
    toast.success(t('inbox.email.manualReplySaveSuccess'));
    if (selectedReplyId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.manualReplyDraft(selectedReplyId.value),
      });
    }
  },
  onError: (err) => {
    toast.error(formatError(err, t('inbox.email.manualReplyActionFailed')));
  },
});

function manualApprovalError(err: unknown, _action: unknown, replyId?: string | null) {
  if (err instanceof ApiError && (err.code === 'EXTERNAL_REPLY_SENT' || err.engineCode === 'EXTERNAL_REPLY_SENT')) {
    toast.warning(t('inbox.email.externalConflict'));
    if (replyId) void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.manualReplyDraft(replyId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.replies() });
    return;
  }
  toast.error(formatError(err, t('inbox.email.manualReplyActionFailed')));
}

const submitManualDraftMutation = useMutation({
  onMutate: () => selectedReplyId.value,
  mutationFn: async () => {
    const view = manualReplyQuery.data.value;
    if (!selectedReplyId.value || !view) throw new Error(t('inbox.email.refreshMail'));
    const id = selectedReplyId.value;
    return write(`manual:submit:${id}`, {
      expectedVersion: view.draft?.version ?? 0,
    }, (body, requestId) => submitManualReplyDraft(id, { ...body, requestId }, requestId));
  },
  onSuccess: () => {
    toast.success(t('inbox.email.manualReplySubmitSuccess'));
    if (selectedReplyId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.manualReplyDraft(selectedReplyId.value),
      });
    }
  },
  onError: manualApprovalError,
});

const decideManualApprovalMutation = useMutation({
  onMutate: () => selectedReplyId.value,
  mutationFn: async (decision: 'approve' | 'decline') => {
    const view = manualReplyQuery.data.value;
    if (!selectedReplyId.value || !view?.approvalId) throw new Error(t('inbox.email.refreshMail'));
    const id = selectedReplyId.value;
    return write(`manual:decide:${id}`, {
      expectedVersion: view.draft?.version ?? 0,
      decision, approvalId: view.approvalId,
    }, ({ approvalId, ...body }, requestId) => decideManualReplyApproval(id, approvalId, { ...body, requestId }, requestId));
  },
  onSuccess: (_data, decision) => {
    toast.success(
      decision === 'approve'
        ? t('inbox.email.manualReplyApproveSuccess')
        : t('inbox.email.manualReplyDeclineSuccess'),
    );
    if (selectedReplyId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.manualReplyDraft(selectedReplyId.value),
      });
    }
  },
  onError: manualApprovalError,
});

const sendManualDraftMutation = useMutation({
  mutationFn: async () => {
    const view = manualReplyQuery.data.value;
    if (!selectedReplyId.value || !view) throw new Error(t('inbox.email.refreshMail'));
    const id = selectedReplyId.value;
    const payload = manualSends.get(id) ?? Object.freeze({
      requestId: manualKeys.acquire(id),
      expectedVersion: view.draft?.version ?? 0,
      expectedApprovalId: view.approvalId ?? null,
      retryOfSendId: view.status === 'UNCONFIRMED' || view.status === 'NOT_SENT' ? view.sendId : null,
    });
    manualSends.set(id, payload);
    try {
      const result = await sendManualReplyDraft(id, payload, payload.requestId);
      if (result.status === 'ACCEPTED' || result.status === 'NOT_SENT') releaseManualSend(id);
      return { result, id };
    } catch (err) {
      if (!manualKeys.settleError(id, err)) manualSends.delete(id);
      throw err;
    }
  },
  onSuccess: ({ result, id }) => {
    if (composeGeneration !== sessionStore.sessionGeneration) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.manualReplyDraft(id) });
    if (selectedReplyId.value !== id) return;
    if (result.status === 'ACCEPTED') toast.success(t('inbox.email.manualReplySendSuccess'));
    else toast.info(manualStatusLabel(result.status));
  },
  onError: (err) => {
    toast.error(isUnknownOutcomeError(err) ? t('inbox.email.checkMail') : t('inbox.email.manualReplyActionFailed'));
  },
});

function manualStatusLabel(status: string | null): string {
  switch (status) {
    case 'DRAFT':
      return t('inbox.email.manualStatusDraft');
    case 'PENDING_APPROVAL':
      return t('inbox.email.manualStatusPendingApproval');
    case 'APPROVED':
      return t('inbox.email.manualStatusApproved');
    case 'QUEUED':
      return t('inbox.email.manualStatusQueued');
    case 'NOT_SENT':
      return t('inbox.email.manualStatusNotSent');
    case 'UNCONFIRMED':
      return t('inbox.email.manualStatusUnconfirmed');
    case 'ACCEPTED':
      return t('inbox.email.manualStatusAccepted');
    default:
      return t('inbox.whatsapp.deliveryUnknown');
  }
}

// ── 3. 分区二：纯入站线程改挂 ──

const inboundStatusFilter = ref<'all' | 'unassigned' | 'attributed'>('all');
const inboundSearch = ref('');
const selectedInboundId = ref<string | null>(null);

const inboundThreadsQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.inbox.inboundThreads({
      status: inboundStatusFilter.value,
      q: inboundSearch.value.trim(),
    }),
  ),
  queryFn: () =>
    listInboundThreads({
      status: inboundStatusFilter.value,
      q: inboundSearch.value.trim() || undefined,
      limit: 30,
    }),
  enabled: computed(() => activePane.value === 'inbound'),
});

const inboundDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.inboundThreadDetail(selectedInboundId.value ?? '')),
  queryFn: () => getInboundThreadDetail(selectedInboundId.value!),
  enabled: computed(() => activePane.value === 'inbound' && Boolean(selectedInboundId.value)),
});

const inboundTimeline = computed(() => {
  const detail = inboundDetailQuery.data.value;
  if (!detail) return [];
  const received = detail.messages.map(message => ({
    id: 'in-' + message.id, at: message.arrivedAt, label: message.senderName || message.senderEmail || '-',
    subject: message.subject, excerpt: message.excerpt,
  }));
  const sent = (detail.externalHistory ?? []).map(mail => ({
    id: 'out-' + mail.id, at: mail.sentAt, label: externalMailLabel(mail), subject: null, excerpt: null,
  }));
  return [...received, ...sent].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
});

const targetKind = ref<InboundAttributionTargetKind>('qualified_lead');
const targetSearchInput = ref('');
const submittedTargetSearch = ref('');
const selectedTargetId = ref('');
const offsiteCustomerLabel = ref('');
const linkedSendId = ref('__none__');
const reassignReason = ref('');

const inboundTargetsQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.inbox.inboundThreadTargets(
      selectedInboundId.value ?? '',
      submittedTargetSearch.value,
    ),
  ),
  queryFn: () => listInboundThreadTargets(selectedInboundId.value!, submittedTargetSearch.value),
  enabled: computed(() => activePane.value === 'inbound' && Boolean(selectedInboundId.value)),
});

watch(
  () => inboundDetailQuery.data.value,
  (detail) => {
    if (!detail) return;
    targetKind.value = detail.attribution.targetKind;
    selectedTargetId.value =
      detail.attribution.qualifiedLeadId ?? detail.attribution.purchaseBuyerId ?? '';
    offsiteCustomerLabel.value = detail.attribution.customerLabel ?? '';
    linkedSendId.value = detail.attribution.linkedSendId ?? '__none__';
    reassignReason.value = '';
  },
);

const targetKindOptions = computed<SelectOption[]>(() => [
  { value: 'qualified_lead', label: t('inbox.email.inboundAttrQualifiedLead') },
  { value: 'purchase_buyer', label: t('inbox.email.inboundAttrPurchaseBuyer') },
  { value: 'offsite_customer', label: t('inbox.email.inboundAttrOffsiteCustomer') },
  { value: 'unassigned', label: t('inbox.email.inboundAttrUnassigned') },
]);

const targetRecordOptions = computed<SelectOption[]>(() => {
  const data = inboundTargetsQuery.data.value;
  if (!data) return [];
  if (targetKind.value === 'qualified_lead') {
    return data.qualifiedLeads.map((item) => ({
      value: item.qualifiedLeadId,
      label: [item.companyName, item.domain, formatCountryLabel(item.country, locale.value)].filter(Boolean).join(' · '),
    }));
  }
  if (targetKind.value === 'purchase_buyer') {
    return data.purchaseBuyers.map((item) => ({
      value: item.purchaseBuyerId,
      label: item.name,
    }));
  }
  return [];
});

const outboundCandidateOptions = computed<SelectOption[]>(() => {
  const candidates = inboundDetailQuery.data.value?.outboundCandidates ?? [];
  return [
    { value: '__none__', label: t('inbox.email.inboundLinkedSendNone') },
    ...candidates
      .filter((c) => c.canLink)
      .map((c) => ({
        value: c.sendId,
        label: [c.companyName || c.mailboxAddress, c.subject].filter(Boolean).join(' · '),
      })),
  ];
});

const canSubmitAttribution = computed(() => {
  const detail = inboundDetailQuery.data.value;
  if (!detail || !detail.canReassign) return false;
  if (!reassignReason.value.trim()) return false;
  if (targetKind.value === 'qualified_lead' || targetKind.value === 'purchase_buyer') {
    return Boolean(selectedTargetId.value);
  }
  if (targetKind.value === 'offsite_customer') {
    return Boolean(offsiteCustomerLabel.value.trim());
  }
  return true;
});

const reassignAttributionMutation = useMutation({
  mutationFn: async () => {
    const detail = inboundDetailQuery.data.value;
    if (!detail || !selectedInboundId.value) throw new Error(t('inbox.email.refreshMail'));
    return updateInboundThreadAttribution(selectedInboundId.value, {
      expectedVersion: detail.attribution.version,
      targetKind: targetKind.value,
      ...(targetKind.value === 'qualified_lead' ? { qualifiedLeadId: selectedTargetId.value } : {}),
      ...(targetKind.value === 'purchase_buyer' ? { purchaseBuyerId: selectedTargetId.value } : {}),
      ...(targetKind.value === 'offsite_customer'
        ? { customerLabel: offsiteCustomerLabel.value.trim() }
        : {}),
      ...(linkedSendId.value && linkedSendId.value !== '__none__'
        ? { linkedSendId: linkedSendId.value }
        : {}),
      reason: reassignReason.value.trim(),
    });
  },
  onSuccess: () => {
    toast.success(t('inbox.email.inboundSubmitSuccess'));
    reassignReason.value = '';
    if (selectedInboundId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.inboundThreadDetail(selectedInboundId.value),
      });
    }
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.inboundThreads() });
  },
  onError: (err) => {
    if (selectedInboundId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.inboundThreadDetail(selectedInboundId.value),
      });
    }
    toast.error(formatError(err, t('inbox.email.inboundSubmitFailed')));
  },
});

// ── 4. 分区三（仅 Admin）：疑似拒联 / 退订裁决队列（Member 零请求） ──

const reviewStatusFilter = ref<'PENDING' | 'CONFIRMED' | 'DISMISSED' | 'ALL'>('PENDING');
const selectedReviewId = ref<string | null>(null);
const reviewDecisionNote = ref('');
const reviewReleaseReason = ref('');
const reviewOriginalRequestedForId = ref<string | null>(null);

const pendingReviewsCountQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.recipientReviews({ status: 'PENDING', limit: 1 })),
  queryFn: () => listRecipientReviews({ status: 'PENDING', limit: 1 }),
  enabled: isAdmin,
});

const reviewsQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.inbox.recipientReviews({ status: reviewStatusFilter.value, limit: 30 }),
  ),
  queryFn: () => listRecipientReviews({ status: reviewStatusFilter.value, limit: 30 }),
  enabled: computed(() => isAdmin.value && activePane.value === 'reviews'),
});

const reviewDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.recipientReviewDetail(selectedReviewId.value ?? '')),
  queryFn: () => getRecipientReviewDetail(selectedReviewId.value!),
  enabled: computed(
    () => isAdmin.value && activePane.value === 'reviews' && Boolean(selectedReviewId.value),
  ),
});

const reviewOriginalQuery = useQuery({
  queryKey: computed(() => ['inbox', 'recipient-review-original', selectedReviewId.value ?? '']),
  queryFn: () => getRecipientReviewOriginal(selectedReviewId.value!),
  enabled: computed(
    () =>
      isAdmin.value &&
      activePane.value === 'reviews' &&
      Boolean(selectedReviewId.value) &&
      reviewOriginalRequestedForId.value === selectedReviewId.value,
  ),
});

const safeReviewOriginalText = computed(() => {
  const data = reviewOriginalQuery.data.value;
  if (!data) return '';
  return formatSafeEmailBody(data.format, data.body);
});

function selectReview(item: RecipientReviewItem) {
  selectedReviewId.value = item.id;
  reviewDecisionNote.value = '';
  reviewReleaseReason.value = '';
  reviewOriginalRequestedForId.value = null;
}

const reviewDecisionIdempotency = createIdempotencyLocker();

function reviewDecisionSlotKey(
  reviewId: string,
  input: { decision: 'confirm' | 'dismiss'; personalOnly?: true },
): string {
  return `${reviewId}:${input.decision}:${input.personalOnly ? 'personal' : 'default'}`;
}

const decideReviewMutation = useMutation({
  mutationFn: async (input: { decision: 'confirm' | 'dismiss'; personalOnly?: true }) => {
    const reviewId = selectedReviewId.value;
    if (!reviewId) throw new Error(t('inbox.email.refreshMail'));
    const slotKey = reviewDecisionSlotKey(reviewId, input);
    const decisionCommandId = reviewDecisionIdempotency.acquire(slotKey);
    try {
      const result = await decideRecipientReview(
        reviewId,
        {
          commandId: decisionCommandId,
          decision: input.decision,
          ...(input.personalOnly ? { personalOnly: true } : {}),
          ...(reviewDecisionNote.value.trim() ? { note: reviewDecisionNote.value.trim() } : {}),
        },
        decisionCommandId,
      );
      reviewDecisionIdempotency.release(slotKey);
      return result;
    } catch (err) {
      reviewDecisionIdempotency.settleError(slotKey, err);
      throw err;
    }
  },
  onSuccess: () => {
    toast.success(t('inbox.email.reviewDecideSuccess'));
    reviewDecisionNote.value = '';
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.recipientReviews() });
    if (selectedReviewId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.recipientReviewDetail(selectedReviewId.value),
      });
    }
  },
  onError: (err) => {
    toast.error(formatError(err, t('inbox.email.reviewDecideFailed')));
  },
});

const releaseCompanyMutation = useMutation({
  mutationFn: async () => {
    if (!selectedReviewId.value) throw new Error(t('inbox.email.refreshMail'));
    return releaseRecipientReviewCompany(selectedReviewId.value, reviewReleaseReason.value.trim());
  },
  onSuccess: () => {
    toast.success(t('inbox.email.reviewReleaseSuccess'));
    reviewReleaseReason.value = '';
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.recipientReviews() });
    if (selectedReviewId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.inbox.recipientReviewDetail(selectedReviewId.value),
      });
    }
  },
  onError: (err) => {
    toast.error(formatError(err, t('inbox.email.reviewReleaseFailed')));
  },
});

// ── 辅助展示映射 ──

function emailLabel(code: string | null, fallback: string) {
  const key = 'inbox.email.' + code;
  return code && /^[A-Z_]+$/.test(code) && te(key) ? t(key) : t(fallback);
}

function reviewStatusLabel(status: string) {
  switch (status) {
    case 'PENDING': return t('inbox.email.reviewStatusPending');
    case 'CONFIRMED': return t('inbox.email.reviewStatusConfirmed');
    case 'DISMISSED': return t('inbox.email.reviewStatusDismissed');
    case 'ALL': return t('inbox.email.reviewStatusAll');
    default: return t('inbox.whatsapp.deliveryUnknown');
  }
}

const replyLanguage = computed(() => {
  const code = replyCopilotQuery.data.value?.language;
  if (!code || !/^[a-z]{2}$/i.test(code)) return '';
  try {
    return new Intl.DisplayNames(locale.value, { type: 'language', fallback: 'none' }).of(code);
  } catch {
    return '';
  }
});

function replyKindLabel(kind: OutreachReplyItem['kind']): string {
  switch (kind) {
    case 'REPLY':
      return t('inbox.email.kindReply');
    case 'BOUNCE':
      return t('inbox.email.kindBounce');
    case 'UNSUBSCRIBE':
      return t('inbox.email.kindUnsubscribe');
    case 'COMPLAINT':
      return t('inbox.email.kindComplaint');
  }
}

function replyKindTone(kind: OutreachReplyItem['kind']): 'info' | 'warning' | 'danger' | 'neutral' {
  switch (kind) {
    case 'REPLY':
      return 'info';
    case 'BOUNCE':
      return 'warning';
    case 'UNSUBSCRIBE':
    case 'COMPLAINT':
      return 'danger';
  }
}

function classificationLabel(cls: OutreachReplyItem['classification']): string {
  switch (cls) {
    case 'POSITIVE':
      return t('inbox.email.classPositive');
    case 'NEUTRAL':
      return t('inbox.email.classNeutral');
    case 'NEGATIVE':
      return t('inbox.email.classNegative');
    case 'DELETION_REQUEST':
      return t('inbox.email.classDeletion');
    case 'OUT_OF_OFFICE':
      return t('inbox.email.classOoo');
    default:
      return t('inbox.email.classUnknown');
  }
}

function classificationTone(
  cls: OutreachReplyItem['classification'],
): 'success' | 'neutral' | 'danger' | 'warning' {
  switch (cls) {
    case 'POSITIVE':
      return 'success';
    case 'NEGATIVE':
    case 'DELETION_REQUEST':
      return 'danger';
    case 'OUT_OF_OFFICE':
      return 'warning';
    default:
      return 'neutral';
  }
}

function inboundOriginLabel(origin: string): string {
  switch (origin) {
    case 'offsite_first_inquiry':
      return t('inbox.email.inboundOriginOffsite');
    case 'possible_outbound_reply':
      return t('inbox.email.inboundOriginPossibleReply');
    case 'legacy_pending':
      return t('inbox.email.inboundOriginLegacy');
    case 'unmatched_bounce':
      return t('inbox.email.inboundOriginBounce');
    case 'unmatched_complaint':
      return t('inbox.email.inboundOriginComplaint');
    default:
      return t('inbox.email.classUnknown');
  }
}

function attributionKindLabel(kind: InboundAttributionTargetKind): string {
  switch (kind) {
    case 'qualified_lead':
      return t('inbox.email.inboundAttrQualifiedLead');
    case 'purchase_buyer':
      return t('inbox.email.inboundAttrPurchaseBuyer');
    case 'offsite_customer':
      return t('inbox.email.inboundAttrOffsiteCustomer');
    default:
      return t('inbox.email.inboundAttrUnassigned');
  }
}
</script>

<template>
  <div class="min-w-0 bg-surface" data-gs="inbox-email-pane">
    <form v-if="compose" class="space-y-3 border-b border-border-subtle py-4 text-sm" @submit.prevent="saveCompose.mutate()">
      <h2 class="font-semibold">{{ t('common.composeEmail') }}</h2>
      <p>{{ t('common.internalDraft') }}</p>
      <p v-if="checkingTarget">{{ t('common.loading') }}</p>
      <p v-else-if="requireManualSelection" role="alert">{{ t('common.manualSelection') }}</p>
      <label class="block">{{ t('common.recipient') }}<UiInput v-model="recipient" type="email" required :disabled="checkingTarget" /></label>
      <label class="block">{{ t('common.draftSubject') }}<UiInput v-model="compose.subject" required /></label>
      <label class="block">{{ t('common.draftBody') }}<textarea v-model="compose.body" required rows="5" class="block w-full rounded border p-2" /></label>
      <div v-if="needsNotice" class="space-y-1 text-xs">
        <p>{{ t('common.sourceNotice') }}</p>
        <p>{{ t('common.noticePreview') }}</p>
      </div>
      <UiButton type="button" variant="outline" @click="compose = null">{{ t('common.cancel') }}</UiButton>
      <UiButton type="submit" :loading="saveCompose.isPending.value" :disabled="checkingTarget || !recipient.trim()">{{ t('common.save') }}</UiButton>
    </form>
    <!-- 顶部子切换栏 + 10s 冷却手动同步按钮 -->
    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle py-3">
      <div class="flex flex-wrap items-center gap-1.5">
        <UiButton
          variant="ghost"
          :aria-pressed="activePane === 'replies'"
          :class="activePane === 'replies' ? 'bg-brand-tint text-brand-ink' : ''"
          size="xs"
          data-gs="email-subtab-replies"
          @click="activePane = 'replies'"
        >
          <Mail class="size-3.5" />
          {{ t('inbox.email.subTabReplies') }}
        </UiButton>
        <UiButton
          variant="ghost"
          :aria-pressed="activePane === 'inbound'"
          :class="activePane === 'inbound' ? 'bg-brand-tint text-brand-ink' : ''"
          size="xs"
          data-gs="email-subtab-inbound"
          @click="activePane = 'inbound'"
        >
          <GitBranch class="size-3.5" />
          {{ t('inbox.email.subTabInbound') }}
        </UiButton>
        <!-- 严格 Admin-Only：普通 Member 绝不渲染此入口，绝不触发 403 -->
        <UiButton
          v-if="isAdmin"
          variant="ghost"
          :aria-pressed="activePane === 'reviews'"
          :class="activePane === 'reviews' ? 'bg-brand-tint text-brand-ink' : ''"
          size="xs"
          data-gs="email-subtab-reviews"
          @click="activePane = 'reviews'"
        >
          <ShieldAlert class="size-3.5" />
          {{ t('inbox.email.subTabReviews') }}
          <span
            v-if="(pendingReviewsCountQuery.data.value?.pendingCount ?? 0) > 0"
            class="gs-tabular ml-0.5 rounded-full bg-cinnabar-bg px-1.5 py-0.2 text-[10px] font-semibold text-cinnabar-ink"
          >
            {{ pendingReviewsCountQuery.data.value?.pendingCount }}
          </span>
        </UiButton>
      </div>

      <div class="flex flex-wrap items-center gap-2.5">
        <span class="text-[11px] text-ink-muted">
          {{ t('inbox.email.syncCooldownHint') }}
        </span>
        <UiButton
          variant="outline"
          size="xs"
          data-gs="email-manual-sync-btn"
          :disabled="cooldownSeconds > 0 || syncMutation.isPending.value"
          :loading="syncMutation.isPending.value"
          @click="handleManualSync"
        >
          <RefreshCw class="size-3.5" />
          <template v-if="syncMutation.isPending.value">
            {{ t('inbox.email.syncingBtn') }}
          </template>
          <template v-else-if="cooldownSeconds > 0">
            {{ t('inbox.email.syncCooldownBtn', { seconds: cooldownSeconds }) }}
          </template>
          <template v-else>
            {{ t('inbox.email.syncBtn') }}
          </template>
        </UiButton>
      </div>
    </div>

    <!-- 手动同步摘要条 -->
    <div
      v-if="lastSyncSummary"
      class="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-pine-border bg-pine-bg px-4 py-2 text-xs text-pine-ink"
      data-gs="email-sync-summary"
    >
      <span class="gs-tabular">
        {{
          t('inbox.email.syncSummaryBar', {
            checked: lastSyncSummary.mailboxesChecked,
            processed: lastSyncSummary.processed,
            duplicates: lastSyncSummary.duplicates,
            unmatched: lastSyncSummary.unmatched,
            cooldown: lastSyncSummary.skippedCooldown,
          })
        }}
      </span>
      <span v-if="lastSyncSummary.lastPolledAt" class="gs-tabular font-mono text-[11px] opacity-85">
        {{ dayjs(lastSyncSummary.lastPolledAt).format('HH:mm:ss') }}
      </span>
    </div>

    <!-- ============================================================ -->
    <!-- 分区一：开发信邮件回复流                                     -->
    <!-- ============================================================ -->
    <div
      v-if="activePane === 'replies'"
      class="grid min-w-0 grid-cols-1 lg:grid-cols-[minmax(310px,32%)_minmax(0,1fr)]"
      data-gs="email-pane-replies"
    >
      <!-- 左侧回复列表 -->
      <aside
        class="min-w-0 flex-col overflow-hidden lg:border-r lg:border-border-subtle"
        :class="selectedReplyId ? 'hidden lg:flex' : 'flex'"
      >
        <div class="space-y-2.5 border-b border-border-subtle p-3.5">
          <div class="relative">
            <UiInput
              v-model="replySearch"
              :aria-label="t('inbox.email.searchPlaceholder')"
              :placeholder="t('inbox.email.searchPlaceholder')"
              class="h-8.5 pl-8 text-xs"
            />
            <Search
              class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted"
            />
          </div>
          <div class="flex flex-wrap gap-1">
            <UiButton
              v-for="k in (['ALL', 'REPLY', 'BOUNCE', 'UNSUBSCRIBE', 'COMPLAINT'] as const)"
              :key="k"
              :variant="replyKindFilter === k ? 'secondary' : 'ghost'"
              size="xs"
              :aria-pressed="replyKindFilter === k"
              @click="replyKindFilter = k"
            >
              {{ k === 'ALL' ? t('inbox.email.kindAll') : replyKindLabel(k) }}
            </UiButton>
          </div>
        </div>

        <div class="flex-1 overflow-y-auto lg:max-h-[max(420px,calc(100dvh-350px))]">
          <p v-if="repliesQuery.isLoading.value" class="p-4 text-xs text-ink-muted">
            {{ t('inbox.email.loadingReplies') }}
          </p>
          <div
            v-else-if="filteredReplies.length === 0"
            class="flex flex-col items-center justify-center px-4 py-12 text-center"
          >
            <img :src="atelierMedia.emptyInboxClear" alt="" class="w-36 max-w-full lg:hidden" />
            <p class="mt-3 text-sm font-semibold text-ink-primary">
              {{ t('inbox.email.emptyRepliesTitle') }}
            </p>
            <p class="mt-1 max-w-xs text-xs leading-relaxed text-ink-secondary">
              {{ t('inbox.email.emptyRepliesDesc') }}
            </p>
          </div>
          <ul v-else class="divide-y divide-border-subtle">
            <li v-for="item in filteredReplies" :key="item.id">
              <button
                type="button"
                class="flex w-full cursor-pointer items-start gap-3 px-3.5 py-3 text-left transition-colors focus-visible:-outline-offset-2"
                :aria-pressed="selectedReplyId === item.id"
                :class="selectedReplyId === item.id ? 'gs-row-selected' : 'hover:bg-surface-hover'"
                @click="selectReply(item)"
              >
                <EntityAvatar kind="person" badge-channel="email" :name="item.recipientEmail || item.contactRef || '?'" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-start justify-between gap-2">
                    <p class="truncate text-[13px] font-semibold text-ink-primary">
                      {{ item.recipientEmail || item.contactRef }}
                    </p>
                    <span class="gs-tabular shrink-0 text-[11px] text-ink-muted">
                      {{ dayjs(item.receivedAt).format('MM-DD HH:mm') }}
                    </span>
                  </div>
                  <p class="mt-1 truncate text-xs font-medium text-ink-primary">
                    {{ item.subject || t('inbox.email.noSubject') }}
                  </p>
                  <p v-if="item.snippet" class="mt-1 truncate text-xs text-ink-secondary">
                    {{ item.snippet }}
                  </p>
                  <div class="mt-2 flex flex-wrap items-center gap-1.5">
                    <UiBadge v-if="item.externallyAnswered" tone="success">{{ t('inbox.email.externallyAnswered') }}</UiBadge>
                    <UiBadge :tone="replyKindTone(item.kind)">
                      {{ replyKindLabel(item.kind) }}
                    </UiBadge>
                    <UiBadge :tone="classificationTone(item.classification)">
                      {{ classificationLabel(item.classification) }}
                    </UiBadge>
                  </div>
                </div>
              </button>
            </li>
          </ul>
          <p v-if="repliesQuery.isFetchNextPageError.value" role="alert" class="p-3 text-xs text-ink-secondary">
            {{ t('inbox.email.olderRepliesFailed') }}
          </p>
          <UiButton
            v-if="repliesQuery.hasNextPage.value"
            variant="ghost"
            class="w-full"
            :loading="repliesQuery.isFetchingNextPage.value"
            :disabled="repliesQuery.isFetching.value"
            @click="repliesQuery.fetchNextPage()"
          >
            {{ t('inbox.email.olderReplies') }}
          </UiButton>
        </div>
      </aside>

      <!-- 右侧回复详情 + AI Copilot + 仅 Admin 人工回信 -->
      <section
        class="min-w-0 flex-col py-5 [overflow-wrap:anywhere] lg:px-6"
        :class="selectedReplyId ? 'flex' : 'hidden lg:flex'"
      >
        <div
          v-if="!selectedReply"
          class="flex min-h-[380px] flex-1 flex-col items-center justify-center text-center"
        >
          <img :src="atelierMedia.emptyInboxClear" alt="" class="w-36 max-w-full" />
          <h3 class="mt-3 font-display text-base font-semibold text-ink-primary">
            {{ t('inbox.email.selectReplyPromptTitle') }}
          </h3>
          <p class="mt-1 max-w-md text-xs leading-relaxed text-ink-secondary">
            {{ t('inbox.email.selectReplyPromptDesc') }}
          </p>
        </div>

        <div v-else class="space-y-5">
          <div class="flex flex-wrap items-start justify-between gap-3 border-b border-border-subtle pb-4">
            <div class="min-w-0 flex-1 space-y-1">
              <div class="flex items-center gap-2">
                <UiButton
                  variant="ghost"
                  size="xs"
                  class="lg:hidden"
                  :aria-label="t('inbox.whatsapp.backToList')"
                  @click="selectedReplyId = null"
                >
                  <ArrowLeft class="size-3.5" />
                </UiButton>
                <EntityAvatar kind="person" badge-channel="email" :name="selectedReply.recipientEmail || selectedReply.contactRef || '?'" />
                <h3 class="font-display text-lg leading-snug font-semibold text-ink-primary">
                  {{ selectedReply.subject || t('inbox.email.noSubject') }}
                </h3>
              </div>
              <div class="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
                <span>{{ selectedReply.recipientEmail || selectedReply.contactRef }}</span>
                <span aria-hidden="true">·</span>
                <span class="gs-tabular">{{ dayjs(selectedReply.receivedAt).format('YYYY-MM-DD HH:mm') }}</span>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              <UiBadge v-if="selectedReply.externallyAnswered" tone="success">{{ t('inbox.email.externallyAnswered') }}</UiBadge>
              <UiBadge :tone="replyKindTone(selectedReply.kind)">
                {{ replyKindLabel(selectedReply.kind) }}
              </UiBadge>
              <UiBadge :tone="classificationTone(selectedReply.classification)">
                {{ classificationLabel(selectedReply.classification) }}
              </UiBadge>
            </div>
          </div>

          <p v-if="selectedReply.externallyAnswered" role="status" class="rounded-md bg-shell p-3 text-sm text-ink-secondary">
            {{ t('inbox.email.externalNotice') }}
          </p>
          <div v-if="selectedReply.externalHistory?.length" class="space-y-2 text-xs">
            <h4 class="font-semibold text-ink-primary">{{ t('inbox.email.externalHistory') }}</h4>
            <ul class="space-y-1.5">
              <li v-for="mail in selectedReply.externalHistory" :key="mail.id" class="flex flex-wrap justify-between gap-2 text-ink-secondary">
                <span>{{ externalMailLabel(mail) }}</span>
                <time class="gs-tabular" :datetime="mail.sentAt">{{ dayjs(mail.sentAt).format('YYYY-MM-DD HH:mm') }}</time>
              </li>
            </ul>
          </div>

          <!-- 邮件正文 -->
          <div class="space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <h4 class="flex items-center gap-1.5 text-xs font-semibold text-ink-primary">
                <FileText class="size-3.5 text-brand-vivid" />
                {{ t('inbox.email.bodyTitle') }}
              </h4>
              <UiButton
                variant="outline"
                size="xs"
                :disabled="loadFullReplyBody"
                @click="loadFullReplyBody = true"
              >
                {{
                  loadFullReplyBody
                    ? t('inbox.email.bodyShowingFull')
                    : t('inbox.email.bodyLoadFull')
                }}
              </UiButton>
            </div>

            <div class="py-2 text-sm leading-7 whitespace-pre-wrap text-ink-primary">
              <p v-if="replyBodyQuery.isLoading.value" class="text-ink-muted">
                {{ t('inbox.email.bodyLoading') }}
              </p>
              <pre
                v-else-if="safeReplyBodyText"
                class="max-h-96 overflow-y-auto font-sans whitespace-pre-wrap [overflow-wrap:anywhere]"
              >{{ safeReplyBodyText }}</pre>
              <p v-else class="text-ink-secondary">
                {{ selectedReply.snippet || t('inbox.email.bodyUnavailable') }}
              </p>
            </div>
          </div>

          <!-- AI 回复意图辅助 -->
          <div class="space-y-3 border-t border-border-subtle pt-5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <GainosOpticalIcon name="ai" :size="18" />
                <h4 class="text-xs font-semibold text-ink-primary">
                  {{ t('inbox.email.copilotTitle') }}
                </h4>
              </div>
              <UiButton
                variant="secondary"
                size="xs"
                :loading="replyCopilotQuery.isFetching.value"
                @click="copilotRequestedForId = selectedReply.id"
              >
                <Sparkles class="size-3.5" />
                {{ t('inbox.email.copilotLoadBtn') }}
              </UiButton>
            </div>

            <p v-if="replyCopilotQuery.isFetching.value" class="text-xs text-ink-muted">
              {{ t('inbox.email.copilotLoading') }}
            </p>

            <div v-else-if="replyCopilotQuery.data.value" class="space-y-3 text-xs">
              <div
                v-if="replyCopilotQuery.data.value.sendBlocked"
                class="flex items-start gap-2 rounded-sm border border-cinnabar-border bg-cinnabar-bg px-3 py-2 text-cinnabar-ink"
              >
                <AlertTriangle class="mt-0.5 size-4 shrink-0" />
                <span>{{ t('inbox.email.copilotBlockedWarn') }}</span>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <UiBadge tone="info">{{ emailLabel(replyCopilotQuery.data.value.intent, 'inbox.email.classUnknown') }}</UiBadge>
                <UiBadge v-if="replyLanguage" tone="neutral">{{ replyLanguage }}</UiBadge>
                <span class="text-ink-secondary">
                  {{ t('inbox.email.copilotActionLabel') }}:
                  <strong class="text-ink-primary">{{ emailLabel(replyCopilotQuery.data.value.recommendedAction, 'inbox.email.MANUAL_REVIEW') }}</strong>
                </span>
              </div>

              <p class="leading-relaxed text-ink-primary">
                {{ replyCopilotQuery.data.value.summary }}
              </p>

              <div v-if="replyCopilotQuery.data.value.checklist.length > 0" class="space-y-1">
                <p class="font-medium text-ink-secondary">
                  {{ t('inbox.email.copilotChecklistLabel') }}
                </p>
                <ul class="list-disc space-y-1 pl-4 text-ink-primary">
                  <li v-for="(step, idx) in replyCopilotQuery.data.value.checklist" :key="idx">
                    {{ step }}
                  </li>
                </ul>
              </div>

              <div
                v-if="replyCopilotQuery.data.value.referredEmails.length > 0"
                class="flex flex-wrap items-center gap-1.5"
              >
                <span class="text-ink-secondary">{{ t('inbox.email.copilotReferredEmails') }}:</span>
                <UiBadge
                  v-for="emailAddr in replyCopilotQuery.data.value.referredEmails"
                  :key="emailAddr"
                  tone="info"
                >
                  {{ emailAddr }}
                </UiBadge>
              </div>

              <div
                v-if="replyCopilotQuery.data.value.suggestedBody"
                class="space-y-2 rounded-sm border border-brand-border bg-brand-tint/45 p-3"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <p class="font-semibold text-brand-ink">
                    {{
                      replyCopilotQuery.data.value.suggestedSubject ||
                      t('inbox.email.copilotSuggestedBody')
                    }}
                  </p>
                  <UiButton
                    v-if="isAdmin && manualReplyQuery.data.value?.eligibility"
                    variant="outline"
                    size="xs"
                    @click="applyCopilotToManualDraft"
                  >
                    {{ t('inbox.email.copilotApplyToDraft') }}
                  </UiButton>
                </div>
                <pre class="font-sans whitespace-pre-wrap break-words text-xs leading-relaxed text-ink-primary">{{ replyCopilotQuery.data.value.suggestedBody }}</pre>
              </div>
            </div>
          </div>

          <!-- 严格 Admin-Only：人工回信草稿与合规直发工作台（普通 Member 彻底不渲染、零 403） -->
          <div
            v-if="isAdmin"
            class="space-y-3 rounded-lg border border-border-control bg-surface p-4"
            data-gs="email-admin-manual-reply"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <Send class="size-4 text-brand-vivid" />
                <h4 class="text-xs font-semibold text-ink-primary">
                  {{ t('inbox.email.manualReplyTitle') }}
                </h4>
              </div>
              <div class="flex items-center gap-1.5">
                <UiBadge tone="warning">{{ t('inbox.email.manualReplyAdminBadge') }}</UiBadge>
                <UiBadge v-if="manualReplyQuery.data.value?.status" tone="info">
                  {{ manualStatusLabel(manualReplyQuery.data.value.status) }}
                </UiBadge>
              </div>
            </div>

            <div
              v-if="manualReplyQuery.data.value && !manualReplyQuery.data.value.eligibility"
              class="rounded-sm border border-brass-border bg-brass-bg px-3 py-2 text-xs text-brass-ink"
            >
              {{
                t('inbox.email.manualReplyIneligible', {
                  reason: emailLabel(manualReplyQuery.data.value.reasonCode, 'inbox.email.MANUAL_REPLY_BLOCKED'),
                })
              }}
            </div>

            <div v-else-if="manualReplyQuery.data.value" class="space-y-3">
              <p class="text-[11px] text-ink-secondary">
                {{
                  t('inbox.email.manualReplyFromTo', {
                    from: manualReplyQuery.data.value.from || '-',
                    to: manualReplyQuery.data.value.to || '-',
                  })
                }}
              </p>

              <label class="block space-y-1">
                <span class="text-xs font-medium text-ink-secondary">
                  {{ t('inbox.email.manualReplySubjectLabel') }}
                </span>
                <UiInput v-model="manualDraftSubject" class="h-8.5 text-xs" />
              </label>

              <label class="block space-y-1">
                <span class="text-xs font-medium text-ink-secondary">
                  {{ t('inbox.email.manualReplyBodyLabel') }}
                </span>
                <textarea
                  v-model="manualDraftBody"
                  rows="5"
                  class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-xs leading-relaxed text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
                />
              </label>

              <div class="flex flex-wrap items-center gap-2">
                <UiButton
                  variant="outline"
                  size="xs"
                  :disabled="!manualDraftSubject.trim() || !manualDraftBody.trim()"
                  :loading="saveManualDraftMutation.isPending.value"
                  @click="saveManualDraftMutation.mutate()"
                >
                  {{ t('inbox.email.manualReplySaveBtn') }}
                </UiButton>

                <UiButton
                  v-if="
                    manualReplyQuery.data.value.approvalRequired &&
                    (!manualReplyQuery.data.value.status ||
                      manualReplyQuery.data.value.status === 'DRAFT')
                  "
                  variant="secondary"
                  size="xs"
                  :disabled="selectedReply.externallyAnswered"
                  :loading="submitManualDraftMutation.isPending.value"
                  @click="submitManualDraftMutation.mutate()"
                >
                  {{ t('inbox.email.manualReplySubmitBtn') }}
                </UiButton>

                <UiButton
                  v-if="
                    (!manualReplyQuery.data.value.approvalRequired && manualReplyQuery.data.value.status === 'DRAFT') ||
                    manualReplyQuery.data.value.status === 'APPROVED' ||
                    manualReplyQuery.data.value.status === 'NOT_SENT' ||
                    manualReplyQuery.data.value.status === 'UNCONFIRMED'
                  "
                  variant="primary"
                  size="xs"
                  :disabled="selectedReply.externallyAnswered || !manualDraftSubject.trim() || !manualDraftBody.trim()"
                  :loading="sendManualDraftMutation.isPending.value"
                  @click="sendManualDraftMutation.mutate()"
                >
                  <Send class="size-3.5" />
                  {{ t('inbox.email.manualReplySendBtn') }}
                </UiButton>
              </div>
            </div>
            <div
              v-if="
                manualReplyQuery.data.value?.status === 'PENDING_APPROVAL' &&
                manualReplyQuery.data.value.approvalId
              "
              class="flex flex-wrap items-center gap-2"
            >
              <UiButton
                variant="emerald"
                :disabled="selectedReply.externallyAnswered || !manualReplyQuery.data.value.eligibility"
                size="xs"
                :loading="decideManualApprovalMutation.isPending.value"
                @click="decideManualApprovalMutation.mutate('approve')"
              >
                <Check class="size-3.5" />
                {{ t('inbox.email.manualReplyApproveBtn') }}
              </UiButton>
              <UiButton
                variant="outline"
                size="xs"
                :loading="decideManualApprovalMutation.isPending.value"
                @click="decideManualApprovalMutation.mutate('decline')"
              >
                {{ t('inbox.email.manualReplyDeclineBtn') }}
              </UiButton>
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- ============================================================ -->
    <!-- 分区二：纯入站线程改挂                                       -->
    <!-- ============================================================ -->
    <div
      v-else-if="activePane === 'inbound'"
      class="grid min-w-0 grid-cols-1 lg:grid-cols-[minmax(310px,32%)_minmax(0,1fr)]"
      data-gs="email-pane-inbound"
    >
      <aside
        class="min-w-0 flex-col overflow-hidden lg:border-r lg:border-border-subtle"
        :class="selectedInboundId ? 'hidden lg:flex' : 'flex'"
      >
        <div class="space-y-2.5 border-b border-border-subtle p-3.5">
          <div class="relative">
            <UiInput
              v-model="inboundSearch"
              :placeholder="t('inbox.email.searchPlaceholder')"
              class="h-8.5 pl-8 text-xs"
            />
            <Search
              class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted"
            />
          </div>
          <div class="flex flex-wrap gap-1">
            <UiButton
              v-for="st in (['all', 'unassigned', 'attributed'] as const)"
              :key="st"
              :variant="inboundStatusFilter === st ? 'secondary' : 'ghost'"
              size="xs"
              @click="inboundStatusFilter = st"
            >
              {{
                st === 'all'
                  ? t('inbox.email.inboundStatusAll')
                  : st === 'unassigned'
                    ? t('inbox.email.inboundStatusUnassigned')
                    : t('inbox.email.inboundStatusAttributed')
              }}
            </UiButton>
          </div>
        </div>

        <div class="flex-1 overflow-y-auto lg:max-h-[max(420px,calc(100dvh-350px))]">
          <p v-if="inboundThreadsQuery.isLoading.value" class="p-4 text-xs text-ink-muted">
            {{ t('inbox.email.inboundLoading') }}
          </p>
          <div
            v-else-if="(inboundThreadsQuery.data.value?.items ?? []).length === 0"
            class="flex flex-col items-center justify-center px-4 py-12 text-center"
          >
            <img :src="atelierMedia.emptyInboxClear" alt="" class="w-36 max-w-full lg:hidden" />
            <p class="mt-3 text-sm font-semibold text-ink-primary">
              {{ t('inbox.email.inboundEmptyTitle') }}
            </p>
            <p class="mt-1 max-w-xs text-xs leading-relaxed text-ink-secondary">
              {{ t('inbox.email.inboundEmptyDesc') }}
            </p>
          </div>
          <ul v-else class="divide-y divide-border-subtle">
            <li
              v-for="thread in inboundThreadsQuery.data.value?.items ?? []"
              :key="thread.id"
            >
              <button
                type="button"
                class="flex w-full cursor-pointer items-start gap-3 px-3.5 py-3 text-left transition-colors focus-visible:-outline-offset-2"
                :aria-pressed="selectedInboundId === thread.id"
                :class="selectedInboundId === thread.id ? 'gs-row-selected' : 'hover:bg-surface-hover'"
                @click="selectedInboundId = thread.id"
              >
                <EntityAvatar kind="person" badge-channel="email" :name="thread.senderName || thread.senderEmail || '?'" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-start justify-between gap-2">
                    <p class="truncate text-[13px] font-semibold text-ink-primary">
                      {{ thread.senderName || thread.senderEmail || '-' }}
                    </p>
                    <span class="gs-tabular shrink-0 text-[11px] text-ink-muted">
                      {{ dayjs(thread.latestMessageAt).format('MM-DD HH:mm') }}
                    </span>
                  </div>
                  <p class="mt-1 truncate text-xs font-medium text-ink-primary">
                    {{ thread.subject || t('inbox.email.noSubject') }}
                  </p>
                  <p
                    v-if="thread.latestSnippet"
                    class="mt-1 truncate text-xs text-ink-secondary"
                  >
                    {{ thread.latestSnippet }}
                  </p>
                  <div class="mt-2 flex flex-wrap items-center gap-1.5">
                    <UiBadge v-if="thread.externallyAnswered" tone="success">{{ t('inbox.email.externallyAnswered') }}</UiBadge>
                    <UiBadge tone="info">{{ inboundOriginLabel(thread.originKind) }}</UiBadge>
                    <UiBadge
                      :tone="thread.attribution.targetKind === 'unassigned' ? 'warning' : 'success'"
                    >
                      {{ attributionKindLabel(thread.attribution.targetKind) }}
                    </UiBadge>
                    <UiBadge v-if="thread.workspaceSuppressed" tone="danger">
                      {{ t('inbox.email.inboundSuppressedTag') }}
                    </UiBadge>
                  </div>
                </div>
              </button>
            </li>
          </ul>
        </div>
      </aside>

      <!-- 右侧纯入站详情与改挂表单 -->
      <section
        class="min-w-0 flex-col py-5 [overflow-wrap:anywhere] lg:px-6"
        :class="selectedInboundId ? 'flex' : 'hidden lg:flex'"
      >
        <div
          v-if="!inboundDetailQuery.data.value"
          class="flex min-h-[380px] flex-1 flex-col items-center justify-center text-center"
        >
          <img :src="atelierMedia.emptyInboxClear" alt="" class="w-36 max-w-full" />
          <h3 class="mt-3 font-display text-base font-semibold text-ink-primary">
            {{ t('inbox.email.inboundSelectPromptTitle') }}
          </h3>
          <p class="mt-1 max-w-md text-xs leading-relaxed text-ink-secondary">
            {{ t('inbox.email.inboundSelectPromptDesc') }}
          </p>
        </div>

        <div v-else class="space-y-5">
          <div class="flex flex-wrap items-start justify-between gap-3 border-b border-border-subtle pb-4">
            <div class="min-w-0 flex-1 space-y-1">
              <div class="flex items-center gap-2">
                <UiButton
                  variant="ghost"
                  size="xs"
                  class="lg:hidden"
                  :aria-label="t('inbox.whatsapp.backToList')"
                  @click="selectedInboundId = null"
                >
                  <ArrowLeft class="size-3.5" />
                </UiButton>
                <EntityAvatar kind="person" badge-channel="email" :name="inboundDetailQuery.data.value.senderName || inboundDetailQuery.data.value.senderEmail || '?'" />
                <h3 class="font-display text-lg leading-snug font-semibold text-ink-primary">
                  {{ inboundDetailQuery.data.value.subject || t('inbox.email.noSubject') }}
                </h3>
              </div>
              <p class="text-xs text-ink-secondary">
                {{
                  [
                    inboundDetailQuery.data.value.senderName,
                    inboundDetailQuery.data.value.senderEmail,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                }}
              </p>
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              <UiBadge v-if="inboundDetailQuery.data.value.externallyAnswered" tone="success">{{ t('inbox.email.externallyAnswered') }}</UiBadge>
              <UiBadge tone="info">
                {{ inboundOriginLabel(inboundDetailQuery.data.value.originKind) }}
              </UiBadge>
              <UiBadge
                :tone="
                  inboundDetailQuery.data.value.attribution.targetKind === 'unassigned'
                    ? 'warning'
                    : 'success'
                "
              >
                {{ t('inbox.email.inboundCurrentAttribution') }}:
                {{ attributionKindLabel(inboundDetailQuery.data.value.attribution.targetKind) }}
              </UiBadge>
            </div>
          </div>

          <p v-if="inboundDetailQuery.data.value.externallyAnswered" role="status" class="rounded-md bg-shell p-3 text-sm text-ink-secondary">
            {{ t('inbox.email.externalNotice') }}
          </p>

          <!-- 改挂归因表单 -->
          <div class="space-y-3 rounded-md bg-shell p-4">
            <h4 class="text-xs font-semibold text-ink-primary">
              {{ t('inbox.email.inboundReassignTitle') }}
            </h4>

            <div
              v-if="!inboundDetailQuery.data.value.canReassign"
              class="rounded-sm border border-brass-border bg-brass-bg px-3 py-2 text-xs text-brass-ink"
            >
              {{ t('inbox.email.inboundCannotReassign') }}
            </div>

            <div v-else class="space-y-3">
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label class="block space-y-1">
                  <span class="text-xs font-medium text-ink-secondary">
                    {{ t('inbox.email.inboundTargetKindLabel') }}
                  </span>
                  <UiSelect
                    v-model="targetKind"
                    :options="targetKindOptions"
                    class="w-full"
                    @update:model-value="selectedTargetId = ''"
                  />
                </label>

                <label class="block space-y-1">
                  <span class="text-xs font-medium text-ink-secondary">
                    {{ t('inbox.email.inboundLinkedSendLabel') }}
                  </span>
                  <UiSelect
                    v-model="linkedSendId"
                    :options="outboundCandidateOptions"
                    class="w-full"
                  />
                </label>
              </div>

              <div
                v-if="targetKind === 'qualified_lead' || targetKind === 'purchase_buyer'"
                class="space-y-2"
              >
                <form
                  class="flex items-center gap-2"
                  @submit.prevent="submittedTargetSearch = targetSearchInput.trim()"
                >
                  <UiInput
                    v-model="targetSearchInput"
                    :placeholder="t('inbox.email.inboundTargetSearchPlaceholder')"
                    class="h-8.5 text-xs"
                  />
                  <UiButton type="submit" variant="outline" size="xs">
                    <Search class="size-3.5" />
                    {{ t('inbox.email.inboundTargetSearchBtn') }}
                  </UiButton>
                </form>

                <label class="block space-y-1">
                  <span class="text-xs font-medium text-ink-secondary">
                    {{ t('inbox.email.inboundTargetSelectLabel') }}
                  </span>
                  <UiSelect
                    v-model="selectedTargetId"
                    :options="targetRecordOptions"
                    :placeholder="t('inbox.email.inboundTargetSelectLabel')"
                    class="w-full"
                  />
                </label>
              </div>

              <label v-else-if="targetKind === 'offsite_customer'" class="block space-y-1">
                <span class="text-xs font-medium text-ink-secondary">
                  {{ t('inbox.email.inboundOffsiteLabelInput') }}
                </span>
                <UiInput
                  v-model="offsiteCustomerLabel"
                  :placeholder="t('inbox.email.inboundOffsiteLabelPlaceholder')"
                  class="h-8.5 text-xs"
                />
              </label>

              <label class="block space-y-1">
                <span class="text-xs font-medium text-ink-secondary">
                  {{ t('inbox.email.inboundReasonLabel') }}
                </span>
                <UiInput
                  v-model="reassignReason"
                  :placeholder="t('inbox.email.inboundReasonPlaceholder')"
                  class="h-8.5 text-xs"
                />
              </label>

              <div class="flex justify-end">
                <UiButton
                  variant="primary"
                  size="xs"
                  :disabled="!canSubmitAttribution"
                  :loading="reassignAttributionMutation.isPending.value"
                  @click="reassignAttributionMutation.mutate()"
                >
                  {{ t('inbox.email.inboundSubmitBtn') }}
                </UiButton>
              </div>
            </div>
          </div>

          <!-- 线程历史邮件列表 -->
          <div class="space-y-2.5">
            <h4 class="text-xs font-semibold text-ink-primary">
              {{
                t('inbox.email.inboundMessagesTitle', {
                  count: inboundTimeline.length,
                })
              }}
            </h4>
            <ul class="space-y-2">
              <li
                v-for="msg in inboundTimeline"
                :key="msg.id"
                class="border-t border-border-subtle py-4 text-sm"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="font-semibold text-ink-primary">
                    {{ msg.label }}
                  </span>
                  <span class="gs-tabular text-[11px] text-ink-muted">
                    {{ dayjs(msg.at).format('YYYY-MM-DD HH:mm') }}
                  </span>
                </div>
                <p v-if="msg.subject" class="mt-1 font-medium text-ink-primary">{{ msg.subject }}</p>
                <p v-if="msg.excerpt" class="mt-1 leading-relaxed text-ink-secondary">
                  {{ msg.excerpt }}
                </p>
              </li>
            </ul>
          </div>
        </div>
      </section>
    </div>

    <!-- ============================================================ -->
    <!-- 分区三（仅 Admin）：疑似拒联 / 退订裁决队列                  -->
    <!-- ============================================================ -->
    <div
      v-else-if="isAdmin && activePane === 'reviews'"
      class="grid min-w-0 grid-cols-1 lg:grid-cols-[minmax(310px,32%)_minmax(0,1fr)]"
      data-gs="email-pane-reviews"
    >
      <aside
        class="min-w-0 flex-col overflow-hidden lg:border-r lg:border-border-subtle"
        :class="selectedReviewId ? 'hidden lg:flex' : 'flex'"
      >
        <div class="flex flex-wrap gap-1 border-b border-border-subtle p-3">
          <UiButton
            v-for="st in (['PENDING', 'CONFIRMED', 'DISMISSED', 'ALL'] as const)"
            :key="st"
            :variant="reviewStatusFilter === st ? 'secondary' : 'ghost'"
            size="xs"
            :aria-pressed="reviewStatusFilter === st"
            @click="reviewStatusFilter = st"
          >
            {{ reviewStatusLabel(st) }}
          </UiButton>
        </div>

        <div class="flex-1 overflow-y-auto lg:max-h-[max(420px,calc(100dvh-350px))]">
          <p v-if="reviewsQuery.isLoading.value" class="p-4 text-xs text-ink-muted">
            {{ t('inbox.email.reviewLoading') }}
          </p>
          <div
            v-else-if="(reviewsQuery.data.value?.items ?? []).length === 0"
            class="flex flex-col items-center justify-center px-4 py-12 text-center"
          >
            <img :src="atelierMedia.emptyInboxClear" alt="" class="w-36 max-w-full lg:hidden" />
            <p class="mt-3 text-sm font-semibold text-ink-primary">
              {{ t('inbox.email.reviewEmptyTitle') }}
            </p>
            <p class="mt-1 max-w-xs text-xs leading-relaxed text-ink-secondary">
              {{ t('inbox.email.reviewEmptyDesc') }}
            </p>
          </div>
          <ul v-else class="divide-y divide-border-subtle">
            <li v-for="item in reviewsQuery.data.value?.items ?? []" :key="item.id">
              <button
                type="button"
                class="flex w-full cursor-pointer items-start gap-3 px-3.5 py-3 text-left transition-colors focus-visible:-outline-offset-2"
                :aria-pressed="selectedReviewId === item.id"
                :class="selectedReviewId === item.id ? 'gs-row-selected' : 'hover:bg-surface-hover'"
                @click="selectReview(item)"
              >
                <EntityAvatar kind="person" badge-channel="email" :name="item.origin.companyName || item.recipientEmail || item.origin.contactRef || '?'" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-start justify-between gap-2">
                    <p class="truncate text-[13px] font-semibold text-ink-primary">
                      {{ item.origin.companyName || item.recipientEmail || item.origin.contactRef }}
                    </p>
                    <span class="gs-tabular shrink-0 text-[11px] text-ink-muted">
                      {{ dayjs(item.receivedAt).format('MM-DD HH:mm') }}
                    </span>
                  </div>
                  <p class="mt-1 truncate text-xs text-ink-secondary">
                    {{ item.subject || item.recipientEmail || '-' }}
                  </p>
                  <div class="mt-2 flex flex-wrap gap-1.5">
                    <UiBadge
                      :tone="
                        item.status === 'PENDING'
                          ? 'warning'
                          : item.status === 'CONFIRMED'
                            ? 'danger'
                            : 'neutral'
                      "
                    >
                      {{ reviewStatusLabel(item.status) }}
                    </UiBadge>
                    <UiBadge :tone="item.companyScope ? 'danger' : 'info'">
                      {{
                        item.companyScope
                          ? t('inbox.email.reviewCompanyScope')
                          : t('inbox.email.reviewPersonalScope')
                      }}
                    </UiBadge>
                  </div>
                </div>
              </button>
            </li>
          </ul>
        </div>
      </aside>

      <!-- 右侧裁决详情 -->
      <section
        class="min-w-0 flex-col py-5 [overflow-wrap:anywhere] lg:px-6"
        :class="selectedReviewId ? 'flex' : 'hidden lg:flex'"
      >
        <div
          v-if="!reviewDetailQuery.data.value"
          class="flex min-h-[380px] flex-1 flex-col items-center justify-center text-center"
        >
          <img :src="atelierMedia.emptyInboxClear" alt="" class="w-36 max-w-full" />
          <h3 class="mt-3 font-display text-base font-semibold text-ink-primary">
            {{ t('inbox.email.reviewSelectPromptTitle') }}
          </h3>
          <p class="mt-1 max-w-md text-xs leading-relaxed text-ink-secondary">
            {{ t('inbox.email.reviewSelectPromptDesc') }}
          </p>
        </div>

        <div v-else class="space-y-5">
          <div class="flex flex-wrap items-start justify-between gap-3 border-b border-border-subtle pb-4">
            <div class="min-w-0 flex-1 space-y-1">
              <div class="flex items-center gap-2">
                <UiButton
                  variant="ghost"
                  size="xs"
                  class="lg:hidden"
                  :aria-label="t('inbox.whatsapp.backToList')"
                  @click="selectedReviewId = null"
                >
                  <ArrowLeft class="size-3.5" />
                </UiButton>
                <EntityAvatar kind="person" badge-channel="email" :name="reviewDetailQuery.data.value.origin.companyName || reviewDetailQuery.data.value.recipientEmail || reviewDetailQuery.data.value.origin.contactRef || '?'" />
                <h3 class="font-display text-lg leading-snug font-semibold text-ink-primary">
                  {{
                    reviewDetailQuery.data.value.origin.companyName ||
                    reviewDetailQuery.data.value.recipientEmail ||
                    reviewDetailQuery.data.value.origin.contactRef
                  }}
                </h3>
              </div>
              <p class="text-xs text-ink-secondary">
                {{ reviewDetailQuery.data.value.subject || '-' }}
              </p>
            </div>
            <div class="flex flex-wrap gap-1.5">
              <UiBadge
                :tone="reviewDetailQuery.data.value.senderVerified ? 'success' : 'warning'"
              >
                {{
                  reviewDetailQuery.data.value.senderVerified
                    ? t('inbox.email.reviewSenderVerified')
                    : t('inbox.email.reviewSenderUnverified')
                }}
              </UiBadge>
              <UiBadge :tone="reviewDetailQuery.data.value.companyScope ? 'danger' : 'info'">
                {{
                  reviewDetailQuery.data.value.companyScope
                    ? t('inbox.email.reviewCompanyScope')
                    : t('inbox.email.reviewPersonalScope')
                }}
              </UiBadge>
            </div>
          </div>

          <div
            v-if="reviewDetailQuery.data.value.excerpt"
            class="border-l-2 border-brand-border bg-tray-warm p-4 text-sm leading-relaxed whitespace-pre-wrap text-ink-primary"
          >
            {{ reviewDetailQuery.data.value.excerpt }}
          </div>

          <!-- 原件查看 -->
          <div v-if="reviewDetailQuery.data.value.originalAvailable" class="space-y-2">
            <UiButton
              variant="outline"
              size="xs"
              :loading="reviewOriginalQuery.isFetching.value"
              @click="reviewOriginalRequestedForId = reviewDetailQuery.data.value!.id"
            >
              <FileText class="size-3.5" />
              {{ t('inbox.email.reviewOriginalBtn') }}
            </UiButton>
            <div
              v-if="safeReviewOriginalText"
              class="rounded-sm border border-border-subtle bg-surface p-3.5"
            >
              <p class="mb-1.5 text-[11px] font-semibold text-ink-secondary">
                {{ t('inbox.email.reviewOriginalTitle') }}
              </p>
              <pre class="max-h-60 overflow-y-auto font-sans text-xs whitespace-pre-wrap break-words text-ink-primary">{{ safeReviewOriginalText }}</pre>
            </div>
          </div>

          <!-- 待裁决操作区 -->
          <div
            v-if="reviewDetailQuery.data.value.status === 'PENDING'"
            class="space-y-3 rounded-md border border-brass-border bg-brass-bg p-4"
          >
            <p class="flex items-start gap-2 text-sm font-semibold text-brass-ink">
              <ShieldAlert class="mt-0.5 size-4 shrink-0" />
              {{ t('inbox.email.reviewWarning') }}
            </p>
            <UiInput
              v-model="reviewDecisionNote"
              :aria-label="t('inbox.email.reviewNotePlaceholder')"
              :placeholder="t('inbox.email.reviewNotePlaceholder')"
              class="h-8.5 text-xs"
            />
            <div class="flex flex-wrap items-center gap-2">
              <UiButton
                variant="danger"
                size="xs"
                :loading="decideReviewMutation.isPending.value"
                @click="decideReviewMutation.mutate({ decision: 'confirm' })"
              >
                <CheckCircle2 class="size-3.5" />
                {{ t('inbox.email.reviewConfirmBtn') }}
              </UiButton>
              <UiButton
                v-if="reviewDetailQuery.data.value.companyScope"
                variant="outline"
                size="xs"
                :loading="decideReviewMutation.isPending.value"
                @click="decideReviewMutation.mutate({ decision: 'confirm', personalOnly: true })"
              >
                {{ t('inbox.email.reviewConfirmPersonalBtn') }}
              </UiButton>
              <UiButton
                variant="secondary"
                size="xs"
                :loading="decideReviewMutation.isPending.value"
                @click="decideReviewMutation.mutate({ decision: 'dismiss' })"
              >
                <XCircle class="size-3.5" />
                {{ t('inbox.email.reviewDismissBtn') }}
              </UiButton>
            </div>
          </div>

          <!-- 已裁决记录与公司级解除 -->
          <div v-else class="space-y-3">
            <p
              v-if="reviewDetailQuery.data.value.decidedAt"
              class="flex items-center gap-1.5 text-xs text-ink-secondary"
            >
              <Clock class="size-3.5" />
              {{
                t('inbox.email.reviewDecidedBy', {
                  actor: reviewDetailQuery.data.value.decidedBy || 'Admin',
                  at: dayjs(reviewDetailQuery.data.value.decidedAt).format('YYYY-MM-DD HH:mm'),
                })
              }}
            </p>

            <p
              v-if="reviewDetailQuery.data.value.companyReleasedAt"
              class="rounded-sm border border-pine-border bg-pine-bg px-3 py-2 text-xs text-pine-ink"
            >
              {{
                t('inbox.email.reviewCompanyReleasedAt', {
                  at: dayjs(reviewDetailQuery.data.value.companyReleasedAt).format(
                    'YYYY-MM-DD HH:mm',
                  ),
                })
              }}
            </p>

            <div
              v-else-if="
                reviewDetailQuery.data.value.status === 'CONFIRMED' &&
                reviewDetailQuery.data.value.companyScope
              "
              class="space-y-2 rounded-md border border-border-default bg-shell/65 p-4"
            >
              <UiInput
                v-model="reviewReleaseReason"
                :placeholder="t('inbox.email.reviewReleaseReasonPlaceholder')"
                class="h-8.5 text-xs"
              />
              <UiButton
                variant="outline"
                size="xs"
                :disabled="!reviewReleaseReason.trim()"
                :loading="releaseCompanyMutation.isPending.value"
                @click="releaseCompanyMutation.mutate()"
              >
                <Unlock class="size-3.5" />
                {{ t('inbox.email.reviewReleaseCompanyBtn') }}
              </UiButton>
            </div>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>
