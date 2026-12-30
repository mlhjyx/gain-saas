<script setup lang="ts">
import { IridescentBadge } from '@/components/visual';
import SettingsReadError from './SettingsReadError.vue';
import { ChannelBrandIcon } from '@/assets/brand';
import { errorFormatter } from '@/utils/api-error';
import { formatDateTime as displayTime } from '@/utils/format';
import { verifiedChannel, matchesRevokeTarget, mayRevoke, remainingReasons } from '@/domains/settings/dnc';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  Activity,
  Ban,
  CheckCircle2,
  Copy,
  FileCheck2,
  PhoneCall,
  Plus,
  RefreshCw,
  Scale,
  Search,
  ShieldAlert,
  ShieldCheck,
  Undo2,
} from '@lucide/vue';
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  activateOutreachTemplate,
  approveOutreachTemplate,
  checkWorkspaceDncChannels,
  closeOutreachBreaker,
  createCallBase,
  createLegalReview,
  createOutreachTemplate,
  evaluateOutreachHealth,
  getContactConsent,
  getOutreachFooterSettings,
  getOutreachHealth,
  getOutreachT1Readiness,
  listCallBases,
  listLegalReviews,
  listOutreachTemplates,
  listWorkspaceDncSuppressions,
  recordContactConsent,
  recoverOutreachBreaker,
  retireOutreachTemplate,
  revokeWorkspaceDnc,
  submitOutreachTemplateReview,
  suppressWorkspaceDnc,
  updateOutreachFooterSettings,
  type OutreachTemplateItem,
} from '@/api/domains/settings';
import type { OutreachBreakerItem } from '@/api/domains/workspace';
import { queryKeys } from '@/api/query-keys';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiInput,
  UiSelect,
  UiTabs,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
import { useSessionStore } from '@/stores/session';
import { copyText } from '@/utils/clipboard';
import { createUuidV4 } from '@/utils/id';

const write = useWriteIntent();
const { t, te } = useI18n();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const isAdmin = computed(() => sessionStore.isAdmin);

const activeSubtab = ref<'health' | 'dnc' | 'templates' | 'consents'>('health');
const subtabItems = computed<TabOption[]>(() => [
  { value: 'health', label: t('settings.compliance.subtabs.health') },
  { value: 'dnc', label: t('settings.compliance.subtabs.dnc') },
  { value: 'templates', label: t('settings.compliance.subtabs.templates') },
  { value: 'consents', label: t('settings.compliance.subtabs.consents') },
]);

const formatError = errorFormatter(() => t('common.unknownError'));

const formatDateTime = (raw: unknown) => displayTime(raw, t('settings.common.none'));

async function handleCopyText(text: string) {
  const ok = await copyText(text);
  if (ok) toast.success(t('settings.common.copied'));
  else toast.error(t('settings.common.copyFailed'));
}

// ============================================================================
// 1. 发信健康度 & 熔断器 & T1 就绪态
// ============================================================================

const healthQuery = useQuery({
  queryKey: queryKeys.settings.health(),
  queryFn: ({ signal }) => getOutreachHealth(signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'health'),
  staleTime: 15_000,
});

const readinessQuery = useQuery({
  queryKey: queryKeys.settings.t1Readiness(),
  queryFn: ({ signal }) => getOutreachT1Readiness(signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'health'),
  staleTime: 30_000,
});

const breakers = computed<OutreachBreakerItem[]>(() => {
  const rows = healthQuery.data.value?.breakers;
  return Array.isArray(rows) ? rows : [];
});
const hasHealthResult = computed(() => healthQuery.isSuccess.value && Array.isArray(healthQuery.data.value?.breakers));
const healthEvents = computed(() => {
  const rows = healthQuery.data.value?.events;
  return Array.isArray(rows) ? rows : [];
});
const readinessEntries = computed(() => {
  const data = readinessQuery.data.value;
  if (!data || typeof data !== 'object') return [];
  return Object.entries(data)
    .filter(([, val]) => {
      if (val === undefined) return false;
      if (Array.isArray(val) && val.length === 0) return false;
      return true;
    })
    .slice(0, 8);
});

function readinessLabel(key: string): string {
  switch (key) {
    case 'ready': return t('settings.compliance.health.readiness.ready');
    case 'dnsOk': return t('settings.compliance.health.readiness.dnsOk');
    case 'mailboxReady': return t('settings.compliance.health.readiness.mailboxReady');
    case 'legalApproved': return t('settings.compliance.health.readiness.legalApproved');
    case 'sendEnabled': return t('settings.compliance.health.readiness.sendEnabled');
    case 'shadowMode': return t('settings.compliance.health.readiness.shadowMode');
    case 'smtpConfigured': return t('settings.compliance.health.readiness.smtpConfigured');
    case 'fromDomain': return t('settings.compliance.health.readiness.fromDomain');
    default: return t('settings.compliance.health.readiness.other');
  }
}

function formatReadinessValue(key: string, val: unknown): string {
  if ((key === 'sendEnabled' || key === 'shadowMode') && typeof val === 'boolean') {
    return val ? t('settings.common.yes') : t('settings.common.no');
  }
  if (val === true) return t('settings.channels.domains.pass');
  if (val === false) return t('settings.channels.domains.fail');
  if (val === null || val === undefined || val === '') return t('settings.common.none');
  if (Array.isArray(val)) {
    const primitives = val.every(
      (item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean',
    );
    if (primitives) {
      const head = val.slice(0, 3).map(String).join(', ');
      return val.length > 3 ? `${head} (+${val.length - 3})` : head;
    }
    return String(val.length);
  }
  if (typeof val === 'object') {
    const keys = Object.keys(val as Record<string, unknown>);
    return keys.length === 0 ? t('settings.common.none') : String(keys.length);
  }
  return String(val);
}

const evaluateHealthMutation = useMutation({
  mutationFn: () => evaluateOutreachHealth(),
  onSuccess: () => {
    toast.success(t('settings.compliance.health.evaluatedToast'));
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.settings.health() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.settings.t1Readiness() }),
    ]);
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const breakerDialogOpen = ref(false);
const breakerActionMode = ref<'recover' | 'close'>('recover');
const breakerTarget = ref<OutreachBreakerItem | null>(null);
const breakerReason = ref('');

function openBreakerDialog(item: OutreachBreakerItem, mode: 'recover' | 'close') {
  breakerTarget.value = item;
  breakerActionMode.value = mode;
  breakerReason.value = '';
  breakerDialogOpen.value = true;
}

const breakerMutation = useMutation({
  mutationFn: () => {
    const target = breakerTarget.value;
    const reason = breakerReason.value.trim();
    if (!target) throw new Error('missing breaker');
    if (!reason) throw new Error(t('settings.common.reasonRequired'));
    return breakerActionMode.value === 'recover'
      ? recoverOutreachBreaker(target.scope, target.scopeRef, reason)
      : closeOutreachBreaker(target.scope, target.scopeRef, reason);
  },
  onSuccess: () => {
    breakerDialogOpen.value = false;
    toast.success(
      breakerActionMode.value === 'recover'
        ? t('settings.compliance.health.recoveredToast')
        : t('settings.compliance.health.closedToast'),
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.health() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

function breakerTone(state: string): 'success' | 'warning' | 'danger' | 'neutral' {
  const s = state.toUpperCase();
  if (s === 'CLOSED') return 'success';
  if (s === 'HALF_OPEN') return 'warning';
  if (s === 'OPEN') return 'danger';
  return 'neutral';
}

function breakerStateLabel(state: string): string {
  const s = state.toUpperCase();
  if (s === 'CLOSED') return t('settings.compliance.health.stateClosed');
  if (s === 'HALF_OPEN') return t('settings.compliance.health.stateHalfOpen');
  if (s === 'OPEN') return t('settings.compliance.health.stateOpen');
  return t('settings.channelDesk.statusUnknown');
}

function breakerScopeLabel(scope: string) {
  switch (scope) {
    case 'mailbox': return t('settings.channelDesk.mailboxScope');
    case 'domain': return t('settings.channelDesk.domainScope');
    case 'workspace': return t('settings.channelDesk.workspaceScope');
    default: return t('settings.channelDesk.sendingScope');
  }
}

function friendlyChannel(item: OutreachBreakerItem) {
  if (item.scope === 'domain' && /^[\w.-]+\.[a-z]{2,}$/i.test(item.scopeRef)) return item.scopeRef;
  return item.scope === 'mailbox' && /^[^\s@]+@[^\s@]+$/.test(item.scopeRef) ? item.scopeRef : '';
}

// ============================================================================
// 2. 工作空间 DNC 禁联名单（红线 3） + 渠道资格预检
// ============================================================================

function dncChannel(value: unknown) {
  const name = String(value ?? '—').toLowerCase();
  return name === 'email' || name === 'phone' || name === 'whatsapp' ? name : null;
}

const dncChannelFilter = ref('all');
const dncChannelFilterOptions = computed<SelectOption[]>(() => [
  { value: 'all', label: t('settings.common.all') },
  { value: 'email', label: t('settings.compliance.dnc.channels.email') },
  { value: 'phone', label: t('settings.compliance.dnc.channels.phone') },
  { value: 'whatsapp', label: t('settings.compliance.dnc.channels.whatsapp') },
]);
const dncTypeOptions = computed<SelectOption[]>(() => [
  { value: 'email', label: t('settings.compliance.dnc.channels.email') },
  { value: 'phone', label: t('settings.compliance.dnc.channels.phone') },
  { value: 'whatsapp', label: t('settings.compliance.dnc.channels.whatsapp') },
]);

const dncQueryParams = computed(() => ({
  limit: 50,
  ...(dncChannelFilter.value !== 'all' ? { type: dncChannelFilter.value } : {}),
}));

const dncQuery = useQuery({
  queryKey: computed(() => queryKeys.settings.dncQuery(dncQueryParams.value)),
  queryFn: ({ signal }) => listWorkspaceDncSuppressions(dncQueryParams.value, signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'dnc'),
  staleTime: 15_000,
});

const dncItems = computed<Array<Record<string, unknown>>>(() => {
  const raw = dncQuery.data.value;
  if (!raw) return [];
  const list = raw.suppressions ?? raw.items ?? raw.data;
  return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [];
});

const dncAddOpen = ref(false);
const dncAddForm = reactive({
  type: 'email',
  value: '',
  sourceEventId: '',
});

const suppressDncMutation = useMutation({
  mutationFn: () =>
    suppressWorkspaceDnc({
      type: dncAddForm.type,
      value: dncAddForm.value.trim(),
      reason: 'recipient_request',
      ...(dncAddForm.sourceEventId.trim() ? { sourceEventId: dncAddForm.sourceEventId.trim() } : {}),
    }),
  onSuccess: () => {
    dncAddOpen.value = false;
    dncAddForm.value = '';
    dncAddForm.sourceEventId = '';
    toast.success(t('settings.compliance.dnc.addedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.dnc() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const dncRevokeOpen = ref(false);
const dncRevokeTarget = ref<Record<string, unknown> | null>(null);
const dncRevokeValue = ref('');
const activeReasons = ref<string[]>([]);

function reasonLabels(reasons: unknown, fallback?: unknown) {
  return (Array.isArray(reasons) && reasons.length ? reasons : [fallback]).map(reason => {
    const key = `settings.compliance.dnc.reasons.${String(reason).replace(/^tenant:/, '')}`;
    return te(key) ? t(key) : String(reason ?? '—');
  }).join(', ');
}

const revokeMatches = computed(() => !!dncRevokeTarget.value &&
  matchesRevokeTarget(dncRevokeTarget.value, dncRevokeValue.value));
const canConfirmRevoke = computed(() => {
  const item = dncRevokeTarget.value;
  return dncRevokeOpen.value && !!item && isAdmin.value && !dncQuery.isError.value && !dncQuery.isFetching.value &&
    revokeMatches.value && dncItems.value.some(row => row.id === item.id && row.type === item.type &&
      row.value === item.value && row.targetSignalId === item.targetSignalId && mayRevoke(row));
});

function openRevokeDnc(item: Record<string, unknown>) {
  if (!mayRevoke(item) || revokeDncMutation.isPending.value) return;
  dncRevokeTarget.value = item;
  dncRevokeValue.value = '';
  dncRevokeOpen.value = true;
}

const revokeDncMutation = useMutation({
  mutationFn: async () => {
    const item = dncRevokeTarget.value;
    if (!item || !canConfirmRevoke.value) throw new Error(t('common.unverifiedCheck'));
    const type = item.type;
    const payload = { type, value: item.value };
    const result = type === 'email'
      ? await write(`dnc:${item.targetSignalId}`, { ...payload, targetSignalId: item.targetSignalId },
          (body, revokeCommandId) => revokeWorkspaceDnc({ ...body, revokeCommandId }))
      : await revokeWorkspaceDnc(payload);
    const receipt = result.suppression as Record<string, unknown> | undefined;
    if (result.revoked !== true || !receipt || receipt.type !== type || receipt.id !== item.id ||
        receipt.value !== item.value || (type === 'email' && receipt.targetSignalId === item.targetSignalId)) {
      clearPrecheck();
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings.dnc() });
      throw new Error(t('common.unverifiedCheck'));
    }
    return result;
  },
  onSuccess: (result) => {
    activeReasons.value = remainingReasons(result);
    clearPrecheck();
    dncRevokeOpen.value = false;
    dncRevokeValue.value = '';
    if (activeReasons.value.length) toast.warning(t('common.remainingReasons') + ' · ' + reasonLabels(activeReasons.value));
    else toast.success(t('settings.compliance.dnc.revokedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.dnc() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const precheckType = ref('email');
const precheckValue = ref('');
const precheckResults = ref<Array<Record<string, unknown>>>([]);

let checkSeq = 0;
const unverified = ref(false);
function clearPrecheck() {
  ++checkSeq;
  precheckResults.value = [];
  unverified.value = false;
}
watch([precheckValue, precheckType, () => sessionStore.workspaceId], clearPrecheck, { flush: 'sync' });

const precheckMutation = useMutation({
  mutationFn: async () => {
    clearPrecheck();
    const seq = checkSeq;
    const generation = sessionStore.sessionGeneration;
    const workspaceId = sessionStore.workspaceId;
    const type = precheckType.value;
    const value = precheckValue.value.trim();
    const checkId = type === 'email' ? createUuidV4() : undefined;
    try {
      const response = await checkWorkspaceDncChannels({ channels: [{ type, value }], workspaceId }, checkId);
      const row = await verifiedChannel(response, type, value, workspaceId, checkId);
      if (seq !== checkSeq || generation !== sessionStore.sessionGeneration || workspaceId !== sessionStore.workspaceId) return;
      if (row) precheckResults.value = [row];
      else unverified.value = true;
    } catch (err) {
      if (seq !== checkSeq || generation !== sessionStore.sessionGeneration) return;
      unverified.value = true;
      toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
    }
  },
});

function refreshSubtab() {
  const groups = {
    health: [healthQuery, readinessQuery], dnc: [dncQuery],
    templates: [footerQuery, templatesQuery, legalReviewsQuery], consents: [callBasesQuery],
  };
  for (const query of groups[activeSubtab.value]) void query.refetch();
}

// ============================================================================
// 3. 外发页脚配置 + 模板流转 + 法审记录
// ============================================================================

const footerQuery = useQuery({
  queryKey: queryKeys.settings.footerSettings(),
  queryFn: ({ signal }) => getOutreachFooterSettings(signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'templates'),
  staleTime: 30_000,
});

const footerForm = reactive({
  usPostalAddress: '',
  resetUsPostalAddressToAuto: false,
  frSourceNoticeTemplate: '',
});

watch(
  () => footerQuery.data.value,
  (val) => {
    if (!val) return;
    footerForm.usPostalAddress = val.usPostalAddress ?? '';
    footerForm.frSourceNoticeTemplate = val.frSourceNoticeTemplate ?? '';
    footerForm.resetUsPostalAddressToAuto = false;
  },
  { immediate: true },
);

const saveFooterMutation = useMutation({
  mutationFn: () =>
    updateOutreachFooterSettings({
      ...(footerForm.resetUsPostalAddressToAuto
        ? { resetUsPostalAddressToAuto: true }
        : { usPostalAddress: footerForm.usPostalAddress.trim() || null }),
      frSourceNoticeTemplate: footerForm.frSourceNoticeTemplate.trim() || null,
    }),
  onSuccess: () => {
    toast.success(t('settings.compliance.footer.savedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.footerSettings() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// 模板与法审
const templateKindFilter = ref('all');
const templateStateFilter = ref('all');

const templateKindOptions = computed<SelectOption[]>(() => [
  { value: 'email_first', label: t('settings.compliance.templates.kinds.email_first') },
  { value: 'email_followup', label: t('settings.compliance.templates.kinds.email_followup') },
  { value: 'email_footer', label: t('settings.compliance.templates.kinds.email_footer') },
  { value: 'phone_script', label: t('settings.compliance.templates.kinds.phone_script') },
  { value: 'consent_wording', label: t('settings.compliance.templates.kinds.consent_wording') },
]);
const templateKindFilterOptions = computed<SelectOption[]>(() => [
  { value: 'all', label: t('settings.common.all') },
  ...templateKindOptions.value,
]);
const templateStateFilterOptions = computed<SelectOption[]>(() => [
  { value: 'all', label: t('settings.common.all') },
  { value: 'DRAFT', label: t('settings.compliance.templates.states.DRAFT') },
  { value: 'IN_REVIEW', label: t('settings.compliance.templates.states.IN_REVIEW') },
  { value: 'APPROVED', label: t('settings.compliance.templates.states.APPROVED') },
  { value: 'ACTIVE', label: t('settings.compliance.templates.states.ACTIVE') },
  { value: 'RETIRED', label: t('settings.compliance.templates.states.RETIRED') },
]);

const templateQueryParams = computed(() => ({
  ...(templateKindFilter.value !== 'all' ? { kind: templateKindFilter.value } : {}),
  ...(templateStateFilter.value !== 'all' ? { state: templateStateFilter.value } : {}),
}));

const templatesQuery = useQuery({
  queryKey: computed(() => queryKeys.settings.templatesQuery(templateQueryParams.value)),
  queryFn: ({ signal }) => listOutreachTemplates(templateQueryParams.value, signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'templates'),
  staleTime: 20_000,
});

const legalReviewsQuery = useQuery({
  queryKey: queryKeys.settings.legalReviews(),
  queryFn: ({ signal }) => listLegalReviews(undefined, signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'templates'),
  staleTime: 20_000,
});

const templates = computed<OutreachTemplateItem[]>(() => templatesQuery.data.value ?? []);
const legalReviews = computed(() => legalReviewsQuery.data.value ?? []);

const createTemplateOpen = ref(false);
const templateForm = reactive({
  kind: 'email_first' as 'email_first' | 'email_followup' | 'email_footer' | 'phone_script' | 'consent_wording',
  jurisdiction: 'ALL',
  language: 'en',
  subject: '',
  body: '',
});

const createTemplateMutation = useMutation({
  mutationFn: () =>
    createOutreachTemplate({
      kind: templateForm.kind,
      jurisdiction: templateForm.jurisdiction.trim() || 'ALL',
      language: templateForm.language.trim() || 'en',
      ...(templateForm.subject.trim() ? { subject: templateForm.subject.trim() } : {}),
      body: templateForm.body.trim(),
    }),
  onSuccess: () => {
    createTemplateOpen.value = false;
    templateForm.subject = '';
    templateForm.body = '';
    toast.success(t('settings.compliance.templates.createdToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.templates() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const submitReviewMutation = useMutation({
  mutationFn: (id: string) => submitOutreachTemplateReview(id),
  onSuccess: () => {
    toast.success(t('settings.compliance.templates.submittedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.templates() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const approveDialogOpen = ref(false);
const approveTemplateTarget = ref<OutreachTemplateItem | null>(null);
const approveLegalReviewId = ref('');

function optionLabel(options: SelectOption[], value: unknown) {
  return options.find(option => option.value === value)?.label ?? String(value ?? '—');
}

const approveReviewSelectOptions = computed<SelectOption[]>(() =>
  legalReviews.value
    .filter((r) => typeof r.id === 'string')
    .map((r) => ({
      value: String(r.id),
      label: `${optionLabel(reviewVerdictOptions.value, r.verdict)} · ${String(r.reviewerName ?? r.id)} (${optionLabel(reviewSubjectOptions.value, r.subjectKind)})`,
    })),
);

function openApproveDialog(tpl: OutreachTemplateItem) {
  approveTemplateTarget.value = tpl;
  approveLegalReviewId.value = approveReviewSelectOptions.value[0]?.value ?? '';
  approveDialogOpen.value = true;
}

const approveTemplateMutation = useMutation({
  mutationFn: () => {
    if (!approveTemplateTarget.value) throw new Error('missing template');
    return approveOutreachTemplate(approveTemplateTarget.value.id, approveLegalReviewId.value.trim());
  },
  onSuccess: () => {
    approveDialogOpen.value = false;
    toast.success(t('settings.compliance.templates.approvedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.templates() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const activateTemplateMutation = useMutation({
  mutationFn: (id: string) => activateOutreachTemplate(id),
  onSuccess: () => {
    toast.success(t('settings.compliance.templates.activatedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.templates() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

const retireTemplateMutation = useMutation({
  mutationFn: (id: string) => retireOutreachTemplate(id),
  onSuccess: () => {
    toast.success(t('settings.compliance.templates.retiredToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.templates() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// 登记法审记录
const createReviewOpen = ref(false);
const reviewSubjectOptions = computed<SelectOption[]>(() => [
  { value: 'email_template', label: t('settings.compliance.legalReviews.subjectKinds.email_template') },
  { value: 'phone_script', label: t('settings.compliance.legalReviews.subjectKinds.phone_script') },
  { value: 'consent_wording', label: t('settings.compliance.legalReviews.subjectKinds.consent_wording') },
  { value: 'lia_letter', label: t('settings.compliance.legalReviews.subjectKinds.lia_letter') },
]);
const reviewReviewerKindOptions = computed<SelectOption[]>(() => [
  { value: 'LAWYER', label: t('settings.compliance.legalReviews.reviewerKinds.LAWYER') },
  { value: 'OWNER_RISK_ACCEPTANCE', label: t('settings.compliance.legalReviews.reviewerKinds.OWNER_RISK_ACCEPTANCE') },
]);
const reviewVerdictOptions = computed<SelectOption[]>(() => [
  { value: 'APPROVED', label: t('settings.compliance.legalReviews.verdicts.APPROVED') },
  { value: 'CONDITIONS', label: t('settings.compliance.legalReviews.verdicts.CONDITIONS') },
  { value: 'REJECTED', label: t('settings.compliance.legalReviews.verdicts.REJECTED') },
]);

const legalReviewForm = reactive({
  subjectKind: 'email_template',
  reviewerKind: 'LAWYER',
  documentHash: '',
  reviewerName: '',
  reviewerFirm: '',
  scope: '',
  verdict: 'APPROVED',
  conditions: '',
  documentRef: '',
});

const createLegalReviewMutation = useMutation({
  mutationFn: () =>
    createLegalReview({
      subjectKind: legalReviewForm.subjectKind,
      reviewerKind: legalReviewForm.reviewerKind,
      documentHash: legalReviewForm.documentHash.trim(),
      reviewerName: legalReviewForm.reviewerName.trim(),
      reviewerFirm: legalReviewForm.reviewerFirm.trim(),
      reviewedAt: new Date().toISOString(),
      scope: legalReviewForm.scope.trim(),
      verdict: legalReviewForm.verdict,
      ...(legalReviewForm.conditions.trim() ? { conditions: legalReviewForm.conditions.trim() } : {}),
      documentRef: legalReviewForm.documentRef.trim(),
    }),
  onSuccess: () => {
    createReviewOpen.value = false;
    legalReviewForm.documentHash = '';
    legalReviewForm.documentRef = '';
    legalReviewForm.conditions = '';
    toast.success(t('settings.compliance.legalReviews.createdToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.legalReviews() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// ============================================================================
// 4. 联系人同意台账 & DE 电话推定同意依据
// ============================================================================

const consentLookupRef = ref('');
const consentLookupResult = ref<Record<string, unknown> | null>(null);
const consentLookupLoading = ref(false);

async function lookupContactConsent() {
  const refId = consentLookupRef.value.trim();
  if (!refId) return;
  consentLookupLoading.value = true;
  try {
    consentLookupResult.value = await getContactConsent(refId);
  } catch (err) {
    toast.error(t('settings.common.actionFailed', { reason: formatError(err) }));
  } finally {
    consentLookupLoading.value = false;
  }
}

const consentDialogOpen = ref(false);
const consentStatusOptions = computed<SelectOption[]>(() => [
  { value: 'OPT_IN', label: t('settings.compliance.consents.statuses.OPT_IN') },
  { value: 'OPT_OUT', label: t('settings.compliance.consents.statuses.OPT_OUT') },
  { value: 'UNKNOWN', label: t('settings.compliance.consents.statuses.UNKNOWN') },
]);
const consentForm = reactive({
  contactRef: '',
  status: 'OPT_IN' as 'OPT_IN' | 'OPT_OUT' | 'UNKNOWN',
  source: '',
  lawfulBasis: '',
});

const recordConsentMutation = useMutation({
  mutationFn: () =>
    recordContactConsent({
      contactRef: consentForm.contactRef.trim(),
      status: consentForm.status,
      source: consentForm.source.trim(),
      lawfulBasis: consentForm.lawfulBasis.trim(),
    }),
  onSuccess: (res) => {
    consentDialogOpen.value = false;
    consentLookupRef.value = consentForm.contactRef.trim();
    consentLookupResult.value = res;
    toast.success(t('settings.compliance.consents.recordedToast'));
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});

// DE 拨号依据
const callBaseFilterRef = ref('');
const callBasesQuery = useQuery({
  queryKey: computed(() => queryKeys.settings.callBases(callBaseFilterRef.value.trim() || undefined)),
  queryFn: ({ signal }) => listCallBases(callBaseFilterRef.value.trim() || undefined, signal),
  enabled: computed(() => isAdmin.value && activeSubtab.value === 'consents'),
  staleTime: 20_000,
});
const callBases = computed(() => callBasesQuery.data.value ?? []);

const callTriggerOptions = computed<SelectOption[]>(() => [
  { value: 'fair_visit', label: t('settings.compliance.callBases.triggers.fair_visit') },
  { value: 'inbound_inquiry', label: t('settings.compliance.callBases.triggers.inbound_inquiry') },
  { value: 'existing_customer', label: t('settings.compliance.callBases.triggers.existing_customer') },
  { value: 'published_buying_role', label: t('settings.compliance.callBases.triggers.published_buying_role') },
  { value: 'association_member', label: t('settings.compliance.callBases.triggers.association_member') },
  { value: 'referral', label: t('settings.compliance.callBases.triggers.referral') },
  { value: 'public_procurement', label: t('settings.compliance.callBases.triggers.public_procurement') },
]);

const callBaseDialogOpen = ref(false);
const callBaseForm = reactive({
  contactRef: '',
  phoneE164: '',
  companyName: '',
  contactRole: '',
  triggerType: 'fair_visit',
  triggerNote: '',
  relevanceStatement: '',
  collectedSourceUrl: '',
  scriptTemplateId: '',
  legalReviewId: '',
  reviewedBy: '',
});

const createCallBaseMutation = useMutation({
  mutationFn: () => {
    const nowIso = new Date().toISOString();
    return createCallBase({
      contactRef: callBaseForm.contactRef.trim(),
      phoneE164: callBaseForm.phoneE164.trim(),
      companyName: callBaseForm.companyName.trim(),
      ...(callBaseForm.contactRole.trim() ? { contactRole: callBaseForm.contactRole.trim() } : {}),
      triggerType: callBaseForm.triggerType,
      triggerEvidence: { summary: callBaseForm.triggerNote.trim() },
      ...(callBaseForm.relevanceStatement.trim()
        ? { relevanceStatement: callBaseForm.relevanceStatement.trim(), relevanceConfirmed: true }
        : {}),
      collectedSourceUrl: callBaseForm.collectedSourceUrl.trim(),
      collectedAt: nowIso,
      scriptTemplateId: callBaseForm.scriptTemplateId.trim(),
      legalReviewId: callBaseForm.legalReviewId.trim(),
      reviewedBy: callBaseForm.reviewedBy.trim(),
      reviewedAt: nowIso,
    });
  },
  onSuccess: () => {
    callBaseDialogOpen.value = false;
    toast.success(t('settings.compliance.callBases.createdToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.callBases() });
  },
  onError: (err) => toast.error(t('settings.common.actionFailed', { reason: formatError(err) })),
});
</script>

<template>
  <div class="space-y-6" data-gs="settings-compliance-tab">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <UiTabs v-model="activeSubtab" variant="underline" :items="subtabItems" class="min-w-0 max-w-full overflow-x-auto whitespace-nowrap" />
      <UiButton
        variant="ghost"
        size="xs"
        @click="refreshSubtab"
      >
        <RefreshCw :size="13" />
        {{ t('settings.common.refresh') }}
      </UiButton>
    </div>

    <!-- ================================================================ -->
    <!-- 子区 1：发信健康度与 6 重门禁熔断 -->
    <!-- ================================================================ -->
    <div v-if="activeSubtab === 'health'" class="space-y-5" data-gs="settings-compliance-health">
      <section class="space-y-4 rounded-xl border border-border-subtle p-4 sm:p-5">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div class="flex items-start gap-3">
            <IridescentBadge icon="shield" :size="40" variant="mint" />
            <div class="space-y-0.5">
              <h2 class="font-display text-base font-semibold text-ink-primary">
                {{ t('settings.compliance.health.title') }}
              </h2>
              <p class="text-xs text-ink-secondary">{{ t('settings.compliance.health.desc') }}</p>
            </div>
          </div>
          <UiButton
            variant="primary"
            size="sm"
            :loading="evaluateHealthMutation.isPending.value"
            data-gs="settings-evaluate-health-btn"
            @click="evaluateHealthMutation.mutate()"
          >
            <Activity :size="14" />
            {{
              evaluateHealthMutation.isPending.value
                ? t('settings.compliance.health.evaluatingBtn')
                : t('settings.compliance.health.evaluateBtn')
            }}
          </UiButton>
        </div>

        <SettingsReadError v-if="readinessQuery.isError.value" :busy="readinessQuery.isFetching.value"
          :message="t('settings.compliance.health.readinessUnavailable')" @retry="readinessQuery.refetch()" />
        <details v-else-if="readinessEntries.length > 0" class="space-y-2 border-t border-border-subtle pt-3">
          <summary class="cursor-pointer text-xs font-semibold text-ink-secondary">
            {{ t('settings.compliance.health.readinessTitle') }}
          </summary>
          <div class="gs-gate-strip">
            <span
              v-for="[key, val] in readinessEntries"
              :key="key"
              class="gs-gate-pill"
              :class="key === 'shadowMode' ? 'gs-triad-slate' : val === true ? 'gs-triad-mint' : val === false ? 'gs-triad-amber' : 'gs-triad-slate'"
            >
              {{ readinessLabel(key) }} · {{ formatReadinessValue(key, val) }}
            </span>
          </div>
        </details>
      </section>

      <section class="overflow-hidden rounded-xl border border-border-subtle">
        <div class="border-b border-border-subtle px-5 py-3.5">
          <h3 class="font-display text-sm font-semibold text-ink-primary">
            {{ t('settings.compliance.health.breakersTitle') }}
          </h3>
        </div>
        <div v-if="healthQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
          {{ t('settings.common.loading') }}
        </div>
        <SettingsReadError v-else-if="!hasHealthResult" :busy="healthQuery.isFetching.value"
          :message="t('settings.channelDesk.healthUnavailable')" @retry="healthQuery.refetch()" />
        <div v-else-if="breakers.length === 0" class="p-8 text-center">
          <div class="mx-auto inline-flex size-11 items-center justify-center rounded-xl border border-pine-border bg-pine-bg text-pine-ink">
            <ShieldCheck :size="22" />
          </div>
          <h4 class="mt-3 text-sm font-semibold text-ink-primary">
            {{ t('settings.compliance.health.noBreakersTitle') }}
          </h4>
          <p class="mt-1 text-xs text-ink-secondary">
            {{ t('settings.compliance.health.noBreakersDesc') }}
          </p>
        </div>
        <div v-else class="divide-y divide-border-subtle">
          <div
            v-for="item in breakers"
            :key="`${item.scope}:${item.scopeRef}`"
            class="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
            data-gs="settings-breaker-row"
          >
            <div class="flex min-w-0 items-start gap-3">
              <IridescentBadge icon="shield" :size="32" :variant="item.state === 'CLOSED' ? 'mint' : 'peach'" />
              <div class="min-w-0 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="wrap-anywhere text-sm font-semibold text-ink-primary">{{ friendlyChannel(item) || breakerScopeLabel(item.scope) }}</span>
                  <UiBadge :tone="breakerTone(item.state)" dot>{{ breakerStateLabel(item.state) }}</UiBadge>
                </div>
                <p class="text-xs text-ink-secondary">{{ formatDateTime(item.updatedAt) }}</p>
                <details class="text-xs text-ink-secondary">
                  <summary class="cursor-pointer">{{ t('settings.channelDesk.protectionDetails') }}</summary>
                  <p class="mt-1 wrap-anywhere">{{ breakerScopeLabel(item.scope) }} · {{ item.scopeRef }}</p>
                  <p v-if="item.reason" class="wrap-anywhere">{{ item.reason }}</p>
                </details>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <UiButton
                v-if="item.state.toUpperCase() !== 'CLOSED'"
                variant="outline"
                size="xs"
                @click="openBreakerDialog(item, 'recover')"
              >
                {{ t('settings.compliance.health.recoverBtn') }}
              </UiButton>
              <UiButton
                v-if="item.state.toUpperCase() !== 'CLOSED'"
                variant="emerald"
                size="xs"
                @click="openBreakerDialog(item, 'close')"
              >
                {{ t('settings.compliance.health.closeBtn') }}
              </UiButton>
            </div>
          </div>
        </div>
      </section>

      <details v-if="hasHealthResult" class="space-y-3 rounded-xl border border-border-subtle p-4 sm:p-5">
        <summary class="cursor-pointer text-sm font-semibold text-ink-primary">
          {{ t('settings.compliance.health.eventsTitle') }}
        </summary>
        <p v-if="healthEvents.length === 0" class="text-xs text-ink-muted">
          {{ t('settings.compliance.health.noEvents') }}
        </p>
        <ul v-else class="gs-clean-list text-xs">
          <li v-for="(ev, idx) in healthEvents.slice(0, 12)" :key="idx" class="py-2.5">
            <span class="font-mono text-ink-primary">{{ String(ev.type ?? ev.kind ?? ev.action ?? 'event') }}</span>
            <span class="ml-2 text-ink-secondary">{{ String(ev.reason ?? ev.message ?? JSON.stringify(ev)) }}</span>
          </li>
        </ul>
      </details>
    </div>

    <!-- ================================================================ -->
    <!-- 子区 2：工作空间 DNC 禁联名单（红线 3） + 渠道预检 -->
    <!-- ================================================================ -->
    <div v-else-if="activeSubtab === 'dnc'" class="space-y-5" data-gs="settings-compliance-dnc">
      <p v-if="activeReasons.length" role="alert" class="gs-panel-brass p-3">
        {{ t('common.remainingReasons') }} · {{ reasonLabels(activeReasons) }}
      </p>
      <section class="overflow-hidden border-b border-border-subtle">
        <div class="flex flex-col gap-3 border-b border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div class="flex items-start gap-3">
            <div class="inline-flex size-9 shrink-0 items-center justify-center rounded-md border border-cinnabar-border bg-cinnabar-bg text-cinnabar-ink">
              <Ban :size="18" />
            </div>
            <div class="space-y-0.5">
              <h2 class="font-display text-base font-semibold text-ink-primary">
                {{ t('settings.compliance.dnc.title') }}
              </h2>
              <p class="text-xs text-ink-secondary">{{ t('settings.compliance.dnc.desc') }}</p>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <UiSelect v-model="dncChannelFilter" :options="dncChannelFilterOptions" />
            <UiButton variant="primary" size="sm" data-gs="settings-dnc-add-btn" @click="dncAddOpen = true">
              <Plus :size="14" />
              {{ t('settings.compliance.dnc.addBtn') }}
            </UiButton>
          </div>
        </div>

        <div v-if="dncQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
          {{ t('settings.common.loading') }}
        </div>
        <SettingsReadError v-else-if="dncQuery.isError.value" :busy="dncQuery.isFetching.value"
          :message="formatError(dncQuery.error.value)" @retry="dncQuery.refetch()" />
        <div v-else-if="dncItems.length === 0" class="p-9 text-center">
          <h3 class="text-sm font-semibold text-ink-primary">{{ t('settings.compliance.dnc.emptyTitle') }}</h3>
          <p class="mx-auto mt-1 max-w-md text-xs text-ink-secondary">
            {{ t('settings.compliance.dnc.emptyDesc') }}
          </p>
        </div>
        <div v-else class="divide-y divide-border-subtle">
          <div
            v-for="(item, idx) in dncItems"
            :key="String(item.id ?? item.valueHash ?? idx)"
            class="flex flex-col gap-3 px-3 py-3.5 hover:bg-surface-hover sm:flex-row sm:items-center sm:justify-between"
            data-gs="settings-dnc-row"
          >
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <template v-if="dncChannel(item.type ?? item.channel)">
                  <ChannelBrandIcon :name="dncChannel(item.type ?? item.channel)!" :size="16" />
                  <span class="text-xs">{{ t(`settings.compliance.dnc.channels.${dncChannel(item.type ?? item.channel)}`) }}</span>
                </template>
                <span v-else class="text-xs">{{ String(item.type ?? item.channel ?? '—') }}</span>
                <span class="font-mono text-xs font-medium text-ink-primary">
                  {{ String(item.maskedValue ?? item.value ?? '—') }}
                </span>
                <UiBadge :tone="mayRevoke(item) ? 'warning' : 'danger'">
                  {{
                    mayRevoke(item)
                      ? t('settings.compliance.dnc.revocableBadge')
                      : t('settings.compliance.dnc.lockedBadge')
                  }}
                </UiBadge>
              </div>
              <p class="text-xs text-ink-muted">
                {{ reasonLabels(item.activeReasons, item.reason) }} · {{ formatDateTime(String(item.suppressedAt ?? item.createdAt ?? '')) }}
              </p>
            </div>
            <UiButton
              v-if="mayRevoke(item)"
              variant="outline"
              size="xs"
              @click="openRevokeDnc(item)"
            >
              <Undo2 :size="12" />
              {{ t('settings.compliance.dnc.revokeBtn') }}
            </UiButton>
          </div>
        </div>
      </section>

      <!-- 渠道资格预检 -->
      <section class="space-y-4 border-b border-border-subtle py-4" data-gs="settings-dnc-precheck">
        <div class="space-y-0.5">
          <h3 class="font-display text-sm font-semibold text-ink-primary">
            {{ t('settings.compliance.dnc.precheckTitle') }}
          </h3>
          <p class="text-xs text-ink-secondary">{{ t('settings.compliance.dnc.precheckDesc') }}</p>
        </div>
        <form class="flex flex-col gap-3 sm:flex-row sm:items-center" @submit.prevent="precheckMutation.mutate()">
          <UiSelect v-model="precheckType" :options="dncTypeOptions" class="sm:w-36" />
          <UiInput
            v-model="precheckValue"
            class="flex-1"
            :placeholder="t('settings.compliance.dnc.fieldValuePlaceholder')"
            required
          />
          <UiButton
            type="submit"
            variant="primary"
            size="md"
            :loading="precheckMutation.isPending.value"
            :disabled="!precheckValue.trim()"
          >
            <Search :size="14" />
            {{ t('settings.compliance.dnc.precheckBtn') }}
          </UiButton>
        </form>

        <p v-if="unverified" role="alert">{{ t('common.unverifiedCheck') }}</p>
        <div v-if="precheckResults.length > 0" role="status" class="space-y-2">
          <div
            v-for="(res, idx) in precheckResults"
            :key="idx"
            class="flex flex-wrap items-center justify-between gap-2 rounded-md border px-4 py-3 text-sm"
            :class="res.suppressed ? 'border-cinnabar-border bg-cinnabar-bg text-cinnabar-ink' : 'border-pine-border bg-pine-bg text-pine-ink'"
          >
            <span class="inline-flex items-center gap-1.5 font-semibold">
              <ShieldAlert v-if="res.suppressed" :size="14" />
              <CheckCircle2 v-else :size="14" />
              {{
                res.suppressed
                  ? t('settings.compliance.dnc.precheckBlocked')
                  : t('settings.compliance.dnc.precheckAllowed')
              }}
            </span>
            <span class="font-mono text-[11px]">
              {{ reasonLabels(res.reasons, res.reason) }}
            </span>
          </div>
        </div>
      </section>
    </div>

    <!-- ================================================================ -->
    <!-- 子区 3：外发页脚 + 模板流转 + 法审记录 -->
    <!-- ================================================================ -->
    <div v-else-if="activeSubtab === 'templates'" class="space-y-6" data-gs="settings-compliance-templates">
      <!-- 外发页脚配置 -->
      <section class="space-y-4 border-b border-border-subtle py-5" data-gs="settings-footer-config">
        <div class="space-y-0.5">
          <h2 class="font-display text-base font-semibold text-ink-primary">
            {{ t('settings.compliance.footer.title') }}
          </h2>
          <p class="text-xs text-ink-secondary">{{ t('settings.compliance.footer.desc') }}</p>
        </div>

        <p v-if="footerQuery.isPending.value" role="status" class="text-sm text-ink-muted">{{ t('settings.common.loading') }}</p>
        <SettingsReadError v-else-if="footerQuery.isError.value" :busy="footerQuery.isFetching.value"
          :message="formatError(footerQuery.error.value)" @retry="footerQuery.refetch()" />
        <form v-else class="space-y-3.5" @submit.prevent="saveFooterMutation.mutate()">
          <div class="space-y-1.5">
            <label for="settings-us-postal-address" class="text-xs font-medium text-ink-secondary">
              {{ t('settings.compliance.footer.usAddressLabel') }}
            </label>
            <UiInput
              id="settings-us-postal-address"
              v-model="footerForm.usPostalAddress"
              :disabled="footerForm.resetUsPostalAddressToAuto"
              :placeholder="t('settings.compliance.footer.usAddressPlaceholder')"
            />
            <p v-if="footerQuery.data.value?.effectiveUsPostalAddress" class="text-xs text-ink-muted">
              {{
                t('settings.compliance.footer.effectiveUsAddress', {
                  address: footerQuery.data.value.effectiveUsPostalAddress,
                })
              }}
            </p>
            <label class="inline-flex items-center gap-2 text-xs text-ink-secondary">
              <input v-model="footerForm.resetUsPostalAddressToAuto" type="checkbox" />
              {{ t('settings.compliance.footer.resetToAutoLabel') }}
            </label>
          </div>

          <div class="space-y-1.5">
            <label for="settings-fr-notice" class="text-xs font-medium text-ink-secondary">
              {{ t('settings.compliance.footer.frNoticeLabel') }}
            </label>
            <textarea
              id="settings-fr-notice"
              v-model="footerForm.frSourceNoticeTemplate"
              rows="3"
              class="w-full rounded-sm border border-border-default bg-surface p-3 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
              :placeholder="t('settings.compliance.footer.frNoticePlaceholder')"
            />
          </div>

          <div class="flex justify-end">
            <UiButton type="submit" variant="primary" size="sm" :disabled="footerQuery.isFetching.value" :loading="saveFooterMutation.isPending.value">
              {{ t('settings.common.save') }}
            </UiButton>
          </div>
        </form>
      </section>

      <!-- 外联内容模板 -->
      <section class="overflow-hidden border-b border-border-subtle" data-gs="settings-templates-section">
        <div class="flex flex-col gap-3 border-b border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div class="flex items-start gap-3">
            <div class="inline-flex size-7 shrink-0 items-center justify-center text-brand-ink">
              <FileCheck2 :size="18" />
            </div>
            <div class="space-y-0.5">
              <h2 class="font-display text-base font-semibold text-ink-primary">
                {{ t('settings.compliance.templates.title') }}
              </h2>
              <p class="text-xs text-ink-secondary">{{ t('settings.compliance.templates.desc') }}</p>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <UiSelect v-model="templateKindFilter" :options="templateKindFilterOptions" />
            <UiSelect v-model="templateStateFilter" :options="templateStateFilterOptions" />
            <UiButton variant="primary" size="sm" @click="createTemplateOpen = true">
              <Plus :size="14" />
              {{ t('settings.compliance.templates.createBtn') }}
            </UiButton>
          </div>
        </div>

        <div v-if="templatesQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
          {{ t('settings.common.loading') }}
        </div>
        <SettingsReadError v-else-if="templatesQuery.isError.value" :busy="templatesQuery.isFetching.value"
          :message="formatError(templatesQuery.error.value)" @retry="templatesQuery.refetch()" />
        <div v-else-if="templates.length === 0" class="p-9 text-center">
          <h3 class="text-sm font-semibold text-ink-primary">{{ t('settings.compliance.templates.emptyTitle') }}</h3>
          <p class="mx-auto mt-1 max-w-md text-xs text-ink-secondary">
            {{ t('settings.compliance.templates.emptyDesc') }}
          </p>
        </div>
        <div v-else class="divide-y divide-border-subtle">
          <article
            v-for="tpl in templates"
            :key="tpl.id"
            class="flex flex-col gap-3 px-5 py-4 lg:flex-row lg:items-start lg:justify-between"
            data-gs="settings-template-row"
          >
            <div class="min-w-0 flex-1 space-y-1.5">
              <div class="flex flex-wrap items-center gap-2">
                <UiBadge :tone="tpl.state === 'ACTIVE' ? 'success' : tpl.state === 'RETIRED' ? 'neutral' : 'info'" dot>
                  {{ optionLabel(templateStateFilterOptions, tpl.state) }}
                </UiBadge>
                <UiBadge tone="neutral">{{ optionLabel(templateKindOptions, tpl.kind) }}</UiBadge>
                <UiBadge tone="neutral">{{ tpl.jurisdiction || 'ALL' }} · {{ tpl.language }}</UiBadge>
                <span v-if="tpl.version" class="font-mono text-xs text-ink-muted">v{{ tpl.version }}</span>
              </div>
              <p v-if="tpl.subject" class="text-sm font-semibold text-ink-primary">{{ tpl.subject }}</p>
              <p class="line-clamp-2 text-xs leading-relaxed text-ink-secondary">{{ tpl.body }}</p>
            </div>

            <div class="flex shrink-0 flex-wrap items-center gap-1.5">
              <UiButton
                v-if="tpl.contentHash"
                variant="ghost"
                size="xs"
                @click="handleCopyText(tpl.contentHash)"
              >
                <Copy :size="12" />
                {{ t('settings.compliance.templates.copyHashBtn') }}
              </UiButton>
              <UiButton
                v-if="tpl.state === 'DRAFT'"
                variant="outline"
                size="xs"
                :loading="submitReviewMutation.isPending.value"
                @click="submitReviewMutation.mutate(tpl.id)"
              >
                {{ t('settings.compliance.templates.submitReviewBtn') }}
              </UiButton>
              <UiButton
                v-if="tpl.state === 'IN_REVIEW'"
                variant="primary"
                size="xs"
                @click="openApproveDialog(tpl)"
              >
                {{ t('settings.compliance.templates.approveBtn') }}
              </UiButton>
              <UiButton
                v-if="tpl.state === 'APPROVED'"
                variant="emerald"
                size="xs"
                :loading="activateTemplateMutation.isPending.value"
                @click="activateTemplateMutation.mutate(tpl.id)"
              >
                {{ t('settings.compliance.templates.activateBtn') }}
              </UiButton>
              <UiButton
                v-if="tpl.state === 'ACTIVE' || tpl.state === 'APPROVED'"
                variant="outline"
                size="xs"
                :loading="retireTemplateMutation.isPending.value"
                @click="retireTemplateMutation.mutate(tpl.id)"
              >
                {{ t('settings.compliance.templates.retireBtn') }}
              </UiButton>
            </div>
          </article>
        </div>
      </section>

      <!-- 法审记录台账 -->
      <section class="overflow-hidden border-b border-border-subtle" data-gs="settings-legal-reviews">
        <div class="flex flex-col gap-3 border-b border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div class="flex items-start gap-3">
            <div class="inline-flex size-7 shrink-0 items-center justify-center text-brand-ink">
              <Scale :size="18" />
            </div>
            <div class="space-y-0.5">
              <h2 class="font-display text-base font-semibold text-ink-primary">
                {{ t('settings.compliance.legalReviews.title') }}
              </h2>
              <p class="text-xs text-ink-secondary">{{ t('settings.compliance.legalReviews.desc') }}</p>
            </div>
          </div>
          <UiButton variant="primary" size="sm" @click="createReviewOpen = true">
            <Plus :size="14" />
            {{ t('settings.compliance.legalReviews.createBtn') }}
          </UiButton>
        </div>

        <div v-if="legalReviewsQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
          {{ t('settings.common.loading') }}
        </div>
        <SettingsReadError v-else-if="legalReviewsQuery.isError.value" :busy="legalReviewsQuery.isFetching.value"
          :message="formatError(legalReviewsQuery.error.value)" @retry="legalReviewsQuery.refetch()" />
        <div v-else-if="legalReviews.length === 0" class="p-8 text-center">
          <h3 class="text-sm font-semibold text-ink-primary">{{ t('settings.compliance.legalReviews.emptyTitle') }}</h3>
          <p class="mt-1 text-xs text-ink-secondary">{{ t('settings.compliance.legalReviews.emptyDesc') }}</p>
        </div>
        <div v-else class="divide-y divide-border-subtle">
          <div
            v-for="(rev, idx) in legalReviews"
            :key="String(rev.id ?? idx)"
            class="flex flex-col gap-2 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <UiBadge :tone="rev.verdict === 'APPROVED' ? 'success' : rev.verdict === 'REJECTED' ? 'danger' : 'warning'">
                  {{ optionLabel(reviewVerdictOptions, rev.verdict) }}
                </UiBadge>
                <UiBadge tone="neutral">{{ optionLabel(reviewSubjectOptions, rev.subjectKind) }}</UiBadge>
                <span class="text-xs font-medium text-ink-primary">
                  {{ String(rev.reviewerName ?? '—') }} · {{ String(rev.reviewerFirm ?? '—') }}
                </span>
              </div>
              <p class="text-xs text-ink-muted">
                {{ String(rev.scope ?? '—') }} · {{ String(rev.documentRef ?? '') }}
              </p>
            </div>
            <UiButton
              v-if="typeof rev.id === 'string'"
              variant="ghost"
              size="xs"
              @click="handleCopyText(rev.id)"
            >
              <Copy :size="12" />
              {{ t('settings.common.copy') }}
            </UiButton>
          </div>
        </div>
      </section>
    </div>

    <!-- ================================================================ -->
    <!-- 子区 4：联系人同意台账 & DE 拨号依据 -->
    <!-- ================================================================ -->
    <div v-else class="space-y-6" data-gs="settings-compliance-consents">
      <section class="space-y-4 border-b border-border-subtle py-5">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div class="space-y-0.5">
            <h2 class="font-display text-base font-semibold text-ink-primary">
              {{ t('settings.compliance.consents.title') }}
            </h2>
            <p class="text-xs text-ink-secondary">{{ t('settings.compliance.consents.desc') }}</p>
          </div>
          <UiButton variant="primary" size="sm" @click="consentDialogOpen = true">
            <Plus :size="14" />
            {{ t('settings.compliance.consents.recordBtn') }}
          </UiButton>
        </div>

        <form class="flex flex-col gap-2.5 sm:flex-row" @submit.prevent="lookupContactConsent">
          <UiInput
            v-model="consentLookupRef"
            class="flex-1 font-mono text-xs"
            :placeholder="t('settings.compliance.consents.lookupPlaceholder')"
          />
          <UiButton
            type="submit"
            variant="outline"
            size="md"
            :loading="consentLookupLoading"
            :disabled="!consentLookupRef.trim()"
          >
            <Search :size="14" />
            {{ t('settings.compliance.consents.lookupBtn') }}
          </UiButton>
        </form>

        <div
          v-if="consentLookupResult"
          class="rounded-md border border-border-subtle bg-shell/60 p-4 text-xs"
        >
          <dl class="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div v-for="[k, v] in Object.entries(consentLookupResult)" :key="k">
              <dt class="font-mono text-[11px] text-ink-muted">{{ k }}</dt>
              <dd class="mt-0.5 break-all font-medium text-ink-primary">
                {{ typeof v === 'object' ? JSON.stringify(v) : String(v) }}
              </dd>
            </div>
          </dl>
        </div>
        <p v-else class="text-xs text-ink-muted">{{ t('settings.compliance.consents.lookupEmpty') }}</p>
      </section>

      <section class="overflow-hidden border-b border-border-subtle">
        <div class="flex flex-col gap-3 border-b border-border-subtle px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div class="flex items-start gap-3">
            <div class="inline-flex size-7 shrink-0 items-center justify-center text-brand-ink">
              <PhoneCall :size="18" />
            </div>
            <div class="space-y-0.5">
              <h2 class="font-display text-base font-semibold text-ink-primary">
                {{ t('settings.compliance.callBases.title') }}
              </h2>
              <p class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.desc') }}</p>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <UiInput
              v-model="callBaseFilterRef"
              class="h-8 w-56 font-mono text-xs"
              :placeholder="t('settings.compliance.callBases.filterPlaceholder')"
            />
            <UiButton variant="primary" size="sm" @click="callBaseDialogOpen = true">
              <Plus :size="14" />
              {{ t('settings.compliance.callBases.createBtn') }}
            </UiButton>
          </div>
        </div>

        <div v-if="callBasesQuery.isPending.value" class="p-8 text-center text-sm text-ink-muted">
          {{ t('settings.common.loading') }}
        </div>
        <SettingsReadError v-else-if="callBasesQuery.isError.value" :busy="callBasesQuery.isFetching.value"
          :message="formatError(callBasesQuery.error.value)" @retry="callBasesQuery.refetch()" />
        <div v-else-if="callBases.length === 0" class="p-8 text-center">
          <h3 class="text-sm font-semibold text-ink-primary">{{ t('settings.compliance.callBases.emptyTitle') }}</h3>
          <p class="mt-1 text-xs text-ink-secondary">{{ t('settings.compliance.callBases.emptyDesc') }}</p>
        </div>
        <div v-else class="divide-y divide-border-subtle">
          <div
            v-for="(cb, idx) in callBases"
            :key="String(cb.id ?? idx)"
            class="flex flex-col gap-1.5 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between"
          >
            <div class="space-y-0.5">
              <div class="flex flex-wrap items-center gap-2">
                <p class="text-sm font-medium text-ink-primary">{{ String(cb.companyName ?? '—') }}</p>
                <UiBadge tone="info">{{ optionLabel(callTriggerOptions, cb.triggerType) }}</UiBadge>
                <span class="font-mono text-xs text-ink-secondary">{{ String(cb.phoneE164 ?? '') }}</span>
              </div>
              <p class="text-xs text-ink-muted">
                {{ String(cb.reviewedBy ?? '—') }} · {{ formatDateTime(String(cb.validUntil ?? cb.createdAt ?? '')) }}
              </p>
            </div>
            <UiBadge tone="success">{{ String(cb.status ?? 'ACTIVE') }}</UiBadge>
          </div>
        </div>
      </section>
    </div>

    <!-- ================================================================ -->
    <!-- 弹窗集合（全部走 UiDialog） -->
    <!-- ================================================================ -->

    <!-- 熔断恢复 / 关闭弹窗 -->
    <UiDialog
      v-model:open="breakerDialogOpen"
      :title="
        breakerActionMode === 'recover'
          ? t('settings.compliance.health.recoverDialogTitle')
          : t('settings.compliance.health.closeDialogTitle')
      "
      :description="
        breakerActionMode === 'recover'
          ? t('settings.compliance.health.recoverDialogDesc', {
              scope: breakerScopeLabel(breakerTarget?.scope ?? ''),
              ref: breakerTarget ? friendlyChannel(breakerTarget) || t('settings.channelDesk.selectedChannel') : '',
            })
          : t('settings.compliance.health.closeDialogDesc', {
              scope: breakerScopeLabel(breakerTarget?.scope ?? ''),
              ref: breakerTarget ? friendlyChannel(breakerTarget) || t('settings.channelDesk.selectedChannel') : '',
            })
      "
    >
      <details v-if="breakerTarget && !friendlyChannel(breakerTarget)" class="mb-3 text-xs text-ink-secondary">
        <summary class="cursor-pointer">{{ t('settings.channelDesk.protectionDetails') }}</summary>
        <p class="mt-1 wrap-anywhere">{{ breakerTarget.scopeRef }}</p>
      </details>
      <div class="space-y-1.5">
        <label for="settings-breaker-reason" class="text-xs font-medium text-ink-secondary">{{ t('settings.common.reasonLabel') }}</label>
        <UiInput id="settings-breaker-reason" v-model="breakerReason" :placeholder="t('settings.common.reasonPlaceholder')" required />
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="breakerDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          :variant="breakerActionMode === 'recover' ? 'primary' : 'emerald'"
          size="sm"
          :loading="breakerMutation.isPending.value"
          :disabled="!breakerReason.trim()"
          @click="breakerMutation.mutate()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 新增 DNC 禁联 -->
    <UiDialog
      v-model:open="dncAddOpen"
      :title="t('settings.compliance.dnc.addDialogTitle')"
      :description="t('settings.compliance.dnc.addDialogDesc')"
    >
      <form id="dnc-add-form" class="space-y-3.5" @submit.prevent="suppressDncMutation.mutate()">
        <div class="space-y-1">
          <label class="text-xs font-medium text-ink-secondary">
            {{ t('settings.compliance.dnc.fieldChannel') }}
          </label>
          <UiSelect v-model="dncAddForm.type" :options="dncTypeOptions" class="w-full" />
        </div>
        <div class="space-y-1">
          <label class="text-xs font-medium text-ink-secondary">
            {{ t('settings.compliance.dnc.fieldValue') }}
          </label>
          <UiInput
            v-model="dncAddForm.value"
            :placeholder="t('settings.compliance.dnc.fieldValuePlaceholder')"
            required
          />
        </div>
        <div class="space-y-1">
          <label class="text-xs font-medium text-ink-secondary">
            {{ t('settings.compliance.dnc.fieldSourceEventId') }}
          </label>
          <UiInput v-model="dncAddForm.sourceEventId" />
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="dncAddOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="dnc-add-form"
          variant="danger"
          size="sm"
          :loading="suppressDncMutation.isPending.value"
          :disabled="!dncAddForm.value.trim()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 软撤回 DNC -->
    <UiDialog
      v-model:open="dncRevokeOpen"
      :title="t('settings.compliance.dnc.revokeDialogTitle')"
      :description="t('settings.compliance.dnc.revokeDialogDesc')"
    >
      <div class="space-y-1.5">
        <label class="text-xs font-medium text-ink-secondary">
          {{ t('settings.compliance.dnc.revokeValueHint') }}
        </label>
        <p class="break-all font-mono text-sm">{{ dncRevokeTarget?.maskedValue ?? dncRevokeTarget?.value }}</p>
        <UiInput v-model="dncRevokeValue" autocomplete="off" required
          :aria-label="t('settings.compliance.dnc.revokeValueHint')" :invalid="!!dncRevokeValue && !revokeMatches" />
        <p v-if="dncRevokeValue && !revokeMatches" role="alert" class="text-xs text-cinnabar-accent">
          {{ t('settings.compliance.dnc.revokeMismatch') }}
        </p>
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="dncRevokeOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :loading="revokeDncMutation.isPending.value"
          :disabled="!canConfirmRevoke"
          @click="revokeDncMutation.mutate()"
        >
          {{ t('settings.compliance.dnc.revokeBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 新建内容模板 -->
    <UiDialog v-model:open="createTemplateOpen" :title="t('settings.compliance.templates.createDialogTitle')">
      <form id="create-tpl-form" class="space-y-3" @submit.prevent="createTemplateMutation.mutate()">
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.compliance.templates.fieldKind') }}
            </label>
            <UiSelect v-model="templateForm.kind" :options="templateKindOptions" class="w-full" />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.compliance.templates.fieldJurisdiction') }}
            </label>
            <UiInput v-model="templateForm.jurisdiction" placeholder="ALL" />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.compliance.templates.fieldLanguage') }}
            </label>
            <UiInput v-model="templateForm.language" placeholder="en" required />
          </div>
          <div class="space-y-1">
            <label class="text-xs font-medium text-ink-secondary">
              {{ t('settings.compliance.templates.fieldSubject') }}
            </label>
            <UiInput v-model="templateForm.subject" />
          </div>
        </div>
        <div class="space-y-1">
          <label class="text-xs font-medium text-ink-secondary">
            {{ t('settings.compliance.templates.fieldBody') }}
          </label>
          <textarea
            v-model="templateForm.body"
            rows="5"
            required
            class="w-full rounded-sm border border-border-default bg-surface p-3 text-sm text-ink-primary focus-visible:border-brand-vivid focus-visible:outline-none"
          />
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="createTemplateOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="create-tpl-form"
          variant="primary"
          size="sm"
          :loading="createTemplateMutation.isPending.value"
          :disabled="!templateForm.body.trim()"
        >
          {{ t('settings.common.create') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 审批模板（关联法审 UUID） -->
    <UiDialog
      v-model:open="approveDialogOpen"
      :title="t('settings.compliance.templates.approveDialogTitle')"
      :description="t('settings.compliance.templates.approveDialogDesc')"
    >
      <div class="space-y-3">
        <div v-if="approveReviewSelectOptions.length > 0" class="space-y-1">
          <label class="text-xs font-medium text-ink-secondary">
            {{ t('settings.compliance.templates.legalReviewSelectLabel') }}
          </label>
          <UiSelect v-model="approveLegalReviewId" :options="approveReviewSelectOptions" class="w-full" />
        </div>
        <div class="space-y-1">
          <label class="text-xs font-medium text-ink-secondary">
            {{ t('settings.compliance.templates.legalReviewIdLabel') }}
          </label>
          <UiInput v-model="approveLegalReviewId" class="font-mono text-xs" required />
        </div>
      </div>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="approveDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          variant="emerald"
          size="sm"
          :loading="approveTemplateMutation.isPending.value"
          :disabled="!approveLegalReviewId.trim()"
          @click="approveTemplateMutation.mutate()"
        >
          {{ t('settings.common.confirm') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 登记法审记录 -->
    <UiDialog v-model:open="createReviewOpen" :title="t('settings.compliance.legalReviews.dialogTitle')">
      <form id="create-review-form" class="space-y-3" @submit.prevent="createLegalReviewMutation.mutate()">
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.legalReviews.fieldSubjectKind') }}</label>
            <UiSelect v-model="legalReviewForm.subjectKind" :options="reviewSubjectOptions" class="w-full" />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.legalReviews.fieldReviewerKind') }}</label>
            <UiSelect v-model="legalReviewForm.reviewerKind" :options="reviewReviewerKindOptions" class="w-full" />
          </div>
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.legalReviews.fieldDocumentHash') }}</label>
          <UiInput v-model="legalReviewForm.documentHash" class="font-mono text-xs" required />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.legalReviews.fieldReviewerName') }}</label>
            <UiInput v-model="legalReviewForm.reviewerName" required />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.legalReviews.fieldReviewerFirm') }}</label>
            <UiInput v-model="legalReviewForm.reviewerFirm" required />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.legalReviews.fieldVerdict') }}</label>
            <UiSelect v-model="legalReviewForm.verdict" :options="reviewVerdictOptions" class="w-full" />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.legalReviews.fieldDocumentRef') }}</label>
            <UiInput v-model="legalReviewForm.documentRef" required />
          </div>
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.legalReviews.fieldScope') }}</label>
          <UiInput v-model="legalReviewForm.scope" required />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.legalReviews.fieldConditions') }}</label>
          <UiInput v-model="legalReviewForm.conditions" />
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="createReviewOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="create-review-form"
          variant="primary"
          size="sm"
          :loading="createLegalReviewMutation.isPending.value"
          :disabled="!legalReviewForm.documentHash.trim() || !legalReviewForm.reviewerName.trim()"
        >
          {{ t('settings.common.save') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 录入联系人同意记录 -->
    <UiDialog v-model:open="consentDialogOpen" :title="t('settings.compliance.consents.recordDialogTitle')">
      <form id="consent-form" class="space-y-3" @submit.prevent="recordConsentMutation.mutate()">
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.consents.fieldContactRef') }}</label>
          <UiInput v-model="consentForm.contactRef" class="font-mono text-xs" required />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.consents.fieldStatus') }}</label>
          <UiSelect v-model="consentForm.status" :options="consentStatusOptions" class="w-full" />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.consents.fieldSource') }}</label>
          <UiInput
            v-model="consentForm.source"
            :placeholder="t('settings.compliance.consents.fieldSourcePlaceholder')"
            required
          />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.consents.fieldLawfulBasis') }}</label>
          <UiInput
            v-model="consentForm.lawfulBasis"
            :placeholder="t('settings.compliance.consents.fieldLawfulBasisPlaceholder')"
            required
          />
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="consentDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="consent-form"
          variant="primary"
          size="sm"
          :loading="recordConsentMutation.isPending.value"
          :disabled="!consentForm.contactRef.trim() || !consentForm.source.trim()"
        >
          {{ t('settings.common.save') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- 登记 DE 拨号依据 -->
    <UiDialog v-model:open="callBaseDialogOpen" :title="t('settings.compliance.callBases.dialogTitle')">
      <form id="call-basis-form" class="space-y-3" @submit.prevent="createCallBaseMutation.mutate()">
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.fieldContactRef') }}</label>
            <UiInput v-model="callBaseForm.contactRef" class="font-mono text-xs" required />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.fieldPhoneE164') }}</label>
            <UiInput v-model="callBaseForm.phoneE164" placeholder="+49301234567" required />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.fieldCompanyName') }}</label>
            <UiInput v-model="callBaseForm.companyName" required />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.fieldContactRole') }}</label>
            <UiInput v-model="callBaseForm.contactRole" />
          </div>
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.fieldTriggerType') }}</label>
          <UiSelect v-model="callBaseForm.triggerType" :options="callTriggerOptions" class="w-full" />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.fieldTriggerNote') }}</label>
          <UiInput v-model="callBaseForm.triggerNote" required />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.fieldRelevance') }}</label>
          <UiInput v-model="callBaseForm.relevanceStatement" />
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.fieldSourceUrl') }}</label>
          <UiInput v-model="callBaseForm.collectedSourceUrl" placeholder="https://..." required />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.fieldScriptTemplateId') }}</label>
            <UiInput v-model="callBaseForm.scriptTemplateId" class="font-mono text-xs" required />
          </div>
          <div class="space-y-1">
            <label class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.fieldLegalReviewId') }}</label>
            <UiInput v-model="callBaseForm.legalReviewId" class="font-mono text-xs" required />
          </div>
        </div>
        <div class="space-y-1">
          <label class="text-xs text-ink-secondary">{{ t('settings.compliance.callBases.fieldReviewedBy') }}</label>
          <UiInput v-model="callBaseForm.reviewedBy" required />
        </div>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="callBaseDialogOpen = false">
          {{ t('settings.common.cancel') }}
        </UiButton>
        <UiButton
          type="submit"
          form="call-basis-form"
          variant="primary"
          size="sm"
          :loading="createCallBaseMutation.isPending.value"
          :disabled="!callBaseForm.contactRef.trim() || !callBaseForm.phoneE164.trim()"
        >
          {{ t('settings.common.save') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
