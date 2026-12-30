<script setup lang="ts">
import { formatDateTime } from '@/utils/format';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  AlertTriangle,
  Building2,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Eye,
  FileUp,
  Globe,
  HardDrive,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Scale,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  X,
} from '@lucide/vue';
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  CATALOG_QUOTA_DEFAULTS,
  catalogApi,
  formatBytes,
  type CatalogClaim,
  type CatalogDocument,
  type OnboardingCompanyInput,
  type OnboardingPreview,
  type OnboardingSuggestionItem,
  type ProfileSuggestionItem,
} from '@/api/domains/catalog';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { safeExternalHref } from '@/utils/url';
import { approvedMaterials, catalogProducts, manualSource, selectedOfferings } from './catalog-products';
import CatalogProducts from './CatalogProducts.vue';
import CatalogSplitView from './CatalogSplitView.vue';
import { documentIcon } from './file-type';
import { FileTypeIcon } from '@/assets/brand';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiInput,
  UiSelect,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
import { GainIcon, IridescentBadge, VisualPrismArt } from '@/components/visual';
import { useSessionStore } from '@/stores/session';
import CatalogUploadPanel from './CatalogUploadPanel.vue';
import DocumentPreviewDrawer from './DocumentPreviewDrawer.vue';

const write = useWriteIntent();
const { t } = useI18n();
const queryClient = useQueryClient();
const sessionStore = useSessionStore();

const isAdmin = computed(() => sessionStore.isAdmin);
const canQueryWorkspace = computed(
  () => sessionStore.isAuthenticated && !sessionStore.isIdentityOnly,
);

// ============================================================================
// 1. Day-0 物理门禁：严禁在 companyId === null 时发出任何 /api/companies/null/...
// ============================================================================

const onboardingStatusQuery = useQuery({
  queryKey: queryKeys.catalog.onboardingStatus(),
  queryFn: ({ signal }) => catalogApi.getOnboardingStatus(signal),
  enabled: canQueryWorkspace,
  staleTime: 30_000,
});

function normalizeCompanyId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'undefined') {
    return null;
  }
  return trimmed;
}

const activeCompanyId = computed<string | null>(() => {
  const fromStatus = normalizeCompanyId(onboardingStatusQuery.data.value?.companyId);
  if (onboardingStatusQuery.data.value) return fromStatus;
  return normalizeCompanyId(sessionStore.companyId);
});

const companyStage = computed(() => {
  if (!activeCompanyId.value) return 'none';
  const complete = onboardingStatusQuery.data.value?.complete;
  return complete === false ? 'draft' : complete === true ? 'complete' : 'unknown';
});
const resumingDraft = ref(false);
const needsOnboarding = computed(() => companyStage.value === 'none' ||
  (companyStage.value === 'draft' && resumingDraft.value && isAdmin.value));
const hasCompany = computed(() => canQueryWorkspace.value && Boolean(activeCompanyId.value) && !needsOnboarding.value);
const isResolvingDayZero = computed(
  () => onboardingStatusQuery.isPending.value && !normalizeCompanyId(sessionStore.companyId),
);
const companyOnboarded = computed(
  () => onboardingStatusQuery.isSuccess.value && onboardingStatusQuery.data.value?.complete === true,
);
const isProvisionalCompanyAllowed = computed(
  () => onboardingStatusQuery.isSuccess.value && onboardingStatusQuery.data.value?.complete === false && isAdmin.value,
);
/** Authoritative upload gate: requires resolved onboarding status + valid companyId + (onboarded OR provisional Admin). */
const canUploadDocuments = computed(
  () => hasCompany.value && (companyOnboarded.value || isProvisionalCompanyAllowed.value),
);

function triggerDocumentUpload() {
  if (!canUploadDocuments.value) return;
  uploadPanel.value?.triggerFilePick();
}

// 同步 onboarding status 回会话投影（防止首次建档后其他视图状态滞后）
watch(
  () => onboardingStatusQuery.data.value?.companyId,
  (cid) => {
    const normalized = normalizeCompanyId(cid);
    if (cid !== undefined && sessionStore.companyId !== normalized) {
      sessionStore.patchWorkspaceContext({ companyId: normalized });
    }
  },
);

// ============================================================================
// 2. Day-0 建档流（Admin 双轨建档 + Member 建档建议，零 403）
// ============================================================================

const uploadPanel = ref<InstanceType<typeof CatalogUploadPanel> | null>(null);
const dayZeroTrack = ref<'website' | 'manual'>('website');

const websiteForm = reactive({
  website: '',
  name: '',
});

const manualForm = reactive({
  name: '',
  website: '',
  industry: '',
  businessEmail: '',
  targetMarketsText: '',
  productsText: '',
  productDescription: '',
});

const memberDayZeroForm = reactive({
  name: '',
  website: '',
  industry: '',
  targetMarketsText: '',
  productsText: '',
  productDescription: '',
  note: '',
});

const onboardingPreviewQuery = useQuery({
  queryKey: queryKeys.catalog.onboardingPreview(),
  queryFn: ({ signal }) => catalogApi.getOnboardingPreview(signal),
  enabled: computed(
    () => canQueryWorkspace.value && isAdmin.value && needsOnboarding.value && !isResolvingDayZero.value,
  ),
  refetchInterval: (query) => {
    const data = query.state.data;
    if (data && data.started && (data.preview.state === 'queued' || data.preview.state === 'running')) {
      return 4_000;
    }
    return false;
  },
});

const activePreview = computed<OnboardingPreview | null>(() => {
  const state = onboardingPreviewQuery.data.value;
  return state && state.started ? state.preview : null;
});

const dayZeroSuggestionsQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.catalog.onboardingSuggestions(isAdmin.value ? { status: 'PENDING' } : {}),
  ),
  queryFn: ({ signal }) =>
    catalogApi.listOnboardingSuggestions(isAdmin.value ? { status: 'PENDING' } : {}, signal),
  enabled: computed(
    () => canQueryWorkspace.value && needsOnboarding.value && !isResolvingDayZero.value,
  ),
  staleTime: 20_000,
});

function parseCommaList(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

const startPreviewMutation = useMutation({
  mutationFn: () =>
    catalogApi.startOnboardingPreview({
      website: websiteForm.website.trim(),
      ...(websiteForm.name.trim() ? { name: websiteForm.name.trim() } : {}),
    }),
  onSuccess: () => {
    toast.success(t('catalog.dayZero.previewStartedToast'));
    void queryClient.invalidateQueries({ queryKey: queryKeys.catalog.onboardingPreview() });
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.dayZero.previewFailedToast'));
  },
});

const completeOnboardingMutation = useMutation({
  mutationFn: (input: OnboardingCompanyInput) =>
    write('company:create', input, catalogApi.completeOnboardingCompany),
  onSuccess: async (created) => {
    if (created?.id) {
      sessionStore.patchWorkspaceContext({ companyId: created.id });
    }
    toast.success(t('catalog.dayZero.onboardingCompleteToast'));
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.catalog.onboardingStatus() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.workspace.context() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.catalog.all }),
    ]);
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.dayZero.onboardingCompleteFailed'));
  },
});

const submitDayZeroSuggestionMutation = useMutation({
  mutationFn: () =>
    catalogApi.submitOnboardingSuggestion({
      kind: 'onboarding',
      name: memberDayZeroForm.name.trim() || undefined,
      website: memberDayZeroForm.website.trim() || undefined,
      industry: memberDayZeroForm.industry.trim() || undefined,
      targetMarkets: parseCommaList(memberDayZeroForm.targetMarketsText),
      products: parseCommaList(memberDayZeroForm.productsText),
      productDescription: memberDayZeroForm.productDescription.trim() || undefined,
      note: memberDayZeroForm.note.trim() || undefined,
    }),
  onSuccess: () => {
    toast.success(t('catalog.dayZero.suggestionSubmittedToast'));
    memberDayZeroForm.name = '';
    memberDayZeroForm.website = '';
    memberDayZeroForm.industry = '';
    memberDayZeroForm.targetMarketsText = '';
    memberDayZeroForm.productsText = '';
    memberDayZeroForm.productDescription = '';
    memberDayZeroForm.note = '';
    void queryClient.invalidateQueries({ queryKey: queryKeys.catalog.onboardingSuggestions({}) });
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.dayZero.suggestionSubmitFailed'));
  },
});

const reviewOnboardingSuggestionMutation = useMutation({
  mutationFn: ({ id, decision }: { id: string; decision: 'approve' | 'reject' }) =>
    catalogApi.reviewOnboardingSuggestion(id, decision),
  onSuccess: async (res) => {
    toast.success(t('catalog.dayZero.suggestionReviewedToast'));
    await queryClient.invalidateQueries({
      queryKey: queryKeys.catalog.onboardingSuggestions({ status: 'PENDING' }),
    });
    if (res?.appliedToEngine || res?.companyId) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.onboardingStatus() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.workspace.context() }),
      ]);
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.dayZero.suggestionReviewFailed'));
  },
});

const setupStep = computed(() => {
  if (dayZeroTrack.value === 'website') return activePreview.value?.state === 'ready' ? 1 : 0;
  return manualForm.name.trim() || parseCommaList(manualForm.productsText).length ? 1 : 0;
});

function handleStartWebsitePreview() {
  if (!websiteForm.website.trim()) {
    toast.error(t('catalog.dayZero.validationWebsiteRequired'));
    return;
  }
  startPreviewMutation.mutate();
}

function handleConfirmFromPreview() {
  const preview = activePreview.value;
  if (!preview) return;
  completeOnboardingMutation.mutate({
    name: preview.name || websiteForm.name.trim() || undefined,
    website: preview.website || websiteForm.website.trim() || undefined,
    industry: preview.industry?.suggested?.label || preview.industry?.raw || undefined,
    industryCode: preview.industry?.suggested?.code || undefined,
    products: preview.products.map((p) => p.name).filter(Boolean),
    targetMarkets: preview.markets.map((m) => m.name || m.code).filter(Boolean),
  });
}

function handleCompleteManualOnboarding() {
  const products = parseCommaList(manualForm.productsText);
  if (!manualForm.name.trim() && products.length === 0) {
    toast.error(t('catalog.dayZero.validationNameRequired'));
    return;
  }
  completeOnboardingMutation.mutate({
    name: manualForm.name.trim() || undefined,
    website: manualForm.website.trim() || undefined,
    industry: manualForm.industry.trim() || undefined,
    businessEmail: manualForm.businessEmail.trim() || undefined,
    targetMarkets: parseCommaList(manualForm.targetMarketsText),
    products,
    productDescription: manualForm.productDescription.trim() || undefined,
  });
}

function handleSubmitMemberSuggestion() {
  const products = parseCommaList(memberDayZeroForm.productsText);
  if (!memberDayZeroForm.name.trim() && products.length === 0) {
    toast.error(t('catalog.dayZero.validationNameRequired'));
    return;
  }
  submitDayZeroSuggestionMutation.mutate();
}

function adoptSuggestionToManualForm(item: OnboardingSuggestionItem) {
  dayZeroTrack.value = 'manual';
  manualForm.name = item.payload?.name ?? '';
  manualForm.website = item.payload?.website ?? '';
  manualForm.industry = item.payload?.industry ?? '';
  manualForm.businessEmail = item.payload?.businessEmail ?? '';
  manualForm.targetMarketsText = (item.payload?.targetMarkets ?? []).join(', ');
  manualForm.productsText = (item.payload?.products ?? []).join('\n');
  manualForm.productDescription = item.payload?.productDescription ?? '';
}

// ============================================================================
// 3. 产品、资料库与公司信息。资料核对保留通知入口的 tab=claims。
// ============================================================================

const route = useRoute();
const router = useRouter();
const tabAnchor = ref<HTMLElement | null>(null);
const activeTab = computed<string>({
  get() {
    // Keep the requested destination in the URL while onboarding takes precedence.
    if (isResolvingDayZero.value || needsOnboarding.value) return 'products';
    const tab = route.query.tab;
    return tab === 'documents' || tab === 'claims' || tab === 'profile' ? tab : 'products';
  },
  set(tab) {
    if (isResolvingDayZero.value || needsOnboarding.value ||
        !['products', 'documents', 'profile', 'claims'].includes(tab) || route.query.tab === tab) return;
    void router.replace({ query: { ...route.query, tab }, hash: route.hash });
  },
});
watch([tabAnchor, activeTab], () => {
  if (!route.query.tab) return;
  tabAnchor.value?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}, { flush: 'post' });

const mainTab = computed({
  get: () => activeTab.value === 'claims' ? 'documents' : activeTab.value,
  set: (tab: string) => { activeTab.value = tab; },
});
const tabItems = computed<TabOption[]>(() => [
  { value: 'products', label: t('catalog.tabs.products') },
  { value: 'documents', label: t('catalog.tabs.documents') },
  { value: 'profile', label: t('catalog.tabs.profile') },
]);

const viewingLibrary = computed(() => hasCompany.value && activeTab.value === 'documents');
const selectedProductId = ref<string>();
const selectedDocumentId = ref<string>();
const productSearch = ref('');

const companyQuery = useQuery({
  queryKey: computed(() => queryKeys.catalog.company(activeCompanyId.value ?? '__none__')),
  queryFn: ({ signal }) => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.getCompany(cid, signal);
  },
  enabled: computed(() => hasCompany.value && (activeTab.value === 'profile' || (isAdmin.value && activeTab.value === 'products'))),
  staleTime: 30_000,
});

const completenessQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.catalog.companyCompleteness(activeCompanyId.value ?? '__none__'),
  ),
  queryFn: ({ signal }) => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.getCompanyCompleteness(cid, signal);
  },
  enabled: computed(() => hasCompany.value && activeTab.value === 'profile'),
  staleTime: 30_000,
});

// ── 资料库、存储配额、全文检索 ──

const extraDocuments = ref<CatalogDocument[]>([]);
const extraNextCursor = ref<string | null>(null);
const loadingMoreDocs = ref(false);

const documentsQuery = useQuery({
  queryKey: computed(() => queryKeys.catalog.sellerDocuments(activeCompanyId.value ?? '__none__')),
  queryFn: ({ signal }) => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.listSellerDocuments(cid, undefined, signal);
  },
  refetchOnWindowFocus: 'always',
  enabled: viewingLibrary,
  staleTime: 20_000,
});

watch(
  () => documentsQuery.dataUpdatedAt.value,
  () => {
    extraDocuments.value = [];
    extraNextCursor.value = null;
  },
);

const allDocuments = computed<CatalogDocument[]>(() => {
  const firstPage = documentsQuery.data.value?.data ?? [];
  if (extraDocuments.value.length === 0) return firstPage;
  const seen = new Set(firstPage.map((d) => d.id));
  const merged = [...firstPage];
  for (const doc of extraDocuments.value) {
    if (!seen.has(doc.id)) {
      seen.add(doc.id);
      merged.push(doc);
    }
  }
  return merged;
});

const documentsHasMore = computed<boolean>(() => {
  if (extraNextCursor.value !== null) return Boolean(extraNextCursor.value);
  return Boolean(documentsQuery.data.value?.page?.hasMore && documentsQuery.data.value?.page?.nextCursor);
});

async function handleLoadMoreDocuments() {
  const cid = activeCompanyId.value;
  const cursor = extraNextCursor.value ?? documentsQuery.data.value?.page?.nextCursor;
  if (!cid || !cursor || loadingMoreDocs.value) return;
  loadingMoreDocs.value = true;
  try {
    const next = await catalogApi.listSellerDocuments(cid, cursor);
    if (activeCompanyId.value !== cid) return;
    extraDocuments.value = [...extraDocuments.value, ...(next.data ?? [])];
    extraNextCursor.value = next.page?.hasMore ? (next.page?.nextCursor ?? '') : '';
  } catch (err) {
    toast.error(err instanceof ApiError ? err.message : t('catalog.documents.statusFailed'));
  } finally {
    loadingMoreDocs.value = false;
  }
}

const storageQuotaQuery = useQuery({
  queryKey: queryKeys.catalog.storageQuota(),
  queryFn: ({ signal }) => catalogApi.getStorageQuotaOverview(null, signal),
  refetchOnWindowFocus: 'always',
  enabled: viewingLibrary,
  staleTime: 30_000,
});

const quotaSummary = computed(() => {
  const raw = storageQuotaQuery.data.value;
  const companyDocsUsed = documentsQuery.data.value?.page?.total ?? allDocuments.value.length;
  if (!raw) return null;
  const wsRatio = raw.workspaceDocsLimit > 0 ? raw.workspaceDocsUsed / raw.workspaceDocsLimit : 0;
  const coRatio = raw.companyDocsLimit > 0 ? companyDocsUsed / raw.companyDocsLimit : 0;
  const byteRatio = raw.bytesLimit > 0 ? raw.bytesUsed / raw.bytesLimit : 0;
  const peakRatio = Math.max(raw.peakRatio, wsRatio, coRatio, byteRatio);
  const alertLevel: 'ok' | 'warning' | 'critical' =
    peakRatio >= CATALOG_QUOTA_DEFAULTS.criticalRatio
      ? 'critical'
      : peakRatio >= CATALOG_QUOTA_DEFAULTS.warnRatio
        ? 'warning'
        : raw.alertLevel;
  return {
    ...raw,
    companyDocsUsed,
    wsPercent: Math.min(100, Math.round(wsRatio * 100)),
    coPercent: Math.min(100, Math.round(coRatio * 100)),
    bytePercent: Math.min(100, Math.round(byteRatio * 100)),
    peakPercent: Math.min(100, Math.round(peakRatio * 100)),
    alertLevel,
  };
});

const quotaRows = computed(() => {
  const quota = quotaSummary.value;
  if (!quota) return [];
  const partial = documentsHasMore.value && documentsQuery.data.value?.page?.total == null;
  return [
    {
      name: t('catalog.quota.workspaceDocs'), percent: quota.wsPercent,
      usage: t('catalog.quota.docsUnit', { used: quota.workspaceDocsUsed, limit: quota.workspaceDocsLimit }),
    },
    {
      name: t('catalog.quota.companyDocs'), percent: quota.coPercent,
      usage: documentsQuery.isSuccess.value ? t('catalog.quota.docsUnit', {
        used: partial ? '≥' + quota.companyDocsUsed : quota.companyDocsUsed, limit: quota.companyDocsLimit,
      }) : '—',
    },
    {
      name: t('catalog.quota.storageBytes'), percent: quota.bytePercent,
      usage: t('catalog.quota.bytesUnit', { used: formatBytes(quota.bytesUsed), limit: formatBytes(quota.bytesLimit) }),
    },
  ];
});

// 全文检索
const searchDraft = ref('');
const submittedSearch = ref('');

const searchQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.catalog.sellerDocumentsSearch(
      activeCompanyId.value ?? '__none__',
      submittedSearch.value,
    ),
  ),
  queryFn: ({ signal }) => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.searchSellerDocuments(cid, submittedSearch.value, 10, signal);
  },
  enabled: computed(() => viewingLibrary.value && submittedSearch.value.trim().length > 0),
  staleTime: 15_000,
});

function handleRunSearch() {
  submittedSearch.value = searchDraft.value.trim();
}

function handleClearSearch() {
  searchDraft.value = '';
  submittedSearch.value = '';
}

// 预览抽屉与删除二次确认弹窗
const previewDrawerOpen = ref(false);
const previewDocId = ref<string | null>(null);
const previewDocInitial = ref<CatalogDocument | null>(null);
const previewInitialPage = ref(1);

function openDocumentPreview(docId: string, doc: CatalogDocument | null = null, page = 1) {
  previewDocId.value = docId;
  previewDocInitial.value = doc;
  previewInitialPage.value = Math.max(1, page);
  previewDrawerOpen.value = true;
}

const deleteDialogOpen = ref(false);
const pendingDeleteDoc = ref<CatalogDocument | null>(null);

function requestDeleteDocument(doc: CatalogDocument) {
  if (!isAdmin.value) return;
  pendingDeleteDoc.value = doc;
  deleteDialogOpen.value = true;
}

const retryDocMutation = useMutation({
  mutationFn: (doc: CatalogDocument) => catalogApi.retrySellerDocument(doc.id),
  onSuccess: (_res, doc) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.catalog.storageQuota() });
    if (activeCompanyId.value) void invalidateDocumentReferences(activeCompanyId.value);
    toast.success(t('catalog.documents.retrySuccessToast', { filename: doc.filename }));
    if (activeCompanyId.value) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.catalog.sellerDocuments(activeCompanyId.value),
      });
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.documents.retryFailedToast'));
  },
});

function invalidateDocumentReferences(companyId: string) {
  // Re-parsing and deletion can retire approved material or its original page.
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ['catalog', 'claims', companyId] }),
    queryClient.invalidateQueries({ queryKey: ['catalog', 'seller-documents-search', companyId] }),
  ]);
}

const deleteDocMutation = useMutation({
  mutationFn: (doc: CatalogDocument) => catalogApi.deleteSellerDocument(doc.id),
  onSuccess: async (_res, doc) => {
    toast.success(t('catalog.documents.deleteSuccessToast', { filename: doc.filename }));
    deleteDialogOpen.value = false;
    if (previewDocId.value === doc.id) {
      previewDrawerOpen.value = false;
      previewDocId.value = null;
    }
    pendingDeleteDoc.value = null;
    const cid = activeCompanyId.value;
    await Promise.all([
      cid ? invalidateDocumentReferences(cid) : Promise.resolve(),
      cid
        ? queryClient.invalidateQueries({ queryKey: queryKeys.catalog.sellerDocuments(cid) })
        : Promise.resolve(),
      queryClient.invalidateQueries({ queryKey: queryKeys.catalog.storageQuota() }),
      cid
        ? queryClient.invalidateQueries({ queryKey: queryKeys.catalog.companyCompleteness(cid) })
        : Promise.resolve(),
    ]);
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.documents.deleteFailedToast'));
  },
});

// ── 公司信息与产品清单 ──

const offeringsQuery = useQuery({
  queryKey: computed(() => queryKeys.catalog.offerings(activeCompanyId.value ?? '__none__')),
  queryFn: ({ signal }) => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.listOfferings(cid, signal);
  },
  enabled: computed(() => hasCompany.value && (activeTab.value === 'products' || (activeTab.value === 'profile' && isAdmin.value))),
  staleTime: 30_000,
});

const profileForm = reactive({
  name: '',
  website: '',
  industry: '',
  businessEmail: '',
  targetMarketsText: '',
});

const memberProfileSuggestionForm = reactive({
  name: '',
  website: '',
  industry: '',
  businessEmail: '',
  targetMarketsText: '',
});

watch(
  () => companyQuery.data.value,
  (company) => {
    if (!company) return;
    profileForm.name = company.name ?? '';
    profileForm.website = company.website ?? '';
    profileForm.industry = company.industry ?? '';
    profileForm.businessEmail = company.businessEmail ?? '';
    profileForm.targetMarketsText = (company.targetMarkets ?? []).join(', ');
  },
  { immediate: true },
);

const updateCompanyMutation = useMutation({
  mutationFn: () => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.updateCompany(cid, {
      name: profileForm.name.trim() || undefined,
      website: profileForm.website.trim() || undefined,
      industry: profileForm.industry.trim() || undefined,
      businessEmail: profileForm.businessEmail.trim() || undefined,
      targetMarkets: parseCommaList(profileForm.targetMarketsText),
    });
  },
  onSuccess: async () => {
    toast.success(t('catalog.profile.saveSuccessToast'));
    const cid = activeCompanyId.value;
    if (cid) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.company(cid) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.companyCompleteness(cid) }),
      ]);
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.profile.saveFailedToast'));
  },
});

const confirmCompanyMutation = useMutation({
  mutationFn: () => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.confirmCompany(cid);
  },
  onSuccess: async () => {
    toast.success(t('catalog.profile.confirmSuccessToast'));
    const cid = activeCompanyId.value;
    if (cid) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.company(cid) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.companyCompleteness(cid) }),
      ]);
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.profile.confirmFailedToast'));
  },
});

const recomputeUnderstandingMutation = useMutation({
  mutationFn: () => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.recomputeCompanyUnderstanding(cid);
  },
  onSuccess: async () => {
    toast.success(t('catalog.profile.recomputeSuccessToast'));
    const cid = activeCompanyId.value;
    if (cid) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.company(cid) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.companyCompleteness(cid) }),
      ]);
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.profile.recomputeFailedToast'));
  },
});

const submitProfileSuggestionMutation = useMutation({
  mutationFn: () => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.submitCompanyProfileSuggestion(cid, {
      expectedVersion: companyQuery.data.value?.version ?? 1,
      name: memberProfileSuggestionForm.name.trim() || undefined,
      website: memberProfileSuggestionForm.website.trim() || undefined,
      industry: memberProfileSuggestionForm.industry.trim() || undefined,
      businessEmail: memberProfileSuggestionForm.businessEmail.trim() || undefined,
      targetMarkets: memberProfileSuggestionForm.targetMarketsText.trim()
        ? parseCommaList(memberProfileSuggestionForm.targetMarketsText)
        : undefined,
    });
  },
  onSuccess: () => {
    toast.success(t('catalog.profile.profileSuggestionSuccessToast'));
    memberProfileSuggestionForm.name = '';
    memberProfileSuggestionForm.website = '';
    memberProfileSuggestionForm.industry = '';
    memberProfileSuggestionForm.businessEmail = '';
    memberProfileSuggestionForm.targetMarketsText = '';
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.profile.profileSuggestionFailedToast'));
  },
});

// Admin 编辑产品供给清单
const editingProducts = ref(false);
const productsDraftText = ref('');
const productsDraftVersion = ref(1);
const otherProducts = computed(() => {
  const currentNames = new Set(productsDraftText.value.split(/\n/).map(line => line.trim()));
  return (offeringsQuery.data.value ?? []).filter(item => item.name.trim() && !currentNames.has(item.name.trim()));
});

const canEditProducts = computed(() => isAdmin.value && hasCompany.value &&
  offeringsQuery.isSuccess.value && companyQuery.isSuccess.value && companyQuery.data.value?.id === activeCompanyId.value);

function startEditProducts() {
  if (!canEditProducts.value) return;
  const existingNames = selectedOfferings(offeringsQuery.data.value ?? []).map(o => o.name).filter(Boolean);
  productsDraftVersion.value = companyQuery.data.value?.version ?? 1;
  productsDraftText.value = existingNames.join('\n');
  editingProducts.value = true;
}

const updateProductsMutation = useMutation({
  mutationFn: () => {
    const cid = activeCompanyId.value;
    if (!cid || !canEditProducts.value) throw new Error('COMPANY_ID_REQUIRED');
    const list = productsDraftText.value
      .split(/\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return catalogApi.updateCompanyProducts(cid, productsDraftVersion.value, list);
  },
  onSuccess: async () => {
    toast.success(t('catalog.profile.productsSaveSuccessToast'));
    editingProducts.value = false;
    const cid = activeCompanyId.value;
    if (cid) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.offerings(cid) }),
        queryClient.invalidateQueries({ queryKey: ['catalog', 'claims', cid] }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.company(cid) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.companyCompleteness(cid) }),
      ]);
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.profile.productsSaveFailedToast'));
  },
});

// ── 资料核对、冲突和成员建议 ──

const claimStatusFilter = ref<string>(sessionStore.isAdmin ? 'ALL' : 'APPROVED');

const claimStatusOptions = computed<SelectOption[]>(() =>
  isAdmin.value
    ? [
        { value: 'ALL', label: t('catalog.claims.filterAll') },
        { value: 'APPROVED', label: t('catalog.claims.filterApproved') },
        { value: 'NEEDS_REVIEW', label: t('catalog.claims.filterNeedsReview') },
        { value: 'EXTRACTED', label: t('catalog.claims.filterExtracted') },
        { value: 'REVOKED', label: t('catalog.claims.filterRevoked') },
      ]
    : [
        { value: 'APPROVED', label: t('catalog.claims.filterApproved') },
        { value: 'ALL', label: t('catalog.claims.filterAll') },
      ],
);

const claimTypeOptions = computed<SelectOption[]>(() => [
  { value: 'certification', label: t('catalog.claims.types.certification') },
  { value: 'capability', label: t('catalog.claims.types.capability') },
  { value: 'param', label: t('catalog.claims.types.param') },
  { value: 'moq', label: t('catalog.claims.types.moq') },
  { value: 'lead_time', label: t('catalog.claims.types.lead_time') },
  { value: 'case', label: t('catalog.claims.types.case') },
  { value: 'market', label: t('catalog.claims.types.market') },
  { value: 'company_fact', label: t('catalog.claims.types.company_fact') },
  { value: 'value_prop', label: t('catalog.claims.types.value_prop') },
]);

// Product and library views always use the approved cache, never the review filter.
const requestedClaimStatus = computed(() => {
  if (activeTab.value !== 'claims') return 'APPROVED';
  return claimStatusFilter.value === 'ALL' ? undefined : claimStatusFilter.value;
});
const claimsQuery = useQuery({
  queryKey: computed(() => queryKeys.catalog.claims(activeCompanyId.value ?? '__none__', requestedClaimStatus.value)),
  queryFn: ({ signal }) => catalogApi.listClaims(activeCompanyId.value, requestedClaimStatus.value, signal),
  enabled: computed(() => hasCompany.value && activeTab.value !== 'profile'),
  staleTime: 20_000,
});

const approved = computed(() => approvedMaterials(
  claimsQuery.isError.value ? [] : claimsQuery.data.value ?? [], activeCompanyId.value,
));
const products = computed(() => catalogProducts(offeringsQuery.data.value ?? [], approved.value));
const materialsByDocument = computed(() => {
  const map = new Map<string, typeof approved.value>();
  for (const material of approved.value) {
    if (!material.source) continue;
    const id = material.source.documentId;
    const rows = map.get(id);
    if (rows) rows.push(material);
    else map.set(id, [material]);
  }
  return map;
});
const reviewRows = computed(() => (claimsQuery.data.value ?? []).map(claim => ({
  claim, source: manualSource(claim), badge: claimStatusBadge(claim.status),
})));

function openReview(onlyApproved = false) {
  claimStatusFilter.value = onlyApproved || !isAdmin.value ? 'APPROVED' : 'ALL';
  activeTab.value = 'claims';
}

// 仅 Admin 启用冲突治理与成员档案建议审批查询，确保 Member 零 403！
const conflictsQuery = useQuery({
  queryKey: computed(() => queryKeys.catalog.conflicts(activeCompanyId.value ?? '__none__')),
  queryFn: ({ signal }) => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.listConflicts(cid, 'OPEN', signal);
  },
  enabled: computed(() => isAdmin.value && hasCompany.value && activeTab.value === 'claims'),
  staleTime: 20_000,
});

const profileSuggestionsQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.catalog.profileSuggestions(activeCompanyId.value ?? '__none__'),
  ),
  queryFn: ({ signal }) => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.listCompanyProfileSuggestions(cid, signal);
  },
  enabled: computed(() => isAdmin.value && hasCompany.value && activeTab.value === 'claims'),
  staleTime: 20_000,
});

const memberOwnSuggestionsQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.catalog.onboardingSuggestions({ companyId: activeCompanyId.value ?? undefined }),
  ),
  queryFn: ({ signal }) =>
    catalogApi.listOnboardingSuggestions(
      activeCompanyId.value ? { companyId: activeCompanyId.value } : {},
      signal,
    ),
  enabled: computed(() => !isAdmin.value && hasCompany.value && activeTab.value === 'claims'),
  staleTime: 20_000,
});

const pendingProfileSuggestions = computed<ProfileSuggestionItem[]>(() =>
  (profileSuggestionsQuery.data.value ?? []).filter((item) => item.status === 'PENDING'),
);

// AI 起草事实 + 手动新增事实
const synthesizeClaimsMutation = useMutation({
  mutationFn: () => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.synthesizeClaimDrafts(cid);
  },
  onSuccess: async (res) => {
    toast.success(
      t('catalog.claims.synthesizeSuccessToast', {
        created: res.created ?? 0,
        skipped: res.skipped ?? 0,
      }),
    );
    const cid = activeCompanyId.value;
    if (cid) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.companyCompleteness(cid) }),
      ]);
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.claims.synthesizeFailedToast'));
  },
});

const createClaimDialogOpen = ref(false);
const createClaimForm = reactive({
  type: 'certification',
  statement: '',
  evidence: '',
});
const createClaimStatementError = ref(false);

const createClaimMutation = useMutation({
  mutationFn: () => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.createClaim(cid, {
      type: createClaimForm.type,
      statement: createClaimForm.statement.trim(),
      evidence: createClaimForm.evidence.trim() || undefined,
    });
  },
  onSuccess: async () => {
    toast.success(t('catalog.claims.createSuccessToast'));
    createClaimDialogOpen.value = false;
    createClaimForm.statement = '';
    createClaimForm.evidence = '';
    createClaimStatementError.value = false;
    const cid = activeCompanyId.value;
    if (cid) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.companyCompleteness(cid) }),
      ]);
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.claims.createFailedToast'));
  },
});

function handleCreateClaimSubmit() {
  if (!createClaimForm.statement.trim()) {
    createClaimStatementError.value = true;
    return;
  }
  createClaimStatementError.value = false;
  createClaimMutation.mutate();
}

// Admin 事实审批（批准 / 驳回 / 撤回）
const claimActionMutation = useMutation({
  mutationFn: ({ action, claim }: { action: 'approve' | 'reject' | 'revoke'; claim: CatalogClaim }) => {
    if (action === 'approve') {
      return catalogApi.approveClaim(claim.id, { expectedVersion: claim.version });
    }
    if (action === 'reject') {
      return catalogApi.rejectClaim(claim.id, claim.version);
    }
    return catalogApi.revokeClaim(claim.id, claim.version);
  },
  onSuccess: async (_res, vars) => {
    if (vars.action === 'approve') toast.success(t('catalog.claims.approvedToast'));
    else if (vars.action === 'reject') toast.success(t('catalog.claims.rejectedToast'));
    else toast.success(t('catalog.claims.revokedToast'));
    const cid = activeCompanyId.value;
    if (cid) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.companyCompleteness(cid) }),
      ]);
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.claims.actionFailedToast'));
  },
});

// Admin 冲突裁决
const resolveConflictMutation = useMutation({
  mutationFn: ({ conflictId, keep }: { conflictId: string; keep: 'a' | 'b' }) =>
    catalogApi.resolveConflict(conflictId, keep),
  onSuccess: async () => {
    toast.success(t('catalog.claims.conflictResolvedToast'));
    const cid = activeCompanyId.value;
    if (cid) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.conflicts(cid) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.companyCompleteness(cid) }),
      ]);
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.claims.conflictResolveFailedToast'));
  },
});

// Admin 审批成员档案建议
const reviewProfileSuggestionMutation = useMutation({
  mutationFn: ({ suggestionId, decision }: { suggestionId: string; decision: 'approve' | 'reject' }) => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.reviewCompanyProfileSuggestion(cid, suggestionId, decision);
  },
  onSuccess: async () => {
    toast.success(t('catalog.claims.suggestionReviewSuccess'));
    const cid = activeCompanyId.value;
    if (cid) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.profileSuggestions(cid) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.company(cid) }),
      ]);
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.claims.suggestionReviewFailed'));
  },
});

// ============================================================================
// 4. 展示格式化辅助函数
// ============================================================================

function docStatusBadge(status?: string): { label: string; tone: 'success' | 'warning' | 'danger' | 'info' | 'neutral' } {
  const s = (status ?? '').toLowerCase();
  if (s === 'ready' || s === 'parsed' || s === 'completed') {
    return { label: t('catalog.documents.statusReady'), tone: 'success' };
  }
  if (s.includes('fail') || s === 'rejected') {
    return { label: t('catalog.documents.statusFailed'), tone: 'danger' };
  }
  if (s === 'processing' || s === 'parsing' || s === 'analyzing') {
    return { label: t('catalog.documents.statusProcessing'), tone: 'warning' };
  }
  if (s === 'partial') {
    return { label: t('catalog.documents.statusPartial'), tone: 'warning' };
  }
  return { label: t('catalog.documents.statusPending'), tone: 'neutral' };
}

function documentPageCounts(doc: CatalogDocument) {
  const meta = doc.parsedMeta as { totalPages?: number; completedPages?: number; parsedPages?: number } | null | undefined;
  const raw = doc as unknown as { totalPages?: number; completedPages?: number };
  const total = typeof raw.totalPages === 'number' ? raw.totalPages : Number(meta?.totalPages ?? 0);
  const completed =
    typeof raw.completedPages === 'number'
      ? raw.completedPages
      : Number(meta?.completedPages ?? meta?.parsedPages ?? 0);
  return { completed, total };
}

function formatDocPages(doc: CatalogDocument, { completed, total }: ReturnType<typeof documentPageCounts>): string {
  if (total > 0) {
    return t('catalog.documents.pagesSummary', { completed, total });
  }
  if (typeof doc.chunkCount === 'number' && doc.chunkCount > 0) {
    return t('catalog.documents.chunksSummary', { count: doc.chunkCount });
  }
  return '—';
}

function formatDocSize(sizeBytes?: number | string): string {
  const numeric = Number(sizeBytes);
  return sizeBytes != null && Number.isFinite(numeric) && numeric >= 0 ? formatBytes(numeric) : '—';
}

// Search input and drawer state change independently of the document list.
const documentRows = computed(() => allDocuments.value.map(doc => {
  const pages = documentPageCounts(doc);
  const stored = (doc as CatalogDocument & { storedPageImages?: unknown }).storedPageImages ?? doc.parsedMeta?.storedPageImages;
  const firstPage = Array.isArray(stored) ? stored.find((n): n is number => Number.isSafeInteger(n) && n > 0) : undefined;
  return {
    id: doc.id, doc, pages, firstPage,
    icon: documentIcon(doc.filename, doc.mime),
    badge: docStatusBadge(doc.status),
    pageLabel: formatDocPages(doc, pages),
    size: formatDocSize(doc.sizeBytes),
    created: formatDateTime(doc.createdAt),
  };
}));

function claimStatusBadge(status: string): { label: string; tone: 'success' | 'warning' | 'danger' | 'info' | 'neutral' } {
  switch (status) {
    case 'APPROVED':
      return { label: t('catalog.claims.statusApproved'), tone: 'success' };
    case 'NEEDS_REVIEW':
      return { label: t('catalog.claims.statusNeedsReview'), tone: 'warning' };
    case 'EXTRACTED':
      return { label: t('catalog.claims.statusExtracted'), tone: 'info' };
    case 'REVOKED':
      return { label: t('catalog.claims.statusRevoked'), tone: 'danger' };
    case 'EXPIRED':
      return { label: t('catalog.claims.statusExpired'), tone: 'neutral' };
    default:
      return { label: t('catalog.claims.statusIngested'), tone: 'neutral' };
  }
}

const KNOWN_CLAIM_TYPE_KEYS = new Set([
  'capability',
  'certification',
  'case',
  'param',
  'moq',
  'lead_time',
  'market',
  'company_fact',
  'value_prop',
  'forbidden_expression_candidate',
]);

function formatClaimType(type: string): string {
  const key = type.toLowerCase() === 'delivery' ? 'lead_time' : type.toLowerCase();
  if (KNOWN_CLAIM_TYPE_KEYS.has(key)) {
    return t(`catalog.claims.types.${key}`);
  }
  return type;
}

function suggestionStatusBadge(status: string): { label: string; tone: 'success' | 'warning' | 'danger' | 'info' | 'neutral' } {
  switch (status) {
    case 'APPROVED':
      return { label: t('catalog.dayZero.suggestionStatusApproved'), tone: 'success' };
    case 'REJECTED':
      return { label: t('catalog.dayZero.suggestionStatusRejected'), tone: 'danger' };
    case 'APPLYING':
      return { label: t('catalog.dayZero.suggestionStatusApplying'), tone: 'info' };
    default:
      return { label: t('catalog.dayZero.suggestionStatusPending'), tone: 'warning' };
  }
}

watch([activeCompanyId, () => sessionStore.sessionGeneration], () => {
  previewDrawerOpen.value = false;
  deleteDialogOpen.value = false;
  createClaimDialogOpen.value = false;
  editingProducts.value = false;
  productsDraftText.value = '';
  previewDocId.value = null;
  previewDocInitial.value = null;
  pendingDeleteDoc.value = null;
  selectedProductId.value = undefined;
  selectedDocumentId.value = undefined;
  productSearch.value = '';
  extraDocuments.value = [];
  extraNextCursor.value = null;
  handleClearSearch();
  claimStatusFilter.value = isAdmin.value ? 'ALL' : 'APPROVED';
});

function handleRefreshAll() {
  void queryClient.invalidateQueries({ queryKey: queryKeys.catalog.all });
}
</script>

<template>
  <section
    class="flex min-h-full min-w-0 flex-col bg-canvas text-ink-primary [overflow-wrap:anywhere]"
    data-gs="catalog-view"
  >
    <!-- Crisp 50px Unified Header -->
    <header
      class="flex min-h-[50px] shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-border-subtle bg-canvas px-4 py-1.5 sm:px-5 md:flex-nowrap md:py-0"
      data-gs="catalog-header"
    >
      <div class="flex min-w-0 items-center gap-2.5">
        <GainIcon name="catalog" :size="18" class="text-ink-primary" />
        <h1 class="shrink-0 font-display text-[15px] font-semibold tracking-[-0.02em] text-ink-primary">
          {{ t('catalog.pageTitle') }}
        </h1>
      </div>

      <!-- Inline Underline Tabs (when company onboarded) -->
      <div
        v-if="!isResolvingDayZero && hasCompany"
        ref="tabAnchor"
        role="tablist"
        :aria-label="t('catalog.pageTitle')"
        data-gs="catalog-tabs"
        class="flex h-[50px] shrink-0 items-stretch gap-5 overflow-x-auto border-border-subtle md:border-l md:pl-4"
      >
        <button
          v-for="item in tabItems"
          :key="item.value"
          type="button"
          role="tab"
          :aria-selected="mainTab === item.value ? 'true' : 'false'"
          :data-active="mainTab === item.value ? 'true' : undefined"
          class="gs-underline-tab inline-flex h-full items-center gap-1.5 py-0 text-[13px] whitespace-nowrap"
          @click="mainTab = item.value"
        >
          <span>{{ item.label }}</span>
          <span
            v-if="item.value === 'products' && offeringsQuery.isSuccess.value"
            class="gs-tabular rounded-full bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] font-medium text-ink-muted"
          >
            {{ products.length }}
          </span>
          <span
            v-else-if="item.value === 'documents' && documentsQuery.isSuccess.value"
            class="gs-tabular rounded-full bg-surface-subtle px-1.5 py-0.5 font-mono text-[11px] font-medium text-ink-muted"
          >
            {{ documentsQuery.data.value?.page?.total ?? allDocuments.length }}
          </span>
        </button>
      </div>

      <!-- Centered Search (Products live filter / Documents full-text search) -->
      <div v-if="!isResolvingDayZero && hasCompany" class="min-w-0 flex-1 md:flex md:justify-center">
        <div v-if="activeTab === 'products'" class="relative w-full md:max-w-[340px]">
          <Search
            class="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ink-muted"
            aria-hidden="true"
          />
          <UiInput
            v-model="productSearch"
            type="search"
            class="h-8 rounded-lg border-border-subtle bg-surface-subtle/55 pl-8.5 text-xs focus-visible:bg-surface"
            :aria-label="t('catalog.products.search')"
            :placeholder="t('catalog.products.search')"
          />
        </div>

        <form
          v-else-if="activeTab === 'documents'"
          class="flex w-full items-center gap-1.5 md:max-w-[380px]"
          @submit.prevent="handleRunSearch"
        >
          <div class="relative min-w-0 flex-1">
            <Search
              class="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ink-muted"
              aria-hidden="true"
            />
            <UiInput
              v-model="searchDraft"
              class="h-8 rounded-lg border-border-subtle bg-surface-subtle/55 pl-8.5 text-xs focus-visible:bg-surface"
              :placeholder="t('catalog.documents.searchPlaceholder')"
              :aria-label="t('catalog.documents.searchPlaceholder')"
              data-gs="catalog-search-input"
            />
          </div>
          <UiButton
            type="submit"
            variant="outline"
            size="xs"
            class="h-8 shrink-0"
            :loading="searchQuery.isFetching.value"
            data-gs="catalog-search-btn"
            :aria-label="t('catalog.documents.searchBtn')"
          >
            {{ t('catalog.documents.searchBtn') }}
          </UiButton>
          <UiButton
            v-if="submittedSearch"
            type="button"
            variant="ghost"
            size="xs"
            class="h-8 shrink-0 px-2"
            :aria-label="t('catalog.documents.clearSearchBtn')"
            @click="handleClearSearch"
          >
            <X class="size-3.5" aria-hidden="true" />
          </UiButton>
        </form>
      </div>
      <div v-else class="flex-1" />

      <div class="flex shrink-0 items-center gap-1.5">
        <UiButton
          variant="ghost"
          size="xs"
          class="size-8 px-0"
          data-gs="catalog-refresh-btn"
          :title="t('catalog.refresh')"
          :aria-label="t('catalog.refresh')"
          @click="handleRefreshAll"
        >
          <GainIcon name="refresh" :size="15" />
        </UiButton>
        <UiButton
          v-if="!isResolvingDayZero && canUploadDocuments"
          variant="primary"
          size="xs"
          class="h-8 px-3"
          data-gs="catalog-upload-pick-btn"
          @click="triggerDocumentUpload"
        >
          <Plus class="size-3.5" aria-hidden="true" />
          {{ t('catalog.upload.pickFileBtn') }}
        </UiButton>
      </div>
    </header>

    <!-- ====================================================================== -->
    <!-- 状态 0：首次核对建档状态骨架屏                                           -->
    <!-- ====================================================================== -->
    <div
      v-if="isResolvingDayZero"
      class="mx-auto my-12 flex max-w-md flex-col items-center justify-center gap-3 px-6 py-12 text-center"
      data-gs="catalog-resolving"
    >
      <span
        class="size-6 animate-spin rounded-full border-2 border-brand-vivid border-t-transparent"
        aria-hidden="true"
      />
      <p class="text-sm text-ink-secondary">{{ t('catalog.status.loadingWorkspace') }}</p>
    </div>

    <!-- ====================================================================== -->
    <!-- 状态 1：Day-0（companyId === null）企业启航建档卡                        -->
    <!-- ====================================================================== -->
    <div
      v-else-if="needsOnboarding"
      class="mx-auto w-full max-w-[1160px] space-y-6 px-5 py-7 sm:px-8"
      data-gs="catalog-day0-gate"
    >
      <!-- 建档引导（纯白画廊 + VisualPrismArt compass） -->
      <article class="rounded-2xl border border-border-subtle bg-surface px-6 py-6 sm:px-8">
        <div class="grid grid-cols-1 items-center gap-6 lg:grid-cols-12">
          <div class="space-y-4 lg:col-span-8">
            <div class="flex items-center gap-2.5">
              <IridescentBadge variant="lavender" icon="aiSpark" :size="32" />
              <span class="text-xs font-semibold text-brand-ink">
                {{ t('catalog.dayZero.badge') }}
              </span>
            </div>
            <h2
              class="font-display text-[22px] leading-snug font-semibold tracking-[-0.025em] text-ink-primary sm:text-[26px]"
            >
              {{ t('catalog.dayZero.title') }}
            </h2>
            <p class="max-w-xl text-sm leading-relaxed text-ink-secondary">
              {{ isAdmin ? t('catalog.dayZero.desc') : t('catalog.dayZero.memberDesc') }}
            </p>
            <ol v-if="isAdmin" class="flex flex-wrap items-center gap-5 pt-1 text-xs">
              <li
                v-for="(label, index) in [t('catalog.dayZero.enterInfo'), t('catalog.dayZero.confirmInfo')]"
                :key="label"
                class="flex items-center gap-2 font-medium text-ink-secondary"
                :aria-current="index === setupStep ? 'step' : undefined"
              >
                <span
                  class="grid size-6 place-items-center rounded-full font-semibold"
                  :class="index === setupStep ? 'bg-cta text-cta-ink' : 'bg-surface-subtle text-ink-secondary'"
                >
                  {{ index + 1 }}
                </span>
                {{ label }}
              </li>
            </ol>
          </div>

          <div class="flex justify-center lg:col-span-4 lg:justify-end">
            <VisualPrismArt variant="compass" :alt="t('catalog.dayZero.prismAlt')" class="h-40 w-40 sm:h-44 sm:w-44" />
          </div>
        </div>
      </article>

      <!-- Admin 双轨建档工作区 -->
      <div v-if="isAdmin" class="grid grid-cols-1 gap-6 lg:grid-cols-12" data-gs="catalog-day0-admin">
        <section class="rounded-2xl border border-border-subtle bg-surface p-6 lg:col-span-8 space-y-5">
          <!-- 双轨切换器 -->
          <div class="inline-flex rounded-lg border border-border-subtle bg-surface-subtle p-1">
            <button
              type="button"
              :class="[
                'cursor-pointer rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors',
                dayZeroTrack === 'website'
                  ? 'bg-surface font-semibold text-ink-primary shadow-warm-sm'
                  : 'text-ink-secondary hover:text-ink-primary',
              ]"
              data-gs="day0-track-website"
              @click="dayZeroTrack = 'website'"
            >
              <Globe class="mr-1.5 inline size-3.5 align-[-2px]" aria-hidden="true" />
              {{ t('catalog.dayZero.trackWebsite') }}
            </button>
            <button
              type="button"
              :class="[
                'cursor-pointer rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors',
                dayZeroTrack === 'manual'
                  ? 'bg-surface font-semibold text-ink-primary shadow-warm-sm'
                  : 'text-ink-secondary hover:text-ink-primary',
              ]"
              data-gs="day0-track-manual"
              @click="dayZeroTrack = 'manual'"
            >
              <Building2 class="mr-1.5 inline size-3.5 align-[-2px]" aria-hidden="true" />
              {{ t('catalog.dayZero.trackManual') }}
            </button>
          </div>

          <!-- 轨 1：官网智能理解 -->
          <div v-if="dayZeroTrack === 'website'" class="space-y-4">
            <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-ink-secondary" for="day0-website-url">
                  {{ t('catalog.dayZero.websiteLabel') }}
                </label>
                <UiInput
                  id="day0-website-url"
                  v-model="websiteForm.website"
                  type="url"
                  :placeholder="t('catalog.dayZero.websitePlaceholder')"
                  data-gs="day0-website-input"
                />
              </div>
              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-ink-secondary" for="day0-website-name">
                  {{ t('catalog.dayZero.companyNameOptional') }}
                </label>
                <UiInput
                  id="day0-website-name"
                  v-model="websiteForm.name"
                  :placeholder="t('catalog.dayZero.companyNamePlaceholder')"
                />
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-2.5">
              <UiButton
                variant="primary"
                size="md"
                :loading="startPreviewMutation.isPending.value"
                data-gs="day0-start-preview-btn"
                @click="handleStartWebsitePreview"
              >
                <GainIcon name="aiSpark" :size="15" />
                {{
                  startPreviewMutation.isPending.value
                    ? t('catalog.dayZero.startingPreview')
                    : t('catalog.dayZero.startPreviewBtn')
                }}
              </UiButton>
            </div>

            <!-- 实时官网理解预览卡片 -->
            <div
              v-if="activePreview"
              class="rounded-xl border border-border-default bg-surface-subtle/50 p-5 space-y-4"
              data-gs="day0-preview-card"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2.5">
                  <IridescentBadge variant="sky" icon="globe" :size="32" />
                  <h3 class="text-sm font-semibold text-ink-primary">
                    {{ t('catalog.dayZero.previewCardTitle') }}
                  </h3>
                </div>
                <UiBadge
                  :tone="
                    activePreview.state === 'ready'
                      ? 'success'
                      : activePreview.state === 'failed'
                        ? 'danger'
                        : 'info'
                  "
                  dot
                >
                  {{
                    activePreview.state === 'ready'
                      ? t('catalog.dayZero.previewStateReady')
                      : activePreview.state === 'failed'
                        ? t('catalog.dayZero.previewStateFailed')
                        : activePreview.state === 'queued'
                          ? t('catalog.dayZero.previewStateQueued')
                          : t('catalog.dayZero.previewStateRunning')
                  }}
                </UiBadge>
              </div>

              <p class="gs-tabular text-xs text-ink-secondary">
                {{ t('catalog.dayZero.previewPagesAnalyzed', { count: activePreview.pagesAnalyzed }) }}
              </p>

              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div class="rounded-lg border border-border-subtle bg-surface p-3.5 space-y-1.5">
                  <p class="text-[11px] font-medium text-ink-muted">
                    {{ t('catalog.dayZero.previewSuggestedIndustry') }}
                  </p>
                  <p class="text-xs font-semibold text-ink-primary">
                    {{
                      activePreview.industry?.suggested?.label ||
                      activePreview.industry?.raw ||
                      t('catalog.profile.fieldUnset')
                    }}
                  </p>
                </div>

                <div class="rounded-lg border border-border-subtle bg-surface p-3.5 space-y-1.5">
                  <p class="text-[11px] font-medium text-ink-muted">
                    {{ t('catalog.dayZero.previewExtractedMarkets', { count: activePreview.markets.length }) }}
                  </p>
                  <div v-if="activePreview.markets.length > 0" class="flex flex-wrap gap-1.5">
                    <span
                      v-for="market in activePreview.markets.slice(0, 6)"
                      :key="market.code"
                      class="gs-triad-slate"
                    >
                      {{ market.name || market.code }}
                    </span>
                  </div>
                  <p v-else class="text-xs text-ink-muted">{{ t('catalog.dayZero.previewNoItems') }}</p>
                </div>
              </div>

              <div class="rounded-lg border border-border-subtle bg-surface p-3.5 space-y-2">
                <p class="text-[11px] font-medium text-ink-muted">
                  {{ t('catalog.dayZero.previewExtractedProducts', { count: activePreview.products.length }) }}
                </p>
                <div v-if="activePreview.products.length > 0" class="flex flex-wrap gap-1.5">
                  <span
                    v-for="prod in activePreview.products.slice(0, 10)"
                    :key="prod.name"
                    class="gs-triad-amber"
                  >
                    {{ prod.name }}
                  </span>
                </div>
                <p v-else class="text-xs text-ink-muted">{{ t('catalog.dayZero.previewNoItems') }}</p>
              </div>

              <div class="flex flex-wrap items-center gap-2.5 pt-1">
                <UiButton
                  v-if="activePreview.state === 'ready'"
                  variant="primary"
                  size="md"
                  :loading="completeOnboardingMutation.isPending.value"
                  data-gs="day0-confirm-preview-btn"
                  @click="handleConfirmFromPreview"
                >
                  <Check class="size-4" aria-hidden="true" />
                  {{ t('catalog.dayZero.confirmFromPreviewBtn') }}
                </UiButton>
                <UiButton
                  v-if="activePreview.state === 'failed'"
                  variant="outline"
                  size="sm"
                  @click="dayZeroTrack = 'manual'"
                >
                  {{ t('catalog.dayZero.trackManual') }}
                </UiButton>
              </div>
            </div>
          </div>

          <!-- 轨 2：无官网直接建档 -->
          <form v-else class="space-y-4" @submit.prevent="handleCompleteManualOnboarding">
            <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-ink-secondary" for="day0-manual-name">
                  {{ t('catalog.dayZero.companyNameLabel') }}
                </label>
                <UiInput
                  id="day0-manual-name"
                  v-model="manualForm.name"
                  :placeholder="t('catalog.dayZero.companyNamePlaceholder')"
                  data-gs="day0-manual-name-input"
                />
              </div>
              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-ink-secondary" for="day0-manual-industry">
                  {{ t('catalog.dayZero.industryLabel') }}
                </label>
                <UiInput
                  id="day0-manual-industry"
                  v-model="manualForm.industry"
                  :placeholder="t('catalog.dayZero.industryPlaceholder')"
                />
              </div>
              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-ink-secondary" for="day0-manual-email">
                  {{ t('catalog.dayZero.businessEmailLabel') }}
                </label>
                <UiInput
                  id="day0-manual-email"
                  v-model="manualForm.businessEmail"
                  type="email"
                  :placeholder="t('catalog.dayZero.businessEmailPlaceholder')"
                />
              </div>
              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-ink-secondary" for="day0-manual-markets">
                  {{ t('catalog.dayZero.targetMarketsLabel') }}
                </label>
                <UiInput
                  id="day0-manual-markets"
                  v-model="manualForm.targetMarketsText"
                  :placeholder="t('catalog.dayZero.targetMarketsPlaceholder')"
                />
              </div>
            </div>

            <div class="space-y-1.5">
              <label class="block text-xs font-medium text-ink-secondary" for="day0-manual-products">
                {{ t('catalog.dayZero.productsLabel') }}
              </label>
              <textarea
                id="day0-manual-products"
                v-model="manualForm.productsText"
                rows="3"
                :placeholder="t('catalog.dayZero.productsPlaceholder')"
                class="w-full rounded-sm border border-border-default bg-surface px-3.5 py-2.5 text-sm text-ink-primary placeholder:text-ink-muted shadow-warm-sm focus-visible:border-brand-vivid focus-visible:outline-none"
                data-gs="day0-manual-products-input"
              />
            </div>

            <div class="space-y-1.5">
              <label class="block text-xs font-medium text-ink-secondary" for="day0-manual-desc">
                {{ t('catalog.dayZero.productDescLabel') }}
              </label>
              <textarea
                id="day0-manual-desc"
                v-model="manualForm.productDescription"
                rows="2"
                :placeholder="t('catalog.dayZero.productDescPlaceholder')"
                class="w-full rounded-sm border border-border-default bg-surface px-3.5 py-2.5 text-sm text-ink-primary placeholder:text-ink-muted shadow-warm-sm focus-visible:border-brand-vivid focus-visible:outline-none"
              />
            </div>

            <UiButton
              type="submit"
              variant="primary"
              size="md"
              :loading="completeOnboardingMutation.isPending.value"
              data-gs="day0-complete-manual-btn"
            >
              <CheckCircle2 class="size-4" aria-hidden="true" />
              {{
                completeOnboardingMutation.isPending.value
                  ? t('catalog.dayZero.completingManual')
                  : t('catalog.dayZero.completeManualBtn')
              }}
            </UiButton>
          </form>
        </section>

        <!-- 右 4 栏：Admin 查看待审成员 Day-0 建议 -->
        <aside class="rounded-2xl border border-border-subtle bg-surface p-5 lg:col-span-4 space-y-4">
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-sm font-semibold text-ink-primary">
              {{ t('catalog.dayZero.pendingSuggestionsTitle') }}
            </h3>
            <span class="gs-triad-slate">
              {{ dayZeroSuggestionsQuery.data.value?.length ?? 0 }}
            </span>
          </div>

          <div
            v-if="(dayZeroSuggestionsQuery.data.value?.length ?? 0) === 0"
            class="rounded-xl border border-dashed border-border-default bg-shell/60 px-4 py-8 text-center text-xs text-ink-muted"
          >
            {{ t('catalog.dayZero.noSuggestions') }}
          </div>

          <div v-else class="space-y-3">
            <div
              v-for="item in dayZeroSuggestionsQuery.data.value"
              :key="item.id"
              class="rounded-xl border border-border-subtle bg-shell/65 p-3.5 space-y-2.5"
            >
              <div class="flex items-start justify-between gap-2">
                <p class="text-xs font-semibold text-ink-primary">
                  {{ item.payload?.name || item.payload?.website || t('catalog.profile.fieldUnset') }}
                </p>
                <UiBadge :tone="suggestionStatusBadge(item.status).tone">
                  {{ suggestionStatusBadge(item.status).label }}
                </UiBadge>
              </div>
              <p v-if="item.payload?.products?.length" class="text-xs text-ink-secondary">
                {{ item.payload.products.join(' · ') }}
              </p>
              <p v-if="item.note" class="text-xs text-ink-muted">{{ item.note }}</p>
              <div class="flex flex-wrap items-center gap-1.5 pt-1">
                <UiButton
                  variant="outline"
                  size="xs"
                  @click="adoptSuggestionToManualForm(item)"
                >
                  {{ t('catalog.dayZero.adoptToFormBtn') }}
                </UiButton>
                <UiButton
                  variant="primary"
                  size="xs"
                  :disabled="reviewOnboardingSuggestionMutation.isPending.value"
                  @click="reviewOnboardingSuggestionMutation.mutate({ id: item.id, decision: 'approve' })"
                >
                  {{ t('catalog.dayZero.approveSuggestionBtn') }}
                </UiButton>
                <UiButton
                  variant="ghost"
                  size="xs"
                  class="text-cinnabar-ink hover:bg-cinnabar-bg"
                  :disabled="reviewOnboardingSuggestionMutation.isPending.value"
                  @click="reviewOnboardingSuggestionMutation.mutate({ id: item.id, decision: 'reject' })"
                >
                  {{ t('catalog.dayZero.rejectSuggestionBtn') }}
                </UiButton>
              </div>
            </div>
          </div>
        </aside>
      </div>

      <!-- Member Day-0 建议提交与查看（零 403） -->
      <div v-else class="grid grid-cols-1 gap-6 lg:grid-cols-12" data-gs="catalog-day0-member">
        <form
          class="rounded-2xl border border-border-subtle bg-surface p-6 lg:col-span-7 space-y-4"
          @submit.prevent="handleSubmitMemberSuggestion"
        >
          <h3 class="font-display text-base font-semibold text-ink-primary">
            {{ t('catalog.dayZero.memberFormTitle') }}
          </h3>

          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div class="space-y-1.5">
              <label class="block text-xs font-medium text-ink-secondary" for="member-day0-name">
                {{ t('catalog.dayZero.companyNameLabel') }}
              </label>
              <UiInput
                id="member-day0-name"
                v-model="memberDayZeroForm.name"
                :placeholder="t('catalog.dayZero.companyNamePlaceholder')"
              />
            </div>
            <div class="space-y-1.5">
              <label class="block text-xs font-medium text-ink-secondary" for="member-day0-website">
                {{ t('catalog.dayZero.websiteLabel') }}
              </label>
              <UiInput
                id="member-day0-website"
                v-model="memberDayZeroForm.website"
                type="url"
                :placeholder="t('catalog.dayZero.websitePlaceholder')"
              />
            </div>
            <div class="space-y-1.5">
              <label class="block text-xs font-medium text-ink-secondary" for="member-day0-industry">
                {{ t('catalog.dayZero.industryLabel') }}
              </label>
              <UiInput
                id="member-day0-industry"
                v-model="memberDayZeroForm.industry"
                :placeholder="t('catalog.dayZero.industryPlaceholder')"
              />
            </div>
            <div class="space-y-1.5">
              <label class="block text-xs font-medium text-ink-secondary" for="member-day0-markets">
                {{ t('catalog.dayZero.targetMarketsLabel') }}
              </label>
              <UiInput
                id="member-day0-markets"
                v-model="memberDayZeroForm.targetMarketsText"
                :placeholder="t('catalog.dayZero.targetMarketsPlaceholder')"
              />
            </div>
          </div>

          <div class="space-y-1.5">
            <label class="block text-xs font-medium text-ink-secondary" for="member-day0-products">
              {{ t('catalog.dayZero.productsLabel') }}
            </label>
            <textarea
              id="member-day0-products"
              v-model="memberDayZeroForm.productsText"
              rows="3"
              :placeholder="t('catalog.dayZero.productsPlaceholder')"
              class="w-full rounded-sm border border-border-default bg-surface px-3.5 py-2.5 text-sm text-ink-primary placeholder:text-ink-muted shadow-warm-sm focus-visible:border-brand-vivid focus-visible:outline-none"
            />
          </div>

          <div class="space-y-1.5">
            <label class="block text-xs font-medium text-ink-secondary" for="member-day0-note">
              {{ t('catalog.dayZero.memberNoteLabel') }}
            </label>
            <UiInput
              id="member-day0-note"
              v-model="memberDayZeroForm.note"
              :placeholder="t('catalog.dayZero.memberNotePlaceholder')"
            />
          </div>

          <UiButton
            type="submit"
            variant="primary"
            size="md"
            :loading="submitDayZeroSuggestionMutation.isPending.value"
            data-gs="day0-member-submit-btn"
          >
            <Send class="size-4" aria-hidden="true" />
            {{
              submitDayZeroSuggestionMutation.isPending.value
                ? t('catalog.dayZero.submittingSuggestion')
                : t('catalog.dayZero.submitSuggestionBtn')
            }}
          </UiButton>
        </form>

        <aside class="rounded-2xl border border-border-subtle bg-surface p-6 lg:col-span-5 space-y-4">
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-sm font-semibold text-ink-primary">
              {{ t('catalog.dayZero.mySuggestionsTitle') }}
            </h3>
            <span class="gs-triad-slate">
              {{ dayZeroSuggestionsQuery.data.value?.length ?? 0 }}
            </span>
          </div>

          <div
            v-if="(dayZeroSuggestionsQuery.data.value?.length ?? 0) === 0"
            class="rounded-xl border border-dashed border-border-default bg-shell/60 px-4 py-10 text-center text-xs text-ink-muted"
          >
            {{ t('catalog.dayZero.noSuggestions') }}
          </div>

          <div v-else class="space-y-3">
            <div
              v-for="item in dayZeroSuggestionsQuery.data.value"
              :key="item.id"
              class="rounded-xl border border-border-subtle bg-shell/65 p-3.5 space-y-1.5"
            >
              <div class="flex items-center justify-between gap-2">
                <p class="truncate text-xs font-semibold text-ink-primary">
                  {{ item.payload?.name || item.payload?.website || t('catalog.profile.fieldUnset') }}
                </p>
                <UiBadge :tone="suggestionStatusBadge(item.status).tone" dot>
                  {{ suggestionStatusBadge(item.status).label }}
                </UiBadge>
              </div>
              <p v-if="item.payload?.products?.length" class="text-xs text-ink-secondary">
                {{ item.payload.products.join(' · ') }}
              </p>
              <p v-if="item.note" class="text-xs text-ink-muted">{{ item.note }}</p>
              <p class="gs-tabular font-mono text-[11px] text-ink-muted">
                {{ formatDateTime(item.createdAt) }}
              </p>
            </div>
          </div>
        </aside>
      </div>
    </div>

    <!-- ====================================================================== -->
    <!-- 状态 2：已建档全幅纯白工作台                                             -->
    <!-- ====================================================================== -->
    <div v-else class="flex min-h-0 min-w-0 flex-1 flex-col [overflow-wrap:anywhere]" data-gs="catalog-workbench">
      <section v-if="companyStage === 'draft'" class="gs-panel-brass mx-5 mt-3 flex items-center justify-between gap-3 px-4 py-3 text-xs">
        <p>{{ t('common.draftCompany') }}</p>
        <UiButton v-if="isAdmin" size="xs" @click="resumingDraft = true">{{ t('common.resumeCompany') }}</UiButton>
      </section>
      <div v-else-if="companyStage === 'unknown'" class="px-5 pt-3">
        <UiButton variant="outline" size="xs" @click="onboardingStatusQuery.refetch()">{{ t('common.retry') }}</UiButton>
      </div>

      <!-- Tab 1: 出口产品库 -->
      <div v-if="activeTab === 'products'" class="flex min-h-0 min-w-0 flex-1 flex-col" data-gs="catalog-tab-products">
        <div
          v-if="offeringsQuery.isPending.value || (!products.length && claimsQuery.isPending.value)"
          role="status"
          class="flex min-h-64 items-center justify-center gap-2.5 text-sm text-ink-secondary"
        >
          <span aria-hidden="true" class="size-4 animate-spin rounded-full border-2 border-brand-vivid border-t-transparent" />
          {{ t('catalog.products.loading') }}
        </div>
        <div
          v-else-if="offeringsQuery.isError.value"
          role="alert"
          class="flex flex-wrap items-center gap-3 px-5 py-6 text-sm text-ink-secondary"
        >
          {{ t('catalog.products.loadFailed') }}
          <UiButton variant="outline" size="sm" @click="offeringsQuery.refetch()">{{ t('common.retry') }}</UiButton>
        </div>
        <template v-else>
          <div v-if="isAdmin && companyQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-3 border-b border-border-subtle px-5 py-3 text-xs text-ink-secondary">
            {{ t('catalog.profile.loadFailed') }}
            <UiButton variant="outline" size="xs" @click="companyQuery.refetch()">{{ t('common.retry') }}</UiButton>
          </div>
          <div v-if="claimsQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-3 border-b border-border-subtle px-5 py-3 text-xs text-ink-secondary">
            {{ t('catalog.products.approvedFailed') }}
            <UiButton variant="outline" size="xs" @click="claimsQuery.refetch()">{{ t('common.retry') }}</UiButton>
          </div>
          <CatalogProducts
            v-model="selectedProductId"
            v-model:search="productSearch"
            :products="products"
            :can-edit="canEditProducts"
            :can-upload="canUploadDocuments"
            :has-approved="approved.length > 0"
            hide-inline-search
            @preview="(id, page) => openDocumentPreview(id, null, page)"
            @edit="startEditProducts"
            @approved="openReview(true)"
            @library="activeTab = 'documents'"
            @upload="triggerDocumentUpload"
          />
        </template>
      </div>

      <!-- Tab 2: 手册与认证（Keep picker mounted so opening stays within the original click） -->
      <div v-show="activeTab === 'documents'" class="flex min-h-0 min-w-0 flex-1 flex-col" data-gs="catalog-tab-documents">
        <!-- 44px Sub-bar -->
        <div
          v-if="viewingLibrary"
          class="flex min-h-[44px] flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-canvas px-5 py-1.5"
        >
          <div class="flex flex-wrap items-center gap-3">
            <h2 class="text-xs font-semibold text-ink-primary">{{ t('catalog.documents.listTitle') }}</h2>
            <span class="gs-tabular text-xs text-ink-muted">
              {{ t(documentsHasMore && documentsQuery.data.value?.page?.total == null ? 'catalog.documents.loadedCount' : 'catalog.documents.totalCount',
                { count: documentsQuery.data.value?.page?.total ?? allDocuments.length }) }}
            </span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <UiButton variant="outline" size="xs" data-gs="catalog-review-btn" @click="openReview()">
              <ShieldCheck class="size-3.5" aria-hidden="true" />
              {{ t('catalog.tabs.claims') }}
            </UiButton>
          </div>
        </div>

        <!-- Storage Quota + Upload Strip + Search Hits -->
        <div class="space-y-3 border-b border-border-subtle bg-canvas px-5 py-3.5">
          <details
            v-if="viewingLibrary && quotaSummary"
            class="group rounded-lg border border-border-subtle bg-surface-subtle/35 px-3.5 py-2 text-xs"
            data-gs="catalog-quota-bar"
          >
            <summary class="flex cursor-pointer flex-wrap items-center gap-2 text-ink-secondary focus-visible:outline-2 focus-visible:outline-focus-ring">
              <HardDrive class="size-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
              <span class="font-medium text-ink-primary">{{ t('catalog.quota.title') }}</span>
              <span class="gs-tabular">{{ t('catalog.quota.peakUsage', { percent: quotaSummary.peakPercent }) }}</span>
              <ChevronRight class="ml-auto size-3.5 transition-transform group-open:rotate-90" aria-hidden="true" />
              <span
                v-if="quotaSummary.alertLevel !== 'ok'"
                role="status"
                class="mt-1 flex w-full items-start gap-2 rounded-sm p-2 leading-relaxed"
                :data-gs="quotaSummary.alertLevel === 'critical' ? 'catalog-quota-critical' : 'catalog-quota-warning'"
                :class="quotaSummary.alertLevel === 'critical' ? 'bg-cinnabar-bg text-cinnabar-ink' : 'bg-brass-bg text-brass-ink'"
              >
                <AlertTriangle class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                {{ t(quotaSummary.alertLevel === 'critical' ? 'catalog.quota.criticalBanner' : 'catalog.quota.warningBanner', { percent: quotaSummary.peakPercent }) }}
              </span>
            </summary>
            <div class="mt-3 grid gap-4 border-t border-border-subtle pt-3 lg:grid-cols-3">
              <div v-for="row in quotaRows" :key="row.name" class="space-y-1.5">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="text-ink-secondary">{{ row.name }}</span>
                  <span class="gs-tabular font-medium text-ink-primary">{{ row.usage }}</span>
                </div>
                <div class="h-1 overflow-hidden rounded-full bg-surface-subtle">
                  <div
                    class="h-full rounded-full"
                    :style="{ width: row.percent + '%' }"
                    :class="row.percent >= 95 ? 'bg-cinnabar-accent' : row.percent >= 80 ? 'bg-brass-metal' : 'bg-brand-vivid'"
                  />
                </div>
              </div>
            </div>
          </details>
          <p v-else-if="viewingLibrary && storageQuotaQuery.isError.value" role="alert" class="text-xs text-ink-secondary">
            {{ t('catalog.quota.loadFailed') }}
            <UiButton variant="ghost" size="xs" @click="storageQuotaQuery.refetch()">{{ t('common.retry') }}</UiButton>
          </p>

          <CatalogUploadPanel
            ref="uploadPanel"
            v-if="activeCompanyId && hasCompany"
            :key="activeCompanyId"
            :company-id="activeCompanyId"
            :can-upload="canUploadDocuments"
            :quota-critical="quotaSummary?.alertLevel === 'critical'"
            @selected="activeTab = 'documents'"
          />

          <!-- 检索命中段落 -->
          <div v-if="viewingLibrary && submittedSearch" class="space-y-2.5 pt-1" data-gs="catalog-search-results">
            <div v-if="searchQuery.isSuccess.value" class="flex items-center justify-between text-xs">
              <span class="font-semibold text-ink-primary">
                {{ t('catalog.documents.searchResultsTitle', { count: searchQuery.data.value?.length ?? 0 }) }}
              </span>
              <UiButton type="button" variant="ghost" size="xs" @click="handleClearSearch">
                {{ t('catalog.documents.clearSearchBtn') }}
              </UiButton>
            </div>

            <div v-if="searchQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
              {{ t('catalog.documents.searchFailed') }}
              <UiButton variant="outline" size="xs" @click="searchQuery.refetch()">{{ t('common.retry') }}</UiButton>
            </div>
            <div
              v-else-if="!searchQuery.isFetching.value && (searchQuery.data.value?.length ?? 0) === 0"
              class="rounded-xl border border-dashed border-border-default bg-surface-subtle/40 px-4 py-5 text-center text-xs text-ink-muted"
            >
              {{ t('catalog.documents.searchEmpty', { query: submittedSearch }) }}
            </div>
            <div v-else class="grid grid-cols-1 gap-2 lg:grid-cols-2">
              <article
                v-for="hit in searchQuery.data.value"
                :key="`${hit.documentId}-${hit.seq}`"
                class="rounded-xl border border-border-subtle bg-surface p-3.5 space-y-2 transition-colors hover:border-border-default"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span class="truncate text-xs font-semibold text-ink-primary">{{ hit.filename }}</span>
                    <span class="gs-evidence-tag">
                      {{ t('catalog.documents.searchChunkLabel', { seq: hit.seq }) }}
                    </span>
                    <span v-if="Number.isFinite(hit.score)" class="gs-triad-slate">
                      {{ t('catalog.documents.searchScore', { score: hit.score.toFixed(2) }) }}
                    </span>
                  </div>
                  <UiButton variant="outline" size="xs" @click="openDocumentPreview(hit.documentId)">
                    <Eye class="size-3.5" aria-hidden="true" />
                    {{ t('catalog.documents.searchOpenDoc') }}
                  </UiButton>
                </div>
                <p class="line-clamp-3 text-xs leading-relaxed text-ink-secondary">
                  {{ hit.text }}
                </p>
              </article>
            </div>
          </div>
        </div>

        <!-- 画册资料清单 -->
        <section v-if="viewingLibrary" class="flex min-h-0 min-w-0 flex-1 flex-col" data-gs="catalog-documents-list">
          <div v-if="documentsQuery.isPending.value" class="space-y-2 p-5">
            <div class="h-14 animate-pulse rounded-lg bg-surface-subtle" />
            <div class="h-14 animate-pulse rounded-lg bg-surface-subtle" />
            <p class="pt-2 text-center text-xs text-ink-muted">
              {{ t('catalog.documents.loadingList') }}
            </p>
          </div>

          <div v-else-if="documentsQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-3 px-5 py-6 text-sm text-ink-secondary">
            {{ t('catalog.documents.loadFailed') }}
            <UiButton variant="outline" size="sm" @click="documentsQuery.refetch()">{{ t('common.retry') }}</UiButton>
          </div>

          <div
            v-else-if="allDocuments.length === 0"
            class="mx-auto flex max-w-md flex-col items-center justify-center gap-3 px-6 py-16 text-center"
            data-gs="catalog-documents-empty"
          >
            <VisualPrismArt variant="compass" class="h-32 w-32" />
            <div class="space-y-1">
              <p class="font-display text-base font-semibold text-ink-primary">
                {{ t('catalog.documents.emptyTitle') }}
              </p>
              <p class="text-xs leading-relaxed text-ink-secondary">
                {{ t('catalog.documents.emptyDesc') }}
              </p>
            </div>
            <UiButton v-if="canUploadDocuments" variant="primary" size="sm" class="mt-1" @click="triggerDocumentUpload">
              <FileUp class="size-4" aria-hidden="true" />
              {{ t('catalog.upload.pickFileBtn') }}
            </UiButton>
          </div>

          <CatalogSplitView
            v-else
            v-model="selectedDocumentId"
            :rows="documentRows"
            :label="t('catalog.tabs.documents')"
            row-hook="catalog-document-row"
          >
            <template #listHeader>
              <div class="hidden grid-cols-[minmax(0,1.5fr)_minmax(0,0.8fr)_1rem] items-center gap-3 border-b border-border-subtle bg-surface-subtle/45 px-5 py-2 text-[11px] font-medium text-ink-muted sm:grid">
                <span>{{ t('catalog.documents.colFile') }}</span>
                <span>{{ t('catalog.documents.colProgress') }}</span>
                <span />
              </div>
            </template>

            <template #row="{ row }">
              <div class="grid min-w-0 flex-1 grid-cols-1 items-center gap-2 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,0.8fr)] sm:gap-3">
                <div class="flex min-w-0 items-center gap-3">
                  <FileTypeIcon :name="row.icon" class="shrink-0" />
                  <span class="min-w-0 flex-1">
                    <span class="line-clamp-2 text-[13.5px] font-semibold text-ink-primary group-hover:text-brand-primary">
                      {{ row.doc.filename }}
                    </span>
                    <span class="mt-1 flex flex-wrap items-center gap-1.5">
                      <UiBadge :tone="row.badge.tone" dot>{{ row.badge.label }}</UiBadge>
                    </span>
                    <progress
                      v-if="row.pages.total > 0 && row.badge.tone === 'warning'"
                      class="mt-2 block h-1 w-full accent-brass-metal"
                      :aria-label="t('catalog.documents.statusProcessing')"
                      :value="row.pages.completed"
                      :max="row.pages.total"
                    />
                  </span>
                </div>
                <span class="gs-tabular text-xs text-ink-secondary">
                  {{ row.size }}
                  <span v-if="row.pageLabel !== '—'"> · {{ row.pageLabel }}</span>
                </span>
              </div>
            </template>

            <template #after>
              <div v-if="documentsHasMore" class="flex justify-center border-t border-border-subtle py-3">
                <UiButton variant="outline" size="xs" :loading="loadingMoreDocs" @click="handleLoadMoreDocuments">
                  {{ t('catalog.documents.loadMoreBtn') }}
                </UiButton>
              </div>
            </template>

            <template #detail="{ row }">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <UiBadge :tone="row.badge.tone" dot>{{ row.badge.label }}</UiBadge>
                <UiButton variant="outline" size="xs" data-gs="catalog-doc-preview-btn" @click="openDocumentPreview(row.id, row.doc)">
                  <Eye class="size-3.5" aria-hidden="true" />
                  {{ t('catalog.documents.previewBtn') }}
                </UiButton>
              </div>
              <h3 class="mt-3 font-display text-xl font-semibold text-ink-primary">{{ row.doc.filename }}</h3>
              <p class="gs-tabular mt-1.5 text-xs leading-relaxed text-ink-muted">
                {{ row.size }}<span v-if="row.pageLabel !== '—'"> · {{ row.pageLabel }}</span>
                <span v-if="row.doc.createdAt"> · {{ t('catalog.documents.colCreatedAt') }} {{ row.created }}</span>
              </p>
              <button
                v-if="row.firstPage"
                :key="row.id"
                type="button"
                class="mt-4 block w-full cursor-pointer rounded-xl border border-border-subtle bg-surface-subtle/40 p-3 transition-colors hover:border-border-default hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-focus-ring"
                @click="openDocumentPreview(row.id, row.doc, row.firstPage)"
              >
                <img
                  :src="catalogApi.getSellerDocumentPageImageUrl(row.id, row.firstPage)"
                  decoding="async"
                  loading="lazy"
                  :alt="t('catalog.previewDrawer.pagePreviewAlt', { filename: row.doc.filename, page: row.firstPage })"
                  class="mx-auto max-h-72 w-full object-contain"
                  @error="($event.target as HTMLImageElement).parentElement?.setAttribute('hidden', '')"
                />
              </button>
              <div v-if="materialsByDocument.get(row.id)?.length" class="mt-5 border-t border-border-subtle pt-4">
                <h4 class="mb-2.5 text-xs font-semibold text-ink-primary">{{ t('catalog.products.approved') }}</h4>
                <button
                  v-for="material in materialsByDocument.get(row.id)"
                  :key="material.id"
                  type="button"
                  class="flex w-full cursor-pointer items-center justify-between gap-3 border-b border-border-subtle py-3 text-left text-xs transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-focus-ring"
                  @click="openDocumentPreview(row.id, row.doc, material.source?.page)"
                >
                  <span class="min-w-0">
                    <span class="line-clamp-3 leading-relaxed whitespace-pre-line text-ink-primary">{{ material.statement }}</span>
                    <span v-if="material.source?.page" class="gs-evidence-tag mt-1.5">
                      {{ t('catalog.products.page', { page: material.source.page }) }}
                    </span>
                  </span>
                  <ChevronRight class="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
                </button>
              </div>
              <p v-else-if="claimsQuery.isError.value" role="alert" class="mt-4 text-xs text-ink-secondary">
                {{ t('catalog.products.approvedFailed') }}
                <UiButton variant="ghost" size="xs" @click="claimsQuery.refetch()">{{ t('common.retry') }}</UiButton>
              </p>
              <div v-if="isAdmin" class="mt-5 flex flex-wrap items-center gap-2 border-t border-border-subtle pt-4">
                <UiButton
                  variant="outline"
                  size="xs"
                  :disabled="retryDocMutation.isPending.value"
                  data-gs="catalog-doc-retry-btn"
                  @click="retryDocMutation.mutate(row.doc)"
                >
                  <RotateCcw class="size-3.5" aria-hidden="true" />
                  {{ t('catalog.documents.retryBtn') }}
                </UiButton>
                <UiButton
                  variant="ghost"
                  size="xs"
                  class="text-cinnabar-ink hover:bg-cinnabar-bg"
                  data-gs="catalog-doc-delete-btn"
                  @click="requestDeleteDocument(row.doc)"
                >
                  <Trash2 class="size-3.5" aria-hidden="true" />
                  {{ t('catalog.documents.deleteBtn') }}
                </UiButton>
              </div>
            </template>
          </CatalogSplitView>
        </section>
      </div>

      <!-- Tab 3: 公司资料 -->
      <div v-if="activeTab === 'profile'" class="flex min-h-0 min-w-0 flex-1 flex-col" data-gs="catalog-tab-profile">
        <!-- 44px Completeness & Action Strip -->
        <div
          v-if="companyQuery.isSuccess.value"
          class="flex min-h-[44px] flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-canvas px-5 py-1.5"
        >
          <div class="flex flex-wrap items-center gap-2">
            <UiBadge v-if="companyQuery.data.value?.status === 'CONFIRMED'" tone="success" dot>
              {{ t('catalog.status.confirmed') }}
            </UiBadge>
            <UiBadge v-else-if="companyQuery.data.value?.status" tone="warning" dot>
              {{ t('catalog.status.draft') }}
            </UiBadge>
            <span class="text-xs text-ink-muted">{{ t('catalog.profile.basicCardSubtitle') }}</span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <UiButton variant="outline" size="xs" @click="openReview()">
              {{ t('catalog.tabs.claims') }}
            </UiButton>
            <template v-if="isAdmin">
              <UiButton
                variant="outline"
                size="xs"
                :loading="recomputeUnderstandingMutation.isPending.value"
                data-gs="catalog-recompute-btn"
                @click="recomputeUnderstandingMutation.mutate()"
              >
                <RefreshCw class="size-3.5" aria-hidden="true" />
                {{
                  recomputeUnderstandingMutation.isPending.value
                    ? t('catalog.profile.recomputing')
                    : t('catalog.profile.recomputeBtn')
                }}
              </UiButton>
              <UiButton
                v-if="companyQuery.data.value?.status !== 'CONFIRMED'"
                variant="emerald"
                size="xs"
                :loading="confirmCompanyMutation.isPending.value"
                data-gs="catalog-confirm-company-btn"
                @click="confirmCompanyMutation.mutate()"
              >
                <ShieldCheck class="size-3.5" aria-hidden="true" />
                {{
                  confirmCompanyMutation.isPending.value
                    ? t('catalog.profile.confirmingProfile')
                    : t('catalog.profile.confirmProfileBtn')
                }}
              </UiButton>
            </template>
          </div>
        </div>

        <div class="mx-auto w-full max-w-[1160px] space-y-6 px-5 py-6 sm:px-8">
          <div v-if="companyQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-3 py-5 text-sm text-ink-secondary">
            {{ t('catalog.profile.loadFailed') }}
            <UiButton variant="outline" size="sm" @click="companyQuery.refetch()">{{ t('common.retry') }}</UiButton>
          </div>
          <div v-else-if="companyQuery.isPending.value" role="status" class="py-10 text-center text-sm text-ink-secondary">
            {{ t('catalog.status.loadingWorkspace') }}
          </div>
          <template v-else>
            <!-- 完整度指标横条 -->
            <section class="rounded-xl border border-border-subtle bg-surface p-5 space-y-4" data-gs="catalog-completeness-strip">
              <div class="flex items-center gap-2.5">
                <IridescentBadge variant="mint" icon="shield" :size="32" />
                <h2 class="text-xs font-semibold text-ink-primary">
                  {{ t('catalog.profile.completenessTitle') }}
                </h2>
              </div>

              <div v-if="completenessQuery.isError.value" role="alert" class="text-xs text-ink-secondary">
                {{ t('catalog.profile.statsFailed') }}
                <UiButton variant="ghost" size="xs" @click="completenessQuery.refetch()">{{ t('common.retry') }}</UiButton>
              </div>
              <dl v-else class="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <div class="rounded-lg border border-border-subtle bg-surface-subtle/35 px-3.5 py-2.5">
                  <dt class="text-[11px] font-medium text-ink-muted">{{ t('catalog.profile.metricApprovedClaims') }}</dt>
                  <dd class="gs-tabular mt-1 font-display text-xl font-semibold text-pine-ink">
                    {{ completenessQuery.data.value?.approvedClaims ?? '—' }}
                  </dd>
                </div>
                <div class="rounded-lg border border-border-subtle bg-surface-subtle/35 px-3.5 py-2.5">
                  <dt class="text-[11px] font-medium text-ink-muted">{{ t('catalog.profile.metricPendingClaims') }}</dt>
                  <dd class="gs-tabular mt-1 font-display text-xl font-semibold text-brass-ink">
                    {{ completenessQuery.data.value?.pendingClaims ?? '—' }}
                  </dd>
                </div>
                <div class="rounded-lg border border-border-subtle bg-surface-subtle/35 px-3.5 py-2.5">
                  <dt class="text-[11px] font-medium text-ink-muted">{{ t('catalog.profile.metricOfferings') }}</dt>
                  <dd class="gs-tabular mt-1 font-display text-xl font-semibold text-ink-primary">
                    {{ completenessQuery.data.value?.offerings ?? offeringsQuery.data.value?.length ?? '—' }}
                  </dd>
                </div>
                <div class="rounded-lg border border-border-subtle bg-surface-subtle/35 px-3.5 py-2.5">
                  <dt class="text-[11px] font-medium text-ink-muted">{{ t('catalog.profile.metricConflicts') }}</dt>
                  <dd
                    :class="[
                      'gs-tabular mt-1 font-display text-xl font-semibold',
                      (completenessQuery.data.value?.conflictsOpen ?? 0) > 0
                        ? 'text-cinnabar-ink'
                        : 'text-ink-primary',
                    ]"
                  >
                    {{ completenessQuery.data.value?.conflictsOpen ?? '—' }}
                  </dd>
                </div>
              </dl>
            </section>

            <div class="grid min-w-0 items-start gap-6 lg:grid-cols-2">
              <section
                class="min-w-0 rounded-xl border border-border-subtle bg-surface p-6 space-y-5"
                :data-gs="isAdmin ? 'catalog-profile-overview' : 'catalog-profile-member-readonly'"
              >
                <div class="space-y-1.5">
                  <h2 class="font-display text-[22px] leading-snug font-semibold text-ink-primary">
                    {{ companyQuery.data.value?.name || t('catalog.profile.basicCardTitle') }}
                  </h2>
                  <p v-if="companyQuery.data.value?.industry" class="text-sm text-ink-secondary">
                    {{ companyQuery.data.value.industry }}
                  </p>
                </div>
                <p v-if="companyQuery.data.value?.summary" class="text-sm leading-7 whitespace-pre-line text-ink-primary">
                  {{ companyQuery.data.value.summary }}
                </p>
                <dl class="space-y-3.5 border-t border-border-subtle pt-4 text-sm">
                  <div v-if="companyQuery.data.value?.website">
                    <dt class="mb-0.5 text-xs text-ink-muted">{{ t('catalog.dayZero.websiteLabel') }}</dt>
                    <dd>
                      <a
                        v-if="safeExternalHref(companyQuery.data.value.website)"
                        :href="safeExternalHref(companyQuery.data.value.website)"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-brand-primary hover:underline"
                      >
                        {{ companyQuery.data.value.website }}
                        <ExternalLink class="inline size-3.5" aria-hidden="true" />
                      </a>
                      <span v-else>{{ companyQuery.data.value.website }}</span>
                    </dd>
                  </div>
                  <div v-if="companyQuery.data.value?.businessEmail">
                    <dt class="mb-0.5 text-xs text-ink-muted">{{ t('catalog.dayZero.businessEmailLabel') }}</dt>
                    <dd>{{ companyQuery.data.value.businessEmail }}</dd>
                  </div>
                  <div v-if="companyQuery.data.value?.targetMarkets?.length">
                    <dt class="mb-1 text-xs text-ink-muted">{{ t('catalog.profile.markets') }}</dt>
                    <dd class="flex flex-wrap gap-1.5">
                      <span v-for="m in companyQuery.data.value.targetMarkets" :key="m" class="gs-triad-slate">
                        {{ m }}
                      </span>
                    </dd>
                  </div>
                </dl>
                <div class="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-4">
                  <UiButton variant="outline" size="sm" @click="activeTab = 'products'">
                    {{ t('catalog.profile.viewProducts') }}
                    <ChevronRight class="size-4" aria-hidden="true" />
                  </UiButton>
                  <UiButton v-if="canEditProducts" variant="ghost" size="sm" data-gs="catalog-edit-products-btn" @click="startEditProducts">
                    <Pencil class="size-3.5" aria-hidden="true" />
                    {{ t('catalog.profile.editProductsBtn') }}
                  </UiButton>
                </div>
              </section>

              <section class="min-w-0 rounded-xl border border-border-subtle bg-surface p-6 space-y-4">
                <h3 v-if="isAdmin" class="font-display text-base font-semibold text-ink-primary">
                  {{ t('catalog.profile.editTitle') }}
                </h3>
                <!-- Admin 编辑表单 -->
                <form
                  v-if="isAdmin"
                  class="space-y-4"
                  data-gs="catalog-profile-admin-form"
                  @submit.prevent="updateCompanyMutation.mutate()"
                >
                  <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div class="space-y-1.5">
                      <label class="block text-xs font-medium text-ink-secondary" for="profile-name">
                        {{ t('catalog.dayZero.companyNameLabel') }}
                      </label>
                      <UiInput id="profile-name" v-model="profileForm.name" />
                    </div>
                    <div class="space-y-1.5">
                      <label class="block text-xs font-medium text-ink-secondary" for="profile-website">
                        {{ t('catalog.dayZero.websiteLabel') }}
                      </label>
                      <UiInput id="profile-website" v-model="profileForm.website" type="url" />
                    </div>
                    <div class="space-y-1.5">
                      <label class="block text-xs font-medium text-ink-secondary" for="profile-industry">
                        {{ t('catalog.dayZero.industryLabel') }}
                      </label>
                      <UiInput id="profile-industry" v-model="profileForm.industry" />
                    </div>
                    <div class="space-y-1.5">
                      <label class="block text-xs font-medium text-ink-secondary" for="profile-email">
                        {{ t('catalog.dayZero.businessEmailLabel') }}
                      </label>
                      <UiInput id="profile-email" v-model="profileForm.businessEmail" type="email" />
                    </div>
                  </div>

                  <div class="space-y-1.5">
                    <label class="block text-xs font-medium text-ink-secondary" for="profile-markets">
                      {{ t('catalog.dayZero.targetMarketsLabel') }}
                    </label>
                    <UiInput id="profile-markets" v-model="profileForm.targetMarketsText" />
                  </div>

                  <UiButton
                    type="submit"
                    variant="primary"
                    size="sm"
                    :loading="updateCompanyMutation.isPending.value"
                    data-gs="catalog-profile-save-btn"
                  >
                    {{
                      updateCompanyMutation.isPending.value
                        ? t('catalog.profile.savingProfile')
                        : t('catalog.profile.saveProfileBtn')
                    }}
                  </UiButton>
                </form>

                <template v-else>
                  <div class="space-y-1">
                    <h3 class="font-display text-base font-semibold text-ink-primary">
                      {{ t('catalog.profile.memberSuggestionTitle') }}
                    </h3>
                    <p class="text-xs leading-relaxed text-ink-secondary">
                      {{ t('catalog.profile.memberSuggestionDesc') }}
                    </p>
                  </div>

                  <form
                    class="space-y-3"
                    data-gs="catalog-profile-member-suggest-form"
                    @submit.prevent="submitProfileSuggestionMutation.mutate()"
                  >
                    <UiInput
                      v-model="memberProfileSuggestionForm.website"
                      type="url"
                      :aria-label="t('catalog.dayZero.websiteLabel')"
                      :placeholder="t('catalog.dayZero.websitePlaceholder')"
                    />
                    <UiInput
                      v-model="memberProfileSuggestionForm.industry"
                      :aria-label="t('catalog.dayZero.industryLabel')"
                      :placeholder="t('catalog.dayZero.industryPlaceholder')"
                    />
                    <UiInput
                      v-model="memberProfileSuggestionForm.businessEmail"
                      type="email"
                      :aria-label="t('catalog.dayZero.businessEmailLabel')"
                      :placeholder="t('catalog.dayZero.businessEmailPlaceholder')"
                    />
                    <UiInput
                      v-model="memberProfileSuggestionForm.targetMarketsText"
                      :aria-label="t('catalog.dayZero.targetMarketsLabel')"
                      :placeholder="t('catalog.dayZero.targetMarketsPlaceholder')"
                    />
                    <UiButton
                      type="submit"
                      variant="primary"
                      size="sm"
                      :loading="submitProfileSuggestionMutation.isPending.value"
                      data-gs="catalog-profile-member-suggest-btn"
                    >
                      <Send class="size-3.5" aria-hidden="true" />
                      {{ t('catalog.profile.submitProfileSuggestionBtn') }}
                    </UiButton>
                  </form>
                </template>
              </section>
            </div>
          </template>
        </div>
      </div>

      <!-- ==================================================================== -->
      <!-- 卖点核对、冲突和成员建议                                              -->
      <!-- ==================================================================== -->
      <div v-if="activeTab === 'claims'" class="flex min-h-0 flex-1 flex-col" data-gs="catalog-tab-claims">
        <!-- 44px Sub-bar -->
        <div class="flex min-h-[44px] flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-canvas px-5 py-1.5">
          <div class="flex flex-wrap items-center gap-2">
            <UiButton variant="ghost" size="xs" data-gs="catalog-review-back" @click="activeTab = 'documents'">
              <ChevronLeft class="size-3.5" aria-hidden="true" />
              {{ t('catalog.products.back', { label: t('catalog.tabs.documents') }) }}
            </UiButton>
            <span aria-hidden="true" class="h-3.5 w-px bg-border-subtle" />
            <UiSelect
              v-model="claimStatusFilter"
              :options="claimStatusOptions"
              :aria-label="t('catalog.claims.filterLabel')"
              data-gs="catalog-claims-filter"
            />
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <UiButton
              variant="outline"
              size="xs"
              :loading="synthesizeClaimsMutation.isPending.value"
              data-gs="catalog-claims-synthesize-btn"
              @click="synthesizeClaimsMutation.mutate()"
            >
              <GainIcon name="aiSpark" :size="14" class="text-brand-vivid" />
              {{
                synthesizeClaimsMutation.isPending.value
                  ? t('catalog.claims.synthesizing')
                  : t('catalog.claims.synthesizeBtn')
              }}
            </UiButton>
            <UiButton
              variant="primary"
              size="xs"
              data-gs="catalog-claims-create-btn"
              @click="createClaimDialogOpen = true"
            >
              <Plus class="size-3.5" aria-hidden="true" />
              {{ t('catalog.claims.createBtn') }}
            </UiButton>
          </div>
        </div>

        <div class="mx-auto w-full max-w-[1160px] space-y-6 px-5 py-6 sm:px-8">
          <section class="min-w-0 space-y-4">
            <div class="space-y-0.5">
              <h2 class="font-display text-lg font-semibold text-ink-primary">
                {{ t('catalog.claims.toolbarTitle') }}
              </h2>
              <p class="text-xs text-ink-secondary">
                {{ t('catalog.claims.toolbarSubtitle') }}
              </p>
            </div>

            <!-- 业务事实清单 -->
            <div v-if="claimsQuery.isPending.value" class="space-y-2 border-t border-border-subtle pt-4">
              <div class="h-16 animate-pulse rounded-xl bg-surface-subtle" />
              <div class="h-16 animate-pulse rounded-xl bg-surface-subtle" />
            </div>

            <div v-else-if="claimsQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-2 py-5 text-sm text-ink-secondary">
              {{ t('catalog.claims.loadFailed') }}
              <UiButton variant="outline" size="sm" @click="claimsQuery.refetch()">{{ t('common.retry') }}</UiButton>
            </div>

            <div
              v-else-if="reviewRows.length === 0"
              class="rounded-xl border border-dashed border-border-default bg-surface-subtle/35 px-6 py-10 text-center space-y-1.5"
              data-gs="catalog-claims-empty"
            >
              <p class="text-sm font-semibold text-ink-primary">{{ t('catalog.claims.emptyTitle') }}</p>
              <p class="mx-auto max-w-md text-xs text-ink-secondary">{{ t('catalog.claims.emptyDesc') }}</p>
            </div>

            <div v-else class="divide-y divide-border-subtle rounded-xl border border-border-subtle bg-surface">
              <article
                v-for="{ claim, source, badge } in reviewRows"
                :key="claim.id"
                class="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-start sm:justify-between"
                data-gs="catalog-claim-row"
              >
                <div class="min-w-0 flex-1 space-y-2">
                  <div class="flex flex-wrap items-center gap-2">
                    <UiBadge :tone="badge.tone" dot>
                      {{ badge.label }}
                    </UiBadge>
                    <span class="gs-triad-slate">{{ formatClaimType(claim.type) }}</span>

                    <button
                      v-if="source"
                      type="button"
                      class="gs-evidence-tag cursor-pointer hover:underline"
                      data-gs="catalog-claim-evidence-tag"
                      @click="openDocumentPreview(source.documentId, null, source.page)"
                    >
                      {{ source.page ? t('catalog.claims.evidencePageTag', { page: source.page }) : t('catalog.products.openManual') }}
                    </button>
                    <span v-else-if="claim.documentSource" class="text-xs text-ink-muted">{{ t('catalog.claims.sourceUnavailable') }}</span>
                  </div>

                <p v-if="!claim.documentSource || source" class="text-sm leading-relaxed whitespace-pre-line text-ink-primary">
                  {{ claim.statement || '—' }}
                </p>

                <p
                  v-if="(!claim.documentSource || source) && claim.evidence?.[0]?.snippet"
                  class="text-xs leading-relaxed text-ink-muted"
                >
                  {{ claim.evidence[0].snippet }}
                </p>
              </div>

              <!-- Admin 专属审核操作（Member 彻底隐藏） -->
              <div v-if="isAdmin" class="flex shrink-0 flex-wrap items-center gap-1.5">
                <UiButton
                  v-if="claim.status !== 'APPROVED' && (!claim.documentSource || source)"
                  variant="emerald"
                  size="xs"
                  :disabled="claimActionMutation.isPending.value"
                  data-gs="catalog-claim-approve-btn"
                  @click="claimActionMutation.mutate({ action: 'approve', claim })"
                >
                  <Check class="size-3.5" aria-hidden="true" />
                  {{ t('catalog.claims.approveBtn') }}
                </UiButton>
                <UiButton
                  v-if="claim.status !== 'APPROVED' && claim.status !== 'REVOKED'"
                  variant="outline"
                  size="xs"
                  class="border-cinnabar-border text-cinnabar-ink hover:bg-cinnabar-bg"
                  :disabled="claimActionMutation.isPending.value"
                  data-gs="catalog-claim-reject-btn"
                  @click="claimActionMutation.mutate({ action: 'reject', claim })"
                >
                  <X class="size-3.5" aria-hidden="true" />
                  {{ t('catalog.claims.rejectBtn') }}
                </UiButton>
                <UiButton
                  v-if="claim.status === 'APPROVED'"
                  variant="ghost"
                  size="xs"
                  class="text-cinnabar-ink hover:bg-cinnabar-bg"
                  :disabled="claimActionMutation.isPending.value"
                  data-gs="catalog-claim-revoke-btn"
                  @click="claimActionMutation.mutate({ action: 'revoke', claim })"
                >
                  {{ t('catalog.claims.revokeBtn') }}
                </UiButton>
              </div>
            </article>
          </div>
        </section>

        <!-- Admin 专属：信息冲突裁决 + 成员档案建议审批 -->
        <div v-if="isAdmin" class="grid grid-cols-1 gap-6 lg:grid-cols-12" data-gs="catalog-admin-governance">
          <!-- 冲突裁决 -->
          <section class="min-w-0 space-y-4 border-t border-border-subtle pt-5 lg:col-span-7">
            <div class="flex items-start justify-between gap-2">
              <div class="space-y-1">
                <div class="flex items-center gap-2">
                  <Scale class="size-4 text-brand-vivid" aria-hidden="true" />
                  <h3 class="font-display text-sm font-semibold text-ink-primary">
                    {{ t('catalog.claims.conflictsTitle') }}
                  </h3>
                </div>
                <p class="text-xs text-ink-secondary">{{ t('catalog.claims.conflictsSubtitle') }}</p>
              </div>
              <span v-if="conflictsQuery.isSuccess.value" class="gs-triad-amber">
                {{ conflictsQuery.data.value?.length ?? 0 }}
              </span>
            </div>

            <div v-if="conflictsQuery.isPending.value" role="status" class="h-12 animate-pulse rounded-sm bg-surface-subtle" />
            <div v-else-if="conflictsQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-2 text-sm text-ink-secondary">
              {{ t('catalog.claims.loadFailed') }}
              <UiButton variant="outline" size="sm" @click="conflictsQuery.refetch()">{{ t('common.retry') }}</UiButton>
            </div>
            <div
              v-else-if="(conflictsQuery.data.value?.length ?? 0) === 0"
              class="rounded-xl border border-dashed border-border-default bg-shell/60 px-4 py-8 text-center text-xs text-ink-muted"
            >
              {{ t('catalog.claims.conflictsEmpty') }}
            </div>

            <div v-else class="space-y-3">
              <article
                v-for="conflict in conflictsQuery.data.value"
                :key="conflict.id"
                class="border-b border-border-subtle py-4"
                data-gs="catalog-conflict-card"
              >
                <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div class="flex min-w-0 flex-col items-start gap-3 rounded-md border border-border-default bg-surface p-4">
                    <span class="text-xs font-medium text-ink-muted">{{ t('catalog.claims.conflictSideA') }}</span>
                    <p class="flex-1 break-words text-sm leading-relaxed text-ink-primary">
                      {{ conflict.claimA?.statement || '—' }}
                    </p>
                    <UiButton
                      variant="outline"
                      size="xs"
                      :disabled="resolveConflictMutation.isPending.value"
                      @click="resolveConflictMutation.mutate({ conflictId: conflict.id, keep: 'a' })"
                    >
                      {{ t('catalog.claims.keepABtn') }}
                    </UiButton>
                  </div>

                  <div class="flex min-w-0 flex-col items-start gap-3 rounded-md border border-border-default bg-surface p-4">
                    <span class="text-xs font-medium text-ink-muted">{{ t('catalog.claims.conflictSideB') }}</span>
                    <p class="flex-1 break-words text-sm leading-relaxed text-ink-primary">
                      {{ conflict.claimB?.statement || '—' }}
                    </p>
                    <UiButton
                      variant="outline"
                      size="xs"
                      :disabled="resolveConflictMutation.isPending.value"
                      @click="resolveConflictMutation.mutate({ conflictId: conflict.id, keep: 'b' })"
                    >
                      {{ t('catalog.claims.keepBBtn') }}
                    </UiButton>
                  </div>
                </div>
              </article>
            </div>
          </section>

          <!-- 成员档案建议审批 -->
          <section class="min-w-0 space-y-4 border-t border-border-subtle pt-5 lg:col-span-5">
            <div class="flex items-start justify-between gap-2">
              <div class="space-y-1">
                <h3 class="font-display text-sm font-semibold text-ink-primary">
                  {{ t('catalog.claims.suggestionsTitle') }}
                </h3>
                <p class="text-xs text-ink-secondary">{{ t('catalog.claims.suggestionsSubtitle') }}</p>
              </div>
              <span v-if="profileSuggestionsQuery.isSuccess.value" class="gs-triad-slate">
                {{ pendingProfileSuggestions.length }}
              </span>
            </div>

            <div v-if="profileSuggestionsQuery.isPending.value" role="status" class="h-12 animate-pulse rounded-sm bg-surface-subtle" />
            <div v-else-if="profileSuggestionsQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-2 text-sm text-ink-secondary">
              {{ t('catalog.claims.loadFailed') }}
              <UiButton variant="outline" size="sm" @click="profileSuggestionsQuery.refetch()">{{ t('common.retry') }}</UiButton>
            </div>
            <div
              v-else-if="pendingProfileSuggestions.length === 0"
              class="rounded-xl border border-dashed border-border-default bg-shell/60 px-4 py-8 text-center text-xs text-ink-muted"
            >
              {{ t('catalog.claims.suggestionsEmpty') }}
            </div>

            <div v-else class="space-y-3">
              <article
                v-for="sug in pendingProfileSuggestions"
                :key="sug.id"
                class="rounded-xl border border-border-subtle bg-shell/65 p-3.5 space-y-2.5"
                data-gs="catalog-profile-suggestion-card"
              >
                <div class="space-y-1 text-xs text-ink-primary">
                  <p v-if="sug.patch?.name" class="font-semibold">{{ sug.patch.name }}</p>
                  <p v-if="sug.patch?.website" class="font-mono text-ink-secondary">{{ sug.patch.website }}</p>
                  <p v-if="sug.patch?.industry" class="text-ink-secondary">{{ sug.patch.industry }}</p>
                  <p v-if="sug.patch?.businessEmail" class="font-mono text-ink-secondary">{{ sug.patch.businessEmail }}</p>
                  <p v-if="sug.patch?.targetMarkets?.length" class="text-ink-secondary">
                    {{ sug.patch.targetMarkets.join(', ') }}
                  </p>
                </div>
                <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <span class="gs-tabular font-mono text-[11px] text-ink-muted">
                    {{ formatDateTime(sug.createdAt) }}
                  </span>
                  <div class="flex items-center gap-1.5">
                    <UiButton
                      variant="primary"
                      size="xs"
                      :disabled="reviewProfileSuggestionMutation.isPending.value"
                      @click="
                        reviewProfileSuggestionMutation.mutate({
                          suggestionId: sug.id,
                          decision: 'approve',
                        })
                      "
                    >
                      {{ t('catalog.claims.suggestionApproveBtn') }}
                    </UiButton>
                    <UiButton
                      variant="ghost"
                      size="xs"
                      class="text-cinnabar-ink hover:bg-cinnabar-bg"
                      :disabled="reviewProfileSuggestionMutation.isPending.value"
                      @click="
                        reviewProfileSuggestionMutation.mutate({
                          suggestionId: sug.id,
                          decision: 'reject',
                        })
                      "
                    >
                      {{ t('catalog.claims.suggestionRejectBtn') }}
                    </UiButton>
                  </div>
                </div>
              </article>
            </div>
          </section>
        </div>

        <!-- Member 视图：查看自己提交的建议记录（零 403） -->
        <section
          v-else
          class="min-w-0 space-y-3 border-t border-border-subtle pt-5"
          data-gs="catalog-member-own-suggestions"
        >
          <div class="space-y-1">
            <h3 class="font-display text-sm font-semibold text-ink-primary">
              {{ t('catalog.claims.myProfileSuggestionsTitle') }}
            </h3>
            <p class="text-xs text-ink-secondary">{{ t('catalog.claims.myProfileSuggestionsHint') }}</p>
          </div>

          <div v-if="memberOwnSuggestionsQuery.isPending.value" role="status" class="h-12 animate-pulse rounded-sm bg-surface-subtle" />
          <div v-else-if="memberOwnSuggestionsQuery.isError.value" role="alert" class="flex flex-wrap items-center gap-2 text-sm text-ink-secondary">
            {{ t('catalog.claims.loadFailed') }}
            <UiButton variant="outline" size="sm" @click="memberOwnSuggestionsQuery.refetch()">{{ t('common.retry') }}</UiButton>
          </div>
          <div
            v-else-if="(memberOwnSuggestionsQuery.data.value?.length ?? 0) === 0"
            class="rounded-xl border border-dashed border-border-default bg-shell/60 px-4 py-6 text-center text-xs text-ink-muted"
          >
            {{ t('catalog.dayZero.noSuggestions') }}
          </div>

          <div v-else class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div
              v-for="item in memberOwnSuggestionsQuery.data.value"
              :key="item.id"
              class="rounded-xl border border-border-subtle bg-shell/65 p-3.5 space-y-1.5"
            >
              <div class="flex items-center justify-between gap-2">
                <p class="truncate text-xs font-semibold text-ink-primary">
                  {{ item.payload?.name || item.payload?.website || t('catalog.profile.fieldUnset') }}
                </p>
                <UiBadge :tone="suggestionStatusBadge(item.status).tone" dot>
                  {{ suggestionStatusBadge(item.status).label }}
                </UiBadge>
              </div>
              <p v-if="item.note" class="text-xs text-ink-secondary">{{ item.note }}</p>
              <p class="gs-tabular font-mono text-[11px] text-ink-muted">
                {{ formatDateTime(item.createdAt) }}
              </p>
            </div>
          </div>
        </section>
        </div>
      </div>
    </div>

    <UiDialog v-if="isAdmin && hasCompany" v-model:open="editingProducts"
      :title="t('catalog.profile.editProductsBtn')" :description="t('catalog.profile.productsInputHint')">
      <textarea v-model="productsDraftText" rows="8" :aria-label="t('catalog.profile.editProductsBtn')"
        class="w-full rounded-sm border border-border-control bg-surface px-3.5 py-2.5 text-sm text-ink-primary focus-visible:outline-2 focus-visible:outline-focus-ring"
        data-gs="catalog-products-editor" />
      <details v-if="otherProducts.length" class="mt-3 text-ink-secondary">
        <summary class="cursor-pointer py-1">{{ t('catalog.profile.otherProducts') }}</summary>
        <button v-for="item in otherProducts" :key="item.id" type="button" data-gs="catalog-add-product"
          class="flex w-full cursor-pointer items-center gap-2 border-b border-border-subtle py-2 text-left hover:text-brand-primary focus-visible:outline-2 focus-visible:outline-focus-ring"
          @click="productsDraftText = [productsDraftText.trimEnd(), item.name].filter(Boolean).join('\n')">
          <Plus class="size-4 shrink-0" aria-hidden="true" />
          <span class="[overflow-wrap:anywhere]">{{ item.name }}</span>
        </button>
      </details>
      <template #footer>
        <UiButton variant="ghost" @click="editingProducts = false">{{ t('catalog.profile.cancelEditBtn') }}</UiButton>
        <UiButton :loading="updateProductsMutation.isPending.value" :disabled="!canEditProducts" data-gs="catalog-save-products-btn"
          @click="updateProductsMutation.mutate()">{{ t('catalog.profile.saveProductsBtn') }}</UiButton>
      </template>
    </UiDialog>

    <!-- ====================================================================== -->
    <!-- 画册逐页预览抽屉（基于 UiDrawer）                                     -->
    <!-- ====================================================================== -->
    <DocumentPreviewDrawer
      v-model:open="previewDrawerOpen"
      :document-id="previewDocId"
      :initial-document="previewDocInitial"
      :initial-page="previewInitialPage"
      :is-admin="isAdmin"
      @request-delete="requestDeleteDocument"
      @retried="handleRefreshAll"
    />

    <!-- ====================================================================== -->
    <!-- Admin 删除资料二次确认弹窗（UiDialog）                                  -->
    <!-- ====================================================================== -->
    <UiDialog
      v-model:open="deleteDialogOpen"
      :title="t('catalog.documents.deleteDialogTitle')"
      :description="
        t('catalog.documents.deleteDialogDesc', {
          filename: pendingDeleteDoc?.filename ?? '',
        })
      "
    >
      <template #footer>
        <UiButton variant="ghost" size="sm" @click="deleteDialogOpen = false">
          {{ t('catalog.profile.cancelEditBtn') }}
        </UiButton>
        <UiButton
          variant="danger"
          size="sm"
          :loading="deleteDocMutation.isPending.value"
          data-gs="catalog-confirm-delete-btn"
          @click="pendingDeleteDoc && deleteDocMutation.mutate(pendingDeleteDoc)"
        >
          {{ t('catalog.documents.deleteConfirmBtn') }}
        </UiButton>
      </template>
    </UiDialog>

    <!-- ====================================================================== -->
    <!-- 手动新增业务事实弹窗（UiDialog）                                        -->
    <!-- ====================================================================== -->
    <UiDialog
      v-model:open="createClaimDialogOpen"
      :title="t('catalog.claims.createDialogTitle')"
      :description="t('catalog.claims.createDialogDesc')"
    >
      <form class="space-y-4" @submit.prevent="handleCreateClaimSubmit">
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-ink-secondary">
            {{ t('catalog.claims.typeLabel') }}
          </label>
          <UiSelect
            v-model="createClaimForm.type"
            :options="claimTypeOptions"
            class="w-full"
          />
        </div>

        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-ink-secondary" for="catalog-claim-statement">
            {{ t('catalog.claims.statementLabel') }}
          </label>
          <textarea
            id="catalog-claim-statement"
            v-model="createClaimForm.statement"
            rows="3"
            :placeholder="t('catalog.claims.statementPlaceholder')"
            class="w-full rounded-sm border border-border-default bg-surface px-3.5 py-2.5 text-sm text-ink-primary placeholder:text-ink-muted shadow-warm-sm focus-visible:border-brand-vivid focus-visible:outline-none"
            data-gs="catalog-claim-statement-input"
          />
          <p v-if="createClaimStatementError" class="text-xs text-cinnabar-ink">
            {{ t('catalog.claims.statementRequired') }}
          </p>
        </div>

        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-ink-secondary" for="catalog-claim-evidence">
            {{ t('catalog.claims.evidenceLabel') }}
          </label>
          <UiInput
            id="catalog-claim-evidence"
            v-model="createClaimForm.evidence"
            :placeholder="t('catalog.claims.evidencePlaceholder')"
          />
        </div>
      </form>

      <template #footer>
        <UiButton variant="ghost" size="sm" @click="createClaimDialogOpen = false">
          {{ t('catalog.profile.cancelEditBtn') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :loading="createClaimMutation.isPending.value"
          data-gs="catalog-claim-submit-btn"
          @click="handleCreateClaimSubmit"
        >
          {{ t('catalog.claims.createSubmitBtn') }}
        </UiButton>
      </template>
    </UiDialog>
  </section>
</template>
