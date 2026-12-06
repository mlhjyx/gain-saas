<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Alert, Button, Input, Modal, Select } from 'ant-design-vue';
import { formatDateTime } from '@gain-saas/shared';
import { preferences } from '@vben/preferences';
import { $t } from '#/locales';

defineOptions({ name: 'OpsEventQuarantine' });

interface EventRow {
  id: string;
  eventId: string;
  type: string;
  schemaVersion: number | null;
  status: string | null;
  error: string | null;
  attempts: number;
  generation: number;
  receivedAt: string;
  ackedAt: string | null;
  occurredAt: string | null;
  quarantinedAt: string | null;
  nextAttemptAt: string | null;
  queuedSince?: string | null;
}
interface Detail extends EventRow {
  payloadFormat: number | null;
  diagnostics: { payloadKind: string; redacted: boolean; redactionReason: string | null; keyCount: number; topLevelKeys: string[]; aggregateIdKind: string };
  replay: { enabled: boolean; eligible: boolean; code: string | null; activeOperationId: string | null; queuedSince: string | null; reasons: string[]; repairVersions: string[] };
}
interface Receipt {
  id: string; requestedBy: string; reason: string; ticketRef: string; repairVersion: string;
  fromGeneration: number; toGeneration: number | null; status: string; resultCode: string | null;
  attempts: number; previousAttempts: number; auditId: string | null; createdAt: string; completedAt: string | null;
}
interface AuditRow { id: string; action: string; actorId: string; realm: string; at: string }

const props = defineProps<{ workspaceId: string }>();

const view = ref<'quarantined' | 'queued'>('quarantined');
const typeFilter = ref<string>('');
const errorFilter = ref('');
const fromFilter = ref('');
const toFilter = ref('');
const seenTypes = ref<string[]>([]);
const rows = ref<EventRow[]>([]);
const cursor = ref<string | null>(null);
const replayEnabled = ref(false);
const replayableTypes = ref<string[]>([]);
const listError = ref('');
const loading = ref(false);
const detail = ref<Detail | null>(null);
const history = ref<Receipt[]>([]);
const audits = ref<AuditRow[]>([]);
const historyTruncated = ref(false);
const detailError = ref('');
const formOpen = ref(false);
const formError = ref('');
const reason = ref<string>('DEPENDENCY_FIXED');
const ticket = ref('');
const repairVersion = ref<string>('passthrough-v1');
const operationKey = ref('');
const busy = ref(false);
const notice = ref('');
let listSeq = 0;
let detailSeq = 0;

// Approved types first, then any other type seen in this workspace's list.
const typeOptions = computed(() => [{ value: '', label: $t('opsEventQuarantine.allTypes') },
  ...[...new Set([...replayableTypes.value, ...seenTypes.value])].map((value) => ({ value, label: value }))]);
const reasonOptions = computed(() => (detail.value?.replay.reasons ?? []).map((value) => ({ value, label: label('reasons', value) })));
const repairOptions = computed(() => (detail.value?.replay.repairVersions ?? []).map((value) => ({ value, label: label('repairVersions', value) })));
const ticketValid = computed(() => /^[A-Za-z0-9][A-Za-z0-9._#-]{1,63}$/.test(ticket.value.trim()));

function isoOf(local: string) {
  const parsed = new Date(local);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : '';
}
function base() { return '/api/ops/workspaces/' + encodeURIComponent(props.workspaceId) + '/event-quarantine'; }
function time(value: string | null | undefined) { return value ? formatDateTime(value) : $t('opsEventQuarantine.unknown'); }
function code(value: string | null | undefined) {
  if (!value) return '';
  const key = `opsEventQuarantine.codes.${value}`;
  const text = $t(key);
  return text === key ? value : text;
}
function label(group: string, value: string) {
  const key = `opsEventQuarantine.${group}.${value}`;
  const text = $t(key);
  return text === key ? value : text;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T & { error?: { code?: string; message?: string } } }> {
  const headers = new Headers({ 'content-type': 'application/json', 'Accept-Language': preferences.app.locale });
  const response = await fetch(path, { credentials: 'include', ...init, headers });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}
function failure(body: { error?: { code?: string; message?: string } }, status: number) {
  const text = code(body.error?.code);
  return text || body.error?.message || `HTTP ${status}`;
}

async function load(more = false) {
  const seq = ++listSeq;
  const query = new URLSearchParams({ view: view.value });
  if (typeFilter.value) query.set('type', typeFilter.value);
  if (errorFilter.value.trim()) query.set('error', errorFilter.value.trim().toUpperCase());
  if (fromFilter.value && isoOf(fromFilter.value)) query.set('from', isoOf(fromFilter.value));
  if (toFilter.value && isoOf(toFilter.value)) query.set('to', isoOf(toFilter.value));
  if (more && cursor.value) query.set('after', cursor.value);
  loading.value = true;
  try {
    const { status, body } = await request<{ data: EventRow[]; nextCursor: string | null; replayEnabled: boolean; replayableTypes: string[] }>(base() + '?' + query);
    if (seq !== listSeq) return;
    if (status !== 200) { listError.value = failure(body, status); if (!more) rows.value = []; return; }
    // Append by row ID so a page boundary that moved between requests never shows a row twice.
    const known = new Set(more ? rows.value.map((row) => row.id) : []);
    rows.value = more ? rows.value.concat(body.data.filter((row) => !known.has(row.id))) : body.data;
    seenTypes.value = [...new Set([...seenTypes.value, ...body.data.map((row) => row.type).filter(Boolean)])].sort();
    cursor.value = body.nextCursor;
    replayEnabled.value = body.replayEnabled;
    replayableTypes.value = body.replayableTypes;
    listError.value = '';
  } catch (err) {
    if (seq === listSeq) listError.value = (err as Error).message;
  } finally {
    if (seq === listSeq) loading.value = false;
  }
}

async function open(row: EventRow, keepFeedback = false) {
  const seq = ++detailSeq;
  if (!keepFeedback) {
    detailError.value = '';
    notice.value = '';
  }
  formOpen.value = false;
  const path = base() + '/' + encodeURIComponent(row.eventId);
  try {
    const [one, list] = await Promise.all([request<{ data: Detail }>(path),
      request<{ data: Receipt[]; audits: AuditRow[]; truncated: boolean; auditsTruncated: boolean }>(path + '/replays')]);
    if (seq !== detailSeq) return;
    if (one.status !== 200) { detail.value = null; detailError.value = failure(one.body, one.status); return; }
    detail.value = one.body.data;
    history.value = list.status === 200 ? list.body.data : [];
    audits.value = list.status === 200 ? list.body.audits : [];
    historyTruncated.value = list.status === 200 && (list.body.truncated || list.body.auditsTruncated);
    if (list.status !== 200) detailError.value = failure(list.body, list.status);
  } catch (err) {
    if (seq === detailSeq) detailError.value = (err as Error).message;
  }
}

function startReplay() {
  // One key per replay intent. A network retry of the same intent reuses it.
  operationKey.value = crypto.randomUUID();
  formError.value = '';
  ticket.value = '';
  reason.value = detail.value?.replay.reasons[0] ?? 'DEPENDENCY_FIXED';
  repairVersion.value = detail.value?.replay.repairVersions[0] ?? 'passthrough-v1';
  formOpen.value = true;
}

async function submit() {
  const current = detail.value;
  if (!current || !ticketValid.value || busy.value) return;
  const workspaceId = props.workspaceId;
  busy.value = true;
  formError.value = '';
  try {
    const { status, body } = await request<{ data?: Receipt }>(base() + '/' + encodeURIComponent(current.eventId) + '/replays', {
      method: 'POST',
      body: JSON.stringify({
        operationKey: operationKey.value, expectedGeneration: current.generation,
        reason: reason.value, ticketRef: ticket.value.trim(), repairVersion: repairVersion.value,
      }),
    });
    if (workspaceId !== props.workspaceId) return;
    if (status >= 500) {
      // The outcome is unknown. Keep the form and its operation key so the same intent can be retried.
      formError.value = `${failure(body, status)} · ${$t('opsEventQuarantine.form.retryHint')}`;
      return;
    }
    formOpen.value = false;
    notice.value = '';
    detailError.value = '';
    if (status === 202) notice.value = $t('opsEventQuarantine.form.queued');
    else if (status === 200) notice.value = body.data?.status === 'ALREADY_APPLIED' ? $t('opsEventQuarantine.form.applied') : label('statuses', body.data?.status ?? '');
    else detailError.value = failure(body, status);
    // Refresh without clearing the outcome of this submission.
    await Promise.all([open(current, true), load()]);
  } catch (err) {
    // Network failure: the outcome is unknown. Keep the form and its operation key for a same-key retry.
    formError.value = `${(err as Error).message} · ${$t('opsEventQuarantine.form.retryHint')}`;
  } finally {
    busy.value = false;
  }
}

watch(() => [props.workspaceId, view.value], () => {
  detail.value = null; rows.value = []; cursor.value = null; listError.value = ''; seenTypes.value = []; void load();
}, { immediate: true });
</script>

<template>
  <!-- terms-lint-disable-file: 运营台隔离事件面板，供平台运营核对收件箱投影失败与人工重放 -->
  <article class="ops__card ops__card--wide" data-gs="ops-event-quarantine">
    <h3>{{ $t('opsEventQuarantine.title') }}</h3>
    <p class="ops__muted">{{ $t('opsEventQuarantine.intro') }}</p>
    <Alert v-if="!replayEnabled" type="info" show-icon :message="$t('opsEventQuarantine.disabled')" />
    <form class="ops__toolbar" @submit.prevent="load()">
      <Button :type="view === 'quarantined' ? 'primary' : 'default'" @click="view = 'quarantined'">{{ $t('opsEventQuarantine.viewQuarantined') }}</Button>
      <Button :type="view === 'queued' ? 'primary' : 'default'" @click="view = 'queued'">{{ $t('opsEventQuarantine.viewQueued') }}</Button>
      <Select v-model:value="typeFilter" style="min-width: 220px" :options="typeOptions" :aria-label="$t('opsEventQuarantine.columns.type')" />
      <label for="event-quarantine-error">{{ $t('opsEventQuarantine.errorFilter') }}</label>
      <Input id="event-quarantine-error" v-model:value="errorFilter" style="width: 200px" :maxlength="64" :placeholder="$t('opsEventQuarantine.errorPlaceholder')" />
      <label for="event-quarantine-from">{{ $t('opsEventQuarantine.fromFilter') }}</label>
      <Input id="event-quarantine-from" v-model:value="fromFilter" type="datetime-local" style="width: 210px" />
      <label for="event-quarantine-to">{{ $t('opsEventQuarantine.toFilter') }}</label>
      <Input id="event-quarantine-to" v-model:value="toFilter" type="datetime-local" style="width: 210px" />
      <Button html-type="submit" :loading="loading">{{ $t('opsEventQuarantine.search') }}</Button>
    </form>
    <p v-if="listError" role="alert" class="ops__error">{{ listError }}</p>
    <p v-else-if="!loading && !rows.length" class="ops__muted">{{ $t('opsEventQuarantine.empty') }}</p>
    <div v-if="rows.length" class="ops__table-wrap">
      <table class="ops__table">
        <thead>
          <tr>
            <th>{{ $t('opsEventQuarantine.columns.event') }}</th>
            <th>{{ $t('opsEventQuarantine.columns.type') }}</th>
            <th>{{ $t('opsEventQuarantine.columns.error') }}</th>
            <th>{{ $t('opsEventQuarantine.columns.attempts') }}</th>
            <th>{{ $t('opsEventQuarantine.columns.generation') }}</th>
            <th>{{ view === 'queued' ? $t('opsEventQuarantine.columns.queuedSince') : $t('opsEventQuarantine.columns.quarantinedAt') }}</th>
            <th>{{ $t('opsEventQuarantine.columns.ackedAt') }}</th>
            <th>{{ $t('opsEventQuarantine.columns.action') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.id">
            <td><code>{{ row.eventId }}</code></td>
            <td>{{ row.type || $t('opsEventQuarantine.unknown') }}<span v-if="row.schemaVersion" class="ops__muted"> · v{{ row.schemaVersion }}</span></td>
            <td><span v-if="row.error" :title="row.error">{{ code(row.error) }}</span><span v-else class="ops__muted">{{ $t('opsEventQuarantine.none') }}</span></td>
            <td>{{ row.attempts }}</td>
            <td>{{ row.generation }}</td>
            <td>{{ time(view === 'queued' ? row.queuedSince : row.quarantinedAt) }}</td>
            <td>{{ time(row.ackedAt) }}</td>
            <td><Button size="small" @click="open(row)">{{ $t('opsEventQuarantine.view') }}</Button></td>
          </tr>
        </tbody>
      </table>
    </div>
    <Button v-if="cursor" @click="load(true)">{{ $t('opsEventQuarantine.more') }}</Button>

    <section v-if="detail || detailError" class="ops__detail" data-gs="ops-event-quarantine-detail">
      <div class="ops__row-actions">
        <h4 style="margin: 0">{{ $t('opsEventQuarantine.detail.title') }}</h4>
        <Button size="small" @click="detail = null; detailError = ''; notice = ''">{{ $t('opsEventQuarantine.close') }}</Button>
      </div>
      <p v-if="notice" class="ops__notice">{{ notice }}</p>
      <p v-if="detailError" role="alert" class="ops__error">{{ detailError }}</p>
      <template v-if="detail">
        <div class="eq-grid">
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.columns.event') }}</span><br><code>{{ detail.eventId }}</code></div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.columns.type') }}</span><br>{{ detail.type || $t('opsEventQuarantine.unknown') }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.detail.schemaVersion') }}</span><br>{{ detail.schemaVersion ?? $t('opsEventQuarantine.unknown') }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.detail.status') }}</span><br>{{ detail.status ? label('projectionStatuses', detail.status) : $t('opsEventQuarantine.unknown') }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.columns.error') }}</span><br>{{ detail.error ? code(detail.error) : $t('opsEventQuarantine.none') }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.columns.attempts') }} / {{ $t('opsEventQuarantine.columns.generation') }}</span><br>{{ detail.attempts }} / {{ detail.generation }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.detail.occurredAt') }}</span><br>{{ time(detail.occurredAt) }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.detail.receivedAt') }}</span><br>{{ time(detail.receivedAt) }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.columns.ackedAt') }}</span><br>{{ time(detail.ackedAt) }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.columns.quarantinedAt') }}</span><br>{{ time(detail.quarantinedAt) }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.detail.nextAttemptAt') }}</span><br>{{ detail.nextAttemptAt ? time(detail.nextAttemptAt) : $t('opsEventQuarantine.none') }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.detail.payloadFormat') }}</span><br>{{ detail.payloadFormat ?? $t('opsEventQuarantine.detail.payloadFormatLegacy') }}</div>
        </div>
        <h4 style="margin: 4px 0 0">{{ $t('opsEventQuarantine.detail.diagnostics') }}</h4>
        <div class="eq-grid">
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.detail.payloadKind') }}</span><br>{{ detail.diagnostics.payloadKind }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.detail.redacted') }}</span><br>{{ detail.diagnostics.redacted ? `${$t('opsEventQuarantine.detail.yes')} · ${code(detail.diagnostics.redactionReason)}` : $t('opsEventQuarantine.detail.no') }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.detail.keyCount') }}</span><br>{{ detail.diagnostics.keyCount }}</div>
          <div><span class="ops__muted">{{ $t('opsEventQuarantine.detail.aggregateId') }}</span><br>{{ detail.diagnostics.aggregateIdKind }}</div>
          <div style="grid-column: 1 / -1"><span class="ops__muted">{{ $t('opsEventQuarantine.detail.topLevelKeys') }}</span><br><code>{{ detail.diagnostics.topLevelKeys.join(', ') || $t('opsEventQuarantine.none') }}</code></div>
        </div>
        <Alert v-if="detail.replay.activeOperationId" type="info" show-icon
          :message="`${$t('opsEventQuarantine.detail.queued')} · ${time(detail.replay.queuedSince)}`" />
        <Alert v-else-if="detail.replay.eligible" type="success" show-icon :message="$t('opsEventQuarantine.detail.eligible')" />
        <Alert v-else type="warning" show-icon :message="`${$t('opsEventQuarantine.detail.ineligible')} · ${code(detail.replay.code)}`" />
        <div>
          <Button type="primary" :disabled="!detail.replay.enabled || !detail.replay.eligible || busy" @click="startReplay">{{ $t('opsEventQuarantine.form.title') }}</Button>
        </div>
        <h4 style="margin: 4px 0 0">{{ $t('opsEventQuarantine.history.title') }}</h4>
        <p v-if="!history.length" class="ops__muted">{{ $t('opsEventQuarantine.history.empty') }}</p>
        <div v-else class="ops__table-wrap">
          <table class="ops__table">
            <thead>
              <tr>
                <th>{{ $t('opsEventQuarantine.history.time') }}</th>
                <th>{{ $t('opsEventQuarantine.history.operator') }}</th>
                <th>{{ $t('opsEventQuarantine.form.reason') }}</th>
                <th>{{ $t('opsEventQuarantine.form.ticket') }}</th>
                <th>{{ $t('opsEventQuarantine.form.repairVersion') }}</th>
                <th>{{ $t('opsEventQuarantine.history.generations') }}</th>
                <th>{{ $t('opsEventQuarantine.history.status') }}</th>
                <th>{{ $t('opsEventQuarantine.history.result') }}</th>
                <th>{{ $t('opsEventQuarantine.history.audit') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in history" :key="item.id">
                <td>{{ time(item.createdAt) }}<template v-if="item.completedAt"><br><span class="ops__muted">{{ time(item.completedAt) }}</span></template></td>
                <td><code>{{ item.requestedBy }}</code></td>
                <td>{{ label('reasons', item.reason) }}</td>
                <td><code>{{ item.ticketRef }}</code></td>
                <td><code>{{ item.repairVersion }}</code></td>
                <td>{{ item.fromGeneration }} → {{ item.toGeneration ?? item.fromGeneration }}</td>
                <td>{{ label('statuses', item.status) }}</td>
                <td>{{ code(item.resultCode) }}<span v-if="item.attempts" class="ops__muted"> · {{ item.attempts }}</span></td>
                <td><code>{{ item.auditId }}</code></td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-if="historyTruncated" class="ops__muted">{{ $t('opsEventQuarantine.history.truncated') }}</p>
        <h4 style="margin: 4px 0 0">{{ $t('opsEventQuarantine.history.auditTitle') }}</h4>
        <ul class="ops__list">
          <li v-for="item in audits" :key="item.id">{{ time(item.at) }} · {{ label('actions', item.action.replaceAll('.', '_')) }} · <code>{{ item.actorId }}</code></li>
        </ul>
      </template>
    </section>

    <Modal :open="formOpen" :title="$t('opsEventQuarantine.form.title')" :ok-text="$t('opsEventQuarantine.form.submit')" :cancel-text="$t('gainos.common.cancel')"
      :ok-button-props="{ disabled: !ticketValid }" :confirm-loading="busy" @ok="submit" @cancel="formOpen = false">
      <Alert v-if="formError" type="error" show-icon :message="formError" data-gs="ops-event-replay-form-error" />
      <Alert type="warning" show-icon :message="$t('opsEventQuarantine.form.confirm')" />
      <p><code>{{ detail?.eventId }}</code> · {{ detail?.type }} · {{ $t('opsEventQuarantine.form.expectedGeneration') }} {{ detail?.generation }}</p>
      <div class="eq-form">
        <label>{{ $t('opsEventQuarantine.form.reason') }}
          <Select v-model:value="reason" style="width: 100%" :options="reasonOptions" />
        </label>
        <label>{{ $t('opsEventQuarantine.form.repairVersion') }}
          <Select v-model:value="repairVersion" style="width: 100%" :options="repairOptions" />
        </label>
        <label>{{ $t('opsEventQuarantine.form.ticket') }}
          <Input v-model:value="ticket" :maxlength="64" :placeholder="$t('opsEventQuarantine.form.ticketPlaceholder')" />
        </label>
      </div>
      <p class="ops__muted">{{ $t('opsEventQuarantine.form.ticketHelp') }}</p>
    </Modal>
  </article>
</template>

<style scoped>
.eq-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px 16px; align-items: start; }
.eq-grid > div, .eq-grid > label { min-width: 0; overflow-wrap: anywhere; }
.eq-form { display: grid; gap: 12px; }
.eq-form > label { display: grid; gap: 4px; }
</style>
