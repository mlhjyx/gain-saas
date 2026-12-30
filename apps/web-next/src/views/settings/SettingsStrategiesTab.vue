<script setup lang="ts">
import SettingsReadError from './SettingsReadError.vue';
import { errorFormatter } from '@/utils/api-error';
import { formatDateTime as displayTime } from '@/utils/format';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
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
import { computed, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import CampaignPlanner from './CampaignPlanner.vue';
import { z } from 'zod';
import { ApiError } from '@/api/http';
import { outreach } from '@/api/domains/inbox-outreach';
import { sourcingApi } from '@/api/domains/sourcing';
import { campaignPlan } from '@/domains/settings/campaign';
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
  getCampaignPlanJob,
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
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'sequences'),
  staleTime: 20_000,
});
const sequences = computed(() => sequencesQuery.data.value ?? []);

const roundOptions: SelectOption[] = [
  { value: '2', label: '2' },
  { value: '3', label: '3' },
  { value: '4', label: '4' },
];

const planDialogOpen = ref(false);
const emptyPlan = () => ({
  contactRef: '',
  recipientEmail: '',
  countryCode: '',
  rounds: '3',
  companyName: '',
  contactName: '',
  subject: '',
  body: '',
});

const planForm = reactive(emptyPlan());
const manualRecipient = ref(false);
const recipientSearch = ref('');
const sourceId = ref('');
const sourceSchema = z.object({
  id: z.uuid(), contactRef: z.uuid(), recipientEmail: z.email(),
  subject: z.string(), body: z.string(), countryCode: z.string().nullish(), companyName: z.string().nullish(),
});
type SequenceSource = z.infer<typeof sourceSchema>;

const sources = useInfiniteQuery({
  queryKey: [...queryKeys.inbox.emails({ limit: 50 }), 'sequence-sources'],
  initialPageParam: undefined as string | undefined,
  enabled: computed(() => isAdmin.value && planDialogOpen.value && !manualRecipient.value),
  gcTime: 0,
  queryFn: async ({ pageParam, signal }) => {
    const page = await outreach.list(pageParam, signal);
    if (!Array.isArray(page.items)) throw new Error(t('settings.common.loadFailed'));
    const rows = page.items.flatMap(row => {
      if (row.contactReplyStopId || row.needsHandoffReview) return [];
      const parsed = sourceSchema.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    });
    return { rows, next: typeof page.nextCursor === 'string' ? page.nextCursor : undefined };
  },
  getNextPageParam: ({ next }, _pages, _last, cursors) => next && !cursors.includes(next) ? next : undefined,
});
const sourceRows = computed(() => {
  const rows = new Map<string, SequenceSource>();
  for (const page of sources.data.value?.pages ?? []) {
    for (const row of page.rows) rows.set(row.id, row);
  }
  return [...rows.values()];
});
const filteredSources = computed(() => {
  const search = recipientSearch.value.trim().toLowerCase();
  return sourceRows.value.filter(row =>
    [row.recipientEmail, row.companyName, row.subject].some(value => value?.toLowerCase().includes(search)));
});
function selectSource(row?: SequenceSource, manual = false) {
  Object.assign(planForm, emptyPlan());
  sourceId.value = row?.id ?? '';
  manualRecipient.value = manual;
  recipientSearch.value = '';
  if (!row) return;
  Object.assign(planForm, {
    contactRef: row.contactRef, recipientEmail: row.recipientEmail, companyName: row.companyName ?? '',
    countryCode: row.countryCode ?? '', subject: row.subject, body: row.body,
  });
}
watch(planDialogOpen, open => { if (open) selectSource(); });

const canPlan = computed(() => {
  if (!isAdmin.value || !planDialogOpen.value || !planForm.subject.trim() || !planForm.body.trim() ||
      planForm.subject.length > 300 || planForm.body.length > 20000 ||
      !/^[a-z]{2}$/i.test(planForm.countryCode.trim()) ||
      !z.uuid().safeParse(planForm.contactRef.trim()).success || !z.email().safeParse(planForm.recipientEmail.trim()).success) return false;
  return manualRecipient.value || (sources.isSuccess.value && !sources.isFetching.value && sourceRows.value.some(row =>
    row.id === sourceId.value && row.contactRef === planForm.contactRef && row.recipientEmail === planForm.recipientEmail));
});
const planSequenceMutation = useMutation({
  mutationFn: () => {
    if (!canPlan.value) throw new Error(t('common.unverifiedCheck'));
    return planT1Sequence({
      contactRef: planForm.contactRef.trim(),
      recipientEmail: planForm.recipientEmail.trim(),
      countryCode: planForm.countryCode.trim().toUpperCase(),
      rounds: Number(planForm.rounds) || 3,
      ...(planForm.companyName.trim() ? { companyName: planForm.companyName.trim() } : {}),
      ...(planForm.contactName.trim() ? { contactName: planForm.contactName.trim() } : {}),
      subject: planForm.subject.trim(),
      body: planForm.body.trim(),
    });
  },
  onSuccess: (receipt) => {
    planDialogOpen.value = false;
    if (receipt.plan?.stopped) toast.warning(t('settings.strategies.sequences.savedStopped'));
    else toast.success(t('settings.strategies.sequences.plannedToast'));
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
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'experiments'),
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
// 3. 找客活动 & 修订 / 提交 / 审批决定 / 撤销授权
// ============================================================================

const campaignsQuery = useQuery({
  queryKey: queryKeys.settings.campaigns(),
  queryFn: ({ signal }) => listCampaigns(signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'campaigns'),
  staleTime: 20_000,
});
const campaigns = computed(() => campaignsQuery.data.value ?? []);
const activeList = computed(() => ({
  sequences: sequencesQuery,
  experiments: experimentsQuery,
  campaigns: campaignsQuery,
})[activeSubtab.value]);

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
  onSuccess: created => {
    if (generation !== sessionStore.sessionGeneration || !isAdmin.value) return;
    if (createCampaignOpen.value && z.uuid().safeParse(created.id).success) openCampaignDrawer(created);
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
const route = useRoute();
const router = useRouter();
const generation = sessionStore.sessionGeneration;
const profilesQuery = useQuery({
  queryKey: [...queryKeys.sourcing.icps(), 'campaigns'],
  enabled: computed(() => isAdmin.value && detailDrawerOpen.value),
  queryFn: ({ signal }) => sourcingApi.listBuyerProfiles(undefined, signal),
});
const profiles = computed(() => profilesQuery.data.value ?? []);
function audienceLabel(ids: string[]) {
  return ids.map(id => profiles.value.find(profile => profile.id === id)?.name || id).join(', ');
}

const campaignDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.settings.campaignDetail(activeCampaignId.value ?? 'none')),
  queryFn: ({ signal, queryKey }) => getCampaignDetail(queryKey[2], signal),
  enabled: computed(() => isAdmin.value && Boolean(activeCampaignId.value) && detailDrawerOpen.value),
  staleTime: 10_000,
});

function openCampaignDrawer(c: Record<string, unknown>) {
  activeCampaignId.value = String(c.id ?? '');
  activeCampaignName.value = String(c.name ?? c.id ?? '');
  detailDrawerOpen.value = true;
}

const detail = computed(() => campaignDetailQuery.data.value?.id === activeCampaignId.value
  ? campaignDetailQuery.data.value : undefined);
// A deep link must never silently fall back to a different job.
const requestedJob = computed(() => route.query.campaignId === activeCampaignId.value
  ? route.query.job : undefined);
function followPlanJob(campaignId: string, jobId?: string) {
  if (!isAdmin.value || generation !== sessionStore.sessionGeneration ||
      activeCampaignId.value !== campaignId || !detailDrawerOpen.value) return;
  if (jobId === requestedJob.value) {
    void jobQuery.refetch();
    return;
  }
  void router.replace({ query: { ...route.query, tab: 'campaigns', campaignId, job: jobId } });
}

const jobQuery = useQuery({
  queryKey: computed(() => [...queryKeys.settings.campaigns(), 'plan-job', activeCampaignId.value, { job: requestedJob.value }] as const),
  enabled: computed(() => isAdmin.value && detailDrawerOpen.value && !!detail.value),
  queryFn: async ({ signal, queryKey }) => {
    const campaignId = queryKey[3]!;
    const jobId = queryKey[4].job;
    if (jobId !== undefined && (typeof jobId !== 'string' || !z.uuid().safeParse(jobId).success)) {
      throw new Error(t('settings.strategies.campaigns.invalidJob'));
    }
    try {
      return await getCampaignPlanJob(campaignId, jobId, signal);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'RESULT_UNKNOWN') {
        throw new Error(t('settings.strategies.campaigns.invalidJob'));
      }
      throw err;
    }
  },
  refetchInterval: query => {
    const job = query.state.data;
    return !query.state.error && query.state.dataUpdateCount < 31 && job && !job.recovery &&
      ['PENDING', 'RUNNING'].includes(job.state) ? 3000 : false;
  },
  retry: false,
  gcTime: 0,
});
const planJob = computed(() => jobQuery.data.value);
watch(() => planJob.value?.revisionId, id => {
  if (id && !detail.value?.revisions.some(revision => revision.id === id)) {
    void campaignDetailQuery.refetch();
  }
});

const detailRevisions = computed(() => detail.value?.revisions ?? []);
const detailApprovals = computed(() => detailRevisions.value.flatMap(revision =>
  (revision.approvals ?? []).map(approval => ({ ...approval, revision }))));
const detailAuthorizations = computed(() => (detail.value?.authorizations ?? []).map(auth => ({
  ...auth, revision: detailRevisions.value.find(revision => revision.id === auth.revisionId),
})));
function canAct() {
  return generation === sessionStore.sessionGeneration && isAdmin.value && detailDrawerOpen.value &&
    !!detail.value && campaignDetailQuery.isSuccess.value && !campaignDetailQuery.isFetching.value;
}
function pendingApproval(id: string) {
  return detailApprovals.value.find(row => row.id === id && row.revision.plan && row.revision.state === 'SUBMITTED' &&
    row.state === 'PENDING' && Date.parse(row.expiresAt) > Date.now());
}
function issuedAuthorization(id: string) {
  return detailAuthorizations.value.find(row => row.id === id && row.state === 'ISSUED' &&
    Date.parse(row.expiresAt) > Date.now());
}

async function refreshActiveCampaign() {
  if (!activeCampaignId.value) return;
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.campaignDetail(activeCampaignId.value) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.settings.campaigns() }),
  ]);
}

function campaignFailure(err: unknown) {
  toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
  if (err instanceof ApiError && err.status === 409) {
    closeCampaignDialogs();
    void refreshActiveCampaign();
  }
}

const revisionDialogOpen = ref(false);
const revisionForm = reactive({
  objective: '', successMetric: '', icpIds: [] as string[], sizeCap: '50', maxReplans: '0',
});
const revisionPlan = computed(() => profilesQuery.isSuccess.value
  ? campaignPlan(revisionForm, profiles.value) : null);

function openRevisionDialog() {
  if (!canAct()) return;
  Object.assign(revisionForm, {
    objective: (planJob.value?.state === 'NEEDS_HUMAN' && planJob.value.objective) || detail.value?.objective || '',
    successMetric: '', icpIds: [], sizeCap: '50', maxReplans: '0',
  });
  revisionDialogOpen.value = true;
}
const createRevisionMutation = useMutation({
  mutationFn: () => {
    if (!canAct() || !revisionPlan.value) throw new Error(t('common.unverifiedCheck'));
    return createCampaignRevision(activeCampaignId.value!, revisionPlan.value);
  },
  onSuccess: async () => {
    revisionDialogOpen.value = false;
    toast.success(t('settings.strategies.campaigns.revisionCreatedToast'));
    await refreshActiveCampaign();
  },
  onError: campaignFailure,
});

const submitRevisionId = ref('');
const submitDialogOpen = ref(false);
const submittingRevision = computed(() => detailRevisions.value.find(rev =>
  rev.id === submitRevisionId.value && rev.state === 'DRAFT'));
const submitRevisionMutation = useMutation({
  mutationFn: () => {
    if (!canAct() || !submittingRevision.value?.plan) throw new Error(t('common.unverifiedCheck'));
    return submitCampaignRevision(activeCampaignId.value!, submittingRevision.value.id);
  },
  onSuccess: async () => {
    submitDialogOpen.value = false;
    toast.success(t('settings.strategies.campaigns.revisionSubmittedToast'));
    await refreshActiveCampaign();
  },
  onError: campaignFailure,
});

// 审批决策弹窗
const decideDialogOpen = ref(false);
const decideApprovalId = ref('');
const decideAction = ref<'approve' | 'decline'>('approve');
const decideReason = ref('');
const approvalRevision = computed(() => pendingApproval(decideApprovalId.value)?.revision);

function openDecideDialog(approvalId: string, decision: 'approve' | 'decline') {
  decideApprovalId.value = approvalId;
  decideAction.value = decision;
  decideReason.value = '';
  decideDialogOpen.value = true;
}

const decideApprovalMutation = useMutation({
  mutationFn: () => {
    if (!canAct() || !pendingApproval(decideApprovalId.value)) throw new Error(t('common.unverifiedCheck'));
    return decideCampaignApproval(activeCampaignId.value!, decideApprovalId.value, {
      decision: decideAction.value,
      ...(decideReason.value.trim() ? { reason: decideReason.value.trim() } : {}),
    });
  },
  onSuccess: () => {
    decideDialogOpen.value = false;
    toast.success(t('settings.strategies.campaigns.decidedToast'));
    return refreshActiveCampaign();
  },
  onError: campaignFailure,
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
    if (!canAct() || !issuedAuthorization(revokeAuthId.value) || !revokeAuthReason.value.trim()) {
      throw new Error(t('common.unverifiedCheck'));
    }
    return revokeCampaignAuthorization(
      activeCampaignId.value!,
      revokeAuthId.value,
      revokeAuthReason.value.trim() || undefined,
    );
  },
  onSuccess: () => {
    revokeAuthDialogOpen.value = false;
    toast.success(t('settings.strategies.campaigns.revokedToast'));
    return refreshActiveCampaign();
  },
  onError: campaignFailure,
});

function closeCampaignDialogs() {
  revisionDialogOpen.value = submitDialogOpen.value = decideDialogOpen.value = revokeAuthDialogOpen.value = false;
  submitRevisionId.value = decideApprovalId.value = revokeAuthId.value = '';
}
watch(activeCampaignId, closeCampaignDialogs);
watch(detailDrawerOpen, open => { if (!open) closeCampaignDialogs(); });
watch(() => [route.query.campaignId, route.query.tab, route.query.job], ([id, tab]) => {
  closeCampaignDialogs();
  detailDrawerOpen.value = false;
  if (tab === 'campaigns' || tab === 'experiments' || tab === 'sequences') activeSubtab.value = tab;
  if (id !== undefined && !z.uuid().safeParse(id).success) {
    activeSubtab.value = 'campaigns';
    toast.error(t('settings.strategies.campaigns.invalidJob'));
    return;
  }
  if (typeof id === 'string' && isAdmin.value) {
    activeSubtab.value = 'campaigns';
    openCampaignDrawer({ id, name: t('settings.strategies.campaigns.title') });
  }
}, { immediate: true });
</script>

<template>
  <div class="space-y-6" data-gs="settings-strategies-tab">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <UiTabs v-model="activeSubtab" :items="subtabItems" class="min-w-0 max-w-full overflow-x-auto whitespace-nowrap" />
      <UiButton
        variant="ghost"
        size="xs"
        :loading="activeList.isFetching.value"
        @click="activeList.refetch()"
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
      <SettingsReadError v-else-if="sequencesQuery.isError.value" :busy="sequencesQuery.isFetching.value"
        :message="formatError(sequencesQuery.error.value)" @retry="sequencesQuery.refetch()" />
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
          v-for="seq in sequences" :key="seq.id"
          class="space-y-2 break-words px-5 py-4" data-gs="settings-sequence-row"
        >
          <div class="flex flex-wrap items-center gap-2">
            <p class="text-sm font-semibold text-ink-primary">{{ seq.subject || seq.companyName }}</p>
            <UiBadge v-if="seq.plan?.rounds" tone="info">
              {{ t('settings.strategies.sequences.roundsBadge', { count: seq.plan.rounds }) }}
            </UiBadge>
            <UiBadge :tone="seq.plan?.stopped ? 'warning' : 'neutral'">
              {{ seq.recipientReviewStopped ? t('settings.strategies.sequences.review')
                : statusLabel(seq.plan?.stopReason ?? (seq.plan?.stopped ? 'STOPPED' : seq.plan ? 'PLANNED' : 'UNKNOWN')) }}
            </UiBadge>
          </div>
          <p class="text-xs text-ink-muted">
            {{ [seq.companyName, seq.recipientMasked, seq.countryCode, formatDateTime(seq.createdAt)].filter(Boolean).join(' · ') }}
          </p>
          <details v-if="seq.plan?.steps?.length" class="text-xs">
            <summary class="cursor-pointer text-brand-ink">{{ t('settings.strategies.sequences.details') }}</summary>
            <div v-for="step in seq.plan.steps" :key="step.round" class="mt-3 space-y-1 border-l border-border-default pl-3">
              <p class="text-ink-secondary">{{ t('settings.strategies.sequences.round', { count: step.round }) }}
                · {{ formatDateTime(step.scheduledAt) }} · {{ statusLabel(step.status) }}</p>
              <p class="font-semibold">{{ step.subject }}</p>
              <p class="whitespace-pre-wrap">{{ step.body }}</p>
            </div>
          </details>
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
      <SettingsReadError v-else-if="experimentsQuery.isError.value" :busy="experimentsQuery.isFetching.value"
        :message="formatError(experimentsQuery.error.value)" @retry="experimentsQuery.refetch()" />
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
              <UiBadge tone="neutral">{{ exp.primaryMetric === 'replyRate' ? t('settings.strategies.experiments.replyRate')
                : exp.primaryMetric === 'positive_reply_rate' ? t('settings.strategies.experiments.positiveReplyRate') : exp.primaryMetric }}</UiBadge>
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
    <!-- 子区 3：找客活动策略与审批流 -->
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
      <SettingsReadError v-else-if="campaignsQuery.isError.value" :busy="campaignsQuery.isFetching.value"
        :message="formatError(campaignsQuery.error.value)" @retry="campaignsQuery.refetch()" />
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
              <UiBadge tone="info">{{ statusLabel(camp.status) }}</UiBadge>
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
    <!-- 找客活动详情控制面抽屉（UiDrawer） -->
    <!-- ================================================================ -->
    <UiDrawer
      v-model:open="detailDrawerOpen"
      size="lg"
      :title="t('settings.strategies.campaigns.drawerTitle', { name: detail?.name ?? activeCampaignName })"
      :description="t('settings.strategies.campaigns.drawerDesc')"
    >
      <div v-if="campaignDetailQuery.isPending.value" class="py-10 text-center text-sm text-ink-muted">
        {{ t('settings.common.loading') }}
      </div>
      <div v-else-if="campaignDetailQuery.isError.value || !detail" role="alert">
        {{ formatError(campaignDetailQuery.error.value) }}
        <UiButton size="xs" @click="campaignDetailQuery.refetch()">{{ t('settings.common.refresh') }}</UiButton>
      </div>
      <div v-else class="space-y-6">
        <CampaignPlanner :key="detail.id" :campaign="detail" :profiles="profiles"
          :ready="canAct() && jobQuery.isSuccess.value && !jobQuery.isFetching.value"
          :job="planJob" :pinned="requestedJob !== undefined"
          @follow="followPlanJob" />
        <section v-if="planJob || jobQuery.isError.value || jobQuery.isPending.value" class="space-y-2 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="text-sm font-semibold">{{ t('settings.strategies.campaigns.jobTitle') }}</h3>
            <UiButton variant="outline" size="xs" :loading="jobQuery.isFetching.value" @click="jobQuery.refetch()">
              {{ t('settings.common.refresh') }}
            </UiButton>
          </div>
          <p v-if="jobQuery.isError.value" role="alert">{{ formatError(jobQuery.error.value) }}</p>
          <template v-else-if="planJob">
            <p class="break-words">{{ planJob.objective }} · {{ formatDateTime(planJob.updatedAt) }}</p>
            <p v-if="planJob.recovery" class="text-brass-ink">
              {{ t(planJob.recovery.queuedForOps ? 'settings.strategies.campaigns.opsReview' : 'settings.strategies.campaigns.ownerReview') }}
              · {{ formatDateTime(planJob.recovery.disposedAt) }}
            </p>
            <UiBadge v-else :tone="planJob.state === 'SUCCEEDED' ? 'success' : 'warning'">{{ statusLabel(planJob.state) }}</UiBadge>
            <p v-if="planJob.recovery?.lateSuccessAt">
              {{ t('settings.strategies.campaigns.lateSuccess', { time: formatDateTime(planJob.recovery.lateSuccessAt) }) }}
            </p>
            <p v-if="planJob.recovery?.lateFailureAt">
              {{ t('settings.strategies.campaigns.lateFailure', { time: formatDateTime(planJob.recovery.lateFailureAt) }) }}
            </p>
            <p v-if="planJob.error">{{ planJob.error }}</p>
            <ul v-if="planJob.issues?.length" class="list-inside list-disc">
              <li v-for="(issue, idx) in planJob.issues" :key="idx">{{ issue.message }}</li>
            </ul>
          </template>
          <p v-else>{{ t('settings.common.loading') }}</p>
        </section>
        <!-- 1. 修订版本 -->
        <section class="space-y-3">
          <div class="flex items-center justify-between gap-2">
            <h3 class="font-display text-sm font-semibold text-ink-primary">
              {{ t('settings.strategies.campaigns.revisionsTitle') }}
            </h3>
            <UiButton variant="primary" size="xs" :disabled="!canAct()" @click="openRevisionDialog">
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
                  <UiBadge tone="info">{{ statusLabel(rev.state) }}</UiBadge>
                  <UiBadge v-if="planJob?.revisionId === rev.id" tone="neutral">{{ t('settings.strategies.campaigns.jobRevision') }}</UiBadge>
                </div>
                <p class="font-mono text-[11px] text-ink-muted">
                  {{ formatDateTime(rev.createdAt) }}
                </p>
                <template v-if="rev.plan">
                  <p class="break-words">{{ rev.plan.goal.objective }}</p>
                  <p v-if="rev.plan.goal.successMetric">{{ rev.plan.goal.successMetric }}</p>
                  <p class="break-words">{{ audienceLabel(rev.plan.audience.icpIds) }}</p>
                  <p>{{ t('settings.strategies.campaigns.scope', { count: rev.plan.audience.sizeCap, replans: rev.plan.decisionPolicy.maxReplans }) }}</p>
                  <details>
                    <summary class="cursor-pointer text-brand-ink">{{ t('settings.strategies.campaigns.fullPlan') }}</summary>
                    <pre class="whitespace-pre-wrap break-all">{{ JSON.stringify(rev.plan, null, 2) }}</pre>
                  </details>
                </template>
              </div>
              <UiButton
                v-if="String(rev.state ?? '').toUpperCase() === 'DRAFT'"
                variant="outline"
                size="xs"
                :loading="submitRevisionMutation.isPending.value"
                :disabled="!canAct() || !rev.plan" @click="submitRevisionId = rev.id; submitDialogOpen = true"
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
                    {{ statusLabel(ap.state) }}
                  </UiBadge>
                  <span class="font-mono text-[11px] text-ink-muted">{{ '#' + ap.revision.revisionNo }} · {{ ap.revision.plan?.goal.objective }}</span>
                </div>
                <p class="text-[11px] text-ink-muted">
                  {{ formatDateTime(String(ap.decidedAt ?? ap.expiresAt)) }}
                </p>
              </div>
              <p v-if="ap.decisionReason" class="break-words">{{ ap.decisionReason }}</p>
              <div v-if="canAct() && pendingApproval(ap.id)" class="flex items-center gap-1.5">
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
                  <UiBadge :tone="auth.state === 'ISSUED' ? 'success' : 'neutral'" dot>
                    {{ statusLabel(auth.state ?? '—') }}
                  </UiBadge>
                  <span class="font-mono text-[11px] text-ink-muted">{{ auth.revision ? '#' + auth.revision.revisionNo : auth.id }} · {{ auth.uses }}/{{ auth.maxUses }}</span>
                </div>
                <p class="text-[11px] text-ink-muted">
                  {{ t('settings.strategies.campaigns.validUntil', { time: formatDateTime(auth.expiresAt) }) }}
                </p>
              </div>
              <UiButton
                v-if="canAct() && issuedAuthorization(auth.id)"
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
        <p class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.hint') }}</p>
        <div v-if="!sourceId && !manualRecipient" class="space-y-2">
          <label class="block space-y-1">{{ t('settings.strategies.sequences.source') }}
            <UiInput v-model="recipientSearch" type="search" :placeholder="t('settings.strategies.sequences.find')" />
          </label>
          <p v-if="sources.isPending.value">{{ t('settings.common.loading') }}</p>
          <UiButton v-else-if="sources.isError.value" variant="outline" size="xs" @click="sources.refetch()">
            {{ t('settings.common.loadFailed') }} · {{ t('settings.common.refresh') }}
          </UiButton>
          <p v-else-if="!filteredSources.length" class="text-xs">{{ t('settings.strategies.sequences.noMatch') }}</p>
          <div v-else class="max-h-64 divide-y divide-border-subtle overflow-y-auto">
            <button v-for="row in filteredSources" :key="row.id" type="button"
              class="block w-full break-all rounded-sm px-2 py-2 text-left hover:bg-surface-hover focus-visible:outline-focus-ring"
              @click="selectSource(row)">
              <span class="font-medium">{{ row.recipientEmail }}</span>
              <span class="block truncate text-xs text-ink-secondary">{{ [row.companyName, row.subject].filter(Boolean).join(' · ') }}</span>
            </button>
          </div>
          <UiButton v-if="sources.hasNextPage.value" variant="outline" size="xs"
            :loading="sources.isFetchingNextPage.value" @click="sources.fetchNextPage()">{{ t('settings.common.loadMore') }}</UiButton>
          <UiButton variant="ghost" size="xs" @click="selectSource(undefined, true)">{{ t('settings.strategies.sequences.manual') }}</UiButton>
        </div>
        <template v-else>
          <UiButton variant="ghost" size="xs" :disabled="planSequenceMutation.isPending.value" @click="selectSource()">{{ t('settings.strategies.sequences.back') }}</UiButton>
          <label v-if="manualRecipient" class="block space-y-1">{{ t('settings.strategies.sequences.fieldContactRef') }}
            <UiInput v-model="planForm.contactRef" required maxlength="36" />
          </label>
          <label class="block space-y-1">{{ t('settings.strategies.sequences.fieldEmail') }}
            <UiInput v-model="planForm.recipientEmail" type="email" required :readonly="!manualRecipient" />
          </label>
          <div class="grid grid-cols-2 gap-3">
            <div class="space-y-1">
              <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldCountry') }}</label>
              <UiInput v-model="planForm.countryCode" pattern="[A-Za-z]{2}" maxlength="2" required />
            </div>
            <div class="space-y-1">
              <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldRounds') }}</label>
              <UiSelect v-model="planForm.rounds" :options="roundOptions" class="w-full" />
            </div>
          </div>
          <div class="grid grid-cols-2 gap-3">
            <div class="space-y-1">
              <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldCompanyName') }}</label>
              <UiInput v-model="planForm.companyName" maxlength="200" />
            </div>
            <div class="space-y-1">
              <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldContactName') }}</label>
              <UiInput v-model="planForm.contactName" maxlength="200" />
            </div>
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldSubject') }}</label>
            <UiInput v-model="planForm.subject" maxlength="300" required />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.strategies.sequences.fieldBody') }}</label>
            <textarea
              v-model="planForm.body" maxlength="20000"
              rows="4"
              required
              class="w-full rounded-sm border border-border-default bg-surface p-3 text-sm text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
            />
          </div>
        </template>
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
          :disabled="!canPlan"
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
            <select v-model="expForm.campaignId" class="block h-10 w-full rounded-sm border border-border-control bg-surface px-2">
              <option value="">{{ t('settings.common.none') }}</option>
              <option v-for="campaign in campaigns" :key="String(campaign.id)" :value="campaign.id">{{ campaign.name }}</option>
            </select>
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

    <!-- 新建找客活动 -->
    <UiDialog v-model:open="createCampaignOpen" :title="t('settings.strategies.campaigns.createDialogTitle')">
      <form id="create-campaign-form" class="space-y-3" @submit.prevent="createCampaignMutation.mutate()">
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.campaigns.fieldName') }}</label>
          <UiInput v-model="campaignForm.name" maxlength="200" required />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.strategies.campaigns.fieldObjective') }}</label>
          <UiInput v-model="campaignForm.objective" maxlength="500" />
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
        <p class="text-xs text-ink-secondary">{{ detail?.name }} · {{ t('settings.strategies.campaigns.discovery') }}</p>
        <label class="block space-y-1">{{ t('settings.strategies.campaigns.revisionSummaryLabel') }}
          <UiInput v-model="revisionForm.objective" maxlength="500" required />
        </label>
        <label class="block space-y-1">{{ t('settings.strategies.campaigns.metric') }}
          <UiInput v-model="revisionForm.successMetric" maxlength="200" />
        </label>
        <fieldset class="space-y-2">
          <legend>{{ t('settings.strategies.campaigns.audience') }}</legend>
          <p v-if="profilesQuery.isPending.value">{{ t('settings.common.loading') }}</p>
          <UiButton v-else-if="profilesQuery.isError.value" type="button" size="xs" @click="profilesQuery.refetch()">
            {{ t('settings.common.loadFailed') }} · {{ t('settings.common.refresh') }}
          </UiButton>
          <p v-else-if="!profiles.length">{{ t('settings.strategies.campaigns.noProfiles') }}</p>
          <div v-else class="max-h-40 space-y-1 overflow-y-auto">
            <label v-for="profile in profiles" :key="profile.id" class="flex items-center gap-2 py-1">
              <input v-model="revisionForm.icpIds" type="checkbox" :value="profile.id"
                :disabled="revisionForm.icpIds.length >= 20 && !revisionForm.icpIds.includes(profile.id)" />
              {{ profile.name }}
            </label>
          </div>
        </fieldset>
        <div class="grid grid-cols-2 gap-3">
          <label>{{ t('settings.strategies.campaigns.sizeCap') }}
            <UiInput v-model="revisionForm.sizeCap" type="number" min="1" max="1000" step="1" required />
          </label>
          <label>{{ t('settings.strategies.campaigns.maxReplans') }}
            <select v-model="revisionForm.maxReplans" required class="block h-10 w-full rounded-sm border border-border-control bg-surface px-2">
              <option v-for="n in ['0', '1', '2']" :key="n" :value="n">{{ n }}</option>
            </select>
          </label>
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
          :disabled="!revisionPlan || !canAct()"
        >
          {{ t('settings.common.create') }}
        </UiButton>
      </template>
    </UiDialog>

    <UiDialog v-model:open="submitDialogOpen" :title="t('settings.strategies.campaigns.submitRevisionBtn')"
      :description="t('settings.strategies.campaigns.submitWarning')">
      <p>{{ detail?.name }} · #{{ submittingRevision?.revisionNo }} · {{ submittingRevision?.plan.goal.objective }}</p>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="submitDialogOpen = false">{{ t('settings.common.cancel') }}</UiButton>
        <UiButton size="sm" :loading="submitRevisionMutation.isPending.value" :disabled="!canAct() || !submittingRevision"
          @click="submitRevisionMutation.mutate()">{{ t('settings.strategies.campaigns.submitRevisionBtn') }}</UiButton>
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
      <div v-if="approvalRevision" class="mb-3 space-y-1 break-words">
        <p>{{ detail?.name }} · #{{ approvalRevision.revisionNo }}</p>
        <p>{{ approvalRevision.plan.goal.objective }}</p>
        <p>{{ audienceLabel(approvalRevision.plan.audience.icpIds ?? []) }}</p>
        <p>{{ t('settings.strategies.campaigns.scope', { count: approvalRevision.plan.audience.sizeCap, replans: approvalRevision.plan.decisionPolicy.maxReplans }) }}</p>
      </div>
      <div class="space-y-1.5">
        <label class="text-xs text-ink-secondary">{{ t('settings.common.reasonLabel') }}</label>
        <UiInput v-model="decideReason" maxlength="500" :placeholder="t('settings.common.reasonPlaceholder')" />
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="decideDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          :variant="decideAction === 'approve' ? 'emerald' : 'danger'"
          size="sm"
          :loading="decideApprovalMutation.isPending.value"
          :disabled="!canAct() || !pendingApproval(decideApprovalId)" @click="decideApprovalMutation.mutate()"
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
      <p class="mb-3 break-all">{{ detail?.name }} · {{ issuedAuthorization(revokeAuthId)?.revision?.plan.goal.objective }} · {{ revokeAuthId }}</p>
      <div class="space-y-1.5">
        <label class="text-xs text-ink-secondary">{{ t('settings.common.reasonLabel') }}</label>
        <UiInput v-model="revokeAuthReason" maxlength="200" required :placeholder="t('settings.common.reasonPlaceholder')" />
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="revokeAuthDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="revokeAuthMutation.isPending.value"
          :disabled="!canAct() || !issuedAuthorization(revokeAuthId) || !revokeAuthReason.trim()" @click="revokeAuthMutation.mutate()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
