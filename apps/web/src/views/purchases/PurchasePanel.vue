<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Button, Collapse, Drawer, Select, Skeleton, Space, Tag } from 'ant-design-vue';
import { formatDateTime } from '@gain-saas/shared';

import { AUTH_SESSION_CHANGING_KEY } from '#/api/core/auth';
import ErrorNotice from '#/components/error-notice.vue';
import { failureText } from '#/api/gainos';
import { purchases, type Project, type PurchaseData } from '#/api/purchases';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import { feedback } from '#/feedback';
import ChatSource from './ChatSource.vue';
import { discoverySourceNote, discoverySourceShort, label, sourceLabel, sourceSummary, tr } from './labels';
import { canEdit, canReport, nextStep, purchaseHistory } from './rules';
import PurchaseAction from './PurchaseAction.vue';
import PurchaseHandovers from './PurchaseHandovers.vue';

const props = defineProps<{
  initiallyOpen?: boolean;
  leadId?: string;
  conversationId?: string;
  buttonSize?: 'large' | 'middle' | 'small';
  chat?: { conversationId: string; messages: { id: string; createdAt: string; content: string | null }[] };
}>();
const emit = defineEmits<{ legacy: [allowed: boolean]; updated: [] }>();
const compact = !!props.leadId || !!props.conversationId;
const visible = ref(!compact || !!props.initiallyOpen);
const data = ref<PurchaseData>();
const error = ref<ReturnType<typeof failureText>>();
const loading = ref(false);
const sessionChanged = ref(false);
const action = ref('');
const origin = ref<string>();
const selection = ref<string>();
// Earlier pages remain searchable, but only the current read can provide project details.
const currentProjectIds = ref(new Set<string>());
const project = computed(() => data.value?.projects.find((row) =>
  row.id === selection.value && currentProjectIds.value.has(row.id),
));
const summary = computed(() => data.value?.report.totals ?? data.value?.report);
const history = computed(() => project.value && purchaseHistory(project.value));
const active = computed(() => data.value?.mode === 'active');
const editable = computed(() => !!data.value && !!project.value && canEdit(data.value, project.value));
const related = computed(() => data.value?.sources.filter((s) => project.value?.sourceIds.includes(s.id)) ?? []);
const hasInquiry = computed(() => related.value.some((s) => s.kind !== 'delivery'));
const attribution = computed(() => data.value?.report.rows?.find((row) => row.projectId === project.value?.id));
const selectedSource = computed(() => data.value?.sources.find((s) => origin.value === 'source:' + s.id));
const delivery = computed(() => data.value?.deliveries.find((d) => origin.value === 'delivery:' + d.id));
const linked = computed(
  () =>
    !!project.value &&
    (project.value.sourceIds.includes(selectedSource.value?.id ?? '') ||
      project.value.deliveryIds.includes(delivery.value?.id ?? '')),
);
function ownerLabel(row: Project) {
  if (row.needsHandover || (row.ownerMembershipId && !data.value?.members.some((m) => m.id === row.ownerMembershipId))) {
    return [row.formerOwnerName || tr('原负责人', 'Former owner'), tr('待交接', 'Handover pending')].join(' · ');
  }
  return data.value?.members.find((m) => m.id === row.ownerMembershipId)?.name || tr('待领取', 'Unclaimed');
}
const projectOptions = computed(
  () =>
    data.value?.projects
      .map((row) => {
        const direct =
          !!props.leadId && (row.directLead ?? data.value?.deliveries.some((d) => row.deliveryIds.includes(d.id)));
        const here = !!props.leadId && (direct || !!row.relatedLead);
        const inThread = !!props.conversationId && !!row.relatedConversation;
        const relation = direct
          ? tr('本线索直接交付', 'Direct delivery from this lead')
          : here
            ? tr('同一买家的其他采购', 'Same buyer, separate purchase')
            : inThread
              ? tr('本会话关联', 'Linked to this conversation')
              : '';
        return {
          value: row.id,
          label: [
            relation,
            row.title,
            row.buyerName,
            label(row.state),
            ownerLabel(row),
            row.id.slice(0, 8),
          ]
            .filter(Boolean)
            .join(' · '),
          here,
          relation,
          inThread,
          row,
        };
      })
      .sort((a, b) => Number(b.here || b.inThread) - Number(a.here || a.inThread)) ?? [],
);
const linkedBadgeCount = computed(() => {
  if (props.leadId) return projectOptions.value.filter((p) => p.here).length;
  if (props.conversationId) return projectOptions.value.filter((p) => p.inThread).length;
  return 0;
});
const overview = computed(() =>
  projectOptions.value
    .filter((p) =>
      props.leadId
        ? p.here
        : !props.conversationId ||
          (selectedSource.value ? selectedSource.value.projectIds.includes(p.value) : p.inThread),
    )
    .slice(0, 4),
);
const origins = computed(() => [
  ...(data.value?.deliveries
    .filter((d) => !project.value || !d.sellerCompanyId || d.sellerCompanyId === project.value.sellerCompanyId)
    .map((d) => ({
      value: 'delivery:' + d.id,
      label: [tr('交付', 'Delivery'), d.companyName, discoverySourceShort(d.discoverySource), d.id.slice(0, 8)]
        .filter(Boolean)
        .join(' · '),
    })) ?? []),
  ...(data.value?.sources
    .filter((s) => s.kind !== 'delivery' && (!project.value || s.sellerCompanyId === project.value.sellerCompanyId))
    .map((s) => ({
      value: 'source:' + s.id,
      label: [
        props.conversationId && s.threadId === props.conversationId ? tr('本会话', 'This conversation') : '',
        s.projectIds.length ? tr('已关联', 'Linked') : tr('待归单', 'Unassigned'),
        sourceLabel(s),
        sourceSummary(s).slice(0, 40),
      ]
        .filter(Boolean)
        .join(' · '),
    })) ?? []),
]);
const originLabel = computed(() => origins.value.find((row) => row.value === origin.value)?.label);
watch(selection, (id) => {
  if (!originLabel.value) origin.value = undefined;
  if (id && !project.value && !loading.value) void load('focus');
});
function sourceName(id?: string | null) {
  const source = data.value?.sources.find((s) => s.id === id);
  return source ? sourceLabel(source) : id || tr('未知', 'Unknown');
}
function eventText(detail: Record<string, unknown>) {
  const {
    title,
    buyerName,
    evidence,
    reason,
    nextStep,
    amount,
    currency,
    transactionRef,
    sourceId,
    ownerMembershipId,
    eventId,
    previousOwnerId,
    previousBuyerId,
    products,
    participants,
  } = detail;
  return [
    title,
    buyerName,
    evidence,
    reason,
    nextStep,
    amount,
    currency,
    transactionRef,
    Array.isArray(products) && products.join(' / '),
    Array.isArray(participants) && participants.join(' / '),
    previousBuyerId,
    typeof previousOwnerId === 'string' &&
      (data.value?.members.find((m) => m.id === previousOwnerId)?.name ?? previousOwnerId) + ' →',
    typeof sourceId === 'string' && sourceName(sourceId),
    data.value?.members.find((m) => m.id === ownerMembershipId)?.name ?? ownerMembershipId,
    eventId,
  ]
    .filter((item) => typeof item === 'string' && item)
    .join(' · ');
}
function mergeRows<T extends { id: string }>(old: T[], incoming: T[]) {
  return Array.from(new Map([...old, ...incoming].map((row) => [row.id, row])).values());
}
type Load = 'refresh' | 'projects' | 'sources' | 'focus';

function clearChoices() {
  selection.value = undefined;
  origin.value = undefined;
  action.value = '';
}

async function load(page: Load = 'refresh') {
  if (sessionChanged.value) {
    window.location.reload();
    return;
  }
  if (loading.value || action.value) return;
  loading.value = true;
  error.value = undefined;
  emit('legacy', false);
  try {
    const previous = data.value;
    const source = selectedSource.value;
    const rows = await purchases.read({
      leadId: props.leadId,
      conversationId: props.conversationId,
      cursor: page === 'projects' ? (previous?.nextCursor ?? undefined) : undefined,
      sourceBefore: page === 'sources' ? (previous?.nextSourceCursor ?? undefined) : undefined,
      focusId: selection.value,
      focusSourceId: page !== 'refresh' && source?.origin === 'mail' && source.threadId ? source.id : undefined,
    });
    if (sessionChanged.value) return;
    const sameScope =
      previous &&
      previous.membershipId === rows.membershipId &&
      previous.sellerCompanyId === rows.sellerCompanyId &&
      previous.canManage === rows.canManage &&
      previous.mode === rows.mode;
    if (previous && !sameScope) clearChoices();
    currentProjectIds.value = new Set(rows.projects.map((row) => row.id));
    if (page !== 'refresh' && previous && sameScope) {
      // Never carry over source references from earlier timelines or attribution rows.
      const choices = previous.projects
        .filter((row) => row.id !== selection.value || currentProjectIds.value.has(row.id))
        .map((row) => currentProjectIds.value.has(row.id)
          ? row
          : { ...row, nextStep: nextStep(row), events: [], sourceIds: [], currentOutcomeId: null });
      rows.projects = mergeRows(choices, rows.projects);
      if (page !== 'projects') rows.nextCursor = previous.nextCursor;
      // Thread permissions can change without a workspace or role change. Keep the
      // new source cursor too, so project navigation cannot skip older mail.
      const currentSourceIds = new Set(rows.sources.map((item) => item.id));
      rows.sources = mergeRows(
        previous.sources.filter((item) => item.origin !== 'mail' || !item.threadId || currentSourceIds.has(item.id)),
        rows.sources,
      );
    }
    data.value = rows;
    if (!originLabel.value)
      origin.value =
        !previous && props.leadId && rows.deliveries.length === 1
          ? 'delivery:' + rows.deliveries[0]!.id
          : undefined;
    if (!project.value) selection.value = undefined;
    emit('legacy', rows.mode === 'legacy');
  } catch (cause) {
    clearChoices();
    data.value = undefined;
    error.value = failureText(cause);
  } finally {
    loading.value = false;
  }
}
async function saved(result: { projectId: string | null; sourceId: string | null }) {
  const kind = action.value;
  action.value = '';
  feedback.message.success(tr('已保存，未向客户发送消息。', 'Saved. No message was sent to the buyer.'));
  if (kind === 'unlink' || kind === 'revoke') origin.value = undefined;
  if (result.projectId) selection.value = result.projectId;
  if (result.sourceId && !result.projectId) origin.value = 'source:' + result.sourceId;
  await load();
  emit('updated');
}
defineExpose({ load });
function invalidateSession(event: StorageEvent) {
  if (event.key !== AUTH_SESSION_CHANGING_KEY) return;
  sessionChanged.value = true;
  data.value = undefined;
  clearChoices();
  emit('legacy', false);
}
onMounted(() => {
  window.addEventListener('storage', invalidateSession);
  void load();
});
onBeforeUnmount(() => window.removeEventListener('storage', invalidateSession));
</script>

<template>
  <Button
    v-if="compact"
    :size="buttonSize"
    data-gs="open-purchases"
    @click="
      visible = true;
      load();
    "
  >
    {{ tr('采购项目', 'Purchases') }}{{ linkedBadgeCount > 0 ? ' · ' + linkedBadgeCount : '' }}
  </Button>
  <component
    :is="compact ? Drawer : GsCard"
    v-bind="compact ? { open: visible, width: 720, maskClosable: !action } : {}"
    :title="tr('采购项目', 'Purchase projects')"
    @close="visible = false"
  >
    <template #extra
      ><Button :loading="loading" @click="load()">{{ tr('刷新', 'Refresh') }}</Button></template
    >
    <div class="grid min-w-0 gap-4 break-words" data-gs="purchase-panel">
      <p v-if="sessionChanged" role="alert">{{ tr('登录信息已变化，请刷新页面。', 'Your session changed. Refresh the page.') }}</p>
      <Skeleton v-else-if="loading" active />
      <ErrorNotice v-else-if="error" v-bind="error" />
      <template v-else-if="data">
        <Space wrap>
          <Tag>{{ label(data.mode) }}</Tag>
          <Button
            v-if="active && chat && !project?.needsHandover"
            type="primary"
            :disabled="!chat.messages.length"
            @click="action = 'importChat'"
            >{{ label('importChat') }}</Button
          >
          <Button v-if="active && !project?.needsHandover" :type="chat ? 'default' : 'primary'" @click="action = 'intake'">{{
            label('intake')
          }}</Button>
          <Button
            v-if="!compact && data.canManage"
            :disabled="!active && !data.sellerCompanyId"
            @click="action = 'mode'"
          >
            {{ active ? tr('暂停写入', 'Pause writes') : tr('启用采购项目', 'Enable purchases') }}
          </Button>
          <span v-if="!active && !data.sellerCompanyId && data.canManage">{{
            tr('请先完成卖家建档。', 'Set up the seller first.')
          }}</span>
        </Space>
        <p v-if="active">
          {{
            tr(
              '这里只记录采购进展。保存不会发送报价、邮件或聊天消息。',
              'This records progress only. Saving does not send a quote, email or chat message.',
            )
          }}
        </p>
        <PurchaseHandovers
          v-if="active && !compact"
          :can-manage="data.canManage"
          @refresh="load()"
        />
        <template v-if="data.mode !== 'legacy'">
          <div class="grid min-w-0 gap-2">
            <strong>{{ tr('来源与交付', 'Sources and deliveries') }}</strong>
            <Select
              v-model:value="origin"
              allow-clear
              show-search
              option-filter-prop="label"
              :options="origins"
              :aria-label="tr('选择来源', 'Choose source')"
              :placeholder="tr('选择一条来源或交付', 'Choose a source or delivery')"
            />
            <Button v-if="data.nextSourceCursor" data-gs="load-more-purchase-sources" @click="load('sources')">
              {{ tr('加载更早来源', 'Load older sources') }}
            </Button>
            <template v-if="selectedSource">
              <div>
                {{ formatDateTime(selectedSource.occurredAt) }} · {{ sourceSummary(selectedSource)
                }}<ChatSource :key="selectedSource.id" :source="selectedSource" />
              </div>
              <Space wrap>
                <span>{{ tr('已关联项目', 'Linked projects') }} · {{ selectedSource.projectIds.length }}</span>
                <Button v-for="id in selectedSource.projectIds" :key="id" @click="selection = id">
                  {{ data.projects.find((p) => p.id === id)?.title.slice(0, 24) || tr('查看项目', 'View project') }}
                  · {{ id.slice(0, 8) }}
                </Button>
              </Space>
            </template>
            <div v-if="delivery" class="grid gap-1" data-gs="delivery-discovery-source">
              <Space wrap>
                <span>{{ tr('发现来源', 'Discovery source') }}</span>
                <Tag
                  :color="
                    delivery.discoverySource?.status === 'recorded'
                      ? 'green'
                      : delivery.discoverySource?.reason === 'unverified'
                        ? 'orange'
                        : undefined
                  "
                >
                  {{ discoverySourceShort(delivery.discoverySource) }}
                </Tag>
                <span>
                  {{ tr('计划', 'Plan') }} ·
                  {{
                    delivery.planStatus === 'pending_upstream'
                      ? tr('等待上游资料', 'Waiting for upstream data')
                      : delivery.planStatus || tr('待核对', 'Unverified')
                  }}
                </span>
              </Space>
              <p>{{ discoverySourceNote(delivery.discoverySource) }}</p>
              <p>{{ tr('线索交付不能当作实际询价。', 'A delivery is not an inquiry.') }}</p>
            </div>
            <Space v-if="active && originLabel" wrap>
              <Button @click="action = 'open'">{{ label('open') }}</Button>
              <Button v-if="editable && !linked" @click="action = 'link'">{{
                tr('关联到下方项目', 'Link to selected project')
              }}</Button>
            </Space>
          </div>
          <div class="grid min-w-0 gap-2">
            <strong>{{ tr('工作空间内的采购', 'Workspace purchases') }}</strong>
            <Select
              v-model:value="selection"
              show-search
              allow-clear
              option-filter-prop="label"
              :options="projectOptions"
              :aria-label="tr('选择采购项目', 'Select project')"
              :placeholder="tr('搜索采购名称、买家或项目编号', 'Find a project by title, buyer or ID')"
            />
            <template v-if="!project">
              <div v-for="item in overview" :key="item.value" class="flex flex-wrap items-center gap-2">
                <Button @click="selection = item.value"
                  >{{ item.row.title.slice(0, 30) }} · {{ item.value.slice(0, 8) }}</Button
                >
                <Tag v-if="item.relation">{{ item.relation }}</Tag>
                <Tag>{{ label(item.row.state) }}</Tag>
                <span>{{ ownerLabel(item.row) }}</span>
                <span>{{ nextStep(item.row) || tr('下一步待补充', 'Next step missing') }}</span>
              </div>
            </template>
            <Button v-if="data.nextCursor" data-gs="load-more-purchase-projects" @click="load('projects')">{{
              tr('加载更多', 'Load more')
            }}</Button>
          </div>
          <template v-if="project && history">
            <strong>{{ projectOptions.find((p) => p.value === selection)?.relation }}</strong>
            <p v-if="project.state === 'review' && project.buyerId">
              {{
                tr(
                  '来源已变更。请先核对买家和有效询价，再重新接手。',
                  'Sources changed. Review the buyer and valid inquiries before accepting again.',
                )
              }}
            </p>
            <p v-else-if="history.revokedAt >= 0 && !history.accepted">
              {{
                project.buyerId
                  ? tr(
                      '请核对来源并重新接手。先前的报价和结果只保留在历史中。',
                      'Review sources and accept again. Previous quotes and outcomes remain in history only.',
                    )
                  : tr(
                      '买家确认已撤销。先核对来源，再确认采购企业并重新接手。',
                      'Buyer confirmation revoked. Review sources, confirm the buyer and accept again.',
                    )
              }}
            </p>
            <p v-if="!related.length">{{ tr('请先关联有效来源。', 'Link a valid source first.') }}</p>
            <div class="grid gap-2">
              <Space wrap
                ><Tag>{{ label(project.state) }}</Tag
                ><strong>{{ project.title }}</strong
                >{{ project.buyerName || tr('买家待确认', 'Buyer unconfirmed') }}</Space
              >
              <small
                >{{ project.id }} · v{{ project.version
                }}<span v-if="project.buyerId">
                  · {{ tr('买家编号', 'Buyer ID') }} {{ project.buyerId }}</span
                ></small
              >
              <span>{{ project.needsHandover ? tr('原负责人', 'Former owner') : tr('负责人', 'Owner') }} · {{ ownerLabel(project) }}</span>
              <RouterLink v-if="compact && project.needsHandover" to="/opportunities">
                {{ tr('查看采购项目交接', 'Review purchase handovers') }}
              </RouterLink>
              <span
                >{{ tr('产品', 'Products') }} · {{ project.products.join(' / ') || tr('待定', 'Pending') }}</span
              >
              <span>{{ tr('参与人', 'Participants') }} · {{ project.participants.join(' / ') || '—' }}</span>
              <span>{{ tr('下一步', 'Next step') }} · {{ nextStep(project) || tr('待补充', 'Missing') }}</span>
            </div>
            <p v-if="project.needsHandover">
              {{ tr('请先完成交接，再更新此项目。', 'Complete the handover before updating this project.') }}
            </p>
            <p v-else-if="active && project.ownerMembershipId && !editable">
              {{
                tr('仅负责人或管理员可更改此项目。', 'Only the owner or an administrator can edit this project.')
              }}
            </p>
            <Space v-if="active" wrap>
              <Button
                v-if="project.needsHandover === false && project.ownerMembershipId === null"
                @click="action = 'claim'"
                >{{ label('claim') }}</Button
              >
              <Button
                v-if="data.canManage && project.needsHandover === false &&
                  (!project.ownerMembershipId || data.members.some((m) => m.id === project?.ownerMembershipId))"
                @click="action = 'assign'"
              >{{ label('assign') }}</Button>
              <template v-if="editable">
                <Button @click="action = 'edit'">{{ label('edit') }}</Button>
                <Button
                  v-if="related.length && (!project.buyerId || project.state === 'review')"
                  @click="action = 'confirm'"
                  >{{ label('confirm') }}</Button
                >
                <Button
                  v-if="project.buyerId && project.state === 'pending'"
                  :disabled="!hasInquiry"
                  @click="action = 'accept'"
                  >{{ label('accept') }}</Button
                >
                <Button v-if="history.accepted && canReport(project)" @click="action = 'outcome'">{{
                  label('outcome')
                }}</Button>
              </template>
            </Space>
            <p v-if="editable && project.state === 'pending' && !hasInquiry">
              {{
                tr(
                  '接手前请先在上方选择并关联实际询价来源。',
                  'Select and link an actual inquiry above before accepting.',
                )
              }}
            </p>
            <div v-for="s in related" :key="s.id">
              <strong>{{ sourceLabel(s) }}</strong> · {{ formatDateTime(s.occurredAt) }}
              <p>{{ sourceSummary(s) }}<ChatSource :source="s" /></p>
              <p v-if="s.origin === 'delivery' || s.kind === 'delivery'" data-gs="project-delivery-discovery-source">
                {{ tr('发现来源', 'Discovery source') }} · {{ discoverySourceShort(s.discoverySource) }} ·
                {{ discoverySourceNote(s.discoverySource) }}
              </p>
            </div>
            <Space v-if="editable" wrap>
              <Button v-if="history.outcome" danger @click="action = 'correct'">{{ label('correct') }}</Button>
              <Button v-if="project.buyerId" danger @click="action = 'revoke'">{{ label('revoke') }}</Button>
              <Button v-if="related.length" danger @click="action = 'unlink'">{{ label('unlink') }}</Button>
            </Space>
            <div v-if="attribution && history.accepted">
              <strong>{{ tr('来源贡献', 'Attribution') }}</strong>
              <p v-if="attribution.disputed">{{ tr('有争议，待复核', 'Disputed, pending review') }}</p>
              <template v-else>
                <p>{{ tr('首次', 'First') }} · {{ sourceName(attribution.firstSourceId) }}</p>
                <p>{{ tr('直接', 'Direct') }} · {{ sourceName(attribution.primarySourceId) }}</p>
                <p>
                  {{ tr('协助', 'Assisted') }} ·
                  {{ attribution.assistSourceIds.map(sourceName).join(' / ') || '—' }}
                </p>
              </template>
            </div>
            <Collapse>
              <Collapse.Panel key="events" :header="tr('项目时间线', 'Project timeline')">
                <div v-for="event in history.events" :key="event.id" class="mb-3">
                  <Tag v-if="event.version < history.revokedAt">{{ tr('撤销前历史', 'Before revocation') }}</Tag>
                  <Tag
                    v-else-if="
                      ['accepted', 'quote', 'won', 'lost'].includes(event.kind) &&
                      (!history.accepted || event.version < history.accepted.version)
                    "
                    >{{ tr('历史记录', 'Past record') }}</Tag
                  >
                  <Tag v-else-if="event.id === history.outcome?.id">{{ tr('当前结果', 'Current outcome') }}</Tag>
                  <Tag v-else-if="event.id === history.accepted?.id">{{
                    tr('本次接手', 'Current acceptance')
                  }}</Tag>
                  <strong>{{ label(event.kind) }}</strong> · v{{ event.version }} ·
                  {{ formatDateTime(event.occurredAt) }}
                  <p>{{ eventText(event.detail) }}</p>
                  <small
                    >{{ tr('登记时间', 'Recorded at') }} · {{ formatDateTime(event.recordedAt) }} ·
                    {{ tr('操作者', 'Actor') }} · {{ event.actorId || '—' }}</small
                  >
                  <p>
                    <small>{{ tr('记录编号', 'Event ID') }} · {{ event.id }}</small>
                  </p>
                </div>
              </Collapse.Panel>
            </Collapse>
          </template>
          <Collapse v-if="leadId && data.legacy.length">
            <Collapse.Panel key="legacy" :header="tr('历史商机（只读）', 'Legacy opportunities (read-only)')">
              <div v-for="item in data.legacy" :key="item.qgoId" class="mb-3">
                <strong>{{ item.title }}</strong> · {{ label(item.state) }}
                <p>{{ tr('商机编号', 'Opportunity ID') }} · {{ item.opportunityId ?? item.qgoId }}</p>
                <p v-if="item.saoId">SAO · {{ item.saoId }} · {{ item.decision ? label(item.decision) : '—' }}</p>
                <div v-for="(entry, i) in item.outcomes" :key="i">
                  {{ label(entry.outcome) }} · {{ formatDateTime(entry.occurredAt) }}
                </div>
              </div>
            </Collapse.Panel>
          </Collapse>
          <Collapse v-if="!compact && summary">
            <Collapse.Panel
              key="report"
              :header="
                data.report.totals
                  ? tr('工作空间自报结果', 'Workspace reported results')
                  : tr('最近加载一页的自报结果', 'Reported results on the last page loaded')
              "
            >
              <Space wrap>
                <span>{{ tr('项目', 'Projects') }} · {{ summary.projects }}</span>
                <span>{{ tr('独立买家', 'Buyers') }} · {{ summary.buyers ?? '—' }}</span>
                <span>{{ label('accepted') }} · {{ summary.accepted }}</span>
                <span>{{ label('quoted') }} · {{ summary.quoted ?? '—' }}</span>
                <span>{{ label('won') }} · {{ summary.won }}</span>
                <span>{{ label('lost') }} · {{ summary.lost }}</span>
                <span>{{ tr('未归因', 'Unattributed') }} · {{ summary.unattributed }}</span>
                <span v-for="(amount, currency) in summary.reportedAmounts" :key="currency"
                  >{{ currency }} {{ amount }}</span
                >
              </Space>
              <p>
                {{ tr('核实赢单', 'Verified wins') }} · {{ summary.verifiedWon ?? '—' }}
                <span v-for="(amount, currency) in summary.amounts" :key="currency">
                  · {{ currency }} {{ amount }}</span
                >
              </p>
              <p v-if="!summary.eligible">{{ tr('未纳入正式学习。', 'Excluded from production learning.') }}</p>
            </Collapse.Panel>
          </Collapse>
        </template>
        <PurchaseAction
          v-if="action"
          :kind="action"
          :data="data"
          :related="related"
          :chat="chat"
          :project="['mode', 'open'].includes(action) ? undefined : project"
          :origin="origin"
          :selected-label="originLabel"
          @close="action = ''"
          @refresh="
            action = '';
            load();
          "
          @saved="saved"
        />
      </template>
    </div>
  </component>
</template>
