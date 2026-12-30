<script setup lang="ts">
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { ROUTES, routeBuilders } from '@/router/navigation';
import { inboxObjectId } from '@/domains/inbox/navigation';
import InboxOutreachPanel from './InboxOutreachPanel.vue';
import SentHistory from './SentHistory.vue';
import { outreach } from '@/api/domains/inbox-outreach';
import { deliveryFields } from '@/domains/inbox/outreach-policy';
import { sourcingApi } from '@/api/domains/sourcing';
import { memberCustomersApi } from '@/api/domains/customers-member';

import { COMPOSE_TTL_MS, consumeOutreachComposeHandoff, restoreTarget, isConfirmedRecommendedLead,
  requiresOutreachSourceNotice, CONFIRMED_STATUSES, type ComposeHandoff } from '@/domains/outreach/compose-handoff';
import { ApiError } from '@/api/http';
import { copyText } from '@/utils/clipboard';
import { sha256TextHex } from '@/utils/sha256';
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
import { computed, onUnmounted, ref, shallowReactive, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { formatCountryLabel } from '@/utils/country';
import {
  createOutreachEmail,
  verifyHandoffLead,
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
  type ManualReplyView,
  type InboundAttributionTargetKind,
  type OutreachReplyItem,
  type RecipientReviewItem,
  type WorkspaceImapSyncSummary,
} from '@/api/domains/inbox';
import { queryKeys } from '@/api/query-keys';
import { EntityAvatar, GainosOpticalIcon } from '@/assets/brand';
import ContactAvatar from '@/components/customers/ContactAvatar.vue';
import { isBoundContactAvatar } from '@/domains/customers/contact-avatar';
import { atelierMedia } from '@/assets/generated';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiInput,
  UiSelect,
  type SelectOption,
} from '@/components/ui';
import { useSessionStore } from '@/stores/session';
import { createIdempotencyLocker, isUnknownOutcomeError } from '@/utils/id';

type EmailSubPane = 'replies' | 'inbound' | 'reviews' | 'drafts' | 'sent';

const write = useWriteIntent();
const { t, te, locale } = useI18n();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();

/** 严格基于会话角色裁剪 Admin 能力，普通 Member 彻底隐藏且绝不发出 403 请求。 */
const isAdmin = computed(() => sessionStore.isAdmin);

const route = useRoute();
const router = useRouter();
const activePane = computed<EmailSubPane>(() => {
  if (route.query.tab === 'batches' || route.query.pane === 'drafts' || route.query.draftId) return 'drafts';
  if (route.query.pane === 'sent' && isAdmin.value) return 'sent';
  if (route.query.pane === 'inbound' || route.query.threadId) return 'inbound';
  if (route.query.pane === 'reviews' && isAdmin.value) return 'reviews';
  return 'replies';
});

function openPane(pane: EmailSubPane, params: Record<string, string> = {}) {
  void router.replace({ path: ROUTES.INBOX, query: { tab: 'email', pane, ...params } });
}

let mounted = true;
onUnmounted(() => { mounted = false; });
// An explicit edit (including an empty address) must travel with its subject
// and body. Do not silently replace it with the original contact on return.
type ComposeEdit = ComposeHandoff & { editedRecipient?: string };
const compose = ref<ComposeEdit | null>(null);
const recipient = ref('');
type VerifiedRecipient = NonNullable<Awaited<ReturnType<typeof verifyComposeRecipient>>>;
const verifiedRecipient = shallowRef<VerifiedRecipient>();
const bindingOpen = ref(false);
const bindingConfirmed = ref(false);
let composeSignal: AbortSignal | undefined;
const recipientConfirmed = ref(false);
const requireManualSelection = ref(false);
const displayRecipient = computed({
  get: () => compose.value?.editedRecipient ?? recipient.value,
  set: (address: string) => {
    if (!compose.value) return;
    compose.value.editedRecipient = address;
    verifiedRecipient.value = undefined;
    recipientConfirmed.value = false;
    requireManualSelection.value = true;
  },
});
const manualAddress = computed(() => compose.value?.editedRecipient !== undefined);
const addressReady = computed(() => !checkingTarget.value && !!displayRecipient.value.trim() &&
  (!requireManualSelection.value || recipientConfirmed.value));
const checkingTarget = ref(false);
const composeGeneration = sessionStore.sessionGeneration;
const needsNotice = computed(() => requiresOutreachSourceNotice(compose.value?.countryCode?.toUpperCase() ?? ''));

async function confirmedRecipientSource(leadId: string, status: string, signal: AbortSignal) {
  try {
    const result = await verifyHandoffLead(leadId, signal);
    const lead = result.lead;
    return result.confirmed === true && result.suppressed === false && result.sanctionsHold === false &&
      lead?.id === leadId && isConfirmedRecommendedLead(lead);
  } catch (err) {
    // Older deployments may not have the lookup route. A failed verification
    // never falls through to an unverified recipient or enables a send.
    if (!(err instanceof ApiError) || err.status !== 404) return false;
  }
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const page = await sourcingApi.listLeads({ queue: 'recommended', status, limit: 100, cursor }, signal);
    const lead = page.data.find(item => item.id === leadId);
    if (lead) return isConfirmedRecommendedLead(lead);
    cursor = page.page?.hasMore ? page.page.nextCursor ?? undefined : undefined;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  } while (!signal.aborted);
  return false;
}

// A handoff is a hint. Check the current queue, ownership and exact contact again
// before displaying it, and once more before saving a confirmed delivery.
async function verifyComposeRecipient(draft: ComposeEdit, signal: AbortSignal) {
  const { leadId, qualifiedLeadId, recipientEmail } = draft;
  const stale = () => signal.aborted || !mounted || composeGeneration !== sessionStore.sessionGeneration ||
    draft.workspaceId !== sessionStore.workspaceId || draft.userId !== sessionStore.snapshot?.userId;
  if (stale() || draft.editedRecipient !== undefined || draft.internalDraft || !recipientEmail) return;
  const pkg = await memberCustomersApi.fetchLeadPackage(leadId, signal);
  if (stale() || pkg.lead_id !== leadId || !CONFIRMED_STATUSES.includes(pkg.status) ||
      (!isAdmin.value && pkg.memberContactAccess?.canAccessLead !== true)) return;
  const confirmed = await confirmedRecipientSource(leadId, pkg.status, signal);
  if (!confirmed || stale()) return;
  const verified = await outreach.handoff(leadId, qualifiedLeadId);
  const { selected, source, options } = verified;
  if (stale() || verified.leadId !== leadId || verified.issue !== null || !selected || !source ||
      source.workspaceId !== draft.workspaceId || source.leadId !== leadId ||
      selected.qualifiedLeadId !== source.qualifiedLeadId || (!isAdmin.value && selected.ownerState !== 'mine') ||
      (qualifiedLeadId ? selected.qualifiedLeadId !== qualifiedLeadId : options.length !== 1)) return;
  const option = options.find(item => item.id === selected.qualifiedLeadId);
  if (!option || !inboxObjectId(selected.deliveryId) || !inboxObjectId(selected.engagementId)) return;
  const wanted = recipientEmail.trim().toLowerCase();
  // A shared email address is not an identity. Check the selected person AND
  // contact point first, then require exactly one authorized match.
  const personal = !!(draft.contactRef || draft.contactPointId);
  const matches = verified.candidates.filter(c => c.email.trim().toLowerCase() === wanted &&
    (personal
      ? c.kind === 'contact' && !!draft.contactRef && !!draft.contactPointId &&
        c.contactRef === draft.contactRef && c.contactPointId === draft.contactPointId
      : c.kind === 'company_channel' && c.contactPointId === null));
  const [candidate] = matches;
  if (matches.length !== 1 || !candidate || !inboxObjectId(candidate.contactRef)) return;
  const target = restoreTarget(wanted, matches.map(c => c.email.trim().toLowerCase()), confirmed);
  if (target.requireManualSelection) return;
  return {
    ...target, verified, option, candidate, index: verified.candidates.indexOf(candidate),
    // Include the full source (owner, product digest, contact revision and expiry),
    // but ignore unrelated history and the order of other recipients.
    identity: JSON.stringify([source, option, selected.deliveryId, selected.engagementId, selected.ownerState,
      candidate.kind, candidate.contactRef, candidate.contactPointId, candidate.email,
      verified.companyName, verified.countryCode, verified.products, verified.legacyOfferingIds]),
  };
}

// Store edits only for this signed-in, in-memory session. Handoff tokens remain
// one-use, and a restored address must pass fresh authorization again.
const unfinished = sessionStore.sessionResource('inbox-email-handoffs',
  () => shallowReactive(new Map<string, { draft: ComposeEdit; savedAt: number }>()));
// Keep pending submissions with their own in-memory edit, independent of the
// one-time link expiry. They are cleared with the signed-in identity.
const composeWrites = sessionStore.sessionResource('inbox-compose-writes',
  () => shallowReactive(new Map<string, { request: ComposeSave; uncertain: boolean }>()));
const pendingCompose = computed(() => typeof route.query.compose === 'string' && compose.value
  ? composeWrites.get(route.query.compose) : undefined);
function resumable(token: string, entry: { draft: ComposeEdit; savedAt: number }) {
  return entry.draft.workspaceId === sessionStore.workspaceId && entry.draft.userId === sessionStore.snapshot?.userId &&
    (Date.now() - entry.savedAt < COMPOSE_TTL_MS || composeWrites.has(token));
}
const otherEdits = computed(() => [...unfinished].filter(([token, item]) =>
  token !== route.query.compose && resumable(token, item) &&
  (item.draft.body.trim() || item.draft.subject.trim() || item.draft.editedRecipient !== undefined)));

watch([() => route.query.compose, () => route.query.leadId], async ([token, rawLeadId], _, cleanup) => {
  compose.value = null;
  recipient.value = '';
  verifiedRecipient.value = undefined;
  recipientConfirmed.value = false;
  checkingTarget.value = false;
  requireManualSelection.value = true;
  bindingOpen.value = false;
  composeSignal = undefined;
  const leadId = inboxObjectId(rawLeadId);
  if (typeof token !== 'string' || !leadId) return;
  const controller = new AbortController();
  const { signal } = controller;
  composeSignal = signal;
  const stale = () => signal.aborted || !mounted || composeGeneration !== sessionStore.sessionGeneration;
  cleanup(() => {
    controller.abort();
  });
  const restored = unfinished.get(token);
  const handoff = restored?.draft.leadId === leadId && resumable(token, restored)
    ? restored.draft : consumeOutreachComposeHandoff(token, {
    workspaceId: sessionStore.workspaceId ?? '', userId: sessionStore.snapshot?.userId ?? '', leadId,
  });
  if (!handoff) return toast.error(t('common.handoffExpired'));
  compose.value = handoff;
  unfinished.set(token, { draft: compose.value, savedAt: restored?.savedAt ?? Date.now() });
  if (manualAddress.value || handoff.internalDraft || !handoff.recipientEmail) return;
  checkingTarget.value = true;
  try {
    const target = await verifyComposeRecipient(handoff, signal);
    const expected = composeWrites.get(token)?.request.binding;
    if (!target || stale() || manualAddress.value || !unfinished.has(token) ||
        (expected && expected.identity !== target.identity)) return;
    requireManualSelection.value = target.requireManualSelection;
    recipient.value = target.recipient;
    verifiedRecipient.value = target;
  } catch {
    if (!stale()) requireManualSelection.value = true;
  } finally {
    if (!stale()) checkingTarget.value = false;
  }
}, { immediate: true });

const discardOpen = ref(false);
watch(compose, () => { discardOpen.value = false; });
function cancelCompose() {
  if (pendingCompose.value) return;
  if (!discardOpen.value && (compose.value?.subject.trim() || compose.value?.body.trim())) {
    discardOpen.value = true;
    return;
  }
  discardOpen.value = false;
  if (typeof route.query.compose === 'string') unfinished.delete(route.query.compose);
  compose.value = null;
  openPane('drafts');
}

type ComposeSave = {
  draft: ComposeEdit;
  recipientEmail: string;
  token: string;
  marker?: string;
  clientRequestId?: string;
  binding?: { identity: string; fields: NonNullable<ReturnType<typeof deliveryFields>> };
};
type ComposeReceipt = Awaited<ReturnType<typeof createOutreachEmail>>;
// Keep the intent across pane changes. A lost response may only be retried with
// the same body and clientRequestId, even if a subsequent lookup fails.
const composeReady = computed(() => addressReady.value && !!compose.value?.body.trim() && !!compose.value.subject.trim());
watch([bindingOpen, verifiedRecipient], () => { bindingConfirmed.value = false; }, { flush: 'sync' });
watch(() => [compose.value?.subject, compose.value?.body, displayRecipient.value], () => {
  bindingOpen.value = false;
}, { flush: 'sync' });

// The original pane can finish a save while another instance is restoring
// its token. Never leave an editable second copy on screen in that case.
watch(() => typeof route.query.compose === 'string' && unfinished.has(route.query.compose), present => {
  if (!present && compose.value) {
    compose.value = null;
    verifiedRecipient.value = undefined;
    bindingOpen.value = false;
  }
});

function sameCompose(input: ComposeSave) {
  const { token, draft, recipientEmail, binding } = input;
  return mounted && composeGeneration === sessionStore.sessionGeneration && route.query.compose === token &&
    sessionStore.workspaceId === draft.workspaceId && sessionStore.snapshot?.userId === draft.userId &&
    compose.value?.leadId === draft.leadId && compose.value.subject === draft.subject && compose.value.body === draft.body &&
    compose.value.editedRecipient === draft.editedRecipient && displayRecipient.value.trim() === recipientEmail &&
    (!binding || verifiedRecipient.value?.identity === binding.identity) && unfinished.has(token);
}

// Retry only reads here. A second, explicit action is needed to submit the
// exact original request. Never display a replacement address on a held draft.
async function recheckPendingCompose(input: ComposeSave) {
  const signal = composeSignal;
  if (!signal || signal.aborted || checkingTarget.value || !pendingCompose.value?.uncertain ||
      pendingCompose.value.request !== input || input.draft.editedRecipient !== undefined) return;
  checkingTarget.value = true;
  try {
    const current = await verifyComposeRecipient(input.draft, signal);
    if (signal.aborted || !mounted || pendingCompose.value?.request !== input ||
        composeGeneration !== sessionStore.sessionGeneration) return;
    if (!current || current.recipient !== input.recipientEmail ||
        (input.binding && input.binding.identity !== current.identity)) {
      verifiedRecipient.value = undefined;
      recipient.value = '';
      requireManualSelection.value = true;
      toast.warning(t('inbox.email.heldSource'));
      return;
    }
    verifiedRecipient.value = current;
    recipient.value = current.recipient;
    requireManualSelection.value = false;
  } catch {
    if (!signal.aborted) toast.error(t('common.networkError'));
  } finally {
    if (!signal.aborted) checkingTarget.value = false;
  }
}

function matchesComposeReceipt(saved: ComposeReceipt, input: ComposeSave) {
  const { draft, recipientEmail, binding } = input;
  if (!inboxObjectId(saved?.id) || !inboxObjectId(saved.batchId) || saved.createdBy !== draft.userId ||
      saved.recipientEmail !== recipientEmail.toLowerCase() || saved.subject !== draft.subject.trim() ||
      saved.body !== draft.body.trim()) return false;
  const touch = saved.followupTouch;
  if (!binding) return touch === null && saved.contactPointId === null;
  const { fields } = binding;
  return saved.contactRef === fields.contactRef && saved.contactPointId === fields.contactPointId &&
    touch?.deliveryId === fields.deliveryId && touch.engagementId === fields.engagementId &&
    touch.delivery?.leadId === draft.leadId && touch.delivery.qualifiedLeadId === fields.source.qualifiedLeadId;
}

const unknownSave = () => new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: t('inbox.email.saveUncertain') });
const changedSource = () => new ApiError({ status: 409, code: 'COMPOSE_SOURCE_CHANGED', message: t('inbox.email.deliveryChanged') });
const saveCompose = useMutation({
  networkMode: 'always',
  retry: false,
  mutationFn: async ({ input, retry, signal }: { input: ComposeSave; retry: boolean; signal: AbortSignal }) => {
    const { draft, recipientEmail, binding } = input;
    if (binding) {
      const fresh = await verifyComposeRecipient(draft, signal);
      if (!fresh || fresh.identity !== binding.identity) throw changedSource();
    }
    const country = draft.editedRecipient === undefined ? draft.countryCode?.toUpperCase() ?? '' : '';
    const fields = binding?.fields ?? {
      origin: 'unbound', recipientEmail, ...(/^[A-Z]{2}$/.test(country) ? { countryCode: country } : {}),
    };
    const payload = { ...fields, subject: draft.subject.trim(), body: draft.body.trim() };
    // Across reloads keep only the opaque request ID and a user-scoped digest,
    // never the address, message or handoff. Nothing is retried automatically.
    const marker = 'gainos:compose:pending:' + await sha256TextHex(JSON.stringify([
      draft.workspaceId, draft.userId, draft.leadId, payload,
    ]));
    if (signal.aborted || !sameCompose(input)) throw changedSource();
    const duplicate = [...composeWrites.values()].some(other => other.request.token !== input.token &&
      other.request.marker === marker);
    if (duplicate) {
      throw new ApiError({ status: 409, code: 'COMPOSE_ALREADY_PENDING', message: t('inbox.email.sameDraftPending') });
    }
    input.marker = marker;
    return write(marker, payload, async (body, key) => {
      let previous: string | null = null;
      try { previous = inboxObjectId(localStorage.getItem(marker)); } catch { /* session only */ }
      const clientRequestId = input.clientRequestId ?? previous ?? key;
      input.clientRequestId = clientRequestId;
      try { localStorage.setItem(marker, clientRequestId); } catch { /* session only */ }
      const release = () => {
        try { if (localStorage.getItem(marker) === clientRequestId) localStorage.removeItem(marker); } catch { /* keep for replay */ }
      };
      try {
        const saved = await createOutreachEmail({ ...body, clientRequestId }, clientRequestId);
        // Check before releasing the idempotency key. An ID alone is insufficient.
        if (!matchesComposeReceipt(saved, input)) throw unknownSave();
        release();
        return saved;
      } catch (err) {
        if (retry || previous || isUnknownOutcomeError(err)) throw unknownSave();
        release();
        throw err;
      }
    });
  },
  onSuccess: (saved, { input }) => {
    const { draft, token, binding } = input;
    composeWrites.delete(token);
    if (composeGeneration !== sessionStore.sessionGeneration) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.emails() });
    const current = unfinished.get(token)?.draft;
    if (!current || current.subject !== draft.subject || current.body !== draft.body ||
        current.editedRecipient !== draft.editedRecipient) return;
    unfinished.delete(token);
    if (!mounted || route.query.compose !== token || compose.value?.leadId !== draft.leadId) return;
    toast.success(t(binding ? 'inbox.email.savedLinked' : 'common.savedEmail'));
    compose.value = null;
    // The editor restores the lead and selected delivery from followupTouch.
    openPane('drafts', { draftId: saved.id });
  },
  onError: (err, { input, retry, signal }) => {
    const { token } = input;
    const unknown = retry || (!!input.clientRequestId && err instanceof ApiError && err.code === 'RESULT_UNKNOWN');
    if (unknown) composeWrites.set(token, { request: input, uncertain: true });
    else composeWrites.delete(token);
    if (!mounted || signal.aborted || route.query.compose !== token || composeGeneration !== sessionStore.sessionGeneration) return;
    if (input.binding && err instanceof ApiError && (err.code === 'COMPOSE_SOURCE_CHANGED' ||
        err.code.startsWith('FOLLOWUP_'))) {
      verifiedRecipient.value = undefined;
      requireManualSelection.value = true;
      recipient.value = '';
    }
    if (err instanceof ApiError && err.code === 'COMPOSE_ALREADY_PENDING') toast.warning(t('inbox.email.sameDraftPending'));
    else toast.error(unknown ? t('inbox.email.saveUncertain') : formatError(err, t('common.unknownError')));
  },
});

function submitCompose(input: ComposeSave, retry: boolean) {
  if (!composeSignal || composeSignal.aborted || !composeReady.value || !sameCompose(input) || saveCompose.isPending.value) return;
  const existing = composeWrites.get(input.token);
  if (retry ? (!existing?.uncertain || existing.request !== input) : !!existing) return;
  composeWrites.set(input.token, { request: input, uncertain: false });
  bindingOpen.value = false;
  saveCompose.mutate({ input, signal: composeSignal, retry });
}

function saveDraft(link: boolean) {
  const token = route.query.compose;
  if (!compose.value || typeof token !== 'string' || pendingCompose.value || link !== bindingOpen.value) return;
  const request: ComposeSave = { draft: { ...compose.value }, recipientEmail: displayRecipient.value.trim(), token };
  if (link) {
    const selected = verifiedRecipient.value;
    if (!selected || manualAddress.value || requireManualSelection.value || selected.recipient !== request.recipientEmail) return;
    const fields = deliveryFields(selected.verified, selected.index, bindingConfirmed.value);
    if (!fields) return;
    request.binding = { identity: selected.identity, fields };
  }
  submitCompose(request, false);
}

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
const selectedReplyId = computed(() => activePane.value === 'replies' ? inboxObjectId(route.query.replyId) : null);
const loadFullReplyBody = ref(false);
const copilotRequestedForId = ref<string | null>(null);

const repliesQuery = useInfiniteQuery({
  queryKey: queryKeys.inbox.replies(),
  enabled: computed(() => activePane.value === 'replies' && !compose.value),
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
  openPane('replies', { replyId: reply.id });
}
watch(selectedReplyId, () => {
  loadFullReplyBody.value = false;
  copilotRequestedForId.value = null;
}, { flush: 'sync' });

const replyLink = computed(() => {
  const id = selectedReply.value?.id;
  if (!id) return '';
  return new URL(router.resolve({ path: ROUTES.INBOX, query: { tab: 'email', replyId: id } }).href, window.location.href).href;
});
async function copyReplyLink() {
  if (await copyText(replyLink.value)) toast.success(t('inbox.email.linkCopied'));
  else toast.info(t('inbox.email.copyAddress'));
}


const replyBodyQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.inbox.replyBody(selectedReplyId.value ?? '', loadFullReplyBody.value),
  ),
  queryFn: ({ queryKey }) => getOutreachReplyBody(queryKey[2], queryKey[3]),
  enabled: computed(() => !!selectedReply.value),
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

interface ReplyEdit { version: number; subject: string; body: string }
const unsavedReplies = sessionStore.sessionResource('manual-reply-edits',
  () => shallowReactive(new Map<string, ReplyEdit>()));
const manualSends = sessionStore.sessionResource('manual-send-snapshots',
  () => shallowReactive(new Map<string, Parameters<typeof sendManualReplyDraft>[1]>()));
const manualKeys = sessionStore.sessionResource('manual-send-keys', createIdempotencyLocker);
function releaseManualSend(id: string) {
  manualSends.delete(id);
  manualKeys.release(id);
}

const manualReplyQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.manualReplyDraft(selectedReplyId.value ?? '')),
  queryFn: async ({ queryKey }) => ({ ...await getManualReplyDraft(queryKey[2]), replyId: queryKey[2] }),
  enabled: computed(() => isAdmin.value && !!selectedReply.value),
});

const manualView = computed(() => {
  const data = manualReplyQuery.data.value;
  return data?.replyId === selectedReply.value?.id ? data : undefined;
});
const serverEdit = computed<ReplyEdit>(() => ({
  version: manualView.value?.draft?.version ?? 0,
  subject: manualView.value?.draft?.subject ?? manualView.value?.defaultSubject ?? '',
  body: manualView.value?.draft?.body ?? '',
}));
const pendingEdit = computed(() => unsavedReplies.get(selectedReplyId.value ?? ''));
const editStale = computed(() => !!pendingEdit.value && pendingEdit.value.version !== serverEdit.value.version);
const manualBusy = computed(() => manualReplyQuery.isFetching.value || saveManualDraftMutation.isPending.value ||
  submitManualDraftMutation.isPending.value || decideManualApprovalMutation.isPending.value || sendManualDraftMutation.isPending.value);
const answeredElsewhere = computed(() => selectedReply.value?.externallyAnswered === true ||
  manualView.value?.reasonCode === 'EXTERNAL_REPLY_SENT');
const needsFreshApproval = computed(() => manualView.value?.reasonCode === 'APPROVAL_DECLINED' ||
  manualView.value?.reasonCode === 'APPROVAL_EXPIRED');
const manualNextStep = computed(() => {
  const view = manualView.value;
  if (!view || !view.eligibility || answeredElsewhere.value || view.mode !== 'formal' ||
      view.reasonCode === 'HANDOFF_UNCONFIRMED') return null;
  if (view.status === 'APPROVED') return view.approvalId && !needsFreshApproval.value ? 'send' : null;
  // A definitive NOT_SENT may be resubmitted. QUEUED and UNCONFIRMED must
  // wait for the recorded outcome, never start another send.
  if (view.status !== 'DRAFT' && view.status !== 'NOT_SENT') return null;
  if (typeof view.approvalRequired !== 'boolean') return null;
  return view.approvalRequired || needsFreshApproval.value ? 'submit' : 'send';
});
const manualEditable = computed(() => !!manualView.value?.eligibility && !manualReplyQuery.isError.value &&
  manualView.value.status === 'DRAFT' && !editStale.value && !manualBusy.value &&
  !answeredElsewhere.value && !manualSends.has(manualView.value.replyId));
function editField(key: 'subject' | 'body') {
  return computed({
    get: () => (pendingEdit.value ?? serverEdit.value)[key],
    set: (value: string) => {
      const id = selectedReplyId.value;
      if (!id || !manualEditable.value) return;
      const edit = { ...(pendingEdit.value ?? serverEdit.value), [key]: value };
      if (edit.subject === serverEdit.value.subject && edit.body === serverEdit.value.body) unsavedReplies.delete(id);
      else unsavedReplies.set(id, edit);
    },
  });
}
const manualDraftSubject = editField('subject');
const manualDraftBody = editField('body');

function applyCopilotToManualDraft() {
  const copilot = replyCopilotQuery.data.value;
  if (!manualEditable.value || !copilot || copilot.replyId !== selectedReplyId.value || copilot.sendBlocked) return;
  if (copilot.suggestedSubject) manualDraftSubject.value = copilot.suggestedSubject;
  if (copilot.suggestedBody) manualDraftBody.value = copilot.suggestedBody;
}

function refreshManual(id: string) {
  if (composeGeneration !== sessionStore.sessionGeneration) return;
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.manualReplyDraft(id) });
}
function activeReply(id: string) {
  return mounted && selectedReplyId.value === id && composeGeneration === sessionStore.sessionGeneration;
}

watch(manualView, view => {
  if (!view) return;
  const id = view.replyId;
  if (view.status === 'ACCEPTED' || (view.status === 'NOT_SENT' && view.sendId &&
      view.sendId !== manualSends.get(id)?.retryOfSendId) ||
      (needsFreshApproval.value && (view.status === 'NOT_SENT' || view.status === 'DRAFT'))) releaseManualSend(id);
}, { immediate: true });

function manualApprovalError(err: unknown, { id }: { id: string }) {
  if (composeGeneration !== sessionStore.sessionGeneration) return;
  const externallyAnswered = err instanceof ApiError &&
    (err.code === 'EXTERNAL_REPLY_SENT' || err.engineCode === 'EXTERNAL_REPLY_SENT');
  refreshManual(id);
  if (externallyAnswered) void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.replies() });
  if (!activeReply(id)) return;
  if (externallyAnswered) toast.warning(t('inbox.email.externalConflict'));
  else if (err instanceof ApiError && ['APPROVAL_DECLINED', 'APPROVAL_EXPIRED'].includes(err.code)) {
    toast.warning(emailLabel(err.code, 'inbox.email.refreshMail'));
  } else if (isUnknownOutcomeError(err)) toast.warning(t('inbox.email.checkMail'));
  else toast.error(formatError(err, t('inbox.email.manualReplyActionFailed')));
}

function saveManualEdit() {
  const edit = pendingEdit.value;
  const id = selectedReplyId.value;
  if (!id || !manualEditable.value || !edit || !edit.subject.trim() || !edit.body.trim()) return;
  saveManualDraftMutation.mutate({ id, edit });
}
const saveManualDraftMutation = useMutation({
  mutationFn: ({ id, edit }: { id: string; edit: ReplyEdit }) =>
    write(`manual:save:${id}`, {
      expectedVersion: edit.version, subject: edit.subject.trim(), body: edit.body.trim(),
    }, (body, requestId) => editManualReplyDraft(id, { ...body, requestId }, requestId)),
  onSuccess: (saved, { id, edit }) => {
    if (composeGeneration !== sessionStore.sessionGeneration) return;
    if (unsavedReplies.get(id) === edit) unsavedReplies.delete(id);
    queryClient.setQueryData(queryKeys.inbox.manualReplyDraft(id), { ...saved, replyId: id });
    refreshManual(id);
    if (activeReply(id)) toast.success(t('inbox.email.manualReplySaveSuccess'));
  },
  onError: manualApprovalError,
});

const submitManualDraftMutation = useMutation({
  mutationFn: ({ id, expectedVersion }: { id: string; expectedVersion: number }) =>
    write(`manual:submit:${id}`, { expectedVersion },
      (body, requestId) => submitManualReplyDraft(id, { ...body, requestId }, requestId)),
  onSuccess: (_, { id }) => {
    refreshManual(id);
    if (activeReply(id)) toast.success(t('inbox.email.manualReplySubmitSuccess'));
  },
  onError: manualApprovalError,
});

const decideManualApprovalMutation = useMutation({
  mutationFn: ({ id, expectedVersion, approvalId, decision }: {
    id: string; expectedVersion: number; approvalId: string; decision: 'approve' | 'decline';
  }) => write(`manual:decide:${id}`, { expectedVersion, decision, approvalId },
    ({ approvalId: approval, ...body }, requestId) => decideManualReplyApproval(id, approval, { ...body, requestId }, requestId)),
  onSuccess: (_, { id, decision }) => {
    refreshManual(id);
    if (activeReply(id)) toast.success(t(decision === 'approve' ? 'inbox.email.manualReplyApproveSuccess' : 'inbox.email.manualReplyDeclineSuccess'));
  },
  onError: manualApprovalError,
});

function submitManualAction(action: 'submit' | 'approve' | 'decline') {
  const view = manualView.value;
  if (!view?.draft || manualBusy.value || manualReplyQuery.isError.value || pendingEdit.value) return;
  if (action !== 'decline' && (!view.eligibility || answeredElsewhere.value)) return;
  if (view.mode !== 'formal' || manualSends.has(view.replyId)) return;
  const input = { id: view.replyId, expectedVersion: view.draft.version };
  if (action === 'submit' && manualNextStep.value === 'submit') submitManualDraftMutation.mutate(input);
  else if (action !== 'submit' && view.status === 'PENDING_APPROVAL' && view.approvalId) {
    decideManualApprovalMutation.mutate({ ...input, decision: action, approvalId: view.approvalId });
  }
}

type ManualPreview = ManualReplyView & { replyId: string };
const preview = shallowRef<ManualPreview>();
const previewOpen = computed({
  get: () => !!preview.value,
  set: (open: boolean) => { if (!open) preview.value = undefined; },
});
const canSendSaved = computed(() => {
  const view = manualView.value;
  if (!view?.draft?.version || !view.from || !view.to || manualNextStep.value !== 'send' ||
      pendingEdit.value || manualBusy.value || manualReplyQuery.isError.value) return false;
  const pending = manualSends.get(view.replyId);
  return !pending || (pending.expectedVersion === view.draft.version &&
    pending.expectedApprovalId === (view.approvalId ?? null) && pending.retryOfSendId === (view.sendId ?? null));
});
watch([manualView, selectedReplyId], () => { preview.value = undefined; });
function confirmManualSend() {
  const view = preview.value;
  if (!view || view !== manualView.value || !canSendSaved.value || !activeReply(view.replyId)) return;
  preview.value = undefined;
  sendManualDraftMutation.mutate({ id: view.replyId, view });
}
const sendManualDraftMutation = useMutation({
  mutationFn: async ({ id, view }: { id: string; view: ManualPreview }) => {
    if (!activeReply(id) || view !== manualView.value || !view.draft || manualNextStep.value !== 'send' ||
        pendingEdit.value || manualReplyQuery.isError.value) throw new Error(t('inbox.email.refreshMail'));
    const payload = manualSends.get(id) ?? Object.freeze({
      requestId: manualKeys.acquire(id),
      expectedVersion: view.draft.version,
      expectedApprovalId: view.approvalId ?? null,
      // The last failed attempt remains the retry target after approval.
      retryOfSendId: view.sendId ?? null,
    });
    manualSends.set(id, payload);
    try {
      const result = await sendManualReplyDraft(id, payload, payload.requestId);
      if (result.status === 'ACCEPTED' || result.status === 'NOT_SENT') releaseManualSend(id);
      return result;
    } catch (err) {
      if (!manualKeys.settleError(id, err)) manualSends.delete(id);
      throw err;
    }
  },
  onSuccess: (result, { id }) => {
    refreshManual(id);
    if (!activeReply(id)) return;
    if (result.status === 'ACCEPTED') toast.success(t('inbox.email.manualReplySendSuccess'));
    else toast.info(manualStatusLabel(result.status));
  },
  onError: manualApprovalError,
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
const selectedInboundId = computed(() => activePane.value === 'inbound' ? inboxObjectId(route.query.threadId) : null);

const inboundThreadsQuery = useInfiniteQuery({
  queryKey: computed(() =>
    queryKeys.inbox.inboundThreads({
      status: inboundStatusFilter.value,
      q: inboundSearch.value.trim(),
    }),
  ),
  initialPageParam: 0,
  queryFn: ({ pageParam }) =>
    listInboundThreads({
      status: inboundStatusFilter.value,
      q: inboundSearch.value.trim() || undefined,
      limit: 30, offset: pageParam,
    }),
  getNextPageParam: page => page.hasMore && page.items.length && page.offset + page.items.length <= 10_000
    ? page.offset + page.items.length : undefined,
  enabled: computed(() => activePane.value === 'inbound'),
});

const inboundRows = computed(() => {
  const rows = inboundThreadsQuery.data.value?.pages.flatMap(page => page.items) ?? [];
  return [...new Map(rows.map(item => [item.id, item])).values()];
});

const inboundDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.inboundThreadDetail(selectedInboundId.value ?? '')),
  queryFn: ({ queryKey }) => getInboundThreadDetail(queryKey[2]),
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
    if (!detail || detail.id !== selectedInboundId.value) return;
    targetKind.value = detail.attribution.targetKind;
    selectedTargetId.value =
      detail.attribution.qualifiedLeadId ?? detail.attribution.purchaseBuyerId ?? '';
    offsiteCustomerLabel.value = detail.attribution.customerLabel ?? '';
    linkedSendId.value = detail.attribution.linkedSendId ?? '__none__';
    reassignReason.value = '';
  },
  { immediate: true },
);
watch(selectedInboundId, () => {
  targetSearchInput.value = '';
  submittedTargetSearch.value = '';
  selectedTargetId.value = '';
  offsiteCustomerLabel.value = '';
  linkedSendId.value = '__none__';
  reassignReason.value = '';
}, { flush: 'sync' });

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
  if (!detail || detail.id !== selectedInboundId.value || !detail.canReassign ||
      inboundDetailQuery.isFetching.value || inboundDetailQuery.isError.value) return false;
  if (!reassignReason.value.trim()) return false;
  if (targetKind.value === 'qualified_lead' || targetKind.value === 'purchase_buyer') {
    return targetRecordOptions.value.some(item => item.value === selectedTargetId.value);
  }
  if (targetKind.value === 'offsite_customer') {
    return Boolean(offsiteCustomerLabel.value.trim());
  }
  return true;
});

function reassignAttribution() {
  const detail = inboundDetailQuery.data.value;
  if (!detail || !canSubmitAttribution.value || reassignAttributionMutation.isPending.value) return;
  reassignAttributionMutation.mutate({ id: detail.id, payload: {
    expectedVersion: detail.attribution.version,
    targetKind: targetKind.value,
    ...(targetKind.value === 'qualified_lead' ? { qualifiedLeadId: selectedTargetId.value } : {}),
    ...(targetKind.value === 'purchase_buyer' ? { purchaseBuyerId: selectedTargetId.value } : {}),
    ...(targetKind.value === 'offsite_customer' ? { customerLabel: offsiteCustomerLabel.value.trim() } : {}),
    ...(linkedSendId.value && linkedSendId.value !== '__none__' ? { linkedSendId: linkedSendId.value } : {}),
    reason: reassignReason.value.trim(),
  } });
}
const reassignAttributionMutation = useMutation({
  mutationFn: ({ id, payload }: { id: string; payload: Parameters<typeof updateInboundThreadAttribution>[1] }) => {
    if (composeGeneration !== sessionStore.sessionGeneration) throw new Error(t('inbox.email.refreshMail'));
    return updateInboundThreadAttribution(id, payload);
  },
  onSettled: (_, err, { id }) => {
    if (composeGeneration !== sessionStore.sessionGeneration) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.inboundThreadDetail(id) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.inboundThreads() });
    if (!mounted || id !== selectedInboundId.value) return;
    if (err) toast.error(formatError(err, t('inbox.email.inboundSubmitFailed')));
    else toast.success(t('inbox.email.inboundSubmitSuccess'));
  },
});

// ── 4. 分区三（仅 Admin）：疑似拒联 / 退订裁决队列（Member 零请求） ──

const reviewStatusFilter = ref<'PENDING' | 'CONFIRMED' | 'DISMISSED' | 'ALL'>('PENDING');
const selectedReviewId = computed(() => activePane.value === 'reviews' ? inboxObjectId(route.query.reviewId) : null);
const reviewDecisionNote = ref('');
const reviewReleaseReason = ref('');
const reviewOriginalRequestedForId = ref<string | null>(null);

const pendingReviewsCountQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.recipientReviews({ status: 'PENDING', limit: 1 })),
  queryFn: () => listRecipientReviews({ status: 'PENDING', limit: 1 }),
  enabled: isAdmin,
});

const reviewsQuery = useInfiniteQuery({
  queryKey: computed(() =>
    queryKeys.inbox.recipientReviews({ status: reviewStatusFilter.value, limit: 30 }),
  ),
  initialPageParam: undefined as string | undefined,
  queryFn: ({ pageParam }) => listRecipientReviews({ status: reviewStatusFilter.value, limit: 30, cursor: pageParam }),
  getNextPageParam: (page, _pages, cursor) => page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : undefined,
  enabled: computed(() => isAdmin.value && activePane.value === 'reviews'),
});

const reviewRows = computed(() => reviewsQuery.data.value?.pages.flatMap(page => page.items) ?? []);
watch(reviewStatusFilter, () => { if (selectedReviewId.value) openPane('reviews'); });
watch(selectedReviewId, () => {
  reviewDecisionNote.value = '';
  reviewReleaseReason.value = '';
  reviewOriginalRequestedForId.value = null;
}, { flush: 'sync' });

const reviewDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.recipientReviewDetail(selectedReviewId.value ?? '')),
  queryFn: async ({ queryKey }) => {
    const item = await getRecipientReviewDetail(queryKey[2]);
    if (item.id !== queryKey[2]) throw new Error(t('common.unknownError'));
    return item;
  },
  staleTime: 0,
  enabled: computed(
    () => isAdmin.value && activePane.value === 'reviews' && Boolean(selectedReviewId.value),
  ),
});

// Reading an original is an explicit, audited operation. Never reuse a
// cached original from another decision or refetch it just because of focus.
const reviewOriginalQuery = useQuery({
  queryKey: computed(() => ['inbox', 'recipient-review-original', selectedReviewId.value ?? ''] as const),
  queryFn: async ({ queryKey }) => ({ id: queryKey[2], ...await getRecipientReviewOriginal(queryKey[2]) }),
  enabled: false, retry: false, gcTime: 0,
});
async function readReviewOriginal() {
  const id = selectedReviewId.value;
  const item = reviewDetailQuery.data.value;
  if (!isAdmin.value || !id || id !== item?.id || !item.originalAvailable || reviewOriginalQuery.isFetching.value) return;
  reviewOriginalRequestedForId.value = null;
  const result = await reviewOriginalQuery.refetch();
  if (!mounted || composeGeneration !== sessionStore.sessionGeneration || selectedReviewId.value !== id ||
      activePane.value !== 'reviews' || !isAdmin.value) return;
  if (!result.isSuccess || result.data?.id !== id) return toast.warning(t('inbox.email.reviewOriginalUnavailable'));
  reviewOriginalRequestedForId.value = id;
}

const safeReviewOriginalText = computed(() => {
  const data = reviewOriginalQuery.data.value;
  if (!data || data.id !== selectedReviewId.value || data.id !== reviewOriginalRequestedForId.value ||
      (data.format !== 'text' && data.format !== 'html') || !reviewDetailQuery.data.value?.originalAvailable) return '';
  return formatSafeEmailBody(data.format, data.body).trim();
});
const canDecideReview = computed(() => isAdmin.value && activePane.value === 'reviews' &&
  reviewDetailQuery.data.value?.id === selectedReviewId.value && reviewDetailQuery.data.value?.status === 'PENDING' &&
  !!safeReviewOriginalText.value && !reviewDetailQuery.isFetching.value && !reviewDetailQuery.isError.value &&
  !reviewOriginalQuery.isFetching.value && !reviewOriginalQuery.isError.value);
const personalStage = computed(() => {
  const item = reviewDetailQuery.data.value;
  return !!(item?.personalRefused && item.companyReleasedAt);
});
const splitCompanyStage = computed(() => {
  const item = reviewDetailQuery.data.value;
  return !!(item?.personalRefused && item.companyScope && !item.companyReleasedAt);
});

function canShowReviewContact(item: RecipientReviewItem) {
  return !item.companyScope && !item.personalSuppressed && !item.personalRefused &&
    isBoundContactAvatar(item.origin.contactAvatar);
}

function selectReview(item: RecipientReviewItem) {
  openPane('reviews', { reviewId: item.id });
}

function finishReview(id: string, err: unknown, release: boolean, status?: RecipientReviewItem['status']) {
  if (composeGeneration !== sessionStore.sessionGeneration) return;
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.recipientReviews() });
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.recipientReviewDetail(id) });
  if (!mounted || id !== selectedReviewId.value || activePane.value !== 'reviews') return;
  if (err) {
    toast.error(formatError(err, t(release ? 'inbox.email.reviewReleaseFailed' : 'inbox.email.reviewDecideFailed')));
    return;
  }
  if (release) reviewReleaseReason.value = '';
  else reviewDecisionNote.value = '';
  if (status === 'PENDING') {
    toast.info(t('inbox.email.personalRemains'));
    return;
  }
  reviewOriginalRequestedForId.value = null;
  queryClient.removeQueries({ queryKey: ['inbox', 'recipient-review-original', id] });
  toast.success(t(release ? 'inbox.email.reviewReleaseSuccess' : 'inbox.email.reviewDecideSuccess'));
}

const decideReviewMutation = useMutation({
  mutationFn: ({ id, ...input }: { id: string; decision: 'confirm' | 'dismiss'; personalOnly?: true; note?: string }) =>
    write('review:decision:' + id + (input.personalOnly ? ':personal' : ':initial'), input, async (body, key) => {
      const receipt = await decideRecipientReview(id, { ...body, commandId: key }, key);
      if (receipt.id !== id || !['CONFIRMED', 'DISMISSED', 'PENDING'].includes(receipt.status)) {
        throw new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: t('inbox.email.reviewDecideFailed') });
      }
      return receipt;
    }),
  onSettled: (receipt, err, { id }) => finishReview(id, err, false, receipt?.status),
});

function decideReview(decision: 'confirm' | 'dismiss') {
  const item = reviewDetailQuery.data.value;
  if (!item || !canDecideReview.value || decideReviewMutation.isPending.value) return;
  const note = reviewDecisionNote.value.trim();
  // A company dismissal can leave the personal refusal pending. Both
  // personal decisions must carry the flag only after company release.
  decideReviewMutation.mutate({
    id: item.id, decision, ...(personalStage.value ? { personalOnly: true } : {}), ...(note ? { note } : {}),
  });
}

const releaseCompanyMutation = useMutation({
  mutationFn: ({ id, reason }: { id: string; reason: string }) =>
    write('review:release:' + id, { reason }, (input, key) => releaseRecipientReviewCompany(id, input.reason, key)),
  onSettled: (_, err, { id }) => finishReview(id, err, true),
});

function releaseCompany() {
  const item = reviewDetailQuery.data.value;
  const reason = reviewReleaseReason.value.trim();
  if (!isAdmin.value || !item?.companyScope || item.id !== selectedReviewId.value || item.status !== 'CONFIRMED' ||
      !reason || reviewDetailQuery.isFetching.value || reviewDetailQuery.isError.value || releaseCompanyMutation.isPending.value) return;
  releaseCompanyMutation.mutate({ id: item.id, reason });
}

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
  <div class="min-w-0 bg-surface [overflow-wrap:anywhere]" data-gs="inbox-email-pane">
    <form v-if="compose" class="space-y-3 border-b border-border-subtle py-4 text-sm" @submit.prevent="saveDraft(false)">
      <h2 class="font-semibold">{{ t('common.composeEmail') }}</h2>
      <RouterLink :to="routeBuilders.customerLead(compose.leadId)" class="text-xs text-brand-primary underline underline-offset-2">
        {{ t('inbox.context.openBuyer') }}
      </RouterLink>
      <p v-if="!pendingCompose">{{ t(verifiedRecipient ? 'inbox.email.chooseDraftType' : 'common.internalDraft') }}</p>
      <p v-if="checkingTarget">{{ t('common.loading') }}</p>
      <p v-else-if="requireManualSelection && !manualAddress" role="alert">
        {{ t(pendingCompose ? 'inbox.email.heldSource' : 'common.manualSelection') }}
      </p>
      <label class="block">{{ t('common.recipient') }}<UiInput v-model="displayRecipient" type="email" maxlength="320" required :disabled="checkingTarget || !!pendingCompose" /></label>
      <label v-if="manualAddress && displayRecipient.trim()" class="flex items-start gap-2 text-xs text-ink-secondary">
        <input v-model="recipientConfirmed" type="checkbox" :disabled="!!pendingCompose && !pendingCompose.uncertain" />
        <span>{{ t('inbox.email.confirmEditedRecipient', { address: displayRecipient.trim() }) }}</span>
      </label>
      <label class="block">{{ t('common.draftSubject') }}<UiInput v-model="compose.subject" :disabled="!!pendingCompose" maxlength="300" required /></label>
      <label class="block">{{ t('common.draftBody') }}<textarea v-model="compose.body" :readonly="!!pendingCompose" maxlength="20000" required rows="5" class="block w-full rounded border p-2" /></label>
      <div v-if="needsNotice" class="space-y-1 text-xs">
        <p>{{ t('common.sourceNotice') }}</p>
        <p>{{ t('common.noticePreview') }}</p>
      </div>
      <div v-if="pendingCompose?.uncertain" role="alert" class="space-y-2">
        <p>{{ t('inbox.email.saveUncertain') }}</p>
        <p v-if="pendingCompose.request.clientRequestId" class="break-all text-xs text-ink-secondary">
          {{ t('outreach.requestRef') }} · {{ pendingCompose.request.clientRequestId }}
        </p>
        <div class="flex flex-wrap gap-2">
          <UiButton type="button" variant="outline" @click="openPane('drafts')">{{ t('inbox.email.checkDrafts') }}</UiButton>
          <UiButton v-if="!manualAddress && !sameCompose(pendingCompose.request)" type="button" variant="outline"
            :loading="checkingTarget" @click="recheckPendingCompose(pendingCompose.request)">
            {{ t('inbox.email.recheckSource') }}
          </UiButton>
          <UiButton v-else type="button" :disabled="!composeReady || !sameCompose(pendingCompose.request)"
            @click="submitCompose(pendingCompose.request, true)">{{ t('inbox.email.retryOriginalSave') }}</UiButton>
        </div>
      </div>
      <p v-else-if="pendingCompose" role="status">{{ t('inbox.email.savingDraft') }}</p>
      <div v-else class="flex flex-wrap gap-2">
        <UiButton type="button" variant="outline" @click="cancelCompose">{{ t('common.cancel') }}</UiButton>
        <UiButton type="submit" :variant="verifiedRecipient ? 'outline' : 'primary'" :disabled="!composeReady">
          {{ t('inbox.email.saveInternal') }}
        </UiButton>
        <UiButton v-if="verifiedRecipient" type="button" :disabled="!composeReady" @click="bindingOpen = true">
          {{ t('inbox.email.reviewDelivery') }}
        </UiButton>
      </div>
    </form>
    <UiDialog v-model:open="bindingOpen" :title="t('inbox.email.reviewDelivery')" :description="t('inbox.email.deliveryNotice')">
      <div v-if="verifiedRecipient && compose" class="space-y-3 text-sm [overflow-wrap:anywhere]">
        <h3 class="font-semibold">{{ compose.subject }}</h3>
        <p>{{ [verifiedRecipient.verified.companyName, formatCountryLabel(verifiedRecipient.verified.countryCode, locale)].filter(Boolean).join(' · ') }}</p>
        <p>{{ t('inbox.email.deliveryTime', {
          date: dayjs(verifiedRecipient.option.createdAt).format('YYYY-MM-DD HH:mm'), ref: verifiedRecipient.option.id.slice(0, 8),
        }) }}</p>
        <p v-if="verifiedRecipient.verified.products.length">{{ verifiedRecipient.verified.products.join(' · ') }}</p>
        <p>{{ t('outreach.' + verifiedRecipient.candidate.kind) }} · {{ verifiedRecipient.recipient }}</p>
        <label class="flex items-start gap-2">
          <input v-model="bindingConfirmed" type="checkbox" class="mt-1" />
          {{ t('outreach.confirmBinding') }}
        </label>
      </div>
      <template #footer>
        <UiButton type="button" variant="outline" @click="bindingOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton type="button" :disabled="!bindingConfirmed || !verifiedRecipient || !composeReady || !!pendingCompose"
          @click="saveDraft(true)">{{ t('inbox.email.saveLinked') }}</UiButton>
      </template>
    </UiDialog>
    <UiDialog v-model:open="discardOpen" :title="t('inbox.email.discardDraft')" :description="t('common.internalDraft')">
      <p class="break-words">{{ compose?.subject || t('inbox.email.noSubject') }}</p>
      <template #footer>
        <UiButton variant="outline" @click="discardOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="danger" :disabled="saveCompose.isPending.value" @click="cancelCompose">{{ t('inbox.email.discardConfirm') }}</UiButton>
      </template>
    </UiDialog>
    <UiDialog v-model:open="previewOpen" :title="t('inbox.email.reviewBeforeSend')" :description="t('inbox.email.confirmNotice')">
      <div v-if="preview?.draft" class="space-y-3 [overflow-wrap:anywhere]">
        <p>{{ t('inbox.email.manualReplyFromTo', { from: preview.from, to: preview.to }) }}</p>
        <p v-if="preview.sendId" class="text-xs text-brass-ink">{{ t('inbox.email.retryNotice') }}</p>
        <h3 class="font-semibold">{{ preview.draft.subject }}</h3>
        <p class="whitespace-pre-wrap">{{ preview.draft.body }}</p>
      </div>
      <template #footer>
        <UiButton variant="outline" @click="previewOpen = false">{{ t('common.cancel') }}</UiButton>
        <UiButton :disabled="!canSendSaved" @click="confirmManualSend">{{ t('inbox.email.manualReplySendBtn') }}</UiButton>
      </template>
    </UiDialog>

    <!-- 顶部子切换栏 + 10s 冷却手动同步按钮 -->
    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle py-3">
      <div class="flex flex-wrap items-center gap-1.5">
        <UiButton
          variant="ghost"
          :aria-pressed="activePane === 'drafts'"
          :class="activePane === 'drafts' ? 'bg-brand-tint text-brand-ink' : ''"
          size="xs"
          data-gs="email-subtab-drafts"
          @click="openPane('drafts')"
        >
          <FileText class="size-3.5" />
          {{ t('inbox.email.subTabDrafts') }}
        </UiButton>
        <UiButton
          variant="ghost"
          :aria-pressed="activePane === 'replies'"
          :class="activePane === 'replies' ? 'bg-brand-tint text-brand-ink' : ''"
          size="xs"
          data-gs="email-subtab-replies"
          @click="openPane('replies')"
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
          @click="openPane('inbound')"
        >
          <GitBranch class="size-3.5" />
          {{ t('inbox.email.subTabInbound') }}
        </UiButton>
        <UiButton
          v-if="isAdmin"
          variant="ghost"
          :aria-pressed="activePane === 'sent'"
          :class="activePane === 'sent' ? 'bg-brand-tint text-brand-ink' : ''"
          size="xs"
          data-gs="email-subtab-sent"
          @click="openPane('sent')"
        >
          <Send class="size-3.5" />
          {{ t('mailHistory.sentTab') }}
        </UiButton>
        <!-- 严格 Admin-Only：普通 Member 绝不渲染此入口，绝不触发 403 -->
        <UiButton
          v-if="isAdmin"
          variant="ghost"
          :aria-pressed="activePane === 'reviews'"
          :class="activePane === 'reviews' ? 'bg-brand-tint text-brand-ink' : ''"
          size="xs"
          data-gs="email-subtab-reviews"
          @click="openPane('reviews')"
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
        <UiButton
          variant="outline"
          size="xs"
          data-gs="email-manual-sync-btn"
          :title="t('inbox.email.syncCooldownHint')"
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
    <div v-if="otherEdits.length" class="flex flex-wrap gap-2 py-2">
      <UiButton v-for="[token, item] in otherEdits" :key="token" size="xs" variant="outline"
        class="max-w-full" @click="openPane('replies', { compose: token, leadId: item.draft.leadId })">
        <span class="truncate">{{ t('inbox.email.restoreCompose') }} · {{ item.draft.subject || t('inbox.email.noSubject') }}</span>
      </UiButton>
    </div>
    <InboxOutreachPanel v-if="activePane === 'drafts'" />
    <SentHistory v-else-if="isAdmin && activePane === 'sent'" />
    <div
      v-else-if="activePane === 'replies' && !compose"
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
          <UiButton v-else-if="repliesQuery.isLoadingError.value" variant="outline" class="m-3"
            @click="repliesQuery.refetch()">{{ t('common.retry') }}</UiButton>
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
          <ul v-else class="space-y-1 py-2 pr-2.5">
            <li v-for="item in filteredReplies" :key="item.id" v-memo="[item, locale, selectedReplyId === item.id]">
              <button
                type="button"
                class="flex w-full cursor-pointer items-start gap-3 rounded-md px-3 py-3.5 text-left transition-colors focus-visible:-outline-offset-2"
                :aria-pressed="selectedReplyId === item.id"
                :class="selectedReplyId === item.id ? 'gs-row-selected' : 'hover:bg-surface-hover'"
                @click="selectReply(item)"
              >
                <ContactAvatar badge-channel="email" :person="item.kind === 'REPLY' ? item.contactAvatar : null"
                  :fallback="item.recipientEmail || '?'" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-start justify-between gap-2">
                    <p class="truncate text-[13px] font-semibold text-ink-primary">
                      {{ item.recipientEmail || t('inbox.email.unknownSender') }}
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
          v-if="selectedReplyId && !selectedReply"
          class="flex flex-1 flex-col items-center justify-center gap-3 p-5 text-sm text-ink-secondary"
        >
          <span>{{ repliesQuery.isFetching.value ? t('common.loading') : t('inbox.email.replyNotLoaded') }}</span>
          <UiButton v-if="repliesQuery.hasNextPage.value" variant="outline"
            :loading="repliesQuery.isFetching.value" @click="repliesQuery.fetchNextPage()">
            {{ t('inbox.email.olderReplies') }}
          </UiButton>
          <UiButton variant="ghost" @click="openPane('replies')">{{ t('inbox.whatsapp.backToList') }}</UiButton>
        </div>
        <div
          v-else-if="!selectedReply"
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
                  @click="openPane('replies')"
                >
                  <ArrowLeft class="size-3.5" />
                </UiButton>
                <ContactAvatar badge-channel="email" :person="selectedReply.kind === 'REPLY' ? selectedReply.contactAvatar : null"
                  :fallback="selectedReply.recipientEmail || '?'" />
                <h3 class="font-display text-lg leading-snug font-semibold text-ink-primary">
                  {{ selectedReply.subject || t('inbox.email.noSubject') }}
                </h3>
              </div>
              <div class="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
                <span>{{ selectedReply.recipientEmail || t('inbox.email.unknownSender') }}</span>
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
                    v-if="isAdmin && manualEditable && !replyCopilotQuery.data.value.sendBlocked"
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

          <div v-if="!isAdmin" class="flex flex-wrap items-center gap-2 rounded-sm bg-shell p-3 text-xs text-ink-secondary">
            <span>{{ t('inbox.email.memberReplyHelp') }}</span>
            <UiButton size="xs" variant="outline" @click="copyReplyLink">{{ t('inbox.email.copyReplyLink') }}</UiButton>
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
                <UiBadge v-if="manualView?.status" tone="info">
                  {{ manualStatusLabel(manualView.status) }}
                </UiBadge>
              </div>
            </div>

            <UiButton v-if="manualReplyQuery.isError.value" size="xs" variant="outline" @click="manualReplyQuery.refetch()">
              {{ t('common.retry') }}
            </UiButton>
            <p v-else-if="!manualView" class="text-xs text-ink-muted">{{ t('common.loading') }}</p>
            <div
              v-else-if="!manualView.eligibility"
              class="rounded-sm border border-border-subtle bg-surface-subtle px-3 py-3 text-xs text-ink-primary"
            >
              {{
                t('inbox.email.manualReplyIneligible', {
                  reason: emailLabel(manualView.reasonCode, 'inbox.email.MANUAL_REPLY_BLOCKED'),
                })
              }}
            </div>

            <div v-else-if="manualView" class="space-y-3">
              <p class="text-[11px] text-ink-secondary">
                {{
                  t('inbox.email.manualReplyFromTo', {
                    from: manualView.from || '-',
                    to: manualView.to || '-',
                  })
                }}
              </p>

              <label class="block space-y-1">
                <span class="text-xs font-medium text-ink-secondary">
                  {{ t('inbox.email.manualReplySubjectLabel') }}
                </span>
                <UiInput v-model="manualDraftSubject" :disabled="!manualEditable" maxlength="300" class="h-8.5 text-xs" />
              </label>

              <label class="block space-y-1">
                <span class="text-xs font-medium text-ink-secondary">
                  {{ t('inbox.email.manualReplyBodyLabel') }}
                </span>
                <textarea
                  v-model="manualDraftBody"
                  maxlength="20000"
                  :readonly="!manualEditable"
                  rows="5"
                  class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-xs leading-relaxed text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
                />
              </label>

              <div v-if="pendingEdit" class="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
                <span>{{ editStale ? t('inbox.email.newerReply') : t('inbox.email.unsavedReply') }}</span>
                <UiButton variant="ghost" size="xs" :disabled="manualBusy" @click="unsavedReplies.delete(selectedReply.id)">
                  {{ t('inbox.email.restoreSaved') }}
                </UiButton>
              </div>
              <p v-if="needsFreshApproval" role="status" class="text-xs text-brass-ink">
                {{ emailLabel(manualView.reasonCode, 'inbox.email.refreshMail') }}
              </p>
              <p v-else-if="manualView.status === 'NOT_SENT'" role="status" class="text-xs text-ink-secondary">
                {{ t('inbox.email.confirmedNotSent') }}
              </p>
              <div v-if="['QUEUED', 'UNCONFIRMED'].includes(manualView.status ?? '') || manualSends.has(selectedReply.id)"
                class="flex flex-wrap items-center gap-2 text-xs text-brass-ink">
                <span>{{ manualView.status === 'QUEUED' ? t('inbox.email.queuedNotice') : t('inbox.email.checkMail') }}</span>
                <UiButton variant="outline" size="xs" :loading="manualReplyQuery.isFetching.value" @click="manualReplyQuery.refetch()">
                  {{ t('inbox.email.refreshMail') }}
                </UiButton>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <UiButton
                  v-if="manualView.status === 'DRAFT'"
                  variant="outline"
                  size="xs"
                  :disabled="!manualEditable || !pendingEdit || !manualDraftSubject.trim() || !manualDraftBody.trim()"
                  :loading="saveManualDraftMutation.isPending.value"
                  @click="saveManualEdit"
                >
                  {{ t('inbox.email.manualReplySaveBtn') }}
                </UiButton>

                <UiButton
                  v-if="manualNextStep === 'submit'"
                  variant="secondary"
                  size="xs"
                  :disabled="manualBusy || !manualView.draft || !!pendingEdit || manualSends.has(selectedReply.id)"
                  :loading="submitManualDraftMutation.isPending.value"
                  @click="submitManualAction('submit')"
                >
                  {{ needsFreshApproval || manualView.status === 'NOT_SENT' ? t('inbox.email.resubmitReply') : t('inbox.email.manualReplySubmitBtn') }}
                </UiButton>

                <UiButton
                  v-if="manualNextStep === 'send'"
                  variant="primary"
                  size="xs"
                  :disabled="!canSendSaved"
                  :loading="sendManualDraftMutation.isPending.value"
                  @click="preview = manualView"
                >
                  <Send class="size-3.5" />
                  {{ t('inbox.email.reviewBeforeSend') }}
                </UiButton>
              </div>
            </div>
            <div
              v-if="
                manualView?.status === 'PENDING_APPROVAL' &&
                manualView.approvalId
              "
              class="flex flex-wrap items-center gap-2"
            >
              <UiButton
                variant="emerald"
                :disabled="manualBusy || !!pendingEdit || answeredElsewhere || !manualView.eligibility || manualReplyQuery.isError.value"
                size="xs"
                :loading="decideManualApprovalMutation.isPending.value"
                @click="submitManualAction('approve')"
              >
                <Check class="size-3.5" />
                {{ t('inbox.email.manualReplyApproveBtn') }}
              </UiButton>
              <UiButton
                variant="outline"
                size="xs"
                :loading="decideManualApprovalMutation.isPending.value"
                :disabled="manualBusy || !!pendingEdit"
                @click="submitManualAction('decline')"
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
              v-model="inboundSearch" maxlength="160"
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
          <UiButton v-else-if="inboundThreadsQuery.isLoadingError.value" variant="outline" class="m-3"
            @click="inboundThreadsQuery.refetch()">{{ t('common.retry') }}</UiButton>
          <div
            v-else-if="inboundRows.length === 0"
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
          <ul v-else class="space-y-1 py-2 pr-2.5">
            <li
              v-for="thread in inboundRows"
              :key="thread.id"
              v-memo="[thread, locale, selectedInboundId === thread.id]"
            >
              <button
                type="button"
                class="flex w-full cursor-pointer items-start gap-3 rounded-md px-3 py-3.5 text-left transition-colors focus-visible:-outline-offset-2"
                :aria-pressed="selectedInboundId === thread.id"
                :class="selectedInboundId === thread.id ? 'gs-row-selected' : 'hover:bg-surface-hover'"
                @click="openPane('inbound', { threadId: thread.id })"
              >
                <ContactAvatar badge-channel="email" :person="thread.workspaceSuppressed ? null : thread.contactAvatar"
                  :fallback="thread.senderName || thread.senderEmail || '?'" />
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
          <UiButton v-if="inboundThreadsQuery.hasNextPage.value" size="sm" variant="outline"
            class="w-full" :loading="inboundThreadsQuery.isFetchingNextPage.value"
            :disabled="inboundThreadsQuery.isFetching.value" @click="inboundThreadsQuery.fetchNextPage()">
            {{ t('inbox.email.loadEarlier') }}
          </UiButton>
        </div>
      </aside>

      <!-- 右侧纯入站详情与改挂表单 -->
      <section
        class="min-w-0 flex-col py-5 [overflow-wrap:anywhere] lg:px-6"
        :class="selectedInboundId ? 'flex' : 'hidden lg:flex'"
      >
        <div
          v-if="selectedInboundId && !inboundDetailQuery.data.value"
          class="flex flex-1 flex-col items-center justify-center gap-3 p-5 text-sm text-ink-secondary"
        >
          <span>{{ inboundDetailQuery.isFetching.value ? t('common.loading') : t('inbox.email.threadUnavailable') }}</span>
          <UiButton v-if="inboundDetailQuery.isError.value" variant="outline" @click="inboundDetailQuery.refetch()">{{ t('common.retry') }}</UiButton>
          <UiButton variant="ghost" @click="openPane('inbound')">{{ t('inbox.whatsapp.backToList') }}</UiButton>
        </div>
        <div
          v-else-if="!inboundDetailQuery.data.value"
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
                  @click="openPane('inbound')"
                >
                  <ArrowLeft class="size-3.5" />
                </UiButton>
                <ContactAvatar badge-channel="email"
                  :person="inboundDetailQuery.data.value.id === selectedInboundId && !inboundDetailQuery.data.value.workspaceSuppressed
                    ? inboundDetailQuery.data.value.contactAvatar : null"
                  :fallback="inboundDetailQuery.data.value.senderName || inboundDetailQuery.data.value.senderEmail || '?'" />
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

          <div v-if="inboundDetailQuery.data.value.attribution.leadId || inboundDetailQuery.data.value.relatedPurchaseProjects?.length"
            class="flex flex-wrap gap-3 text-xs font-medium text-brand-primary">
            <RouterLink v-if="inboundDetailQuery.data.value.attribution.leadId"
              :to="routeBuilders.customerLead(inboundDetailQuery.data.value.attribution.leadId)"
              class="underline underline-offset-2">{{ t('inbox.context.openBuyer') }}</RouterLink>
            <RouterLink v-for="project in inboundDetailQuery.data.value.relatedPurchaseProjects" :key="project.id"
              :to="{ path: ROUTES.PURCHASES, query: { projectId: project.id, fromThreadId: selectedInboundId } }"
              class="underline underline-offset-2">{{ project.title }}</RouterLink>
          </div>

          <!-- 改挂归因表单 -->
          <div class="space-y-3 rounded-md bg-shell p-4">
            <h4 class="text-xs font-semibold text-ink-primary">
              {{ t('inbox.email.inboundReassignTitle') }}
            </h4>

            <div
              v-if="!inboundDetailQuery.data.value.canReassign"
              class="rounded-sm border border-border-subtle bg-surface-subtle px-3 py-3 text-xs text-ink-primary"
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
                  @click="reassignAttribution"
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
          <UiButton v-else-if="reviewsQuery.isLoadingError.value" variant="outline" class="m-3"
            @click="reviewsQuery.refetch()">{{ t('common.retry') }}</UiButton>
          <div
            v-else-if="reviewRows.length === 0"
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
          <ul v-else class="space-y-1 py-2 pr-2.5">
            <li v-for="item in reviewRows" :key="item.id">
              <button
                type="button"
                class="flex w-full cursor-pointer items-start gap-3 rounded-md px-3 py-3.5 text-left transition-colors focus-visible:-outline-offset-2"
                :aria-pressed="selectedReviewId === item.id"
                :class="selectedReviewId === item.id ? 'gs-row-selected' : 'hover:bg-surface-hover'"
                @click="selectReview(item)"
              >
                <ContactAvatar v-if="canShowReviewContact(item)" badge-channel="email" :person="item.origin.contactAvatar"
                  :fallback="item.origin.companyName || item.recipientEmail || '?'" />
                <EntityAvatar v-else :kind="item.origin.companyName ? 'company' : 'person'" initials-only badge-channel="email" :name="item.origin.companyName || item.recipientEmail || '?'" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-start justify-between gap-2">
                    <p class="truncate text-[13px] font-semibold text-ink-primary">
                      {{ item.origin.companyName || item.recipientEmail || t('inbox.email.unknownSender') }}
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
          <UiButton v-if="reviewsQuery.hasNextPage.value" size="sm" variant="outline" class="w-full"
            :loading="reviewsQuery.isFetchingNextPage.value" :disabled="reviewsQuery.isFetching.value"
            @click="reviewsQuery.fetchNextPage()">{{ t('inbox.email.loadMoreReviews') }}</UiButton>
        </div>
      </aside>

      <!-- 右侧裁决详情 -->
      <section
        class="min-w-0 flex-col py-5 [overflow-wrap:anywhere] lg:px-6"
        :class="selectedReviewId ? 'flex' : 'hidden lg:flex'"
      >
        <div
          v-if="selectedReviewId && (reviewDetailQuery.data.value?.id !== selectedReviewId || reviewDetailQuery.isError.value)"
          class="flex flex-1 flex-col items-center justify-center gap-3 p-5 text-sm text-ink-secondary"
        >
          <span v-if="reviewDetailQuery.isFetching.value">{{ t('common.loading') }}</span>
          <UiButton v-else variant="outline" @click="reviewDetailQuery.refetch()">{{ t('common.retry') }}</UiButton>
          <UiButton variant="ghost" @click="openPane('reviews')">{{ t('inbox.whatsapp.backToList') }}</UiButton>
        </div>
        <div
          v-else-if="!selectedReviewId || !reviewDetailQuery.data.value"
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
                  @click="openPane('reviews')"
                >
                  <ArrowLeft class="size-3.5" />
                </UiButton>
                <ContactAvatar v-if="canShowReviewContact(reviewDetailQuery.data.value)" badge-channel="email"
                  :person="reviewDetailQuery.data.value.origin.contactAvatar"
                  :fallback="reviewDetailQuery.data.value.origin.companyName || reviewDetailQuery.data.value.recipientEmail || '?'" />
                <EntityAvatar v-else :kind="reviewDetailQuery.data.value.origin.companyName ? 'company' : 'person'" initials-only badge-channel="email" :name="reviewDetailQuery.data.value.origin.companyName || reviewDetailQuery.data.value.recipientEmail || '?'" />
                <h3 class="font-display text-lg leading-snug font-semibold text-ink-primary">
                  {{
                    reviewDetailQuery.data.value.origin.companyName ||
                    reviewDetailQuery.data.value.recipientEmail ||
                    t('inbox.email.unknownSender')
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
              @click="readReviewOriginal"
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
            class="space-y-3 rounded-md border border-border-subtle bg-surface-subtle p-4"
          >
            <p class="flex items-start gap-2 text-sm font-semibold text-brass-ink">
              <ShieldAlert class="mt-0.5 size-4 shrink-0" />
              {{ t('inbox.email.reviewWarning') }}
            </p>
            <p v-if="!reviewDetailQuery.data.value.originalAvailable || (reviewOriginalRequestedForId === selectedReviewId && !safeReviewOriginalText)"
              role="alert" class="text-xs text-brass-ink">{{ t('inbox.email.reviewOriginalUnavailable') }}</p>
            <p v-else-if="!safeReviewOriginalText" role="status" class="text-xs text-brass-ink">
              {{ t('inbox.email.readOriginalFirst') }}
            </p>
            <p v-if="personalStage" class="text-xs text-brass-ink">{{ t('inbox.email.personalRemains') }}</p>
            <p v-else-if="splitCompanyStage" class="text-xs text-brass-ink">{{ t('inbox.email.companyFirst') }}</p>
            <UiInput
              v-model="reviewDecisionNote" maxlength="500"
              :aria-label="t('inbox.email.reviewNotePlaceholder')"
              :placeholder="t('inbox.email.reviewNotePlaceholder')"
              class="h-8.5 text-xs"
            />
            <div class="flex flex-wrap items-center gap-2">
              <UiButton
                variant="danger"
                size="xs"
                :disabled="!canDecideReview"
                :loading="decideReviewMutation.isPending.value"
                @click="decideReview('confirm')"
              >
                <CheckCircle2 class="size-3.5" />
                {{ personalStage ? t('inbox.email.reviewConfirmPersonalBtn')
                  : reviewDetailQuery.data.value.companyScope ? t('inbox.email.reviewConfirmCompany') : t('inbox.email.reviewConfirmBtn') }}
              </UiButton>
              <UiButton
                variant="secondary"
                size="xs"
                :disabled="!canDecideReview"
                :loading="decideReviewMutation.isPending.value"
                @click="decideReview('dismiss')"
              >
                <XCircle class="size-3.5" />
                {{ splitCompanyStage ? t('inbox.email.reviewDismissCompany')
                  : personalStage ? t('inbox.email.reviewDismissPersonal') : t('inbox.email.reviewDismissBtn') }}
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
                v-model="reviewReleaseReason" maxlength="500"
                :placeholder="t('inbox.email.reviewReleaseReasonPlaceholder')"
                class="h-8.5 text-xs"
              />
              <UiButton
                variant="outline"
                size="xs"
                :disabled="!reviewReleaseReason.trim() || reviewDetailQuery.isFetching.value || reviewDetailQuery.isError.value"
                :loading="releaseCompanyMutation.isPending.value"
                @click="releaseCompany"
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
