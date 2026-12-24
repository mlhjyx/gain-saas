<script lang="ts" setup>
import PurchasePanel from '#/views/purchases/PurchasePanel.vue';
import { newAttemptId } from '#/utils/attempt-id';
import { tr } from '#/views/purchases/labels';
import { computed, onMounted, ref } from 'vue';

import { Alert, Button, Drawer, Input, Select, Tabs } from 'ant-design-vue';

import { $t } from '#/locales';

import { formatDateTime } from '@gain-saas/shared';
import ErrorNotice from '#/components/error-notice.vue';
import PageContainer from '#/components/gainos/page-container.vue';
import PageHeader from '#/components/gainos/page-header.vue';
import {
  failureText,
  gainosApi,
  type QgoOutcomeValue,
  type QgoView,
} from '#/api/gainos';

/**
 * 商机（QGO）列表与详情（M2 步 10-3）。刻意不进 P6 导航：
 * 入口在线索页头部与已接受线索卡片上；路由 /qgos hideInMenu。
 * 证据卡展示「为什么是商机」；接受/拒绝即 SAO；结果登记 append-only。
 */
defineOptions({ name: 'Qgos' });

// 内嵌在「商机与触达」枢纽时不渲染自己的页头。
defineProps<{ embedded?: boolean }>();

const OUTCOME_VALUES: QgoOutcomeValue[] = [
  'REPLIED',
  'MEETING_BOOKED',
  'QUOTE_SENT',
  'WON',
  'LOST',
  'NO_RESPONSE',
  'DISQUALIFIED',
];

const STATE_TABS = ['', 'OPEN', 'CONVERTED', 'DROPPED'] as const;
/** S-245：商机详情保留全部证据，首屏默认展示 10 条并支持展开查看全部。 */
const INITIAL_VISIBLE_EVIDENCE = 10;
/** S-246：常用商机拒绝原因预设码（与服务端 QGO_DECLINE_PRESET_REASONS 对齐）。 */
const DECLINE_PRESET_CODES = [
  'BUDGET_MISMATCH',
  'NO_CURRENT_DEMAND',
  'WRONG_PRODUCT_FIT',
  'NO_DECISION_MAKER',
  'UNRESPONSIVE',
  'DUPLICATE_OPPORTUNITY',
  'OTHER',
] as const;

const legacy = ref(false);
const rows = ref<QgoView[]>([]);
const limit = ref(100);
const hasMore = computed(() => rows.value.length >= limit.value);
function loadMore(): void {
  limit.value += 100;
  void load();
}
const loading = ref(true);
const loadError = ref<ReturnType<typeof failureText> | null>(null);
const stateFilter = ref<string>('');

const selected = ref<QgoView | null>(null);
const detailLoading = ref(false);
const detailError = ref<ReturnType<typeof failureText> | null>(null);
const actionBusy = ref(false);
const actionError = ref<ReturnType<typeof failureText> | null>(null);
const notice = ref<string | null>(null);
const declinePreset = ref<string>('');
const declineReason = ref('');
const declineArmed = ref(false);
const evidenceExpanded = ref(false);

const visibleEvidence = computed(() => {
  const list = selected.value?.evidence ?? [];
  return evidenceExpanded.value ? list : list.slice(0, INITIAL_VISIBLE_EVIDENCE);
});
const hiddenEvidenceCount = computed(() =>
  Math.max(0, (selected.value?.evidence?.length ?? 0) - INITIAL_VISIBLE_EVIDENCE),
);
const canConfirmDecline = computed(() => {
  if (!declineArmed.value) return true;
  if (declinePreset.value && declinePreset.value !== 'OTHER') return true;
  return Boolean(declineReason.value.trim());
});

function selectDeclinePreset(code: string): void {
  declinePreset.value = declinePreset.value === code ? '' : code;
}

function declinePresetLabel(code: string): string {
  return $t(`gainos.qgos.declinePresets.${code}` as Parameters<typeof $t>[0]);
}

const outcomeValue = ref<QgoOutcomeValue>('REPLIED');
const outcomeNote = ref('');
const outcomeOccurredAt = ref('');

async function load(): Promise<void> {
  loading.value = true;
  loadError.value = null;
  try {
    const data = await gainosApi.qgos({
      limit: limit.value,
      ...(stateFilter.value ? { state: stateFilter.value } : {}),
    });
    rows.value = Array.isArray(data) ? data : ((data as unknown as { data?: QgoView[] })?.data ?? []);
  } catch (error) {
    loadError.value = failureText(error);
    rows.value = [];
  } finally {
    loading.value = false;
  }
}

async function openDetail(id: string): Promise<void> {
  detailLoading.value = true;
  detailError.value = null;
  actionError.value = null;
  notice.value = null;
  declineArmed.value = false;
  declinePreset.value = '';
  declineReason.value = '';
  evidenceExpanded.value = false;
  try {
    selected.value = await gainosApi.qgo(id);
  } catch (error) {
    detailError.value = failureText(error);
    selected.value = null;
  } finally {
    detailLoading.value = false;
  }
}

function closeDetail(): void {
  if (actionBusy.value) return;
  selected.value = null;
}

async function refreshDetail(): Promise<void> {
  if (!selected.value) return;
  await openDetail(selected.value.id);
  await load();
}

async function accept(): Promise<void> {
  if (!legacy.value || !selected.value || actionBusy.value) return;
  actionBusy.value = true;
  actionError.value = null;
  try {
    await gainosApi.acceptQgo(selected.value.id);
    notice.value = $t('gainos.qgos.acceptedNotice');
    await refreshDetail();
  } catch (error) {
    actionError.value = failureText(error);
  } finally {
    actionBusy.value = false;
  }
}

async function decline(): Promise<void> {
  if (!legacy.value || !selected.value || actionBusy.value) return;
  if (!declineArmed.value) {
    declineArmed.value = true;
    return;
  }
  actionBusy.value = true;
  actionError.value = null;
  try {
    await gainosApi.declineQgo(
      selected.value.id,
      declineReason.value.trim(),
      declinePreset.value || undefined,
    );
    notice.value = $t('gainos.qgos.declinedNotice');
    declineArmed.value = false;
    declinePreset.value = '';
    await refreshDetail();
  } catch (error) {
    actionError.value = failureText(error);
  } finally {
    actionBusy.value = false;
  }
}

// Keep the same command for an uncertain result until the form or target changes.
let pendingOutcome: { form: string; commandId: string } | undefined;
async function submitOutcome(): Promise<void> {
  const sao = selected.value?.sao;
  if (!legacy.value || !sao || sao.state !== 'ACCEPTED' || actionBusy.value) return;
  actionBusy.value = true;
  actionError.value = null;
  try {
    const input = {
      outcome: outcomeValue.value,
      ...(outcomeNote.value.trim() ? { note: outcomeNote.value.trim() } : {}),
      ...(outcomeOccurredAt.value ? { occurredAt: new Date(outcomeOccurredAt.value).toISOString() } : {}),
    };
    const form = JSON.stringify([sao.id, input]);
    if (pendingOutcome?.form !== form) pendingOutcome = { form, commandId: newAttemptId() };
    await gainosApi.addQgoOutcome(sao.id, { ...input, commandId: pendingOutcome.commandId });
    pendingOutcome = undefined;
    notice.value = $t('gainos.qgos.outcomeSaved');
    outcomeNote.value = '';
    outcomeOccurredAt.value = '';
    await refreshDetail();
  } catch (error) {
    actionError.value = failureText(error);
  } finally {
    actionBusy.value = false;
  }
}

const hasSaoAccepted = computed(() => selected.value?.sao?.state === 'ACCEPTED');

function stateLabel(state: string): string {
  return $t(`gainos.qgos.state.${state}` as Parameters<typeof $t>[0]);
}

function outcomeLabel(value: string): string {
  return $t(`gainos.qgos.outcome.${value}` as Parameters<typeof $t>[0]);
}

function outcomeSourceLabel(source?: string | null): string {
  const normalized = (source ?? '').trim().toUpperCase();
  const known = ['MANUAL', 'SYSTEM', 'AUTO', 'REPLY', 'OUTREACH', 'IMPORT'];
  const key = known.includes(normalized)
    ? `gainosP0.qgos.source.${normalized}`
    : 'gainosP0.qgos.source.UNKNOWN';
  return $t(key as Parameters<typeof $t>[0]);
}

function evidenceTypeLabel(value: string): string {
  const key = `gainos.leads.evidenceType.${value}` as Parameters<typeof $t>[0];
  const label = $t(key);
  return label === key ? value : label;
}

function fmt(value: string | null | undefined): string {
  return formatDateTime(value) || value || '—';
}

const outcomeOptions = OUTCOME_VALUES.map((value) => ({ value, label: outcomeLabel(value) }));

onMounted(load);
</script>

<template>
  <PageContainer :compact="embedded" :class="{ 'qg--embedded': embedded }">
    <PageHeader
      v-if="!embedded"
      :subtitle="$t('gainos.qgos.subtitle')"
      :title="$t('gainos.qgos.title')"
    >
      <template #actions>
        <Button @click="$router.push('/outreach?tab=campaigns')">{{ $t('gainos.qgos.goCampaigns') }}</Button>
        <Button @click="$router.push('/leads')">{{ $t('gainos.qgos.backToLeads') }}</Button>
        <Button :loading="loading" @click="load">
          {{ loading ? $t('gainos.common.refreshing') : $t('gainos.common.refresh') }}
        </Button>
      </template>
    </PageHeader>
    <div v-else class="qg__embedded-head">
      <Button :loading="loading" @click="load">
        {{ loading ? $t('gainos.common.refreshing') : $t('gainos.common.refresh') }}
      </Button>
    </div>

    <PurchasePanel @legacy="legacy = $event" />
    <h2 v-if="!legacy" class="mt-4 text-base font-semibold">{{ tr('历史商机（只读）','Legacy opportunities (read-only)') }}</h2>

    <Tabs
      :active-key="stateFilter || 'ALL'"
      @change="(key) => { stateFilter = key === 'ALL' ? '' : String(key); load(); }"
    >
      <Tabs.TabPane
        v-for="state in STATE_TABS"
        :key="state || 'ALL'"
        :tab="state ? stateLabel(state) : $t('gainos.qgos.all')"
      />
    </Tabs>

    <Alert v-if="notice" :message="notice" role="status" show-icon type="success" />
    <ErrorNotice v-if="loadError" :title="loadError.title" :why="loadError.why" :next="loadError.next" :code="loadError.code" />

    <section v-if="loading" class="qg__state">{{ $t('gainos.common.loading') }}</section>
    <section v-else-if="!loadError && rows.length === 0" class="qg__empty">
      <p class="qg__empty-title">{{ $t('gainos.qgos.emptyTitle') }}</p>
      <p class="qg__empty-desc">{{ $t('gainos.qgos.emptyDesc') }}</p>
      <div class="qg__empty-actions">
        <RouterLink class="qg__cta-link" to="/leads">{{ $t('gainos.qgos.emptyCta') }}</RouterLink>
        <RouterLink class="qg__cta-secondary" to="/outreach?tab=campaigns">{{ $t('gainos.campaigns.title') }}</RouterLink>
        <RouterLink class="qg__cta-secondary" to="/outreach?tab=batches">{{ $t('gainos.growth.outreachTitle') }}</RouterLink>
      </div>
    </section>

    <ol v-else class="qg__list">
      <li v-for="row in rows" :key="row.id" class="qg__card-item">
        <button type="button" class="qg__card" @click="openDetail(row.id)" @keydown.enter.stop>
          <span class="qg__card-head">
            <span class="qg__card-title">{{ row.title }}</span>
            <span class="qg__state-badge" :class="`qg__state-badge--${row.state.toLowerCase()}`">{{ stateLabel(row.state) }}</span>
          </span>
          <span class="qg__next">{{ $t('gainos.qgos.nextStep') }}：{{ row.nextStep }}</span>
          <span class="qg__meta">
            <span v-if="typeof row.score === 'number'">{{ $t('gainos.qgos.score', { score: Math.round(row.score * 100) }) }}</span>
            <span>{{ $t('gainos.qgos.evidenceCount', { count: row.evidence.length }) }}</span>
            <span>{{ fmt(row.createdAt) }}</span>
          </span>
        </button>
      </li>
    </ol>

    <p v-if="hasMore" class="qg__more">
      <Button @click="loadMore">{{ $t('gainos.qgos.loadMore') }}</Button>
    </p>

    <Drawer
      :open="Boolean(selected) || detailLoading"
      :title="selected?.title ?? $t('gainos.common.loading')"
      :width="560"
      placement="right"
      @close="closeDetail"
    >
      <div class="qg__drawer-body">
        <p v-if="detailLoading" class="qg__state">{{ $t('gainos.common.loading') }}</p>
        <ErrorNotice v-else-if="detailError" :title="detailError.title" :why="detailError.why" :next="detailError.next" :code="detailError.code" />
        <template v-else-if="selected">
          <div class="qg__block">
            <h3>{{ $t('gainos.qgos.nextStep') }}</h3>
            <p>{{ selected.nextStep }}</p>
          </div>

          <div class="qg__block">
            <h3>
              {{ $t('gainos.qgos.evidenceTitle') }}
              <span class="qg__muted">（{{ selected.evidence.length }}）</span>
            </h3>
            <ul class="qg__evidence" data-gs="qgo-evidence-list">
              <li v-for="(item, i) in visibleEvidence" :key="i" class="qg__evidence-card">
                <span class="qg__evidence-type">{{ evidenceTypeLabel(item.type) }}</span>
                <a v-if="item.url" :href="item.url" target="_blank" rel="noreferrer noopener">{{ item.url }}</a>
                <p v-if="item.support">{{ item.support }}</p>
                <small v-if="item.retrievedAt">{{ fmt(item.retrievedAt) }}</small>
              </li>
            </ul>
            <Button
              v-if="hiddenEvidenceCount > 0"
              class="qg__evidence-toggle"
              data-gs="qgo-evidence-expand"
              size="small"
              type="link"
              @click="evidenceExpanded = !evidenceExpanded"
            >
              {{
                evidenceExpanded
                  ? $t('gainos.qgos.evidenceCollapse')
                  : $t('gainos.qgos.evidenceExpandMore', {
                      count: hiddenEvidenceCount,
                      total: selected.evidence.length,
                    })
              }}
            </Button>
          </div>

          <div class="qg__block">
            <h3>{{ $t('gainos.qgos.saoTitle') }}</h3>
            <p class="qg__muted">QGO · {{ selected.id }} <span v-if="selected.sao"> · SAO · {{ selected.sao.id }}</span></p>
            <p v-if="!selected.sao" class="qg__muted">{{ $t('gainos.qgos.saoPending') }}</p>
            <template v-else>
              <p>
                <span class="qg__state-badge" :class="selected.sao.state === 'ACCEPTED' ? 'qg__state-badge--converted' : 'qg__state-badge--dropped'">
                  {{ selected.sao.state === 'ACCEPTED' ? $t('gainos.qgos.saoAccepted') : $t('gainos.qgos.saoDeclined') }}
                </span>
                <span class="qg__muted"> · {{ fmt(selected.sao.decidedAt) }}</span>
              </p>
              <p v-if="selected.sao.reason" class="qg__muted">{{ $t('gainos.qgos.declineReason') }}：{{ selected.sao.reason }}</p>
            </template>
          </div>

          <div v-if="legacy && selected.state === 'OPEN'" class="qg__block">
            <h3>{{ $t('gainos.qgos.decideTitle') }}</h3>
            <div v-if="declineArmed" class="qg__decline" data-gs="qgo-decline-panel">
              <div class="qg__decline-presets" role="group" :aria-label="$t('gainos.qgos.declineReason')">
                <button
                  v-for="code in DECLINE_PRESET_CODES"
                  :key="code"
                  type="button"
                  class="qg__preset-chip"
                  :class="{ 'is-active': declinePreset === code }"
                  data-gs="qgo-decline-preset"
                  :data-preset="code"
                  @click="selectDeclinePreset(code)"
                >
                  {{ declinePresetLabel(code) }}
                </button>
              </div>
              <Input
                v-model:value="declineReason"
                data-gs="qgo-decline-input"
                :maxlength="1000"
                :placeholder="
                  declinePreset && declinePreset !== 'OTHER'
                    ? $t('gainos.qgos.declineReasonOptionalHint')
                    : $t('gainos.qgos.declineReasonHint')
                "
              />
            </div>
            <div class="qg__actions">
              <Button type="primary" :disabled="actionBusy" :loading="actionBusy" @click="accept">
                {{ actionBusy ? $t('gainos.common.loading') : $t('gainos.qgos.accept') }}
              </Button>
              <Button
                danger
                data-gs="qgo-decline-btn"
                :disabled="actionBusy || !canConfirmDecline"
                @click="decline"
              >
                {{ declineArmed ? $t('gainos.qgos.declineConfirm') : $t('gainos.qgos.decline') }}
              </Button>
            </div>
          </div>

          <div v-if="hasSaoAccepted || selected.outcomes?.length" class="qg__block">
            <h3>{{ $t('gainos.qgos.outcomeTitle') }}</h3>
            <div v-if="legacy && hasSaoAccepted" class="qg__outcome-form">
              <Select v-model:value="outcomeValue" :aria-label="$t('gainos.qgos.outcomeTitle')" :options="outcomeOptions" />
              <Input v-model:value="outcomeOccurredAt" type="datetime-local" :aria-label="$t('gainos.qgos.occurredAt')" />
              <Input v-model:value="outcomeNote" :maxlength="2000" :placeholder="$t('gainos.qgos.outcomeNoteHint')" />
              <Button type="primary" :disabled="actionBusy" :loading="actionBusy" @click="submitOutcome">
                {{ actionBusy ? $t('gainos.common.loading') : $t('gainos.qgos.outcomeSubmit') }}
              </Button>
            </div>
            <ul v-if="selected.outcomes?.length" class="qg__outcomes">
              <li v-for="outcome in selected.outcomes" :key="outcome.id">
                <span class="qg__outcome-badge">{{ outcomeLabel(outcome.outcome) }}</span>
                <span class="qg__muted">{{ fmt(outcome.occurredAt) }} · {{ outcomeSourceLabel(outcome.source) }}</span>
                <p v-if="outcome.note">{{ outcome.note }}</p>
              </li>
            </ul>
          </div>

          <ErrorNotice v-if="actionError" :title="actionError.title" :why="actionError.why" :next="actionError.next" :code="actionError.code" />
        </template>
      </div>
    </Drawer>
  </PageContainer>
</template>

<style scoped>
.qg__cta-link {
  display: inline-flex; align-items: center; justify-content: center;
  margin-top: 12px; padding: 8px 16px; border-radius: 10px;
  background: var(--gs-accent-cta); color: var(--gs-accent-cta-fg);
  font-size: 13.5px; font-weight: 600; text-decoration: none;
}
.qg__cta-link:hover { background: var(--gs-accent-cta-hover); color: var(--gs-accent-cta-fg); }
.qg__empty-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; }
.qg__empty-actions .qg__cta-link { margin-top: 0; }
.qg__cta-secondary {
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--gs-border); border-radius: 8px; padding: 9px 18px;
  background: var(--gs-surface); color: var(--gs-fg-2); font-size: 13.5px; text-decoration: none;
}
.qg__cta-secondary:hover { border-color: var(--gs-accent); color: var(--gs-accent-strong); }
.qg--embedded { padding: 0; max-width: none; margin: 0; gap: 12px; }
.qg__embedded-head { display: flex; justify-content: flex-end; }
.qg__more { margin: 8px 0 0; text-align: center; }

.qg__state { color: var(--gs-fg-muted); }
.qg__empty { display: grid; gap: 6px; padding: 40px 0; text-align: center; justify-items: center; }
.qg__empty :deep(.ant-btn) { width: auto; }
.qg__empty-title { margin: 0; font-size: 16px; font-weight: 600; }
.qg__empty-desc { margin: 0 0 12px; color: var(--gs-fg-muted); font-size: 13.5px; }

.qg__list { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
.qg__card-item { margin: 0; padding: 0; }
.qg__card { width: 100%; text-align: left; font: inherit; color: inherit; border: 1px solid var(--gs-border); border-radius: 12px; padding: 14px 16px; cursor: pointer; background: var(--gs-bg); display: block; }
.qg__card:hover { border-color: var(--gs-accent); }
.qg__card:focus-visible { outline: 2px solid var(--gs-accent); outline-offset: 2px; }
.qg__card-head { display: flex; justify-content: space-between; gap: 10px; align-items: center; }
.qg__card-title { margin: 0; font-size: 16px; font-weight: 600; }
.qg__next { display: block; margin: 8px 0 6px; font-size: 13.5px; color: var(--gs-fg); }
.qg__meta { display: flex; gap: 12px; font-size: 12px; color: var(--gs-fg-subtle); }

.qg__state-badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 12px; background: var(--gs-divider); color: var(--gs-fg-muted); }
.qg__state-badge--open { background: var(--gs-accent-soft); color: var(--gs-accent-strong); }
.qg__state-badge--converted { background: var(--gs-success-bg); color: var(--gs-success-fg); }
.qg__state-badge--dropped { background: var(--gs-danger-bg); color: var(--gs-danger); }

.qg__drawer-body { display: grid; gap: 16px; }
.qg__block h3 { margin: 0 0 8px; font-size: 14px; }
.qg__block p { margin: 4px 0; font-size: 13.5px; }
.qg__muted { color: var(--gs-fg-muted); font-size: 12.5px; }

.qg__evidence { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.qg__evidence-card { border: 1px solid var(--gs-border); border-radius: 10px; padding: 10px 12px; display: grid; gap: 4px; }
.qg__evidence-type { font-size: 12px; color: var(--gs-fg-subtle); text-transform: uppercase; letter-spacing: 0.05em; }
.qg__evidence-card a { font-size: 12.5px; word-break: break-all; color: var(--gs-accent-strong); }
.qg__evidence-card p { margin: 0; font-size: 13px; }
.qg__evidence-card small { color: var(--gs-fg-subtle); }
.qg__evidence-toggle { margin-top: 6px; padding-left: 0; }

.qg__actions { display: flex; gap: 8px; }
.qg__decline { display: grid; gap: 8px; margin-bottom: 8px; }
.qg__decline-presets { display: flex; flex-wrap: wrap; gap: 6px; }
.qg__preset-chip {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--gs-border);
  background: var(--gs-bg);
  color: var(--gs-fg-2);
  font-size: 12px;
  cursor: pointer;
}
.qg__preset-chip:hover { border-color: var(--gs-accent); color: var(--gs-accent-strong); }
.qg__preset-chip.is-active {
  border-color: var(--gs-danger);
  background: var(--gs-danger-bg);
  color: var(--gs-danger);
  font-weight: 600;
}

.qg__outcome-form { display: grid; gap: 8px; }
.qg__outcomes { list-style: none; margin: 10px 0 0; padding: 0; display: grid; gap: 8px; }
.qg__outcomes li { border-left: 3px solid var(--gs-border); padding-left: 10px; }
.qg__outcome-badge { font-weight: 600; font-size: 13px; margin-right: 8px; }
</style>
