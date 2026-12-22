<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ArrowLeft, ArrowUpRight, Check, Copy } from '@lucide/vue';
import { Button as AButton } from 'ant-design-vue';
import { company, inspection, issues, replay, statusLabels } from '../api/admin';

const route = useRoute();
const issue = computed(() => issues.value.find(i => i.id === (inspection.value ? String(route.params.id).toLowerCase() : route.params.id)));
const current = computed(() => company(issue.value?.workspace));
const stage = ref(0);
const cost = computed(() => replay.value[stage.value]);
const copied = ref('');
async function copyRequest() {
  if (!issue.value) return;
  try {
    await navigator.clipboard.writeText(issue.value.id);
    copied.value = '已复制';
  } catch { copied.value = '请手动复制编号'; }
}
function amount(m: {currency:string;scale:number;units:string}) {
  const digits=m.units.padStart(m.scale+1,'0');
  const value=m.scale ? digits.slice(0,-m.scale)+'.'+digits.slice(-m.scale) : digits;
  return (m.currency==='CNY'?'¥':m.currency+' ')+value;
}
</script>

<template>
  <RouterLink class="back" to="/"><ArrowLeft :size="16" />工作台</RouterLink>
  <section v-if="!issue || !current" class="panel blank" data-testid="denied">
    <h2>当前范围无法查看该请求</h2><RouterLink to="/">返回工作台</RouterLink>
  </section>
  <template v-else>
    <div class="title">
      <div>
        <div class="inline"><h1>{{ issue.title }}</h1><span :class="['flag',issue.state]">{{ inspection && issue.state === 'blocked' ? '当时受阻' : statusLabels[issue.state] }}</span></div>
        <div class="inline muted receipt"><span class="code">{{ issue.id }}</span>
          <button class="icon-button" aria-label="复制请求编号" @click="copyRequest">
            <Check v-if="copied==='已复制'" :size="16" /><Copy v-else :size="16" />
          </button>
          <small aria-live="polite">{{ copied }}</small>
        </div>
      </div>
      <RouterLink class="inline" data-testid="customer" :to="'/customers/'+current.id">客户详情<ArrowUpRight :size="16" /></RouterLink>
    </div>
    <div class="columns">
      <div class="stack">
        <section class="panel pad stack">
          <h2>{{ issue.kind==='missing' ? '证据缺口' : '原请求判定' }}</h2>
          <p class="result">{{ issue.message }}</p>
          <div v-if="issue.decision?.length" class="evidence" data-testid="evidence">
            <div v-for="limit in issue.decision" :key="limit.label">
              <span>{{ limit.label }}</span><strong>{{ limit.used }} / {{ limit.limit }}</strong>
              <span v-if="limit.used >= limit.limit" class="flag blocked">已达上限</span>
              <span v-else class="flag verified">有余量</span>
            </div>
          </div>
          <div class="notice"><b>下一步</b><p>{{ issue.next }}</p></div>
        </section>
        <section v-if="issue.kind==='cost' && cost" class="panel pad stack" data-testid="cost">
          <h2>上游凭证回放</h2>
          <div class="actions" role="group" aria-label="费用回放阶段">
            <AButton v-for="(text,i) in ['首次交付','迟到凭证','重复导入']" :key="text"
              :data-testid="['first','late','duplicate'][i]" :aria-pressed="stage===i"
              :type="stage===i?'primary':'default'" @click="stage=i">{{ text }}</AButton>
          </div>
          <dl class="meta" aria-live="polite">
            <div><dt>已核供应成本</dt><dd>{{ cost.settled.map(amount).join(' + ') || '未知' }}</dd></div>
            <div><dt>费用未知</dt><dd>{{ cost.unknownCount }} 次</dd></div>
            <div><dt>实际尝试 / 有效交付</dt><dd>{{ cost.attemptCount }} 次 / {{ cost.deliveryCount }} 份</dd></div>
            <div><dt>客户应收</dt><dd>{{ cost.receivable ? amount(cost.receivable) : '未知 · 缺少合同价格' }}</dd></div>
          </dl>
          <p>{{ ['主调用超时，未收到扣费凭证。','主调用费用已到账，交付数量不变。','同一账单行只计入一次。'][stage] }}</p>
        </section>
      </div>
      <div class="stack">
        <section class="panel pad stack">
          <h2>请求信息</h2>
          <dl class="meta">
            <div><dt>工作空间</dt><dd>{{ current.name }}</dd></div>
            <template v-if="inspection?.current.decision">
              <div><dt>公司编号</dt><dd class="code">{{ inspection.current.decision.companyId }}</dd></div>
              <div><dt>上传申请号</dt><dd class="code">{{ inspection.current.decision.operationId ?? '未提供' }}</dd></div>
            </template>
            <div v-else-if="!inspection"><dt>发起成员</dt><dd>{{ current.owner }}</dd></div>
            <div><dt>业务来源</dt><dd>{{ issue.source }}</dd></div>
            <div><dt>发生时间</dt><dd>{{ issue.time }}</dd></div>
          </dl>
        </section>
        <section class="panel pad stack">
          <h2>恢复验证</h2>
          <template v-if="inspection">
            <p>执行端当前 v{{ inspection.current.version }}，空间占用 {{ inspection.current.workspaceCount }} / {{ inspection.current.maxPerWorkspace }} 份，每公司上限 {{ inspection.current.maxPerCompany }} 份。</p>
            <dl v-if="inspection.current.decision && inspection.current.matchedDocument" class="meta">
              <div><dt>原申请关联资料</dt><dd class="code">{{ inspection.current.matchedDocument.documentId }}</dd></div>
              <div><dt>状态 / 受理版本</dt><dd>{{ inspection.current.matchedDocument.status }} / v{{ inspection.current.matchedDocument.version }}</dd></div>
            </dl>
            <p v-else>未确认原申请的关联资料。</p>
            <p>客户恢复尚未验证，需核对原成员提交和内容读回结果。</p>
          </template>
          <p v-else>{{ issue.state==='verified' ? '已取得该操作的完成回执。' : '尚未验证。请核对原操作回执与客户实际结果。' }}</p>
        </section>
      </div>
    </div>
  </template>
</template>
<style scoped>
.receipt{margin-top:4px;gap:3px;flex-wrap:wrap}.title>div{min-width:0}.result{font-size:16px;line-height:1.8;color:var(--ink)}
.evidence>div{display:grid;grid-template-columns:1.6fr 1fr auto;gap:8px;align-items:center;padding:14px 0;border-top:1px solid var(--edge)}
.evidence strong{font-size:16px}.evidence .flag{justify-self:end}
</style>
