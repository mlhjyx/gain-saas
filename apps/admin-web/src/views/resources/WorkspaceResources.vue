<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from 'vue';
import { activeUserId, grant } from '../../api/admin';
import { time } from '../../api/desk';
import { canReviewDispatch, resourceError } from '../../api/resources';
import {
  useWorkspaceResourceApi,
  type CandidateBatch, type ChannelCleanup, type ChannelDiagnostics,
  type ChannelPublishTask, type ProviderAttribution,
} from '../../api/resource-workspace';
import DispatchReviews from './DispatchReviews.vue';

const props = defineProps<{ workspaceId: string }>();
const workspaceId = props.workspaceId;
const api = useWorkspaceResourceApi(workspaceId);
const workspaceGrant = computed(() => grant.value?.id === props.workspaceId ? grant.value : undefined);
const canRead = computed(() => props.workspaceId === workspaceId && !!activeUserId.value &&
  workspaceGrant.value?.consoleRole !== 'finance_audit' && workspaceGrant.value?.actions.includes('diagnose') === true);
const canSeeCost = computed(() => canRead.value && workspaceGrant.value?.actions.includes('cost.read') === true);

const providers = shallowRef<ProviderAttribution[]>();
const batches = shallowRef<CandidateBatch[]>();
const diagnostics = shallowRef<ChannelDiagnostics>();
const errors = reactive({ providers: '', batches: '', diagnostics: '' });
const loading = ref(false);

const lookupType = ref<'publish' | 'cleanup'>('publish');
const lookupId = ref('');
const lookupBusy = ref(false);
const lookupError = ref('');
const cleanup = shallowRef<ChannelCleanup>();
const publishTask = shallowRef<ChannelPublishTask>();
let revision = 0;

function isCurrent(expected: number) {
  return expected === revision && canRead.value && api.active();
}

async function refresh() {
  if (!canRead.value || !api.active() || loading.value) return;
  const current = revision;
  loading.value = true;
  providers.value = batches.value = diagnostics.value = undefined;
  errors.providers = errors.batches = errors.diagnostics = '';

  const read = async <T,>(load: () => Promise<T>, receive: (result: T) => void, key: keyof typeof errors) => {
    try {
      const result = await load();
      if (isCurrent(current)) receive(result);
    } catch (error) {
      if (isCurrent(current)) errors[key] = resourceError(error);
    }
  };
  try {
    await Promise.all([
      read(api.attribution, result => { providers.value = result; }, 'providers'),
      read(api.batches, result => { batches.value = result; }, 'batches'),
      read(api.diagnostics, result => { diagnostics.value = result; }, 'diagnostics'),
    ]);
  } finally {
    if (isCurrent(current)) loading.value = false;
  }
}

function clearLookup() {
  cleanup.value = publishTask.value = undefined;
  lookupError.value = '';
}

async function lookup() {
  if (!canRead.value || !api.active() || lookupBusy.value) return;
  clearLookup();
  const id = lookupId.value.trim().toLowerCase();
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
    lookupError.value = '请填写原业务记录的完整 UUID 编号。';
    return;
  }
  const current = revision;
  lookupBusy.value = true;
  try {
    if (lookupType.value === 'cleanup') {
      const result = await api.cleanup(id);
      if (!isCurrent(current)) return;
      if (result.workspaceId !== workspaceId || result.requestId !== id) throw new Error();
      cleanup.value = result;
    } else {
      const result = await api.publishTask(id);
      if (!isCurrent(current)) return;
      if (result.workspaceId !== workspaceId || result.taskId !== id) throw new Error();
      publishTask.value = result;
    }
  } catch (error) {
    if (isCurrent(current)) lookupError.value = '查询失败。' + resourceError(error);
  } finally {
    if (isCurrent(current)) lookupBusy.value = false;
  }
}

function availability(enabled: boolean | null, ready: boolean) {
  if (enabled === null) return '待核对';
  if (!enabled) return '未启用';
  return ready ? '已就绪' : '未就绪';
}

function runtimeState(state: string) {
  const labels: Record<string, string> = {
    ready: '已就绪', unavailable: '不可用', not_configured: '未配置',
    missing: '未检测到', stopped: '已停止', stale: '心跳超时',
    pending_dispatch: '待派发', progress_unavailable: '暂未取得进度',
  };
  return labels[state] ?? state;
}

watch([lookupType, lookupId], clearLookup);
watch([canRead, canSeeCost, activeUserId], () => {
  revision++;
  loading.value = lookupBusy.value = false;
  providers.value = batches.value = diagnostics.value = undefined;
  errors.providers = errors.batches = errors.diagnostics = '';
  lookupType.value = 'publish';
  lookupId.value = '';
  clearLookup();
  if (canRead.value) void refresh();
}, { immediate: true, flush: 'sync' });
</script>

<template>
  <div v-if="canRead" class="stack workspace-resources" data-testid="workspace-resources-panel" :data-workspace-id="workspaceId">
    <DispatchReviews v-if="canReviewDispatch" :key="workspaceId" :workspace-id="workspaceId" />

    <section class="panel pad stack" data-testid="workspace-channel-diagnostics" :aria-busy="loading">
      <div class="workspace-toolbar">
        <h3>渠道运行诊断</h3>
        <button type="button" class="small-button" data-testid="workspace-resources-refresh" :disabled="loading" @click="refresh">
          {{ loading ? '读取中…' : '重新读取' }}
        </button>
      </div>
      <p v-if="errors.diagnostics" role="alert">{{ errors.diagnostics }}</p>
      <template v-else-if="diagnostics">
        <ul class="workspace-fields">
          <li>检查时间 {{ time(diagnostics.checkedAt) }}</li>
          <li>渠道数据库 {{ runtimeState(diagnostics.schema.state) }}</li>
          <li>渠道后台进程 {{ runtimeState(diagnostics.worker.state) }}</li>
          <li v-if="diagnostics.worker.lastHeartbeatAt">最近心跳 {{ time(diagnostics.worker.lastHeartbeatAt) }}</li>
          <li>发布 {{ availability(diagnostics.publishing.enabled, diagnostics.publishing.ready) }}</li>
          <li>个人 WhatsApp {{ availability(diagnostics.personalWhatsApp.enabled, diagnostics.personalWhatsApp.ready) }}</li>
          <li v-if="diagnostics.overallOldestPendingAt">最早待处理 {{ time(diagnostics.overallOldestPendingAt) }}</li>
        </ul>
        <p v-if="diagnostics.degradedReasons.length">诊断编号 {{ diagnostics.degradedReasons.join('、') }}</p>
        <p v-if="diagnostics.publishing.enabled && diagnostics.publishing.degradedReasons.length">
          发布异常编号 {{ diagnostics.publishing.degradedReasons.join('、') }}
        </p>
        <p v-if="diagnostics.personalWhatsApp.enabled && diagnostics.personalWhatsApp.degradedReasons.length">
          WhatsApp 异常编号 {{ diagnostics.personalWhatsApp.degradedReasons.join('、') }}
        </p>
      </template>

      <form class="workspace-lookup" data-testid="workspace-channel-lookup" @submit.prevent="lookup">
        <label>
          查询类型
          <select v-model="lookupType" class="small-button" data-testid="workspace-channel-lookup-type" :disabled="lookupBusy">
            <option value="publish">渠道发布任务</option>
            <option value="cleanup">渠道清理请求</option>
          </select>
        </label>
        <label class="field">
          {{ lookupType === 'publish' ? '原发布任务编号' : '原清理请求编号' }}
          <input v-model.trim="lookupId" data-testid="workspace-channel-lookup-id"
            type="text" :disabled="lookupBusy" required autocomplete="off" spellcheck="false">
        </label>
        <button type="submit" class="small-button" data-testid="workspace-channel-lookup-submit" :disabled="lookupBusy">
          {{ lookupBusy ? '查询中…' : '查询' }}
        </button>
      </form>
      <p v-if="lookupError" role="alert" data-testid="workspace-channel-lookup-error">{{ lookupError }}</p>

      <article v-if="publishTask" class="workspace-record stack" data-testid="workspace-publish-diagnostic">
        <h4>发布任务 <code>{{ publishTask.taskId }}</code></h4>
        <ul class="workspace-fields">
          <li>批次编号 <code>{{ publishTask.batchId }}</code></li>
          <li>状态 {{ runtimeState(publishTask.status) }}</li>
          <li>版本 {{ publishTask.resourceVersion }}</li>
          <li>更新时间 {{ time(publishTask.updatedAt) }}</li>
          <li>尝试次数 {{ publishTask.attemptCount }}</li>
          <li>仍有执行租约 {{ publishTask.activeLease ? '是' : '否' }}</li>
          <li v-if="publishTask.latestAttemptStatus">最近尝试状态 {{ runtimeState(publishTask.latestAttemptStatus) }}</li>
          <li v-if="publishTask.submissionStartedAt">最近开始提交 {{ time(publishTask.submissionStartedAt) }}</li>
          <li v-if="publishTask.availableAt">最近尝试可执行时间 {{ time(publishTask.availableAt) }}</li>
          <li v-if="publishTask.errorCode">异常编号 {{ publishTask.errorCode }}</li>
          <li v-if="publishTask.retryReasonCode">重试原因编号 {{ publishTask.retryReasonCode }}</li>
        </ul>
      </article>
      <article v-if="cleanup" class="workspace-record stack" data-testid="workspace-cleanup-diagnostic">
        <h4>清理请求 <code>{{ cleanup.requestId }}</code></h4>
        <ul class="workspace-fields">
          <li v-for="receipt in cleanup.receipts" :key="receipt.scope">
            <strong>{{ receipt.scope }} · {{ runtimeState(receipt.status) }}</strong>
            <div>请求时间 {{ time(receipt.requestedAt) }}</div>
            <div v-if="receipt.updatedAt">更新时间 {{ time(receipt.updatedAt) }}</div>
            <div v-if="receipt.completedAt">完成时间 {{ time(receipt.completedAt) }}</div>
            <div v-if="receipt.errorCode">异常编号 {{ receipt.errorCode }}</div>
          </li>
        </ul>
      </article>
    </section>

    <section class="panel pad stack" data-testid="workspace-provider-attribution" :aria-busy="loading">
      <h3>数据源归因</h3>
      <p v-if="errors.providers" role="alert">{{ errors.providers }}</p>
      <p v-else-if="providers && !providers.length">本企业暂无数据源归因。</p>
      <article v-for="provider in providers" :key="provider.provider_key" class="workspace-record stack" data-testid="workspace-provider-row">
        <h4>{{ provider.provider_key }}</h4>
        <ul class="workspace-fields">
          <li>原始记录 {{ provider.raw_records }}</li>
          <li>归并公司 {{ provider.companies }}</li>
          <li>进入筛选 {{ provider.in_pipeline }}</li>
          <li>完成初筛 {{ provider.quick_judged }}</li>
          <li>深判正面 {{ provider.deep_positive }}</li>
          <li>推荐 {{ provider.recommended }}</li>
          <li v-if="canSeeCost && provider.cost_cents != null" data-testid="workspace-provider-cost">抓取成本 {{ provider.cost_cents }} 分</li>
        </ul>
      </article>
    </section>

    <section class="panel pad stack" data-testid="workspace-candidate-batches" :aria-busy="loading">
      <h3>最近候选批次</h3>
      <p v-if="errors.batches" role="alert">{{ errors.batches }}</p>
      <p v-else-if="batches && !batches.length">本企业暂无候选批次。</p>
      <article v-for="batch in batches" :key="batch.event_id" class="workspace-record stack" data-testid="workspace-candidate-batch">
        <h4>{{ batch.batch_no > 0 ? '第 ' + batch.batch_no + ' 批' : '候选批次' }} · {{ time(batch.occurred_at) }}</h4>
        <p>批次编号 <code>{{ batch.batch_ref ?? batch.event_id }}</code></p>
        <p v-if="batch.run_ref">运行编号 <code>{{ batch.run_ref }}</code></p>
        <ul class="workspace-fields">
          <li>已评分 {{ batch.scored }}</li>
          <li>推荐 {{ batch.queue_recommended }}</li>
          <li>待复核 {{ batch.queue_needs_review }}</li>
          <li>已拒绝 {{ batch.queue_rejected }}</li>
          <li>已排除 {{ batch.queue_suppressed }}</li>
          <li>制裁待核 {{ batch.queue_sanctions_hold }}</li>
        </ul>
      </article>
    </section>
  </div>
</template>

<style scoped>
.workspace-resources { min-width: 0; overflow-wrap: anywhere; }
.workspace-toolbar, .workspace-lookup { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 10px; }
.workspace-toolbar { justify-content: space-between; align-items: center; }
.workspace-lookup label { display: grid; gap: 4px; flex: 1 1 12rem; min-width: 0; }
.workspace-lookup input, .workspace-lookup select { box-sizing: border-box; width: 100%; min-width: 0; }
.workspace-fields { display: flex; flex-wrap: wrap; column-gap: 18px; row-gap: 6px; padding: 0; margin: 0; list-style: none; }
.workspace-record { padding-top: 12px; border-top: 1px solid var(--edge); }
[role="alert"] { color: var(--alert); }
</style>
