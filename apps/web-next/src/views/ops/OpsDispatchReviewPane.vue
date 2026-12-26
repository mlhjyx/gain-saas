<script setup lang="ts">
import {
  CheckCircle2,
  Copy,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  XCircle,
} from '@lucide/vue';
import { ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import * as z from 'zod/mini';
import {
  actOpsDispatchReview,
  listOpsDispatchReviews,
  OpsApiError,
  type OpsDispatchReviewItem,
} from '@/api/domains/ops';
import { toast, UiBadge, UiButton, UiDialog } from '@/components/ui';
import { copyText } from '@/utils/clipboard';

const props = defineProps<{
  workspaceId: string;
}>();

const emit = defineEmits<{
  'update:workspaceId': [value: string];
  'session-expired': [];
}>();

const { t } = useI18n();
const uuidSchema = z.uuid();

const localWorkspaceId = ref(props.workspaceId);
const reviewView = ref<'open' | 'abandoned'>('open');
const querying = ref(false);
const loadingMore = ref(false);
const queryError = ref('');
const hasQueried = ref(false);
const rows = ref<OpsDispatchReviewItem[]>([]);
const nextCursor = ref<string | null>(null);
const actionBusyId = ref<string | null>(null);

// ── Recheck 对话框（SEND_LEASE_EXPIRED 需勾选 senderStoppedVerified） ──
const recheckDialogOpen = ref(false);
const recheckTarget = ref<OpsDispatchReviewItem | null>(null);
const recheckSenderStopped = ref(false);
const recheckError = ref('');
const recheckSubmitting = ref(false);

// ── Authorize-Resume 对话框 ──
const authorizeDialogOpen = ref(false);
const authorizeTarget = ref<OpsDispatchReviewItem | null>(null);
const checkOriginalBinding = ref(false);
const checkV4Key = ref(false);
const checkNoPurge = ref(false);
const checkSenderStopped = ref(false);
const authorizeReason = ref('');
const authorizeError = ref('');
const authorizeSubmitting = ref(false);

// ── Abandon 对话框 ──
const abandonDialogOpen = ref(false);
const abandonTarget = ref<OpsDispatchReviewItem | null>(null);
const abandonReason = ref('');
const abandonError = ref('');
const abandonSubmitting = ref(false);

watch(
  () => props.workspaceId,
  (next, oldVal) => {
    const trimmed = next.trim();
    const isInitialMount = oldVal === undefined;
    const isExternalChange = trimmed !== localWorkspaceId.value.trim();
    if (isExternalChange) {
      localWorkspaceId.value = trimmed;
    }
    if ((isInitialMount || isExternalChange) && uuidSchema.safeParse(trimmed).success) {
      localWorkspaceId.value = trimmed;
      void loadDispatchReviews(false);
    }
  },
  { immediate: true },
);

function formatDateTime(raw: string | null | undefined): string {
  if (!raw) return '—';
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? raw : d.toLocaleString();
}

function handleApiError(err: unknown, fallbackKey: string): string {
  if (err instanceof OpsApiError) {
    if (err.status === 401) {
      emit('session-expired');
      return t('ops.dispatchReview.sessionExpired');
    }
    return err.message || t(fallbackKey);
  }
  return t(fallbackKey);
}

async function loadDispatchReviews(append = false) {
  if (append ? loadingMore.value : querying.value) return;
  queryError.value = '';
  const wid = localWorkspaceId.value.trim();
  if (!uuidSchema.safeParse(wid).success) {
    queryError.value = t('ops.dispatchReview.validationUuid');
    return;
  }

  emit('update:workspaceId', wid);
  if (append) {
    loadingMore.value = true;
  } else {
    querying.value = true;
  }

  try {
    const res = await listOpsDispatchReviews(wid, {
      view: reviewView.value,
      after: append && nextCursor.value ? nextCursor.value : undefined,
    });
    if (append) {
      const seen = new Set(rows.value.map((r) => r.taskRunId));
      const merged = [...rows.value];
      for (const item of res.items) {
        if (!seen.has(item.taskRunId)) merged.push(item);
      }
      rows.value = merged;
    } else {
      rows.value = res.items;
    }
    nextCursor.value = res.nextCursor;
    hasQueried.value = true;
  } catch (err) {
    queryError.value = handleApiError(err, 'ops.dispatchReview.loadError');
  } finally {
    querying.value = false;
    loadingMore.value = false;
  }
}

function switchView(nextView: 'open' | 'abandoned') {
  if (reviewView.value === nextView) return;
  reviewView.value = nextView;
  nextCursor.value = null;
  if (uuidSchema.safeParse(localWorkspaceId.value.trim()).success) {
    void loadDispatchReviews(false);
  }
}

async function handleCopyId(id: string) {
  const ok = await copyText(id);
  if (ok) toast.success(t('opsDesk.common.copied'));
  else toast.error(t('opsDesk.common.copyFailed'));
}

async function handleClaim(row: OpsDispatchReviewItem) {
  const wid = localWorkspaceId.value.trim();
  actionBusyId.value = `${row.taskRunId}:claim`;
  try {
    await actOpsDispatchReview(wid, row.taskRunId, {
      action: 'claim',
      expectedVersion: row.run.dispatchVersion,
    });
    toast.success(t('opsDesk.dispatch.claimSuccess'));
    await loadDispatchReviews(false);
  } catch (err) {
    if (err instanceof OpsApiError && err.status === 409) {
      toast.warning(t('opsDesk.common.conflictHint'));
      await loadDispatchReviews(false);
    } else {
      toast.error(handleApiError(err, 'opsDesk.common.unknownError'));
    }
  } finally {
    actionBusyId.value = null;
  }
}

async function handleRecheckClick(row: OpsDispatchReviewItem) {
  if (row.reason === 'SEND_LEASE_EXPIRED') {
    recheckTarget.value = row;
    recheckSenderStopped.value = false;
    recheckError.value = '';
    recheckDialogOpen.value = true;
    return;
  }
  const wid = localWorkspaceId.value.trim();
  actionBusyId.value = `${row.taskRunId}:recheck`;
  try {
    await actOpsDispatchReview(wid, row.taskRunId, {
      action: 'recheck',
      expectedVersion: row.run.dispatchVersion,
    });
    toast.success(t('opsDesk.dispatch.recheckSuccess'));
    await loadDispatchReviews(false);
  } catch (err) {
    if (err instanceof OpsApiError && err.status === 409) {
      toast.warning(t('opsDesk.common.conflictHint'));
      await loadDispatchReviews(false);
    } else {
      toast.error(handleApiError(err, 'opsDesk.common.unknownError'));
    }
  } finally {
    actionBusyId.value = null;
  }
}

async function submitRecheckDialog() {
  const row = recheckTarget.value;
  if (!row || recheckSubmitting.value) return;
  if (!recheckSenderStopped.value) {
    recheckError.value = t('opsDesk.dispatch.recheckDialog.validationRequired');
    return;
  }
  recheckError.value = '';
  recheckSubmitting.value = true;
  try {
    await actOpsDispatchReview(localWorkspaceId.value.trim(), row.taskRunId, {
      action: 'recheck',
      expectedVersion: row.run.dispatchVersion,
      senderStoppedVerified: true,
    });
    recheckDialogOpen.value = false;
    toast.success(t('opsDesk.dispatch.recheckSuccess'));
    await loadDispatchReviews(false);
  } catch (err) {
    if (err instanceof OpsApiError && err.status === 409) {
      recheckDialogOpen.value = false;
      toast.warning(t('opsDesk.common.conflictHint'));
      await loadDispatchReviews(false);
    } else {
      recheckError.value = handleApiError(err, 'opsDesk.common.unknownError');
    }
  } finally {
    recheckSubmitting.value = false;
  }
}

function openAuthorizeDialog(row: OpsDispatchReviewItem) {
  authorizeTarget.value = row;
  checkOriginalBinding.value = false;
  checkV4Key.value = false;
  checkNoPurge.value = false;
  checkSenderStopped.value = false;
  authorizeReason.value = '';
  authorizeError.value = '';
  authorizeDialogOpen.value = true;
}

async function submitAuthorizeDialog() {
  const row = authorizeTarget.value;
  if (!row || authorizeSubmitting.value) return;
  if (!checkOriginalBinding.value || !checkV4Key.value || !checkNoPurge.value) {
    authorizeError.value = t('opsDesk.dispatch.authorizeDialog.validationChecks');
    return;
  }
  authorizeError.value = '';
  authorizeSubmitting.value = true;
  try {
    const trimmedReason = authorizeReason.value.trim();
    await actOpsDispatchReview(localWorkspaceId.value.trim(), row.taskRunId, {
      action: 'authorize-resume',
      expectedVersion: row.run.dispatchVersion,
      originalBindingVerified: true,
      v4KeyRetained: true,
      noDeletionOrPurge: true,
      ...(checkSenderStopped.value ? { senderStoppedVerified: true } : {}),
      ...(trimmedReason ? { reason: trimmedReason } : {}),
    });
    authorizeDialogOpen.value = false;
    toast.success(t('opsDesk.dispatch.authorizeSuccess'));
    await loadDispatchReviews(false);
  } catch (err) {
    if (err instanceof OpsApiError && err.status === 409) {
      authorizeDialogOpen.value = false;
      toast.warning(t('opsDesk.common.conflictHint'));
      await loadDispatchReviews(false);
    } else {
      authorizeError.value = handleApiError(err, 'opsDesk.common.unknownError');
    }
  } finally {
    authorizeSubmitting.value = false;
  }
}

function openAbandonDialog(row: OpsDispatchReviewItem) {
  if (!row.canAbandon) return;
  abandonTarget.value = row;
  abandonReason.value = '';
  abandonError.value = '';
  abandonDialogOpen.value = true;
}

async function submitAbandonDialog() {
  const row = abandonTarget.value;
  if (!row || abandonSubmitting.value) return;
  const reason = abandonReason.value.trim();
  if (!reason || reason.length > 500 || /[\p{Cc}\p{Cf}]/u.test(reason)) {
    abandonError.value = t('opsDesk.dispatch.abandonDialog.validationReason');
    return;
  }
  abandonError.value = '';
  abandonSubmitting.value = true;
  try {
    await actOpsDispatchReview(localWorkspaceId.value.trim(), row.taskRunId, {
      action: 'abandon',
      expectedVersion: row.run.dispatchVersion,
      reason,
    });
    abandonDialogOpen.value = false;
    toast.success(t('opsDesk.dispatch.abandonSuccess'));
    await loadDispatchReviews(false);
  } catch (err) {
    if (err instanceof OpsApiError && err.status === 409) {
      abandonDialogOpen.value = false;
      toast.warning(t('opsDesk.common.conflictHint'));
      await loadDispatchReviews(false);
    } else {
      abandonError.value = handleApiError(err, 'opsDesk.common.unknownError');
    }
  } finally {
    abandonSubmitting.value = false;
  }
}
</script>

<template>
  <section class="space-y-4" data-gs="ops-dispatch-pane">
    <div>
      <h2 class="font-display text-lg font-semibold tracking-[-0.015em] text-ink-primary">
        {{ t('opsDesk.dispatch.title') }}
      </h2>
      <p class="mt-0.5 text-xs text-ink-secondary">
        {{ t('opsDesk.dispatch.subtitle') }}
      </p>
    </div>

    <!-- 查询工具栏（保留既有 data-gs 锚点） -->
    <form class="gs-card flex flex-col gap-3 p-4 sm:flex-row sm:items-end" @submit.prevent="loadDispatchReviews(false)">
      <div class="flex-1 space-y-1">
        <label for="ops-wid" class="block text-xs font-medium text-ink-primary">
          {{ t('ops.dispatchReview.workspaceIdLabel') }}
        </label>
        <input
          id="ops-wid"
          v-model="localWorkspaceId"
          type="text"
          :placeholder="t('ops.dispatchReview.workspaceIdPlaceholder')"
          data-gs="ops-workspace-id-input"
          class="h-9 w-full rounded-sm border border-border-default bg-surface px-3 font-mono text-xs text-ink-primary placeholder:font-sans placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none focus-visible:shadow-[0_0_0_3.5px_var(--gs-focus-ring-halo)]"
        />
      </div>

      <div class="flex items-center gap-1 rounded-sm border border-border-subtle bg-surface-subtle p-1">
        <button
          type="button"
          data-gs="ops-dispatch-view-open"
          class="h-7 cursor-pointer rounded-xs px-2.5 text-xs font-medium transition-colors"
          :class="reviewView === 'open' ? 'bg-surface text-ink-primary shadow-warm-sm' : 'text-ink-secondary hover:text-ink-primary'"
          @click="switchView('open')"
        >
          {{ t('opsDesk.dispatch.viewOpen') }}
        </button>
        <button
          type="button"
          data-gs="ops-dispatch-view-abandoned"
          class="h-7 cursor-pointer rounded-xs px-2.5 text-xs font-medium transition-colors"
          :class="reviewView === 'abandoned' ? 'bg-surface text-ink-primary shadow-warm-sm' : 'text-ink-secondary hover:text-ink-primary'"
          @click="switchView('abandoned')"
        >
          {{ t('opsDesk.dispatch.viewAbandoned') }}
        </button>
      </div>

      <UiButton
        type="submit"
        size="sm"
        :loading="querying"
        data-gs="ops-dispatch-query-btn"
      >
        <Search v-if="!querying" class="size-3.5" :stroke-width="1.75" />
        <span>{{ querying ? t('ops.dispatchReview.querying') : t('ops.dispatchReview.queryBtn') }}</span>
      </UiButton>
    </form>

    <div v-if="queryError" role="alert" class="gs-panel-cinnabar flex items-start gap-2 px-4 py-3 text-xs">
      <ShieldAlert class="mt-0.5 size-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
      <span>{{ queryError }}</span>
    </div>

    <!-- 初始空态 -->
    <div v-if="!hasQueried" class="gs-card px-6 py-12 text-center" data-gs="ops-dispatch-empty-idle">
      <p class="text-sm font-semibold text-ink-primary">{{ t('ops.dispatchReview.emptyIdleTitle') }}</p>
      <p class="mt-1 text-xs text-ink-secondary">{{ t('ops.dispatchReview.emptyIdleDesc') }}</p>
    </div>

    <!-- 无记录空态 -->
    <div v-else-if="rows.length === 0" class="gs-card px-6 py-12 text-center" data-gs="ops-dispatch-empty-list">
      <p class="text-sm font-semibold text-ink-primary">{{ t('ops.dispatchReview.emptyListTitle') }}</p>
      <p class="mt-1 text-xs text-ink-secondary">{{ t('ops.dispatchReview.emptyListDesc') }}</p>
      <UiButton variant="outline" size="xs" class="mt-4" @click="loadDispatchReviews(false)">
        <RefreshCw class="size-3.5" :stroke-width="1.65" />
        <span>{{ t('opsDesk.common.refresh') }}</span>
      </UiButton>
    </div>

    <!-- 派发复核记录表 -->
    <div v-else class="space-y-3">
      <div class="gs-table-shell overflow-x-auto">
        <table class="w-full min-w-[920px] border-collapse text-left">
          <thead class="gs-table-head">
            <tr>
              <th class="px-4 py-2.5">{{ t('opsDesk.dispatch.colRun') }}</th>
              <th class="px-4 py-2.5">{{ t('opsDesk.dispatch.colState') }}</th>
              <th class="px-4 py-2.5">{{ t('opsDesk.dispatch.colChecks') }}</th>
              <th class="px-4 py-2.5">{{ t('opsDesk.dispatch.colClaimed') }}</th>
              <th class="px-4 py-2.5">{{ t('opsDesk.dispatch.colError') }}</th>
              <th v-if="reviewView === 'open'" class="px-4 py-2.5 text-right">{{ t('opsDesk.dispatch.colActions') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.taskRunId" class="gs-table-row align-top">
              <td class="px-4 py-3">
                <div class="flex items-center gap-1.5">
                  <span class="gs-tabular font-mono text-xs font-medium text-ink-primary">{{ row.taskRunId }}</span>
                  <button
                    type="button"
                    class="inline-flex size-6 cursor-pointer items-center justify-center rounded-xs text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
                    :title="t('opsDesk.common.copy')"
                    @click="handleCopyId(row.taskRunId)"
                  >
                    <Copy class="size-3.5" :stroke-width="1.6" />
                  </button>
                </div>
                <div class="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-muted">
                  <UiBadge tone="neutral" class="font-mono text-[11px]">
                    {{ t('opsDesk.dispatch.versionTag', { version: row.run.dispatchVersion }) }}
                  </UiBadge>
                  <span class="font-mono">{{ t('opsDesk.dispatch.taskIdLabel') }}: {{ row.run.taskId.slice(0, 8) }}</span>
                  <span class="font-mono">{{ t('opsDesk.dispatch.attemptIdLabel') }}: {{ row.run.effectiveAttemptId.slice(0, 8) }}</span>
                </div>
              </td>

              <td class="px-4 py-3">
                <div class="flex flex-wrap items-center gap-1.5">
                  <UiBadge :tone="row.run.dispatchState === 'ABANDONED_UNVERIFIED' ? 'danger' : 'warning'" class="font-mono">
                    {{ row.run.dispatchState || 'REVIEW' }}
                  </UiBadge>
                  <span v-if="row.reason" class="font-mono text-xs text-ink-secondary">{{ row.reason }}</span>
                </div>
                <div class="mt-1.5 space-y-0.5 text-[11px] text-ink-muted">
                  <div>{{ t('opsDesk.dispatch.reviewSinceLabel') }}: {{ formatDateTime(row.reviewSince) }}</div>
                  <div v-if="row.abandonAfter">{{ t('opsDesk.dispatch.abandonAfterLabel') }}: {{ formatDateTime(row.abandonAfter) }}</div>
                </div>
              </td>

              <td class="gs-tabular px-4 py-3 font-mono text-xs text-ink-secondary">
                {{ row.run.checkCount }} / {{ row.run.misses }}
              </td>

              <td class="px-4 py-3">
                <div class="flex flex-wrap items-center gap-1.5">
                  <UiBadge :tone="row.claimedBy ? 'success' : 'neutral'">
                    {{ row.claimedBy ? t('opsDesk.dispatch.claimedTag') : t('opsDesk.dispatch.unclaimedTag') }}
                  </UiBadge>
                  <UiBadge v-if="row.authorizedAt" tone="info">
                    {{ t('opsDesk.dispatch.authorizedTag') }}
                  </UiBadge>
                  <UiBadge v-if="row.memberLeft" tone="danger">
                    {{ t('opsDesk.dispatch.memberLeftTag') }}
                  </UiBadge>
                  <UiBadge v-if="row.canAbandon" tone="warning">
                    {{ t('opsDesk.dispatch.canAbandonTag') }}
                  </UiBadge>
                </div>
                <p v-if="row.claimedBy" class="mt-1 font-mono text-[11px] text-ink-muted">
                  {{ row.claimedBy }}
                </p>
              </td>

              <td class="px-4 py-3 font-mono text-xs text-cinnabar-accent">
                {{ row.run.dispatchError || '—' }}
              </td>

              <td v-if="reviewView === 'open'" class="px-4 py-3">
                <div class="flex flex-wrap items-center justify-end gap-1.5">
                  <UiButton
                    variant="outline"
                    size="xs"
                    :loading="actionBusyId === `${row.taskRunId}:claim`"
                    :disabled="Boolean(actionBusyId)"
                    data-gs="ops-dispatch-claim-btn"
                    @click="handleClaim(row)"
                  >
                    <UserCheck class="size-3" :stroke-width="1.7" />
                    <span>{{ t('opsDesk.dispatch.actionClaim') }}</span>
                  </UiButton>

                  <UiButton
                    variant="secondary"
                    size="xs"
                    :loading="actionBusyId === `${row.taskRunId}:recheck`"
                    :disabled="Boolean(actionBusyId)"
                    data-gs="ops-dispatch-recheck-btn"
                    @click="handleRecheckClick(row)"
                  >
                    <RotateCcw class="size-3" :stroke-width="1.7" />
                    <span>{{ t('opsDesk.dispatch.actionRecheck') }}</span>
                  </UiButton>

                  <UiButton
                    variant="emerald"
                    size="xs"
                    :disabled="Boolean(actionBusyId)"
                    data-gs="ops-dispatch-authorize-btn"
                    @click="openAuthorizeDialog(row)"
                  >
                    <ShieldCheck class="size-3" :stroke-width="1.7" />
                    <span>{{ t('opsDesk.dispatch.actionAuthorize') }}</span>
                  </UiButton>

                  <UiButton
                    variant="danger"
                    size="xs"
                    :disabled="!row.canAbandon || Boolean(actionBusyId)"
                    data-gs="ops-dispatch-abandon-btn"
                    @click="openAbandonDialog(row)"
                  >
                    <XCircle class="size-3" :stroke-width="1.7" />
                    <span>{{ t('opsDesk.dispatch.actionAbandon') }}</span>
                  </UiButton>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="nextCursor" class="flex justify-center">
        <UiButton variant="outline" size="sm" :loading="loadingMore" @click="loadDispatchReviews(true)">
          <Loader2 v-if="loadingMore" class="size-3.5 animate-spin" :stroke-width="1.75" />
          <span>{{ loadingMore ? t('opsDesk.common.loadingMore') : t('opsDesk.common.loadMore') }}</span>
        </UiButton>
      </div>
    </div>

    <!-- Recheck 对话框（SEND_LEASE_EXPIRED 专属二次确认） -->
    <UiDialog
      v-model:open="recheckDialogOpen"
      :title="t('opsDesk.dispatch.recheckDialog.title')"
      :description="t('opsDesk.dispatch.recheckDialog.desc')"
    >
      <div class="space-y-3">
        <div v-if="recheckError" role="alert" class="gs-panel-cinnabar px-3 py-2 text-xs">
          {{ recheckError }}
        </div>
        <label class="flex cursor-pointer items-start gap-2.5 rounded-sm border border-border-subtle bg-surface-subtle p-3 text-xs text-ink-primary">
          <input
            v-model="recheckSenderStopped"
            type="checkbox"
            class="mt-0.5 size-4 rounded border-border-default accent-[var(--gs-brand-vivid)]"
          />
          <span>{{ t('opsDesk.dispatch.recheckDialog.senderStoppedLabel') }}</span>
        </label>
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="recheckSubmitting" @click="recheckDialogOpen = false">
          {{ t('opsDesk.common.cancel') }}
        </UiButton>
        <UiButton size="sm" :loading="recheckSubmitting" @click="submitRecheckDialog">
          {{ t('opsDesk.dispatch.recheckDialog.submit') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- Authorize-Resume 对话框 -->
    <UiDialog
      v-model:open="authorizeDialogOpen"
      :title="t('opsDesk.dispatch.authorizeDialog.title')"
      :description="t('opsDesk.dispatch.authorizeDialog.desc', { version: authorizeTarget?.run.dispatchVersion ?? 0 })"
    >
      <div class="space-y-3">
        <div v-if="authorizeError" role="alert" class="gs-panel-cinnabar px-3 py-2 text-xs">
          {{ authorizeError }}
        </div>

        <label class="flex cursor-pointer items-start gap-2.5 rounded-sm border border-border-subtle bg-surface-subtle p-3 text-xs text-ink-primary">
          <input
            v-model="checkOriginalBinding"
            type="checkbox"
            class="mt-0.5 size-4 rounded border-border-default accent-[var(--gs-brand-vivid)]"
          />
          <span>{{ t('opsDesk.dispatch.authorizeDialog.checkBinding') }}</span>
        </label>

        <label class="flex cursor-pointer items-start gap-2.5 rounded-sm border border-border-subtle bg-surface-subtle p-3 text-xs text-ink-primary">
          <input
            v-model="checkV4Key"
            type="checkbox"
            class="mt-0.5 size-4 rounded border-border-default accent-[var(--gs-brand-vivid)]"
          />
          <span>{{ t('opsDesk.dispatch.authorizeDialog.checkV4Key') }}</span>
        </label>

        <label class="flex cursor-pointer items-start gap-2.5 rounded-sm border border-border-subtle bg-surface-subtle p-3 text-xs text-ink-primary">
          <input
            v-model="checkNoPurge"
            type="checkbox"
            class="mt-0.5 size-4 rounded border-border-default accent-[var(--gs-brand-vivid)]"
          />
          <span>{{ t('opsDesk.dispatch.authorizeDialog.checkNoPurge') }}</span>
        </label>

        <label class="flex cursor-pointer items-start gap-2.5 rounded-sm border border-border-subtle bg-surface p-3 text-xs text-ink-secondary">
          <input
            v-model="checkSenderStopped"
            type="checkbox"
            class="mt-0.5 size-4 rounded border-border-default accent-[var(--gs-brand-vivid)]"
          />
          <span>{{ t('opsDesk.dispatch.authorizeDialog.checkSenderStopped') }}</span>
        </label>

        <div class="space-y-1">
          <label for="ops-authorize-reason" class="block text-xs font-medium text-ink-primary">
            {{ t('opsDesk.dispatch.authorizeDialog.reasonLabel') }}
          </label>
          <textarea
            id="ops-authorize-reason"
            v-model="authorizeReason"
            rows="2"
            maxlength="500"
            :placeholder="t('opsDesk.dispatch.authorizeDialog.reasonPlaceholder')"
            class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
          />
        </div>
      </div>

      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="authorizeSubmitting" @click="authorizeDialogOpen = false">
          {{ t('opsDesk.common.cancel') }}
        </UiButton>
        <UiButton variant="emerald" size="sm" :loading="authorizeSubmitting" @click="submitAuthorizeDialog">
          <CheckCircle2 class="size-3.5" :stroke-width="1.75" />
          <span>{{ t('opsDesk.dispatch.authorizeDialog.submit') }}</span>
        </UiButton>
      </template>
    </UiDialog>

    <!-- Abandon 对话框 -->
    <UiDialog
      v-model:open="abandonDialogOpen"
      :title="t('opsDesk.dispatch.abandonDialog.title')"
      :description="t('opsDesk.dispatch.abandonDialog.desc', { version: abandonTarget?.run.dispatchVersion ?? 0 })"
    >
      <div class="space-y-3">
        <div v-if="abandonError" role="alert" class="gs-panel-cinnabar px-3 py-2 text-xs">
          {{ abandonError }}
        </div>
        <div class="space-y-1">
          <label for="ops-abandon-reason" class="block text-xs font-medium text-ink-primary">
            {{ t('opsDesk.dispatch.abandonDialog.reasonLabel') }}
          </label>
          <textarea
            id="ops-abandon-reason"
            v-model="abandonReason"
            rows="3"
            maxlength="500"
            :placeholder="t('opsDesk.dispatch.abandonDialog.reasonPlaceholder')"
            class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
          />
        </div>
      </div>

      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="abandonSubmitting" @click="abandonDialogOpen = false">
          {{ t('opsDesk.common.cancel') }}
        </UiButton>
        <UiButton variant="danger" size="sm" :loading="abandonSubmitting" @click="submitAbandonDialog">
          {{ t('opsDesk.dispatch.abandonDialog.submit') }}
        </UiButton>
      </template>
    </UiDialog>
  </section>
</template>
