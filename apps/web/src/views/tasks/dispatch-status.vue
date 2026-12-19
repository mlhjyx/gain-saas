<script lang="ts" setup>
import type { AcquisitionTaskView, DispatchHandle } from '#/api/gainos';

import { onMounted, onUnmounted, ref, watch } from 'vue';
import { Alert, Button } from 'ant-design-vue';

import { gainosApi } from '#/api/gainos';
import { finishedIntent, intentChanges, isDispatchPending, useDiscoveryIntent } from '#/composables/discovery-intent';
import { $t } from '#/locales';

import { DiscoveryIntentNotice, dispatchFailure, planActionError } from './plan-action-error';

const props = defineProps<{ tasks: AcquisitionTaskView[]; taskId?: string; planId?: string }>();
const emit = defineEmits<{ recovered: []; settled: [taskRunIds: string[]] }>();
const disposition = (state?: string | null) => ['REJECTED', 'ABANDONED_UNVERIFIED', 'LATE_ACCEPTED'].includes(state ?? '');
const intents = useDiscoveryIntent();
const rows = ref<DispatchHandle[]>([]);
const error = ref('');
const unknown = ref(false);
const busy = ref('');
const terminal = new Map<string, DispatchHandle>();
const tracked = new Map<string, { taskId: string; id: string; key?: string }>();
let timer: ReturnType<typeof setTimeout>;
let generation = 0;
let active = false;

async function refresh() {
  const seq = ++generation;
  clearTimeout(timer);
  const isCurrent = () => active && seq === generation;
  const targets = new Map(tracked);
  const resolved = new Set<string>();
  let lookupError = '';
  let uncertain = false;
  let linked = false;
  for (const task of props.tasks) {
    for (const run of task.runs ?? []) {
      if (disposition(run.dispatchState) && run.dispatchState !== 'LATE_ACCEPTED' && !terminal.has(run.id)) {
        terminal.set(run.id, {
          taskId: task.id, taskRunId: run.id, runId: run.runId, status: run.status, dispatchState: run.dispatchState,
          dispatchVersion: 0, canResume: false, dispatchError: run.dispatchError, details: run.details,
        });
      }
      if (isDispatchPending(run.dispatchState) || run.dispatchState === 'LATE_ACCEPTED') {
        if (!targets.has(run.id)) targets.set(run.id, { taskId: task.id, id: run.id });
      }
    }
  }
  try {
    const found = await intents.savedHandles(props.tasks, props, isCurrent);
    if (!isCurrent()) return;
    for (const item of found.saved) {
      const target = item.key ? item : targets.get(item.id) ?? item;
      targets.set(item.id, target);
      if (!terminal.has(item.id)) tracked.set(item.id, target);
    }
    for (const id of found.resolved) resolved.add(id);
    uncertain = found.unknown;
    linked = found.recovered;
  } catch (err) {
    if (!isCurrent()) return;
    lookupError = planActionError(err, 'launch').title;
    if (err instanceof DiscoveryIntentNotice && err.reason === 'selectionChanged') {
      rows.value = [];
      unknown.value = false;
      error.value = lookupError;
      return;
    }
  }
  const next: DispatchHandle[] = [];
  for (const item of targets.values()) {
    if (!isCurrent()) return;
    try {
      const cached = terminal.get(item.id);
      const listed = props.tasks.find(task => task.id === item.taskId)?.runs.find(run => run.id === item.id);
      const row = cached && !(cached.dispatchState === 'ABANDONED_UNVERIFIED' && listed?.dispatchState === 'LATE_ACCEPTED')
        ? cached : await gainosApi.taskRun(item.taskId, item.id);
      if (!isCurrent()) return;
      if (row.taskId !== item.taskId || row.taskRunId !== item.id) throw new Error('Invalid dispatch handle');
      if (isDispatchPending(row.dispatchState)) next.push(row);
      if (!isDispatchPending(row.dispatchState) && (row.runId || finishedIntent(row))) {
        const wasTracked = tracked.delete(item.id);
        if (item.key) intents.settle(item.key, item.id);
        if (wasTracked || (!terminal.has(item.id) && (item.key || listed?.dispatchState !== row.dispatchState))) resolved.add(item.id);
        terminal.set(item.id, row);
      }
    } catch (err) {
      if (!isCurrent()) return;
      lookupError = planActionError(err, 'launch').title;
      const previous = rows.value.find(r => r.taskRunId === item.id);
      if (previous && isDispatchPending(previous.dispatchState)) next.push({ ...previous, canResume: false });
    }
  }
  if (!isCurrent()) return;
  rows.value = [...next, ...[...terminal.values()].filter(row => disposition(row.dispatchState))];
  const recovered = (unknown.value || linked) && !uncertain && !lookupError;
  unknown.value = uncertain;
  error.value = lookupError;
  if (next.length || (lookupError && [...targets.keys()].some(id => !terminal.has(id)))) {
    timer = setTimeout(refresh, 5_000);
  }
  if (resolved.size) emit('settled', [...resolved]);
  else if (recovered) emit('recovered');
}

async function resume(row: DispatchHandle) {
  if (busy.value) return;
  const identity = intents.identityVersion.value;
  const task = props.taskId;
  const plan = props.planId;
  const isCurrent = () => active && identity === intents.identityVersion.value && task === props.taskId && plan === props.planId;
  busy.value = row.taskRunId;
  try {
    const result = await intents.resume(row, isCurrent);
    if (!isCurrent()) return;
    if (!isDispatchPending(result.dispatchState)) {
      tracked.delete(result.taskRunId);
      terminal.set(result.taskRunId, result);
    }
    await refresh();
    if (isCurrent() && !isDispatchPending(result.dispatchState)) emit('settled', [result.taskRunId]);
  } catch (err) {
    if (!isCurrent()) return;
    await refresh();
    if (isCurrent() && !terminal.has(row.taskRunId) && rows.value.some(current =>
      current.taskRunId === row.taskRunId && current.dispatchVersion === row.dispatchVersion
      && current.canResume === row.canResume)) error.value = planActionError(err, 'launch').title;
  } finally {
    if (isCurrent()) busy.value = '';
  }
}

watch([() => props.taskId, () => props.planId, intents.identityVersion], ([, , identity], [, , previous]) => {
  ++generation;
  clearTimeout(timer);
  terminal.clear();
  tracked.clear();
  rows.value = [];
  unknown.value = false;
  busy.value = '';
  error.value = '';
  if (active && identity === previous) void refresh();
}, { flush: 'sync' });
watch(() => props.tasks, () => { if (active) void refresh(); });
onMounted(() => {
  active = true;
  intentChanges.addEventListener('change', refresh);
  window.addEventListener('storage', refresh);
  void refresh();
});
onUnmounted(() => {
  active = false;
  ++generation;
  clearTimeout(timer);
  intentChanges.removeEventListener('change', refresh);
  window.removeEventListener('storage', refresh);
});
</script>

<template>
  <div v-for="row in rows" :key="row.taskRunId" role="status" class="mb-3" data-gs="dispatch-status-row">
    <Alert v-if="row.dispatchState === 'REJECTED'" show-icon type="warning"
      :message="dispatchFailure(row).title" data-gs="dispatch-rejected">
      <template #description>
        <p v-if="dispatchFailure(row).why">{{ dispatchFailure(row).why }}</p>
        <p>{{ dispatchFailure(row).next }}</p>
      </template>
    </Alert>
    <Alert v-else-if="disposition(row.dispatchState)" show-icon type="warning"
      :message="$t(row.dispatchState === 'LATE_ACCEPTED' ? 'gainosBuyerJourney.sourcing.lateAccepted' : 'gainosBuyerJourney.sourcing.abandoned')"
      :description="$t(row.dispatchState === 'LATE_ACCEPTED' ? 'gainosBuyerJourney.sourcing.lateExplain' : 'gainosBuyerJourney.sourcing.abandonExplain')" />
    <Alert v-else show-icon type="info" :message="$t('gainosBuyerJourney.sourcing.dispatchPending')">
      <template #description>
        {{ $t('gainosBuyerJourney.sourcing.dispatchExplain') }}
        <span v-if="row.dispatchState === 'REVIEW'">{{ $t('gainosBuyerJourney.sourcing.dispatchReview') }}</span>
        <Button v-if="row.canResume" :loading="busy === row.taskRunId" data-gs="dispatch-resume-btn" @click="resume(row)">
          {{ $t('gainosBuyerJourney.sourcing.dispatchResume') }}
        </Button>
      </template>
    </Alert>
  </div>
  <p v-if="unknown" role="status">{{ $t('gainosBuyerJourney.sourcing.managed.executionUnknown') }}</p>
  <p v-if="error" role="alert">{{ error }}</p>
  <Button v-if="unknown || error" class="mb-3" data-gs="dispatch-check-status" @click="refresh">
    {{ $t('gainosBuyerJourney.sourcing.managed.checkStatus') }}
  </Button>
</template>
