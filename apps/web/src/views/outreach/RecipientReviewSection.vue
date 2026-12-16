<script lang="ts" setup>
import type {
  RecipientReviewDecisionResult,
  RecipientReviewDetail,
  RecipientReviewKind,
  RecipientReviewLegacyAction,
  RecipientReviewListStatus,
  RecipientReviewOriginal,
  RecipientReviewSignal,
  RecipientReviewSignalSource,
  RecipientReviewStatus,
  RecipientReviewSummary,
} from '#/api/outreach-recipient-review';

import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

import { formatDateTime } from '@gain-saas/shared';
import { Alert, Button, Input, Skeleton, Space, Table } from 'ant-design-vue';

import { failureText } from '#/api/gainos';
import {
  extractApiErrorCode,
  extractHttpStatus,
  outreachRecipientReviewApi,
} from '#/api/outreach-recipient-review';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsDrawer from '#/components/gainos/ui/gs-drawer.vue';
import GsEmpty from '#/components/gainos/ui/gs-empty.vue';
import GsSegmented from '#/components/gainos/ui/gs-segmented.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import { newAttemptId } from '#/utils/attempt-id';

import { buildExcerptSegments, isolatedEmailDocument } from './isolated-email';

defineOptions({ name: 'RecipientReviewSection' });

const emit = defineEmits<{
  'reviews-loaded': [byReplyId: Map<string, RecipientReviewSummary>];
}>();

const { isAdmin, loaded: accessLoaded, role, ensureLoaded } = useWorkspaceAccess();

// ── 列表状态（全部驻留内存，不写入浏览器持久化存储） ─────────────────────────
const statusFilter = ref<RecipientReviewListStatus>('PENDING');
const items = ref<RecipientReviewSummary[]>([]);
const pendingItemsCache = ref<RecipientReviewSummary[]>([]);
const pendingHasMore = ref(false);
const nextCursor = ref<string | null>(null);
const pendingCount = ref(0);
const pilot = ref<boolean | null>(null);
const sectionWasShown = ref(false);
const permissionLost = ref(false);

const loading = ref(false);
const loadingMore = ref(false);
const listError = ref<string | null>(null);

let listSeq = 0;
let pendingCacheSeq = 0;

// ── 详情抽屉与原邮件状态（关闭/卸载/权限变化时立即清空） ─────────────────────
const drawerOpen = ref(false);
const activeSummary = ref<RecipientReviewSummary | null>(null);
const detail = ref<RecipientReviewDetail | null>(null);
const detailLoading = ref(false);
const detailError = ref<string | null>(null);
const detailNotFound = ref(false);

const original = ref<RecipientReviewOriginal | null>(null);
const originalLoading = ref(false);
const originalError = ref<string | null>(null);
const originalFetchFailed = ref(false);

let drawerSeq = 0;
let originalSeq = 0;

// ── 管理员单条裁决状态（携带幂等 commandId） ─────────────────────────────────
const selectedDecision = ref<'confirm' | 'dismiss' | null>(null);
const decisionNote = ref('');
const releaseReason = ref('');
const submitting = ref(false);
const decisionError = ref<{
  code?: string;
  message: string;
  recoverable?: 'refresh' | 'retry';
} | null>(null);
const decisionResult = ref<RecipientReviewDecisionResult | null>(null);
const pendingCommand = ref<{
  commandId: string;
  decision: 'confirm' | 'dismiss';
  note: string;
  reviewId: string;
} | null>(null);

const KNOWN_SIGNAL_IDS = new Set([
  'refusal.unsubscribe',
  'refusal.remove',
  'refusal.stop_contact',
  'refusal.advice_conflict',
  'refusal.advice_timeout',
  'refusal.temporary_pause',
  'conflict.buyer_request',
  'refusal.decline',
  'refusal.company',
  'personal.suppressed',
  'personal.refused',
  'refusal.erase_data',
  'report.spam',
  'report.legal',
  'report.consent_origin',
  'legacy.negative',
  'explicit.unverified_sender',
  'explicit.subject_only',
  'auto.with_refusal',
]);

const sectionVisible = computed(() => {
  if (permissionLost.value) return true;
  if (!isAdmin.value) return false;
  if (pilot.value === true) return true;
  if (pendingCount.value > 0 || items.value.length > 0) return true;
  return sectionWasShown.value;
});

const effectiveReview = computed<RecipientReviewDetail | RecipientReviewSummary | null>(
  () => detail.value ?? activeSummary.value,
);

function normalizeEmail(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function otherPendingForRecipient(
  recipientEmail: string | null | undefined,
  excludeId?: string,
): RecipientReviewSummary[] {
  const target = normalizeEmail(recipientEmail);
  if (!target) return [];
  const byId = new Map<string, RecipientReviewSummary>();
  for (const row of pendingItemsCache.value) {
    if (row.status === 'PENDING') byId.set(row.id, row);
  }
  for (const row of items.value) {
    if (row.status === 'PENDING') byId.set(row.id, row);
  }
  const result: RecipientReviewSummary[] = [];
  for (const row of byId.values()) {
    if (excludeId && row.id === excludeId) continue;
    if (normalizeEmail(row.recipientEmail) === target) {
      result.push(row);
    }
  }
  return result;
}

const drawerOtherPending = computed<RecipientReviewSummary[]>(() => {
  const current = effectiveReview.value;
  if (!current) return [];
  return otherPendingForRecipient(current.recipientEmail, current.id);
});

const isolatedHtml = computed(() =>
  original.value?.format === 'html' && original.value.body
    ? isolatedEmailDocument(original.value.body)
    : '',
);

const excerptSegments = computed(() => {
  const text = detail.value?.excerpt;
  if (!text) return [];
  return buildExcerptSegments(text, detail.value?.signals ?? []);
});

const isPending = computed(() => effectiveReview.value?.status === 'PENDING');

const isOriginalUnavailable = computed(
  () =>
    effectiveReview.value?.originalAvailable === false ||
    original.value?.format === 'unavailable',
);

const canDecideNow = computed(
  () =>
    isPending.value &&
    isAdmin.value &&
    !permissionLost.value &&
    !detailLoading.value &&
    !detailError.value &&
    !originalLoading.value &&
    !detailNotFound.value,
);

const canDismiss = computed(
  () =>
    canDecideNow.value &&
    !isOriginalUnavailable.value &&
    !originalFetchFailed.value &&
    Boolean(original.value),
);

const canConfirm = computed(() => canDismiss.value);

const statusOptions = computed(() => [
  { count: pendingCount.value, label: $t('gainos.recipientReview.tabs.PENDING'), value: 'PENDING' },
  { label: $t('gainos.recipientReview.tabs.CONFIRMED'), value: 'CONFIRMED' },
  { label: $t('gainos.recipientReview.tabs.DISMISSED'), value: 'DISMISSED' },
  { label: $t('gainos.recipientReview.tabs.ALL'), value: 'ALL' },
]);

const columns = computed(() => [
  { key: 'status', title: $t('gainos.recipientReview.colStatus'), width: 120 },
  { key: 'recipientEmail', title: $t('gainos.recipientReview.colRecipient'), width: 250 },
  { key: 'kind', title: $t('gainos.recipientReview.colKind'), width: 150 },
  { key: 'subject', title: $t('gainos.recipientReview.colSubject') },
  { key: 'receivedAt', title: $t('gainos.recipientReview.colReceivedAt'), width: 165 },
  { key: 'action', title: $t('gainos.recipientReview.colAction'), width: 140 },
]);

function statusTone(status: RecipientReviewStatus): 'danger' | 'neutral' | 'warning' {
  if (status === 'PENDING') return 'warning';
  if (status === 'CONFIRMED') return 'danger';
  return 'neutral';
}

function statusLabel(status: RecipientReviewStatus): string {
  return $t(`gainos.recipientReview.status.${status}`);
}

function kindTone(kind: RecipientReviewKind): 'danger' | 'warning' {
  return kind === 'REPORT' ? 'danger' : 'warning';
}

function kindLabel(kind: RecipientReviewKind): string {
  return $t(`gainos.recipientReview.kind.${kind}`);
}

function sourceLabel(source: 'imap' | 'manual'): string {
  return $t(`gainos.recipientReview.source.${source}`);
}

function legacyActionLabel(action: RecipientReviewLegacyAction): string {
  return $t(`gainos.recipientReview.legacyAction.${action}`);
}

function signalSourceLabel(source: RecipientReviewSignalSource): string {
  return $t(`gainos.recipientReview.signalSource.${source}`);
}

function signalLabel(signal: RecipientReviewSignal): string {
  if (KNOWN_SIGNAL_IDS.has(signal.id)) {
    const key = `gainos.recipientReview.signals.${signal.id.replaceAll('.', '_')}`;
    const translated = $t(key);
    if (translated && translated !== key) return translated;
  }
  return $t('gainos.recipientReview.signals.unknown');
}

function fmtTime(ts?: string | null): string {
  return formatDateTime(ts) || '—';
}

function shortActor(id: string | null | undefined): string {
  if (!id) return '—';
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id)
    ? $t('gainos.suppression.actor.memberShort', { id: id.slice(0, 8) })
    : id;
}

function emitReplyIndex(): void {
  const map = new Map<string, RecipientReviewSummary>();
  if (!sectionVisible.value || permissionLost.value) {
    emit('reviews-loaded', map);
    return;
  }
  for (const row of items.value) {
    if (row.origin?.replyId && !map.has(row.origin.replyId)) {
      map.set(row.origin.replyId, row);
    }
  }
  for (const row of pendingItemsCache.value) {
    if (row.origin?.replyId) {
      map.set(row.origin.replyId, row);
    }
  }
  emit('reviews-loaded', map);
}

function clearDrawerMemory(): void {
  releaseReason.value = '';
  drawerSeq += 1;
  originalSeq += 1;
  activeSummary.value = null;
  detail.value = null;
  detailLoading.value = false;
  detailError.value = null;
  detailNotFound.value = false;
  original.value = null;
  originalLoading.value = false;
  originalError.value = null;
  originalFetchFailed.value = false;
  selectedDecision.value = null;
  decisionNote.value = '';
  decisionError.value = null;
  decisionResult.value = null;
  pendingCommand.value = null;
}

function clearAllSensitiveMemory(): void {
  listSeq += 1;
  pendingCacheSeq += 1;
  items.value = [];
  pendingItemsCache.value = [];
  nextCursor.value = null;
  pendingHasMore.value = false;
  clearDrawerMemory();
  emit('reviews-loaded', new Map());
}

function handlePermissionLost(triggerAccessSync = true): void {
  permissionLost.value = true;
  items.value = [];
  pendingItemsCache.value = [];
  nextCursor.value = null;
  original.value = null;
  if (detail.value) {
    detail.value = { ...detail.value, excerpt: null };
  }
  selectedDecision.value = null;
  pendingCommand.value = null;
  emit('reviews-loaded', new Map());
  if (triggerAccessSync) {
    void ensureLoaded(true);
  }
}

async function refreshPendingCache(): Promise<void> {
  if (!isAdmin.value || permissionLost.value) return;
  const seq = ++pendingCacheSeq;
  try {
    const res = await outreachRecipientReviewApi.list(
      { limit: 100, status: 'PENDING' },
      { silentErrorToast: true },
    );
    if (seq !== pendingCacheSeq) return;
    pendingItemsCache.value = Array.isArray(res.items) ? res.items : [];
    pendingCount.value = typeof res.pendingCount === 'number' ? res.pendingCount : 0;
    pendingHasMore.value = Boolean(res.nextCursor);
    if (typeof res.pilot === 'boolean') pilot.value = res.pilot;
    emitReplyIndex();
  } catch (err) {
    if (seq !== pendingCacheSeq) return;
    const code = extractApiErrorCode(err);
    const status = extractHttpStatus(err);
    if (status === 403 || code === 'ADMIN_REQUIRED') {
      handlePermissionLost();
    }
  }
}

async function loadList(options: { append?: boolean; initial?: boolean } = {}): Promise<void> {
  await ensureLoaded();
  if (!isAdmin.value) {
    clearAllSensitiveMemory();
    return;
  }
  if (options.append && !nextCursor.value) return;

  const seq = ++listSeq;
  if (options.append) {
    loadingMore.value = true;
  } else {
    loading.value = true;
    listError.value = null;
  }

  try {
    const res = await outreachRecipientReviewApi.list(
      {
        cursor: options.append ? (nextCursor.value ?? undefined) : undefined,
        limit: 50,
        status: statusFilter.value,
      },
      { silentErrorToast: true },
    );
    if (seq !== listSeq) return;

    permissionLost.value = false;
    pilot.value = Boolean(res.pilot);
    pendingCount.value = typeof res.pendingCount === 'number' ? res.pendingCount : 0;
    const incoming = Array.isArray(res.items) ? res.items : [];

    if (options.append) {
      const seen = new Set(items.value.map((x) => x.id));
      items.value = [...items.value, ...incoming.filter((x) => !seen.has(x.id))];
    } else {
      items.value = incoming;
    }
    nextCursor.value = res.nextCursor ?? null;

    if (statusFilter.value === 'PENDING') {
      pendingItemsCache.value = [...items.value];
      pendingHasMore.value = Boolean(nextCursor.value);
    }

    if (pilot.value || pendingCount.value > 0 || items.value.length > 0) {
      sectionWasShown.value = true;
    }
    emitReplyIndex();
  } catch (err) {
    if (seq !== listSeq) return;
    const code = extractApiErrorCode(err);
    const status = extractHttpStatus(err);
    if (status === 403 || code === 'ADMIN_REQUIRED') {
      if (options.initial && !sectionWasShown.value) {
        // 初次静默探活时角色已变化：同步权限状态，不在非管理员视图制造噪音。
        clearAllSensitiveMemory();
        void ensureLoaded(true);
        return;
      }
      handlePermissionLost();
      listError.value = $t('gainos.recipientReview.errors.adminRequired');
      return;
    }
    if (!options.initial || sectionWasShown.value) {
      listError.value = failureText(err).title;
    }
  } finally {
    if (seq === listSeq) {
      loading.value = false;
      loadingMore.value = false;
    }
  }
}

async function fetchOriginal(id: string): Promise<void> {
  const seq = ++originalSeq;
  originalLoading.value = true;
  originalError.value = null;
  originalFetchFailed.value = false;
  original.value = null;
  try {
    const body = await outreachRecipientReviewApi.original(id, { silentErrorToast: true });
    if (seq !== originalSeq || !drawerOpen.value) return;
    original.value = body;
  } catch (err) {
    if (seq !== originalSeq || !drawerOpen.value) return;
    const code = extractApiErrorCode(err);
    const status = extractHttpStatus(err);
    if (status === 403 || code === 'ADMIN_REQUIRED') {
      handlePermissionLost();
      originalError.value = $t('gainos.recipientReview.errors.adminRequired');
      return;
    }
    if (status === 404 || code === 'NOT_FOUND') {
      detailNotFound.value = true;
      originalError.value = $t('gainos.recipientReview.errors.notFound');
      return;
    }
    originalFetchFailed.value = true;
    originalError.value = failureText(err).title || $t('gainos.recipientReview.originalLoadFailed');
  } finally {
    if (seq === originalSeq) {
      originalLoading.value = false;
    }
  }
}

async function fetchDetail(id: string): Promise<void> {
  const seq = ++drawerSeq;
  detailLoading.value = true;
  detailError.value = null;
  detailNotFound.value = false;
  try {
    const res = await outreachRecipientReviewApi.detail(id, { silentErrorToast: true });
    if (seq !== drawerSeq || !drawerOpen.value) return;
    detail.value = res;
    activeSummary.value = res;
    if (res.status !== 'PENDING') {
      selectedDecision.value = null;
      pendingCommand.value = null;
    }
  } catch (err) {
    if (seq !== drawerSeq || !drawerOpen.value) return;
    const code = extractApiErrorCode(err);
    const status = extractHttpStatus(err);
    if (status === 403 || code === 'ADMIN_REQUIRED') {
      handlePermissionLost();
      detailError.value = $t('gainos.recipientReview.errors.adminRequired');
      return;
    }
    if (status === 404 || code === 'NOT_FOUND') {
      detailNotFound.value = true;
      detailError.value = $t('gainos.recipientReview.errors.notFound');
      return;
    }
    detailError.value = failureText(err).title;
  } finally {
    if (seq === drawerSeq) {
      detailLoading.value = false;
    }
  }
}

async function openReview(summary: RecipientReviewSummary): Promise<void> {
  clearDrawerMemory();
  activeSummary.value = summary;
  drawerOpen.value = true;
  await Promise.all([fetchDetail(summary.id), fetchOriginal(summary.id)]);
}

function openByReplyId(replyId: string): void {
  const target =
    pendingItemsCache.value.find((item) => item.origin?.replyId === replyId) ??
    items.value.find((item) => item.origin?.replyId === replyId);
  if (target) {
    void openReview(target);
  }
}

function chooseDecision(decision: 'confirm' | 'dismiss'): void {
  if (decision === 'dismiss' && !canDismiss.value) return;
  if (decision === 'confirm' && !canConfirm.value) return;
  if (selectedDecision.value !== decision) {
    selectedDecision.value = decision;
    decisionError.value = null;
    pendingCommand.value = null;
  }
}

function cancelChoice(): void {
  selectedDecision.value = null;
  decisionNote.value = '';
  decisionError.value = null;
  pendingCommand.value = null;
}

watch(decisionNote, (next) => {
  if (pendingCommand.value && pendingCommand.value.note !== next.trim()) {
    pendingCommand.value = null;
  }
});

async function releaseCompany(): Promise<void> {
  const current = detail.value;
  if (!current?.companyScope || current.status !== 'CONFIRMED' || current.companyReleasedAt ||
      !isAdmin.value || permissionLost.value || submitting.value || !releaseReason.value.trim()) return;
  submitting.value = true;
  decisionError.value = null;
  try {
    await outreachRecipientReviewApi.releaseCompany(current.id, releaseReason.value.trim());
    if (detail.value?.id !== current.id) return;
    releaseReason.value = '';
    await Promise.all([fetchDetail(current.id), loadList()]);
  } catch (error) {
    if (detail.value?.id !== current.id) return;
    if (extractHttpStatus(error) === 403) handlePermissionLost();
    else decisionError.value = { message: failureText(error).title, recoverable: 'refresh' };
  } finally {
    submitting.value = false;
  }
}

async function submitDecision(): Promise<void> {
  const current = effectiveReview.value;
  const decision = selectedDecision.value;
  if (!current || !decision || submitting.value) return;
  if (decision === 'dismiss' && !canDismiss.value) return;
  if (decision === 'confirm' && !canConfirm.value) return;

  const trimmedNote = decisionNote.value.trim();
  const samePending =
    pendingCommand.value &&
    pendingCommand.value.reviewId === current.id &&
    pendingCommand.value.decision === decision &&
    pendingCommand.value.note === trimmedNote;

  const commandId = samePending ? pendingCommand.value!.commandId : newAttemptId();
  pendingCommand.value = {
    commandId,
    decision,
    note: trimmedNote,
    reviewId: current.id,
  };

  submitting.value = true;
  decisionError.value = null;

  try {
    const result = await outreachRecipientReviewApi.decide(
      current.id,
      {
        commandId,
        decision,
        ...(current.personalRefused && current.companyReleasedAt ? { personalOnly: true as const } : {}),
        ...(trimmedNote ? { note: trimmedNote } : {}),
      },
      { silentErrorToast: true },
    );

    pendingCommand.value = null;
    selectedDecision.value = null;
    decisionNote.value = '';
    if (result.status === 'PENDING') {
      feedback.message.success($t('gainos.recipientReview.personalRemains'));
      await Promise.all([fetchDetail(current.id), loadList()]);
      return;
    }
    decisionResult.value = result;

    if (detail.value && detail.value.id === current.id) {
      detail.value = {
        ...detail.value,
        excerpt: null,
        status: result.status,
      };
    }

    feedback.message.success(
      result.replayed
        ? $t('gainos.recipientReview.result.replayed')
        : result.status === 'CONFIRMED'
          ? $t('gainos.recipientReview.result.confirmedTitle')
          : $t('gainos.recipientReview.result.dismissedTitle'),
    );

    await Promise.all([
      fetchDetail(current.id),
      loadList(),
      statusFilter.value === 'PENDING' ? Promise.resolve() : refreshPendingCache(),
    ]);
  } catch (err) {
    const code = extractApiErrorCode(err);
    const status = extractHttpStatus(err);

    if (status === 403 || code === 'ADMIN_REQUIRED') {
      pendingCommand.value = null;
      handlePermissionLost();
      decisionError.value = {
        code: 'ADMIN_REQUIRED',
        message: $t('gainos.recipientReview.errors.adminRequired'),
      };
      return;
    }

    if (code === 'RECIPIENT_REVIEW_ALREADY_DECIDED') {
      pendingCommand.value = null;
      decisionError.value = {
        code,
        message: $t('gainos.recipientReview.errors.alreadyDecided'),
        recoverable: 'refresh',
      };
      await Promise.all([
        fetchDetail(current.id),
        loadList(),
        statusFilter.value === 'PENDING' ? Promise.resolve() : refreshPendingCache(),
      ]);
      return;
    }

    if (code === 'RECIPIENT_REVIEW_ORIGINAL_UNAVAILABLE') {
      pendingCommand.value = null;
      selectedDecision.value = null;
      if (detail.value && detail.value.id === current.id) {
        detail.value = { ...detail.value, excerpt: null, originalAvailable: false };
      }
      decisionError.value = {
        code,
        message: $t('gainos.recipientReview.errors.originalUnavailable'),
        recoverable: 'refresh',
      };
      await Promise.all([fetchDetail(current.id), fetchOriginal(current.id)]);
      return;
    }

    if (code === 'RECIPIENT_REVIEW_COMMAND_CONFLICT') {
      pendingCommand.value = null;
      decisionError.value = {
        code,
        message: $t('gainos.recipientReview.errors.commandConflict'),
        recoverable: 'refresh',
      };
      return;
    }

    if (status === 404 || code === 'NOT_FOUND') {
      pendingCommand.value = null;
      detailNotFound.value = true;
      decisionError.value = {
        code: 'NOT_FOUND',
        message: $t('gainos.recipientReview.errors.notFound'),
      };
      void loadList();
      return;
    }

    if (status === 400 || code === 'VALIDATION_ERROR') {
      pendingCommand.value = null;
      decisionError.value = {
        code: code ?? 'VALIDATION_ERROR',
        message: failureText(err).title,
      };
      return;
    }

    // 断网 / 超时 / 5xx：保留同一个 commandId，允许管理员直接幂等重试。
    decisionError.value = {
      code,
      message: failureText(err).title,
      recoverable: 'retry',
    };
  } finally {
    submitting.value = false;
  }
}

async function refreshDrawerAndList(): Promise<void> {
  const id = effectiveReview.value?.id;
  decisionError.value = null;
  pendingCommand.value = null;
  await Promise.all([
    id ? fetchDetail(id) : Promise.resolve(),
    id ? fetchOriginal(id) : Promise.resolve(),
    loadList(),
    statusFilter.value === 'PENDING' ? Promise.resolve() : refreshPendingCache(),
  ]);
}

function onDrawerClose(): void {
  drawerOpen.value = false;
  clearDrawerMemory();
}

watch(drawerOpen, (open) => {
  if (!open) {
    clearDrawerMemory();
  }
});

watch(statusFilter, () => {
  if (isAdmin.value && !permissionLost.value) {
    void loadList();
  }
});

watch(
  [accessLoaded, isAdmin, role],
  ([loaded, admin]) => {
    if (!loaded) return;
    if (!admin) {
      if (sectionWasShown.value) {
        permissionLost.value = true;
      }
      clearAllSensitiveMemory();
    } else if (pilot.value === null && !loading.value) {
      void loadList({ initial: true });
    }
  },
);

onMounted(() => {
  void loadList({ initial: true });
});

onUnmounted(() => {
  clearAllSensitiveMemory();
});

defineExpose({
  openByReplyId,
  refresh: () => loadList(),
});
</script>

<template>
  <GsCard v-if="sectionVisible" data-gs="recipient-review-section">
    <template #title>
      <Space :size="8" align="center" wrap>
        <span>{{ $t('gainos.recipientReview.title') }}</span>
        <GsTag
          :tone="pendingCount > 0 ? 'warning' : 'neutral'"
          data-gs="recipient-review-pending-badge"
        >
          {{ $t('gainos.recipientReview.pendingBadge', { count: pendingCount }) }}
        </GsTag>
      </Space>
    </template>
    <template #extra>
      <Button
        :disabled="permissionLost"
        :loading="loading"
        data-gs="recipient-review-refresh"
        size="small"
        @click="loadList()"
      >
        {{ $t('gainos.common.refresh') }}
      </Button>
    </template>

    <div class="grid gap-3">
      <p class="m-0 text-xs text-[var(--gs-fg-muted)]" data-gs="recipient-review-subtitle">
        {{ $t('gainos.recipientReview.subtitle') }}
      </p>

      <Alert
        v-if="permissionLost"
        :description="$t('gainos.recipientReview.permissionLostDesc')"
        :message="$t('gainos.recipientReview.permissionLostTitle')"
        data-gs="recipient-review-permission-lost"
        role="alert"
        show-icon
        type="error"
      />

      <Alert
        v-else-if="pilot === false"
        :message="$t('gainos.recipientReview.nonPilotBanner')"
        data-gs="recipient-review-non-pilot-banner"
        role="status"
        show-icon
        type="info"
      />

      <Alert
        v-if="listError && !permissionLost"
        :message="listError"
        data-gs="recipient-review-list-error"
        role="alert"
        show-icon
        type="error"
      />

      <div
        v-if="!permissionLost"
        class="flex flex-wrap items-center justify-between gap-2"
        data-gs="recipient-review-toolbar"
      >
        <GsSegmented
          v-model="statusFilter"
          :ariaLabel="$t('gainos.recipientReview.filterAriaLabel')"
          :options="statusOptions"
          data-gs="recipient-review-status-tabs"
        />
      </div>

      <Skeleton v-if="loading && items.length === 0 && !permissionLost" :paragraph="{ rows: 3 }" active />

      <GsEmpty
        v-else-if="!permissionLost && !listError && items.length === 0"
        :description="$t(`gainos.recipientReview.empty.${statusFilter}`)"
        compact
        data-gs="recipient-review-empty"
      />

      <template v-else-if="!permissionLost && items.length > 0">
        <Table
          :columns="columns"
          :data-source="items"
          :loading="loading"
          :pagination="false"
          :scroll="{ x: 760 }"
          data-gs="recipient-review-table"
          row-key="id"
          size="middle"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'status'">
              <GsTag :tone="statusTone((record as RecipientReviewSummary).status)">
                {{ statusLabel((record as RecipientReviewSummary).status) }}
              </GsTag>
            </template>

            <template v-else-if="column.key === 'recipientEmail'">
              <div class="grid gap-1">
                <span class="font-medium text-[var(--gs-fg)]">
                  {{ (record as RecipientReviewSummary).recipientEmail || $t('gainos.recipientReview.addressUnavailable') }}
                </span>
                <Space :size="4" wrap>
                  <GsTag
                    v-if="
                      (record as RecipientReviewSummary).status === 'PENDING' &&
                      otherPendingForRecipient(
                        (record as RecipientReviewSummary).recipientEmail,
                        (record as RecipientReviewSummary).id,
                      ).length > 0
                    "
                    data-gs="recipient-review-multi-badge"
                    tone="warning"
                  >
                    {{
                      $t('gainos.recipientReview.badgeMultiPending', {
                        count: otherPendingForRecipient(
                          (record as RecipientReviewSummary).recipientEmail,
                          (record as RecipientReviewSummary).id,
                        ).length,
                      })
                    }}
                  </GsTag>
                  <GsTag
                    v-if="!(record as RecipientReviewSummary).senderVerified"
                    data-gs="recipient-review-unverified-badge"
                    tone="warning"
                  >
                    {{ $t('gainos.recipientReview.badgeUnverifiedSender') }}
                  </GsTag>
                  <GsTag
                    v-if="!(record as RecipientReviewSummary).originalAvailable"
                    tone="danger"
                  >
                    {{ $t('gainos.recipientReview.badgeOriginalUnavailable') }}
                  </GsTag>
                </Space>
              </div>
            </template>

            <template v-else-if="column.key === 'kind'">
              <GsTag :tone="kindTone((record as RecipientReviewSummary).kind)">
                {{ (record as RecipientReviewSummary).personalRefused && (record as RecipientReviewSummary).status === 'PENDING'
                  ? $t('gainos.recipientReview.signals.personal_refused') : kindLabel((record as RecipientReviewSummary).kind) }}
              </GsTag>
            </template>

            <template v-else-if="column.key === 'subject'">
              <div class="grid gap-1">
                <span class="text-[var(--gs-fg)]">
                  {{ (record as RecipientReviewSummary).subject || $t('gainos.replies.noSubject') }}
                </span>
                <Space :size="4" wrap>
                  <GsTag
                    v-for="(sig, idx) in (record as RecipientReviewSummary).signals.slice(0, 3)"
                    :key="`${sig.id}-${idx}`"
                    tone="neutral"
                  >
                    {{ signalLabel(sig) }}
                  </GsTag>
                  <GsTag v-if="(record as RecipientReviewSummary).subjectOnly" tone="info">
                    {{ $t('gainos.recipientReview.badgeSubjectOnly') }}
                  </GsTag>
                  <GsTag v-if="(record as RecipientReviewSummary).automatic" tone="info">
                    {{ $t('gainos.recipientReview.badgeAutomatic') }}
                  </GsTag>
                  <GsTag v-if="(record as RecipientReviewSummary).longReply" tone="info">
                    {{ $t('gainos.recipientReview.badgeLongReply') }}
                  </GsTag>
                </Space>
              </div>
            </template>

            <template v-else-if="column.key === 'receivedAt'">
              <div class="grid gap-0.5 text-xs">
                <span>{{ fmtTime((record as RecipientReviewSummary).receivedAt) }}</span>
                <span class="text-[var(--gs-fg-subtle)]">
                  {{ sourceLabel((record as RecipientReviewSummary).origin.source) }}
                </span>
              </div>
            </template>

            <template v-else-if="column.key === 'action'">
              <Button
                :data-gs="`recipient-review-open-${(record as RecipientReviewSummary).id}`"
                :type="(record as RecipientReviewSummary).status === 'PENDING' ? 'primary' : 'default'"
                size="small"
                @click="openReview(record as RecipientReviewSummary)"
              >
                {{
                  (record as RecipientReviewSummary).status === 'PENDING'
                    ? $t('gainos.recipientReview.actionInspect')
                    : $t('gainos.recipientReview.actionViewDetail')
                }}
              </Button>
            </template>
          </template>
        </Table>

        <div v-if="nextCursor" class="flex justify-center pt-1">
          <Button
            :loading="loadingMore"
            data-gs="recipient-review-load-more"
            @click="loadList({ append: true })"
          >
            {{ $t('gainos.recipientReview.loadMore') }}
          </Button>
        </div>
      </template>
    </div>

    <GsDrawer
      v-model:open="drawerOpen"
      :subtitle="$t('gainos.recipientReview.drawerSubtitle')"
      :title="effectiveReview?.subject || $t('gainos.recipientReview.drawerTitle')"
      destroy-on-close
      width="min(760px, 100vw)"
      @close="onDrawerClose"
    >
      <Alert
        v-if="permissionLost"
        :description="$t('gainos.recipientReview.permissionLostDesc')"
        :message="$t('gainos.recipientReview.permissionLostTitle')"
        data-gs="recipient-review-drawer-permission-lost"
        role="alert"
        show-icon
        type="error"
      />

      <div
        v-if="effectiveReview && !permissionLost"
        class="grid min-w-0 grid-cols-1 gap-4"
        data-gs="recipient-review-drawer-body"
      >
        <!-- 顶部状态与元信息 -->
        <div class="flex flex-wrap items-center gap-2">
          <GsTag :tone="statusTone(effectiveReview.status)" data-gs="recipient-review-drawer-status">
            {{ statusLabel(effectiveReview.status) }}
          </GsTag>
          <GsTag :tone="kindTone(effectiveReview.kind)">
            {{ effectiveReview.personalRefused && isPending ? $t('gainos.recipientReview.signals.personal_refused') : kindLabel(effectiveReview.kind) }}
          </GsTag>
          <GsTag v-if="effectiveReview.companyScope" tone="info">
            {{ $t('gainos.recipientReview.signals.refusal_company') }}
          </GsTag>
          <GsTag v-if="effectiveReview.subjectOnly" tone="info">
            {{ $t('gainos.recipientReview.badgeSubjectOnly') }}
          </GsTag>
          <GsTag v-if="effectiveReview.automatic" tone="info">
            {{ $t('gainos.recipientReview.badgeAutomatic') }}
          </GsTag>
          <GsTag v-if="effectiveReview.longReply" tone="info">
            {{ $t('gainos.recipientReview.badgeLongReply') }}
          </GsTag>
        </div>

        <Alert
          v-if="detailError && !permissionLost"
          :message="detailError"
          data-gs="recipient-review-detail-error"
          role="alert"
          show-icon
          type="error"
        >
          <template v-if="!detailNotFound" #action>
            <Button size="small" @click="fetchDetail(effectiveReview.id)">
              {{ $t('gainos.common.retry') }}
            </Button>
          </template>
        </Alert>

        <!-- 风险提示区：未核验发件人、同地址同时多件、原邮件不可用 -->
        <Alert
          v-if="!effectiveReview.senderVerified"
          :description="$t('gainos.recipientReview.warnUnverifiedSenderDesc')"
          :message="$t('gainos.recipientReview.warnUnverifiedSenderTitle')"
          data-gs="recipient-review-warn-unverified"
          role="alert"
          show-icon
          type="warning"
        />

        <Alert
          v-if="drawerOtherPending.length > 0"
          :message="$t('gainos.recipientReview.warnMultiPendingTitle', { count: drawerOtherPending.length })"
          data-gs="recipient-review-warn-multi"
          role="alert"
          show-icon
          type="warning"
        >
          <template #description>
            <div class="grid gap-2">
              <p class="m-0">
                {{ $t('gainos.recipientReview.warnMultiPendingDesc', { count: drawerOtherPending.length }) }}
              </p>
              <Space :size="6" wrap>
                <Button
                  v-for="sibling in drawerOtherPending"
                  :key="sibling.id"
                  :data-gs="`recipient-review-jump-${sibling.id}`"
                  size="small"
                  @click="openReview(sibling)"
                >
                  {{
                    $t('gainos.recipientReview.warnMultiPendingJump', {
                      subject: sibling.subject || $t('gainos.replies.noSubject'),
                    })
                  }}
                </Button>
              </Space>
            </div>
          </template>
        </Alert>

        <Alert
          v-if="isPending && pendingHasMore && drawerOtherPending.length === 0"
          :message="$t('gainos.recipientReview.warnMorePagesHint')"
          role="status"
          show-icon
          type="info"
        />

        <Alert
          v-if="isOriginalUnavailable"
          :description="$t('gainos.recipientReview.warnOriginalUnavailableDesc')"
          :message="$t('gainos.recipientReview.warnOriginalUnavailableTitle')"
          data-gs="recipient-review-warn-unavailable"
          role="alert"
          show-icon
          type="warning"
        />

        <!-- 核心元数据 -->
        <div
          class="grid gap-2 rounded-[10px] border border-[var(--gs-divider)] bg-[var(--gs-surface-2)] p-3 text-xs @min-[520px]:grid-cols-2"
          data-gs="recipient-review-meta"
        >
          <div class="grid gap-0.5">
            <span class="text-[var(--gs-fg-subtle)]">{{ $t('gainos.recipientReview.metaRecipient') }}</span>
            <strong class="break-all text-sm text-[var(--gs-fg)]">
              {{ effectiveReview.recipientEmail || $t('gainos.recipientReview.addressUnavailable') }}
            </strong>
          </div>
          <div class="grid gap-0.5">
            <span class="text-[var(--gs-fg-subtle)]">{{ $t('gainos.recipientReview.metaCompany') }}</span>
            <span class="text-[var(--gs-fg)]">{{ effectiveReview.origin.companyName || '—' }}</span>
          </div>
          <div class="grid gap-0.5">
            <span class="text-[var(--gs-fg-subtle)]">{{ $t('gainos.recipientReview.metaSource') }}</span>
            <span class="text-[var(--gs-fg)]">{{ sourceLabel(effectiveReview.origin.source) }}</span>
          </div>
          <div class="grid gap-0.5">
            <span class="text-[var(--gs-fg-subtle)]">{{ $t('gainos.recipientReview.metaReceivedAt') }}</span>
            <span class="text-[var(--gs-fg)]">{{ fmtTime(effectiveReview.receivedAt) }}</span>
          </div>
          <div class="grid gap-0.5">
            <span class="text-[var(--gs-fg-subtle)]">{{ $t('gainos.recipientReview.metaCreatedAt') }}</span>
            <span class="text-[var(--gs-fg)]">{{ fmtTime(effectiveReview.createdAt) }}</span>
          </div>
          <div class="grid gap-0.5">
            <span class="text-[var(--gs-fg-subtle)]">{{ $t('gainos.recipientReview.metaLegacyRef') }}</span>
            <span class="text-[var(--gs-fg)]">{{ legacyActionLabel(effectiveReview.legacyAction) }}</span>
            <span class="text-[var(--gs-fg-subtle)]">{{ $t('gainos.recipientReview.metaLegacyNote') }}</span>
          </div>
        </div>

        <!-- 命中信号列表 -->
        <section v-if="effectiveReview.signals.length > 0" class="grid gap-2" data-gs="recipient-review-signals">
          <h3 class="m-0 text-sm font-semibold text-[var(--gs-fg)]">
            {{ $t('gainos.recipientReview.signalsHeading') }}
          </h3>
          <ul class="m-0 grid list-none gap-1.5 p-0">
            <li
              v-for="(sig, idx) in effectiveReview.signals"
              :key="`${sig.id}-${idx}`"
              class="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--gs-divider)] bg-[var(--gs-surface)] px-3 py-1.5 text-xs"
            >
              <GsTag tone="neutral">{{ signalSourceLabel(sig.source) }}</GsTag>
              <span class="text-[var(--gs-fg)]">{{ signalLabel(sig) }}</span>
            </li>
          </ul>
        </section>

        <!-- 安全隔离查看原邮件（复用现有保护路径与沙箱规则） -->
        <section class="grid gap-2" data-gs="recipient-review-original">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="m-0 text-sm font-semibold text-[var(--gs-fg)]">
              {{ $t('gainos.recipientReview.originalHeading') }}
            </h3>
            <Button
              v-if="!permissionLost && !detailNotFound"
              :loading="originalLoading"
              data-gs="recipient-review-reload-original"
              size="small"
              @click="fetchOriginal(effectiveReview.id)"
            >
              {{ $t('gainos.recipientReview.originalReload') }}
            </Button>
          </div>

          <Skeleton v-if="originalLoading" :paragraph="{ rows: 4 }" active />

          <Alert
            v-else-if="originalError"
            :message="originalError"
            data-gs="recipient-review-original-error"
            role="alert"
            show-icon
            type="error"
          />

          <template v-else-if="original">
            <Alert
              v-if="original.format === 'html'"
              :message="$t('gainos.recipientReview.originalSandboxNotice')"
              role="status"
              show-icon
              type="info"
            />
            <Alert
              v-else-if="original.format === 'excerpt'"
              :message="$t('gainos.recipientReview.originalExcerptFallback')"
              role="status"
              show-icon
              type="info"
            />
            <Alert
              v-if="original.format === 'unavailable'"
              :message="$t('gainos.recipientReview.originalUnavailableBody')"
              data-gs="recipient-review-original-unavailable-body"
              role="status"
              show-icon
              type="warning"
            />
            <iframe
              v-else-if="isolatedHtml"
              :srcdoc="isolatedHtml"
              :title="$t('gainos.recipientReview.originalHeading')"
              class="block h-[42vh] w-full rounded-lg border border-[var(--gs-divider)] bg-white"
              data-gs="recipient-review-original-iframe"
              referrerpolicy="no-referrer"
              sandbox=""
            />
            <div
              v-else
              class="max-h-[42vh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--gs-divider)] bg-[var(--gs-surface)] p-3 text-xs leading-relaxed text-[var(--gs-fg)]"
              data-gs="recipient-review-original-text"
            >
              {{ original.body }}
            </div>
          </template>
        </section>

        <!-- 去引用正文摘录（在长回复中标出 signal.at 命中区域，纯文本渲染无 v-html） -->
        <section
          v-if="detail?.excerpt"
          class="grid gap-2"
          data-gs="recipient-review-excerpt"
        >
          <h3 class="m-0 text-sm font-semibold text-[var(--gs-fg)]">
            {{ $t('gainos.recipientReview.excerptHeading') }}
          </h3>
          <Alert
            v-if="detail.excerptTruncated"
            :message="$t('gainos.recipientReview.excerptTruncated')"
            role="status"
            show-icon
            type="info"
          />
          <div
            class="max-h-[28vh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--gs-divider)] bg-[var(--gs-surface-2)] p-3 text-xs leading-relaxed text-[var(--gs-fg)]"
          >
            <template v-for="(seg, idx) in excerptSegments" :key="idx">
              <mark
                v-if="seg.highlighted"
                class="rounded bg-[#FFF3CD] px-0.5 text-[#171717]"
                data-gs="recipient-review-excerpt-highlight"
              >{{ seg.text }}</mark>
              <template v-else>{{ seg.text }}</template>
            </template>
          </div>
        </section>

        <!-- 本次裁决执行回执（含重放 / 本地停联 / 持久同步 / 同地址仍受限提示） -->
        <Alert
          v-if="decisionResult"
          :message="
            decisionResult.replayed
              ? $t('gainos.recipientReview.result.replayed')
              : decisionResult.status === 'CONFIRMED'
                ? $t('gainos.recipientReview.result.confirmedTitle')
                : $t('gainos.recipientReview.result.dismissedTitle')
          "
          :type="decisionResult.status === 'CONFIRMED' ? 'success' : 'info'"
          data-gs="recipient-review-decision-result"
          role="status"
          show-icon
        >
          <template #description>
            <ul class="m-0 grid gap-1 pl-4 text-xs">
              <template v-if="decisionResult.status === 'CONFIRMED'">
                <li v-if="decisionResult.localStop === 'written'">
                  {{ $t('gainos.recipientReview.result.localStopWritten') }}
                </li>
                <li v-else-if="decisionResult.localStop === 'existing'">
                  {{ $t('gainos.recipientReview.result.localStopExisting') }}
                </li>
                <li v-if="decisionResult.sync === 'queued'">
                  {{ $t('gainos.recipientReview.result.syncQueued') }}
                </li>
                <li v-else-if="decisionResult.sync === 'local_only'">
                  {{ $t('gainos.recipientReview.result.syncLocalOnly') }}
                </li>
                <li v-else-if="decisionResult.sync === 'skipped_invalid'">
                  {{ $t('gainos.recipientReview.result.syncSkippedInvalid') }}
                </li>
              </template>
              <template v-else>
                <li>{{ $t('gainos.recipientReview.result.dismissedReminder') }}</li>
                <li v-if="drawerOtherPending.length > 0">
                  {{
                    $t('gainos.recipientReview.result.dismissedStillHeld', {
                      count: drawerOtherPending.length,
                    })
                  }}
                </li>
              </template>
            </ul>
          </template>
        </Alert>

        <!-- 提交失败提示（含 409 已裁决 / 编号冲突 / 原信不可用 / 403 权限变更 / 网络重试） -->
        <Alert
          v-if="decisionError"
          :message="decisionError.message"
          data-gs="recipient-review-decision-error"
          role="alert"
          show-icon
          type="error"
        >
          <template v-if="decisionError.recoverable" #action>
            <Button
              v-if="decisionError.recoverable === 'retry'"
              :loading="submitting"
              data-gs="recipient-review-retry-submit"
              size="small"
              type="primary"
              @click="submitDecision"
            >
              {{ $t('gainos.recipientReview.retrySameCommand') }}
            </Button>
            <Button
              v-else-if="decisionError.recoverable === 'refresh'"
              data-gs="recipient-review-refresh-latest"
              size="small"
              @click="refreshDrawerAndList"
            >
              {{ $t('gainos.recipientReview.refreshLatest') }}
            </Button>
          </template>
        </Alert>

        <Alert v-if="effectiveReview.personalRefused && isPending" type="warning" show-icon
          :message="$t('gainos.recipientReview.signals.personal_refused')" />
        <Alert v-if="effectiveReview.personalSuppressed" type="warning" show-icon
          :message="$t('gainos.recipientReview.personalIndependent')" />
        <section v-if="(detail?.companyScope || detail?.companyReleasedAt) && detail.status === 'CONFIRMED'" class="grid gap-2">
          <Alert v-if="detail.companyReleasedAt" type="info" show-icon data-gs="recipient-review-released"
            :message="$t('gainos.recipientReview.released', { at: formatDateTime(detail.companyReleasedAt) })" />
          <template v-else>
            <p>{{ $t('gainos.recipientReview.releaseNotice') }}</p>
            <Input.TextArea v-model:value="releaseReason" :maxlength="500" :disabled="submitting"
              data-gs="recipient-review-release-reason" :placeholder="$t('gainos.recipientReview.releaseReason')" />
            <Button danger :loading="submitting" :disabled="!releaseReason.trim() || !isAdmin || permissionLost"
              data-gs="recipient-review-release-company" @click="releaseCompany">
              {{ $t('gainos.recipientReview.releaseCompany') }}
            </Button>
          </template>
        </section>

        <!-- 已裁决只读记录 -->
        <section
          v-if="!isPending"
          class="grid gap-2 rounded-[10px] border border-[var(--gs-divider)] bg-[var(--gs-surface-2)] p-3"
          data-gs="recipient-review-decided-summary"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="m-0 text-sm font-semibold text-[var(--gs-fg)]">
              {{ $t('gainos.recipientReview.decidedHeading') }}
            </h3>
            <GsTag :tone="statusTone(effectiveReview.status)">
              {{ statusLabel(effectiveReview.status) }}
            </GsTag>
          </div>
          <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
            {{ $t('gainos.recipientReview.decidedImmutable') }}
          </p>
          <div class="grid gap-2 text-xs @min-[520px]:grid-cols-2">
            <div class="grid gap-0.5">
              <span class="text-[var(--gs-fg-subtle)]">{{ $t('gainos.recipientReview.decidedAtLabel') }}</span>
              <span class="text-[var(--gs-fg)]">{{ fmtTime(effectiveReview.decidedAt) }}</span>
            </div>
            <div class="grid gap-0.5">
              <span class="text-[var(--gs-fg-subtle)]">{{ $t('gainos.recipientReview.decidedByLabel') }}</span>
              <span class="text-[var(--gs-fg)]">{{ shortActor(effectiveReview.decidedBy) }}</span>
            </div>
            <div class="grid gap-0.5 @min-[520px]:col-span-2">
              <span class="text-[var(--gs-fg-subtle)]">{{ $t('gainos.recipientReview.decidedNoteLabel') }}</span>
              <span class="text-[var(--gs-fg)]">
                {{ effectiveReview.decisionNote || $t('gainos.recipientReview.decidedNoteEmpty') }}
              </span>
            </div>
          </div>
        </section>

        <!-- 待核状态下的管理员显式裁决区（核原信后操作，不会自动发送） -->
        <section
          v-else-if="!permissionLost && !detailNotFound"
          class="grid gap-3 rounded-[10px] border border-[var(--gs-divider)] bg-[var(--gs-surface)] p-4"
          data-gs="recipient-review-decision-panel"
        >
          <h3 class="m-0 text-sm font-semibold text-[var(--gs-fg)]">
            {{ $t('gainos.recipientReview.decisionHeading') }}
          </h3>

          <p
            v-if="originalLoading || detailLoading"
            class="m-0 text-xs text-[var(--gs-fg-muted)]"
            role="status"
          >
            {{ $t('gainos.recipientReview.waitingOriginalGate') }}
          </p>

          <Space :size="10" wrap>
            <Button
              :aria-pressed="selectedDecision === 'confirm'"
              :disabled="!canConfirm || submitting"
              :type="selectedDecision === 'confirm' ? 'primary' : 'default'"
              danger
              data-gs="recipient-review-choose-confirm"
              @click="chooseDecision('confirm')"
            >
              {{ $t('gainos.recipientReview.chooseConfirm') }}
            </Button>
            <Button
              :aria-pressed="selectedDecision === 'dismiss'"
              :disabled="!canDismiss || submitting"
              :type="selectedDecision === 'dismiss' ? 'primary' : 'default'"
              data-gs="recipient-review-choose-dismiss"
              @click="chooseDecision('dismiss')"
            >
              {{ effectiveReview.personalRefused
                ? $t(effectiveReview.companyScope ? 'gainos.recipientReview.dismissCompany' : 'gainos.recipientReview.revokePersonal')
                : $t('gainos.recipientReview.chooseDismiss') }}
            </Button>
          </Space>

          <p
            v-if="!originalLoading && !detailLoading && !canDismiss"
            class="m-0 text-xs text-[var(--gs-fg-muted)]"
            data-gs="recipient-review-dismiss-disabled-reason"
            role="status"
          >
            {{
              isOriginalUnavailable
                ? $t('gainos.recipientReview.dismissDisabledUnavailable')
                : $t('gainos.recipientReview.dismissDisabledLoadFailed')
            }}
          </p>

          <!-- 二次确认与影响说明面板 -->
          <div
            v-if="selectedDecision"
            class="grid gap-3 border-t border-[var(--gs-divider)] pt-3"
            data-gs="recipient-review-impact-box"
          >
            <Alert
              :message="
                selectedDecision === 'confirm'
                  ? $t('gainos.recipientReview.impactConfirmTitle')
                  : $t('gainos.recipientReview.impactDismissTitle')
              "
              :type="selectedDecision === 'confirm' ? 'error' : 'warning'"
              show-icon
            >
              <template #description>
                <ul class="m-0 grid gap-1 pl-4 text-xs">
                  <template v-if="selectedDecision === 'confirm'">
                    <li>
                      {{
                        $t(effectiveReview.companyScope
                          ? 'gainos.recipientReview.impactConfirmLines.company'
                          : 'gainos.recipientReview.impactConfirmLines.target', {
                          recipient:
                            effectiveReview.recipientEmail ||
                            $t('gainos.recipientReview.addressUnavailable'),
                        })
                      }}
                    </li>
                    <li v-if="effectiveReview.companyScope" data-gs="recipient-review-impact">
                      {{ $t('gainos.recipientReview.companyImpact', {
                        domain: effectiveReview.companyDomain || $t('gainos.recipientReview.noDomain'),
                        count: effectiveReview.affectedContactCount ?? '—',
                      }) }}
                    </li>
                    <li v-if="effectiveReview.personalRefused">{{ $t('gainos.recipientReview.localRefusal') }}</li>
                    <li v-else-if="!effectiveReview.personalSuppressed">
                      {{
                        effectiveReview.kind === 'REPORT'
                          ? $t('gainos.recipientReview.impactConfirmLines.syncReport')
                          : $t('gainos.recipientReview.impactConfirmLines.syncRefusal')
                      }}
                    </li>
                    <li>{{ $t('gainos.recipientReview.impactConfirmLines.scope') }}</li>
                    <li>{{ $t('gainos.recipientReview.impactConfirmLines.immutable') }}</li>
                  </template>
                  <template v-else-if="effectiveReview.personalRefused && effectiveReview.companyScope">
                    <li>{{ $t('gainos.recipientReview.personalRemains') }}</li>
                  </template>
                  <template v-else>
                    <li>
                      <strong>{{ $t('gainos.recipientReview.impactDismissLines.notPermission') }}</strong>
                    </li>
                    <li>{{ $t('gainos.recipientReview.impactDismissLines.singleOnly') }}</li>
                    <li v-if="drawerOtherPending.length > 0">
                      <strong>
                        {{
                          $t('gainos.recipientReview.impactDismissLines.multiHold', {
                            count: drawerOtherPending.length,
                          })
                        }}
                      </strong>
                    </li>
                    <li>{{ $t('gainos.recipientReview.impactDismissLines.noAutoSend') }}</li>
                    <li>{{ $t('gainos.recipientReview.impactDismissLines.immutable') }}</li>
                  </template>
                </ul>
              </template>
            </Alert>

            <div class="grid gap-1">
              <label
                class="text-xs font-medium text-[var(--gs-fg-2)]"
                for="recipient-review-decision-note"
              >
                {{ $t('gainos.recipientReview.noteLabel') }}
              </label>
              <Input.TextArea
                id="recipient-review-decision-note"
                v-model:value="decisionNote"
                :disabled="submitting"
                :maxlength="500"
                :placeholder="$t('gainos.recipientReview.notePlaceholder')"
                :rows="3"
                data-gs="recipient-review-note-input"
                show-count
              />
            </div>

            <div class="flex flex-wrap items-center justify-end gap-2">
              <Button
                :disabled="submitting"
                data-gs="recipient-review-cancel-choice"
                @click="cancelChoice"
              >
                {{ $t('gainos.recipientReview.cancelChoice') }}
              </Button>
              <Button
                :danger="selectedDecision === 'confirm'"
                :loading="submitting"
                data-gs="recipient-review-submit-decision"
                type="primary"
                @click="submitDecision"
              >
                {{
                  selectedDecision === 'confirm'
                    ? $t('gainos.recipientReview.submitConfirm')
                    : effectiveReview.personalRefused
                      ? $t(effectiveReview.companyScope ? 'gainos.recipientReview.dismissCompany' : 'gainos.recipientReview.revokePersonal')
                      : $t('gainos.recipientReview.submitDismiss')
                }}
              </Button>
            </div>
          </div>
        </section>
      </div>
    </GsDrawer>
  </GsCard>
</template>
