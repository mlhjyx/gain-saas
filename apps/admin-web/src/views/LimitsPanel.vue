<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue';
import { grant, proposalFor, saveChange, saving } from '../api/admin';
import { time, type Change, type Inspection, type Proposal } from '../api/desk';

const props = defineProps<{ desk: Inspection }>();
const { current, configured, entitlement, changes } = props.desk;
const unassigned = current.workspaceCount - current.companies.reduce((n,c) => n + c.count, 0);
const pending = changes.some(row => row.state === 'pending');
const canPropose = computed(() => grant.value?.actions.includes('quota.change'));
const canApprove = computed(() => grant.value?.actions.includes('quota.approve'));
const maxPerWorkspace = ref(current.maxPerWorkspace);
const maxPerCompany = ref(current.maxPerCompany);
const reason = ref('');
const preview = shallowRef<Proposal>();
const reviewing = shallowRef<Change>();
const target = computed(() => preview.value ?? reviewing.value);
const summary = ref<HTMLElement>();
watch(target, value => { if (value) summary.value?.focus(); }, { flush: 'post' });
const now = ref(Date.now());
const timer = window.setInterval(() => { now.value = Date.now(); }, 1000);
onUnmounted(() => window.clearInterval(timer));
const validGrant = computed(() => entitlement && Date.parse(entitlement.validUntil) > now.value);
const workspaceCap = Math.min(entitlement?.maxPerWorkspace ?? 0, 100000);
const companyCap = Math.min(entitlement?.maxPerCompany ?? 0, 50000);
const valid = computed(() => validGrant.value && !pending && reason.value.trim().length > 0 &&
  Number.isInteger(maxPerWorkspace.value) && Number.isInteger(maxPerCompany.value) &&
  maxPerCompany.value > 0 && maxPerCompany.value <= companyCap &&
  maxPerWorkspace.value >= maxPerCompany.value && maxPerWorkspace.value <= workspaceCap &&
  (maxPerWorkspace.value !== current.maxPerWorkspace || maxPerCompany.value !== current.maxPerCompany));

function freeze() {
  if (!valid.value || !canPropose.value || saving.value) return;
  preview.value = proposalFor(current.workspaceId, {
    expectedVersion: current.version, snapshot: props.desk.snapshot,
    maxPerWorkspace: maxPerWorkspace.value, maxPerCompany: maxPerCompany.value, reason: reason.value.trim(),
  });
}
function sameBaseline(row: Change) {
  return row.expectedVersion === current.version && row.snapshot === props.desk.snapshot;
}
function allowed(row: Change) {
  return canApprove.value && row.own === false && (row.state === 'pending' ||
    (!pending && sameBaseline(row) && validGrant.value && Date.parse(row.expiresAt) > now.value));
}
function submit() {
  if (preview.value && valid.value && canPropose.value) void saveChange(preview.value);
  else if (reviewing.value && allowed(reviewing.value)) void saveChange(reviewing.value.id);
}
const labels: Record<string,string> = {
  requester_invalidated:'经办人授权已失效',
  proposed:'已申请', approved:'已审批，执行待核', applied:'已应用，客户结果待核', superseded:'已被新版本取代', expired_unapplied:'申请已失效，执行端未应用',
};
</script>

<template>
  <div class="columns">
    <div class="stack">
      <section class="panel pad stack" data-testid="limits">
        <div class="inline"><h2>执行端实际用量</h2><span class="flag">v{{ current.version }}</span></div>
        <dl class="meta">
          <div><dt>空间份数（含在途）</dt><dd>{{ current.workspaceCount }} / {{ current.maxPerWorkspace }} 份</dd></div>
          <div><dt>在途占位</dt><dd>{{ current.pendingCount }} 份</dd></div>
          <div><dt>每公司上限</dt><dd>{{ current.maxPerCompany }} 份</dd></div>
          <div><dt>读取时间</dt><dd>{{ time(current.observedAt) }}</dd></div>
        </dl>
        <p v-if="unassigned > 0" class="warn">另有 {{ unassigned }} 份计入空间总量，所属公司已不在当前清单内。请先核实清理状态。</p>
        <p v-if="current.operationId">执行操作号 <span class="code">{{ current.operationId }}</span></p>
        <p v-if="configured">
          工作台配置为每空间 {{ configured.maxDocumentsPerWorkspace }} 份，每公司 {{ configured.maxDocumentsPerCompany }} 份。
          <strong v-if="configured.maxDocumentsPerWorkspace !== current.maxPerWorkspace || configured.maxDocumentsPerCompany !== current.maxPerCompany" class="warn">
            配置与执行值不同，请核对变更记录。
          </strong>
        </p>
        <p v-else>尚无独立的工作台配置记录。</p>
      </section>

      <section class="panel pad stack" data-testid="impact">
        <h2>涉及的公司 · {{ current.companies.length }}</h2>
        <p>已交付资料保留。降额后，达到任一上限就不能新增。合法在途占位完成时仍需核对权限和有效期。</p>
        <div v-if="target" ref="summary" tabindex="-1" class="notice" data-testid="preview">
          <b>{{ grant?.name }} · {{ reviewing ? '待复核申请' : '提交前预览' }}</b>
          <p>当前空间上限 {{ current.maxPerWorkspace }} → {{ target.maxPerWorkspace }} 份，单家公司 {{ current.maxPerCompany }} → {{ target.maxPerCompany }} 份。</p>
          <p>申请基于 v{{ target.expectedVersion }}，目标 v{{ target.expectedVersion + 1 }}。</p>
          <p>调整理由　{{ target.reason }}</p>
          <p v-if="preview">经办人可正常退出。若经办人身份或目标空间授权发生变化，需重新申请。</p>
          <small class="code">操作号 {{ preview?.operationId ?? reviewing?.id }}</small>
          <p v-if="reviewing && !sameBaseline(reviewing)" class="warn">原预览与当前情况不一致。请按操作号核对执行结果。</p>
          <p v-if="reviewing?.state === 'pending'">只读取并核对原操作的执行回执，不会重新下发调整。</p>
        </div>
        <table>
          <thead><tr><th>公司</th><th>占用</th><th>在途</th><th>{{ target ? '调整后可新增' : '可新增' }}</th></tr></thead>
          <tbody>
            <tr v-for="c in current.companies" :key="c.companyId">
              <td>{{ c.name }}<small class="code">{{ c.companyId }}</small></td>
              <td>{{ c.count }}</td><td>{{ c.pendingCount }}</td>
              <td>{{ Math.max(0, Math.min((target ?? current).maxPerCompany - c.count, (target ?? current).maxPerWorkspace - current.workspaceCount)) }}</td>
            </tr>
          </tbody>
        </table>
        <small>各公司共享空间余量，表中可新增份数不可相加。存储容量另行核对。</small>
        <div v-if="target" class="actions">
          <button class="primary" data-testid="confirm-change" :disabled="saving || (reviewing ? !allowed(reviewing) : !valid)" @click="submit">
            {{ reviewing?.state === 'pending' ? (saving ? '正在核对…' : '只核对执行回执')
              : saving ? '正在提交…' : preview ? '提交给另一人审批' : '批准并应用' }}
          </button>
          <button class="small-button" :disabled="saving" @click="preview=undefined;reviewing=undefined">取消</button>
        </div>
      </section>
    </div>

    <div class="stack">
      <section v-if="canPropose || canApprove" class="panel pad stack">
        <h2>合同权益</h2>
        <p v-if="entitlement">每空间最多 {{ entitlement.maxPerWorkspace }} 份，每公司 {{ entitlement.maxPerCompany }} 份。有效期至 {{ time(entitlement.validUntil) }}。</p>
        <p v-if="!validGrant" class="warn">缺少有效权益，不能申请调整。</p>
        <p v-if="pending" class="notice">存在待核操作，先核对其结果再申请变更。</p>
        <form v-if="canPropose && validGrant && !pending && !target" class="stack" @submit.prevent="freeze">
          <label class="field">空间总份数<input type="number" name="workspace" required min="1" :max="workspaceCap" v-model.number="maxPerWorkspace" /></label>
          <label class="field">每公司份数<input type="number" name="company" required min="1" :max="Math.min(companyCap, maxPerWorkspace)" v-model.number="maxPerCompany" /></label>
          <label class="field">调整理由<textarea name="reason" required maxlength="300" rows="3" v-model="reason" placeholder="说明已核对的权益和调整原因"></textarea></label>
          <p v-if="maxPerCompany > maxPerWorkspace">每公司上限不能超过空间总份数。</p>
          <button type="submit" class="primary" data-testid="preview-change" :disabled="!valid">预览影响</button>
        </form>
      </section>
      <section v-if="canApprove || canPropose" class="panel pad stack" data-testid="changes">
        <h2>待处理变更</h2>
        <p v-if="!changes.length">当前没有待审批或待核操作。</p>
        <article v-for="row in changes" :key="row.id" class="stack change">
          <div><span class="flag unknown">{{ row.state === 'pending' ? '执行待核' : '待审批' }}</span> · 基于 v{{ row.expectedVersion }}</div>
          <b>申请调整为空间 {{ row.maxPerWorkspace }} 份，每公司 {{ row.maxPerCompany }} 份</b>
          <p>{{ row.reason }}</p>
          <small class="code">{{ row.id }}</small>
          <small>有效期至 {{ time(row.expiresAt) }}</small>
          <p v-if="row.own">本人提交，须由另一人审批。</p>
          <p v-else-if="row.state === 'proposed' && !sameBaseline(row)" class="warn">预览已失效，请重新申请。</p>
          <button v-if="allowed(row)" class="small-button" :disabled="!!target" data-testid="review-change" @click="reviewing=row">
            {{ row.state === 'pending' ? '核对执行结果' : '复核影响' }}
          </button>
        </article>
      </section>
      <section v-if="desk.history?.length && (canApprove || canPropose)" class="panel pad stack" data-testid="history">
        <h2>近期操作记录</h2>
        <div v-for="(entry,index) in desk.history" :key="index" class="change">
          <b>{{ labels[entry.action] ?? entry.action }}</b>
          <p>{{ time(entry.createdAt) }}</p>
          <small class="code">{{ entry.operationId }}</small>
        </div>
      </section>
      <RouterLink to="/">查看近期上传失败 →</RouterLink>
    </div>
  </div>
</template>

<style scoped>
.warn{color:var(--alert)}
p,.change,td{overflow-wrap:anywhere}
.change{border-top:1px solid var(--edge);padding-top:12px;gap:6px}
table{width:100%;border-collapse:collapse;text-align:right}
th,td{padding:10px 4px;border-bottom:1px solid var(--edge)}
th:first-child,td:first-child{text-align:left;width:44%}
td small{display:block;font-size:11px}
@media(max-width:700px){table{table-layout:fixed;font-size:12px}th:last-child{width:25%}}
</style>
