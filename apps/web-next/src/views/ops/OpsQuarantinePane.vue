<script setup lang="ts">
import {
  Copy,
  FileSearch,
  Loader2,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
} from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import * as z from 'zod/mini';
import {
  getOpsQuarantinedEventDetail,
  listOpsQuarantinedEventReplays,
  listOpsQuarantinedEvents,
  OpsApiError,
  replayOpsQuarantinedEvent,
} from '@/api/domains/ops';
import { toast, UiBadge, UiButton, UiDialog, UiDrawer, UiSelect, type SelectOption } from '@/components/ui';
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
const TICKET_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._#-]{1,63}$/;

interface QuarantinedEventRow {
  id: string;
  eventId: string;
  type: string;
  schemaVersion: number | null;
  status: string | null;
  error: string | null;
  attempts: number;
  generation: number;
  receivedAt: string | null;
  ackedAt: string | null;
  occurredAt: string | null;
  quarantinedAt: string | null;
  nextAttemptAt: string | null;
  queuedSince?: string | null;
}

interface QuarantinedEventDetail extends QuarantinedEventRow {
  payloadFormat?: number | null;
  diagnostics?: Record<string, unknown> | null;
  replay?: {
    enabled: boolean;
    eligible: boolean;
    code: string | null;
    activeOperationId: string | null;
    queuedSince: string | null;
    reasons: string[];
    repairVersions: string[];
  };
}

interface ReplayReceiptRow {
  id: string;
  eventId: string;
  operationKey: string;
  requestedBy: string;
  reason: string;
  ticketRef: string;
  repairVersion: string;
  expectedGeneration: number;
  fromGeneration: number;
  toGeneration: number | null;
  status: string;
  resultCode: string | null;
  attempts: number;
  createdAt: string;
  completedAt: string | null;
}

interface AuditTrailRow {
  id: string;
  action: string;
  actorId: string;
  realm: string;
  target: string | null;
  at: string;
}

const localWorkspaceId = ref(props.workspaceId);
const viewMode = ref<'quarantined' | 'queued'>('quarantined');
const typeFilter = ref('');
const errorFilter = ref('');
const querying = ref(false);
const loadingMore = ref(false);
const queryError = ref('');
const hasQueried = ref(false);
const rows = ref<QuarantinedEventRow[]>([]);
const nextCursor = ref<string | null>(null);
const replayEnabled = ref<boolean | null>(null);
const replayableTypes = ref<string[]>([]);

// ── 详情抽屉 ──
const drawerOpen = ref(false);
const selectedEventId = ref('');
const drawerLoading = ref(false);
const drawerError = ref('');
const detail = ref<QuarantinedEventDetail | null>(null);
const replayReceipts = ref<ReplayReceiptRow[]>([]);
const replayAudits = ref<AuditTrailRow[]>([]);
const replaysTruncated = ref(false);

// ── 受控重放二次确认对话框 ──
const replayDialogOpen = ref(false);
const replayOpKey = ref('');
const replayReason = ref('DEPENDENCY_FIXED');
const replayRepairVersion = ref('passthrough-v1');
const replayTicketRef = ref('');
const replaySubmitError = ref('');
const replaySubmitting = ref(false);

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
      void loadEvents(false);
    }
  },
  { immediate: true },
);

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const tpl = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx';
  return tpl.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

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

async function loadEvents(append = false) {
  if (append ? loadingMore.value : querying.value) return;
  queryError.value = '';
  const wid = localWorkspaceId.value.trim();
  if (!uuidSchema.safeParse(wid).success) {
    queryError.value = t('opsDesk.common.validationUuid');
    return;
  }

  emit('update:workspaceId', wid);
  if (append) loadingMore.value = true;
  else querying.value = true;

  try {
    const res = await listOpsQuarantinedEvents(wid, {
      view: viewMode.value,
      type: typeFilter.value.trim() || undefined,
      error: errorFilter.value.trim() || undefined,
      after: append && nextCursor.value ? nextCursor.value : undefined,
      limit: 50,
    });
    const list = Array.isArray(res?.data) ? (res.data as QuarantinedEventRow[]) : [];
    if (append) {
      const seen = new Set(rows.value.map((r) => r.eventId));
      const merged = [...rows.value];
      for (const item of list) {
        if (!seen.has(item.eventId)) merged.push(item);
      }
      rows.value = merged;
    } else {
      rows.value = list;
    }
    nextCursor.value = typeof res?.nextCursor === 'string' ? res.nextCursor : null;
    replayEnabled.value = typeof res?.replayEnabled === 'boolean' ? res.replayEnabled : null;
    replayableTypes.value = Array.isArray(res?.replayableTypes)
      ? res.replayableTypes.map((v) => String(v))
      : [];
    hasQueried.value = true;
  } catch (err) {
    queryError.value = handleApiError(err, 'opsDesk.common.unknownError');
  } finally {
    querying.value = false;
    loadingMore.value = false;
  }
}

function switchView(nextView: 'quarantined' | 'queued') {
  if (viewMode.value === nextView) return;
  viewMode.value = nextView;
  nextCursor.value = null;
  if (uuidSchema.safeParse(localWorkspaceId.value.trim()).success) {
    void loadEvents(false);
  }
}

async function openEventDrawer(eventId: string) {
  const wid = localWorkspaceId.value.trim();
  if (!uuidSchema.safeParse(wid).success) return;
  selectedEventId.value = eventId;
  drawerOpen.value = true;
  await fetchEventDetailAndReplays(wid, eventId);
}

async function fetchEventDetailAndReplays(wid: string, eventId: string) {
  drawerLoading.value = true;
  drawerError.value = '';
  try {
    const [detailRes, replaysRes] = await Promise.all([
      getOpsQuarantinedEventDetail(wid, eventId),
      listOpsQuarantinedEventReplays(wid, eventId),
    ]);
    detail.value = (detailRes?.data ?? null) as QuarantinedEventDetail | null;
    replayReceipts.value = Array.isArray(replaysRes?.data)
      ? (replaysRes.data as ReplayReceiptRow[])
      : [];
    replayAudits.value = Array.isArray(replaysRes?.audits)
      ? (replaysRes.audits as AuditTrailRow[])
      : [];
    replaysTruncated.value = Boolean(replaysRes?.truncated || replaysRes?.auditsTruncated);
  } catch (err) {
    drawerError.value = handleApiError(err, 'opsDesk.common.unknownError');
  } finally {
    drawerLoading.value = false;
  }
}

const reasonOptions = computed<SelectOption[]>(() => {
  const allowed = detail.value?.replay?.reasons?.length
    ? detail.value.replay.reasons
    : ['DEPENDENCY_FIXED', 'PARSER_RELEASED', 'TRANSIENT_FAILURE'];
  return allowed.map((code) => ({
    value: code,
    label:
      code === 'DEPENDENCY_FIXED'
        ? t('opsDesk.quarantine.replayDialog.reasonOptions.DEPENDENCY_FIXED')
        : code === 'PARSER_RELEASED'
          ? t('opsDesk.quarantine.replayDialog.reasonOptions.PARSER_RELEASED')
          : code === 'TRANSIENT_FAILURE'
            ? t('opsDesk.quarantine.replayDialog.reasonOptions.TRANSIENT_FAILURE')
            : code,
  }));
});

const repairVersionOptions = computed<SelectOption[]>(() => {
  const allowed = detail.value?.replay?.repairVersions?.length
    ? detail.value.replay.repairVersions
    : ['passthrough-v1'];
  return allowed.map((ver) => ({ value: ver, label: ver }));
});

const diagnosticsJson = computed(() => {
  if (!detail.value?.diagnostics) return '—';
  try {
    return JSON.stringify(detail.value.diagnostics, null, 2);
  } catch {
    return String(detail.value.diagnostics);
  }
});

const canReplayCurrent = computed(
  () => Boolean(detail.value?.replay?.enabled && detail.value?.replay?.eligible),
);

function openReplayDialog() {
  if (!detail.value || !canReplayCurrent.value) return;
  replayOpKey.value = generateUuid();
  replayReason.value = reasonOptions.value[0]?.value ?? 'DEPENDENCY_FIXED';
  replayRepairVersion.value = repairVersionOptions.value[0]?.value ?? 'passthrough-v1';
  replayTicketRef.value = '';
  replaySubmitError.value = '';
  replayDialogOpen.value = true;
}

async function submitReplay() {
  const current = detail.value;
  if (!current || replaySubmitting.value) return;

  const opKey = replayOpKey.value.trim();
  if (!uuidSchema.safeParse(opKey).success) {
    replaySubmitError.value = t('opsDesk.quarantine.replayDialog.validationOpKey');
    return;
  }
  const ticket = replayTicketRef.value.trim();
  if (!TICKET_REF_RE.test(ticket)) {
    replaySubmitError.value = t('opsDesk.quarantine.replayDialog.validationTicket');
    return;
  }

  replaySubmitError.value = '';
  replaySubmitting.value = true;
  const wid = localWorkspaceId.value.trim();
  try {
    await replayOpsQuarantinedEvent(wid, current.eventId, {
      operationKey: opKey,
      expectedGeneration: current.generation,
      reason: replayReason.value,
      ticketRef: ticket,
      repairVersion: replayRepairVersion.value,
    });
    replayDialogOpen.value = false;
    toast.success(t('opsDesk.quarantine.replayDialog.success'));
    await Promise.all([
      fetchEventDetailAndReplays(wid, current.eventId),
      loadEvents(false),
    ]);
  } catch (err) {
    replaySubmitError.value = handleApiError(err, 'opsDesk.common.unknownError');
  } finally {
    replaySubmitting.value = false;
  }
}

async function handleCopy(text: string) {
  const ok = await copyText(text);
  if (ok) toast.success(t('opsDesk.common.copied'));
  else toast.error(t('opsDesk.common.copyFailed'));
}

function receiptStatusTone(status: string): 'success' | 'warning' | 'danger' | 'info' | 'neutral' {
  if (status === 'SUCCEEDED' || status === 'ALREADY_APPLIED') return 'success';
  if (status === 'QUEUED') return 'info';
  if (status === 'REJECTED' || status === 'FAILED') return 'danger';
  return 'neutral';
}
</script>

<template>
  <section class="space-y-4" data-gs="ops-quarantine-pane">
    <div class="flex flex-wrap items-end justify-between gap-2">
      <div>
        <h2 class="font-display text-lg font-semibold tracking-[-0.015em] text-ink-primary">
          {{ t('opsDesk.quarantine.title') }}
        </h2>
        <p class="mt-0.5 text-xs text-ink-secondary">
          {{ t('opsDesk.quarantine.subtitle') }}
        </p>
      </div>

      <div v-if="replayEnabled !== null" class="flex flex-wrap items-center gap-2">
        <UiBadge :tone="replayEnabled ? 'success' : 'warning'" dot>
          {{ replayEnabled ? t('opsDesk.quarantine.replayEnabledOn') : t('opsDesk.quarantine.replayEnabledOff') }}
        </UiBadge>
        <span v-if="replayableTypes.length > 0" class="text-[11px] text-ink-muted">
          {{ t('opsDesk.quarantine.replayableTypesLabel', { types: replayableTypes.join(', ') }) }}
        </span>
      </div>
    </div>

    <!-- 查询表单 -->
    <form class="gs-card space-y-3 p-4" @submit.prevent="loadEvents(false)">
      <div class="flex flex-col gap-3 lg:flex-row lg:items-end">
        <div class="flex-1 space-y-1">
          <label for="ops-q-wid" class="block text-xs font-medium text-ink-primary">
            {{ t('opsDesk.quarantine.workspaceIdLabel') }}
          </label>
          <input
            id="ops-q-wid"
            v-model="localWorkspaceId"
            type="text"
            :placeholder="t('opsDesk.quarantine.workspaceIdPlaceholder')"
            data-gs="ops-quarantine-workspace-input"
            class="h-9 w-full rounded-sm border border-border-default bg-surface px-3 font-mono text-xs text-ink-primary placeholder:font-sans placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none focus-visible:shadow-[0_0_0_3.5px_var(--gs-focus-ring-halo)]"
          />
        </div>

        <div class="flex items-center gap-1 rounded-sm border border-border-subtle bg-surface-subtle p-1">
          <button
            type="button"
            class="h-7 cursor-pointer rounded-xs px-2.5 text-xs font-medium transition-colors"
            :class="viewMode === 'quarantined' ? 'bg-surface text-ink-primary shadow-warm-sm' : 'text-ink-secondary hover:text-ink-primary'"
            @click="switchView('quarantined')"
          >
            {{ t('opsDesk.quarantine.viewQuarantined') }}
          </button>
          <button
            type="button"
            class="h-7 cursor-pointer rounded-xs px-2.5 text-xs font-medium transition-colors"
            :class="viewMode === 'queued' ? 'bg-surface text-ink-primary shadow-warm-sm' : 'text-ink-secondary hover:text-ink-primary'"
            @click="switchView('queued')"
          >
            {{ t('opsDesk.quarantine.viewQueued') }}
          </button>
        </div>

        <UiButton type="submit" size="sm" :loading="querying" data-gs="ops-quarantine-query-btn">
          <Search v-if="!querying" class="size-3.5" :stroke-width="1.75" />
          <span>{{ querying ? t('opsDesk.common.querying') : t('opsDesk.quarantine.queryBtn') }}</span>
        </UiButton>
      </div>

      <div class="grid gap-2.5 sm:grid-cols-2">
        <input
          v-model="typeFilter"
          type="text"
          :placeholder="t('opsDesk.quarantine.typeFilterPlaceholder')"
          class="h-8.5 w-full rounded-sm border border-border-subtle bg-surface px-3 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
        />
        <input
          v-model="errorFilter"
          type="text"
          :placeholder="t('opsDesk.quarantine.errorFilterPlaceholder')"
          class="h-8.5 w-full rounded-sm border border-border-subtle bg-surface px-3 font-mono text-xs text-ink-primary placeholder:font-sans placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
        />
      </div>
    </form>

    <div v-if="queryError" role="alert" class="gs-panel-cinnabar flex items-start gap-2 px-4 py-3 text-xs">
      <ShieldAlert class="mt-0.5 size-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
      <span>{{ queryError }}</span>
    </div>

    <!-- 初始空态 -->
    <div v-if="!hasQueried" class="gs-card px-6 py-12 text-center">
      <p class="text-sm font-semibold text-ink-primary">{{ t('opsDesk.quarantine.emptyIdleTitle') }}</p>
      <p class="mt-1 text-xs text-ink-secondary">{{ t('opsDesk.quarantine.emptyIdleDesc') }}</p>
    </div>

    <!-- 无记录空态 -->
    <div v-else-if="rows.length === 0" class="gs-card px-6 py-12 text-center">
      <p class="text-sm font-semibold text-ink-primary">{{ t('opsDesk.quarantine.emptyListTitle') }}</p>
      <p class="mt-1 text-xs text-ink-secondary">{{ t('opsDesk.quarantine.emptyListDesc') }}</p>
      <UiButton variant="outline" size="xs" class="mt-4" @click="loadEvents(false)">
        <RefreshCw class="size-3.5" :stroke-width="1.65" />
        <span>{{ t('opsDesk.common.refresh') }}</span>
      </UiButton>
    </div>

    <!-- 隔离事件表 -->
    <div v-else class="space-y-3">
      <div class="gs-table-shell overflow-x-auto">
        <table class="w-full min-w-[820px] border-collapse text-left">
          <thead class="gs-table-head">
            <tr>
              <th class="px-4 py-2.5">{{ t('opsDesk.quarantine.colEventId') }}</th>
              <th class="px-4 py-2.5">{{ t('opsDesk.quarantine.colStatus') }}</th>
              <th class="px-4 py-2.5">{{ t('opsDesk.quarantine.colError') }}</th>
              <th class="px-4 py-2.5">{{ t('opsDesk.quarantine.colTime') }}</th>
              <th class="px-4 py-2.5 text-right">{{ t('opsDesk.quarantine.colAction') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.eventId" class="gs-table-row">
              <td class="px-4 py-3">
                <div class="flex items-center gap-1.5">
                  <span class="font-mono text-xs font-medium text-ink-primary">{{ row.eventId }}</span>
                  <button
                    type="button"
                    class="inline-flex size-6 cursor-pointer items-center justify-center rounded-xs text-ink-muted hover:bg-surface-hover hover:text-ink-primary"
                    :title="t('opsDesk.common.copy')"
                    @click="handleCopy(row.eventId)"
                  >
                    <Copy class="size-3.5" :stroke-width="1.6" />
                  </button>
                </div>
                <div class="mt-1 flex items-center gap-1.5">
                  <UiBadge tone="info" class="font-mono text-[11px]">{{ row.type }}</UiBadge>
                  <span v-if="row.schemaVersion !== null" class="font-mono text-[11px] text-ink-muted">
                    schema v{{ row.schemaVersion }}
                  </span>
                </div>
              </td>

              <td class="px-4 py-3">
                <div class="flex flex-wrap items-center gap-1.5">
                  <UiBadge :tone="row.status === 'QUARANTINED' ? 'danger' : 'warning'" class="font-mono">
                    {{ row.status || 'UNKNOWN' }}
                  </UiBadge>
                  <UiBadge tone="neutral" class="font-mono text-[11px]">
                    {{ t('opsDesk.quarantine.generationTag', { gen: row.generation }) }}
                  </UiBadge>
                </div>
              </td>

              <td class="px-4 py-3">
                <div class="font-mono text-xs text-cinnabar-accent">{{ row.error || '—' }}</div>
                <div class="mt-0.5 text-[11px] text-ink-muted">
                  {{ t('opsDesk.quarantine.attemptsTag', { count: row.attempts }) }}
                </div>
              </td>

              <td class="gs-tabular px-4 py-3 text-xs text-ink-secondary">
                {{ formatDateTime(row.quarantinedAt || row.queuedSince || row.receivedAt) }}
              </td>

              <td class="px-4 py-3 text-right">
                <UiButton variant="outline" size="xs" @click="openEventDrawer(row.eventId)">
                  <FileSearch class="size-3.5" :stroke-width="1.7" />
                  <span>{{ t('opsDesk.quarantine.inspectBtn') }}</span>
                </UiButton>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="nextCursor" class="flex justify-center">
        <UiButton variant="outline" size="sm" :loading="loadingMore" @click="loadEvents(true)">
          <Loader2 v-if="loadingMore" class="size-3.5 animate-spin" :stroke-width="1.75" />
          <span>{{ loadingMore ? t('opsDesk.common.loadingMore') : t('opsDesk.common.loadMore') }}</span>
        </UiButton>
      </div>
    </div>

    <!-- 事件详情与历史重放抽屉 -->
    <UiDrawer
      v-model:open="drawerOpen"
      size="lg"
      :title="t('opsDesk.quarantine.drawer.title')"
      :description="t('opsDesk.quarantine.drawer.desc')"
    >
      <div v-if="drawerLoading" class="flex items-center gap-2 py-8 text-xs text-ink-secondary">
        <Loader2 class="size-4 animate-spin text-brand-primary" :stroke-width="1.75" />
        <span>{{ t('opsDesk.quarantine.drawer.loading') }}</span>
      </div>

      <div v-else-if="drawerError" role="alert" class="gs-panel-cinnabar px-4 py-3 text-xs">
        {{ drawerError }}
      </div>

      <div v-else-if="detail" class="space-y-5">
        <!-- 重放资格横幅 -->
        <div
          class="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3.5"
          :class="canReplayCurrent ? 'border-pine-border bg-pine-bg text-pine-ink' : 'border-brass-border bg-brass-bg text-brass-ink'"
        >
          <div class="flex items-center gap-2 text-xs font-medium">
            <ShieldCheck v-if="canReplayCurrent" class="size-4 shrink-0" :stroke-width="1.75" />
            <ShieldAlert v-else class="size-4 shrink-0" :stroke-width="1.75" />
            <span>
              {{
                canReplayCurrent
                  ? t('opsDesk.quarantine.drawer.eligibleYes')
                  : t('opsDesk.quarantine.drawer.eligibleNo', { code: detail.replay?.code || 'DISABLED' })
              }}
            </span>
          </div>
          <UiButton
            size="xs"
            :disabled="!canReplayCurrent"
            data-gs="ops-quarantine-replay-open-btn"
            @click="openReplayDialog"
          >
            <Play class="size-3" :stroke-width="1.75" />
            <span>{{ t('opsDesk.quarantine.drawer.openReplayBtn') }}</span>
          </UiButton>
        </div>

        <!-- 基础信息 -->
        <div class="space-y-2">
          <h3 class="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
            {{ t('opsDesk.quarantine.drawer.sectionMeta') }}
          </h3>
          <div class="grid gap-2.5 rounded-md border border-border-subtle bg-surface-subtle p-3.5 text-xs sm:grid-cols-2">
            <div>
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.quarantine.drawer.fieldEventId') }}</div>
              <div class="mt-0.5 font-mono text-ink-primary break-all">{{ detail.eventId }}</div>
            </div>
            <div>
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.quarantine.drawer.fieldType') }}</div>
              <div class="mt-0.5 font-mono text-ink-primary">{{ detail.type }}</div>
            </div>
            <div>
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.quarantine.drawer.fieldStatus') }}</div>
              <div class="mt-0.5 font-mono text-ink-primary">{{ detail.status || '—' }}</div>
            </div>
            <div>
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.quarantine.drawer.fieldGeneration') }}</div>
              <div class="mt-0.5 font-mono text-ink-primary">{{ detail.generation }}</div>
            </div>
            <div>
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.quarantine.drawer.fieldAttempts') }}</div>
              <div class="mt-0.5 font-mono text-ink-primary">{{ detail.attempts }}</div>
            </div>
            <div>
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.quarantine.drawer.fieldError') }}</div>
              <div class="mt-0.5 font-mono text-cinnabar-accent">{{ detail.error || '—' }}</div>
            </div>
            <div>
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.quarantine.drawer.fieldOccurredAt') }}</div>
              <div class="mt-0.5 text-ink-primary">{{ formatDateTime(detail.occurredAt) }}</div>
            </div>
            <div>
              <div class="text-[11px] text-ink-muted">{{ t('opsDesk.quarantine.drawer.fieldQuarantinedAt') }}</div>
              <div class="mt-0.5 text-ink-primary">{{ formatDateTime(detail.quarantinedAt) }}</div>
            </div>
          </div>
        </div>

        <!-- 结构化诊断 -->
        <div class="space-y-2">
          <h3 class="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
            {{ t('opsDesk.quarantine.drawer.sectionDiagnostics') }}
          </h3>
          <pre class="max-h-48 overflow-auto rounded-md border border-border-subtle bg-shell p-3 font-mono text-[11px] leading-relaxed text-ink-primary">{{ diagnosticsJson }}</pre>
        </div>

        <!-- 历史重放记录 -->
        <div class="space-y-2">
          <div class="flex items-center justify-between">
            <h3 class="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
              {{ t('opsDesk.quarantine.drawer.sectionHistory') }}
            </h3>
            <span v-if="replaysTruncated" class="text-[11px] text-ink-muted">
              {{ t('opsDesk.quarantine.drawer.truncatedNotice') }}
            </span>
          </div>

          <div v-if="replayReceipts.length === 0" class="rounded-md border border-border-subtle bg-surface-subtle p-4 text-xs text-ink-muted">
            {{ t('opsDesk.quarantine.drawer.noReplays') }}
          </div>
          <div v-else class="gs-table-shell overflow-x-auto">
            <table class="w-full border-collapse text-left text-xs">
              <thead class="gs-table-head">
                <tr>
                  <th class="px-3 py-2">{{ t('opsDesk.quarantine.drawer.colOpStatus') }}</th>
                  <th class="px-3 py-2">{{ t('opsDesk.quarantine.drawer.colOpReason') }}</th>
                  <th class="px-3 py-2">{{ t('opsDesk.quarantine.drawer.colOpGen') }}</th>
                  <th class="px-3 py-2">{{ t('opsDesk.quarantine.drawer.colOpTime') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="op in replayReceipts" :key="op.id" class="gs-table-row">
                  <td class="px-3 py-2">
                    <UiBadge :tone="receiptStatusTone(op.status)" class="font-mono text-[11px]">
                      {{ op.status }}
                    </UiBadge>
                    <div v-if="op.resultCode" class="mt-0.5 font-mono text-[11px] text-ink-muted">
                      {{ op.resultCode }}
                    </div>
                  </td>
                  <td class="px-3 py-2">
                    <div class="font-mono text-[11px] text-ink-primary">{{ op.reason }}</div>
                    <div class="font-mono text-[11px] text-ink-muted">{{ op.ticketRef }} · {{ op.repairVersion }}</div>
                  </td>
                  <td class="px-3 py-2 font-mono text-[11px] text-ink-secondary">
                    {{ op.fromGeneration }} → {{ op.toGeneration ?? '—' }}
                  </td>
                  <td class="px-3 py-2 text-[11px] text-ink-secondary">
                    {{ formatDateTime(op.createdAt) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- 关联审计 -->
        <div class="space-y-2">
          <h3 class="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
            {{ t('opsDesk.quarantine.drawer.sectionAudits') }}
          </h3>
          <div v-if="replayAudits.length === 0" class="rounded-md border border-border-subtle bg-surface-subtle p-4 text-xs text-ink-muted">
            {{ t('opsDesk.quarantine.drawer.noAudits') }}
          </div>
          <div v-else class="gs-clean-list rounded-md border border-border-subtle bg-surface px-3">
            <div v-for="aud in replayAudits.slice(0, 15)" :key="aud.id" class="flex items-center justify-between gap-2 py-2 text-xs">
              <div class="min-w-0">
                <span class="font-mono text-ink-primary">{{ aud.action }}</span>
                <span class="ml-2 font-mono text-[11px] text-ink-muted">{{ aud.actorId }}</span>
              </div>
              <span class="shrink-0 text-[11px] text-ink-muted">{{ formatDateTime(aud.at) }}</span>
            </div>
          </div>
        </div>
      </div>

      <template #footer>
        <UiButton
          variant="outline"
          size="sm"
          :disabled="drawerLoading"
          @click="selectedEventId && fetchEventDetailAndReplays(localWorkspaceId.trim(), selectedEventId)"
        >
          <RefreshCw class="size-3.5" :stroke-width="1.7" />
          <span>{{ t('opsDesk.common.refresh') }}</span>
        </UiButton>
        <UiButton variant="secondary" size="sm" @click="drawerOpen = false">
          {{ t('opsDesk.common.close') }}
        </UiButton>
      </template>
    </UiDrawer>

    <!-- 受控重放二次确认对话框 -->
    <UiDialog
      v-model:open="replayDialogOpen"
      :title="t('opsDesk.quarantine.replayDialog.title')"
      :description="t('opsDesk.quarantine.replayDialog.desc', { nextGen: (detail?.generation ?? 0) + 1 })"
    >
      <div class="space-y-3.5">
        <div v-if="replaySubmitError" role="alert" class="gs-panel-cinnabar px-3 py-2 text-xs">
          {{ replaySubmitError }}
        </div>

        <div class="space-y-1">
          <div class="flex items-center justify-between">
            <label for="ops-replay-opkey" class="text-xs font-medium text-ink-primary">
              {{ t('opsDesk.quarantine.replayDialog.operationKeyLabel') }}
            </label>
            <button
              type="button"
              class="cursor-pointer text-[11px] font-medium text-brand-primary hover:underline"
              @click="replayOpKey = generateUuid()"
            >
              {{ t('opsDesk.quarantine.replayDialog.regenerateKey') }}
            </button>
          </div>
          <input
            id="ops-replay-opkey"
            v-model="replayOpKey"
            type="text"
            class="h-9 w-full rounded-sm border border-border-default bg-surface px-3 font-mono text-xs text-ink-primary"
          />
        </div>

        <div class="grid gap-3 sm:grid-cols-2">
          <div class="space-y-1">
            <span class="block text-xs font-medium text-ink-primary">
              {{ t('opsDesk.quarantine.replayDialog.expectedGenLabel') }}
            </span>
            <div class="flex h-9 items-center rounded-sm border border-border-subtle bg-shell px-3 font-mono text-xs text-ink-secondary">
              {{ detail?.generation ?? 0 }}
            </div>
          </div>

          <div class="space-y-1">
            <span class="block text-xs font-medium text-ink-primary">
              {{ t('opsDesk.quarantine.replayDialog.repairVersionLabel') }}
            </span>
            <UiSelect v-model="replayRepairVersion" :options="repairVersionOptions" class="h-9 w-full" />
          </div>
        </div>

        <div class="space-y-1">
          <span class="block text-xs font-medium text-ink-primary">
            {{ t('opsDesk.quarantine.replayDialog.reasonLabel') }}
          </span>
          <UiSelect v-model="replayReason" :options="reasonOptions" class="h-9 w-full" />
        </div>

        <div class="space-y-1">
          <label for="ops-replay-ticket" class="block text-xs font-medium text-ink-primary">
            {{ t('opsDesk.quarantine.replayDialog.ticketRefLabel') }}
          </label>
          <input
            id="ops-replay-ticket"
            v-model="replayTicketRef"
            type="text"
            maxlength="64"
            :placeholder="t('opsDesk.quarantine.replayDialog.ticketRefPlaceholder')"
            class="h-9 w-full rounded-sm border border-border-default bg-surface px-3 font-mono text-xs text-ink-primary placeholder:font-sans placeholder:text-ink-muted"
          />
        </div>
      </div>

      <template #footer>
        <UiButton variant="outline" size="sm" :disabled="replaySubmitting" @click="replayDialogOpen = false">
          {{ t('opsDesk.common.cancel') }}
        </UiButton>
        <UiButton size="sm" :loading="replaySubmitting" data-gs="ops-quarantine-replay-confirm-btn" @click="submitReplay">
          {{ t('opsDesk.quarantine.replayDialog.submit') }}
        </UiButton>
      </template>
    </UiDialog>
  </section>
</template>
