<script lang="ts" setup>
/**
 * 邮件触达队列（单封直接建稿 + 可视化列表 + 勾选一键统一发送）：
 * - 「从线索建稿」上移为页面一级主操作，直接创建单封待发送邮件，无需先建批次；
 * - 候选线索严格仅拉取并展示已确认的「值得跟进」线索（queue=recommended 且 status ∈ QUALIFIED|CONTACTED|CONVERTED）；
 * - 承接完整档案包「打开邮箱」入口跳转，自动弹出「添加草稿」弹窗并预填当前线索、收件邮箱、主题与正文；
 * - 完整保留制裁显式拦截、非工作日提示窗、二次确认强制发送、状态栏圈 i 悬浮详情、回执核对与 T1 运维面板。
 */
import type {
  CampaignSummary,
  Lead,
  OutreachDraftInput,
  OutreachEmailView,
  OutreachEmailsListView,
  OutreachFooterSettingsView,
  OutreachPendingApprovalBatchView,
  OutreachT1ReadinessView,
  SellerDocument,
} from '#/api/gainos';
import type { SignalIcebreakerSuggestion, T1AttachmentRef } from '@gain-saas/shared';
import type { FormInstance, Rule } from 'ant-design-vue/es/form';

import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { Alert, Button, Checkbox, Form, Input, Modal, Select, Skeleton, Table, Tag, Tooltip } from 'ant-design-vue';

import {
  copyForError,
  EMBARGOED_COUNTRIES,
  requiresOutreachSourceNotice,
  formatDateTime,
  glossaryStatus,
  insertIcebreakerIntoBody,
  normalizeCountryCode,
  resolveD3JurisdictionPolicy,
  normalizeIcebreakerSuggestions,
  replaceDerivedNameGreeting,
  statusClass,
  T1_MAX_ATTACHMENT_BYTES,
  T1_MAX_ATTACHMENTS,
  validateT1Attachments,
} from '@gain-saas/shared';
import { Search, Settings } from '@vben/icons';
import { preferences } from '@vben/preferences';
import { useUserStore } from '@vben/stores';

import { failureText, gainosApi } from '#/api/gainos';
import { useReviewedComposer } from '#/api/reviewed-drafts';
import PageContainer from '#/components/gainos/page-container.vue';
import PageHeader from '#/components/gainos/page-header.vue';
import SdrIcon from '#/components/gainos/sdr-icon.vue';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { $t } from '#/locales';

import DeliverySelector from '../leads/DeliverySelector.vue';
import {
  CONFIRMED_RECOMMENDED_STATUSES,
  consumeOutreachComposeHandoff,
  draftStaleLabels,
  isConfirmedRecommendedLead,
  sourceDraftFailure,
  sourceDraftFields,
  verifyConfirmedRecommendedLead,
  type DraftChoice,
  type PreferredRecipientMatch,
} from '../leads/draft-handoff';
import HandoffReview from './handoff-review.vue';
import OutreachFooterSettingsPanel from './OutreachFooterSettingsPanel.vue';
import CommunicationLocalize from './communication-localize.vue';
import ReviewedDraftPicker from './reviewed-draft-picker.vue';
import T1OperationsPanel from './T1OperationsPanel.vue';

defineOptions({ name: 'OutreachBatches' });

const props = defineProps<{ embedded?: boolean; inbox?: boolean }>();

function tr(zh: string, en: string): string {
  return preferences.app.locale.startsWith('zh') ? zh : en;
}

const CONFIRMED_LEAD_STATUSES = CONFIRMED_RECOMMENDED_STATUSES;
type ConfirmedLeadStatus = (typeof CONFIRMED_LEAD_STATUSES)[number];

function newClientRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-8${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

const route = useRoute();
const router = useRouter();
const userStore = useUserStore();
const { isAdmin, can, loaded: accessLoaded, ensureLoaded } = useWorkspaceAccess();
const canDraftOutreach = computed(() => isAdmin.value || can('outreach.draft'));
const canApproveOutreach = computed(() => isAdmin.value || can('outreach.approve'));
const canSendOutreach = computed(() => isAdmin.value || can('outreach.send'));
const showReadOnlyHint = computed(
  () => accessLoaded.value && !isAdmin.value && !canDraftOutreach.value,
);

const emailList = ref<OutreachEmailsListView>({
  items: [],
  nextCursor: null,
  enterpriseApprovalRequired: false,
  counts: { all: 0, pending: 0, pendingApproval: 0, deferred: 0, sent: 0, failed: 0 },
  pendingApprovalBatches: [],
  handoffReviewBatchIds: [],
});
const loading = ref(true);
const loadingMore = ref(false);
const error = ref<{ title: string; why?: string; next?: string } | null>(null);
const notice = ref<string | null>(null);
const regenerateLead = ref<string>();
watch(notice, () => { regenerateLead.value = undefined; }, { flush: 'sync' });
const noticeTone = ref<'success' | 'warning'>('success');
const preselectBlockedMessage = ref<string | null>(null);
const busy = ref<string | null>(null);

// M10：企业审批逐封核对与拒绝原因弹窗状态
interface ApprovalReviewModalState {
  pending: Omit<OutreachPendingApprovalBatchView, 'drafts'> & {
    drafts?: Array<NonNullable<OutreachPendingApprovalBatchView['drafts']>[number] & {
      attachments?: T1AttachmentRef[];
    }>;
  };
  approvedDraftIds: string[];
  declineReason: string;
}
const approvalReviewModal = ref<ApprovalReviewModalState | null>(null);

// M11：建稿弹窗可选关联战役
const campaigns = ref<CampaignSummary[]>([]);
const campaignOptions = computed(() =>
  campaigns.value.map((c) => ({ value: c.id, label: c.name })),
);

type StatusFilter = 'all' | 'pending' | 'pendingApproval' | 'deferred' | 'sent' | 'failed';
const statusFilter = ref<StatusFilter>('all');
const searchQuery = ref('');
const selectedDraftIds = ref<string[]>([]);

interface SendWindowPromptItem {
  draftId: string;
  recipient: string;
  company: string;
  country: string;
  reason: string;
}

interface SendWindowPromptState {
  draftIds: string[];
  otherSendableCount: number;
  items: SendWindowPromptItem[];
  busyKey: string;
}
const windowPrompt = ref<SendWindowPromptState | null>(null);
interface SanctionsPromptState {
  marketing?: boolean;
  items: Array<{ recipient: string; company: string; code: string; reason: string }>;
  clearedDraftIds: string[];
  busyKey: string;
}
const sanctionsPrompt = ref<SanctionsPromptState | null>(null);
const evidencePrompt = ref<{
  draft: OutreachEmailView;
  purpose: string;
  basis: string;
  sourceRef: string;
  consentReplyId: string;
  consentQuote: string;
  saving: boolean;
  error: string;
} | null>(null);

function needsMarketingEvidence(draft: OutreachEmailView) {
  return isAdmin.value && !!draft.followupTouch && !EMBARGOED_COUNTRIES.has(normalizeCountryCode(draft.countryCode))
    && ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(draft.status)
    && resolveD3JurisdictionPolicy(draft.countryCode) !== 'OPT_OUT';
}

function openMarketingEvidence(draft: OutreachEmailView) {
  if (!needsMarketingEvidence(draft)) return;
  evidencePrompt.value = {
    draft, purpose: '', basis: '', sourceRef: '', consentReplyId: '', consentQuote: '', saving: false, error: '',
  };
}

watch(() => [userStore.userInfo?.workspaceId, userStore.userInfo?.id, isAdmin.value], () => {
  evidencePrompt.value = null;
});
watch([() => userStore.userInfo?.workspaceId, () => userStore.userInfo?.id], () => {
  hydrationSequence += 1;
  draftDialog.value = null;
  pickerIcpNamesRequestSequence += 1;
  pickerIcpNamesRequest = null;
  pickerIcpNamesRequestWorkspaceId = undefined;
  pickerIcpNamesWorkspaceId.value = undefined;
  pickerIcpNames.value = new Map();
});

async function saveMarketingEvidence(revoke = false) {
  const state = evidencePrompt.value;
  if (!state || state.saving || !needsMarketingEvidence(state.draft)) return;
  const { draft } = state;
  state.saving = true;
  state.error = '';
  try {
    await gainosApi.recordOutreachMarketingEvidence(draft.id, revoke ? { revoke: true } : {
      subject: draft.subject, body: draft.body, recipientEmail: draft.recipientEmail,
      purpose: state.purpose.trim(), basis: state.basis.trim(), sourceRef: state.sourceRef.trim(),
      ...(resolveD3JurisdictionPolicy(draft.countryCode) === 'CONSENT_REQUIRED'
        ? { consentReplyId: state.consentReplyId.trim(), consentQuote: state.consentQuote.trim() }
        : {}),
    });
    if (state !== evidencePrompt.value) return;
    evidencePrompt.value = null;
    noticeTone.value = 'success';
    notice.value = revoke ? $t('gainos.outreach.marketingEvidenceRevoked') : $t('gainos.outreach.marketingEvidenceSaved');
  } catch (err) {
    const failure = failureText(err);
    state.error = failure.code === 'OUTREACH_CONSENT_NOT_VERIFIED' || failure.code === 'VALIDATION_ERROR'
      ? $t('gainos.outreach.marketingEvidenceRequired') : failure.title;
  } finally {
    state.saving = false;
  }
}

// L-S1-F：工作空间合规页脚（美国邮寄地址 + 法国/欧盟来源说明）与发前缺地址引导补填弹窗
const footerSettings = ref<OutreachFooterSettingsView | null>(null);
const footerModalOpen = ref(false);
const settingsOpen = ref(false);
function openSettings(): void {
  settingsOpen.value = true;
}
interface UsAddressPromptState {
  draftIds: string[];
  busyKey: string;
  items: Array<{ draftId: string; recipient: string; company: string }>;
  addressInput: string;
  suggestedAddress: string | null;
  saving: boolean;
  errorMessage: string | null;
}
const usAddressPrompt = ref<UsAddressPromptState | null>(null);

async function loadFooterSettings(): Promise<void> {
  try {
    footerSettings.value = await gainosApi.outreachFooterSettings();
  } catch {
    // 非阻塞：主列表不受页脚状态读取影响
  }
}

function onFooterSettingsUpdated(next: OutreachFooterSettingsView): void {
  footerSettings.value = next;
}

const draftFooterPreview = computed<{
  kind: 'us_ok' | 'us_missing' | 'fr_eu' | null;
  lines: string[];
}>(() => {
  const rawCc =
    sourceChoice.value?.handoff.countryCode ||
    (draftDialog.value?.mode === 'edit' ? draftDialog.value.draft.countryCode : '') ||
    '';
  const cc = rawCc.trim().toUpperCase();
  if (!cc) return { kind: null, lines: [] };
  if (cc === 'US') {
    const addr = footerSettings.value?.usPostalAddress?.trim();
    if (addr) return { kind: 'us_ok', lines: [addr] };
    return { kind: 'us_missing', lines: [] };
  }
  if (requiresOutreachSourceNotice(cc)) {
    // 写信弹窗统一展示通用兜底说明预览，不展示示例域名（如 acme-industry.fr）以免误导为当前草稿的实际出处。
    const lines =
      footerSettings.value?.frPreviewFallback ??
      [
        "Vos coordonnées professionnelles proviennent d'une source publique (source : une source publique d'informations d'entreprise). Vous pouvez vous opposer à tout moment à de futurs envois via le lien de désinscription ci-dessous.",
        'Your business contact details were obtained from a publicly available source (source: publicly available business information). You may object or unsubscribe at any time via the unsubscribe link below.',
      ];
    return { kind: 'fr_eu', lines };
  }
  return { kind: null, lines: [] };
});

async function submitUsAddressPrompt(): Promise<void> {
  const state = usAddressPrompt.value;
  if (!state || !isAdmin.value || state.saving) return;
  const trimmed = state.addressInput.trim();
  if (trimmed.length < 5) {
    state.errorMessage = $t('gainos.outreach.usAddressPromptPlaceholder');
    return;
  }
  state.saving = true;
  state.errorMessage = null;
  try {
    const updated = await gainosApi.updateOutreachFooterSettings({
      usPostalAddress: trimmed,
    });
    footerSettings.value = updated;
    const { draftIds, busyKey } = state;
    usAddressPrompt.value = null;
    feedback.message.success($t('outreach-byo.footerSaveSuccess'));
    await preflightAndDispatch(draftIds, busyKey);
  } catch (err) {
    const copy = failureText(err);
    state.errorMessage = copy.next ? `${copy.title} · ${copy.next}` : copy.title;
    state.saving = false;
  }
}

interface DraftForm {
  leadId?: string;
  campaignId?: string;
  recipientEmail?: string;
  companyName?: string;
  countryCode?: string;
  subject: string;
  body: string;
  attachmentIds: string[];
}

interface PreselectedLeadContext {
  leadId: string;
  lead: Lead | null;
  companyName: string;
  countryCode: string;
  qualifiedLeadId?: string;
  confirmed: boolean;
  icebreakers: SignalIcebreakerSuggestion[];
  staleReason: string;
  draftSubject: string;
  draftBody: string;
}

const readiness = ref<OutreachT1ReadinessView>({
  sendEnabled: false,
  shadowMode: true,
  smtpConfigured: false,
  fromDomain: null,
});
const readyBrochures = ref<T1AttachmentRef[]>([]);

type DraftDialog =
  | { mode: 'create'; draft?: never; clientRequestId: string }
  | { mode: 'edit'; draft: OutreachEmailView; clientRequestId?: never };
const draftSession = ref(0);
const draftDialog = ref<DraftDialog | null>(null);
const staleReason = ref('');
const pickerQualification = ref<string>();
const preferredRecipient = ref<PreferredRecipientMatch | null>(null);
const sourceChoice = ref<DraftChoice | null>(null);
const pickerIcebreakers = ref<SignalIcebreakerSuggestion[]>([]);
const draftForm = ref<DraftForm>(emptyDraft());
const reviewed = useReviewedComposer(
  'email',
  computed({
    get: () => draftForm.value.body,
    set: (value) => {
      draftForm.value.body = value;
    },
  }),
  () =>
    JSON.stringify([
      draftDialog.value?.draft?.batchId,
      draftForm.value.leadId,
      sourceChoice.value?.recipient.contactRef,
      sourceChoice.value?.recipient.email,
      sourceChoice.value?.handoff.source?.sellerCompanyId,
    ]),
  () => sourceChoice.value?.handoff.source?.sellerCompanyId,
);
watch(draftDialog, () => reviewed.clear(), { flush: 'sync' });

const draftFormName = 'outreach-draft';
const draftFormRef = ref<FormInstance>();
const draftError = ref<string | null>(null);

const trimField = (value: string) => value.trim();
// An existing unbound address may be empty while the user replaces it.
// Keep its input mounted, but never save an empty address or reuse it for a newly selected lead.
const showUnboundRecipient = computed(() =>
  draftDialog.value?.mode === 'edit' && !draftDialog.value.draft.followupTouch && !draftForm.value.leadId,
);
const isInternalUnboundMode = computed(() =>
  showUnboundRecipient.value && Boolean(draftForm.value.recipientEmail?.trim()),
);

const draftRules = computed<Record<string, Rule[]>>(() => ({
  leadId: isInternalUnboundMode.value
    ? []
    : [{
        required: true,
        message: $t('gainos.outreach.pickLeadRequired'),
      }],
  subject: [{
    required: true,
    transform: trimField,
    max: 300,
    message: $t('gainos.outreach.draftSubjectInvalid'),
  }],
  body: [{
    required: true,
    transform: trimField,
    max: 20_000,
    message: $t('gainos.outreach.draftBodyInvalid'),
  }],
  attachmentIds: [{
    async validator() {
      const result = validateT1Attachments(selectedDraftAttachments());
      if (!result.ok) {
        throw new Error(result.errors[0]?.message ?? $t('gainos.outreach.draftAttachmentsInvalid'));
      }
    },
  }],
}));

const contactMetaByRef = ref<
  Record<string, { contactName: string; contactRef: string; nameDerivedPendingReview: boolean }>
>({});
const previewDraft = ref<OutreachEmailView | null>(null);

const initialT1ContactMeta = computed(() => {
  const firstRef = emailList.value.items[0]?.contactRef?.trim() ?? '';
  return firstRef ? (contactMetaByRef.value[firstRef] ?? null) : null;
});

function emptyDraft(): DraftForm {
  return {
    subject: '',
    body: '',
    attachmentIds: [],
  };
}

function when(value: string | null | undefined): string {
  return formatDateTime(value) || '—';
}

const enterpriseApprovalRequired = computed(() => emailList.value.enterpriseApprovalRequired);
const canSendBatch = computed(() => canSendOutreach.value && readiness.value.sendEnabled);

const batchFilterId = computed(() => {
  const raw = route.query.batch;
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === 'string' && val.trim() ? val.trim() : '';
});

function draftEffectiveStatus(draft: OutreachEmailView): string {
  return draft.displayStatus || draft.status;
}

function statusBadgeLabel(draft: OutreachEmailView): string {
  const st = draftEffectiveStatus(draft);
  if ((st === 'DRAFT' && !enterpriseApprovalRequired.value) || st === 'APPROVED') {
    return $t('gainos.outreach.queueStatusPending');
  }
  const entry = glossaryStatus('outreachDraft', st, preferences.app.locale);
  return entry?.label ?? $t('gainos.outreach.unknownStatus');
}

function statusBadgeTone(draft: OutreachEmailView): string {
  const st = draftEffectiveStatus(draft);
  if ((st === 'DRAFT' && !enterpriseApprovalRequired.value) || st === 'APPROVED') {
    return statusClass('processing');
  }
  return statusClass(glossaryStatus('outreachDraft', st, preferences.app.locale)?.tone ?? 'neutral');
}

function matchesStatusFilter(draft: OutreachEmailView, filter: StatusFilter): boolean {
  const st = draftEffectiveStatus(draft);
  switch (filter) {
    case 'all':
      return true;
    case 'pending':
      return st === 'DRAFT' || st === 'APPROVED';
    case 'pendingApproval':
      return st === 'PENDING_APPROVAL';
    case 'deferred':
      return st === 'DEFERRED';
    case 'sent':
      return st === 'SENT';
    case 'failed':
      return st === 'FAILED' || st === 'SKIPPED' || st === 'REJECTED' || st === 'EXPIRED';
  }
}

const filteredEmails = computed(() => {
  const batchId = batchFilterId.value;
  const q = searchQuery.value.trim().toLowerCase();
  return emailList.value.items.filter((item) => {
    if (batchId && item.batchId !== batchId) return false;
    if (!matchesStatusFilter(item, statusFilter.value)) return false;
    if (!q) return true;
    const haystack = [item.recipientEmail, item.companyName, item.countryCode, item.subject]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
});

const statusFilterTabs = computed(() => {
  const c = emailList.value.counts;
  const tabs: Array<{ key: StatusFilter; label: string; count: number }> = [
    { key: 'all', label: $t('gainos.outreach.queueFilterAll'), count: c.all },
    { key: 'pending', label: $t('gainos.outreach.queueFilterPending'), count: c.pending },
    ...(c.pendingApproval > 0
      ? [{ key: 'pendingApproval' as const, label: $t('gainos.outreach.queueFilterPendingApproval'), count: c.pendingApproval }]
      : []),
    { key: 'deferred', label: $t('gainos.outreach.queueFilterDeferred'), count: c.deferred },
    { key: 'sent', label: $t('gainos.outreach.queueFilterSent'), count: c.sent },
    { key: 'failed', label: $t('gainos.outreach.queueFilterFailed'), count: c.failed },
  ];
  return tabs;
});

function isRowSelectable(record: OutreachEmailView): boolean {
  return (
    (Boolean(record.canSelectForSend) && canSendOutreach.value) ||
    (Boolean(record.canSelectForSubmit) && canDraftOutreach.value)
  );
}

// Only visible, selectable rows can participate in a bulk operation.
watch(filteredEmails, (items) => {
  if (!selectedDraftIds.value.length) return;
  const visible = new Set(items.filter(isRowSelectable).map(item => item.id));
  selectedDraftIds.value = selectedDraftIds.value.filter(id => visible.has(id));
});

watch(statusFilterTabs, (tabs) => {
  if (!tabs.some(tab => tab.key === statusFilter.value)) statusFilter.value = 'all';
});

const selectedEmailObjects = computed(() => {
  const byId = new Map(filteredEmails.value.map((item) => [item.id, item]));
  return selectedDraftIds.value
    .map((id) => byId.get(id))
    .filter((item): item is OutreachEmailView => Boolean(item));
});

const selectedSendIds = computed(() =>
  selectedEmailObjects.value
    .filter((item) => item.canSelectForSend && canSendOutreach.value)
    .map((item) => item.id),
);

const selectedSubmitIds = computed(() =>
  selectedEmailObjects.value
    .filter((item) => item.canSelectForSubmit && canDraftOutreach.value)
    .map((item) => item.id),
);

const rowSelection = computed(() => {
  if (!canSendOutreach.value && !canDraftOutreach.value) return undefined;
  return {
    columnWidth: props.inbox ? 48 : undefined,
    selectedRowKeys: selectedDraftIds.value,
    preserveSelectedRowKeys: false,
    onChange: (keys: (string | number)[]) => {
      selectedDraftIds.value = keys.map(String);
    },
    getCheckboxProps: (record: OutreachEmailView) => ({
      disabled: !isRowSelectable(record) || Boolean(busy.value) || loading.value,
      'aria-label': $t('gainos.outreach.reviewMail', {
        subject: record.subject,
        recipient: record.recipientEmail,
      }),
    }),
  };
});

const brochureOptions = computed(() =>
  readyBrochures.value.map((doc) => ({
    value: doc.documentId,
    label: `${doc.filename} (${Math.max(1, Math.round(doc.sizeBytes / 1024))} KB)`,
  })),
);

function insertIcebreakerOption(item: SignalIcebreakerSuggestion): void {
  const isZh = String(preferences.app.locale || '').startsWith('zh');
  const opener = isZh ? item.openerZh : item.openerEn;
  draftForm.value.body = insertIcebreakerIntoBody(opener, draftForm.value.body);
}

async function loadReadiness(): Promise<void> {
  try {
    const r = await gainosApi.outreachT1Readiness();
    if (r && typeof r === 'object' && typeof r.sendEnabled === 'boolean') {
      readiness.value = r;
    }
  } catch {
    readiness.value = { sendEnabled: false, shadowMode: true, smtpConfigured: false, fromDomain: null };
  }
}

let brochureSequence = 0;
async function loadBrochures(sellerId?: string) {
  const sequence = ++brochureSequence;
  readyBrochures.value = [];
  try {
    const companies = sellerId ? [] : await gainosApi.companies();
    const companyId = sellerId ?? (Array.isArray(companies) ? companies[0]?.id : undefined);
    if (!companyId) return;
    const docs = await gainosApi.sellerDocuments(companyId);
    if (sequence !== brochureSequence) return;
    const list: SellerDocument[] = Array.isArray(docs) ? docs : [];
    readyBrochures.value = list
      .filter((doc) => {
        const rawMime = doc.mime ?? (doc as { mimeType?: string }).mimeType ?? '';
        const mime = String(rawMime).toLowerCase().split(';')[0] ?? '';
        const size = Number(doc.sizeBytes ?? 0);
        return (
          String(doc.status ?? '').toLowerCase() === 'ready' &&
          mime === 'application/pdf' &&
          size > 0 &&
          size <= T1_MAX_ATTACHMENT_BYTES
        );
      })
      .map((doc) => ({
        documentId: doc.id,
        filename: doc.filename,
        mimeType: String(doc.mime ?? (doc as { mimeType?: string }).mimeType ?? 'application/pdf')
          .toLowerCase()
          .split(';')[0]!,
        sizeBytes: Number(doc.sizeBytes ?? 0),
        status: 'ready',
      }));
  } catch {
    if (sequence === brochureSequence) readyBrochures.value = [];
  }
}

function translateErrorCode(code: string | undefined): string {
  if (!code) return '';
  const cleanCode = code.split(':')[0]?.trim() || code;
  if (cleanCode === 'OUTREACH_COMMERCIAL_REFUSED') return $t('gainos.outreach.marketingRefused');
  if (cleanCode === 'JURISDICTION_REVIEW_REQUIRED' || cleanCode === 'OUTREACH_CONSENT_NOT_VERIFIED') {
    return $t('gainos.outreach.marketingEvidenceRequired');
  }
  if (cleanCode === 'CONTENT_EVIDENCE_STALE') return $t('gainos.outreach.materialsStale');
  if (cleanCode === 'CONTENT_EVIDENCE_UNAVAILABLE') return $t('gainos.outreach.materialsUnavailable');
  if (cleanCode === 'CONTENT_EVIDENCE_REVIEW_REQUIRED') return $t('gainos.leads.draftStaleDesc');
  if (cleanCode === 'OUTREACH_RECIPIENT_REVIEW_HOLD') {
    return $t('gainos.recipientReview.errors.hold');
  }
  const copy = copyForError(cleanCode, preferences.app.locale === 'en-US' ? 'en-US' : 'zh-CN');
  if (copy) {
    return [copy.title, copy.why].filter(Boolean).join('：');
  }
  return code;
}

function formatWindowReason(params: {
  countryCode?: string | null;
  reasonKind?: NonNullable<OutreachEmailView['statusReasonMeta']>['windowReasonKind'];
  localTime?: string;
  windowRange?: string;
}): string {
  const country = (params.countryCode ?? '').trim().toUpperCase() || '—';
  if (params.reasonKind === 'unknown_timezone') {
    return $t('gainos.outreach.windowReasonUnknownTimezone');
  }
  if (params.reasonKind === 'non_workday') {
    return $t('gainos.outreach.windowReasonNonWorkday', { country });
  }
  if (params.reasonKind === 'outside_hours' && params.localTime && params.windowRange) {
    return $t('gainos.outreach.windowReasonOutsideHours', {
      country,
      localTime: params.localTime,
      windowRange: params.windowRange,
    });
  }
  if (params.reasonKind === 'user_deferred') {
    return $t('gainos.outreach.windowReasonUserDeferred', { country });
  }
  return translateErrorCode('OUTREACH_WINDOW_CLOSED');
}

async function loadCampaignOptions(): Promise<void> {
  try {
    const res = await gainosApi.campaigns();
    campaigns.value = Array.isArray(res) ? res : [];
  } catch {
    /* 战役列表非必需，静默降级 */
  }
}

async function loadEmails(options: { preserveNotice?: boolean } = {}): Promise<void> {
  loading.value = true;
  error.value = null;
  if (!options.preserveNotice) {
    notice.value = null;
    noticeTone.value = 'success';
  }
  try {
    const data = await gainosApi.outreachEmails();
    emailList.value = data ?? {
      items: [],
      nextCursor: null,
      enterpriseApprovalRequired: false,
      counts: { all: 0, pending: 0, pendingApproval: 0, deferred: 0, sent: 0, failed: 0 },
      pendingApprovalBatches: [],
      handoffReviewBatchIds: [],
    };
  } catch (err) {
    error.value = failureText(err);
  } finally {
    loading.value = false;
  }
}

async function loadMoreEmails(): Promise<void> {
  const cursor = emailList.value.nextCursor;
  if (!cursor || loadingMore.value) return;
  loadingMore.value = true;
  try {
    const page = await gainosApi.outreachEmails({ cursor });
    const existingIds = new Set(emailList.value.items.map((item) => item.id));
    const appended = (page?.items ?? []).filter((item) => !existingIds.has(item.id));
    emailList.value = {
      ...emailList.value,
      items: [...emailList.value.items, ...appended],
      nextCursor: page?.nextCursor ?? null,
      counts: page?.counts ?? emailList.value.counts,
      pendingApprovalBatches: page?.pendingApprovalBatches ?? emailList.value.pendingApprovalBatches,
      handoffReviewBatchIds: page?.handoffReviewBatchIds ?? emailList.value.handoffReviewBatchIds,
    };
  } catch (err) {
    error.value = failureText(err);
  } finally {
    loadingMore.value = false;
  }
}

async function clearBatchFilter(): Promise<void> {
  const nextQuery = { ...route.query };
  delete nextQuery.batch;
  await router.replace({ path: route.path, query: nextQuery });
}

function resetFilters(): void {
  statusFilter.value = 'all';
  searchQuery.value = '';
  if (batchFilterId.value) void clearBatchFilter();
}

async function handoffSettled(_batchId: string, state: string): Promise<void> {
  await loadEmails({ preserveNotice: true });
  noticeTone.value = 'success';
  notice.value = state === 'ACCEPTED' ? '已按原回执补记服务器接受。' : '已核实服务器拒收。再次发送须重新审批。';
}

async function runEmailsSendRequest(
  payload: {
    draftIds: string[];
    overrideSendWindow?: boolean;
    overrideDraftIds?: string[];
    deferDraftIds?: string[];
  },
  busyKey = 'send',
): Promise<void> {
  busy.value = busyKey;
  error.value = null;
  try {
    const summary = await gainosApi.sendOutreachEmails(payload);
    const notAttempted = summary.notAttempted ?? 0;
    const base =
      $t('gainos.outreach.sendSelectedResultNotice', {
        sent: summary.sent,
        skipped: summary.skipped,
        deferred: summary.deferred,
        shadowed: summary.shadowed,
        failed: summary.failed,
      }) +
      (notAttempted > 0 ? $t('gainos.outreach.queueNotAttemptedSuffix', { count: notAttempted }) : '');
    const blocked = summary.results.find(item => item.error === 'CONTENT_EVIDENCE_REVIEW_REQUIRED');
    const lead = blocked && emailList.value.items.find(item => item.id === blocked.draftId)?.followupTouch?.delivery.leadId;
    const firstIssue = blocked ?? summary.results.find(
      (item) => item.status !== 'SENT' && item.status !== 'SHADOWED' && item.error,
    );
    const reasonText = firstIssue?.error ? translateErrorCode(firstIssue.error) : '';
    const hasBlockedOnly =
      summary.sent === 0 &&
      summary.shadowed === 0 &&
      (summary.deferred > 0 || summary.skipped > 0 || summary.failed > 0 || notAttempted > 0);
    selectedDraftIds.value = [];
    await loadEmails({ preserveNotice: true });
    noticeTone.value = blocked || hasBlockedOnly || summary.failed > 0 || notAttempted > 0 ? 'warning' : 'success';
    notice.value = reasonText ? `${base} · ${reasonText}` : base;
    regenerateLead.value = lead;
  } catch (err) {
    error.value = failureText(err);
  } finally {
    busy.value = null;
  }
}

function confirmForceSend(draftIds: string[], overrideDraftIds: string[], busyKey = 'send'): void {
  feedback.confirm({
    title: $t('gainos.outreach.forceConfirmTitle'),
    content: $t('gainos.outreach.forceConfirmBody'),
    okText: $t('gainos.outreach.forceConfirmOk'),
    cancelText: $t('gainos.outreach.cancel'),
    okType: 'primary',
    onOk: async () => {
      windowPrompt.value = null;
      // M6：只对弹窗中用户实际确认的非工作日受限草稿传递 overrideDraftIds，不扩大到其他邮件。
      await runEmailsSendRequest({ draftIds, overrideDraftIds }, busyKey);
    },
  });
}

async function confirmDeferFromWindowPrompt(): Promise<void> {
  const state = windowPrompt.value;
  if (!state) return;
  windowPrompt.value = null;
  const deferDraftIds = state.items.map((item) => item.draftId);
  await runEmailsSendRequest(
    {
      draftIds: state.draftIds,
      deferDraftIds,
    },
    state.busyKey,
  );
}

async function preflightAndDispatch(
  draftIds: string[],
  busyKey: string,
  options: { refreshOnPrompt?: boolean } = {},
): Promise<void> {
  if (!canSendBatch.value || draftIds.length === 0) return;
  const byId = new Map(emailList.value.items.map((item) => [item.id, item]));
  busy.value = busyKey;
  error.value = null;
  try {
    const preflight = await gainosApi.preflightOutreachEmails({ draftIds });
    if (!preflight.health.ok) {
      error.value = { title: preflight.health.error || translateErrorCode('OUTREACH_MAILBOX_PAUSED') };
      busy.value = null;
      return;
    }
    if (!preflight.shadowMode && !preflight.mailbox.ready) {
      error.value = { title: preflight.mailbox.error || translateErrorCode('OUTREACH_SMTP_NOT_CONFIGURED') };
      busy.value = null;
      return;
    }
    const sanctionsItems = preflight.drafts
      .filter((item) => Boolean(item.sanctionsCode))
      .map((item) => {
        const draft = byId.get(item.draftId);
        return {
          recipient: draft?.recipientEmail || item.draftId.slice(0, 8),
          company: draft?.companyName || '—',
          code: item.sanctionsCode!,
          reason: translateErrorCode(item.sanctionsCode),
        };
      });
    if (sanctionsItems.length > 0) {
      // S-45：多选中部分命中制裁时仅隔离受限条目，提供一键仅发送独立通过核验的其余邮件。
      const clearedDraftIds = preflight.drafts
        .filter((item) => !item.sanctionsCode && item.allowed)
        .map((item) => item.draftId);
      sanctionsPrompt.value = { items: sanctionsItems, clearedDraftIds, busyKey };
      if (options.refreshOnPrompt) await loadEmails({ preserveNotice: true });
      busy.value = null;
      return;
    }
    const missingUsAddressItems = preflight.drafts
      .filter(
        (item) =>
          item.needsUsPostalAddress === true ||
          item.skipCode === 'JURISDICTION_US_POSTAL_ADDRESS_REQUIRED',
      )
      .map((item) => {
        const draft = byId.get(item.draftId);
        return {
          draftId: item.draftId,
          recipient: draft?.recipientEmail || item.draftId.slice(0, 8),
          company: draft?.companyName || '—',
        };
      });
    if (missingUsAddressItems.length > 0) {
      const suggestedAddress =
        preflight.footer?.suggestedUsPostalAddress ??
        footerSettings.value?.suggestedUsPostalAddress ??
        null;
      usAddressPrompt.value = {
        draftIds,
        busyKey,
        items: missingUsAddressItems,
        addressInput: footerSettings.value?.usPostalAddress ?? suggestedAddress ?? '',
        suggestedAddress,
        saving: false,
        errorMessage: null,
      };
      if (options.refreshOnPrompt) await loadEmails({ preserveNotice: true });
      busy.value = null;
      return;
    }
    const evidenceBlocks = preflight.drafts.filter((item) =>
      ['OUTREACH_CONSENT_NOT_VERIFIED', 'JURISDICTION_REVIEW_REQUIRED', 'OUTREACH_COMMERCIAL_REFUSED'].includes(item.skipCode ?? ''));
    if (evidenceBlocks.length) {
      sanctionsPrompt.value = {
        marketing: true,
        busyKey,
        items: evidenceBlocks.map((item) => ({
          recipient: byId.get(item.draftId)?.recipientEmail ?? '—',
          company: byId.get(item.draftId)?.companyName || '—',
          code: item.skipCode!,
          reason: translateErrorCode(item.skipCode),
        })),
        clearedDraftIds: preflight.drafts.filter((item) => item.allowed).map((item) => item.draftId),
      };
      busy.value = null;
      return;
    }
    const windowItems = preflight.drafts
      .filter((item) => item.windowBlocked === true)
      .map((item) => {
        const draft = byId.get(item.draftId);
        const country = item.countryCode || draft?.countryCode || '—';
        return {
          draftId: item.draftId,
          recipient: draft?.recipientEmail || item.draftId.slice(0, 8),
          company: draft?.companyName || '—',
          country,
          reason: formatWindowReason({
            countryCode: country,
            reasonKind: item.windowReasonKind,
            localTime: item.windowLocalTime,
            windowRange: item.windowRange,
          }),
        };
      });
    if (windowItems.length > 0) {
      const otherSendableCount = Math.max(0, preflight.readyCount - windowItems.length);
      windowPrompt.value = {
        draftIds,
        otherSendableCount,
        items: windowItems,
        busyKey,
      };
      if (options.refreshOnPrompt) await loadEmails({ preserveNotice: true });
      busy.value = null;
      return;
    }
  } catch (err) {
    error.value = failureText(err);
    busy.value = null;
    return;
  }
  await runEmailsSendRequest({ draftIds }, busyKey);
}

async function dispatchClearedFromSanctionsPrompt(): Promise<void> {
  const state = sanctionsPrompt.value;
  if (!state || state.clearedDraftIds.length === 0) return;
  sanctionsPrompt.value = null;
  await preflightAndDispatch(state.clearedDraftIds, state.busyKey);
}

async function executeSendSelected(): Promise<void> {
  if (!canSendBatch.value || selectedSendIds.value.length === 0 || busy.value) return;
  await preflightAndDispatch([...selectedSendIds.value], 'send');
}

async function submitSelectedForApproval(): Promise<void> {
  if (!canDraftOutreach.value || selectedSubmitIds.value.length === 0 || busy.value) return;
  const targetIds = [...selectedSubmitIds.value];
  busy.value = 'submit';
  error.value = null;
  try {
    const res = await gainosApi.submitOutreachEmails({ draftIds: targetIds });
    selectedDraftIds.value = [];
    await loadEmails({ preserveNotice: true });
    noticeTone.value = 'success';
    notice.value = $t('gainos.outreach.queueSubmittedNotice', { count: res.count });
  } catch (err) {
    error.value = failureText(err);
  } finally {
    busy.value = null;
  }
}

function openApprovalReview(pending: OutreachPendingApprovalBatchView): void {
  if (!canApproveOutreach.value || busy.value) return;
  const draftIds = (pending.drafts ?? []).map((d) => d.id);
  approvalReviewModal.value = {
    pending,
    approvedDraftIds: draftIds,
    declineReason: '',
  };
}

function toggleApprovalDraft(draftId: string, checked: boolean): void {
  const state = approvalReviewModal.value;
  if (!state) return;
  const set = new Set(state.approvedDraftIds);
  if (checked) set.add(draftId);
  else set.delete(draftId);
  state.approvedDraftIds = [...set];
}

async function submitApprovalDecision(decision: 'approve' | 'decline'): Promise<void> {
  const state = approvalReviewModal.value;
  if (!state || !canApproveOutreach.value || busy.value) return;
  const { pending, approvedDraftIds, declineReason } = state;
  if (decision === 'approve' && (pending.drafts?.length ?? 0) > 0 && approvedDraftIds.length === 0) {
    return;
  }
  busy.value = `${decision}:${pending.batchId}`;
  error.value = null;
  try {
    await gainosApi.decideOutreachBatch(pending.batchId, pending.approvalId, {
      decision,
      ...(decision === 'approve' && approvedDraftIds.length > 0 ? { approvedDraftIds } : {}),
      ...(decision === 'decline' && declineReason.trim() ? { reason: declineReason.trim() } : {}),
    });
    approvalReviewModal.value = null;
    await loadEmails({ preserveNotice: true });
    noticeTone.value = 'success';
    notice.value =
      decision === 'approve' ? $t('gainos.outreach.approved') : $t('gainos.outreach.declined');
  } catch (err) {
    error.value = failureText(err);
  } finally {
    busy.value = null;
  }
}

async function reopenBatchRow(draft: OutreachEmailView): Promise<void> {
  if (!canDraftOutreach.value || !draft.canReopenBatch || busy.value) return;
  busy.value = `reopen:${draft.batchId}`;
  error.value = null;
  try {
    await gainosApi.reopenOutreachBatch(draft.batchId);
    await loadEmails({ preserveNotice: true });
    noticeTone.value = 'success';
    notice.value = $t('gainos.outreach.queueReopenedNotice');
  } catch (err) {
    error.value = failureText(err);
  } finally {
    busy.value = null;
  }
}

async function forceSendDraftRow(draft: OutreachEmailView): Promise<void> {
  if (!canSendBatch.value || busy.value) return;
  const busyKey = `force:${draft.id}`;
  busy.value = busyKey;
  error.value = null;
  try {
    // 行内强制发送前仍须执行单封实时制裁预检，绝不在未核验或命中制裁时弹出强发确认。
    const preflight = await gainosApi.preflightOutreachEmails({ draftIds: [draft.id] });
    const verdict = preflight.drafts.find((item) => item.draftId === draft.id);
    if (verdict?.sanctionsCode) {
      sanctionsPrompt.value = {
        items: [{
          recipient: draft.recipientEmail,
          company: draft.companyName || '—',
          code: verdict.sanctionsCode,
          reason: translateErrorCode(verdict.sanctionsCode),
        }],
        clearedDraftIds: [],
        busyKey,
      };
      busy.value = null;
      return;
    }
    if (!verdict?.allowed) {
      error.value = { title: translateErrorCode(verdict?.skipCode) || $t('gainos.outreach.marketingEvidenceRequired') };
      busy.value = null;
      return;
    }
  } catch (err) {
    error.value = failureText(err);
    busy.value = null;
    return;
  }
  busy.value = null;
  confirmForceSend([draft.id], [draft.id], busyKey);
}

function retryDraftRow(draft: OutreachEmailView): void {
  if (!canSendBatch.value || busy.value) return;
  const busyKey = `retry:${draft.id}`;
  const needsRetryApproval =
    Boolean(draft.latestSendId) &&
    draft.latestDeliveryState === 'NOT_SENT' &&
    !draft.hasApprovedRetry;
  if (needsRetryApproval && draft.latestSendId) {
    const sendId = draft.latestSendId;
    feedback.confirm({
      title: $t('gainos.outreach.retryConfirmTitle'),
      content: $t('gainos.outreach.retryConfirmBody'),
      okText: $t('gainos.outreach.retryConfirmOk'),
      cancelText: $t('gainos.outreach.cancel'),
      onOk: async () => {
        busy.value = busyKey;
        error.value = null;
        try {
          const approval = await gainosApi.submitOutreachRetryApproval(draft.batchId, sendId);
          await gainosApi.decideOutreachBatch(draft.batchId, approval.id, { decision: 'approve' });
        } catch (err) {
          error.value = failureText(err);
          busy.value = null;
          return;
        }
        await preflightAndDispatch([draft.id], busyKey, { refreshOnPrompt: true });
      },
    });
    return;
  }
  void preflightAndDispatch([draft.id], busyKey);
}

const draftJurisdictionAlert = computed<{
  type: 'error' | 'warning';
  dataGs: string;
  message: string;
} | null>(() => {
  const buyer = sourceChoice.value?.handoff;
  const editDraft = draftDialog.value?.mode === 'edit' ? draftDialog.value.draft : null;
  if (!buyer && !editDraft) return null;
  const cc = normalizeCountryCode(buyer?.countryCode ?? editDraft?.countryCode ?? draftForm.value.countryCode);
  if (cc && EMBARGOED_COUNTRIES.has(cc)) {
    return {
      type: 'error',
      dataGs: 'draft-jurisdiction-embargo',
      message: $t('gainos.outreach.advisoryEmbargoBlocked'),
    };
  }
  if (resolveD3JurisdictionPolicy(cc) !== 'OPT_OUT') {
    return { type: 'warning', dataGs: 'draft-jurisdiction-advisory', message: $t('gainos.outreach.marketingEvidenceHint') };
  }
  return null;
});

async function resolveLeadContext(
  leadId: string,
  qualifiedLeadId?: string,
): Promise<PreselectedLeadContext> {
  const [pkg, existingDraft] = await Promise.all([
    gainosApi.leadPackage(leadId).catch(() => null),
    gainosApi.outreachDrafts(leadId).catch(() => undefined),
  ]);
  // M7：以服务端权威队列与状态联合校验（queue === 'recommended' 且 status ∈ QUALIFIED|CONTACTED|CONVERTED），
  // 绝不伪造 queue='recommended' 候选行。
  const sanctionsStatus = pkg?.sanctions?.status;
  const packageSanctionsHold =
    sanctionsStatus === 'potential_match' || sanctionsStatus === 'confirmed_true_hit';
  const verified =
    pkg && !packageSanctionsHold
      ? await verifyConfirmedRecommendedLead(leadId, {
          knownStatus: pkg.status,
          cachedLeads: pickerLeads.value,
        })
      : { confirmed: false, lead: null };

  const reasons = existingDraft?.staleReasons;
  const staleReason = existingDraft === undefined
    ? $t('gainos.leads.draftRecheck')
    : existingDraft?.stale
      ? draftStaleLabels(reasons).join('；') || $t('gainos.leads.draftStaleDesc')
      : '';
  const draftObj = staleReason ? null : existingDraft;
  const draftSubject =
    typeof draftObj?.subject === 'string' && draftObj.subject.trim()
      ? draftObj.subject.trim()
      : '';
  const draftBody =
    (typeof draftObj?.body === 'string' && draftObj.body.trim()) ||
    (typeof draftObj?.text === 'string' && draftObj.text.trim()) ||
    '';

  return {
    leadId,
    lead: verified.lead,
    qualifiedLeadId,
    confirmed: verified.confirmed,
    companyName: pkg?.company?.name ?? verified.lead?.company?.name ?? '',
    countryCode: (pkg?.company?.country ?? verified.lead?.company?.country ?? '').trim().toUpperCase(),
    icebreakers: pkg ? normalizeIcebreakerSuggestions(pkg) : [],
    staleReason,
    draftSubject,
    draftBody,
  };
}

// ── 「从线索建稿」候选线索：严格仅加载已确认的「值得跟进」线索 ──────────────────
const pickerLeads = ref<Lead[]>([]);
const pickerLeadCursors = ref<Partial<Record<ConfirmedLeadStatus, string | null>>>({});
const pickerLeadsLoading = ref(false);
const pickerLeadsFailed = ref(false);
const pickerIcpNames = ref(new Map<string, string>());
const pickerIcpNamesWorkspaceId = ref<string>();
let pickerIcpNamesRequest: Promise<void> | null = null;
let pickerIcpNamesRequestWorkspaceId: string | undefined;
let pickerIcpNamesRequestSequence = 0;
const pickerHasMoreLeads = computed(() =>
  CONFIRMED_LEAD_STATUSES.some((status) => Boolean(pickerLeadCursors.value[status])),
);

function openCreateDraft(): void {
  if (!canDraftOutreach.value) return;
  const routeCampaignId = singleQueryParam('campaign');
  openDraft(
    { mode: 'create', clientRequestId: newClientRequestId() },
    { ...emptyDraft(), ...(routeCampaignId ? { campaignId: routeCampaignId } : {}) },
  );
}

function openDraft(
  dialog: DraftDialog,
  form: DraftForm,
  context: PreselectedLeadContext | null = null,
  preferred: PreferredRecipientMatch | null = null,
): void {
  draftSession.value++;
  reviewed.clear();
  staleReason.value = context?.staleReason ?? '';
  draftForm.value = form;
  pickerQualification.value =
    context?.qualifiedLeadId ?? dialog.draft?.followupTouch?.delivery.qualifiedLeadId;
  preferredRecipient.value = preferred;
  pickerIcebreakers.value = context?.icebreakers ?? [];
  sourceChoice.value = null;
  brochureSequence++;
  readyBrochures.value = [];
  // M7：仅注入服务端权威返回的已确认推荐线索对象，绝不伪造 queue='recommended'。
  pickerLeads.value =
    context && context.confirmed && context.lead && isConfirmedRecommendedLead(context.lead)
      ? [context.lead]
      : [];
  pickerLeadCursors.value = {};
  pickerLeadsLoading.value = false;
  pickerLeadsFailed.value = false;
  draftError.value = null;
  draftDialog.value = dialog;
  if (pickerIcpNames.value.size === 0) void loadPickerIcpNames();
  if (!dialog.draft?.followupTouch) {
    void loadPickerLeads();
    if (dialog.mode === 'create' && campaigns.value.length === 0) void loadCampaignOptions();
  }
}

async function loadPickerIcpNames(): Promise<void> {
  const workspaceId = userStore.userInfo?.workspaceId;
  if (pickerIcpNamesWorkspaceId.value === workspaceId && pickerIcpNames.value.size > 0) return;
  if (pickerIcpNamesRequest && pickerIcpNamesRequestWorkspaceId === workspaceId) {
    return pickerIcpNamesRequest;
  }

  const requestSequence = ++pickerIcpNamesRequestSequence;
  pickerIcpNamesRequestWorkspaceId = workspaceId;
  const request = (async () => {
    try {
      const icps = await gainosApi.icps();
      if (requestSequence !== pickerIcpNamesRequestSequence || userStore.userInfo?.workspaceId !== workspaceId) return;
      pickerIcpNames.value = new Map(
        icps
          .filter((icp) => typeof icp.id === 'string' && typeof icp.name === 'string' && icp.name.trim())
          .map((icp) => [icp.id, icp.name.trim()]),
      );
      pickerIcpNamesWorkspaceId.value = workspaceId;
    } catch {
      // Keep the last successful mapping. A late failure must not erase visible profile names.
    } finally {
      if (requestSequence === pickerIcpNamesRequestSequence) {
        pickerIcpNamesRequest = null;
        pickerIcpNamesRequestWorkspaceId = undefined;
      }
    }
  })();
  pickerIcpNamesRequest = request;
  return request;
}

async function loadPickerLeads(): Promise<void> {
  const dialog = draftDialog.value;
  if (!dialog || pickerLeadsLoading.value) return;
  const statuses = CONFIRMED_LEAD_STATUSES.filter(
    (status) => pickerLeadCursors.value[status] !== null,
  );
  if (statuses.length === 0) return;

  pickerLeadsLoading.value = true;
  pickerLeadsFailed.value = false;
  const pages = await Promise.allSettled(
    statuses.map((status) =>
      gainosApi.pagedLeads({
        queue: 'recommended',
        status,
        limit: 50,
        cursor: pickerLeadCursors.value[status] ?? undefined,
      }),
    ),
  );
  if (draftDialog.value !== dialog) return;

  const leads = new Map(pickerLeads.value.map((item) => [item.id, item]));
  for (const [index, status] of statuses.entries()) {
    const result = pages[index];
    if (result?.status !== 'fulfilled') {
      pickerLeadsFailed.value = true;
      continue;
    }
    for (const lead of result.value.data) {
      if (isConfirmedRecommendedLead(lead)) leads.set(lead.id, lead);
    }
    pickerLeadCursors.value[status] = result.value.page?.next_cursor ?? null;
  }
  pickerLeads.value = [...leads.values()];
  pickerLeadsLoading.value = false;
}

function keepDraftOpenOnPickerEscape(event: KeyboardEvent): void {
  if (event.target instanceof HTMLElement && event.target.getAttribute('aria-expanded') === 'true') {
    event.stopPropagation();
  }
}

function selectPickerLead(value: unknown): void {
  const leadId = typeof value === 'string' ? value : undefined;
  staleReason.value = '';
  draftForm.value.leadId = leadId;
  pickerQualification.value = undefined;
  preferredRecipient.value = null;
  pickerIcebreakers.value = [];
  pickSource(null);
  draftFormRef.value?.clearValidate(['leadId']);
}

function pickSource(choice: DraftChoice | null) {
  draftError.value = null;
  sourceChoice.value = null;
  brochureSequence++;
  readyBrochures.value = [];
  draftFormRef.value?.clearValidate(['attachmentIds']);
  if (!choice || choice.handoff.leadId !== draftForm.value.leadId || !choice.handoff.source) return;
  sourceChoice.value = choice;
  const { handoff, recipient } = choice;
  void loadBrochures(choice.handoff.source.sellerCompanyId);
  if (recipient.kind === 'contact') {
    contactMetaByRef.value[recipient.contactRef] = {
      contactName: recipient.name,
      contactRef: recipient.contactRef,
      nameDerivedPendingReview: recipient.nameDerivedPendingReview,
    };
    if (
      recipient.nameDerivedPendingReview &&
      !draftDialog.value?.draft &&
      draftForm.value.body.trim().length > 0
    ) {
      draftForm.value.body = replaceDerivedNameGreeting(
        draftForm.value.body,
        recipient.name,
        handoff.countryCode,
      );
    }
  }
}

function openEditDraft(draft: OutreachEmailView): void {
  if (!canDraftOutreach.value || !draft.canEdit) return;
  const touch = draft.followupTouch;
  openDraft(
    { mode: 'edit', draft },
    {
      leadId: touch?.delivery.leadId,
      recipientEmail: touch ? undefined : draft.recipientEmail,
      companyName: touch ? undefined : (draft.companyName ?? undefined),
      countryCode: touch ? undefined : (draft.countryCode ?? undefined),
      subject: draft.subject,
      body: draft.body,
      attachmentIds: (draft.attachments ?? []).map((item) => item.documentId),
    },
  );
}

function selectedDraftAttachments(): T1AttachmentRef[] {
  return draftForm.value.attachmentIds
    .map((id) => readyBrochures.value.find((doc) => doc.documentId === id))
    .filter((doc): doc is T1AttachmentRef => Boolean(doc));
}

async function saveDraft(): Promise<void> {
  const form = draftFormRef.value;
  const dialog = draftDialog.value;
  if (!canDraftOutreach.value || !form || !dialog || busy.value === 'draft') return;

  draftError.value = null;
  try {
    await form.validate();
  } catch (err) {
    const name = (err as { errorFields?: { name: (number | string)[] }[] }).errorFields?.[0]?.name;
    if (name && draftDialog.value === dialog) {
      await nextTick();
      form.scrollToField(name, { block: 'center' });
      document.getElementById(`${draftFormName}_${name.join('_')}`)?.focus({ preventScroll: true });
    }
    return;
  }
  if (draftDialog.value !== dialog || busy.value || reviewed.edited.value) return;

  const sourceFields = sourceChoice.value && sourceDraftFields(sourceChoice.value);
  const savingUnbound = !sourceFields && isInternalUnboundMode.value;
  if (
    !savingUnbound &&
    (!sourceFields ||
      sourceFields.source.leadId !== draftForm.value.leadId ||
      (dialog.draft?.followupTouch && dialog.draft.followupTouch.deliveryId !== sourceFields.deliveryId))
  ) {
    draftError.value = $t('followup.recheck');
    return;
  }
  const attachments = selectedDraftAttachments();
  if (attachments.length !== draftForm.value.attachmentIds.length) {
    draftError.value = $t('followup.attachment');
    return;
  }
  const input: OutreachDraftInput = savingUnbound
    ? {
        origin: 'unbound',
        recipientEmail: draftForm.value.recipientEmail!.trim(),
        ...(draftForm.value.companyName?.trim() ? { companyName: draftForm.value.companyName.trim() } : {}),
        ...(draftForm.value.countryCode?.trim() ? { countryCode: draftForm.value.countryCode.trim().toUpperCase() } : {}),
        subject: draftForm.value.subject.trim(),
        body: draftForm.value.body.trim(),
        ...(attachments.length > 0 || dialog.mode === 'edit' ? { attachments } : {}),
      }
    : {
        ...(reviewed.evidenceDraftId.value ? { evidenceDraftId: reviewed.evidenceDraftId.value } : {}),
        ...(dialog.draft && sourceFields && !sourceFields.contactPointId ? { contactPointId: null } : {}),
        ...sourceFields!,
        subject: draftForm.value.subject.trim(),
        body: draftForm.value.body.trim(),
        ...(attachments.length > 0 || dialog.mode === 'edit' ? { attachments } : {}),
      };
  busy.value = 'draft';
  try {
    const options = { silentErrorToast: true };
    if (dialog.mode === 'create') {
      await gainosApi.createOutreachEmail(
        {
          ...input,
          ...(draftForm.value.campaignId ? { campaignId: draftForm.value.campaignId } : {}),
          clientRequestId: dialog.clientRequestId,
        },
        options,
      );
      // m3：保存新邮件后若当前处于排除 DRAFT 的筛选/搜索或历史 ?batch 过滤，自动切到可见视图。
      if (statusFilter.value !== 'all' && statusFilter.value !== 'pending') {
        statusFilter.value = 'pending';
      }
      if (searchQuery.value.trim()) searchQuery.value = '';
      if (batchFilterId.value) await clearBatchFilter();
    } else {
      await gainosApi.updateOutreachEmail(dialog.draft.id, input, options);
    }
    draftDialog.value = null;
    await loadEmails({ preserveNotice: true });
    noticeTone.value = 'success';
    notice.value =
      dialog.mode === 'create'
        ? $t('gainos.outreach.queueDraftSavedNotice')
        : $t('gainos.outreach.queueDraftUpdatedNotice');
  } catch (err) {
    const failure = failureText(err);
    if (failure.code === 'CONTENT_EVIDENCE_STALE') {
      staleReason.value = $t('gainos.leads.draftRecheck');
    }
    draftError.value =
      failure.code === 'VALIDATION_ERROR'
        ? $t('gainos.outreach.draftValidationFallback')
        : sourceDraftFailure(err);
  } finally {
    busy.value = null;
  }
}

function removeDraft(draft: OutreachEmailView): void {
  if (!canDraftOutreach.value || !draft.canDelete) return;
  feedback.confirm({
    title: $t('gainos.outreach.queueDeleteTitle'),
    content: $t('gainos.outreach.queueDeleteConfirm', {
      recipient: draft.recipientEmail,
      subject: draft.subject,
    }),
    okText: $t('gainos.outreach.queueDeleteOk'),
    cancelText: $t('gainos.outreach.cancel'),
    okType: 'danger',
    onOk: async () => {
      busy.value = `remove:${draft.id}`;
      error.value = null;
      try {
        await gainosApi.deleteOutreachEmail(draft.id);
        selectedDraftIds.value = selectedDraftIds.value.filter((id) => id !== draft.id);
        await loadEmails({ preserveNotice: true });
        noticeTone.value = 'success';
        notice.value = $t('gainos.outreach.queueDraftDeletedNotice');
      } catch (err) {
        error.value = failureText(err);
      } finally {
        busy.value = null;
      }
    },
  });
}

function draftStatusTooltip(draft: OutreachEmailView): string {
  if (draft.needsHandoffReview) {
    const base = $t('gainos.outreach.statusHandoffUnconfirmed');
    const smtp = draft.statusReasonMeta?.smtpStatusCode;
    return typeof smtp === 'number'
      ? `${base}${$t('gainos.outreach.statusSmtpCodeSuffix', { code: smtp })}`
      : base;
  }
  if (draft.statusReasonCode === 'OUTREACH_WINDOW_CLOSED') {
    return formatWindowReason({
      countryCode: draft.statusReasonMeta?.countryCode || draft.countryCode,
      reasonKind: draft.statusReasonMeta?.windowReasonKind,
      localTime: draft.statusReasonMeta?.localTime,
      windowRange: draft.statusReasonMeta?.windowRange,
    });
  }
  if (draft.statusReasonCode) {
    const translated = translateErrorCode(draft.statusReasonCode);
    if (translated && translated !== draft.statusReasonCode) {
      const smtp = draft.statusReasonMeta?.smtpStatusCode;
      return typeof smtp === 'number'
        ? `${translated}${$t('gainos.outreach.statusSmtpCodeSuffix', { code: smtp })}`
        : translated;
    }
  }
  if (draft.statusReasonDetail?.trim()) return draft.statusReasonDetail.trim();
  const st = draftEffectiveStatus(draft);
  if (st === 'DRAFT' && !enterpriseApprovalRequired.value) {
    return draft.followupTouch
      ? $t('gainos.outreach.queueStatusDetailPending')
      : $t('followup.unboundHint');
  }
  const key = `gainos.outreach.statusDetail${st}`;
  const text = $t(key);
  return text === key ? statusBadgeLabel(draft) : text;
}

function hasRowAction(draft: OutreachEmailView): boolean {
  return needsMarketingEvidence(draft) ||
    (canDraftOutreach.value && (draft.canEdit || draft.canDelete || draft.canReopenBatch)) ||
    (canSendBatch.value && Boolean(draft.canForceSendWindow || draft.canRetrySend));
}

const emailColumns = computed(() => {
  const columns = [
    { key: 'recipient', dataIndex: 'recipientEmail', title: $t('gainos.outreach.queueColRecipientCompany'), width: props.inbox ? '30%' : 220 },
    ...(props.inbox ? [] : [{ key: 'country', dataIndex: 'countryCode', title: $t('gainos.outreach.countryCode'), width: 78 }]),
    { key: 'subject', dataIndex: 'subject', title: props.inbox ? tr('邮件主题', 'Subject') : $t('gainos.outreach.subject'), width: props.inbox ? undefined : 210 },
    { key: 'status', dataIndex: 'status', title: $t('gainos.outreach.status'), width: 120 },
    { key: 'updatedAt', dataIndex: 'updatedAt', title: $t('gainos.outreach.queueColUpdatedAt'), width: props.inbox ? 150 : 136 },
  ];
  // Every inbox row has a preview, including read-only and sent mail.
  const hasAction = props.inbox ? filteredEmails.value.length > 0 : filteredEmails.value.some(hasRowAction);
  return hasAction
    ? [...columns, { key: 'actions', dataIndex: 'actions', title: $t('gainos.outreach.queueColActions'), width: 112, fixed: 'right' as const }]
    : columns;
});

const leadOptions = computed(() =>
  pickerLeads.value.map((lead) => ({
    value: lead.id,
    label: [
      lead.company?.name || lead.company?.domain || $t('gainos.outreach.unnamedLead'),
      lead.company?.name ? lead.company.domain : undefined,
      lead.company?.country,
      $t('gainos.outreach.pickLeadProfileLabel', {
        profile: pickerIcpNames.value.get(lead.icpId ?? '') ||
          $t('gainos.outreach.pickLeadProfileUnknown'),
      }),
    ]
      .filter(Boolean)
      .join(' · '),
  })),
);

function singleQueryParam(key: string): string {
  const raw = route.query[key];
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === 'string' ? val.trim() : '';
}

async function clearComposeQueryParams(): Promise<void> {
  if (!route.query.compose && !route.query.lead && !route.query.qualifiedLeadId) return;
  const nextQuery = { ...route.query };
  delete nextQuery.compose;
  delete nextQuery.lead;
  delete nextQuery.qualifiedLeadId;
  await router.replace({ path: route.path, query: nextQuery });
}

let hydrationSequence = 0;
async function hydrateLeadFromRoute(): Promise<void> {
  const request = ++hydrationSequence;
  const leadId = singleQueryParam('lead');
  const composeToken = singleQueryParam('compose');
  const rawQualified = route.query.qualifiedLeadId;
  preselectBlockedMessage.value = null;

  if (!leadId) {
    if (composeToken) await clearComposeQueryParams();
    return;
  }

  await ensureLoaded();
  if (request !== hydrationSequence) return;

  const info = userStore.userInfo as { workspaceId?: string } | null | undefined;
  const workspaceId =
    typeof info?.workspaceId === 'string' && info.workspaceId.trim()
      ? info.workspaceId.trim()
      : undefined;
  const handoff = composeToken
    ? consumeOutreachComposeHandoff(composeToken, { leadId, workspaceId })
    : null;

  if (!canDraftOutreach.value) {
    await clearComposeQueryParams();
    return;
  }

  // A missing, consumed or expired compose token is not an ordinary lead deep link.
  // Falling back would preselect the only available candidate, possibly a different address.
  if (route.query.compose !== undefined &&
    (typeof route.query.compose !== 'string' || !handoff || !handoff.recipientEmail?.trim() ||
      (rawQualified !== undefined && handoff.qualifiedLeadId && rawQualified !== handoff.qualifiedLeadId))) {
    preselectBlockedMessage.value = tr(
      '写信信息已失效或与当前线索不符，请从线索页重新选择收件人。',
      'The email details expired or no longer match this lead. Select the recipient again from the lead page.',
    );
    await clearComposeQueryParams();
    return;
  }

  if (
    Array.isArray(route.query.lead) ||
    (rawQualified !== undefined && (typeof rawQualified !== 'string' || !rawQualified.trim()))
  ) {
    error.value = { title: $t('followup.conflict') };
    await clearComposeQueryParams();
    return;
  }

  const qualifiedLeadId =
    handoff?.qualifiedLeadId ?? (typeof rawQualified === 'string' ? rawQualified.trim() : undefined);
  const ctx = await resolveLeadContext(leadId, qualifiedLeadId);
  if (request !== hydrationSequence) return;

  await clearComposeQueryParams();
  if (request !== hydrationSequence) return;

  if (!ctx.confirmed) {
    preselectBlockedMessage.value = $t('gainos.outreach.queuePreselectNotConfirmed');
    return;
  }

  // S-187：跨页写信上下文延长至 60 分钟，恢复前实时重验收件地址是否仍有效且未被禁联。
  let restoredPreferred: PreferredRecipientMatch | null = handoff
    ? {
        email: handoff.recipientEmail,
        contactRef: handoff.contactRef,
        contactPointId: handoff.contactPointId,
        kind: handoff.recipientKind,
      }
    : null;
  if (restoredPreferred?.email) {
    try {
      const liveHandoff = await gainosApi.draftHandoff(leadId, qualifiedLeadId);
      if (request !== hydrationSequence) return;
      const targetEmail = restoredPreferred.email.trim().toLowerCase();
      const stillValid =
        !liveHandoff.issue &&
        Array.isArray(liveHandoff.candidates) &&
        liveHandoff.candidates.some((c) => c.email.trim().toLowerCase() === targetEmail);
      if (!stillValid) {
        restoredPreferred = { requireManualSelection: true };
        preselectBlockedMessage.value = $t('followup.changedRecipient');
      }
    } catch {
      if (request !== hydrationSequence) return;
      restoredPreferred = { requireManualSelection: true };
      preselectBlockedMessage.value = $t('followup.recheck');
    }
  }

  const routeCampaignId = singleQueryParam('campaign');
  openDraft(
    { mode: 'create', clientRequestId: newClientRequestId() },
    {
      ...emptyDraft(),
      leadId: ctx.leadId,
      ...(routeCampaignId ? { campaignId: routeCampaignId } : {}),
      subject: !ctx.staleReason && handoff?.subject?.trim() ? handoff.subject : ctx.draftSubject,
      body: !ctx.staleReason && handoff?.body?.trim() ? handoff.body : ctx.draftBody,
    },
    ctx,
    restoredPreferred,
  );
}

watch(
  () => [route.query.lead, route.query.qualifiedLeadId, route.query.compose],
  () => {
    if (route.query.lead || route.query.compose) {
      void hydrateLeadFromRoute();
    }
  },
);

async function refresh(): Promise<void> {
  if (loading.value || loadingMore.value || busy.value) return;
  await Promise.all([loadEmails({ preserveNotice: true }), loadReadiness(), loadFooterSettings()]);
}

// 收件箱页头直接复用原有权限校验、草稿来源和草稿编辑器。
defineExpose({ openCompose: openCreateDraft, openSettings, refresh });

// 离开发件箱时作废未完成的线索交接，避免旧请求消费新页面的查询参数。
onBeforeUnmount(() => { hydrationSequence += 1; });

onMounted(async () => {
  const initialSequence = hydrationSequence;
  await Promise.all([
    ensureLoaded(),
    loadEmails(),
    loadReadiness(),
    loadFooterSettings(),
  ]);
  if (initialSequence !== hydrationSequence) return;
  await loadPickerIcpNames();
  if (initialSequence === hydrationSequence && (route.query.lead || route.query.compose)) {
    await hydrateLeadFromRoute();
  }
});
</script>

<template>
  <PageContainer class="@container grid-cols-1" :compact="embedded" :class="{ 'oq--embedded': embedded, 'oq--inbox': inbox }">
    <PageHeader
      v-if="!embedded"
      :title="$t('gainos.outreach.title')"
      :subtitle="$t('gainos.outreach.queueSubtitle')"
    >
      <template v-if="canDraftOutreach" #actions>
        <Button data-gs="add-lead-draft" type="primary" @click="openCreateDraft">
          {{ $t('followup.fromLead') }}
        </Button>
      </template>
    </PageHeader>
    <header v-else-if="inbox" class="oq__embedded-head">
      <h2 class="oq__inbox-title" :title="$t('gainos.outreach.queueSubtitle')">
        {{ tr('邮件发件箱', 'Email outbox') }}
      </h2>
      <Button class="oq__settings" data-gs="outbox-settings" @click="openSettings">
        <Settings :size="16" aria-hidden="true" />
        {{ tr('发信运维与合规', 'Delivery & compliance') }}
      </Button>
    </header>
    <div v-else class="oq__embedded-head">
      <p class="oq__sub">{{ $t('gainos.outreach.queueSubtitle') }}</p>
      <Button v-if="canDraftOutreach" data-gs="add-lead-draft" type="primary" @click="openCreateDraft">
        {{ $t('followup.fromLead') }}
      </Button>
    </div>

    <Alert
      v-if="showReadOnlyHint"
      :message="$t('gainosP0.access.outreachReadonlyHint')"
      data-gs="outreach-readonly-hint"
      role="status"
      show-icon
      type="info"
    />

    <Alert
      v-if="preselectBlockedMessage"
      :message="preselectBlockedMessage"
      closable
      data-gs="preselect-not-confirmed-banner"
      role="status"
      show-icon
      type="warning"
      @close="preselectBlockedMessage = null"
    />

    <Alert
      v-if="canSendOutreach && !readiness.sendEnabled"
      :message="$t('gainos.outreach.readinessClosedHint')"
      data-gs="readiness-closed-hint"
      show-icon
      type="info"
    />
    <Alert
      v-else-if="canSendBatch && readiness.shadowMode"
      :message="$t('gainos.outreach.readinessShadowHint')"
      data-gs="readiness-shadow-hint"
      show-icon
      type="warning"
    />

    <Alert
      v-if="error"
      :message="`${error.title}${error.why ? ' · ' + error.why : ''}${error.next ? ' · ' + error.next : ''}`"
      data-gs="outreach-error"
      role="alert"
      show-icon
      type="error"
    />
    <Alert
      v-if="notice"
      :message="notice"
      :type="noticeTone"
      data-gs="outreach-notice"
      role="status"
      show-icon
    >
      <template v-if="regenerateLead" #action>
        <Button size="small" @click="router.push({ path: '/leads/' + regenerateLead, query: { tab: 'draft' } })">
          {{ $t('gainos.leads.draftRegenerateAction') }}
        </Button>
      </template>
    </Alert>

    <Alert
      v-if="batchFilterId"
      :message="$t('gainos.outreach.queueBatchFilterHint', { count: filteredEmails.length })"
      data-gs="batch-filter-banner"
      show-icon
      type="info"
    >
      <template #action>
        <Button size="small" type="link" @click="clearBatchFilter">
          {{ $t('gainos.outreach.queueResetFilter') }}
        </Button>
      </template>
    </Alert>

    <template v-if="isAdmin && !loading && emailList.handoffReviewBatchIds.length > 0">
      <HandoffReview
        v-for="batchId in emailList.handoffReviewBatchIds"
        :key="batchId"
        :batch-id="batchId"
        @settled="handoffSettled"
      />
    </template>

    <!-- 企业审批模式：若存在待审批批次，提供就近审批入口 -->
    <section
      v-if="emailList.pendingApprovalBatches.length > 0"
      class="oq__approval-strip"
      data-gs="pending-approval-strip"
    >
      <div class="oq__approval-title">
        {{ $t('gainos.outreach.queuePendingApprovalTitle', { count: emailList.pendingApprovalBatches.length }) }}
      </div>
      <div
        v-for="pending in emailList.pendingApprovalBatches"
        :key="pending.approvalId"
        class="oq__approval-row"
      >
        <span class="oq__approval-meta">
          {{
            $t('gainos.outreach.queuePendingApprovalItem', {
              name: pending.batchName,
              count: pending.draftCount,
              at: when(pending.expiresAt),
            })
          }}
        </span>
        <div v-if="canApproveOutreach" class="oq__actions">
          <Button
            :disabled="Boolean(busy)"
            data-gs="review-pending-batch"
            size="small"
            type="primary"
            @click="openApprovalReview(pending)"
          >
            {{ $t('gainos.outreach.queueReviewApprovalBtn') }}
          </Button>
        </div>
      </div>
    </section>

    <section class="oq__surface" data-gs="outreach-email-queue">
      <header class="oq__toolbar">
        <div class="oq__filters" role="tablist" :aria-label="$t('gainos.outreach.status')">
          <button
            v-for="tab in statusFilterTabs"
            :key="tab.key"
            :aria-selected="statusFilter === tab.key"
            :class="{ 'is-active': statusFilter === tab.key }"
            :data-gs="`email-filter-${tab.key}`"
            class="oq__filter-pill"
            role="tab"
            type="button"
            @click="statusFilter = tab.key"
          >
            <span>{{ tab.label }}</span>
            <span class="oq__pill-count">{{ tab.count }}</span>
          </button>
        </div>

        <div class="oq__toolbar-right">
          <Input
            v-model:value="searchQuery"
            allow-clear
            class="oq__search"
            data-gs="email-search"
            :placeholder="$t('gainos.outreach.queueSearchPlaceholder')"
          >
            <template v-if="inbox" #prefix>
              <Search :size="15" aria-hidden="true" />
            </template>
          </Input>
          <Button v-if="!inbox" :loading="loading" data-gs="email-refresh" @click="loadEmails({ preserveNotice: true })">
            {{ $t('gainos.outreach.queueRefreshBtn') }}
          </Button>
        </div>
      </header>

      <div
        v-if="!loading && emailList.items.length > 0 && (canSendOutreach || canDraftOutreach)"
        class="oq__action-bar"
        :class="{ 'has-selection': selectedDraftIds.length > 0 }"
        data-gs="email-bulk-bar"
      >
        <div class="oq__selection-info">
          <span class="oq__selected-count" data-gs="selected-email-count">
            {{ $t('gainos.outreach.queueSelectedCount', { count: selectedDraftIds.length }) }}
          </span>
          <Button
            v-if="selectedDraftIds.length > 0"
            :disabled="Boolean(busy)"
            data-gs="clear-email-selection"
            size="small"
            type="link"
            @click="selectedDraftIds = []"
          >
            {{ $t('gainos.outreach.queueClearSelection') }}
          </Button>
        </div>
        <div class="oq__actions">
          <Button
            v-if="(enterpriseApprovalRequired || !canSendOutreach) && canDraftOutreach"
            :disabled="loading || selectedSubmitIds.length === 0 || Boolean(busy)"
            :loading="busy === 'submit'"
            :type="inbox && !canSendOutreach ? 'primary' : 'default'"
            class="oq__bulk-btn"
            data-gs="submit-selected-emails"
            @click="submitSelectedForApproval"
          >
            <template v-if="inbox && !selectedSubmitIds.length">
              <SdrIcon name="lucide:send" /> {{ tr('提交审批', 'Submit for approval') }}
            </template>
            <template v-else>{{ $t('gainos.outreach.queueSubmitSelectedBtn', { count: selectedSubmitIds.length }) }}</template>
          </Button>
          <Button
            v-if="canSendOutreach"
            :disabled="loading || selectedSendIds.length === 0 || !readiness.sendEnabled || Boolean(busy)"
            :loading="busy === 'send'"
            class="oq__bulk-btn"
            data-gs="send-selected-emails"
            type="primary"
            @click="executeSendSelected"
          >
            {{
              selectedSendIds.length > 0
                ? $t('gainos.outreach.queueSendSelectedBtnCount', { count: selectedSendIds.length })
                : $t('gainos.outreach.queueSendSelectedBtn')
            }}
          </Button>
        </div>
      </div>

      <div v-if="loading" class="oq__skeleton">
        <Skeleton active :paragraph="{ rows: 4 }" />
      </div>

      <div v-else-if="emailList.items.length === 0" class="oq__empty" data-gs="email-queue-empty">
        <h3 class="oq__empty-title">{{ $t('gainos.outreach.queueEmptyTitle') }}</h3>
        <p class="oq__empty-desc">{{ $t('gainos.outreach.queueEmptyDesc') }}</p>
        <div class="oq__empty-actions">
          <Button v-if="canDraftOutreach" data-gs="empty-add-lead-draft" type="primary" @click="openCreateDraft">
            {{ $t('followup.fromLead') }}
          </Button>
          <RouterLink class="oq__secondary" to="/leads?queue=recommended">
            {{ $t('gainos.outreach.queueGoQualifiedLeads') }}
          </RouterLink>
        </div>
      </div>

      <div v-else-if="filteredEmails.length === 0" class="oq__empty" data-gs="email-filter-empty">
        <p class="oq__empty-desc">{{ $t('gainos.outreach.queueFilterEmpty') }}</p>
        <Button size="small" @click="resetFilters">
          {{ $t('gainos.outreach.queueResetFilter') }}
        </Button>
      </div>

      <Table
        v-else
        :columns="emailColumns"
        :table-layout="inbox ? 'fixed' : undefined"
        :data-source="filteredEmails"
        :pagination="filteredEmails.length > 20 ? { pageSize: 20, showSizeChanger: false } : false"
        :row-selection="rowSelection"
        :scroll="{ x: 876 }"
        class="oq__table"
        data-gs="email-queue-table"
        row-key="id"
        size="middle"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'recipient'">
            <div class="oq__recipient-cell">
              <span class="oq__recipient-email" :title="record.recipientEmail">{{ record.recipientEmail }}</span>
              <span class="oq__recipient-company" :title="record.companyName || ''">
                {{ record.companyName || '—' }}
                <span v-if="inbox && record.countryCode" class="oq__country" :title="$t('gainos.outreach.countryCode')"> · {{ record.countryCode }}</span>
              </span>
            </div>
          </template>
          <template v-else-if="column.key === 'country'">
            <span class="oq__country">{{ record.countryCode || '—' }}</span>
          </template>
          <template v-else-if="column.key === 'subject'">
            <div class="oq__subject-cell">
              <Button
                class="oq__subject"
                type="link"
                size="small"
                :aria-label="$t('gainos.outreach.previewMail', { subject: record.subject })"
                @click="previewDraft = record as OutreachEmailView"
              >
                {{ record.subject }}
              </Button>
              <div class="oq__subject-tags">
                <Tag
                  v-if="Array.isArray(record.attachments) && record.attachments.length > 0"
                  :bordered="false"
                  class="m-0 text-xs"
                  data-gs="draft-attachments-badge"
                  :title="$t('gainos.outreach.materialsReferenceOnly')"
                >
                  {{ $t('gainos.outreach.attachmentsBadge', { count: record.attachments.length }) }}
                </Tag>
              </div>
            </div>
          </template>
          <template v-else-if="column.key === 'status'">
            <span class="oq__status-cell">
              <span
                class="gs-badge"
                :class="statusBadgeTone(record as OutreachEmailView)"
                data-gs="draft-status-badge"
              >
                {{ statusBadgeLabel(record as OutreachEmailView) }}
              </span>
              <Tooltip :title="draftStatusTooltip(record as OutreachEmailView)">
                <button
                  :aria-label="$t('gainos.outreach.statusInfoAria')"
                  class="oq__status-info"
                  data-gs="draft-status-info"
                  type="button"
                >
                  <svg aria-hidden="true" fill="none" height="14" viewBox="0 0 16 16" width="14">
                    <circle cx="8" cy="8" r="6.75" stroke="currentColor" stroke-width="1.3" />
                    <circle cx="8" cy="5.2" fill="currentColor" r="0.95" />
                    <path d="M8 7.6v3.6" stroke="currentColor" stroke-linecap="round" stroke-width="1.4" />
                  </svg>
                </button>
              </Tooltip>
            </span>
          </template>
          <template v-else-if="column.key === 'updatedAt'">
            <span class="oq__time">{{ when((record as OutreachEmailView).sentAt || record.updatedAt || record.createdAt) }}</span>
          </template>
          <template v-else-if="column.key === 'actions'">
            <div class="oq__row-actions">
              <Button
                v-if="needsMarketingEvidence(record as OutreachEmailView)"
                size="small"
                type="link"
                data-gs="marketing-evidence"
                @click="openMarketingEvidence(record as OutreachEmailView)"
              >
                {{ $t('gainos.outreach.marketingEvidence') }}
              </Button>
              <Button
                v-if="canDraftOutreach && (record as OutreachEmailView).canEdit"
                data-gs="edit-draft"
                size="small"
                type="link"
                @click="openEditDraft(record as OutreachEmailView)"
              >
                {{ $t('gainos.outreach.edit') }}
              </Button>
              <Button
                v-if="canDraftOutreach && (record as OutreachEmailView).canDelete"
                :loading="busy === `remove:${record.id}`"
                danger
                data-gs="delete-draft"
                size="small"
                type="link"
                @click="removeDraft(record as OutreachEmailView)"
              >
                {{ $t('gainos.outreach.queueDeleteBtn') }}
              </Button>
              <Button
                v-else-if="!(record as OutreachEmailView).canEdit && canSendBatch && (record as OutreachEmailView).canForceSendWindow"
                :disabled="Boolean(busy)"
                :loading="busy === `force:${record.id}`"
                data-gs="force-send-draft"
                size="small"
                type="link"
                @click="forceSendDraftRow(record as OutreachEmailView)"
              >
                {{ $t('gainos.outreach.forceSendBtn') }}
              </Button>
              <Button
                v-else-if="!(record as OutreachEmailView).canEdit && canSendBatch && (record as OutreachEmailView).canRetrySend"
                :disabled="Boolean(busy)"
                :loading="busy === `retry:${record.id}`"
                data-gs="retry-draft"
                size="small"
                type="link"
                @click="retryDraftRow(record as OutreachEmailView)"
              >
                {{ $t('gainos.outreach.retrySendBtn') }}
              </Button>
              <Button
                v-else-if="!(record as OutreachEmailView).canEdit && canDraftOutreach && (record as OutreachEmailView).canReopenBatch"
                :disabled="Boolean(busy)"
                :loading="busy === `reopen:${record.batchId}`"
                data-gs="reopen-batch"
                size="small"
                type="link"
                @click="reopenBatchRow(record as OutreachEmailView)"
              >
                {{ $t('gainos.outreach.queueReopenBtn') }}
              </Button>
              <span
                v-else-if="
                  !(record as OutreachEmailView).canEdit &&
                  ((record as OutreachEmailView).needsHandoffReview ||
                    (record.status === 'FAILED' && (record as OutreachEmailView).latestDeliveryState === 'UNCONFIRMED'))
                "
                class="oq__muted"
                data-gs="handoff-pending-tag"
              >
                {{ $t('gainos.outreach.handoffPendingTag') }}
              </span>
              <Button
                v-if="inbox && !hasRowAction(record as OutreachEmailView)"
                size="small"
                type="link"
                @click="previewDraft = record as OutreachEmailView"
              >
                {{ tr('查看', 'View') }}
              </Button>
            </div>
          </template>
        </template>
      </Table>
      <div v-if="!loading && emailList.nextCursor" class="oq__load-more">
        <Button :loading="loadingMore" data-gs="load-more-emails" @click="loadMoreEmails">
          {{ $t('gainos.outreach.queueLoadMoreBtn') }}
        </Button>
      </div>
    </section>

    <component
      :is="inbox ? Modal : 'div'"
      v-bind="inbox ? {
        open: settingsOpen,
        title: tr('发信设置', 'Email settings'),
        width: 'min(1080px, 90vw)',
        footer: null,
        onCancel: () => { settingsOpen = false; },
      } : {}"
    >
      <div class="oq__settings-body">
        <section
          v-if="footerSettings"
          class="oq__footer-bar"
          data-gs="outreach-footer-bar"
        >
          <div class="oq__footer-bar-info">
            <span class="oq__footer-bar-label">{{ $t('gainos.outreach.footerBarUsLabel') }}：</span>
            <Tag
              v-if="footerSettings.usPostalAddress"
              color="green"
              data-gs="footer-bar-us-value"
            >
              {{ footerSettings.usPostalAddress }}
            </Tag>
            <Tag v-else color="orange" data-gs="footer-bar-us-missing">
              {{ $t('gainos.outreach.footerBarUsMissing') }}
            </Tag>
            <span class="oq__footer-bar-sep">·</span>
            <span class="oq__footer-bar-fr" data-gs="footer-bar-fr-status">
              {{ $t('gainos.outreach.footerBarFrReady') }}
            </span>
          </div>
          <Button
            data-gs="open-footer-modal-btn"
            size="small"
            @click="footerModalOpen = true"
          >
            {{ $t('gainos.outreach.footerBarEditBtn') }}
          </Button>
        </section>

        <Button v-else-if="inbox" data-gs="retry-footer-settings" @click="footerModalOpen = true">
          {{ $t('gainos.outreach.footerBarEditBtn') }}
        </Button>
        <T1OperationsPanel
          :contact-meta="initialT1ContactMeta"
          :from-domain="readiness.fromDomain"
          :initial-draft="emailList.items[0] ?? null"
        />
      </div>
    </component>

    <Modal
      :open="Boolean(previewDraft)"
      :title="previewDraft?.subject || $t('gainos.outreach.body')"
      :footer="null"
      :width="640"
      data-gs="preview-draft-modal"
      @cancel="previewDraft = null"
    >
      <template v-if="previewDraft">
        <p class="oq__preview-meta">
          {{ $t('gainos.outreach.recipient') }} · {{ previewDraft.recipientEmail }}
          <span v-if="previewDraft.companyName"> · {{ previewDraft.companyName }}</span>
        </p>
        <div class="oq__mail-body">{{ previewDraft.body }}</div>
        <p v-if="previewDraft.attachments?.length" class="mt-3">
          {{ $t('gainos.outreach.previewAttachments') }} ·
          {{ previewDraft.attachments.map((item) => item.filename).join('、') }}
          <span class="block oq__muted">{{ $t('gainos.outreach.materialsReferenceOnly') }}</span>
        </p>
      </template>
    </Modal>

    <Modal
      v-if="canDraftOutreach"
      :open="Boolean(draftDialog)"
      :cancel-text="$t('gainos.outreach.cancel')"
      :confirm-loading="busy === 'draft'"
      :ok-button-props="{ disabled: reviewed.edited.value || (!sourceChoice && !isInternalUnboundMode) }"
      :mask-closable="false"
      :closable="busy !== 'draft'"
      :keyboard="busy !== 'draft'"
      :cancel-button-props="{ disabled: busy === 'draft' }"
      :ok-text="$t('gainos.outreach.save')"
      :title="draftDialog?.mode === 'create' ? $t('gainos.outreach.addDraft') : $t('gainos.outreach.edit')"
      :width="620"
      destroy-on-close
      data-gs="draft-modal"
      @cancel="draftDialog = null"
      @ok="saveDraft"
    >
      <Alert v-if="staleReason" :message="staleReason" show-icon type="warning" data-gs="draft-stale-banner">
        <template #action>
          <Button size="small" @click="router.push({ path: '/leads/' + draftForm.leadId, query: { tab: 'draft' } })">
            {{ $t('gainos.leads.draftRegenerateAction') }}
          </Button>
        </template>
      </Alert>
      <Form
        ref="draftFormRef"
        :model="draftForm"
        :name="draftFormName"
        :rules="draftRules"
        layout="vertical"
        validate-trigger="blur"
      >
        <Form.Item v-if="!draftDialog?.draft?.followupTouch" :label="$t('gainos.outreach.pickLead')" name="leadId">
          <Select
            :value="draftForm.leadId"
            :loading="pickerLeadsLoading"
            :options="leadOptions"
            :placeholder="$t('gainos.outreach.pickLeadPlaceholder')"
            :disabled="busy === 'draft'"
            allow-clear
            data-gs="draft-lead"
            option-filter-prop="label"
            show-search
            style="width: 100%"
            @change="selectPickerLead"
            @keydown.esc="keepDraftOpenOnPickerEscape"
          >
            <template #notFoundContent>
              {{ $t(pickerLeadsLoading ? 'gainos.common.loading' : 'gainos.outreach.pickLeadNoMatch') }}
            </template>
          </Select>
          <template v-if="pickerLeadsFailed || pickerHasMoreLeads || (!pickerLeadsLoading && leadOptions.length === 0)" #extra>
            <span v-if="pickerLeadsFailed" role="status">{{ $t('gainos.outreach.pickLeadsFailed') }}</span>
            <span v-else-if="leadOptions.length === 0 && !pickerHasMoreLeads">
              {{ $t('gainos.outreach.pickNoLeads') }}
            </span>
            <Button
              v-if="pickerLeadsFailed || pickerHasMoreLeads"
              :loading="pickerLeadsLoading"
              size="small"
              type="link"
              @click="loadPickerLeads"
            >
              {{ $t(pickerLeadsFailed ? 'gainos.common.retry' : 'gainos.outreach.pickMoreLeads') }}
            </Button>
          </template>
        </Form.Item>

        <div v-if="draftDialog && draftForm.leadId" class="mb-3" @keydown.esc="keepDraftOpenOnPickerEscape">
          <DeliverySelector
            :lead-id="draftForm.leadId"
            :qualified-lead-id="pickerQualification"
            :preferred-recipient="preferredRecipient"
            :fixed-draft="draftDialog.draft?.followupTouch ? draftDialog.draft : undefined"
            :locked="busy === 'draft'"
            pick-recipient
            @change="pickSource"
          />
          <span
            v-if="sourceChoice?.recipient.nameDerivedPendingReview"
            data-gs="draft-derived-name-notice"
            class="oq__muted"
          >
            {{ $t('gainos.contacts.derivedNamePendingHint') }}
          </span>
        </div>

        <Alert
          v-if="showUnboundRecipient"
          :message="$t('gainos.outreach.internalDraftHint')"
          class="mb-3"
          data-gs="internal-draft-banner"
          show-icon
          type="info"
        />

        <Form.Item v-if="showUnboundRecipient" :label="$t('gainos.outreach.recipient')" name="recipientEmail">
          <Input v-model:value="draftForm.recipientEmail" data-gs="draft-unbound-recipient" />
        </Form.Item>

        <Alert
          v-if="draftJurisdictionAlert"
          :data-gs="draftJurisdictionAlert.dataGs"
          :message="draftJurisdictionAlert.message"
          class="mb-3"
          show-icon
          :type="draftJurisdictionAlert.type"
        />

        <Form.Item
          v-if="draftDialog?.mode === 'create' && campaignOptions.length > 0"
          :label="$t('gainos.outreach.queueCampaignLabel')"
          name="campaignId"
        >
          <Select
            v-model:value="draftForm.campaignId"
            allow-clear
            :disabled="busy === 'draft'"
            :options="campaignOptions"
            :placeholder="$t('gainos.outreach.queueCampaignPlaceholder')"
            data-gs="draft-campaign-select"
            option-filter-prop="label"
            show-search
            style="width: 100%"
          />
        </Form.Item>

        <Form.Item :label="$t('gainos.outreach.subject')" name="subject">
          <Input v-model:value="draftForm.subject" :maxlength="300" data-gs="draft-subject" />
        </Form.Item>

        <div v-if="pickerIcebreakers.length > 0" class="oq__icebreakers" data-gs="draft-signal-icebreakers">
          <p class="oq__icebreakers-title">{{ $t('gainos.leads.signalIcebreaker.title') }}</p>
          <div v-for="(sig, idx) in pickerIcebreakers" :key="`${sig.signalType}-${idx}`" class="oq__icebreaker-row">
            <span class="oq__icebreaker-text">
              {{ String(preferences.app.locale || '').startsWith('zh') ? sig.openerZh : sig.openerEn }}
            </span>
            <Button
              data-gs="draft-insert-icebreaker"
              size="small"
              type="link"
              @click="insertIcebreakerOption(sig)"
            >
              {{ $t('gainos.leads.signalIcebreaker.insert') }}
            </Button>
          </div>
        </div>

        <ReviewedDraftPicker
          purpose="email"
          :options="reviewed.options.value"
          :active="reviewed.active.value"
          :edited="reviewed.edited.value"
          :disabled="Boolean(busy) || !sourceChoice"
          @choose="reviewed.choose"
          @clear="reviewed.clear"
        />

        <Form.Item :label="$t('gainos.outreach.body')" name="body">
          <Input.TextArea v-model:value="draftForm.body" :maxlength="20000" :rows="6" data-gs="draft-body" />
        </Form.Item>

        <CommunicationLocalize
          v-if="isAdmin && draftDialog && !draftDialog.draft?.followupTouch"
          :key="draftSession"
          :subject="draftForm.subject"
          :body="draftForm.body"
          :disabled="Boolean(busy)"
          :has-recipient="Boolean(sourceChoice)"
          @adopt="reviewed.clear(); Object.assign(draftForm, $event)"
        />

        <Form.Item :label="$t('gainos.outreach.attachmentsLabel')" name="attachmentIds">
          <Select
            v-if="brochureOptions.length > 0 || draftForm.attachmentIds.length > 0"
            v-model:value="draftForm.attachmentIds"
            allow-clear
            :max-tag-count="T1_MAX_ATTACHMENTS"
            :options="brochureOptions"
            :placeholder="$t('gainos.outreach.attachmentsPlaceholder')"
            data-gs="draft-attachments-select"
            mode="multiple"
            style="width: 100%"
          />
          <p v-else class="oq__muted">{{ $t('gainos.outreach.attachmentsEmpty') }}</p>
          <p class="oq__muted">{{ $t('gainos.outreach.materialsReferenceOnly') }}</p>
        </Form.Item>

        <div
          v-if="draftFooterPreview.kind"
          class="oq__draft-footer-preview"
          data-gs="draft-footer-preview"
        >
          <div class="oq__draft-footer-head">
            <span>{{ $t('gainos.outreach.draftFooterPreviewTitle') }}</span>
            <Button
              v-if="isAdmin"
              data-gs="draft-footer-edit-btn"
              size="small"
              type="link"
              @click="footerModalOpen = true"
            >
              {{ $t('gainos.outreach.footerBarEditBtn') }}
            </Button>
          </div>
          <Alert
            v-if="draftFooterPreview.kind === 'us_missing'"
            :message="$t('gainos.outreach.draftFooterUsMissing')"
            data-gs="draft-footer-us-missing-alert"
            show-icon
            type="warning"
          >
            <template v-if="isAdmin" #action>
              <Button size="small" type="primary" @click="footerModalOpen = true">
                {{ $t('gainos.outreach.draftFooterFillAddressNow') }}
              </Button>
            </template>
          </Alert>
          <template v-else>
            <p
              v-for="(line, idx) in draftFooterPreview.lines"
              :key="idx"
              class="oq__draft-footer-line"
            >
              {{ line }}
            </p>
            <p
              v-if="draftFooterPreview.kind === 'fr_eu'"
              class="oq__muted"
              data-gs="draft-footer-fr-note"
            >
              {{ $t('gainos.outreach.draftFooterFrPreviewNote') }}
            </p>
          </template>
        </div>
      </Form>
      <Alert v-if="draftError" :message="draftError" role="alert" show-icon type="error" />
    </Modal>

    <Modal
      :open="Boolean(windowPrompt)"
      :title="$t('gainos.outreach.windowPromptTitle')"
      :width="560"
      data-gs="window-prompt-modal"
      @cancel="windowPrompt = null"
    >
      <template v-if="windowPrompt">
        <p class="oq__prompt-lead">{{ $t('gainos.outreach.windowPromptLead') }}</p>
        <Alert
          v-if="windowPrompt.otherSendableCount > 0"
          :message="$t('gainos.outreach.windowPromptMixedHint', { count: windowPrompt.otherSendableCount })"
          class="mb-3"
          data-gs="window-prompt-mixed-hint"
          show-icon
          type="info"
        />
        <ul class="oq__prompt-list">
          <li v-for="(item, idx) in windowPrompt.items" :key="idx">
            <strong>{{ item.company }}</strong>（{{ item.recipient }} · {{ item.country }}）：{{ item.reason }}
          </li>
        </ul>
      </template>
      <template #footer>
        <Button @click="windowPrompt = null">{{ $t('gainos.outreach.cancel') }}</Button>
        <Button data-gs="window-prompt-defer" @click="confirmDeferFromWindowPrompt">
          {{ $t('gainos.outreach.windowPromptDeferBtn') }}
        </Button>
        <Button
          data-gs="window-prompt-force"
          type="primary"
          @click="
            windowPrompt &&
            confirmForceSend(
              windowPrompt.draftIds,
              windowPrompt.items.map((item) => item.draftId),
              windowPrompt.busyKey,
            )
          "
        >
          {{ $t('gainos.outreach.windowPromptForceBtn') }}
        </Button>
      </template>
    </Modal>

    <Modal
      :open="Boolean(approvalReviewModal)"
      :title="$t('gainos.outreach.queueReviewApprovalTitle')"
      :width="640"
      data-gs="approval-review-modal"
      @cancel="approvalReviewModal = null"
    >
      <template v-if="approvalReviewModal">
        <p class="oq__prompt-lead">{{ $t('gainos.outreach.queueReviewApprovalHint') }}</p>
        <div class="oq__approval-drafts">
          <div
            v-for="item in approvalReviewModal.pending.drafts ?? []"
            :key="item.id"
            class="oq__approval-draft-card"
          >
            <Checkbox
              :checked="approvalReviewModal.approvedDraftIds.includes(item.id)"
              :data-gs="`approval-draft-check-${item.id}`"
              @change="(e) => toggleApprovalDraft(item.id, Boolean(e.target.checked))"
            >
              <strong>{{ item.recipientEmail }}</strong>
              <span v-if="item.companyName"> · {{ item.companyName }}</span>
              <span v-if="item.countryCode">（{{ item.countryCode }}）</span>
            </Checkbox>
            <div class="oq__approval-draft-subject">{{ item.subject }}</div>
            <div class="oq__approval-draft-body">{{ item.bodyPreview }}</div>
            <p v-if="item.attachments?.length" class="oq__muted">
              {{ $t('gainos.outreach.previewAttachments') }} ·
              {{ item.attachments.map(file => file.filename).join('、') }}
              <span class="block">{{ $t('gainos.outreach.materialsReferenceOnly') }}</span>
            </p>
          </div>
        </div>
        <Input.TextArea
          v-model:value="approvalReviewModal.declineReason"
          :maxlength="500"
          :placeholder="$t('gainos.outreach.queueDeclineReasonPlaceholder')"
          :rows="2"
          class="mt-3"
          data-gs="approval-decline-reason"
        />
      </template>
      <template #footer>
        <Button @click="approvalReviewModal = null">{{ $t('gainos.outreach.cancel') }}</Button>
        <Button
          :disabled="Boolean(busy)"
          :loading="Boolean(approvalReviewModal && busy === `decline:${approvalReviewModal.pending.batchId}`)"
          danger
          data-gs="approval-modal-decline"
          @click="submitApprovalDecision('decline')"
        >
          {{ $t('gainos.outreach.decline') }}
        </Button>
        <Button
          :disabled="
            Boolean(busy) ||
            ((approvalReviewModal?.pending.drafts?.length ?? 0) > 0 &&
              (approvalReviewModal?.approvedDraftIds.length ?? 0) === 0)
          "
          :loading="Boolean(approvalReviewModal && busy === `approve:${approvalReviewModal.pending.batchId}`)"
          data-gs="approval-modal-approve"
          type="primary"
          @click="submitApprovalDecision('approve')"
        >
          {{ $t('gainos.outreach.approve') }}
        </Button>
      </template>
    </Modal>

    <Modal
      v-if="isAdmin && evidencePrompt"
      open
      :title="$t('gainos.outreach.marketingEvidence')"
      :mask-closable="false"
      :closable="!evidencePrompt.saving"
      :keyboard="!evidencePrompt.saving"
      @cancel="evidencePrompt = null"
    >
      <Alert type="info" show-icon :message="$t('gainos.outreach.marketingEvidenceHint')" />
      <p>{{ evidencePrompt.draft.recipientEmail }} · {{ evidencePrompt.draft.subject }}</p>
      <Form layout="vertical">
        <Form.Item :label="$t('gainos.outreach.marketingPurpose')" required>
          <Input v-model:value="evidencePrompt.purpose" :maxlength="500" />
        </Form.Item>
        <Form.Item :label="$t('gainos.outreach.marketingBasis')" required>
          <Input v-model:value="evidencePrompt.basis" :maxlength="500" />
        </Form.Item>
        <Form.Item :label="$t('gainos.outreach.marketingReference')" required>
          <Input v-model:value="evidencePrompt.sourceRef" :maxlength="500" />
        </Form.Item>
        <template v-if="resolveD3JurisdictionPolicy(evidencePrompt.draft.countryCode) === 'CONSENT_REQUIRED'">
          <Form.Item :label="$t('gainos.outreach.marketingConsentReply')" required>
            <Input v-model:value="evidencePrompt.consentReplyId" :maxlength="36" />
          </Form.Item>
          <Form.Item :label="$t('gainos.outreach.marketingConsentQuote')" required>
            <Input.TextArea v-model:value="evidencePrompt.consentQuote" :maxlength="500" />
          </Form.Item>
        </template>
      </Form>
      <Alert v-if="evidencePrompt.error" type="error" show-icon :message="evidencePrompt.error" />
      <template #footer>
        <Button danger :disabled="evidencePrompt.saving" @click="saveMarketingEvidence(true)">
          {{ $t('gainos.outreach.marketingEvidenceRevoke') }}
        </Button>
        <Button :disabled="evidencePrompt.saving" @click="evidencePrompt = null">{{ $t('gainos.outreach.cancel') }}</Button>
        <Button type="primary" :loading="evidencePrompt.saving" @click="saveMarketingEvidence()">
          {{ $t('gainos.outreach.save') }}
        </Button>
      </template>
    </Modal>

    <Modal
      :open="Boolean(sanctionsPrompt)"
      :title="sanctionsPrompt?.marketing ? $t('gainos.outreach.marketingEvidence') : $t('gainos.outreach.sanctionsBlockTitle')"
      :width="560"
      data-gs="sanctions-prompt-modal"
      @cancel="sanctionsPrompt = null"
    >
      <template v-if="sanctionsPrompt">
        <Alert
          v-if="!sanctionsPrompt.marketing"
          :message="
            sanctionsPrompt.clearedDraftIds.length > 0
              ? $t('gainos.outreach.sanctionsPartialLead', { count: sanctionsPrompt.clearedDraftIds.length })
              : $t('gainos.outreach.sanctionsBlockLead')
          "
          class="mb-3"
          show-icon
          :type="sanctionsPrompt.clearedDraftIds.length > 0 ? 'warning' : 'error'"
        />
        <ul class="oq__prompt-list">
          <li v-for="(item, idx) in sanctionsPrompt.items" :key="idx">
            <strong>{{ item.company }}</strong>（{{ item.recipient }}）：{{ item.reason }}
          </li>
        </ul>
      </template>
      <template #footer>
        <Button data-gs="sanctions-prompt-close" @click="sanctionsPrompt = null">
          {{ $t('gainos.outreach.sanctionsBlockClose') }}
        </Button>
        <Button
          v-if="sanctionsPrompt && sanctionsPrompt.clearedDraftIds.length > 0"
          data-gs="sanctions-send-cleared"
          type="primary"
          @click="dispatchClearedFromSanctionsPrompt"
        >
          {{ $t('gainos.outreach.sanctionsSendClearedBtn', { count: sanctionsPrompt.clearedDraftIds.length }) }}
        </Button>
      </template>
    </Modal>

    <Modal
      :open="footerModalOpen"
      :title="$t('gainos.outreach.footerModalTitle')"
      :width="680"
      :footer="null"
      @cancel="footerModalOpen = false"
    >
      <div v-if="footerModalOpen" data-gs="outreach-footer-modal">
        <OutreachFooterSettingsPanel
          :is-admin="isAdmin"
          compact
          @updated="onFooterSettingsUpdated"
        />
      </div>
    </Modal>

    <Modal
      :open="Boolean(usAddressPrompt)"
      :title="$t('gainos.outreach.usAddressPromptTitle')"
      :width="560"
      @cancel="usAddressPrompt = null"
    >
      <div v-if="usAddressPrompt" data-gs="us-address-prompt-modal">
        <p class="oq__prompt-lead">{{ $t('gainos.outreach.usAddressPromptLead') }}</p>
        <ul class="oq__prompt-list">
          <li v-for="item in usAddressPrompt.items" :key="item.draftId">
            <strong>{{ item.company }}</strong>（{{ item.recipient }}）
          </li>
        </ul>
        <Alert
          v-if="!isAdmin"
          :message="$t('gainos.outreach.usAddressPromptMemberOnly')"
          class="mb-3"
          data-gs="us-address-prompt-member-only"
          show-icon
          type="warning"
        />
        <Form v-else layout="vertical">
          <Alert
            v-if="usAddressPrompt.suggestedAddress"
            :message="$t('gainos.outreach.usAddressSuggestedNotice')"
            class="mb-3"
            data-gs="us-address-suggested-alert"
            show-icon
            type="warning"
          />
          <Form.Item :label="$t('gainos.outreach.usAddressPromptInputLabel')">
            <Input
              v-model:value="usAddressPrompt.addressInput"
              :disabled="usAddressPrompt.saving"
              :maxlength="300"
              :placeholder="$t('gainos.outreach.usAddressPromptPlaceholder')"
              data-gs="us-address-prompt-input"
            />
          </Form.Item>
        </Form>
        <Alert
          v-if="usAddressPrompt.errorMessage"
          :message="usAddressPrompt.errorMessage"
          data-gs="us-address-prompt-error"
          role="alert"
          show-icon
          type="error"
        />
      </div>
      <template #footer>
        <Button @click="usAddressPrompt = null">{{ $t('gainos.outreach.cancel') }}</Button>
        <Button
          v-if="isAdmin && usAddressPrompt"
          :loading="usAddressPrompt.saving"
          data-gs="us-address-prompt-submit"
          type="primary"
          @click="submitUsAddressPrompt"
        >
          {{ $t('gainos.outreach.usAddressPromptSubmitBtn') }}
        </Button>
      </template>
    </Modal>
  </PageContainer>
</template>

<style scoped>
.oq--embedded {
  padding: 0;
  max-width: none;
  margin: 0;
  gap: 14px;
  min-width: 0;
}

.oq__embedded-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px 16px;
  min-width: 0;
}

.oq__sub {
  flex: 1 1 280px;
  margin: 0;
  min-width: 0;
  color: var(--gs-fg-muted);
  font-size: 13px;
  line-height: 1.5;
}

.oq__footer-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid var(--gs-border-subtle, rgba(15, 23, 42, 0.08));
  background: var(--gs-surface);
  font-size: 12.5px;
}

.oq__metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); overflow: hidden; border: 1px solid var(--gs-divider); border-radius: 10px; background: var(--gs-surface); }
.oq__metric { min-width: 0; padding: 12px 14px; border: 0; border-right: 1px solid var(--gs-divider); background: transparent; text-align: left; }
.oq__metric:last-child { border-right: 0; }
.oq__metric:hover { background: var(--gs-surface-2); }
.oq__metric.is-active { background: var(--gs-accent-soft); }
.oq__metric:focus-visible { outline: 2px solid var(--gs-accent); outline-offset: -2px; }
.oq__metric-label { display: block; overflow: hidden; color: var(--gs-fg-muted); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.oq__metric-value { display: block; margin-top: 4px; color: var(--gs-fg); font-size: 20px; font-variant-numeric: tabular-nums; line-height: 1.1; }
.oq__metric.is-active .oq__metric-value { color: var(--gs-accent-strong); }

@media (max-width: 760px) {
  .oq__metrics { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .oq__metric:nth-child(3n) { border-right: 0; }
  .oq__metric:nth-child(n + 4) { border-top: 1px solid var(--gs-divider); }
}

.oq__footer-bar-info {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.oq__footer-bar-label {
  font-weight: 500;
  color: var(--gs-fg);
}

.oq__footer-bar-sep {
  color: var(--gs-fg-muted);
}

.oq__footer-bar-fr {
  color: var(--gs-fg-muted);
}

.oq__draft-footer-preview {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--gs-surface-subtle, rgba(15, 23, 42, 0.03));
  border: 1px solid var(--gs-border-subtle, rgba(15, 23, 42, 0.08));
  margin-bottom: 10px;
}

.oq__draft-footer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-fg);
  margin-bottom: 6px;
}

.oq__draft-footer-line {
  margin: 0 0 3px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--gs-fg-muted);
  word-break: break-word;
}

.oq__surface {
  border: 1px solid var(--gs-divider);
  border-radius: 12px;
  background: var(--gs-surface);
  overflow: hidden;
  min-width: 0;
}

.oq__toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--gs-divider);
  background: var(--gs-surface);
}

.oq__filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.oq__filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--gs-fg-2);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 150ms ease, color 150ms ease, border-color 150ms ease;
}

.oq__filter-pill:hover {
  background: var(--gs-surface-2);
  color: var(--gs-fg);
}

.oq__filter-pill.is-active {
  background: var(--gs-accent-soft);
  border-color: var(--gs-accent);
  color: var(--gs-accent-strong);
}

.oq__filter-pill:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 1px;
}

.oq__pill-count {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--gs-fg-muted);
}

.oq__filter-pill.is-active .oq__pill-count {
  color: var(--gs-accent-strong);
}

.oq__toolbar-right {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.oq__search {
  width: 100%;
  flex: 1 1 180px;
}

.oq__action-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--gs-divider);
  background: var(--gs-surface-2);
  transition: background-color 150ms ease;
}

.oq__action-bar.has-selection {
  background: var(--gs-accent-soft);
}

.oq__selection-info {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.oq__selected-count {
  font-size: 13px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--gs-fg);
}

.oq__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.oq__skeleton {
  padding: 20px 16px;
}

.oq__empty {
  display: grid;
  justify-items: center;
  gap: 10px;
  padding: 40px 20px;
  text-align: center;
}

.oq__empty-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--gs-fg);
}

.oq__empty-desc {
  margin: 0;
  max-width: 520px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--gs-fg-muted);
}

.oq__empty-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  margin-top: 4px;
}

.oq__secondary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  border: 1px solid var(--gs-border);
  border-radius: 6px;
  padding: 0 14px;
  background: var(--gs-surface);
  color: var(--gs-fg-2);
  font-size: 13px;
  text-decoration: none;
  transition: border-color 150ms ease, color 150ms ease;
}

.oq__secondary:hover {
  border-color: var(--gs-accent);
  color: var(--gs-accent-strong);
}

.oq__recipient-cell {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.oq__recipient-email {
  font-size: 13px;
  font-weight: 500;
  color: var(--gs-fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.oq__recipient-company {
  font-size: 12px;
  color: var(--gs-fg-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.oq__country {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  color: var(--gs-fg-2);
}

.oq__subject-cell {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.oq__subject {
  padding-inline: 0;
  max-width: 100%;
  height: auto;
  justify-self: start;
  white-space: normal;
  text-align: left;
  line-height: 1.45;
}

.oq__subject-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.oq__status-cell {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.oq__status-info {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--gs-fg-muted);
  cursor: help;
}

.oq__status-info:hover,
.oq__status-info:focus-visible {
  color: var(--gs-accent-strong);
  outline: none;
}

.oq__time {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--gs-fg-muted);
  white-space: nowrap;
}

.oq__row-actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
}

.oq__approval-strip {
  display: grid;
  gap: 8px;
  padding: 12px 16px;
  border: 1px solid var(--gs-warn);
  border-radius: 10px;
  background: var(--gs-warn-bg);
}

.oq__approval-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}

.oq__approval-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}

.oq__approval-meta {
  font-size: 12.5px;
  color: var(--gs-fg-2);
}

.oq__preview-meta {
  margin: 0 0 10px;
  font-size: 13px;
  color: var(--gs-fg-muted);
}

.oq__mail-body {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 55vh;
  overflow: auto;
  padding: 12px;
  border: 1px solid var(--gs-divider);
  border-radius: 8px;
  background: var(--gs-surface-2);
  font-size: 13.5px;
  line-height: 1.65;
}

.oq__prompt-lead {
  margin: 0 0 10px;
  font-size: 13.5px;
  color: var(--gs-fg-2);
}

.oq__prompt-list {
  margin: 0;
  padding-left: 18px;
  display: grid;
  gap: 6px;
  font-size: 13px;
  color: var(--gs-fg);
}

.oq__muted {
  color: var(--gs-fg-muted);
  font-size: 12.5px;
}

.oq__icebreakers {
  border: 1px solid var(--gs-divider);
  border-radius: 10px;
  padding: 10px 12px;
  margin-bottom: 12px;
  display: grid;
  gap: 6px;
  background: var(--gs-surface-2);
}

.oq__icebreakers-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--gs-fg);
}

.oq__icebreaker-row {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
  font-size: 12.5px;
}

.oq__icebreaker-text {
  color: var(--gs-fg-2);
  flex: 1;
}

.oq__load-more {
  display: flex;
  justify-content: center;
  padding: 12px 16px;
  border-top: 1px solid var(--gs-divider);
  background: var(--gs-surface);
}

.oq__approval-drafts {
  display: grid;
  gap: 10px;
  max-height: 45vh;
  overflow: auto;
}

.oq__approval-draft-card {
  display: grid;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid var(--gs-divider);
  border-radius: 8px;
  background: var(--gs-surface-2);
}

.oq__approval-draft-subject {
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
  padding-left: 24px;
}

.oq__approval-draft-body {
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--gs-fg-muted);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  padding-left: 24px;
}

@container (min-width: 761px) {
  .oq__search { width: 240px; flex: 0 1 auto; }
}

.oq--inbox {
  width: 100%;
  min-height: 0;
  min-width: 0;
  max-width: none;
  align-content: start;
  gap: 20px;
  margin: 0;
  padding: 26px 32px;
  overflow: auto;
  background: var(--gs-surface);
}
.oq__inbox-title {
  font-size: 21px;
  font-weight: 600;
  line-height: 1.5;
  margin: 0;
}
.oq__settings-body { display: grid; gap: 16px; grid-template-columns: minmax(0, 1fr); }
.oq__settings, .oq--inbox .oq__bulk-btn {
  display: inline-flex;
  gap: 7px;
  align-items: center;
  justify-content: center;
  height: 34px;
  border-radius: 8px;
  font-size: 13px;
}
.oq--inbox .oq__surface { border: 0; border-radius: 0; overflow: visible; }
.oq--inbox .oq__toolbar { padding: 0 0 20px; border: 0; }
.oq--inbox .oq__filters { gap: 8px; }
.oq--inbox .oq__filter-pill { height: 33px; padding: 0 10px; border: 0; gap: 4px; }
.oq--inbox .oq__filter-pill.is-active { font-weight: 600; }
.oq--inbox .oq__search {
  width: 275px;
  height: 37px;
  background: var(--gs-inbox-surface-low);
  border-color: var(--gs-inbox-outline-variant);
  color: var(--gs-fg-muted);
  border-radius: 8px;
  font-size: 13px;
}
.oq--inbox .oq__search :deep(input) { background: transparent; }
.oq--inbox .oq__action-bar { padding: 10px 0 16px; border: 0; background: transparent; }
.oq--inbox .oq__selected-count { color: var(--gs-fg-2); }
.oq--inbox .oq__table {
  border: 1px solid var(--gs-inbox-outline-variant);
  border-radius: 12px;
  overflow: hidden;
  box-shadow: none;
}
.oq--inbox .oq__table :deep(thead > tr > th) {
  height: 50px;
  color: var(--gs-fg-2);
  font-size: 12.5px;
  font-weight: 500;
  background: var(--gs-inbox-surface-low);
}
.oq--inbox .oq__table :deep(thead > tr > th::before) { display: none; }
.oq--inbox .oq__table :deep(tbody > tr > td) { height: 71px; font-size: 13px; }
.oq--inbox .oq__recipient-email { font-weight: 600; }
.oq--inbox .oq__subject { font-size: 13px; overflow-wrap: anywhere; }
.oq--inbox .oq__subject-tags:empty { display: none; }
</style>
