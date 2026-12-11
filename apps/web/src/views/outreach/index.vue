<script lang="ts" setup>
/**
 * 触达批次（M2 步 11-2 + Phase 1 断点修复）：
 * - 修复联系人选择器：拉取线索档案 + canonicalCompany 具名联系人与公司官方职能邮箱（不再读恒空的 pkg.contacts）；
 * - 草稿新增/编辑支持 countryCode（自动从线索国家带入）并在模态框提示 D3 法域合规；
 * - 编辑草稿带出原收件人，手工改邮箱时仅保留与收件邮箱匹配的 contactPointId；
 * - 支持读取 route.query.lead 预选线索，一键预填到当前草稿批次或引导先建批次。
 */
import type {
  CampaignSummary,
  CanonicalContact,
  ChannelSuppressionStatus,
  Lead,
  OutreachBatchDetail,
  OutreachBatchSummary,
  OutreachDraftInput,
  OutreachDraftView,
  OutreachT1ReadinessView,
  SellerDocument,
} from '#/api/gainos';
import type { SignalIcebreakerSuggestion, T1AttachmentRef } from '@gain-saas/shared';
import type { FormInstance, Rule } from 'ant-design-vue/es/form';

import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';

import { Alert, Button, Checkbox, Form, Input, Modal, Select, Table, Tag } from 'ant-design-vue';

import {
  deriveOutreachActions,
  formatDateTime,
  glossaryStatus,
  insertIcebreakerIntoBody,
  normalizeIcebreakerSuggestions,
  replaceDerivedNameGreeting,
  resolveD3JurisdictionPolicy,
  statusClass,
  T1_ALLOWED_ATTACHMENT_MIMES,
  T1_MAX_ATTACHMENT_BYTES,
  T1_MAX_ATTACHMENTS,
  validateT1Attachments,
} from '@gain-saas/shared';
import { preferences } from '@vben/preferences';

import { feedback } from '#/feedback';
import { $t } from '#/locales';

import PageContainer from '#/components/gainos/page-container.vue';
import PageHeader from '#/components/gainos/page-header.vue';

import { failureText, gainosApi } from '#/api/gainos';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';

import T1OperationsPanel from './T1OperationsPanel.vue';

defineOptions({ name: 'OutreachBatches' });

// 内嵌在「商机与触达」枢纽时不渲染自己的页头。
defineProps<{ embedded?: boolean }>();

const route = useRoute();
const { isAdmin, can, loaded: accessLoaded, ensureLoaded } = useWorkspaceAccess();
const canDraftOutreach = computed(() => isAdmin.value || can('outreach.draft'));
const canApproveOutreach = computed(() => isAdmin.value || can('outreach.approve'));
const canSendOutreach = computed(() => isAdmin.value || can('outreach.send'));
const showReadOnlyHint = computed(
  () => accessLoaded.value && !isAdmin.value && !canDraftOutreach.value,
);

const batches = ref<OutreachBatchSummary[]>([]);
const detail = ref<OutreachBatchDetail | null>(null);
const loading = ref(true);
const detailLoading = ref(false);
const error = ref<{ title: string; why?: string; next?: string } | null>(null);
const notice = ref<string | null>(null);
const busy = ref<string | null>(null);

const showCreate = ref(false);
const batchName = ref('');
const selectedCampaignId = ref<string | undefined>(undefined);
const campaigns = ref<CampaignSummary[]>([]);

const campaignOptions = computed(() =>
  campaigns.value.map((campaign) => ({
    value: campaign.id,
    label: campaign.name,
  })),
);

interface DraftForm {
  leadId?: string;
  recipientKey?: string;
  recipientEmail: string;
  companyName: string;
  countryCode: string;
  subject: string;
  body: string;
  attachmentIds: string[];
}

interface PickerCandidate {
  key: string;
  contactRef: string;
  contactPointId: string;
  name: string;
  nameDerivedPendingReview?: boolean;
  title?: string | null;
  email: string;
  suppression?: ChannelSuppressionStatus | null;
  kind: 'contact' | 'company_channel' | 'saved';
}

interface PreselectedLeadContext {
  leadId: string;
  companyName: string;
  countryCode: string;
  candidates: PickerCandidate[];
  icebreakers: SignalIcebreakerSuggestion[];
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
const pickerContext = ref<PreselectedLeadContext | null>(null);
const pickerIcebreakers = computed(() => pickerContext.value?.icebreakers ?? []);

type DraftDialog =
  | { mode: 'create' }
  | {
      mode: 'edit';
      draftId: string;
      savedRecipient: PickerCandidate;
      companyName: string;
      countryCode: string;
    };

const draftDialog = ref<DraftDialog | null>(null);
const savedDraft = computed(() => draftDialog.value?.mode === 'edit' ? draftDialog.value : null);
const draftForm = ref<DraftForm>(emptyDraft());
const draftFormName = 'outreach-draft';
const draftFormRef = ref<FormInstance>();
const draftError = ref<string | null>(null);

const trimField = (value: string) => value.trim();
const draftRules = computed<Record<string, Rule[]>>(() => ({
  leadId: [{
    required: draftDialog.value?.mode === 'create',
    message: $t('gainos.outreach.pickLeadRequired'),
  }],
  recipientKey: [{
    required: Boolean(draftForm.value.leadId || savedDraft.value),
    message: $t('gainos.outreach.draftContactInvalid'),
  }],
  recipientEmail: [{
    type: 'email',
    required: true,
    transform: trimField,
    max: 320,
    message: $t('gainos.outreach.draftEmailInvalid'),
  }],
  countryCode: [
    {
      required: Boolean(
        savedDraft.value?.countryCode &&
        draftForm.value.recipientKey &&
        draftForm.value.recipientKey !== savedDraft.value.savedRecipient.key
      ),
      transform: trimField,
      message: $t('gainos.outreach.countryRequiredForNewRecipient'),
    },
    {
      transform: trimField,
      pattern: /^[a-z]{2}$/i,
      message: $t('gainos.outreach.countryInvalid'),
    },
  ],
  companyName: [{
    transform: trimField,
    max: 200,
    message: $t('gainos.outreach.draftCompanyTooLong'),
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

const decisionReason = ref('');

const preselectedLead = ref<PreselectedLeadContext | null>(null);
const preselectLoading = ref(false);
const autoOpenAfterCreate = ref(false);
const contactMetaByRef = ref<
  Record<string, { contactName: string; contactRef: string; nameDerivedPendingReview: boolean }>
>({});

const initialT1ContactMeta = computed(() => {
  const firstRef = detail.value?.drafts?.[0]?.contactRef?.trim() ?? '';
  return firstRef ? (contactMetaByRef.value[firstRef] ?? null) : null;
});

function emptyDraft(): DraftForm {
  return {
    recipientEmail: '',
    companyName: '',
    countryCode: '',
    subject: '',
    body: '',
    attachmentIds: [],
  };
}

function label(domain: 'outreachBatch' | 'outreachDraft', value: string | undefined | null): string {
  const entry = glossaryStatus(domain, value ?? undefined, preferences.app.locale);
  return entry?.label ?? $t('gainos.outreach.unknownStatus');
}
function tone(domain: 'outreachBatch' | 'outreachDraft', value: string | undefined | null): string {
  return statusClass(glossaryStatus(domain, value ?? undefined, preferences.app.locale)?.tone ?? 'neutral');
}
function when(value: string | null | undefined): string {
  return formatDateTime(value) || '—';
}

const latestApproval = computed(() => detail.value?.approvals[0] ?? null);
const excludedDraftIds = ref(new Set<string>());
const previewDraft = ref<OutreachDraftView | null>(null);
const pendingDrafts = computed(() =>
  detail.value?.drafts.filter((draft) => draft.status === 'PENDING_APPROVAL') ?? [],
);
const approvedDraftIds = computed(() =>
  pendingDrafts.value.filter((draft) => !excludedDraftIds.value.has(draft.id)).map((draft) => draft.id),
);
watch(() => latestApproval.value?.id, () => {
  excludedDraftIds.value.clear();
  decisionReason.value = '';
}, { flush: 'sync' });

function setDraftApproval(draftId: string, checked: boolean): void {
  if (checked) excludedDraftIds.value.delete(draftId);
  else excludedDraftIds.value.add(draftId);
}
// 按钮可用性统一由共享状态机派生（v3.0 ch07），页面不再自己判断状态。
const flowActions = computed(() =>
  deriveOutreachActions({ status: detail.value?.status, draftCount: detail.value?.drafts.length ?? 0 }),
);
const canEdit = computed(() => canDraftOutreach.value && flowActions.value.canAddDraft);
const canSubmit = computed(() => canDraftOutreach.value && flowActions.value.canSubmit);
const canDecide = computed(
  () =>
    canApproveOutreach.value &&
    flowActions.value.canApprove &&
    latestApproval.value?.state === 'PENDING',
);
const canReopen = computed(
  () =>
    canDraftOutreach.value &&
    (detail.value?.status === 'DECLINED' || detail.value?.status === 'EXPIRED'),
);
const canExecuteBatch = computed(
  () => canSendOutreach.value && (detail.value?.status === 'APPROVED' || detail.value?.status === 'QUEUED'),
);
const canSendBatch = computed(() => canExecuteBatch.value && readiness.value.sendEnabled);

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

async function loadReadinessAndBrochures(): Promise<void> {
  try {
    const r = await gainosApi.outreachT1Readiness();
    if (r && typeof r === 'object' && typeof r.sendEnabled === 'boolean') {
      readiness.value = r;
    }
  } catch {
    readiness.value = { sendEnabled: false, shadowMode: true, smtpConfigured: false, fromDomain: null };
  }
  try {
    const companies = await gainosApi.companies();
    const companyId = Array.isArray(companies) ? companies[0]?.id : undefined;
    if (!companyId) return;
    const docs = await gainosApi.sellerDocuments(companyId);
    const list: SellerDocument[] = Array.isArray(docs) ? docs : [];
    readyBrochures.value = list
      .filter((doc) => {
        const rawMime = doc.mime ?? (doc as { mimeType?: string }).mimeType ?? '';
        const mime = String(rawMime).toLowerCase().split(';')[0] ?? '';
        const size = Number(doc.sizeBytes ?? 0);
        return (
          String(doc.status ?? '').toLowerCase() === 'ready' &&
          T1_ALLOWED_ATTACHMENT_MIMES.has(mime) &&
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
    readyBrochures.value = [];
  }
}

async function executeSendBatch(): Promise<void> {
  if (!canSendBatch.value || !detail.value || busy.value) return;
  busy.value = 'send';
  error.value = null;
  try {
    const summary = await gainosApi.sendOutreachBatch(detail.value.id);
    notice.value = $t('gainos.outreach.sendResultNotice', {
      sent: summary.sent,
      skipped: summary.skipped,
      deferred: summary.deferred,
      shadowed: summary.shadowed,
      failed: summary.failed,
    });
    await Promise.all([selectBatch(detail.value.id), loadBatches()]);
  } catch (err) {
    error.value = failureText(err);
  } finally {
    busy.value = null;
  }
}

async function loadCampaigns(): Promise<void> {
  try {
    const rows = await gainosApi.campaigns();
    campaigns.value = Array.isArray(rows) ? rows : [];
  } catch {
    campaigns.value = [];
  }
}

const draftJurisdictionPolicy = computed(() => {
  const cc = draftForm.value.countryCode.trim().toUpperCase();
  if (!cc) return 'REVIEW_REQUIRED';
  return resolveD3JurisdictionPolicy(cc, { companyName: draftForm.value.companyName });
});

async function resolveLeadCandidates(leadId: string, includeDraft = false): Promise<PreselectedLeadContext> {
  const options = { silentErrorToast: true };
  const pkg = await gainosApi.leadPackage(leadId, options);
  const canonicalId = pkg.company?.canonical_company_id;
  const [canonical, existingDraft] = await Promise.allSettled([
    canonicalId && isAdmin.value ? gainosApi.canonicalCompany(canonicalId, options) : null,
    includeDraft ? gainosApi.outreachDrafts(leadId) : null,
  ]);

  const contacts: CanonicalContact[] = [
    ...(canonical.status === 'fulfilled' ? canonical.value?.company?.contacts ?? [] : []),
    ...((pkg as unknown as { contacts?: CanonicalContact[] }).contacts ?? []),
  ];
  const seenContactIds = new Set<string>();
  const seenEmails = new Set<string>();
  const candidates: PickerCandidate[] = [];

  for (const contact of contacts) {
    if (!contact?.id || seenContactIds.has(contact.id)) continue;
    seenContactIds.add(contact.id);
    const emailPoints = (contact.contactPoints ?? []).filter(
      (pt) =>
        String(pt.type ?? '').toLowerCase() === 'email' &&
        pt.value &&
        pt.status !== 'INVALID' &&
        pt.status !== 'BLOCKED',
    );
    const activeEmailPoints = emailPoints.filter((pt) => !pt.suppression?.suppressed);
    const best =
      activeEmailPoints.find((pt) => pt.status === 'VALID') ??
      activeEmailPoints[0] ??
      emailPoints.find((pt) => pt.status === 'VALID') ??
      emailPoints[0];
    if (best?.value) seenEmails.add(best.value.toLowerCase());
    const derivedPending = Boolean(contact.nameDerivedPendingReview);
    contactMetaByRef.value = {
      ...contactMetaByRef.value,
      [contact.id]: {
        contactName: contact.fullName,
        contactRef: contact.id,
        nameDerivedPendingReview: derivedPending,
      },
    };
    candidates.push({
      key: `contact:${contact.id}`,
      contactRef: contact.id,
      contactPointId: best?.id ?? '',
      name: contact.fullName,
      nameDerivedPendingReview: derivedPending,
      title: contact.title,
      email: best?.value ?? '',
      suppression: best?.suppression ?? (contact.suppression?.suppressed ? contact.suppression : null),
      kind: 'contact',
    });
  }

  for (const ch of pkg.company_channels ?? []) {
    if (ch.channel !== 'email' || !ch.value) continue;
    const normalized = ch.value.trim().toLowerCase();
    if (seenEmails.has(normalized)) continue;
    seenEmails.add(normalized);
    candidates.push({
      key: `channel:${normalized}`,
      contactRef: pkg.lead_id,
      contactPointId: '',
      name: '',
      email: ch.value.trim(),
      suppression: ch.suppression ?? null,
      kind: 'company_channel',
    });
  }

  if (candidates.length === 0 && canonical.status === 'rejected') throw canonical.reason;

  const storedDraft = existingDraft.status === 'fulfilled' ? existingDraft.value : null;
  const draftObj = storedDraft && typeof storedDraft === 'object'
    ? storedDraft as Record<string, unknown>
    : null;
  const draftSubject =
    typeof draftObj?.subject === 'string' && draftObj.subject.trim()
      ? draftObj.subject.trim()
      : '';
  const draftBody =
    (typeof draftObj?.body === 'string' && draftObj.body.trim()) ||
    (typeof draftObj?.text === 'string' && draftObj.text.trim()) ||
    '';

  return {
    leadId: pkg.lead_id,
    companyName: pkg.company?.name ?? '',
    countryCode: (pkg.company?.country ?? '').trim().toUpperCase(),
    candidates,
    icebreakers: normalizeIcebreakerSuggestions(pkg),
    draftSubject,
    draftBody,
  };
}

async function loadBatches(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    batches.value = await gainosApi.outreachBatches();
    if (!detail.value && batches.value[0]) {
      const preferred =
        batches.value.find((item) => item.status === 'DRAFT') ?? batches.value[0];
      await selectBatch(preferred.id);
    }
  } catch (err) {
    error.value = failureText(err);
  } finally {
    loading.value = false;
  }
}

async function selectBatch(batchId: string): Promise<void> {
  detailLoading.value = true;
  error.value = null;
  notice.value = null;
  try {
    detail.value = await gainosApi.outreachBatch(batchId);
  } catch (err) {
    error.value = failureText(err);
  } finally {
    detailLoading.value = false;
  }
}

async function createBatch(): Promise<void> {
  if (!canDraftOutreach.value || !batchName.value.trim()) return;
  busy.value = 'create';
  error.value = null;
  try {
    const campaignId = selectedCampaignId.value?.trim() || undefined;
    const created = await gainosApi.createOutreachBatch({
      name: batchName.value.trim(),
      ...(campaignId ? { campaignId } : {}),
    });
    showCreate.value = false;
    batchName.value = '';
    selectedCampaignId.value = undefined;
    await loadBatches();
    await selectBatch(created.id);
    if (autoOpenAfterCreate.value && preselectedLead.value) {
      autoOpenAfterCreate.value = false;
      openPrefilledDraftFromLead(preselectedLead.value);
    }
  } catch (err) {
    error.value = failureText(err);
  } finally {
    busy.value = null;
  }
}

function openCreateDraft(): void {
  if (!canDraftOutreach.value) return;
  openDraft({ mode: 'create' }, emptyDraft());
}

function openPrefilledDraftFromLead(ctx: PreselectedLeadContext): void {
  if (!canDraftOutreach.value) return;
  const selectable = ctx.candidates.filter((item) => !item.suppression?.suppressed);
  const best = selectable.find((item) => item.email) ?? selectable[0];
  openDraft({ mode: 'create' }, {
    ...emptyDraft(),
    leadId: ctx.leadId,
    recipientKey: best?.key,
    recipientEmail: best?.email ?? '',
    companyName: ctx.companyName,
    countryCode: ctx.countryCode,
    subject: ctx.draftSubject,
    body: best?.nameDerivedPendingReview
      ? replaceDerivedNameGreeting(ctx.draftBody, best.name, ctx.countryCode)
      : ctx.draftBody,
  }, ctx);
}

function applyPreselectedLead(): void {
  if (!canDraftOutreach.value) return;
  const ctx = preselectedLead.value;
  if (!ctx) return;
  if (detail.value && canEdit.value) {
    openPrefilledDraftFromLead(ctx);
    return;
  }
  const editableBatch = batches.value.find((item) => item.status === 'DRAFT');
  if (editableBatch) {
    void selectBatch(editableBatch.id).then(() => {
      if (canEdit.value) openPrefilledDraftFromLead(ctx);
    });
    return;
  }
  batchName.value = ctx.companyName ? `${ctx.companyName}` : '';
  showCreate.value = true;
  autoOpenAfterCreate.value = true;
}

const pickerQueues = ['recommended', 'needs_review'] as const;
type PickerQueue = (typeof pickerQueues)[number];

const pickerLeads = ref<Lead[]>([]);
const pickerLeadCursors = ref<Partial<Record<PickerQueue, string | null>>>({});
const pickerLeadsLoading = ref(false);
const pickerLeadsFailed = ref(false);
const pickerContactsLoading = ref(false);
const pickerContactsFailed = ref(false);
let pickerContactRequest = 0;
const pickerHasMoreLeads = computed(() => pickerQueues.some((queue) => Boolean(pickerLeadCursors.value[queue])));
const pickerCandidates = computed(() => {
  if (draftForm.value.leadId) return pickerContext.value?.candidates ?? [];
  return savedDraft.value ? [savedDraft.value.savedRecipient] : [];
});
const contactOptions = computed(() =>
  pickerCandidates.value.map((candidate) => ({
    value: candidate.key,
    disabled: Boolean(candidate.suppression?.suppressed),
    label: candidate.kind === 'saved'
      ? candidate.email
      : [
          candidate.kind === 'company_channel'
            ? $t('gainos.outreach.officialInboxTag')
            : candidate.name || $t('gainos.outreach.unnamedContact'),
          candidate.email || candidate.title,
          candidate.suppression?.suppressed ? $t('gainos.suppression.blockedSelectHint') : undefined,
        ].filter(Boolean).join(' · '),
  })),
);

function openDraft(dialog: DraftDialog, form: DraftForm, context: PreselectedLeadContext | null = null): void {
  draftForm.value = form;
  pickerContext.value = context;
  pickerLeads.value = context
    ? [{ id: context.leadId, company: { name: context.companyName, country: context.countryCode } }]
    : [];
  pickerLeadCursors.value = {};
  pickerLeadsLoading.value = false;
  pickerLeadsFailed.value = false;
  pickerContactsLoading.value = false;
  pickerContactsFailed.value = false;
  draftError.value = null;
  draftDialog.value = dialog;
  void loadPickerLeads();
}

async function loadPickerLeads(): Promise<void> {
  const dialog = draftDialog.value;
  if (!dialog || pickerLeadsLoading.value) return;
  const queues = pickerQueues.filter((queue) => pickerLeadCursors.value[queue] !== null);
  if (queues.length === 0) return;

  pickerLeadsLoading.value = true;
  pickerLeadsFailed.value = false;
  const pages = await Promise.allSettled(queues.map((queue) => gainosApi.pagedLeads({
    queue,
    limit: 50,
    cursor: pickerLeadCursors.value[queue] ?? undefined,
  })));
  if (draftDialog.value !== dialog) return;

  const leads = new Map(pickerLeads.value.map((item) => [item.id, item]));
  for (const [index, queue] of queues.entries()) {
    const result = pages[index];
    if (result?.status !== 'fulfilled') {
      pickerLeadsFailed.value = true;
      continue;
    }
    for (const lead of result.value.data) {
      if (lead?.id) leads.set(lead.id, lead);
    }
    pickerLeadCursors.value[queue] = result.value.page?.next_cursor ?? null;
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
  draftForm.value.leadId = leadId;
  pickerContext.value = null;
  selectDraftRecipient(leadId ? undefined : savedDraft.value?.savedRecipient.key);
  draftFormRef.value?.clearValidate(['leadId']);
  void loadPickerContacts();
}

async function loadPickerContacts(): Promise<void> {
  const dialog = draftDialog.value;
  const leadId = draftForm.value.leadId;
  const request = ++pickerContactRequest;
  pickerContactsFailed.value = false;
  pickerContactsLoading.value = Boolean(dialog && leadId);
  if (!dialog || !leadId) return;

  const isCurrent = () => draftDialog.value === dialog && request === pickerContactRequest;
  try {
    const context = await resolveLeadCandidates(leadId);
    if (isCurrent()) pickerContext.value = context;
  } catch {
    if (isCurrent()) pickerContactsFailed.value = true;
  } finally {
    if (isCurrent()) pickerContactsLoading.value = false;
  }
}

function selectDraftRecipient(key?: unknown): void {
  const candidate = pickerCandidates.value.find((item) => item.key === key);
  if (candidate?.suppression?.suppressed) return;
  const source = draftForm.value.leadId ? pickerContext.value : savedDraft.value;
  draftForm.value.recipientKey = candidate?.key;
  draftForm.value.recipientEmail = candidate?.email ?? '';
  draftForm.value.companyName = source?.companyName ?? '';
  draftForm.value.countryCode = source?.countryCode ?? '';
  if (candidate?.nameDerivedPendingReview && draftForm.value.body) {
    draftForm.value.body = replaceDerivedNameGreeting(
      draftForm.value.body, candidate.name, draftForm.value.countryCode,
    );
  }
  draftFormRef.value?.clearValidate(['recipientKey', 'recipientEmail', 'companyName', 'countryCode']);
}

function openEditDraft(draft: OutreachDraftView): void {
  if (!canDraftOutreach.value) return;
  const savedRecipient: PickerCandidate = {
    key: 'saved',
    contactRef: draft.contactRef,
    contactPointId: draft.contactPointId ?? '',
    name: '',
    email: draft.recipientEmail,
    kind: 'saved',
  };
  const companyName = draft.companyName ?? '';
  const countryCode = (draft.countryCode ?? '').trim().toUpperCase();
  openDraft({
    mode: 'edit',
    draftId: draft.id,
    savedRecipient,
    companyName,
    countryCode,
  }, {
    recipientKey: savedRecipient.key,
    recipientEmail: draft.recipientEmail,
    companyName,
    countryCode,
    subject: draft.subject,
    body: draft.body,
    attachmentIds: (draft.attachments ?? []).map((item) => item.documentId),
  });
}

function selectedDraftAttachments(): T1AttachmentRef[] {
  return draftForm.value.attachmentIds
    .map((id) => readyBrochures.value.find((doc) => doc.documentId === id))
    .filter((doc): doc is T1AttachmentRef => Boolean(doc));
}

async function saveDraft(): Promise<void> {
  const form = draftFormRef.value;
  const dialog = draftDialog.value;
  const batchId = detail.value?.id;
  if (!canDraftOutreach.value || !form || !dialog || !batchId || busy.value === 'draft') return;

  draftError.value = null;
  try {
    await form.validate();
  } catch (error) {
    const name = (error as { errorFields?: { name: (number | string)[] }[] }).errorFields?.[0]?.name;
    if (name && draftDialog.value === dialog) {
      await nextTick();
      form.scrollToField(name, { block: 'center' });
      document.getElementById(`${draftFormName}_${name.join('_')}`)?.focus({ preventScroll: true });
    }
    return;
  }
  if (draftDialog.value !== dialog || busy.value) return;

  const recipient = pickerCandidates.value.find((item) => item.key === draftForm.value.recipientKey);
  if (!recipient) return;
  const email = draftForm.value.recipientEmail.trim();
  if (recipient.suppression?.suppressed || pickerCandidates.value.some(
    (item) => item.suppression?.suppressed && item.email.trim().toLowerCase() === email.toLowerCase(),
  )) {
    draftError.value = $t('gainos.suppression.blockedSelectHint');
    return;
  }
  const country = draftForm.value.countryCode.trim().toUpperCase();
  const contactPointId = email.toLowerCase() === recipient.email.trim().toLowerCase()
    ? recipient.contactPointId || null
    : null;

  const attachments = selectedDraftAttachments();
  const input: OutreachDraftInput = {
    contactRef: recipient.contactRef,
    contactPointId,
    recipientEmail: email,
    ...(draftForm.value.companyName.trim() ? { companyName: draftForm.value.companyName.trim() } : {}),
    ...(country ? { countryCode: country } : {}),
    subject: draftForm.value.subject.trim(),
    body: draftForm.value.body.trim(),
    ...(attachments.length > 0 || dialog.mode === 'edit' ? { attachments } : {}),
  };
  busy.value = 'draft';
  try {
    const options = { silentErrorToast: true };
    if (dialog.mode === 'create') {
      await gainosApi.addOutreachDraft(batchId, input, options);
    } else {
      await gainosApi.updateOutreachDraft(batchId, dialog.draftId, input, options);
    }
    draftDialog.value = null;
    await selectBatch(batchId);
  } catch (error) {
    const failure = failureText(error);
    draftError.value = failure.code === 'VALIDATION_ERROR'
      ? $t('gainos.outreach.draftValidationFallback')
      : [failure.title, failure.next].filter(Boolean).join(' ');
  } finally {
    busy.value = null;
  }
}

function removeDraft(draft: OutreachDraftView): void {
  if (!canDraftOutreach.value || !detail.value) return;
  const batchId = detail.value.id;
  feedback.confirm({
    title: $t('gainosP0.outreach.removeDraftTitle'),
    content: $t('gainosP0.outreach.removeDraftConfirm', {
      recipient: draft.recipientEmail,
      subject: draft.subject,
    }),
    okText: $t('gainosP0.outreach.removeDraftOk'),
    cancelText: $t('gainos.outreach.cancel'),
    okType: 'danger',
    onOk: async () => {
      busy.value = `remove:${draft.id}`;
      try {
        await gainosApi.removeOutreachDraft(batchId, draft.id);
        await selectBatch(batchId);
      } catch (err) {
        error.value = failureText(err);
      } finally {
        busy.value = null;
      }
    },
  });
}

async function submitBatch(): Promise<void> {
  if (!canDraftOutreach.value || !detail.value) return;
  busy.value = 'submit';
  try {
    await gainosApi.submitOutreachBatch(detail.value.id);
    notice.value = $t('gainos.outreach.submitted');
    await Promise.all([selectBatch(detail.value.id), loadBatches()]);
  } catch (err) {
    error.value = failureText(err);
  } finally {
    busy.value = null;
  }
}

async function decide(decision: 'approve' | 'decline'): Promise<void> {
  const current = detail.value;
  const approval = latestApproval.value;
  const selected = approvedDraftIds.value;
  if (!canDecide.value || !current || !approval || busy.value || detailLoading.value ||
    (decision === 'approve' && selected.length === 0)) return;

  busy.value = decision;
  error.value = null;
  try {
    const updated = await gainosApi.decideOutreachBatch(current.id, approval.id, {
      decision,
      ...(decision === 'approve' ? { approvedDraftIds: selected } : {}),
      ...(decisionReason.value.trim() ? { reason: decisionReason.value.trim() } : {}),
    });
    if (detail.value?.id === current.id) {
      detail.value = updated;
      notice.value = decision === 'approve'
        ? $t('gainos.outreach.approvedSelection', { count: selected.length })
        : $t('gainos.outreach.declined');
    }
    await loadBatches();
  } catch (err) {
    error.value = failureText(err);
  } finally {
    busy.value = null;
  }
}

async function reopen(): Promise<void> {
  if (!canDraftOutreach.value || !detail.value) return;
  busy.value = 'reopen';
  try {
    detail.value = await gainosApi.reopenOutreachBatch(detail.value.id);
    notice.value = $t('gainos.outreach.reopened');
    await loadBatches();
  } catch (err) {
    error.value = failureText(err);
  } finally {
    busy.value = null;
  }
}

function eventLabel(type: string): string {
  const key = `gainos.outreach.event${type}`;
  const text = $t(key);
  return text === key ? $t('gainos.outreach.eventOther') : text;
}

const draftColumns = computed(() => [
  ...(canDecide.value ? [{ key: 'review', title: $t('gainos.outreach.reviewColumn'), width: 64 }] : []),
  { key: 'recipient', dataIndex: 'recipientEmail', title: $t('gainos.outreach.recipient') },
  { key: 'company', dataIndex: 'companyName', title: $t('gainos.outreach.company'), width: 170 },
  { key: 'country', dataIndex: 'countryCode', title: $t('gainos.outreach.countryCode'), width: 88 },
  { key: 'subject', dataIndex: 'subject', title: $t('gainos.outreach.subject') },
  { key: 'status', dataIndex: 'status', title: $t('gainos.outreach.status'), width: 120 },
  ...(canEdit.value ? [{ key: 'actions', dataIndex: 'actions', title: '', width: 130 }] : []),
]);

const leadOptions = computed(() =>
  pickerLeads.value.map((lead) => ({
    value: lead.id,
    label: [
      lead.company?.name || lead.company?.domain || $t('gainos.outreach.unnamedLead'),
      lead.company?.name ? lead.company.domain : undefined,
      lead.company?.country,
    ].filter(Boolean).join(' · '),
  })),
);

function routeLeadId(): string {
  const raw = route.query.lead;
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === 'string' ? val.trim() : '';
}

async function hydrateLeadFromRoute(): Promise<void> {
  const id = routeLeadId();
  preselectedLead.value = null;
  preselectLoading.value = Boolean(id);
  if (!id) return;

  try {
    await ensureLoaded();
    const context = await resolveLeadCandidates(id, true);
    if (routeLeadId() === id) preselectedLead.value = context;
  } catch {
    if (routeLeadId() === id) preselectedLead.value = null;
  } finally {
    if (routeLeadId() === id) preselectLoading.value = false;
  }
}

watch(
  () => route.query.lead,
  () => void hydrateLeadFromRoute(),
);

onMounted(async () => {
  await Promise.all([
    ensureLoaded(),
    loadBatches(),
    hydrateLeadFromRoute(),
    loadReadinessAndBrochures(),
    loadCampaigns(),
  ]);
});
</script>

<template>
  <PageContainer :compact="embedded" :class="{ 'ob--embedded': embedded }">
    <PageHeader
      v-if="!embedded"
      :title="$t('gainos.outreach.title')"
      :subtitle="$t('gainos.outreach.subtitle')"
    >
      <template v-if="canDraftOutreach" #actions>
        <Button type="primary" @click="showCreate = !showCreate">
          {{ $t('gainos.outreach.newBatch') }}
        </Button>
      </template>
    </PageHeader>
    <div v-else class="ob__embedded-head">
      <p class="ob__sub">{{ $t('gainos.outreach.subtitle') }}</p>
      <Button v-if="canDraftOutreach" type="primary" @click="showCreate = !showCreate">
        {{ $t('gainos.outreach.newBatch') }}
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
      v-if="preselectedLead"
      :message="
        $t('gainos.outreach.preselectedLeadBanner', {
          company: preselectedLead.companyName || preselectedLead.leadId.slice(0, 8),
          country: preselectedLead.countryCode || '—',
          count: preselectedLead.candidates.length,
        })
      "
      data-gs="preselected-lead-banner"
      show-icon
      type="info"
    >
      <template v-if="canDraftOutreach" #action>
        <Button
          :loading="preselectLoading"
          data-gs="apply-preselected-lead"
          size="small"
          type="primary"
          @click="applyPreselectedLead"
        >
          {{ $t('gainos.outreach.prefillIntoDraft') }}
        </Button>
      </template>
    </Alert>

    <Form v-if="canDraftOutreach && showCreate" class="ob__create" layout="inline" @submit.prevent="createBatch">
      <Form.Item :label="$t('gainos.outreach.nameLabel')">
        <Input v-model:value="batchName" :maxlength="200" :placeholder="$t('gainos.outreach.namePlaceholder')" style="width: 280px" />
      </Form.Item>
      <Form.Item :label="$t('gainosP0.outreach.campaignLabel')">
        <div class="w-[240px]">
          <Select
            v-model:value="selectedCampaignId"
            :options="campaignOptions"
            :placeholder="$t('gainosP0.outreach.campaignPlaceholder')"
            allow-clear
            data-gs="batch-campaign-select"
            style="width: 100%"
          />
        </div>
      </Form.Item>
      <Button type="primary" :disabled="busy === 'create' || !batchName.trim()" :loading="busy === 'create'" @click="createBatch">
        {{ $t('gainos.outreach.create') }}
      </Button>
      <Button @click="showCreate = false; selectedCampaignId = undefined">
        {{ $t('gainos.outreach.cancel') }}
      </Button>
    </Form>

    <Alert v-if="error" :message="`${error.title}${error.why ? ' · ' + error.why : ''}${error.next ? ' · ' + error.next : ''}`" role="alert" show-icon type="error" />
    <Alert v-if="notice" :message="notice" role="status" show-icon type="success" />
    <p v-if="loading" class="ob__muted">{{ $t('gainos.outreach.loading') }}</p>

    <div v-else-if="!error" class="ob__grid">
      <section class="ob__list" :aria-label="$t('gainos.outreach.listTitle')">
        <div v-if="batches.length === 0" class="ob__empty">
          <p class="ob__muted">{{ $t('gainos.outreach.empty') }}</p>
          <div class="ob__empty-actions">
            <RouterLink class="ob__secondary" to="/outreach?tab=replies">{{ $t('gainos.replies.tab') }}</RouterLink>
            <RouterLink class="ob__secondary" to="/leads">{{ $t('gainos.leads.title') }}</RouterLink>
          </div>
        </div>
        <button
          v-for="batch in batches"
          :key="batch.id"
          :class="{ 'is-active': detail?.id === batch.id }"
          class="ob__item"
          type="button"
          @click="selectBatch(batch.id)"
        >
          <span class="ob__item-name">{{ batch.name }}</span>
          <span class="gs-badge" :class="tone('outreachBatch', batch.status)">
            {{ label('outreachBatch', batch.status) }}
          </span>
          <span class="ob__item-meta">{{ $t('gainos.outreach.draftCount', { count: batch.draftCount }) }}</span>
        </button>
      </section>

      <section v-if="detail" class="ob__detail">
        <header class="ob__detail-head">
          <div>
            <h3>{{ detail.name }}</h3>
            <span class="gs-badge" :class="tone('outreachBatch', detail.status)">
              {{ label('outreachBatch', detail.status) }}
            </span>
          </div>
          <div class="ob__actions">
            <Button v-if="canEdit" data-gs="add-draft" @click="openCreateDraft">
              {{ $t('gainos.outreach.addDraft') }}
            </Button>
            <Button
              v-if="canSubmit"
              type="primary"
              :disabled="busy === 'submit'"
              :loading="busy === 'submit'"
              @click="submitBatch"
            >
              {{ $t('gainos.outreach.submit') }}
            </Button>
            <Button v-if="canReopen" :loading="busy === 'reopen'" @click="reopen">
              {{ $t('gainos.outreach.reopen') }}
            </Button>
            <Button
              v-if="canExecuteBatch"
              :disabled="!canSendBatch || !!busy || detailLoading"
              :loading="busy === 'send'"
              data-gs="send-batch"
              type="primary"
              @click="executeSendBatch"
            >
              {{ $t('gainos.outreach.sendBatchBtn') }}
            </Button>
          </div>
        </header>

        <Alert
          v-if="canExecuteBatch && !readiness.sendEnabled"
          :message="$t('gainos.outreach.readinessClosedHint')"
          show-icon
          type="info"
        />
        <Alert
          v-else-if="canSendBatch && readiness.shadowMode"
          :message="$t('gainos.outreach.readinessShadowHint')"
          show-icon
          type="warning"
        />

        <p v-if="detailLoading" class="ob__muted">{{ $t('gainos.outreach.loading') }}</p>

        <section v-if="detail.status === 'PENDING_APPROVAL' && latestApproval" class="ob__approval">
          <h4>{{ $t('gainos.outreach.approvalTitle') }}</h4>
          <p class="ob__muted">
            {{ $t('gainos.outreach.approvalExpires', { at: when(latestApproval.expiresAt) }) }}
          </p>
          <template v-if="canApproveOutreach">
            <p class="ob__muted" aria-live="polite">
              {{ $t('gainos.outreach.reviewSelection', { selected: approvedDraftIds.length, total: pendingDrafts.length }) }}
            </p>
            <Input v-model:value="decisionReason" :maxlength="500" :placeholder="$t('gainos.outreach.decisionReasonHint')" />
            <div class="ob__actions">
              <Button type="primary" :disabled="!canDecide || !!busy || detailLoading || approvedDraftIds.length === 0" :loading="busy === 'approve'" @click="decide('approve')">
                {{ $t('gainos.outreach.approveSelected') }}
              </Button>
              <Button danger :disabled="!canDecide || !!busy || detailLoading" :loading="busy === 'decline'" @click="decide('decline')">
                {{ $t('gainos.outreach.declineAll') }}
              </Button>
            </div>
          </template>
          <p v-else class="ob__muted">{{ $t('gainosP0.access.adminApprovalRequired') }}</p>
        </section>

        <p v-if="detail.drafts.length === 0" class="ob__muted">{{ $t('gainos.outreach.noDrafts') }}</p>
        <Table
          v-else
          :columns="draftColumns"
          :data-source="detail.drafts"
          :pagination="false"
          :scroll="{ x: 780 }"
          row-key="id"
          size="small"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'review'">
              <Checkbox
                v-if="record.status === 'PENDING_APPROVAL'"
                :aria-label="$t('gainos.outreach.reviewMail', { subject: record.subject, recipient: record.recipientEmail })"
                :checked="!excludedDraftIds.has(record.id)"
                :disabled="!!busy || detailLoading"
                @change="setDraftApproval(record.id, $event.target?.checked === true)"
              />
            </template>
            <template v-else-if="column.key === 'company'">{{ record.companyName || '—' }}</template>
            <template v-else-if="column.key === 'country'">{{ record.countryCode || '—' }}</template>
            <template v-else-if="column.key === 'subject'">
              <Button
                class="ob__subject"
                type="link"
                size="small"
                :aria-label="$t('gainos.outreach.previewMail', { subject: record.subject })"
                @click="previewDraft = record as OutreachDraftView"
              >{{ record.subject }}</Button>
              <Tag
                v-if="Array.isArray(record.attachments) && record.attachments.length > 0"
                :bordered="false"
                class="ml-2 text-xs"
                data-gs="draft-attachments-badge"
              >
                {{ $t('gainos.outreach.attachmentsBadge', { count: record.attachments.length }) }}
              </Tag>
            </template>
            <template v-else-if="column.key === 'status'">
              <span class="gs-badge" :class="tone('outreachDraft', record.status)">
                {{ label('outreachDraft', record.status) }}
              </span>
            </template>
            <template v-else-if="column.key === 'actions'">
              <Button v-if="canEdit" data-gs="edit-draft" type="link" size="small" @click="openEditDraft(record as OutreachDraftView)">
                {{ $t('gainos.outreach.edit') }}
              </Button>
              <Button v-if="canEdit" danger type="link" size="small" :loading="busy === `remove:${record.id}`" @click="removeDraft(record as OutreachDraftView)">
                {{ $t('gainos.outreach.remove') }}
              </Button>
            </template>
          </template>
        </Table>

        <section class="ob__timeline">
          <h4>{{ $t('gainos.outreach.timeline') }}</h4>
          <ul>
            <li v-for="event in detail.events" :key="event.id">
              <span>{{ eventLabel(event.type) }}</span>
              <span class="ob__muted">{{ when(event.createdAt) }}</span>
            </li>
          </ul>
        </section>
      </section>

      <section v-else class="ob__detail ob__muted">{{ $t('gainos.outreach.selectHint') }}</section>
    </div>

    <T1OperationsPanel
      :contact-meta="initialT1ContactMeta"
      :from-domain="readiness.fromDomain"
      :initial-draft="detail?.drafts?.[0] ?? null"
    />

    <Modal
      :open="Boolean(previewDraft)"
      :title="previewDraft?.subject || $t('gainos.outreach.body')"
      :footer="null"
      :width="640"
      @cancel="previewDraft = null"
    >
      <template v-if="previewDraft">
        <p>{{ $t('gainos.outreach.recipient') }} · {{ previewDraft.recipientEmail }}</p>
        <div class="ob__mail-body">{{ previewDraft.body }}</div>
        <p v-if="previewDraft.attachments?.length" class="mt-3">
          {{ $t('gainos.outreach.previewAttachments') }} ·
          {{ previewDraft.attachments.map((item) => item.filename).join('、') }}
        </p>
      </template>
    </Modal>

    <Modal
      v-if="canDraftOutreach"
      :open="Boolean(draftDialog)"
      :cancel-text="$t('gainos.outreach.cancel')"
      :confirm-loading="busy === 'draft'"
      :ok-button-props="{ disabled: pickerContactsLoading }"
      :ok-text="$t('gainos.outreach.save')"
      :title="draftDialog?.mode === 'create' ? $t('gainos.outreach.addDraft') : $t('gainos.outreach.edit')"
      :width="600"
      destroy-on-close
      data-gs="draft-modal"
      @cancel="draftDialog = null"
      @ok="saveDraft"
    >
      <Form ref="draftFormRef" :model="draftForm" :name="draftFormName" :rules="draftRules" layout="vertical" validate-trigger="blur">
        <Form.Item :label="$t('gainos.outreach.pickLead')" name="leadId">
          <Select
            :value="draftForm.leadId"
            :loading="pickerLeadsLoading"
            :options="leadOptions"
            :placeholder="$t('gainos.outreach.pickLeadPlaceholder')"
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
        <Form.Item :label="$t('gainos.outreach.draftContact')" name="recipientKey">
          <Select
            :disabled="pickerContactsLoading || (!draftForm.leadId && !savedDraft)"
            :value="draftForm.recipientKey"
            :loading="pickerContactsLoading"
            :options="contactOptions"
            :placeholder="$t('gainos.outreach.pickContactPlaceholder')"
            data-gs="draft-contact"
            option-filter-prop="label"
            show-search
            style="width: 100%"
            @change="selectDraftRecipient"
            @keydown.esc="keepDraftOpenOnPickerEscape"
          >
            <template #notFoundContent>
              {{ $t(contactOptions.length ? 'gainos.outreach.pickContactNoMatch' : 'gainos.outreach.pickEmpty') }}
            </template>
          </Select>
          <template v-if="draftForm.leadId && !pickerContactsLoading && contactOptions.length === 0" #extra>
            <span role="status">
              {{ $t(pickerContactsFailed ? 'gainos.outreach.pickContactsFailed' : 'gainos.outreach.pickEmpty') }}
            </span>
            <Button v-if="pickerContactsFailed" size="small" type="link" @click="loadPickerContacts">
              {{ $t('gainos.common.retry') }}
            </Button>
          </template>
        </Form.Item>
        <div class="ob__row-2">
          <Form.Item :label="$t('gainos.outreach.recipient')" name="recipientEmail">
            <Input v-model:value="draftForm.recipientEmail" :maxlength="320" data-gs="draft-email" type="email" />
          </Form.Item>
          <Form.Item :label="$t('gainos.outreach.countryCode')" name="countryCode">
            <Input
              v-model:value="draftForm.countryCode"
              :maxlength="2"
              :placeholder="$t('gainos.outreach.countryCodePlaceholder')"
              data-gs="draft-country"
            />
          </Form.Item>
        </div>
        <Alert
          v-if="draftJurisdictionPolicy === 'CONSENT_REQUIRED'"
          :message="$t('gainos.outreach.countryConsentWarning')"
          class="mb-3"
          show-icon
          type="warning"
        />
        <Alert
          v-else-if="draftJurisdictionPolicy === 'REVIEW_REQUIRED'"
          :message="$t('gainos.outreach.countryMissingWarning')"
          class="mb-3"
          show-icon
          type="info"
        />
        <Form.Item :label="$t('gainos.outreach.company')" name="companyName">
          <Input v-model:value="draftForm.companyName" :maxlength="200" data-gs="draft-company" />
        </Form.Item>
        <Form.Item :label="$t('gainos.outreach.subject')" name="subject">
          <Input v-model:value="draftForm.subject" :maxlength="300" data-gs="draft-subject" />
        </Form.Item>
        <div
          v-if="pickerIcebreakers.length > 0"
          class="ob__icebreakers"
          data-gs="draft-signal-icebreakers"
        >
          <p class="ob__icebreakers-title">{{ $t('gainos.leads.signalIcebreaker.title') }}</p>
          <div v-for="(sig, idx) in pickerIcebreakers" :key="`${sig.signalType}-${idx}`" class="ob__icebreaker-row">
            <span class="ob__icebreaker-text">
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
        <Form.Item :label="$t('gainos.outreach.body')" name="body">
          <Input.TextArea v-model:value="draftForm.body" :maxlength="20000" :rows="6" data-gs="draft-body" />
        </Form.Item>
        <Form.Item :label="$t('gainos.outreach.attachmentsLabel')" name="attachmentIds">
          <Select
            v-if="brochureOptions.length > 0"
            v-model:value="draftForm.attachmentIds"
            :max-tag-count="T1_MAX_ATTACHMENTS"
            :options="brochureOptions"
            :placeholder="$t('gainos.outreach.attachmentsPlaceholder')"
            data-gs="draft-attachments-select"
            mode="multiple"
            style="width: 100%"
          />
          <p v-else class="ob__muted">{{ $t('gainos.outreach.attachmentsEmpty') }}</p>
        </Form.Item>
      </Form>
      <Alert v-if="draftError" :message="draftError" role="alert" show-icon type="error" />
    </Modal>
  </PageContainer>
</template>

<style scoped>
.ob--embedded { padding: 0; max-width: none; margin: 0; gap: 12px; min-width: 0; }
.ob__embedded-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; min-width: 0; }
.ob__sub { margin: 0; color: var(--gs-fg-muted); font-size: 13px; }
.ob__create { margin-bottom: 4px; }
.ob__grid { display: grid; grid-template-columns: 280px minmax(0, 1fr); gap: 16px; align-items: start; min-width: 0; max-width: 100%; }
.ob__list { display: grid; gap: 8px; min-width: 0; }
.ob__item { display: grid; gap: 6px; text-align: left; padding: 12px; border: 1px solid var(--gs-border-strong); border-radius: 10px; background: var(--gs-surface); cursor: pointer; color: var(--gs-fg); font-size: 13px; min-width: 0; }
.ob__item.is-active { border-color: var(--gs-accent-cta); box-shadow: 0 0 0 2px var(--gs-accent-soft); }
.ob__item-name { font-weight: 600; }
.ob__item-meta { color: var(--gs-fg-muted); font-size: 12px; }
.ob__detail { border: 1px solid var(--gs-border-strong); border-radius: 10px; padding: 16px; display: grid; gap: 14px; min-width: 0; max-width: 100%; overflow-x: hidden; }
.ob__detail-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
.ob__detail-head h3 { margin: 0 0 6px; }
.ob__actions { display: flex; gap: 8px; flex-wrap: wrap; }
.ob__row-2 { display: grid; grid-template-columns: minmax(0, 1fr) 120px; gap: 12px; }
.ob__subject { padding-inline: 0; max-width: 100%; height: auto; white-space: normal; text-align: left; }
.ob__mail-body { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 55vh; overflow: auto; }
.ob__approval { border: 1px solid var(--gs-warn); background: var(--gs-warn-bg); border-radius: 10px; padding: 12px; display: grid; gap: 8px; }
.ob__timeline h4 { margin: 0 0 6px; font-size: 13.5px; }
.ob__timeline ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.ob__timeline li { display: flex; justify-content: space-between; gap: 12px; font-size: 13px; }
.ob__muted { color: var(--gs-fg-muted); font-size: 12.5px; }
.ob__empty { display: grid; gap: 10px; }
.ob__empty-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.ob__secondary {
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--gs-border); border-radius: 8px; padding: 7px 16px;
  background: var(--gs-surface); color: var(--gs-fg-2); font-size: 13px; text-decoration: none;
}
.ob__secondary:hover { border-color: var(--gs-accent); color: var(--gs-accent-strong); }
.ob__error { color: var(--gs-danger); margin: 0; }
.ob__icebreakers { border: 1px solid var(--gs-divider); border-radius: 10px; padding: 10px 12px; margin-bottom: 12px; display: grid; gap: 6px; background: var(--gs-surface-2); }
.ob__icebreakers-title { margin: 0; font-size: 12px; font-weight: 600; color: var(--gs-fg); }
.ob__icebreaker-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; font-size: 12.5px; }
.ob__icebreaker-text { color: var(--gs-fg-2); flex: 1; }
@media (max-width: 860px) {
  .ob__grid { grid-template-columns: minmax(0, 1fr); }
  .ob__row-2 { grid-template-columns: minmax(0, 1fr); }
}
</style>
