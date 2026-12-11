<script setup lang="ts">
import { ref, watch } from 'vue';
import { Alert, Button, Modal, Textarea } from 'ant-design-vue';
import { $t } from '#/locales';

interface Row {
  taskRunId: string;
  reviewSince: string | null;
  closedAt: string | null;
  lateAcceptedAt: string | null;
  lateEngineStatus: string | null;
  claimedBy: string | null;
  memberLeft: boolean;
  canAbandon: boolean;
  abandonAfter: string | null;
  run: { dispatchVersion: number; effectiveAttemptId: string; dispatchState: string; engineRunId: string | null };
}
const props = defineProps<{ workspaceId: string; api: <T>(path: string, init?: RequestInit) => Promise<T> }>();
const view = ref<'open' | 'abandoned'>('open');
const rows = ref<Row[]>([]);
const selected = ref<Row | null>(null);
const reason = ref('');
const error = ref('');
const busy = ref(false);
const cursor = ref<string | null>(null);
let sequence = 0;
function path() { return '/api/ops/workspaces/' + encodeURIComponent(props.workspaceId) + '/dispatch-reviews'; }
async function load(more = false) {
  const seq = ++sequence;
  const query = new URLSearchParams({ view: view.value });
  if (more && cursor.value) query.set('after', cursor.value);
  try {
    const result = await props.api<{ data: Row[]; nextCursor: string | null }>(path() + '?' + query);
    if (seq !== sequence) return;
    rows.value = more ? rows.value.concat(result.data) : result.data;
    cursor.value = result.nextCursor;
    error.value = '';
  } catch (err) { if (seq === sequence) error.value = (err as Error).message; }
}
function select(row: Row) { reason.value = ''; error.value = ''; selected.value = row; }
async function abandon() {
  const row = selected.value;
  if (!row?.canAbandon || !reason.value.trim() || busy.value) return;
  const workspaceId = props.workspaceId;
  busy.value = true;
  try {
    await props.api(path() + '/' + row.taskRunId + '/actions', { method: 'POST',
      body: JSON.stringify({ action: 'abandon', expectedVersion: row.run.dispatchVersion, reason: reason.value.trim() }) });
    if (workspaceId === props.workspaceId) { selected.value = null; view.value = 'abandoned'; await load(); }
  } catch (err) { if (workspaceId === props.workspaceId) { selected.value = null; await load(); error.value = (err as Error).message; } }
  finally { busy.value = false; }
}
watch(() => [props.workspaceId, view.value], () => {
  selected.value = null; reason.value = ''; rows.value = []; cursor.value = null; void load();
}, { immediate: true });
</script>
<template>
  <article class="ops__card ops__card--wide" data-gs="dispatch-reviews">
    <h3>{{ $t('gainosBuyerJourney.dispatchOps.title') }}</h3>
    <div class="ops__toolbar">
      <Button :type="view === 'open' ? 'primary' : 'default'" @click="view = 'open'">{{ $t('gainosBuyerJourney.dispatchOps.open') }}</Button>
      <Button :type="view === 'abandoned' ? 'primary' : 'default'" @click="view = 'abandoned'">{{ $t('gainosBuyerJourney.dispatchOps.history') }}</Button>
      <Button @click="load()">{{ $t('gainos.common.refresh') }}</Button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="!rows.length">{{ $t('gainosBuyerJourney.dispatchOps.empty') }}</p>
    <div v-if="rows.length" class="ops__table-wrap">
      <table class="ops__table">
        <thead><tr><th>{{ $t('gainosBuyerJourney.dispatchOps.original') }}</th><th>{{ $t('gainosBuyerJourney.dispatchOps.state') }}</th><th>{{ $t('gainosBuyerJourney.dispatchOps.action') }}</th></tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.taskRunId">
            <td><code>{{ row.taskRunId }}</code></td>
            <td>
              <span v-if="row.lateAcceptedAt">{{ $t('gainosBuyerJourney.sourcing.lateAccepted') }} · {{ row.lateAcceptedAt }}<br><code>{{ row.run.engineRunId }}</code> · {{ row.lateEngineStatus }}</span>
              <span v-else-if="row.closedAt">{{ $t('gainosBuyerJourney.sourcing.abandoned') }} · {{ row.closedAt }}</span>
              <span v-else-if="row.memberLeft">{{ $t('gainosBuyerJourney.dispatchOps.memberLeft') }}</span>
              <span v-else-if="row.abandonAfter">{{ $t('gainosBuyerJourney.dispatchOps.eligibleAt') }} {{ row.abandonAfter }}</span>
              <span v-else>{{ $t('gainosBuyerJourney.sourcing.dispatchPending') }}</span>
            </td>
            <td><Button v-if="!row.closedAt" danger :disabled="!row.canAbandon || busy" @click="select(row)">{{ $t('gainosBuyerJourney.dispatchOps.abandon') }}</Button></td>
          </tr>
        </tbody>
      </table>
    </div>
    <Button v-if="cursor" @click="load(true)">{{ $t('gainosBuyerJourney.dispatchOps.more') }}</Button>
    <Modal :open="!!selected" :title="$t('gainosBuyerJourney.dispatchOps.abandon')" :ok-text="$t('gainosBuyerJourney.dispatchOps.confirm')" :cancel-text="$t('gainos.common.cancel')"
      :ok-button-props="{ danger: true, disabled: !reason.trim() }" :confirm-loading="busy" @ok="abandon" @cancel="selected = null">
      <Alert type="warning" show-icon :message="$t('gainosBuyerJourney.dispatchOps.warning')" />
      <p><code>{{ selected?.taskRunId }}</code></p>
      <label for="dispatch-abandon-reason">{{ $t('gainosBuyerJourney.dispatchOps.reason') }}</label>
      <Textarea id="dispatch-abandon-reason" v-model:value="reason" :maxlength="500" :rows="3" />
    </Modal>
  </article>
</template>
