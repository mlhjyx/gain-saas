<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { Alert, Button, Form, Input, Modal, Select } from 'ant-design-vue';

import ErrorNotice from '#/components/error-notice.vue';
import { failureText } from '#/api/gainos';
import { purchases, type Project, type PurchaseData, type Source } from '#/api/purchases';
import { newAttemptId } from '#/utils/attempt-id';
import { channels, label, sourceLabel, tr } from './labels';
import { commandAttempt, nextStep, purchaseHistory, sourceRef, splitList } from './rules';

const props = defineProps<{
  kind: string;
  data: PurchaseData;
  project?: Project;
  origin?: string;
  selectedLabel?: string;
  related: Source[];
  chat?: { conversationId: string; messages: { id: string; createdAt: string; content: string | null }[] };
}>();
const emit = defineEmits<{
  close: [];
  refresh: [];
  saved: [result: { projectId: string | null; sourceId: string | null }];
}>();

const { kind, project, data } = props;
const history = project && purchaseHistory(project);
const stale = ref(false);
const change = kind === 'mode';
const recording = kind === 'intake';
const editing = kind === 'edit' || kind === 'open';
const needsReason = ['correct', 'revoke', 'unlink'].includes(kind);
const needsProof = ['confirm', 'accept', 'outcome'].includes(kind);
const nextMode = data.mode === 'active' ? 'paused' : 'active';
const busy = ref(false);
const error = ref<ReturnType<typeof failureText>>();
const attempt = commandAttempt(newAttemptId);
function localTime(at: Date) {
  return new Date(at.getTime() - at.getTimezoneOffset() * 60000).toISOString().slice(0, -1);
}
const draft = reactive({
  title: project?.title ?? '',
  products: project?.products.join('\n') ?? '',
  participants: project?.participants.join('\n') ?? '',
  nextStep: project ? nextStep(project) : '',
  ownerMembershipId: '',
  buyerId: kind === 'confirm' ? (project?.buyerId ?? '') : '',
  buyerName: '',
  reason: '',
  evidence: '',
  channel: 'site',
  account: '',
  externalId: '',
  revision: '1',
  summary: '',
  occurredAt: localTime(new Date()),
  outcome: 'quote',
  amount: '',
  currency: '',
  transactionRef: '',
  sourceId: '',
});
const buyers = new Map<string, string>();
for (const row of data.projects) {
  if (row.sellerCompanyId === project?.sellerCompanyId && row.buyerId && row.buyerName) buyers.set(row.buyerId, row.buyerName);
}
const buyer = computed(() => buyers.get(draft.buyerId) ?? draft.buyerName.trim());
const directSources = computed(() => {
  return props.related.filter((s) => s.kind !== 'delivery' && history?.eligible.has(s.id));
});
const won = computed(() => kind === 'outcome' && draft.outcome === 'won');
const scope = computed(() => ({
  title: draft.title.trim(),
  products: splitList(draft.products),
  participants: splitList(draft.participants),
  nextStep: draft.nextStep.trim(),
}));
const issue = computed(() => {
  if (stale.value)
    return tr('项目已更新，请刷新后重新核对。', 'Project changed. Refresh and review before trying again.');
  if (kind === 'importChat' && !props.chat?.messages.some((m) => m.id === draft.externalId))
    return tr('请选择一条已收到的消息。', 'Select an incoming message.');
  if (editing) {
    if (!scope.value.title) return tr('请填写采购名称。', 'Enter a project title.');
    if (
      [scope.value.products, scope.value.participants].some(
        (items) => items.length > 20 || items.some((item) => item.length > 100),
      )
    )
      return tr('每类最多 20 项，每项限 100 字。', 'Use up to 20 items per list and 100 characters per item.');
  }
  if ((recording || kind === 'outcome') && !Number.isFinite(Date.parse(draft.occurredAt)))
    return tr('请选择实际发生时间。', 'Choose the actual event time.');
  if ((recording || kind === 'outcome') && Date.parse(draft.occurredAt) > Date.now() + 60000)
    return tr('请勿填写未来时间。', 'Choose a time in the past.');
  if (
    recording &&
    (!draft.account.trim() ||
      !draft.externalId.trim() ||
      !draft.summary.trim() ||
      !/^[1-9]\d{0,9}$/.test(draft.revision) ||
      Number(draft.revision) > 2147483647)
  )
    return tr(
      '请补齐来源信息，修订号填正整数。',
      'Complete the source details and enter a positive revision number.',
    );
  if (kind === 'assign' && !draft.ownerMembershipId) return tr('请选择负责人。', 'Choose an owner.');
  if (kind === 'unlink' && !draft.sourceId) return tr('请选择要解除的来源。', 'Choose the source to unlink.');
  if (kind === 'confirm' && !buyer.value) return tr('请选择或填写买家。', 'Choose or enter a buyer.');
  if (needsReason && !draft.reason.trim()) return tr('请说明更正原因。', 'Give a reason for the change.');
  if (needsProof && !draft.evidence.trim()) return tr('请填写可核对的依据。', 'Provide verifiable evidence.');
  if ((kind === 'edit' || kind === 'accept') && !scope.value.nextStep)
    return tr('请填写下一步。', 'Enter a next step.');
  if (
    won.value &&
    (!draft.transactionRef.trim() ||
      !/^[A-Za-z]{3}$/.test(draft.currency) ||
      !/^\d{1,24}(\.\d{1,6})?$/.test(draft.amount) ||
      !/[1-9]/.test(draft.amount))
  )
    return tr(
      '请提供交易凭据、正金额和三位币种代码。',
      'Enter a transaction reference, positive amount and three-letter currency code.',
    );
  if (won.value) {
    const currency = draft.currency.toUpperCase();
    const scale = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits;
    if (/[1-9]/.test(draft.amount.split('.')[1]?.slice(scale) ?? ''))
      return tr('金额超出该币种的小数精度。', 'Too many decimal places for this currency.');
  }
  return '';
});

function command() {
  if (change) return { kind, mode: nextMode };
  if (recording) {
    const { channel, account, externalId, revision, summary, occurredAt } = draft;
    return {
      kind,
      ...(project && { projectId: project.id }),
      source: {
        kind: channel,
        account: account.trim(),
        externalId: externalId.trim(),
        revision: Number(revision),
        summary: summary.trim(),
        occurredAt: new Date(occurredAt).toISOString(),
      },
    };
  }
  if (kind === 'open') {
    const { nextStep, ...info } = scope.value;
    return { kind, ...info, ...(nextStep ? { nextStep } : {}), ...sourceRef(props.origin!) };
  }
  const base = { kind, projectId: project!.id, version: project!.version };
  const reason = draft.reason.trim();
  const evidence = draft.evidence.trim();
  switch (kind) {
    case 'claim':
      return base;
    case 'edit':
      return { ...base, ...scope.value };
    case 'assign':
      return { ...base, ownerMembershipId: draft.ownerMembershipId };
    case 'link':
      return { ...base, ...sourceRef(props.origin!) };
    case 'unlink':
      return { ...base, reason, sourceId: draft.sourceId };
    case 'revoke':
      return { ...base, reason };
    case 'correct':
      return { ...base, reason, eventId: project!.currentOutcomeId };
    case 'confirm':
      return { ...base, buyerName: buyer.value, evidence, ...(draft.buyerId ? { buyerId: draft.buyerId } : {}) };
    case 'accept':
      return { ...base, evidence, nextStep: scope.value.nextStep };
    case 'outcome':
      return {
        ...base,
        evidence,
        outcome: draft.outcome,
        occurredAt: new Date(draft.occurredAt).toISOString(),
        ...(draft.sourceId ? { sourceId: draft.sourceId } : {}),
        ...(won.value
          ? {
              amount: draft.amount,
              currency: draft.currency.toUpperCase(),
              transactionRef: draft.transactionRef.trim(),
            }
          : {}),
      };
    default:
      throw new Error('Invalid action');
  }
}

async function save() {
  if (busy.value || issue.value) return;
  busy.value = true;
  error.value = undefined;
  try {
    const result =
      kind === 'importChat'
        ? await purchases.importChat(props.chat!.conversationId, draft.externalId, project?.id)
        : await purchases.act(attempt(command()));
    emit('saved', result);
  } catch (cause) {
    const failure = failureText(cause);
    const detail = (cause as { response?: { data?: { error?: { message?: string; code?: string } } } })?.response
      ?.data?.error;
    stale.value = [
      'PURCHASE_VERSION_CONFLICT',
      'PURCHASE_ALREADY_CLAIMED',
      'PURCHASE_PERMISSION_REQUIRED',
      'PURCHASE_INACTIVE',
    ].includes(detail?.code ?? failure.code ?? '');
    const message = detail?.code?.startsWith('PURCHASE_') && detail.message ? tr(detail.message, '') : undefined;
    error.value = {
      ...failure,
      title: message || failure.title,
      next:
        failure.next ||
        tr('如有并发变更，请关闭后刷新核对。', 'Close and refresh to check for concurrent changes.'),
    };
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal
    open
    :title="label(kind)"
    :mask-closable="false"
    :keyboard="!busy"
    :closable="!busy"
    :confirm-loading="busy"
    :cancel-button-props="{ disabled: busy }"
    :ok-button-props="{ disabled: !!issue, danger: change || needsReason }"
    :ok-text="tr('确认', 'Confirm')"
    :cancel-text="tr('取消', 'Cancel')"
    @cancel="emit('close')"
    @ok="save"
  >
    <Form layout="vertical" :model="draft" name="purchase" :disabled="busy">
      <div v-if="project" class="mb-3 break-all">
        <strong>{{ project.title }}</strong> · {{ project.buyerName || tr('买家待确认', 'Unconfirmed buyer') }} ·
        {{ label(project.state) }} · {{ project.id }} · v{{ project.version }}
      </div>
      <Alert
        v-if="change"
        type="warning"
        show-icon
        :message="
          nextMode === 'paused'
            ? tr(
                '暂停本空间所有采购写入，原商机仍只读。之后可以恢复采购项目。',
                'Pause all purchase writes in this workspace. Legacy records stay read-only. Purchases can be resumed.',
              )
            : tr(
                '启用本空间采购项目。原商机永久只读，之后只能暂停新写入。',
                'Enable purchases for this workspace. Legacy records become permanently read-only. New writes can be paused.',
              )
        "
      />
      <Alert
        v-if="needsReason"
        show-icon
        type="warning"
        :message="
          kind === 'revoke'
            ? tr(
                '撤销后，原接手、报价和成交仅保留在历史中，不再计入业绩。重新确认买家后需要再次接手。',
                'Prior acceptance, quotes and results will remain in history and stop counting. Accept the inquiry again after confirming the buyer.',
              )
            : tr(
                '更正将保留原记录，请核对对象和相关证据。',
                'Check the target and evidence. Original records will be preserved.',
              )
        "
      />
      <p v-if="kind === 'confirm' || kind === 'accept'">
        {{ tr('请核对本项目来源，先解除误关联。', 'Review these sources and unlink any unrelated records first.') }}
      </p>
      <ul v-if="kind === 'confirm' || kind === 'accept'" class="break-all">
        <li v-for="source in related" :key="source.id">{{ sourceLabel(source) }}</li>
      </ul>
      <p v-if="kind === 'correct'">{{ tr('结果编号', 'Outcome ID') }} · {{ project?.currentOutcomeId }}</p>
      <p v-if="kind === 'claim'">
        {{
          tr(
            '领取后由你负责跟进，不会自动回复或授予营销许可。',
            'You will own follow-up. This sends no reply and grants no marketing permission.',
          )
        }}
      </p>
      <p v-if="kind === 'open' || kind === 'link'" class="break-all">{{ selectedLabel }}</p>
      <p v-if="kind === 'open'">
        {{
          tr(
            '只有预算、交期或批次独立时才另开。补规格可关联已有项目。',
            'Start a separate purchase for an independent budget, delivery or batch. Link specifications to an existing purchase.',
          )
        }}
      </p>
      <Form.Item
        name="externalId"
        v-if="kind === 'importChat' && chat"
        :label="tr('本会话已载入的来信', 'Loaded incoming messages')"
      >
        <Select
          v-model:value="draft.externalId"
          show-search
          option-filter-prop="label"
          :options="
            chat.messages.map((m) => ({
              value: m.id,
              label:
                new Date(m.createdAt).toLocaleString() +
                ' · ' +
                (m.content?.slice(0, 48) || '') +
                ' · ' +
                m.id.slice(0, 8),
            }))
          "
        />
        <p>
          {{ tr('按原消息编号登记，不自动回复。', 'Records the original message ID without sending a reply.') }}
        </p>
      </Form.Item>
      <template v-if="recording">
        <p>
          {{
            tr(
              '人工登记仅供核对，不代表渠道实收或正式业绩。请勿填写私人号码或上传附件。',
              'Manual records do not establish receipt or performance. Omit personal numbers and attachments.',
            )
          }}
        </p>
        <Form.Item name="channel" :label="tr('渠道', 'Channel')">
          <Select
            v-model:value="draft.channel"
            :options="
              Object.entries(channels())
                .filter(([value]) => value !== 'delivery')
                .map(([value, label]) => ({ value, label }))
            "
          />
        </Form.Item>
        <Form.Item name="account" :label="tr('来源账号标识', 'Account reference')"
          ><Input v-model:value="draft.account" :maxlength="120"
        /></Form.Item>
        <Form.Item name="externalId" :label="tr('原始记录编号', 'Original record ID')"
          ><Input v-model:value="draft.externalId" :maxlength="120"
        /></Form.Item>
        <Form.Item name="revision" :label="tr('修订号', 'Revision')"
          ><Input v-model:value="draft.revision" :maxlength="10"
        /></Form.Item>
        <Form.Item name="summary" :label="tr('来询摘要', 'Inquiry summary')"
          ><Input.TextArea v-model:value="draft.summary" :maxlength="500"
        /></Form.Item>
      </template>
      <template v-if="editing">
        <Form.Item name="title" :label="tr('采购名称', 'Project title')"
          ><Input v-model:value="draft.title" :maxlength="120"
        /></Form.Item>
        <Form.Item name="products" :label="tr('产品（每行一项）', 'Products (one per line)')"
          ><Input.TextArea v-model:value="draft.products"
        /></Form.Item>
        <Form.Item
          name="participants"
          :label="tr('参与人岗位、任职说明（每行一项）', 'Participant roles and affiliations (one per line)')"
          ><Input.TextArea v-model:value="draft.participants"
        /></Form.Item>
      </template>
      <Form.Item name="ownerMembershipId" v-if="kind === 'assign'" :label="tr('新负责人', 'New owner')">
        <Select
          v-model:value="draft.ownerMembershipId"
          show-search
          option-filter-prop="label"
          :options="
            data.members
              .filter((m) => m.id !== project?.ownerMembershipId)
              .map((m) => ({ value: m.id, label: m.name + ' · ' + m.id.slice(0, 8) }))
          "
        />
      </Form.Item>
      <template v-if="kind === 'confirm'">
        <p v-if="project?.buyerId">
          {{
            tr(
              '复核时保留当前买家。若要更换，请先撤销买家确认。',
              'Review keeps the existing buyer. Revoke confirmation first to change buyers.',
            )
          }}
        </p>
        <Form.Item name="buyerId" :label="tr('复用已核实的采购主体', 'Reuse verified buyer')">
          <Select
            v-model:value="draft.buyerId"
            :disabled="!!project?.buyerId"
            show-search
            option-filter-prop="label"
            :options="[
              { value: '', label: tr('新主体或所关联的企业', 'New or linked company') },
              ...Array.from(buyers, ([value, name]) => ({ value, label: name + ' · ' + value })),
            ]"
          />
        </Form.Item>
        <Form.Item name="buyerName" v-if="!draft.buyerId" :label="tr('采购企业全名', 'Buyer legal name')"
          ><Input v-model:value="draft.buyerName" :maxlength="120"
        /></Form.Item>
      </template>
      <p v-if="kind === 'outcome'">
        {{
          tr(
            '登记已发生的结果，不会向客户发送报价。',
            'This records an existing outcome. It does not send a quote.',
          )
        }}
      </p>
      <Form.Item name="outcome" v-if="kind === 'outcome'" :label="tr('结果', 'Outcome')">
        <Select
          v-model:value="draft.outcome"
          :options="['quote', 'won', 'lost'].map((value) => ({ value, label: label(value) }))"
        />
      </Form.Item>
      <template v-if="won">
        <Form.Item name="transactionRef" :label="tr('交易凭据编号', 'Transaction reference')"
          ><Input v-model:value="draft.transactionRef" :maxlength="120"
        /></Form.Item>
        <Form.Item name="amount" :label="tr('成交金额', 'Amount')"
          ><Input v-model:value="draft.amount" inputmode="decimal"
        /></Form.Item>
        <Form.Item name="currency" :label="tr('币种', 'Currency')"
          ><Input v-model:value="draft.currency" :maxlength="3" placeholder="EUR"
        /></Form.Item>
      </template>
      <Form.Item
        name="occurredAt"
        v-if="recording || kind === 'outcome'"
        :label="tr('发生时间（当地）', 'Occurred at (local)')"
      >
        <Input v-model:value="draft.occurredAt" type="datetime-local" step="0.001" />
      </Form.Item>
      <Form.Item
        name="sourceId"
        v-if="kind === 'outcome' || kind === 'unlink'"
        :label="kind === 'unlink' ? label(kind) : tr('直接促成询价的来源', 'Direct inquiry source')"
      >
        <Select
          v-model:value="draft.sourceId"
          show-search
          option-filter-prop="label"
          :options="[
            ...(kind === 'outcome'
              ? [{ value: '', label: tr('沿用既有归因，无则未知', 'Keep prior attribution or unknown') }]
              : []),
            ...(kind === 'unlink' ? related : directSources).map((s) => ({ value: s.id, label: sourceLabel(s) })),
          ]"
        />
      </Form.Item>
      <Form.Item
        name="evidence"
        v-if="needsProof"
        :label="
          kind === 'accept'
            ? tr('实际询价依据（交付本身不算询价）', 'Inquiry evidence (delivery alone is insufficient)')
            : tr('核实依据', 'Evidence')
        "
      >
        <Input.TextArea v-model:value="draft.evidence" :maxlength="500" />
      </Form.Item>
      <Form.Item name="nextStep" v-if="editing || kind === 'accept'" :label="tr('下一步', 'Next step')"
        ><Input.TextArea v-model:value="draft.nextStep" :maxlength="500"
      /></Form.Item>
      <Form.Item name="reason" v-if="needsReason" :label="tr('更正原因', 'Reason')"
        ><Input.TextArea v-model:value="draft.reason" :maxlength="500"
      /></Form.Item>
      <p v-if="issue" role="status">{{ issue }}</p>
      <ErrorNotice v-if="error" v-bind="error" />
      <Button v-if="stale" @click="emit('refresh')">{{
        tr('放弃本次输入并刷新', 'Discard this draft and refresh')
      }}</Button>
    </Form>
  </Modal>
</template>
