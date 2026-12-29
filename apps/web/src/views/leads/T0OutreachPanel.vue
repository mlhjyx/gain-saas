<script lang="ts" setup>
import { copyText as copyToClipboard } from '#/utils/clipboard';
import ContactReview from './contact-review.vue';
import { pendingImagePoint } from '#/api/gainos';
import CompanyReviewList from './company-review-list.vue';
import LeadWhatsAppChat from './LeadWhatsAppChat.vue';
/**
 * T0 四通道轻外联工作台（Phase 1）：
 * 无需配置企业发信邮箱，直接基于公司官方渠道与联系人发起 4 条合规轻触达动作：
 * 1) 本地邮箱客户端预填（mailto:）；
 * 2) 领英 Co-Pilot（直达主页/搜索 + 一键复制 ≤300 字破冰话术）；
 * 3) 合规 WhatsApp（wa.me，仅温热白名单市场 + 有效号码 + 非禁联时开放）；
 * 4) 官网联系表单直达 + 一键复制正文；
 * 并提供轻量触达留痕（服务端脱敏落库，已跟进线索同步回写结果）。
 */
import type {
  CanonicalContact,
  ChannelSuppressionStatus,
  CompanyPublishedNumber,
  LeadPackage,
  T0CheckResult,
  T0TouchRecord,
} from '#/api/gainos';
import type {
  PublishedNumberAction,
  PublishedNumberActionVerdict,
  SignalIcebreakerSuggestion,
  T0EvaluationResult,
  T0ChannelKey,
} from '@gain-saas/shared';

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import {
  buildLinkedInIcebreaker,
  buildWhatsappHref,
  companyPhoneNumber,
  evaluateT0Channels,
  formatDateTime,
  insertIcebreakerIntoBody,
  isSafeLinkedinUrl,
  normalizeCountryCode,
  normalizeIcebreakerSuggestions,
  replaceDerivedNameGreeting,
  WARM_MANUAL_WHATSAPP_COUNTRIES,
  whatsappContactKey,
  whatsappRestrictionKey,
} from '@gain-saas/shared';
import { preferences } from '@vben/preferences';
import { useUserStore } from '@vben/stores';
import { Alert, Button, Input, Space, Tag } from 'ant-design-vue';

import ChannelSuppressionBadge from '#/components/gainos/channel-suppression-badge.vue';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsSelect from '#/components/gainos/ui/gs-select.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { failureText, gainosApi } from '#/api/gainos';
import { channelsApi, type VerifiedInboundWhatsappResult } from '#/api/channels';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import { suppressionReasonLabel } from '#/utils/suppression';

import {
  canCreateInternalDraftLead,
  CONFIRMED_RECOMMENDED_STATUSES,
  outreachRoute,
  saveOutreachComposeHandoff,
  verifyConfirmedRecommendedLead,
} from './draft-handoff';
import NumberReceiptRetry from './number-receipt-retry.vue';
import {
  checkPublishedNumberAction,
  pendingNumberReceipt,
  performPublishedNumberAction,
  publishedNumberActionAvailable,
  publishedNumberActionReason,
  t0TouchChannelLabel as channelLabel,
} from './published-number-actions';
import type { DeliveredCompanyPackage } from './public-contact-paths';
import { canDialCompanyPhone, contactPhoneHref, companyContactPaths, companyPublicProfiles, hasPublicContactAccess } from './public-contact-paths';

defineOptions({ name: 'T0OutreachPanel' });

const props = defineProps<{
  draft?: Record<string, unknown> | null;
  draftStale: boolean;
  draftBusy: boolean;
  checkDraft: (checkPanel: true) => Promise<boolean>;
  isAdmin?: boolean;
  pkg: DeliveredCompanyPackage;
  reviewPackage: LeadPackage;
  qualifiedLeadId?: string;
  suppressionVersion?: number;
  showCompanyReview?: boolean;
}>();

const router = useRouter();
const userStore = useUserStore();
const CONFIRMED_LEAD_STATUSES = new Set<string>(CONFIRMED_RECOMMENDED_STATUSES);
const verifiedRecommendedQueue = ref<boolean>(false);
const verifyingLeadQueue = ref<boolean>(true);
let queueVerifySeq = 0;

const emit = defineEmits<{
  'contact-reviewed': [];
  'show-draft': [];
  'touches-updated': [touches: T0TouchRecord[]];
}>();

interface TargetOption {
  contactName: string;
  contactPointId: string | null;
  contactRef: string;
  disabled: boolean;
  email: string;
  emailSuppression: ChannelSuppressionStatus | null;
  key: string;
  label: string;
  linkedinUrl: string;
  nameDerivedPendingReview: boolean;
  phone: string;
  needsEmailReview?: boolean;
  publishedNumber?: CompanyPublishedNumber;
  phoneSuppression: ChannelSuppressionStatus | null;
  recipientKind: 'contact' | 'company_channel';
  whatsappSuppression: ChannelSuppressionStatus | null;
  whatsappUrl: string;
}

const namedContacts = ref<CanonicalContact[]>([]);
const publishedNumbers = ref<CompanyPublishedNumber[]>([]);
const publishedCheck = ref<PublishedNumberActionVerdict | null>(null);
const contactingPublishedNumber = ref(false);
const contactsLoading = ref(false);
let contactLoadSeq = 0;
let touchesLoadSeq = 0;
const selectedTargetKey = ref('');
const subject = ref('');
const body = ref('');
const icebreaker = ref('');
const copyDirty = ref(false);
const checkingDraft = ref(false);
const draftIssue = ref(false);
const needsRefresh = ref(false);
const copyBlocked = computed(() => props.draftStale || props.draftBusy || checkingDraft.value || needsRefresh.value);
watch(() => props.draft, (next, previous) => {
  if (copyDirty.value && previous && next !== previous) needsRefresh.value = true;
  whatsappFallbackHref.value = null;
});
function replaceCopy() {
  copyDirty.value = false;
  needsRefresh.value = false;
  draftIssue.value = false;
  hydrateCopy(true);
}
async function checkCopy() {
  if (interactionBlocked.value || copyBlocked.value) return false;
  checkingDraft.value = true;
  const seq = complianceCheckSeq;
  const content = [subject.value, body.value, icebreaker.value];
  try {
    const valid = await props.checkDraft(true);
    if (!mountedReady.value || seq !== complianceCheckSeq || interactionBlocked.value) return false;
    draftIssue.value = !valid;
    return valid && !props.draftStale && !needsRefresh.value &&
      content.every((part, i) => part === [subject.value, body.value, icebreaker.value][i]);
  } finally {
    checkingDraft.value = false;
  }
}

const serverCheck = ref<T0CheckResult | null>(null);
const checking = ref(true);
let complianceCheckSeq = 0;
/** S-114：非 13 个温热国家时，核实当前空间是否存在与选中号码一致的已核实来询 WhatsApp 原会话。 */
const EMPTY_VERIFIED_INBOUND: VerifiedInboundWhatsappResult = {
  verified: false,
  phoneMatched: false,
  conversationId: null,
  inboundPhoneDigits: null,
  inboundPhoneMasked: null,
  lastInboundAt: null,
  mismatchReason: null,
};
const verifiedInboundWhatsapp = ref<VerifiedInboundWhatsappResult>({ ...EMPTY_VERIFIED_INBOUND });
const mountedReady = ref(false);

const touches = ref<T0TouchRecord[]>([]);
const touchesLoading = ref(false);
const touchChannel = ref<T0ChannelKey>('mailto');
const touchOutcome = ref<'OPENED' | 'REPLIED' | 'SENT'>('SENT');
const touchNote = ref('');
const recordingTouch = ref(false);
const whatsappError = ref<string | null>(null);
const whatsappFallbackHref = ref<string | null>(null);

const companyName = computed(() => props.pkg.company.name || '');
const countryCode = computed(() => props.pkg.company.country ?? '');
const signalIcebreakers = computed<SignalIcebreakerSuggestion[]>(() =>
  normalizeIcebreakerSuggestions(props.pkg),
);
const signalLang = ref<'en' | 'zh'>(String(preferences.app.locale || '').startsWith('zh') ? 'zh' : 'en');

function signalTypeLabel(signalType: string): string {
  const key = `gainos.leads.signalIcebreaker.type.${signalType}` as Parameters<typeof $t>[0];
  const translated = $t(key);
  return translated === key ? $t('gainos.leads.signalIcebreaker.type.DEFAULT') : translated;
}

function insertSignalOpener(item: SignalIcebreakerSuggestion): void {
  if (interactionBlocked.value) return;
  const opener = signalLang.value === 'zh' ? item.openerZh : item.openerEn;
  body.value = insertIcebreakerIntoBody(opener, body.value);
  icebreaker.value = insertIcebreakerIntoBody(opener, icebreaker.value).slice(0, 300);
  copyDirty.value = true;
  feedback.message.success($t('gainos.leads.signalIcebreaker.inserted'));
}
const sanctionsHold = computed(() => {
  const value = props.pkg.sanctions?.status;
  return value === 'potential_match' || value === 'confirmed_true_hit';
});
const leadSuppressed = computed(() => props.pkg.status === 'SUPPRESSED');
const canReadContacts = computed(() => props.isAdmin === true && hasPublicContactAccess(props.pkg));

const companyLinkedinUrl = computed(() => {
  const match = (props.pkg.social_profiles ?? []).find(
    (item) => item.platform?.toLowerCase() === 'linkedin' && !item.suppression?.suppressed && isSafeLinkedinUrl(item.url),
  );
  return match?.url ?? '';
});

const companyWhatsappProfile = computed(() => {
  // The T0 composer requires a number. Never extract digits from a message short link.
  const numbers = companyPublicProfiles(props.pkg).filter((item) =>
    item.platform === 'whatsapp' && whatsappContactKey(item.url)?.startsWith('+'));
  return numbers.find((item) => !item.suppression?.suppressed) ?? numbers[0] ?? null;
});
const companyWhatsappUrl = computed(() => companyWhatsappProfile.value?.url ?? '');
const companyWhatsappSuppression = computed(
  () => companyWhatsappProfile.value?.suppression ?? null,
);

const hasUnverifiedForm = computed(() => props.pkg.company_channels?.some(row =>
  row.channel === 'form_url' && row.status === 'UNVERIFIED' && !row.suppression?.suppressed));
const primaryFormUrl = computed(() => {
  const paths = companyContactPaths(props.pkg);
  const form = paths.find(path => path.isForm);
  if (form) return form.url;
  if (props.pkg.qualifiedDelivery?.company_channels !== undefined) return '';
  return paths[0]?.url ?? '';
});

const companyPhoneChannels = computed(() =>
  (props.pkg.company_channels ?? [])
    .filter(canDialCompanyPhone)
    .map(row => ({ ...row, value: companyPhoneNumber(row.value) })),
);
const primaryCompanyPhone = computed(() => companyPhoneChannels.value[0] ?? null);

const companyEmailChannels = computed(() =>
  (props.pkg.company_channels ?? []).filter((item) => item.channel === 'email' && item.value &&
    !item.review && item.outreach_mode !== 'BLOCKED' && item.outreach_mode !== 'PROFILE_VIEW_ONLY' &&
    !['BLOCKED', 'INVALID'].includes(item.status)),
);

const targetOptions = computed<TargetOption[]>(() => {
  const options: TargetOption[] = [];
  const seenEmails = new Set<string>();

  for (const contact of namedContacts.value) {
    const points = (contact.contactPoints ?? []).filter(pt =>
      !pendingImagePoint(pt) && pt.status !== 'INVALID' && pt.status !== 'BLOCKED' && pt.verificationState !== 'INVALID');
    const usableEmails = points.filter(
      (pt) =>
        String(pt.type ?? '').toLowerCase() === 'email' &&
        pt.value,
    );
    const activeEmails = usableEmails.filter((pt) => !pt.suppression?.suppressed);
    const bestEmail =
      activeEmails.find((pt) => pt.status === 'VALID') ??
      activeEmails[0] ??
      usableEmails.find((pt) => pt.status === 'VALID') ??
      usableEmails[0] ??
      null;
    const phonePts = points.filter((pt) => String(pt.type ?? '').toLowerCase() === 'phone' && pt.value);
    const phonePt = phonePts.find((pt) => !pt.suppression?.suppressed) ?? phonePts[0] ?? null;
    const waPts = points.filter((pt) => String(pt.type ?? '').toLowerCase() === 'whatsapp' && pt.value);
    const waPt = waPts.find((pt) => !pt.suppression?.suppressed) ?? waPts[0] ?? null;
    const liPt = points.find((pt) => String(pt.type ?? '').toLowerCase() === 'linkedin' && pt.value);
    const email = bestEmail?.value ?? '';
    if (email) seenEmails.add(email.toLowerCase());
    const emailSuppression = bestEmail?.suppression ?? null;
    const phone = phonePt?.value ?? primaryCompanyPhone.value?.value ?? '';
    const phoneSuppression = phonePt
      ? (phonePt.suppression ?? null)
      : (primaryCompanyPhone.value?.suppression ?? null);
    const whatsappUrl = waPt?.value ?? (phonePt ? '' : companyWhatsappUrl.value);
    const whatsappSuppression = waPt
      ? (waPt.suppression ?? null)
      : phonePt
        ? (phonePt.suppression ?? null)
        : companyWhatsappSuppression.value;
    const derivedPending = Boolean(contact.nameDerivedPendingReview);
    const derivedSuffix = derivedPending
      ? ` [${$t('gainos.contacts.derivedNamePendingTag')}]`
      : '';
    const roleSuffix = contact.title ? ` · ${contact.title}` : '';
    const emailSuffix = email ? ` (${email})` : '';
    const supLabel = emailSuppression?.suppressed
      ? ` [${suppressionReasonLabel(emailSuppression.reason)}]`
      : phoneSuppression?.suppressed || whatsappSuppression?.suppressed
        ? ` [${suppressionReasonLabel((whatsappSuppression?.suppressed ? whatsappSuppression : phoneSuppression)?.reason)}]`
        : '';
    const hasReachableDirectChannel =
      (Boolean(email) && !emailSuppression?.suppressed) ||
      (Boolean(phone || whatsappUrl) && !phoneSuppression?.suppressed && !whatsappSuppression?.suppressed);
    const onlySuppressedEmail =
      Boolean(email) &&
      Boolean(emailSuppression?.suppressed) &&
      !phone &&
      !whatsappUrl;
    options.push({
      key: `contact:${contact.id}`,
      contactRef: contact.id,
      contactPointId: bestEmail?.id ?? null,
      recipientKind: 'contact',
      contactName: contact.fullName,
      disabled: onlySuppressedEmail && !hasReachableDirectChannel,
      nameDerivedPendingReview: derivedPending,
      email,
      emailSuppression,
      phone,
      phoneSuppression,
      whatsappUrl,
      whatsappSuppression,
      linkedinUrl: (liPt?.value && isSafeLinkedinUrl(liPt.value) ? liPt.value : '') || companyLinkedinUrl.value,
      label: `${contact.fullName}${derivedSuffix}${roleSuffix}${emailSuffix}${supLabel}`,
    });
  }

  for (const ch of companyEmailChannels.value) {
    const email = ch.value;
    if (seenEmails.has(email.toLowerCase())) continue;
    seenEmails.add(email.toLowerCase());
    const emailSuppression = ch.suppression ?? null;
    const phone = primaryCompanyPhone.value?.value ?? '';
    const phoneSuppression = primaryCompanyPhone.value?.suppression ?? null;
    const supSuffix = emailSuppression?.suppressed
      ? ` [${suppressionReasonLabel(emailSuppression.reason)}]`
      : '';
    options.push({
      key: `company-email:${email}`,
      needsEmailReview: ch.status !== 'VALID',
      contactRef: props.pkg.company.canonical_company_id || props.pkg.lead_id,
      contactPointId: null,
      recipientKind: 'company_channel',
      contactName: '',
      disabled: Boolean(emailSuppression?.suppressed),
      nameDerivedPendingReview: false,
      email,
      emailSuppression,
      phone,
      phoneSuppression,
      whatsappUrl: companyWhatsappUrl.value,
      whatsappSuppression: companyWhatsappSuppression.value,
      linkedinUrl: companyLinkedinUrl.value,
      label: `${$t('gainos.leads.t0.officialEmailPrefix')} · ${email}${supSuffix}`,
    });
  }

  const publishedOptions: TargetOption[] = canReadContacts.value ? publishedNumbers.value.filter(row => !row.review).map((row) => ({
    key: `published:${row.id}`,
    contactRef: props.pkg.lead_id,
    contactPointId: null,
    recipientKind: 'company_channel',
    contactName: '',
    disabled: !publishedNumberActionAvailable(props.pkg, row, 'open') &&
      !publishedNumberActionAvailable(props.pkg, row, 'copy'),
    nameDerivedPendingReview: false,
    email: '',
    emailSuppression: null,
    phone: '',
    phoneSuppression: null,
    whatsappUrl: '',
    whatsappSuppression: null,
    linkedinUrl: '',
    label: `${$t(row.publishedCategory === 'UNVERIFIED' ? 'gainosPublishedActions.unverified' : 'gainosPublishedActions.hotline')} · ${channelLabel(row.channel)} · ${row.value}`,
    publishedNumber: row,
  })) : [];
  const hasOrdinaryTarget = options.length > 0;
  options.push(...publishedOptions.filter((item) => item.publishedNumber?.publishedCategory === 'COMPANY_HOTLINE'));

  if (!hasOrdinaryTarget) {
    options.push({
      key: 'company-fallback',
      contactRef: props.pkg.lead_id,
      contactPointId: null,
      recipientKind: 'company_channel',
      contactName: '',
      disabled: false,
      nameDerivedPendingReview: false,
      email: '',
      emailSuppression: null,
      phone: primaryCompanyPhone.value?.value ?? '',
      phoneSuppression: primaryCompanyPhone.value?.suppression ?? null,
      whatsappUrl: companyWhatsappUrl.value,
      whatsappSuppression: companyWhatsappSuppression.value,
      linkedinUrl: companyLinkedinUrl.value,
      label: companyName.value || $t('gainos.leads.unknownCompany'),
    });
  }

  options.push(...publishedOptions.filter((item) => item.publishedNumber?.publishedCategory === 'UNVERIFIED'));
  return options;
});

const activeTarget = computed<TargetOption>(() => {
  const options = targetOptions.value;
  const defaultOptions = options.filter((item) => item.publishedNumber?.publishedCategory !== 'UNVERIFIED');
  return options.find((item) => item.key === selectedTargetKey.value && !item.disabled) ??
    defaultOptions.find((item) => !item.disabled && !item.emailSuppression?.suppressed) ??
    defaultOptions.find((item) => !item.disabled) ??
    defaultOptions[0]!;
});
const activePublishedNumber = computed(() => activeTarget.value.publishedNumber);
const publishedActionStatus = computed(() => publishedCheck.value && !publishedCheck.value.allowed
  ? publishedCheck.value.reasonCode
  : null);
const publishedActionBlocked = computed(() =>
  !!(activePublishedNumber.value && pendingNumberReceipt(props.pkg.lead_id, activePublishedNumber.value.id)) ||
  checking.value || contactsLoading.value || contactingPublishedNumber.value || !publishedCheck.value ||
  (publishedActionStatus.value !== null && publishedActionStatus.value !== 'SOURCE_CONFIRMATION_REQUIRED'),
);

function selectTarget(value: unknown): void {
  if (typeof value === 'string') selectedTargetKey.value = value;
}

const localEvaluation = computed<T0EvaluationResult>(() =>
  evaluateT0Channels({
    countryCode: countryCode.value,
    companyName: companyName.value,
    contactName: activeTarget.value.contactName,
    nameDerivedPendingReview: activeTarget.value.nameDerivedPendingReview,
    email: activeTarget.value.email,
    phone: activeTarget.value.phone,
    whatsappUrl: activeTarget.value.whatsappUrl,
    linkedinUrl: activeTarget.value.linkedinUrl,
    formUrl: primaryFormUrl.value,
    suppressed: leadSuppressed.value,
    emailSuppressed: Boolean(activeTarget.value.emailSuppression?.suppressed),
    phoneSuppressed: Boolean(activeTarget.value.phoneSuppression?.suppressed),
    whatsappSuppressed: Boolean(activeTarget.value.whatsappSuppression?.suppressed),
    sanctionsHold: sanctionsHold.value,
    verifiedInboundConversation: false,
  }),
);

// S-114：来信回复由服务端核实。电话仍需接受服务端禁联检查，但不能借此启用同号的失效 WhatsApp。
const whatsappUnavailable = computed(() => {
  const target = activeTarget.value.whatsappUrl || activeTarget.value.phone;
  const key = whatsappRestrictionKey(target);
  return Boolean(key && props.pkg.unavailableWhatsApp.has(key));
});
const evaluation = computed<T0EvaluationResult>(() => {
  const result = serverCheck.value ?? localEvaluation.value;
  const number = whatsappRestrictionKey(result.channels.whatsapp.normalizedPhone ?? '');
  if (result.blockedAll) return result;
  const unavailable = whatsappUnavailable.value || Boolean(number && props.pkg.unavailableWhatsApp.has(number));
  // A legacy alias explains an absent target. Never pass it to the composer or the server.
  const aliasSuppressed = (unavailable || result.channels.whatsapp.reasonCode === 'NO_PHONE_OR_WHATSAPP') &&
    activeTarget.value.recipientKind === 'company_channel' && !activeTarget.value.phone && !activeTarget.value.whatsappUrl &&
    companyPublicProfiles(props.pkg).some(item => {
      if (item.platform !== 'whatsapp' || !item.suppression?.suppressed || whatsappContactKey(item.url)) return false;
      const alias = whatsappRestrictionKey(item.url);
      return alias?.startsWith('+') && (!number || alias === number);
    });
  if (!unavailable && !aliasSuppressed) return result;
  const suppressed = aliasSuppressed || effectiveWhatsappSuppression.value?.suppressed ||
    result.channels.whatsapp.reasonCode === 'WHATSAPP_SUPPRESSED';
  return {
    ...result,
    recommendedSequence: result.recommendedSequence.filter(channel => channel !== 'whatsapp'),
    channels: {
      ...result.channels,
      whatsapp: {
        allowed: false,
        reasonCode: suppressed ? 'WHATSAPP_SUPPRESSED' : 'NO_PHONE_OR_WHATSAPP',
        normalizedPhone: null,
        replyOnly: false,
      },
    },
  };
});
const isWhatsappVerifiedInboundReply = computed(
  () =>
    evaluation.value.channels.whatsapp.allowed &&
    (evaluation.value.channels.whatsapp.replyOnly === true ||
      evaluation.value.channels.whatsapp.reasonCode === 'WHATSAPP_VERIFIED_INBOUND_REPLY'),
);
const verifiedWhatsappConversationId = computed(
  () =>
    evaluation.value.channels.whatsapp.verifiedConversationId ||
    verifiedInboundWhatsapp.value.conversationId ||
    null,
);
const whatsappInboundPhoneMismatch = computed(() =>
  Boolean(
    !whatsappUnavailable.value &&
    !isWhatsappVerifiedInboundReply.value &&
    verifiedInboundWhatsapp.value.conversationId &&
    (verifiedInboundWhatsapp.value.mismatchReason === 'PHONE_MISMATCH' ||
      verifiedInboundWhatsapp.value.mismatchReason === 'NO_INBOUND_PHONE'),
  ),
);
const interactionBlocked = computed(() => checking.value || contactsLoading.value || evaluation.value.blockedAll);
const suppressionReasons = computed(() => serverCheck.value?.suppressionReasons ?? []);
const formattedSuppressionReasons = computed(() =>
  suppressionReasons.value.map((reason) =>
    reason.trim().toLowerCase() === 'tenant:recipient_review'
      ? $t('gainos.recipientReview.errors.hold')
      : reason,
  ),
);
const mailtoBlockedByRecipientReview = computed(() =>
  suppressionReasons.value.some((reason) => reason.trim().toLowerCase() === 'tenant:recipient_review'),
);
const effectiveEmailSuppression = computed<ChannelSuppressionStatus | null>(
  () =>
    (serverCheck.value?.channelSuppressions?.email?.suppressed
      ? serverCheck.value.channelSuppressions.email
      : null) ??
    (activeTarget.value.emailSuppression?.suppressed ? activeTarget.value.emailSuppression : null),
);
const effectiveWhatsappSuppression = computed<ChannelSuppressionStatus | null>(() => {
  const fromServer =
    (serverCheck.value?.channelSuppressions?.whatsapp?.suppressed
      ? serverCheck.value.channelSuppressions.whatsapp
      : null) ??
    (serverCheck.value?.channelSuppressions?.phone?.suppressed
      ? serverCheck.value.channelSuppressions.phone
      : null);
  if (fromServer) return fromServer;
  if (activeTarget.value.whatsappSuppression?.suppressed) {
    return activeTarget.value.whatsappSuppression;
  }
  if (activeTarget.value.phoneSuppression?.suppressed) {
    return activeTarget.value.phoneSuppression;
  }
  return null;
});

function buildFailClosedResult(): T0CheckResult {
  const evaluated = evaluateT0Channels({
    countryCode: countryCode.value,
    companyName: companyName.value,
    contactName: activeTarget.value.contactName,
    nameDerivedPendingReview: activeTarget.value.nameDerivedPendingReview,
    email: activeTarget.value.email,
    phone: activeTarget.value.phone,
    whatsappUrl: activeTarget.value.whatsappUrl,
    linkedinUrl: activeTarget.value.linkedinUrl,
    formUrl: primaryFormUrl.value,
    suppressed: leadSuppressed.value,
    emailSuppressed: Boolean(activeTarget.value.emailSuppression?.suppressed),
    phoneSuppressed: Boolean(activeTarget.value.phoneSuppression?.suppressed),
    whatsappSuppressed: Boolean(activeTarget.value.whatsappSuppression?.suppressed),
    sanctionsHold: sanctionsHold.value,
    dncCheckFailed: true,
  });
  return {
    ...evaluated,
    recommendedSequence: [...evaluated.recommendedSequence],
    consentStatus: 'UNKNOWN',
    suppressionReasons: [],
    channelSuppressions: {
      email: activeTarget.value.emailSuppression,
      phone: activeTarget.value.phoneSuppression,
      whatsapp: activeTarget.value.whatsappSuppression,
    },
  };
}

function extractDraftParts(draftRecord?: Record<string, unknown> | null): {
  body: string;
  subject: string;
} {
  if (!draftRecord || typeof draftRecord !== 'object') {
    const name = companyName.value || 'your team';
    return {
      subject: `B2B Supply Inquiry — ${name}`,
      body: `Hello ${name} team,\n\nWe noticed your work in our sector and would be glad to share product specifications, certifications, and lead times for your review.\n\nBest regards,`,
    };
  }
  const subj =
    typeof draftRecord.subject === 'string' && draftRecord.subject.trim()
      ? draftRecord.subject.trim()
      : `B2B Supply Inquiry — ${companyName.value || 'your team'}`;
  const rawBody =
    (typeof draftRecord.body === 'string' && draftRecord.body.trim()) ||
    (typeof draftRecord.text === 'string' && draftRecord.text.trim()) ||
    '';
  return {
    subject: subj,
    body:
      rawBody ||
      `Hello ${companyName.value || 'your team'} team,\n\nWe would be glad to share our product specifications and quotation upon request.\n\nBest regards,`,
  };
}

function hydrateCopy(force = false): void {
  if (copyDirty.value && !force) return;
  const parts = extractDraftParts(props.draft);
  subject.value = parts.subject;
  body.value = activeTarget.value.nameDerivedPendingReview
    ? replaceDerivedNameGreeting(parts.body, activeTarget.value.contactName, countryCode.value)
    : parts.body;
  icebreaker.value = buildLinkedInIcebreaker({
    companyName: companyName.value,
    contactName: activeTarget.value.contactName,
    nameDerivedPendingReview: activeTarget.value.nameDerivedPendingReview,
    countryCode: countryCode.value,
    body: body.value,
  });
}

function reasonCopy(code: string | null): string {
  if (!code) return '';
  const key = `gainos.leads.t0.reason.${code}` as Parameters<typeof $t>[0];
  const translated = $t(key);
  return translated === key ? $t('gainos.leads.t0.reason.DEFAULT') : translated;
}

function regionDisplayName(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (!normalized || normalized === 'UNKNOWN') {
    return $t('gainosP0.t0Compliance.unknownRegion');
  }
  const iso = normalized === 'UK' ? 'GB' : normalized;
  try {
    const formatter = new Intl.DisplayNames([preferences.app.locale || 'zh-CN'], {
      type: 'region',
    });
    return formatter.of(iso) || normalized;
  } catch {
    return normalized;
  }
}

function complianceTagLabel(tag: string | null | undefined): string {
  const raw = (tag ?? '').trim();
  if (!raw) return $t('gainosP0.t0Compliance.fallback');
  const sep = raw.indexOf(':');
  const regionCode = sep >= 0 ? raw.slice(0, sep).trim().toUpperCase() : '';
  const policyCode = (sep >= 0 ? raw.slice(sep + 1) : raw).trim().toUpperCase();
  const country = regionDisplayName(regionCode);

  switch (policyCode) {
    case 'CONSENT_REQUIRED': {
      return $t('gainosP0.t0Compliance.consentRequired', { country });
    }
    case 'REVIEW_REQUIRED': {
      return $t('gainosP0.t0Compliance.reviewRequired', { country });
    }
    case 'ADVISORY': {
      if (regionCode === 'GB' || regionCode === 'UK') {
        return $t('gainosP0.t0Compliance.ukAdvisory');
      }
      return $t('gainosP0.t0Compliance.unknownAdvisory');
    }
    case 'B2B_LI':
    case 'B2B_LI+ART14':
    case 'PECR_CORPORATE_LI': {
      return $t('gainosP0.t0Compliance.b2bLi', { country });
    }
    case 'GDPR_LI':
    case 'GDPR_LI+ART14': {
      return $t('gainosP0.t0Compliance.gdprLi', { country });
    }
    case 'CAN_SPAM_FOOTER': {
      return $t('gainosP0.t0Compliance.usCanSpam');
    }
    case 'B2B_FOOTER+WA_MANUAL_4GUARD': {
      return $t('gainosP0.t0Compliance.warmWhatsapp', { country });
    }
    case 'B2B_FOOTER': {
      return $t('gainosP0.t0Compliance.b2bFooter', { country });
    }
    case 'SUPPRESSED': {
      return $t('gainosP0.t0Compliance.suppressed', { country });
    }
    case 'SANCTIONS_HOLD': {
      return $t('gainosP0.t0Compliance.sanctionsHold', { country });
    }
    case 'DNC_UNAVAILABLE': {
      return $t('gainosP0.t0Compliance.dncUnavailable', { country });
    }
    default: {
      return $t('gainosP0.t0Compliance.fallback');
    }
  }
}

async function verifyLeadRecommendedQueue(): Promise<void> {
  const seq = ++queueVerifySeq;
  if (!CONFIRMED_LEAD_STATUSES.has(props.pkg.status) || sanctionsHold.value || leadSuppressed.value) {
    verifiedRecommendedQueue.value = false;
    verifyingLeadQueue.value = false;
    return;
  }
  verifyingLeadQueue.value = true;
  const result = await verifyConfirmedRecommendedLead(props.pkg.lead_id, {
    knownStatus: props.pkg.status,
  });
  if (seq !== queueVerifySeq) return;
  verifiedRecommendedQueue.value = result.confirmed;
  verifyingLeadQueue.value = false;
}

watch(
  () => [props.pkg.lead_id, props.pkg.status, props.pkg.sanctions?.status] as const,
  () => {
    void verifyLeadRecommendedQueue();
  },
  { immediate: true },
);

const isLeadConfirmed = computed(
  () =>
    CONFIRMED_LEAD_STATUSES.has(props.pkg.status) &&
    !sanctionsHold.value &&
    !leadSuppressed.value &&
    verifiedRecommendedQueue.value,
);

/** S-43：待核线索（未确认但非拒绝/禁联/制裁命中）允许进入内部草稿撰写。 */
const canDraftInternalLead = computed(
  () =>
    !isLeadConfirmed.value &&
    !sanctionsHold.value &&
    !leadSuppressed.value &&
    canCreateInternalDraftLead({
      status: props.pkg.status,
      sanctions: props.pkg.sanctions,
    }),
);

const canOpenEmailOutreach = computed(() =>
  !interactionBlocked.value &&
  !verifyingLeadQueue.value &&
  !activePublishedNumber.value &&
  isLeadConfirmed.value &&
  evaluation.value.channels.mailto.allowed &&
  Boolean(activeTarget.value.email),
);

const emailOutreachDesc = computed(() => {
  if (evaluation.value.blockedAll) return reasonCopy(evaluation.value.blockCode);
  if (!isLeadConfirmed.value) return $t('gainos.leads.t0.mailtoNotConfirmed');
  if (activeTarget.value.needsEmailReview && evaluation.value.channels.mailto.allowed) {
    return $t('gainosContactOverview.review.draftOnly');
  }
  if (canDraftInternalLead.value) return $t('gainos.outreach.internalDraftHint');
  if (evaluation.value.channels.mailto.allowed) return $t('gainos.leads.t0.mailtoDesc');
  if (mailtoBlockedByRecipientReview.value) return $t('gainos.recipientReview.errors.hold');
  return reasonCopy(evaluation.value.channels.mailto.reasonCode);
});

const whatsappHref = computed(() => {
  if (effectiveWhatsappSuppression.value?.suppressed || !evaluation.value.channels.whatsapp.allowed) return null;
  // S-114：非 13 国仅允许回复服务端核实过的原号码，绝不回落到其他未核实号码。
  if (evaluation.value.channels.whatsapp.replyOnly) {
    const verifiedPhone = evaluation.value.channels.whatsapp.normalizedPhone;
    if (!verifiedPhone) return null;
    return buildWhatsappHref(verifiedPhone, body.value);
  }
  const phone =
    evaluation.value.channels.whatsapp.normalizedPhone ??
    activeTarget.value.whatsappUrl ??
    activeTarget.value.phone;
  if (!phone) return null;
  return buildWhatsappHref(phone, body.value);
});

const linkedinHref = computed(() =>
  evaluation.value.channels.linkedin.allowed ? evaluation.value.channels.linkedin.url : null,
);

const formHref = computed(() =>
  evaluation.value.channels.form.allowed ? evaluation.value.channels.form.url : null,
);

const recommendedText = computed(() =>
  evaluation.value.recommendedSequence.map((ch) => channelLabel(ch)).join(' → '),
);

async function copyText(text: string): Promise<boolean> {
  if (!text.trim()) return false;
  try {
    await copyToClipboard(text);
    return true;
  } catch {
    return false;
  }
}

async function runComplianceCheck(): Promise<void> {
  const seq = ++complianceCheckSeq;
  checking.value = true;
  serverCheck.value = null;
  publishedCheck.value = null;
  whatsappError.value = null;
  whatsappFallbackHref.value = null;
  verifiedInboundWhatsapp.value = { ...EMPTY_VERIFIED_INBOUND };
  if (contactsLoading.value) return;

  const publishedNumber = activePublishedNumber.value;
  if (publishedNumber) {
    const action = publishedNumberActionAvailable(props.pkg, publishedNumber, 'open') ? 'open' : 'copy';
    const verdict = await checkPublishedNumberAction(props.pkg, publishedNumber, action);
    if (seq === complianceCheckSeq) {
      publishedCheck.value = verdict;
      checking.value = false;
    }
    return;
  }

  const normalizedCc = normalizeCountryCode(countryCode.value);
  const candidateWhatsapp = activeTarget.value.whatsappUrl || activeTarget.value.phone;
  const shouldCheckInbound =
    !whatsappUnavailable.value && Boolean(candidateWhatsapp || props.pkg.lead_id) &&
    !WARM_MANUAL_WHATSAPP_COUNTRIES.has(normalizedCc) &&
    !leadSuppressed.value &&
    !sanctionsHold.value;
  const inboundPromise: Promise<VerifiedInboundWhatsappResult> = shouldCheckInbound
    ? channelsApi
        .verifiedInboundWhatsapp({
          leadId: props.pkg.lead_id,
          phone: candidateWhatsapp || undefined,
        })
        .catch(() => ({ ...EMPTY_VERIFIED_INBOUND }))
    : Promise.resolve({ ...EMPTY_VERIFIED_INBOUND });

  try {
    const [res, inbound] = await Promise.all([
      gainosApi.checkT0Outreach({
        leadId: props.pkg.lead_id,
        contactRef: activeTarget.value.contactRef,
        countryCode: countryCode.value || undefined,
        companyName: companyName.value || undefined,
        contactName: activeTarget.value.contactName || undefined,
        nameDerivedPendingReview: activeTarget.value.nameDerivedPendingReview,
        email: activeTarget.value.email || undefined,
        phone: activeTarget.value.phone || undefined,
        whatsappUrl: activeTarget.value.whatsappUrl || undefined,
        linkedinUrl: activeTarget.value.linkedinUrl || undefined,
        formUrl: primaryFormUrl.value || undefined,
        leadStatus: props.pkg.status,
        sanctionsHold: sanctionsHold.value,
      }),
      inboundPromise,
    ]);
    if (seq !== complianceCheckSeq) return;
    verifiedInboundWhatsapp.value = inbound
      ? {
          verified: Boolean(inbound.verified && inbound.phoneMatched),
          phoneMatched: Boolean(inbound.phoneMatched),
          conversationId: inbound.conversationId ?? null,
          inboundPhoneDigits: inbound.phoneMatched ? (inbound.inboundPhoneDigits ?? null) : null,
          inboundPhoneMasked: inbound.inboundPhoneMasked ?? null,
          lastInboundAt: inbound.lastInboundAt ?? null,
          mismatchReason: inbound.mismatchReason ?? null,
        }
      : { ...EMPTY_VERIFIED_INBOUND };
    serverCheck.value =
      res && typeof res === 'object' && res.channels && typeof res.channels.mailto?.allowed === 'boolean'
        ? res
        : buildFailClosedResult();
  } catch {
    if (seq !== complianceCheckSeq) return;
    // 严格 fail-closed：服务端 DNC / 合规门禁接口不可用时阻断全部触达动作，不得回落乐观放行。
    serverCheck.value = buildFailClosedResult();
  } finally {
    if (seq === complianceCheckSeq) {
      checking.value = false;
    }
  }
}

async function loadContacts(): Promise<void> {
  const seq = ++contactLoadSeq;
  const companyId = props.pkg.company.canonical_company_id;
  contactsLoading.value = canReadContacts.value && Boolean(companyId);
  if (namedContacts.value.length) namedContacts.value = [];
  if (publishedNumbers.value.length) publishedNumbers.value = [];
  if (!contactsLoading.value) return;
  try {
    const detail = await gainosApi.canonicalCompany(companyId);
    if (seq !== contactLoadSeq || !canReadContacts.value) return;
    namedContacts.value = detail?.company?.contacts ?? [];
    publishedNumbers.value = (detail?.publishedNumbers ?? []).filter((row) => row.companyId === companyId);
    if (selectedTargetKey.value && !targetOptions.value.some((item) =>
      !item.disabled && item.key === selectedTargetKey.value,
    )) {
      selectedTargetKey.value = '';
    }
  } catch {
    if (seq === contactLoadSeq) selectedTargetKey.value = '';
  } finally {
    if (seq === contactLoadSeq) contactsLoading.value = false;
  }
}

async function loadTouches(): Promise<void> {
  const seq = ++touchesLoadSeq;
  const leadId = props.pkg.lead_id;
  touchesLoading.value = true;
  try {
    const rows = await gainosApi.listT0Touches(leadId);
    if (seq !== touchesLoadSeq || leadId !== props.pkg.lead_id) return;
    touches.value = Array.isArray(rows) ? rows : [];
    emit('touches-updated', touches.value);
  } catch {
    if (seq === touchesLoadSeq) touches.value = [];
  } finally {
    if (seq === touchesLoadSeq) touchesLoading.value = false;
  }
}

async function actOnPublishedNumber(action: PublishedNumberAction): Promise<void> {
  const row = activePublishedNumber.value;
  if (!row || publishedActionBlocked.value) return;
  const seq = contactLoadSeq;
  const checkSeq = complianceCheckSeq;
  const stillCurrent = () => mountedReady.value && seq === contactLoadSeq && checkSeq === complianceCheckSeq &&
    canReadContacts.value && row === activePublishedNumber.value;
  contactingPublishedNumber.value = true;
  try {
    const result = await performPublishedNumberAction(props.pkg, row, action, stillCurrent);
    if (result.recorded && stillCurrent()) await loadTouches();
    if (!result.performed && stillCurrent()) await runComplianceCheck();
  } finally {
    contactingPublishedNumber.value = false;
  }
}

function targetForChannel(channel: T0ChannelKey): string | undefined {
  if (channel === 'mailto') return activeTarget.value.email || undefined;
  if (channel === 'linkedin') return linkedinHref.value || undefined;
  if (channel === 'whatsapp') {
    if (!whatsappHref.value) return undefined;
    if (evaluation.value.channels.whatsapp.replyOnly) {
      return (
        evaluation.value.channels.whatsapp.normalizedPhone ||
        activeTarget.value.whatsappUrl ||
        activeTarget.value.phone ||
        undefined
      );
    }
    return (
      activeTarget.value.whatsappUrl ||
      activeTarget.value.phone ||
      evaluation.value.channels.whatsapp.normalizedPhone ||
      undefined
    );
  }
  return formHref.value || undefined;
}

async function saveTouch(
  channel: T0ChannelKey,
  outcome: 'COPIED' | 'OPENED' | 'REPLIED' | 'SENT',
  note?: string,
  silent = false,
): Promise<{ ok: boolean; errorMessage?: string }> {
  if (interactionBlocked.value || activePublishedNumber.value || (channel === 'whatsapp' && !whatsappHref.value)) {
    return { ok: false };
  }
  const leadId = props.pkg.lead_id;
  recordingTouch.value = true;
  try {
    const created = await gainosApi.recordT0Touch({
      leadId,
      channel,
      target: targetForChannel(channel),
      note: note?.trim() || undefined,
      outcome,
    });
    if (!mountedReady.value || props.pkg.lead_id !== leadId) return { ok: false };
    touches.value = [created, ...touches.value.filter((item) => item.id !== created.id)];
    emit('touches-updated', touches.value);
    // 打开外链和复制草稿只保留操作记录。
    if (props.pkg.status === 'QUALIFIED' && (outcome === 'SENT' || outcome === 'REPLIED')) {
      void gainosApi
        .leadOutcome(props.pkg.lead_id, {
          contacted: true,
          note: note?.trim() || `${channelLabel(channel)} (${outcome})`,
        })
        .catch(() => undefined);
    }
    if (!silent) {
      feedback.message.success($t('gainos.leads.t0.touchSaved'));
    }
    return { ok: true };
  } catch (err) {
    const message = failureText(err).title;
    if (!silent) {
      feedback.message.error(message);
    }
    return { ok: false, errorMessage: message };
  } finally {
    recordingTouch.value = false;
  }
}

async function openEmailOutreach(): Promise<void> {
  if (!canOpenEmailOutreach.value || !(await checkCopy()) || !canOpenEmailOutreach.value) return;
  const info = userStore.userInfo as { workspaceId?: string } | null | undefined;
  const workspaceId = typeof info?.workspaceId === 'string' && info.workspaceId.trim()
    ? info.workspaceId.trim()
    : '';
  // 没有成功交接所选地址时，保留原页面和输入，避免普通建稿路径自动选择另一收件人。
  const token = workspaceId
    ? saveOutreachComposeHandoff({
        workspaceId,
        leadId: props.pkg.lead_id,
        qualifiedLeadId: props.qualifiedLeadId || undefined,
        recipientEmail: activeTarget.value.email || undefined,
        contactRef: activeTarget.value.contactRef || undefined,
        contactPointId: activeTarget.value.contactPointId,
        recipientKind: activeTarget.value.recipientKind,
        ...(canDraftInternalLead.value || activeTarget.value.needsEmailReview ? { internalDraft: true } : {}),
        subject: subject.value,
        body: body.value,
      })
    : undefined;
  if (!token) {
    feedback.message.warning($t('followup.recheck'));
    return;
  }
  void router.push(outreachRoute(props.pkg.lead_id, props.qualifiedLeadId, token));
}

async function openLinkedinCopilot(): Promise<void> {
  if (interactionBlocked.value || activePublishedNumber.value || !linkedinHref.value) return;
  const seq = complianceCheckSeq;
  if (!(await checkCopy())) return;
  touchChannel.value = 'linkedin';
  const copiedOk = await copyText(icebreaker.value);
  if (seq !== complianceCheckSeq || !linkedinHref.value) return;
  window.open(linkedinHref.value, '_blank', 'noopener,noreferrer');
  void saveTouch('linkedin', 'OPENED', undefined, true);
  feedback.message.success(
    copiedOk ? $t('gainos.leads.t0.linkedinCopiedAndOpened') : $t('gainos.leads.t0.linkedinOpened'),
  );
}

async function copyIcebreakerOnly(): Promise<void> {
  if (interactionBlocked.value) return;
  if (!(await checkCopy())) return;
  const ok = await copyText(icebreaker.value);
  if (ok) feedback.message.success($t('gainos.leads.copied'));
  else feedback.message.error($t('gainos.common.copyFailed'));
}

async function openWhatsapp(): Promise<void> {
  if (interactionBlocked.value || activePublishedNumber.value || recordingTouch.value || !whatsappHref.value) return;
  const href = whatsappHref.value;
  const seq = complianceCheckSeq;
  whatsappError.value = null;
  whatsappFallbackHref.value = null;
  touchChannel.value = 'whatsapp';
  // 同步在用户点击事件内打开占位窗口，避免 await 服务端核实后被 Safari / Chrome 弹窗拦截。
  // 不在 windowFeatures 中传 noopener（按规范传 noopener 会使返回值恒为 null），核实通过后再置 w.opener = null。
  const w = window.open('', '_blank');
  if (!(await checkCopy()) || href !== whatsappHref.value) {
    w?.close();
    return;
  }
  // S-114：先由服务端核实并落库触达记录；拒绝或出错时关闭占位窗口并提示原因。
  const result = await saveTouch('whatsapp', 'OPENED', undefined, true);
  if (!result.ok) {
    try {
      w?.close();
    } catch {
      // ignore close errors
    }
    const reason = result.errorMessage || $t('gainos.leads.t0.reason.whatsappBlocked');
    whatsappError.value = reason;
    feedback.message.error(reason);
    return;
  }
  if (!mountedReady.value || seq !== complianceCheckSeq) {
    try {
      w?.close();
    } catch {
      // ignore close errors
    }
    return;
  }
  if (w && !w.closed) {
    try {
      w.opener = null;
      w.location.href = href;
      feedback.message.success($t('gainos.leads.t0.whatsappOpened'));
      return;
    } catch {
      // 若浏览器禁止脚本改写新窗口地址，降级为展示手动点击链接。
    }
  }
  whatsappFallbackHref.value = href;
  feedback.message.warning($t('gainos.leads.t0.whatsappPopupBlocked'));
}

async function retryWhatsappWindow() {
  const href = whatsappFallbackHref.value;
  if (!href || href !== whatsappHref.value || !(await checkCopy())) return;
  window.open(href, '_blank', 'noopener,noreferrer');
}

async function openFormWithCopy(): Promise<void> {
  if (interactionBlocked.value || activePublishedNumber.value || !formHref.value) return;
  const seq = complianceCheckSeq;
  if (!(await checkCopy())) return;
  touchChannel.value = 'form';
  const copiedOk = await copyText(body.value);
  if (seq !== complianceCheckSeq || !formHref.value) return;
  window.open(formHref.value, '_blank', 'noopener,noreferrer');
  void saveTouch('form', 'OPENED', undefined, true);
  feedback.message.success(
    copiedOk ? $t('gainos.leads.t0.formCopiedAndOpened') : $t('gainos.leads.t0.formOpened'),
  );
}

async function submitManualTouch(): Promise<void> {
  if (interactionBlocked.value) return;
  await saveTouch(touchChannel.value, touchOutcome.value, touchNote.value);
  touchNote.value = '';
}

watch(
  () => props.draft,
  () => hydrateCopy(false),
);

watch(
  () => [props.pkg.lead_id, props.pkg.company.canonical_company_id, canReadContacts.value],
  () => {
    selectedTargetKey.value = '';
    if (mountedReady.value) void loadContacts();
  },
  { flush: 'sync' },
);

watch(
  [() => props.pkg.lead_id, () => props.isAdmin],
  ([leadId], [previousLeadId]) => {
    touches.value = [];
    if (leadId !== previousLeadId) {
      copyDirty.value = false;
      hydrateCopy(true);
    }
    if (mountedReady.value) {
      emit('touches-updated', []);
      void loadTouches();
    }
  },
  { flush: 'sync' },
);

watch(
  () => props.suppressionVersion,
  () => {
    if (mountedReady.value) void loadContacts();
  },
  { flush: 'sync' },
);

watch(
  [() => props.pkg, () => props.suppressionVersion, activeTarget, contactsLoading],
  () => {
    if (!mountedReady.value) return;
    void runComplianceCheck();
    hydrateCopy();
  },
  { flush: 'sync' },
);

defineExpose({ reloadTouches: loadTouches });

onMounted(() => {
  mountedReady.value = true;
  hydrateCopy(true);
  void loadTouches();
  void loadContacts();
  if (!contactsLoading.value) void runComplianceCheck();
});

onBeforeUnmount(() => {
  mountedReady.value = false;
  contactLoadSeq++;
  complianceCheckSeq++;
  touchesLoadSeq++;
});
</script>

<template>
  <GsCard id="t0-outreach" data-gs="t0-outreach">
    <template #title>
      <div class="flex flex-wrap items-center gap-2">
        <span>{{ $t('gainos.leads.t0.title') }}</span>
        <span :title="evaluation.complianceTag" data-gs="t0-compliance-tag">
          <GsTag :tone="evaluation.blockedAll ? 'danger' : evaluation.advisoryCode ? 'warning' : evaluation.channels.mailto.allowed ? 'success' : 'warning'">
            {{ complianceTagLabel(evaluation.complianceTag) }}
          </GsTag>
        </span>
      </div>
    </template>
    <template #extra>
      <span v-if="!activePublishedNumber && recommendedText && !evaluation.blockedAll" class="text-xs text-[var(--gs-fg-subtle)]">
        {{ $t('gainos.leads.t0.recommendedPath', { path: recommendedText }) }}
      </span>
    </template>

    <div class="grid gap-4">
      <CompanyReviewList v-if="showCompanyReview !== false" :lead="reviewPackage" :admin="isAdmin" @refresh="emit('contact-reviewed')" />
      <template v-if="canReadContacts">
        <div v-for="point in namedContacts.flatMap(c => c.contactPoints ?? []).filter(pendingImagePoint)" :key="point.id" class="flex flex-wrap items-center gap-2">
          <span>{{ point.value }}</span>
          <ContactReview :lead-id="pkg.lead_id" :target-id="point.id" :pending="true" :allowed="!point.suppression?.suppressed"
            kind="personal" :value="point.value" :status="point.status" @refresh="emit('contact-reviewed')" />
        </div>
        <div v-for="number in publishedNumbers.filter(n => n.review === 'PENDING')" :key="number.id" class="flex flex-wrap items-center gap-2">
          <span>{{ number.value }}</span>
          <ContactReview :lead-id="pkg.lead_id" :target-id="number.id" :pending="true" :allowed="!number.suppression.suppressed"
            kind="published" :value="number.value" status="RISKY" @refresh="emit('contact-reviewed')" />
          <Button size="small" @click="router.push({ path: '/leads/' + pkg.lead_id, query: { tab: 'people' } })">{{ $t('gainosContactOverview.published.assign') }}</Button>
        </div>
      </template>
      <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
        {{ $t('gainos.leads.t0.subtitle') }}
      </p>

      <Alert
        v-if="evaluation.blockedAll"
        :description="formattedSuppressionReasons.length > 0 ? formattedSuppressionReasons.join(' · ') : undefined"
        :message="reasonCopy(evaluation.blockCode)"
        data-gs="t0-blocked-banner"
        role="alert"
        show-icon
        type="error"
      />

      <Alert
        v-else-if="!activePublishedNumber && evaluation.advisoryCode"
        :message="
          evaluation.advisoryCode === 'JURISDICTION_UK_ADVISORY'
            ? $t('gainos.outreach.advisoryUk')
            : $t('gainos.outreach.advisoryCountryUnknown')
        "
        data-gs="t0-jurisdiction-advisory"
        role="status"
        show-icon
        type="warning"
      />

      <Alert
        v-else-if="!activePublishedNumber && evaluation.channels.mailto.reasonCode === 'JURISDICTION_CONSENT_REQUIRED'"
        :message="$t('gainos.leads.t0.strictCountryBanner', { country: countryCode || '—' })"
        data-gs="t0-jurisdiction-banner"
        role="status"
        show-icon
        type="warning"
      />

      <!-- 触达对象选择 -->
      <div v-if="targetOptions.length > 1" class="grid gap-1.5">
        <label class="text-xs font-medium text-[var(--gs-fg-2)]">
          {{ $t('gainos.leads.t0.targetLabel') }}
        </label>
        <GsSelect
          :model-value="activeTarget.key"
          @update:model-value="selectTarget"
          :ariaLabel="$t('gainos.leads.t0.targetLabel')"
          :options="targetOptions.map((item) => ({ disabled: item.disabled, label: item.label, value: item.key }))"
          class="w-full"
          data-gs="t0-target-select"
        />
      </div>

      <div
        v-if="activeTarget.nameDerivedPendingReview"
        class="flex flex-wrap items-center gap-2 text-xs text-[var(--gs-fg-muted)]"
        data-gs="t0-derived-name-notice"
      >
        <GsTag data-gs="t0-derived-name-tag" tone="warning">
          {{ $t('gainos.contacts.derivedNamePendingTag') }}
        </GsTag>
        <span>{{ $t('gainos.contacts.derivedNamePendingHint') }}</span>
      </div>

      <!-- Phase 3B：真实信号驱动的零捏造破冰首句 -->
      <div
        v-if="signalIcebreakers.length > 0"
        class="t0-signals"
        data-gs="t0-signal-icebreakers"
      >
        <div class="t0-signals__head">
          <div>
            <span class="text-xs font-semibold text-[var(--gs-fg)]">
              {{ $t('gainos.leads.signalIcebreaker.title') }}
            </span>
            <p class="m-0 text-xs text-[var(--gs-fg-subtle)]">
              {{ $t('gainos.leads.signalIcebreaker.hint') }}
            </p>
          </div>
          <Space :size="4">
            <Button
              :type="signalLang === 'zh' ? 'primary' : 'default'"
              data-gs="t0-signal-lang-zh"
              size="small"
              @click="signalLang = 'zh'"
            >
              {{ $t('gainos.leads.signalIcebreaker.langZh') }}
            </Button>
            <Button
              :type="signalLang === 'en' ? 'primary' : 'default'"
              data-gs="t0-signal-lang-en"
              size="small"
              @click="signalLang = 'en'"
            >
              {{ $t('gainos.leads.signalIcebreaker.langEn') }}
            </Button>
          </Space>
        </div>
        <ul class="t0-signals__list">
          <li
            v-for="(sig, idx) in signalIcebreakers"
            :key="`${sig.signalType}-${idx}`"
            class="t0-signals__item"
            data-gs="t0-signal-item"
          >
            <div class="grid gap-1">
              <Space :size="6" wrap>
                <Tag :bordered="false" class="m-0 text-xs" color="blue">
                  {{ signalTypeLabel(sig.signalType) }}
                </Tag>
                <span class="text-xs font-medium text-[var(--gs-fg)]">{{ sig.signalTitle }}</span>
                <span v-if="sig.detectedAt" class="text-xs text-[var(--gs-fg-subtle)]">
                  {{ formatDateTime(sig.detectedAt) }}
                </span>
                <a
                  v-if="sig.signalUrl"
                  :href="sig.signalUrl"
                  class="text-xs text-[var(--gs-accent)] underline"
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {{ $t('gainos.leads.signalIcebreaker.sourceLink') }}
                </a>
              </Space>
              <p class="m-0 text-xs text-[var(--gs-fg-2)]" data-gs="t0-signal-opener-text">
                {{ signalLang === 'zh' ? sig.openerZh : sig.openerEn }}
              </p>
            </div>
            <Button
              :disabled="interactionBlocked"
              data-gs="t0-insert-icebreaker"
              size="small"
              type="primary"
              @click="insertSignalOpener(sig)"
            >
              {{ $t('gainos.leads.signalIcebreaker.insert') }}
            </Button>
          </li>
        </ul>
      </div>

      <Alert
        v-if="draftStale || draftIssue || needsRefresh"
        :message="draftStale ? $t('gainos.leads.draftStaleDesc') : $t('gainos.leads.draftRecheck')"
        data-gs="t0-draft-warning"
        show-icon
        type="warning"
      >
        <template #action>
          <Button v-if="needsRefresh && draft && !draftStale" size="small" @click="replaceCopy">
            {{ $t('gainos.leads.replaceDraftCopy') }}
          </Button>
          <Button v-else size="small" @click="emit('show-draft')">{{ $t('gainos.leads.draftRegenerateAction') }}</Button>
        </template>
      </Alert>
      <!-- 可编辑外联话术 -->
      <div class="grid gap-3 @min-[760px]:grid-cols-2">
        <div class="grid gap-2">
          <label class="grid gap-1 text-xs font-medium text-[var(--gs-fg-2)]">
            <span>{{ $t('gainos.leads.t0.subjectLabel') }}</span>
            <Input
              v-model:value="subject"
              :disabled="evaluation.blockedAll"
              :maxlength="300"
              data-gs="t0-subject"
              @change="copyDirty = true"
            />
          </label>
          <label class="grid gap-1 text-xs font-medium text-[var(--gs-fg-2)]">
            <span>{{ $t('gainos.leads.t0.bodyLabel') }}</span>
            <Input.TextArea
              v-model:value="body"
              :disabled="evaluation.blockedAll"
              :maxlength="6000"
              :rows="5"
              data-gs="t0-body"
              @change="copyDirty = true"
            />
          </label>
        </div>

        <div class="grid content-start gap-2">
          <div class="flex items-center justify-between gap-2">
            <label
              class="text-xs font-medium text-[var(--gs-fg-2)]"
              for="t0-icebreaker-input"
            >
              {{ $t('gainos.leads.t0.icebreakerLabel') }}
            </label>
            <span class="text-xs tabular-nums text-[var(--gs-fg-subtle)]">
              {{ icebreaker.length }} / 300
            </span>
          </div>
          <Input.TextArea
            id="t0-icebreaker-input"
            v-model:value="icebreaker"
            :disabled="evaluation.blockedAll"
            :maxlength="300"
            :rows="4"
            data-gs="t0-icebreaker"
            @change="copyDirty = true"
          />
          <div class="flex justify-end">
            <Button
              :disabled="copyBlocked || interactionBlocked || !icebreaker.trim()"
              size="small"
              @click="copyIcebreakerOnly"
            >
              {{ $t('gainos.leads.t0.copyIcebreaker') }}
            </Button>
          </div>
        </div>
      </div>

      <div v-if="activePublishedNumber" class="t0-tile" data-gs="t0-published-number">
        <NumberReceiptRetry :lead-id="pkg.lead_id" :number-id="activePublishedNumber.id" @recorded="loadTouches()" />
        <div class="t0-tile__head">
          <span class="t0-tile__title">{{ channelLabel(activePublishedNumber.channel) }}</span>
          <Tag :bordered="false" class="m-0 text-xs">{{ activePublishedNumber.value }}</Tag>
        </div>
        <p v-if="publishedCheck && !publishedCheck.allowed" class="t0-tile__desc" role="status">
          {{ publishedNumberActionReason(publishedCheck) }}
        </p>
        <Space wrap>
          <Button
            v-if="publishedNumberActionAvailable(pkg, activePublishedNumber, 'open')"
            :disabled="publishedActionBlocked"
            data-gs="t0-published-open"
            @click="actOnPublishedNumber('open')"
          >
            {{ $t('gainosPublishedActions.open') }}
          </Button>
          <Button
            v-if="publishedNumberActionAvailable(pkg, activePublishedNumber, 'copy')"
            :disabled="publishedActionBlocked"
            data-gs="t0-published-copy"
            @click="actOnPublishedNumber('copy')"
          >
            {{ $t('gainosPublishedActions.copy') }}
          </Button>
        </Space>
      </div>

      <!-- 4 条合规轻外联动作 -->
      <div v-else class="grid gap-3 @min-[680px]:grid-cols-2">
        <div v-if="!interactionBlocked && activeTarget.phone && !serverCheck?.channelSuppressions?.phone?.suppressed &&
          !activeTarget.phoneSuppression?.suppressed &&
          companyPhoneChannels.some(row => row.value === activeTarget.phone)" class="flex items-center gap-2 @min-[680px]:col-span-2">
          <a :href="contactPhoneHref(activeTarget.phone)" data-gs="t0-company-call">
            {{ $t('gainosContactOverview.call') }} · {{ activeTarget.phone }}
          </a>
        </div>
        <!-- 1. 邮箱触达（原本地邮箱，跳转至外发草稿弹窗并自动填充主题与正文） -->
        <div class="t0-tile" :class="{ 'is-disabled': !canOpenEmailOutreach || checking }" data-gs="t0-tile-mailto">
          <div class="t0-tile__head">
            <span class="t0-tile__title">{{ activeTarget.needsEmailReview ? $t('gainosContactOverview.review.draft') : $t('gainos.leads.t0.channel.mailto') }}</span>
            <Tag :bordered="false" class="m-0 text-xs">
              {{ activeTarget.email || $t('gainos.leads.t0.noTarget') }}
            </Tag>
          </div>
          <ChannelSuppressionBadge
            v-if="effectiveEmailSuppression?.suppressed"
            :status="effectiveEmailSuppression"
            data-gs="t0-mailto-suppression-badge"
          />
          <p class="t0-tile__desc">
            {{ emailOutreachDesc }}
          </p>
          <Button
            :disabled="copyBlocked || !canOpenEmailOutreach"
            data-gs="t0-action-mailto"
            type="primary"
            @click="openEmailOutreach"
          >
            {{ activeTarget.needsEmailReview ? $t('gainosContactOverview.review.draft') : $t('gainos.leads.t0.mailtoBtn') }}
          </Button>
        </div>

        <!-- 2. LinkedIn Co-Pilot -->
        <div class="t0-tile" :class="{ 'is-disabled': !evaluation.channels.linkedin.allowed || checking }">
          <div class="t0-tile__head">
            <span class="t0-tile__title">{{ $t('gainos.leads.t0.channel.linkedin') }}</span>
            <Tag :bordered="false" class="m-0 text-xs">
              {{
                evaluation.channels.linkedin.mode === 'direct'
                  ? $t('gainos.leads.t0.linkedinDirect')
                  : $t('gainos.leads.t0.linkedinSearch')
              }}
            </Tag>
          </div>
          <p class="t0-tile__desc">
            {{
              evaluation.channels.linkedin.allowed
                ? $t('gainos.leads.t0.linkedinDesc')
                : reasonCopy(evaluation.channels.linkedin.reasonCode)
            }}
          </p>
          <Button
            :disabled="copyBlocked || !linkedinHref || interactionBlocked"
            data-gs="t0-action-linkedin"
            @click="openLinkedinCopilot"
          >
            {{ $t('gainos.leads.t0.linkedinBtn') }}
          </Button>
        </div>

        <!-- 3. Compliant wa.me -->
        <div
          class="t0-tile"
          :class="{ 'is-disabled': (!evaluation.channels.whatsapp.allowed && !whatsappInboundPhoneMismatch) || checking }"
          data-gs="t0-tile-whatsapp"
        >
          <div class="t0-tile__head">
            <span class="t0-tile__title">{{ $t('gainos.leads.t0.channel.whatsapp') }}</span>
            <Tag :bordered="false" class="m-0 text-xs">
              {{ activeTarget.whatsappUrl || (!whatsappUnavailable && activeTarget.phone) || $t('gainos.leads.t0.noTarget') }}
            </Tag>
          </div>
          <ChannelSuppressionBadge
            v-if="effectiveWhatsappSuppression?.suppressed"
            :status="effectiveWhatsappSuppression"
            data-gs="t0-whatsapp-suppression-badge"
          />
          <div v-if="isWhatsappVerifiedInboundReply" class="flex flex-wrap items-center gap-1.5" data-gs="t0-whatsapp-verified-inbound">
            <GsTag tone="info">{{ $t('gainos.leads.t0.whatsappVerifiedInboundBadge') }}</GsTag>
          </div>
          <div
            v-else-if="whatsappInboundPhoneMismatch && !evaluation.blockedAll && !effectiveWhatsappSuppression?.suppressed"
            class="flex flex-wrap items-center gap-1.5"
            data-gs="t0-whatsapp-phone-mismatch"
          >
            <GsTag tone="warning">{{ $t('gainos.leads.t0.whatsappPhoneMismatchBadge') }}</GsTag>
          </div>
          <p class="t0-tile__desc" data-gs="t0-whatsapp-desc">
            {{
              isWhatsappVerifiedInboundReply
                ? $t('gainos.leads.t0.whatsappVerifiedInboundDesc')
                : whatsappInboundPhoneMismatch && !evaluation.blockedAll && !effectiveWhatsappSuppression?.suppressed
                  ? verifiedInboundWhatsapp.inboundPhoneMasked
                    ? $t('gainos.leads.t0.whatsappPhoneMismatchDesc', { phone: verifiedInboundWhatsapp.inboundPhoneMasked })
                    : $t('gainos.leads.t0.whatsappPhoneMismatchNoPhoneDesc')
                  : evaluation.channels.whatsapp.allowed
                    ? $t('gainos.leads.t0.whatsappDesc')
                    : reasonCopy(evaluation.channels.whatsapp.reasonCode)
            }}
          </p>
          <Space wrap>
            <LeadWhatsAppChat
              :key="pkg.lead_id"
              :lead-id="pkg.lead_id"
              :suggested-text="copyBlocked ? undefined : [icebreaker.trim(), body.trim()].filter(Boolean).join('\n\n')"
              @changed="loadTouches"
            />
            <Button
              v-if="(isWhatsappVerifiedInboundReply || whatsappInboundPhoneMismatch) && !evaluation.blockedAll && !effectiveWhatsappSuppression?.suppressed && verifiedWhatsappConversationId"
              data-gs="t0-action-whatsapp-thread"
              type="primary"
              @click="router.push(`/inbox/${encodeURIComponent(verifiedWhatsappConversationId)}`)"
            >
              {{ $t('gainos.leads.t0.whatsappOpenThreadBtn') }}
            </Button>
            <Button
              :disabled="copyBlocked || !whatsappHref || interactionBlocked || recordingTouch"
              :loading="recordingTouch && touchChannel === 'whatsapp'"
              data-gs="t0-action-whatsapp"
              @click="openWhatsapp"
            >
              {{ isWhatsappVerifiedInboundReply || whatsappInboundPhoneMismatch ? $t('gainos.leads.t0.whatsappReplyBtn') : $t('gainos.leads.t0.whatsappBtn') }}
            </Button>
          </Space>
          <Alert
            v-if="whatsappError"
            :message="whatsappError"
            class="mt-2"
            data-gs="t0-whatsapp-error"
            role="alert"
            show-icon
            type="error"
          />
          <Alert
            v-else-if="whatsappFallbackHref"
            :message="$t('gainos.leads.t0.whatsappPopupBlocked')"
            class="mt-2"
            data-gs="t0-whatsapp-popup-blocked"
            role="status"
            show-icon
            type="warning"
          >
            <template #description>
              <Button
                type="link"
                :disabled="copyBlocked || interactionBlocked"
                data-gs="t0-whatsapp-manual-link"
                @click="retryWhatsappWindow"
              >
                {{ $t('gainos.leads.t0.whatsappManualOpenLink') }}
              </Button>
            </template>
          </Alert>
        </div>

        <!-- 4. Website Contact Form -->
        <div class="t0-tile" :class="{ 'is-disabled': !evaluation.channels.form.allowed || checking }">
          <div class="t0-tile__head">
            <span class="t0-tile__title">{{ $t('gainos.leads.t0.channel.form') }}</span>
            <Tag :bordered="false" class="m-0 max-w-[200px] truncate text-xs">
              {{ primaryFormUrl || $t('gainos.leads.t0.noTarget') }}
            </Tag>
          </div>
          <p class="t0-tile__desc">
            {{
              evaluation.channels.form.allowed
                ? $t('gainos.leads.t0.formDesc')
                : hasUnverifiedForm && !evaluation.blockedAll && !primaryFormUrl
                  ? $t('gainosContactOverview.review.verifyForm')
                  : reasonCopy(evaluation.channels.form.reasonCode)
            }}
          </p>
          <Button
            :disabled="copyBlocked || !formHref || interactionBlocked"
            data-gs="t0-action-form"
            @click="openFormWithCopy"
          >
            {{ $t('gainos.leads.t0.formBtn') }}
          </Button>
        </div>
      </div>

      <!-- 轻量触达留痕 -->
      <div class="t0-log" data-gs="t0-touch-logger">
        <div class="t0-log__head">
          <span class="text-xs font-semibold text-[var(--gs-fg)]">
            {{ $t('gainos.leads.t0.logTitle') }}
          </span>
          <span class="text-xs text-[var(--gs-fg-subtle)]">
            {{ $t('gainos.leads.t0.logHint') }}
          </span>
        </div>
        <div v-if="!activePublishedNumber" class="flex flex-wrap items-center gap-2">
          <GsSelect
            v-model="touchChannel"
            :ariaLabel="$t('gainos.leads.t0.logChannel')"
            :disabled="interactionBlocked"
            :options="[
              { label: $t('gainos.leads.t0.channel.mailto'), value: 'mailto' },
              { label: $t('gainos.leads.t0.channel.linkedin'), value: 'linkedin' },
              { label: $t('gainos.leads.t0.channel.whatsapp'), value: 'whatsapp' },
              { label: $t('gainos.leads.t0.channel.form'), value: 'form' },
            ]"
            class="w-[150px]"
          />
          <GsSelect
            v-model="touchOutcome"
            :ariaLabel="$t('gainos.leads.t0.logOutcome')"
            :disabled="interactionBlocked"
            :options="[
              { label: $t('gainos.leads.t0.outcome.SENT'), value: 'SENT' },
              { label: $t('gainos.leads.t0.outcome.OPENED'), value: 'OPENED' },
              { label: $t('gainos.leads.t0.outcome.REPLIED'), value: 'REPLIED' },
            ]"
            class="w-[120px]"
          />
          <Input
            v-model:value="touchNote"
            :disabled="interactionBlocked"
            :maxlength="500"
            :placeholder="$t('gainos.leads.t0.logNotePlaceholder')"
            class="min-w-[200px] flex-1"
            data-gs="t0-touch-note"
            @press-enter="submitManualTouch"
          />
          <Button
            :disabled="interactionBlocked || recordingTouch || (touchChannel === 'whatsapp' && !whatsappHref)"
            :loading="recordingTouch"
            data-gs="t0-record-touch"
            type="primary"
            @click="submitManualTouch"
          >
            {{ $t('gainos.leads.t0.logSubmit') }}
          </Button>
        </div>

        <ul v-if="touches.length > 0" class="t0-log__list" data-gs="t0-touch-list">
          <li v-for="item in touches.slice(0, 8)" :key="item.id" class="t0-log__item">
            <Space :size="6" wrap>
              <Tag :bordered="false" class="m-0 text-xs">{{ channelLabel(item.channel) }}</Tag>
              <Tag :bordered="false" class="m-0 text-xs">
                {{ $t(`gainos.leads.t0.outcome.${item.outcome}`) }}
              </Tag>
              <span v-if="item.targetMasked" class="font-mono text-xs text-[var(--gs-fg-muted)]">
                {{ item.targetMasked }}
              </span>
              <span v-if="item.note" class="text-xs text-[var(--gs-fg)]">{{ item.note }}</span>
            </Space>
            <span class="text-xs text-[var(--gs-fg-subtle)]">
              {{ formatDateTime(item.createdAt) }}
            </span>
          </li>
        </ul>
        <p v-else-if="!touchesLoading" class="m-0 text-xs text-[var(--gs-fg-subtle)]">
          {{ $t('gainos.leads.t0.logEmpty') }}
        </p>
      </div>
    </div>
  </GsCard>
</template>

<style scoped>
.t0-tile {
  display: grid;
  gap: 8px;
  align-content: space-between;
  padding: 12px 14px;
  border: 1px solid var(--gs-divider);
  border-radius: 10px;
  background: var(--gs-surface);
}
.t0-tile.is-disabled {
  background: var(--gs-surface-2);
  opacity: 0.85;
}
.t0-tile__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.t0-tile__title {
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}
.t0-tile__desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--gs-fg-muted);
}
.t0-signals {
  display: grid;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--gs-divider);
  border-radius: 10px;
  background: var(--gs-surface-2);
}
.t0-signals__head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.t0-signals__list {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.t0-signals__item {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--gs-divider);
  background: var(--gs-surface);
}
.t0-log {
  display: grid;
  gap: 10px;
  padding-top: 12px;
  border-top: 1px dashed var(--gs-divider);
}
.t0-log__head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
}
.t0-log__list {
  display: grid;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.t0-log__item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--gs-surface-2);
}
</style>
