<script setup lang="ts">
import { errorFormatter } from '@/utils/api-error';
import { formatDateTime as displayTime } from '@/utils/format';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  Archive,
  CheckCircle2,
  FlaskConical,
  GitBranch,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldOff,
  SlidersHorizontal,
  Users,
  XCircle,
} from '@lucide/vue';
import { computed, reactive, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useSettingsStatus } from './useSettingsStatus';
import {
  archiveOutreachExperiment,
  assignOutreachExperiment,
  createCampaign,
  createCampaignRevision,
  createOutreachExperiment,
  decideCampaignApproval,
  getCampaignDetail,
  listCampaigns,
  listOutreachExperiments,
  listT1Sequences,
  planT1Sequence,
  revokeCampaignAuthorization,
  startOutreachExperiment,
  submitCampaignRevision,
} from '@/api/domains/settings';
import { queryKeys } from '@/api/query-keys';
import { GainosOpticalIcon } from '@/assets/brand';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiDrawer,
  UiInput,
  UiSelect,
  UiTabs,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
import { useSessionStore } from '@/stores/session';

const { t } = useI18n();
const statusLabel = useSettingsStatus();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const isAdmin = computed(() => sessionStore.isAdmin);

const activeSubtab = ref<'sequences' | 'experiments' | 'campaigns'>('sequences');
const subtabItems = computed<TabOption[]>(() => [
  { value: 'sequences', label: t('settings.strategies.subtabs.sequences') },
  { value: 'experiments', label: t('settings.strategies.subtabs.experiments') },
  { value: 'campaigns', label: t('settings.strategies.subtabs.campaigns') },
]);

const formatError = errorFormatter(() => t('common.unknownError'));

const formatDateTime = (raw: unknown) => displayTime(raw, t('settings.common.none'));

// ============================================================================
// 1. 2–4 轮 T1 跟进序列
// ============================================================================

const sequencesQuery = useQuery({
  queryKey: queryKeys.settings.t1Sequences(),
  queryFn: ({ signal }) => listT1Sequences(signal),
  enabled: isAdmin,
  staleTime: 20_000,
});
const sequences = computed(() => sequencesQuery.data.value ?? []);

const roundOptions: SelectOption[] = [
  { value: '2', label: '2' },
  { value: '3', label: '3' },
  { value: '4', label: '4' },
];

const planDialogOpen = ref(false);
const planForm = reactive({
  contactRef: '',
  recipientEmail: '',
  countryCode: 'US',
  rounds: '3',
  companyName: '',
  contactName: '',
  subject: '',
  body: '',
});

const planSequenceMutation = useMutation({
  mutationFn: () =>
    planT1Sequence({
      contactRef: planForm.contactRef.trim(),
      recipientEmail: planForm.recipientEmail.trim(),
      countryCode: planForm.countryCode.trim().toUpperCase(),
      rounds: Number(planForm.rounds) || 3,
      ...(planForm.companyName.trim() ? { companyName: planForm.companyName.trim() } : {}),
      ...(planForm.contactName.trim() ? { contactName: planForm.contactName.trim() } : {}),
      subject: planForm.subject.trim(),
      body: planForm.body.trim(),
    }),
  onSuccess: () => {
    planDialogOpen.value = false;
    planForm.subject = '';
    planForm.body = '';
    toast.success(t('settings.strategies.sequences.plannedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.t1Sequences() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// ============================================================================
// 2. 外联实验 & Holdout
// ============================================================================

const experimentsQuery = useQuery({
  queryKey: queryKeys.settings.experiments(),
  queryFn: ({ signal }) => listOutreachExperiments(signal),
  enabled: isAdmin,
  staleTime: 20_000,
});
const experiments = computed(() => experimentsQuery.data.value ?? []);

const designOptions = computed<SelectOption[]>(() => [
  { value: 'holdout', label: t('settings.strategies.experiments.designs.holdout') },
  { value: 'ab', label: t('settings.strategies.experiments.designs.ab') },
]);
const subjectTypeOptions = computed<SelectOption[]>(() => [
  { value: 'contact', label: t('settings.strategies.experiments.subjectTypes.contact') },
  { value: 'account', label: t('settings.strategies.experiments.subjectTypes.account') },
]);

const expCreateOpen = ref(false);
const expForm = reactive({
  name: '',
  hypothesis: '',
  primaryMetric: 'positive_reply_rate',
  design: 'holdout' as 'holdout' | 'ab',
  holdoutRatio: '0.2',
  campaignId: '',
});

const createExpMutation = useMutation({
  mutationFn: () =>
    createOutreachExperiment({
      name: expForm.name.trim(),
      hypothesis: expForm.hypothesis.trim(),
      primaryMetric: expForm.primaryMetric.trim(),
      design: expForm.design,
      holdoutRatio: Number(expForm.holdoutRatio) || 0.2,
      ...(expForm.campaignId.trim() ? { campaignId: expForm.campaignId.trim() } : {}),
    }),
  onSuccess: () => {
    expCreateOpen.value = false;
    expForm.name = '';
    expForm.hypothesis = '';
    toast.success(t('settings.strategies.experiments.createdToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.experiments() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const startExpMutation = useMutation({
  mutationFn: (id: string) => startOutreachExperiment(id),
  onSuccess: () => {
    toast.success(t('settings.strategies.experiments.startedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.experiments() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const archiveExpOpen = ref(false);
const archiveExpTarget = ref<Record<string, unknown> | null>(null);
const archiveExpMutation = useMutation({
  mutationFn: () => {
    const id = String(archiveExpTarget.value?.id ?? '');
    if (!id) throw new Error('missing experiment');
    return archiveOutreachExperiment(id);
  },
  onSuccess: () => {
    archiveExpOpen.value = false;
    toast.success(t('settings.strategies.experiments.archivedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.experiments() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const assignExpOpen = ref(false);
const assignExpId = ref('');
const assignExpForm = reactive({
  subjectType: 'contact' as 'account' | 'contact',
  subjectRefsText: '',
});

function openAssignExpDialog(id: string) {
  assignExpId.value = id;
  assignExpForm.subjectType = 'contact';
  assignExpForm.subjectRefsText = '';
  assignExpOpen.value = true;
}

const assignExpMutation = useMutation({
  mutationFn: () => {
    const refs = assignExpForm.subjectRefsText
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return assignOutreachExperiment(assignExpId.value, {
      subjectType: assignExpForm.subjectType,
      subjectRefs: refs,
    });
  },
  onSuccess: () => {
    assignExpOpen.value = false;
    toast.success(t('settings.strategies.experiments.assignedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.experiments() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// ============================================================================
// 3. 发信活动 & 修订 / 提交 / 审批决定 / 撤销授权
// ============================================================================

const campaignsQuery = useQuery({
  queryKey: queryKeys.settings.campaigns(),
  queryFn: ({ signal }) => listCampaigns(signal),
  enabled: isAdmin,
  staleTime: 20_000,
});
const campaigns = computed(() => campaignsQuery.data.value ?? []);

const createCampaignOpen = ref(false);
const campaignForm = reactive({
  name: '',
  objective: '',
});

const createCampaignMutation = useMutation({
  mutationFn: () =>
    createCampaign({
      name: campaignForm.name.trim(),
      ...(campaignForm.objective.trim() ? { objective: campaignForm.objective.trim() } : {}),
    }),
  onSuccess: () => {
    createCampaignOpen.value = false;
    campaignForm.name = '';
    campaignForm.objective = '';
    toast.success(t('settings.strategies.campaigns.createdToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.campaigns() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// 活动详情抽屉（UiDrawer）
const detailDrawerOpen = ref(false);
const activeCampaignId = ref<string | null>(null);
const activeCampaignName = ref('');

const campaignDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.settings.campaignDetail(activeCampaignId.value ?? 'none')),
  queryFn: ({ signal }) => getCampaignDetail(activeCampaignId.value!, signal),
  enabled: computed(() => isAdmin.value && Boolean(activeCampaignId.value) && detailDrawerOpen.value),
  staleTime: 10_000,
});

function openCampaignDrawer(c: Record<string, unknown>) {
  activeCampaignId.value = String(c.id ?? '');
  activeCampaignName.value = String(c.name ?? c.id ?? '');
  detailDrawerOpen.value = true;
}

const detailRevisions = computed<Array<Record<string, unknown>>>(() => {
  const list = campaignDetailQuery.data.value?.revisions;
  return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [];
});
const detailApprovals = computed<Array<Record<string, unknown>>>(() => {
  const list = campaignDetailQuery.data.value?.approvals;
  return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [];
});
const detailAuthorizations = computed<Array<Record<string, unknown>>>(() => {
  const list = campaignDetailQuery.data.value?.authorizations;
  return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [];
});

async function refreshActiveCampaign() {
  if (!activeCampaignId.value) return;
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.campaignDetail(activeCampaignId.value) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.campaigns() }),
  ]);
}

// 新建修订版本
const revisionDialogOpen = ref(false);
const revisionForm = reactive({
  summary: '',
  channel: 'email',
  dailyLimit: '50',
  notes: '',
});
const revisionChannelOptions = computed<SelectOption[]>(() => [
  { value: 'email', label: t('settings.compliance.dnc.channels.email') },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'phone', label: t('settings.compliance.dnc.channels.phone') },
]);

const createRevisionMutation = useMutation({
  mutationFn: () => {
    if (!activeCampaignId.value) throw new Error('missing campaign');
    return createCampaignRevision(activeCampaignId.value, {
      plan: {
        summary: revisionForm.summary.trim(),
        channel: revisionForm.channel,
        dailyLimit: Number(revisionForm.dailyLimit) || 50,
        ...(revisionForm.notes.trim() ? { notes: revisionForm.notes.trim() } : {}),
      },
    });
  },
  onSuccess: () => {
    revisionDialogOpen.value = false;
    revisionForm.summary = '';
    revisionForm.notes = '';
    toast.success(t('settings.strategies.campaigns.revisionCreatedToast'));
    void refreshActiveCampaign();
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const submitRevisionMutation = useMutation({
  mutationFn: (revisionId: string) => {
    if (!activeCampaignId.value) throw new Error('missing campaign');
    return submitCampaignRevision(activeCampaignId.value, revisionId);
  },
  onSuccess: () => {
    toast.success(t('settings.strategies.campaigns.revisionSubmittedToast'));
    void refreshActiveCampaign();
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// 审批决策弹窗
const decideDialogOpen = ref(false);
const decideApprovalId = ref('');
const decideAction = ref<'approve' | 'decline'>('approve');
const decideReason = ref('');

function openDecideDialog(approvalId: string, decision: 'approve' | 'decline') {
  decideApprovalId.value = approvalId;
  decideAction.value = decision;
  decideReason.value = '';
  decideDialogOpen.value = true;
}

const decideApprovalMutation = useMutation({
  mutationFn: () => {
    if (!activeCampaignId.value) throw new Error('missing campaign');
    return decideCampaignApproval(activeCampaignId.value, decideApprovalId.value, {
      decision: decideAction.value,
      ...(decideReason.value.trim() ? { reason: decideReason.value.trim() } : {}),
    });
  },
  onSuccess: () => {
    decideDialogOpen.value = false;
    toast.success(t('settings.strategies.campaigns.decidedToast'));
    void refreshActiveCampaign();
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// 撤销发信授权弹窗
const revokeAuthDialogOpen = ref(false);
const revokeAuthId = ref('');
const revokeAuthReason = ref('');

function openRevokeAuthDialog(authId: string) {
  revokeAuthId.value = authId;
  revokeAuthReason.value = '';
  revokeAuthDialogOpen.value = true;
}

const revokeAuthMutation = useMutation({
  mutationFn: () => {
    if (!activeCampaignId.value) throw new Error('missing campaign');
    return revokeCampaignAuthorization(
      activeCampaignId.value,
      revokeAuthId.value,
      revokeAuthReason.value.trim() || undefined,
    );
  },
  onSuccess: () => {
    revokeAuthDialogOpen.value = false;
    toast.success(t('settings.strategies.campaigns.revokedToast'));
    void refreshActiveCampaign();
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});
</script>

<template>
  <div class="space-y-6" data-gs="settings-strategies-tab">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <UiTabs variant="underline" class="min-w-0 max-w-full" v-model="activeSubtab" :items="subtabItems" />
      <UiButton
        variant="ghost"
        size="xs"
        @click="
          sequencesQuery.refetch();
          experimentsQuery.refetch();
          campaignsQuery.refetch();
        "
      >
        <RefreshCw :size="13" />
        {{ t('settings.common.refresh') }}
      </UiButton>
    </div>

    <!-- ================================================================ -->
    <!-- 子区 1：2–4 轮 T1 跟进序列 -->
    <!-- ================================================================ -->
    <section
      v-if="activeSubtab === 'sequences'"
      class="overflow-hidden border-b border-border-subtle"
      data-gs="settings-strategies-sequences"
    >
      <div class="flex flex-col gap-3 border-b border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex items-start gap-3">
          <div class="inline-flex size-7 shrink-0 items-center justify-center">
            <GainosOpticalIcon name="rules" :size="18" />
          </div>
          <div class="space-y-0.5">
            <h2 class="font-display text-base font-semibold text-ink-primary">
              {{ t('settings.strategies.sequences.title') }}
            </h2>
            <p class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.desc') }}</p>
          </div>
        </div>
        <UiButton variant="primary" size="sm" data-gs="settings-plan-sequence-btn" @click="planDialogOpen = true">
          <Plus :size="14" />
          {{ t('settings.strategies.sequences.planBtn') }}
        </UiButton>
      </div>

      <div v-if="sequencesQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
        {{ t('settings.common.loading') }}
      </div>
      <div v-else-if="sequences.length === 0" class="p-10 text-center">
        <div class="mx-auto inline-flex size-12 items-center justify-center rounded-xl border border-brand-border bg-brand-tint">
          <GainosOpticalIcon name="rules" :size="24" />
        </div>
        <h3 class="mt-3 font-display text-sm font-semibold text-ink-primary">
          {{ t('settings.strategies.sequences.emptyTitle') }}
        </h3>
        <p class="mx-auto mt-1 max-w-md text-xs text-ink-secondary">
          {{ t('settings.strategies.sequences.emptyDesc') }}
        </p>
        <UiButton class="mt-4" variant="primary" size="sm" @click="planDialogOpen = true">
          <Plus :size="14" />
          {{ t('settings.strategies.sequences.planBtn') }}
        </UiButton>
      </div>
      <div v-else class="divide-y divide-border-subtle">
        <article
          v-for="(seq, idx) in sequences"
          :key="String(seq.id ?? seq.sequenceId ?? idx)"
          class="flex flex-col gap-2 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
          data-gs="settings-sequence-row"
        >
          <div class="space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <p class="text-sm font-semibold text-ink-primary">
                {{ String(seq.subject ?? seq.companyName ?? seq.recipientEmail ?? t('settings.strategies.subtabs.sequences')) }}
              </p>
              <UiBadge tone="info">
                {{ t('settings.strategies.sequences.roundsBadge', { count: Number(seq.rounds ?? seq.totalRounds ?? 3) }) }}
              </UiBadge>
              <UiBadge tone="neutral">{{ String(seq.countryCode ?? '—') }}</UiBadge>
            </div>
            <p class="text-xs text-ink-muted">
              {{ String(seq.recipientEmail ?? '—') }} · {{ formatDateTime(String(seq.createdAt ?? seq.startAt ?? '')) }}
            </p>
          </div>
          <UiBadge :tone="String(seq.status ?? '').toLowerCase() === 'active' ? 'success' : 'neutral'" dot>
            {{ statusLabel(seq.status ?? 'PLANNED') }}
          </UiBadge>
        </article>
      </div>
    </section>

    <!-- ================================================================ -->
    <!-- 子区 2：外联实验 & Holdout -->
    <!-- ================================================================ -->
    <section
      v-else-if="activeSubtab === 'experiments'"
      class="overflow-hidden border-b border-border-subtle"
      data-gs="settings-strategies-experiments"
    >
      <div class="flex flex-col gap-3 border-b border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex items-start gap-3">
          <div class="inline-flex size-7 shrink-0 items-center justify-center text-brand-ink">
            <FlaskConical :size="18" />
          </div>
          <div class="space-y-0.5">
            <h2 class="font-display text-base font-semibold text-ink-primary">
              {{ t('settings.strategies.experiments.title') }}
            </h2>
            <p class="text-xs text-ink-secondary">{{ t('settings.strategies.experiments.desc') }}</p>
          </div>
        </div>
        <UiButton variant="primary" size="sm" data-gs="settings-create-experiment-btn" @click="expCreateOpen = true">
          <Plus :size="14" />
          {{ t('settings.strategies.experiments.createBtn') }}
        </UiButton>
      </div>

      <div v-if="experimentsQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
        {{ t('settings.common.loading') }}
      </div>
      <div v-else-if="experiments.length === 0" class="p-10 text-center">
        <h3 class="font-display text-sm font-semibold text-ink-primary">
          {{ t('settings.strategies.experiments.emptyTitle') }}
        </h3>
        <p class="mx-auto mt-1 max-w-md text-xs text-ink-secondary">
          {{ t('settings.strategies.experiments.emptyDesc') }}
        </p>
        <UiButton class="mt-4" variant="primary" size="sm" @click="expCreateOpen = true">
          <Plus :size="14" />
          {{ t('settings.strategies.experiments.createBtn') }}
        </UiButton>
      </div>
      <div v-else class="divide-y divide-border-subtle">
        <article
          v-for="(exp, idx) in experiments"
          :key="String(exp.id ?? idx)"
          class="flex flex-col gap-3 px-5 py-4 lg:flex-row lg:items-center lg:justify-between"
          data-gs="settings-experiment-row"
        >
          <div class="space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <p class="text-sm font-semibold text-ink-primary">{{ String(exp.name ?? '—') }}</p>
              <UiBadge
                :tone="
                  String(exp.status ?? exp.state ?? '').toUpperCase() === 'RUNNING'
                    ? 'success'
                    : String(exp.status ?? exp.state ?? '').toUpperCase() === 'ARCHIVED'
                      ? 'neutral'
                      : 'warning'
                "
                dot
              >
                {{ statusLabel(exp.status ?? exp.state ?? 'DRAFT') }}
              </UiBadge>
              <UiBadge tone="info">{{ designOptions.find(option => option.value === String(exp.design).toLowerCase())?.label ?? t('settings.common.none') }}</UiBadge>
              <UiBadge tone="neutral">{{ String(exp.primaryMetric ?? '—') }}</UiBadge>
            </div>
            <p class="text-xs text-ink-secondary">{{ String(exp.hypothesis ?? '—') }}</p>
          </div>

          <div class="flex shrink-0 flex-wrap items-center gap-1.5">
            <UiButton
              v-if="String(exp.status ?? exp.state ?? '').toUpperCase() === 'DRAFT'"
              variant="emerald"
              size="xs"
              :loading="startExpMutation.isPending.value"
              @click="startExpMutation.mutate(String(exp.id))"
            >
              <Play :size="12" />
              {{ t('settings.strategies.experiments.startBtn') }}
            </UiButton>
            <UiButton
              v-if="String(exp.status ?? exp.state ?? '').toUpperCase() !== 'ARCHIVED'"
              variant="outline"
              size="xs"
              @click="openAssignExpDialog(String(exp.id))"
            >
              <Users :size="12" />
              {{ t('settings.strategies.experiments.assignBtn') }}
            </UiButton>
            <UiButton
              v-if="String(exp.status ?? exp.state ?? '').toUpperCase() !== 'ARCHIVED'"
              variant="outline"
              size="xs"
              @click="
                archiveExpTarget = exp;
                archiveExpOpen = true;
              "
            >
              <Archive :size="12" />
              {{ t('settings.strategies.experiments.archiveBtn') }}
            </UiButton>
          </div>
        </article>
      </div>
    </section>

    <!-- ================================================================ -->
    <!-- 子区 3：发信活动策略与审批流 -->
    <!-- ================================================================ -->
    <section
      v-else
      class="overflow-hidden border-b border-border-subtle"
      data-gs="settings-strategies-campaigns"
    >
      <div class="flex flex-col gap-3 border-b border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex items-start gap-3">
          <div class="inline-flex size-7 shrink-0 items-center justify-center text-brand-ink">
            <SlidersHorizontal :size="18" />
          </div>
          <div class="space-y-0.5">
            <h2 class="font-display text-base font-semibold text-ink-primary">
              {{ t('settings.strategies.campaigns.title') }}
            </h2>
            <p class="text-xs text-ink-secondary">{{ t('settings.strategies.campaigns.desc') }}</p>
          </div>
        </div>
        <UiButton variant="primary" size="sm" data-gs="settings-create-campaign-btn" @click="createCampaignOpen = true">
          <Plus :size="14" />
          {{ t('settings.strategies.campaigns.createBtn') }}
        </UiButton>
      </div>

      <div v-if="campaignsQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
        {{ t('settings.common.loading') }}
      </div>
      <div v-else-if="campaigns.length === 0" class="p-10 text-center">
        <h3 class="font-display text-sm font-semibold text-ink-primary">
          {{ t('settings.strategies.campaigns.emptyTitle') }}
        </h3>
        <p class="mx-auto mt-1 max-w-md text-xs text-ink-secondary">
          {{ t('settings.strategies.campaigns.emptyDesc') }}
        </p>
        <UiButton class="mt-4" variant="primary" size="sm" @click="createCampaignOpen = true">
          <Plus :size="14" />
          {{ t('settings.strategies.campaigns.createBtn') }}
        </UiButton>
      </div>
      <div v-else class="divide-y divide-border-subtle">
        <article
          v-for="(camp, idx) in campaigns"
          :key="String(camp.id ?? idx)"
          class="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
          data-gs="settings-campaign-row"
        >
          <div class="space-y-1">
            <div class="flex flex-wrap items-center gap-2">
              <p class="text-sm font-semibold text-ink-primary">{{ String(camp.name ?? '—') }}</p>
              <UiBadge tone="info">{{ statusLabel(camp.state ?? camp.status ?? 'ACTIVE') }}</UiBadge>
            </div>
            <p class="text-xs text-ink-secondary">
              {{ String(camp.objective ?? t('settings.common.none')) }} ·
              {{ formatDateTime(String(camp.updatedAt ?? camp.createdAt ?? '')) }}
            </p>
          </div>
          <UiButton variant="outline" size="xs" @click="openCampaignDrawer(camp)">
            <GitBranch :size="13" />
            {{ t('settings.strategies.campaigns.openDetailBtn') }}
          </UiButton>
        </article>
      </div>
    </section>

    <!-- ================================================================ -->
    <!-- 发信活动详情控制面抽屉（UiDrawer） -->
    <!-- ================================================================ -->
    <UiDrawer
      v-model:open="detailDrawerOpen"
      size="lg"
      :title="t('settings.strategies.campaigns.drawerTitle', { name: activeCampaignName })"
      :description="t('settings.strategies.campaigns.drawerDesc')"
    >
      <div v-if="campaignDetailQuery.isPending.value" class="py-10 text-center text-sm text-ink-muted">
        {{ t('settings.common.loading') }}
      </div>
      <div v-else class="space-y-6">
        <!-- 1. 修订版本 -->
        <section class="space-y-3">
          <div class="flex items-center justify-between gap-2">
            <h3 class="font-display text-sm font-semibold text-ink-primary">
              {{ t('settings.strategies.campaigns.revisionsTitle') }}
            </h3>
            <UiButton variant="primary" size="xs" @click="revisionDialogOpen = true">
              <Plus :size="12" />
              {{ t('settings.strategies.campaigns.newRevisionBtn') }}
            </UiButton>
          </div>

          <p v-if="detailRevisions.length === 0" class="rounded-md border border-border-subtle bg-shell/60 p-4 text-xs text-ink-muted">
            {{ t('settings.strategies.campaigns.noRevisions') }}
          </p>
          <ul v-else class="gs-clean-list rounded-md border border-border-subtle bg-surface px-3.5 text-xs">
            <li
              v-for="(rev, idx) in detailRevisions"
              :key="String(rev.id ?? idx)"
              class="flex flex-wrap items-center justify-between gap-2 py-3"
            >
              <div class="space-y-0.5">
                <div class="flex items-center gap-2">
                  <span class="font-mono font-semibold text-ink-primary">#{{ rev.revisionNo ?? idx + 1 }}</span>
                  <UiBadge tone="info">{{ statusLabel(rev.state ?? 'DRAFT') }}</UiBadge>
                </div>
                <p class="font-mono text-[11px] text-ink-muted">
                  {{ formatDateTime(String(rev.createdAt ?? '')) }}
                </p>
              </div>
              <UiButton
                v-if="String(rev.state ?? '').toUpperCase() === 'DRAFT'"
                variant="outline"
                size="xs"
                :loading="submitRevisionMutation.isPending.value"
                @click="submitRevisionMutation.mutate(String(rev.id))"
              >
                <Send :size="12" />
                {{ t('settings.strategies.campaigns.submitRevisionBtn') }}
              </UiButton>
            </li>
          </ul>
        </section>

        <!-- 2. 审批请求 -->
        <section class="space-y-3">
          <h3 class="font-display text-sm font-semibold text-ink-primary">
            {{ t('settings.strategies.campaigns.approvalsTitle') }}
          </h3>
          <p v-if="detailApprovals.length === 0" class="rounded-md border border-border-subtle bg-shell/60 p-4 text-xs text-ink-muted">
            {{ t('settings.strategies.campaigns.noApprovals') }}
          </p>
          <ul v-else class="gs-clean-list rounded-md border border-border-subtle bg-surface px-3.5 text-xs">
            <li
              v-for="(ap, idx) in detailApprovals"
              :key="String(ap.id ?? idx)"
              class="flex flex-wrap items-center justify-between gap-2 py-3"
            >
              <div class="space-y-0.5">
                <div class="flex items-center gap-2">
                  <UiBadge :tone="String(ap.state ?? '').toUpperCase() === 'APPROVED' ? 'success' : String(ap.state ?? '').toUpperCase() === 'DECLINED' ? 'danger' : 'warning'">
                    {{ statusLabel(ap.state ?? 'PENDING') }}
                  </UiBadge>
                  <span class="font-mono text-[11px] text-ink-muted">{{ String(ap.id ?? '') }}</span>
                </div>
                <p class="text-[11px] text-ink-muted">
                  {{ formatDateTime(String(ap.decidedAt ?? ap.expiresAt ?? ap.createdAt ?? '')) }}
                </p>
              </div>
              <div v-if="String(ap.state ?? '').toUpperCase() === 'PENDING'" class="flex items-center gap-1.5">
                <UiButton variant="emerald" size="xs" @click="openDecideDialog(String(ap.id), 'approve')">
                  <CheckCircle2 :size="12" />
                  {{ t('settings.strategies.campaigns.approveBtn') }}
                </UiButton>
                <UiButton variant="danger" size="xs" @click="openDecideDialog(String(ap.id), 'decline')">
                  <XCircle :size="12" />
                  {{ t('settings.strategies.campaigns.declineBtn') }}
                </UiButton>
              </div>
            </li>
          </ul>
        </section>

        <!-- 3. 已签发授权 -->
        <section class="space-y-3">
          <h3 class="font-display text-sm font-semibold text-ink-primary">
            {{ t('settings.strategies.campaigns.authorizationsTitle') }}
          </h3>
          <p v-if="detailAuthorizations.length === 0" class="rounded-md border border-border-subtle bg-shell/60 p-4 text-xs text-ink-muted">
            {{ t('settings.strategies.campaigns.noAuthorizations') }}
          </p>
          <ul v-else class="gs-clean-list rounded-md border border-border-subtle bg-surface px-3.5 text-xs">
            <li
              v-for="(auth, idx) in detailAuthorizations"
              :key="String(auth.id ?? idx)"
              class="flex flex-wrap items-center justify-between gap-2 py-3"
            >
              <div class="space-y-0.5">
                <div class="flex items-center gap-2">
                  <UiBadge :tone="String(auth.state ?? '').toUpperCase() === 'ACTIVE' ? 'success' : 'neutral'" dot>
                    {{ statusLabel(auth.state ?? '—') }}
                  </UiBadge>
                  <span class="font-mono text-[11px] text-ink-muted">{{ String(auth.id ?? '') }}</span>
                </div>
                <p class="text-[11px] text-ink-muted">
                  {{ formatDateTime(String(auth.expiresAt ?? auth.revokedAt ?? '')) }}
                </p>
              </div>
              <UiButton
                v-if="String(auth.state ?? '').toUpperCase() === 'ACTIVE'"
                variant="danger"
                size="xs"
                @click="openRevokeAuthDialog(String(auth.id))"
              >
                <ShieldOff :size="12" />
                {{ t('settings.strategies.campaigns.revokeAuthBtn') }}
              </UiButton>
            </li>
          </ul>
        </section>
      </div>
    </UiDrawer>

    <!-- ================================================================ -->
    <!-- 弹窗集合（全部走 UiDialog） -->
    <!-- ================================================================ -->

    <!-- 规划 T1 跟进序列 -->
    <UiDialog v-model:open="planDialogOpen" :title="t('settings.strategies.sequences.dialogTitle')">
      <form id="plan-seq-form" class="space-y-3" @submit.prevent="planSequenceMutation.mutate()">
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldContactRef') }}</label>
            <UiInput v-model="planForm.contactRef" class="font-mono text-xs" required />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldEmail') }}</label>
            <UiInput v-model="planForm.recipientEmail" type="email" required />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldCountry') }}</label>
            <UiInput v-model="planForm.countryCode" maxlength="2" required />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldRounds') }}</label>
            <UiSelect v-model="planForm.rounds" :options="roundOptions" class="w-full" />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldCompanyName') }}</label>
            <UiInput v-model="planForm.companyName" />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldContactName') }}</label>
            <UiInput v-model="planForm.contactName" />
          </div>
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldSubject') }}</label>
          <UiInput v-model="planForm.subject" required />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldBody') }}</label>
          <textarea
            v-model="planForm.body"
            rows="4"
            required
            class="w-full rounded-sm border border-border-default bg-surface p-3 text-sm text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
          />
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="planDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="plan-seq-form"
          variant="primary"
          size="sm"
          :loading="planSequenceMutation.isPending.value"
          :disabled="!planForm.contactRef.trim() || !planForm.recipientEmail.trim() || !planForm.subject.trim() || !planForm.body.trim()"
        >
          {{ t('settings.common.create') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 新建实验 -->
    <UiDialog v-model:open="expCreateOpen" :title="t('settings.strategies.experiments.createDialogTitle')">
      <form id="create-exp-form" class="space-y-3" @submit.prevent="createExpMutation.mutate()">
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.experiments.fieldName') }}</label>
          <UiInput v-model="expForm.name" required />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.experiments.fieldHypothesis') }}</label>
          <textarea
            v-model="expForm.hypothesis"
            rows="3"
            required
            class="w-full rounded-sm border border-border-default bg-surface p-3 text-sm text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
          />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.experiments.fieldPrimaryMetric') }}</label>
            <UiInput v-model="expForm.primaryMetric" required />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.experiments.fieldDesign') }}</label>
            <UiSelect v-model="expForm.design" :options="designOptions" class="w-full" />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.experiments.fieldControlGroupRatio') }}</label>
            <UiInput v-model="expForm.holdoutRatio" type="number" inputmode="decimal" />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.experiments.fieldCampaignId') }}</label>
            <UiInput v-model="expForm.campaignId" class="font-mono text-xs" />
          </div>
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="expCreateOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="create-exp-form"
          variant="primary"
          size="sm"
          :loading="createExpMutation.isPending.value"
          :disabled="!expForm.name.trim() || !expForm.hypothesis.trim()"
        >
          {{ t('settings.common.create') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 归档实验确认 -->
    <UiDialog
      v-model:open="archiveExpOpen"
      :title="t('settings.strategies.experiments.archiveConfirmTitle')"
      :description="t('settings.strategies.experiments.archiveConfirmDesc', { name: String(archiveExpTarget?.name ?? '') })"
    >
      <template #footer>
        <UiButton variant="outline" size="sm" @click="archiveExpOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="archiveExpMutation.isPending.value"
          @click="archiveExpMutation.mutate()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 分配受试对象 -->
    <UiDialog
      v-model:open="assignExpOpen"
      :title="t('settings.strategies.experiments.assignDialogTitle')"
      :description="t('settings.strategies.experiments.assignDialogDesc')"
    >
      <div class="space-y-3">
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.experiments.fieldSubjectType') }}</label>
          <UiSelect v-model="assignExpForm.subjectType" :options="subjectTypeOptions" class="w-full" />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.experiments.fieldSubjectRefs') }}</label>
          <textarea
            v-model="assignExpForm.subjectRefsText"
            rows="4"
            class="w-full rounded-sm border border-border-default bg-surface p-3 font-mono text-xs text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
            :placeholder="t('settings.strategies.experiments.fieldSubjectRefsPlaceholder')"
          />
        </div>
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="assignExpOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :loading="assignExpMutation.isPending.value"
          :disabled="!assignExpForm.subjectRefsText.trim()"
          @click="assignExpMutation.mutate()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 新建发信活动 -->
    <UiDialog v-model:open="createCampaignOpen" :title="t('settings.strategies.campaigns.createDialogTitle')">
      <form id="create-campaign-form" class="space-y-3" @submit.prevent="createCampaignMutation.mutate()">
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.campaigns.fieldName') }}</label>
          <UiInput v-model="campaignForm.name" required />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.campaigns.fieldObjective') }}</label>
          <UiInput v-model="campaignForm.objective" />
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="createCampaignOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="create-campaign-form"
          variant="primary"
          size="sm"
          :loading="createCampaignMutation.isPending.value"
          :disabled="!campaignForm.name.trim()"
        >
          {{ t('settings.common.create') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 新建策略修订 -->
    <UiDialog v-model:open="revisionDialogOpen" :title="t('settings.strategies.campaigns.revisionDialogTitle')">
      <form id="create-rev-form" class="space-y-3" @submit.prevent="createRevisionMutation.mutate()">
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.campaigns.revisionSummaryLabel') }}</label>
          <UiInput v-model="revisionForm.summary" required />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.campaigns.revisionChannelLabel') }}</label>
            <UiSelect v-model="revisionForm.channel" :options="revisionChannelOptions" class="w-full" />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.campaigns.revisionDailyLimitLabel') }}</label>
            <UiInput v-model="revisionForm.dailyLimit" type="number" inputmode="numeric" />
          </div>
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.campaigns.revisionNotesLabel') }}</label>
          <textarea
            v-model="revisionForm.notes"
            rows="3"
            class="w-full rounded-sm border border-border-default bg-surface p-3 text-sm text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
          />
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="revisionDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="create-rev-form"
          variant="primary"
          size="sm"
          :loading="createRevisionMutation.isPending.value"
          :disabled="!revisionForm.summary.trim()"
        >
          {{ t('settings.common.create') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 审批裁决弹窗 -->
    <UiDialog
      v-model:open="decideDialogOpen"
      :title="
        t('settings.strategies.campaigns.decideDialogTitle', {
          decision:
            decideAction === 'approve'
              ? t('settings.strategies.campaigns.approveBtn')
              : t('settings.strategies.campaigns.declineBtn'),
        })
      "
      :description="t('settings.strategies.campaigns.decideDialogDesc')"
    >
      <div class="space-y-1.5">
        <label class="text-xs text-ink-secondary">{{ t('settings.common.reasonLabel') }}</label>
        <UiInput v-model="decideReason" :placeholder="t('settings.common.reasonPlaceholder')" />
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="decideDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          :variant="decideAction === 'approve' ? 'emerald' : 'danger'"
          size="sm"
          :loading="decideApprovalMutation.isPending.value"
          @click="decideApprovalMutation.mutate()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 撤销发信授权弹窗 -->
    <UiDialog
      v-model:open="revokeAuthDialogOpen"
      :title="t('settings.strategies.campaigns.revokeDialogTitle')"
      :description="t('settings.strategies.campaigns.revokeDialogDesc')"
    >
      <div class="space-y-1.5">
        <label class="text-xs text-ink-secondary">{{ t('settings.common.reasonLabel') }}</label>
        <UiInput v-model="revokeAuthReason" :placeholder="t('settings.common.reasonPlaceholder')" />
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="revokeAuthDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="revokeAuthMutation.isPending.value"
          @click="revokeAuthMutation.mutate()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
