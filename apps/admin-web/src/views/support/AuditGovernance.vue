<script setup lang="ts">
import { ShieldCheck } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { scope } from '../../api/admin';
import { canReadGovernance } from '../../api/governance';
import { isId } from '../../api/desk';
import { canReadAudit, isReadOnlyFinance, useSupport, when, type Results } from '../../api/support';

const props = defineProps<{ data: Results['audit']; query?: string }>();
const audit = useSupport<Results['audit']>();
const actorId = ref('');
const originalId = ref('');
const applied = ref({ actorId: '', originalId: '' });
const requestedCursor = ref('');
const localPage = ref(false);
const invalid = ref('');
const current = computed(() => localPage.value ? audit.result.value : props.data);
const loading = computed(() => localPage.value && audit.pending.value);
const changed = computed(() => actorId.value.trim().toLowerCase() !== applied.value.actorId ||
  originalId.value.trim().toLowerCase() !== applied.value.originalId);

watch(() => [props.data, props.query], () => {
  audit.reset();
  actorId.value = originalId.value = requestedCursor.value = invalid.value = '';
  applied.value = { actorId: '', originalId: '' };
  localPage.value = false;
});

function load(cursor: string) {
  if (loading.value) return;
  invalid.value = '';
  localPage.value = true;
  requestedCursor.value = cursor;
  void audit.load('audit', props.query ?? '', undefined, { ...applied.value, cursor });
}

function search() {
  if (loading.value) return;
  const actor = actorId.value.trim().toLowerCase();
  const original = originalId.value.trim().toLowerCase();
  if ((actor && !isId(actor)) || (original && !isId(original))) {
    invalid.value = '请输入完整的 UUID 编号。';
    return;
  }
  applied.value = { actorId: actor, originalId: original };
  load('');
}

const sourceLabels = {
  document: '管理与空间审计',
  support: '工单与客服审计',
} as const;

function summarize(summary: Record<string, string | number | boolean | null>, action: string) {
  if (action === 'workspace.diagnose' &&
      ['ok', 'warn', 'error', 'unknown'].every(key => typeof summary[key] === 'number')) {
    return `正常 ${summary.ok} 项 · 需核对 ${summary.warn} 项 · 异常 ${summary.error} 项 · 未知 ${summary.unknown} 项`;
  }
  const entries = Object.entries(summary).filter(([, value]) => value !== null && value !== '');
  if (!entries.length) return '无附加摘要';
  return entries.map(([key, value]) => `${key}: ${String(value)}`).join(' · ');
}
</script>

<template>
  <section v-if="canReadAudit && data.workspaceId === scope" class="stack" data-testid="audit-governance">
    <p v-if="isReadOnlyFinance" class="notice" data-testid="audit-readonly" role="status">
      当前以只读财务/审计身份查阅本空间记录。
    </p>

    <div v-if="canReadGovernance" class="actions" data-testid="emergency-section">
      <RouterLink class="small-button" to="/governance/agents" data-testid="audit-platform-agents">前往全局应急开关</RouterLink>
    </div>

    <section class="panel pad stack" data-testid="audit-list">
      <div class="inline spread">
        <h2 class="inline"><ShieldCheck :size="18" />审计记录</h2>
        <small v-if="current">本页 {{ current.items.length }} 条 · {{ when(current.asOf) }}</small>
      </div>
      <form class="audit-filters" aria-label="精确筛选审计记录" @submit.prevent="search" data-testid="audit-filters">
        <label>操作者编号
          <input v-model="actorId" maxlength="36" placeholder="完整 UUID" data-testid="audit-actor-id" />
        </label>
        <label>原单编号
          <input v-model="originalId" maxlength="36" placeholder="操作、工单、请求或任务运行编号" data-testid="audit-original-id" />
        </label>
        <button class="primary" :disabled="loading" data-testid="audit-apply-filters">筛选</button>
      </form>
      <p v-if="invalid" role="alert">{{ invalid }}</p>
      <p v-if="loading" role="status" data-testid="audit-loading">正在查询审计记录…</p>
      <div v-else-if="localPage && audit.error.value" class="actions" data-testid="audit-error">
        <p role="alert">{{ audit.error.value }}</p>
        <button class="small-button" type="button" :disabled="changed" @click="load(requestedCursor)">重试</button>
      </div>
      <p v-if="current && !current.items.length" data-testid="audit-empty">当前空间没有符合条件的审计记录。</p>
      <article v-for="item in current?.items ?? []" :key="item.source + ':' + item.id" class="evidence-line stack"
        data-testid="audit-row" :data-audit-id="item.id" :data-audit-source="item.source">
        <div class="inline spread">
          <b>{{ item.action }}</b>
          <span class="flag">{{ sourceLabels[item.source] }}</span>
        </div>
        <dl class="meta">
          <div><dt>发生时间</dt><dd>{{ when(item.createdAt) }}</dd></div>
          <div><dt>操作人编号</dt><dd class="code">{{ item.actorId }}</dd></div>
          <div><dt>{{ item.source === 'document' ? '操作编号' : '工单编号' }}</dt><dd class="code">{{ item.reference ?? '无' }}</dd></div>
          <div v-if="item.requestId"><dt>原始请求编号</dt><dd class="code">{{ item.requestId }}</dd></div>
          <div v-if="item.taskRunId"><dt>任务运行编号</dt><dd class="code">{{ item.taskRunId }}</dd></div>
          <div><dt>脱敏摘要</dt><dd>{{ summarize(item.summary, item.action) }}</dd></div>
        </dl>
      </article>
      <div v-if="current && (requestedCursor || current.nextCursor)" class="actions" aria-label="审计翻页">
        <button v-if="requestedCursor" class="small-button" type="button" :disabled="changed" @click="load('')"
          data-testid="audit-first-page">返回第一页</button>
        <button v-if="current.nextCursor" class="small-button" type="button" :disabled="changed" @click="load(current.nextCursor)"
          data-testid="audit-next-page">下一页</button>
      </div>
    </section>
  </section>
</template>

<style scoped>
.audit-filters{display:flex;flex-wrap:wrap;align-items:end;gap:12px}
.audit-filters label{display:grid;flex:1 1 235px;gap:5px;min-width:0}
.audit-filters input{width:100%;min-width:0;border:1px solid #b4c4ce;border-radius:7px;padding:10px 12px}
</style>
