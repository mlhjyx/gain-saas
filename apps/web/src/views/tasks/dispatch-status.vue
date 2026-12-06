<script lang="ts" setup>
import type { AcquisitionTaskView, DispatchHandle } from '#/api/gainos';
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { Alert, Button } from 'ant-design-vue';
import { gainosApi, failureText } from '#/api/gainos';
import { finishedIntent, intentChanges, isDispatchPending, useDiscoveryIntent } from '#/composables/discovery-intent';
import { mintAttemptId } from '../runs/sourcing-navigation';
import { $t } from '#/locales';

const props = defineProps<{ tasks: AcquisitionTaskView[]; taskId?: string }>();
const emit = defineEmits<{ settled: [] }>();
const disposition = (state?: string | null) => state === 'ABANDONED_UNVERIFIED' || state === 'LATE_ACCEPTED';
const visible = (state?: string | null) => isDispatchPending(state) || disposition(state);
const intents = useDiscoveryIntent();
const rows = ref<DispatchHandle[]>([]);
const error = ref('');
const busy = ref('');
let timer: ReturnType<typeof setTimeout>;
let generation = 0;
let active = false;
async function refresh() {
  const seq = ++generation;
  clearTimeout(timer);
  try {
    const targets = new Map<string, { taskId: string; id: string; key?: string }>();
    for (const task of props.tasks) for (const run of task.runs ?? []) {
      if (visible(run.dispatchState)) targets.set(run.id, { taskId: task.id, id: run.id });
    }
    for (const item of await intents.savedHandles(props.tasks, props.taskId)) targets.set(item.id, item);
    const next: DispatchHandle[] = [];
    let resolved = false;
    let lookupError = '';
    for (const item of targets.values()) {
      let row;
      try { row = await gainosApi.taskRun(item.taskId, item.id); }
      catch (err) {
        const status = (err as { response?: { status?: number } })?.response?.status;
        if (item.key && status === 404) intents.settle(item.key, item.id);
        else {
          lookupError = failureText(err).title;
          const previous = rows.value.find(r => r.taskRunId === item.id);
          if (previous) next.push(previous);
        }
        continue;
      }
      if (!active || seq !== generation) return;
      if (visible(row.dispatchState)) next.push(row);
      if (!isDispatchPending(row.dispatchState) && (row.runId || finishedIntent(row))) {
        if (item.key) intents.settle(item.key, item.id);
        const listed = props.tasks.find(t => t.id === row.taskId)?.runs.find(r => r.id === row.taskRunId);
        if (item.key || listed?.dispatchState !== row.dispatchState) resolved = true;
      }
    }
    if (active && seq === generation) {
      rows.value = next;
      error.value = lookupError;
      if (resolved) emit('settled');
    }
  } catch (err) {
    if (active && seq === generation && rows.value.length) error.value = failureText(err).title;
  } finally {
    // Only unresolved dispatches need fast polling. Abandoned or late-accepted notices are terminal.
    if (active && seq === generation) timer = setTimeout(refresh, rows.value.some(r => isDispatchPending(r.dispatchState)) ? 5_000 : 30_000);
  }
}
async function resume(row: DispatchHandle) {
  if (busy.value) return;
  busy.value = row.taskRunId;
  try {
    await gainosApi.resumeDispatch(row.taskId, row.taskRunId, mintAttemptId(), row.dispatchVersion);
    await refresh();
  } catch (err) { error.value = failureText(err).title; }
  finally { busy.value = ''; }
}
watch(() => [props.taskId, ...props.tasks.flatMap(task => (task.runs ?? [])
  .filter(run => visible(run.dispatchState)).map(run => run.id + run.dispatchState))].join(':'),
  () => { if (active) void refresh(); });
onMounted(() => { active = true; intentChanges.addEventListener('change', refresh); window.addEventListener('storage', refresh); void refresh(); });
onUnmounted(() => { active = false; ++generation; clearTimeout(timer); intentChanges.removeEventListener('change', refresh); window.removeEventListener('storage', refresh); });
</script>

<template>
  <div v-for="row in rows" :key="row.taskRunId" role="status" class="mb-3">
    <Alert v-if="disposition(row.dispatchState)" show-icon type="warning"
      :message="$t(row.dispatchState === 'LATE_ACCEPTED' ? 'gainosBuyerJourney.sourcing.lateAccepted' : 'gainosBuyerJourney.sourcing.abandoned')"
      :description="$t(row.dispatchState === 'LATE_ACCEPTED' ? 'gainosBuyerJourney.sourcing.lateExplain' : 'gainosBuyerJourney.sourcing.abandonExplain')" />
    <Alert v-else show-icon type="info" :message="$t('gainosBuyerJourney.sourcing.dispatchPending')">
      <template #description>
        {{ $t('gainosBuyerJourney.sourcing.dispatchExplain') }}
        <span v-if="row.dispatchState === 'REVIEW'">{{ $t('gainosBuyerJourney.sourcing.dispatchReview') }}</span>
        <Button v-if="row.canResume" :loading="busy === row.taskRunId" @click="resume(row)">
          {{ $t('gainosBuyerJourney.sourcing.dispatchResume') }}
        </Button>
      </template>
    </Alert>
  </div>
  <p v-if="error" role="alert">{{ error }}</p>
</template>
