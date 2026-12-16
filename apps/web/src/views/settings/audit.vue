<script lang="ts" setup>
/**
 * 设置 → 操作审计（v3.0 ch07 P5b-13 / QW15/QW20）。
 * 游标分页（at+id 复合键）+ 动作/日期筛选 + 已加载内 CSV 导出；筛选条件进 URL，
 * 刷新/分享不丢状态。按当前工作空间 tenant 审计隔离（仅管理员可查）。
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { useUserStore } from '@vben/stores';
import { Alert, Skeleton, Button, DatePicker, Table } from 'ant-design-vue';

import { formatDate, formatDateTime, maskEmailLocalPart } from '@gain-saas/shared';

import EmptyState from '#/components/gainos/empty-state.vue';
import SettingsShell from '#/components/gainos/settings-shell.vue';
import GsSelect from '#/components/gainos/ui/gs-select.vue';

import { $t } from '#/locales';

import { failureText, gainosApi, type AuditEntry } from '#/api/gainos';

defineOptions({ name: 'SettingsAudit' });

const route = useRoute();
const router = useRouter();
const userStore = useUserStore();
const currentUserId = computed(() => userStore.userInfo?.userId ?? null);

const entries = ref<AuditEntry[]>([]);
const total = ref<number | null>(null);
const nextCursor = ref<null | string>(null);
const loading = ref(true);
const loadingMore = ref(false);
const error = ref<{ title: string; next?: string } | null>(null);

const filters = reactive({ action: '', from: '', to: '' });
const applied = ref({ action: '', from: '', to: '' });
const exporting = ref(false);

const KNOWN_ACTIONS = [
  'auth.login',
  'bff.request',
  'member.invite',
  'members.join_request.submit',
  'members.join_request.approve',
  'members.join_request.reject',
  'members.join_request.expire',
  'role.change',
  'member.remove',
  'outreach.batch.create',
  'outreach.batch.approve',
  'outreach.draft.create',
  'outreach.send',
  'channel.create',
  'channel.probe',
  'deletion.request',
  'claim.approve',
  'claim.reject',
  'publish_batch.created',
  'publish_task.reconciled',
  'publish_task.withdrawn',
  'publish_task.deleted',
  'publish_task.marked_deleted',
  'publish_task.unmarked_deleted',
  'publish_draft.created',
  'publish_draft.updated',
  'publish_draft.deleted',
] as const;

const ACTION_KEY_MAP: Record<(typeof KNOWN_ACTIONS)[number], string> = {
  'auth.login': 'gainosP0.audit.actionName.authLogin',
  'bff.request': 'gainosP0.audit.actionName.bffRequest',
  'member.invite': 'gainosP0.audit.actionName.memberInvite',
  'members.join_request.submit': 'gainosP0.audit.actionName.joinRequestSubmit',
  'members.join_request.approve': 'gainosP0.audit.actionName.joinRequestApprove',
  'members.join_request.reject': 'gainosP0.audit.actionName.joinRequestReject',
  'members.join_request.expire': 'gainosP0.audit.actionName.joinRequestExpire',
  'role.change': 'gainosP0.audit.actionName.roleChange',
  'member.remove': 'gainosP0.audit.actionName.memberRemove',
  'outreach.batch.create': 'gainosP0.audit.actionName.outreachBatchCreate',
  'outreach.batch.approve': 'gainosP0.audit.actionName.outreachBatchApprove',
  'outreach.draft.create': 'gainosP0.audit.actionName.outreachDraftCreate',
  'outreach.send': 'gainosP0.audit.actionName.outreachSend',
  'channel.create': 'gainosP0.audit.actionName.channelCreate',
  'channel.probe': 'gainosP0.audit.actionName.channelProbe',
  'deletion.request': 'gainosP0.audit.actionName.deletionRequest',
  'claim.approve': 'gainosP0.audit.actionName.claimApprove',
  'claim.reject': 'gainosP0.audit.actionName.claimReject',
  'publish_batch.created': 'gainos.audit.actionName.publishBatchCreate',
  'publish_task.reconciled': 'gainos.audit.actionName.publishTaskReconcile',
  'publish_task.withdrawn': 'gainos.audit.actionName.publishTaskWithdraw',
  'publish_task.deleted': 'gainos.audit.actionName.publishTaskDelete',
  'publish_task.marked_deleted': 'gainos.audit.actionName.publishTaskMarkDeleted',
  'publish_task.unmarked_deleted': 'gainos.audit.actionName.publishTaskUnmarkDeleted',
  'publish_draft.created': 'gainos.audit.actionName.publishDraftCreate',
  'publish_draft.updated': 'gainos.audit.actionName.publishDraftUpdate',
  'publish_draft.deleted': 'gainos.audit.actionName.publishDraftDelete',
};

const actionLabels = computed<Record<string, string>>(() =>
  Object.fromEntries(
    KNOWN_ACTIONS.map((action) => [
      action,
      $t(ACTION_KEY_MAP[action] as Parameters<typeof $t>[0]),
    ]),
  ),
);

const actionOptions = computed(() =>
  KNOWN_ACTIONS.map((action) => ({
    value: action,
    label: actionLabels.value[action] ?? action,
  })),
);

const actionFilterValue = computed<string | undefined>({
  get: () => filters.action || undefined,
  set: (value) => {
    filters.action = typeof value === 'string' ? value : '';
  },
});

function actionLabel(action?: string | null): string {
  return (action && actionLabels.value[action]) || action || '—';
}

const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function actorLabel(actorId?: string | null): string {
  const raw = (actorId ?? '').trim();
  if (!raw) return '—';
  const lower = raw.toLowerCase();
  if (lower === 'system' || lower.startsWith('service:') || lower.startsWith('gain-saas:')) {
    return $t('gainos.audit.actorSystem');
  }
  if (raw.includes('@')) return maskEmailLocalPart(raw);
  if (UUID_EXACT_RE.test(raw)) {
    const shortId = `${lower.slice(0, 4)}…${lower.slice(-4)}`;
    if (currentUserId.value && currentUserId.value.toLowerCase() === lower) {
      return $t('gainos.audit.actorCurrentUser', { id: shortId });
    }
    return $t('gainos.audit.actorMember', { id: shortId });
  }
  return '—';
}

function shortTarget(target?: string | null): string {
  if (!target) return '—';
  const uuid = target.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (uuid) return `${target.replace(uuid[0], `#${uuid[0].slice(0, 8)}`)}`;
  return target;
}

function fmtTime(value: string): string {
  return formatDateTime(value) || '—';
}

function fmtDetail(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** YYYY-MM-DD ↔ dayjs（antd DatePicker 的值类型）。 */
function toDate(value: string): string | undefined {
  return value || undefined;
}

function fromDate(value?: string | null): string {
  return value ?? '';
}

function readQuery(): void {
  const q = route.query;
  filters.action = typeof q.action === 'string' ? q.action : '';
  filters.from = typeof q.from === 'string' ? q.from : '';
  filters.to = typeof q.to === 'string' ? q.to : '';
  applied.value = { action: filters.action, from: filters.from, to: filters.to };
}

function syncQuery(): void {
  const query: Record<string, string> = {};
  if (applied.value.action) query.action = applied.value.action;
  if (applied.value.from) query.from = applied.value.from;
  if (applied.value.to) query.to = applied.value.to;
  void router.replace({ query });
}

async function load(reset = true): Promise<void> {
  if (reset) loading.value = true;
  else loadingMore.value = true;
  error.value = null;
  try {
    const data = await gainosApi.audit({
      ...(applied.value.action ? { action: applied.value.action } : {}),
      ...(applied.value.from ? { from: applied.value.from } : {}),
      ...(applied.value.to ? { to: applied.value.to } : {}),
      ...(reset ? {} : { cursor: nextCursor.value ?? undefined }),
      limit: 100,
    });
    // 空响应按空页处理，避免把 null.entries 的运行时错误暴露给用户。
    const page = data ?? {
      entries: [] as AuditEntry[],
      nextCursor: null as string | null,
      total: 0,
    };
    entries.value = reset ? (page.entries ?? []) : [...entries.value, ...(page.entries ?? [])];
    total.value = typeof page.total === 'number' ? page.total : null;
    nextCursor.value = page.nextCursor ?? null;
  } catch (err) {
    error.value = failureText(err);
    if (reset) entries.value = [];
  } finally {
    loading.value = false;
    loadingMore.value = false;
  }
}

function applyFilters(): void {
  applied.value = { action: filters.action.trim(), from: filters.from, to: filters.to };
  syncQuery();
  void load(true);
}

function resetFilters(): void {
  filters.action = '';
  filters.from = '';
  filters.to = '';
  applied.value = { action: '', from: '', to: '' };
  syncQuery();
  void load(true);
}

function exportCsv(): void {
  if (entries.value.length === 0) return;
  exporting.value = true;
  try {
    const escape = (value: string): string => `"${value.replaceAll('"', '""')}"`;
    const rows = [
      [
        $t('gainos.audit.time'),
        $t('gainos.audit.actor'),
        $t('gainos.audit.action'),
        $t('gainos.audit.target'),
        $t('gainos.audit.detail'),
      ],
      ...entries.value.map((entry) => [
        fmtTime(entry.at),
        actorLabel(entry.actorId),
        actionLabel(entry.action),
        shortTarget(entry.target),
        fmtDetail(entry.detail),
      ]),
    ];
    const csv = rows.map((row) => row.map(escape).join(',')).join('\r\n');
    const blob = new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `audit-${formatDate(new Date())}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  } finally {
    exporting.value = false;
  }
}

const loadedLabel = computed(() =>
  total.value === null
    ? $t('gainos.audit.loaded', { count: entries.value.length })
    : $t('gainos.audit.totalLoaded', {
        count: total.value,
        loaded: entries.value.length,
      }),
);

const columns = computed(() => [
  { key: 'at', dataIndex: 'at', title: $t('gainos.audit.time'), width: 170 },
  { key: 'actorId', dataIndex: 'actorId', title: $t('gainos.audit.actor'), width: 160 },
  { key: 'action', dataIndex: 'action', title: $t('gainos.audit.action'), width: 180 },
  { key: 'target', dataIndex: 'target', title: $t('gainos.audit.target'), width: 220 },
  { key: 'detail', dataIndex: 'detail', title: $t('gainos.audit.detail') },
]);

onMounted(() => {
  readQuery();
  void load(true);
});
</script>

<template>
  <SettingsShell :subtitle="$t('gainos.audit.subtitle')" :title="$t('gainos.audit.title')">
    <template #actions>
      <Button :disabled="entries.length === 0 || exporting" :loading="exporting" @click="exportCsv">
        {{ exporting ? $t('gainos.audit.exporting') : $t('gainos.audit.exportCsv') }}
      </Button>
      <Button @click="load(true)">{{ $t('gainos.common.refresh') }}</Button>
    </template>

    <form class="au__filters" @submit.prevent="applyFilters">
      <div class="au__field">
        <span>{{ $t('gainos.audit.filterAction') }}</span>
        <div class="au__action-select">
          <GsSelect
            v-model="actionFilterValue"
            :aria-label="$t('gainos.audit.filterAction')"
            :options="actionOptions"
            :placeholder="$t('gainosP0.audit.actionPlaceholder')"
            allow-clear
            option-filter-prop="label"
            show-search
            style="width: 100%"
          />
        </div>
      </div>
      <label class="au__field">
        <span>{{ $t('gainos.audit.filterFrom') }}</span>
        <DatePicker
          :value="toDate(filters.from)"
          value-format="YYYY-MM-DD"
          @update:value="(v) => (filters.from = fromDate(String(v ?? '')))"
        />
      </label>
      <label class="au__field">
        <span>{{ $t('gainos.audit.filterTo') }}</span>
        <DatePicker
          :value="toDate(filters.to)"
          value-format="YYYY-MM-DD"
          @update:value="(v) => (filters.to = fromDate(String(v ?? '')))"
        />
      </label>
      <div class="au__filter-actions">
        <Button type="primary" html-type="submit">{{ $t('gainos.audit.applyFilters') }}</Button>
        <Button @click="resetFilters">{{ $t('gainos.audit.resetFilters') }}</Button>
      </div>
    </form>

    <div v-if="loading" class="au__loading" role="status">
      <Skeleton active :title="false" :paragraph="{ rows: 5 }" />
      <span class="au__sr-only">{{ $t('gainos.common.loading') }}</span>
    </div>
    <Alert
      v-else-if="error"
      :message="error.title"
      :description="error.next"
      role="alert"
      show-icon
      type="warning"
    >
      <template #action>
        <Button size="small" @click="load(true)">{{ $t('gainos.common.retry') }}</Button>
      </template>
    </Alert>
    <section v-else class="au__card">
      <div class="au__meta">
        <span>{{ loadedLabel }}</span>
      </div>
      <EmptyState v-if="entries.length === 0" :title="$t('gainos.audit.empty')">
        <template #actions>
          <Button type="primary" @click="$router.push('/workspace')">{{ $t('gainos.menu.groupWorkspace') }}</Button>
          <Button @click="$router.push('/settings/members')">{{ $t('gainos.members.title') }}</Button>
        </template>
      </EmptyState>
      <Table
        v-else
        :columns="columns"
        :data-source="entries"
        :pagination="false"
        :scroll="{ x: 920 }"
        row-key="id"
        size="small"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'at'">{{ fmtTime(record.at) }}</template>
          <template v-else-if="column.key === 'actorId'">
            <span>{{ actorLabel(record.actorId) }}</span>
          </template>
          <template v-else-if="column.key === 'action'"><span>{{ actionLabel(record.action) }}</span></template>
          <template v-else-if="column.key === 'target'">
            <span :title="record.target || ''">{{ shortTarget(record.target) }}</span>
          </template>
          <template v-else-if="column.key === 'detail'">
            <span class="au__detail">{{ fmtDetail(record.detail) }}</span>
          </template>
        </template>
      </Table>
      <p v-if="nextCursor" class="au__more">
        <Button :disabled="loadingMore" :loading="loadingMore" size="small" @click="load(false)">
          {{ loadingMore ? $t('gainos.common.loading') : $t('gainos.audit.loadMore') }}
        </Button>
      </p>
    </section>
  </SettingsShell>
</template>

<style scoped>
.au__filters {
  display: flex;
  gap: 12px;
  align-items: flex-end;
  flex-wrap: wrap;
  border: 1px solid var(--gs-border);
  border-radius: 12px;
  background: var(--gs-surface);
  padding: 12px 14px;
}
.au__field {
  display: grid;
  gap: 4px;
  font-size: 12px;
  color: var(--gs-fg-muted);
}
.au__action-select {
  min-width: 200px;
}
.au__filter-actions {
  display: flex;
  gap: 8px;
}
.au__loading { display: flex; align-items: center; gap: 10px; justify-content: center; padding: 32px; color: var(--gs-fg-subtle); font-size: 13px; background: var(--gs-surface); border: 1px dashed var(--gs-border-dashed); border-radius: 14px; }
.au__spinner {
  width: 16px; height: 16px; border-radius: 50%;
  border: 2px solid var(--gs-border-strong); border-top-color: var(--gs-accent);
  animation: au-spin 0.8s linear infinite;
}
@keyframes au-spin { to { transform: rotate(360deg); } }
.au__meta {
  display: flex;
  justify-content: space-between;
  padding: 10px 14px;
  font-size: 12px;
  color: var(--gs-fg-subtle);
  border-bottom: 1px solid var(--gs-border);
}
.au__card { background: var(--gs-surface); border: 1px solid var(--gs-border); border-radius: 14px; overflow: auto; }
.au__detail { word-break: break-all; color: var(--gs-fg-muted); }
.au__more { margin: 0; padding: 10px 14px; text-align: right; border-top: 1px solid var(--gs-border); }
.au__sr-only {
  position: absolute;
  width: 1px; height: 1px;
  margin: -1px; padding: 0; border: 0;
  clip: rect(0 0 0 0); clip-path: inset(50%);
  overflow: hidden; white-space: nowrap;
}
</style>
