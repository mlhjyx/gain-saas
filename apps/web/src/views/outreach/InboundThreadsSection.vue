<script lang="ts" setup>
import type {
  InboundAttributionTargetKind,
  InboundAttributionTargetsView,
  InboundMessageMatchedBy,
  InboundOriginKind,
  InboundOutboundCandidateView,
  InboundThreadAuditEntryView,
  InboundThreadDetailView,
  InboundThreadSummaryView,
} from '#/api/outreach-inbound-threads';

import { computed, onUnmounted, ref, watch } from 'vue';

import { formatDateTime } from '@gain-saas/shared';
import { Alert, Button, Input, Select, Space, Table } from 'ant-design-vue';

import { failureText } from '#/api/gainos';
import { outreachInboundThreadsApi } from '#/api/outreach-inbound-threads';
import AsyncSection from '#/components/gainos/async-section.vue';
import EmptyState from '#/components/gainos/empty-state.vue';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsDrawer from '#/components/gainos/ui/gs-drawer.vue';
import GsSegmented from '#/components/gainos/ui/gs-segmented.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { feedback } from '#/feedback';
import { $t } from '#/locales';

defineOptions({ name: 'InboundThreadsSection' });

const props = defineProps<{ feed?: boolean }>();
const PAGE_SIZE = 20;
const feedRows = ref<InboundThreadSummaryView[]>([]);
const hasMore = ref(false);
let listSequence = 0;
let drawerSequence = 0;
let targetSequence = 0;

const rows = ref<InboundThreadSummaryView[]>([]);
const total = ref(0);
const currentPage = ref(1);
const loading = ref(false);
const error = ref<{ next?: string; title: string } | null>(null);
const statusFilter = ref<'all' | 'attributed' | 'unassigned'>('all');
const originFilter = ref<'all' | 'legacy_pending' | 'offsite_first_inquiry' | 'possible_outbound_reply'>('all');
const searchText = ref('');

const drawerOpen = ref(false);
const detailLoading = ref(false);
const detailError = ref<string | null>(null);
const detail = ref<InboundThreadDetailView | null>(null);

const targetsLoading = ref(false);
const targets = ref<InboundAttributionTargetsView | null>(null);

const targetKind = ref<InboundAttributionTargetKind>('offsite_customer');
const offsiteCustomerInput = ref('');
const selectedQualifiedLeadId = ref<string | undefined>(undefined);
const selectedPurchaseBuyerId = ref<string | undefined>(undefined);
const reasonInput = ref('');
const submitting = ref(false);
const linkingSendId = ref<string | null>(null);
const submitError = ref<string | null>(null);
const versionStale = ref(false);

let searchTimer: ReturnType<typeof setTimeout> | null = null;
let targetSearchTimer: ReturnType<typeof setTimeout> | null = null;

const filterOptions = computed(() => [
  { label: $t('gainos.replies.inbound.filterAll'), value: 'all' },
  { label: $t('gainos.replies.inbound.filterUnassigned'), value: 'unassigned' },
  { label: $t('gainos.replies.inbound.filterAttributed'), value: 'attributed' },
]);

const originFilterOptions = computed(() => [
  { label: $t('gainos.replies.inbound.originAll'), value: 'all' },
  { label: $t('gainos.replies.inbound.originOffsite'), value: 'offsite_first_inquiry' },
  { label: $t('gainos.replies.inbound.originPossibleOutbound'), value: 'possible_outbound_reply' },
  { label: $t('gainos.replies.inbound.originLegacy'), value: 'legacy_pending' },
]);

const columns = computed(() => [
  { dataIndex: 'latestMessageAt', key: 'latestMessageAt', title: $t('gainos.replies.inbound.colTime'), width: 156 },
  { dataIndex: 'senderEmail', key: 'sender', title: $t('gainos.replies.inbound.colSender'), width: 230 },
  { dataIndex: 'subject', key: 'thread', title: $t('gainos.replies.inbound.colThread') },
  { dataIndex: 'originKind', key: 'origin', title: $t('gainos.replies.inbound.colOrigin'), width: 196 },
  { dataIndex: 'attribution', key: 'customer', title: $t('gainos.replies.inbound.colCustomer'), width: 205 },
  { key: 'action', title: $t('gainos.replies.colAction'), width: 112 },
]);

const targetKindOptions = computed(() => {
  const opts: Array<{ label: string; value: InboundAttributionTargetKind }> = [
    { label: $t('gainos.replies.inbound.targetOffsiteCustomer'), value: 'offsite_customer' },
    { label: $t('gainos.replies.inbound.targetQualifiedLead'), value: 'qualified_lead' },
    { label: $t('gainos.replies.inbound.targetPurchaseBuyer'), value: 'purchase_buyer' },
  ];
  if (detail.value && detail.value.attribution.targetKind !== 'unassigned') {
    opts.push({ label: $t('gainos.replies.inbound.targetUnassigned'), value: 'unassigned' });
  }
  return opts;
});

const leadOptions = computed(() =>
  (targets.value?.qualifiedLeads ?? []).map((item) => ({
    label: [item.companyName, item.domain, item.country].filter(Boolean).join(' · '),
    value: item.qualifiedLeadId,
  })),
);

const buyerOptions = computed(() =>
  (targets.value?.purchaseBuyers ?? []).map((item) => ({
    label: item.name,
    value: item.purchaseBuyerId,
  })),
);

const canSubmit = computed(() => {
  if (!detail.value || !detail.value.canReassign || submitting.value || linkingSendId.value) return false;
  if (!reasonInput.value.trim()) return false;
  if (targetKind.value === 'offsite_customer') return offsiteCustomerInput.value.trim().length > 0;
  if (targetKind.value === 'qualified_lead') return Boolean(selectedQualifiedLeadId.value);
  if (targetKind.value === 'purchase_buyer') return Boolean(selectedPurchaseBuyerId.value);
  return true;
});

function fmtTime(iso: string | null | undefined): string {
  return iso ? formatDateTime(iso) : '—';
}

function originTone(kind: InboundOriginKind): 'info' | 'neutral' | 'warning' {
  if (kind === 'possible_outbound_reply') return 'warning';
  return 'neutral';
}

function originLabel(kind: InboundOriginKind): string {
  if (kind === 'possible_outbound_reply') return $t('gainos.replies.inbound.originPossibleOutboundBadge');
  if (kind === 'legacy_pending') return $t('gainos.replies.inbound.originLegacyBadge');
  return $t('gainos.replies.inbound.originBadge');
}

function originNote(row: InboundThreadSummaryView): string {
  if (row.originKind === 'possible_outbound_reply') {
    return row.outboundCandidateCount > 0
      ? $t('gainos.replies.inbound.originPossibleOutboundNote', { count: row.outboundCandidateCount })
      : $t('gainos.replies.inbound.originPossibleOutboundNoteNoCandidate');
  }
  if (row.originKind === 'legacy_pending') {
    return $t('gainos.replies.inbound.originLegacyNote');
  }
  return $t('gainos.replies.inbound.originNoAdoption');
}

function messageStatusTag(
  kind: 'BOUNCE' | 'COMPLAINT' | 'REPLY' | 'UNSUBSCRIBE',
  classification: 'DELETION_REQUEST' | 'NEGATIVE' | 'NEUTRAL' | 'OUT_OF_OFFICE' | 'POSITIVE' | 'UNKNOWN',
  workspaceSuppressed: boolean,
): { label: string; tone: 'danger' | 'info' | 'neutral' | 'success' | 'warning' } {
  if (kind === 'UNSUBSCRIBE') {
    return {
      label: workspaceSuppressed
        ? $t('gainos.replies.inbound.msgStatus.unsubscribeSuppressed')
        : $t('gainos.replies.inbound.msgStatus.unsubscribe'),
      tone: 'danger',
    };
  }
  if (kind === 'COMPLAINT') {
    return { label: $t('gainos.replies.inbound.msgStatus.complaint'), tone: 'danger' };
  }
  if (kind === 'BOUNCE') {
    return { label: $t('gainos.replies.inbound.msgStatus.bounce'), tone: 'warning' };
  }
  switch (classification) {
    case 'DELETION_REQUEST':
      return { label: $t('gainos.replies.inbound.msgStatus.deletionRequest'), tone: 'warning' };
    case 'NEGATIVE':
      return { label: $t('gainos.replies.inbound.msgStatus.negative'), tone: 'warning' };
    case 'NEUTRAL':
      return { label: $t('gainos.replies.inbound.msgStatus.neutral'), tone: 'neutral' };
    case 'OUT_OF_OFFICE':
      return { label: $t('gainos.replies.inbound.msgStatus.outOfOffice'), tone: 'neutral' };
    case 'POSITIVE':
      return { label: $t('gainos.replies.inbound.msgStatus.positive'), tone: 'success' };
    default:
      return { label: $t('gainos.replies.inbound.msgStatus.normalReply'), tone: 'neutral' };
  }
}

function targetKindLabel(kind: InboundAttributionTargetKind): string {
  return $t(`gainos.replies.inbound.kindLabel.${kind}`);
}

function matchedByLabel(by: InboundMessageMatchedBy): string {
  return $t(`gainos.replies.inbound.matchedBy.${by}`);
}

function auditActionLabel(action: InboundThreadAuditEntryView['action']): string {
  if (action === 'outreach.inbound_thread.attributed') return $t('gainos.replies.inbound.auditAttributed');
  if (action === 'outreach.inbound_thread.unassigned') return $t('gainos.replies.inbound.auditUnassigned');
  if (action === 'outreach.inbound_thread.inherited') return $t('gainos.replies.inbound.auditInherited');
  if (action === 'outreach.inbound_thread.suppressed') return $t('gainos.replies.inbound.auditSuppressed');
  return $t('gainos.replies.inbound.auditReassigned');
}

function syncEditorFromDetail(d: InboundThreadDetailView): void {
  const attr = d.attribution;
  if (attr.targetKind === 'qualified_lead') {
    targetKind.value = 'qualified_lead';
    selectedQualifiedLeadId.value = attr.qualifiedLeadId ?? undefined;
    selectedPurchaseBuyerId.value = undefined;
    offsiteCustomerInput.value = '';
  } else if (attr.targetKind === 'purchase_buyer') {
    targetKind.value = 'purchase_buyer';
    selectedPurchaseBuyerId.value = attr.purchaseBuyerId ?? undefined;
    selectedQualifiedLeadId.value = undefined;
    offsiteCustomerInput.value = '';
  } else if (attr.targetKind === 'offsite_customer') {
    targetKind.value = 'offsite_customer';
    offsiteCustomerInput.value = attr.customerLabel ?? '';
    selectedQualifiedLeadId.value = undefined;
    selectedPurchaseBuyerId.value = undefined;
  } else {
    targetKind.value = 'offsite_customer';
    offsiteCustomerInput.value = '';
    selectedQualifiedLeadId.value = undefined;
    selectedPurchaseBuyerId.value = undefined;
  }
  reasonInput.value = '';
  submitError.value = null;
  versionStale.value = false;
}

async function load(append = false): Promise<void> {
  const seq = ++listSequence;
  const feed = props.feed;
  loading.value = true;
  error.value = null;
  try {
    // The processing table's search, attribution filters and page must never
    // define which records appear in the shared conversation list.
    const page = await outreachInboundThreadsApi.list(feed ? {
      limit: PAGE_SIZE, offset: append ? feedRows.value.length : 0,
    } : {
      limit: PAGE_SIZE,
      offset: (currentPage.value - 1) * PAGE_SIZE,
      status: statusFilter.value,
      origin: originFilter.value,
      q: searchText.value.trim() || undefined,
    });
    if (seq !== listSequence) return;
    const items = Array.isArray(page?.items) ? page.items : [];
    if (feed) {
      const combined = append ? [...feedRows.value, ...items] : items;
      feedRows.value = [...new Map(combined.map(row => [row.id, row])).values()];
      hasMore.value = page.hasMore && items.length > 0;
    } else {
      rows.value = items;
      total.value = typeof page?.total === 'number' ? page.total : items.length;
    }
  } catch (err) {
    if (seq !== listSequence) return;
    error.value = failureText(err);
    if (!append) {
      if (feed) {
        feedRows.value = [];
        hasMore.value = false;
      } else {
        rows.value = [];
        total.value = 0;
      }
    }
  } finally {
    if (seq === listSequence) loading.value = false;
  }
}

async function loadTargets(threadId: string, q = ''): Promise<void> {
  const seq = ++targetSequence;
  targetsLoading.value = true;
  try {
    const result = await outreachInboundThreadsApi.targets(threadId, q);
    if (seq === targetSequence && detail.value?.id === threadId) targets.value = result;
  } catch {
    if (seq === targetSequence) targets.value = null;
  } finally {
    if (seq === targetSequence) targetsLoading.value = false;
  }
}

async function openThread(threadId: string): Promise<void> {
  const seq = ++drawerSequence;
  targetSequence++;
  targetsLoading.value = false;
  if (targetSearchTimer) clearTimeout(targetSearchTimer);
  drawerOpen.value = true;
  detailLoading.value = true;
  detailError.value = null;
  detail.value = null;
  targets.value = null;
  submitError.value = null;
  versionStale.value = false;
  try {
    const [d, t] = await Promise.all([
      outreachInboundThreadsApi.detail(threadId),
      outreachInboundThreadsApi.targets(threadId),
    ]);
    if (seq !== drawerSequence) return;
    detail.value = d;
    targets.value = t;
    syncEditorFromDetail(d);
  } catch (err) {
    if (seq === drawerSequence) detailError.value = failureText(err).title;
  } finally {
    if (seq === drawerSequence) detailLoading.value = false;
  }
}

function closeDrawer(): void {
  drawerSequence++;
  targetSequence++;
  if (targetSearchTimer) clearTimeout(targetSearchTimer);
  drawerOpen.value = false;
  detail.value = null;
  detailError.value = null;
  submitError.value = null;
  versionStale.value = false;
}

function onTargetSearch(val: string): void {
  if (!detail.value) return;
  if (targetSearchTimer) clearTimeout(targetSearchTimer);
  const tid = detail.value.id;
  targetSearchTimer = setTimeout(() => {
    void loadTargets(tid, val);
  }, 260);
}

function onTableChange(pagination: { current?: number }): void {
  const nextPage = pagination?.current ?? 1;
  if (nextPage === currentPage.value) return;
  currentPage.value = nextPage;
  void load();
}

async function linkOutboundCandidate(cand: InboundOutboundCandidateView): Promise<void> {
  if (!detail.value || !detail.value.canReassign || !cand.canLink || linkingSendId.value || submitting.value) return;
  linkingSendId.value = cand.sendId;
  submitError.value = null;
  versionStale.value = false;
  try {
    const label = cand.companyName || cand.subject || cand.mailboxAddress;
    const updated = await outreachInboundThreadsApi.updateAttribution(detail.value.id, {
      expectedVersion: detail.value.attribution.version,
      targetKind: cand.qualifiedLeadId ? 'qualified_lead' : 'offsite_customer',
      linkedSendId: cand.sendId,
      reason: `一键关联候选外发：${label}${cand.subject ? `（${cand.subject}）` : ''}`.slice(0, 500),
    });
    detail.value = updated;
    syncEditorFromDetail(updated);
    feedback.message.success($t('gainos.replies.inbound.oneClickLinkSuccess'));
    await load();
  } catch (err: unknown) {
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status === 409) {
      versionStale.value = true;
      submitError.value = $t('gainos.replies.inbound.versionConflict');
    } else {
      submitError.value = failureText(err).title;
    }
  } finally {
    linkingSendId.value = null;
  }
}

async function saveAttribution(): Promise<void> {
  if (!detail.value || !canSubmit.value) return;
  submitting.value = true;
  submitError.value = null;
  versionStale.value = false;
  try {
    const updated = await outreachInboundThreadsApi.updateAttribution(detail.value.id, {
      expectedVersion: detail.value.attribution.version,
      targetKind: targetKind.value,
      ...(targetKind.value === 'offsite_customer'
        ? { customerLabel: offsiteCustomerInput.value.trim() }
        : {}),
      ...(targetKind.value === 'qualified_lead'
        ? { qualifiedLeadId: selectedQualifiedLeadId.value }
        : {}),
      ...(targetKind.value === 'purchase_buyer'
        ? { purchaseBuyerId: selectedPurchaseBuyerId.value }
        : {}),
      reason: reasonInput.value.trim(),
    });
    detail.value = updated;
    syncEditorFromDetail(updated);
    feedback.message.success($t('gainos.replies.inbound.saveSuccess'));
    await Promise.all([load(), loadTargets(updated.id)]);
  } catch (err: unknown) {
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status === 409) {
      versionStale.value = true;
      submitError.value = $t('gainos.replies.inbound.versionConflict');
    } else {
      submitError.value = failureText(err).title;
    }
  } finally {
    submitting.value = false;
  }
}

watch([statusFilter, originFilter], () => {
  currentPage.value = 1;
  void load();
});

watch(searchText, () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    currentPage.value = 1;
    void load();
  }, 260);
});

watch(() => props.feed, () => {
  if (searchTimer) clearTimeout(searchTimer);
  void load();
}, { immediate: true });

onUnmounted(() => {
  if (searchTimer) clearTimeout(searchTimer);
  if (targetSearchTimer) clearTimeout(targetSearchTimer);
});

defineExpose({
  refresh: () => load(), openThread, feedRows, error, loading, hasMore,
  loadMore: () => props.feed && hasMore.value && !loading.value && load(true),
});
</script>

<template>
  <GsCard
    :title="$t('gainos.replies.inbound.title')"
    data-gs="inbound-threads-section"
  >
    <template #extra>
      <Space :size="8" wrap>
        <GsSegmented
          v-model="statusFilter"
          :ariaLabel="$t('gainos.replies.inbound.filterAria')"
          :options="filterOptions"
        />
        <Select
          v-model:value="originFilter"
          :aria-label="$t('gainos.replies.inbound.originFilterAria')"
          :options="originFilterOptions"
          class="ib__origin-select"
          data-gs="inbound-origin-filter"
          size="small"
        />
        <Input.Search
          v-model:value="searchText"
          :placeholder="$t('gainos.replies.inbound.searchPlaceholder')"
          allow-clear
          class="ib__search"
          size="small"
        />
      </Space>
    </template>

    <p class="ib__desc">{{ $t('gainos.replies.inbound.subtitle') }}</p>

    <AsyncSection
      :empty="rows.length === 0"
      :error="error"
      :loading="loading"
      @retry="load()"
    >
      <template #empty>
        <EmptyState
          :description="$t('gainos.replies.inbound.emptyDesc')"
          :title="$t('gainos.replies.inbound.emptyTitle')"
        />
      </template>

      <Table
        :columns="columns"
        :data-source="rows"
        :pagination="{
          current: currentPage,
          pageSize: PAGE_SIZE,
          total,
          showSizeChanger: false,
          showTotal: (t: number) => $t('gainos.replies.inbound.paginationTotal', { total: t }),
        }"
        :scroll="{ x: 960 }"
        data-gs="inbound-threads-table"
        row-key="id"
        size="middle"
        @change="onTableChange"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'latestMessageAt'">
            {{ fmtTime((record as InboundThreadSummaryView).latestMessageAt) }}
          </template>

          <template v-else-if="column.key === 'sender'">
            <div class="ib__sender">
              <strong v-if="(record as InboundThreadSummaryView).senderName">
                {{ (record as InboundThreadSummaryView).senderName }}
              </strong>
              <span class="ib__email">{{ (record as InboundThreadSummaryView).senderEmail || '—' }}</span>
              <small
                v-if="(record as InboundThreadSummaryView).relayFromEmail"
                class="ib__via-note"
              >
                {{ $t('gainos.replies.inbound.relayFromCaption', { from: (record as InboundThreadSummaryView).relayFromEmail }) }}
              </small>
              <GsTag
                v-if="(record as InboundThreadSummaryView).isSharedSender"
                tone="neutral"
              >
                {{ $t('gainos.replies.inbound.sharedSenderTag') }}
              </GsTag>
            </div>
          </template>

          <template v-else-if="column.key === 'thread'">
            <div class="ib__thread-cell">
              <Button
                class="ib__subject-btn"
                type="link"
                @click="openThread((record as InboundThreadSummaryView).id)"
              >
                {{ (record as InboundThreadSummaryView).subject || $t('gainos.replies.noSubject') }}
              </Button>
              <Space :size="6" wrap>
                <GsTag tone="info">
                  {{ $t('gainos.replies.inbound.messageCount', { count: (record as InboundThreadSummaryView).messageCount }) }}
                </GsTag>
                <GsTag
                  :tone="messageStatusTag(
                    (record as InboundThreadSummaryView).latestKind,
                    (record as InboundThreadSummaryView).latestClassification,
                    (record as InboundThreadSummaryView).workspaceSuppressed,
                  ).tone"
                  data-gs="inbound-row-status-tag"
                >
                  {{ messageStatusTag(
                    (record as InboundThreadSummaryView).latestKind,
                    (record as InboundThreadSummaryView).latestClassification,
                    (record as InboundThreadSummaryView).workspaceSuppressed,
                  ).label }}
                </GsTag>
                <GsTag
                  v-if="(record as InboundThreadSummaryView).headerRefMismatch"
                  tone="warning"
                >
                  {{ $t('gainos.replies.inbound.senderMismatchTag') }}
                </GsTag>
              </Space>
              <div
                v-if="(record as InboundThreadSummaryView).latestSnippet"
                class="ib__snippet"
              >
                {{ (record as InboundThreadSummaryView).latestSnippet }}
              </div>
            </div>
          </template>

          <template v-else-if="column.key === 'origin'">
            <div class="ib__origin-cell">
              <GsTag :tone="originTone((record as InboundThreadSummaryView).originKind)">
                {{ originLabel((record as InboundThreadSummaryView).originKind) }}
              </GsTag>
              <small class="ib__origin-note">{{ originNote(record as InboundThreadSummaryView) }}</small>
            </div>
          </template>

          <template v-else-if="column.key === 'customer'">
            <div class="ib__attr-cell">
              <GsTag
                v-if="(record as InboundThreadSummaryView).attribution.targetKind === 'unassigned'"
                tone="warning"
              >
                {{ $t('gainos.replies.inbound.unassignedBadge') }}
              </GsTag>
              <template v-else>
                <strong class="ib__customer-name">
                  {{ (record as InboundThreadSummaryView).attribution.customerLabel || '—' }}
                </strong>
                <Space :size="6" wrap>
                  <GsTag tone="success">
                    {{ targetKindLabel((record as InboundThreadSummaryView).attribution.targetKind) }}
                  </GsTag>
                  <GsTag
                    v-if="(record as InboundThreadSummaryView).attribution.linkedSendId"
                    tone="info"
                  >
                    {{ $t('gainos.replies.inbound.linkedOutboundTag') }}
                  </GsTag>
                  <small
                    v-if="(record as InboundThreadSummaryView).attribution.assignedVia === 'inherited_sender'"
                    class="ib__via-note"
                  >
                    {{ $t('gainos.replies.inbound.viaInherited') }}
                  </small>
                </Space>
              </template>
            </div>
          </template>

          <template v-else-if="column.key === 'action'">
            <Button
              data-gs="inbound-thread-reassign-btn"
              size="small"
              @click="openThread((record as InboundThreadSummaryView).id)"
            >
              {{ $t('gainos.replies.inbound.openAction') }}
            </Button>
          </template>
        </template>
      </Table>
    </AsyncSection>

    <GsDrawer
      v-model:open="drawerOpen"
      :subtitle="detail?.senderEmail || undefined"
      :title="detail?.subject || $t('gainos.replies.inbound.drawerTitle')"
      size="lg"
      @close="closeDrawer"
    >
      <p v-if="detailLoading" class="ib__desc" role="status">{{ $t('gainos.common.loading') }}</p>
      <Alert v-else-if="detailError" :message="detailError" role="alert" show-icon type="error" />
      <template v-else-if="detail">
        <Alert
          v-if="detail.originKind === 'offsite_first_inquiry'"
          :description="$t('gainos.replies.inbound.truthDisclosureDesc')"
          :message="$t('gainos.replies.inbound.truthDisclosureTitle')"
          data-gs="inbound-truth-disclosure"
          show-icon
          type="info"
        />
        <Alert
          v-else-if="detail.originKind === 'possible_outbound_reply'"
          :description="$t('gainos.replies.inbound.possibleOutboundDesc')"
          :message="$t('gainos.replies.inbound.possibleOutboundTitle')"
          data-gs="inbound-possible-outbound-disclosure"
          show-icon
          type="warning"
        />
        <Alert
          v-else
          :description="$t('gainos.replies.inbound.legacyPendingDesc')"
          :message="$t('gainos.replies.inbound.legacyPendingTitle')"
          data-gs="inbound-legacy-disclosure"
          show-icon
          type="info"
        />

        <Alert
          v-if="detail.workspaceSuppressed"
          :message="$t('gainos.replies.inbound.unsubscribeSuppressedBanner')"
          data-gs="inbound-suppressed-notice"
          show-icon
          type="error"
        />

        <Alert
          v-if="detail.headerRefMismatch"
          :message="$t('gainos.replies.inbound.senderMismatchNotice')"
          data-gs="inbound-sender-mismatch-notice"
          show-icon
          type="warning"
        />

        <Alert
          v-if="detail.isSharedSender"
          :message="$t('gainos.replies.inbound.sharedSenderNotice')"
          data-gs="inbound-shared-sender-notice"
          show-icon
          type="info"
        />

        <div
          v-if="detail.originKind === 'possible_outbound_reply'"
          class="ib__section"
          data-gs="inbound-outbound-candidates"
        >
          <div class="ib__section-head">
            <h4 class="ib__section-title">{{ $t('gainos.replies.inbound.outboundCandidatesTitle') }}</h4>
          </div>
          <p v-if="detail.outboundCandidates.length === 0" class="ib__via-note">
            {{ $t('gainos.replies.inbound.outboundCandidatesEmpty') }}
          </p>
          <ul v-else class="ib__audit-list">
            <li
              v-for="cand in detail.outboundCandidates"
              :key="cand.sendId"
              class="ib__candidate-item"
              data-gs="inbound-outbound-candidate-item"
            >
              <div class="ib__candidate-info">
                <strong>{{ cand.companyName || cand.subject || cand.mailboxAddress }}</strong>
                <div v-if="cand.subject" class="ib__msg-subject">{{ cand.subject }}</div>
                <small class="ib__via-note">
                  {{ $t('gainos.replies.inbound.outboundCandidateMeta', { mailbox: cand.mailboxAddress, sentAt: fmtTime(cand.sentAt) }) }}
                </small>
                <small v-if="!cand.canLink" class="ib__via-note">
                  {{ $t('gainos.replies.inbound.oneClickLinkForbidden') }}
                </small>
              </div>
              <Button
                :disabled="!detail.canReassign || !cand.canLink || submitting || Boolean(linkingSendId)"
                :loading="linkingSendId === cand.sendId"
                data-gs="inbound-one-click-link-btn"
                size="small"
                type="primary"
                @click="linkOutboundCandidate(cand)"
              >
                {{ $t('gainos.replies.inbound.oneClickLinkAction') }}
              </Button>
            </li>
          </ul>
        </div>

        <div v-if="detail.externalHistory?.length" class="ib__section">
          <strong>外部发件记录</strong>
          <div v-for="entry in detail.externalHistory" :key="entry.id">
            {{ formatDateTime(entry.sentAt) }} · {{ entry.kind === 'reply' ? '已在外部回复' : '已在外部发件' }}
          </div>
        </div>
        <div class="ib__section" data-gs="inbound-thread-messages">
          <div class="ib__section-head">
            <h4 class="ib__section-title">
              {{ $t('gainos.replies.inbound.timelineTitle', { count: detail.messages.length }) }}
            </h4>
            <GsTag :tone="originTone(detail.originKind)">{{ originLabel(detail.originKind) }}</GsTag>
          </div>
          <ol class="ib__timeline">
            <li
              v-for="(msg, idx) in detail.messages"
              :key="msg.id"
              class="ib__msg"
              data-gs="inbound-thread-message-item"
            >
              <div class="ib__msg-head">
                <Space :size="6" wrap>
                  <strong>#{{ idx + 1 }}</strong>
                  <span>{{ msg.senderName ? `${msg.senderName} <${msg.senderEmail}>` : (msg.senderEmail || '—') }}</span>
                  <GsTag tone="info">{{ matchedByLabel(msg.matchedBy) }}</GsTag>
                  <GsTag
                    :tone="messageStatusTag(msg.kind, msg.classification, msg.workspaceSuppressed).tone"
                    data-gs="inbound-msg-status-tag"
                  >
                    {{ messageStatusTag(msg.kind, msg.classification, msg.workspaceSuppressed).label }}
                  </GsTag>
                </Space>
                <span class="ib__msg-time">{{ fmtTime(msg.arrivedAt) }}</span>
              </div>
              <small v-if="msg.relayFromEmail" class="ib__via-note">
                {{ $t('gainos.replies.inbound.relayFromCaption', { from: msg.relayFromEmail }) }}
              </small>
              <div v-if="msg.subject" class="ib__msg-subject">{{ msg.subject }}</div>
              <div class="ib__msg-excerpt">{{ msg.excerpt || $t('gainos.replies.inbound.emptyExcerpt') }}</div>
            </li>
          </ol>
        </div>

        <div class="ib__section" data-gs="inbound-attribution-editor">
          <div class="ib__section-head">
            <h4 class="ib__section-title">{{ $t('gainos.replies.inbound.attributionTitle') }}</h4>
            <span class="ib__version">v{{ detail.attribution.version }}</span>
          </div>

          <div class="ib__current-attr">
            <span>{{ $t('gainos.replies.inbound.currentAttribution') }}：</span>
            <strong v-if="detail.attribution.targetKind !== 'unassigned'">
              {{ targetKindLabel(detail.attribution.targetKind) }} · {{ detail.attribution.customerLabel }}
            </strong>
            <span v-else>{{ $t('gainos.replies.inbound.unassignedBadge') }}</span>
          </div>

          <Alert
            v-if="!detail.canReassign"
            :description="detail.cannotReassignReason || undefined"
            :message="$t('gainos.replies.inbound.cannotReassignTitle')"
            data-gs="inbound-cannot-reassign-alert"
            show-icon
            type="warning"
          />

          <template v-else>
            <GsSegmented
              v-model="targetKind"
              :ariaLabel="$t('gainos.replies.inbound.targetKindAria')"
              :options="targetKindOptions"
            />

            <div v-if="targetKind === 'offsite_customer'" class="ib__field">
              <label class="ib__label" for="ib-offsite-customer">{{ $t('gainos.replies.inbound.offsiteCustomerLabel') }}</label>
              <Input
                id="ib-offsite-customer"
                v-model:value="offsiteCustomerInput"
                :disabled="submitting"
                :maxlength="200"
                :placeholder="$t('gainos.replies.inbound.offsiteCustomerPlaceholder')"
                data-gs="inbound-offsite-customer-input"
              />
              <div v-if="targets?.offsiteCustomers.length" class="ib__quick-chips">
                <span class="ib__via-note">{{ $t('gainos.replies.inbound.existingOffsiteCustomers') }}：</span>
                <Button
                  v-for="item in targets.offsiteCustomers"
                  :key="item.customerLabel"
                  size="small"
                  type="dashed"
                  @click="offsiteCustomerInput = item.customerLabel"
                >
                  {{ item.customerLabel }}
                </Button>
              </div>
            </div>

            <div v-else-if="targetKind === 'qualified_lead'" class="ib__field">
              <label class="ib__label">{{ $t('gainos.replies.inbound.selectLeadLabel') }}</label>
              <Select
                v-model:value="selectedQualifiedLeadId"
                :disabled="submitting"
                :filter-option="false"
                :loading="targetsLoading"
                :options="leadOptions"
                :placeholder="$t('gainos.replies.inbound.selectLeadPlaceholder')"
                allow-clear
                class="w-full"
                data-gs="inbound-qualified-lead-select"
                show-search
                @search="onTargetSearch"
              />
              <small class="ib__via-note">{{ $t('gainos.replies.inbound.leadLinkNoAdoptionHint') }}</small>
            </div>

            <div v-else-if="targetKind === 'purchase_buyer'" class="ib__field">
              <label class="ib__label">{{ $t('gainos.replies.inbound.selectBuyerLabel') }}</label>
              <Select
                v-model:value="selectedPurchaseBuyerId"
                :disabled="submitting"
                :filter-option="false"
                :loading="targetsLoading"
                :options="buyerOptions"
                :placeholder="$t('gainos.replies.inbound.selectBuyerPlaceholder')"
                allow-clear
                class="w-full"
                data-gs="inbound-purchase-buyer-select"
                show-search
                @search="onTargetSearch"
              />
            </div>

            <Alert
              v-else-if="targetKind === 'unassigned'"
              :message="$t('gainos.replies.inbound.unassignRetentionHint')"
              show-icon
              type="info"
            />

            <div class="ib__field">
              <label class="ib__label" for="ib-attr-reason">{{ $t('gainos.replies.inbound.reasonLabel') }}</label>
              <Input.TextArea
                id="ib-attr-reason"
                v-model:value="reasonInput"
                :disabled="submitting"
                :maxlength="500"
                :placeholder="$t('gainos.replies.inbound.reasonPlaceholder')"
                :rows="2"
                data-gs="inbound-reason-input"
              />
              <small class="ib__via-note">{{ $t('gainos.replies.inbound.followThroughHint') }}</small>
            </div>

            <Alert
              v-if="submitError"
              :message="submitError"
              role="alert"
              show-icon
              type="error"
            />

            <Space :size="8" wrap>
              <Button
                :disabled="!canSubmit"
                :loading="submitting"
                data-gs="inbound-save-attribution-btn"
                type="primary"
                @click="saveAttribution"
              >
                {{ $t('gainos.replies.inbound.saveAction') }}
              </Button>
              <Button
                v-if="versionStale"
                size="small"
                @click="openThread(detail.id)"
              >
                {{ $t('gainos.common.refresh') }}
              </Button>
            </Space>
          </template>
        </div>

        <div class="ib__section" data-gs="inbound-audit-history">
          <h4 class="ib__section-title">{{ $t('gainos.replies.inbound.auditTitle') }}</h4>
          <p v-if="detail.auditHistory.length === 0" class="ib__via-note">
            {{ $t('gainos.replies.inbound.auditEmpty') }}
          </p>
          <ol v-else class="ib__audit-list">
            <li
              v-for="entry in detail.auditHistory"
              :key="entry.id"
              class="ib__audit-item"
              data-gs="inbound-audit-item"
            >
              <div class="ib__msg-head">
                <Space :size="6" wrap>
                  <GsTag :tone="entry.action === 'outreach.inbound_thread.suppressed' ? 'danger' : 'neutral'">
                    {{ auditActionLabel(entry.action) }}
                  </GsTag>
                  <span v-if="entry.version !== null">v{{ entry.version }}</span>
                  <span>{{ entry.actorEmail || (entry.actorRole === 'system' ? 'system' : entry.actorId) }}</span>
                </Space>
                <span class="ib__msg-time">{{ fmtTime(entry.at) }}</span>
              </div>
              <div
                v-if="entry.action !== 'outreach.inbound_thread.suppressed'"
                class="ib__audit-transition"
              >
                {{ entry.previousCustomerLabel || targetKindLabel(entry.previousTargetKind) }}
                →
                <strong>{{ entry.nextCustomerLabel || targetKindLabel(entry.nextTargetKind) }}</strong>
              </div>
              <div v-if="entry.reason" class="ib__via-note">{{ entry.reason }}</div>
            </li>
          </ol>
        </div>
      </template>
    </GsDrawer>
  </GsCard>
</template>

<style scoped>
.ib__desc {
  margin: 0 0 12px;
  font-size: 13px;
  color: var(--gs-fg-muted);
}
.ib__origin-select {
  width: 148px;
}
.ib__search {
  width: 220px;
}
.ib__sender,
.ib__thread-cell {
  display: grid;
  justify-items: start;
  gap: 3px;
}
.ib__origin-cell,
.ib__attr-cell {
  display: grid;
  justify-items: start;
  gap: 3px;
}
.ib__email {
  font-size: 12.5px;
  color: var(--gs-fg-muted);
  overflow-wrap: anywhere;
}
.ib__subject-btn {
  padding-inline: 0;
  height: auto;
  text-align: left;
  white-space: normal;
}
.ib__snippet {
  color: var(--gs-fg-subtle);
  font-size: 12px;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.ib__origin-note,
.ib__via-note {
  font-size: 12px;
  color: var(--gs-fg-subtle);
}
.ib__customer-name {
  font-size: 13px;
  color: var(--gs-fg);
}
.ib__section {
  display: grid;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--gs-divider);
  border-radius: 10px;
  background: var(--gs-surface);
}
.ib__section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ib__section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--gs-fg);
}
.ib__version {
  font-size: 12px;
  color: var(--gs-fg-subtle);
}
.ib__timeline,
.ib__audit-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 10px;
}
.ib__msg,
.ib__audit-item {
  display: grid;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid var(--gs-divider);
  border-radius: 8px;
  background: var(--gs-bg);
}
.ib__candidate-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--gs-divider);
  border-radius: 8px;
  background: var(--gs-bg);
}
.ib__candidate-info {
  display: grid;
  gap: 3px;
  min-width: 0;
}
.ib__msg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12.5px;
}
.ib__msg-time {
  font-size: 12px;
  color: var(--gs-fg-subtle);
}
.ib__msg-subject {
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}
.ib__msg-excerpt {
  font-size: 13px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--gs-fg-muted);
  max-height: 220px;
  overflow: auto;
}
.ib__current-attr {
  font-size: 13px;
  color: var(--gs-fg);
}
.ib__field {
  display: grid;
  gap: 6px;
}
.ib__label {
  font-size: 13px;
  font-weight: 500;
  color: var(--gs-fg);
}
.ib__quick-chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ib__audit-transition {
  font-size: 13px;
  color: var(--gs-fg);
}
</style>
