<script setup lang="ts">
import { buildLeadEmailComposeRoute } from '@/domains/outreach/lead-compose';
import { CompanyDualBadge, CountryFlagSvg } from '@/components/visual';
import { useLeadWhatsAppProgress } from '@/components/chat/lead-wa-status';
import LeadContactActions from './LeadContactActions.vue';
import { CONFIRMED_STATUSES } from '@/domains/outreach/compose-handoff';
import { safeExternalHref } from '@/utils/url';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  ArrowLeft,
  BriefcaseBusiness,
  ExternalLink,
  RefreshCw,
  UserPlus,
} from '@lucide/vue';
import { computed, nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  adminCustomersApi,
  memberCustomersApi,
} from '@/api/domains/customers';
import { buyerEligible, sanctionsHeld } from '@/domains/customers/lead-eligibility';
import { formatCountryLabel } from '@/utils/country';
import { humanizeDepartment, humanizeSeniority, humanizeSourceType } from '@/utils/humanize-labels';
import EmployeeContactAvatars from '@/components/customers/EmployeeContactAvatars.vue';
import ContactCard from './ContactCard.vue';
import ContactProfilePanel from './ContactProfilePanel.vue';
import { companySnapshot, displayCompanyChannels, profileContacts, publicCompanyChannels, useCustomerLabels } from './customer-presentation';
import { useContactVerification } from './use-contact-verification';
import ContactValue from './ContactValue.vue';
import FollowupOwnership from './FollowupOwnership.vue';
import { useDeliverySelection } from './use-delivery-selection';
import { outreachTargets, primaryTargets, usableCompanyChannel } from './outreach-targets';
import CustomerTouchHistory from './CustomerTouchHistory.vue';
import LeadDraftReview from './LeadDraftReview.vue';
import { listReturnQuery, recentChatsRoute, sourcingReturnTarget, useCustomerPurchaseReturn } from '@/domains/customers/customer-navigation';
import { inboxObjectId } from '@/domains/inbox/navigation';
import { useEntityGuard } from '@/composables/useEntityGuard';
import { useContactChannel } from './contact-channel';
import { useT0Check } from './use-t0-check';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import {
  ChannelBrandIcon,
  EmptyRestrictedSeal,
  GainosOpticalIcon,
  RedactedLockIcon,
} from '@/assets/brand';
import { toast, UiButton } from '@/components/ui';
import { routeBuilders, ROUTES } from '@/router/navigation';
import ContactDiscoveryAction from './ContactDiscoveryAction.vue';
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

const { t, locale } = useI18n();
const { formatEvidenceFieldLabel, deniedLabel } = useCustomerLabels();
const contactChannel = useContactChannel();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();
const purchaseReturn = useCustomerPurchaseReturn();

const isAdmin = computed(() => sessionStore.isAdmin);

const resolvedMode = computed<'company' | 'lead'>(() => {
  if (props.mode === 'company' || props.mode === 'lead') return props.mode;
  return route.path.startsWith('/customers/company/') ? 'company' : 'lead';
});

const companyIdParam = computed(() =>
  typeof route.params.companyId === 'string' ? route.params.companyId : '',
);
// Query IDs are only hints. Match both the requested lead and the returned company before using them.
const leadIdParam = computed(() => resolvedMode.value === 'lead'
  ? inboxObjectId(route.params.leadId) ?? '' : isAdmin.value ? inboxObjectId(route.query.leadId) ?? '' : '');
const contactGuard = useEntityGuard(() => JSON.stringify([companyIdParam.value, leadIdParam.value]));
const backDestination = computed(() => {
  const recent = inboxObjectId(route.query.fromRecent);
  if (recent) return { label: t('workbench.customers.chats.back'), to: recentChatsRoute(recent) };
  const conversationId = inboxObjectId(route.query.fromConversationId);
  if (conversationId) return {
    label: t('workbench.customers.backConversation'), to: { path: ROUTES.INBOX, query: { conversationId } },
  };
  const projectId = inboxObjectId(route.query.fromProjectId);
  if (projectId) return {
    label: t('workbench.customers.backProject'), to: { path: ROUTES.PURCHASES, query: { projectId } },
  };
  const queue = route.query.fromToday;
  if ((queue === 'approvals' && isAdmin.value) || (queue === 'lookups' && !isAdmin.value)) return {
    label: t('workbench.customers.backToday'), to: { path: ROUTES.TODAY, query: { queue } },
  };
  const source = sourcingReturnTarget(route.query.returnTo);
  if (source) return { label: t('workbench.customers.backSourcing'), to: source };
  return {
    label: t('workbench.common.backToList'), to: { path: ROUTES.CUSTOMERS, query: listReturnQuery(route.query) },
  };
});
function returnToSource() {
  const target = backDestination.value.to;
  if (router.options.history.state.back === router.resolve(target).fullPath) router.back();
  else void router.replace(target);
}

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
  enabled: computed(() => !isCompanyModeBlocked.value && Boolean(leadIdParam.value)),
  staleTime: 0,
});

const leadPackage = computed(() => {
  const pkg = leadPackageQuery.data.value;
  if (!pkg || !leadIdParam.value || pkg.lead_id !== leadIdParam.value) return;
  if (resolvedMode.value === 'company' && pkg.company?.canonical_company_id !== companyIdParam.value) return;
  return pkg;
});
const effectiveLeadId = computed(() => leadPackageQuery.isSuccess.value && !leadPackageQuery.isFetching.value
  ? leadPackage.value?.lead_id ?? '' : '');

// Links from notifications, conversations or projects may only carry a lead ID.
watch(effectiveLeadId, (leadId) => {
  const cid = leadPackage.value?.company?.canonical_company_id;
  if (!leadId || !cid || !isAdmin.value || resolvedMode.value !== 'lead' || route.params.leadId !== leadId) return;
  const visit = purchaseReturn.read(leadId);
  const sameCompany = visit?.companyId === cid;
  const query = visit?.companyId && !sameCompany ? {} : purchaseReturn.profileQuery(route.query);
  void router.replace({
    path: routeBuilders.customerCompany(cid), query: { ...query, leadId },
    state: { selectedContact: sameCompany ? visit.contactId : null, customerReturnRef: null },
  });
}, { immediate: true });

const mayReadContacts = computed(() => isAdmin.value || (
  leadPackageQuery.isSuccess.value && !leadPackageQuery.isFetching.value &&
  leadPackage.value?.memberContactAccess?.canAccessLead === true
));
const memberContactsQuery = useQuery({
  queryKey: computed(() => queryKeys.customers.memberContacts(leadIdParam.value || 'none')),
  queryFn: ({ signal }) => memberCustomersApi.fetchMemberContacts(leadIdParam.value, signal),
  enabled: computed(() => !isAdmin.value && mayReadContacts.value && resolvedMode.value === 'lead' && Boolean(leadIdParam.value)),
  staleTime: 30_000,
});

const visibleContacts = computed(() => {
  const contacts = memberContactsQuery.data.value;
  return !isAdmin.value && mayReadContacts.value && memberContactsQuery.isSuccess.value &&
    !memberContactsQuery.isFetching.value && contacts?.leadId === effectiveLeadId.value &&
    (!contacts.canonicalCompanyId || contacts.canonicalCompanyId === leadPackage.value?.company.canonical_company_id) &&
    contacts.canAccessLead !== false ? contacts : undefined;
});

// ── 统一实体视图字段 ──

const adminDetail = computed(() => isAdmin.value && resolvedMode.value === 'company' &&
  adminDetailQuery.data.value?.company.id === companyIdParam.value ? adminDetailQuery.data.value : undefined);
const resolvedCompanyId = computed(
  () =>
    adminDetail.value?.company.id ??
    leadPackage.value?.company.canonical_company_id ??
    companyIdParam.value ??
    '',
);


const companyName = computed(
  () =>
    adminDetail.value?.company.name ??
    leadPackage.value?.company.name ??
    t('workbench.common.unknownCompany'),
);

const companyDomain = computed(
  () =>
    adminDetail.value?.company.domain ??
    leadPackage.value?.company.domain ??
    null,
);

const companyCountry = computed(
  () =>
    adminDetail.value?.company.country ??
    leadPackage.value?.company.country ??
    null,
);

const isLoading = computed(() => {
  if (isCompanyModeBlocked.value) return false;
  if (resolvedMode.value === 'company') return adminDetailQuery.isPending.value;
  return !!leadIdParam.value && (leadPackageQuery.isPending.value || memberContactsQuery.isLoading.value);
});

const hasError = computed(() => {
  if (isCompanyModeBlocked.value) return false;
  if (resolvedMode.value === 'company') return adminDetailQuery.isError.value || !adminDetail.value;
  return !leadIdParam.value || leadPackageQuery.isError.value || !leadPackage.value;
});

const adminContacts = computed(() => profileContacts(adminDetail.value));
const snapshot = computed(() => companySnapshot(adminDetail.value, leadPackage.value, locale.value));
const selectedContactId = ref<string | null>(null);

const contactList = ref<HTMLElement | null>(null);
const contactsSection = ref<HTMLElement | null>(null);
watch([contactsSection, () => route.query.tab], ([section, tab]) => {
  if (section && tab === 'people') section.scrollIntoView({ block: 'start' });
}, { flush: 'post' });
watch([companyIdParam, leadIdParam, isAdmin], () => {
  const selected = router.options.history.state.selectedContact;
  selectedContactId.value = isAdmin.value && typeof selected === 'string' ? selected : null;
}, { immediate: true });
watch([adminContacts, contactList], async () => {
  if (!selectedContactId.value || !adminContacts.value.some(contact => contact.id === selectedContactId.value)) return;
  await nextTick();
  contactList.value?.querySelector('[data-expanded="true"]')?.scrollIntoView({ block: 'nearest' });
}, { flush: 'post' });
const sanctionsLabel = computed(() => {
  const status = leadPackage.value?.sanctions?.status;
  if (sanctionsHeld(status)) return t('workbench.customers.statusLabels.sanctions_hold');
  return ['clear', 'cleared_false_positive', 'clean', 'no_match', 'passed'].includes(status?.toLowerCase() ?? '')
    ? t('workbench.detail.evidenceSanctionsClean') : t('workbench.detail.evidenceSanctionsPending');
});

const publicRoles = computed(() => visibleContacts.value?.roles ?? []);
const memberLookupRequests = computed(() => visibleContacts.value?.lookupRequests ?? []);
const hasPendingMemberLookup = computed(() =>
  memberLookupRequests.value.some((req) =>
    ['PENDING_APPROVAL', 'EXECUTING', 'APPROVED', 'EXECUTION_UNCERTAIN'].includes(req.status),
  ),
);

const restrictedByOwner = computed(() => !isAdmin.value && !!effectiveLeadId.value &&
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
      ? (effectiveLeadId.value ? leadPackage.value?.company_channels : undefined)
      : (visibleContacts.value?.assigned && leadPackage.value?.memberContactAccess?.assigned
        ? companyChannels.value : [])));
const hasSharedEmail = computed(() => displayChannels.value.some(item =>
  item.channel === 'email' && usableCompanyChannel(item)));
const lookupRestricted = computed(() => !!visibleContacts.value?.restricted ||
  leadPackage.value?.status?.toUpperCase() === 'SUPPRESSED' || !!adminDetail.value?.company.status?.match(/^suppressed$/i));

const employeePanel = ref<InstanceType<typeof EmployeeContactAvatars> | null>(null);
const assignedAvatarLead = computed(() => !isAdmin.value && mayReadContacts.value && !lookupRestricted.value &&
  leadPackage.value?.memberContactAccess?.assigned === true && leadPackage.value?.company?.canonical_company_id
  ? effectiveLeadId.value : '');

const socialProfiles = computed(() => {
  if (!mayReadContacts.value || (!isAdmin.value && (!visibleContacts.value || visibleContacts.value.restricted))) return [];
  const profiles = adminDetail.value?.socialProfiles ??
    visibleContacts.value?.socialProfiles ??
    leadPackage.value?.social_profiles ??
    [];
  return profiles.map((profile) => ({ ...profile, ...contactChannel(profile.platform) }));
});

const evidenceRows = computed(() => {
  if (resolvedMode.value === 'company') {
    return (adminDetail.value?.evidence ?? []).slice(0, 8).map((ev, idx) => ({
      id: ev.id ?? `ev-${idx}`,
      field: formatEvidenceFieldLabel(ev.field),
      source: ev.sourceUrl || humanizeSourceType(ev.providerKey, locale.value) || t('workbench.detail.sourceUnknown'),
      fetchedAt: ev.fetchedAt ?? null,
    }));
  }
  return (leadPackage.value?.evidence ?? []).slice(0, 8).map((ev, idx) => ({
    id: `lead-ev-${idx}`,
    field: formatEvidenceFieldLabel(ev.field),
    source: ev.source_url,
    fetchedAt: ev.fetched_at,
  }));
});

// ── 6 重合规门禁 + 实时 T0 复核 ──

const selectedContact = computed(() => adminContacts.value.find(c => c.id === selectedContactId.value));
function openRelatedPurchases() {
  const leadId = effectiveLeadId.value;
  if (!leadId) return;
  const state = purchaseReturn.save(leadId, companyIdParam.value, selectedContact.value?.id, route.query);
  if (state) void router.push({ path: ROUTES.PURCHASES, query: { leadId }, state });
}
const targets = computed(() => outreachTargets(companyChannels.value, socialProfiles.value, selectedContact.value));
const checkTarget = computed(() => primaryTargets(targets.value, companyName.value, selectedContact.value));
const derivedNames = computed(() => adminContacts.value.filter(c => c.nameDerivedPendingReview)
  .map(c => c.fullName?.trim()).filter(Boolean));
const { checkEligibility, checking, t0CheckResult, deniedChannels, lookupEligible } =
  useT0Check(effectiveLeadId, resolvedCompanyId, leadPackage, companyCountry, undefined, checkTarget);

const hasSuppressedContact = computed(() =>
  adminContacts.value.some(
    (c) =>
      isSuppressed(c.suppression) ||
      (c.contactPoints ?? []).some((p) => p.status?.toUpperCase() === 'BLOCKED' || isSuppressed(p.suppression)),
  ),
);

const complianceGates = computed(() =>
  buildComplianceGates({
    country: companyCountry.value,
    hasSuppressedContact: hasSuppressedContact.value,
    sanctionsStatus: leadPackage.value?.sanctions?.status ?? null,
    t0CheckResult: t0CheckResult.value,
  }),
);

const outreachBlocked = computed(() => lookupRestricted.value || complianceGates.value.some(gate => gate.state === 'block'));
const attentionGateCount = computed(() => countAttentionGates(complianceGates.value));
// Another project at the same buyer may hide contact details. Only the
// engagement endpoint decides if this particular follow-up is unassigned.
const selectedDelivery = useDeliverySelection(() => leadIdParam.value, () => resolvedCompanyId.value);
const hasFollowupContext = computed(() => leadPackageQuery.isSuccess.value &&
  !!resolvedCompanyId.value && CONFIRMED_STATUSES.includes(leadPackage.value?.status ?? ''));
const canReadFollowup = computed(() => hasFollowupContext.value && !!effectiveLeadId.value);
const canCompose = computed(() => canReadFollowup.value && mayReadContacts.value && buyerEligible(leadPackage.value) &&
  adminDetail.value?.company.status?.toUpperCase() !== 'SUPPRESSED' && !outreachBlocked.value && !checking.value &&
  !deniedChannels.value.some(item => item.channel === 'email' || item.channel === 'mailto'));
const canReach = computed(() => canReadFollowup.value && mayReadContacts.value && !sessionStore.isIdentityOnly &&
  buyerEligible(leadPackage.value) && !outreachBlocked.value && !checking.value && (isAdmin.value ||
    (!!visibleContacts.value && leadPackage.value?.memberContactAccess?.channelsRestrictedByAssignment === false)));
const progress = useLeadWhatsAppProgress(() => canReach.value ? [effectiveLeadId.value] : []);
const hasLeadContext = computed(() => resolvedMode.value === 'lead' || route.query.leadId !== undefined);
const canDiscover = computed(() => isAdmin.value && !!adminDetail.value && !outreachBlocked.value && !checking.value &&
  (!hasLeadContext.value || (!!effectiveLeadId.value && lookupEligible.value)));

// ── Admin 联系方式核验 & 240s 后台挖掘 ──

const { verifyingPointId, verifyPoint } = useContactVerification(
  () => adminDetail.value?.company.id, () => selectedContact.value,
);

// ── Member 提交查人审批 ──

const canRequestLookup = computed(() => !isAdmin.value && !!effectiveLeadId.value && mayReadContacts.value &&
  !!visibleContacts.value && !hasPendingMemberLookup.value && lookupEligible.value &&
  !outreachBlocked.value && !checking.value);
const requestLookupMutation = useMutation({
  mutationFn: (current: () => boolean) => {
    if (!current() || !canRequestLookup.value) throw new Error(t('workbench.compliance.pendingEvidence'));
    return memberCustomersApi.createContactLookupRequest(leadIdParam.value, { actionKind: 'discover' });
  },
  onSuccess: (res, current) => {
    if (!current()) return;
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
  onError: (err, current) => {
    if (current()) toast.error(err instanceof ApiError ? err.message : t('workbench.detail.requestLookupFailed'));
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

function openEmailOutreach(recipientEmail: string, subject = '', body = '', contactPointId?: string) {
  const session = sessionStore.snapshot;
  const leadId = effectiveLeadId.value;
  const matching = targets.value.filter(item => item.channel === 'mailto' &&
    item.value === recipientEmail.trim() && item.contactPointId === contactPointId);
  const target = matching.length === 1 ? matching[0] : undefined;
  if (!session?.workspaceId || !canCompose.value || !leadId || !target) return;
  const destination = buildLeadEmailComposeRoute({
    workspaceId: session.workspaceId, userId: session.userId, leadId,
    qualifiedLeadId: selectedDelivery.value || undefined,
    contactRef: target.contactRef, contactPointId: target.contactPointId,
    recipientEmail: target.value, countryCode: companyCountry.value ?? undefined, subject, body,
    internalDraft: false,
  });
  if (!destination) return toast.error(t('common.handoffExpired'));
  void router.push(destination);
}

function handleRefresh() {
  if (resolvedMode.value === 'company' && isAdmin.value) {
    void adminDetailQuery.refetch();
    if (leadIdParam.value) void leadPackageQuery.refetch();
  } else if (resolvedMode.value === 'lead' && leadIdParam.value) {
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
            @click="returnToSource"
          >
            <ArrowLeft class="size-3.5" />
            {{ backDestination.label }}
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
            <CompanyDualBadge :stable-id="resolvedCompanyId || effectiveLeadId" :name="companyName" />
            <div class="min-w-0">
              <h1 class="font-display break-words text-[24px] leading-tight font-semibold tracking-[-0.03em] text-ink-primary sm:text-[28px]">
                {{ companyName }}
              </h1>
              <p class="text-[13px] text-ink-muted [overflow-wrap:anywhere]">
                <CountryFlagSvg v-if="companyCountry" :iso="companyCountry" decorative class="mr-1" />
                {{ [formatCountryLabel(companyCountry, locale, false), companyDomain].filter(Boolean).join(' · ') || t('workbench.common.noDomain') }}
              </p>
              <div v-if="snapshot.description || snapshot.scale.length" class="mt-2 flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
                <span v-if="snapshot.description">{{ snapshot.description }}</span>
                <span v-for="metric in snapshot.scale" :key="metric" class="gs-triad-slate">{{ metric }}</span>
              </div>
            </div>
          </div>
          <p v-if="snapshot.summary" class="max-w-prose text-sm leading-relaxed text-ink-secondary [overflow-wrap:anywhere]">{{ snapshot.summary }}</p>
        </template>
      </div>

      <div v-if="!isCompanyModeBlocked" class="flex min-w-0 flex-wrap items-center gap-2">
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

        <LeadContactActions v-if="canReach" :lead-id="effectiveLeadId" :company-id="resolvedCompanyId"
          :allowed="progress.isLeadAllowed(effectiveLeadId)" :latest="progress.getLatestProgress(effectiveLeadId)"
          :chat-disabled="deniedChannels.some(item => item.channel === 'whatsapp')" :email-disabled="!canCompose"
          :contact-id="selectedContact?.id" />
        <ContactDiscoveryAction
          v-if="resolvedMode === 'company' && isAdmin"
          :company-id="resolvedCompanyId" :company-name="companyName" :lead-id="effectiveLeadId"
          :suppressed="adminDetail?.company.status?.toUpperCase() === 'SUPPRESSED'"
          :disabled="!canDiscover"
        />

        <UiButton
          v-else-if="resolvedMode === 'lead' && canRequestLookup"
          variant="primary"
          size="md"
          :disabled="requestLookupMutation.isPending.value"
          data-gs="detail-request-lookup"
          @click="requestLookupMutation.mutate(contactGuard('lookup'))"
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

    <div v-if="!isCompanyModeBlocked && outreachBlocked" role="alert" class="rounded-lg border border-cinnabar-border bg-cinnabar-bg px-4 py-3 text-sm font-semibold text-cinnabar-ink">
      {{ t('workbench.compliance.outreachBlocked') }}
    </div>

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
      <UiButton variant="primary" size="sm" @click="returnToSource">
        {{ t('workbench.detail.backToCustomers') }}
      </UiButton>
    </div>

    <!-- 加载骨架 -->
    <div v-else-if="isLoading" class="grid grid-cols-1 gap-8 lg:grid-cols-12">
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
    <div v-else class="grid grid-cols-1 items-start gap-8 lg:grid-cols-12">
      <div class="min-w-0 space-y-8 lg:col-span-7">
        <div v-if="mayReadContacts || hasFollowupContext || !effectiveLeadId" class="space-y-3 border-b border-border-subtle pb-4">
          <div v-if="effectiveLeadId && mayReadContacts" class="flex flex-wrap items-center gap-2">
            <UiButton size="sm" @click="openRelatedPurchases">
              {{ t('workbench.customers.relatedPurchases') }}
            </UiButton>
            <span v-if="!canReadFollowup" class="text-xs text-ink-muted">
              {{ t('workbench.customers.checkQualification') }}
            </span>
          </div>
          <p v-else-if="hasLeadContext && !effectiveLeadId && !leadPackageQuery.isFetching.value" class="text-xs text-cinnabar-ink" role="status">
            {{ t('workbench.customers.contextMismatch') }}
          </p>
          <p v-else-if="!hasLeadContext" class="text-xs text-ink-muted">{{ t('workbench.customers.companyOnly') }}</p>
          <FollowupOwnership
            v-if="hasFollowupContext"
            v-show="canReadFollowup"
            :key="leadIdParam"
            :lead-id="leadIdParam"
            :company-id="resolvedCompanyId"
          />
        </div>
        <!-- 2. 联系人清单（按路由 mode 与角色严格隔离） -->
        <section ref="contactsSection" class="scroll-mt-16 space-y-4" data-gs="detail-contacts-card">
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

          <template v-if="resolvedMode === 'company' && isAdmin">
            <div v-if="adminContacts.length === 0" class="space-y-1 rounded-xl bg-shell px-4 py-4 text-xs">
              <p class="font-medium text-ink-primary">{{ t('workbench.detail.noContactsAdminTitle') }}</p>
              <p v-if="canDiscover" class="text-ink-muted">{{ t('workbench.detail.noContactsAdminHint') }}</p>
            </div>

            <ul v-else ref="contactList" class="space-y-3">
              <li v-for="contact in adminContacts" :key="contact.id" :data-expanded="selectedContactId === contact.id">
                <ContactCard
                  :contact="contact"
                  :expanded="selectedContactId === contact.id"
                  @click="selectedContactId = selectedContactId === contact.id ? null : contact.id"
                />
                <ContactProfilePanel
                  :company-id="resolvedCompanyId"
                  v-if="selectedContactId === contact.id"
                  class="mx-1 rounded-b-xl border-x border-b border-border-subtle p-4"
                  :contact="contact"
                  :evidence="adminDetail?.evidence"
                  :may-read-contacts="mayReadContacts"
                  :verifying-point-id="verifyingPointId"
                  :can-compose="canCompose"
                  @compose="(address, pointId) => openEmailOutreach(address, '', '', pointId)"
                  @verify="verifyPoint"
                />
              </li>
            </ul>
          </template>

          <template v-else>
            <div class="flex items-start gap-3 rounded-xl bg-shell p-4 text-xs">
              <RedactedLockIcon :size="18" class="mt-0.5 shrink-0 text-ink-secondary" />
              <div class="min-w-0 flex-1 space-y-2">
                <div class="space-y-0.5">
                  <p class="font-semibold text-ink-primary">{{ t(restrictedByOwner ? 'workbench.detail.ownerRestricted' : 'workbench.detail.memberLockTitle') }}</p>
                  <p class="leading-relaxed text-ink-secondary">{{ restrictedByOwner ? t('workbench.detail.ownerRestrictedHint') : mayReadContacts ? t('workbench.detail.memberLockDesc') : t('common.noLeadAccess') }}</p>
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

            <EmployeeContactAvatars v-if="assignedAvatarLead" ref="employeePanel" :key="assignedAvatarLead" :lead-id="assignedAvatarLead" />
            <div v-if="contactsUnavailable" role="status" class="flex flex-wrap items-center gap-2 text-sm text-ink-secondary">
              {{ t('workbench.detail.contactsUnavailable') }}
              <UiButton variant="outline" size="xs" @click="handleRefresh">{{ t('workbench.common.retry') }}</UiButton>
            </div>
            <div v-else-if="mayReadContacts && !lookupRestricted && !employeePanel?.count && publicRoles.length === 0" class="space-y-1 rounded-xl bg-shell px-4 py-3.5 text-xs">
              <p class="font-medium text-ink-primary">{{ t('workbench.detail.noPublicRolesTitle') }}</p>
              <p v-if="canRequestLookup" class="text-ink-muted">{{ t('workbench.detail.noPublicRolesHint') }}</p>
            </div>

            <ul v-else-if="mayReadContacts" class="gs-clean-list">
              <li
                v-for="role in publicRoles"
                :key="role.id"
                class="flex flex-wrap items-center gap-3 py-3 text-xs"
              >
                <span class="grid size-10 shrink-0 place-content-center rounded-full bg-pine-bg text-pine-ink">
                  <BriefcaseBusiness class="size-5" />
                </span>
                <div class="min-w-28 flex-1 [overflow-wrap:anywhere]">
                  <p class="text-sm font-medium text-ink-primary">{{ role.title || humanizeDepartment(role.department, locale) || '—' }}</p>
                  <p class="text-ink-muted">
                    {{ [humanizeDepartment(role.department, locale), humanizeSeniority(role.seniority, locale)].filter(Boolean).join(' · ') || '—' }}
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
            v-if="displayChannels.length === 0 && socialProfiles.length === 0"
            class="text-xs text-ink-muted"
          >
            {{ t('workbench.detail.noChannelsHint') }}
          </p>

          <div v-else class="space-y-3">
            <p v-if="hasSharedEmail" class="text-sm text-ink-secondary">{{ t('workbench.detail.sharedHint') }}</p>
            <ul v-if="displayChannels.length > 0" class="space-y-1.5">
              <li
                v-for="(ch, idx) in displayChannels"
                :key="`${ch.channel}-${idx}`"
                class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle py-2 text-xs"
              >
                <ContactValue
                  :channel="ch.channel"
                  :value="ch.value"
                  :can-copy="mayReadContacts && !outreachBlocked && usableCompanyChannel(ch)"
                />
                <span class="shrink-0 text-ink-muted">{{ contactChannel(ch.channel).label }}</span>
                <UiButton
                  v-if="ch.channel === 'email' && canCompose && usableCompanyChannel(ch)"
                  variant="outline" size="xs"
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
                  <ChannelBrandIcon v-if="sp.icon" :name="sp.icon" :size="16" />
                  <span>{{ sp.label }}</span>
                  <ExternalLink class="size-3 text-ink-muted" />
                </a>
              </li>
            </ul>
          </div>
        </section>
        <template v-if="effectiveLeadId && leadPackage && mayReadContacts && (isAdmin || (visibleContacts && !lookupRestricted))">
          <CustomerTouchHistory
            :key="'touch-' + effectiveLeadId"
            :lead="leadPackage"
            :targets="targets"
            :blocked="!canReadFollowup || !buyerEligible(leadPackage) || outreachBlocked || checking"
          />
          <LeadDraftReview
            :key="'draft-' + effectiveLeadId"
            :lead="leadPackage"
            :targets="targets"
            :derived-names="derivedNames"
            :blocked="!buyerEligible(leadPackage) || outreachBlocked || checking"
            :can-compose="canCompose"
            @compose="openEmailOutreach"
          />
        </template>
      </div>

      <aside class="min-w-0 space-y-6 lg:col-span-5 lg:border-l lg:border-border-subtle lg:pl-7">
        <section class="space-y-4" data-gs="detail-compliance-card">
          <div class="flex items-start justify-between gap-2">
            <div class="flex items-start gap-2">
              <GainosOpticalIcon name="shield" :size="18" class="mt-0.5" />
              <div class="space-y-0.5">
                <h2 class="font-display text-[15px] font-semibold text-ink-primary">
                  {{ t('workbench.compliance.stripTitle') }}
                </h2>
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

            <UiButton
              variant="outline"
              size="xs"
              class="shrink-0"
              v-if="mayReadContacts"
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
            {{ deniedLabel(item, t0CheckResult?.consentStatus === 'OPT_OUT') }}
          </p>

          <!-- 6 段水平信号条 -->
          <details :open="outreachBlocked" class="border-y border-border-subtle py-3">
            <summary class="mb-3 cursor-pointer text-[13px] font-medium text-ink-secondary hover:text-brand-primary">
              {{ t('workbench.detail.compliance') }}
            </summary>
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
          </details>
        </section>

        <section class="space-y-3 pt-1" data-gs="detail-risk-card">
          <h2 class="font-display text-[15px] font-semibold text-ink-primary">
            {{ t('workbench.detail.sanctionsTitle') }}
          </h2>
          <dl class="space-y-2.5 text-xs">
            <div class="flex items-center justify-between gap-2">
              <dt class="text-ink-muted">{{ t('workbench.detail.jurisdictionLabel') }}</dt>
              <dd class="font-mono font-medium text-ink-primary">
                {{ formatCountryLabel(companyCountry, locale) || t('workbench.common.unknownRegion') }}
              </dd>
            </div>
            <div class="flex items-center justify-between gap-2">
              <dt class="text-ink-muted">{{ t('workbench.detail.sanctionsStatusLabel') }}</dt>
              <dd class="font-medium text-ink-primary">
                {{ sanctionsLabel }}
              </dd>
            </div>
            <div class="flex items-center justify-between gap-2">
              <dt class="text-ink-muted">{{ t('workbench.detail.validUntilLabel') }}</dt>
              <dd class="gs-tabular font-mono font-medium text-ink-primary">
                {{
                  leadPackage?.valid_until
                    ? formatDate(leadPackage.valid_until)
                    : t('workbench.detail.notSet')
                }}
              </dd>
            </div>
          </dl>
        </section>
        <section class="space-y-2 border-t border-border-subtle pt-5" data-gs="detail-evidence-card">
          <h2 class="font-display text-base font-semibold">{{ t('workbench.detail.evidenceSectionTitle') }}</h2>
          <div data-gs="detail-catalog-proof-card">
            <p v-if="!evidenceRows.length" class="text-sm text-ink-muted">{{ t('workbench.detail.noSources') }}</p>
            <ul v-else class="gs-clean-list">
              <li v-for="ev in evidenceRows" :key="ev.id" class="space-y-1 py-3 text-xs">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="font-semibold">{{ ev.field }}</span>
                  <span v-if="ev.fetchedAt" class="gs-tabular text-ink-muted">{{ formatDate(ev.fetchedAt) }}</span>
                </div>
                <p class="break-all text-ink-secondary">{{ ev.source }}</p>
              </li>
            </ul>
          </div>
        </section>
      </aside>
    </div>
  </section>
</template>
