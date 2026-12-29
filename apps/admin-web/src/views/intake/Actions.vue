<script setup lang="ts">
import { computed, nextTick, reactive, ref, shallowRef } from 'vue';
import { grants, intakeRole, saving } from '../../api/admin';
import { isId, time } from '../../api/desk';
import { actions, canHandleDirectly, kinds, own, permitted, type Action, type Decision, type Detail } from '../../api/intake';

const props = defineProps<{ row: Detail; error: string }>();
const emit = defineEmits<{ submit: [decision: Decision] }>();
const options = computed(() => permitted(props.row));
const hasExecution = computed(() => props.row.execution?.state === 'completed' ||
  props.row.history.some(event => event.action === 'execute'));
function actionLabel(action: Action) {
  if (action !== 'execute') return actions[action];
  return props.row.kind === 'initial' ? '正式开通企业' : '执行' + kinds[props.row.kind];
}
const selected = ref<Action | ''>('');
const kind = ref(props.row.kind);
const reason = ref('');
const draft = reactive({
  legalName: props.row.companyName, region: props.row.region ?? '', registrationNumber: props.row.registrationNumber ?? '',
  subjectProof: '', authorityProof: '', successor: '', acceptanceProof: '', workspaceId: props.row.targetWorkspaceId ?? '', initiatorProof: '',
});
const proofFields = {
  subjectProof: '企业主体凭据编号', authorityProof: '申请人代表权凭据编号',
  acceptanceProof: '接任人独立确认凭据编号', initiatorProof: '原负责人发起移交凭据编号',
};
const validation = ref('');
const dialog = ref<HTMLDialogElement>();
const preview = shallowRef<Decision>();
function selectAction(action: Action) {
  selected.value = action;
  validation.value = '';
  reason.value = '';
}
function prepare() {
  const action = selected.value;
  if (saving.value || !action || !options.value.includes(action)) return;
  validation.value = '';
  const explanation = reason.value.trim();
  if (action !== 'take' && action !== 'submit' &&
    (!explanation || explanation.length > 300 || /[<>\p{Cc}\p{Cf}]/u.test(explanation))) {
    validation.value = '请填写不超过 300 字的单行说明，请勿使用尖括号或控制字符。';
    return;
  }
  if (action === 'take') {
    if (props.row.targetWorkspaceId && kind.value === 'initial') return;
    preview.value = { action, kind: kind.value };
  } else if (action === 'submit' || action === 'approve_direct') {
    const { workspaceId, initiatorProof, ...evidence } = draft;
    const transfer = props.row.kind === 'transfer';
    const existing = transfer || props.row.kind === 'recovery';
    if (existing && (!isId(workspaceId) || (props.row.targetWorkspaceId && workspaceId !== props.row.targetWorkspaceId) || !grants.value.some(g =>
      g.id.toLowerCase() === workspaceId.toLowerCase() && g.actions.includes('diagnose')))) {
      validation.value = '请填写本人拥有诊断权限的已有工作空间 UUID。';
      return;
    }
    const proofs = [draft.subjectProof, draft.authorityProof, draft.acceptanceProof];
    if (transfer) proofs.push(initiatorProof);
    if (new Set(proofs.map(p => p.toLowerCase())).size !== proofs.length) {
      validation.value = '各项核实须分别提供不同的凭据编号，仅大小写不同也视为重复。';
      return;
    }
    if (proofs.some(p => !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,99}$/.test(p) || p.includes('://'))) {
      validation.value = '凭据编号须以英文字母或数字开头，不能使用网址。';
      return;
    }
    if (Object.values(evidence).some(v => !v.trim() || /[<>\p{Cc}\p{Cf}]/u.test(v))) {
      validation.value = '请填写完整的核实资料。';
      return;
    }
    preview.value = action === 'approve_direct'
      ? { action, evidence, reason: explanation }
      : { action, evidence: { ...evidence, ...(existing && { workspaceId: workspaceId.toLowerCase() }),
        ...(transfer && { initiatorProof }) } };
  } else {
    if (action === 'request_info' && /@|https?:|www\./i.test(explanation)) {
      validation.value = '公开补件说明不得包含邮箱或链接。';
      return;
    }
    preview.value = { action, reason: explanation };
  }
  void nextTick(() => dialog.value?.showModal());
}
function commit() {
  dialog.value?.close();
  if (preview.value && !saving.value && options.value.includes(preview.value.action)) emit('submit', preview.value);
  preview.value = undefined;
}
</script>

<template>
  <section class="panel pad stack">
    <h2 v-if="row.stage === 'approved'">{{ hasExecution ? '执行回执' : '正式执行' }}</h2>
    <h2 v-else>{{ intakeRole === 'handler' ? '受理与核实' : '独立复核' }}</h2>
    <template v-if="row.stage === 'approved'">
      <template v-if="row.execution?.state === 'completed'">
        <p class="notice">{{ row.kind === 'initial' ? '企业已开通，已创建待激活的负责人账号。' : kinds[row.kind] + '已完成。' }}</p>
        <dl class="stack">
          <div><dt>工作空间 UUID</dt><dd class="code">{{ row.execution.workspaceId }}</dd></div>
          <div v-if="row.execution.executedAt"><dt>执行时间</dt><dd>{{ time(row.execution.executedAt) }}</dd></div>
        </dl>
      </template>
      <p v-else-if="hasExecution" class="notice">已记录正式执行，当前无法读取完整回执。请核对处理历史。</p>
      <template v-else>
        <p class="notice">核实已通过。正式开通和权限变更须另行办理。</p>
        <p v-if="options.includes('execute') && options.includes('reopen')">外部确认已就绪，可正式开通企业；如资料有变也可先撤回批准并重新核实。</p>
        <p v-else-if="options.includes('execute')">请再次核对已核实的企业资料和接任人。确认执行后将实际变更企业或账号权限。</p>
        <p v-else-if="row.execution?.state === 'waiting' && options.includes('reopen') && canHandleDirectly(row) &&
          row.history.some(event => event.action === 'approve_direct' && event.version === row.version)">
          外部服务尚未确认。就绪后可在此开通企业。原批准已过期或资料有变时，可撤回批准并重新核实。
        </p>
        <p v-else-if="options.includes('reopen') && !canHandleDirectly(row)">请由原复核人核对服务条件并执行。如需撤回批准，重新提交后仍须由另一人复核。</p>
        <p v-else-if="options.includes('reopen')">如原批准已过期或资料有变，可撤回批准并重新核实。</p>
        <p v-else-if="!row.handlerValid" class="notice blocked">原经办授权已失效，暂不可执行。</p>
        <p v-else-if="canHandleDirectly(row) && row.history.some(event => event.action === 'approve_direct' && event.version === row.version)">
          当前不可执行。外部确认就绪后，由有权经办人办理正式开通。
        </p>
        <p v-else>当前不可执行。须由原复核人在授权和服务条件满足后另行确认。</p>
      </template>
    </template>
    <p v-else-if="row.stage === 'rejected'">本次申请已驳回并关闭。</p>
    <template v-else-if="row.stage === 'disputed'">
      <p v-if="row.resolutionRequested && !row.handlerValid" class="notice blocked">原经办授权已失效，须由有效经办人重新申请解除争议。</p>
      <p v-else-if="!row.resolutionRequested">争议尚未解除。请经办人核对争议和最新补件后，说明解除理由并提交申请。</p>
      <p v-else-if="own(row) || intakeRole === 'handler'">已申请解除争议，等待另一名授权人员独立复核。</p>
      <p v-else>请独立核对争议、最新补件和经办人的解除理由。</p>
      <p class="notice blocked">补件后须重新申请解除争议。解除后仅恢复核实，仍须重新提交全部凭据并独立复核，不授予管理权。</p>
    </template>
    <p v-else-if="['pending_review', 'reviewing'].includes(row.stage) && !row.handlerValid" class="notice blocked">原经办授权已失效，须由有效经办人重新受理并核实。</p>
    <p v-else-if="row.stage === 'pending_review' && own(row)">本人经办的申请必须由另一名授权人员复核。</p>
    <p v-else-if="!options.length">{{ intakeRole === 'reviewer' ? '等待经办人提交复核。' : '等待另一名授权人员独立复核。' }}</p>
    <p v-else-if="row.kind === 'dispute'">争议解决后须重新受理并归类，再提交核实资料。</p>
    <p v-else-if="row.kind === 'initial' && !canHandleDirectly(row) && options.includes('submit')">
      <template v-if="row.history.some(event => event.action === 'flag')">这份申请曾有争议。请重新提交核实资料，由另一人独立复核。</template>
      <template v-else>这份申请需要另一人独立复核。请核对原受理类别，重新提交核实资料。</template>
    </p>
    <p v-else-if="intakeRole === 'handler' && ['transfer','recovery'].includes(row.kind)">提交移交或恢复申请须拥有目标工作空间的诊断权限。</p>
    <p v-else-if="intakeRole === 'reviewer'">请独立核对主体、代表权、接任人确认及相关凭据。核实通过不会开通服务或授予管理权。</p>

    <template v-if="!row.evidence && (row.stage === 'disputed' || options.includes('flag') || options.includes('submit') || options.includes('approve_direct'))">
      <p v-if="!row.region?.trim() || !row.registrationNumber?.trim()" class="notice blocked">首次申请缺少登记地区或登记编号。若无已核实的主体记录，请人工核实主体及相关争议。</p>
      <p v-else>争议优先关联已提交的核实主体。尚未提交核实凭据时，按首次申请的登记地区和登记编号关联。</p>
    </template>

    <form v-if="options.length" autocomplete="off" @submit.prevent="prepare">
      <fieldset class="stack" :disabled="saving">
        <div class="actions" role="group" aria-label="处理方式">
          <button v-for="action in options" :key="action" type="button" class="small-button"
            :aria-pressed="selected === action" :data-testid="'action-'+action" @click="selectAction(action)">{{ actionLabel(action) }}</button>
        </div>
        <template v-if="selected === 'take'">
          <label class="field">管理权分类
            <select v-model="kind" aria-label="管理权分类" required>
              <option v-for="(label,key) in kinds" :key="key" :value="key" :disabled="!!row.targetWorkspaceId && key === 'initial'">{{ label }}</option>
            </select>
          </label>
          <p v-if="row.targetWorkspaceId">本单已绑定工作空间，不能改为首次申请或更换目标空间。</p>
          <p v-if="row.stage !== 'received'" class="notice blocked">重新受理将由你接手，并清空本轮已提交的核实凭据。请先核对历史记录。</p>
        </template>
        <template v-else-if="selected === 'submit' || selected === 'approve_direct'">
          <p>请核对申请资料后填写。凭据只填编号，限 2 至 100 个英文字母、数字或 . _ : / -，请勿录入原件或敏感信息。</p>
          <label class="field">法定企业名称<input v-model.trim="draft.legalName" required maxlength="128" /></label>
          <label class="field">登记地区<input v-model.trim="draft.region" required maxlength="64" /></label>
          <label class="field">登记编号<input v-model.trim="draft.registrationNumber" required maxlength="100" /></label>
          <label v-if="selected === 'submit' && row.kind !== 'initial'" class="field">已有工作空间 UUID
            <input v-model.trim="draft.workspaceId" required :readonly="!!row.targetWorkspaceId" />
          </label>
          <label class="field">拟负责人工作邮箱<input v-model.trim="draft.successor" required type="email" maxlength="254" /></label>
          <template v-for="(label,key) in proofFields" :key="key">
            <label v-if="key !== 'initiatorProof' || (selected === 'submit' && row.kind === 'transfer')" class="field">{{ label }}
              <input v-model.trim="draft[key]" required maxlength="100"
                title="请填写 2 至 100 位凭据编号" />
            </label>
          </template>
          <label v-if="selected === 'approve_direct'" class="field">核实通过理由
            <textarea v-model="reason" rows="4" maxlength="300" required data-testid="direct-approve-reason"
              placeholder="单行，最多 300 字，严禁填写敏感信息"></textarea>
          </label>
        </template>
        <template v-else-if="selected">
          <p v-if="selected === 'request_info'" class="notice blocked">补件说明将向通过身份验证的申请人公开。请明确缺少的材料，严禁填写敏感信息、内部凭据、邮箱、链接或其他企业资料。</p>
          <label class="field">{{ selected === 'request_info' ? '公开补件说明' : selected === 'execute' ? '执行理由' : '处理理由' }}
            <textarea v-model="reason" rows="4" maxlength="300" required placeholder="单行，最多 300 字，严禁填写敏感信息"></textarea>
          </label>
        </template>
        <p v-if="validation || error" role="alert">{{ validation || error }}</p>
        <button v-if="selected" class="primary" data-testid="preview">{{ saving ? '正在提交…' : '核对并确认' }}</button>
      </fieldset>
    </form>

    <dialog ref="dialog" aria-labelledby="decision-title">
      <div v-if="preview" class="stack">
        <h2 id="decision-title">确认{{ actionLabel(preview.action) }}</h2>
        <div><strong>{{ preview.action === 'execute' ? row.evidence?.legalName : row.companyName }}</strong> · {{ kinds[preview.action === 'take' ? preview.kind : row.kind] }}
          <p class="code">{{ row.reference }} · v{{ row.version }}</p></div>
        <template v-if="preview.action === 'submit' || preview.action === 'approve_direct'">
          <p>{{ preview.evidence.legalName }} · {{ preview.evidence.region }} · {{ preview.evidence.registrationNumber }}</p>
          <p>拟负责人　{{ preview.evidence.successor }}</p>
          <p v-if="preview.evidence.workspaceId">已有空间　{{ preview.evidence.workspaceId }}</p>
          <div><template v-for="(label,key) in proofFields" :key="key"><p v-if="preview.evidence[key]">{{ label }}　{{ preview.evidence[key] }}</p></template></div>
          <template v-if="preview.action === 'approve_direct'">
            <p class="notice">常规首次申请单人直办核实通过，不跳过企业负责人本人激活，正式开通仍须在外部确认就绪后执行。</p>
            <strong>核实通过理由</strong>
            <p class="note">{{ preview.reason }}</p>
          </template>
        </template>
        <p v-else-if="preview.action === 'take'">{{ row.stage === 'received' ? '本次申请将由你经办。' : '你将接手本次申请，本轮核实凭据会被清空。' }}</p>
        <template v-else>
          <template v-if="preview.action === 'execute' && row.evidence">
            <dl class="stack">
              <div><dt>已核实登记地区及编号</dt><dd>{{ row.evidence.region }} · {{ row.evidence.registrationNumber }}</dd></div>
              <div><dt>接任人工作邮箱</dt><dd><strong>{{ row.evidence.successor }}</strong></dd></div>
              <div><dt>目标工作空间</dt><dd class="code">{{ row.targetWorkspaceId || '新建该企业唯一工作空间' }}</dd></div>
            </dl>
            <p v-if="row.kind === 'initial'" class="notice blocked">将创建工作空间和待激活的负责人账号，不发送邮件，不自动登录。</p>
            <p v-else class="notice blocked">接任人将获得管理权。{{ row.kind === 'transfer' ? '原负责人将降为普通成员。' : '原负责人将降为普通成员，企业任职将被暂停。' }}将撤销原负责人和接任人的旧会话。</p>
            <strong>执行理由</strong>
          </template>
          <strong v-if="preview.action === 'request_info'">以下说明将向已验证的申请人公开</strong>
          <strong v-if="preview.action === 'request_resolution'">提交后仍保留争议，须由另一名授权人员独立复核。</strong>
          <strong v-if="preview.action === 'resolve'">仅解除争议并恢复核实，须重新提交全部凭据并独立复核，不授予管理权。</strong>
          <strong v-if="preview.action === 'reopen'" class="notice blocked">
            {{ canHandleDirectly(row) ? '将撤回原批准，旧服务条件随即失效。须重新核实并提交凭据。'
              : '将撤回原批准，旧服务条件随即失效。须重新提交全部核实资料和凭据，并由另一人独立复核。' }}
          </strong>
          <p class="note">{{ preview.reason }}</p>
        </template>
        <p v-if="preview.action === 'approve'">我已独立核对本版本全部凭据。本次只记录核实结果，不开通服务，不授予管理权。</p>
        <div class="actions">
          <button class="small-button" autofocus @click="dialog?.close()">返回修改</button>
          <button class="primary" data-testid="commit" :disabled="saving" @click="commit">确认{{ actionLabel(preview.action) }}</button>
        </div>
      </div>
    </dialog>
  </section>
</template>

<style scoped>
fieldset{margin:0;padding:0;border:0}
select,dialog{background:white;color:inherit;border:1px solid #b4c4ce;border-radius:7px;padding:10px}
textarea{resize:vertical}
[aria-pressed=true]{background:var(--wash);color:var(--accent);border-color:var(--accent)}
[role=alert]{color:var(--alert)}
dialog{width:min(490px,92vw);padding:24px;border:0;border-radius:12px;overflow-wrap:anywhere}
dialog::backdrop{background:#13223790}
.note{white-space:pre-wrap}
</style>
