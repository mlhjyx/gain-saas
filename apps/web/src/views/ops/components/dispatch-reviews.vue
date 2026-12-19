<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Alert, Button, Checkbox, Modal, Textarea } from 'ant-design-vue';
import { $t } from '#/locales';

interface Row {
  reason?: string;
  taskRunId: string;
  closedAt: string | null;
  lateAcceptedAt: string | null;
  lateEngineStatus: string | null;
  claimedBy: string | null;
  authorizedAt: string | null;
  memberLeft: boolean;
  canAbandon: boolean;
  abandonAfter: string | null;
  run: {
    dispatchVersion: number;
    effectiveAttemptId: string;
    dispatchState: string;
    engineRunId: string | null;
    engineRequestSha256: string | null;
    dispatchError: string | null;
    misses: number;
  };
}
type Confirmation = 'abandon' | 'authorize-resume' | 'recheck';
type Action = Confirmation | 'claim';
const props = defineProps<{ workspaceId: string; api: <T>(path: string, init?: RequestInit) => Promise<T> }>();
const view = ref<'open' | 'abandoned'>('open');
const rows = ref<Row[]>([]);
const opsUserId = ref<string | null>(null);
const selected = ref<{ row: Row; action: Confirmation } | null>(null);
const reason = ref('');
const originalBindingVerified = ref(false);
const v4KeyRetained = ref(false);
const noDeletionOrPurge = ref(false);
const senderStoppedVerified = ref(false);
const error = ref('');
const recheckQueued = ref(false);
const busy = ref(false);
const loading = ref(false);
const cursor = ref<string | null>(null);
let scope = 0;

const reasonValid = computed(() => reason.value.trim().length > 0);
const resumeVerified = computed(() =>
  originalBindingVerified.value && v4KeyRetained.value && noDeletionOrPurge.value,
);
const confirmation = computed(() => {
  switch (selected.value?.action) {
    case 'abandon':
      return {
        title: $t('gainosBuyerJourney.dispatchOps.abandon'),
        okText: $t('gainosBuyerJourney.dispatchOps.confirm'),
        wrapClassName: 'dispatch-review-abandon-modal',
        okButtonProps: { danger: true, disabled: !reasonValid.value },
      };
    case 'authorize-resume': {
      const label = $t('gainosBuyerJourney.dispatchOps.authorizeResume');
      return {
        title: label,
        okText: label,
        wrapClassName: 'dispatch-review-resume-modal',
        okButtonProps: { disabled: !resumeVerified.value },
      };
    }
    case 'recheck':
      return {
        title: $t('gainosBuyerJourney.dispatchOps.senderRecheckTitle'),
        okText: $t('gainosBuyerJourney.dispatchOps.queueRecheck'),
        wrapClassName: 'dispatch-review-recheck-modal',
        okButtonProps: { disabled: !senderStoppedVerified.value },
      };
    default:
      return undefined;
  }
});

function path() { return '/api/ops/workspaces/' + encodeURIComponent(props.workspaceId) + '/dispatch-reviews'; }

async function load(more = false) {
  if (loading.value) return;
  const current = scope;
  const query = new URLSearchParams({ view: view.value });
  if (more && cursor.value) query.set('after', cursor.value);
  loading.value = true;
  error.value = '';
  if (!more) {
    rows.value = [];
    cursor.value = null;
  }
  const [list, session] = await Promise.allSettled([
    props.api<{ data: Row[]; nextCursor: string | null }>(path() + '?' + query),
    view.value === 'open'
      ? props.api<{ data: { user: { id: string } } }>('/api/ops/auth/session')
      : Promise.resolve(null),
  ]);
  if (current !== scope) return;
  loading.value = false;
  const userId = session.status === 'fulfilled' ? session.value?.data?.user?.id : null;
  opsUserId.value = typeof userId === 'string' && userId.trim() ? userId : null;
  if (list.status === 'fulfilled') {
    rows.value = more ? rows.value.concat(list.value.data) : list.value.data;
    cursor.value = list.value.nextCursor;
  } else {
    error.value = (list.reason as Error).message;
  }
  if (view.value === 'open' && !opsUserId.value && !error.value) {
    error.value = $t('gainosBuyerJourney.dispatchOps.sessionUnavailable');
  }
}

function canManage(row: Row) {
  return !row.closedAt && !row.run.engineRunId
    && ['DISPATCHING', 'VERIFYING', 'REVIEW'].includes(row.run.dispatchState)
    && !!opsUserId.value && (!row.claimedBy || row.claimedBy === opsUserId.value);
}

function isSendLeaseExpired(row: Row) {
  return row.reason === 'SEND_LEASE_EXPIRED' || row.run.dispatchError === 'SEND_LEASE_EXPIRED';
}

function canAuthorizeResume(row: Row) {
  // The action endpoint also verifies the frozen binding, task state, candidates and resume key under lock.
  return !isSendLeaseExpired(row) && canManage(row) && !!row.claimedBy && !row.authorizedAt
    && row.run.dispatchState === 'REVIEW' && row.run.misses >= 2 && row.run.dispatchError === 'NOT_SEEN'
    && !!row.run.effectiveAttemptId && !!row.run.engineRequestSha256;
}

function select(row: Row, action: Confirmation) {
  reason.value = '';
  originalBindingVerified.value = false;
  v4KeyRetained.value = false;
  noDeletionOrPurge.value = false;
  selected.value = { row, action };
}

function recheck(row: Row) {
  if (isSendLeaseExpired(row)) {
    select(row, 'recheck');
  } else {
    void submit(row, 'recheck');
  }
}

async function submit(row: Row, action: Action) {
  if (busy.value || loading.value || view.value !== 'open' || !rows.value.includes(row) || row.closedAt) return;
  const sendLeaseExpired = isSendLeaseExpired(row);
  const senderRecheck = action === 'recheck' && sendLeaseExpired;
  if (action !== 'abandon' && !canManage(row)) return;
  if (action === 'claim' && row.claimedBy) return;
  if (action === 'abandon' && (sendLeaseExpired || !row.canAbandon || !reasonValid.value)) return;
  if (action === 'authorize-resume' && (!canAuthorizeResume(row) || !resumeVerified.value)) return;
  if (senderRecheck && (!row.claimedBy || !senderStoppedVerified.value)) return;
  if ((action === 'abandon' || action === 'authorize-resume' || senderRecheck)
    && (selected.value?.row !== row || selected.value.action !== action)) return;

  const current = scope;
  const body = {
    action,
    expectedVersion: row.run.dispatchVersion,
    ...(senderRecheck && { senderStoppedVerified: true }),
    ...(action === 'abandon' && { reason: reason.value.trim() }),
    ...(action === 'authorize-resume' && {
      originalBindingVerified: originalBindingVerified.value,
      v4KeyRetained: v4KeyRetained.value,
      noDeletionOrPurge: noDeletionOrPurge.value,
    }),
  };
  busy.value = true;
  error.value = '';
  recheckQueued.value = false;
  try {
    await props.api(path() + '/' + encodeURIComponent(row.taskRunId) + '/actions', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (current !== scope) return;
    selected.value = null;
    if (action === 'abandon') {
      view.value = 'abandoned';
    } else {
      recheckQueued.value = action === 'recheck';
      await load();
    }
  } catch (err) {
    if (current !== scope) return;
    selected.value = null;
    await load();
    if (current === scope) error.value = (err as Error).message;
  } finally {
    if (current === scope) busy.value = false;
  }
}

function confirm() {
  if (selected.value) void submit(selected.value.row, selected.value.action);
}

watch(selected, () => { senderStoppedVerified.value = false; }, { flush: 'sync' });

watch([() => props.workspaceId, view], () => {
  scope++;
  selected.value = null;
  busy.value = false;
  loading.value = false;
  opsUserId.value = null;
  recheckQueued.value = false;
  void load();
}, { immediate: true, flush: 'sync' });
</script>
<template>
  <article class="ops__card ops__card--wide" data-gs="dispatch-reviews">
    <h3>{{ $t('gainosBuyerJourney.dispatchOps.title') }}</h3>
    <div class="ops__toolbar">
      <Button :type="view === 'open' ? 'primary' : 'default'" :disabled="busy" @click="view = 'open'">{{ $t('gainosBuyerJourney.dispatchOps.open') }}</Button>
      <Button :type="view === 'abandoned' ? 'primary' : 'default'" :disabled="busy" @click="view = 'abandoned'">{{ $t('gainosBuyerJourney.dispatchOps.history') }}</Button>
      <Button :disabled="busy || !!selected" :loading="loading" @click="recheckQueued = false; load()">{{ $t('gainos.common.refresh') }}</Button>
    </div>
    <p v-if="recheckQueued" role="status">{{ $t('gainosBuyerJourney.dispatchOps.recheckQueued') }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="!loading && !rows.length">{{ $t('gainosBuyerJourney.dispatchOps.empty') }}</p>
    <div v-if="rows.length" class="ops__table-wrap">
      <table class="ops__table">
        <thead><tr><th>{{ $t('gainosBuyerJourney.dispatchOps.original') }}</th><th>{{ $t('gainosBuyerJourney.dispatchOps.state') }}</th><th>{{ $t('gainosBuyerJourney.dispatchOps.action') }}</th></tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.taskRunId">
            <td class="dispatch-review-reference">
              <code>{{ row.taskRunId }}</code>
              <div v-if="!row.closedAt && isSendLeaseExpired(row)">
                {{ $t('gainosBuyerJourney.dispatchOps.effectiveAttempt') }}
                <br><code>{{ row.run.effectiveAttemptId }}</code>
              </div>
            </td>
            <td>
              <span v-if="row.lateAcceptedAt">{{ $t('gainosBuyerJourney.sourcing.lateAccepted') }} · {{ row.lateAcceptedAt }}<br><code>{{ row.run.engineRunId }}</code> · {{ row.lateEngineStatus }}</span>
              <span v-else-if="row.closedAt">{{ $t('gainosBuyerJourney.sourcing.abandoned') }} · {{ row.closedAt }}</span>
              <span v-else-if="isSendLeaseExpired(row)">{{ $t('gainosBuyerJourney.dispatchOps.sendLeaseExpired') }}</span>
              <span v-else-if="row.memberLeft">{{ $t('gainosBuyerJourney.dispatchOps.memberLeft') }}</span>
              <span v-else-if="row.abandonAfter">{{ $t('gainosBuyerJourney.dispatchOps.eligibleAt') }} {{ row.abandonAfter }}</span>
              <span v-else>{{ $t('gainosBuyerJourney.sourcing.dispatchPending') }}</span>
              <div v-if="!row.closedAt && row.run.dispatchError === 'BINDING_CONFLICT'">
                {{ $t('gainosBuyerJourney.dispatchOps.bindingConflict') }}
              </div>
              <template v-if="!row.closedAt">
                <div v-if="row.claimedBy === opsUserId && opsUserId">{{ $t('gainosBuyerJourney.dispatchOps.claimedByYou') }}</div>
                <div v-else-if="row.claimedBy && opsUserId">{{ $t('gainosBuyerJourney.dispatchOps.claimedByOther') }}</div>
                <div v-if="row.authorizedAt">{{ $t('gainosBuyerJourney.dispatchOps.resumeAuthorized') }} · {{ row.authorizedAt }}</div>
              </template>
            </td>
            <td>
              <div v-if="!row.closedAt" class="ops__toolbar dispatch-review-actions">
                <template v-if="canManage(row)">
                  <Button v-if="!row.claimedBy" data-gs="dispatch-review-claim" :disabled="busy || loading" @click="submit(row, 'claim')">
                    {{ $t('gainosBuyerJourney.dispatchOps.claim') }}
                  </Button>
                  <Button v-if="!isSendLeaseExpired(row) || row.claimedBy" data-gs="dispatch-review-recheck" :disabled="busy || loading" @click="recheck(row)">
                    {{ $t('gainosBuyerJourney.dispatchOps.recheck') }}
                  </Button>
                  <Button v-if="canAuthorizeResume(row)" data-gs="dispatch-review-authorize-resume" :disabled="busy || loading" @click="select(row, 'authorize-resume')">
                    {{ $t('gainosBuyerJourney.dispatchOps.authorizeResume') }}
                  </Button>
                </template>
                <Button v-if="!isSendLeaseExpired(row)" danger data-gs="dispatch-review-abandon" :disabled="!row.canAbandon || busy || loading" @click="select(row, 'abandon')">
                  {{ $t('gainosBuyerJourney.dispatchOps.abandon') }}
                </Button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <Button v-if="cursor" :disabled="busy || loading || !!selected" @click="load(true)">{{ $t('gainosBuyerJourney.dispatchOps.more') }}</Button>
    <Modal
      v-if="selected && confirmation"
      v-bind="confirmation"
      :open="true"
      :cancel-text="$t('gainos.common.cancel')"
      :confirm-loading="busy"
      @ok="confirm"
      @cancel="selected = null"
    >
      <template v-if="selected.action === 'abandon'">
        <Alert type="warning" show-icon :message="$t('gainosBuyerJourney.dispatchOps.warning')" />
        <p class="dispatch-review-reference"><code>{{ selected.row.taskRunId }}</code></p>
        <label for="dispatch-abandon-reason">{{ $t('gainosBuyerJourney.dispatchOps.reason') }}</label>
        <Textarea id="dispatch-abandon-reason" v-model:value="reason" :maxlength="500" :rows="3" />
      </template>
      <template v-else-if="selected.action === 'recheck'">
        <Alert type="warning" show-icon :message="$t('gainosBuyerJourney.dispatchOps.senderRecheckNotice')" />
        <dl class="dispatch-review-reference">
          <dt>{{ $t('gainosBuyerJourney.dispatchOps.original') }}</dt>
          <dd><code>{{ selected.row.taskRunId }}</code></dd>
          <dt>{{ $t('gainosBuyerJourney.dispatchOps.effectiveAttempt') }}</dt>
          <dd><code>{{ selected.row.run.effectiveAttemptId }}</code></dd>
        </dl>
        <Checkbox v-model:checked="senderStoppedVerified" data-gs="dispatch-review-sender-stopped" :disabled="busy">
          {{ $t('gainosBuyerJourney.dispatchOps.senderStoppedVerified') }}
        </Checkbox>
      </template>
      <template v-else>
        <Alert type="info" show-icon :message="$t('gainosBuyerJourney.dispatchOps.resumeNotice')" />
        <dl class="dispatch-review-reference">
          <dt>{{ $t('gainosBuyerJourney.dispatchOps.original') }}</dt>
          <dd><code>{{ selected.row.taskRunId }}</code></dd>
          <dt>{{ $t('gainosBuyerJourney.dispatchOps.effectiveAttempt') }}</dt>
          <dd><code>{{ selected.row.run.effectiveAttemptId }}</code></dd>
          <dt>{{ $t('gainosBuyerJourney.dispatchOps.requestDigest') }}</dt>
          <dd><code>{{ selected.row.run.engineRequestSha256 }}</code></dd>
        </dl>
        <div class="dispatch-review-checks">
          <Checkbox v-model:checked="originalBindingVerified" data-gs="dispatch-review-original-binding" :disabled="busy">
            {{ $t('gainosBuyerJourney.dispatchOps.originalBindingVerified') }}
          </Checkbox>
          <Checkbox v-model:checked="v4KeyRetained" data-gs="dispatch-review-v4-key" :disabled="busy">
            {{ $t('gainosBuyerJourney.dispatchOps.v4KeyRetained') }}
          </Checkbox>
          <Checkbox v-model:checked="noDeletionOrPurge" data-gs="dispatch-review-no-deletion" :disabled="busy">
            {{ $t('gainosBuyerJourney.dispatchOps.noDeletionOrPurge') }}
          </Checkbox>
        </div>
      </template>
    </Modal>
  </article>
</template>

<style scoped>
.dispatch-review-actions { min-width: 10rem; }
.dispatch-review-reference { overflow-wrap: anywhere; }
.dispatch-review-checks { display: grid; gap: 0.75rem; }
.dispatch-review-checks :deep(.ant-checkbox-wrapper) { margin-inline-start: 0; align-items: flex-start; }
</style>
