<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { time } from '../../api/desk';
import { canManageResources, useResourceApi, withResourceRequestId } from '../../api/resources';
import {
  channelCategories, channelError, channelModes, channelPath, channelStatuses, channelWriteUncertain,
  type Channel, type ChannelDetail, type ChannelProbe,
} from '../../api/resource-channels';
import ChannelEditor from './ChannelEditor.vue';
import ChannelRecords from './ChannelRecords.vue';

type Action = 'ENABLED' | 'DISABLED' | 'test';
type View = 'list' | 'detail' | 'create' | 'edit' | 'records';

const props = defineProps<{ emergency?: boolean }>();
const emit = defineEmits<{ 'writing-change': [writing: boolean] }>();
const { request, active } = useResourceApi();
const view = ref<View>('list');
const channels = ref<Channel[]>([]);
const selected = ref<Channel>();
const detail = ref<ChannelDetail>();
const confirmation = ref<{ action: Action; channel: ChannelDetail }>();
const probe = ref<ChannelProbe>();
const loading = ref(false);
const busy = ref(false);
watch(busy, value => emit('writing-change', value), { flush: 'sync' });
const needsRefresh = ref(false);
const feedback = ref('');
const error = ref('');
let readSequence = 0;

const hasManifest = computed(() => Boolean(detail.value?.manifestSha256 || detail.value?.manifest || detail.value?.manifestHidden));
const canTest = computed(() => detail.value?.mode === 'api' && !!detail.value.manifestSha256);
const statusAction = computed(() => detail.value?.status === 'ENABLED' ? 'DISABLED' : 'ENABLED');
const actionNames: Record<Action, string> = { ENABLED: '启用', DISABLED: '停用', test: '试跑' };
const actionName = (action: Action) => props.emergency && action === 'ENABLED' ? '恢复' : actionNames[action];

function clearAction() {
  confirmation.value = undefined;
  error.value = '';
  feedback.value = '';
}

async function loadList() {
  if (!active()) return;
  const sequence = ++readSequence;
  loading.value = true;
  error.value = '';
  channels.value = [];
  try {
    const rows = await request<Channel[]>('/channels');
    if (active() && readSequence === sequence) channels.value = rows;
  } catch (reason) {
    if (active() && readSequence === sequence) error.value = '读取渠道列表失败。' + channelError(reason);
  } finally {
    if (active() && readSequence === sequence) loading.value = false;
  }
}

async function loadDetail(channel: Channel, keepFeedback = false) {
  if (!active()) return;
  const sequence = ++readSequence;
  selected.value = channel;
  detail.value = undefined;
  confirmation.value = undefined;
  error.value = '';
  if (!keepFeedback) {
    feedback.value = '';
    probe.value = undefined;
  }
  view.value = 'detail';
  loading.value = true;
  try {
    const current = await request<ChannelDetail>(channelPath(channel.id));
    if (!active() || readSequence !== sequence) return;
    if (current.id !== channel.id) throw new Error('CHANNEL_TARGET_MISMATCH');
    detail.value = current;
    selected.value = current;
    needsRefresh.value = false;
  } catch (reason) {
    if (active() && readSequence === sequence) error.value = '读取渠道详情失败。' + channelError(reason);
  } finally {
    if (active() && readSequence === sequence) loading.value = false;
  }
}

function returnToList(keepFeedback = false) {
  if (busy.value || !active()) return;
  confirmation.value = undefined;
  selected.value = undefined;
  detail.value = undefined;
  probe.value = undefined;
  needsRefresh.value = false;
  if (!keepFeedback) feedback.value = '';
  view.value = 'list';
  void loadList();
}

function openRecords(channel: Channel) {
  if (props.emergency || busy.value || !active()) return;
  clearAction();
  selected.value = channel;
  view.value = 'records';
}

function openCreate() {
  if (props.emergency || !canManageResources.value || !active()) return;
  clearAction();
  view.value = 'create';
}

function cancelEditor() {
  if (view.value === 'create') returnToList();
  else view.value = 'detail';
}

function saved(channel: Channel, kind: 'create' | 'configuration' | 'quota') {
  if (kind === 'create') {
    feedback.value = `已创建渠道「${channel.name}」。`;
    void loadDetail(channel, true);
    return;
  }
  if (!selected.value || selected.value.id !== channel.id) {
    feedback.value = '保存结果待核对。请重新读取渠道。';
    returnToList(true);
    return;
  }
  feedback.value = kind === 'quota' ? '已保存每日请求上限。' : '已保存渠道配置。';
  if (selected.value.status === 'ENABLED' && channel.status === 'DISABLED') {
    feedback.value += '渠道已停用，请在验证新配置后重新启用。';
  }
  probe.value = undefined;
  void loadDetail(channel, true);
}

function preview(action: Action) {
  if (!canManageResources.value || !detail.value || loading.value || busy.value || needsRefresh.value || !active()) return;
  if (action === 'test' ? props.emergency || !canTest.value : action !== statusAction.value) return;
  clearAction();
  confirmation.value = { action, channel: detail.value };
}

async function runAction() {
  const target = confirmation.value;
  if (!target || !canManageResources.value || busy.value || loading.value || needsRefresh.value || !active()) return;
  const { action, channel } = target;
  busy.value = true;
  error.value = '';
  let submitted = false;
  try {
    const path = channelPath(channel.id);
    const current = await request<ChannelDetail>(path);
    if (!active() || !canManageResources.value || confirmation.value !== target) return;
    if (current.id !== channel.id) throw new Error('CHANNEL_TARGET_MISMATCH');
    if (current.updatedAt !== channel.updatedAt || current.status !== channel.status || current.manifestSha256 !== channel.manifestSha256) {
      detail.value = current;
      selected.value = current;
      probe.value = undefined;
      error.value = '渠道已有更新。请核对当前状态和配置后重新确认。';
      return;
    }
    submitted = true;
    if (action === 'test') {
      probe.value = undefined;
      const result = await request<ChannelProbe>(`${path}/test`, {});
      if (!active()) return;
      probe.value = result;
    } else {
      const result = await request<Channel>(path, { status: action }, 'PATCH');
      if (!active()) return;
      if (result.id !== channel.id || result.status !== action) throw new Error('CHANNEL_STATUS_RESULT_MISMATCH');
      feedback.value = `已${actionName(action)}渠道「${result.name}」。`;
    }
    await loadDetail(channel, true);
  } catch (reason) {
    if (!active()) return;
    if (submitted && channelWriteUncertain(reason)) {
      needsRefresh.value = true;
      error.value = withResourceRequestId(
        action === 'test'
          ? '试跑结果待核对。请先查操作审计，确认试跑是否已发生。'
          : `${actionName(action)}结果待核对。请刷新渠道并核对当前状态。`,
        reason,
      );
    } else {
      error.value = (submitted ? `${actionName(action)}失败。` : '提交前核对渠道失败。') + channelError(reason);
    }
  } finally {
    confirmation.value = undefined;
    busy.value = false;
  }
}

watch(canManageResources, allowed => {
  if (allowed) return;
  confirmation.value = undefined;
  if (view.value === 'create') returnToList();
  if (view.value === 'edit') view.value = 'detail';
}, { flush: 'sync' });
onMounted(loadList);
</script>

<template>
  <div class="stack channel-panel" data-testid="channel-panel">
    <ChannelEditor v-if="!emergency && (view === 'create' || (view === 'edit' && detail))" :channel="view === 'edit' ? detail : undefined"
      @cancel="cancelEditor" @saved="saved" @reload="detail && loadDetail(detail)" />
    <ChannelRecords v-else-if="!emergency && view === 'records' && selected" :key="selected.id" :channel="selected" @close="returnToList()" />
    <section v-else-if="view === 'detail' && selected" class="panel pad stack" :aria-busy="loading || busy" data-testid="channel-detail">
      <div class="heading">
        <header>
          <h2>{{ selected.name }}</h2>
          <p class="code">{{ selected.id }}</p>
        </header>
        <button type="button" class="small-button" :disabled="busy" data-testid="channel-detail-close" @click="returnToList()">返回渠道列表</button>
      </div>
      <p v-if="loading" role="status">正在读取渠道详情…</p>
      <p v-if="feedback" role="status" class="notice" data-testid="channel-action-feedback">{{ feedback }}</p>
      <p v-if="error" role="alert" data-testid="channel-action-error">{{ error }}</p>
      <button v-if="(!detail && !loading) || needsRefresh" type="button" class="small-button fit" :disabled="loading || busy" data-testid="channel-detail-refresh"
        @click="loadDetail(selected, true)">刷新渠道详情</button>
      <template v-if="detail">
        <dl class="meta">
          <div><dt>当前状态</dt><dd data-testid="channel-current-status">{{ channelStatuses[detail.status] }}</dd></div>
          <div><dt>接入方式与类别</dt><dd>{{ channelModes[detail.mode] }} · {{ channelCategories[detail.category] ?? detail.category }}</dd></div>
          <div v-if="!emergency"><dt>负责人</dt><dd>{{ detail.owner || '未登记' }}</dd></div>
          <div v-if="!emergency"><dt>许可</dt><dd>{{ detail.license || '未登记' }}</dd></div>
          <div v-if="!emergency"><dt>网站抓取规则</dt><dd>{{ detail.robotsPolicy || '未登记' }}</dd></div>
          <div><dt>最近运行</dt><dd>{{ detail.lastRunAt ? time(detail.lastRunAt) : '尚无运行' }}</dd></div>
          <div v-if="hasManifest">
            <dt>配置验证</dt>
            <dd>{{ detail.probeRequired == null ? '无验证状态' : detail.probeRequired ? '待验证' : '已满足验证要求' }}</dd>
            <p v-if="detail.mode === 'crawl' && detail.probeRequired">网页抓取渠道通过平台抓取流程验证。</p>
          </div>
          <div v-if="hasManifest">
            <dt>每日请求上限</dt>
            <dd data-testid="channel-quota-value">{{ detail.dailyRequests == null ? '未登记' : `${detail.dailyRequests} 次` }}</dd>
            <p>数值仅作登记。达到上限后不会自动停止抓取。</p>
          </div>
        </dl>
        <div class="actions">
          <button v-if="!emergency" type="button" class="small-button" :disabled="busy || !!confirmation" data-testid="channel-detail-records" @click="openRecords(detail)">查看记录</button>
          <template v-if="canManageResources">
            <button v-if="!emergency" type="button" class="small-button" :disabled="busy || !!confirmation || needsRefresh" data-testid="channel-edit" @click="view = 'edit'">编辑配置</button>
            <button v-if="!emergency && canTest" type="button" class="small-button" :disabled="busy || !!confirmation || needsRefresh" data-testid="channel-test" @click="preview('test')">试跑一次</button>
            <button type="button" class="small-button" :disabled="busy || !!confirmation || needsRefresh" data-testid="channel-status" @click="preview(statusAction)">{{ actionName(statusAction) }}渠道</button>
          </template>
        </div>
      </template>
      <section v-if="confirmation && canManageResources" class="notice stack" aria-labelledby="channel-confirm-title" data-testid="channel-action-preview">
        <h3 id="channel-confirm-title">确认{{ actionName(confirmation.action) }}渠道</h3>
        <p>目标渠道 {{ confirmation.channel.name }} · <span class="code">{{ confirmation.channel.id }}</span></p>
        <p>当前状态 {{ channelStatuses[confirmation.channel.status] }}</p>
        <p v-if="confirmation.action === 'test'">按已保存的配置发起一次试跑，最多请求一页。</p>
        <p v-else-if="confirmation.action === 'ENABLED'">
          {{ emergency ? '通过原有准入检查后，所有企业的后续运行可再次使用此渠道。恢复时不会立即触发抓取。'
            : '此渠道通过准入检查后可参与平台运行，启用操作不会立即触发抓取。' }}
        </p>
        <p v-else>
          {{ emergency ? '停用后，所有企业的后续平台运行都会跳过此渠道。渠道配置和历史记录保留。'
            : '停用后，此渠道不再参与后续平台运行。' }}
        </p>
        <div class="actions">
          <button type="button" class="small-button" :disabled="busy" data-testid="channel-action-cancel" @click="confirmation = undefined">取消</button>
          <button type="button" class="primary" :disabled="busy" data-testid="channel-action-confirm" @click="runAction">
            {{ busy ? '正在提交…' : `确认${actionName(confirmation.action)}` }}
          </button>
        </div>
      </section>
      <section v-if="probe" class="notice stack" role="status" data-testid="channel-probe-result">
        <h3>{{ probe.status === 'SUCCEEDED' ? '试跑成功' : '试跑失败' }}</h3>
        <p>已请求 {{ probe.pagesFetched }} 页，发现 {{ probe.recordsFound }} 条记录，耗时 {{ probe.durationMs }} 毫秒。</p>
        <p>试跑编号 <span class="code">{{ probe.probeId }}</span></p>
        <p v-if="probe.errorCode">错误代码 {{ probe.errorCode }}</p>
      </section>
    </section>
    <section v-else class="panel pad stack" :aria-busy="loading" data-testid="channel-list">
      <div class="heading">
        <h2>渠道</h2>
        <div class="actions">
          <button type="button" class="small-button" :disabled="loading" data-testid="channel-list-refresh" @click="loadList">刷新列表</button>
          <button v-if="!emergency && canManageResources" type="button" class="primary" :disabled="loading" data-testid="channel-create" @click="openCreate">新建渠道</button>
        </div>
      </div>
      <p v-if="emergency">停用后，平台后续运行跳过该渠道。恢复仍需通过原有准入检查。每日请求上限仅作配置登记。</p>
      <p v-if="loading" role="status">正在读取渠道…</p>
      <p v-if="feedback" role="status" class="notice">{{ feedback }}</p>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="!loading && !error && !channels.length">暂无已登记的渠道。</p>
      <article v-for="channel in channels" :key="channel.id" class="channel-row" data-testid="channel-row">
        <div class="heading">
          <h3>{{ channel.name }}</h3>
          <span class="flag" :class="{ verified: channel.status === 'ENABLED', blocked: channel.status === 'AUTO_DISABLED' }">
            {{ channelStatuses[channel.status] }}
          </span>
        </div>
        <p>{{ channelModes[channel.mode] }} · {{ channelCategories[channel.category] ?? channel.category }} · 连续失败 {{ channel.failureStreak }} 次</p>
        <p>最近运行 {{ channel.lastRunAt ? time(channel.lastRunAt) : '尚无运行' }}</p>
        <div class="actions">
          <button type="button" class="small-button" :disabled="loading" data-testid="channel-open" @click="loadDetail(channel)">{{ emergency ? '查看开关' : '查看渠道' }}</button>
          <button v-if="!emergency" type="button" class="small-button" :disabled="loading" data-testid="channel-open-records" @click="openRecords(channel)">查看记录</button>
        </div>
      </article>
    </section>
  </div>
</template>

<style scoped>
.channel-panel { overflow-wrap: anywhere; }
.heading { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; }
.channel-row { display: grid; gap: 8px; border-top: 1px solid var(--edge); padding-top: 14px; }
.fit { width: fit-content; }
[role='alert'] { color: var(--alert); }
@container (max-width: 540px) { .meta { grid-template-columns: minmax(0, 1fr); } }
</style>
