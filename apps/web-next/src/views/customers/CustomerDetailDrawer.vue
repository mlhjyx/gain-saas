<script setup lang="ts">
import { useEntityGuard } from '@/composables/useEntityGuard';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  ArrowUpRight,
  BadgeCheck,
  Mail,
  Phone,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  UserPlus,
} from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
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
  EvidenceBadgeIcon,
  GainosOpticalIcon,
  RedactedLockIcon,
} from '@/assets/brand';
import { toast, UiButton, UiDrawer } from '@/components/ui';
import { SHORTCUT_KEYS, useShortcuts } from '@/composables/useShortcuts';
import { routeBuilders } from '@/router/navigation';
import { useBgTasksStore } from '@/stores/bgTasks';
import { useSessionStore } from '@/stores/session';
import {
  isSuppressed,
  buildComplianceGates,
  countAttentionGates,
  type ComplianceGateState,
} from './compliance-gates';

const open = defineModel<boolean>('open', { default: false });

const props = withDefaults(
  defineProps<{
    leadId?: string | null;
    companyId?: string | null;
    previewCompanyName?: string | null;
    previewDomain?: string | null;
    previewCountry?: string | null;
  }>(),
  {
    leadId: null,
    companyId: null,
    previewCompanyName: null,
    previewDomain: null,
    previewCountry: null,
  },
);

const { t } = useI18n();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const bgTasksStore = useBgTasksStore();

const isAdmin = computed(() => sessionStore.isAdmin);
const targetLeadId = computed(() => props.leadId ?? '');
const targetCompanyId = computed(() => props.companyId ?? '');

// Esc 关闭抽屉（priority: 10，低于 ⌘K 命令面板 priority: 30 与弹窗 priority: 20）
useShortcuts([
  {
    combo: SHORTCUT_KEYS.CLOSE_OVERLAY,
    priority: 10,
    enabled: open,
    handler: () => {
      open.value = false;
    },
  },
]);

// Admin 专属全息详情查询（严禁 Member 触发）
const adminDetailQuery = useQuery({
  queryKey: computed(() => queryKeys.customers.canonicalDetail(targetCompanyId.value || 'none')),
  queryFn: ({ signal }) => adminCustomersApi.fetchCompanyDetail(targetCompanyId.value, signal),
  enabled: computed(() => open.value && isAdmin.value && Boolean(targetCompanyId.value)),
  staleTime: 30_000,
});

// Member 专属脱敏详情与公开角色查询（零 403）
const memberPackageQuery = useQuery({
  queryKey: computed(() => queryKeys.customers.leadPackage(targetLeadId.value || 'none')),
  queryFn: ({ signal }) => memberCustomersApi.fetchLeadPackage(targetLeadId.value, signal),
  enabled: computed(
    () =>
      open.value &&
      Boolean(targetLeadId.value),
  ),
  staleTime: 0,
});

const mayReadContacts = computed(() => isAdmin.value || (
  memberPackageQuery.isSuccess.value && !memberPackageQuery.isFetching.value &&
  memberPackageQuery.data.value?.memberContactAccess?.canAccessLead === true
));
const memberContactsQuery = useQuery({
  queryKey: computed(() => queryKeys.customers.memberContacts(targetLeadId.value || 'none')),
  queryFn: ({ signal }) => memberCustomersApi.fetchMemberContacts(targetLeadId.value, signal),
  enabled: computed(() => mayReadContacts.value && open.value && !isAdmin.value && Boolean(targetLeadId.value)),
  staleTime: 30_000,
});

const visibleContacts = computed(() => mayReadContacts.value ? memberContactsQuery.data.value : undefined);

// ── 统一实体视图派生 ──

const resolvedCompanyId = computed(
  () =>
    adminDetailQuery.data.value?.company.id ??
    memberPackageQuery.data.value?.company.canonical_company_id ??
    targetCompanyId.value ??
    '',
);

const resolvedName = computed(
  () =>
    adminDetailQuery.data.value?.company.name ??
    memberPackageQuery.data.value?.company.name ??
    props.previewCompanyName ??
    t('workbench.detail.drawerTitleFallback'),
);

const resolvedDomain = computed(
  () =>
    adminDetailQuery.data.value?.company.domain ??
    memberPackageQuery.data.value?.company.domain ??
    props.previewDomain ??
    null,
);

const resolvedCountry = computed(
  () =>
    adminDetailQuery.data.value?.company.country ??
    memberPackageQuery.data.value?.company.country ??
    props.previewCountry ??
    null,
);

const isLoading = computed(() => {
  if (isAdmin.value && targetCompanyId.value) return adminDetailQuery.isPending.value;
  return memberPackageQuery.isPending.value || (!isAdmin.value && memberContactsQuery.isLoading.value);
});

const hasError = computed(() => {
  if (isAdmin.value && targetCompanyId.value) return adminDetailQuery.isError.value;
  return memberPackageQuery.isError.value && (!mayReadContacts.value || memberContactsQuery.isError.value);
});

const adminContacts = computed<CanonicalContact[]>(
  () => adminDetailQuery.data.value?.company.contacts ?? [],
);

// ── 画册实证键名映射（彻底杜绝 snake_case 机器键裸露） ──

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
  const adminEvidence = adminDetailQuery.data.value?.evidence ?? [];
  if (adminEvidence.length > 0) {
    return adminEvidence.slice(0, 5).map((ev, idx) => ({
      id: ev.id ?? `ev-${idx}`,
      label: formatEvidenceFieldLabel(ev.field),
      summary: ev.sourceUrl || ev.providerKey || t('workbench.detail.evidenceVerifiedCatalogFact'),
      fetchedAt: ev.fetchedAt ?? null,
      verified: true,
    }));
  }
  const pkgEvidence = memberPackageQuery.data.value?.evidence ?? [];
  if (pkgEvidence.length > 0) {
    return pkgEvidence.slice(0, 5).map((ev, idx) => ({
      id: `pkg-ev-${idx}`,
      label: formatEvidenceFieldLabel(ev.field),
      summary: ev.source_url,
      fetchedAt: ev.fetched_at,
      verified: true,
    }));
  }
  return [];
});

const hasVerifiedEvidence = computed(
  () => buyerEligible(memberPackageQuery.data.value) && memberPackageQuery.data.value?.fit?.buyerVerification?.status === 'verified',
);

const { checkEligibility, checking, t0CheckResult, deniedChannels, lookupEligible } =
  useT0Check(targetLeadId, resolvedCompanyId, memberPackageQuery.data, resolvedCountry, open);

const hasSuppressedContact = computed(() =>
  adminContacts.value.some(
    (c) =>
      isSuppressed(c.suppression) ||
      (c.contactPoints ?? []).some((p) => p.status === 'BLOCKED' || isSuppressed(p.suppression)),
  ),
);

const complianceGates = computed(() =>
  buildComplianceGates({
    country: resolvedCountry.value,
    hasVerifiedEvidence: hasVerifiedEvidence.value,
    hasSuppressedContact: hasSuppressedContact.value,
    sanctionsStatus: memberPackageQuery.data.value?.sanctions?.status ?? null,
    t0CheckResult: t0CheckResult.value,
  }),
);

const attentionGateCount = computed(() => countAttentionGates(complianceGates.value));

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
    memberPackageQuery.data.value?.company_channels ??
    [],
);

// ── 角色感知全屏详情路由 ──

const fullPageRoute = computed(() => {
  if (isAdmin.value && resolvedCompanyId.value) {
    return routeBuilders.customerCompany(resolvedCompanyId.value, targetLeadId.value);
  }
  if (targetLeadId.value) {
    return routeBuilders.customerLead(targetLeadId.value);
  }
  return null;
});

function handleOpenFullPage() {
  if (!fullPageRoute.value) return;
  open.value = false;
  void router.push(fullPageRoute.value);
}

// ── Admin 操作：核验联系方式 + 240s 后台挖掘联系人（挂载顶栏胶囊） ──

const verifyingPointId = ref<string | null>(null);

const contactEntity = () => open.value ? JSON.stringify([targetCompanyId.value, targetLeadId.value]) : null;
const contactGuard = useEntityGuard(contactEntity);
watch(contactEntity, () => { verifyingPointId.value = null; }, { flush: 'sync' });
const verifyPointMutation = useMutation({
  mutationFn: ({ pointId, current }: { pointId: string; current: () => boolean }) => {
    if (!current()) throw new Error('Stale');
    verifyingPointId.value = pointId;
    return adminCustomersApi.verifyContactPoint(pointId);
  },
  onSuccess: (_result, vars) => {
    if (!vars.current()) return;
    toast.success(t('workbench.detail.verifyPointSuccess'));
    if (resolvedCompanyId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.customers.canonicalDetail(resolvedCompanyId.value),
      });
    }
  },
  onError: (err, vars) => {
    if (!vars.current()) return;
    toast.error(err instanceof ApiError ? err.message : t('workbench.detail.verifyPointFailed'));
  },
  onSettled: (_result, _err, vars) => {
    if (!vars.current()) return;
    verifyingPointId.value = null;
  },
});

const isDiscoveringForCompany = computed(() =>
  bgTasksStore.activeTasks.some((task) => task.id === `discover-${resolvedCompanyId.value}`),
);

async function handleDiscoverContacts() {
  const cid = resolvedCompanyId.value;
  if (!cid || !isAdmin.value || isDiscoveringForCompany.value || (targetLeadId.value && !lookupEligible.value)) return;
  const current = contactGuard('discover');
  const taskId = `discover-${cid}`;
  const controller = new AbortController();

  bgTasksStore.registerTask(
    {
      id: taskId,
      kind: 'long-request',
      title: t('workbench.detail.discoverTaskTitle', { company: resolvedName.value }),
      stageLabel: t('workbench.detail.discoverTaskStage'),
      progress: null,
      resultRoute: routeBuilders.customerCompany(cid),
    },
    controller,
  );

  try {
    const res = await adminCustomersApi.discoverContacts(
      cid,
      targetLeadId.value ? { leadId: targetLeadId.value } : {},
      controller.signal,
    );
    const count = res.contacts?.length ?? 0;
    bgTasksStore.updateTask(taskId, {
      status: 'succeeded',
      progress: 100,
      stageLabel: t('workbench.detail.discoverSuccess', { count }),
    });
    if (current()) toast.success(t('workbench.detail.discoverSuccess', { count }));
    void queryClient.invalidateQueries({ queryKey: queryKeys.customers.canonicalDetail(cid) });
  } catch (err) {
    if (controller.signal.aborted) return;
    const msg = err instanceof ApiError ? err.message : t('workbench.detail.discoverFailed');
    bgTasksStore.updateTask(taskId, { status: 'failed', errorMessage: msg });
    if (current()) toast.error(msg);
  }
}

// ── Member 操作：提交查人审批（优先免费复用，否则推送 Admin 审批） ──

const requestLookupMutation = useMutation({
  mutationFn: (current: () => boolean) => {
    if (!current()) throw new Error('Stale');
    if (!mayReadContacts.value || !lookupEligible.value) throw new Error(t('workbench.compliance.pendingEvidence'));
    return memberCustomersApi.createContactLookupRequest(targetLeadId.value, { actionKind: 'discover' });
  },
  onSuccess: (res, vars) => {
    if (!vars()) return;
    if (res.reusedExisting) {
      toast.success(t('workbench.detail.requestLookupReusedToast'));
    } else {
      toast.success(t('workbench.detail.requestLookupPendingToast'));
    }
    if (targetLeadId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.customers.memberContacts(targetLeadId.value),
      });
    }
  },
  onError: (err, vars) => {
    if (!vars()) return;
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

function handleRetry() {
  if (isAdmin.value && targetCompanyId.value) {
    void adminDetailQuery.refetch();
  } else {
    const id = targetLeadId.value;
    void memberPackageQuery.refetch().then(result => {
      if (id === targetLeadId.value && result.isSuccess && result.data?.memberContactAccess?.canAccessLead === true) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.customers.memberContacts(id) });
      }
    });
  }
}
</script>

<template>
  <UiDrawer
    v-model:open="open"
    :title="resolvedName"
    :description="
      isAdmin ? t('workbench.detail.drawerSubtitleAdmin') : t('workbench.detail.drawerSubtitleMember')
    "
  >
    <div class="space-y-6 text-ink-primary" data-gs="customer-detail-drawer">
      <!-- 顶部实体抬头条（定制光学 ICO + 国别/域名 + 全屏入口） -->
      <div class="gs-warm-tray flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
        <div class="flex min-w-0 items-center gap-3">
          <div class="inline-flex size-9 shrink-0 items-center justify-center rounded-[10px] border border-brand-border bg-surface">
            <GainosOpticalIcon name="outreach" :size="19" />
          </div>
          <div class="min-w-0 space-y-0.5">
            <p class="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
              <span class="gs-tabular font-mono font-semibold text-ink-primary">
                {{ resolvedCountry || t('workbench.common.unknownRegion') }}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {{ isAdmin ? t('workbench.common.adminRole') : t('workbench.common.memberRole') }}
              </span>
            </p>
            <p class="truncate text-xs text-ink-muted">
              {{ resolvedDomain || t('workbench.common.noDomain') }}
            </p>
          </div>
        </div>

        <UiButton
          v-if="fullPageRoute"
          variant="outline"
          size="xs"
          class="shrink-0"
          data-gs="drawer-open-full-detail"
          @click="handleOpenFullPage"
        >
          {{ t('workbench.detail.openFullPage') }}
          <ArrowUpRight class="size-3.5" />
        </UiButton>
      </div>

      <!-- 一行清爽翡翠绿 6 重合规通过条（配 shield 定制光学 ICO） -->
      <div
        v-if="!isLoading && !hasError"
        class="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-xs font-medium"
        :class="
          attentionGateCount === 0
            ? 'border-pine-border bg-pine-bg text-pine-ink'
            : 'border-brass-border bg-brass-bg text-brass-ink'
        "
        data-gs="drawer-compliance-banner"
      >
        <div class="flex min-w-0 items-center gap-2">
          <GainosOpticalIcon name="shield" :size="17" />
          <span class="truncate">
            {{
              attentionGateCount === 0
                ? t('workbench.detail.compliancePassSummary')
                : t('workbench.compliance.needsAttention', { count: attentionGateCount })
            }}
          </span>
        </div>
        <span class="gs-tabular shrink-0 font-mono text-[11px]">
          {{ 6 - attentionGateCount }}/6
        </span>
      </div>

      <!-- 加载骨架 -->
      <div v-if="isLoading" class="space-y-4">
        <div class="h-24 rounded-xl bg-shell" />
        <div class="h-36 rounded-xl bg-shell" />
        <div class="h-28 rounded-xl bg-shell" />
      </div>

      <!-- 错误兜底 -->
      <div
        v-else-if="hasError"
        class="flex items-center justify-between gap-3 rounded-xl bg-shell px-4 py-3.5 text-xs"
      >
        <div class="space-y-0.5 text-ink-secondary">
          <p class="font-medium text-ink-primary">{{ t('workbench.common.loadFailed') }}</p>
          <p>{{ t('workbench.common.loadFailedHint') }}</p>
        </div>
        <UiButton variant="outline" size="xs" class="shrink-0" @click="handleRetry">
          {{ t('workbench.common.retry') }}
        </UiButton>
      </div>

      <template v-else>
        <!-- ================================================================ -->
        <!-- 标志性立体画册原页实证卡（.gs-straddle-card + 精密阀门 CAD 线稿）    -->
        <!-- ================================================================ -->
        <section
          class="gs-straddle-card group space-y-3 p-4 transition-shadow duration-200 hover:shadow-showcase"
          data-gs="drawer-catalog-proof-card"
        >
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <GainosOpticalIcon name="proof" :size="18" />
              <h3 class="font-display text-sm font-semibold tracking-[-0.015em] text-ink-primary">
                {{ t('workbench.detail.catalogPreviewTitle') }}
              </h3>
            </div>
            <span class="gs-triad-mint text-[11px]">
              {{ t('workbench.detail.catalogPreviewBadge') }}
            </span>
          </div>

          <div class="flex items-center justify-center rounded-lg bg-tray-warm/60 px-3 py-3">
            <CatalogValvePreviewGraphic
              :highlight-text="t('workbench.detail.catalogPreviewHighlight')"
              :width="272"
              :height="154"
              class="w-full max-w-[280px] transition-transform duration-200 ease-out group-hover:scale-[1.015] motion-reduce:transform-none"
            />
          </div>

          <p class="text-xs leading-relaxed text-ink-muted">
            {{ t('workbench.detail.catalogPreviewCaption') }}
          </p>
        </section>

        <!-- ================================================================ -->
        <!-- 区块 1：画册页级实证区（实线暖橙事实 vs 虚线琥珀待核推断）            -->
        <!-- ================================================================ -->
        <section class="space-y-3" data-gs="drawer-section-evidence">
          <div class="flex items-start gap-2.5">
            <GainosOpticalIcon name="catalog" :size="18" class="mt-0.5" />
            <div class="space-y-0.5">
              <h3 class="font-display text-[15px] font-semibold tracking-[-0.015em] text-ink-primary">
                {{ t('workbench.detail.evidenceSectionTitle') }}
              </h3>
              <p class="text-xs text-ink-muted">{{ t('workbench.detail.evidenceSectionHint') }}</p>
            </div>
          </div>

          <ul class="gs-clean-list">
            <!-- 核心已核实域名行 -->
            <li class="flex items-start justify-between gap-3 py-3 text-xs">
              <div class="min-w-0 space-y-0.5">
                <p class="font-medium text-ink-primary">
                  {{ t('workbench.detail.evidenceFieldLabels.domain') }}
                </p>
                <p class="truncate text-ink-muted">
                  {{ resolvedDomain || t('workbench.detail.evidenceVerifiedCatalogFact') }}
                </p>
              </div>
              <span v-if="resolvedDomain" class="gs-evidence-tag shrink-0">
                <EvidenceBadgeIcon :size="12" />
                {{ t('workbench.detail.evidenceBadge') }}
              </span>
              <span v-else class="gs-inference-tag shrink-0">
                {{ t('workbench.detail.inferenceBadge') }}
              </span>
            </li>

            <!-- 后端真实证据记录（已中文化映射 + 智能 humanize） -->
            <li
              v-for="ev in evidenceRows"
              :key="ev.id"
              class="flex items-start justify-between gap-3 py-3 text-xs"
            >
              <div class="min-w-0 space-y-0.5">
                <p class="font-medium text-ink-primary">{{ ev.label }}</p>
                <p class="truncate text-ink-muted">{{ ev.summary }}</p>
              </div>
              <div class="flex shrink-0 flex-col items-end gap-1">
                <span class="gs-evidence-tag">
                  {{ t('workbench.detail.evidenceBadge') }}
                </span>
                <span v-if="ev.fetchedAt" class="gs-tabular font-mono text-[11px] text-ink-muted">
                  {{ formatDate(ev.fetchedAt) }}
                </span>
              </div>
            </li>

            <!-- 买家画像待核推断行 -->
            <li class="flex items-start justify-between gap-3 py-3 text-xs">
              <div class="min-w-0 space-y-0.5">
                <p class="font-medium text-ink-primary">
                  {{ t('workbench.detail.evidenceFieldLabels.profile') }}
                </p>
                <p class="leading-relaxed text-ink-muted">
                  {{ t('workbench.detail.evidenceInferredProfileFact') }}
                </p>
              </div>
              <span class="gs-inference-tag shrink-0">
                {{ t('workbench.detail.inferenceBadge') }}
              </span>
            </li>
          </ul>
        </section>

        <!-- ================================================================ -->
        <!-- 区块 2：6 重行内合规门禁（6 段水平信号条 + 2 列纯净微点清单）        -->
        <!-- ================================================================ -->
        <section class="space-y-4 border-t border-border-subtle pt-5" data-gs="drawer-section-compliance">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-start gap-2">
              <GainosOpticalIcon name="shield" :size="18" class="mt-0.5" />
              <div class="space-y-0.5">
                <h3 class="font-display text-[15px] font-semibold tracking-[-0.015em] text-ink-primary">
                  {{ t('workbench.compliance.stripTitle') }}
                </h3>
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
              :disabled="!targetLeadId || checking"
              data-gs="drawer-recheck-t0"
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

          <!-- 6 段水平信号条 -->
          <div class="space-y-3" data-gs="drawer-compliance-strip">
            <div class="grid grid-cols-6 gap-1.5">
              <div
                v-for="gate in complianceGates"
                :key="gate.id"
                class="h-1.5 rounded-full transition-colors duration-150"
                :class="gateSegmentClass(gate.state)"
                :title="`${t(gate.titleKey)} · ${t(gate.descKey)}`"
              />
            </div>

            <ul class="grid grid-cols-2 gap-x-4 gap-y-2 text-xs text-ink-secondary">
              <li
                v-for="gate in complianceGates"
                :key="gate.id"
                class="flex items-center gap-2 truncate"
                :title="t(gate.descKey)"
              >
                <span class="gs-dot" :class="gateDotClass(gate.state)" />
                <span class="truncate">{{ t(gate.shortKey) }}</span>
              </li>
            </ul>
          </div>

          <!-- 存在待核/拦截门禁时展示清晰原因，杜绝裸 400 -->
          <ul v-if="attentionGateCount > 0" class="space-y-2 text-xs">
            <li
              v-for="gate in complianceGates.filter((g) => g.state !== 'pass')"
              :key="gate.id"
              class="flex items-start gap-2.5 rounded-xl px-3.5 py-2.5"
              :class="gate.state === 'block' ? 'bg-cinnabar-bg text-cinnabar-ink' : 'bg-brass-bg text-brass-ink'"
            >
              <span
                class="gs-dot mt-1.5"
                :class="gate.state === 'block' ? 'gs-dot-cinnabar' : 'gs-dot-brass'"
              />
              <div class="min-w-0 space-y-0.5">
                <p class="font-medium">{{ t(gate.titleKey) }}</p>
                <p class="opacity-90">{{ t(gate.descKey) }}</p>
              </div>
            </li>
          </ul>
        </section>

        <!-- ================================================================ -->
        <!-- 区块 3：联系人清单（Admin 完整核验 vs Member 脱敏锁 + 提交查人审批）  -->
        <!-- ================================================================ -->
        <section class="space-y-4 border-t border-border-subtle pt-6" data-gs="drawer-section-contacts">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div class="space-y-0.5">
              <h3 class="font-display text-[15px] font-semibold tracking-[-0.015em] text-ink-primary">
                {{ t('workbench.detail.contactsSectionTitle') }}
              </h3>
              <p class="text-xs text-ink-muted">
                {{
                  isAdmin
                    ? t('workbench.detail.contactsAdminHint')
                    : t('workbench.detail.contactsMemberHint')
                }}
              </p>
            </div>

            <UiButton
              v-if="isAdmin && resolvedCompanyId"
              variant="primary"
              size="xs"
              :disabled="isDiscoveringForCompany || (!!targetLeadId && !lookupEligible)"
              data-gs="drawer-admin-discover-contacts"
              @click="handleDiscoverContacts"
            >
              <Sparkles class="size-3.5" />
              {{
                isDiscoveringForCompany
                  ? t('workbench.detail.discoverRunning')
                  : t('workbench.detail.discoverContactsBtn')
              }}
            </UiButton>
          </div>

          <!-- Admin 视图：完整联系人 + 核验操作 -->
          <template v-if="isAdmin">
            <div
              v-if="adminContacts.length === 0"
              class="space-y-1 rounded-xl bg-shell px-4 py-3.5 text-xs"
            >
              <p class="font-medium text-ink-primary">{{ t('workbench.detail.noContactsAdminTitle') }}</p>
              <p class="text-ink-muted">{{ t('workbench.detail.noContactsAdminHint') }}</p>
            </div>

            <ul v-else class="gs-clean-list">
              <li
                v-for="contact in adminContacts"
                :key="contact.id"
                class="space-y-2.5 py-3.5 text-xs"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="min-w-0">
                    <p class="text-sm font-semibold text-ink-primary">{{ contact.fullName }}</p>
                    <p class="text-ink-muted">
                      {{ [contact.title, contact.department].filter(Boolean).join(' · ') || '—' }}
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
                      <span class="truncate font-mono text-[11px] text-ink-primary">
                        {{ point.value }}
                      </span>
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
                      data-gs="drawer-verify-point"
                      @click="verifyPointMutation.mutate({ pointId: point.id, current: contactGuard('verify') })"
                    >
                      <BadgeCheck class="size-3" />
                      {{ t('workbench.detail.verifyPointBtn') }}
                    </UiButton>
                  </li>
                </ul>
              </li>
            </ul>
          </template>

          <!-- Member 视图：极净脱敏保护卡 + 提交查人审批 -->
          <template v-else>
            <div
              class="flex items-start gap-3 rounded-xl bg-shell p-4 text-xs"
              data-gs="drawer-member-redacted"
            >
              <RedactedLockIcon :size="18" class="mt-0.5 shrink-0 text-ink-secondary" />
              <div class="min-w-0 flex-1 space-y-2.5">
                <div class="space-y-0.5">
                  <p class="font-semibold text-ink-primary">{{ t('workbench.detail.memberLockTitle') }}</p>
                  <p class="leading-relaxed text-ink-secondary">{{ mayReadContacts ? t('workbench.detail.memberLockDesc') : t('common.noLeadAccess') }}</p>
                </div>

                <div class="flex flex-wrap items-center gap-2">
                  <span
                    v-if="hasPendingMemberLookup"
                    class="inline-flex items-center gap-2 font-medium text-brass-ink"
                  >
                    <span class="gs-dot gs-dot-brass" />
                    {{ t('workbench.detail.requestLookupPendingBadge') }}
                  </span>
                  <UiButton
                    v-else-if="targetLeadId && mayReadContacts"
                    variant="primary"
                    size="xs"
                    :disabled="!lookupEligible || requestLookupMutation.isPending.value"
                    data-gs="drawer-member-request-lookup"
                    @click="requestLookupMutation.mutate(contactGuard('lookup'))"
                  >
                    <UserPlus class="size-3.5" />
                    {{
                      requestLookupMutation.isPending.value
                        ? t('workbench.detail.requestLookupSubmitting')
                        : t('workbench.detail.requestLookupBtn')
                    }}
                  </UiButton>
                </div>
              </div>
            </div>

            <div v-if="mayReadContacts" class="space-y-2">
              <p class="text-xs font-medium text-ink-muted">
                {{ t('workbench.detail.publicRolesTitle') }}
              </p>

              <div v-if="publicRoles.length === 0" class="space-y-1 rounded-xl bg-shell px-4 py-3 text-xs">
                <p class="font-medium text-ink-primary">{{ t('workbench.detail.noPublicRolesTitle') }}</p>
                <p class="text-ink-muted">{{ t('workbench.detail.noPublicRolesHint') }}</p>
              </div>

              <ul v-else class="gs-clean-list">
                <li
                  v-for="role in publicRoles"
                  :key="role.id"
                  class="flex items-center justify-between gap-2 py-2.5 text-xs"
                >
                  <div class="min-w-0">
                    <p class="truncate font-medium text-ink-primary">
                      {{ role.title || role.department || '—' }}
                    </p>
                    <p class="text-ink-muted">
                      {{ [role.department, role.seniority].filter(Boolean).join(' · ') || '—' }}
                    </p>
                  </div>
                  <span class="inline-flex shrink-0 items-center gap-1.5 text-ink-secondary">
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
            </div>
          </template>

          <!-- 公司公开书面通道 -->
          <div v-if="companyChannels.length > 0" class="space-y-2 border-t border-border-subtle pt-4">
            <p class="text-xs font-medium text-ink-muted">
              {{ t('workbench.detail.companyChannelsTitle') }}
            </p>
            <ul class="space-y-1.5">
              <li
                v-for="(ch, idx) in companyChannels.slice(0, 4)"
                :key="`${ch.channel}-${idx}`"
                class="flex items-center justify-between gap-2 rounded-lg bg-shell px-3 py-2 text-xs"
              >
                <span class="truncate font-mono text-[11px] text-ink-primary">{{ ch.value }}</span>
                <span class="shrink-0 text-[11px] text-ink-muted">{{ ch.channel }}</span>
              </li>
            </ul>
          </div>
        </section>
      </template>
    </div>

    <template #footer>
      <div class="flex w-full items-center justify-end gap-2 sm:justify-between">
        <span class="hidden items-center gap-1.5 text-xs text-ink-muted sm:inline-flex">
          <ShieldCheck class="size-3.5 text-pine-accent" />
          <kbd class="gs-kbd">{{ t('workbench.common.escHint') }}</kbd>
          {{ t('workbench.common.close') }}
        </span>

        <div class="flex items-center gap-2">
          <UiButton
            variant="outline"
            size="sm"
            data-gs="drawer-close-btn"
            @click="open = false"
          >
            {{ t('workbench.common.close') }}
          </UiButton>
          <UiButton
            v-if="fullPageRoute"
            variant="primary"
            size="sm"
            @click="handleOpenFullPage"
          >
            {{ t('workbench.detail.openFullPage') }}
            <ArrowUpRight class="size-3.5" />
          </UiButton>
        </div>
      </div>
    </template>
  </UiDrawer>
</template>
