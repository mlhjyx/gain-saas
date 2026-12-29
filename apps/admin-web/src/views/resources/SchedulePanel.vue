<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue';
import { ApiError, time } from '../../api/desk';
import { canManageResources, resourceError, useResourceApi } from '../../api/resources';

interface ScheduleIdentity {
  workflowType: string;
  taskQueue: string;
  paused: boolean;
  createdAt: string;
  updatedAt: string | null;
  previousStarts: number;
}
interface Schedule {
  id: string;
  workflowType: string;
  taskQueue: string;
  paused: boolean;
  retired: boolean;
  unavailable?: boolean;
  intervalMinutes: number | null;
  expected: ScheduleIdentity | null;
  lastRun: string | null;
  nextRunAt: string | null;
}
interface Data {
  schedules: Schedule[];
  workflowWhitelist: {type: string; label: string}[];
}
interface Run {
  workflowId: string;
  runId: string;
  workflowType: string;
  startTime: string | null;
  closeTime: string | null;
  status: string;
}
const effects = {
  pause: '暂停该任务后所有企业都不再按此计划新增运行，已启动的任务继续执行。',
  unpause: '恢复所有企业的原定计划，不额外触发。',
  trigger: '立即为全平台单独触发一次，即使当前已暂停也会执行。',
  delete: '永久删除这条全平台定时计划，已启动的任务继续执行。',
};
const labels = { pause:'暂停', unpause:'恢复', trigger:'手动触发', delete:'删除', create:'新建' };
type Action = keyof typeof effects;
type Preview = {
  action: Action|'create'; id: string; type: string; consequence: string;
  body: Record<string, unknown>; path: string;
};
const props = defineProps<{ emergency?: boolean }>();
const emit = defineEmits<{ 'writing-change': [writing: boolean] }>();
const api = useResourceApi();
const data = shallowRef<Data>();
const runs = shallowRef<Run[]>([]);
const preview = shallowRef<Preview>();
const creating = ref(false);
const busy = ref(false);
const reading = ref(false);
watch(busy, value => emit('writing-change', value), { flush: 'sync' });
const pending = ref(false);
const failure = ref('');
const runsError = ref('');
const feedback = ref('');
const refreshNeeded = ref(false);
const confirmBox = ref<HTMLElement>();
const id = ref('');
const kind = ref('');
const minutes = ref<number | string>(60);
const note = ref('');
const filter = ref('');
const canWrite = computed(() => api.active() && canManageResources.value && !refreshNeeded.value &&
  !reading.value && !busy.value && Boolean(data.value));
const validNew = computed(() => /^[a-z0-9][a-z0-9-]{0,199}$/i.test(id.value.trim()) &&
  data.value?.workflowWhitelist.some(row => row.type === kind.value) &&
  typeof minutes.value === 'number' && Number.isInteger(minutes.value) && minutes.value >= 1 &&
  minutes.value <= 525600 && !data.value.schedules.some(s => s.id === id.value.trim()));
const statuses = { Running:'执行中', Completed:'已完成', Failed:'失败', Canceled:'已取消',
  Terminated:'已终止', TimedOut:'超时', ContinuedAsNew:'已接续' } as Record<string,string>;
const labelFor = (value: string) => data.value?.workflowWhitelist.find(row => row.type === value)?.label ?? value;
const receiptKey = { create:'created', trigger:'triggered', delete:'deleted', pause:'paused', unpause:'unpaused' };

async function load() {
  if (!api.active() || reading.value || preview.value) return;
  reading.value = true;
  failure.value = '';
  try {
    const value = await api.request<Data>('/schedules');
    if (!api.active()) return;
    if (!Array.isArray(value.schedules) || !Array.isArray(value.workflowWhitelist) ||
        value.schedules.some(row => !row?.id || typeof row.paused !== 'boolean')) throw new Error('Invalid schedules');
    data.value = value;
    refreshNeeded.value = false;
    if (!kind.value) kind.value = value.workflowWhitelist[0]?.type ?? '';
  } catch (error) {
    if (api.active()) {
      failure.value = resourceError(error);
      refreshNeeded.value = true;
    }
  } finally {
    reading.value = false;
  }
}

async function loadRuns() {
  if (!api.active() || pending.value) return;
  pending.value = true;
  runsError.value = '';
  runs.value = [];
  try {
    const query = new URLSearchParams({limit:'50'});
    if (filter.value) query.set('status',filter.value);
    const recent = await api.request<Run[]>('/workflows?' + query.toString());
    if (!Array.isArray(recent)) throw new Error('Invalid workflow history');
    if (api.active()) runs.value = recent;
  } catch (error) {
    if (api.active()) runsError.value = resourceError(error);
  } finally {
    pending.value = false;
  }
}

function show(item: Preview) {
  failure.value = '';
  feedback.value = '';
  preview.value = item;
  void nextTick(() => confirmBox.value?.focus());
}
function ask(row: Schedule, action: Action) {
  if (props.emergency && action !== 'pause' && action !== 'unpause') return;
  if (!canWrite.value || !row.expected || row.unavailable || preview.value || creating.value ||
      (row.retired && (action === 'trigger' || action === 'unpause'))) return;
  show({ action, id:row.id, type:row.workflowType, body:{expected:row.expected},
    path:'/schedules/' + encodeURIComponent(row.id) + '/' + action,
    consequence:'定时任务“' + row.id + '”。' + effects[action] });
}
function create() {
  if (props.emergency || !canWrite.value || preview.value || !validNew.value) return;
  const key = id.value.trim();
  show({ action:'create', id:key, type:kind.value, path:'/schedules',
    body:{scheduleId:key,workflowType:kind.value,intervalMinutes:minutes.value,...(note.value.trim() && {note:note.value.trim()})},
    consequence:'创建全平台定时任务“' + key + '”，每 ' + minutes.value + ' 分钟运行一次。' });
}
async function confirm() {
  const item = preview.value;
  if (!item || !canWrite.value) return;
  busy.value = true;
  preview.value = undefined;
  refreshNeeded.value = true;
  try {
    const result = await api.request<Record<string,unknown>>(item.path, {
      ...item.body, confirmation:{confirmed:true,targetId:item.id,targetLabel:item.type,consequence:item.consequence},
    });
    if (!api.active()) return;
    if (result[receiptKey[item.action]] !== item.id) throw new Error('Mismatched receipt');
    feedback.value = item.action === 'trigger' ? '已提交一次手动触发，请在执行记录中核对结果。'
      : '已' + labels[item.action] + '定时任务“' + item.id + '”。';
    if (item.action === 'create') {
      creating.value = false;
      id.value = '';
      note.value = '';
    }
    await Promise.all([load(), props.emergency ? undefined : loadRuns()]);
  } catch (error) {
    if (!api.active()) return;
    failure.value = resourceError(error);
    if (error instanceof ApiError && error.requestId) failure.value += ' 核对编号 ' + error.requestId;
    if (item.action === 'trigger') await loadRuns();
  } finally {
    busy.value = false;
  }
}
onMounted(() => {
  void load();
  if (!props.emergency) void loadRuns();
});
</script>

<template>
  <section class="stack schedule-panel" data-testid="schedule-panel">
    <header class="panel pad stack">
      <div class="bar">
        <h2>平台定时任务</h2>
        <div class="actions">
          <button type="button" class="small-button" data-testid="schedule-refresh" :disabled="reading || busy || !!preview" @click="load">重新读取</button>
          <button v-if="!emergency && canManageResources" type="button" class="small-button"
            data-testid="schedule-new" :disabled="!canWrite || !!preview || creating" @click="creating=true">新建定时任务</button>
        </div>
      </div>
      <p v-if="emergency">暂停对所有企业生效，已开始的任务和独立运行的后台任务继续执行。恢复后按原计划运行。</p>
      <p v-else>只控制下列计划。暂停不会中止已开始的任务，也不会停止其他独立运行的后台任务。</p>
      <p v-if="feedback" role="status" class="notice" data-testid="schedule-feedback">{{ feedback }}</p>
      <p v-if="failure" role="alert" class="notice blocked" data-testid="schedule-error">{{ failure }}</p>
      <p v-if="refreshNeeded && !busy" class="notice">
        <template v-if="emergency">请核对<RouterLink to="/governance/audit">平台操作记录</RouterLink>并重新读取计划，确认上一次结果后再操作。</template>
        <template v-else>请先核对执行记录并重新读取计划，确认上一次结果后再操作。</template>
      </p>
    </header>
    <form v-if="!emergency && creating && canManageResources && !preview" class="panel pad stack" data-testid="schedule-form" @submit.prevent="create">
      <h3>新建全平台定时任务</h3>
      <div class="fields">
        <label>计划编号<input v-model.trim="id" required maxlength="200" data-testid="schedule-id" placeholder="字母、数字或短横线" /></label>
        <label>运行任务<select v-model="kind" required data-testid="schedule-type">
          <option v-for="row in data?.workflowWhitelist" :key="row.type" :value="row.type">{{ row.label }}</option>
        </select></label>
        <label>间隔（分钟）<input v-model="minutes" type="number" min="1" max="525600" step="1" required data-testid="schedule-minutes" /></label>
        <label>备注（可选）<input v-model.trim="note" maxlength="200" /></label>
      </div>
      <p v-if="id && data?.schedules.some(item => item.id === id)" class="notice">计划编号已存在，请核对原计划。</p>
      <div class="actions">
        <button type="button" class="small-button" @click="creating=false">取消新建</button>
        <button type="submit" class="small-button" :disabled="!canWrite || !validNew" data-testid="schedule-create">核对新计划</button>
      </div>
    </form>
    <div v-if="preview" ref="confirmBox" class="panel pad stack confirmation" tabindex="-1"
      role="group" aria-label="核对全平台影响" data-testid="schedule-preview" @keydown.esc="preview=undefined">
      <h3>确认{{ labels[preview.action] }}全平台定时任务</h3>
      <p>计划编号 <b>{{ preview.id }}</b> · 运行任务 {{ labelFor(preview.type) }}</p>
      <p>{{ preview.consequence }}</p>
      <div class="actions">
        <button type="button" class="small-button" data-testid="schedule-cancel" @click="preview=undefined">取消</button>
        <button type="button" class="small-button" :disabled="!canWrite" data-testid="schedule-confirm" @click="confirm">确认{{ labels[preview.action] }}</button>
      </div>
    </div>
    <p v-if="reading" role="status">正在读取计划…</p>
    <p v-if="data && !data.schedules.length && !reading">暂时没有定时计划。</p>
    <article v-for="row in data?.schedules" :key="row.id" class="panel pad stack" :data-schedule-id="row.id" data-testid="schedule-row">
      <div class="bar">
        <h3>{{ row.id }}</h3>
        <span class="flag" :class="row.paused || row.retired || row.unavailable ? 'unknown' : 'verified'">
          {{ row.unavailable ? '状态未知' : row.retired ? '已退役' : row.paused ? '已暂停' : '按计划运行' }}
        </span>
      </div>
      <template v-if="!row.unavailable">
        <p>{{ labelFor(row.workflowType) || '任务类型未知' }} · {{ row.taskQueue }} ·
          {{ row.intervalMinutes ? '每 ' + row.intervalMinutes + ' 分钟' : '按原计划' }}</p>
        <dl class="fields">
          <div><dt>累计启动</dt><dd>{{ row.expected?.previousStarts ?? '未知' }}</dd></div>
          <div><dt>下次计划时间</dt><dd>{{ row.paused ? '已暂停' : row.nextRunAt ? time(row.nextRunAt) : '未提供' }}</dd></div>
          <div><dt>上次运行编号</dt><dd>{{ row.lastRun || '暂无记录' }}</dd></div>
        </dl>
      </template>
      <p v-if="row.retired">{{ emergency ? '已退役的工作流不可恢复。' : '已退役的工作流不可恢复或手动触发。' }}</p>
      <p v-if="!row.expected">无法核对该计划的最新信息，暂不可操作。</p>
      <div v-else-if="canManageResources" class="actions">
        <button v-if="!row.paused" type="button" class="small-button" :disabled="!canWrite || !!preview || creating"
          data-testid="schedule-pause" @click="ask(row,'pause')">暂停</button>
        <button v-else-if="!row.retired" type="button" class="small-button" :disabled="!canWrite || !!preview || creating"
          data-testid="schedule-unpause" @click="ask(row,'unpause')">恢复</button>
        <button v-if="!emergency && !row.retired" type="button" class="small-button" :disabled="!canWrite || !!preview || creating"
          data-testid="schedule-trigger" @click="ask(row,'trigger')">手动触发一次</button>
        <button v-if="!emergency" type="button" class="small-button" :disabled="!canWrite || !!preview || creating"
          data-testid="schedule-delete" @click="ask(row,'delete')">删除计划</button>
      </div>
    </article>
    <section v-if="!emergency" class="panel pad stack" data-testid="workflow-history">
      <div class="bar">
        <h2>获客与合规任务执行记录</h2>
        <div class="actions">
          <select v-model="filter" aria-label="执行状态" :disabled="pending" @change="loadRuns">
            <option value="">最近结束的任务</option>
            <option v-for="(name,key) in statuses" :key="key" :value="key">{{ name }}</option>
          </select>
          <button type="button" class="small-button" :disabled="pending" @click="loadRuns">刷新记录</button>
        </div>
      </div>
      <p v-if="pending" role="status">正在读取执行结果…</p>
      <p v-else-if="runsError" role="alert">{{ runsError }}</p>
      <p v-else-if="!runs.length">此状态下暂无执行记录。</p>
      <div v-for="run in runs" :key="run.runId" class="history-row">
        <p>{{ labelFor(run.workflowType) }} · {{ statuses[run.status] || run.status }} · {{ run.startTime ? time(run.startTime) : '开始时间未知' }}</p>
        <small class="code">{{ run.workflowId }} · {{ run.runId }}</small>
      </div>
    </section>
  </section>
</template>

<style scoped>
.schedule-panel { overflow-wrap:anywhere; min-width:0; }
.bar, .actions { display:flex; flex-wrap:wrap; gap:10px; align-items:center; }
.bar { justify-content:space-between; }
.fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr)); gap:14px; }
dt, small { color:var(--muted,#566477); }
dd { margin:4px 0 0; font-weight:600; }
label { display:grid; gap:5px; }
input, select { max-width:100%; min-width:0; }
.confirmation { border:2px solid #a7751b; outline-offset:3px; }
.history-row { border-top:1px solid var(--line,#dde4ea); padding:12px 0; }
</style>
