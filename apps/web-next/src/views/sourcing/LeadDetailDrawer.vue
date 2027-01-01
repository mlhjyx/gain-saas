<script setup lang="ts">
import { isLiveSupplierPortal } from '../../../../../packages/shared/src/qualified-delivery';
import { isUnknownOutcomeError, isUuid } from '@/utils/id';
import { safeExternalHref } from '@/utils/url';
import { normalizeScore, revisionLabel } from './presentation';
import { channelVisible, matchesLeadPackage, restriction } from './lead-visibility';
import { scoreValue, type ResultRow } from './run-results';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { acceptBody, type LeadEvidence } from '@/domains/customers/lead-eligibility';
import { canShowContactPhoto, hasDisplayableAvatar, type ContactAvatarRef } from '@/domains/customers/contact-avatar';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  ArrowUpRight,
  Ban,
  Building2,
  Check,
  ExternalLink,
  Globe,
  MapPin,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from '@lucide/vue';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { humanizeChannelType } from '@/utils/humanize-labels';
import { formatCountryLabel } from '@/utils/country';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';
import type { LeadListItem } from '@/api/domains/customers';
import {
  canAcceptLead,
  isCustomerStatus,
  sourcingApi,
  type SanctionsReviewInput,
  type SourcingRejectReason,
} from '@/api/domains/sourcing';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { useLeadWhatsAppProgress } from '@/components/chat/lead-wa-status';
import { CompanyDualBadge, CountryFlagSvg, FloatingCommandDock, IridescentBadge } from '@/components/visual';
import { CONFIRMED_STATUSES } from '@/domains/outreach/compose-handoff';
import LeadContactActions from '../customers/LeadContactActions.vue';
import { ChannelBrandIcon, GainosOpticalIcon } from '@/assets/brand';
import ContactAvatar from '@/components/customers/ContactAvatar.vue';
import EmployeeContactAvatars from '@/components/customers/EmployeeContactAvatars.vue';
import { toast, UiBadge, UiButton, UiDrawer } from '@/components/ui';
import { useSessionStore } from '@/stores/session';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  lead: LeadListItem | null;
  pageProgress?: ReturnType<typeof useLeadWhatsAppProgress>;
  docked?: boolean;
  resultRow?: ResultRow;
  contactRestricted?: boolean;
  checkingResult?: boolean;
}>();

const emit = defineEmits<{
  updated: [];
  accepted: [lead: LeadListItem, navigate: boolean];
  customer: [lead: LeadListItem];
}>();

const write = useWriteIntent();
const { t, locale } = useI18n();
const route = useRoute();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();

const generation = sessionStore.sessionGeneration;
let mounted = true;
onBeforeUnmount(() => { mounted = false; });

const isAdmin = computed(() => sessionStore.isAdmin);
const leadId = computed(() => props.lead?.id ?? null);

// ── 线索实证档案包真实查询 ──
const packageQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.leadPackage(leadId.value ?? 'none')),
  queryFn: async ({ signal, queryKey }) => {
    const pkg = await sourcingApi.getLeadPackage(queryKey[2], signal);
    if (pkg?.lead_id !== queryKey[2] || !matchesLeadPackage(pkg, props.lead)) throw new Error('Unrelated lead package');
    return pkg;
  },
  enabled: computed(() => open.value && Boolean(leadId.value)),
  staleTime: 0,
});

// Never display a cached package while a different or recently revoked assignment is being checked.
const pkg = computed(() => {
  const value = packageQuery.data.value;
  return open.value && packageQuery.isSuccess.value && !packageQuery.isFetching.value &&
    matchesLeadPackage(value, props.lead) ? value : null;
});
const ready = computed(() => !!props.lead && !!pkg.value && !props.checkingResult && generation === sessionStore.sessionGeneration);
function active(id: string | null) {
  return mounted && open.value && !!id && props.lead?.id === id && generation === sessionStore.sessionGeneration;
}
function refreshLeads() {
  if (generation !== sessionStore.sessionGeneration) return;
  if (mounted) emit('updated');
  else void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
}
const effectiveStatus = computed(() => String(pkg.value?.status || props.lead?.status || '').toLowerCase());
const displayedLead = computed<LeadEvidence>(() => ({ ...props.lead, ...pkg.value, status: effectiveStatus.value }));
const snapshotOnly = computed(() => !!props.resultRow && !props.resultRow.lead);
const alreadyAdded = computed(() => isCustomerStatus(effectiveStatus.value) || isCustomerStatus(props.lead?.status));
const blocked = computed(() => restriction(displayedLead.value) ||
  (!snapshotOnly.value && restriction(props.lead)) || props.resultRow?.limited ||
  (pkg.value && !alreadyAdded.value && displayedLead.value.fit?.verdict !== 'match' ? 'pending' : undefined));
const isSanctionsHold = computed(() => blocked.value === 'sanctions');
const access = computed(() => pkg.value?.memberContactAccess as {
  canAccessLead?: boolean; channelsRestrictedByAssignment?: boolean; assigned?: boolean;
} | undefined);
const channelsVisible = computed(() => !!pkg.value && !props.contactRestricted && !blocked.value && !snapshotOnly.value &&
  (access.value?.channelsRestrictedByAssignment === false || (isAdmin.value && !access.value)));
const acceptAllowed = computed(() => ready.value && !alreadyAdded.value && !snapshotOnly.value && !blocked.value &&
  canAcceptLead(props.lead) && canAcceptLead(displayedLead.value));
// A salesperson can explicitly rule out a pending buyer without granting any
// permission to add or contact them. Check both records for hard restrictions.
const canReject = computed(() => ready.value && !alreadyAdded.value && !snapshotOnly.value &&
  ![restriction(props.lead), restriction(displayedLead.value), props.resultRow?.limited]
    .some(reason => reason === 'suppressed' || reason === 'sanctions'));

// ── 企业信息与匹配评分提取 ──
const companyInfo = computed(() => {
  const raw = (pkg.value?.company as Record<string, unknown> | undefined) ?? null;
  const fallback = props.lead?.company ?? null;
  const name =
    (typeof raw?.name === 'string' && raw.name.trim()) ||
    fallback?.name?.trim() ||
    t('sourcing.leads.unknownCompany');
  const domain =
    (typeof raw?.domain === 'string' && raw.domain.trim()) ||
    fallback?.domain?.trim() ||
    null;
  const country =
    (typeof raw?.country === 'string' && raw.country.trim()) ||
    fallback?.country?.trim() ||
    null;
  const city =
    (typeof raw?.city === 'string' && raw.city.trim()) ||
    fallback?.city?.trim() ||
    null;
  const canonicalCompanyId =
    (typeof raw?.canonical_company_id === 'string' && raw.canonical_company_id) ||
    (typeof raw?.canonicalCompanyId === 'string' && raw.canonicalCompanyId) ||
    props.lead?.canonicalCompanyId ||
    fallback?.canonicalCompanyId ||
    fallback?.canonical_company_id ||
    null;
  const registeredAddress =
    typeof pkg.value?.registered_address === 'string' && pkg.value.registered_address.trim()
      ? pkg.value.registered_address.trim()
      : null;

  return { name, domain, country, city, canonicalCompanyId, registeredAddress };
});

const overview = computed(() => {
  const raw = pkg.value?.company_overview as Record<string, unknown> | undefined;
  const business = Array.isArray(raw?.main_business) ? raw.main_business.filter((value): value is string =>
    typeof value === 'string' && !!value.trim()) : [];
  return { business: business.slice(0, 3).join(' · '), description: typeof raw?.description === 'string' ? raw.description : '' };
});

function safeHttpUrl(raw: unknown) {
  return safeExternalHref(raw) ?? null;
}

const domainHref = computed(() => {
  const d = companyInfo.value.domain;
  if (!d) return null;
  if (/^https?:\/\//i.test(d)) return d;
  return `https://${d}`;
});

const totalScore = computed<number | null>(() => {
  const scores = pkg.value?.scores as Record<string, unknown> | undefined;
  return normalizeScore(props.lead?.totalScore) ?? normalizeScore(scores?.total);
});

const scoreDimensions = computed(() => {
  const scores = (pkg.value?.scores ?? props.lead?.scores) as Record<string, unknown> | null | undefined;
  if (!scores || typeof scores !== 'object') return [];
  const entries: Array<{ key: string; label: string; value: number }> = [];
  const defs: Array<{ key: string; labelKey: string }> = [
    { key: 'fit', labelKey: 'sourcing.drawer.dimFit' },
    { key: 'role', labelKey: 'sourcing.drawer.dimRole' },
    { key: 'intent', labelKey: 'sourcing.drawer.dimIntent' },
    { key: 'demand_proof', labelKey: 'sourcing.drawer.dimDemandProof' },
    { key: 'reachability', labelKey: 'sourcing.drawer.dimReachability' },
    { key: 'data_quality', labelKey: 'sourcing.drawer.dimDataQuality' },
  ];
  for (const def of defs) {
    const val = normalizeScore(scores[def.key]);
    if (val !== null) {
      entries.push({ key: def.key, label: t(def.labelKey), value: val });
    }
  }
  return entries;
});

const fitVerdictMeta = computed(() => {
  const fit = pkg.value?.fit as Record<string, unknown> | undefined;
  const raw = String(fit?.verdict ?? props.lead?.fitVerdict ?? '').toLowerCase();
  if (raw === 'match') return { label: t('sourcing.drawer.verdictMatch'), tone: 'success' as const };
  if (raw === 'weak') return { label: t('sourcing.drawer.verdictWeak'), tone: 'warning' as const };
  if (raw === 'mismatch') return { label: t('sourcing.drawer.verdictMismatch'), tone: 'danger' as const };
  return { label: t('sourcing.drawer.verdictPending'), tone: 'neutral' as const };
});

/** 过滤内部机器串与规则代码，仅保留对租户可读的自然语言理由 */
function isReadableRationale(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  // 屏蔽形如大写字母+数字+下划线的机器标识符与聚合串
  if (/^[A-Z][0-9]_[A-Z0-9_]+/.test(trimmed)) return false;
  if (/^[A-Z0-9_:-]{6,}$/.test(trimmed)) return false;
  if (/aggregate/i.test(trimmed) && !/\s/.test(trimmed)) return false;
  return true;
}

const humanReasons = computed<string[]>(() => {
  const fit = pkg.value?.fit as Record<string, unknown> | undefined;
  const rawList = Array.isArray(fit?.reasons) ? fit.reasons : [];
  const cleaned: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    // 去掉可能前置的 "X1: " 编号前缀，仅展示人话主体
    const stripped = item.replace(/^[A-Z]\d(?:_[A-Z0-9_]+)?\s*[:：-]\s*/i, '').trim();
    if (isReadableRationale(stripped) && !cleaned.includes(stripped)) {
      cleaned.push(stripped);
    }
  }
  return cleaned.slice(0, 6);
});

// ── 经营证据链提取 ──
interface EvidenceEntry {
  field: string;
  url: string | null;
  fetchedAt: string | null;
}

function evidenceLabel(field: string) {
  switch (field.toLowerCase()) {
    case 'company':
    case 'company_name':
    case 'name': return t('sourcing.drawer.evidenceCompany');
    case 'product':
    case 'products': return t('sourcing.drawer.evidenceProduct');
    case 'industry': return t('sourcing.drawer.evidenceIndustry');
    case 'registered_address': return t('sourcing.drawer.registeredAddress');
    case 'email':
    case 'phone':
    case 'website': return humanizeChannelType(field, locale.value);
    default: return /^[a-z0-9_.-]+$/i.test(field) ? t('sourcing.drawer.evidenceBusiness') : field;
  }
}

const evidenceList = computed<EvidenceEntry[]>(() => {
  const sources = (pkg.value?.company_overview as Record<string, unknown> | undefined)?.sources;
  const raw = [...(Array.isArray(pkg.value?.evidence) ? pkg.value.evidence : []), ...(Array.isArray(sources) ? sources : [])];
  const seen = new Set<string>();
  const out: EvidenceEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const field = typeof rec.field === 'string' ? rec.field.trim() : '';
    const url = safeHttpUrl(rec.source_url ?? rec.sourceUrl);
    const fetchedAt = typeof rec.fetched_at === 'string' ? rec.fetched_at : null;
    if (!field || (!channelsVisible.value && ['email', 'phone', 'contact', 'contact_form'].includes(field.toLowerCase()))) continue;
    const key = `${field}|${url ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ field, url, fetchedAt });
  }
  return out.slice(0, 8);
});

// ── 公开渠道与联系人预览（推测姓名/渠道标「待核」） ──
interface ChannelPreviewItem {
  value: string;
  inferred: boolean;
}

const avatarCompanyId = computed(() => {
  if (!ready.value || !channelsVisible.value || access.value?.canAccessLead !== true ||
      !sessionStore.workspaceId || !isUuid(leadId.value)) return;

  const company = pkg.value?.company as Record<string, unknown> | undefined;
  const id = company?.canonical_company_id ?? company?.canonicalCompanyId;
  const knownIds = [company?.canonical_company_id, company?.canonicalCompanyId,
    props.lead?.canonical_company_id, props.lead?.canonicalCompanyId,
    props.lead?.company?.canonical_company_id, props.lead?.company?.canonicalCompanyId];
  if (isUuid(id) && knownIds.every(known => known == null || known === id)) return id;
});
const outreachLead = computed(() => ready.value && !sessionStore.isIdentityOnly && !snapshotOnly.value && !blocked.value &&
  channelsVisible.value && (isAdmin.value || access.value?.canAccessLead === true) &&
  CONFIRMED_STATUSES.includes(String(pkg.value?.status).toUpperCase()) &&
  (avatarCompanyId.value || (isAdmin.value && !access.value && companyInfo.value.canonicalCompanyId))
    ? leadId.value : null);
const singleProgress = useLeadWhatsAppProgress(() => !props.pageProgress && outreachLead.value ? [outreachLead.value] : []);
const progress = computed(() => props.pageProgress ?? singleProgress);
const sources = ref<HTMLDetailsElement>();
function showSources() {
  if (!sources.value) return;
  sources.value.open = true;
  sources.value.scrollIntoView({ block: 'nearest' });
  sources.value.querySelector('summary')?.focus({ preventScroll: true });
}
const adminAvatarCompanyId = computed(() => isAdmin.value ? avatarCompanyId.value : undefined);
const assignedAvatarLeadId = computed(() =>
  avatarCompanyId.value && sessionStore.snapshot?.role === 'member' &&
  !sessionStore.isIdentityOnly && access.value?.assigned === true ? leadId.value : null,
);

// Read one authorized company detail for the open drawer. Keep this result scoped to the lead.
const adminDetails = useQuery({
  queryKey: computed(() => [...queryKeys.sourcing.all, 'contact-preview', generation,
    leadId.value, adminAvatarCompanyId.value] as const),
  queryFn: async ({ signal, queryKey: [, , , expectedLeadId, expectedCompanyId] }) => {
    const { adminCustomersApi } = await import('@/api/domains/customers-admin');
    if (!expectedCompanyId || expectedCompanyId !== adminAvatarCompanyId.value || expectedLeadId !== leadId.value) {
      throw new DOMException('Contact access changed', 'AbortError');
    }
    const detail = await adminCustomersApi.fetchCompanyDetail(expectedCompanyId, signal);
    if (detail?.company?.id !== expectedCompanyId) throw new Error('Unrelated company detail');
    return { leadId: expectedLeadId, company: detail.company };
  },
  enabled: computed(() => !!adminAvatarCompanyId.value),
  staleTime: 0,
  gcTime: 0,
  retry: false,
});

interface ContactPreviewItem {
  contactId?: string;
  person?: ContactAvatarRef;
  photoEligible: boolean;
  name: string;
  title: string | null;
  email: string | null;
  inferred: boolean;
}

function contactPreviewItem(item: unknown, companyId?: string): ContactPreviewItem | undefined {
  if (!item || typeof item !== 'object') return;
  const rec = item as Record<string, unknown>;
  if (!channelVisible(rec) || (companyId && [rec.companyId, rec.company_id]
    .some(id => id != null && id !== companyId))) return;

  const name =
    (typeof rec.fullName === 'string' && rec.fullName.trim()) ||
    (typeof rec.full_name === 'string' && rec.full_name.trim()) ||
    (typeof rec.name === 'string' && rec.name.trim()) || '';
  const title =
    (typeof rec.title === 'string' && rec.title.trim()) ||
    (typeof rec.role === 'string' && rec.role.trim()) || null;
  const email = typeof rec.email === 'string' && rec.email.trim() ? rec.email.trim() : null;
  if (!name && !email) return;

  const provenance = String(rec.provenance ?? rec.source ?? rec.verificationStatus ?? rec.status ?? '').toLowerCase();
  const inferred = rec.nameDerivedPendingReview === true || rec.inferred === true ||
    rec.guessed === true || rec.isInferred === true ||
    ['infer', 'guess', 'pending', 'unverified'].some(status => provenance.includes(status));
  const id = rec.id ?? rec.contactId ?? rec.contact_id;
  const contactId = isUuid(id) && [rec.id, rec.contactId, rec.contact_id].every(known => known == null || known === id)
    ? id : undefined;
  const affiliation = rec.affiliationStatus ?? rec.affiliation_status;
  return { contactId, name: name || title || '—', title, email, photoEligible: canShowContactPhoto(rec),
    inferred: inferred || affiliation === 'FORMER_SUSPECTED' || affiliation === 'PENDING_VERIFY' };
}

const contactPreview = computed(() => {
  if (!isAdmin.value || !channelsVisible.value || access.value?.canAccessLead !== true) return [];
  const previews = [pkg.value?.contacts, pkg.value?.contact_previews, pkg.value?.key_contacts].find(Array.isArray) ?? [];
  const companyId = adminAvatarCompanyId.value;
  const company = adminDetails.data.value?.company;
  const authorized = companyId && adminDetails.isSuccess.value && !adminDetails.isFetching.value &&
    adminDetails.data.value?.leadId === leadId.value && company?.id === companyId;
  const canonicalRows = authorized && company?.status?.toUpperCase() !== 'SUPPRESSED' && Array.isArray(company?.contacts) ? company.contacts : [];

  // Use only exact contact IDs. Duplicate rows for an ID cannot establish a photo identity.
  const seen = new Set<string>();
  const people = new Map<string, ContactAvatarRef>();
  const canonical = canonicalRows.flatMap(row => {
    const contact = contactPreviewItem(row, companyId);
    if (!contact) return [];
    const { contactId } = contact;
    if (contactId) {
      if (seen.has(contactId)) people.delete(contactId);
      else if (contact.photoEligible && row.id === contactId && typeof row.fullName === 'string' && row.fullName.trim()) {
        people.set(contactId, { contactId, fullName: row.fullName.trim(), avatarUrl: row.avatarUrl ?? null });
      }
      seen.add(contactId);
    }
    return [contact];
  });
  const contacts = previews.length
    ? previews.map(row => contactPreviewItem(row, companyInfo.value.canonicalCompanyId ?? undefined))
      .filter((contact): contact is ContactPreviewItem => !!contact)
    : canonical;
  return contacts
    .map(contact => {
      const person = contact.contactId && contact.photoEligible ? people.get(contact.contactId) : undefined;
      return { ...contact, person: person?.fullName === contact.name ? person : undefined };
    })
    .sort((a, b) =>
      Number(a.inferred) - Number(b.inferred) ||
      Number(hasDisplayableAvatar(b.person, b.contactId)) - Number(hasDisplayableAvatar(a.person, a.contactId)))
    .slice(0, 6);
});

const channelPreview = computed(() => {
  if (!channelsVisible.value) return { emails: [], phones: [], forms: [], portals: [], socials: [], contacts: [] };
  const rawChannels = Array.isArray(pkg.value?.company_channels)
    ? (pkg.value.company_channels as Array<Record<string, unknown>>)
    : [];
  const emails: ChannelPreviewItem[] = [];
  const phones: ChannelPreviewItem[] = [];
  const forms: string[] = [];
  const portals = new Set<string>();
  const seenEmail = new Set<string>();
  const seenPhone = new Set<string>();

  for (const ch of rawChannels) {
    if (!channelVisible(ch)) continue;
    const kind = String(ch.channel ?? '').toLowerCase();
    const val = typeof ch.value === 'string' ? ch.value.trim() : '';
    const status = String(ch.status ?? '').toUpperCase();
    if (!val || status === 'INVALID' || status === 'BLOCKED') continue;
    const inferred = ch.review === 'PENDING' || (status !== 'VALID' && status !== 'VERIFIED');

    if (kind === 'supplier_portal') {
      if ((isAdmin.value || access.value?.assigned) && isLiveSupplierPortal(ch)) portals.add(val);
    } else if (kind === 'form_url') {
      const url = safeHttpUrl(val);
      if (url && !forms.includes(url)) forms.push(url);
    } else if (kind === 'email' && !seenEmail.has(val.toLowerCase())) {
      seenEmail.add(val.toLowerCase());
      emails.push({ value: val, inferred });
    } else if (kind === 'phone' && !seenPhone.has(val)) {
      seenPhone.add(val);
      phones.push({ value: val, inferred });
    }
  }

  const suggested = pkg.value?.suggested_contact_path as Record<string, unknown> | null | undefined;
  const suggestedUrl = safeHttpUrl(suggested?.url);
  if (suggestedUrl && suggested?.kind === 'contact_form' && channelVisible(suggested) && !forms.includes(suggestedUrl)) forms.push(suggestedUrl);

  const rawPoints = Array.isArray(pkg.value?.contact_points)
    ? (pkg.value.contact_points as Array<Record<string, unknown>>)
    : [];
  for (const pt of rawPoints) {
    if (pt?.kind !== 'contact_form' || !channelVisible(pt)) continue;
    const url = safeHttpUrl(pt.url);
    if (url && !forms.includes(url)) forms.push(url);
  }

  const socials: Array<{ platform: string; url: string }> = [];
  const rawSocials = Array.isArray(pkg.value?.social_profiles)
    ? (pkg.value.social_profiles as Array<Record<string, unknown>>)
    : [];
  for (const s of rawSocials) {
    if (!channelVisible(s)) continue;
    const url = safeHttpUrl(s.url);
    const platform = typeof s.platform === 'string' ? s.platform.trim() : 'Social';
    if (url) socials.push({ platform, url });
  }

  return {
    emails: emails.slice(0, 4),
    phones: phones.slice(0, 3),
    forms: forms.slice(0, 2),
    portals: [...portals],
    socials: socials.slice(0, 4),
    contacts: contactPreview.value,
  };
});

const hasAnyChannelOrContact = computed(
  () =>
    channelPreview.value.emails.length > 0 ||
    channelPreview.value.phones.length > 0 ||
    channelPreview.value.portals.length > 0 ||
    channelPreview.value.forms.length > 0 ||
    channelPreview.value.socials.length > 0 ||
    channelPreview.value.contacts.length > 0,
);

const hasInferredItem = computed(
  () =>
    channelPreview.value.contacts.some((c) => c.inferred) ||
    channelPreview.value.emails.some((e) => e.inferred),
);

// ── 制裁元数据 ──
const sanctionsMeta = computed(() => {
  const raw = pkg.value?.sanctions as Record<string, unknown> | undefined;
  return {
    status: String(raw?.status ?? '').toLowerCase(),
    screenedAt: typeof raw?.screened_at === 'string' ? raw.screened_at : null,
  };
});

// ── 操作表单状态 ──
const showRejectPanel = ref(false);
const selectedRejectReason = ref<SourcingRejectReason>('WRONG_PRODUCT');
const rejectNote = ref('');
const sanctionsNote = ref('');

watch(
  () => [open.value, props.lead?.id],
  () => {
    showRejectPanel.value = false;
    selectedRejectReason.value = 'WRONG_PRODUCT';
    rejectNote.value = '';
    sanctionsNote.value = '';
  },
);

const rejectReasonPresets = computed<Array<{ code: SourcingRejectReason; label: string }>>(() => [
  { code: 'WRONG_PRODUCT', label: t('sourcing.drawer.rejectReasonProduct') },
  { code: 'NOT_TARGET_ROLE', label: t('sourcing.drawer.rejectReasonCompetitor') },
  { code: 'WRONG_COUNTRY', label: t('sourcing.drawer.rejectReasonRegion') },
  { code: 'TOO_SMALL', label: t('sourcing.drawer.rejectReasonSmall') },
  { code: 'ALREADY_KNOWN', label: t('sourcing.drawer.rejectReasonKnown') },
  { code: 'OTHER', label: t('sourcing.drawer.rejectReasonOther') },
]);

// ── 采纳 Mutation（严格走 canAcceptLead 门禁） ──
const acceptMutation = useMutation({
  mutationFn: async (target: string | null) => {
    if (!active(target) || !props.lead || !acceptAllowed.value) throw new Error('Lead evidence unavailable');
    const lead = displayedLead.value;
    const { id } = props.lead;
    const origin = route.fullPath;
    const snapshot = { ...props.lead, canonicalCompanyId: companyInfo.value.canonicalCompanyId ?? undefined,
      company: { ...props.lead.company, name: companyInfo.value.name } };
    const receipt = await write(`lead:accept:${id}`, acceptBody(lead), (body, idempotencyKey) =>
      sourcingApi.acceptLead(id, body, { idempotencyKey, leadSnapshot: lead }));
    return { origin, generation, snapshot: { ...snapshot, canonicalCompanyId: receipt.canonicalCompanyId || snapshot.canonicalCompanyId } };
  },
  onSuccess: ({ origin, generation, snapshot }) => {
    if (generation !== sessionStore.sessionGeneration) return;
    if (!mounted) {
      refreshLeads();
      void queryClient.invalidateQueries({ queryKey: queryKeys.customers.all });
      return;
    }
    const current = active(snapshot.id) && route.fullPath === origin;
    emit('accepted', snapshot, current);
    if (current) open.value = false;
  },
  onError: (err, target) => {
    if (generation !== sessionStore.sessionGeneration) return;
    if (err instanceof ApiError && (err.status === 409 || /REVISION|MISMATCH/.test(err.engineCode ?? err.code))) {
      toast.error(t('sourcing.leads.reconfirm'));
      if (active(target)) open.value = false;
      refreshLeads();
      return;
    }
    if (isUnknownOutcomeError(err)) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
      void queryClient.invalidateQueries({ queryKey: queryKeys.customers.all });
      toast.error(t('sourcing.results.acceptUnknown'));
      return;
    }
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.leads.acceptFailed'));
  },
});

// ── 排除 Mutation ──
const rejectMutation = useMutation({
  mutationFn: (target: string | null) => {
    if (!active(target) || !props.lead || !canReject.value || acceptMutation.isPending.value) return Promise.reject(new Error('No eligible lead'));
    const chosenLabel =
      rejectReasonPresets.value.find((p) => p.code === selectedRejectReason.value)?.label ??
      selectedRejectReason.value;
    const id = props.lead.id;
    return write(`lead:reject:${id}`,
      {
        reasonCode: selectedRejectReason.value,
        reason: rejectNote.value.trim() || chosenLabel,
      },
      (body, key) => sourcingApi.rejectLead(id, body, key),
    );
  },
  onSuccess: (_, target) => {
    if (generation !== sessionStore.sessionGeneration) return;
    toast.success(t('sourcing.drawer.rejectSuccess'));
    if (active(target)) open.value = false;
    refreshLeads();
  },
  onError: (err) => {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.drawer.rejectFailed'));
  },
});

// ── Admin 专属制裁复核 Mutation ──
const sanctionsMutation = useMutation({
  mutationFn: ({ target, decision }: { target: string | null; decision: SanctionsReviewInput['decision'] }) => {
    if (!active(target) || !props.lead || !isAdmin.value || !ready.value || !isSanctionsHold.value || snapshotOnly.value) {
      return Promise.reject(new Error('Admin role required'));
    }
    return sourcingApi.reviewLeadSanctions(props.lead.id, {
      decision,
      ...(sanctionsNote.value.trim() ? { note: sanctionsNote.value.trim() } : {}),
    });
  },
  onSuccess: (_res, { decision }) => {
    if (generation !== sessionStore.sessionGeneration) return;
    toast.success(
      decision === 'cleared_false_positive'
        ? t('sourcing.drawer.sanctionsClearSuccess')
        : t('sourcing.drawer.sanctionsConfirmSuccess'),
    );
    refreshLeads();
  },
  onError: (err) => {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.drawer.sanctionsFailed'));
  },
});

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = dayjs(iso);
  return parsed.isValid() ? parsed.format('YYYY-MM-DD HH:mm') : '—';
}

function handleOpenCustomerDetail() {
  if (!props.lead || (!alreadyAdded.value && (!ready.value || !!blocked.value))) return;
  emit('customer', { ...props.lead, canonicalCompanyId: companyInfo.value.canonicalCompanyId ?? undefined });
  open.value = false;
}
</script>

<template>
  <UiDrawer
    v-model:open="open"
    size="lg"
    :title="t('sourcing.directory.companyInfo')"
    :docked="docked"
    data-gs="sourcing-lead-drawer"
  >
    <div :key="leadId ?? 'none'" class="@container space-y-5 pb-6 [overflow-wrap:anywhere]">
      <div class="flex items-center gap-3">
        <CompanyDualBadge :stable-id="companyInfo.canonicalCompanyId || leadId || ''" :name="companyInfo.name" />
        <div class="min-w-0 space-y-1">
          <h2 class="font-display text-xl leading-tight font-semibold [overflow-wrap:anywhere]">
            {{ companyInfo.name || t('sourcing.leads.unknownCompany') }}
          </h2>
          <p class="text-sm text-ink-secondary [overflow-wrap:anywhere]">
            <CountryFlagSvg v-if="companyInfo.country" class="mr-1" :iso="companyInfo.country" decorative />
            {{ [formatCountryLabel(companyInfo.country, locale, false), companyInfo.city].filter(Boolean).join(' · ') }}
          </p>
        </div>
      </div>
      <div class="space-y-2 border-b border-border-subtle pb-5">
        <p v-if="overview.business" class="text-sm font-medium text-ink-primary">{{ overview.business }}</p>
        <p v-if="overview.description" class="text-[13px] leading-relaxed text-ink-secondary">{{ overview.description }}</p>
        <div class="flex flex-wrap items-center gap-2">
          <UiBadge :tone="fitVerdictMeta.tone" dot>
            {{ fitVerdictMeta.label }}
          </UiBadge>
          <span
            v-if="totalScore !== null"
            :class="totalScore >= 75 ? 'gs-triad-mint' : totalScore >= 50 ? 'gs-triad-amber' : 'gs-triad-slate'"
            class="gs-tabular"
          >
            {{ t('sourcing.leads.scoreLabel', { score: totalScore }) }}
          </span>
          <a
            v-if="domainHref && safeExternalHref(domainHref)"
            :href="safeExternalHref(domainHref)"
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex items-center gap-1 text-xs font-medium text-brand-ink hover:underline"
          >
            <Globe class="size-3.5" aria-hidden="true" />
            <span>{{ companyInfo.domain }}</span>
            <ExternalLink class="size-3" aria-hidden="true" />
          </a>
        </div>

        <div v-if="resultRow" class="flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-muted">
          <span>{{ t('sourcing.results.thisRun') }} · {{ t('sourcing.results.filter.' + resultRow.bucket) }} · {{ scoreValue(resultRow.score) ?? '—' }}</span>
          <span>{{ t('sourcing.results.latest') }} · {{ scoreValue(resultRow.now) ?? '—' }}</span>
        </div>
        <UiButton
          v-if="!alreadyAdded && ready && !blocked && !snapshotOnly"
          variant="outline"
          size="xs"
          data-gs="sourcing-drawer-open-customer"
          @click="handleOpenCustomerDetail"
        >
          <span>
            {{
              isAdmin && companyInfo.canonicalCompanyId
                ? t('sourcing.drawer.openCustomerCompany')
                : t('sourcing.drawer.openCustomerLead')
            }}
          </span>
          <ArrowUpRight class="size-3.5" />
        </UiButton>
      </div>

      <!-- 加载与错误态 -->
      <div
        v-if="packageQuery.isPending.value || packageQuery.isFetching.value"
        class="space-y-3 rounded-md border border-border-subtle bg-shell/60 p-5"
        data-gs="sourcing-drawer-loading"
      >
        <div class="h-4 w-2/5 animate-pulse rounded bg-surface-subtle" />
        <div class="h-3 w-full animate-pulse rounded bg-surface-subtle" />
        <div class="h-3 w-4/5 animate-pulse rounded bg-surface-subtle" />
        <p class="pt-1 text-xs text-ink-muted">{{ t('sourcing.drawer.loading') }}</p>
      </div>

      <div
        v-else-if="packageQuery.isError.value || !pkg"
        class="gs-panel-brass flex items-center justify-between gap-3 px-4 py-3"
        data-gs="sourcing-drawer-error"
      >
        <p class="text-xs font-medium">{{ t('sourcing.drawer.loadError') }}</p>
        <UiButton variant="outline" size="xs" @click="packageQuery.refetch()">
          <RefreshCw class="size-3.5" />
          {{ t('sourcing.drawer.retry') }}
        </UiButton>
      </div>

      <template v-else>
        <!-- Admin 专属制裁复核区（普通 Member 彻底隐藏，零 403） -->
        <section
          v-if="isAdmin && isSanctionsHold && ready && !snapshotOnly"
          class="gs-panel-cinnabar space-y-3.5 p-4"
          data-gs="sourcing-drawer-sanctions-review"
        >
          <div class="flex items-start gap-2.5">
            <ShieldAlert class="mt-0.5 size-4 shrink-0 text-cinnabar-accent" aria-hidden="true" />
            <div class="min-w-0 flex-1 space-y-1">
              <h3 class="text-sm font-semibold text-cinnabar-ink">
                {{ t('sourcing.drawer.sectionSanctions') }}
              </h3>
              <p class="text-xs leading-relaxed text-cinnabar-ink/90">
                {{ t('sourcing.drawer.sanctionsDesc') }}
              </p>
              <p class="text-xs text-cinnabar-ink/80">
                {{ t('sourcing.drawer.sanctionsStatusLabel') }}：{{ sanctionsMeta.status === 'confirmed_true_hit'
                  ? t('sourcing.drawer.sanctionsConfirmed')
                  : sanctionsMeta.status === 'blocked'
                    ? t('sourcing.drawer.sanctionsBlocked')
                    : t('sourcing.leads.statusSanctionsHold') }}
                <span v-if="sanctionsMeta.screenedAt">
                  · {{ t('sourcing.drawer.sanctionsScreenedAt', { date: formatDate(sanctionsMeta.screenedAt) }) }}
                </span>
              </p>
            </div>
          </div>

          <div class="space-y-1.5">
            <label class="block text-xs font-medium text-cinnabar-ink" for="sanctions-review-note">
              {{ t('sourcing.drawer.sanctionsNoteLabel') }}
            </label>
            <textarea
              id="sanctions-review-note"
              v-model="sanctionsNote"
              rows="2"
              :placeholder="t('sourcing.drawer.sanctionsNotePlaceholder')"
              class="w-full rounded-sm border border-cinnabar-border bg-surface px-3 py-2 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
            />
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <UiButton
              variant="emerald"
              size="xs"
              :loading="sanctionsMutation.isPending.value"
              data-gs="sourcing-sanctions-clear-btn"
              @click="sanctionsMutation.mutate({ target: leadId, decision: 'cleared_false_positive' })"
            >
              <ShieldCheck class="size-3.5" />
              {{ t('sourcing.drawer.sanctionsClearBtn') }}
            </UiButton>
            <UiButton
              variant="danger"
              size="xs"
              :loading="sanctionsMutation.isPending.value"
              data-gs="sourcing-sanctions-confirm-btn"
              @click="sanctionsMutation.mutate({ target: leadId, decision: 'confirmed_true_hit' })"
            >
              <Ban class="size-3.5" />
              {{ t('sourcing.drawer.sanctionsConfirmBtn') }}
            </UiButton>
          </div>
        </section>

        <!-- 1. 企业概况与匹配理由 -->
        <section class="space-y-3 rounded-xl bg-[var(--gs-irid-lav)]/40 p-4" data-gs="sourcing-drawer-overview">
          <div class="flex items-center gap-2">
            <IridescentBadge :size="32" icon="sparkles" />
            <h3 class="font-display text-base font-semibold text-ink-primary">
              {{ t('sourcing.directory.basis') }}
            </h3>
          </div>

          <div class="space-y-3">
            <div v-if="companyInfo.registeredAddress" class="flex items-start gap-2 text-xs text-ink-secondary">
              <MapPin class="mt-0.5 size-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
              <span>
                <strong class="font-medium text-ink-primary">{{ t('sourcing.drawer.registeredAddress') }}：</strong>
                {{ companyInfo.registeredAddress }}
              </span>
            </div>

            <ul v-if="humanReasons.length > 0" class="space-y-2">
              <li
                v-for="(reason, idx) in humanReasons"
                :key="idx"
                class="flex items-start gap-2 text-xs leading-relaxed text-ink-secondary"
              >
                <span class="gs-dot gs-dot-brand mt-1.5" aria-hidden="true" />
                <span>{{ reason }}</span>
              </li>
            </ul>
            <p v-else-if="!overview.business && !overview.description" class="text-xs leading-relaxed text-ink-muted">
              {{ t('sourcing.drawer.noRationale') }}
            </p>
          </div>
        </section>

        <!-- 2. 多维匹配评分条 -->
        <details v-if="scoreDimensions.length > 0" class="space-y-3 text-[13px]" data-gs="sourcing-drawer-scores">
          <summary class="cursor-pointer font-medium text-ink-secondary">{{ t('sourcing.directory.scores') }}</summary>
          <div class="grid grid-cols-1 gap-2.5 @sm:grid-cols-2">
            <div
              v-for="dim in scoreDimensions"
              :key="dim.key"
              class="space-y-2 py-2"
            >
              <div class="flex items-center justify-between text-xs">
                <span class="text-ink-secondary">{{ dim.label }}</span>
                <span class="gs-tabular font-semibold text-ink-primary">{{ dim.value }}</span>
              </div>
              <div class="h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
                <div
                  class="h-full rounded-full transition-[width] duration-200"
                  :class="dim.value >= 75 ? 'bg-pine-accent' : dim.value >= 50 ? 'bg-brass-metal' : 'bg-ink-muted'"
                  :style="{ width: `${dim.value}%` }"
                />
              </div>
            </div>
          </div>
        </details>

        <div v-if="evidenceList.some(item => item.url)" class="flex flex-wrap gap-2">
          <a v-for="item in evidenceList.filter(entry => entry.url).slice(0, 3)" :key="item.field + item.url"
            :href="safeExternalHref(item.url)" target="_blank" rel="noopener noreferrer"
            class="inline-flex items-center gap-1 rounded-full border border-border-subtle px-2.5 py-1 text-xs text-ink-secondary hover:text-brand-ink">
            {{ evidenceLabel(item.field) }} <ExternalLink :size="12" />
          </a>
        </div>
        <details ref="sources" class="space-y-3 text-[13px]" data-gs="sourcing-drawer-evidence">
          <summary class="cursor-pointer font-medium text-ink-secondary">{{ t('sourcing.directory.sources') }}</summary>
          <div
            v-if="evidenceList.length > 0"
            class="gs-clean-list"
          >
            <div
              v-for="(item, idx) in evidenceList"
              :key="idx"
              class="gs-clean-list-row"
            >
              <div class="min-w-0 flex-1 space-y-0.5">
                <p class="truncate text-xs font-medium text-ink-primary">
                  {{ evidenceLabel(item.field) }}
                </p>
                <p v-if="item.fetchedAt" class="text-[11px] text-ink-muted">
                  {{ t('sourcing.drawer.evidenceFetchedAt', { date: formatDate(item.fetchedAt) }) }}
                </p>
              </div>
              <a
                v-if="item.url"
                :href="safeExternalHref(item.url)"
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-brand-ink hover:underline"
              >
                <span>{{ t('sourcing.drawer.openSourceLink') }}</span>
                <ExternalLink class="size-3" aria-hidden="true" />
              </a>
            </div>
          </div>

          <div v-else class="rounded-md border border-border-subtle bg-shell/60 px-4 py-3.5 space-y-1">
            <p class="text-xs font-medium text-ink-primary">{{ t('sourcing.drawer.noEvidenceTitle') }}</p>
            <p class="text-xs text-ink-muted">{{ t('sourcing.drawer.noEvidenceDesc') }}</p>
          </div>
        </details>

        <!-- 4. 公开渠道与联系人预览（推测联系人明确标「待核」） -->
        <section class="space-y-3 border-t border-border-subtle pt-5" data-gs="sourcing-drawer-channels">
          <div class="flex items-center gap-2">
            <GainosOpticalIcon name="contacts" :size="18" />
            <h3 class="font-display text-base font-semibold text-ink-primary">
              {{ t('sourcing.directory.who') }}
            </h3>
          </div>

          <p v-if="alreadyAdded" class="flex items-center gap-2 text-sm font-medium text-pine-ink">
            <Building2 :size="16" />{{ t('sourcing.directory.already') }}
          </p>
          <p v-if="access?.canAccessLead === false" class="text-[13px] leading-relaxed text-ink-muted">{{ t('sourcing.directory.assigned') }}</p>
          <EmployeeContactAvatars v-if="assignedAvatarLeadId" :key="assignedAvatarLeadId" :lead-id="assignedAvatarLeadId" />
          <p v-if="blocked" role="status" class="rounded-md bg-tray-warm p-3 text-[13px] leading-relaxed text-brass-ink">
            {{ t('sourcing.directory.' + blocked + 'Note') }}
          </p>
          <p v-else-if="snapshotOnly" class="text-[13px] text-ink-muted">{{ t('sourcing.directory.snapshotOnly') }}</p>
          <p v-else-if="!channelsVisible" class="text-[13px] text-ink-muted">
            {{ t(contactRestricted ? 'sourcing.results.restricted' : 'sourcing.directory.notVisible') }}
          </p>
          <div v-else-if="hasAnyChannelOrContact" class="space-y-3">
            <div v-if="hasInferredItem" class="gs-panel-brass px-3 py-2 text-xs">
              {{ t('sourcing.drawer.inferredNotice') }}
            </div>

            <!-- 联系人列表 -->
            <div v-if="channelPreview.contacts.length > 0" class="space-y-2">
              <p class="text-xs font-medium text-ink-muted">{{ t('sourcing.drawer.contactPreviewTitle') }}</p>
              <div class="space-y-1.5">
                <div
                  v-for="(contact, idx) in channelPreview.contacts"
                  :key="`${contact.contactId ?? 'unlinked'}:${idx}`"
                  class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle py-3"
                >
                  <div class="flex min-w-0 items-center gap-2">
                    <ContactAvatar size="sm" :person="contact.person" :expected-id="contact.contactId" :fallback="contact.name" />
                    <div class="min-w-0">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="text-xs font-semibold text-ink-primary">{{ contact.name }}</span>
                        <span
                          v-if="contact.inferred"
                          class="gs-inference-tag"
                          data-gs="sourcing-contact-inferred-badge"
                        >
                          {{ t('sourcing.drawer.inferredBadge') }}
                        </span>
                      </div>
                      <p v-if="contact.title" class="truncate text-[11px] text-ink-muted">
                        {{ contact.title }}
                      </p>
                    </div>
                  </div>
                  <span v-if="contact.email" class="break-all text-sm text-ink-secondary">
                    {{ contact.email }}
                  </span>
                </div>
              </div>
            </div>

            <!-- 公开邮箱 / 电话 / 询盘入口 / 社媒 -->
            <div class="grid grid-cols-1 gap-3 @sm:grid-cols-2">
              <div v-if="channelPreview.emails.length > 0" class="space-y-1.5">
                <p class="flex items-center gap-1.5 text-xs font-medium text-ink-muted">
                  <ChannelBrandIcon name="email" :size="16" />
                  {{ t('sourcing.directory.publicEmail') }}
                </p>
                <ul class="space-y-1">
                  <li
                    v-for="item in channelPreview.emails"
                    :key="item.value"
                    class="flex flex-wrap items-center gap-1.5 font-mono text-xs text-ink-primary"
                  >
                    <span class="break-all">{{ item.value }}</span>
                    <span v-if="item.inferred" class="gs-inference-tag">
                      {{ t('sourcing.drawer.inferredBadge') }}
                    </span>
                  </li>
                </ul>
                <p class="pt-1 text-xs leading-relaxed text-ink-secondary">{{ t('sourcing.directory.shared') }}</p>
              </div>

              <div v-if="channelPreview.phones.length > 0" class="space-y-1.5">
                <p class="flex items-center gap-1.5 text-xs font-medium text-ink-muted">
                  <ChannelBrandIcon name="phone" :size="16" />
                  {{ t('sourcing.drawer.channelPhone') }}
                </p>
                <ul class="space-y-1">
                  <li
                    v-for="item in channelPreview.phones"
                    :key="item.value"
                    class="flex flex-wrap items-center gap-1.5 font-mono text-xs text-ink-primary"
                  >
                    <span>{{ item.value }}</span>
                    <span v-if="item.inferred" class="gs-inference-tag">
                      {{ t('sourcing.drawer.inferredBadge') }}
                    </span>
                  </li>
                </ul>
              </div>

              <div v-if="channelPreview.portals.length" class="space-y-1.5">
                <p class="text-xs font-medium text-ink-muted">{{ t('workbench.detail.channels.supplierPortal') }}</p>
                <a v-for="url in channelPreview.portals" :key="url" :href="safeExternalHref(url)"
                  target="_blank" rel="noopener noreferrer"
                  class="flex items-center gap-1 break-all text-xs text-brand-ink hover:underline">
                  {{ url }} <ExternalLink class="size-3 shrink-0" aria-hidden="true" />
                </a>
              </div>

              <div v-if="channelPreview.forms.length > 0" class="space-y-1.5">
                <p class="flex items-center gap-1.5 text-xs font-medium text-ink-muted">
                  <Building2 class="size-3.5" aria-hidden="true" />
                  {{ t('sourcing.drawer.channelForm') }}
                </p>
                <ul class="space-y-1">
                  <li v-for="url in channelPreview.forms" :key="url">
                    <a
                      :href="safeExternalHref(url)"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="inline-flex items-center gap-1 break-all text-xs text-brand-ink hover:underline"
                    >
                      <span>{{ url }}</span>
                      <ExternalLink class="size-3 shrink-0" aria-hidden="true" />
                    </a>
                  </li>
                </ul>
              </div>

              <div v-if="channelPreview.socials.length > 0" class="space-y-1.5">
                <p class="flex items-center gap-1.5 text-xs font-medium text-ink-muted">
                  <Globe class="size-3.5" aria-hidden="true" />
                  {{ t('sourcing.drawer.channelSocial') }}
                </p>
                <div class="flex flex-wrap gap-1.5">
                  <a
                    v-for="social in channelPreview.socials"
                    :key="social.url"
                    :href="safeExternalHref(social.url)"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="gs-badge gs-badge-neutral hover:border-border-strong"
                  >
                    <span>{{ humanizeChannelType(social.platform, locale) }}</span>
                    <ExternalLink class="size-3" aria-hidden="true" />
                  </a>
                </div>
              </div>
            </div>
          </div>

          <div v-else class="rounded-md border border-border-subtle bg-shell/60 px-4 py-3.5 space-y-1">
            <p class="text-xs font-medium text-ink-primary">{{ t('sourcing.drawer.noChannelsTitle') }}</p>
            <p class="text-xs text-ink-muted">{{ t('sourcing.drawer.noChannelsDesc') }}</p>
          </div>
        </section>

        <!-- 5. 排除线索原因展开面板 -->
        <section
          v-if="showRejectPanel && canReject"
          class="space-y-3 rounded-md border border-border-default bg-shell p-4"
          data-gs="sourcing-drawer-reject-panel"
        >
          <p class="text-xs font-semibold text-ink-primary">
            {{ t('sourcing.drawer.rejectPanelTitle') }}
          </p>
          <div class="flex flex-wrap gap-2">
            <button
              v-for="preset in rejectReasonPresets"
              :key="preset.code"
              type="button"
              class="cursor-pointer rounded-xs border px-2.5 py-1 text-xs font-medium transition-colors duration-150"
              :class="
                selectedRejectReason === preset.code
                  ? 'border-brand-border bg-brand-tint text-brand-ink'
                  : 'border-border-default bg-surface text-ink-secondary hover:border-border-strong hover:text-ink-primary'
              "
              @click="selectedRejectReason = preset.code"
            >
              {{ preset.label }}
            </button>
          </div>
          <textarea
            v-model="rejectNote"
            rows="2"
            :placeholder="t('sourcing.drawer.rejectNotePlaceholder')"
            class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
          />
          <div class="flex items-center justify-end gap-2">
            <UiButton variant="ghost" size="xs" @click="showRejectPanel = false">
              {{ t('sourcing.drawer.rejectCancelBtn') }}
            </UiButton>
            <UiButton
              variant="danger"
              size="xs"
              :loading="rejectMutation.isPending.value"
              data-gs="sourcing-drawer-reject-confirm"
              @click="rejectMutation.mutate(leadId)"
            >
              {{ t('sourcing.drawer.rejectConfirmBtn') }}
            </UiButton>
          </div>
        </section>

        <p v-if="revisionLabel(displayedLead, t)" class="break-all text-xs text-ink-muted">
          {{ revisionLabel(displayedLead, t) }}
        </p>
        <!-- 不可采纳提示 -->
        <p
          v-if="!acceptAllowed && !alreadyAdded && !snapshotOnly && !blocked"
          class="rounded-sm border border-border-subtle bg-shell/80 px-3.5 py-2.5 text-xs text-ink-secondary"
          data-gs="sourcing-drawer-accept-blocked"
        >
          {{ t('sourcing.drawer.cannotAcceptNotice') }}
        </p>
      </template>
      <div v-if="alreadyAdded || acceptAllowed || (checkingResult && !pkg)" class="space-y-2">
        <p v-if="alreadyAdded && effectiveStatus === 'accepted'" class="text-xs text-ink-muted">{{ t('sourcing.suite.syncing') }}</p>
        <p v-if="alreadyAdded || acceptAllowed" class="text-xs leading-relaxed text-ink-secondary">
          {{ t(alreadyAdded ? 'sourcing.directory.original' : 'sourcing.directory.noSend') }}
        </p>
        <p v-else-if="checkingResult && !pkg" class="text-xs text-ink-muted">{{ t('sourcing.directory.reviewing') }}</p>
      </div>
    </div>

    <template #footer>
      <div class="w-full">
        <FloatingCommandDock v-if="alreadyAdded || (ready && !showRejectPanel) || !docked" :actions="[]" class="static!">
          <LeadContactActions v-if="outreachLead" dock :lead-id="outreachLead" :company-id="companyInfo.canonicalCompanyId"
            :allowed="progress.isLeadAllowed(outreachLead)" :latest="progress.getLatestProgress(outreachLead)" />
          <button v-if="ready && !alreadyAdded && !showRejectPanel" type="button" class="cursor-pointer rounded-full px-3 py-2 text-xs hover:bg-white/10" @click="showSources">
            {{ t('sourcing.suite.source') }}
          </button>
          <UiButton v-if="canReject && !showRejectPanel" :disabled="acceptMutation.isPending.value"
            variant="ghost" class="text-white hover:bg-white/10 hover:text-white" size="xs" data-gs="sourcing-drawer-reject-trigger" @click="showRejectPanel = true">
            <Ban :size="14" />{{ t('sourcing.drawer.rejectBtn') }}
          </UiButton>
          <UiButton v-if="alreadyAdded" variant="outline" class="rounded-full bg-surface" size="sm" data-gs="sourcing-open-customer" @click="handleOpenCustomerDetail">
            <Building2 :size="15" />{{ t('workbench.customers.follow.profile') }}
          </UiButton>
          <UiButton v-else-if="acceptAllowed && !showRejectPanel" variant="outline" class="rounded-full bg-surface" size="sm"
            :disabled="rejectMutation.isPending.value" :loading="acceptMutation.isPending.value"
            data-gs="sourcing-drawer-accept-btn" @click="acceptMutation.mutate(leadId)">
            <Check :size="16" />{{ t('sourcing.leads.actionAccept') }}
          </UiButton>
          <UiButton v-if="!docked" variant="outline" size="sm" @click="open = false">
            {{ t('sourcing.directory.back') }}
          </UiButton>
        </FloatingCommandDock>
      </div>
    </template>
  </UiDrawer>
</template>
