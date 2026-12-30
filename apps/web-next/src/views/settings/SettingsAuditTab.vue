<script setup lang="ts">
import { AUDIT_ACTION_KEY_MAP, formatAuditActorLabel } from '@/domains/settings/audit-format';
import { errorFormatter } from '@/utils/api-error';
import { useQuery } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Filter,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from '@lucide/vue';
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { listTenantAuditLogs, type TenantAuditEntry } from '@/api/domains/settings';
import { queryKeys } from '@/api/query-keys';
import { GainosOpticalIcon } from '@/assets/brand';
import { toast, UiButton, UiInput } from '@/components/ui';
import { useSessionStore } from '@/stores/session';
import { copyText } from '@/utils/clipboard';

const { t } = useI18n();
const sessionStore = useSessionStore();
const isAdmin = computed(() => sessionStore.isAdmin);

const actorLabel = (id: string | null) => formatAuditActorLabel(id, t('settings.audit.systemActor'));
const commonActions: Record<string, string> = {
  ...AUDIT_ACTION_KEY_MAP,
  'auth.login': 'settings.audit.signIn',
  'auth.logout': 'settings.audit.signOut',
  'acquisition.task_run.start': 'settings.audit.startSourcing',
  'bff.request': 'settings.audit.serviceRequest',
  'enterprise.employee.created': 'settings.audit.employeeCreated',
  'enterprise.employee.paused': 'settings.audit.employeePaused',
  'enterprise.employee.resumed': 'settings.audit.employeeResumed',
  'enterprise.employee.assigned': 'settings.audit.employeeAssigned',
  'enterprise.employee.cancelled': 'settings.audit.employeeCancelled',
  'enterprise.employee.resent': 'settings.audit.employeeResent',
  'members.change_role': 'settings.audit.roleChanged',
};
function describeAction(entry: TenantAuditEntry, fallback = t('settings.audit.otherAction')) {
  const { action, detail } = entry;
  if (action === 'members.change_role' && detail && typeof detail === 'object' && 'role' in detail) {
    if (detail.role === 'admin') return t('settings.audit.promoted');
    if (detail.role === 'member') return t('settings.audit.demoted');
  }
  return actionLabel(entry.action) ?? fallback;
}
function actionLabel(action: string) {
  return Object.hasOwn(commonActions, action) ? t(commonActions[action]!) : undefined;
}
function exportSummary() {
  const cell = (value: string) => '"' + value.replace(/^([=+@\-\t\r])/, "'$1").replaceAll('"', '""') + '"';
  const rows = entries.value.map(entry => [entry.at, describeAction(entry, entry.action), actorLabel(entry.actorId)]);
  const csv = rows.map(row => row.map(cell).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  link.download = 'audit-summary.csv';
  link.click();
  URL.revokeObjectURL(link.href);
}

const PAGE_LIMIT = 30;
const MAX_SANITIZE_DEPTH = 6;
const SENSITIVE_KEY_RE =
  /(actor_?id|password|passwd|passphrase|smtp_?pass|imap_?pass|secret|token|access_?token|refresh_?token|session_?id|cookie|authorization|api_?key|private_?key|credential)/i;

const draftFilter = reactive({
  action: '',
  from: '',
  to: '',
});
const actionOptions = computed(() => Object.entries(commonActions).map(([code, key]) => ({ code, label: t(key) })));
watch(actionOptions, (next, previous) => {
  const selected = previous.find(option => option.label === draftFilter.action);
  if (selected) draftFilter.action = next.find(option => option.code === selected.code)?.label ?? selected.code;
});

const appliedFilter = reactive({
  action: '',
  from: '',
  to: '',
});

const entries = ref<TenantAuditEntry[]>([]);
const nextCursor = ref<string | null>(null);
const totalCount = ref(0);
const loadingMore = ref(false);
const expandedIds = ref<Record<string, boolean>>({});

const queryParams = computed(() => ({
  limit: PAGE_LIMIT,
  ...(appliedFilter.action ? { action: appliedFilter.action } : {}),
  ...(appliedFilter.from ? { from: appliedFilter.from } : {}),
  ...(appliedFilter.to ? { to: appliedFilter.to } : {}),
}));

const auditQuery = useQuery({
  queryKey: computed(() => queryKeys.settings.auditQuery(queryParams.value)),
  queryFn: ({ signal }) => listTenantAuditLogs(queryParams.value, signal),
  enabled: isAdmin,
  staleTime: 15_000,
});

watch(
  () => auditQuery.data.value,
  (page) => {
    if (!page) return;
    entries.value = [...page.entries];
    nextCursor.value = page.nextCursor;
    totalCount.value = page.total;
  },
  { immediate: true },
);

const formatError = errorFormatter(() => t('common.unknownError'));

function formatTime(iso: string): string {
  const parsed = dayjs(iso);
  return parsed.isValid() ? parsed.format('YYYY-MM-DD HH:mm:ss') : iso;
}

function applyFilters() {
  const action = draftFilter.action.trim();
  appliedFilter.action = actionOptions.value.find(option => option.label === action)?.code ?? action;
  appliedFilter.from = draftFilter.from.trim();
  appliedFilter.to = draftFilter.to.trim();
  expandedIds.value = {};
}

function resetFilters() {
  draftFilter.action = '';
  draftFilter.from = '';
  draftFilter.to = '';
  applyFilters();
}

async function loadMoreEntries() {
  if (!nextCursor.value || loadingMore.value || !isAdmin.value) return;
  loadingMore.value = true;
  const source = queryParams.value;
  const initialPage = auditQuery.data.value;
  try {
    const page = await listTenantAuditLogs({
      ...queryParams.value,
      cursor: nextCursor.value,
    });
    if (!isAdmin.value || source !== queryParams.value || initialPage !== auditQuery.data.value) return;
    const seen = new Set(entries.value.map((e) => e.id));
    for (const item of page.entries) {
      if (!seen.has(item.id)) {
        entries.value.push(item);
      }
    }
    nextCursor.value = page.nextCursor;
    totalCount.value = page.total;
  } catch (err) {
    toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
  } finally {
    loadingMore.value = false;
  }
}

function toggleDetail(id: string) {
  expandedIds.value = {
    ...expandedIds.value,
    [id]: !expandedIds.value[id],
  };
}

interface DetailPair {
  key: string;
  value: string;
  redacted: boolean;
}

function sanitizeDetailValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (depth >= MAX_SANITIZE_DEPTH || seen.has(value)) return '[Object]';
  seen.add(value);
  if (Array.isArray(value)) {
    const sanitizedArray = value.map((item) => sanitizeDetailValue(item, depth + 1, seen));
    seen.delete(value);
    return sanitizedArray;
  }
  const redactedLabel = t('settings.audit.redactedValue');
  const sanitizedObj: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      sanitizedObj[k] = redactedLabel;
    } else {
      sanitizedObj[k] = sanitizeDetailValue(v, depth + 1, seen);
    }
  }
  seen.delete(value);
  return sanitizedObj;
}

function serializeSafeValue(value: unknown, depth = 0): string {
  const sanitized = sanitizeDetailValue(value, depth);
  if (sanitized === null || sanitized === undefined) return '—';
  return typeof sanitized === 'object' ? JSON.stringify(sanitized) : String(sanitized);
}

function extractSafeDetailPairs(detail: unknown): DetailPair[] {
  if (detail === null || detail === undefined) return [];
  const redactedLabel = t('settings.audit.redactedValue');
  if (typeof detail !== 'object') {
    return [{ key: 'summary', value: String(detail), redacted: false }];
  }
  if (Array.isArray(detail)) {
    const preview = detail
      .slice(0, 6)
      .map((item) => serializeSafeValue(item, 1))
      .join(', ');
    const formatted = detail.length > 6 ? `${preview} (+${detail.length - 6})` : preview || '[]';
    return [
      {
        key: 'items',
        value: formatted.length > 180 ? `${formatted.slice(0, 180)}…` : formatted,
        redacted: formatted.includes(redactedLabel),
      },
    ];
  }
  const pairs: DetailPair[] = [];
  const walk = (obj: Record<string, unknown>, prefix = '', depth = 0) => {
    for (const [rawKey, rawVal] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}.${rawKey}` : rawKey;
      if (SENSITIVE_KEY_RE.test(rawKey)) {
        pairs.push({ key: fullKey, value: redactedLabel, redacted: true });
        continue;
      }
      if (rawVal === null || rawVal === undefined) {
        pairs.push({ key: fullKey, value: '—', redacted: false });
      } else if (Array.isArray(rawVal)) {
        const preview = rawVal
          .slice(0, 6)
          .map((item) => serializeSafeValue(item, depth + 1))
          .join(', ');
        const formatted = rawVal.length > 6 ? `${preview} (+${rawVal.length - 6})` : preview || '[]';
        pairs.push({
          key: fullKey,
          value: formatted.length > 180 ? `${formatted.slice(0, 180)}…` : formatted,
          redacted: formatted.includes(redactedLabel),
        });
      } else if (typeof rawVal === 'object' && depth < 2) {
        walk(rawVal as Record<string, unknown>, fullKey, depth + 1);
      } else {
        const str = typeof rawVal === 'object' ? serializeSafeValue(rawVal, depth + 1) : String(rawVal);
        pairs.push({
          key: fullKey,
          value: str.length > 180 ? `${str.slice(0, 180)}…` : str,
          redacted: str.includes(redactedLabel),
        });
      }
    }
  };
  walk(detail as Record<string, unknown>);
  return pairs;
}

async function handleCopy(text: string) {
  const ok = await copyText(text);
  if (ok) toast.success(t('settings.common.copied'));
  else toast.error(t('settings.common.copyFailed'));
}
</script>

<template>
  <div class="space-y-5" data-gs="settings-audit-tab">
    <!-- 顶部说明与筛选条 -->
    <section class="space-y-4 border-b border-border-subtle pb-5" data-gs="settings-audit-filters">
      <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div class="flex items-start gap-3">
          <div class="inline-flex size-7 shrink-0 items-center justify-center">
            <GainosOpticalIcon name="vault" :size="18" />
          </div>
          <div class="space-y-1">
            <h2 class="font-display text-base font-semibold text-ink-primary">
              {{ t('settings.audit.title') }}
            </h2>
            <p class="text-xs leading-relaxed text-ink-secondary">
              {{ t('settings.audit.desc') }}
            </p>
          </div>
        </div>
        <span class="inline-flex shrink-0 items-center gap-1.5 text-xs text-ink-secondary">
          <ShieldCheck :size="13" aria-hidden="true" />
          {{ t('settings.audit.privacyBadge') }}
        </span>
      </div>

      <form class="grid min-w-0 gap-3 sm:grid-cols-2 sm:items-end xl:grid-cols-[minmax(0,1fr)_11rem_11rem_auto]" @submit.prevent="applyFilters">
        <div class="min-w-0 space-y-1.5 sm:col-span-2 xl:col-span-1">
          <label for="audit-action-filter" class="text-xs font-medium text-ink-secondary">
            {{ t('settings.audit.filterActionLabel') }}
          </label>
          <UiInput
            id="audit-action-filter"
            list="settings-employee-actions"
            v-model="draftFilter.action"
            :placeholder="t('settings.audit.filterActionPlaceholder')"
          />
          <datalist id="settings-employee-actions">
            <option v-for="option in actionOptions" :key="option.code" :value="option.label" />
          </datalist>
        </div>
        <div class="min-w-0 space-y-1.5">
          <label for="audit-from-filter" class="text-xs font-medium text-ink-secondary">
            {{ t('settings.audit.filterFromLabel') }}
          </label>
          <UiInput id="audit-from-filter" v-model="draftFilter.from" type="date" />
        </div>
        <div class="min-w-0 space-y-1.5">
          <label for="audit-to-filter" class="text-xs font-medium text-ink-secondary">
            {{ t('settings.audit.filterToLabel') }}
          </label>
          <UiInput id="audit-to-filter" v-model="draftFilter.to" type="date" />
        </div>
        <div class="flex flex-wrap items-center gap-2 sm:col-span-2 sm:justify-end xl:col-span-1">
          <UiButton type="submit" variant="primary" size="sm" data-gs="settings-audit-filter-btn">
            <Filter :size="14" />
            {{ t('settings.audit.applyFilterBtn') }}
          </UiButton>
          <UiButton type="button" variant="outline" size="sm" @click="resetFilters">
            <RotateCcw :size="14" />
            {{ t('settings.common.reset') }}
          </UiButton>
          <UiButton
            type="button"
            variant="ghost"
            size="sm"
            :aria-label="t('settings.common.refresh')"
            :loading="auditQuery.isFetching.value"
            @click="auditQuery.refetch()"
          >
            <RefreshCw :size="14" />
          </UiButton>
        </div>
      </form>
    </section>

    <!-- 审计日志列表 -->
    <section class="min-w-0 border-b border-border-subtle" data-gs="settings-audit-list">
      <div v-if="auditQuery.isSuccess.value" class="flex flex-wrap items-center justify-between gap-2 rounded-sm bg-shell px-3 py-2 text-xs text-ink-secondary">
        <span class="gs-tabular font-medium">
          {{ t('settings.audit.totalSummary', { total: totalCount }) }}
        </span>
        <UiButton v-if="isAdmin && entries.length" variant="outline" size="xs" @click="exportSummary">{{ t('common.auditExport') }}</UiButton>
      </div>

      <div v-if="auditQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
        {{ t('settings.common.loading') }}
      </div>
      <div
        v-else-if="auditQuery.isError.value"
        class="m-5 flex items-center justify-between gap-3 rounded-md border border-cinnabar-border bg-cinnabar-bg px-4 py-3 text-xs text-cinnabar-ink"
      >
        <span>{{ formatError(auditQuery.error.value) }}</span>
        <UiButton variant="outline" size="xs" @click="auditQuery.refetch()">
          {{ t('settings.common.refresh') }}
        </UiButton>
      </div>
      <div v-else-if="entries.length === 0" class="p-10 text-center">
        <div class="mx-auto inline-flex size-12 items-center justify-center rounded-xl border border-brand-border bg-brand-tint">
          <GainosOpticalIcon name="vault" :size="24" />
        </div>
        <h3 class="mt-3 font-display text-sm font-semibold text-ink-primary">
          {{ t('settings.audit.emptyTitle') }}
        </h3>
        <p class="mx-auto mt-1 max-w-md text-xs text-ink-secondary">
          {{ t('settings.audit.emptyDesc') }}
        </p>
        <UiButton class="mt-4" variant="outline" size="sm" @click="resetFilters">
          {{ t('settings.common.reset') }}
        </UiButton>
      </div>
      <div v-else class="divide-y divide-border-subtle">
        <article
          v-for="entry in entries"
          :key="entry.id"
          class="gs-table-row px-3 py-3.5 [overflow-wrap:anywhere]"
          :class="{ 'gs-row-selected': expandedIds[entry.id] }"
          data-gs="settings-audit-entry"
        >
          <div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-sm font-semibold text-ink-primary">{{ describeAction(entry) }}</span>
                <span class="gs-tabular font-mono text-xs text-ink-muted">
                  {{ formatTime(entry.at) }}
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-secondary">
                <span class="inline-flex items-center gap-1">
                  <strong class="font-medium text-ink-primary">{{ t('settings.audit.colActor') }}:</strong>
                  <span class="min-w-0 font-mono">{{ actorLabel(entry.actorId) }}</span>
                  <UiButton
                    v-if="actorLabel(entry.actorId)"
                    variant="ghost"
                    size="xs"
                    class="h-5 px-1"
                    :title="t('settings.common.copy')"
                    :aria-label="t('settings.common.copy')"
                    @click="handleCopy(actorLabel(entry.actorId))"
                  >
                    <Copy :size="11" />
                  </UiButton>
                </span>
              </div>
            </div>

            <div class="shrink-0">
              <UiButton
                variant="outline"
                size="xs"
                data-gs="settings-audit-toggle-detail"
                :aria-expanded="Boolean(expandedIds[entry.id])"
                @click="toggleDetail(entry.id)"
              >
                <ChevronDown v-if="expandedIds[entry.id]" :size="13" />
                <ChevronRight v-else :size="13" />
                {{ expandedIds[entry.id] ? t('settings.audit.collapseDetail') : t('settings.audit.expandDetail') }}
              </UiButton>
            </div>
          </div>

          <div
            v-if="expandedIds[entry.id]"
            class="mt-3 border-t border-border-subtle pt-3"
            data-gs="settings-audit-detail-panel"
          >
            <dl class="grid grid-cols-1 gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
              <div>
                <dt class="font-medium text-ink-secondary">{{ t('settings.audit.colTarget') }}</dt>
                <dd>{{ entry.target || t('settings.common.none') }}</dd>
              </div>
              <div>
                <dt class="font-medium text-ink-secondary">{{ t('settings.audit.actionCode') }}</dt>
                <dd class="font-mono">{{ entry.action }} · {{ entry.realm }}</dd>
              </div>
              <div
                v-for="pair in extractSafeDetailPairs(entry.detail)"
                :key="pair.key"
                class="flex flex-col gap-0.5"
              >
                <dt class="font-mono text-[11px] font-medium text-ink-muted">{{ pair.key }}</dt>
                <dd
                  class="break-all"
                  :class="pair.redacted ? 'font-medium text-brass-ink' : 'text-ink-primary'"
                >
                  {{ pair.value }}
                </dd>
              </div>
            </dl>
          </div>
        </article>
      </div>

      <!-- 游标翻页底栏 -->
      <div
        v-if="entries.length > 0"
        class="flex items-center justify-center border-t border-border-subtle bg-shell/40 px-5 py-3.5"
      >
        <UiButton
          v-if="nextCursor"
          variant="outline"
          size="sm"
          :loading="loadingMore"
          data-gs="settings-audit-load-more"
          @click="loadMoreEntries"
        >
          {{ loadingMore ? t('settings.common.loadingMore') : t('settings.common.loadMore') }}
        </UiButton>
        <span v-else class="text-xs text-ink-muted">{{ t('settings.common.noMore') }}</span>
      </div>
    </section>
  </div>
</template>
