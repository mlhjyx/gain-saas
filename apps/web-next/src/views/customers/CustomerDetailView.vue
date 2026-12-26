<script setup lang="ts">
import { saveOutreachComposeHandoff, CONFIRMED_STATUSES } from '@/domains/outreach/compose-handoff';
import { safeExternalHref } from '@/utils/url';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  ArrowLeft,
  BadgeCheck,
  ExternalLink,
  Mail,
  Phone,
  RefreshCw,
  Sparkles,
  UserPlus,
} from '@lucide/vue';
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  adminCustomersApi,
  memberCustomersApi,
  type CanonicalContact,
  type CanonicalContactPoint,
} from '@/api/domains/customers';
import { buyerEligible } from '@/domains/customers/lead-eligibility';
import { useT0Check } from './use-t0-check';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import {
  CatalogValvePreviewGraphic,
  EmptyRestrictedSeal,
  EvidenceBadgeIcon,
  GainosOpticalIcon,
  RedactedLockIcon,
} from '@/assets/brand';
import { toast, UiButton } from '@/components/ui';
import { routeBuilders, ROUTES } from '@/router/navigation';
import { useBgTasksStore } from '@/stores/bgTasks';
import { useSessionStore } from '@/stores/session';
import {
  isSuppressed,
  buildComplianceGates,
  countAttentionGates,
  type ComplianceGateState,
} from './compliance-gates';

const props = defineProps<{
  mode?: 'company' | 'lead';
}>();

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const bgTasksStore = useBgTasksStore();

const isAdmin = computed(() => sessionStore.isAdmin);

const resolvedMode = computed<'company' | 'lead'>(() => {
  if (props.mode === 'company' || props.mode === 'lead') return props.mode;
  return route.path.startsWith('/customers/company/') ? 'company' : 'lead';
});

const companyIdParam = computed(() =>
  typeof route.params.companyId === 'string' ? route.params.companyId : '',
);
const leadIdParam = computed(() =>
  typeof route.params.leadId === 'string' ? route.params.leadId : '',
);

// 零 403 双重防线：Member 即使意外落入 company 模式页也绝不触发任何 adminCustomersApi 请求
const isCompanyModeBlocked = computed(() => resolvedMode.value === 'company' && !isAdmin.value);

const adminDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.customers.canonicalDetail(companyIdParam.value || 'none')),
  queryFn: ({ signal }) => adminCustomersApi.fetchCompanyDetail(companyIdParam.value, signal),
  enabled: computed(
    () =>
      resolvedMode.value === 'company' &&
      isAdmin.value &&
      Boolean(companyIdParam.value),
  ),
  staleTime: 30_000,
});

const leadPackageQuery = useQuery({
  queryKey: computed(() => queryKeys.customers.leadPackage(leadIdParam.value || 'none')),
  queryFn: ({ signal }) => memberCustomersApi.fetchLeadPackage(leadIdParam.value, signal),
  enabled: computed(() => resolvedMode.value === 'lead' && Boolean(leadIdParam.value)),
  staleTime: 0,
});

const mayReadContacts = computed(() => isAdmin.value || (
  leadPackageQuery.isSuccess.value && !leadPackageQuery.isFetching.value &&
  leadPackageQuery.data.value?.memberContactAccess?.canAccessLead === true
));
const memberContactsQuery = useQuery({
  queryKey: computed(() => queryKeys.customers.memberContacts(leadIdParam.value || 'none')),
  queryFn: ({ signal }) => memberCustomersApi.fetchMemberContacts(leadIdParam.value, signal),
  enabled: computed(() => mayReadContacts.value && resolvedMode.value === 'lead' && Boolean(leadIdParam.value)),
  staleTime: 30_000,
});

const visibleContacts = computed(() => mayReadContacts.value ? memberContactsQuery.data.value : undefined);

// ── 统一实体视图字段 ──

const resolvedCompanyId = computed(
  () =>
    adminDetailQuery.data.value?.company.id ??
    leadPackageQuery.data.value?.company.canonical_company_id ??
    companyIdParam.value ??
    '',
);

const companyName = computed(
  () =>
    adminDetailQuery.data.value?.company.name ??
    leadPackageQuery.data.value?.company.name ??
    t('workbench.common.unknownCompany'),
);

const companyDomain = computed(
  () =>
    adminDetailQuery.data.value?.company.domain ??
    leadPackageQuery.data.value?.company.domain ??
    null,
);

const companyCountry = computed(
  () =>
    adminDetailQuery.data.value?.company.country ??
    leadPackageQuery.data.value?.company.country ??
    null,
);

const isLoading = computed(() => {
  if (isCompanyModeBlocked.value) return false;
  if (resolvedMode.value === 'company') return adminDetailQuery.isPending.value;
  return leadPackageQuery.isPending.value || memberContactsQuery.isLoading.value;
});

const hasError = computed(() => {
  if (isCompanyModeBlocked.value) return false;
  if (resolvedMode.value === 'company') return adminDetailQuery.isError.value;
  return leadPackageQuery.isError.value && (!mayReadContacts.value || memberContactsQuery.isError.value);
});

const adminContacts = computed<CanonicalContact[]>(
  () => adminDetailQuery.data.value?.company.contacts ?? [],
);

const publicRoles = computed(() => visibleContacts.value?.roles ?? []);
const memberLookupRequests = computed(() => visibleContacts.value?.lookupRequests ?? []);
const hasPendingMemberLookup = computed(() =>
  memberLookupRequests.value.some((req) =>
    ['PENDING_APPROVAL', 'EXECUTING', 'APPROVED'].includes(req.status),
  ),
);

const companyChannels = computed(
  () =>
    adminDetailQuery.data.value?.contactChannels ??
    visibleContacts.value?.companyChannels ??
    leadPackageQuery.data.value?.company_channels ??
    [],
);

const socialProfiles = computed(
  () =>
    adminDetailQuery.data.value?.socialProfiles ??
    visibleContacts.value?.socialProfiles ??
    leadPackageQuery.data.value?.social_profiles ??
    [],
);

const EVIDENCE_FIELD_I18N_MAP: Record<string, string> = {
  domain: 'workbench.detail.evidenceFieldLabels.domain',
  country: 'workbench.detail.evidenceFieldLabels.country',
  channel: 'workbench.detail.evidenceFieldLabels.channel',
  profile: 'workbench.detail.evidenceFieldLabels.profile',
  sanctions: 'workbench.detail.evidenceFieldLabels.sanctions',
  address: 'workbench.detail.evidenceFieldLabels.address',
  product_catalog_match: 'workbench.detail.evidenceFieldLabels.productCatalogMatch',
  procurement_page_verified: 'workbench.detail.evidenceFieldLabels.procurementPageVerified',
  iso_9001_certificate: 'workbench.detail.evidenceFieldLabels.iso9001Certificate',
  official_domain_verified: 'workbench.detail.evidenceFieldLabels.officialDomainVerified',
  trade_show_exhibitor: 'workbench.detail.evidenceFieldLabels.tradeShowExhibitor',
  customs_shipment_record: 'workbench.detail.evidenceFieldLabels.customsShipmentRecord',
  company_website_product: 'workbench.detail.evidenceFieldLabels.companyWebsiteProduct',
  certification_verified: 'workbench.detail.evidenceFieldLabels.certificationVerified',
  website: 'workbench.detail.evidenceFieldLabels.website',
  catalog_page: 'workbench.detail.evidenceFieldLabels.catalogPage',
  contact_page: 'workbench.detail.evidenceFieldLabels.contactPage',
  company_profile: 'workbench.detail.evidenceFieldLabels.companyProfile',
  trade_signal: 'workbench.detail.evidenceFieldLabels.tradeSignal',
};

const EVIDENCE_ACRONYMS = new Set([
  'ISO', 'MOQ', 'OEM', 'ODM', 'CNC', 'CE', 'UL', 'B2B',
  'DE', 'EU', 'US', 'UK', 'URL', 'PDF', 'SKU', 'HS', 'VAT',
]);

function formatEvidenceFieldLabel(rawField: string | null | undefined): string {
  const trimmed = (rawField ?? '').trim();
  if (!trimmed) return t('workbench.detail.evidenceBadge');
  const normalized = trimmed.toLowerCase().replace(/[-\s]+/g, '_');
  const mappedKey = EVIDENCE_FIELD_I18N_MAP[normalized];
  if (mappedKey) return t(mappedKey);

  const tokens = trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[_\-\s.]+/)
    .filter(Boolean);
  if (tokens.length === 0) return t('workbench.detail.evidenceBadge');
  return tokens
    .map((word) => {
      const upper = word.toUpperCase();
      if (EVIDENCE_ACRONYMS.has(upper) || /^\d+$/.test(word)) return upper;
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

const evidenceRows = computed(() => {
  if (resolvedMode.value === 'company') {
    return (adminDetailQuery.data.value?.evidence ?? []).slice(0, 8).map((ev, idx) => ({
      id: ev.id ?? `ev-${idx}`,
      field: formatEvidenceFieldLabel(ev.field),
      source: ev.sourceUrl || ev.providerKey || t('workbench.detail.evidenceVerifiedCatalogFact'),
      fetchedAt: ev.fetchedAt ?? null,
    }));
  }
  return (leadPackageQuery.data.value?.evidence ?? []).slice(0, 8).map((ev, idx) => ({
    id: `lead-ev-${idx}`,
    field: formatEvidenceFieldLabel(ev.field),
    source: ev.source_url,
    fetchedAt: ev.fetched_at,
  }));
});

// ── 6 重合规门禁 + 实时 T0 复核 ──

// The company route's lead context is for T0 only. Member reads and writes stay path-bound.
const effectiveLeadId = computed(() => {
  if (leadIdParam.value) return leadIdParam.value;
  if (resolvedMode.value !== 'company' || !isAdmin.value) return '';
  const queryId = route.query.leadId;
  if (typeof queryId === 'string' && queryId.trim()) return queryId.trim();
  const detail = adminDetailQuery.data.value;
  for (const source of [detail, detail?.company]) {
    if (source && 'leadId' in source && typeof source.leadId === 'string' && source.leadId.trim()) {
      return source.leadId.trim();
    }
  }
  return '';
});

const { checkEligibility, checking, t0CheckResult, deniedChannels, lookupEligible } =
  useT0Check(effectiveLeadId, resolvedCompanyId, leadPackageQuery.data, companyCountry);

const hasSuppressedContact = computed(() =>
  adminContacts.value.some(
    (c) =>
      isSuppressed(c.suppression) ||
      (c.contactPoints ?? []).some((p) => p.status === 'BLOCKED' || isSuppressed(p.suppression)),
  ),
);

const complianceGates = computed(() =>
  buildComplianceGates({
    country: companyCountry.value,
    hasVerifiedEvidence: buyerEligible(leadPackageQuery.data.value) && leadPackageQuery.data.value?.fit?.buyerVerification?.status === 'verified',
    hasSuppressedContact: hasSuppressedContact.value,
    sanctionsStatus: leadPackageQuery.data.value?.sanctions?.status ?? null,
    t0CheckResult: t0CheckResult.value,
  }),
);

const attentionGateCount = computed(() => countAttentionGates(complianceGates.value));

// ── Admin 联系方式核验 & 240s 后台挖掘 ──

const verifyingPointId = ref<string | null>(null);

const verifyPointMutation = useMutation({
  mutationFn: (pointId: string) => {
    verifyingPointId.value = pointId;
    return adminCustomersApi.verifyContactPoint(pointId);
  },
  onSuccess: () => {
    toast.success(t('workbench.detail.verifyPointSuccess'));
    if (companyIdParam.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.customers.canonicalDetail(companyIdParam.value),
      });
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('workbench.detail.verifyPointFailed'));
  },
  onSettled: () => {
    verifyingPointId.value = null;
  },
});

const isDiscoveringForCompany = computed(() =>
  bgTasksStore.activeTasks.some((task) => task.id === `discover-${resolvedCompanyId.value}`),
);

async function handleDiscoverContacts() {
  const cid = resolvedCompanyId.value;
  if (!cid || !isAdmin.value || isDiscoveringForCompany.value || (leadIdParam.value && !lookupEligible.value)) return;
  const taskId = `discover-${cid}`;
  const controller = new AbortController();

  bgTasksStore.registerTask(
    {
      id: taskId,
      kind: 'long-request',
      title: t('workbench.detail.discoverTaskTitle', { company: companyName.value }),
      stageLabel: t('workbench.detail.discoverTaskStage'),
      progress: null,
      resultRoute: routeBuilders.customerCompany(cid),
    },
    controller,
  );

  try {
    const res = await adminCustomersApi.discoverContacts(cid, {}, controller.signal);
    const count = res.contacts?.length ?? 0;
    bgTasksStore.updateTask(taskId, {
      status: 'succeeded',
      progress: 100,
      stageLabel: t('workbench.detail.discoverSuccess', { count }),
    });
    toast.success(t('workbench.detail.discoverSuccess', { count }));
    void queryClient.invalidateQueries({ queryKey: queryKeys.customers.canonicalDetail(cid) });
  } catch (err) {
    if (controller.signal.aborted) return;
    const msg = err instanceof ApiError ? err.message : t('workbench.detail.discoverFailed');
    bgTasksStore.updateTask(taskId, { status: 'failed', errorMessage: msg });
    toast.error(msg);
  }
}

// ── Member 提交查人审批 ──

const requestLookupMutation = useMutation({
  mutationFn: () => {
    if (!mayReadContacts.value || !lookupEligible.value) throw new Error(t('workbench.compliance.pendingEvidence'));
    return memberCustomersApi.createContactLookupRequest(leadIdParam.value, { actionKind: 'discover' });
  },
  onSuccess: (res) => {
    if (res.reusedExisting) {
      toast.success(t('workbench.detail.requestLookupReusedToast'));
    } else {
      toast.success(t('workbench.detail.requestLookupPendingToast'));
    }
    if (leadIdParam.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.customers.memberContacts(leadIdParam.value),
      });
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('workbench.detail.requestLookupFailed'));
  },
});

function gateSegmentClass(state: ComplianceGateState): string {
  if (state === 'pass') return 'bg-pine-accent';
  if (state === 'block') return 'bg-cinnabar-accent';
  if (state === 'warn') return 'bg-brass-metal';
  return 'bg-border-strong';
}

function gateDotClass(state: ComplianceGateState): string {
  if (state === 'pass') return 'gs-dot-pine';
  if (state === 'block') return 'gs-dot-cinnabar';
  if (state === 'warn') return 'gs-dot-brass';
  return 'gs-dot-neutral';
}

function formatPointDot(point: CanonicalContactPoint): string {
  switch (point.status) {
    case 'VALID':
      return 'gs-dot-pine';
    case 'BLOCKED':
    case 'INVALID':
      return 'gs-dot-cinnabar';
    case 'RISKY':
      return 'gs-dot-brass';
    default:
      return 'gs-dot-neutral';
  }
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = dayjs(iso);
  return d.isValid() ? d.format('YYYY-MM-DD') : '—';
}

function openEmailOutreach(recipientEmail: string) {
  const session = sessionStore.snapshot;
  const pkg = leadPackageQuery.data.value;
  if (!session?.workspaceId || !pkg || !mayReadContacts.value || !leadIdParam.value) return;
  const token = saveOutreachComposeHandoff({
    workspaceId: session.workspaceId, userId: session.userId, leadId: leadIdParam.value,
    recipientEmail, countryCode: companyCountry.value ?? undefined, subject: '', body: '',
    internalDraft: !CONFIRMED_STATUSES.includes(pkg.status),
  });
  if (!token) return toast.error(t('common.handoffExpired'));
  void router.push({ path: ROUTES.INBOX, query: { tab: 'email', compose: token, leadId: leadIdParam.value } });
}

function handleRefresh() {
  if (resolvedMode.value === 'company' && isAdmin.value) {
    void adminDetailQuery.refetch();
  } else if (resolvedMode.value === 'lead') {
    const id = leadIdParam.value;
    void leadPackageQuery.refetch().then(result => {
      if (id === leadIdParam.value && result.isSuccess && result.data?.memberContactAccess?.canAccessLead === true) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.customers.memberContacts(id) });
      }
    });
  }
}
</script>

<template>
  <section
    class="mx-auto max-w-[1320px] space-y-8 px-5 py-7 sm:px-8 sm:py-9"
    data-gs="customer-detail-view"
  >
    <!-- 顶部极净返回与标题 -->
    <header class="flex flex-col gap-4 border-b border-border-subtle pb-6 sm:flex-row sm:items-end sm:justify-between">
      <div class="min-w-0 space-y-2">
        <div class="flex flex-wrap items-center gap-2.5 text-xs text-ink-muted">
          <UiButton
            variant="ghost"
            size="xs"
            class="-ml-2 text-ink-secondary hover:text-ink-primary"
            data-gs="detail-back-customers"
            @click="router.push(ROUTES.CUSTOMERS)"
          >
            <ArrowLeft class="size-3.5" />
            {{ t('workbench.common.backToList') }}
          </UiButton>
          <span aria-hidden="true">·</span>
          <span>
            {{
              resolvedMode === 'company'
                ? t('workbench.detail.fullPageTitleCompany')
                : t('workbench.detail.fullPageTitleLead')
            }}
          </span>
        </div>

        <template v-if="!isCompanyModeBlocked">
          <div class="flex items-center gap-3">
            <div class="inline-flex size-10 shrink-0 items-center justify-center rounded-[10px] border border-brand-border bg-brand-tint/85">
              <GainosOpticalIcon name="buyers" :size="22" />
            </div>
            <div class="min-w-0">
              <h1 class="font-display text-[24px] leading-tight font-semibold tracking-[-0.03em] text-ink-primary sm:text-[28px]">
                {{ companyName }}
              </h1>
              <p class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-ink-muted">
                <span v-if="companyCountry" class="font-mono font-medium text-ink-secondary">{{ companyCountry }}</span>
                <span v-if="companyCountry" aria-hidden="true">·</span>
                <span>{{ companyDomain || t('workbench.common.noDomain') }}</span>
              </p>
            </div>
          </div>
        </template>
      </div>

      <div v-if="!isCompanyModeBlocked" class="flex shrink-0 flex-wrap items-center gap-2">
        <UiButton
          variant="ghost"
          size="sm"
          class="size-9 px-0 text-ink-muted hover:text-ink-primary"
          :title="t('workbench.common.refresh')"
          @click="handleRefresh"
        >
          <RefreshCw class="size-4" />
          <span class="sr-only">{{ t('workbench.common.refresh') }}</span>
        </UiButton>

        <UiButton
          v-if="resolvedMode === 'company' && isAdmin"
          variant="primary"
          size="md"
          :disabled="isDiscoveringForCompany || (!!leadIdParam && !lookupEligible)"
          data-gs="detail-discover-contacts"
          @click="handleDiscoverContacts"
        >
          <Sparkles class="size-4" />
          {{
            isDiscoveringForCompany
              ? t('workbench.detail.discoverRunning')
              : t('workbench.detail.discoverContactsBtn')
          }}
        </UiButton>

        <UiButton
          v-else-if="resolvedMode === 'lead' && mayReadContacts && !hasPendingMemberLookup"
          variant="primary"
          size="md"
          :disabled="!lookupEligible || requestLookupMutation.isPending.value"
          data-gs="detail-request-lookup"
          @click="requestLookupMutation.mutate()"
        >
          <UserPlus class="size-4" />
          {{
            requestLookupMutation.isPending.value
              ? t('workbench.detail.requestLookupSubmitting')
              : t('workbench.detail.requestLookupBtn')
          }}
        </UiButton>
      </div>
    </header>

    <!-- 越权保护卡：Member 访问 company 模式时零请求安全拦截（炽橙暖瓷授权封印矢量） -->
    <div
      v-if="isCompanyModeBlocked"
      class="gs-warm-tray flex flex-col items-center gap-5 px-6 py-14 text-center"
      data-gs="detail-restricted-guard"
    >
      <EmptyRestrictedSeal :width="220" :height="140" />
      <div class="max-w-md space-y-1.5">
        <h2 class="font-display text-lg font-semibold text-ink-primary">
          {{ t('workbench.detail.restrictedTitle') }}
        </h2>
        <p class="text-xs leading-relaxed text-ink-muted">
          {{ t('workbench.detail.restrictedHint') }}
        </p>
      </div>
      <UiButton variant="primary" size="sm" @click="router.push(ROUTES.CUSTOMERS)">
        {{ t('workbench.detail.backToCustomers') }}
      </UiButton>
    </div>

    <!-- 加载骨架 -->
    <div v-else-if="isLoading" class="grid grid-cols-1 gap-10 xl:grid-cols-12">
      <div class="space-y-4 xl:col-span-8">
        <div class="h-44 rounded-2xl bg-shell" />
        <div class="h-52 rounded-2xl bg-shell" />
      </div>
      <div class="xl:col-span-4">
        <div class="h-64 rounded-2xl bg-shell" />
      </div>
    </div>

    <!-- 错误态 -->
    <div
      v-else-if="hasError"
      class="flex items-center justify-between gap-3 rounded-2xl bg-cinnabar-bg px-5 py-4 text-xs text-cinnabar-ink"
    >
      <div class="space-y-0.5">
        <p class="font-semibold">{{ t('workbench.common.loadFailed') }}</p>
        <p class="opacity-90">{{ t('workbench.common.loadFailedHint') }}</p>
      </div>
      <UiButton variant="outline" size="xs" @click="handleRefresh">
        {{ t('workbench.common.retry') }}
      </UiButton>
    </div>

    <!-- 主内容 12 栏非对称无框旗舰排版 -->
    <div v-else class="grid grid-cols-1 items-start gap-10 xl:grid-cols-12">
      <!-- 左 8 栏：纯无框细分隔实证档案 + 联系人 + 公开通道 -->
      <div class="space-y-9 xl:col-span-8">
        <!-- 1. 画册页级实证与买家画像 -->
        <section class="space-y-3" data-gs="detail-evidence-card">
          <div class="space-y-0.5 border-b border-border-subtle pb-3">
            <h2 class="font-display text-[17px] font-semibold tracking-[-0.02em] text-ink-primary">
              {{ t('workbench.detail.evidenceSectionTitle') }}
            </h2>
            <p class="text-xs text-ink-muted">{{ t('workbench.detail.evidenceSectionHint') }}</p>
          </div>

          <ul class="gs-clean-list">
            <li class="flex items-start justify-between gap-4 py-3.5 text-xs">
              <div class="min-w-0 space-y-0.5">
                <p class="font-medium text-ink-primary">
                  {{ t('workbench.detail.evidenceFieldLabels.domain') }}
                </p>
                <p class="truncate text-ink-muted">
                  {{ companyDomain || t('workbench.detail.evidenceVerifiedCatalogFact') }}
                </p>
              </div>
              <span v-if="companyDomain" class="gs-evidence-tag shrink-0">
                <EvidenceBadgeIcon :size="12" />
                {{ t('workbench.detail.evidenceBadge') }}
              </span>
              <span v-else class="gs-inference-tag shrink-0">
                {{ t('workbench.detail.inferenceBadge') }}
              </span>
            </li>

            <li
              v-for="ev in evidenceRows"
              :key="ev.id"
              class="flex items-start justify-between gap-4 py-3.5 text-xs"
            >
              <div class="min-w-0 space-y-0.5">
                <p class="font-medium text-ink-primary">{{ ev.field }}</p>
                <p class="truncate text-ink-muted">{{ ev.source }}</p>
              </div>
              <div class="flex shrink-0 flex-col items-end gap-1">
                <span class="gs-evidence-tag">{{ t('workbench.detail.evidenceBadge') }}</span>
                <span v-if="ev.fetchedAt" class="gs-tabular font-mono text-[11px] text-ink-muted">
                  {{ formatDate(ev.fetchedAt) }}
                </span>
              </div>
            </li>

            <li class="flex items-start justify-between gap-4 py-3.5 text-xs">
              <div class="min-w-0 space-y-0.5">
                <p class="font-medium text-ink-primary">
                  {{ t('workbench.detail.evidenceFieldLabels.profile') }}
                </p>
                <p class="text-ink-muted">{{ t('workbench.detail.evidenceInferredProfileFact') }}</p>
              </div>
              <span class="gs-inference-tag shrink-0">{{ t('workbench.detail.inferenceBadge') }}</span>
            </li>
          </ul>
        </section>

        <!-- 2. 联系人清单（按路由 mode 与角色严格隔离） -->
        <section class="space-y-4" data-gs="detail-contacts-card">
          <div class="space-y-0.5 border-b border-border-subtle pb-3">
            <h2 class="font-display text-[17px] font-semibold tracking-[-0.02em] text-ink-primary">
              {{ t('workbench.detail.contactsSectionTitle') }}
            </h2>
            <p class="text-xs text-ink-muted">
              {{
                resolvedMode === 'company'
                  ? t('workbench.detail.contactsAdminHint')
                  : t('workbench.detail.contactsMemberHint')
              }}
            </p>
          </div>

          <template v-if="resolvedMode === 'company'">
            <div v-if="adminContacts.length === 0" class="space-y-1 rounded-xl bg-shell px-4 py-4 text-xs">
              <p class="font-medium text-ink-primary">{{ t('workbench.detail.noContactsAdminTitle') }}</p>
              <p class="text-ink-muted">{{ t('workbench.detail.noContactsAdminHint') }}</p>
            </div>

            <ul v-else class="gs-clean-list">
              <li
                v-for="contact in adminContacts"
                :key="contact.id"
                class="space-y-2.5 py-4 text-xs"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p class="text-sm font-semibold text-ink-primary">{{ contact.fullName }}</p>
                    <p class="text-ink-muted">
                      {{ [contact.title, contact.department, contact.seniority].filter(Boolean).join(' · ') || '—' }}
                    </p>
                  </div>
                  <span v-if="contact.nameDerivedPendingReview" class="gs-inference-tag">
                    {{ t('workbench.detail.nameDerivedPending') }}
                  </span>
                </div>

                <ul v-if="(contact.contactPoints ?? []).length > 0" class="space-y-1.5">
                  <li
                    v-for="point in contact.contactPoints"
                    :key="point.id"
                    class="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-shell px-3 py-2"
                  >
                    <div class="flex min-w-0 items-center gap-2">
                      <Mail v-if="point.type === 'email'" class="size-3.5 shrink-0 text-ink-muted" />
                      <Phone v-else class="size-3.5 shrink-0 text-ink-muted" />
                      <span class="truncate font-mono text-xs text-ink-primary">{{ point.value }}</span>
                      <span class="gs-dot" :class="formatPointDot(point)" />
                      <span class="text-[11px] text-ink-muted">{{ point.status }}</span>
                      <span v-if="point.alsoCompanyHotline" class="text-[11px] text-maritime-ink">
                        · {{ t('workbench.detail.hotlineTag') }}
                      </span>
                    </div>

                    <UiButton
                      v-if="point.type === 'email' && point.status !== 'VALID'"
                      variant="outline"
                      size="xs"
                      class="h-6 px-2 text-[11px]"
                      :disabled="verifyingPointId === point.id"
                      @click="verifyPointMutation.mutate(point.id)"
                    >
                      <BadgeCheck class="size-3" />
                      {{ t('workbench.detail.verifyPointBtn') }}
                    </UiButton>
                  </li>
                </ul>
              </li>
            </ul>
          </template>

          <template v-else>
            <div class="flex items-start gap-3 rounded-xl bg-shell p-4 text-xs">
              <RedactedLockIcon :size="18" class="mt-0.5 shrink-0 text-ink-secondary" />
              <div class="min-w-0 flex-1 space-y-2">
                <div class="space-y-0.5">
                  <p class="font-semibold text-ink-primary">{{ t('workbench.detail.memberLockTitle') }}</p>
                  <p class="leading-relaxed text-ink-secondary">{{ mayReadContacts ? t('workbench.detail.memberLockDesc') : t('common.noLeadAccess') }}</p>
                </div>
                <span
                  v-if="hasPendingMemberLookup"
                  class="inline-flex items-center gap-2 font-medium text-brass-ink"
                >
                  <span class="gs-dot gs-dot-brass" />
                  {{ t('workbench.detail.requestLookupPendingBadge') }}
                </span>
              </div>
            </div>

            <div v-if="mayReadContacts && publicRoles.length === 0" class="space-y-1 rounded-xl bg-shell px-4 py-3.5 text-xs">
              <p class="font-medium text-ink-primary">{{ t('workbench.detail.noPublicRolesTitle') }}</p>
              <p class="text-ink-muted">{{ t('workbench.detail.noPublicRolesHint') }}</p>
            </div>

            <ul v-else-if="mayReadContacts" class="gs-clean-list">
              <li
                v-for="role in publicRoles"
                :key="role.id"
                class="flex items-center justify-between gap-2 py-3 text-xs"
              >
                <div>
                  <p class="font-medium text-ink-primary">{{ role.title || role.department || '—' }}</p>
                  <p class="text-ink-muted">
                    {{ [role.department, role.seniority].filter(Boolean).join(' · ') || '—' }}
                  </p>
                </div>
                <span class="inline-flex items-center gap-1.5 text-ink-secondary">
                  <span
                    class="gs-dot"
                    :class="role.hasVerifiedContactPoint ? 'gs-dot-pine' : 'gs-dot-neutral'"
                  />
                  {{
                    role.hasVerifiedContactPoint
                      ? t('workbench.detail.publicRolesVerified')
                      : t('workbench.detail.publicRolesUnverified')
                  }}
                </span>
              </li>
            </ul>
          </template>
        </section>

        <!-- 3. 公司公开通道与社媒主页 -->
        <section class="space-y-3" data-gs="detail-channels-card">
          <div class="border-b border-border-subtle pb-3">
            <h2 class="font-display text-[17px] font-semibold tracking-[-0.02em] text-ink-primary">
              {{ t('workbench.detail.companyChannelsTitle') }}
            </h2>
          </div>

          <p
            v-if="companyChannels.length === 0 && socialProfiles.length === 0"
            class="text-xs text-ink-muted"
          >
            {{ t('workbench.detail.noChannelsHint') }}
          </p>

          <div v-else class="space-y-3">
            <ul v-if="companyChannels.length > 0" class="space-y-1.5">
              <li
                v-for="(ch, idx) in companyChannels"
                :key="`${ch.channel}-${idx}`"
                class="flex items-center justify-between gap-2 rounded-lg bg-shell px-3.5 py-2.5 text-xs"
              >
                <span class="truncate font-mono text-ink-primary">{{ ch.value }}</span>
                <span class="shrink-0 text-ink-muted">{{ ch.channel }}</span>
                <UiButton v-if="ch.channel === 'email' && leadIdParam && mayReadContacts" variant="outline" size="xs"
                  @click="openEmailOutreach(ch.value)">{{ t('common.composeEmail') }}</UiButton>
              </li>
            </ul>

            <ul v-if="socialProfiles.length > 0" class="flex flex-wrap gap-3 pt-1 text-xs">
              <li v-for="(sp, idx) in socialProfiles" :key="`${sp.platform}-${idx}`">
                <a
                  :href="safeExternalHref(sp.url)"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="inline-flex items-center gap-1 font-medium text-ink-primary hover:text-brand-primary"
                >
                  <span>{{ sp.platform }}</span>
                  <ExternalLink class="size-3 text-ink-muted" />
                </a>
              </li>
            </ul>
          </div>
        </section>
      </div>

      <!-- 右 4 栏：立体画册原页实证卡 + 6 重合规门禁侧轨 + 风控元数据 -->
      <aside class="space-y-5 xl:col-span-4">
        <!-- 标志性立体画册原页实证卡（.gs-straddle-card + 精密阀门 CAD 线稿） -->
        <section
          class="gs-straddle-card group space-y-3 p-5 transition-shadow duration-200 hover:shadow-showcase"
          data-gs="detail-catalog-proof-card"
        >
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <GainosOpticalIcon name="proof" :size="18" />
              <h2 class="font-display text-sm font-semibold tracking-[-0.015em] text-ink-primary">
                {{ t('workbench.detail.catalogPreviewTitle') }}
              </h2>
            </div>
            <span class="gs-triad-mint text-[11px]">
              {{ t('workbench.detail.catalogPreviewBadge') }}
            </span>
          </div>

          <div class="flex items-center justify-center rounded-lg bg-tray-warm/60 px-3 py-3">
            <CatalogValvePreviewGraphic
              :highlight-text="t('workbench.detail.catalogPreviewHighlight')"
              :width="260"
              :height="146"
              class="w-full max-w-[268px] transition-transform duration-200 ease-out group-hover:scale-[1.015] motion-reduce:transform-none"
            />
          </div>

          <p class="text-xs leading-relaxed text-ink-muted">
            {{ t('workbench.detail.catalogPreviewCaption') }}
          </p>
        </section>

        <section class="gs-card space-y-4 p-5 sm:p-6" data-gs="detail-compliance-card">
          <div class="flex items-start justify-between gap-2">
            <div class="flex items-start gap-2">
              <GainosOpticalIcon name="shield" :size="18" class="mt-0.5" />
              <div class="space-y-0.5">
                <h2 class="font-display text-[15px] font-semibold text-ink-primary">
                  {{ t('workbench.compliance.stripTitle') }}
                </h2>
                <p class="text-xs text-ink-muted">
                  {{
                    attentionGateCount === 0
                      ? t('workbench.compliance.allPassed')
                      : t('workbench.compliance.needsAttention', { count: attentionGateCount })
                  }}
                </p>
              </div>
            </div>

            <UiButton
              variant="outline"
              size="xs"
              class="shrink-0"
              :disabled="!effectiveLeadId || checking"
              @click="checkEligibility"
            >
              <RefreshCw class="size-3" />
              {{
                checking
                  ? t('workbench.compliance.rechecking')
                  : t('workbench.compliance.liveRecheck')
              }}
            </UiButton>
          </div>
          <p v-for="item in deniedChannels" :key="item.channel" class="text-xs text-cinnabar-ink">
            {{ item.channel }} · {{ t('workbench.compliance.stateBlock') }} {{ item.reason }}
          </p>

          <!-- 清爽翡翠绿 6 重合规通过条 -->
          <div
            class="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs font-medium"
            :class="
              attentionGateCount === 0
                ? 'border-pine-border bg-pine-bg text-pine-ink'
                : 'border-brass-border bg-brass-bg text-brass-ink'
            "
          >
            <span class="truncate">
              {{
                attentionGateCount === 0
                  ? t('workbench.detail.compliancePassSummary')
                  : t('workbench.compliance.needsAttention', { count: attentionGateCount })
              }}
            </span>
            <span class="gs-tabular shrink-0 font-mono text-[11px]">{{ 6 - attentionGateCount }}/6</span>
          </div>

          <!-- 6 段水平信号条 -->
          <div class="grid grid-cols-6 gap-1.5">
            <div
              v-for="gate in complianceGates"
              :key="gate.id"
              class="h-1.5 rounded-full transition-colors duration-150"
              :class="gateSegmentClass(gate.state)"
              :title="`${t(gate.titleKey)} · ${t(gate.descKey)}`"
            />
          </div>

          <ul class="gs-clean-list">
            <li
              v-for="gate in complianceGates"
              :key="gate.id"
              class="space-y-1 py-3 text-xs"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="flex items-center gap-2 font-medium text-ink-primary">
                  <span class="gs-dot" :class="gateDotClass(gate.state)" />
                  {{ t(gate.titleKey) }}
                </span>
                <span class="shrink-0 text-[11px] text-ink-muted">
                  {{
                    gate.state === 'pass'
                      ? t('workbench.compliance.statePass')
                      : gate.state === 'block'
                        ? t('workbench.compliance.stateBlock')
                        : t('workbench.compliance.stateWarn')
                  }}
                </span>
              </div>
              <p class="pl-4 text-ink-muted">{{ t(gate.descKey) }}</p>
            </li>
          </ul>
        </section>

        <section class="gs-card space-y-3 p-5 sm:p-6" data-gs="detail-risk-card">
          <h2 class="font-display text-[15px] font-semibold text-ink-primary">
            {{ t('workbench.detail.sanctionsTitle') }}
          </h2>
          <dl class="space-y-2.5 text-xs">
            <div class="flex items-center justify-between gap-2">
              <dt class="text-ink-muted">{{ t('workbench.detail.jurisdictionLabel') }}</dt>
              <dd class="font-mono font-medium text-ink-primary">
                {{ companyCountry || t('workbench.common.unknownRegion') }}
              </dd>
            </div>
            <div class="flex items-center justify-between gap-2">
              <dt class="text-ink-muted">{{ t('workbench.detail.sanctionsStatusLabel') }}</dt>
              <dd class="font-medium text-ink-primary">
                {{
                  leadPackageQuery.data.value?.sanctions?.status
                    ? leadPackageQuery.data.value.sanctions.status
                    : t('workbench.detail.evidenceSanctionsClean')
                }}
              </dd>
            </div>
            <div class="flex items-center justify-between gap-2">
              <dt class="text-ink-muted">{{ t('workbench.detail.validUntilLabel') }}</dt>
              <dd class="gs-tabular font-mono font-medium text-ink-primary">
                {{
                  leadPackageQuery.data.value?.valid_until
                    ? formatDate(leadPackageQuery.data.value.valid_until)
                    : t('workbench.detail.notSet')
                }}
              </dd>
            </div>
          </dl>
        </section>
      </aside>
    </div>
  </section>
</template>
