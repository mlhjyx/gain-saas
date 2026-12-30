<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { useInfiniteQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeft, Paperclip, RefreshCw, Search, Send, ShieldCheck } from '@lucide/vue';
import dayjs from 'dayjs';
import { queryKeys } from '@/api/query-keys';
import { ApiError } from '@/api/http';
import { outreach, type OutreachCheck, type OutreachLetter, type OutreachRow, type PendingHandoff, type ApprovalBatch, type LetterApproval } from '@/api/domains/inbox-outreach';
import { UiBadge, UiButton, UiDialog, UiInput, toast } from '@/components/ui';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useSessionStore } from '@/stores/session';
import { inboxObjectId } from '@/domains/inbox/navigation';
import { useOutreachEditor } from '@/domains/inbox/outreach-editor';
import {
  approvalFor, matchingBatch, retryEligible, reviewAction, canDispatch, canRequestApproval, cleared, evidenceAvailable, pendingLetters, receiptFor, resolveD3JurisdictionPolicy, stopped,
} from '@/domains/inbox/outreach-policy';
import { formatError } from '@/utils/api-error';
import { formatBytes } from '@/utils/format';
import { isUnknownOutcomeError } from '@/utils/id';

const { t, te } = useI18n();
const session = useSessionStore();
const route = useRoute();
const router = useRouter();
const client = useQueryClient();
const generation = session.sessionGeneration;
const write = useWriteIntent();
const edit = reactive(useOutreachEditor());
const active = computed(() => generation === session.sessionGeneration && !!session.workspaceId &&
  !session.isIdentityOnly && (session.isAdmin || session.snapshot?.role === 'member'));
const mailKey = queryKeys.inbox.emails();
const list = useInfiniteQuery({
  queryKey: [...mailKey, generation],
  enabled: active, retry: false, staleTime: 0,
  initialPageParam: undefined as string | undefined,
  queryFn: ({ pageParam, signal }) => outreach.list(pageParam, signal),
  getNextPageParam: page => page.nextCursor ?? undefined,
});
const page = computed(() => list.data.value?.pages[0]);
const letters = computed(() => list.data.value?.pages.flatMap(p => p.items) ?? []);
const draftId = computed(() => inboxObjectId(route.query.draftId));
const row = computed(() => letters.value.find(item => item.id === draftId.value));
const pending = computed(() => page.value?.pendingApprovalBatches.find(p => p.batchId === row.value?.batchId &&
  p.drafts.some(d => d.id === row.value?.id)));
const filters = ['all', 'pending', 'pendingApproval', 'deferred', 'sent', 'failed'] as const;
const filter = ref<typeof filters[number]>('all');
const search = ref('');
const shown = computed(() => letters.value.filter(item => {
  const s = item.displayStatus;
  const group = s === 'DRAFT' || s === 'APPROVED' ? 'pending' : s === 'PENDING_APPROVAL' ? 'pendingApproval'
    : s === 'SENT' ? 'sent' : s === 'DEFERRED' ? 'deferred' : 'failed';
  return (filter.value === 'all' || filter.value === group) &&
    [item.companyName, item.recipientEmail, item.subject, item.body].some(value =>
      value?.toLowerCase().includes(search.value.trim().toLowerCase()));
}));
function select(id?: string) {
  void router.replace({ path: route.path, query: { tab: 'email', pane: 'drafts', ...(id ? { draftId: id } : {}) } });
}
const status = (name: string) => te('outreach.status.' + name) ? t('outreach.status.' + name) : name;
const when = (date: string) => dayjs(date).format('YYYY-MM-DD HH:mm');
const failure = (e: unknown) => formatError(e, t('outreach.unavailable'));

// A lost response must survive navigation and reload. Store only opaque IDs, never a message or address.
const locks = session.sessionResource('outreach-uncertain', () => reactive(new Map<string, string>()));
const marker = (id: string) => 'gainos:outreach:pending:' + session.workspaceId + ':' + id;
const storageEpoch = ref(0);
function markerChanged(event: StorageEvent) {
  if (event.key?.startsWith('gainos:outreach:pending:')) storageEpoch.value++;
}
window.addEventListener('storage', markerChanged);
onBeforeUnmount(() => window.removeEventListener('storage', markerChanged));
function markerValue(id: string) {
  void storageEpoch.value;
  try { return localStorage.getItem(marker(id)) || locks.get(id); } catch { return locks.get(id); }
}
function releaseMarker(id: string, key: string, value: string) {
  if (locks.get(id) === value) locks.delete(id);
  try { if (localStorage.getItem(key) === value) localStorage.removeItem(key); } catch { /* retain on disk */ }
  storageEpoch.value++;
}
function uncertain(d: OutreachLetter) {
  if (d.sentAt || d.status === 'SENT') return false;
  return !!markerValue(d.id) || d.needsHandoffReview || d.latestDeliveryState === 'UNCONFIRMED' ||
    !!page.value?.handoffReviewBatchIds.includes(d.batchId);
}
// The first field is compatible with legacy single-value markers. A previous
// NOT_SENT receipt can never settle a subsequent lost request.
watch(letters, items => {
  if (!active.value) return;
  for (const item of items) {
    const value = markerValue(item.id);
    if (!value) continue;
    const previous = value.split('|')[0];
    const settledFailure = item.latestDeliveryState === 'NOT_SENT' && item.latestSendId &&
      item.latestSendId !== previous && !item.needsHandoffReview;
    if (item.sentAt || item.status === 'SENT' || settledFailure) releaseMarker(item.id, marker(item.id), value);
  }
}, { immediate: true });
const held = computed(() => !!row.value && uncertain(row.value));
const canSend = computed(() => !!row.value && !!page.value && !held.value &&
  canDispatch(row.value, page.value, session.isAdmin));
const canReopen = computed(() => row.value?.canReopenBatch === true &&
  (session.isAdmin || row.value.createdBy === session.snapshot?.userId));
const canEvidence = computed(() => !!row.value && evidenceAvailable(row.value, session.isAdmin));
const needsConsent = computed(() => resolveD3JurisdictionPolicy(row.value?.countryCode) === 'CONSENT_REQUIRED');

type Action = 'handoff' | 'retry' | 'edit' | 'remove' | 'evidence' | 'revoke' | 'reopen' | 'check' | 'submit' | 'approve' | 'decline' | 'send';
const action = ref<Action>();
const busy = ref(false);
const error = ref('');
const receipt = ref('');
const check = shallowRef<OutreachCheck>();
const canSubmit = computed(() => !!row.value && !!check.value && !held.value &&
  canRequestApproval(row.value, check.value, session.isAdmin));
const verdict = computed(() => check.value?.drafts[0]);
const ready = computed(() => !!row.value && !!check.value && cleared(row.value, check.value));
const review = shallowRef<OutreachLetter[]>([]);
const accepted = ref<string[]>([]);
const reason = ref('');
const confirmed = ref(false);
const form = reactive({ purpose: '', basis: '', sourceRef: '', consentReplyId: '', consentQuote: '' });
const consentValid = computed(() => !needsConsent.value ||
  (!!inboxObjectId(form.consentReplyId.trim()) && !!form.consentQuote.trim()));
const approved = computed(() => review.value.filter(d => accepted.value.includes(d.id)));
const reviewable = (d: OutreachLetter) => !stopped(d) && !uncertain(d) && !!d.followupTouch && !d.latestSendId;
const selectedValid = computed(() => approved.value.length > 0 && approved.value.every(reviewable) &&
  (approved.value.length === review.value.length || !!reason.value.trim()));

const canRetry = computed(() => !!row.value && !held.value && retryEligible(row.value, session.isAdmin));
const retryDecision = ref<'approve' | 'decline'>('approve');
const retryApproval = shallowRef<LetterApproval>();
const handoff = shallowRef<PendingHandoff>();
const mailboxAddress = ref('');
const messageId = ref('');
const recovery = ref<'withdraw' | 'withdrawn' | 'unresolved'>();
const recoveryMarker = ref('');
const localAttempt = computed(() => {
  const [previous, approval, started, request] = recoveryMarker.value.split('|');
  const approvalId = inboxObjectId(approval);
  if (!approvalId || !/^\d{13}$/.test(started ?? '')) return null;
  return {
    approvalId, requestId: inboxObjectId(request), previous: inboxObjectId(previous),
    started: dayjs(Number(started)).format('YYYY-MM-DD HH:mm:ss Z'),
  };
});
const frozenApproval = ref('');
const reviewLoaded = ref(false);
const handoffReady = computed(() => {
  if (!confirmed.value || !reviewLoaded.value || !session.isAdmin) return false;
  if (handoff.value) return !!reviewAction(handoff.value) && !!mailboxAddress.value.trim() &&
    messageId.value.trim() === handoff.value.messageId;
  return recovery.value === 'withdraw' || recovery.value === 'withdrawn';
});

let revision = 0;
let disposed = false;
let snapshot = '';
const fingerprint = () => JSON.stringify([row.value, pending.value, page.value?.enterpriseApprovalRequired]);
const stale = () => new ApiError({ status: 409, code: 'OUTREACH_CHANGED', message: t('outreach.changed') });
const unknown = () => new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: t('outreach.unknown') });
function close() {
  revision++;
  action.value = undefined;
  snapshot = '';
  retryApproval.value = undefined;
  retryDecision.value = 'approve';
  handoff.value = undefined;
  recovery.value = undefined;
  reviewLoaded.value = false;
  recoveryMarker.value = frozenApproval.value = mailboxAddress.value = messageId.value = '';
  edit.close();
  review.value = [];
  accepted.value = [];
  confirmed.value = false;
  check.value = undefined;
  reason.value = error.value = '';
  Object.assign(form, { purpose: '', basis: '', sourceRef: '', consentReplyId: '', consentQuote: '' });
}
watch([draftId, active, () => route.query.leadId, () => route.query.qualifiedLeadId], () => { close(); receipt.value = ''; busy.value = false; }, { flush: 'sync' });
onBeforeUnmount(() => { disposed = true; close(); });

async function fresh(ticket: number) {
  const result = await list.refetch({ throwOnError: true });
  if (disposed || ticket !== revision || !active.value || result.isError || !row.value ||
      fingerprint() !== snapshot) throw stale();
}
function requireCurrent(ticket: number) {
  if (!active.value || disposed || ticket !== revision || fingerprint() !== snapshot || !session.isAdmin) throw stale();
}
function withdrawalState(d: OutreachRow, batch: ApprovalBatch, value: string) {
  if (!value || !matchingBatch(batch, d) || d.latestSendId || d.needsHandoffReview ||
      page.value?.handoffReviewBatchIds.includes(d.batchId) || batch.drafts.some(x => x.latestSendId || x.needsHandoffReview)) {
    return 'unresolved';
  }
  const [previous, approvalId] = value.split('|');
  if (previous !== 'initial') return 'unresolved';
  if (batch.status === 'DRAFT' && approvalId && batch.approvals.some(a => a.id === approvalId &&
      a.state === 'DECLINED' && a.decisionReason === 'withdrawn_for_edit')) return 'withdrawn';
  const approval = approvalFor(batch, d, 'APPROVED');
  if (batch.status !== 'QUEUED' || !d.canReopenBatch || !approval ||
      (approvalId && approval.id !== approvalId) || batch.drafts.length !== d.batchDraftCount) return 'unresolved';
  return 'withdraw';
}
async function readRecovery(d: OutreachRow, ticket: number) {
  const value = markerValue(d.id) ?? '';
  const [batch, records] = await Promise.all([outreach.batch(d.batchId), outreach.handoffs(d.batchId)]);
  requireCurrent(ticket);
  if (!Array.isArray(records) || batch.id !== d.batchId || !uncertain(d) || (markerValue(d.id) ?? '') !== value) throw stale();
  const found = matchingBatch(batch, d) && d.needsHandoffReview
    ? records.find(record => record.draftId === d.id && record.sendId === d.latestSendId)
    : undefined;
  const state: 'withdraw' | 'withdrawn' | 'unresolved' = !records.length ? withdrawalState(d, batch, value) : 'unresolved';
  return { found, state, value, batch } as const;
}

async function open(mode: Action) {
  const d = row.value;
  if (!active.value || !d || busy.value) return;
  if (mode === 'approve' && (!pending.value || !session.isAdmin)) return;
  if (mode === 'handoff' && (!session.isAdmin || !held.value)) return;
  if (mode === 'retry' && !canRetry.value) return;
  close();
  snapshot = fingerprint();
  action.value = mode;
  if (mode === 'edit' && d.canEdit) edit.begin(d, inboxObjectId(route.query.leadId),
    route.query.qualifiedLeadId === undefined ? undefined : inboxObjectId(route.query.qualifiedLeadId));
  if (!['check', 'approve', 'handoff', 'retry'].includes(mode)) return;
  const ticket = revision;
  busy.value = true;
  try {
    await fresh(ticket);
    if (mode === 'handoff') {
      requireCurrent(ticket);
      const info = await readRecovery(d, ticket);
      if (ticket !== revision) return;
      handoff.value = info.found;
      recovery.value = info.state;
      recoveryMarker.value = info.value;
      if (info.state === 'withdraw') {
        review.value = info.batch.drafts;
        frozenApproval.value = approvalFor(info.batch, d, 'APPROVED')?.id ?? '';
      }
      reviewLoaded.value = true;
    } else if (mode === 'retry') {
      if (!canRetry.value) throw stale();
      const batch = await outreach.batch(d.batchId);
      requireCurrent(ticket);
      if (!matchingBatch(batch, d) || !canRetry.value) throw stale();
      retryApproval.value = approvalFor(batch, d, 'PENDING');
      reviewLoaded.value = true;
    } else if (mode === 'check') {
      const result = await outreach.check(d.id);
      if (ticket !== revision) return;
      if (result.drafts.length !== 1 || result.drafts[0]?.draftId !== d.id) throw stale();
      if (canSend.value) {
        const batch = await outreach.batch(d.batchId);
        requireCurrent(ticket);
        const approval = approvalFor(batch, d, 'APPROVED');
        if (!approval) throw stale();
        frozenApproval.value = approval.id;
      }
      check.value = result;
    } else if (pending.value && session.isAdmin) {
      const batch = await outreach.batch(d.batchId);
      if (ticket !== revision) return;
      if (!pending.value || batch.legacyHandoffUnconfirmed) throw stale();
      review.value = pendingLetters(batch, pending.value);
      if (!review.value.length) throw stale();
    }
  } catch (e) {
    if (ticket === revision) error.value = failure(e);
  } finally {
    if (ticket === revision) busy.value = false;
  }
}

async function dispatch(d: OutreachRow, ticket: number) {
  requireCurrent(ticket);
  // A missing draftId on the batch endpoint would select the entire batch.
  if (!inboxObjectId(d.id) || !canSend.value || !ready.value || !confirmed.value || uncertain(d)) throw stale();
  const latest = await outreach.check(d.id);
  if (!active.value || ticket !== revision || !canSend.value || fingerprint() !== snapshot ||
      !cleared(d, latest) || JSON.stringify(latest) !== JSON.stringify(check.value) || uncertain(d)) throw stale();
  const batch = await outreach.batch(d.batchId);
  requireCurrent(ticket);
  const approval = approvalFor(batch, d, 'APPROVED');
  if (!approval || approval.id !== frozenApproval.value || !canSend.value || uncertain(d)) throw stale();
  const storageKey = marker(d.id);
  const result = await write('outreach-send:' + d.id + ':' + approval.id, { id: d.id }, async ({ id }, key) => {
    if (uncertain(d)) throw stale();
    const value = [d.latestSendId ?? 'initial', approval.id, Date.now(), key].join('|');
    locks.set(id, value);
    try { localStorage.setItem(storageKey, value); } catch { /* session lock remains */ }
    let release = false;
    try {
      const receipt = receiptFor(d, await outreach.send(d.batchId, id, key));
      if (!receipt) throw unknown();
      // A confirmed send remains locked until the refreshed list shows its terminal state.
      release = !['FAILED', 'SENT'].includes(receipt.status) && receipt.error !== 'OUTREACH_HANDOFF_UNCONFIRMED';
      return receipt;
    } catch (e) {
      release = !isUnknownOutcomeError(e) && !(e instanceof ApiError && e.code === 'OUTREACH_HANDOFF_UNCONFIRMED');
      throw e;
    } finally {
      if (release) releaseMarker(id, storageKey, value);
    }
  });
  return status(result.status) + (result.error && /^[A-Z][A-Z0-9_]{1,63}$/.test(result.error) ? ' · ' + result.error : '');
}

async function reconcile(d: OutreachRow, ticket: number) {
  if (!session.isAdmin || !held.value || !handoffReady.value) throw stale();
  const current = await readRecovery(d, ticket);
  requireCurrent(ticket);
  if (current.value !== recoveryMarker.value || current.state !== recovery.value ||
      JSON.stringify(current.found) !== JSON.stringify(handoff.value)) throw stale();
  const item = current.found;
  if (item) {
    const operation = reviewAction(item);
    if (!operation || !handoffReady.value || item.sendId !== d.latestSendId) throw stale();
    // This route owns idempotency. The outcome is derived solely from the server's
    // stored SMTP receipt, never supplied by the reviewer or inferred from time.
    const result = await outreach.reviewHandoff(d.batchId, {
      sendId: item.sendId, action: operation, messageId: messageId.value.trim(),
      mailboxAddress: mailboxAddress.value.trim(),
    });
    if (result?.state !== (operation === 'request' ? 'UNCONFIRMED' : item.proof)) throw unknown();
    return t('outreach.result.' + result.state);
  }
  if (current.state === 'unresolved' || !current.value) throw stale();
  const storageKey = marker(d.id);
  if (current.state === 'withdraw') {
    const approval = approvalFor(current.batch, d, 'APPROVED');
    if (!approval || approval.id !== frozenApproval.value ||
        JSON.stringify(current.batch.drafts) !== JSON.stringify(review.value)) throw stale();
    await write('outreach-withdraw:' + approval.id, { id: d.batchId }, async ({ id }, key) => {
      const result = await outreach.withdraw(id, key);
      if (result?.id !== id || result.status !== 'DRAFT' || !result.drafts.some(x => x.id === d.id) ||
          result.drafts.some(x => x.latestSendId || x.needsHandoffReview || x.status !== 'DRAFT') ||
          !result.approvals.some(a => a.id === approval.id && a.state === 'DECLINED' &&
            a.decisionReason === 'withdrawn_for_edit')) throw unknown();
    });
  }
  releaseMarker(d.id, storageKey, current.value);
  return t('outreach.done.withdraw');
}

async function retryReview(d: OutreachRow, ticket: number) {
  if (!canRetry.value || !reviewLoaded.value || !confirmed.value || !d.latestSendId) throw stale();
  const batch = await outreach.batch(d.batchId);
  requireCurrent(ticket);
  if (!matchingBatch(batch, d) || !canRetry.value || uncertain(d)) throw stale();
  const pendingRetry = approvalFor(batch, d, 'PENDING');
  if (pendingRetry?.id !== retryApproval.value?.id) throw stale();
  if (!pendingRetry) {
    await write('outreach-request-retry:' + d.latestSendId, { sendId: d.latestSendId }, async ({ sendId }, key) => {
      const result = await outreach.requestRetry(d.batchId, sendId, key);
      if (!result?.id || result.batchId !== d.batchId || result.retryOfSendId !== sendId ||
          result.contentHash !== d.contentHash || result.state !== 'PENDING') throw unknown();
    });
    return t('outreach.done.requestRetry');
  }
  const decision = retryDecision.value;
  if (decision === 'decline' && !reason.value.trim()) throw stale();
  await write('outreach-retry-decision:' + pendingRetry.id, {
    decision, ...(reason.value.trim() ? { reason: reason.value.trim() } : {}),
  }, async (body, key) => {
    const result = await outreach.decide({ batchId: d.batchId, approvalId: pendingRetry.id }, body, key);
    if (result?.id !== d.batchId || !result.approvals.some(a => a.id === pendingRetry.id &&
      a.retryOfSendId === d.latestSendId && a.state === (decision === 'approve' ? 'APPROVED' : 'DECLINED'))) throw unknown();
  });
  return t(decision === 'approve' ? 'outreach.done.retryApproved' : 'outreach.done.retryDeclined');
}

async function apply(mode: Action, d: OutreachRow, ticket: number) {
  const slot = 'outreach:' + d.id;
  if (mode === 'handoff') return reconcile(d, ticket);
  if (mode === 'retry') return retryReview(d, ticket);
  if (mode === 'send') {
    // Coordinate concurrent tabs in the same browser. The server still owns
    // authorization, batch locking and the final per-attempt reservation.
    if (!navigator.locks) return dispatch(d, ticket);
    return navigator.locks.request(marker(d.id), { ifAvailable: true }, async lock => {
      if (!lock) throw stale();
      requireCurrent(ticket);
      return dispatch(d, ticket);
    });
  }
  if (mode === 'edit' && d.canEdit && edit.fields) {
    await write(slot, edit.fields, async (body, key) => {
      if ((await outreach.edit(d.id, body, key))?.id !== d.id) throw unknown();
    });
  } else if (mode === 'remove' && d.canDelete) {
    await write(slot, { remove: d.id }, async (_, key) => {
      const result = await outreach.remove(d.id, key);
      if (!result?.removed || result.draftId !== d.id) throw unknown();
    });
  } else if (mode === 'reopen' && canReopen.value) {
    await write(slot, { reopen: d.batchId }, async (_, key) => {
      const result = await outreach.reopen(d.batchId, key);
      if (result?.id !== d.batchId || result.status !== 'DRAFT') throw unknown();
    });
  } else if ((mode === 'evidence' || mode === 'revoke') && canEvidence.value) {
    if (mode === 'evidence' && (!consentValid.value || !form.purpose.trim() || !form.basis.trim() || !form.sourceRef.trim())) throw stale();
    const body = mode === 'revoke' ? { revoke: true as const } : {
      recipientEmail: d.recipientEmail, subject: d.subject, body: d.body,
      purpose: form.purpose.trim(), basis: form.basis.trim(), sourceRef: form.sourceRef.trim(),
      ...(needsConsent.value ? { consentReplyId: form.consentReplyId.trim(), consentQuote: form.consentQuote.trim() } : {}),
    };
    await write(slot, body, async (input, key) => {
      if (!(await outreach.evidence(d.id, input, key))?.recorded) throw unknown();
    });
  } else if (mode === 'submit' && canSubmit.value) {
    const latest = await outreach.check(d.id);
    if (!active.value || ticket !== revision || fingerprint() !== snapshot || uncertain(d) || !canRequestApproval(d, latest, session.isAdmin)) throw stale();
    await write(slot, { submit: d.id }, async (_, key) => {
      const result = await outreach.submit(d.id, key);
      if (result?.count !== 1 || !result.submittedBatchIds?.length) throw unknown();
    });
  } else if ((mode === 'approve' || mode === 'decline') && session.isAdmin && pending.value && review.value.length) {
    const p = pending.value;
    if (!confirmed.value || (mode === 'approve' ? !selectedValid.value : !reason.value.trim())) throw stale();
    const batch = await outreach.batch(p.batchId);
    if (!active.value || ticket !== revision || !session.isAdmin || batch.legacyHandoffUnconfirmed ||
        JSON.stringify(pendingLetters(batch, p)) !== JSON.stringify(review.value) ||
        (mode === 'approve' && !approved.value.every(reviewable))) throw stale();
    const decision = { decision: mode, ...(mode === 'approve' ? { approvedDraftIds: accepted.value } : {}),
      ...(reason.value.trim() ? { reason: reason.value.trim() } : {}) } as const;
    await write('outreach-approval:' + p.approvalId, decision, async (input, key) => {
      const result = await outreach.decide(p, input, key);
      if (result?.id !== p.batchId || result.status !== (mode === 'approve' ? 'QUEUED' : 'DECLINED')) throw unknown();
    });
  } else throw stale();
  return t('outreach.done.' + mode);
}

async function execute() {
  const mode = action.value;
  const d = row.value;
  if (!active.value || !mode || !d || busy.value || mode === 'check' || (held.value && mode !== 'handoff')) return;
  const ticket = revision;
  error.value = receipt.value = '';
  busy.value = true;
  try {
    await fresh(ticket);
    if (mode !== 'handoff' && uncertain(d)) throw stale();
    const message = await apply(mode, d, ticket);
    if (ticket !== revision) return;
    if (mode === 'send' || mode === 'handoff' || mode === 'retry') receipt.value = message;
    else toast.success(message);
    close();
    busy.value = false;
    if (mode === 'remove') select();
  } catch (e) {
    if (ticket === revision) {
      error.value = isUnknownOutcomeError(e) ? t('outreach.unknown') : failure(e);
      busy.value = false;
      if (mode === 'send') {
        check.value = undefined;
        action.value = 'check';
      }
    }
  } finally {
    if (active.value) void client.invalidateQueries({ queryKey: mailKey });
  }
}
</script>

<template>
  <section v-if="active" class="min-w-0 text-sm text-ink-primary" data-gs="outreach-mail">
    <header class="flex items-center gap-2 py-3">
      <UiButton v-if="draftId" variant="ghost" @click="select()">
        <ArrowLeft :size="16" />{{ t('outreach.back') }}
      </UiButton>
      <label v-else class="relative min-w-0 flex-1">
        <Search class="absolute top-3 left-3 text-ink-muted" :size="16" />
        <UiInput v-model="search" type="search" class="pl-9" :aria-label="t('outreach.search')" :placeholder="t('outreach.search')" />
      </label>
      <UiButton class="ml-auto" variant="secondary" :loading="list.isFetching.value" :disabled="busy" @click="list.refetch()">
        <RefreshCw :size="15" />{{ t('outreach.refresh') }}
      </UiButton>
    </header>
    <p v-if="list.isError.value" class="warn" role="alert">{{ failure(list.error.value) }}</p>
    <p v-if="list.isPending.value" class="py-6 text-ink-secondary">{{ t('common.loading') }}</p>
    <template v-else-if="page">
      <template v-if="!draftId">
        <nav class="flex flex-wrap gap-x-4 border-b border-border-default">
          <button v-for="key in filters" :key="key" type="button" class="cursor-pointer border-b-2 py-2"
            :class="filter === key ? 'border-brand-vivid font-semibold' : 'border-transparent text-ink-secondary'"
            :aria-pressed="filter === key" @click="filter = key">
            {{ t('outreach.filters.' + key) }} <span class="ml-1 text-xs tabular-nums">{{ page.counts[key] }}</span>
          </button>
        </nav>
        <button v-for="item in shown" :key="item.id" type="button" data-gs="outreach-row"
          class="grid w-full min-w-0 cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-b border-border-subtle py-4 text-left hover:bg-surface-hover sm:px-3 md:grid-cols-[minmax(0,28%)_minmax(0,1fr)_auto]"
          @click="select(item.id)">
          <span class="min-w-0">
            <strong class="block truncate">{{ item.companyName || item.recipientEmail }}</strong>
            <span v-if="item.companyName" class="block truncate text-xs text-ink-secondary">{{ item.recipientEmail }}</span>
          </span>
          <span class="col-span-2 row-start-2 min-w-0 md:col-span-1 md:row-start-auto">
            <span class="flex items-center gap-1 font-semibold">
              <span class="truncate">{{ item.subject }}</span><Paperclip v-if="item.attachments?.length" :size="14" />
            </span>
            <span class="block truncate text-xs text-ink-secondary">{{ item.body }}</span>
          </span>
          <span class="col-start-2 row-start-1 text-right md:col-start-3">
            <UiBadge :tone="uncertain(item) ? 'danger' : item.displayStatus === 'SENT' ? 'success' : 'neutral'">
              {{ uncertain(item) ? t('outreach.hold') : status(item.displayStatus) }}
            </UiBadge>
            <span class="mt-1 block text-xs text-ink-muted">{{ when(item.sentAt || item.updatedAt) }}</span>
          </span>
        </button>
        <p v-if="!shown.length" class="py-6 text-center text-ink-secondary">{{ t('outreach.empty') }}</p>
      </template>
      <article v-else-if="row" class="space-y-4 pb-5 wrap-anywhere">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="text-lg font-semibold">{{ row.subject }}</h2>
          <UiBadge>{{ status(row.displayStatus) }}</UiBadge>
          <UiBadge v-if="row.visibility === 'private'" tone="info">{{ t('outreach.private') }}</UiBadge>
        </div>
        <div class="text-ink-secondary">
          <p>{{ t('common.recipient') }} · {{ row.recipientEmail }}</p>
          <p>{{ [row.companyName, row.countryCode, when(row.sentAt || row.updatedAt)].filter(Boolean).join(' · ') }}</p>
        </div>
        <p class="border-y border-border-subtle py-5 leading-6 whitespace-pre-wrap">{{ row.body }}</p>
        <p v-for="file in row.attachments" :key="file.documentId" class="flex items-center gap-2">
          <Paperclip :size="15" />{{ file.filename }} · {{ formatBytes(file.sizeBytes) }}
        </p>
        <p v-if="receipt" role="status" class="font-medium">{{ receipt }}</p>
        <p v-if="held" class="warn" role="alert">{{ t('outreach.unknown') }}</p>
        <UiButton v-if="held && session.isAdmin" :disabled="busy" @click="open('handoff')">
          {{ t('outreach.handoff') }}
        </UiButton>
        <p v-if="!held && row.latestDeliveryState === 'NOT_SENT'" class="hint">
          {{ t(row.hasApprovedRetry ? 'outreach.done.retryApproved' : 'outreach.result.NOT_SENT') }}
        </p>
        <p v-if="row.statusReasonDetail || row.statusReasonCode" class="warn">
          {{ [row.statusReasonDetail, row.statusReasonCode].filter(Boolean).join(' · ') }}
        </p>
        <p v-if="row.contactReplyStopId" class="warn">{{ t('outreach.replyStop') }}</p>
        <p v-if="!row.followupTouch && row.canEdit" class="hint">{{ t('outreach.internal') }}</p>
        <p v-if="pending" class="hint">{{ t('outreach.pending', { count: pending.draftCount, date: when(pending.expiresAt) }) }}</p>
        <p v-if="!session.isAdmin && row.canSelectForSubmit" class="hint">{{ t('outreach.member') }}</p>
        <div v-if="!held" class="flex flex-wrap gap-2">
          <UiButton v-if="canRetry" @click="open('retry')">{{ t('outreach.retry') }}</UiButton>
          <UiButton v-if="row.canEdit" variant="secondary" @click="open('edit')">
            {{ t(row.followupTouch ? 'outreach.edit' : 'outreach.bind') }}
          </UiButton>
          <UiButton v-if="canEvidence" variant="secondary" @click="open('evidence')">{{ t('outreach.evidence') }}</UiButton>
          <UiButton v-if="canReopen" variant="secondary" @click="open('reopen')">{{ t('outreach.reopen') }}</UiButton>
          <UiButton v-if="row.canDelete" variant="ghost" @click="open('remove')">{{ t('outreach.remove') }}</UiButton>
          <UiButton v-if="pending && session.isAdmin" @click="open('approve')">{{ t('outreach.approve') }}</UiButton>
          <UiButton v-if="row.followupTouch && ['DRAFT', 'QUEUED'].includes(row.batchStatus) && !row.sentAt && !canRetry"
            data-gs="outreach-check" @click="open('check')">
            <ShieldCheck :size="15" />{{ t('outreach.check') }}
          </UiButton>
        </div>
      </article>
      <p v-else class="py-4 text-ink-secondary">{{ t('outreach.missing') }}</p>
      <footer v-if="!row" class="flex items-center justify-between py-3 text-xs text-ink-secondary">
        <span>{{ t('outreach.loaded', { loaded: letters.length, all: page.counts.all }) }}</span>
        <UiButton v-if="list.hasNextPage.value" variant="secondary" :loading="list.isFetching.value" @click="list.fetchNextPage()">
          {{ t('outreach.more') }}
        </UiButton>
      </footer>
    </template>

    <UiDialog :open="!!action" :title="action ? t('outreach.' + action) : ''"
      :description="row?.recipientEmail" @update:open="value => { if (!value && !busy) close() }">
      <form v-if="row && action" id="outreach-form" class="space-y-3 wrap-anywhere" @submit.prevent="execute">
        <fieldset v-if="action === 'handoff' && session.isAdmin && reviewLoaded" :disabled="busy" class="min-w-0 space-y-3">
          <p class="hint">{{ t('outreach.handoffHint') }}</p>
          <p>{{ row.subject }}</p>
          <p class="hint">{{ t('outreach.record') }} · {{ row.batchId }} / {{ row.id }}</p>
          <div v-if="localAttempt" class="space-y-1 break-all text-xs text-ink-secondary">
            <p>{{ t('outreach.localAttempt') }} · {{ localAttempt.started }}</p>
            <p>{{ t('outreach.approvalRef') }} · {{ localAttempt.approvalId }}</p>
            <p v-if="localAttempt.requestId">{{ t('outreach.requestRef') }} · {{ localAttempt.requestId }}</p>
            <p v-if="localAttempt.previous">{{ t('outreach.retryOf') }} · {{ localAttempt.previous }}</p>
          </div>
          <template v-if="handoff">
            <p>{{ when(handoff.createdAt) }} · {{ t('outreach.attempt', { count: handoff.attempt }) }} · {{ handoff.mailboxDomain }}</p>
            <p>Message-ID · {{ handoff.messageId || '—' }}</p>
            <p class="warn">{{ t(!handoff.known ? 'outreach.noPermit' : handoff.proof ? 'outreach.proof.' + handoff.proof :
              handoff.requested ? 'outreach.result.UNCONFIRMED' : 'outreach.noProof') }} {{ handoff.statusCode }}</p>
            <template v-if="reviewAction(handoff)">
              <label>{{ t('outreach.mailbox') }}<UiInput v-model="mailboxAddress" type="email" autocomplete="off"
                maxlength="320" required @input="confirmed = false" /></label>
              <label>{{ t('outreach.messageId') }}<UiInput v-model="messageId" autocomplete="off"
                maxlength="256" required @input="confirmed = false" /></label>
              <label class="flex items-start gap-2"><input v-model="confirmed" type="checkbox" required class="mt-1" />
                {{ t('outreach.confirmReceipt') }}</label>
            </template>
          </template>
          <template v-else>
            <p v-if="recovery === 'unresolved' && localAttempt?.previous && localAttempt.previous === row.latestSendId"
              class="warn">{{ t('outreach.priorFailure') }}</p>
            <p v-else class="warn">{{ t('outreach.recovery.' + recovery, { count: row.batchDraftCount }) }}</p>
            <p v-for="item in review" :key="item.id" class="hint">{{ item.recipientEmail }} · {{ item.subject }}</p>
            <label v-if="recovery !== 'unresolved'" class="flex items-start gap-2">
              <input v-model="confirmed" type="checkbox" required class="mt-1" />{{ t('outreach.withdrawConsent') }}
            </label>
          </template>
        </fieldset>
        <fieldset v-else-if="action === 'retry' && canRetry && reviewLoaded" :disabled="busy" class="min-w-0 space-y-3">
          <p class="hint">{{ t('outreach.retryOf') }} · {{ row.latestSendId }}</p>
          <strong>{{ row.subject }}</strong>
          <p class="whitespace-pre-wrap">{{ row.body }}</p>
          <p v-for="file in row.attachments" :key="file.documentId">{{ file.filename }} · {{ formatBytes(file.sizeBytes) }}</p>
          <template v-if="retryApproval">
            <p class="hint">{{ t('outreach.retryExpires', { date: when(retryApproval.expiresAt) }) }}</p>
            <label>{{ t('outreach.retryDecision') }}
              <select v-model="retryDecision" @change="confirmed = false">
                <option value="approve">{{ t('outreach.retryApprove') }}</option>
                <option value="decline">{{ t('outreach.retryDecline') }}</option>
              </select>
            </label>
            <label>{{ t('outreach.reason') }}<textarea v-model="reason" rows="2" maxlength="500" :required="retryDecision === 'decline'" /></label>
          </template>
          <p class="warn">{{ t(retryApproval ? 'outreach.retryImpact' : 'outreach.retryRequestHint') }}</p>
          <label class="flex items-start gap-2"><input v-model="confirmed" type="checkbox" required class="mt-1" />{{ t('outreach.confirmRetry') }}</label>
        </fieldset>
        <fieldset v-else-if="action === 'edit'" :disabled="busy || edit.loading" class="min-w-0 space-y-3">
          <label v-if="!row.followupTouch" class="flex items-center gap-2">
            <input v-model="edit.binding" type="checkbox" @change="edit.toggleBinding()" />{{ t('outreach.link') }}
          </label>
          <template v-if="edit.binding">
            <div v-if="!row.followupTouch" class="space-y-2">
              <label>{{ t('outreach.stage') }}
                <select v-model="edit.status" @change="edit.listLeads()">
                  <option v-for="s in edit.statuses" :key="s" :value="s">{{ status(s) }}</option>
                </select>
              </label>
              <UiButton v-if="!edit.leads.length" variant="secondary" @click="edit.listLeads()">{{ t('outreach.buyers') }}</UiButton>
              <label v-else>{{ t('outreach.buyer') }}
                <select :value="edit.leadId" @change="edit.selectLead(($event.target as HTMLSelectElement).value)">
                  <option value="">{{ t('outreach.choose') }}</option>
                  <option v-for="lead in edit.leads" :key="lead.id" :value="lead.id">
                    {{ lead.company?.name || lead.company?.domain || lead.id }} · {{ lead.company?.country }}
                  </option>
                </select>
              </label>
              <UiButton v-if="edit.cursor" variant="ghost" @click="edit.listLeads(true)">{{ t('outreach.more') }}</UiButton>
            </div>
            <label v-if="!row.followupTouch && edit.handoff && edit.handoff.options.length > 1">{{ t('outreach.delivery') }}
              <select :value="edit.handoff.selected?.qualifiedLeadId ?? ''"
                @change="edit.selectLead(edit.leadId, ($event.target as HTMLSelectElement).value)">
                <option value="" disabled>{{ t('outreach.choose') }}</option>
                <option v-for="opt in edit.handoff.options" :key="opt.id" :value="opt.id">{{ when(opt.createdAt) }} · {{ opt.icpId.slice(0, 8) }}</option>
              </select>
            </label>
            <template v-if="edit.source">
              <p class="hint">{{ [edit.source.companyName, edit.source.countryCode, ...edit.source.products].filter(Boolean).join(' · ') }}</p>
              <label>{{ t('common.recipient') }}
                <select v-model="edit.recipient" required>
                  <option :value="-1" disabled>{{ t('outreach.choose') }}</option>
                  <option v-for="(target, i) in edit.source.candidates" :key="i" :value="i">
                    {{ target.email }} · {{ t('outreach.' + target.kind) }}
                  </option>
                </select>
              </label>
              <label class="flex items-start gap-2">
                <input v-model="edit.confirmed" type="checkbox" class="mt-1" required />{{ t('outreach.confirmBinding') }}
              </label>
            </template>
            <p v-else-if="edit.handoff && edit.handoff.issue !== 'choose'" class="warn">
              {{ t('outreach.blockedSource') }} {{ edit.handoff.issue }}
            </p>
          </template>
          <label v-else>{{ t('common.recipient') }}<UiInput v-model="edit.address" type="email" maxlength="320" required /></label>
          <label>{{ t('common.draftSubject') }}<UiInput v-model="edit.subject" maxlength="300" required /></label>
          <label>{{ t('common.draftBody') }}<textarea v-model="edit.body" rows="7" maxlength="20000" required /></label>
          <p v-if="row.attachments?.length" class="hint">{{ t('outreach.keepFiles') }} {{ row.attachments.map(f => f.filename).join(' · ') }}</p>
          <UiButton v-if="edit.source" variant="secondary" :disabled="!edit.body.trim()" @click="edit.reviewText()">
            {{ t('outreach.review') }}
          </UiButton>
          <div v-if="edit.review" class="space-y-1">
            <UiBadge :tone="edit.review.review.allowed ? 'success' : 'danger'">{{ t(edit.review.review.allowed ? 'outreach.passed' : 'outreach.blocked') }}</UiBadge>
            <p v-for="(issue, i) in edit.review.review.issues" :key="i" class="warn">{{ issue.message }}</p>
            <p v-for="fact in edit.review.facts.filter(f => edit.review?.review.matchedFactIds.includes(f.id))" :key="fact.id" class="hint">{{ fact.statement }}</p>
            <p v-for="(gap, i) in edit.review.gaps" :key="i" class="hint">{{ gap.message }}</p>
          </div>
        </fieldset>
        <fieldset v-else-if="action === 'evidence'" class="space-y-2" :disabled="busy">
          <p class="hint">{{ t('outreach.evidenceHint') }}</p>
          <strong>{{ row.subject }}</strong>
          <label>{{ t('outreach.purpose') }}<UiInput v-model="form.purpose" maxlength="500" required /></label>
          <label>{{ t('outreach.basis') }}<UiInput v-model="form.basis" maxlength="500" required /></label>
          <label>{{ t('outreach.sourceRef') }}<UiInput v-model="form.sourceRef" maxlength="500" required /></label>
          <template v-if="needsConsent">
            <p>{{ t('outreach.consentHint') }}</p>
            <label>{{ t('outreach.replyId') }}<UiInput v-model="form.consentReplyId" maxlength="36" required /></label>
            <label>{{ t('outreach.quote') }}<textarea v-model="form.consentQuote" maxlength="500" rows="3" required /></label>
          </template>
          <UiButton variant="ghost" @click="action = 'revoke'">{{ t('outreach.revoke') }}</UiButton>
        </fieldset>
        <fieldset v-else-if="action === 'approve' && review.length" class="space-y-3" :disabled="busy">
          <p class="warn">{{ t('outreach.reviewBatch') }}</p>
          <div v-for="item in review" :key="item.id" class="space-y-1 border-b border-border-subtle pb-3">
            <label class="flex items-start gap-2 font-semibold">
              <input v-model="accepted" :value="item.id" type="checkbox" class="mt-1" :disabled="!reviewable(item)" @change="confirmed = false" />
              {{ item.recipientEmail }} · {{ item.countryCode }}
            </label>
            <p v-if="!reviewable(item)" class="warn">{{ t('outreach.blocked') }}</p>
            <strong>{{ item.subject }}</strong>
            <p class="whitespace-pre-wrap">{{ item.body }}</p>
            <p v-for="file in item.attachments" :key="file.documentId">{{ file.filename }} · {{ formatBytes(file.sizeBytes) }}</p>
          </div>
          <label>{{ t('outreach.reason') }}<textarea v-model="reason" rows="2" maxlength="500" :required="approved.length < review.length" /></label>
          <p class="warn">{{ t('outreach.impact', { approve: approved.length, decline: review.length - approved.length }) }}</p>
          <label class="flex items-start gap-2">
            <input v-model="confirmed" type="checkbox" required class="mt-1" />{{ t('outreach.confirmReview') }}
          </label>
        </fieldset>
        <template v-else-if="action === 'check' || action === 'send'">
          <template v-if="check && verdict">
            <UiBadge :tone="ready ? 'success' : 'warning'">{{ t(ready ? 'outreach.passed' : 'outreach.blocked') }}</UiBadge>
            <p v-if="!ready && !canSubmit && !verdict.skipCode && !verdict.sanctionsCode && !check.health.error && check.sendEnabled && !check.enterpriseApprovalRequired" class="hint">{{ t('outreach.changed') }}</p>
            <p>{{ t('outreach.from') }} · {{ check.mailbox.address || t('outreach.noMailbox') }}</p>
            <p v-if="check.shadowMode || check.mailbox.source === 'sandbox'" class="warn">
              {{ t(check.shadowMode ? 'outreach.shadow' : 'outreach.sandbox') }}
            </p>
            <p v-if="!check.sendEnabled" class="warn">{{ t('outreach.off') }}</p>
            <p v-if="!check.health.ok" class="warn">{{ check.health.error || t('outreach.paused') }}</p>
            <p v-if="!check.mailbox.ready" class="warn">{{ check.mailbox.error || t('outreach.noMailbox') }}</p>
            <p v-if="row.batchStatus === 'DRAFT'" class="hint">{{ t('outreach.needsApproval') }}</p>
            <p v-if="verdict.skipCode" class="warn">{{ verdict.skipMessage }} · {{ verdict.skipCode }}</p>
            <p v-if="verdict.sanctionsCode" class="warn">{{ verdict.sanctionsMessage }} · {{ verdict.sanctionsCode }}</p>
            <p v-if="verdict.windowBlocked" class="warn">{{ verdict.windowBlockReason }}</p>
            <p v-if="verdict.advisoryMessage || verdict.timezoneWarning" class="hint">{{ verdict.advisoryMessage }} {{ verdict.timezoneWarning }}</p>
            <strong class="block">{{ row.subject }}</strong>
            <p class="whitespace-pre-wrap">{{ row.body }}</p>
            <p v-for="file in row.attachments" :key="file.documentId">{{ file.filename }} · {{ formatBytes(file.sizeBytes) }}</p>
            <p v-for="(line, i) in verdict.footerLines" :key="i" class="hint">{{ line }}</p>
            <label v-if="action === 'send'" class="flex items-start gap-2 font-medium">
              <input v-model="confirmed" required type="checkbox" class="mt-1" :disabled="busy" />
              {{ t(check.shadowMode || check.mailbox.source === 'sandbox' ? 'outreach.confirmTest' : 'outreach.confirmSend', { address: row.recipientEmail }) }}
            </label>
          </template>
        </template>
        <p v-else-if="!['handoff', 'retry', 'approve'].includes(action)" class="warn">{{ t('outreach.prompt.' + action, { count: row.batchDraftCount }) }}</p>
        <p v-if="busy || edit.loading" role="status">{{ t('common.loading') }}</p>
        <p v-if="edit.error || error" role="alert" class="warn">{{ edit.error || error }}</p>
      </form>
      <p v-else class="warn">{{ t('outreach.changed') }}</p>
      <template #footer>
        <UiButton variant="ghost" :disabled="busy" @click="close">{{ t('common.cancel') }}</UiButton>
        <template v-if="row && action === 'handoff'">
          <UiButton v-if="session.isAdmin && reviewLoaded && (handoff ? reviewAction(handoff) : recovery !== 'unresolved')"
            form="outreach-form" type="submit" :loading="busy" :disabled="!handoffReady">
            {{ t(handoff ? (handoff.proof ? 'outreach.applyProof' : 'outreach.requestProof') :
              recovery === 'withdraw' ? 'outreach.withdraw' : 'outreach.verifyWithdrawal') }}
          </UiButton>
        </template>
        <template v-else-if="action === 'retry'">
          <UiButton v-if="reviewLoaded && canRetry" form="outreach-form" type="submit" :loading="busy" :disabled="!confirmed">
            {{ t(!retryApproval ? 'outreach.requestRetry' : retryDecision === 'approve' ? 'outreach.retryApprove' : 'outreach.retryDecline') }}
          </UiButton>
        </template>
        <template v-else-if="row && !held && action">
          <template v-if="action === 'check'">
            <UiButton v-if="check && canSubmit" :disabled="busy" @click="action = 'submit'">{{ t('outreach.submit') }}</UiButton>
            <UiButton v-if="check && canSend && ready" :disabled="busy" @click="action = 'send'">
              <Send :size="14" />{{ t(check.shadowMode || check.mailbox.source === 'sandbox' ? 'outreach.test' : 'outreach.send') }}
            </UiButton>
          </template>
          <template v-else-if="action === 'approve'">
            <UiButton v-if="review.length && !accepted.length" variant="danger" :disabled="!confirmed || !reason.trim() || busy"
              @click="action = 'decline'">{{ t('outreach.decline') }}</UiButton>
            <UiButton v-else-if="review.length" form="outreach-form" type="submit" :disabled="!confirmed || !selectedValid" :loading="busy">
              {{ t('outreach.approveSelected') }}
            </UiButton>
          </template>
          <UiButton v-else form="outreach-form" type="submit" :loading="busy"
            :variant="['remove', 'revoke', 'decline'].includes(action) ? 'danger' : 'primary'"
            :disabled="(action === 'edit' && !edit.fields) || (action === 'evidence' && !consentValid) ||
              (action === 'send' && (!confirmed || !ready || !canSend))">
            {{ action === 'edit' || action === 'evidence' ? t('common.save') :
              action === 'send' && (check?.shadowMode || check?.mailbox.source === 'sandbox') ? t('outreach.test') : t('outreach.' + action) }}
          </UiButton>
        </template>
      </template>
    </UiDialog>
  </section>
</template>

<style scoped>
label:not(.flex) { display: grid; gap: .35rem; }
textarea, select {
  display: block;
  width: 100%;
  min-width: 0;
  border: 1px solid var(--gs-border-control);
  border-radius: .5rem;
  padding: .55rem .7rem;
  background: var(--gs-bg-surface);
  color: inherit;
}
input[type="checkbox"] { accent-color: var(--gs-cta-bg); }
.warn { padding: .75rem 1rem; border: 1px solid var(--gs-border-subtle); background: var(--gs-bg-surface-subtle); color: var(--gs-ink-primary); border-radius: .5rem; }
.hint { color: var(--gs-ink-secondary); font-size: .8125rem; line-height: 1.5; }
</style>
