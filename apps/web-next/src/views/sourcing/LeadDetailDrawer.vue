<script setup lang="ts">
import { safeExternalHref } from '@/utils/url';
import { revisionLabel } from './presentation';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { acceptBody, type LeadEvidence } from '@/domains/customers/lead-eligibility';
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
import { computed, ref, watch } from 'vue';
import { humanizeChannelType } from '@/utils/humanize-labels';
import { formatCountryLabel } from '@/utils/country';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import type { LeadListItem } from '@/api/domains/customers';
import {
  canAcceptLead,
  sourcingApi,
  type SanctionsReviewInput,
  type SourcingRejectReason,
} from '@/api/domains/sourcing';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { companyAvatarProps, EntityAvatar, ChannelBrandIcon, GainosOpticalIcon } from '@/assets/brand';
import { toast, UiBadge, UiButton, UiDrawer } from '@/components/ui';
import { routeBuilders } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  lead: LeadListItem | null;
}>();

const emit = defineEmits<{
  updated: [];
}>();

const write = useWriteIntent();
const { t, locale } = useI18n();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();

const isAdmin = computed(() => sessionStore.isAdmin);
const leadId = computed(() => props.lead?.id ?? null);

// ── 线索实证档案包真实查询 ──
const packageQuery = useQuery({
  queryKey: computed(() => queryKeys.sourcing.leadPackage(leadId.value ?? 'none')),
  queryFn: ({ signal }) => sourcingApi.getLeadPackage(leadId.value!, signal),
  enabled: computed(() => open.value && Boolean(leadId.value)),
  staleTime: 20_000,
});

const pkg = computed<Record<string, unknown> | null>(() => packageQuery.data.value ?? null);

// ── 状态归一化与门禁判定 ──
const effectiveStatus = computed(() => {
  const pkgStatus = typeof pkg.value?.status === 'string' ? pkg.value.status : '';
  return (pkgStatus || props.lead?.status || '').toLowerCase();
});

const effectiveQueue = computed(() => (props.lead?.queue ?? '').toLowerCase());

const isSanctionsHold = computed(() => {
  if (effectiveStatus.value === 'sanctions_hold' || effectiveQueue.value === 'sanctions_hold') {
    return true;
  }
  const sanctions = pkg.value?.sanctions;
  if (sanctions && typeof sanctions === 'object') {
    const st = String((sanctions as Record<string, unknown>).status ?? '').toLowerCase();
    return st === 'potential_match' || st === 'confirmed_true_hit' || st === 'hold' || st === 'sanctions_hold' || st === 'review_required' || st === 'potential_hit';
  }
  return false;
});

const displayedLead = computed<LeadEvidence>(() => ({
  ...props.lead, ...pkg.value, status: effectiveStatus.value,
}));
const acceptAllowed = computed(() => !!props.lead && !!pkg.value && !packageQuery.isFetching.value &&
  !packageQuery.isError.value && !isSanctionsHold.value && canAcceptLead(props.lead) &&
  canAcceptLead(displayedLead.value));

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

  const avatar = companyAvatarProps(pkg.value, props.lead);
  return { name, domain, country, city, canonicalCompanyId, registeredAddress, avatar };
});

function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

const domainHref = computed(() => {
  const d = companyInfo.value.domain;
  if (!d) return null;
  if (/^https?:\/\//i.test(d)) return d;
  return `https://${d}`;
});

function normalizeScore(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (raw <= 1 && raw >= 0) return Math.round(raw * 100);
  return Math.round(Math.min(100, Math.max(0, raw)));
}

const totalScore = computed<number | null>(() => {
  const scores = pkg.value?.scores as Record<string, unknown> | undefined;
  return normalizeScore(scores?.total) ?? normalizeScore(props.lead?.totalScore);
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
  const raw = pkg.value?.evidence;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: EvidenceEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const field = typeof rec.field === 'string' ? rec.field.trim() : '';
    const url = safeHttpUrl(rec.source_url ?? rec.sourceUrl);
    const fetchedAt = typeof rec.fetched_at === 'string' ? rec.fetched_at : null;
    if (!field) continue;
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

interface ContactPreviewItem {
  name: string;
  title: string | null;
  email: string | null;
  inferred: boolean;
}

const channelPreview = computed(() => {
  const rawChannels = Array.isArray(pkg.value?.company_channels)
    ? (pkg.value.company_channels as Array<Record<string, unknown>>)
    : [];
  const emails: ChannelPreviewItem[] = [];
  const phones: ChannelPreviewItem[] = [];
  const seenEmail = new Set<string>();
  const seenPhone = new Set<string>();

  for (const ch of rawChannels) {
    const suppression = ch.suppression as Record<string, unknown> | undefined;
    if (suppression?.suppressed === true) continue;
    const kind = String(ch.channel ?? '').toLowerCase();
    const val = typeof ch.value === 'string' ? ch.value.trim() : '';
    const status = String(ch.status ?? '').toUpperCase();
    if (!val || status === 'INVALID' || status === 'BLOCKED') continue;
    const inferred = status !== 'VALID' && status !== 'VERIFIED';

    if (kind === 'email' && !seenEmail.has(val.toLowerCase())) {
      seenEmail.add(val.toLowerCase());
      emails.push({ value: val, inferred });
    } else if (kind === 'phone' && !seenPhone.has(val)) {
      seenPhone.add(val);
      phones.push({ value: val, inferred });
    }
  }

  const forms: string[] = [];
  const suggested = pkg.value?.suggested_contact_path as Record<string, unknown> | null | undefined;
  const suggestedUrl = safeHttpUrl(suggested?.url);
  if (suggestedUrl) forms.push(suggestedUrl);

  const rawPoints = Array.isArray(pkg.value?.contact_points)
    ? (pkg.value.contact_points as Array<Record<string, unknown>>)
    : [];
  for (const pt of rawPoints) {
    const url = safeHttpUrl(pt.url);
    if (url && !forms.includes(url)) forms.push(url);
  }

  const socials: Array<{ platform: string; url: string }> = [];
  const rawSocials = Array.isArray(pkg.value?.social_profiles)
    ? (pkg.value.social_profiles as Array<Record<string, unknown>>)
    : [];
  for (const s of rawSocials) {
    const url = safeHttpUrl(s.url);
    const platform = typeof s.platform === 'string' ? s.platform.trim() : 'Social';
    if (url) socials.push({ platform, url });
  }

  // 联系人预览（兼容 contacts / contact_previews / key_contacts）
  const rawContacts =
    (Array.isArray(pkg.value?.contacts) && pkg.value.contacts) ||
    (Array.isArray(pkg.value?.contact_previews) && pkg.value.contact_previews) ||
    (Array.isArray(pkg.value?.key_contacts) && pkg.value.key_contacts) ||
    [];
  const contacts: ContactPreviewItem[] = [];
  for (const item of rawContacts) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name =
      (typeof rec.fullName === 'string' && rec.fullName.trim()) ||
      (typeof rec.full_name === 'string' && rec.full_name.trim()) ||
      (typeof rec.name === 'string' && rec.name.trim()) ||
      '';
    const title =
      (typeof rec.title === 'string' && rec.title.trim()) ||
      (typeof rec.role === 'string' && rec.role.trim()) ||
      null;
    const email = typeof rec.email === 'string' && rec.email.trim() ? rec.email.trim() : null;
    if (!name && !email) continue;
    const provenance = String(rec.provenance ?? rec.source ?? rec.verificationStatus ?? rec.status ?? '').toLowerCase();
    const inferred =
      rec.inferred === true ||
      rec.guessed === true ||
      rec.isInferred === true ||
      provenance.includes('infer') ||
      provenance.includes('guess') ||
      provenance.includes('pending') ||
      provenance.includes('unverified');
    contacts.push({
      name: name || email || '—',
      title,
      email,
      inferred,
    });
  }

  return {
    emails: emails.slice(0, 4),
    phones: phones.slice(0, 3),
    forms: forms.slice(0, 2),
    socials: socials.slice(0, 4),
    contacts: contacts.slice(0, 6),
  };
});

const hasAnyChannelOrContact = computed(
  () =>
    channelPreview.value.emails.length > 0 ||
    channelPreview.value.phones.length > 0 ||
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
  mutationFn: () => {
    if (!props.lead || !acceptAllowed.value) throw new Error('Lead evidence unavailable');
    const lead = displayedLead.value;
    const id = props.lead.id;
    return write(`lead:accept:${id}`, acceptBody(lead), (body, idempotencyKey) =>
      sourcingApi.acceptLead(id, body, { idempotencyKey, leadSnapshot: lead }));
  },
  onSuccess: () => {
    toast.success(t('sourcing.leads.acceptSuccess', { name: companyInfo.value.name }));
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
    emit('updated');
    open.value = false;
  },
  onError: (err) => {
    if (err instanceof ApiError && (err.status === 409 || /REVISION|MISMATCH/.test(err.engineCode ?? err.code))) {
      toast.error(t('sourcing.leads.reconfirm'));
      open.value = false;
      emit('updated');
      void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
      return;
    }
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.leads.acceptFailed'));
  },
});

// ── 排除 Mutation ──
const rejectMutation = useMutation({
  mutationFn: () => {
    if (!props.lead) return Promise.reject(new Error('No lead selected'));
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
  onSuccess: () => {
    toast.success(t('sourcing.drawer.rejectSuccess'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
    emit('updated');
    open.value = false;
  },
  onError: (err) => {
    toast.error((err instanceof ApiError && err.userCopy?.title) || t('sourcing.drawer.rejectFailed'));
  },
});

// ── Admin 专属制裁复核 Mutation ──
const sanctionsMutation = useMutation({
  mutationFn: (decision: SanctionsReviewInput['decision']) => {
    if (!props.lead || !isAdmin.value) {
      return Promise.reject(new Error('Admin role required'));
    }
    return sourcingApi.reviewLeadSanctions(props.lead.id, {
      decision,
      ...(sanctionsNote.value.trim() ? { note: sanctionsNote.value.trim() } : {}),
    });
  },
  onSuccess: (_res, decision) => {
    toast.success(
      decision === 'cleared_false_positive'
        ? t('sourcing.drawer.sanctionsClearSuccess')
        : t('sourcing.drawer.sanctionsConfirmSuccess'),
    );
    void queryClient.invalidateQueries({ queryKey: queryKeys.sourcing.all });
    emit('updated');
    void packageQuery.refetch();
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
  if (!props.lead) return;
  open.value = false;
  if (isAdmin.value && companyInfo.value.canonicalCompanyId) {
    void router.push(routeBuilders.customerCompany(companyInfo.value.canonicalCompanyId));
    return;
  }
  void router.push(routeBuilders.customerLead(props.lead.id));
}
</script>

<template>
  <UiDrawer
    v-model:open="open"
    size="lg"
    :title="t('sourcing.drawer.titleFallback')"
    data-gs="sourcing-lead-drawer"
  >
    <div class="space-y-6">
      <div class="flex items-center gap-3">
        <EntityAvatar kind="company" v-bind="companyInfo.avatar" size="lg" :country="companyInfo.country" :name="companyInfo.name || t('sourcing.leads.unknownCompany')" />
        <div class="min-w-0 space-y-1">
          <h2 class="font-display text-xl leading-tight font-semibold [overflow-wrap:anywhere]">
            {{ companyInfo.name || t('sourcing.leads.unknownCompany') }}
          </h2>
          <p class="text-sm text-ink-secondary [overflow-wrap:anywhere]">
            {{ [companyInfo.domain || t('sourcing.drawer.subtitleNoDomain'), formatCountryLabel(companyInfo.country, locale), companyInfo.city].filter(Boolean).join(' · ') }}
          </p>
        </div>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle pb-4">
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
            v-if="domainHref"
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

        <UiButton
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
        v-if="packageQuery.isPending.value"
        class="space-y-3 rounded-md border border-border-subtle bg-shell/60 p-5"
        data-gs="sourcing-drawer-loading"
      >
        <div class="h-4 w-2/5 animate-pulse rounded bg-surface-subtle" />
        <div class="h-3 w-full animate-pulse rounded bg-surface-subtle" />
        <div class="h-3 w-4/5 animate-pulse rounded bg-surface-subtle" />
        <p class="pt-1 text-xs text-ink-muted">{{ t('sourcing.drawer.loading') }}</p>
      </div>

      <div
        v-else-if="packageQuery.isError.value"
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
          v-if="isAdmin && isSanctionsHold"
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
              @click="sanctionsMutation.mutate('cleared_false_positive')"
            >
              <ShieldCheck class="size-3.5" />
              {{ t('sourcing.drawer.sanctionsClearBtn') }}
            </UiButton>
            <UiButton
              variant="danger"
              size="xs"
              :loading="sanctionsMutation.isPending.value"
              data-gs="sourcing-sanctions-confirm-btn"
              @click="sanctionsMutation.mutate('confirmed_true_hit')"
            >
              <Ban class="size-3.5" />
              {{ t('sourcing.drawer.sanctionsConfirmBtn') }}
            </UiButton>
          </div>
        </section>

        <!-- 1. 企业概况与匹配理由 -->
        <section class="space-y-3" data-gs="sourcing-drawer-overview">
          <div class="flex items-center gap-2">
            <GainosOpticalIcon name="buyers" :size="18" />
            <h3 class="font-display text-base font-semibold text-ink-primary">
              {{ t('sourcing.drawer.sectionOverview') }}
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
            <p v-else class="text-xs leading-relaxed text-ink-muted">
              {{ t('sourcing.drawer.noRationale') }}
            </p>
          </div>
        </section>

        <!-- 2. 多维匹配评分条 -->
        <section v-if="scoreDimensions.length > 0" class="space-y-3 border-t border-border-subtle pt-5" data-gs="sourcing-drawer-scores">
          <h3 class="font-display text-base font-semibold text-ink-primary">
            {{ t('sourcing.drawer.sectionScores') }}
          </h3>
          <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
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
        </section>

        <!-- 3. 公开经营证据链 -->
        <section class="space-y-3 border-t border-border-subtle pt-5" data-gs="sourcing-drawer-evidence">
          <div class="flex items-center gap-2">
            <GainosOpticalIcon name="proof" :size="18" />
            <h3 class="font-display text-base font-semibold text-ink-primary">
              {{ t('sourcing.drawer.sectionEvidence') }}
            </h3>
          </div>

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
        </section>

        <!-- 4. 公开渠道与联系人预览（推测联系人明确标「待核」） -->
        <section class="space-y-3 border-t border-border-subtle pt-5" data-gs="sourcing-drawer-channels">
          <div class="flex items-center gap-2">
            <GainosOpticalIcon name="contacts" :size="18" />
            <h3 class="font-display text-base font-semibold text-ink-primary">
              {{ t('sourcing.drawer.sectionChannels') }}
            </h3>
          </div>

          <div v-if="hasAnyChannelOrContact" class="space-y-3">
            <div v-if="hasInferredItem" class="gs-panel-brass px-3 py-2 text-xs">
              {{ t('sourcing.drawer.inferredNotice') }}
            </div>

            <!-- 联系人列表 -->
            <div v-if="channelPreview.contacts.length > 0" class="space-y-2">
              <p class="text-xs font-medium text-ink-muted">{{ t('sourcing.drawer.contactPreviewTitle') }}</p>
              <div class="space-y-1.5">
                <div
                  v-for="(contact, idx) in channelPreview.contacts"
                  :key="idx"
                  class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle py-3"
                >
                  <div class="flex min-w-0 items-center gap-2">
                    <EntityAvatar kind="person" size="sm" :name="contact.name" />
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
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div v-if="channelPreview.emails.length > 0" class="space-y-1.5">
                <p class="flex items-center gap-1.5 text-xs font-medium text-ink-muted">
                  <ChannelBrandIcon name="email" :size="16" />
                  {{ t('sourcing.drawer.channelEmail') }}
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
          v-if="showRejectPanel"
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
              @click="rejectMutation.mutate()"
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
          v-if="!acceptAllowed"
          class="rounded-sm border border-border-subtle bg-shell/80 px-3.5 py-2.5 text-xs text-ink-secondary"
          data-gs="sourcing-drawer-accept-blocked"
        >
          {{ t('sourcing.drawer.cannotAcceptNotice') }}
        </p>
      </template>
    </div>

    <template #footer>
      <UiButton variant="outline" size="sm" @click="open = false">
        {{ t('sourcing.drawer.closeBtn') }}
      </UiButton>
      <UiButton
        v-if="!showRejectPanel"
        variant="secondary"
        size="sm"
        data-gs="sourcing-drawer-reject-trigger"
        @click="showRejectPanel = true"
      >
        <Ban class="size-3.5" />
        {{ t('sourcing.drawer.rejectBtn') }}
      </UiButton>
      <UiButton
        variant="primary"
        size="sm"
        :disabled="!acceptAllowed"
        :loading="acceptMutation.isPending.value"
        :title="!acceptAllowed ? t('sourcing.leads.acceptBlockedHint') : undefined"
        data-gs="sourcing-drawer-accept-btn"
        @click="acceptMutation.mutate()"
      >
        <Check class="size-4" />
        {{ t('sourcing.drawer.acceptBtn') }}
      </UiButton>
    </template>
  </UiDrawer>
</template>
