<script lang="ts" setup>
import BuyerActivityGuidance from './buyer-activity-guidance.vue';
import BuyerGapGuidance from './buyer-gap-guidance.vue';
import {
  buyerGap,
  buyerSpecificationGap,
  packageBuyerState,
  displayVerdict,
  readOnlyCandidate,
  resolveSpecificationGap,
} from './buyer-verification';
import { copyText as copyToClipboard } from '#/utils/clipboard';
import CompanyReviewList from './company-review-list.vue';
/**
 * 线索档案包整页（v3.0 ch07 P5b-08）：/leads/:leadId?tab=package|people|draft|outcomes
 * 四个 tab 各自可分享；顶部固定操作条（接受/拒绝/提升商机/去触达）。
 * 数据以引擎 LeadPackage 为准（package 一次拉取），不复制列表页的抽屉状态。
 *
 * 2026-11-23：档案页改为「判断结果」优先——把引擎的五维聚合文本解析成
 * 业务维度（雷达图 + 逐维理由），机器结论码收进折叠的技术详情。
 */
import PurchasePanel from '#/views/purchases/PurchasePanel.vue';
import type {
  CanonicalContact,
  CanonicalContactPoint,
  ChannelSuppressionStatus,
  CompanyLegalLink,
  CompanySignalItem,
  ContactEnrichmentResultView,
  LeadDecisionInput,
  LeadPackage,
  MemberLeadContactsView,
  PromoteQgoInput,
  QgoView,
  T0TouchRecord,
  WorkspaceSuppressionChannelType,
} from '#/api/gainos';
import type { GsKeyValueItem } from '#/components/gainos/ui/gs-key-value.vue';
import type { JudgeSummary, ScoreGrade } from './judge';
import type { CompanyChannelGroup } from './lead-company-channels.vue';

import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import {
  Alert,
  Button,
  Input,
  Modal,
  Space,
  TabPane,
  Tabs,
  Tag,
} from 'ant-design-vue';

import { $t } from '#/locales';

import {
  formatDate,
  formatDateTime,
  isQualifiedRefreshAppliedForLatestRun,
  isStreamingL2InProgress,
  mapRejectCodeToFeedbackReason,
  POST_L2_REFRESH_GRACE_MS,
  replaceDerivedNameGreeting,
  shouldPollQualifiedLead,
  type StreamingProgressDto,
} from '@gain-saas/shared';

import ErrorNotice from '#/components/error-notice.vue';
import AsyncSection from '#/components/gainos/async-section.vue';
import ChannelSuppressionBadge from '#/components/gainos/channel-suppression-badge.vue';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsKeyValue from '#/components/gainos/ui/gs-key-value.vue';
import GsPage from '#/components/gainos/ui/gs-page.vue';
import GsRadar from '#/components/gainos/ui/gs-radar.vue';
import GsSelect from '#/components/gainos/ui/gs-select.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';

import { canRequestBuyerContacts, failureText, gainosApi, pendingImagePoint, type LeadOutreachDraft } from '#/api/gainos';
import { useEventListener, useIntervalFn } from '@vueuse/core';
import { channelsApi } from '#/api/channels';
import { purchases } from '#/api/purchases';
import { leadWhatsAppApi, leadWhatsAppStatusLabel, type LeadWhatsAppConversation } from '#/api/lead-whatsapp';
import { usePendingAction } from '#/composables/use-pending-action';
import { realtimeEventBus, type VisibilityTaskHandle } from '#/composables/use-realtime-events';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { GROWTH_PAGE_HIDDEN } from '#/feature-flags';
import { resolveSuppressibleChannelValue } from '#/utils/suppression';
import { isRunInProgress } from '../runs/sourcing-navigation';

import DecisionMakerCard from './DecisionMakerCard.vue';
import DeliverySelector from './DeliverySelector.vue';
import { draftStaleLabels, outreachRoute } from './draft-handoff';
import JudgeDimensions from './judge-dimensions.vue';
import LeadCompanyChannels from './lead-company-channels.vue';
import LeadContactCompany from './lead-contact-company.vue';
import LeadWhatsAppChat from './LeadWhatsAppChat.vue';
import T0OutreachPanel from './T0OutreachPanel.vue';
import { t0TouchChannelLabel } from './published-number-actions';
import {
  displayLeadScore,
  isMachineAggregate,
  judgeCounts,
  keyDimension,
  normalizeFitVerdict,
  parseJudge,
  scoreGrade,
  shortRationale,
} from './judge';
import { dimName, evidenceLabel, humanizeRationale, verdictLabel, verdictTone } from './judge-labels';
import { leadQualificationBadges } from './qualification-reasons';
import {
  canDialCompanyPhone,
  canUseContactPoint,
  canVerifyOrDraftContactPoint,
  deliveredCompanyPackage,
  companyContactPaths,
  companyPublicProfiles,
  contactEmailHref,
  contactPhoneHref,
  focusContactChannel,
  hasPublicContactAccess,
  safePublicUrl,
} from './public-contact-paths';

defineOptions({ name: 'LeadDetail' });

const TAB_KEYS = ['package', 'people', 'draft', 'outcomes'] as const;
type TabKey = (typeof TAB_KEYS)[number];

const REJECT_CODES = [
  'NOT_TARGET_ROLE',
  'WRONG_PRODUCT',
  'TOO_SMALL',
  'WRONG_COUNTRY',
  'DEAD_COMPANY',
  'BAD_CONTACT_PATH',
  'TOO_LARGE',
  'ALREADY_KNOWN',
  'NO_IMPORT_SIGNAL',
  'DUPLICATE',
  'OTHER',
] as const;
const ACCEPT_CODES = ['GOOD_FIT', 'WILL_FOLLOW_UP', 'OTHER'] as const;

const route = useRoute();
const router = useRouter();
const { isAdmin, loaded: accessLoaded, ensureLoaded, workspaceId } = useWorkspaceAccess();

const leadId = computed(() => String(route.params.leadId ?? ''));
const tab = ref<TabKey>(readTab());
const outreachVisible = computed(() => tab.value === 'package' || tab.value === 'draft');
const outreachOpenedFor = ref('');

watch([leadId, outreachVisible], ([id, visible]) => {
  if (visible) outreachOpenedFor.value = id;
  else if (outreachOpenedFor.value !== id) outreachOpenedFor.value = '';
}, { immediate: true });

function readTab(): TabKey {
  const raw = route.query.tab;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return (TAB_KEYS as readonly string[]).includes(String(value)) ? (value as TabKey) : 'package';
}

watch(
  () => route.query.tab,
  () => (tab.value = readTab()),
);

function selectTab(next: number | string): void {
  const key = (TAB_KEYS as readonly string[]).includes(String(next))
    ? (next as TabKey)
    : 'package';
  tab.value = key;
  void router.replace({ query: { ...route.query, tab: key } });
}

const registryLabels: Record<string, string> = {
  gb_crn: 'Companies House', ie_cro: 'CRO', ch_uid: 'Zefix', nl_kvk: 'AFM / IND', lei: 'GLEIF',
};
const pkg = ref<LeadPackage | null>(null);
const verification = computed(() => pkg.value?.lead_id === leadId.value ? packageBuyerState(pkg.value) : 'pending');
const gap = computed(() => pkg.value?.lead_id === leadId.value
  ? buyerGap(verification.value, pkg.value.fit) : undefined);
const specGap = computed(() => pkg.value?.lead_id === leadId.value
  ? buyerSpecificationGap(verification.value, pkg.value.fit) : undefined);
// LeadPackage does not guarantee an authoritative icpId binding; never borrow history/query/current ICP.
const specificationGapDetail = computed(() =>
  specGap.value ? resolveSpecificationGap(specGap.value) : null,
);
const readOnly = computed(() => readOnlyCandidate(verification.value));
watch([readOnly, tab], ([locked, current]) => {
  if (locked && pkg.value && current !== 'package') tab.value = 'package';
});
// Only replace the retired boilerplate in the view. Keep the delivered snapshot intact.
const contactPathNote = computed(() => {
  const note = pkg.value?.suggested_contact_path?.legal_note;
  return note === '官网公开入口，未验证投递；首次联系请用询盘表单或电话说明来意，邮件广告需事先同意'
    ? '这是官网公开的联系入口，尚未验证能否送达。发邮件前请查看发信资格。'
    : note;
});
const suppressionVersion = ref(0);
const channelPackage = computed(() => pkg.value && deliveredCompanyPackage(pkg.value));
const contactRestricted = computed(() => pkg.value ? !hasPublicContactAccess(pkg.value) : false);
const memberContacts = ref<MemberLeadContactsView | null>(null);
const memberContactsLoading = ref(false);
const memberContactsForbidden = ref(false);
const memberLookupBusy = ref<'reuse' | 'paid' | null>(null);
const memberLookupNotice = ref<{ tone: 'info' | 'success' | 'warning'; text: string } | null>(null);
const memberLookupError = ref<string | null>(null);
let memberContactsSeq = 0;

const memberCanAccessDecisionMakers = computed(() => {
  if (isAdmin.value) return true;
  if (memberContactsForbidden.value) return false;
  const access = pkg.value?.memberContactAccess;
  if (access) {
    if (typeof access.canAccessLead === 'boolean') return access.canAccessLead;
    return access.assigned || !access.hasAssignedOwner;
  }
  if (memberContacts.value) {
    if (typeof memberContacts.value.canAccessLead === 'boolean') return memberContacts.value.canAccessLead;
    return memberContacts.value.assigned || !memberContacts.value.hasAssignedOwner;
  }
  return true;
});
const canReadNamedContacts = computed(() => !readOnly.value && isAdmin.value && !contactRestricted.value && !!pkg.value?.company.canonical_company_id);

async function loadMemberContacts(options: { silent?: boolean } = {}): Promise<void> {
  await ensureLoaded();
  const seq = ++memberContactsSeq;
  const id = pkg.value?.lead_id;
  if (readOnly.value || isAdmin.value || !id) {
    memberContacts.value = null;
    memberContactsForbidden.value = false;
    memberContactsLoading.value = false;
    return;
  }
  if (pkg.value?.memberContactAccess?.canAccessLead === false) {
    memberContacts.value = null;
    memberContactsForbidden.value = true;
    memberContactsLoading.value = false;
    return;
  }
  if (!options.silent) memberContactsLoading.value = true;
  try {
    const res = await gainosApi.memberLeadContacts(id);
    if (seq !== memberContactsSeq || disposed) return;
    memberContacts.value = res;
    memberContactsForbidden.value = res.canAccessLead === false;
  } catch (err) {
    if (seq !== memberContactsSeq || disposed) return;
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status === 403) {
      memberContactsForbidden.value = true;
      memberContacts.value = null;
    }
  } finally {
    if (seq === memberContactsSeq && !options.silent) memberContactsLoading.value = false;
  }
}

const memberLookupAllowed = computed(() => !!pkg.value && !readOnly.value && !contactRestricted.value &&
  memberCanAccessDecisionMakers.value && canRequestBuyerContacts(pkg.value));

async function submitMemberContactLookup(requestFreshPaid: boolean): Promise<void> {
  const id = pkg.value?.lead_id;
  if (!id || memberLookupBusy.value || !memberLookupAllowed.value) return;
  memberLookupBusy.value = requestFreshPaid ? 'paid' : 'reuse';
  memberLookupError.value = null;
  memberLookupNotice.value = null;
  try {
    const res = await gainosApi.createContactLookupRequest(id, {
      actionKind: 'discover',
      requestFreshPaid,
    });
    if (res.reusedExisting) {
      memberLookupNotice.value = {
        tone: 'success',
        text: $t('gainosContactOverview.member.lookupReusedNotice', { count: res.roles.length }),
      };
    } else if (res.deduplicated) {
      memberLookupNotice.value = {
        tone: 'info',
        text: $t('gainosContactOverview.member.lookupDeduplicatedNotice'),
      };
    } else {
      memberLookupNotice.value = {
        tone: 'info',
        text: $t('gainosContactOverview.member.lookupSubmittedNotice'),
      };
    }
    await loadMemberContacts({ silent: true });
  } catch (err) {
    memberLookupError.value = failureText(err).title;
  } finally {
    memberLookupBusy.value = null;
  }
}

function memberLookupStatusLabel(status: string): string {
  const key = `gainosContactOverview.member.lookupStatus.${status}` as Parameters<typeof $t>[0];
  const translated = $t(key);
  return translated === key ? status : translated;
}
const loading = ref(true);
let packageLoadSequence = 0;
const error = ref<{ next?: string; title: string } | null>(null);

const ACCEPTED_LEAD_STATUSES = new Set(['QUALIFIED', 'CONTACTED', 'CONVERTED']);
const decisionMakerRef = ref<{ refresh: (options?: { silent?: boolean }) => Promise<void> } | null>(null);
const outreachPanel = ref<InstanceType<typeof T0OutreachPanel> | null>(null);
const hasActiveCompanyEnrichment = ref(false);
const trackedRunId = ref<string | null>(null);
const runStreaming = ref<StreamingProgressDto | null>(null);
const acceptedAtMs = ref<number | null>(null);
let openedAtMs = Date.now();
let disposed = false;
let leadSseUnsub: (() => void) | null = null;
let leadPollTask: VisibilityTaskHandle | null = null;
let leadSyncInFlight = false;
let runProbeSeq = 0;
let inspectorContactsLoaded = false;

const draft = ref<LeadOutreachDraft | null>(null);
const draftLoading = ref(false);
const draftError = ref<{ next?: string; title: string } | null>(null);
const draftOriginalOpen = ref(false);
const copied = ref(false);

const decision = ref<'accept' | 'reject' | null>(null);
const decisionTarget = ref<{ leadId: string; buyerRevision?: string } | null>(null);
const reasonCode = ref('');
const reasonNote = ref('');
const actionError = ref<{ next?: string; title: string } | null>(null);
const { pending: submitting, run: runDecision } = usePendingAction();

const legacy = ref(false);
const promoteOpen = ref(false);
const promoteEvidence = ref<Array<{ support: string; type: string; url: string }>>([
  { type: 'customer_reply', url: '', support: '' },
]);
const promoteNextStep = ref('');
const promoteBusy = ref(false);
const promoteError = ref<{ next?: string; title: string } | null>(null);

const sanctionsBusy = ref(false);
const sanctionsError = ref<{ next?: string; title: string } | null>(null);

const status = computed(() => pkg.value?.status ?? '');
const canDecide = computed(
  () => verification.value === 'verified' && (status.value === 'DISCOVERED' || status.value === 'REVIEW'),
);
const sanctionBlocked = computed(() => {
  const value = pkg.value?.sanctions?.status;
  return value === 'potential_match' || value === 'confirmed_true_hit';
});

function statusLabel(status?: string): string {
  if (!status) return $t('gainos.leads.status.DISCOVERED');
  const key = `gainos.leads.status.${status}` as Parameters<typeof $t>[0];
  const translated = $t(key);
  return translated === key ? status : translated;
}

const statusTone = computed<'danger' | 'neutral' | 'success' | 'warning'>(() => {
  if (status.value === 'QUALIFIED') return 'success';
  if (status.value === 'REJECTED') return 'danger';
  if (status.value === 'SUPPRESSED') return 'warning';
  return 'neutral';
});

// ── 判断结果：五维聚合解析 ────────────────────────────────────────────────
const judge = computed<JudgeSummary>(() =>
  parseJudge(pkg.value?.fit?.reasons ?? []),
);
const detailQualifyReasonBadges = computed(() => leadQualificationBadges(null, pkg.value));
const dims = computed(() => judge.value.dims);

const counts = computed(() => judgeCounts(dims.value));
const summaryText = computed(() => {
  const parts = [
    counts.value.pass ? $t('gainos.leads.criteriaPass', { count: counts.value.pass }) : '',
    counts.value.weak ? $t('gainos.leads.criteriaWeak', { count: counts.value.weak }) : '',
    counts.value.fail ? $t('gainos.leads.criteriaFail', { count: counts.value.fail }) : '',
    counts.value.unclear
      ? $t('gainos.leads.criteriaUnclear', { count: counts.value.unclear })
      : '',
  ].filter(Boolean);
  return parts.join(' · ');
});

const keyReason = computed(() => {
  const dim = keyDimension(dims.value);
  if (dim) {
    const text = shortRationale(humanizeRationale(dim.rationale), 180);
    return text ? `${dimName(dim.id)}：${text}` : dimName(dim.id);
  }
  const human = (pkg.value?.fit?.reasons ?? []).filter(
    (reason) => !isMachineAggregate(reason),
  );
  if (human.length > 0) return human.join(' · ');
  return readOnly.value ? '' : verdictLabel(pkg.value?.fit?.verdict);
});

/** 没有五维明细时，把引擎给的人话理由原样列出（机器聚合串会被过滤掉）。 */
const fitReasonList = computed(() =>
  (pkg.value?.fit?.reasons ?? []).filter((reason) => !isMachineAggregate(reason)),
);

/** 引擎结论可能是 FIT / NOT_FIT / UNKNOWN，也可能缺省；未知时才提示人工判断。 */
const rawVerdict = computed(() => displayVerdict(verification.value, pkg.value?.fit?.verdict));
const fitLabel = computed(() => verdictLabel(rawVerdict.value));
const unknownNote = computed(() =>
  !readOnly.value && dims.value.length > 0 && normalizeFitVerdict(rawVerdict.value) === 'unknown'
    ? $t('gainos.leads.verdictUnknownNote')
    : '',
);

const radarDims = computed(() =>
  dims.value.map((dim) => ({
    id: dim.id,
    label: dim.label,
    name: dimName(dim.id),
    score: dim.score,
  })),
);
const scoredRadarDims = computed(() =>
  radarDims.value.filter(
    (dim): dim is (typeof radarDims.value)[number] & { score: number } =>
      typeof dim.score === 'number' && Number.isFinite(dim.score),
  ),
);
const radarCanDrawPolygon = computed(() => scoredRadarDims.value.length >= 3);

const totalScore = computed(() => displayLeadScore(pkg.value?.scores?.total));
const grade = computed<ScoreGrade>(() => scoreGrade(totalScore.value));
const gradeLabel = computed(() => $t(`gainos.leads.scoreGrade.${grade.value}`));

const reasonOptions = computed(() =>
  (decision.value === 'accept' ? ACCEPT_CODES : REJECT_CODES).map((code) => ({
    code,
    label: $t(`gainos.leads.reason.${code}`),
  })),
);

const decisionOpen = computed({
  get: () => decision.value !== null,
  set: (value: boolean) => {
    if (!value) decision.value = null;
  },
});

const profileRows = computed<Array<{ label: string; value: string }>>(() => {
  const profile = pkg.value?.company_profile;
  if (!profile || typeof profile !== 'object') return [];
  const record = profile as Record<string, unknown>;
  const rows: Array<{ label: string; value: string }> = [];
  const push = (label: string, value: unknown): void => {
    if (typeof value === 'string' && value.trim()) rows.push({ label, value: value.trim() });
  };
  const role = typeof record.trade_role === 'string' && record.trade_role.trim()
    ? record.trade_role.trim() : '';
  const confidence = typeof record.trade_role_confidence === 'number' && Number.isFinite(record.trade_role_confidence)
    ? $t('gainos.leads.profileConfidence', { percent: Math.round(record.trade_role_confidence * 100) })
    : '';
  push($t('gainos.leads.profileTradeRole'), role ? (confidence ? `${role} · ${confidence}` : role) : undefined);
  // carried_brands 是 {name, country} 对象数组：逐个取 name（country 一并展示）
  const brands = Array.isArray(record.carried_brands) ? record.carried_brands : [];
  const brandNames = brands
    .map((brand) => {
      if (!brand || typeof brand !== 'object') return '';
      const entry = brand as Record<string, unknown>;
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      const country = typeof entry.country === 'string' && entry.country.trim() ? entry.country.trim() : '';
      return name ? (country ? `${name}（${country}）` : name) : '';
    })
    .filter(Boolean);
  if (brandNames.length > 0) {
    rows.push({ label: $t('gainos.leads.profileCarriedBrands'), value: brandNames.join(' · ') });
  }
  if (record.own_manufacturing === true) rows.push({ label: $t('gainos.leads.profileOwnManufacturing'), value: $t('gainos.leads.yes') });
  if (record.carries_chinese_brand === true) rows.push({ label: $t('gainos.leads.profileChineseBrand'), value: $t('gainos.leads.yes') });
  if (record.carries_foreign_brand === true) rows.push({ label: $t('gainos.leads.profileForeignBrand'), value: $t('gainos.leads.yes') });
  return rows;
});

/** 引擎合同只回这四个标识键：翻译成业务语言，不把蛇形命名直接上屏。 */
const IDENTIFIER_LABELS: Record<string, () => string> = {
  register_key: () => $t('gainos.leads.identifierRegister'),
  vat_id: () => $t('gainos.leads.identifierVat'),
  lei: () => $t('gainos.leads.identifierLei'),
  fda_reg: () => $t('gainos.leads.identifierFda'),
};

const identifierRows = computed<Array<{ label: string; value: string }>>(() => {
  const identifiers = pkg.value?.identifiers;
  if (!identifiers || typeof identifiers !== 'object') return [];
  return Object.entries(identifiers)
    .filter(([key, value]) => Boolean(IDENTIFIER_LABELS[key]) && typeof value === 'string' && value)
    .map(([key, value]) => ({ label: IDENTIFIER_LABELS[key]!(), value: String(value) }));
});

/** 右侧 32% Sticky 属性栏键值表（GsKeyValue compact）：国家、行业、员工规模、官网域名、地址与标识。 */
const inspectorProperties = computed<GsKeyValueItem[]>(() => {
  const current = pkg.value;
  if (!current) return [];
  const profile = (current.company_profile ?? {}) as Record<string, unknown>;
  const industryRaw = typeof profile.industry === 'string' ? profile.industry.trim() : '';
  const empRaw = profile.employee_count ?? profile.employeeCount;
  const empNum = typeof empRaw === 'number' && Number.isFinite(empRaw) ? empRaw : null;
  const items: GsKeyValueItem[] = [
    { key: 'country', label: $t('gainosUi2.leadDetail.propCountry'), value: current.company.country ?? null },
    { key: 'industry', label: $t('gainosUi2.leadDetail.propIndustry'), value: industryRaw || null },
    ...(empNum !== null
      ? [{
          key: 'employees',
          label: $t('gainosUi2.leadDetail.propEmployees'),
          numeric: true,
          value: $t('gainosUi2.leadDetail.employeesUnit', { count: empNum }),
        }]
      : []),
    {
      copyable: Boolean(current.company.domain),
      key: 'domain',
      label: $t('gainosUi2.leadDetail.propWebsite'),
      mono: true,
      value: current.company.domain ?? null,
    },
    ...(current.company.city
      ? [{ key: 'city', label: $t('gainosUi2.leadDetail.propCity'), value: current.company.city }]
      : []),
    ...profileRows.value.map((row, idx) => ({
      key: `profile-${idx}`,
      label: row.label,
      value: row.value,
    })),
    ...(current.registered_address
      ? [{ key: 'address', label: $t('gainos.leads.address'), value: current.registered_address }]
      : []),
    ...identifierRows.value.map((row, idx) => ({
      copyable: true,
      key: `ident-${idx}`,
      label: row.label,
      mono: true,
      value: row.value,
    })),
    ...(current.valid_until
      ? [{
          key: 'valid-until',
          label: $t('gainosUi2.leadDetail.propValidUntil'),
          numeric: true,
          value: formatDate(current.valid_until),
        }]
      : []),
  ];
  return items;
});

function onPropertyCopy(): void {
  feedback.message.success($t('gainos.leads.copied'));
}

// ── 右侧侧栏具名决策人快捷预览（严格 isAdmin 门控，防止 member 发 403）────
const inspectorContacts = ref<CanonicalContact[]>([]);
const inspectorContactsLoading = ref(false);
const verifyingPointId = ref<string | null>(null);
let inspectorContactsSeq = 0;

// ── 企业动态信号与官方主体/合规核验外链（只读，失败静默降级不阻断主详情）──
const companySignals = ref<CompanySignalItem[]>([]);
const companySignalsLoading = ref(false);
const companyLegalLinks = ref<CompanyLegalLink[]>([]);
let companyIntelSeq = 0;

function signalKindLabel(signal: CompanySignalItem): string {
  const kind = String(signal.signalKind || signal.providerKey || '').toLowerCase();
  if (kind === 'rss_item' || kind === 'rss') return $t('gainosUi2.leadDetail.signalKindRss');
  if (kind === 'page_change' || kind === 'changedetection') {
    return $t('gainosUi2.leadDetail.signalKindPageChange');
  }
  return $t('gainosUi2.leadDetail.signalKindOther');
}

function legalSchemeLabel(scheme?: string | null): string {
  const normalized = String(scheme ?? '').trim().toUpperCase();
  if (normalized === 'LEI') return $t('gainosUi2.leadDetail.legalSchemeLei');
  if (normalized === 'VAT' || normalized === 'VAT_ID') return $t('gainosUi2.leadDetail.legalSchemeVat');
  if (normalized === 'EUID') return $t('gainosUi2.leadDetail.legalSchemeEuid');
  if (normalized.includes('IMPRESSUM') || normalized.includes('LEGAL')) {
    return $t('gainosUi2.leadDetail.legalSchemeImpressum');
  }
  if (normalized.includes('PRIVACY')) return $t('gainosUi2.leadDetail.legalSchemePrivacy');
  return $t('gainosUi2.leadDetail.legalSchemeDefault');
}

function legalLinkUrl(link: CompanyLegalLink): string {
  const evidence = link.evidence;
  if (!evidence || typeof evidence !== 'object') return '';
  for (const field of ['url', 'evidenceUrl', 'evidence_url', 'sourceUrl', 'source_url']) {
    const raw = evidence[field];
    if (typeof raw === 'string') {
      const safe = safePublicUrl(raw);
      if (safe) return safe;
    }
  }
  return '';
}

const verifiedLegalLinks = computed(() =>
  companyLegalLinks.value
    .filter((item) => item && item.status !== 'rejected' && item.legalEntity)
    .map((item) => ({
      confidencePct:
        typeof item.confidence === 'number' && Number.isFinite(item.confidence)
          ? Math.round(item.confidence * 100)
          : null,
      country: item.legalEntity.country || '',
      id: item.id,
      name: item.legalEntity.name || item.legalEntity.value,
      schemeLabel: legalSchemeLabel(item.legalEntity.scheme),
      url: legalLinkUrl(item),
      value: item.legalEntity.value,
    })),
);

const overviewLegalUrls = computed(() => {
  const seen = new Set<string>(verifiedLegalLinks.value.map((item) => item.url).filter(Boolean));
  const items: Array<{ id: string; label: string; url: string }> = [];
  for (const source of pkg.value?.company_overview?.sources ?? []) {
    const field = String(source.field ?? '').toLowerCase();
    if (!/(impressum|legal|privacy|terms)/i.test(field)) continue;
    const url = safePublicUrl(source.source_url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    items.push({
      id: `ov-legal-${items.length}`,
      label: field.includes('privacy')
        ? $t('gainosUi2.leadDetail.legalSchemePrivacy')
        : $t('gainosUi2.leadDetail.legalSchemeImpressum'),
      url,
    });
  }
  return items;
});

async function loadCompanyIntel(companyId?: string | null): Promise<void> {
  const seq = ++companyIntelSeq;
  if (!companyId) {
    companySignals.value = [];
    companyLegalLinks.value = [];
    companySignalsLoading.value = false;
    return;
  }
  companySignalsLoading.value = true;
  const [signalsRes, legalRes] = await Promise.allSettled([
    gainosApi.getCompanySignals(companyId, { limit: 10 }),
    gainosApi.getCompanyLegalLinks(companyId),
  ]);
  if (seq !== companyIntelSeq) return;
  companySignals.value =
    signalsRes.status === 'fulfilled' && Array.isArray(signalsRes.value?.data)
      ? signalsRes.value.data
      : [];
  const rawLegal = legalRes.status === 'fulfilled' ? legalRes.value : [];
  companyLegalLinks.value = Array.isArray(rawLegal) ? rawLegal : [];
  companySignalsLoading.value = false;
}

function isSwitchboardContact(contact: CanonicalContact): boolean {
  const name = contact.fullName?.trim().toLowerCase() ?? '';
  const title = contact.title?.trim().toLowerCase() ?? '';
  const dept = contact.department?.trim().toLowerCase() ?? '';
  return (
    dept === 'switchboard' ||
    title === 'switchboard' ||
    name === 'company switchboard' ||
    name.startsWith('company switchboard') ||
    name === 'switchboard'
  );
}

async function loadInspectorContacts(options: { silent?: boolean } = {}): Promise<void> {
  await ensureLoaded();
  const seq = ++inspectorContactsSeq;
  const companyId = pkg.value?.company?.canonical_company_id;
  if (!canReadNamedContacts.value || !companyId || tab.value === 'people') {
    inspectorContacts.value = [];
    inspectorContactsLoading.value = false;
    return;
  }
  const silent = Boolean(options.silent && inspectorContactsLoaded);
  if (!silent) inspectorContactsLoading.value = true;
  try {
    const detail = await gainosApi.canonicalCompany(companyId);
    if (seq !== inspectorContactsSeq || disposed) return;
    const raw = detail?.company?.contacts ?? [];
    inspectorContacts.value = raw.filter((c) => !isSwitchboardContact(c));
    inspectorContactsLoaded = true;
  } catch {
    if (seq === inspectorContactsSeq && !silent) inspectorContacts.value = [];
  } finally {
    if (seq === inspectorContactsSeq && !silent) inspectorContactsLoading.value = false;
  }
}

const inspectorContactPreview = computed(() =>
  inspectorContacts.value.slice(0, 3).map((contact) => {
    const points = (contact.contactPoints ?? []).filter(pt => !pendingImagePoint(pt));
    const validEmail = points.find(
      (pt) => pt.type === 'email' && pt.status === 'VALID' && !pt.suppression?.suppressed,
    );
    const candidateEmail =
      validEmail ??
      points.find(
        (pt) =>
          pt.type === 'email' &&
          pt.value?.trim() &&
          pt.status !== 'INVALID' &&
          pt.status !== 'BLOCKED',
      );
    const suppression =
      candidateEmail?.suppression?.suppressed
        ? candidateEmail.suppression
        : points.find((pt) => pt.suppression?.suppressed)?.suppression ??
          (contact.suppression?.suppressed ? contact.suppression : null);
    const verifiablePoint =
      !validEmail &&
      candidateEmail &&
      candidateEmail.status !== 'BLOCKED' &&
      !candidateEmail.suppression?.suppressed
        ? candidateEmail
        : null;
    return {
      email: candidateEmail?.value ?? '',
      hasVerified: Boolean(validEmail),
      id: contact.id,
      name: contact.fullName || $t('gainos.leads.unknownCompany'),
      nameDerivedPendingReview: Boolean(contact.nameDerivedPendingReview),
      suppression,
      title: contact.title || '',
      verifiablePoint,
    };
  }),
);

async function quickVerifyInspectorEmail(point: CanonicalContactPoint): Promise<void> {
  if (!isAdmin.value || verifyingPointId.value) return;
  if (point.status === 'RISKY') {
    const ok = await new Promise<boolean>((resolve) => {
      feedback.confirm({
        title: $t('gainosUi2.leadDetail.verifyRiskyConfirmTitle'),
        content: $t('gainosUi2.leadDetail.verifyRiskyConfirmContent', { email: point.value }),
        okText: $t('gainosUi2.leadDetail.verifyEmailBtn'),
        cancelText: $t('gainos.common.cancel'),
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      });
    });
    if (!ok) return;
  }
  verifyingPointId.value = point.id;
  try {
    const result = await gainosApi.verifyContactPoint(point.id, {});
    const status = result.verification?.status ?? result.status;
    if (status === 'BLOCKED') {
      feedback.message.warning($t('gainosUi2.leadDetail.verifyEmailBlocked'));
    } else {
      const badgeKey = `gainos.contacts.badge.${status}` as Parameters<typeof $t>[0];
      const badgeText = $t(badgeKey);
      const label = badgeText === badgeKey ? $t('gainos.contacts.badge.UNVERIFIED') : badgeText;
      if (status === 'VALID') {
        feedback.message.success($t('gainosUi2.leadDetail.verifyEmailDone', { status: label }));
      } else {
        feedback.message.warning($t('gainosUi2.leadDetail.verifyEmailDone', { status: label }));
      }
    }
    await loadInspectorContacts();
  } catch (err) {
    feedback.message.error(failureText(err).title);
  } finally {
    verifyingPointId.value = null;
  }
}

/** 引擎 evidence 形状是 {field, source_url, fetched_at}（不是提升商机的 {type,url,support}）。 */
const evidenceItems = computed(() => {
  const seen = new Set<string>();
  const rows: Array<{ field: string; url: string; fetchedAt: string }> = [];
  for (const item of pkg.value?.evidence ?? []) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const field = typeof record.field === 'string' ? record.field.trim() : '';
    const url = typeof record.source_url === 'string' ? record.source_url : '';
    const fetchedAt = typeof record.fetched_at === 'string' ? record.fetched_at : '';
    const key = `${field}|${url}`;
    if (!field || seen.has(key)) continue;
    seen.add(key);
    rows.push({ field, url, fetchedAt });
  }
  return rows;
});

/** 八维评分（引擎 snake_case，0–1）：作为五维之外的补充明细保留。 */
const SCORE_DIMS = ['fit', 'role', 'intent', 'demand_proof', 'reachability', 'data_quality', 'engagement'] as const;

const scoreRows = computed(() => {
  const scores = pkg.value?.scores;
  if (!scores || typeof scores !== 'object') return [];
  const record = scores as Record<string, unknown>;
  return SCORE_DIMS
    .map((dim) => ({ dim, value: record[dim] }))
    .filter((row): row is { dim: (typeof SCORE_DIMS)[number]; value: number } =>
      typeof row.value === 'number' && Number.isFinite(row.value));
});

function socialPlatformLabel(platform: string): string {
  if (platform === 'facebook') return 'Facebook';
  if (platform === 'whatsapp') return 'WhatsApp';
  if (platform === 'x') return 'X';
  const key = `gainos.leads.socialPlatform.${platform.toLowerCase()}` as Parameters<typeof $t>[0];
  const translated = $t(key);
  return translated === key ? platform : translated;
}

const companyEmails = computed(() =>
  publicCompanyContactPoints('email'),
);
const companyPhones = computed(() =>
  publicCompanyContactPoints('phone'),
);

function publicCompanyContactPoints(kind: 'email' | 'phone') {
  const lead = channelPackage.value;
  if (!lead || contactRestricted.value) return [];
  return (lead.company_channels ?? [])
    .filter((item) => item.channel === kind && item.value && (item.suppression?.suppressed ||
      (kind === 'phone' ? canDialCompanyPhone(item) : !item.review && item.status === 'VALID')))
    .map((item) => ({
      href:
        !item.suppression?.suppressed && item.outreach_mode !== 'BLOCKED' && canVerifyOrDraftContactPoint(item.status)
          ? (kind === 'email' ? contactEmailHref(lead, item.value) : contactPhoneHref(item.value))
          : '',
      sourceUrl: safePublicUrl(item.source_url),
      sourceLabel: item.source_type === 'homepage' ? $t('gainosContactOverview.companyWebsiteSource') : undefined,
      phoneExt: item.phone_ext,
      suppressType: kind,
      suppression: item.suppression ?? null,
      value: item.value,
    }));
}

const companySocials = computed(() =>
  channelPackage.value ? companyPublicProfiles(channelPackage.value).map((item) => ({
    ...item,
    label: socialPlatformLabel(item.platform),
  })) : [],
);
const companySocialGroups = computed(() => {
  const groups = new Map<string, (typeof companySocials.value)>();
  for (const item of companySocials.value) {
    const group = groups.get(item.platform) ?? [];
    if (!group.some((existing) => existing.url === item.url)) group.push(item);
    groups.set(item.platform, group);
  }
  return [...groups].map(([platform, entries]) => ({ platform, entries }));
});
const contactPaths = computed(() => channelPackage.value ? companyContactPaths(channelPackage.value) : []);
const hasAnyContactPath = computed(
  () =>
    companyEmails.value.length > 0 ||
    companyPhones.value.length > 0 ||
    companySocials.value.length > 0 ||
    contactPaths.value.length > 0,
);
const companyChannelGroups = computed(() => {
  const groups: CompanyChannelGroup[] = [];
  function add(kind: string, label: string, entries: Omit<CompanyChannelGroup['entries'][number], 'copyable'>[]) {
    if (entries.length === 0) return;
    groups.push({
      entries: entries.map((entry) => ({ ...entry, copyable: Boolean(entry.href) })),
      id: 'company-channel-' + leadId.value + '-' + kind,
      kind,
      label,
    });
  }
  add('email', $t('gainos.leads.channelEmailsTitle'), companyEmails.value);
  add('phone', $t('gainos.leads.channelPhonesTitle'), companyPhones.value);
  for (const group of companySocialGroups.value) {
    const suppressType: WorkspaceSuppressionChannelType | undefined =
      group.platform === 'whatsapp' ? 'whatsapp' : undefined;
    add(group.platform, group.entries[0]?.label ?? group.platform, group.entries.map((social) => ({
      href: social.suppression?.suppressed ? '' : social.url,
      sourceLabel: social.source === 'structured_org' ? $t('gainosContactOverview.companyWebsiteSource') : undefined,
      suppressType,
      suppression: social.suppression ?? null,
      value: social.url,
    })));
  }
  add('form', $t('gainos.leads.channelFormsTitle'), contactPaths.value.map((point) => ({
    href: canUseContactPoint(point.status) ? point.url : '',
    sourceUrl: point.sourceUrl,
    value: point.url,
  })));
  return groups;
});

function sanctionLabel(value?: null | string): string {
  // 引擎状态未回填时按「未筛查」呈现；文案节是单数 sanction（勿写成 sanctions）。
  if (!value) return $t('gainos.leads.sanction.not_screened');
  const key = `gainos.leads.sanction.${value}` as Parameters<typeof $t>[0];
  const translated = $t(key);
  return translated === key ? value : translated;
}

const decisionTitle = computed(() =>
  decision.value === 'accept' ? $t('gainos.leads.acceptTitle') : $t('gainos.leads.rejectTitle'),
);
const decisionDesc = computed(() =>
  decision.value === 'accept' ? $t('gainos.leads.acceptDesc') : $t('gainos.leads.rejectDesc'),
);
const decisionOkText = computed(() =>
  decision.value === 'accept' ? $t('gainos.leads.confirmAccept') : $t('gainos.leads.confirmReject'),
);

function isRunStreamingSettled(sp: StreamingProgressDto | null, runId: string): boolean {
  if (!sp || sp.runId !== runId) return false;
  if (isRunInProgress(sp.runStatus) || isStreamingL2InProgress(sp)) return false;
  const l2Status = String(sp.stages?.l2TopKEnrich?.status ?? '').trim().toLowerCase();
  if (l2Status !== 'done') return true;
  const completedMs = sp.stages?.l2TopKEnrich?.completedAt ? Date.parse(sp.stages.l2TopKEnrich.completedAt) : Number.NaN;
  if (!Number.isFinite(completedMs)) return true;
  return Date.now() - completedMs >= POST_L2_REFRESH_GRACE_MS;
}

async function resolveLatestRunIdForLead(currentPkg: LeadPackage): Promise<string | null> {
  const fromProjection = currentPkg.qualifiedProjection?.latestRunId;
  if (fromProjection) return fromProjection;
  const rawRun = Array.isArray(route.query.run) ? route.query.run[0] : route.query.run;
  if (typeof rawRun === 'string' && rawRun.trim()) return rawRun.trim();
  if (currentPkg.qualifiedProjection?.applied) return null;
  const icpId = await resolveTargetIcpId();
  if (!icpId) return null;
  try {
    const tasks = await gainosApi.acquisitionTasks(icpId);
    const runs = (Array.isArray(tasks) ? tasks : [])
      .flatMap((task) => task.runs ?? [])
      .filter((item) => Boolean(item.runId))
      .sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')));
    return runs[0]?.runId ?? null;
  } catch {
    return null;
  }
}

async function probeRunStreaming(currentPkg: LeadPackage): Promise<void> {
  const seq = ++runProbeSeq;
  if (!ACCEPTED_LEAD_STATUSES.has(currentPkg.status) || !hasPublicContactAccess(currentPkg)) {
    trackedRunId.value = null;
    runStreaming.value = null;
    return;
  }
  if (isQualifiedRefreshAppliedForLatestRun(currentPkg.qualifiedProjection)) {
    runStreaming.value = null;
    return;
  }
  if (currentPkg.qualifiedProjection && !currentPkg.qualifiedProjection.applied) {
    return;
  }
  const projectionRunId = currentPkg.qualifiedProjection?.latestRunId ?? null;
  const runId = projectionRunId ?? trackedRunId.value ?? await resolveLatestRunIdForLead(currentPkg);
  if (seq !== runProbeSeq || disposed) return;
  trackedRunId.value = runId;
  if (!runId) {
    runStreaming.value = null;
    return;
  }
  if (isRunStreamingSettled(runStreaming.value, runId)) {
    return;
  }
  try {
    const sp = await gainosApi.streamingProgress(runId);
    if (seq !== runProbeSeq || disposed) return;
    runStreaming.value = sp?.runId === runId ? sp : null;
  } catch {
    // 瞬时错误保留上一帧状态，下一轮继续校验
  }
}

function computeShouldSyncLead(): boolean {
  if (disposed || !pkg.value) return false;
  return shouldPollQualifiedLead({
    leadStatus: pkg.value.status,
    contactRestricted: contactRestricted.value,
    hasActiveCompanyEnrichment: hasActiveCompanyEnrichment.value,
    projection: pkg.value.qualifiedProjection ?? null,
    runStreaming: runStreaming.value,
    screenedAt: pkg.value.sanctions?.screened_at ?? null,
    acceptedAtMs: acceptedAtMs.value,
    openedAtMs,
  });
}

function stopLeadSync(): void {
  leadSseUnsub?.();
  leadSseUnsub = null;
  leadPollTask?.stop();
  leadPollTask = null;
}

function matchesLeadRealtimeEvent(data: Record<string, unknown>): boolean {
  const currentId = leadId.value;
  const currentCompanyId = pkg.value?.company?.canonical_company_id ?? '';
  const currentRunId = trackedRunId.value ?? '';
  const eventLeadId = typeof data.leadId === 'string' ? data.leadId : '';
  const eventRefId = typeof data.refId === 'string' ? data.refId : '';
  const eventCompanyId = typeof data.companyId === 'string' ? data.companyId : '';
  const eventRunId = typeof data.runId === 'string' ? data.runId : '';
  if (eventLeadId) return eventLeadId === currentId;
  if (eventCompanyId && currentCompanyId) return eventCompanyId === currentCompanyId;
  if (eventRunId && currentRunId) return eventRunId === currentRunId;
  if (eventRefId) return eventRefId === currentId || eventRefId === currentCompanyId;
  return true;
}

async function refreshLeadSync(): Promise<void> {
  if (disposed || leadSyncInFlight || !pkg.value) return;
  leadSyncInFlight = true;
  try {
    const tasks: Array<Promise<unknown>> = [load({ background: true })];
    if ((tab.value === 'people' || hasActiveCompanyEnrichment.value) && decisionMakerRef.value) {
      tasks.push(decisionMakerRef.value.refresh({ silent: true }));
    }
    await Promise.all(tasks);
  } finally {
    leadSyncInFlight = false;
    scheduleLeadSync();
  }
}

function scheduleLeadSync(): void {
  if (!computeShouldSyncLead()) {
    stopLeadSync();
    return;
  }
  if (!leadSseUnsub) {
    leadSseUnsub = realtimeEventBus.subscribe(
      ['enrichment.ready', 'discovery.progress'],
      (event) => {
        if (matchesLeadRealtimeEvent(event.data)) {
          void refreshLeadSync();
        }
      },
    );
  }
  if (!leadPollTask) {
    leadPollTask = realtimeEventBus.registerVisibilityTask({
      name: `lead-detail:${leadId.value}`,
      intervalMs: 10_000,
      disconnectedIntervalMs: 5_000,
      enabled: () => computeShouldSyncLead(),
      syncOnVisible: true,
      tick: () => refreshLeadSync(),
    });
  } else {
    leadPollTask.refreshSchedule();
  }
}

function onEnrichmentState(state: { active: boolean; results: ContactEnrichmentResultView[] }): void {
  hasActiveCompanyEnrichment.value = state.active;
  scheduleLeadSync();
}

function onEnrichmentUpdated(): void {
  void load({ background: true });
  if (tab.value === 'outcomes' || outcomesLoaded.value) void loadOutcomes();
}

function onSuppressionUpdated(payload: {
  channelType: WorkspaceSuppressionChannelType;
  status: ChannelSuppressionStatus;
  value: string;
}): void {
  const canonicalTarget = resolveSuppressibleChannelValue(payload.channelType, payload.value);
  if (pkg.value && canonicalTarget) {
    const nextChannels = (pkg.value.company_channels ?? []).map((ch) => {
      if (
        (ch.channel === 'email' || ch.channel === 'phone' || ch.channel === 'whatsapp') &&
        (ch.channel === payload.channelType || (payload.status.suppressed && ch.channel !== 'email' && payload.channelType !== 'email')) &&
        resolveSuppressibleChannelValue(ch.channel, ch.value) === canonicalTarget
      ) {
        return { ...ch, suppression: { ...payload.status, revocable: ch.channel === payload.channelType && payload.status.revocable } };
      }
      return ch;
    });
    const nextProfiles = (pkg.value.social_profiles ?? []).map((profile) => {
      if (
        profile.platform.toLowerCase() === 'whatsapp' &&
        (payload.channelType === 'whatsapp' || (payload.status.suppressed && payload.channelType === 'phone')) &&
        resolveSuppressibleChannelValue('whatsapp', profile.url) === canonicalTarget
      ) {
        return { ...profile, suppression: { ...payload.status, revocable: payload.channelType === 'whatsapp' && payload.status.revocable } };
      }
      return profile;
    });
    pkg.value = {
      ...pkg.value,
      company_channels: nextChannels,
      social_profiles: nextProfiles,
    };
  }
  refreshContactChannels();
}

function refreshContactChannels(): void {
  suppressionVersion.value += 1;
  void load({ background: true });
  if (tab.value === 'people') void decisionMakerRef.value?.refresh({ silent: true });
  else void loadInspectorContacts({ silent: true });
}

async function load(options: { background?: boolean } = {}): Promise<void> {
  const sequence = ++packageLoadSequence;
  const requestedLeadId = leadId.value;
  const background = Boolean(options.background && pkg.value);
  if (!background) {
    loading.value = true;
    error.value = null;
  }
  try {
    const leadPackage = await gainosApi.leadPackage(requestedLeadId);
    if (sequence !== packageLoadSequence || requestedLeadId !== leadId.value || disposed) return;
    pkg.value = leadPackage;
    if (readOnly.value && tab.value !== 'package') tab.value = 'package';
    if (!canDecide.value) decision.value = null;
    if (!background) {
      draftError.value = null;
      draft.value = null;
      if (outreachVisible.value || tab.value === 'outcomes') void loadDraft();
      void loadCompanyIntel(leadPackage?.company?.canonical_company_id);
    }
    void loadInspectorContacts({ silent: background });
    void loadMemberContacts({ silent: background });
    await probeRunStreaming(leadPackage);
  } catch (err) {
    if (sequence !== packageLoadSequence || requestedLeadId !== leadId.value || disposed) return;
    if (!background) {
      error.value = failureText(err);
      pkg.value = null;
      inspectorContacts.value = [];
      companySignals.value = [];
      companyLegalLinks.value = [];
    }
  } finally {
    if (sequence === packageLoadSequence) {
      if (!background) loading.value = false;
      scheduleLeadSync();
    }
  }
}

async function loadDraft(): Promise<void> {
  if (readOnly.value || !pkg.value) return;
  draftLoading.value = true;
  draftError.value = null;
  try {
    const id = leadId.value;
    const existing = await gainosApi.outreachDrafts(id);
    if (id !== leadId.value || disposed) return;
    if (existing && typeof existing === 'object') {
      draft.value = existing;
      draftOriginalOpen.value = false;
    }
  } catch (err) {
    draftError.value = failureText(err);
  } finally {
    draftLoading.value = false;
  }
}

/** 生成/重拟草稿是一次付费模型调用：只在用户点击时发生（E-184 过期后允许重拟新版）。 */
async function generateDraft(): Promise<void> {
  if (readOnly.value || !pkg.value || draftLoading.value) return;
  draftLoading.value = true;
  draftError.value = null;
  try {
    const id = leadId.value;
    const generated = await gainosApi.outreachDraft(id);
    if (id !== leadId.value || disposed) return;
    draft.value = generated;
    draftOriginalOpen.value = false;
  } catch (err) {
    draftError.value = failureText(err);
  } finally {
    draftLoading.value = false;
  }
}

/** E-183：未采纳线索单条手动预览开发信（不写库、不交付、不发送）。 */
async function previewDraft(): Promise<void> {
  if (readOnly.value || !pkg.value || draftLoading.value) return;
  draftLoading.value = true;
  draftError.value = null;
  try {
    const res = await gainosApi.previewOutreachDraft(leadId.value);
    draft.value = { ...res, preview: true, delivered: false, sent: false };
    draftOriginalOpen.value = false;
  } catch (err) {
    draftError.value = failureText(err);
  } finally {
    draftLoading.value = false;
  }
}

const canGenerateFormalDraft = computed(() => ACCEPTED_LEAD_STATUSES.has(status.value));
const canPreviewDraft = computed(
  () =>
    !canGenerateFormalDraft.value &&
    !contactRestricted.value &&
    !sanctionBlocked.value &&
    status.value !== 'SUPPRESSED',
);
const draftIsPreview = computed(() => draft.value?.preview === true);
const draftTranslationPending = computed(() => draft.value?.translationStatus === 'pending_review');
const draftIsStale = computed(() => draft.value?.stale === true && !draftIsPreview.value);
const draftStaleReasonLabels = computed(() => draftStaleLabels(draft.value?.staleReasons));

function sanitizeDraftPart(part: string): string {
  const pendingNames = derivedPendingContactNames.value;
  if (pendingNames.length === 0) return part;
  const country = pkg.value?.company?.country;
  return pendingNames.reduce(
    (text, name) => replaceDerivedNameGreeting(text, name, country),
    part,
  );
}

const draftOriginalSubject = computed(() => {
  const raw = draft.value?.subject;
  return typeof raw === 'string' && raw.trim() ? sanitizeDraftPart(raw.trim()) : '';
});

const draftOriginalBody = computed(() => {
  const raw = draft.value?.body;
  return typeof raw === 'string' && raw.trim() ? sanitizeDraftPart(raw.trim()) : '';
});

const draftTranslationText = computed(() => {
  const record = draft.value;
  if (!record) return '';
  const raw = record.bodyZh ?? record.translation ?? record.body_zh;
  return typeof raw === 'string' && raw.trim() ? sanitizeDraftPart(raw.trim()) : '';
});

const derivedPendingContactNames = computed(() =>
  inspectorContacts.value
    .filter((c) => Boolean(c.nameDerivedPendingReview) && c.fullName?.trim())
    .map((c) => c.fullName.trim()),
);

const draftText = computed(() => {
  const record = draft.value;
  if (!record) return '';
  const parts = [record.subject, record.body, record.bodyZh, record.translation, record.body_zh, record.text]
    .filter((part): part is string => typeof part === 'string' && Boolean(part.trim()))
    .map((part) => sanitizeDraftPart(part));
  return [...new Set(parts)].join('\n\n');
});

function openDraftOriginal(): void {
  draftOriginalOpen.value = true;
}

async function currentDraft(checkPanel = false): Promise<boolean> {
  if (draftLoading.value || draftIsStale.value) return false;
  if (!checkPanel && (!draft.value || draftIsPreview.value)) return true;
  const id = leadId.value;
  const previous = draft.value;
  try {
    const latest = await gainosApi.outreachDrafts(id);
    if (disposed || leadId.value !== id || draft.value !== previous) return false;
    if (checkPanel && (!previous || previous.preview) && !latest) return true;
    if (!latest || !previous || latest.stale || latest.id !== previous.id || latest.version !== previous.version ||
        latest.body !== previous.body || latest.subject !== previous.subject) {
      draft.value = latest;
      if (!latest?.stale) draftError.value = { title: $t('gainos.leads.draftRecheck') };
      return false;
    }
    return true;
  } catch {
    draftError.value = { title: $t('gainos.leads.draftRecheck') };
    return false;
  }
}

async function copyDraft(): Promise<void> {
  if (!(await currentDraft())) return;
  try {
    await copyToClipboard(draftText.value);
    copied.value = true;
    setTimeout(() => (copied.value = false), 1500);
  } catch {
    copied.value = false;
    feedback.message.error($t('gainos.common.copyFailed'));
  }
}

function openDecision(kind: 'accept' | 'reject'): void {
  if (!canDecide.value || (kind === 'accept' && sanctionBlocked.value)) return;
  decisionTarget.value = { leadId: leadId.value, buyerRevision: pkg.value?.fit?.buyerRevision };
  decision.value = kind;
  reasonCode.value = '';
  reasonNote.value = '';
  actionError.value = null;
}

async function resolveTargetIcpId(): Promise<string> {
  const pkgRaw = pkg.value as (LeadPackage & { icpId?: string; icp_id?: string }) | null;
  const fromPkg = pkgRaw?.icp_id || pkgRaw?.icpId || '';
  if (fromPkg) return fromPkg;
  const rawState =
    typeof window !== 'undefined'
      ? (window.history.state as { icpId?: unknown } | null)?.icpId
      : undefined;
  if (typeof rawState === 'string' && rawState.trim()) return rawState.trim();
  const rawRoute = Array.isArray(route.query.icp) ? route.query.icp[0] : route.query.icp;
  if (typeof rawRoute === 'string' && rawRoute.trim()) return rawRoute.trim();
  try {
    const icps = await gainosApi.icps();
    const list = Array.isArray(icps) ? icps : [];
    return list.find((item) => item.status === 'ACTIVE')?.id ?? list[0]?.id ?? '';
  } catch {
    return '';
  }
}

async function submitDecision(): Promise<void> {
  if (!canDecide.value || !decision.value || (decision.value === 'accept' && sanctionBlocked.value)) return;
  if (decision.value === 'reject' && !reasonCode.value) return;
  const opened = decisionTarget.value;
  if (!opened || opened.leadId !== leadId.value ||
      (decision.value === 'accept' && opened.buyerRevision !== pkg.value?.fit?.buyerRevision)) {
    decision.value = null;
    feedback.message.warning($t('gainos.leads.buyerVerification.changed'));
    return;
  }
  actionError.value = null;
  const selectedReasonCode = reasonCode.value;
  const noteTrimmed = reasonNote.value.trim();
  const input: LeadDecisionInput = {
    ...(selectedReasonCode ? { reasonCode: selectedReasonCode } : {}),
    ...(noteTrimmed ? { reason: noteTrimmed } : {}),
  };
  const kind = decision.value;
  try {
    // 幂等键由 usePendingAction 管理：双击/重试沿用同键，服务端按幂等重放而非重复执行。
    await runDecision(async (idempotencyKey) => {
      if (kind === 'accept') {
        await gainosApi.acceptLead(opened.leadId, { ...input, buyerRevision: opened.buyerRevision }, idempotencyKey);
        feedback.message.success($t('gainos.leads.acceptedNotice'));
      } else {
        await gainosApi.rejectLead(leadId.value, input, idempotencyKey);
        const targetIcpId = await resolveTargetIcpId();
        let synced = false;
        if (targetIcpId && pkg.value) {
          const mappedReason = mapRejectCodeToFeedbackReason(selectedReasonCode);
          await gainosApi
            .recordIcpFeedback(targetIcpId, {
              leadId: leadId.value,
              companyId: pkg.value.company?.canonical_company_id,
              domain: pkg.value.company?.domain ?? undefined,
              companyName: pkg.value.company?.name ?? undefined,
              outcome: 'rejected',
              ...(mappedReason ? { rejectionReason: mappedReason } : {}),
              ...(noteTrimmed ? { note: noteTrimmed } : {}),
            })
            .then(() => {
              synced = true;
            })
            .catch(() => undefined);
        }
        feedback.message.success(
          synced ? $t('gainos.leads.feedbackSyncedNotice') : $t('gainos.leads.rejectedNotice'),
        );
      }
    });
    decision.value = null;
    if (kind === 'accept') {
      acceptedAtMs.value = Date.now();
      runStreaming.value = null;
    }
    await load();
  } catch (err) {
    actionError.value = failureText(err);
  }
}

function addEvidenceRow(): void {
  // S-245：取消 10 条证据上限，保留全部录入来源。
  promoteEvidence.value.push({ type: 'other', url: '', support: '' });
}

function removeEvidenceRow(index: number): void {
  if (promoteEvidence.value.length > 1) promoteEvidence.value.splice(index, 1);
}

async function submitPromote(): Promise<void> {
  if (!legacy.value || promoteBusy.value || !promoteNextStep.value.trim()) return;
  promoteBusy.value = true;
  promoteError.value = null;
  const evidence = promoteEvidence.value
    .filter((row) => row.type.trim())
    .map((row) => ({
      type: row.type.trim(),
      ...(row.url.trim() ? { url: row.url.trim() } : {}),
      ...(row.support.trim() ? { support: row.support.trim() } : {}),
    }));
  const input: PromoteQgoInput = {
    leadRef: leadId.value,
    evidence,
    nextStep: promoteNextStep.value.trim(),
  };
  try {
    await gainosApi.promoteQgo(input);
    promoteOpen.value = false;
    feedback.message.success($t('gainos.leads.promoteDone'));
    void router.push('/opportunities');
  } catch (err) {
    promoteError.value = failureText(err);
  } finally {
    promoteBusy.value = false;
  }
}

async function reviewSanctions(kind: 'cleared_false_positive' | 'confirmed_true_hit'): Promise<void> {
  if (sanctionsBusy.value) return;
  sanctionsBusy.value = true;
  sanctionsError.value = null;
  try {
    await gainosApi.sanctionsReview(leadId.value, kind);
    await load();
  } catch (err) {
    sanctionsError.value = failureText(err);
  } finally {
    sanctionsBusy.value = false;
  }
}

const selectedQualification = ref<string>();
async function goOutreach(): Promise<void> {
  if (!(await currentDraft())) return;
  void router.push(outreachRoute(leadId.value, selectedQualification.value));
}

// ── ?tab=outcomes 真实聚合时间线（研判 + 制裁 + 联系人补强[管理员] + T0 轻触达 + QGO/SAO/Outcome）──
type TimelineTone = 'danger' | 'info' | 'neutral' | 'success' | 'warning';
interface OutcomeTimelineItem {
  id: string;
  at: string;
  typeLabel: string;
  tone: TimelineTone;
  title: string;
  detail?: string;
}

const leadWhatsAppHistory = ref<LeadWhatsAppConversation[]>([]);
const leadWhatsAppLoading = ref(false);
const leadWhatsAppFailed = ref(false);
const showWhatsAppHistory = ref(false);
const activityPartial = ref(false);
const activities = ref<OutcomeTimelineItem[]>([]);
let leadWhatsAppRead = 0;

function contactLabel(entry: LeadWhatsAppConversation) {
  const person = entry.contactId && canReadNamedContacts.value
    ? inspectorContacts.value.find(c => c.id === entry.contactId && !c.nameDerivedPendingReview) : null;
  return [person?.fullName, person?.title, entry.phoneMasked].filter(Boolean).join(' · ');
}

async function loadLeadWhatsAppHistory() {
  const id = leadId.value;
  const read = ++leadWhatsAppRead;
  if (!id || readOnly.value || tab.value !== 'outcomes' || disposed) return;
  leadWhatsAppLoading.value = true;
  let partial = false;
  const entries: OutcomeTimelineItem[] = [];
  const current = () => !disposed && read === leadWhatsAppRead;
  const wa = async () => {
    const cap = await channelsApi.capabilities();
    if (!current()) return [];
    showWhatsAppHistory.value = cap.personalWhatsApp.enabled;
    return showWhatsAppHistory.value ? (await leadWhatsAppApi.progress(id)).items : [];
  };
  const [chats, mail, projects] = await Promise.allSettled([wa(), leadWhatsAppApi.mail(id), purchases.read({ leadId: id })]);
  if (!current()) return;
  leadWhatsAppFailed.value = chats.status === 'rejected';
  const threads = chats.status === 'fulfilled' ? chats.value : [];
  leadWhatsAppHistory.value = threads;
  if (mail.status === 'fulfilled') {
    for (const event of mail.value) entries.push({
      at: event.at, id: 'mail-' + event.id, typeLabel: $t('leadWhatsApp.mail'), tone: 'info',
      title: $t(event.direction === 'inbound' ? 'leadWhatsApp.received' : 'leadWhatsApp.sentMail'),
    });
  } else partial = true;
  const ids = new Set(threads.map(t => t.conversationId));
  if (projects.status === 'fulfilled') {
    const data = projects.value;
    const linked = new Set(data.sources.filter(e => e.origin === 'chat' && e.threadId && ids.has(e.threadId))
      .flatMap(e => e.projectIds));
    for (const project of data.projects.filter(p => p.directLead || linked.has(p.id))) {
      const last = project.events.reduce((a, e) => e.occurredAt > a ? e.occurredAt : a, '');
      if (last) entries.push({ id: 'purchase-' + project.id, at: last, title: project.title,
        typeLabel: $t('leadWhatsApp.project'), tone: 'info', detail: project.nextStep });
    }
    if (data.nextCursor || data.nextSourceCursor) partial = true;
  } else partial = true;
  // Read only authorized quote versions for explicitly linked conversations.
  if (ids.size > 10) partial = true;
  const quotes = await Promise.allSettled([...ids].slice(0, 10).map(conversationId => purchases.quotes.list({ conversationId })));
  if (!current()) return;
  const seen = new Set<string>();
  for (const result of quotes) {
    if (result.status === 'rejected') { partial = true; continue; }
    for (const quote of result.value.quotes) {
      if (!ids.has(quote.conversationId) || seen.has(quote.id)) continue;
      seen.add(quote.id);
      entries.push({ id: 'quote-' + quote.id, at: quote.createdAt, title: quote.projectTitle,
        typeLabel: $t('leadWhatsApp.quote'), tone: 'neutral', detail: $t('leadWhatsApp.revision') + ' ' + quote.revision });
    }
  }
  activityPartial.value = partial || leadWhatsAppFailed.value;
  activities.value = entries;
  leadWhatsAppLoading.value = false;
}

watch([leadId, tab, readOnly, workspaceId, isAdmin], () => {
  leadWhatsAppRead++;
  leadWhatsAppHistory.value = [];
  activities.value = [];
  leadWhatsAppFailed.value = leadWhatsAppLoading.value = showWhatsAppHistory.value = activityPartial.value = false;
  void loadLeadWhatsAppHistory();
}, { immediate: true });
const refreshHistory = () => {
  if (!document.hidden && !leadWhatsAppLoading.value && tab.value === 'outcomes') void loadLeadWhatsAppHistory();
};
useEventListener(window, 'focus', refreshHistory);
useIntervalFn(refreshHistory, 60_000);

const outcomesLoading = ref(false);
const outcomesLoaded = ref(false);
const outcomesPartialError = ref(false);
const outcomeTouches = ref<T0TouchRecord[]>([]);
const outcomeEnrichments = ref<ContactEnrichmentResultView[]>([]);
const outcomeQgos = ref<QgoView[]>([]);

function onTouchesUpdated(rows: T0TouchRecord[]): void {
  outcomeTouches.value = Array.isArray(rows) ? rows : [];
}

function refreshRecordedTouches(): void {
  if (outreachPanel.value) void outreachPanel.value.reloadTouches();
  else if (outcomesLoaded.value) void loadOutcomes();
}

function enrichmentTimelineStatus(status?: string): string {
  const normalized = (status ?? 'UNKNOWN').toUpperCase();
  const key = `gainosB4.leadsDetail.enrichment.status.${normalized}` as Parameters<typeof $t>[0];
  const translated = $t(key);
  return translated === key ? $t('gainosB4.leadsDetail.enrichment.status.UNKNOWN') : translated;
}

function dealOutcomeText(outcome?: string): string {
  const key = `gainosB4.leadsDetail.outcomes.dealOutcome.${outcome ?? ''}` as Parameters<typeof $t>[0];
  const translated = $t(key);
  return translated === key ? (outcome ?? '—') : translated;
}

function saoStateText(state?: string): string {
  const key = `gainosB4.leadsDetail.outcomes.saoState.${state ?? ''}` as Parameters<typeof $t>[0];
  const translated = $t(key);
  return translated === key ? (state ?? '—') : translated;
}

async function loadOutcomes(): Promise<void> {
  if (!pkg.value) return;
  outcomesLoading.value = true;
  outcomesPartialError.value = false;
  await ensureLoaded();
  const companyId = pkg.value.company?.canonical_company_id;
  const currentLeadId = leadId.value;
  let partial = false;

  const touchesPromise = gainosApi
    .listT0Touches(currentLeadId)
    .then((rows) => (Array.isArray(rows) ? rows : []))
    .catch(() => {
      partial = true;
      return outcomeTouches.value;
    });

  const qgosPromise = gainosApi
    .qgos({ limit: 50 })
    .then(async (rows) => {
      const list = Array.isArray(rows) ? rows : [];
      const matched = list.filter(
        (item) =>
          item.leadRef === currentLeadId ||
          (Boolean(companyId) && item.canonicalCompanyRef === companyId),
      );
      const hydrated = await Promise.all(
        matched.map(async (item) => {
          if (Array.isArray(item.outcomes)) return item;
          try {
            const detailQgo = await gainosApi.qgo(item.id);
            return detailQgo && typeof detailQgo === 'object' ? detailQgo : item;
          } catch {
            return item;
          }
        }),
      );
      return hydrated;
    })
    .catch(() => {
      partial = true;
      return [] as QgoView[];
    });

  // 严格门控：仅管理员查询联系人补强作业，防止 member 触发 403。
  const enrichmentPromise =
    isAdmin.value && companyId
      ? gainosApi
          .contactEnrichmentResults(companyId)
          .then((page) => (Array.isArray(page?.data) ? page.data : []))
          .catch(() => {
            partial = true;
            return [] as ContactEnrichmentResultView[];
          })
      : Promise.resolve([] as ContactEnrichmentResultView[]);

  try {
    const [touchesRows, qgoRows, enrichmentRows] = await Promise.all([
      touchesPromise,
      qgosPromise,
      enrichmentPromise,
    ]);
    outcomeTouches.value = touchesRows;
    outcomeQgos.value = qgoRows;
    outcomeEnrichments.value = enrichmentRows;
    outcomesPartialError.value = partial;
    outcomesLoaded.value = true;
  } finally {
    outcomesLoading.value = false;
  }
}

const outcomeTimeline = computed<OutcomeTimelineItem[]>(() => {
  const items: OutcomeTimelineItem[] = [...activities.value];
  for (const row of leadWhatsAppHistory.value) {
    if (row.at) items.push({ id: 'wa-' + row.conversationId, at: row.at, typeLabel: 'WhatsApp',
      tone: row.status === 'failed' ? 'danger' : 'info', title: leadWhatsAppStatusLabel(row.status),
      detail: contactLabel(row) });
  }
  const currentPkg = pkg.value;
  if (currentPkg) {
    const latestEvidenceAt = (currentPkg.evidence ?? [])
      .map((item) => item.fetched_at)
      .filter((ts): ts is string => typeof ts === 'string' && Boolean(ts))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0];

    items.push({
      id: `lead-status-${currentPkg.lead_id}`,
      at: latestEvidenceAt ?? currentPkg.sanctions?.screened_at ?? '',
      typeLabel: $t('gainosB4.leadsDetail.outcomes.type.leadDecision'),
      tone: statusTone.value,
      title: $t('gainosB4.leadsDetail.outcomes.leadStatusTitle', {
        status: statusLabel(currentPkg.status),
      }),
      detail: $t('gainosB4.leadsDetail.outcomes.leadScoreDetail', {
        score: totalScore.value ?? '—',
        verdict: fitLabel.value,
      }),
    });

    if (currentPkg.sanctions?.screened_at) {
      items.push({
        id: `sanctions-${currentPkg.lead_id}`,
        at: currentPkg.sanctions.screened_at,
        typeLabel: $t('gainosB4.leadsDetail.outcomes.type.sanctions'),
        tone: sanctionBlocked.value ? 'warning' : 'success',
        title: $t('gainosB4.leadsDetail.outcomes.sanctionsTitle', {
          status: sanctionLabel(currentPkg.sanctions.status),
        }),
      });
    }
  }

  for (const job of outcomeEnrichments.value) {
    const normalized = String(job.status ?? '').toUpperCase();
    const tone: TimelineTone =
      normalized === 'COMPLETED'
        ? 'success'
        : normalized === 'FAILED'
          ? 'danger'
          : normalized === 'RESULT_UNKNOWN'
            ? 'warning'
            : 'info';
    items.push({
      id: `enrich-${job.operationRef}`,
      at: job.createdAt ?? '',
      typeLabel: $t('gainosB4.leadsDetail.outcomes.type.enrichment'),
      tone,
      title: $t('gainosB4.leadsDetail.outcomes.enrichmentTitle', {
        status: enrichmentTimelineStatus(job.status),
      }),
      detail: $t('gainosB4.leadsDetail.outcomes.enrichmentDetail', {
        candidates: job.summary?.newCandidatePoints ?? 0,
        considered: job.summary?.consideredUniqueContacts ?? 0,
      }),
    });
  }

  for (const touch of outcomeTouches.value) {
    const channelText = t0TouchChannelLabel(touch.channel);
    const outcomeText = $t(`gainos.leads.t0.outcome.${touch.outcome}` as Parameters<typeof $t>[0]);
    const detailParts = [touch.targetMasked, touch.note].filter(Boolean).join(' · ');
    items.push({
      id: `touch-${touch.id}`,
      at: touch.createdAt ?? '',
      typeLabel: $t('gainosB4.leadsDetail.outcomes.type.t0Touch'),
      tone: touch.outcome === 'REPLIED' ? 'success' : 'info',
      title: $t('gainosB4.leadsDetail.outcomes.t0TouchTitle', {
        channel: channelText,
        outcome: outcomeText,
      }),
      detail: detailParts || undefined,
    });
  }

  for (const qgo of outcomeQgos.value) {
    items.push({
      id: `qgo-${qgo.id}`,
      at: qgo.createdAt ?? '',
      typeLabel: $t('gainosB4.leadsDetail.outcomes.type.qgoPromoted'),
      tone: qgo.state === 'CONVERTED' ? 'success' : qgo.state === 'DROPPED' ? 'danger' : 'info',
      title: $t('gainosB4.leadsDetail.outcomes.qgoTitle', { title: qgo.title }),
      detail: qgo.nextStep
        ? $t('gainosB4.leadsDetail.outcomes.qgoNextStep', { step: qgo.nextStep })
        : undefined,
    });
    if (qgo.sao) {
      items.push({
        id: `sao-${qgo.sao.id}`,
        at: qgo.sao.decidedAt ?? qgo.updatedAt ?? '',
        typeLabel: $t('gainosB4.leadsDetail.outcomes.type.saoDecision'),
        tone: qgo.sao.state === 'ACCEPTED' ? 'success' : qgo.sao.state === 'DECLINED' ? 'danger' : 'neutral',
        title: $t('gainosB4.leadsDetail.outcomes.saoTitle', {
          state: saoStateText(qgo.sao.state),
        }),
        detail: qgo.sao.reason || undefined,
      });
    }
    for (const outcome of qgo.outcomes ?? []) {
      const positive = ['MEETING_BOOKED', 'QUOTE_SENT', 'WON'].includes(outcome.outcome);
      const negative = ['DISQUALIFIED', 'LOST', 'NO_RESPONSE'].includes(outcome.outcome);
      items.push({
        id: `outcome-${outcome.id}`,
        at: outcome.occurredAt || outcome.createdAt || '',
        typeLabel: $t('gainosB4.leadsDetail.outcomes.type.dealOutcome'),
        tone: positive ? 'success' : negative ? 'danger' : 'info',
        title: $t('gainosB4.leadsDetail.outcomes.dealOutcomeTitle', {
          outcome: dealOutcomeText(outcome.outcome),
        }),
        detail: outcome.note || undefined,
      });
    }
  }

  return items.sort((a, b) => {
    const ta = a.at ? Date.parse(a.at) : 0;
    const tb = b.at ? Date.parse(b.at) : 0;
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });
});

onMounted(async () => {
  openedAtMs = Date.now();
  await Promise.all([ensureLoaded(), load()]);
  if (tab.value === 'outcomes') {
    void loadOutcomes();
  }
});

onUnmounted(() => {
  disposed = true;
  packageLoadSequence += 1;
  runProbeSeq += 1;
  inspectorContactsSeq += 1;
  stopLeadSync();
});

watch(tab, (next) => {
  if ((outreachVisible.value || next === 'outcomes') && !draft.value && !draftLoading.value) void loadDraft();
  if (!pkg.value) return;
  void load({ background: true });
  if (next === 'people') {
    void decisionMakerRef.value?.refresh({ silent: true });
  } else if (next === 'outcomes') {
    void loadOutcomes();
  }
});

watch(leadId, () => {
  decision.value = null;
  legacy.value = false;
  promoteOpen.value = false;
  selectedQualification.value = undefined;
  stopLeadSync();
  openedAtMs = Date.now();
  acceptedAtMs.value = null;
  trackedRunId.value = null;
  runStreaming.value = null;
  hasActiveCompanyEnrichment.value = false;
  runProbeSeq += 1;
  inspectorContactsLoaded = false;
  outcomesLoaded.value = false;
  outcomeTouches.value = [];
  outcomeEnrichments.value = [];
  outcomeQgos.value = [];
  void load().then(() => {
    if (tab.value === 'outcomes') void loadOutcomes();
  });
});
</script>

<template>
  <div class="mx-auto grid w-full max-w-[var(--gs-page-max)] grid-cols-1 gap-4 px-[var(--gs-page-pad)] pb-12 @container">
    <GsPage
      :subtitle="pkg && tab !== 'people' ? [pkg.company.country, pkg.company.domain].filter(Boolean).join(' · ') : ''"
      :title="tab === 'people' ? $t('gainosContactOverview.title') : pkg?.company.name || $t('gainos.leads.unknownCompany')"
    >
      <template #actions>
        <div class="ld-head-actions">
          <span v-if="pkg" class="ld-status-pill" data-gs="lead-status-badge">
            <span aria-hidden="true" class="ld-status-dot" :class="`is-${statusTone}`" />
            <span>{{ statusLabel(status) }}</span>
          </span>
          <Button v-if="tab === 'people'" data-gs="back-to-lead" @click="selectTab('package')">
            {{ $t('gainosContactOverview.backToLead') }}
          </Button>
          <Button v-else data-gs="back-to-list" size="small" @click="router.push('/leads')">
            {{ $t('gainos.leads.backToList') }}
          </Button>
        </div>
      </template>
    </GsPage>

    <AsyncSection
      :error="error"
      :loading="loading"
      :loading-text="$t('gainos.common.loading')"
      :retry-text="$t('gainos.common.retry')"
      @retry="() => load()"
    >
      <!-- Attio 68:32 双栏对象页（≥960px 左右分栏；窄屏优雅堆叠为单栏） -->
      <div v-if="pkg" :class="{ 'ld-split--people': tab === 'people' }" class="ld-split" data-gs="lead-detail-split">
        <!-- 左侧 68% 主阅读流：顶部结论摘要带 + 清晰四页签 + 单一受控 T0OutreachPanel -->
        <div class="ld-main" data-gs="lead-detail-main">
          <!-- 顶部紧凑结论摘要带 -->
          <section
            v-show="tab !== 'people'"
            :aria-label="$t('gainosUi2.leadDetail.summaryBadgeAria')"
            class="ld-summary"
            data-gs="judge-hero"
          >
            <div class="ld-summary__head">
              <div class="ld-summary__score-group">
                <span class="ld-summary__score">{{ totalScore ?? '—' }}</span>
                <span class="text-xs text-[var(--gs-fg-muted)]">
                  {{ $t('gainos.leads.scoreLabel') }}
                </span>
                <span class="lead-grade" :class="`lead-grade--${grade}`">
                  {{ gradeLabel }}
                </span>
              </div>
              <GsTag :tone="verdictTone(rawVerdict)">{{ fitLabel }}</GsTag>
              <span v-if="summaryText" class="text-xs text-[var(--gs-fg-muted)]">
                {{ summaryText }}
              </span>
            </div>
            <p v-if="verification !== 'historical'" data-gs="buyer-verification">{{ $t(`gainos.leads.buyerVerification.${verification}`) }}</p>
            <BuyerGapGuidance v-if="gap" :gap="gap" :specification-detail="specificationGapDetail" />
            <p v-else class="ld-summary__reason">{{ keyReason }}</p>
            <BuyerActivityGuidance
              v-if="verification === 'verified' || verification === 'historical'"
              :fit="pkg?.fit"
              :historical="verification === 'historical'"
            />
            <p v-if="unknownNote" class="mb-0 mt-1 text-xs text-[var(--gs-fg-subtle)]">
              {{ unknownNote }}
            </p>
          </section>

          <Tabs
            :active-key="tab"
            class="ld-tabs"
            data-gs="lead-tabs"
            @change="selectTab"
          >
            <TabPane key="package" :tab="$t('gainos.leads.tab.package')">
              <div class="grid gap-4">
                <CompanyReviewList v-if="!readOnly && !contactRestricted" :lead="pkg" :admin="isAdmin" @refresh="refreshContactChannels" />
                <!-- 五维判据与雷达图（细线整合，告别通栏空旷大卡） -->
                <section class="ld-panel" data-gs="judge-dimensions">
                  <div class="ld-panel__head">
                    <h2 class="ld-panel__title">{{ $t('gainos.leads.criteriaTitle') }}</h2>
                    <span v-if="summaryText" class="text-xs text-[var(--gs-fg-muted)]">
                      {{ summaryText }}
                    </span>
                  </div>
                  <div
                    v-if="dims.length > 0"
                    class="grid items-start gap-5 @min-[700px]:grid-cols-[minmax(0,1fr)_272px]"
                  >
                    <JudgeDimensions :dims="dims" />
                    <div v-if="radarDims.length > 0" class="lead-radar">
                      <p class="lead-radar__title">{{ $t('gainos.leads.radarTitle') }}</p>
                      <GsRadar
                        :ariaLabel="
                          summaryText
                            ? `${$t('gainos.leads.radarTitle')}：${summaryText}`
                            : $t('gainos.leads.radarTitle')
                        "
                        :dims="radarDims"
                      />
                      <p v-if="radarCanDrawPolygon" class="lead-radar__hint">
                        {{ $t('gainos.leads.radarHint') }}
                      </p>
                    </div>
                  </div>
                  <template v-else>
                    <p class="m-0 text-[13px] text-[var(--gs-fg-muted)]">
                      {{ $t('gainos.leads.criteriaNone') }}
                    </p>
                    <ul
                      v-if="fitReasonList.length > 0"
                      class="mt-3 grid gap-1.5 pl-4 text-[13px] text-[var(--gs-fg-muted)]"
                    >
                      <li v-for="(reason, index) in fitReasonList" :key="index">{{ reason }}</li>
                    </ul>
                  </template>
                </section>

                <!-- 证据与意向信号 -->
                <section class="ld-panel" data-gs="evidence">
                  <div class="ld-panel__head">
                    <h2 class="ld-panel__title">{{ $t('gainos.leads.evidenceTitle') }}</h2>
                  </div>
                  <ul v-if="evidenceItems.length > 0" class="m-0 grid list-none gap-2 p-0">
                    <li
                      v-for="(item, index) in evidenceItems"
                      :key="index"
                      class="flex flex-wrap items-baseline gap-2 text-[13px]"
                    >
                      <Tag :bordered="false" class="m-0">{{ evidenceLabel(item.field) }}</Tag>
                      <a
                        v-if="item.url"
                        class="break-all text-[var(--gs-accent-fg)]"
                        :href="item.url"
                        rel="noreferrer"
                        target="_blank"
                      >
                        {{ item.url }}
                      </a>
                      <span v-if="item.fetchedAt" class="text-xs tabular-nums text-[var(--gs-fg-subtle)]">
                        {{ formatDate(item.fetchedAt) }}
                      </span>
                    </li>
                  </ul>
                  <p v-else class="m-0 text-[13px] text-[var(--gs-fg-muted)]">
                    {{ $t('gainos.leads.evidenceEmpty') }}
                  </p>

                  <div class="ld-panel__sub">
                    <h3 class="m-0 text-[13px] font-semibold text-[var(--gs-fg)]">
                      {{ $t('gainos.leads.signalsTitle') }}
                    </h3>
                    <ul v-if="(pkg.signals ?? []).length > 0" class="m-0 mt-2 grid list-none gap-2 p-0">
                      <li
                        v-for="(signal, index) in pkg.signals"
                        :key="`sig-${index}`"
                        class="flex flex-wrap items-baseline gap-2 text-[13px]"
                      >
                        <Tag :bordered="false" class="m-0">{{ signal.type }}</Tag>
                        <a
                          v-if="signal.url"
                          class="break-all text-[var(--gs-accent-fg)]"
                          :href="signal.url"
                          rel="noreferrer"
                          target="_blank"
                        >
                          {{ signal.url }}
                        </a>
                        <span class="text-xs tabular-nums text-[var(--gs-fg-subtle)]">
                          {{ formatDateTime(signal.at) }}
                        </span>
                      </li>
                    </ul>
                    <p v-else class="m-0 mt-2 text-[13px] text-[var(--gs-fg-muted)]">
                      {{ $t('gainos.leads.noSignals') }}
                    </p>
                  </div>
                </section>

                <!-- 企业动态信号（GET /companies/:companyId/signals，无数据时简洁空态，接口报错静默降级） -->
                <section class="ld-panel" data-gs="company-signals">
                  <div class="ld-panel__head">
                    <h2 class="ld-panel__title">{{ $t('gainosUi2.leadDetail.companySignalsTitle') }}</h2>
                    <span v-if="companySignals.length > 0" class="text-xs tabular-nums text-[var(--gs-fg-muted)]">
                      {{ companySignals.length }}
                    </span>
                  </div>
                  <p v-if="companySignalsLoading && companySignals.length === 0" class="m-0 text-[13px] text-[var(--gs-fg-muted)]">
                    {{ $t('gainos.common.loading') }}
                  </p>
                  <ul v-else-if="companySignals.length > 0" class="m-0 grid list-none gap-2.5 p-0">
                    <li
                      v-for="item in companySignals"
                      :key="item.id"
                      class="grid gap-1 border-b border-[var(--gs-divider)] pb-2.5 last:border-b-0 last:pb-0"
                    >
                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex min-w-0 flex-wrap items-center gap-2">
                          <GsTag tone="info">{{ signalKindLabel(item) }}</GsTag>
                          <strong class="text-[13px] font-medium text-[var(--gs-fg)]">{{ item.title }}</strong>
                        </div>
                        <span v-if="item.observedAt" class="text-xs tabular-nums text-[var(--gs-fg-subtle)]">
                          {{ formatDateTime(item.observedAt) }}
                        </span>
                      </div>
                      <p v-if="item.excerpt" class="m-0 text-xs leading-relaxed text-[var(--gs-fg-muted)]">
                        {{ item.excerpt }}
                      </p>
                      <a
                        v-if="safePublicUrl(item.sourceUrl)"
                        class="justify-self-start text-xs text-[var(--gs-accent-fg)] hover:underline"
                        :href="safePublicUrl(item.sourceUrl)"
                        rel="noopener noreferrer"
                        target="_blank"
                      >
                        {{ $t('gainosUi2.leadDetail.signalSourceLink') }} ↗
                      </a>
                    </li>
                  </ul>
                  <p v-else class="m-0 text-[13px] text-[var(--gs-fg-muted)]">
                    {{ $t('gainosUi2.leadDetail.companySignalsEmpty') }}
                  </p>
                </section>

                <!-- 评分细分 + 技术详情 -->
                <section class="ld-panel" data-gs="score-detail">
                  <div class="ld-panel__head">
                    <h2 class="ld-panel__title">{{ $t('gainos.leads.scoresTitle') }}</h2>
                    <span v-if="totalScore !== null" class="text-sm font-semibold tabular-nums text-[var(--gs-accent-fg)]">
                      {{ totalScore }}
                    </span>
                  </div>
                  <div v-if="scoreRows.length > 0 || totalScore !== null" class="grid gap-2">
                    <div
                      v-for="row in scoreRows"
                      :key="row.dim"
                      class="grid grid-cols-[96px_1fr_40px] items-center gap-3"
                    >
                      <span class="text-xs text-[var(--gs-fg-muted)]">
                        {{ $t(`gainos.leads.dim.${row.dim}`) }}
                      </span>
                      <span class="h-1.5 overflow-hidden rounded-full bg-[var(--gs-surface-2)]">
                        <span
                          class="block h-full rounded-full bg-[var(--gs-accent-cta)]"
                          :style="{ width: `${Math.min(100, Math.max(0, row.value * 100))}%` }"
                        />
                      </span>
                      <span class="text-right text-xs tabular-nums text-[var(--gs-fg)]">
                        {{ Math.round(row.value * 100) }}
                      </span>
                    </div>
                  </div>
                  <p v-else class="m-0 text-[13px] text-[var(--gs-fg-muted)]">
                    {{ $t('gainos.leads.notScored') }}
                  </p>

                  <div
                    v-if="detailQualifyReasonBadges.length > 0"
                    class="mt-3 flex flex-wrap gap-1.5"
                    data-gs="detail-qualify-reasons"
                  >
                    <GsTag
                      v-for="badge in detailQualifyReasonBadges"
                      :key="badge.code"
                      :data-reason-code="badge.code"
                      :tone="badge.tone"
                    >
                      {{ badge.label }}
                    </GsTag>
                  </div>

                  <details v-if="judge.raw && isMachineAggregate(judge.raw)" class="lead-tech mt-3">
                    <summary>{{ $t('gainos.findBuyers.technicalDetails') }}</summary>
                    <dl class="lead-tech__grid">
                      <template v-if="judge.verdict">
                        <dt>{{ $t('gainos.leads.techVerdict') }}</dt>
                        <dd>{{ judge.verdict }}</dd>
                      </template>
                      <template v-if="judge.reasonCodes.length > 0">
                        <dt>{{ $t('gainos.leads.techReasonCodes') }}</dt>
                        <dd>{{ judge.reasonCodes.join(' · ') }}</dd>
                      </template>
                      <template v-if="judge.weightedNote">
                        <dt>{{ $t('gainos.leads.techWeighted') }}</dt>
                        <dd>{{ judge.weightedNote }}</dd>
                      </template>
                    </dl>
                    <pre class="lead-tech__raw">{{ judge.raw }}</pre>
                  </details>
                </section>
              </div>
            </TabPane>

            <TabPane v-if="!readOnly" key="people" :tab="$t('gainos.leads.tab.people')">
              <div class="grid gap-5">
                <CompanyReviewList v-if="!readOnly && !contactRestricted" :lead="pkg" :admin="isAdmin" @refresh="refreshContactChannels" />
                <DecisionMakerCard
                  v-if="canReadNamedContacts"
                  ref="decisionMakerRef"
                  :key="pkg.lead_id"
                  :company-id="pkg.company.canonical_company_id"
                  :lead="pkg"
                  hide-official-channels
                  @enrichment-state="onEnrichmentState"
                  @enrichment-updated="onEnrichmentUpdated"
                  @published-updated="refreshContactChannels"
                  @touch-recorded="refreshRecordedTouches"
                  @suppression-updated="onSuppressionUpdated"
                >
                  <template #company-overview="{ affiliated }">
                    <LeadContactCompany :affiliated="affiliated" :lead="pkg" />
                  </template>
                  <template #company-channel-jumps>
                    <div v-if="companyChannelGroups.length" class="flex flex-wrap items-center gap-1.5">
                      <span class="mr-1 text-xs text-[var(--gs-fg-muted)]">{{ $t('gainosContactOverview.publicChannels') }}</span>
                      <Button
                        v-for="group in companyChannelGroups"
                        :key="group.id"
                        :aria-controls="group.id"
                        :aria-label="$t('gainosContactOverview.publicChannelJump', { channel: group.label })"
                        shape="round"
                        @click="focusContactChannel(group.id)"
                      >
                        {{ group.label }}
                      </Button>
                    </div>
                  </template>
                  <template #company-channels="{ methods }">
                    <LeadCompanyChannels
                      :can-manage-suppression="isAdmin"
                      :methods="methods"
                      :groups="companyChannelGroups"
                      :legal-note="contactPathNote"
                      :restricted="contactRestricted"
                      @suppression-updated="onSuppressionUpdated"
                    />
                  </template>
                </DecisionMakerCard>

                <template v-else>
                  <GsCard padding="20px">
                    <LeadContactCompany :key="pkg.lead_id" :lead="pkg" />
                  </GsCard>
                  <Alert
                    v-if="accessLoaded && !isAdmin && !memberCanAccessDecisionMakers"
                    :description="$t('gainosContactOverview.member.unassignedDesc')"
                    :message="$t('gainosContactOverview.member.unassignedTitle')"
                    data-gs="member-lead-unassigned-notice"
                    show-icon
                    type="info"
                  />
                  <GsCard
                    v-else-if="!isAdmin && !contactRestricted"
                    data-gs="member-decision-makers"
                    padding="20px"
                  >
                      <div class="grid gap-4">
                        <header class="flex flex-wrap items-start justify-between gap-3">
                          <div class="grid gap-1">
                            <h3 class="m-0 text-base font-semibold">
                              {{ $t('gainosContactOverview.member.rolesTitle') }}
                            </h3>
                            <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
                              {{ $t('gainosContactOverview.member.rolesSubtitle') }}
                            </p>
                          </div>
                          <Space :size="8" wrap>
                            <Button
                              :loading="memberLookupBusy === 'reuse'"
                              :disabled="!memberLookupAllowed || Boolean(memberLookupBusy)"
                              data-gs="member-contact-lookup-btn"
                              size="small"
                              type="primary"
                              @click="submitMemberContactLookup(false)"
                            >
                              {{ $t('gainosContactOverview.member.lookupReuseBtn') }}
                            </Button>
                            <Button
                              :loading="memberLookupBusy === 'paid'"
                              :disabled="!memberLookupAllowed || Boolean(memberLookupBusy)"
                              data-gs="member-contact-lookup-paid-btn"
                              size="small"
                              @click="submitMemberContactLookup(true)"
                            >
                              {{ $t('gainosContactOverview.member.lookupRequestPaidBtn') }}
                            </Button>
                          </Space>
                        </header>

                        <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
                          {{ memberLookupAllowed ? $t('gainosContactOverview.member.lookupHint') : $t('gainosContactOverview.member.lookupUnavailable') }}
                        </p>

                        <Alert
                          v-if="memberLookupNotice"
                          :message="memberLookupNotice.text"
                          :type="memberLookupNotice.tone"
                          data-gs="member-lookup-notice"
                          show-icon
                        />
                        <Alert
                          v-if="memberLookupError"
                          :message="memberLookupError"
                          data-gs="member-lookup-error"
                          show-icon
                          type="error"
                        />

                        <p v-if="memberContactsLoading" class="m-0 text-sm text-[var(--gs-fg-muted)]">
                          {{ $t('gainos.common.loading') }}
                        </p>
                        <ul
                          v-else-if="memberContacts?.roles?.length"
                          class="m-0 grid list-none gap-2.5 p-0"
                          data-gs="member-public-roles-list"
                        >
                          <li
                            v-for="role in memberContacts.roles"
                            :key="role.id"
                            class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-3.5 py-2.5"
                            data-gs="member-public-role-item"
                          >
                            <div class="grid gap-0.5">
                              <strong class="text-sm font-medium text-[var(--gs-fg)]">
                                {{ role.title || role.department || $t('gainosContactOverview.member.roleFallback') }}
                              </strong>
                              <span v-if="role.department || role.seniority" class="text-xs text-[var(--gs-fg-muted)]">
                                {{ [role.department, role.seniority].filter(Boolean).join(' · ') }}
                              </span>
                            </div>
                            <GsTag :tone="role.hasVerifiedContactPoint ? 'info' : 'neutral'">
                              {{
                                role.hasVerifiedContactPoint
                                  ? $t('gainosContactOverview.member.verifiedChannelHint')
                                  : $t('gainosContactOverview.member.unverifiedChannelHint')
                              }}
                            </GsTag>
                          </li>
                        </ul>
                        <p v-else-if="memberLookupAllowed" class="m-0 text-sm text-[var(--gs-fg-muted)]">
                          {{ $t('gainosContactOverview.member.rolesEmpty') }}
                        </p>

                        <div
                          v-if="memberContacts?.sources?.length"
                          class="grid gap-1.5 border-t border-[var(--gs-divider)] pt-3"
                          data-gs="member-public-sources"
                        >
                          <p class="m-0 text-xs font-medium text-[var(--gs-fg-muted)]">
                            {{ $t('gainosContactOverview.member.sourcesTitle') }}
                          </p>
                          <ul class="m-0 grid list-none gap-1 p-0 text-xs">
                            <li
                              v-for="(src, idx) in memberContacts.sources.slice(0, 10)"
                              :key="`msrc-${idx}`"
                              class="flex flex-wrap items-center gap-2"
                            >
                              <a
                                :href="src.sourceUrl"
                                class="break-all text-[var(--gs-accent-fg)] hover:underline"
                                rel="noopener noreferrer"
                                target="_blank"
                              >
                                {{ src.sourceUrl }}
                              </a>
                              <span v-if="src.fetchedAt" class="text-[var(--gs-fg-subtle)]">
                                {{ formatDate(src.fetchedAt) }}
                              </span>
                            </li>
                          </ul>
                        </div>

                        <div
                          v-if="memberContacts?.lookupRequests?.length"
                          class="grid gap-1.5 border-t border-[var(--gs-divider)] pt-3"
                          data-gs="member-lookup-requests-list"
                        >
                          <p class="m-0 text-xs font-medium text-[var(--gs-fg-muted)]">
                            {{ $t('gainosContactOverview.member.lookupTitle') }}
                          </p>
                          <ul class="m-0 grid list-none gap-1.5 p-0 text-xs">
                            <li
                              v-for="reqItem in memberContacts.lookupRequests.slice(0, 5)"
                              :key="reqItem.id"
                              class="flex flex-wrap items-center justify-between gap-2 rounded border border-[var(--gs-border)] px-2.5 py-1.5"
                            >
                              <span>{{ formatDateTime(reqItem.createdAt) }}</span>
                              <GsTag
                                :tone="
                                  reqItem.status === 'EXECUTED'
                                    || reqItem.status === 'REUSED_EXISTING'
                                    || reqItem.status === 'VERIFIED_CLOSED'
                                    ? 'success'
                                    : reqItem.status === 'REJECTED'
                                      ? 'danger'
                                      : reqItem.status === 'EXECUTION_UNCERTAIN'
                                        ? 'warning'
                                        : 'info'
                                "
                              >
                                {{ memberLookupStatusLabel(reqItem.status) }}
                              </GsTag>
                            </li>
                          </ul>
                        </div>
                      </div>
                    </GsCard>

                  <LeadCompanyChannels
                    :can-manage-suppression="isAdmin"
                    :groups="companyChannelGroups"
                    :legal-note="contactPathNote"
                    :restricted="contactRestricted"
                    @suppression-updated="onSuppressionUpdated"
                  />
                  <p
                    v-if="!contactRestricted && pkg.published_number_summary && (pkg.published_number_summary.hotline_count || pkg.published_number_summary.unverified_count)"
                    class="m-0 text-sm text-[var(--gs-fg-muted)]" data-gs="published-number-summary"
                  >
                    {{ $t('gainosContactOverview.published.summary', { hotlines: pkg.published_number_summary.hotline_count, unverified: pkg.published_number_summary.unverified_count }) }}
                  </p>
                </template>
              </div>
            </TabPane>

            <TabPane v-if="!readOnly" key="draft" :tab="$t('gainos.leads.tab.draft')">
              <div class="grid gap-4">
                <GsCard data-gs="lead-draft-card">
                  <template #title>
                    <span class="inline-flex items-center gap-2">
                      <span>{{ $t('gainos.leads.outreachDraft') }}</span>
                      <GsTag v-if="draftIsPreview" data-gs="draft-preview-tag" tone="info">
                        {{ $t('gainos.leads.previewBadge') }}
                      </GsTag>
                      <GsTag v-else-if="draft?.version" tone="neutral">
                        v{{ draft.version }}
                      </GsTag>
                    </span>
                  </template>
                  <template #extra>
                    <Space :size="8" wrap>
                      <Button
                        v-if="canGenerateFormalDraft"
                        :loading="draftLoading"
                        :type="draftIsStale ? 'primary' : 'default'"
                        data-gs="draft-generate-btn"
                        size="small"
                        @click="generateDraft"
                      >
                        {{ draftIsStale ? $t('gainos.leads.draftRegenerateAction') : $t('gainos.leads.outreachDraft') }}
                      </Button>
                      <Button
                        v-else-if="canPreviewDraft"
                        :loading="draftLoading"
                        data-gs="draft-preview-btn"
                        size="small"
                        type="primary"
                        @click="previewDraft"
                      >
                        {{ $t('gainos.leads.draftPreviewAction') }}
                      </Button>
                    </Space>
                  </template>
                  <p class="m-0 text-xs text-[var(--gs-fg-subtle)]">
                    {{ $t('gainos.leads.outreachDraftDesc') }}
                  </p>
                  <Alert
                    v-if="draftIsPreview"
                    :description="$t('gainos.leads.draftPreviewBannerDesc')"
                    :message="$t('gainos.leads.previewNoSaveNoSend')"
                    class="mt-3"
                    data-gs="draft-preview-banner"
                    show-icon
                    type="info"
                  />
                  <Alert
                    v-if="draftIsStale"
                    :description="
                      draftStaleReasonLabels.length > 0
                        ? draftStaleReasonLabels.join('；')
                        : $t('gainos.leads.draftStaleDesc')
                    "
                    :message="$t('gainos.leads.draftStaleTitle')"
                    class="mt-3"
                    data-gs="draft-stale-banner"
                    show-icon
                    type="warning"
                  >
                    <template #action>
                      <Button
                        :loading="draftLoading"
                        data-gs="draft-regenerate-btn"
                        size="small"
                        type="primary"
                        @click="generateDraft"
                      >
                        {{ $t('gainos.leads.draftRegenerateAction') }}
                      </Button>
                    </template>
                  </Alert>
                  <Alert
                    v-if="draftTranslationPending"
                    :description="$t('gainos.leads.draftTranslationPendingDesc')"
                    :message="$t('gainos.leads.draftTranslationPendingTitle')"
                    class="mt-3"
                    data-gs="draft-translation-pending-banner"
                    show-icon
                    type="warning"
                  >
                    <template #action>
                      <Button
                        data-gs="draft-view-original-btn"
                        size="small"
                        @click="openDraftOriginal"
                      >
                        {{ $t('gainos.leads.draftViewOriginalAction') }}
                      </Button>
                    </template>
                  </Alert>
                  <ErrorNotice
                    v-if="draftError"
                    class="mt-3"
                    :next="draftError.next"
                    :title="draftError.title"
                  />
                  <template v-else-if="draftText">
                    <div
                      v-if="draftOriginalOpen && (draftOriginalSubject || draftOriginalBody)"
                      class="mt-3 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-3"
                      data-gs="draft-original-panel"
                    >
                      <div class="mb-2 flex items-center justify-between gap-2">
                        <strong class="text-xs font-semibold text-[var(--gs-fg)]">
                          {{ $t('gainos.leads.draftOriginalHeading') }}
                          <span v-if="draft?.language" class="ml-1 font-normal text-[var(--gs-fg-muted)]">
                            ({{ draft.language }})
                          </span>
                        </strong>
                        <Button
                          size="small"
                          type="link"
                          @click="draftOriginalOpen = false"
                        >
                          {{ $t('gainos.leads.collapse') }}
                        </Button>
                      </div>
                      <p v-if="draftOriginalSubject" class="mb-2 mt-0 text-xs font-medium text-[var(--gs-fg)]">
                        {{ draftOriginalSubject }}
                      </p>
                      <pre v-if="draftOriginalBody" class="lead-draft m-0">{{ draftOriginalBody }}</pre>
                    </div>
                    <template v-if="draftTranslationPending">
                      <p v-if="draftTranslationText" class="mb-0 mt-3 text-xs text-[var(--gs-fg-muted)]">
                        {{ draftTranslationText }}
                      </p>
                      <div v-if="!draftOriginalOpen && (draftOriginalSubject || draftOriginalBody)" class="mt-2">
                        <Button
                          data-gs="draft-view-original-inline-btn"
                          size="small"
                          @click="openDraftOriginal"
                        >
                          {{ $t('gainos.leads.draftViewOriginalAction') }}
                        </Button>
                      </div>
                    </template>
                    <template v-else>
                      <pre class="lead-draft">{{ draftText }}</pre>
                    </template>
                    <div class="mt-3 flex flex-wrap items-center gap-2">
                      <Button :disabled="draftIsStale || draftLoading" @click="copyDraft">
                        {{ copied ? $t('gainos.leads.copied') : $t('gainos.leads.copy') }}
                      </Button>
                      <Button
                        v-if="!draftTranslationPending && !draftOriginalOpen && (draftOriginalSubject || draftOriginalBody)"
                        data-gs="draft-view-original-btn"
                        @click="openDraftOriginal"
                      >
                        {{ $t('gainos.leads.draftViewOriginalAction') }}
                      </Button>
                    </div>
                  </template>
                  <div
                    v-else-if="!canGenerateFormalDraft"
                    class="mt-3 grid gap-2"
                  >
                    <p class="m-0 text-[13px] text-[var(--gs-fg-muted)]">
                      {{ $t('gainos.leads.outreachNeedsQualified') }}
                    </p>
                    <p v-if="canPreviewDraft" class="m-0 text-xs text-[var(--gs-fg-subtle)]">
                      {{ $t('gainos.leads.draftPreviewUnacceptedHint') }}
                    </p>
                  </div>
                  <p v-else class="mb-0 mt-3 text-[13px] text-[var(--gs-fg-muted)]">
                    {{ $t('gainos.leads.outreachEmpty') }}
                  </p>
                </GsCard>
              </div>
            </TabPane>

            <TabPane v-if="!readOnly" key="outcomes" :tab="$t('gainos.leads.tab.outcomes')">
              <GsCard v-if="showWhatsAppHistory || leadWhatsAppFailed" :title="$t('leadWhatsApp.history')" class="mb-4" data-gs="lead-whatsapp-history">
                <template #extra>
                  <Space wrap>
                    <Button size="small" :loading="leadWhatsAppLoading" @click="loadLeadWhatsAppHistory">
                      {{ $t('gainosB4.leadsDetail.outcomes.refresh') }}
                    </Button>
                    <LeadWhatsAppChat :key="leadId" :lead-id="leadId" @changed="loadLeadWhatsAppHistory" />
                  </Space>
                </template>
                <Alert v-if="leadWhatsAppFailed" show-icon type="warning" :message="$t('leadWhatsApp.readError')" />
                <p v-else-if="leadWhatsAppLoading" role="status">{{ $t('gainosB4.leadsDetail.outcomes.loading') }}</p>
                <template v-else-if="leadWhatsAppHistory.length">
                  <div v-for="entry in leadWhatsAppHistory" :key="entry.conversationId"
                    class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--gs-divider)] py-2">
                    <span>{{ contactLabel(entry) }} · {{ leadWhatsAppStatusLabel(entry.status) }}
                      <template v-if="entry.at"> · {{ formatDateTime(entry.at) }}</template>
                    </span>
                    <Button size="small" @click="router.push(`/inbox/${encodeURIComponent(entry.conversationId)}`)">
                      {{ $t('leadWhatsApp.openChat') }}
                    </Button>
                  </div>
                  <p class="mb-0 mt-2 text-xs text-[var(--gs-fg-muted)]">{{ $t('leadWhatsApp.historyContext') }}</p>
                </template>
                <p v-else class="mb-0 text-[var(--gs-fg-muted)]">{{ $t('leadWhatsApp.emptyHistory') }}</p>
              </GsCard>
              <GsCard
                :title="$t('gainosB4.leadsDetail.outcomes.timelineTitle')"
                data-gs="outcomes-timeline-card"
              >
                <template #extra>
                  <Space :size="8" wrap>
                    <Button :loading="outcomesLoading" size="small" @click="loadOutcomes(); loadLeadWhatsAppHistory()">
                      {{ $t('gainosB4.leadsDetail.outcomes.refresh') }}
                    </Button>
                    <Button size="small" @click="router.push('/opportunities')">
                      {{ $t('gainos.leads.outcomesQgos') }}
                    </Button>
                    <Button v-if="!GROWTH_PAGE_HIDDEN" size="small" :disabled="draftIsStale || draftLoading" @click="goOutreach">
                      {{ $t('gainos.leads.outcomesOutreach') }}
                    </Button>
                  </Space>
                </template>

                <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
                  {{ $t('gainosB4.leadsDetail.outcomes.timelineSubtitle') }} {{ $t('leadWhatsApp.recent') }}
                </p>

                <Alert
                  v-if="draftIsStale"
                  :message="draftStaleReasonLabels.join('；') || $t('gainos.leads.draftStaleDesc')"
                  class="mt-3"
                  type="warning"
                  show-icon
                >
                  <template #action>
                    <Button size="small" @click="tab = 'draft'">{{ $t('gainos.leads.draftRegenerateAction') }}</Button>
                  </template>
                </Alert>
                <Alert
                  v-if="outcomesPartialError || activityPartial"
                  :message="$t('gainosB4.leadsDetail.outcomes.partialNotice')"
                  class="mt-3"
                  data-gs="outcomes-partial-notice"
                  show-icon
                  type="warning"
                />

                <p v-if="outcomesLoading && !outcomesLoaded" class="mb-0 mt-4 text-[13px] text-[var(--gs-fg-muted)]">
                  {{ $t('gainosB4.leadsDetail.outcomes.loading') }}
                </p>

                <ol
                  v-else-if="outcomeTimeline.length > 0"
                  class="lead-timeline"
                  data-gs="outcomes-timeline"
                >
                  <li
                    v-for="entry in outcomeTimeline"
                    :key="entry.id"
                    class="lead-timeline__item"
                    data-gs="outcomes-timeline-item"
                  >
                    <div class="lead-timeline__head">
                      <GsTag :tone="entry.tone">{{ entry.typeLabel }}</GsTag>
                      <span v-if="entry.at" class="text-xs tabular-nums text-[var(--gs-fg-subtle)]">
                        {{ formatDateTime(entry.at) }}
                      </span>
                    </div>
                    <p class="lead-timeline__title">{{ entry.title }}</p>
                    <p v-if="entry.detail" class="lead-timeline__detail">{{ entry.detail }}</p>
                  </li>
                </ol>

                <p v-else class="mb-0 mt-4 text-[13px] text-[var(--gs-fg-muted)]">
                  {{ $t('gainosB4.leadsDetail.outcomes.empty') }}
                </p>
              </GsCard>
            </TabPane>
          </Tabs>

          <!-- 初次打开草稿或档案时加载，后续切换页签保留该线索的编辑状态（保留合规拦截提示与全成员可用）。 -->
          <T0OutreachPanel
            v-if="!readOnly && channelPackage && outreachOpenedFor === pkg.lead_id"
            ref="outreachPanel"
            v-show="outreachVisible"
            :key="pkg.lead_id"
            :draft="draftIsPreview || draftIsStale ? null : draft"
            :check-draft="currentDraft"
            :draft-stale="draftIsStale"
            :draft-busy="draftLoading"
            @show-draft="tab = 'draft'"
            :is-admin="isAdmin"
            :pkg="channelPackage"
            :review-package="pkg"
            :show-company-review="tab !== 'package'"
            :qualified-lead-id="selectedQualification"
            :suppression-version="suppressionVersion"
            @contact-reviewed="refreshContactChannels"
            @touches-updated="onTouchesUpdated"
          />
        </div>

        <!-- 右侧 32% Sticky 属性与决策侧栏（单层 1px 细线容器 + 内部细线分区，0 套娃） -->
        <aside v-show="tab !== 'people'" class="ld-inspector" data-gs="lead-detail-inspector">
          <!-- 顶部唯一主决策区 -->
          <section class="ld-insp__sec" data-gs="inspector-actions">
            <div class="ld-insp__sec-head">
              <h2 class="ld-insp__title">{{ $t('gainosUi2.leadDetail.decisionTitle') }}</h2>
              <span class="ld-status-pill">
                <span aria-hidden="true" class="ld-status-dot" :class="`is-${statusTone}`" />
                <span>{{ statusLabel(status) }}</span>
              </span>
            </div>

            <div v-if="canDecide" class="ld-insp__cta-row">
              <Button
                class="flex-1"
                :disabled="sanctionBlocked"
                :title="sanctionBlocked ? $t('gainos.leads.sanctionsAdminHint') : undefined"
                type="primary"
                @click="openDecision('accept')"
              >
                {{ $t('gainos.leads.cardAccept') }}
              </Button>
              <Button class="flex-1" danger @click="openDecision('reject')">
                {{ $t('gainos.leads.cardReject') }}
              </Button>
            </div>
            <div v-else-if="legacy && status === 'QUALIFIED'" class="ld-insp__cta-row">
              <Button class="flex-1" type="primary" @click="promoteOpen = true">
                {{ $t('gainos.leads.promoteQgo') }}
              </Button>
            </div>
            <div v-if="!readOnly && pkg.lead_id === leadId" class="mt-3">
              <PurchasePanel :key="leadId" :lead-id="leadId" :initially-open="route.query.purchases === '1'" @legacy="legacy = $event" />
            </div>
            <DeliverySelector
              v-if="ACCEPTED_LEAD_STATUSES.has(status) && pkg.lead_id === leadId"
              :key="pkg.lead_id"
              :lead-id="pkg.lead_id"
              :refresh-key="[pkg.qualifiedProjection?.applied, pkg.qualifiedProjection?.contactRefreshRevision, suppressionVersion].join('/')"
              class="mt-3"
              @delivery="selectedQualification = $event"
            />

            <!-- 制裁合规状态 -->
            <div
              class="ld-sanctions"
              :class="{ 'is-warn': sanctionBlocked }"
              data-gs="sanctions"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-medium text-[var(--gs-fg-muted)]">
                  {{ $t('gainos.leads.sanctionsTitle') }}
                </span>
                <span
                  class="text-xs font-medium"
                  :class="sanctionBlocked ? 'text-[var(--gs-warn-fg)]' : 'text-[var(--gs-fg)]'"
                >
                  {{ sanctionLabel(pkg.sanctions?.status) }}
                </span>
              </div>
              <p
                v-if="pkg.sanctions?.screened_at"
                class="m-0 text-[11.5px] tabular-nums text-[var(--gs-fg-subtle)]"
              >
                {{ formatDateTime(pkg.sanctions.screened_at) }}
              </p>
              <div v-if="isAdmin && sanctionBlocked" class="mt-1 flex flex-wrap gap-2">
                <Button
                  v-if="pkg.sanctions?.status !== 'confirmed_true_hit'"
                  :loading="sanctionsBusy"
                  size="small"
                  @click="reviewSanctions('cleared_false_positive')"
                >
                  {{ $t('gainos.leads.sanctionsClear') }}
                </Button>
                <Button
                  v-if="pkg.sanctions?.status !== 'confirmed_true_hit'"
                  danger
                  :loading="sanctionsBusy"
                  size="small"
                  @click="reviewSanctions('confirmed_true_hit')"
                >
                  {{ $t('gainos.leads.sanctionsConfirm') }}
                </Button>
              </div>
              <ErrorNotice
                v-if="sanctionsError"
                class="mt-2"
                :next="sanctionsError.next"
                :title="sanctionsError.title"
              />
            </div>
          </section>

          <!-- 公司基础属性表（GsKeyValue） -->
          <section class="ld-insp__sec" data-gs="company-profile">
            <h2 class="ld-insp__title">{{ $t('gainosUi2.leadDetail.propertiesTitle') }}</h2>
            <GsKeyValue
              :items="inspectorProperties"
              data-gs="inspector-properties"
              layout="compact"
              @copy="onPropertyCopy"
            />
            <div
              v-if="pkg?.registryReference?.items.length"
              class="grid gap-2 border-t border-[var(--gs-divider)] pt-2.5 text-xs"
              data-gs="registry-reference"
            >
              <p class="m-0 font-medium">{{ $t('gainosUi2.leadDetail.registryReference.title') }}</p>
              <p class="m-0" :class="pkg.registryReference.status === 'conflict' ? 'font-medium text-amber-700 dark:text-amber-400' : 'text-[var(--gs-fg-muted)]'">
                {{ $t(`gainosUi2.leadDetail.registryReference.${pkg.registryReference.status}`) }}
              </p>
              <div
                v-for="entry in pkg.registryReference.items"
                :key="entry.scheme + ':' + entry.number"
                class="grid gap-1 break-words"
              >
                <span>{{ entry.name }} · {{ entry.country }}<template v-if="entry.city"> · {{ entry.city }}</template></span>
                <a v-if="safePublicUrl(entry.source)" :href="safePublicUrl(entry.source)" target="_blank" rel="noopener noreferrer" class="text-[var(--gs-accent-fg)] hover:underline">
                  {{ registryLabels[entry.scheme] }} · {{ entry.number }} ↗
                </a>
                <details class="text-[var(--gs-fg-muted)]">
                  <summary class="cursor-pointer">{{ $t('gainosUi2.leadDetail.registryReference.source') }} · {{ entry.snapshot }}</summary>
                  {{ entry.attribution }}
                </details>
              </div>
              <span v-if="pkg.registryReference.truncated">{{ $t('gainosUi2.leadDetail.registryReference.limited') }}</span>
            </div>
            <div
              v-if="verifiedLegalLinks.length > 0 || overviewLegalUrls.length > 0"
              class="grid gap-1.5 border-t border-[var(--gs-divider)] pt-2.5"
              data-gs="company-legal-links"
            >
              <p class="m-0 text-[11.5px] font-medium text-[var(--gs-fg-muted)]">
                {{ $t('gainosUi2.leadDetail.legalLinksTitle') }}
              </p>
              <div class="flex flex-wrap gap-1.5">
                <template v-for="link in verifiedLegalLinks" :key="link.id">
                  <a
                    v-if="link.url"
                    class="inline-flex items-center gap-1 rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface-3)] px-2 py-0.5 text-xs font-medium text-[var(--gs-accent-fg)] no-underline hover:underline"
                    :href="link.url"
                    rel="noopener noreferrer"
                    target="_blank"
                    :title="link.confidencePct !== null ? $t('gainosUi2.leadDetail.legalLinkConfidence', { percent: link.confidencePct }) : link.name"
                  >
                    <span>{{ link.schemeLabel }}</span>
                    <span>·</span>
                    <span>{{ link.value }}</span>
                    <span aria-hidden="true">↗</span>
                  </a>
                  <Tag
                    v-else
                    :bordered="false"
                    class="m-0 text-xs"
                    :title="link.confidencePct !== null ? $t('gainosUi2.leadDetail.legalLinkConfidence', { percent: link.confidencePct }) : link.name"
                  >
                    {{ link.schemeLabel }} · {{ link.value }}<template v-if="link.country"> ({{ link.country }})</template>
                  </Tag>
                </template>
                <a
                  v-for="item in overviewLegalUrls"
                  :key="item.id"
                  class="inline-flex items-center gap-1 rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface-3)] px-2 py-0.5 text-xs font-medium text-[var(--gs-accent-fg)] no-underline hover:underline"
                  :href="item.url"
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <span>{{ item.label }}</span>
                  <span aria-hidden="true">↗</span>
                </a>
              </div>
            </div>
          </section>

          <!-- 全空间成员与管理员可见的公司公开渠道摘要（S-154，不因分配收窄） -->
          <section v-if="!readOnly" class="ld-insp__sec" data-gs="contact-paths">
            <h2 class="ld-insp__title">{{ $t(pkg.qualifiedDelivery ? 'gainos.leads.deliveredChannels' : 'gainosUi2.leadDetail.publicChannelsTitle') }}</h2>
            <div v-if="hasAnyContactPath" class="grid gap-2.5">
              <div v-if="companyEmails.length > 0" class="grid gap-1">
                <p class="m-0 text-[11.5px] font-medium text-[var(--gs-fg-muted)]">
                  {{ $t('gainos.leads.channelEmailsTitle') }}
                </p>
                <p
                  v-for="(item, index) in companyEmails.slice(0, 3)"
                  :key="`insp-em-${index}`"
                  class="m-0 flex flex-wrap items-center gap-1.5 text-[12.5px]"
                >
                  <a
                    v-if="item.href && !item.suppression?.suppressed"
                    class="break-all text-[var(--gs-accent-fg)]"
                    :href="item.href"
                  >
                    {{ item.value }}
                  </a>
                  <span v-else class="break-all text-[var(--gs-fg-muted)]">
                    {{ item.value }}
                  </span>
                  <ChannelSuppressionBadge
                    v-if="item.suppression?.suppressed"
                    :status="item.suppression"
                    compact
                  />
                </p>
              </div>

              <div v-if="companyPhones.length > 0" class="grid gap-1">
                <p class="m-0 text-[11.5px] font-medium text-[var(--gs-fg-muted)]">
                  {{ $t('gainos.leads.channelPhonesTitle') }}
                </p>
                <p
                  v-for="(item, index) in companyPhones.slice(0, 2)"
                  :key="`insp-ph-${index}`"
                  class="m-0 flex flex-wrap items-center gap-1.5 text-[12.5px]"
                >
                  <a v-if="item.href && !item.suppression?.suppressed" class="text-[var(--gs-fg)]" :href="item.href">
                    {{ item.value }}
                  </a>
                  <span v-else class="text-[var(--gs-fg-muted)]">{{ item.value }}</span>
                  <ChannelSuppressionBadge
                    v-if="item.suppression?.suppressed"
                    :status="item.suppression"
                    compact
                  />
                </p>
              </div>

              <div v-if="companySocials.length > 0" class="flex flex-wrap gap-1.5">
                <template v-for="(social, index) in companySocials" :key="`insp-soc-${index}`">
                  <span
                    v-if="social.suppression?.suppressed"
                    class="inline-flex items-center gap-1 rounded-md border border-[var(--gs-border)] px-2 py-0.5 text-xs text-[var(--gs-fg-muted)]"
                  >
                    <span>{{ social.label }}</span>
                    <ChannelSuppressionBadge :status="social.suppression" compact />
                  </span>
                  <a
                    v-else
                    class="inline-flex items-center rounded-md bg-[var(--gs-accent-soft)] px-2 py-0.5 text-xs font-medium text-[var(--gs-accent-fg)] no-underline hover:underline"
                    :href="social.url"
                    rel="noreferrer"
                    target="_blank"
                    :title="social.url"
                  >
                    {{ social.label }}
                  </a>
                </template>
              </div>

              <div v-if="contactPaths.length > 0" class="grid gap-1">
                <p class="m-0 text-[11.5px] font-medium text-[var(--gs-fg-muted)]">
                  {{ $t('gainos.leads.channelFormsTitle') }}
                </p>
                <a
                  v-for="(point, index) in contactPaths.slice(0, 2)"
                  :key="`insp-path-${index}`"
                  class="break-all text-[12.5px] text-[var(--gs-accent-fg)]"
                  :href="point.url"
                  rel="noreferrer"
                  target="_blank"
                >
                  {{ point.url }}
                </a>
              </div>
            </div>
            <p v-else class="m-0 text-[12.5px] text-[var(--gs-fg-muted)]">
              {{ $t('gainos.leads.noContactPath') }}
            </p>
            <p
              v-if="pkg.suggested_contact_path"
              class="m-0 text-[11.5px] text-[var(--gs-fg-subtle)]"
            >
              {{ contactPathNote }}
            </p>
          </section>

          <!-- 具名决策人快捷预览（严格 isAdmin 门控，member 0 请求） -->
          <section v-if="!readOnly" class="ld-insp__sec" data-gs="inspector-decision-makers">
            <div class="ld-insp__sec-head">
              <h2 class="ld-insp__title">
                {{ $t('gainosUi2.leadDetail.decisionMakersPreviewTitle') }}
              </h2>
              <Button
                v-if="isAdmin"
                size="small"
                type="link"
                class="!h-auto !p-0 text-xs"
                @click="selectTab('people')"
              >
                {{ $t('gainosUi2.leadDetail.decisionMakersViewAll') }}
              </Button>
            </div>
            <template v-if="isAdmin">
              <p v-if="inspectorContactsLoading" class="m-0 text-xs text-[var(--gs-fg-muted)]">
                {{ $t('gainos.common.loading') }}
              </p>
              <ul v-else-if="inspectorContactPreview.length > 0" class="ld-dm-list">
                <li
                  v-for="person in inspectorContactPreview"
                  :key="person.id"
                  class="ld-dm-item"
                >
                  <div class="ld-dm-item__top">
                    <div class="ld-dm-item__name-group">
                      <span class="ld-dm-item__name">{{ person.name }}</span>
                      <GsTag
                        v-if="person.nameDerivedPendingReview"
                        :title="$t('gainos.contacts.derivedNamePendingHint')"
                        data-gs="inspector-derived-name-tag"
                        tone="warning"
                      >
                        {{ $t('gainos.contacts.derivedNamePendingTag') }}
                      </GsTag>
                      <ChannelSuppressionBadge
                        v-if="person.suppression?.suppressed"
                        :status="person.suppression"
                        compact
                      />
                    </div>
                    <span v-if="person.hasVerified" class="ld-dm-verified">
                      {{ $t('gainosUi2.leads.verifiedEmailShort', { count: 1 }) }}
                    </span>
                  </div>
                  <p v-if="person.title" class="ld-dm-item__meta">{{ person.title }}</p>
                  <div v-if="person.email" class="flex items-center justify-between gap-2">
                    <p class="ld-dm-item__email">{{ person.email }}</p>
                    <Button
                      v-if="isAdmin && person.verifiablePoint"
                      :loading="verifyingPointId === person.verifiablePoint.id"
                      class="!h-auto !p-0 text-xs"
                      data-gs="inspector-verify-email"
                      size="small"
                      type="link"
                      @click="quickVerifyInspectorEmail(person.verifiablePoint)"
                    >
                      {{ $t('gainosUi2.leadDetail.verifyEmailBtn') }}
                    </Button>
                  </div>
                </li>
              </ul>
              <p v-else class="m-0 text-xs text-[var(--gs-fg-muted)]">
                {{ $t('gainosUi2.leadDetail.decisionMakersEmpty') }}
              </p>
            </template>
            <p v-else-if="accessLoaded" class="m-0 text-xs text-[var(--gs-fg-muted)]">
              {{ $t('gainosUi2.leadDetail.decisionMakersAdminOnlyShort') }}
            </p>
          </section>
        </aside>
      </div>
    </AsyncSection>

    <!-- 接受/拒绝 -->
    <Modal
      v-model:open="decisionOpen"
      :title="decisionTitle"
      :width="560"
      data-gs="decision-modal"
    >
      <p class="mt-0 text-[13px] text-[var(--gs-fg-muted)]">{{ decisionDesc }}</p>
      <ErrorNotice
        v-if="actionError"
        class="mb-3"
        :next="actionError.next"
        :title="actionError.title"
      />
      <div class="grid gap-3">
        <label class="grid gap-1.5 text-xs font-medium text-[var(--gs-fg-2)]">
          <span>{{ $t('gainos.leads.reasonCode') }}<em v-if="decision === 'reject'"> *</em></span>
          <GsSelect
            v-model="reasonCode"
            :ariaLabel="$t('gainos.leads.reasonCode')"
            :options="reasonOptions.map((option) => ({ label: option.label, value: option.code }))"
            :placeholder="decision === 'reject' ? $t('gainos.leads.reasonSelect') : $t('gainos.leads.reasonOptional')"
            allow-clear
          />
        </label>
        <label class="grid gap-1.5 text-xs font-medium text-[var(--gs-fg-2)]">
          <span>{{ $t('gainos.leads.reasonNote') }}</span>
          <Input.TextArea
            v-model:value="reasonNote"
            :maxlength="500"
            :placeholder="$t('gainos.leads.reasonPlaceholder')"
            :rows="2"
          />
        </label>
      </div>
      <template #footer>
        <Space :size="8">
          <Button @click="decision = null">{{ $t('gainos.common.cancel') }}</Button>
          <Button
            :danger="decision === 'reject'"
            :loading="submitting"
            :disabled="decision === 'reject' && !reasonCode"
            type="primary"
            @click="submitDecision"
          >
            {{ decisionOkText }}
          </Button>
        </Space>
      </template>
    </Modal>

    <!-- 提升为商机 -->
    <Modal
      v-model:open="promoteOpen"
      :confirm-loading="promoteBusy"
      :ok-button-props="{ disabled: promoteBusy || !promoteNextStep.trim() }"
      :ok-text="$t('gainos.leads.promoteSubmit')"
      :title="$t('gainos.leads.promoteTitle')"
      :width="680"
      data-gs="promote-modal"
      @ok="submitPromote"
    >
      <ErrorNotice
        v-if="promoteError"
        class="mb-3"
        :next="promoteError.next"
        :title="promoteError.title"
      />
      <div class="grid gap-3">
        <div class="grid gap-2">
          <span class="text-xs font-medium text-[var(--gs-fg-2)]">
            {{ $t('gainos.leads.promoteEvidence') }}
          </span>
          <div
            v-for="(row, index) in promoteEvidence"
            :key="index"
            class="flex flex-wrap items-center gap-2"
          >
            <GsSelect
              v-model="row.type"
              :ariaLabel="$t('gainos.leads.promoteEvidenceType')"
              :options="[
                'customer_reply',
                'purchase_page',
                'tender_hit',
                'customs_signal',
                'other',
              ].map((type) => ({ label: $t(`gainos.leads.evidenceType.${type}`), value: type }))"
              class="w-[150px]"
            />
            <Input
              v-model:value="row.url"
              :placeholder="$t('gainos.leads.promoteUrlHint')"
              class="min-w-[200px] flex-1"
              type="url"
            />
            <Input
              v-model:value="row.support"
              :maxlength="500"
              :placeholder="$t('gainos.leads.promoteSupportHint')"
              class="min-w-[200px] flex-1"
            />
            <Button
              :disabled="promoteEvidence.length <= 1"
              @click="removeEvidenceRow(index)"
            >
              ×
            </Button>
          </div>
          <Button class="justify-self-start" type="dashed" @click="addEvidenceRow">
            {{ $t('gainos.leads.addEvidence') }}
          </Button>
        </div>
        <label class="grid gap-1.5 text-xs font-medium text-[var(--gs-fg-2)]">
          <span>{{ $t('gainos.leads.promoteNextStep') }}</span>
          <Input.TextArea
            v-model:value="promoteNextStep"
            :maxlength="500"
            :placeholder="$t('gainos.leads.promoteNextStepHint')"
            :rows="2"
          />
        </label>
      </div>
    </Modal>
  </div>
</template>

<style scoped>
.ld-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.ld-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--gs-fg);
  font-size: 12.5px;
  font-weight: 500;
}

.ld-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: var(--gs-fg-muted);
  flex: none;
}

.ld-status-dot.is-success {
  background: var(--gs-success);
}

.ld-status-dot.is-warning {
  background: var(--gs-warn);
}

.ld-status-dot.is-danger {
  background: var(--gs-danger);
}

/* Attio 经典 68:32 双栏对象页（容器宽度 ≥ 960px 时并排，窄屏优雅单栏堆叠） */
.ld-split {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}

@container (min-width: 960px) {
  .ld-split {
    grid-template-columns: minmax(0, 68fr) minmax(290px, 32fr);
  }
  .ld-inspector {
    position: sticky;
    top: 16px;
  }
}

.ld-split--people {
  grid-template-columns: minmax(0, 1fr);
}

.ld-main {
  display: grid;
  gap: 14px;
  min-width: 0;
}

.ld-summary {
  display: grid;
  gap: 8px;
  padding: 16px 18px;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface);
}

.ld-summary__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.ld-summary__score-group {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
}

.ld-summary__score {
  color: var(--gs-fg);
  font-size: 26px;
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}

.ld-summary__reason {
  margin: 0;
  color: var(--gs-fg-2);
  font-size: 13px;
  line-height: 1.65;
}

.ld-tabs :deep(.ant-tabs-nav) {
  margin-bottom: 14px;
}

.ld-panel {
  display: grid;
  gap: 12px;
  padding: 18px 20px;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface);
}

.ld-panel__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.ld-panel__title {
  margin: 0;
  color: var(--gs-fg);
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
}

.ld-panel__sub {
  margin-top: 6px;
  padding-top: 14px;
  border-top: 1px solid var(--gs-divider);
}

/* 右侧 32% Sticky 属性与决策侧栏 */
.ld-inspector {
  display: grid;
  min-width: 0;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface);
}

.ld-insp__sec {
  display: grid;
  gap: 10px;
  padding: 16px 18px;
  border-bottom: 1px solid var(--gs-divider);
}

.ld-insp__sec:last-child {
  border-bottom: 0;
}

.ld-insp__sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ld-insp__title {
  margin: 0;
  color: var(--gs-fg);
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
}

.ld-insp__cta-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ld-sanctions {
  display: grid;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface-3);
}

.ld-dm-list {
  display: grid;
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ld-dm-item {
  display: grid;
  gap: 2px;
  padding-top: 8px;
  border-top: 1px solid var(--gs-divider);
}

.ld-dm-item:first-child {
  padding-top: 0;
  border-top: 0;
}

.ld-dm-item__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.ld-dm-item__name-group {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.ld-dm-item__name {
  color: var(--gs-fg);
  font-size: 13px;
  font-weight: 500;
}

.ld-dm-verified {
  padding: 0 6px;
  border-radius: 4px;
  background: var(--gs-success-bg);
  color: var(--gs-success-fg);
  font-size: 11px;
  font-weight: 500;
  line-height: 17px;
}

.ld-dm-item__meta {
  margin: 0;
  color: var(--gs-fg-muted);
  font-size: 12px;
}

.ld-dm-item__email {
  margin: 0;
  color: var(--gs-accent-fg);
  font-family: var(--gs-font-mono);
  font-size: 11.5px;
  word-break: break-all;
}

.lead-grade {
  padding: 0 8px;
  border-radius: 6px;
  font-size: 11.5px;
  line-height: 20px;
  font-weight: 500;
}
.lead-grade--high {
  background: var(--gs-success-bg);
  color: var(--gs-success-fg);
}
.lead-grade--medium {
  background: var(--gs-accent-soft);
  color: var(--gs-accent-fg);
}
.lead-grade--low {
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
}
.lead-grade--none {
  background: var(--gs-surface-2);
  color: var(--gs-fg-subtle);
}
.lead-radar {
  padding: 12px 14px 10px;
  border: 1px solid var(--gs-divider);
  border-radius: 10px;
  background: var(--gs-surface-3);
}
.lead-radar__title {
  margin: 0 0 4px;
  color: var(--gs-fg-muted);
  font-size: 12px;
  font-weight: 500;
}
.lead-radar__hint {
  margin: 4px 0 0;
  color: var(--gs-fg-muted);
  font-size: 11px;
  text-align: center;
}
.lead-tech {
  color: var(--gs-fg-subtle);
  font-size: 12px;
}
.lead-tech summary {
  cursor: pointer;
}
.lead-tech__grid {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 4px 12px;
  margin: 8px 0 0;
}
.lead-tech__grid dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.lead-tech__raw {
  max-height: 220px;
  overflow: auto;
  margin: 8px 0 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
  font-size: 11.5px;
  white-space: pre-wrap;
  word-break: break-word;
}
.lead-draft {
  margin: 12px 0 0;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--gs-surface-2);
  font-size: 12.5px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 420px;
  overflow: auto;
}
.is-warn {
  border-color: var(--gs-warn);
  background: var(--gs-warn-bg);
}
.lead-timeline {
  display: grid;
  gap: 10px;
  margin: 14px 0 0;
  padding: 0;
  list-style: none;
}
.lead-timeline__item {
  display: grid;
  gap: 4px;
  padding: 10px 14px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface-3);
}
.lead-timeline__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.lead-timeline__title {
  margin: 2px 0 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--gs-fg);
}
.lead-timeline__detail {
  margin: 0;
  font-size: 12px;
  color: var(--gs-fg-muted);
}
</style>
