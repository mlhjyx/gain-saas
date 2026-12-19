<script lang="ts" setup>
import DispatchStatus from '#/views/tasks/dispatch-status.vue';
import { dispatchLabel, finishedIntent, isDispatchPending, useDiscoveryIntent, useDiscoveryPlan } from '#/composables/discovery-intent';
import type { AcquisitionTaskView, Icp, QueryPlan, TaskRunView } from '#/api/gainos';
import type { DiscoveryDeliveryTarget } from '#/api/execution-body';

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { Alert, Button, Input, Modal, Skeleton, Space, Table } from 'ant-design-vue';

import { BUYER_ROLE_CODES, EMBARGOED_COUNTRIES, formatDate, formatDateTime, glossaryStatus, isKnownIsoCountry, statusClass } from '@gain-saas/shared';
import { preferences } from '@vben/preferences';

import { $t } from '#/locales';

import AsyncSection from '#/components/gainos/async-section.vue';

import { failureText, gainosApi } from '#/api/gainos';
import { feedback } from '#/feedback';
import ErrorNotice from '#/components/error-notice.vue';
import GsSelect from '#/components/gainos/ui/gs-select.vue';
import { notifyChainChanged } from '#/composables/use-main-chain-progress';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { regionName } from '#/utils/region-name';

import SourcingLayout from '../runs/sourcing-layout.vue';
import {
  isRunInProgress,
  newestPlans,
  queryValue,
  recentTaskRuns,
  sourcingPlansLocation,
  sourcingRunLocation,
  taskRunLocation,
  taskStatusLabelKey,
} from '../runs/sourcing-navigation';
import { dispatchFailure, planActionError } from './plan-action-error';
import QueryPlanSummary from './query-plan-summary.vue';

/**
 * 任务列表（Q32 + Wave B4）：
 * 同步展示任务状态徽标（active / paused / archived）与最近执行状态，支持快捷暂停/恢复/归档。
 */
defineOptions({ name: 'Tasks' });

const dispatch = useDiscoveryIntent();
const router = useRouter();
const route = useRoute();
const { can, ensureLoaded, loaded: accessLoaded } = useWorkspaceAccess();
const canManage = computed(() => can('acquisition.run'));
const activeTab = computed(() => queryValue(route.query.tab));
const requestedIcp = computed(() => queryValue(route.query.icp));

const tasks = ref<AcquisitionTaskView[]>([]);
const icps = ref<Icp[]>([]);
const loading = ref(true);
const error = ref<{ title: string; next?: string } | null>(null);
const busyTaskId = ref<string | null>(null);
const profilesLoading = ref(true);
const profilesError = ref<ReturnType<typeof failureText> | null>(null);
const plans = ref<QueryPlan[]>([]);
const plansLoading = ref(false);
const plansError = ref<ReturnType<typeof failureText> | null>(null);
const conflictedPlan = ref<QueryPlan | null>(null);
const confirmationReceipt = ref<ReturnType<typeof readConfirmationReceipt>>(null);
const operationError = ref<ReturnType<typeof failureText> | null>(null);
const planBusy = ref(false);
const deliveryTarget = ref<DiscoveryDeliveryTarget>(100);
const resumeRunId = ref('');
function setDeliveryTarget(value: unknown): void {
  if (value === 100 || value === 200 || value === 500 || value === 1000 || value === 'all') {
    deliveryTarget.value = value;
  }
}
function resetWave2RunOptions(): void {
  deliveryTarget.value = 100;
  resumeRunId.value = '';
}
const pendingLaunch = ref<{ planId: string; taskRunId: string } | null>(null);
const dialog = ref<'generate' | 'launch' | null>(null);
const dialogKind = ref<'generate' | 'launch'>('generate');
function openDialog(kind: 'generate' | 'launch'): void {
  resetWave2RunOptions();
  dialogKind.value = kind;
  dialog.value = kind;
  operationError.value = null;
}
let selectionEpoch = 0;
onBeforeUnmount(() => { selectionEpoch += 1; });
watch([activeTab, () => route.query.icp, () => route.query.plan], () => {
  selectionEpoch += 1;
  resetWave2RunOptions();
  confirmationReceipt.value = null;
}, { flush: 'sync' });
let historySequence = 0;
let planSequence = 0;

const PREVIEWABLE_ICP_STATUSES = new Set(['DRAFT', 'HYPOTHESIS', 'VALIDATING']);
const activeProfiles = computed(() => icps.value.filter((item) => item.status === 'ACTIVE'));
const planProfile = computed(() => {
  if (requestedIcp.value) return icps.value.find((item) => item.id === requestedIcp.value) ?? null;
  return (
    activeProfiles.value[0] ??
    icps.value.find((item) => PREVIEWABLE_ICP_STATUSES.has(item.status)) ??
    null
  );
});
const isPreviewProfile = computed(() =>
  Boolean(planProfile.value && PREVIEWABLE_ICP_STATUSES.has(planProfile.value.status)),
);
const scopedTasks = computed(() => {
  const id = planProfile.value?.id;
  return id ? tasks.value.filter((task) => task.icpId === id) : [];
});
const taskInProgress = computed(() => scopedTasks.value.some((task) =>
  (task.runs ?? []).some((run) => isDispatchPending(run.dispatchState) || isRunInProgress(run.status)),
));
const planTask = computed(() => scopedTasks.value.find((task) => task.status === 'active') ??
  scopedTasks.value.find((task) => task.status === 'paused'));
const newestRun = computed(() => recentTaskRuns(tasks.value)[0]);
const activePlan = computed(() => {
  const id = queryValue(route.query.plan) || conflictedPlan.value?.id;
  return id ? plans.value.find((plan) => plan.id === id) : plans.value[0];
});
const review = useDiscoveryPlan(dispatch, () => {
  const plan = activePlan.value;
  return activeTab.value === 'plan' && plan && planProfile.value?.status === 'ACTIVE'
    ? { planId: plan.id, taskId: planTask.value?.id, profileId: plan.icpId, version: plan.version } : undefined;
});
const { managed, preview: scopePreview, checking: checkingScope, canConfirm: canConfirmScope, canExecute: canExecuteScope,
  busy: confirmingScope, confirmationUnknown, receipt: scopeReceipt, failure: scopeFailure } = review;
watch(dispatch.identityVersion, () => {
  selectionEpoch += 1;
  planSequence += 1;
  historySequence += 1;
  confirmationReceipt.value = null;
  plans.value = [];
  icps.value = [];
  tasks.value = [];
  pendingLaunch.value = null;
  dialog.value = null;
  resetWave2RunOptions();
  operationError.value = null;
  conflictedPlan.value = null;
  plansError.value = null;
  plansLoading.value = false;
  planBusy.value = false;
  busyTaskId.value = null;
  void loadTasks();
  void loadProfiles();
}, { flush: 'sync' });

let confirmationEpoch = 0;
watch([
  () => planProfile.value?.id,
  () => planProfile.value?.companyId,
  () => planProfile.value?.status,
  () => activePlan.value?.id,
], () => {
  confirmationEpoch += 1;
  resetWave2RunOptions();
  confirmationReceipt.value = null;
}, { flush: 'sync' });
watch(() => planProfile.value?.version, (version) => {
  // A lagging list can catch up to the profile version returned by confirmation.
  if (confirmationReceipt.value?.profileVersion !== version) confirmationReceipt.value = null;
}, { flush: 'sync' });
watch([() => activePlan.value?.version, () => activePlan.value?.status], () => {
  const receipt = confirmationReceipt.value;
  if (receipt && !matchesConfirmationVersion(activePlan.value, receipt.planVersion)) confirmationReceipt.value = null;
}, { flush: 'sync' });

const confirmationRows = computed(() => {
  const receipt = confirmationReceipt.value;
  if (!receipt) return [];
  const label = (field: string) => $t(`gainosBuyerJourney.sourcing.confirmation.${field}`);
  const unknown = label('unknown');
  const unrestricted = label('unrestricted');
  const separator = $t('gainosBuyerJourney.profile.listSeparator');
  const version = (value: number) => $t('gainos.findBuyers.version', { version: value });
  return [
    [label('planVersion'), version(receipt.planVersion)],
    [label('profileVersion'), version(receipt.profileVersion)],
    [label('products'), receipt.products.map((product) => product ?? unknown).join(separator) || (receipt.productsUnrestricted ? unrestricted : unknown)],
    [label('markets'), receipt.markets.map((market) => market ? regionName(market) : unknown).join(separator) || unknown],
    [label('buyerRoles'), receipt.roles.map((role) => role ? $t(`gainos.threeLayer.role.${role}`) : unknown).join(separator) ||
      (receipt.rolesUnrestricted ? unrestricted : unknown)],
    [label('initialQueries'), receipt.queryCount ?? unknown],
    [label('followUp'), unknown],
    [label('costEstimate'), receipt.costCents === null ? unknown : new Intl.NumberFormat(preferences.app.locale, {
      style: 'currency', currency: 'USD', currencyDisplay: 'code',
    }).format(receipt.costCents / 100)],
    [label('spendingLimit'), unknown],
  ];
});
const launchLabel = computed(() => activePlan.value?.status === 'EXECUTED'
  ? $t('gainosBuyerJourney.sourcing.restart') : $t('gainos.findBuyers.executePlan'));
const launchEstimatedCost = computed(() => activePlan.value?.estimatedCostCents ?? null);
const launchEstimatedVolume = computed(() => activePlan.value?.estimatedVolume ?? null);
const canChangePlans = computed(() => canManage.value && planProfile.value?.status === 'ACTIVE' && !plansLoading.value && !plansError.value);
const canGeneratePlan = computed(
  () =>
    canManage.value &&
    Boolean(planProfile.value && (planProfile.value.status === 'ACTIVE' || isPreviewProfile.value)) &&
    !plansLoading.value &&
    !plansError.value,
);
const launchEligible = computed(() => canManage.value && planProfile.value?.status === 'ACTIVE' && Boolean(activePlan.value &&
  (managed.value === true ? canExecuteScope.value && !confirmationUnknown.value
    : managed.value === false && ['READY', 'EXECUTED'].includes(activePlan.value.status)) && !plansError.value && !error.value &&
  !taskInProgress.value && planTask.value?.status !== 'paused' && pendingLaunch.value?.planId !== activePlan.value.id));
const canLaunch = computed(() => launchEligible.value && !loading.value && !plansLoading.value && !checkingScope.value && !confirmingScope.value);
const planRun = computed(() => {
  const id = activePlan.value?.id;
  return id ? recentTaskRuns(scopedTasks.value).find(({ run }) => run.planId === id) : undefined;
});

const icpNameMap = computed(() => new Map(icps.value.map((icp) => [icp.id, icp.name])));

function icpLabel(icpId?: string | null): string {
  if (!icpId) return '—';
  return icpNameMap.value.get(icpId) || $t('gainosP0.tasks.profileFallback');
}

function taskStatusBadgeClass(status?: string): string {
  if (status === 'active') return statusClass('success');
  if (status === 'paused') return statusClass('warning');
  return statusClass('neutral');
}

async function loadTasks(): Promise<void> {
  const sequence = ++historySequence;
  loading.value = true;
  error.value = null;
  try {
    const data = await gainosApi.acquisitionTasks();
    if (!Array.isArray(data)) throw new Error('Invalid task list');
    if (sequence === historySequence) {
      tasks.value = data;
      if (pendingLaunch.value && recentTaskRuns(data).some(({ run }) => run.id === pendingLaunch.value?.taskRunId && (run.runId || finishedIntent(run)))) {
        pendingLaunch.value = null;
      }
    }
  } catch (err) {
    if (sequence === historySequence) error.value = failureText(err);
  } finally {
    if (sequence === historySequence) loading.value = false;
  }
}

async function loadProfiles(): Promise<void> {
  const identity = dispatch.identityVersion.value;
  profilesLoading.value = true;
  profilesError.value = null;
  try {
    const data = await gainosApi.icps();
    if (!Array.isArray(data)) throw new Error('Invalid profiles');
    if (identity === dispatch.identityVersion.value) icps.value = data;
  } catch (err) {
    if (identity === dispatch.identityVersion.value) profilesError.value = failureText(err);
  } finally {
    if (identity === dispatch.identityVersion.value) profilesLoading.value = false;
  }
}

function planVersionLabel(plan: QueryPlan): string {
  const status = ['READY', 'EXECUTED', 'DRAFT'].includes(plan.status)
    ? $t(`gainos.findBuyers.planStatus.${plan.status}`)
    : $t('gainosBuyerJourney.sourcing.unknownStatus');
  return `${$t('gainos.findBuyers.version', { version: plan.version })} (${status})`;
}

function showPlanConflict(previous: QueryPlan, current: QueryPlan): void {
  operationError.value = {
    title: $t('gainosBuyerJourney.sourcing.planConflict'),
    why: $t('gainosBuyerJourney.sourcing.planDifference', {
      before: planVersionLabel(previous), after: planVersionLabel(current),
    }),
    next: $t('gainosBuyerJourney.sourcing.reviewUpdatedPlan'),
  };
}

async function loadPlans(id: string): Promise<void> {
  const sequence = ++planSequence;
  const previous = conflictedPlan.value;
  const epoch = selectionEpoch;
  const isCurrent = () => sequence === planSequence && previous === conflictedPlan.value &&
    (!previous || epoch === selectionEpoch);
  plansLoading.value = true;
  plansError.value = null;
  try {
    const data = await gainosApi.queryPlans(id);
    if (!Array.isArray(data)) throw new Error('Invalid plan list');
    if (!isCurrent()) return;
    const updated = newestPlans(data.filter((plan) => plan.icpId === id));
    if (previous) {
      const current = updated.find((plan) => plan.id === previous.id);
      if (!current || !Number.isSafeInteger(current.version) || current.version <= previous.version) {
        plansError.value = { title: $t('gainosBuyerJourney.sourcing.planConflictUnavailable'), why: undefined, next: undefined };
        return;
      }
      if (activePlan.value?.id === previous.id && activePlan.value.version === previous.version) {
        showPlanConflict(previous, current);
      }
    }
    plans.value = updated;
  } catch (err) {
    if (isCurrent()) plansError.value = failureText(err);
  } finally {
    if (sequence === planSequence) plansLoading.value = false;
  }
}

watch([activeTab, () => planProfile.value?.id], ([tab, id]) => {
  conflictedPlan.value = null;
  dialog.value = null;
  operationError.value = null;
  plans.value = [];
  plansError.value = null;
  planSequence += 1;
  plansLoading.value = false;
  if (tab === 'plan' && id) void loadPlans(id);
});

watch(() => route.query.plan, () => {
  conflictedPlan.value = null;
  dialog.value = null;
  operationError.value = null;
});

function selectProfile(id: unknown): void {
  if (typeof id === 'string' && id && !planBusy.value) void router.replace(sourcingPlansLocation(id));
}

function selectPlan(id: unknown): void {
  if (typeof id === 'string' && planProfile.value && !planBusy.value) {
    operationError.value = null;
    void router.replace({ query: { ...route.query, plan: id } });
  }
}

async function generatePlan(): Promise<void> {
  const profile = planProfile.value;
  if (!profile || !canGeneratePlan.value || planBusy.value) return;
  const epoch = selectionEpoch;
  const identity = dispatch.identityVersion.value;
  const revision = profile.version;
  const sameSelection = () => epoch === selectionEpoch && planProfile.value?.id === profile.id &&
    planProfile.value.version === revision;
  let intent: Awaited<ReturnType<typeof dispatch.generation>> | undefined;
  planBusy.value = true;
  operationError.value = null;
  try {
    intent = await dispatch.generation(profile.id, revision);
    if (!sameSelection() || !canManage.value || plansError.value ||
        !(planProfile.value?.status === 'ACTIVE' || isPreviewProfile.value)) return;
    const plan = await gainosApi.createQueryPlan(profile.id, intent.attemptId);
    intent.finish();
    if (!sameSelection()) return;
    dialog.value = null;
    resetWave2RunOptions();
    notifyChainChanged();
    feedback.message.success($t('gainos.findBuyers.planCreated'));
    if (planProfile.value?.id === profile.id) {
      if (plan?.id) await router.replace(sourcingPlansLocation(profile.id, plan.id));
      await loadPlans(profile.id);
    }
  } catch (err) {
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status && status >= 400 && status < 500 && status !== 408) intent?.finish();
    if (sameSelection()) operationError.value = failureText(err);
  } finally {
    if (identity === dispatch.identityVersion.value) planBusy.value = false;
  }
}

function receiptCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function matchesConfirmationVersion(plan: QueryPlan | undefined, confirmedVersion: number): boolean {
  return (plan?.status === 'READY' && plan.version === confirmedVersion) ||
    (plan?.status === 'DRAFT' && plan.version === confirmedVersion - 1);
}

function readConfirmationReceipt(response: QueryPlan | undefined, plan: QueryPlan, profile: Icp) {
  if (response?.id !== plan.id || response.icpId !== profile.id || response.status !== 'READY' ||
      !Number.isSafeInteger(response.version) || response.version !== plan.version + 1 ||
      !('scopeSummary' in response)) return null;
  // The current contract pin predates this optional confirmation response field.
  const value: unknown = response.scopeSummary;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { sellerCompanyId, icpVersion, planVersion, confirmedProducts, markets, buyerRoleLimit,
    initialQueryCount, estimatedCostCents } = value as Record<string, unknown>;
  const profileVersion = receiptCount(icpVersion);
  if (!profile.companyId || sellerCompanyId !== profile.companyId || planVersion !== response.version ||
      !Number.isSafeInteger(profile.version) || profileVersion === null || profileVersion < profile.version) return null;

  const uuid = /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i;
  return {
    planVersion: response.version,
    profileVersion,
    profileChanged: profileVersion !== profile.version,
    products: Array.isArray(confirmedProducts) ? [...new Set(confirmedProducts.map((product) =>
      typeof product === 'string' && !uuid.test(product) ? product.trim() || null : null))] : [],
    productsUnrestricted: Array.isArray(confirmedProducts) && confirmedProducts.length === 0,
    // Display the plan scope independently of outreach eligibility.
    markets: Array.isArray(markets) ? [...new Set(markets.map((market) => {
      const code = typeof market === 'string' ? market.trim().toUpperCase() : '';
      if (code === 'UK') return 'GB';
      return isKnownIsoCountry(code) || EMBARGOED_COUNTRIES.has(code) || code === 'XK' ? code : null;
    }))] : [],
    roles: Array.isArray(buyerRoleLimit) ? [...new Set(buyerRoleLimit.map((value) =>
      BUYER_ROLE_CODES.find((role) => role === value) ?? null))] : [],
    rolesUnrestricted: buyerRoleLimit === null,
    queryCount: receiptCount(initialQueryCount),
    costCents: receiptCount(estimatedCostCents),
  };
}

async function confirmPlan(): Promise<void> {
  const plan = activePlan.value;
  const profile = planProfile.value;
  if (managed.value !== false || !profile || plan?.status !== 'DRAFT' || plan.icpId !== profile.id || !canChangePlans.value ||
      planBusy.value || confirmationReceipt.value) return;
  const epoch = selectionEpoch;
  const identity = dispatch.identityVersion.value;
  const receiptEpoch = confirmationEpoch;
  const sameTarget = () => epoch === selectionEpoch && receiptEpoch === confirmationEpoch && planProfile.value?.id === profile.id &&
    planProfile.value.companyId === profile.companyId &&
    planProfile.value.status === 'ACTIVE' && activePlan.value?.id === plan.id && activePlan.value.icpId === profile.id;
  const sameSelection = () => sameTarget() && planProfile.value?.version === profile.version;
  const sameDraft = () => sameSelection() && activePlan.value?.version === plan.version && activePlan.value.status === 'DRAFT';
  planBusy.value = true;
  operationError.value = null;
  try {
    const session = await dispatch.capture(sameDraft);
    await session.check(true);
    if (session.managed || !session.member() || !sameDraft()) return;
    const response = await gainosApi.confirmQueryPlan(plan.id, plan.version);
    notifyChainChanged();
    if (!sameSelection()) return;
    const receipt = readConfirmationReceipt(response, plan, profile);
    if (receipt && matchesConfirmationVersion(activePlan.value, receipt.planVersion)) {
      confirmationReceipt.value = receipt;
    } else if (!sameDraft()) return;
    feedback.message.success($t('gainos.findBuyers.planConfirmed'));
    await loadPlans(plan.icpId);
  } catch (err) {
    // A refresh can reveal the change that caused this conflict before the POST returns.
    const current = activePlan.value;
    if (!sameTarget() || !current) return;
    const conflict = (err as { response?: { status?: number } })?.response?.status === 409;
    const failure = planActionError(err, 'confirm');
    if (conflict && failure.code === 'VERSION_CONFLICT' && current.version > plan.version) {
      showPlanConflict(plan, current);
      return;
    }
    if (!sameDraft() && !(conflict && current.version === plan.version && current.status === 'DRAFT')) return;
    if (conflict && failure.code === 'VERSION_CONFLICT') {
      // Pin this plan even if a newer one sorts first.
      conflictedPlan.value = plan;
      await loadPlans(plan.icpId);
    } else {
      operationError.value = failure;
    }
  } finally {
    if (identity === dispatch.identityVersion.value) planBusy.value = false;
  }
}

function taskNamePart(value: string): string {
  // The server counts UTF-16 units. Reserve half of the remaining 184 for each label.
  const text = value.replace(/[\uD800-\uDFFF]/gu, '').replace(/\s+/gu, ' ').trim();
  if (text.length <= 92) return text;
  const segments = typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter().segment(text) : text;
  let prefix = '';
  for (const item of segments) {
    const part = typeof item === 'string' ? item : item.segment;
    if (prefix.length + part.length > 91) break;
    prefix += part;
  }
  return prefix.trimEnd() + '…';
}

function newTaskName(profile: Icp, plan: QueryPlan): string {
  const values = (raw: unknown) => (Array.isArray(raw) ? raw : [raw])
    .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    .map((item) => item.trim());
  const separator = $t('gainosBuyerJourney.profile.listSeparator');
  const attrs = profile.companyAttributes ?? {};
  const scope = attrs.product_scope as Record<string, unknown> | undefined;
  const legacy = attrs.inputBasis === 'selected_products' ? attrs.inputProducts : attrs.product;
  const products = scope ? values(scope.confirmedProducts) : values(attrs.confirmed_products ?? legacy);
  const product = [...new Set(products)].join(separator) || profile.name?.trim() || $t('gainosBuyerJourney.sourcing.taskFallback');
  const markets = (plan.queries ?? []).flatMap((query) => {
    const filters = query.filters as Record<string, unknown> | undefined;
    return ['country', 'region', 'area_name'].flatMap((key) => values(filters?.[key]));
  });
  const profileMarkets = profile.targetMarkets ?? scope?.targetMarkets;
  const targets = markets.length ? markets : values(profileMarkets);
  const market = [...new Set(targets.map(regionName))].join(separator) ||
    $t(Array.isArray(profileMarkets) && !profileMarkets.length
      ? 'gainosBuyerJourney.profile.marketAny' : 'gainosBuyerJourney.profile.marketUnknown');
  return [taskNamePart(product), taskNamePart(market), formatDate(new Date())].join(' · ');
}

async function launchPlan(): Promise<void> {
  const plan = activePlan.value;
  const profile = planProfile.value;
  if (!plan || !profile || !canLaunch.value || planBusy.value) return;
  const epoch = selectionEpoch;
  const identity = dispatch.identityVersion.value;
  const sameSelection = () => epoch === selectionEpoch && planProfile.value?.id === profile.id &&
    activePlan.value?.id === plan.id && activePlan.value.version === plan.version;
  // Polling can already see our own run by the time the start request resolves.
  const reviewed = scopePreview.value;
  const mayStart = () => sameSelection() && launchEligible.value && scopePreview.value === reviewed;
  planBusy.value = true;
  operationError.value = null;
  try {
    const session = await dispatch.capture(mayStart);
    await session.check(true);
    if (!session.member() || session.managed !== Boolean(reviewed)) return;
    const latest = await gainosApi.acquisitionTasks(profile.id);
    if (!mayStart()) return;
    if (!Array.isArray(latest)) throw new Error('Invalid task list');
    const scoped = latest.filter((task) => task.icpId === profile.id);
    if (scoped.some((task) => (task.runs ?? []).some((run) => isDispatchPending(run.dispatchState) || isRunInProgress(run.status)))) {
      operationError.value = { title: $t('gainosBuyerJourney.sourcing.progressBlocked'), why: undefined, next: undefined };
      await loadTasks();
      return;
    }
    const existing = scoped.find((task) => task.status === 'active');
    if (!existing && scoped.some((task) => task.status === 'paused')) {
      operationError.value = { title: $t('gainosBuyerJourney.sourcing.pausedBlocked'), why: undefined, next: undefined };
      await loadTasks();
      return;
    }
    await session.check(true);
    if (!mayStart() || !session.member()) return;
    const task = existing ?? await gainosApi.createAcquisitionTask({
      icpId: profile.id,
      name: newTaskName(profile, plan),
    });
    if (!mayStart()) return;
    const result = await dispatch.start(task.id, plan.id, sameSelection, reviewed, profile.id, {
      deliveryTarget: deliveryTarget.value,
      ...(resumeRunId.value.trim() ? { resumeRunId: resumeRunId.value.trim() } : {}),
    });
    if (!sameSelection()) return;
    if (result.dispatchState === 'REJECTED') {
      operationError.value = dispatchFailure(result);
      await loadTasks();
      return;
    }
    dialog.value = null;
    resetWave2RunOptions();
    notifyChainChanged();
    if (result.runId) {
      await router.push(sourcingRunLocation(result.runId, 'progress'));
    } else {
      pendingLaunch.value = isDispatchPending(result.dispatchState) || isRunInProgress(result.status)
        ? { planId: plan.id, taskRunId: result.taskRunId } : null;
      await loadTasks();
    }
  } catch (err) {
    if (!sameSelection()) return;
    operationError.value = planActionError(err, 'launch');
    if (managed.value) await review.refresh();
  } finally {
    if (identity === dispatch.identityVersion.value) planBusy.value = false;
  }
}

function cancelDialog(): void {
  if (planBusy.value) return;
  dialog.value = null;
  resetWave2RunOptions();
  operationError.value = null;
}

function refresh(): void {
  void loadTasks();
  void loadProfiles();
  if (activeTab.value === 'plan' && planProfile.value) void loadPlans(planProfile.value.id);
  void review.refresh(true);
}

function refreshDispatch(settled: string[] = []): void {
  if (pendingLaunch.value && settled.includes(pendingLaunch.value.taskRunId)) pendingLaunch.value = null;
  if (operationError.value?.code === 'executionUnknown') operationError.value = null;
  void loadTasks();
  void review.refresh();
}

async function toggleTaskPause(record: AcquisitionTaskView): Promise<void> {
  if (record.status === 'archived' || busyTaskId.value) return;
  const identity = dispatch.identityVersion.value;
  const nextStatus: 'active' | 'paused' = record.status === 'paused' ? 'active' : 'paused';
  busyTaskId.value = record.id;
  try {
    const updated = await gainosApi.updateTask(record.id, { status: nextStatus });
    if (identity !== dispatch.identityVersion.value) return;
    tasks.value = tasks.value.map((row) =>
      row.id === record.id
        ? (updated && typeof updated === 'object' && 'id' in updated ? updated : { ...row, status: nextStatus })
        : row,
    );
    feedback.message.success(
      nextStatus === 'paused' ? $t('gainosB4.tasks.pausedDone') : $t('gainosB4.tasks.resumedDone'),
    );
  } catch (err) {
    if (identity === dispatch.identityVersion.value) feedback.message.error(failureText(err).title);
  } finally {
    if (identity === dispatch.identityVersion.value) busyTaskId.value = null;
  }
}

function archiveTask(record: AcquisitionTaskView): void {
  if (record.status === 'archived' || busyTaskId.value) return;
  const identity = dispatch.identityVersion.value;
  feedback.confirm({
    title: $t('gainosB4.tasks.archiveConfirmTitle'),
    content: $t('gainosB4.tasks.archiveConfirmContent'),
    okText: $t('gainosB4.tasks.archiveConfirmOk'),
    cancelText: $t('gainos.common.cancel'),
    okType: 'danger',
    onOk: async () => {
      if (identity !== dispatch.identityVersion.value || busyTaskId.value) return;
      busyTaskId.value = record.id;
      try {
        const updated = await gainosApi.updateTask(record.id, { status: 'archived' });
        if (identity !== dispatch.identityVersion.value) return;
        tasks.value = tasks.value.map((row) =>
          row.id === record.id
            ? (updated && typeof updated === 'object' && 'id' in updated ? updated : { ...row, status: 'archived' })
            : row,
        );
        feedback.message.success($t('gainosB4.tasks.archivedDone'));
      } catch (err) {
        if (identity === dispatch.identityVersion.value) feedback.message.error(failureText(err).title);
      } finally {
        if (identity === dispatch.identityVersion.value) busyTaskId.value = null;
      }
    },
  });
}

onMounted(() => {
  void ensureLoaded();
  refresh();
});

function latestRun(task: AcquisitionTaskView): TaskRunView | null {
  const runs = [...(task.runs ?? [])].sort((a, b) =>
    String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')),
  );
  return runs[0] ?? null;
}

function runLabel(status?: string | null): string {
  const meta = glossaryStatus('run', status, preferences.app.locale);
  if (status == null) return $t('gainos.tasks.noRun');
  return meta?.label ??
    $t(status === 'QUEUED' ? 'gainosBuyerJourney.sourcing.queued' : 'gainosBuyerJourney.sourcing.unknownStatus');
}

function runBadgeClass(status?: string | null): string {
  const meta = glossaryStatus('run', status, preferences.app.locale);
  return statusClass(meta?.tone ?? 'neutral');
}

function fmtTime(ts?: string | null): string {
  return formatDateTime(ts) || $t('gainos.tasks.never');
}

const columns = computed(() => [
  { key: 'name', dataIndex: 'name', title: $t('gainos.tasks.colTask') },
  { key: 'taskStatus', dataIndex: 'status', title: $t('gainosB4.tasks.colTaskStatus'), width: 120 },
  { key: 'status', dataIndex: 'status', title: $t('gainosB4.tasks.colLatestExecution'), width: 150 },
  { key: 'lastRunAt', dataIndex: 'lastRunAt', title: $t('gainos.tasks.colLastRun'), width: 170 },
  { key: 'actions', dataIndex: 'actions', title: $t('gainos.tasks.colActions'), width: 210, fixed: 'right' as const },
]);
</script>

<template>
  <SourcingLayout :loading="loading" :load-error="error" :profiles="icpNameMap" :tasks="tasks" @retry="loadTasks">
    <template #actions>
      <Button @click="refresh">{{ $t('gainos.common.refresh') }}</Button>
    </template>
    <template #rail>
      <nav class="task-management-nav">
        <RouterLink :to="{ name: 'Tasks', query: { tab: 'plan', ...(requestedIcp ? { icp: requestedIcp } : {}) } }">
          {{ $t('gainosBuyerJourney.sourcing.plans') }}
        </RouterLink>
        <RouterLink :to="{ name: 'Tasks', query: { tab: 'manage' } }">{{ $t('gainosBuyerJourney.sourcing.taskManagement') }}</RouterLink>
      </nav>
    </template>

    <DispatchStatus :tasks="tasks" :task-id="activeTab === 'plan' ? planTask?.id : undefined"
      :plan-id="activeTab === 'plan' ? activePlan?.id : undefined" @settled="refreshDispatch" @recovered="refreshDispatch()" />
    <section v-if="activeTab === 'plan'" class="tasks-body" data-gs="icp-plans">
      <header class="tasks-header">
        <h2>{{ $t('gainosBuyerJourney.sourcing.plans') }}</h2>
        <RouterLink
          v-if="planProfile"
          :to="{ name: 'FindBuyers', query: { icp: planProfile.id } }"
        >{{ $t('gainosBuyerJourney.sourcing.openProfile') }}</RouterLink>
      </header>
      <div v-if="profilesError" class="tasks-body">
        <ErrorNotice :title="$t('gainosBuyerJourney.sourcing.profileListError')" :next="profilesError.title" />
        <Button class="justify-self-start" @click="loadProfiles">{{ $t('gainos.common.retry') }}</Button>
      </div>
      <Skeleton v-else-if="profilesLoading" active :paragraph="{ rows: 2 }" />
      <template v-else>
        <div class="tasks-form">
          <label v-if="icps.length">
            <span>{{ $t('gainosBuyerJourney.sourcing.selectProfile') }}</span>
            <GsSelect
              :aria-label="$t('gainosBuyerJourney.sourcing.selectProfile')"
              :disabled="planBusy"
              :value="planProfile?.id"
              :options="icps.map((profile) => ({ label: profile.name, value: profile.id }))"
              @change="selectProfile"
            />
          </label>
          <label v-if="plans.length > 1">
            <span>{{ $t('gainosBuyerJourney.sourcing.planHistory') }}</span>
            <GsSelect
              :aria-label="$t('gainosBuyerJourney.sourcing.planHistory')"
              :disabled="planBusy"
              :value="activePlan?.id"
              :options="plans.map((plan) => ({ label: `${$t('gainos.findBuyers.version', { version: plan.version })} · ${fmtTime(plan.createdAt)}`, value: plan.id }))"
              @change="selectPlan"
            />
          </label>
        </div>
        <div v-if="!planProfile" class="tasks-body">
          <p class="tk__muted">{{ $t('gainosBuyerJourney.sourcing.activeProfileRequired') }}</p>
          <RouterLink :to="{ name: 'FindBuyers' }">{{ $t('gainos.findBuyers.title') }}</RouterLink>
        </div>
        <template v-else>
          <Alert
            v-if="isPreviewProfile"
            :description="$t('gainos.findBuyers.planPreviewModeDesc')"
            :message="$t('gainos.findBuyers.previewNoSaveNoSend')"
            data-gs="plan-preview-mode-alert"
            show-icon
            type="info"
          />
          <p v-else-if="planProfile.status !== 'ACTIVE'" class="tk__muted">{{ $t('gainosBuyerJourney.sourcing.activeProfileRequired') }}</p>
          <p v-else-if="accessLoaded && !canManage" class="tk__muted">{{ $t('gainosBuyerJourney.profile.notPermitted') }}</p>
          <Alert
            v-if="confirmationReceipt"
            :message="$t('gainosBuyerJourney.sourcing.confirmation.title')"
            data-gs="plan-confirmation-receipt"
            type="info"
          >
            <template #description>
              <dl class="m-0 mb-1 grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-3 gap-y-1">
                <template v-for="[label, value] in confirmationRows" :key="label">
                  <dt class="font-semibold">{{ label }}</dt>
                  <dd class="m-0 min-w-0 [overflow-wrap:anywhere]">{{ value }}</dd>
                </template>
              </dl>
              <p v-if="confirmationReceipt.profileChanged" class="text-[13px] text-[var(--gs-fg-2)]">
                {{ $t('gainosBuyerJourney.sourcing.confirmation.profileChanged') }}
              </p>
              <p v-if="confirmationReceipt.costCents !== null" class="text-[13px] text-[var(--gs-fg-2)]">
                {{ $t('gainosBuyerJourney.sourcing.confirmation.costNote') }}
              </p>
            </template>
          </Alert>
          <div v-if="plansError" class="tasks-body">
            <ErrorNotice :title="$t('gainosBuyerJourney.sourcing.planError')" :next="plansError.title" />
            <Button class="justify-self-start" @click="loadPlans(planProfile.id)">{{ $t('gainos.common.retry') }}</Button>
          </div>
          <Skeleton v-else-if="plansLoading" active :paragraph="{ rows: 3 }" />
          <template v-else>
            <ErrorNotice v-if="operationError && !dialog" v-bind="operationError" />
            <Alert
              v-if="route.query.edited === '1' && plans.length"
              :message="$t('gainosBuyerJourney.sourcing.planNeedsRefresh')"
              show-icon
              type="info"
            />
            <QueryPlanSummary
              v-if="activePlan"
              :key="activePlan.id"
              :plan="activePlan"
              :preview-only="isPreviewProfile"
              :managed="managed !== false && planProfile?.status === 'ACTIVE'"
              :review="scopePreview"
              :receipt="scopeReceipt"
              :failure="scopeFailure"
              :checking="checkingScope"
              :confirming="confirmingScope"
              :can-confirm="canConfirmScope && !isDispatchPending(planRun?.run.dispatchState) && !planBusy"
              :confirmation-unknown="confirmationUnknown"
              @confirm="review.confirm"
              @refresh="review.refresh(true)"
            />
            <p v-else class="tk__muted">{{ $t(route.query.plan ? 'gainosBuyerJourney.sourcing.planMissing' : 'gainos.findBuyers.noPlans') }}</p>
            <p v-if="activePlan && pendingLaunch?.planId === activePlan.id" class="tk__muted" role="status">{{ $t('gainosBuyerJourney.sourcing.outcomeUnknown') }}</p>
            <p v-else-if="taskInProgress" class="tk__muted">{{ $t('gainosBuyerJourney.sourcing.progressBlocked') }}</p>
            <p v-else-if="planTask?.status === 'paused'" class="tk__muted">{{ $t('gainosBuyerJourney.sourcing.pausedBlocked') }}</p>
            <div class="tasks-actions">
              <Button
                v-if="canGeneratePlan"
                :disabled="planBusy"
                :data-gs="isPreviewProfile ? 'plan-generate-preview-btn' : 'plan-generate-btn'"
                :type="activePlan ? 'default' : 'primary'"
                @click="openDialog('generate')"
              >{{
                isPreviewProfile
                  ? $t(plans.length ? 'gainos.findBuyers.regeneratePlanPreview' : 'gainos.findBuyers.generatePlanPreview')
                  : $t(plans.length ? 'gainos.findBuyers.regeneratePlan' : 'gainosBuyerJourney.sourcing.emptyRunAction')
              }}</Button>
              <Button
                v-if="managed === false && canChangePlans && activePlan?.status === 'DRAFT'"
                :disabled="Boolean(confirmationReceipt)"
                :loading="planBusy"
                type="primary"
                @click="confirmPlan"
              >{{ $t('gainos.findBuyers.confirmPlan') }}</Button>
              <Button
                v-if="canChangePlans && activePlan && (managed ? scopePreview?.canExecute : managed === false && ['READY', 'EXECUTED'].includes(activePlan.status))"
                data-gs="plan-launch-btn"
                :disabled="!canLaunch || planBusy"
                type="primary"
                @click="openDialog('launch')"
              >{{ launchLabel }}</Button>
              <RouterLink v-if="planRun" class="tk__link" :to="taskRunLocation(planRun.task, planRun.run)">{{ $t('gainosBuyerJourney.profile.seeLast') }}</RouterLink>
              <RouterLink v-if="planTask" class="tk__link" :to="{ name: 'TaskDetail', params: { taskId: planTask.id }, query: { plan: activePlan?.id } }">{{ $t('gainosBuyerJourney.sourcing.thisPlanManaged') }}</RouterLink>
            </div>
          </template>
        </template>
      </template>
    </section>
    <section v-else-if="activeTab === 'manage'" class="tasks-body">
      <h2>{{ $t('gainosBuyerJourney.sourcing.taskManagement') }}</h2>
      <AsyncSection
        :loading="loading"
        :error="error"
        :empty="!loading && !error && tasks.length === 0"
        :loading-text="$t('gainos.common.loading')"
        :retry-text="$t('gainos.common.retry')"
        @retry="loadTasks"
      >
        <template #empty><p class="tk__muted">{{ $t('gainosBuyerJourney.sourcing.noTasks') }}</p></template>
      <Table
        :columns="columns"
        :data-source="tasks"
        :loading="false"
        :pagination="false"
        :scroll="{ x: 960 }"
        row-key="id"
        size="middle"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'name'">
            <RouterLink class="tk__link" :to="{ name: 'TaskDetail', params: { taskId: record.id } }">
              <strong>{{ record.name }}</strong>
            </RouterLink>
            <div class="tk__muted">
              {{ icpLabel(record.icpId) }}
            </div>
          </template>
          <template v-else-if="column.key === 'taskStatus'">
            <span class="gs-badge" :class="taskStatusBadgeClass(record.status)" data-gs="task-row-status">
              {{ $t(taskStatusLabelKey(record.status)) }}
            </span>
          </template>
          <template v-else-if="column.key === 'status'">
            <span v-if="latestRun(record as AcquisitionTaskView)" class="gs-badge" :class="runBadgeClass(latestRun(record as AcquisitionTaskView)!.status)">
              {{ dispatchLabel(latestRun(record as AcquisitionTaskView)!, runLabel) }}
            </span>
            <span v-else class="tk__muted">{{ $t('gainos.tasks.noRun') }}</span>
          </template>
          <template v-else-if="column.key === 'lastRunAt'">
            {{ fmtTime(record.lastRunAt) }}
          </template>
          <template v-else-if="column.key === 'actions'">
            <Space :size="8" wrap>
              <RouterLink
                v-if="latestRun(record as AcquisitionTaskView)?.runId"
                class="tk__link"
                :to="`/runs/${latestRun(record as AcquisitionTaskView)!.runId}`"
              >
                {{ $t('gainosBuyerJourney.sourcing.resultReady') }}
              </RouterLink>
              <Button
                v-if="canManage && record.status !== 'archived'"
                :loading="busyTaskId === record.id"
                data-gs="task-row-toggle-pause"
                size="small"
                @click="toggleTaskPause(record as AcquisitionTaskView)"
              >
                {{ record.status === 'paused' ? $t('gainosB4.tasks.resume') : $t('gainosB4.tasks.pause') }}
              </Button>
              <Button
                v-if="canManage && record.status !== 'archived'"
                :disabled="busyTaskId === record.id || (record as AcquisitionTaskView).runs.some(r => isDispatchPending(r.dispatchState))"
                danger
                data-gs="task-row-archive"
                size="small"
                @click="archiveTask(record as AcquisitionTaskView)"
              >
                {{ $t('gainosB4.tasks.archive') }}
              </Button>
            </Space>
          </template>
        </template>
      </Table>
      </AsyncSection>
    </section>
    <section v-else class="tasks-body">
      <template v-if="newestRun && !error && !loading">
        <h2>{{ newestRun.task.name }}</h2>
        <p class="tk__muted">{{ dispatchLabel(newestRun.run, runLabel) }} · {{ fmtTime(newestRun.run.startedAt) }}</p>
        <RouterLink class="tk__link" :to="taskRunLocation(newestRun.task, newestRun.run)">{{ $t('gainosBuyerJourney.profile.seeLast') }}</RouterLink>
      </template>
      <template v-else-if="!error && !loading">
        <h2>{{ $t('gainos.findBuyers.noRuns') }}</h2>
        <RouterLink v-if="activeProfiles[0]" class="tk__link" :to="sourcingPlansLocation(activeProfiles[0].id)">{{ $t('gainosBuyerJourney.sourcing.emptyRunAction') }}</RouterLink>
        <RouterLink v-else class="tk__link" :to="{ name: 'FindBuyers' }">{{ $t('gainos.findBuyers.title') }}</RouterLink>
      </template>
      <h2 v-else>{{ $t('gainosBuyerJourney.sourcing.chooseRun') }}</h2>
    </section>

    <Modal
      :open="Boolean(dialog)"
      :title="
        dialogKind === 'generate'
          ? $t(isPreviewProfile ? 'gainos.findBuyers.generatePlanPreview' : 'gainosBuyerJourney.sourcing.generateConfirmTitle')
          : $t(activePlan?.status === 'EXECUTED' ? 'gainosBuyerJourney.sourcing.retryTitle' : 'gainosBuyerJourney.sourcing.startTitle')
      "
      :ok-text="
        dialogKind === 'generate'
          ? $t(isPreviewProfile ? 'gainos.findBuyers.generatePlanPreview' : 'gainosBuyerJourney.sourcing.emptyRunAction')
          : launchLabel
      "
      :cancel-text="$t('gainos.common.cancel')"
      :confirm-loading="planBusy"
      :ok-button-props="{ disabled: dialogKind === 'launch' && !canLaunch }"
      :closable="!planBusy"
      :mask-closable="!planBusy"
      :keyboard="!planBusy"
      @cancel="cancelDialog"
      @ok="dialogKind === 'generate' ? generatePlan() : launchPlan()"
    >
      <div class="tasks-body">
        <p>{{
          dialogKind === 'generate'
            ? $t(isPreviewProfile ? 'gainos.findBuyers.planPreviewBannerDesc' : 'gainosBuyerJourney.sourcing.generateConfirm')
            : $t(activePlan?.status === 'EXECUTED' ? 'gainosBuyerJourney.sourcing.retryConfirm' : 'gainosBuyerJourney.sourcing.startConfirm')
        }}</p>
        <dl v-if="dialogKind === 'launch'" class="tasks__estimate">
          <dt>{{ $t('gainosBuyerJourney.sourcing.estimateCost') }}</dt>
          <dd>{{ launchEstimatedCost === null ? $t('gainosBuyerJourney.sourcing.unknownCoverage') : `${launchEstimatedCost}¢` }}</dd>
          <dt>{{ $t('gainosBuyerJourney.sourcing.estimateDuration') }}</dt>
          <dd>{{ $t('gainosBuyerJourney.sourcing.initialEstimateUnknown') }}</dd>
          <dt>{{ $t('gainosBuyerJourney.sourcing.estimateCoverage') }}</dt>
          <dd>{{ launchEstimatedVolume === null ? $t('gainosBuyerJourney.sourcing.unknownCoverage') : launchEstimatedVolume }}</dd>
        </dl>
        <QueryPlanSummary v-if="dialogKind === 'launch' && managed !== false" managed
          :review="scopePreview" :checking="checkingScope" :failure="scopeFailure"
          :confirming="planBusy" :confirmation-unknown="confirmationUnknown" @refresh="review.refresh(true)" />
        <label v-if="dialogKind === 'launch'" class="tk__field">
          <span>{{ $t('gainosBuyerJourney.sourcing.deliveryTarget') }}</span>
          <GsSelect
            :aria-label="$t('gainosBuyerJourney.sourcing.deliveryTarget')"
            :disabled="planBusy"
            :value="deliveryTarget"
            :options="[
              { label: '100', value: 100 },
              { label: '200', value: 200 },
              { label: '500', value: 500 },
              { label: '1000', value: 1000 },
              { label: $t('gainosBuyerJourney.sourcing.deliveryTargetAll'), value: 'all' },
            ]"
            @change="setDeliveryTarget"
          />
        </label>
        <label v-if="dialogKind === 'launch'" class="tk__field">
          <span>{{ $t('gainosBuyerJourney.sourcing.resumeRunId') }}</span>
          <Input
            v-model:value="resumeRunId"
            :disabled="planBusy"
            :placeholder="$t('gainosBuyerJourney.sourcing.resumeRunIdHint')"
            allow-clear
          />
        </label>
        <ErrorNotice v-if="operationError" v-bind="operationError" />
      </div>
    </Modal>
  </SourcingLayout>
</template>

<style scoped>
.tasks-body { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 12px; min-width: 0; overflow-wrap: anywhere; }
.tasks-body :deep(.gas) { grid-template-columns: minmax(0, 1fr); }
.tasks-body h2 { margin: 0; color: var(--gs-fg); font-size: 19px; font-weight: 600; }
.tasks-body p { margin: 0; }
.tasks__estimate {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 6px 14px;
  margin: 8px 0 0;
  padding: 10px 12px;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  color: var(--gs-fg-muted);
  font-size: 12.5px;
}
.tasks__estimate dd { margin: 0; color: var(--gs-fg-2); }
.tasks-header, .tasks-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
.tasks-header { justify-content: space-between; }
.tasks-actions { justify-content: flex-end; padding-top: 10px; border-top: 1px solid var(--gs-border); }
.tasks-form { display: flex; flex-wrap: wrap; gap: 8px 14px; }
.tasks-form label { display: grid; min-width: min(100%, 210px); gap: 4px; color: var(--gs-fg-muted); }
.task-management-nav { display: grid; gap: 4px; }
.task-management-nav a { display: inline-flex; align-items: center; min-height: 40px; color: var(--gs-accent-fg); }
.tk__muted { color: var(--gs-fg-subtle); font-size: 13px; }
.tk__link { color: var(--gs-accent-fg); font-weight: 600; text-decoration: none; }
.tk__link:hover { text-decoration: underline; }
</style>
