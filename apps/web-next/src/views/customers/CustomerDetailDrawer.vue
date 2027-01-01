<script setup lang="ts">
import { useEntityGuard } from '@/composables/useEntityGuard';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  BriefcaseBusiness,
  FileText,
  Globe,
  Mail,
  UserRoundSearch,
  ChevronLeft,
  ChevronRight,
  ArrowUpRight,
  ArrowLeft,
  RefreshCw,
  UserPlus,
} from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  adminCustomersApi,
  memberCustomersApi,
} from '@/api/domains/customers';
import { buyerEligible } from '@/domains/customers/lead-eligibility';
import { formatCountryLabel } from '@/utils/country';
import { ROUTES } from '@/router/navigation';
import { humanizeDepartment, humanizeSeniority, humanizeSourceType } from '@/utils/humanize-labels';
import EmployeeContactAvatars from '@/components/customers/EmployeeContactAvatars.vue';
import CustomerEmbeddedPanel from './CustomerEmbeddedPanel.vue';
import { useCustomerPreviews } from './customer-previews';
import ContactCard from './ContactCard.vue';
import { CompanyDualBadge, CountryFlagSvg, FloatingCommandDock } from '@/components/visual';
import { useLeadWhatsAppProgress } from '@/components/chat/lead-wa-status';
import { isUuid } from '@/utils/id';
import CustomerFollowup from './CustomerFollowup.vue';
import LeadContactActions from './LeadContactActions.vue';
import FollowupOwnership from './FollowupOwnership.vue';
import { outreachTargets, primaryTargets, usableCompanyChannel } from './outreach-targets';
import { CONFIRMED_STATUSES } from '@/domains/outreach/compose-handoff';
import { type DirectoryView, customerProfileRoute, listReturnQuery, useCustomerPurchaseReturn } from '@/domains/customers/customer-navigation';
import ContactProfilePanel from './ContactProfilePanel.vue';
import { hasDisplayableAvatar } from '@/domains/customers/contact-avatar';
import { companySnapshot, displayCompanyChannels, optionalText, profileAvatar, profileContacts, publicCompanyChannels, useCustomerLabels, type ProfileContact } from './customer-presentation';
import { useContactVerification } from './use-contact-verification';
import ContactValue from './ContactValue.vue';
import { useContactChannel } from './contact-channel';
import { useT0Check } from './use-t0-check';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import {
  GainosOpticalIcon,
  RedactedLockIcon,
} from '@/assets/brand';
import { createReusableTemplate } from '@vueuse/core';
import { TabsList, TabsRoot, TabsTrigger } from 'reka-ui';
import { toast, UiButton, UiDrawer } from '@/components/ui';
import { SHORTCUT_KEYS, useShortcuts } from '@/composables/useShortcuts';
import ContactDiscoveryAction from './ContactDiscoveryAction.vue';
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
    pageProgress?: ReturnType<typeof useLeadWhatsAppProgress>;
    embedded: boolean;
    view: DirectoryView;
    index: number;
    total: number;
    hasMore: boolean;
    locatePage?: number;
    restricted?: boolean;
    leadId?: string | null;
    companyId?: string | null;
    previewCompanyName?: string | null;
    previewDomain?: string | null;
    previewCountry?: string | null;
    previewScore?: number | null;
  }>(),
  {
    leadId: null,
    companyId: null,
    previewCompanyName: null,
    previewDomain: null,
    previewCountry: null,
  },
);

const { t, locale } = useI18n();
const { formatEvidenceFieldLabel, deniedLabel } = useCustomerLabels();
const contactChannel = useContactChannel();
const emit = defineEmits<{ step: [delta: -1 | 1]; locate: [] }>();
const tab = ref('overview');
const selectedContactId = ref<string | null>(null);
const outside = computed(() => props.index < 0);
const inspector = ref<HTMLElement | null>(null);
watch([() => props.leadId, outside, tab, () => selectedContactId.value], () => {
  // The docked body scrolls independently of the customer list.
  if (inspector.value?.parentElement) inspector.value.parentElement.scrollTop = 0;
}, { flush: 'post' });
const tabs = computed(() => [
  { value: 'overview', label: t('workbench.detail.overview') },
  { value: 'contacts', label: t('workbench.detail.contacts') },
  { value: 'activity', label: t('workbench.customers.follow.tab') },
  { value: 'evidence', label: t('workbench.detail.evidence') },
  { value: 'compliance', label: t('workbench.detail.compliance') },
]);

const router = useRouter();
const purchaseReturn = useCustomerPurchaseReturn();
const route = useRoute();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();

const isAdmin = computed(() => sessionStore.isAdmin);
const targetLeadId = computed(() => props.leadId ?? '');
const targetCompanyId = computed(() => props.companyId ?? '');

// Esc 关闭抽屉（priority: 10，低于 ⌘K 命令面板 priority: 30 与弹窗 priority: 20）
useShortcuts([
  {
    combo: SHORTCUT_KEYS.CLOSE_OVERLAY,
    priority: 10,
    enabled: open,
    handler: (event) => {
      const layers = '[data-reka-popper-content-wrapper]:not(:has(> [data-state="closed"])),[role="dialog"]:not([data-state="closed"]),[role="alertdialog"]:not([data-state="closed"])';
      const overlay = layers + ',[role=listbox],[role=menu]';
      if (event.defaultPrevented || document.activeElement?.closest(overlay) ||
        document.querySelector(layers) ||
        (event.target instanceof Element && event.target.closest(overlay))) return false;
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

const leadPackage = computed(() => {
  const pkg = memberPackageQuery.data.value;
  if (!pkg || !targetLeadId.value || pkg.lead_id !== targetLeadId.value) return;
  if (targetCompanyId.value && pkg.company?.canonical_company_id !== targetCompanyId.value) return;
  return pkg;
});
const matchedLead = computed(() =>
  memberPackageQuery.isSuccess.value && !memberPackageQuery.isFetching.value ? leadPackage.value?.lead_id ?? '' : '');

const mayReadContacts = computed(() => isAdmin.value || (
  memberPackageQuery.isSuccess.value && !memberPackageQuery.isFetching.value &&
  leadPackage.value?.memberContactAccess?.canAccessLead === true
));
const memberContactsQuery = useQuery({
  queryKey: computed(() => queryKeys.customers.memberContacts(targetLeadId.value || 'none')),
  queryFn: ({ signal }) => memberCustomersApi.fetchMemberContacts(targetLeadId.value, signal),
  enabled: computed(() => mayReadContacts.value && open.value && !isAdmin.value && Boolean(targetLeadId.value)),
  staleTime: 30_000,
});

const visibleContacts = computed(() => {
  const contacts = memberContactsQuery.data.value;
  return !isAdmin.value && mayReadContacts.value && memberContactsQuery.isSuccess.value &&
    !memberContactsQuery.isFetching.value && contacts?.leadId === matchedLead.value &&
    (!contacts.canonicalCompanyId || contacts.canonicalCompanyId === leadPackage.value?.company.canonical_company_id) &&
    contacts.canAccessLead !== false ? contacts : undefined;
});

// ── 统一实体视图派生 ──

const adminDetail = computed(() => isAdmin.value && targetCompanyId.value &&
  adminDetailQuery.data.value?.company.id === targetCompanyId.value ? adminDetailQuery.data.value : undefined);
const resolvedCompanyId = computed(
  () =>
    adminDetail.value?.company.id ??
    leadPackage.value?.company.canonical_company_id ??
    targetCompanyId.value ??
    '',
);

const resolvedName = computed(
  () =>
    adminDetail.value?.company.name ??
    leadPackage.value?.company.name ??
    props.previewCompanyName ??
    t('workbench.detail.drawerTitleFallback'),
);

const resolvedDomain = computed(
  () =>
    adminDetail.value?.company.domain ??
    leadPackage.value?.company.domain ??
    props.previewDomain ??
    null,
);

const resolvedCountry = computed(
  () =>
    adminDetail.value?.company.country ??
    leadPackage.value?.company.country ??
    props.previewCountry ??
    null,
);

const isLoading = computed(() => {
  if (isAdmin.value && targetCompanyId.value) return adminDetailQuery.isPending.value;
  return memberPackageQuery.isPending.value || (!isAdmin.value && memberContactsQuery.isLoading.value);
});

const hasError = computed(() => {
  if (isAdmin.value && targetCompanyId.value) return adminDetailQuery.isError.value || !adminDetail.value;
  return memberPackageQuery.isError.value || !leadPackage.value;
});

const adminContacts = computed(() => profileContacts(adminDetail.value));
const previews = useCustomerPreviews();
watch([adminDetail, () => adminDetailQuery.isSuccess.value, () => adminDetailQuery.isFetching.value,
  () => props.restricted, targetCompanyId, open], ([detail, success, fetching, restricted, id, visible]) => {
  if (!id || !isAdmin.value || !visible) return;
  if (restricted || (!fetching && (!success || !detail))) previews.forget(id);
  else if (success && !fetching && detail?.company.id === id) previews.record(id, adminContacts.value);
}, { immediate: true });
const [DefineDiscovery, DiscoveryAction] = createReusableTemplate();
const discoveryInHero = computed(() => props.embedded && isAdmin.value && adminContacts.value.length > 0);
const snapshot = computed(() => companySnapshot(adminDetail.value, leadPackage.value, locale.value));

const evidenceRows = computed(() => {
  const adminEvidence = adminDetail.value?.evidence ?? [];
  if (adminEvidence.length > 0) {
    return adminEvidence.slice(0, 5).map((ev, idx) => ({
      id: ev.id ?? `ev-${idx}`,
      label: formatEvidenceFieldLabel(ev.field),
      summary: ev.sourceUrl || humanizeSourceType(ev.providerKey, locale.value) || t('workbench.detail.sourceUnknown'),
      fetchedAt: ev.fetchedAt ?? null,
    }));
  }
  const pkgEvidence = leadPackage.value?.evidence ?? [];
  if (pkgEvidence.length > 0) {
    return pkgEvidence.slice(0, 5).map((ev, idx) => ({
      id: `pkg-ev-${idx}`,
      label: formatEvidenceFieldLabel(ev.field),
      summary: ev.source_url,
      fetchedAt: ev.fetched_at,
    }));
  }
  return [];
});

const buyerVerified = computed(
  () => buyerEligible(leadPackage.value) && leadPackage.value?.fit?.buyerVerification?.status === 'verified',
);

const restrictedByOwner = computed(() => !isAdmin.value && !!matchedLead.value &&
  leadPackage.value?.memberContactAccess?.canAccessLead === false &&
  leadPackage.value.memberContactAccess.hasAssignedOwner === true);
const contactsUnavailable = computed(() => !isAdmin.value && mayReadContacts.value &&
  !memberContactsQuery.isFetching.value && !visibleContacts.value);
const companyChannels = computed(
  () => !mayReadContacts.value || (!isAdmin.value && (!visibleContacts.value || visibleContacts.value.restricted)) ? [] :
    adminDetail.value?.contactChannels ??
    visibleContacts.value?.companyChannels ??
    leadPackage.value?.company_channels ??
    [],
);
// Only company-level values from the current verified package can be shown here.
// Do not add display-only addresses to compose, copy or ownership actions.
const displayChannels = computed(() => restrictedByOwner.value
  ? publicCompanyChannels(leadPackage.value)
  : displayCompanyChannels(companyChannels.value, isAdmin.value
      ? (matchedLead.value ? leadPackage.value?.company_channels : undefined)
      : (visibleContacts.value?.assigned && leadPackage.value?.memberContactAccess?.assigned
        ? companyChannels.value : [])));
const hasSharedEmail = computed(() => displayChannels.value.some(item =>
  item.channel === 'email' && usableCompanyChannel(item)));
const lookupRestricted = computed(() => !!visibleContacts.value?.restricted ||
  leadPackage.value?.status?.toUpperCase() === 'SUPPRESSED' || !!adminDetail.value?.company.status?.match(/^suppressed$/i));

const selectedContact = computed(() => adminContacts.value.find(c => c.id === selectedContactId.value));
const assignedAvatarLead = computed(() => !isAdmin.value && mayReadContacts.value && !lookupRestricted.value &&
  leadPackage.value?.memberContactAccess?.assigned === true && leadPackage.value?.company?.canonical_company_id
  ? matchedLead.value : '');
const employeePanel = ref<InstanceType<typeof EmployeeContactAvatars> | null>(null);
const showingPeople = computed(() => !!assignedAvatarLead.value && !!employeePanel.value?.count);

const contactCount = computed(() => isAdmin.value ? adminContacts.value.length : showingPeople.value ? employeePanel.value?.count : 0);

const checkTarget = computed(() => {
  const profiles = mayReadContacts.value ? (adminDetail.value?.socialProfiles ??
    visibleContacts.value?.socialProfiles ?? leadPackage.value?.social_profiles ?? []) : [];
  return primaryTargets(outreachTargets(companyChannels.value, profiles, selectedContact.value),
    resolvedName.value, selectedContact.value);
});
const { checkEligibility, checking, t0CheckResult, deniedChannels, lookupEligible } =
  useT0Check(matchedLead, resolvedCompanyId, leadPackage, resolvedCountry, open, checkTarget);

const hasSuppressedContact = computed(() =>
  adminContacts.value.some(
    (c) =>
      isSuppressed(c.suppression) ||
      (c.contactPoints ?? []).some((p) => p.status?.toUpperCase() === 'BLOCKED' || isSuppressed(p.suppression)),
  ),
);

const complianceGates = computed(() =>
  buildComplianceGates({
    country: resolvedCountry.value,
    hasSuppressedContact: hasSuppressedContact.value,
    sanctionsStatus: leadPackage.value?.sanctions?.status ?? null,
    t0CheckResult: t0CheckResult.value,
  }),
);

const outreachBlocked = computed(() => lookupRestricted.value || complianceGates.value.some(gate => gate.state === 'block'));
const attentionGateCount = computed(() => countAttentionGates(complianceGates.value));

const publicRoles = computed(() => visibleContacts.value?.roles ?? []);
const memberLookupRequests = computed(() => visibleContacts.value?.lookupRequests ?? []);
const hasPendingMemberLookup = computed(() =>
  memberLookupRequests.value.some((req) =>
    ['PENDING_APPROVAL', 'EXECUTING', 'APPROVED', 'EXECUTION_UNCERTAIN'].includes(req.status),
  ),
);

const profileLabel = computed(() => {
  if (leadPackage.value?.fit?.buyerVerification?.status === 'excluded') {
    return t('workbench.customers.statusLabels.excluded');
  }
  return buyerVerified.value ? t('workbench.customers.tabs.verified') : t('workbench.customers.statusLabels.pending');
});

const headerChannels = computed(() => {
  return ['email', 'phone'].flatMap(kind => displayChannels.value.filter(ch =>
    ch.channel === kind && usableCompanyChannel(ch),
  ).slice(0, 1));
});
const otherChannels = computed(() => displayChannels.value.filter(ch => !headerChannels.value.includes(ch)));
const companyMethods = computed(() => [...headerChannels.value, ...otherChannels.value]);
const profileLocation = computed(() => [
  formatCountryLabel(resolvedCountry.value, locale.value, false), leadPackage.value?.company.city,
].filter(Boolean).join(' · '));
const canOpenPurchases = computed(() => !!matchedLead.value && mayReadContacts.value &&
  !!(canReadFollowup.value || adminContacts.value.length || publicRoles.value.length || showingPeople.value));
function openRelatedPurchases() {
  const leadId = matchedLead.value;
  if (!leadId || !mayReadContacts.value) return;
  const state = purchaseReturn.save(leadId, targetCompanyId.value, selectedContact.value?.id, route.query);
  if (state) void router.push({ path: ROUTES.PURCHASES, query: { leadId }, state });
}

// ── 角色感知全屏详情路由 ──

const fullPageRoute = computed(() => {
  const companyId = isAdmin.value ? resolvedCompanyId.value : null;
  if (!targetLeadId.value && !companyId) return null;
  return customerProfileRoute(
    targetLeadId.value, companyId, listReturnQuery(route.query), selectedContactId.value,
  );
});

function handleOpenFullPage() {
  if (fullPageRoute.value) void router.push(fullPageRoute.value);
}

const canReadFollowup = computed(() => {
  const pkg = leadPackage.value;
  return memberPackageQuery.isSuccess.value &&
    pkg?.lead_id === targetLeadId.value && !!resolvedCompanyId.value &&
    pkg.company.canonical_company_id === resolvedCompanyId.value && CONFIRMED_STATUSES.includes(pkg.status);
});

const activityAllowed = computed(() => open.value && !!sessionStore.workspaceId && !!sessionStore.snapshot?.userId &&
  !sessionStore.isIdentityOnly && isUuid(matchedLead.value) && canReadFollowup.value && !props.restricted &&
  mayReadContacts.value && !lookupRestricted.value && (isAdmin.value ||
    (!!visibleContacts.value && leadPackage.value?.memberContactAccess?.channelsRestrictedByAssignment === false)));
const canReach = computed(() => activityAllowed.value && buyerEligible(leadPackage.value) && !outreachBlocked.value && !checking.value);
const offPageProgress = useLeadWhatsAppProgress(() => canReach.value && !props.pageProgress ? [matchedLead.value] : []);
const progress = computed(() => props.pageProgress ?? offPageProgress);
const quickActions = computed(() => ({
  leadId: matchedLead.value, companyId: resolvedCompanyId.value,
  allowed: progress.value.isLeadAllowed(matchedLead.value), latest: progress.value.getLatestProgress(matchedLead.value),
  emailDisabled: deniedChannels.value.some(item => ['email', 'mailto'].includes(item.channel)),
  chatDisabled: deniedChannels.value.some(item => item.channel === 'whatsapp'),
  contactId: selectedContact.value?.id,
}));

// ── Admin 操作：核验联系方式 + 240s 后台挖掘联系人（挂载顶栏胶囊） ──

const contactEntity = () => open.value ? JSON.stringify([targetCompanyId.value, targetLeadId.value]) : null;
const contactGuard = useEntityGuard(contactEntity);
watch([contactEntity, isAdmin], () => {
  selectedContactId.value = null;
  tab.value = 'overview';
}, { flush: 'sync' });
watch(tab, () => { selectedContactId.value = null; }, { flush: 'sync' });
const previewContacts = computed(() => {
  const priority = ['economic_buyer', 'decision_maker', 'procurement', 'technical_buyer'];
  const rank = (c: ProfileContact) => {
    const index = priority.indexOf(typeof c.buyingRole === 'string' ? c.buyingRole.toLowerCase() : '');
    return index === -1 ? priority.length : index;
  };
  // Vary the preview slots without changing identity, counts, or the full list.
  const ranked = [...adminContacts.value].sort((a, b) =>
    Number(a.affiliationStatus === 'FORMER_SUSPECTED') - Number(b.affiliationStatus === 'FORMER_SUSPECTED') ||
    Number(hasDisplayableAvatar(profileAvatar(b))) - Number(hasDisplayableAvatar(profileAvatar(a))) ||
    rank(a) - rank(b));
  const labels = new Set<string>();
  const preview: ProfileContact[] = [];
  for (const contact of ranked) {
    const name = contact.nameDerivedPendingReview ? '' : optionalText(contact.fullName);
    if (name) {
      const key = [name, optionalText(contact.title) || optionalText(contact.department)]
        .join('\n').toLowerCase().replace(/\s+/g, ' ');
      if (labels.has(key)) continue;
      labels.add(key);
    }
    preview.push(contact);
    if (preview.length === (props.embedded ? 3 : 2)) break;
  }
  return preview;
});

function showContact(id: string) {
  tab.value = 'contacts';
  selectedContactId.value = id;
}

const { verifyingPointId, verifyPoint } = useContactVerification(
  () => open.value ? adminDetail.value?.company.id : undefined, () => selectedContact.value,
);

// ── Member 操作：提交查人审批（优先免费复用，否则推送 Admin 审批） ──

const canRequestLookup = computed(() => !isAdmin.value && !!matchedLead.value && mayReadContacts.value &&
  !!visibleContacts.value && !hasPendingMemberLookup.value && lookupEligible.value &&
  !outreachBlocked.value && !checking.value);
const requestLookupMutation = useMutation({
  mutationFn: (current: () => boolean) => {
    if (!current()) throw new Error('Stale');
    if (!canRequestLookup.value) throw new Error(t('workbench.compliance.pendingEvidence'));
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

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = dayjs(iso);
  return d.isValid() ? d.format('YYYY-MM-DD') : '—';
}

function handleRetry() {
  if (isAdmin.value && targetCompanyId.value) {
    void adminDetailQuery.refetch();
    if (targetLeadId.value) void memberPackageQuery.refetch();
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
  <DefineDiscovery>
    <ContactDiscoveryAction
      v-if="isAdmin && resolvedCompanyId"
      drawer :secondary="adminContacts.length > 0" :company-id="resolvedCompanyId" :company-name="resolvedName" :lead-id="matchedLead"
      :suppressed="adminDetail?.company.status?.toUpperCase() === 'SUPPRESSED'"
      :disabled="!adminDetail || outreachBlocked || checking || (!!targetLeadId && (!matchedLead || !lookupEligible))"
    />
  </DefineDiscovery>
  <component :is="embedded ? CustomerEmbeddedPanel : UiDrawer" v-model:open="open" :title="t('workbench.detail.drawerTitleFallback')">
    <template #header-actions>
      <div class="items-center gap-1 whitespace-nowrap" :class="embedded ? 'flex min-w-0 flex-1' : 'hidden sm:inline-flex'">
        <UiButton v-if="embedded" size="xs" variant="ghost" class="shrink-0 px-1.5 @lg:px-2.5" data-gs="drawer-back" @click="open = false">
          <ArrowLeft class="size-4" />{{ t(view === 'gallery' ? 'workbench.customers.backToGallery' : 'workbench.customers.backToList') }}
        </UiButton>
        <UiButton v-if="embedded && locatePage" variant="ghost" size="xs" class="ml-auto min-w-0 truncate px-1 text-brand-primary" @click="emit('locate')">
          {{ t('workbench.customers.locatePage', { page: locatePage }) }}
        </UiButton>
        <span v-else-if="!outside" class="ml-auto min-w-0 truncate text-xs text-ink-muted tabular-nums" role="status">
          <span :class="embedded && '@max-[26rem]:sr-only'">{{ t(hasMore ? 'workbench.customers.partialPosition' : 'workbench.customers.position', { current: index + 1, total }) }}</span>
          <span v-if="embedded" aria-hidden="true" class="@[26rem]:hidden">{{ index + 1 }} / {{ total }}{{ hasMore ? '+' : '' }}</span>
        </span>
        <UiButton v-for="delta in ([-1, 1] as const)" :key="delta" variant="ghost" size="xs"
          class="shrink-0 px-1.5 @lg:px-2.5" :class="outside && delta === -1 ? 'ml-auto' : ''"
          :disabled="delta === -1 ? index <= 0 : index + 1 >= total"
          :aria-label="t(delta === -1 ? 'workbench.detail.previous' : 'workbench.detail.next')"
          @click="emit('step', delta)">
          <ChevronLeft v-if="delta === -1" class="size-4" />
          <span class="hidden @[36rem]:inline">{{ t(delta === -1 ? 'workbench.customers.previous' : 'workbench.customers.next') }}</span>
          <ChevronRight v-if="delta === 1" class="size-4" />
        </UiButton>
        <UiButton v-if="embedded && fullPageRoute" variant="ghost" size="xs" class="shrink-0 px-1.5 text-brand-primary @lg:px-2.5"
          :aria-label="t('workbench.detail.openFullPage')" :title="t('workbench.detail.openFullPage')"
          data-gs="drawer-open-full-detail" @click="handleOpenFullPage">
          <span class="hidden @[18rem]:inline">{{ t('workbench.customers.rowFullDetail') }}</span>
          <ArrowUpRight class="size-4" />
        </UiButton>
      </div>
    </template>
    <div :key="leadId ?? ''" ref="inspector" :class="{ embedded }" class="customer-body space-y-4 text-ink-primary @[44rem]:space-y-6" data-gs="customer-detail-drawer">
      <header class="relative -mx-4 -mt-4 flex min-h-20 items-start gap-3 overflow-hidden bg-surface px-4 py-3 sm:-mx-6 sm:-mt-5 sm:px-6 @[44rem]:min-h-24 @[44rem]:gap-5 @[44rem]:py-4">
        <CompanyDualBadge :stable-id="resolvedCompanyId || matchedLead" :name="resolvedName" />
        <div class="relative min-w-0 flex-1">
          <h3 class="font-display text-xl leading-tight font-semibold tracking-tight @[44rem]:text-2xl [overflow-wrap:anywhere]">{{ resolvedName }}</h3>
          <div class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-secondary">
            <CountryFlagSvg v-if="resolvedCountry" :iso="resolvedCountry" decorative />
            <span v-if="profileLocation || resolvedDomain" class="[overflow-wrap:anywhere]">
              {{ [profileLocation, resolvedDomain].filter(Boolean).join(' · ') }}
            </span>
            <span v-if="previewScore != null" data-gs="drawer-match-score" class="rounded border px-1.5 font-medium whitespace-nowrap tabular-nums"
              :class="previewScore >= 85 && !restricted ? 'border-pine-border bg-pine-bg text-pine-ink' : 'border-border-subtle bg-surface-subtle'">
              {{ t('workbench.customers.matchScore', { score: previewScore }) }}
            </span>
          </div>
          <div v-if="canOpenPurchases || discoveryInHero" class="mt-2 flex flex-wrap items-center gap-2">
            <UiButton v-if="canOpenPurchases" variant="outline" size="xs"
              class="max-w-full border-border-default bg-surface/95 hover:border-brand-border"
              data-gs="customer-related-purchases" @click="openRelatedPurchases">
              <FileText class="size-4" />{{ t('workbench.customers.relatedPurchases') }}
            </UiButton>
            <DiscoveryAction v-if="discoveryInHero" />
          </div>
        </div>
      </header>
      <div v-if="outside" role="status" class="flex flex-wrap items-center justify-between gap-1 rounded-lg bg-brass-bg px-3 py-2 text-xs text-brass-ink [overflow-wrap:anywhere]">
        {{ t('workbench.customers.outside', { name: resolvedName }) }}
        <UiButton size="xs" variant="ghost" @click="emit('locate')">{{ t('workbench.customers.resetAndLocate') }}</UiButton>
      </div>

      <button v-if="outreachBlocked" type="button" data-gs="drawer-compliance-banner"
        class="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-cinnabar-border bg-cinnabar-bg px-3 py-2 text-left text-xs font-medium text-cinnabar-ink"
        @click="tab = 'compliance'">
        <GainosOpticalIcon name="shield" :size="17" />
        <span role="alert" class="flex-1">{{ t('workbench.compliance.outreachBlocked') }}</span>
        <ChevronRight class="size-3.5 shrink-0" />
      </button>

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
        <TabsRoot v-model="tab" :class="embedded && '-mx-6 border-b border-border-subtle px-6'">
          <TabsList class="gs-underline-tabs overflow-x-auto gap-3 @max-[26rem]:gap-2 @lg:gap-5" :class="embedded && 'h-10 border-0'">
            <TabsTrigger v-for="item in tabs" :key="item.value" :value="item.value" :aria-label="item.label"
              class="gs-motion-press gs-underline-tab whitespace-nowrap @max-[26rem]:px-0 @max-[26rem]:text-xs" :class="embedded && 'py-0'">
              {{ item.label }}<span v-if="item.value === 'contacts' && contactCount"> ({{ contactCount }})</span>
            </TabsTrigger>
          </TabsList>
        </TabsRoot>

        <template v-if="tab === 'activity'">
          <CustomerFollowup v-if="activityAllowed" :key="[sessionStore.sessionGeneration, matchedLead, resolvedCompanyId].join(':')" :lead-id="matchedLead" />
          <p v-else class="text-sm text-ink-muted">{{ t('workbench.customers.follow.private') }}</p>
        </template>
        <div v-show="tab === 'overview' || (tab === 'contacts' && !selectedContact && (showingPeople || (isAdmin && resolvedCompanyId) || canRequestLookup))"
          :class="tab === 'overview' && ['grid items-start @[44rem]:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] @[44rem]:gap-7', embedded ? 'gap-4' : 'gap-5']">
          <div class="min-w-0 space-y-4">
            <EmployeeContactAvatars v-if="open && assignedAvatarLead && (tab === 'overview' || tab === 'contacts')"
              ref="employeePanel" :key="assignedAvatarLead" :lead-id="assignedAvatarLead" :compact="tab === 'overview'"
              @expand="tab = 'contacts'" />
            <section v-if="tab === 'overview'" :class="embedded ? 'space-y-1' : 'space-y-3'" data-gs="drawer-catalog-proof-card">
              <div v-if="!showingPeople" class="flex flex-wrap items-center justify-between gap-2">
                <h3 class="font-semibold">{{ t('workbench.detail.keyContacts') }}</h3>
                <UiButton v-if="isAdmin && adminContacts.length > previewContacts.length || !isAdmin && publicRoles.length > 1"
                  variant="ghost" size="xs" @click="tab = 'contacts'">
                  {{ t('workbench.common.viewAll') }} ({{ isAdmin ? adminContacts.length : publicRoles.length }})
                  <ChevronRight class="size-3.5" />
                </UiButton>
              </div>
              <div v-if="isAdmin && previewContacts.length" class="divide-y divide-border-subtle" :class="embedded && '[&>button]:py-1.5'">
                <ContactCard v-for="contact in previewContacts" :key="contact.id" compact
                  :contact="contact" @click="showContact(contact.id)" />
              </div>
              <div v-else-if="!isAdmin && !mayReadContacts" class="flex items-start gap-3 py-2 text-sm">
                <span class="grid size-10 shrink-0 place-content-center rounded-full bg-surface-subtle text-ink-muted">
                  <RedactedLockIcon :size="19" />
                </span>
                <div class="space-y-1">
                  <p class="font-semibold">{{ t('workbench.detail.ownerRestricted') }}</p>
                  <p class="text-[13px] text-ink-secondary">
                    {{ t(restrictedByOwner ? 'workbench.detail.ownerRestrictedHint' : 'common.noLeadAccess') }}
                  </p>
                </div>
              </div>
              <div v-else-if="contactsUnavailable" role="status" class="space-y-2 text-[13px] text-ink-secondary">
                <p>{{ t('workbench.detail.contactsUnavailable') }}</p>
                <UiButton variant="outline" size="xs" @click="handleRetry">{{ t('workbench.common.retry') }}</UiButton>
              </div>
              <div v-else-if="!isAdmin && !showingPeople && publicRoles[0]" class="space-y-2.5">
                <div class="flex items-center gap-3">
                  <span class="grid size-11 shrink-0 place-content-center rounded-full bg-pine-bg text-pine-ink">
                    <BriefcaseBusiness class="size-5" />
                  </span>
                  <div class="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
                    <h4 class="text-[15px] font-semibold">{{ publicRoles[0].title || humanizeDepartment(publicRoles[0].department, locale) || t('workbench.detail.publicRolesTitle') }}</h4>
                    <p class="text-xs text-ink-secondary">{{ t(publicRoles[0].hasVerifiedContactPoint ? 'workbench.detail.publicRolesVerified' : 'workbench.detail.publicRolesUnverified') }}</p>
                  </div>
                </div>
                <p class="text-[13px] leading-relaxed text-ink-secondary">{{ t('workbench.detail.memberLockDesc') }}</p>
              </div>
              <div v-else-if="!showingPeople && !lookupRestricted && !outreachBlocked" class="flex items-center gap-3 py-1.5">
                <span class="grid size-10 shrink-0 place-content-center rounded-full bg-surface-subtle text-ink-muted">
                  <Mail v-if="hasSharedEmail" class="size-5" />
                  <UserRoundSearch v-else class="size-5" />
                </span>
                <div class="space-y-1">
                  <p class="font-medium">{{ t(hasSharedEmail ? 'workbench.detail.sharedEmail' : 'workbench.detail.noContactsAdminTitle') }}</p>
                  <p v-if="hasSharedEmail" class="text-xs text-ink-secondary">{{ t('workbench.detail.sharedHint') }}</p>
                  <p v-else-if="canRequestLookup" class="text-xs text-ink-secondary">{{ t('workbench.detail.noPublicRolesHint') }}</p>
                </div>
              </div>
              <p v-if="hasPendingMemberLookup" role="status" class="text-[13px] text-brass-ink">{{ t('workbench.detail.requestLookupPendingBadge') }}</p>
              <p v-if="targetLeadId && !matchedLead && !memberPackageQuery.isFetching.value"
                class="text-xs text-cinnabar-ink" role="status">{{ t('workbench.customers.contextMismatch') }}</p>
            </section>

            <div v-show="((isAdmin && resolvedCompanyId && !discoveryInHero) || canRequestLookup) && (tab === 'contacts' || tab === 'overview')"
              class="space-y-2">
              <DiscoveryAction v-if="!discoveryInHero" />
              <template v-if="canRequestLookup">
                <UiButton
                  variant="outline" size="sm" class="w-auto" :disabled="requestLookupMutation.isPending.value"
                  data-gs="drawer-member-request-lookup" @click="requestLookupMutation.mutate(contactGuard('lookup'))"
                >
                  <UserPlus class="size-4" />
                  {{ t(requestLookupMutation.isPending.value ? 'workbench.detail.requestLookupSubmitting' : 'workbench.detail.requestLookupBtn') }}
                </UiButton>
                <p class="text-xs leading-relaxed text-ink-secondary">{{ t('workbench.detail.lookupCost') }}</p>
              </template>
            </div>
          </div>
          <section v-if="tab === 'overview'" class="min-w-0 border-t border-border-subtle @[44rem]:border-t-0 @[44rem]:border-l @[44rem]:pt-0 @[44rem]:pl-7"
            :class="embedded ? 'space-y-2 pt-3' : 'space-y-3.5 pt-5'">
            <div class="flex flex-wrap items-center justify-between gap-1">
              <h3 class="font-semibold">{{ t('workbench.detail.publicChannels') }}</h3>
              <UiButton variant="ghost" size="xs" class="text-brand-primary" @click="tab = 'evidence'">
                {{ t('workbench.detail.viewSources') }} <ChevronRight class="size-3.5" />
              </UiButton>
            </div>
            <div v-if="resolvedDomain" class="flex items-center gap-3 py-1">
              <span class="grid size-9 shrink-0 place-content-center rounded-lg bg-surface-subtle text-ink-secondary">
                <Globe class="size-4" />
              </span>
              <div class="min-w-0">
                <p class="font-medium">{{ t('workbench.detail.channels.website') }}</p>
                <p class="mt-0.5 text-[13px] text-ink-secondary [overflow-wrap:anywhere]">{{ resolvedDomain }}</p>
              </div>
            </div>
            <p v-if="!companyMethods.length && !resolvedDomain" class="text-[13px] text-ink-muted">{{ t('workbench.detail.noChannelsHint') }}</p>
            <div v-for="(ch, idx) in companyMethods.slice(0, 4)" :key="ch.channel + '-' + idx">
              <ContactValue
                :channel="ch.channel" :value="ch.value" :label="ch.channel === 'email' ? t('workbench.customers.companyEmail') : contactChannel(ch.channel).label"
                :can-copy="mayReadContacts && !outreachBlocked && usableCompanyChannel(ch)"
              />
            </div>
            <UiButton v-if="companyMethods.length > 4" size="xs" variant="ghost" @click="handleOpenFullPage">
              {{ t('workbench.common.viewAll') }} ({{ companyMethods.length }}) <ChevronRight class="size-3.5" />
            </UiButton>
            <FollowupOwnership class="mt-4 border-t border-border-subtle pt-4" v-if="canReadFollowup" v-show="!!matchedLead" :key="targetLeadId"
              :lead-id="targetLeadId" :company-id="resolvedCompanyId" />
          </section>
        </div>

        <div v-if="tab === 'evidence'" class="space-y-2">
          <p v-if="snapshot.description" class="text-sm text-ink-secondary">{{ snapshot.description }}</p>
          <div v-if="snapshot.scale.length" class="flex flex-wrap gap-2">
            <span v-for="metric in snapshot.scale" :key="metric" class="gs-triad-slate">{{ metric }}</span>
          </div>
          <p v-if="snapshot.summary" class="text-sm leading-relaxed text-ink-secondary [overflow-wrap:anywhere]">{{ snapshot.summary }}</p>
          <dl class="divide-y divide-border-subtle text-sm">
            <div class="flex justify-between gap-4 py-2">
              <dt class="text-ink-secondary">{{ t('workbench.detail.evidenceFieldLabels.profile') }}</dt>
              <dd>{{ profileLabel }}</dd>
            </div>
            <div class="flex justify-between gap-4 py-2">
              <dt class="text-ink-secondary">{{ t('workbench.detail.evidence') }}</dt>
              <dd>{{ t('workbench.detail.shownSources', { count: evidenceRows.length }) }}</dd>
            </div>
          </dl>
        </div>
        <section v-show="tab === 'evidence'" class="space-y-3" data-gs="drawer-section-evidence">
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
            <li v-if="!evidenceRows.length" class="py-4 text-sm text-ink-muted">{{ t('workbench.detail.noSources') }}</li>
            <!-- 后端真实证据记录（已中文化映射 + 智能 humanize） -->
            <li
              v-for="ev in evidenceRows"
              :key="ev.id"
              class="flex items-start justify-between gap-3 py-3 text-xs"
            >
              <div class="min-w-0 space-y-0.5">
                <p class="font-medium text-ink-primary">{{ ev.label }}</p>
                <p class="break-all text-ink-muted">{{ ev.summary }}</p>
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

          </ul>
        </section>

        <!-- ================================================================ -->
        <!-- 区块 2：6 重行内合规门禁（6 段水平信号条 + 2 列纯净微点清单）        -->
        <!-- ================================================================ -->
        <section v-show="tab === 'compliance'" class="space-y-4" data-gs="drawer-section-compliance">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-start gap-2">
              <GainosOpticalIcon name="shield" :size="18" class="mt-0.5" />
              <div class="space-y-0.5">
                <h3 class="font-display text-[15px] font-semibold tracking-[-0.015em] text-ink-primary">
                  {{ t('workbench.compliance.stripTitle') }}
                </h3>
                <p class="text-xs text-ink-muted">
                  {{
                    outreachBlocked ? t('workbench.compliance.outreachBlocked') :
                    attentionGateCount === 0
                      ? t('workbench.compliance.allPassed')
                      : t('workbench.compliance.needsAttention', { count: attentionGateCount })
                  }}
                </p>
              </div>
            </div>
          </div>
          <UiButton v-if="mayReadContacts" variant="outline" size="sm" :disabled="!matchedLead || checking" data-gs="drawer-recheck-t0" @click="checkEligibility">
            <RefreshCw class="size-3.5" />{{ t(checking ? 'workbench.compliance.rechecking' : 'workbench.compliance.liveRecheck') }}
          </UiButton>
          <p v-for="item in deniedChannels" :key="item.channel" class="text-xs text-cinnabar-ink">
            {{ deniedLabel(item, t0CheckResult?.consentStatus === 'OPT_OUT') }}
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
                class="flex items-center gap-2"
                :title="t(gate.descKey)"
              >
                <span class="gs-dot" :class="gateDotClass(gate.state)" />
                <span>{{ t(gate.shortKey) }}</span>
              </li>
            </ul>
          </div>

          <!-- 存在待核/拦截门禁时展示清晰原因，杜绝裸 400 -->
          <ul v-if="attentionGateCount > 0" class="divide-y divide-border-subtle text-xs">
            <li
              v-for="gate in complianceGates.filter((g) => g.state !== 'pass')"
              :key="gate.id"
              class="flex items-start gap-2.5 py-2.5"
              :class="gate.state === 'block' ? 'text-cinnabar-ink' : 'text-brass-ink'"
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
        <section v-show="tab === 'contacts'" class="space-y-4" data-gs="drawer-section-contacts">
          <template v-if="isAdmin && selectedContact">
            <UiButton variant="ghost" size="xs" @click="selectedContactId = null">
              <ArrowLeft class="size-3.5" />{{ t('workbench.detail.backToContacts') }}
            </UiButton>
            <LeadContactActions v-if="canReach" v-bind="quickActions" />
            <ContactProfilePanel
              :company-id="resolvedCompanyId" :contact="selectedContact"
              :evidence="adminDetail?.evidence"
              :may-read-contacts="mayReadContacts"
              :verifying-point-id="verifyingPointId"
              @verify="verifyPoint"
            />
          </template>
          <div v-else class="flex flex-wrap items-start justify-between gap-2">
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
          </div>

          <!-- Admin 视图：完整联系人 + 核验操作 -->
          <template v-if="tab === 'contacts' && isAdmin && !selectedContact">
            <div
              v-if="adminContacts.length === 0"
              class="space-y-1 rounded-xl bg-shell px-4 py-3.5 text-xs"
            >
              <p class="font-medium text-ink-primary">{{ t('workbench.detail.noContactsAdminTitle') }}</p>
              <p v-if="lookupEligible && !outreachBlocked" class="text-ink-muted">{{ t('workbench.detail.noContactsAdminHint') }}</p>
            </div>

            <ul v-else class="grid gap-2 @[44rem]:grid-cols-2">
              <li v-for="contact in adminContacts" :key="contact.id">
                <ContactCard :contact="contact" @click="showContact(contact.id)" />
              </li>
            </ul>
          </template>

          <template v-if="!isAdmin">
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

                <div v-if="hasPendingMemberLookup" class="flex flex-wrap items-center gap-2">
                  <span
                    class="inline-flex items-center gap-2 font-medium text-brass-ink"
                  >
                    <span class="gs-dot gs-dot-brass" />
                    {{ t('workbench.detail.requestLookupPendingBadge') }}
                  </span>
                </div>
              </div>
            </div>

            <div v-if="mayReadContacts && (!showingPeople || publicRoles.length || contactsUnavailable)" class="space-y-2">
              <p class="text-xs font-medium text-ink-muted">
                {{ t('workbench.detail.publicRolesTitle') }}
              </p>

              <div v-if="contactsUnavailable" role="status" class="space-y-2 text-[13px] text-ink-secondary">
                <p>{{ t('workbench.detail.contactsUnavailable') }}</p>
                <UiButton variant="outline" size="xs" @click="handleRetry">{{ t('workbench.common.retry') }}</UiButton>
              </div>
              <div v-else-if="!showingPeople && publicRoles.length === 0" class="space-y-1 rounded-xl bg-shell px-4 py-3 text-xs">
                <p class="font-medium text-ink-primary">{{ t('workbench.detail.noPublicRolesTitle') }}</p>
                <p v-if="canRequestLookup" class="text-ink-muted">{{ t('workbench.detail.noPublicRolesHint') }}</p>
              </div>

              <ul v-else class="gs-clean-list">
                <li
                  v-for="role in publicRoles"
                  :key="role.id"
                  class="flex items-center justify-between gap-2 py-2.5 text-xs"
                >
                  <div class="min-w-0">
                    <p class="truncate font-medium text-ink-primary">
                      {{ role.title || humanizeDepartment(role.department, locale) || '—' }}
                    </p>
                    <p class="text-ink-muted">
                      {{ [humanizeDepartment(role.department, locale), humanizeSeniority(role.seniority, locale)].filter(Boolean).join(' · ') || '—' }}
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

        </section>
        <FloatingCommandDock v-if="canReach || (embedded && fullPageRoute)" :actions="fullPageRoute
          ? [{ id: 'profile', label: t('workbench.customers.follow.profile'), primary: true, handler: handleOpenFullPage }] : []">
          <template #leading><LeadContactActions v-if="canReach" dock v-bind="quickActions" /></template>
        </FloatingCommandDock>
      </template>
    </div>

    <template v-if="!embedded && !canReach" #footer>
      <UiButton v-if="fullPageRoute" variant="outline" size="sm" class="min-h-10 w-full" @click="handleOpenFullPage">
        {{ t('workbench.detail.openFullPage') }}
      </UiButton>
    </template>
  </component>
</template>

<style scoped>
.customer-body.embedded > header { margin-bottom: 0; padding-block: .875rem; }
.customer-body.embedded > header + [role="status"],
.customer-body.embedded > header + button { margin-top: 1rem; }
@media (prefers-reduced-motion: no-preference) {
  .customer-body { animation: reveal-customer 165ms cubic-bezier(.22,1,.36,1); }
  @keyframes reveal-customer { from { opacity: .35; transform: translateY(5px); } }
}
</style>
