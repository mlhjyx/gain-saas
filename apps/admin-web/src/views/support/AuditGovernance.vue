<script setup lang="ts">
import { CircleAlert, ShieldCheck } from '@lucide/vue';
import { canEmergency, when, type Results } from '../../api/support';

defineProps<{ data: Results['audit'] }>();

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
  <section class="stack" data-testid="audit-governance">
    <p v-if="data.readOnly || !canEmergency" class="notice" data-testid="audit-readonly" role="status">
      只读财务/审计视图：仅可查阅当前授权空间的操作审计记录，无任何写入或应急开关权限。
    </p>

    <section v-if="canEmergency && data.canEmergency" class="panel pad stack" data-testid="emergency-section">
      <div class="inline spread">
        <h2 class="inline"><CircleAlert :size="18" />全局应急开关（超级管理员专用）</h2>
        <span class="flag unknown">第 7 批接入真实开关</span>
      </div>
      <p>
        全局停用与恢复属于三类高危操作之一。本批已就绪超级管理员高危动作权限与基础确认参数守卫，实际业务对象/后果校验与真实应急开关将于第 7 批接入，当前不触发任何真实停写或生产变更。
      </p>
    </section>

    <section class="panel pad stack" data-testid="audit-list">
      <div class="inline spread">
        <h2 class="inline"><ShieldCheck :size="18" />空间操作审计预览（最近 {{ data.previewLimit ?? 50 }} 条） · {{ data.items.length }}</h2>
        <small>读取于 {{ when(data.asOf) }}{{ data.truncated ? ' · 仅预览最近 50 条，可按动作或单号筛选，完整翻页检索将于第 7 批接入' : '' }}</small>
      </div>
      <p v-if="!data.items.length">当前授权空间暂无可展示的审计记录。</p>
      <article v-for="item in data.items" :key="item.source + ':' + item.id" class="evidence-line stack" data-testid="audit-row">
        <div class="inline spread">
          <b>{{ item.action }}</b>
          <span class="flag">{{ sourceLabels[item.source] }}</span>
        </div>
        <dl class="meta">
          <div><dt>发生时间</dt><dd>{{ when(item.createdAt) }}</dd></div>
          <div><dt>操作人编号</dt><dd class="code">{{ item.actorId }}</dd></div>
          <div><dt>关联单号</dt><dd class="code">{{ item.reference ?? '无' }}</dd></div>
          <div><dt>脱敏摘要</dt><dd>{{ summarize(item.summary, item.action) }}</dd></div>
        </dl>
      </article>
    </section>
  </section>
</template>
