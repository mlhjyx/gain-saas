<script setup lang="ts">
import { BarChart3, Pencil, RefreshCw } from '@lucide/vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { profileToolsApi } from '@/api/domains/profile-tools';
import { sourcingApi, type BuyerProfile, type UpdateBuyerProfileInput } from '@/api/domains/sourcing';
import { fetchWorkspaceContext } from '@/api/domains/workspace';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { UiButton, UiDrawer, UiInput, toast } from '@/components/ui';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useSessionStore } from '@/stores/session';
import { formatDateTime } from '@/utils/format';
import { isUnknownOutcomeError } from '@/utils/id';
import { marketLabel } from './presentation';

const props = defineProps<{ profile: BuyerProfile }>();
const { t, te, locale } = useI18n();
const session = useSessionStore();
const generation = session.sessionGeneration;
const client = useQueryClient();
const write = useWriteIntent();
const id = computed(() => props.profile.id);
const member = computed(() => session.sessionGeneration === generation && !!session.workspaceId &&
  !session.isIdentityOnly && !!id.value && !!props.profile.companyId);
const access = useQuery({
  queryKey: queryKeys.workspace.context(),
  queryFn: ({ signal }) => fetchWorkspaceContext({ signal, identityOnly: session.isIdentityOnly }),
  enabled: member,
  staleTime: 60_000,
});
const canWrite = computed(() => {
  const ctx = access.data.value;
  return member.value && access.isSuccess.value && ctx?.workspace?.id === session.workspaceId &&
    ctx.user?.id === session.snapshot?.userId && ctx.allowedActions?.includes('acquisition.run');
});
const canEdit = computed(() => canWrite.value && Number.isSafeInteger(props.profile.version) &&
  props.profile.version > 0 && !['ARCHIVED', 'SUPERSEDED'].includes(props.profile.status));
const editOpen = ref(false);
const feedbackOpen = ref(false);
const editError = ref('');
const feedbackError = ref('');
const conflict = ref(false);
const checking = ref(false);

// Keep unresolved operations across drawer closes and route changes, scoped to this session.
const operations = session.sessionResource('profile-tools', () =>
  ref<Record<string, 'pending' | 'unknown' | undefined>>({}));
const saveKey = computed(() => 'edit:' + id.value);
const computeKey = computed(() => 'recompute:' + id.value);
const saveState = computed(() => operations.value[saveKey.value]);
const computeState = computed(() => operations.value[computeKey.value]);
const refresh = () => client.invalidateQueries({ queryKey: queryKeys.sourcing.all });
let revision = 0;
onBeforeUnmount(() => { revision++; });
watch([id, () => props.profile.companyId, member], () => {
  revision++;
  editOpen.value = feedbackOpen.value = checking.value = false;
  editError.value = feedbackError.value = '';
  conflict.value = false;
});

const lists = ['painPoints', 'triggerSignals', 'exclusions', 'valueProps'] as const;
const attributes = ['country', 'industry', 'sub_industry', 'end_markets', 'product', 'trade_side',
  'tech', 'keywords', 'business_model', 'role', 'company_size', 'employee_count', 'region', 'revenue', 'certifications'];
const multiline = new Set(['end_markets', 'product', 'tech', 'keywords', 'certifications']);
const split = (text: string, separator = /\n/) => text.split(separator).map(part => part.trim()).filter(Boolean);
function formFor(p: BuyerProfile) {
  const other = { ...p.companyAttributes };
  const fields: Record<string, string> = {};
  for (const key of attributes) {
    const value = other[key];
    if (Array.isArray(value) && value.every(item => typeof item === 'string')) fields[key] = value.join('\n');
    else if (value == null || typeof value === 'string' || typeof value === 'number') fields[key] = String(value ?? '');
    else continue; // Nested and mixed values stay in the advanced editor without coercion.
    delete other[key];
  }
  return {
    name: p.name, targetMarkets: p.targetMarkets.join(', '),
    painPoints: p.painPoints.join('\n'), triggerSignals: p.triggerSignals.join('\n'),
    exclusions: p.exclusions.join('\n'), valueProps: p.valueProps.join('\n'),
    fields, other: JSON.stringify(other, null, 2),
  };
}
// Freeze the edit version even if a parent updates its cached record in place.
const snapshot = (profile: BuyerProfile): BuyerProfile => JSON.parse(JSON.stringify(profile));
const base = ref(snapshot(props.profile));
const form = ref(formFor(base.value));
const stale = computed(() => conflict.value || base.value.id !== id.value ||
  base.value.version !== props.profile.version || base.value.status !== props.profile.status || !canEdit.value);
function openEdit() {
  if (!canEdit.value || saveState.value || checking.value) return;
  base.value = snapshot(props.profile);
  form.value = formFor(base.value);
  editError.value = '';
  editOpen.value = true;
}

// The engine merges companyAttributes by top-level key. Never replay untouched nested snapshots.
const changes = computed(() => {
  const original = formFor(base.value);
  const draft = form.value;
  const patch: UpdateBuyerProfileInput = { expectedVersion: base.value.version };
  if (draft.name !== original.name) patch.name = draft.name.trim();
  if (base.value.status !== 'ACTIVE' && draft.targetMarkets !== original.targetMarkets) {
    patch.targetMarkets = split(draft.targetMarkets, /[,，、\n]/);
  }
  for (const key of lists) if (draft[key] !== original[key]) patch[key] = split(draft[key]);
  const attrs: Record<string, unknown> = Object.create(null);
  for (const [key, text] of Object.entries(draft.fields)) {
    if (text === original.fields[key]) continue;
    const previous = base.value.companyAttributes?.[key];
    const values = split(text, multiline.has(key) || Array.isArray(previous) ? /\n/ : /[,，、\n]/);
    if (typeof previous === 'number' && text.trim()) {
      if (!Number.isFinite(Number(text))) return { error: 'number' };
      attrs[key] = Number(text);
    } else attrs[key] = Array.isArray(previous) || values.length > 1 ? values : values[0] ?? '';
  }
  if (draft.other !== original.other) {
    try {
      const extra = JSON.parse(draft.other);
      if (!extra || typeof extra !== 'object' || Array.isArray(extra) ||
          Object.keys(JSON.parse(original.other)).some(key => !Object.hasOwn(extra, key))) return { error: 'json' };
      for (const [key, value] of Object.entries(extra)) {
        if (Object.hasOwn(draft.fields, key)) return { error: 'json' };
        if (JSON.stringify(value) !== JSON.stringify(base.value.companyAttributes?.[key])) attrs[key] = value;
      }
    } catch { return { error: 'json' }; }
  }
  if (Object.keys(attrs).length) patch.companyAttributes = attrs;
  return { patch: Object.keys(patch).length > 1 ? patch : undefined };
});
async function save() {
  const patch = changes.value.patch;
  if (!editOpen.value || stale.value || saveState.value || !patch) return;
  const current = revision;
  const profiles = client.getQueryData<BuyerProfile[]>([...queryKeys.sourcing.icps(), base.value.companyId]);
  const listed = profiles?.find(item => item.id === id.value);
  const detail = client.getQueryData<BuyerProfile>(queryKeys.sourcing.icpDetail(id.value));
  if ([listed, detail, summary.value && { version: summary.value.icpVersion }].some(
    item => item && item.version > patch.expectedVersion)) {
    conflict.value = true;
    return;
  }
  const slot = saveKey.value;
  const profile = base.value;
  operations.value[slot] = 'pending';
  editError.value = '';
  try {
    const updated = await profileToolsApi.update(profile, patch);
    if (session.sessionGeneration !== generation) return;
    client.setQueryData<BuyerProfile>(queryKeys.sourcing.icpDetail(profile.id),
      previous => previous && previous.version > updated.version ? previous : updated);
    if (current === revision) {
      editOpen.value = false;
      toast.success(t('profileTools.saved', { version: updated.version }));
    }
    await refresh();
  } catch (error) {
    if (isUnknownOutcomeError(error)) operations.value[slot] = 'unknown';
    if (session.sessionGeneration !== generation) return;
    const changed = error instanceof ApiError && (error.status === 409 ||
      [error.code, error.engineCode].some(code => code === 'VERSION_CONFLICT' || code === 'INVALID_STATE'));
    if (changed || operations.value[slot] === 'unknown') void refresh();
    if (current !== revision) return;
    if (changed) conflict.value = true;
    else editError.value = (error instanceof ApiError && error.userCopy?.title) || t('profileTools.saveFailed');
  } finally {
    if (operations.value[slot] === 'pending') delete operations.value[slot];
  }
}
async function checkProfile() {
  if (checking.value || !member.value) return;
  const current = revision;
  const profile = props.profile;
  checking.value = true;
  try {
    const latest = await profileToolsApi.latest(profile);
    if (current !== revision || session.sessionGeneration !== generation) return;
    if (latest.version < props.profile.version) throw new Error();
    client.setQueryData(queryKeys.sourcing.icpDetail(id.value), latest);
    delete operations.value[saveKey.value];
    conflict.value = editOpen.value = false;
    toast.info(t('profileTools.checked', { version: latest.version }));
    void refresh();
  } catch {
    if (current === revision) toast.error(t('profileTools.readFailed'));
  } finally {
    if (current === revision) checking.value = false;
  }
}

const enabled = computed(() => member.value && feedbackOpen.value);
const reportQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.icpFeedback(id.value)),
  queryFn: ({ queryKey, signal }) => profileToolsApi.report(queryKey[2], signal), enabled,
});
const summaryQuery = useQuery({
  queryKey: computed(() => [...queryKeys.sourcing.icpFeedback(id.value), 'summary'] as const),
  queryFn: ({ queryKey, signal }) => profileToolsApi.summary(queryKey[2], signal), enabled,
});
const queueQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.leadQueues(id.value)),
  queryFn: ({ queryKey, signal }) => sourcingApi.getLeadQueues(queryKey[2], signal), enabled,
});
const queries = [reportQuery, summaryQuery, queueQuery];
const fetching = computed(() => queries.some(query => query.isFetching.value));
const report = computed(() => reportQuery.isSuccess.value ? reportQuery.data.value : undefined);
const summary = computed(() => summaryQuery.isSuccess.value ? summaryQuery.data.value : undefined);
const basis = computed(() => queueQuery.isSuccess.value ? queueQuery.data.value?.queueBasis : undefined);
const partial = computed(() => queries.some(query => query.isError.value) ||
  (queueQuery.isSuccess.value && (!Number.isSafeInteger(basis.value?.human_accept) ||
    !Number.isSafeInteger(basis.value?.human_reject))));
const outreach = computed(() => summary.value?.outreachReferences ?? report.value?.outreachReferences);
const exclusions = ['excludedDomains', 'excludedKeywords', 'excludedBusinessModels'] as const;
const statGroups = ['outcomeCounts', 'rejectionReasonCounts'] as const;
function label(code: string) {
  const key = 'profileTools.codes.' + code.toLowerCase();
  return te(key) ? t(key) : code.replaceAll('_', ' ');
}
function segment(dimension: string, key: string) {
  if (key === 'unknown') return label(key);
  return dimension === 'country' ? marketLabel(key, locale.value) : key;
}
function redact(value: string | null) {
  return value?.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '…');
}
async function readFeedback() {
  if (fetching.value || !enabled.value || computeState.value === 'pending') return;
  const current = revision;
  const slot = computeKey.value;
  const results = await Promise.all(queries.map(query => query.refetch()));
  if (current !== revision || !enabled.value || !results[0]?.isSuccess) return;
  if (operations.value[slot] === 'unknown' && !results[0].isFetching) {
    delete operations.value[slot];
    feedbackError.value = t('profileTools.review');
  }
}
async function recompute() {
  if (!canWrite.value || !enabled.value || computeState.value || fetching.value) return;
  const current = revision;
  const slot = computeKey.value;
  const profileId = id.value;
  operations.value[slot] = 'pending';
  feedbackError.value = '';
  try {
    const result = await write(slot, {}, (_, key) => profileToolsApi.recompute(profileId, key));
    if (session.sessionGeneration !== generation) return;
    if (current === revision) toast.success(t('profileTools.recomputed', result));
    await refresh();
  } catch (error) {
    if (isUnknownOutcomeError(error)) operations.value[slot] = 'unknown';
    else if (current === revision) feedbackError.value =
      (error instanceof ApiError && error.userCopy?.title) || t('profileTools.computeFailed');
  } finally {
    if (operations.value[slot] === 'pending') delete operations.value[slot];
  }
}
</script>

<template>
  <div v-if="member" class="flex flex-wrap items-center gap-2" data-gs="profile-tools">
    <UiButton v-if="canEdit" variant="outline" size="xs" :disabled="!!saveState"
      data-gs="icp-edit" @click="openEdit">
      <Pencil class="size-3.5" /> {{ t('profileTools.edit') }}
    </UiButton>
    <UiButton variant="outline" size="xs" data-gs="icp-feedback" @click="feedbackOpen = true">
      <BarChart3 class="size-3.5" /> {{ t('profileTools.feedback') }}
    </UiButton>
    <UiButton v-if="access.isError.value" variant="ghost" size="xs" @click="access.refetch()">
      {{ t('profileTools.accessRetry') }}
    </UiButton>
    <template v-if="saveState === 'unknown' && !editOpen">
      <p role="alert" class="text-xs text-cinnabar-ink">{{ t('profileTools.unknownSave') }}</p>
      <UiButton size="xs" variant="outline" :loading="checking" @click="checkProfile">{{ t('profileTools.check') }}</UiButton>
    </template>
  </div>

  <UiDrawer :open="editOpen" size="lg" :title="t('profileTools.edit')"
    :description="t('profileTools.version', { name: base.name, version: base.version })"
    @update:open="value => { if (saveState !== 'pending' && !checking) editOpen = value }">
    <fieldset :disabled="!!saveState || stale || checking" class="grid min-w-0 gap-4">
      <label class="grid gap-1.5">
        {{ t('profileTools.name') }}
        <UiInput v-model="form.name" />
      </label>
      <label class="grid gap-1.5">
        {{ t('profileTools.targetMarkets') }}
        <UiInput v-model="form.targetMarkets" :readonly="base.status === 'ACTIVE'" />
        <span class="text-xs text-ink-secondary">{{ t(base.status === 'ACTIVE' ? 'profileTools.active' : 'profileTools.commas') }}</span>
      </label>
      <p class="text-xs text-ink-secondary">{{ t('profileTools.lines') }}</p>
      <label v-for="key in lists" :key="key" class="grid gap-1.5">
        {{ t('profileTools.' + key) }}
        <textarea v-model="form[key]" rows="3" class="profile-area" />
      </label>
      <details class="border-t border-border-subtle pt-3">
        <summary class="cursor-pointer font-semibold">{{ t('profileTools.attributes') }}</summary>
        <div class="mt-3 grid gap-3 sm:grid-cols-2">
          <label v-for="(_, key) in form.fields" :key="key" class="grid content-start gap-1.5">
            {{ t('profileTools.fields.' + key) }}
            <textarea v-if="multiline.has(key) || Array.isArray(base.companyAttributes?.[key])"
              v-model="form.fields[key]" rows="2" class="profile-area" />
            <UiInput v-else v-model="form.fields[key]" />
          </label>
        </div>
        <label class="mt-4 grid gap-1.5">
          {{ t('profileTools.extra') }}
          <span class="text-xs text-ink-secondary">{{ t('profileTools.extraHint') }}</span>
          <textarea v-model="form.other" spellcheck="false" rows="6" class="profile-area font-mono text-xs" />
        </label>
      </details>
    </fieldset>
    <template #footer>
      <p v-if="saveState === 'unknown' || stale || changes.error || editError" role="alert" class="w-full text-xs text-cinnabar-ink">
        {{ saveState === 'unknown' ? t('profileTools.unknownSave') : stale ? t('profileTools.stale')
          : changes.error ? t('profileTools.' + changes.error) : editError }}
      </p>
      <UiButton variant="ghost" :disabled="saveState === 'pending' || checking" @click="editOpen = false">
        {{ t('profileTools.cancel') }}
      </UiButton>
      <UiButton v-if="stale || saveState === 'unknown'" :loading="checking" :disabled="saveState === 'pending'" @click="checkProfile">
        {{ t('profileTools.check') }}
      </UiButton>
      <UiButton v-else :loading="saveState === 'pending'" :disabled="!changes.patch" data-gs="icp-save" @click="save">
        {{ t('profileTools.save') }}
      </UiButton>
    </template>
  </UiDrawer>

  <UiDrawer v-model:open="feedbackOpen" size="lg" :title="t('profileTools.feedback')" :description="profile.name">
    <div class="grid min-w-0 gap-5 break-words" :aria-busy="fetching">
      <div class="flex flex-wrap items-center gap-2">
        <UiButton size="xs" variant="outline" :loading="fetching" :disabled="computeState === 'pending'" @click="readFeedback">
          <RefreshCw class="size-3.5" /> {{ t('profileTools.refresh') }}
        </UiButton>
        <UiButton v-if="canWrite" size="xs" variant="outline" data-gs="icp-feedback-recompute"
          :disabled="fetching || !!computeState" :loading="computeState === 'pending'" @click="recompute">
          {{ t('profileTools.recompute') }}
        </UiButton>
        <p class="w-full text-xs text-ink-secondary">{{ t('profileTools.computeHint') }}</p>
        <p v-if="computeState === 'unknown' || feedbackError" role="alert" class="text-xs text-cinnabar-ink">
          {{ computeState === 'unknown' ? t('profileTools.unknownCompute') : feedbackError }}
        </p>
      </div>
      <p v-if="fetching" role="status" class="text-ink-secondary">{{ t('profileTools.loading') }}</p>
      <p v-if="partial" role="alert" class="text-cinnabar-ink">{{ t('profileTools.readFailed') }}</p>
      <section v-if="basis && Number.isSafeInteger(basis.human_accept) && Number.isSafeInteger(basis.human_reject)">
        <h3 class="font-semibold">{{ t('profileTools.queue') }}</h3>
        <div class="mt-2 flex flex-wrap gap-x-6 gap-y-1 tabular-nums">
          <span>{{ t('profileTools.accepted') }} <strong>{{ basis.human_accept }}</strong></span>
          <span>{{ t('profileTools.rejected') }} <strong>{{ basis.human_reject }}</strong></span>
        </div>
      </section>
      <section v-if="summary" class="grid gap-2 border-t border-border-subtle pt-4" data-gs="icp-learned-feedback">
        <h3 class="font-semibold">{{ t('profileTools.recorded', { count: summary.stats.totalRecorded, version: summary.icpVersion }) }}</h3>
        <p v-if="summary.stats.lastRecordedAt" class="text-xs text-ink-secondary">
          {{ t('profileTools.last', { date: formatDateTime(summary.stats.lastRecordedAt) }) }}
        </p>
        <template v-for="key in statGroups" :key="key">
          <p v-if="Object.keys(summary.stats[key]).length" class="flex flex-wrap gap-x-3 gap-y-1">
            <span class="text-ink-secondary">{{ t('profileTools.' + key) }}</span>
            <span v-for="(count, code) in summary.stats[key]" :key="code">{{ label(code) }} {{ count }}</span>
          </p>
        </template>
        <template v-for="key in exclusions" :key="key">
          <p v-if="summary[key].length">
            <span class="text-ink-secondary">{{ t('profileTools.' + key) }}</span> {{ summary[key].join(' · ') }}
          </p>
        </template>
        <details v-if="summary.counterExamples.length + summary.positiveExamples.length">
          <summary class="cursor-pointer">{{ t('profileTools.examples') }}</summary>
          <ul class="mt-2 grid gap-2">
            <li v-for="(item, index) in [...summary.counterExamples, ...summary.positiveExamples]" :key="index">
              {{ [item.companyName, item.domain, item.industry, label(item.outcome), 'reason' in item ? label(item.reason) : '',
                formatDateTime(item.recordedAt)].filter(Boolean).join(' · ') }}
              <p v-if="'note' in item && item.note" class="text-xs text-ink-secondary">{{ redact(item.note) }}</p>
            </li>
          </ul>
        </details>
      </section>
      <section v-if="report" class="grid min-w-0 gap-3 border-t border-border-subtle pt-4">
        <h3 class="font-semibold">{{ t('profileTools.analysis') }}</h3>
        <p class="text-xs text-ink-secondary">{{ t('profileTools.granularity') }}</p>
        <p v-if="!report.rows.length" class="text-ink-secondary">{{ t('profileTools.empty') }}</p>
        <table v-else class="w-full table-fixed text-left text-xs tabular-nums">
          <thead class="text-ink-secondary">
            <tr>
              <th class="w-2/5 py-2">{{ t('profileTools.segment') }}</th>
              <th>{{ t('profileTools.accepted') }}</th>
              <th>{{ t('profileTools.rejected') }}</th>
              <th>{{ t('profileTools.rate') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in report.rows" :key="row.dimension + ':' + row.dimensionKey" class="border-t border-border-subtle">
              <td class="py-2 pr-2">
                {{ label(row.dimension) }} · {{ segment(row.dimension, row.dimensionKey) }}
                <p v-for="(n, reason) in row.reasonCounts" :key="reason" class="text-ink-secondary">{{ label(reason) }} {{ n }}</p>
              </td>
              <td>{{ row.accepted }}</td>
              <td>{{ row.rejected }}</td>
              <td>{{ row.accepted + row.rejected ? Math.round(100 * row.accepted / (row.accepted + row.rejected)) + '%' : '—' }}</td>
            </tr>
          </tbody>
        </table>
        <details v-if="report.families.length">
          <summary class="cursor-pointer">{{ t('profileTools.families') }}</summary>
          <p v-for="row in report.families" :key="row.queryFamily" class="mt-2 text-xs">
            {{ row.queryFamily.replace(/^source:/, '') }} · {{ t('profileTools.quality', { accepted: row.accepted, samples: row.samples, score: Math.round(row.qualityEma * 100) }) }}
          </p>
        </details>
        <ul v-if="report.suggestions.length" class="grid list-disc gap-2 pl-4">
          <li v-for="item in report.suggestions" :key="item.type + ':' + item.key">
            {{ t('profileTools.suggest', { dimension: label(item.dimension), key: segment(item.dimension, item.key),
              samples: item.sampleSize, rate: Math.round(item.acceptanceRate * 100) }) }}
            {{ item.type.endsWith('_strong_segment') ? t('profileTools.strong') :
              item.type.endsWith('_zero_accept') ? t('profileTools.zero.' + item.dimension) : item.message }}
          </li>
        </ul>
      </section>
      <section v-if="outreach" class="grid gap-2 border-t border-border-subtle pt-4">
        <h3 class="font-semibold">{{ t('profileTools.outreach') }}</h3>
        <p>{{ t('profileTools.signals', { positive: outreach.positiveCount, negative: outreach.negativeCount }) }}</p>
        <ul class="grid gap-2 text-xs">
          <li v-for="item in outreach.items" :key="item.eventId">
            {{ [label(item.sentiment), label(item.eventType), item.companyName, item.domain, item.country && marketLabel(item.country, locale),
              item.industry, item.occurredAt && formatDateTime(item.occurredAt)].filter(Boolean).join(' · ') }}
            <p class="text-ink-secondary">
              {{ label(item.sourceCategory) }} · {{ t('profileTools.evidence', { count: item.evidenceCount }) }} {{ redact(item.detailSummary) }}
            </p>
          </li>
        </ul>
      </section>
    </div>
  </UiDrawer>
</template>

<style scoped>
.profile-area {
  width: 100%;
  min-width: 0;
  padding: 0.5rem 0.875rem;
  background: var(--gs-bg-surface);
  border: 1px solid var(--gs-border-default);
  border-radius: 0.5rem;
  resize: vertical;
}
.profile-area:focus-visible { outline: 2px solid var(--gs-focus-ring); }
</style>
