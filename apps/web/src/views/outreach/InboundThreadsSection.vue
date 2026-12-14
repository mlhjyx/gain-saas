<script lang="ts" setup>
import type {
  InboundAttributionTargetKind,
  InboundAttributionTargetsView,
  InboundMessageMatchedBy,
  InboundThreadDetailView,
  InboundThreadSummaryView,
} from '#/api/outreach-inbound-threads';

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { formatDateTime } from '@gain-saas/shared';
import { Alert, Button, Input, Select, Space, Table } from 'ant-design-vue';

import { failureText } from '#/api/gainos';
import { outreachInboundThreadsApi } from '#/api/outreach-inbound-threads';
import { extractApiErrorCode } from '#/api/outreach-recipient-review';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsDrawer from '#/components/gainos/ui/gs-drawer.vue';
import GsEmpty from '#/components/gainos/ui/gs-empty.vue';
import GsSegmented from '#/components/gainos/ui/gs-segmented.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { feedback } from '#/feedback';
import { $t } from '#/locales';

defineOptions({ name: 'InboundThreadsSection' });

const statusFilter = ref<'all' | 'attributed' | 'unassigned'>('all');
const searchText = ref('');
const items = ref<InboundThreadSummaryView[]>([]);
const loading = ref(false);
const listError = ref<string | null>(null);

const drawerOpen = ref(false);
const activeThreadId = ref<string | null>(null);
const detail = ref<InboundThreadDetailView | null>(null);
const detailLoading = ref(false);
const detailError = ref<string | null>(null);

const targets = ref<InboundAttributionTargetsView | null>(null);
const targetsLoading = ref(false);
const targetSearch = ref('');

const targetKind = ref<InboundAttributionTargetKind>('offsite_customer');
const selectedQualifiedLeadId = ref<string | undefined>(undefined);
const selectedPurchaseBuyerId = ref<string | undefined>(undefined);
const offsiteCustomerInput = ref('');
const reasonInput = ref('');
const submitting = ref(false);
const submitError = ref<string | null>(null);
const versionStale = ref(false);

let searchTimer: ReturnType<typeof setTimeout> | undefined;
let listSeq = 0;
let detailSeq = 0;

const unassignedCount = computed(
  () => items.value.filter((item) => item.attribution.targetKind === 'unassigned').length,
);
const attributedCount = computed(
  () => items.value.filter((item) => item.attribution.targetKind !== 'unassigned').length,
);

const filterOptions = computed(() => [
  { label: $t('gainos.replies.inbound.filterAll'), value: 'all', count: items.value.length },
  { label: $t('gainos.replies.inbound.filterUnassigned'), value: 'unassigned', count: unassignedCount.value },
  { label: $t('gainos.replies.inbound.filterAttributed'), value: 'attributed', count: attributedCount.value },
]);

const filteredItems = computed(() => {
  let rows = items.value;
  if (statusFilter.value === 'unassigned') {
    rows = rows.filter((item) => item.attribution.targetKind === 'unassigned');
  } else if (statusFilter.value === 'attributed') {
    rows = rows.filter((item) => item.attribution.targetKind !== 'unassigned');
  }
  const q = searchText.value.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter((item) =>
    [item.senderEmail, item.senderName, item.subject, item.latestSnippet, item.attribution.customerLabel]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q),
  );
});

const targetKindOptions = computed(() => {
  const base: Array<{ label: string; value: InboundAttributionTargetKind }> = [
    { label: $t('gainos.replies.inbound.targetOffsiteCustomer'), value: 'offsite_customer' },
    { label: $t('gainos.replies.inbound.targetQualifiedLead'), value: 'qualified_lead' },
    { label: $t('gainos.replies.inbound.targetPurchaseBuyer'), value: 'purchase_buyer' },
  ];
  if (detail.value && detail.value.attribution.targetKind !== 'unassigned') {
    base.push({ label: $t('gainos.replies.inbound.targetUnassigned'), value: 'unassigned' });
  }
  return base;
});

const leadOptions = computed(() =>
  (targets.value?.qualifiedLeads ?? []).map((lead) => ({
    value: lead.qualifiedLeadId,
    label: [lead.companyName, lead.domain, lead.country].filter(Boolean).join(' · '),
  })),
);

const buyerOptions = computed(() =>
  (targets.value?.purchaseBuyers ?? []).map((buyer) => ({
    value: buyer.purchaseBuyerId,
    label: buyer.name,
  })),
);

const canSubmit = computed(() => {
  if (!detail.value || submitting.value || versionStale.value) return false;
  if (!reasonInput.value.trim()) return false;
  if (targetKind.value === 'qualified_lead') return Boolean(selectedQualifiedLeadId.value);
  if (targetKind.value === 'purchase_buyer') return Boolean(selectedPurchaseBuyerId.value);
  if (targetKind.value === 'offsite_customer') return Boolean(offsiteCustomerInput.value.trim());
  if (targetKind.value === 'unassigned') return detail.value.attribution.targetKind !== 'unassigned';
  return false;
});

function fmtTime(ts?: string | null): string {
  return formatDateTime(ts) || '—';
}

function classLabel(value?: string | null): string {
  const key = `gainos.replies.class.${value ?? 'UNKNOWN'}`;
  const text = $t(key);
  return text === key ? ($t('gainos.replies.class.UNKNOWN') as string) : text;
}

function matchedByLabel(value: InboundMessageMatchedBy): string {
  return $t(`gainos.replies.inbound.matchedBy.${value}`);
}

function targetKindLabel(kind: InboundAttributionTargetKind): string {
  return $t(`gainos.replies.inbound.kindLabel.${kind}`);
}

function auditActionLabel(action: string): string {
  if (action === 'outreach.inbound_thread.attributed') return $t('gainos.replies.inbound.auditAttributed');
  if (action === 'outreach.inbound_thread.unassigned') return $t('gainos.replies.inbound.auditUnassigned');
  return $t('gainos.replies.inbound.auditReassigned');
}

function syncFormFromDetail(row: InboundThreadDetailView): void {
  const attr = row.attribution;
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

async function loadList(): Promise<void> {
  const seq = ++listSeq;
  loading.value = true;
  listError.value = null;
  try {
    const res = await outreachInboundThreadsApi.list({ limit: 50, status: 'all' });
    if (seq !== listSeq) return;
    const rows = Array.isArray(res) ? res : ((res as unknown as { data?: InboundThreadSummaryView[] })?.data ?? []);
    items.value = rows;
  } catch (err) {
    if (seq !== listSeq) return;
    listError.value = failureText(err).title;
  } finally {
    if (seq === listSeq) loading.value = false;
  }
}

async function loadTargets(threadId: string, q = ''): Promise<void> {
  targetsLoading.value = true;
  try {
    const res = await outreachInboundThreadsApi.targets(threadId, q);
    const payload =
      (res as unknown as { data?: InboundAttributionTargetsView })?.data ??
      (res as InboundAttributionTargetsView);
    targets.value = payload;
  } catch {
    targets.value = { qualifiedLeads: [], purchaseBuyers: [], offsiteCustomers: [], more: false };
  } finally {
    targetsLoading.value = false;
  }
}

async function openThread(threadId: string): Promise<void> {
  const seq = ++detailSeq;
  activeThreadId.value = threadId;
  drawerOpen.value = true;
  detailLoading.value = true;
  detailError.value = null;
  submitError.value = null;
  versionStale.value = false;
  try {
    const [detailRes] = await Promise.all([
      outreachInboundThreadsApi.detail(threadId),
      loadTargets(threadId),
    ]);
    if (seq !== detailSeq) return;
    const payload =
      (detailRes as unknown as { data?: InboundThreadDetailView })?.data ??
      (detailRes as InboundThreadDetailView);
    detail.value = payload;
    syncFormFromDetail(payload);
  } catch (err) {
    if (seq !== detailSeq) return;
    detailError.value = failureText(err).title;
    detail.value = null;
  } finally {
    if (seq === detailSeq) detailLoading.value = false;
  }
}

function onTargetSearch(val: string): void {
  targetSearch.value = val;
  clearTimeout(searchTimer);
  const tid = activeThreadId.value;
  if (!tid) return;
  searchTimer = setTimeout(() => {
    void loadTargets(tid, val.trim());
  }, 200);
}

async function saveAttribution(): Promise<void> {
  if (!detail.value || !canSubmit.value) return;
  submitting.value = true;
  submitError.value = null;
  try {
    const res = await outreachInboundThreadsApi.updateAttribution(detail.value.id, {
      expectedVersion: detail.value.attribution.version,
      targetKind: targetKind.value,
      ...(targetKind.value === 'qualified_lead' ? { qualifiedLeadId: selectedQualifiedLeadId.value } : {}),
      ...(targetKind.value === 'purchase_buyer' ? { purchaseBuyerId: selectedPurchaseBuyerId.value } : {}),
      ...(targetKind.value === 'offsite_customer' ? { customerLabel: offsiteCustomerInput.value.trim() } : {}),
      reason: reasonInput.value.trim(),
    });
    const updated =
      (res as unknown as { data?: InboundThreadDetailView })?.data ??
      (res as InboundThreadDetailView);
    detail.value = updated;
    syncFormFromDetail(updated);
    feedback.message.success($t('gainos.replies.inbound.saveSuccess'));
    await loadList();
  } catch (err) {
    const code = extractApiErrorCode(err);
    if (code === 'INBOUND_THREAD_VERSION_CONFLICT') {
      versionStale.value = true;
      submitError.value = $t('gainos.replies.inbound.versionConflict');
    } else {
      submitError.value = failureText(err).title;
    }
  } finally {
    submitting.value = false;
  }
}

function closeDrawer(): void {
  drawerOpen.value = false;
  activeThreadId.value = null;
  detail.value = null;
  detailError.value = null;
  submitError.value = null;
}

watch(targetKind, () => {
  submitError.value = null;
});

onMounted(() => {
  void loadList();
});

onBeforeUnmount(() => {
  clearTimeout(searchTimer);
});

defineExpose({
  refresh: loadList,
});

const columns = computed(() => [
  { key: 'latestMessageAt', dataIndex: 'latestMessageAt', title: $t('gainos.replies.inbound.colTime'), width: 165 },
  { key: 'sender', title: $t('gainos.replies.inbound.colSender'), width: 220 },
  { key: 'subject', title: $t('gainos.replies.inbound.colThread') },
  { key: 'origin', title: $t('gainos.replies.inbound.colOrigin'), width: 170 },
  { key: 'attribution', title: $t('gainos.replies.inbound.colCustomer'), width: 210 },
  { key: 'action', title: $t('gainos.replies.colAction'), width: 130 },
]);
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

    <Alert
      v-if="listError"
      :message="listError"
      class="mb-3"
      role="alert"
      show-icon
      type="error"
    />

    <GsEmpty
      v-else-if="!loading && filteredItems.length === 0"
      :description="$t('gainos.replies.inbound.emptyDesc')"
      :title="$t('gainos.replies.inbound.emptyTitle')"
    />

    <Table
      v-else
      :columns="columns"
      :data-source="filteredItems"
      :loading="loading"
      :pagination="false"
      :scroll="{ x: 960 }"
      data-gs="inbound-threads-table"
      row-key="id"
      size="middle"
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
          </div>
        </template>

        <template v-else-if="column.key === 'subject'">
          <div class="ib__thread-cell">
            <Space :size="6" wrap>
              <Button
                class="ib__subject-btn"
                data-gs="inbound-thread-open"
                type="link"
                @click="openThread((record as InboundThreadSummaryView).id)"
              >
                {{ (record as InboundThreadSummaryView).subject || $t('gainos.replies.noSubject') }}
              </Button>
              <GsTag tone="info">
                {{ $t('gainos.replies.inbound.messageCount', { count: (record as InboundThreadSummaryView).messageCount }) }}
              </GsTag>
              <GsTag
                v-if="(record as InboundThreadSummaryView).headerRefMismatch"
                data-gs="inbound-sender-mismatch-tag"
                tone="warning"
              >
                {{ $t('gainos.replies.inbound.senderMismatchTag') }}
              </GsTag>
            </Space>
            <small v-if="(record as InboundThreadSummaryView).latestSnippet" class="ib__snippet">
              {{ (record as InboundThreadSummaryView).latestSnippet }}
            </small>
          </div>
        </template>

        <template v-else-if="column.key === 'origin'">
          <div class="ib__origin-cell" data-gs="inbound-origin-cell">
            <GsTag tone="neutral">{{ $t('gainos.replies.inbound.originBadge') }}</GsTag>
            <small class="ib__origin-note">{{ $t('gainos.replies.inbound.originNoAdoption') }}</small>
          </div>
        </template>

        <template v-else-if="column.key === 'attribution'">
          <div class="ib__attr-cell" data-gs="inbound-attribution-cell">
            <template v-if="(record as InboundThreadSummaryView).attribution.targetKind === 'unassigned'">
              <GsTag tone="warning">{{ $t('gainos.replies.inbound.unassignedBadge') }}</GsTag>
            </template>
            <template v-else>
              <strong class="ib__customer-name">
                {{ (record as InboundThreadSummaryView).attribution.customerLabel }}
              </strong>
              <Space :size="4" wrap>
                <GsTag tone="success">
                  {{ targetKindLabel((record as InboundThreadSummaryView).attribution.targetKind) }}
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
          :description="$t('gainos.replies.inbound.truthDisclosureDesc')"
          :message="$t('gainos.replies.inbound.truthDisclosureTitle')"
          data-gs="inbound-truth-disclosure"
          show-icon
          type="info"
        />

        <Alert
          v-if="detail.headerRefMismatch"
          :message="$t('gainos.replies.inbound.senderMismatchNotice')"
          data-gs="inbound-sender-mismatch-notice"
          show-icon
          type="warning"
        />

        <div class="ib__section" data-gs="inbound-thread-messages">
          <div class="ib__section-head">
            <h4 class="ib__section-title">
              {{ $t('gainos.replies.inbound.timelineTitle', { count: detail.messages.length }) }}
            </h4>
            <GsTag tone="neutral">{{ $t('gainos.replies.inbound.originBadge') }}</GsTag>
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
                  <GsTag tone="neutral">{{ classLabel(msg.classification) }}</GsTag>
                </Space>
                <span class="ib__msg-time">{{ fmtTime(msg.arrivedAt) }}</span>
              </div>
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
        </div>

        <div class="ib__section" data-gs="inbound-audit-history">
          <h4 class="ib__section-title">{{ $t('gainos.replies.inbound.auditTitle') }}</h4>
          <p v-if="detail.auditHistory.length === 0" class="ib__desc">
            {{ $t('gainos.replies.inbound.auditEmpty') }}
          </p>
          <ul v-else class="ib__audit-list">
            <li
              v-for="entry in detail.auditHistory"
              :key="entry.id"
              class="ib__audit-item"
              data-gs="inbound-audit-item"
            >
              <div class="ib__msg-head">
                <Space :size="6" wrap>
                  <GsTag tone="neutral">{{ auditActionLabel(entry.action) }}</GsTag>
                  <span v-if="entry.version !== null">v{{ entry.version }}</span>
                  <span>{{ entry.actorEmail || entry.actorId }}</span>
                </Space>
                <span class="ib__msg-time">{{ fmtTime(entry.at) }}</span>
              </div>
              <div class="ib__audit-transition">
                {{ entry.previousCustomerLabel || targetKindLabel(entry.previousTargetKind) }}
                →
                <strong>{{ entry.nextCustomerLabel || targetKindLabel(entry.nextTargetKind) }}</strong>
              </div>
              <div v-if="entry.reason" class="ib__via-note">{{ entry.reason }}</div>
            </li>
          </ul>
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
.ib__search {
  width: 220px;
}
.ib__sender,
.ib__thread-cell {
  display: grid;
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
