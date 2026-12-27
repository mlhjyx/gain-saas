<script setup lang="ts">
import { formatDateTime } from '@/utils/format';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  AlertTriangle,
  Building2,
  Check,
  CheckCircle2,
  Eye,
  FileUp,
  Globe,
  HardDrive,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Scale,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from '@lucide/vue';
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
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
import { atelierMedia } from '@/assets/generated';
import { documentIcon } from './file-type';
import { FileTypeIcon, EmptyCatalogAtelier, GainosOpticalIcon } from '@/assets/brand';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiInput,
  UiSelect,
  UiTabs,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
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
const hasCompany = computed(() => Boolean(activeCompanyId.value));
const isResolvingDayZero = computed(
  () => onboardingStatusQuery.isPending.value && !normalizeCompanyId(sessionStore.companyId),
);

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
// 3. 已建档工作台（3 大核心 Tab：documents / profile / claims）
// ============================================================================

const activeTab = ref<string>('documents');

const tabItems = computed<TabOption[]>(() => [
  { value: 'documents', label: t('catalog.tabs.documents') },
  { value: 'profile', label: t('catalog.tabs.profile') },
  { value: 'claims', label: t('catalog.tabs.claims') },
]);

const companyQuery = useQuery({
  queryKey: computed(() => queryKeys.catalog.company(activeCompanyId.value ?? '__none__')),
  queryFn: ({ signal }) => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.getCompany(cid, signal);
  },
  enabled: computed(() => hasCompany.value),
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
  enabled: computed(() => hasCompany.value),
  staleTime: 30_000,
});

// ── Tab 1: 画册资料库、存储配额、全文检索 ──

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
  enabled: computed(() => hasCompany.value),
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
  enabled: computed(() => hasCompany.value),
  staleTime: 30_000,
});

const quotaSummary = computed(() => {
  const raw = storageQuotaQuery.data.value;
  const companyDocsUsed = allDocuments.value.length;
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
  enabled: computed(() => hasCompany.value && submittedSearch.value.trim().length > 0),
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

// ── Tab 2: 企业档案与产品供给 ──

const offeringsQuery = useQuery({
  queryKey: computed(() => queryKeys.catalog.offerings(activeCompanyId.value ?? '__none__')),
  queryFn: ({ signal }) => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    return catalogApi.listOfferings(cid, signal);
  },
  enabled: computed(() => hasCompany.value && activeTab.value === 'profile'),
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

function startEditProducts() {
  const existingNames = (offeringsQuery.data.value ?? []).map((o) => o.name).filter(Boolean);
  productsDraftText.value = existingNames.join('\n');
  editingProducts.value = true;
}

const updateProductsMutation = useMutation({
  mutationFn: () => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    const list = productsDraftText.value
      .split(/\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return catalogApi.updateCompanyProducts(cid, companyQuery.data.value?.version ?? 1, list);
  },
  onSuccess: async () => {
    toast.success(t('catalog.profile.productsSaveSuccessToast'));
    editingProducts.value = false;
    const cid = activeCompanyId.value;
    if (cid) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.offerings(cid) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.company(cid) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalog.companyCompleteness(cid) }),
      ]);
    }
  },
  onError: (err) => {
    toast.error(err instanceof ApiError ? err.message : t('catalog.profile.productsSaveFailedToast'));
  },
});

// ── Tab 3: 已审事实与冲突治理 ──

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

const claimsQuery = useQuery({
  queryKey: computed(() =>
    queryKeys.catalog.claims(
      activeCompanyId.value ?? '__none__',
      claimStatusFilter.value === 'ALL' ? undefined : claimStatusFilter.value,
    ),
  ),
  queryFn: ({ signal }) => {
    const cid = activeCompanyId.value;
    if (!cid) throw new Error('COMPANY_ID_REQUIRED');
    const status = claimStatusFilter.value === 'ALL' ? undefined : claimStatusFilter.value;
    return catalogApi.listClaims(cid, status, signal);
  },
  enabled: computed(() => hasCompany.value && activeTab.value === 'claims'),
  staleTime: 20_000,
});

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
  if (s.includes('fail')) {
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

function formatDocPages(doc: CatalogDocument): string {
  const { completed, total } = documentPageCounts(doc);
  if (total > 0) {
    return t('catalog.documents.pagesSummary', { completed, total });
  }
  if (typeof doc.chunkCount === 'number' && doc.chunkCount > 0) {
    return t('catalog.documents.chunksSummary', { count: doc.chunkCount });
  }
  return '—';
}

function formatDocSize(sizeBytes?: number | string): string {
  const numeric = typeof sizeBytes === 'string' ? Number(sizeBytes) : Number(sizeBytes ?? 0);
  return formatBytes(numeric);
}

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
  if (KNOWN_CLAIM_TYPE_KEYS.has(type)) {
    return t(`catalog.claims.types.${type}`);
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

function handleRefreshAll() {
  void queryClient.invalidateQueries({ queryKey: queryKeys.catalog.all });
}
</script>

<template>
  <section
    class="mx-auto max-w-[1320px] space-y-6 px-5 py-6 sm:px-8 sm:py-8"
    data-gs="catalog-view"
  >
    <!-- ====================================================================== -->
    <!-- 页头：暖瓷呼吸感标题 + 身份微标 + 刷新                                  -->
    <!-- ====================================================================== -->
    <header
      class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between"
      data-gs="catalog-header"
    >
      <div class="min-w-0 space-y-1.5">
        <div class="flex flex-wrap items-center gap-2.5">
          <h1
            class="font-display text-[24px] leading-[1.15] font-semibold tracking-[-0.03em] text-ink-primary sm:text-[28px]"
          >
            {{ companyQuery.data.value?.name || t('catalog.pageTitle') }}
          </h1>
          <UiBadge v-if="hasCompany && companyQuery.data.value?.status === 'CONFIRMED'" tone="success" dot>
            {{ t('catalog.status.confirmed') }}
          </UiBadge>
          <UiBadge v-else-if="hasCompany && companyQuery.data.value" tone="warning" dot>
            {{ t('catalog.status.draft') }}
          </UiBadge>
        </div>
        <p class="max-w-2xl text-[13px] leading-relaxed text-ink-secondary">
          {{ t('catalog.pageSubtitle') }}
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <span class="gs-triad-slate">
          {{ isAdmin ? t('catalog.roleAdmin') : t('catalog.roleMember') }}
        </span>
        <UiButton
          variant="outline"
          size="sm"
          data-gs="catalog-refresh-btn"
          @click="handleRefreshAll"
        >
          <RefreshCw class="size-3.5" aria-hidden="true" />
          {{ t('catalog.refresh') }}
        </UiButton>
        <UiButton
          v-if="!isResolvingDayZero && !needsOnboarding && activeCompanyId && activeTab === 'documents'"
          size="sm"
          data-gs="catalog-upload-pick-btn"
          @click="uploadPanel?.triggerFilePick()"
        >
          <FileUp class="size-4" aria-hidden="true" />
          {{ t('catalog.upload.pickFileBtn') }}
        </UiButton>
      </div>
    </header>

    <!-- ====================================================================== -->
    <!-- 状态 0：首次核对建档状态骨架屏                                           -->
    <!-- ====================================================================== -->
    <div
      v-if="isResolvingDayZero"
      class="gs-card flex flex-col items-center justify-center gap-3 px-6 py-16 text-center"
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
      class="space-y-6"
      data-gs="catalog-day0-gate"
    >
      <!-- 建档引导 -->
      <article class="overflow-hidden border-b border-border-subtle">
        <div class="grid grid-cols-1 items-center lg:grid-cols-12">
          <div class="space-y-4 py-6 lg:col-span-7">
            <h2
              class="font-display text-[21px] leading-snug font-semibold tracking-[-0.025em] text-ink-primary sm:text-[24px]"
            >
              {{ t('catalog.dayZero.title') }}
            </h2>
            <p class="max-w-xl text-sm leading-relaxed text-ink-secondary">
              {{ isAdmin ? t('catalog.dayZero.desc') : t('catalog.dayZero.memberDesc') }}
            </p>
            <ol v-if="isAdmin" class="flex flex-wrap items-center gap-4 text-xs">
              <li v-for="(label, index) in [t('catalog.dayZero.enterInfo'), t('catalog.dayZero.confirmInfo')]"
                :key="label" class="flex items-center gap-2 text-ink-secondary"
                :aria-current="index === setupStep ? 'step' : undefined">
                <span class="grid size-6 place-items-center rounded-full font-semibold"
                  :class="index === setupStep ? 'bg-cta text-cta-ink' : 'bg-surface-subtle text-ink-secondary'">
                  {{ index + 1 }}
                </span>
                {{ label }}
              </li>
            </ol>
          </div>

          <div class="hidden justify-center lg:col-span-5 lg:flex">
            <img :src="atelierMedia.emptyOnboardingAtelier" alt="" class="h-48 w-full object-contain" />
          </div>
        </div>
      </article>

      <!-- Admin 双轨建档工作区 -->
      <div v-if="isAdmin" class="grid grid-cols-1 gap-6 lg:grid-cols-12" data-gs="catalog-day0-admin">
        <section class="rounded-2xl border border-border-subtle bg-surface p-6 lg:col-span-8 space-y-5">
          <!-- 双轨切换器 -->
          <div class="inline-flex rounded-sm border border-border-subtle bg-surface-subtle p-1">
            <button
              type="button"
              :class="[
                'cursor-pointer rounded-xs px-3.5 py-1.5 text-xs font-medium transition-colors',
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
                'cursor-pointer rounded-xs px-3.5 py-1.5 text-xs font-medium transition-colors',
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
                <Sparkles class="size-4" aria-hidden="true" />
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
              class="rounded-xl border border-border-default bg-tray-warm/65 p-5 space-y-4"
              data-gs="day0-preview-card"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <GainosOpticalIcon name="web" :size="18" />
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
    <!-- 状态 2：已建档 3 大核心工作台（UiTabs）                                 -->
    <!-- ====================================================================== -->
    <div v-else class="space-y-6" data-gs="catalog-workbench">
      <section v-if="companyStage === 'draft'" class="gs-panel-brass flex items-center justify-between gap-3 p-4">
        <p>{{ t('common.draftCompany') }}</p>
        <UiButton v-if="isAdmin" size="sm" @click="resumingDraft = true">{{ t('common.resumeCompany') }}</UiButton>
      </section>
      <UiButton v-else-if="companyStage === 'unknown'" variant="outline" @click="onboardingStatusQuery.refetch()">{{ t('common.retry') }}</UiButton>
      <UiTabs variant="underline" v-model="activeTab" :items="tabItems" data-gs="catalog-tabs" />

      <!-- ==================================================================== -->
      <!-- Tab 1：企业画册与资料库（配额条 + 6MB 分片上传 + 全文检索 + 资料清单） -->
      <!-- ==================================================================== -->
      <div v-if="activeTab === 'documents'" class="space-y-6" data-gs="catalog-tab-documents">
        <!-- 存储配额态势条 -->
        <section
          :class="[
            'border-b py-3 space-y-3',
            quotaSummary?.alertLevel === 'critical'
              ? 'border-cinnabar-border bg-cinnabar-bg/40'
              : quotaSummary?.alertLevel === 'warning'
                ? 'border-brass-border bg-brass-bg/45'
                : 'border-border-subtle bg-surface',
          ]"
          data-gs="catalog-quota-bar"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <HardDrive class="size-4 text-brand-vivid" aria-hidden="true" />
              <h2 class="text-xs font-semibold text-ink-primary">
                {{ t('catalog.quota.title') }}
              </h2>
            </div>

            <UiBadge
              v-if="quotaSummary"
              :tone="
                quotaSummary.alertLevel === 'critical'
                  ? 'danger'
                  : quotaSummary.alertLevel === 'warning'
                    ? 'warning'
                    : 'success'
              "
              dot
            >
              {{
                quotaSummary.alertLevel === 'critical'
                  ? t('catalog.quota.levelCritical')
                  : quotaSummary.alertLevel === 'warning'
                    ? t('catalog.quota.levelWarning')
                    : t('catalog.quota.levelOk')
              }}
              · {{ t('catalog.quota.peakUsage', { percent: quotaSummary.peakPercent }) }}
            </UiBadge>
          </div>

          <div v-if="quotaSummary" class="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <!-- 空间总文档 -->
            <div class="space-y-1.5">
              <div class="flex items-center justify-between text-xs">
                <span class="text-ink-secondary">{{ t('catalog.quota.workspaceDocs') }}</span>
                <span class="gs-tabular font-mono font-semibold text-ink-primary">
                  {{
                    t('catalog.quota.docsUnit', {
                      used: quotaSummary.workspaceDocsUsed,
                      limit: quotaSummary.workspaceDocsLimit,
                    })
                  }}
                </span>
              </div>
              <div class="h-1 w-full overflow-hidden rounded-full bg-surface-subtle">
                <div
                  :class="[
                    'h-full rounded-full transition-[width] duration-200',
                    quotaSummary.wsPercent >= 95
                      ? 'bg-cinnabar-accent'
                      : quotaSummary.wsPercent >= 80
                        ? 'bg-brass-metal'
                        : 'bg-brand-vivid',
                  ]"
                  :style="{ width: `${Math.max(2, quotaSummary.wsPercent)}%` }"
                />
              </div>
            </div>

            <!-- 本公司文档 -->
            <div class="space-y-1.5">
              <div class="flex items-center justify-between text-xs">
                <span class="text-ink-secondary">{{ t('catalog.quota.companyDocs') }}</span>
                <span class="gs-tabular font-mono font-semibold text-ink-primary">
                  {{
                    t('catalog.quota.docsUnit', {
                      used: quotaSummary.companyDocsUsed,
                      limit: quotaSummary.companyDocsLimit,
                    })
                  }}
                </span>
              </div>
              <div class="h-1 w-full overflow-hidden rounded-full bg-surface-subtle">
                <div
                  :class="[
                    'h-full rounded-full transition-[width] duration-200',
                    quotaSummary.coPercent >= 95
                      ? 'bg-cinnabar-accent'
                      : quotaSummary.coPercent >= 80
                        ? 'bg-brass-metal'
                        : 'bg-brand-vivid',
                  ]"
                  :style="{ width: `${Math.max(2, quotaSummary.coPercent)}%` }"
                />
              </div>
            </div>

            <!-- 空间存储用量 -->
            <div class="space-y-1.5">
              <div class="flex items-center justify-between text-xs">
                <span class="text-ink-secondary">{{ t('catalog.quota.storageBytes') }}</span>
                <span class="gs-tabular font-mono font-semibold text-ink-primary">
                  {{
                    t('catalog.quota.bytesUnit', {
                      used: formatBytes(quotaSummary.bytesUsed),
                      limit: formatBytes(quotaSummary.bytesLimit),
                    })
                  }}
                </span>
              </div>
              <div class="h-1 w-full overflow-hidden rounded-full bg-surface-subtle">
                <div
                  :class="[
                    'h-full rounded-full transition-[width] duration-200',
                    quotaSummary.bytePercent >= 95
                      ? 'bg-cinnabar-accent'
                      : quotaSummary.bytePercent >= 80
                        ? 'bg-brass-metal'
                        : 'bg-brand-vivid',
                  ]"
                  :style="{ width: `${Math.max(2, quotaSummary.bytePercent)}%` }"
                />
              </div>
            </div>
          </div>

          <p v-else-if="storageQuotaQuery.isError.value" class="text-xs text-ink-muted">
            {{ t('catalog.quota.loadFailed') }}
          </p>

          <!-- ≥80% / ≥95% 预警条 -->
          <div
            v-if="quotaSummary && quotaSummary.alertLevel === 'critical'"
            class="flex items-start gap-2 rounded-lg border border-cinnabar-border bg-surface/80 px-3.5 py-2.5 text-xs text-cinnabar-ink"
            data-gs="catalog-quota-critical"
          >
            <AlertTriangle class="mt-0.5 size-4 shrink-0 text-cinnabar-accent" aria-hidden="true" />
            <span>{{ t('catalog.quota.criticalBanner', { percent: quotaSummary.peakPercent }) }}</span>
          </div>
          <div
            v-else-if="quotaSummary && quotaSummary.alertLevel === 'warning'"
            class="flex items-start gap-2 rounded-lg border border-brass-border bg-surface/80 px-3.5 py-2.5 text-xs text-brass-ink"
            data-gs="catalog-quota-warning"
          >
            <AlertTriangle class="mt-0.5 size-4 shrink-0 text-brass-accent" aria-hidden="true" />
            <span>{{ t('catalog.quota.warningBanner', { percent: quotaSummary.peakPercent }) }}</span>
          </div>
        </section>

        <!-- 6MB 分片上传面板 -->
        <CatalogUploadPanel
          ref="uploadPanel"
          v-if="activeCompanyId"
          :company-id="activeCompanyId"
          :quota-critical="quotaSummary?.alertLevel === 'critical'"
        />

        <!-- 全文检索条 + 命中结果 -->
        <section class="border-b border-border-subtle bg-surface pb-5 space-y-4">
          <form class="flex flex-col gap-2.5 sm:flex-row" @submit.prevent="handleRunSearch">
            <div class="relative flex-1">
              <Search
                class="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-muted"
                aria-hidden="true"
              />
              <UiInput
                v-model="searchDraft"
                class="pl-10"
                :placeholder="t('catalog.documents.searchPlaceholder')"
                data-gs="catalog-search-input"
              />
            </div>
            <div class="flex items-center gap-2">
              <UiButton
                type="submit"
                variant="secondary"
                size="md"
                :loading="searchQuery.isFetching.value"
                data-gs="catalog-search-btn"
              >
                {{ t('catalog.documents.searchBtn') }}
              </UiButton>
              <UiButton
                v-if="submittedSearch"
                type="button"
                variant="ghost"
                size="md"
                @click="handleClearSearch"
              >
                {{ t('catalog.documents.clearSearchBtn') }}
              </UiButton>
            </div>
          </form>

          <!-- 检索命中段落 -->
          <div v-if="submittedSearch" class="space-y-3 border-t border-border-subtle pt-4" data-gs="catalog-search-results">
            <div class="flex items-center justify-between text-xs">
              <span class="font-semibold text-ink-primary">
                {{
                  t('catalog.documents.searchResultsTitle', {
                    count: searchQuery.data.value?.length ?? 0,
                  })
                }}
              </span>
            </div>

            <div
              v-if="!searchQuery.isFetching.value && (searchQuery.data.value?.length ?? 0) === 0"
              class="rounded-xl border border-dashed border-border-default bg-shell/60 px-4 py-6 text-center text-xs text-ink-muted"
            >
              {{ t('catalog.documents.searchEmpty', { query: submittedSearch }) }}
            </div>

            <div v-else class="space-y-2.5">
              <article
                v-for="hit in searchQuery.data.value"
                :key="`${hit.documentId}-${hit.seq}`"
                class="gs-card-interactive p-4 space-y-2"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-xs font-semibold text-ink-primary">{{ hit.filename }}</span>
                    <span class="gs-evidence-tag">
                      {{ t('catalog.documents.searchChunkLabel', { seq: hit.seq }) }}
                    </span>
                    <span class="gs-triad-slate">
                      {{ t('catalog.documents.searchScore', { score: hit.score.toFixed(2) }) }}
                    </span>
                  </div>
                  <UiButton
                    variant="outline"
                    size="xs"
                    @click="openDocumentPreview(hit.documentId)"
                  >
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
        </section>

        <!-- 画册资料清单 -->
        <section class="overflow-hidden border-b border-border-subtle" data-gs="catalog-documents-list">
          <div class="flex items-center justify-between gap-3 border-b border-border-subtle px-5 py-4">
            <div class="flex items-center gap-2">
              <h2 class="font-display text-sm font-semibold text-ink-primary">
                {{ t('catalog.documents.listTitle') }}
              </h2>
              <span class="gs-triad-slate">
                {{ t('catalog.documents.totalCount', { count: allDocuments.length }) }}
              </span>
            </div>
          </div>

          <div v-if="documentsQuery.isPending.value" class="space-y-2 p-5">
            <div class="h-12 animate-pulse rounded-lg bg-surface-subtle" />
            <div class="h-12 animate-pulse rounded-lg bg-surface-subtle" />
            <p class="pt-2 text-center text-xs text-ink-muted">
              {{ t('catalog.documents.loadingList') }}
            </p>
          </div>

          <div
            v-else-if="allDocuments.length === 0"
            class="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center"
            data-gs="catalog-documents-empty"
          >
            <EmptyCatalogAtelier :width="180" :height="114" />
            <div class="space-y-1">
              <p class="text-sm font-semibold text-ink-primary">
                {{ t('catalog.documents.emptyTitle') }}
              </p>
              <p class="max-w-md text-xs leading-relaxed text-ink-secondary">
                {{ t('catalog.documents.emptyDesc') }}
              </p>
            </div>
          </div>

          <div v-else class="overflow-x-auto">
            <table class="w-full min-w-[680px] border-collapse text-left">
              <thead>
                <tr class="gs-table-head">
                  <th class="px-5 py-3">{{ t('catalog.documents.colFilename') }}</th>
                  <th class="px-4 py-3">{{ t('catalog.documents.colStatus') }}</th>
                  <th class="px-4 py-3">{{ t('catalog.documents.colPages') }}</th>
                  <th class="px-4 py-3">{{ t('catalog.documents.colSize') }}</th>
                  <th class="px-4 py-3">{{ t('catalog.documents.colCreatedAt') }}</th>
                  <th class="px-5 py-3 text-right">{{ t('catalog.documents.colActions') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="doc in allDocuments"
                  :key="doc.id"
                  class="gs-table-row cursor-pointer"
                  data-gs="catalog-document-row"
                  @click="openDocumentPreview(doc.id, doc)"
                >
                  <td class="px-5 py-3">
                    <div class="flex items-center gap-2.5">
                      <FileTypeIcon :name="documentIcon(doc.filename, doc.mime)" class="shrink-0" />
                      <span class="max-w-[280px] truncate text-[13px] font-medium text-ink-primary">
                        {{ doc.filename }}
                      </span>
                    </div>
                  </td>
                  <td class="px-4 py-3">
                    <UiBadge :tone="docStatusBadge(doc.status).tone" dot>
                      {{ docStatusBadge(doc.status).label }}
                    </UiBadge>
                  </td>
                  <td class="gs-tabular px-4 py-3 text-xs text-ink-secondary">
                    {{ formatDocPages(doc) }}
                    <progress
                      v-if="documentPageCounts(doc).total > 0 && docStatusBadge(doc.status).tone === 'warning'"
                      class="mt-1 block h-1 w-20 accent-brass-metal"
                      :aria-label="t('catalog.documents.statusProcessing')"
                      :value="documentPageCounts(doc).completed"
                      :max="documentPageCounts(doc).total"
                    />
                  </td>
                  <td class="gs-tabular px-4 py-3 font-mono text-xs text-ink-secondary">
                    {{ formatDocSize(doc.sizeBytes) }}
                  </td>
                  <td class="gs-tabular px-4 py-3 font-mono text-xs text-ink-muted">
                    {{ formatDateTime(doc.createdAt) }}
                  </td>
                  <td class="px-5 py-3 text-right" @click.stop>
                    <div class="inline-flex items-center justify-end gap-1.5">
                      <UiButton
                        variant="outline"
                        size="xs"
                        data-gs="catalog-doc-preview-btn"
                        @click="openDocumentPreview(doc.id, doc)"
                      >
                        <Eye class="size-3.5" aria-hidden="true" />
                        {{ t('catalog.documents.previewBtn') }}
                      </UiButton>
                      <UiButton
                        v-if="isAdmin"
                        variant="ghost"
                        size="xs"
                        :disabled="retryDocMutation.isPending.value"
                        data-gs="catalog-doc-retry-btn"
                        @click="retryDocMutation.mutate(doc)"
                      >
                        <RotateCcw class="size-3.5" aria-hidden="true" />
                        {{ t('catalog.documents.retryBtn') }}
                      </UiButton>
                      <UiButton
                        v-if="isAdmin"
                        variant="ghost"
                        size="xs"
                        class="text-cinnabar-ink hover:bg-cinnabar-bg"
                        data-gs="catalog-doc-delete-btn"
                        @click="requestDeleteDocument(doc)"
                      >
                        <Trash2 class="size-3.5" aria-hidden="true" />
                        {{ t('catalog.documents.deleteBtn') }}
                      </UiButton>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div
            v-if="documentsHasMore"
            class="flex justify-center border-t border-border-subtle bg-shell/50 px-5 py-3"
          >
            <UiButton
              variant="outline"
              size="sm"
              :loading="loadingMoreDocs"
              @click="handleLoadMoreDocuments"
            >
              {{ t('catalog.documents.loadMoreBtn') }}
            </UiButton>
          </div>
        </section>
      </div>

      <!-- ==================================================================== -->
      <!-- Tab 2：企业档案与产品供给                                             -->
      <!-- ==================================================================== -->
      <div v-else-if="activeTab === 'profile'" class="space-y-6" data-gs="catalog-tab-profile">
        <!-- 完整度态势条 -->
        <section class="gs-warm-tray p-5 space-y-4" data-gs="catalog-completeness-strip">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <GainosOpticalIcon name="verified" :size="18" />
              <h2 class="text-xs font-semibold text-ink-primary">
                {{ t('catalog.profile.completenessTitle') }}
              </h2>
            </div>
            <div v-if="isAdmin" class="flex flex-wrap items-center gap-2">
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
            </div>
          </div>

          <dl class="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <div class="rounded-xl border border-border-subtle bg-surface px-4 py-3">
              <dt class="text-[11px] font-medium text-ink-muted">
                {{ t('catalog.profile.metricApprovedClaims') }}
              </dt>
              <dd class="gs-tabular mt-1 font-display text-2xl font-semibold text-pine-ink">
                {{ completenessQuery.data.value?.approvedClaims ?? '—' }}
              </dd>
            </div>
            <div class="rounded-xl border border-border-subtle bg-surface px-4 py-3">
              <dt class="text-[11px] font-medium text-ink-muted">
                {{ t('catalog.profile.metricPendingClaims') }}
              </dt>
              <dd class="gs-tabular mt-1 font-display text-2xl font-semibold text-brass-ink">
                {{ completenessQuery.data.value?.pendingClaims ?? '—' }}
              </dd>
            </div>
            <div class="rounded-xl border border-border-subtle bg-surface px-4 py-3">
              <dt class="text-[11px] font-medium text-ink-muted">
                {{ t('catalog.profile.metricOfferings') }}
              </dt>
              <dd class="gs-tabular mt-1 font-display text-2xl font-semibold text-ink-primary">
                {{ completenessQuery.data.value?.offerings ?? offeringsQuery.data.value?.length ?? '—' }}
              </dd>
            </div>
            <div class="rounded-xl border border-border-subtle bg-surface px-4 py-3">
              <dt class="text-[11px] font-medium text-ink-muted">
                {{ t('catalog.profile.metricConflicts') }}
              </dt>
              <dd
                :class="[
                  'gs-tabular mt-1 font-display text-2xl font-semibold',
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

        <!-- 企业基础档案：Admin 可编辑 / Member 只读 + 提建议 -->
        <div class="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <section class="rounded-2xl border border-border-subtle bg-surface p-6 lg:col-span-7 space-y-5">
            <div class="space-y-1">
              <h3 class="font-display text-base font-semibold text-ink-primary">
                {{ t('catalog.profile.basicCardTitle') }}
              </h3>
              <p class="text-xs text-ink-secondary">
                {{ t('catalog.profile.basicCardSubtitle') }}
              </p>
            </div>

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

              <div class="rounded-xl border border-border-subtle bg-shell/70 p-4 space-y-1">
                <p class="text-[11px] font-semibold text-ink-muted">
                  {{ t('catalog.profile.summaryLabel') }}
                </p>
                <p class="text-xs leading-relaxed text-ink-secondary">
                  {{ companyQuery.data.value?.summary || t('catalog.profile.noSummary') }}
                </p>
              </div>

              <UiButton
                type="submit"
                variant="primary"
                size="md"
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

            <!-- Member 只读档案规格视图 -->
            <div v-else class="space-y-4" data-gs="catalog-profile-member-readonly">
              <dl class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div class="rounded-xl border border-border-subtle bg-shell/60 p-3.5">
                  <dt class="text-[11px] font-medium text-ink-muted">
                    {{ t('catalog.dayZero.companyNameLabel') }}
                  </dt>
                  <dd class="mt-1 text-sm font-semibold text-ink-primary">
                    {{ companyQuery.data.value?.name || t('catalog.profile.fieldUnset') }}
                  </dd>
                </div>
                <div class="rounded-xl border border-border-subtle bg-shell/60 p-3.5">
                  <dt class="text-[11px] font-medium text-ink-muted">
                    {{ t('catalog.dayZero.websiteLabel') }}
                  </dt>
                  <dd class="mt-1 truncate font-mono text-xs text-ink-primary">
                    {{ companyQuery.data.value?.website || t('catalog.profile.fieldUnset') }}
                  </dd>
                </div>
                <div class="rounded-xl border border-border-subtle bg-shell/60 p-3.5">
                  <dt class="text-[11px] font-medium text-ink-muted">
                    {{ t('catalog.dayZero.industryLabel') }}
                  </dt>
                  <dd class="mt-1 text-xs font-medium text-ink-primary">
                    {{ companyQuery.data.value?.industry || t('catalog.profile.fieldUnset') }}
                  </dd>
                </div>
                <div class="rounded-xl border border-border-subtle bg-shell/60 p-3.5">
                  <dt class="text-[11px] font-medium text-ink-muted">
                    {{ t('catalog.dayZero.businessEmailLabel') }}
                  </dt>
                  <dd class="mt-1 font-mono text-xs text-ink-primary">
                    {{ companyQuery.data.value?.businessEmail || t('catalog.profile.fieldUnset') }}
                  </dd>
                </div>
              </dl>

              <div class="rounded-xl border border-border-subtle bg-shell/60 p-4 space-y-2">
                <p class="text-[11px] font-medium text-ink-muted">
                  {{ t('catalog.dayZero.targetMarketsLabel') }}
                </p>
                <div
                  v-if="companyQuery.data.value?.targetMarkets?.length"
                  class="flex flex-wrap gap-1.5"
                >
                  <span
                    v-for="m in companyQuery.data.value.targetMarkets"
                    :key="m"
                    class="gs-triad-slate"
                  >
                    {{ m }}
                  </span>
                </div>
                <p v-else class="text-xs text-ink-muted">{{ t('catalog.profile.fieldUnset') }}</p>
              </div>

              <div class="rounded-xl border border-border-subtle bg-shell/70 p-4 space-y-1">
                <p class="text-[11px] font-semibold text-ink-muted">
                  {{ t('catalog.profile.summaryLabel') }}
                </p>
                <p class="text-xs leading-relaxed text-ink-secondary">
                  {{ companyQuery.data.value?.summary || t('catalog.profile.noSummary') }}
                </p>
              </div>
            </div>
          </section>

          <!-- 右侧：Member 档案补充建议表单 / Admin 产品供给快捷卡 -->
          <aside class="rounded-2xl border border-border-subtle bg-surface p-6 lg:col-span-5 space-y-4">
            <template v-if="!isAdmin">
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
                  :placeholder="t('catalog.dayZero.websitePlaceholder')"
                />
                <UiInput
                  v-model="memberProfileSuggestionForm.industry"
                  :placeholder="t('catalog.dayZero.industryPlaceholder')"
                />
                <UiInput
                  v-model="memberProfileSuggestionForm.businessEmail"
                  type="email"
                  :placeholder="t('catalog.dayZero.businessEmailPlaceholder')"
                />
                <UiInput
                  v-model="memberProfileSuggestionForm.targetMarketsText"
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

            <template v-else>
              <div class="flex items-start justify-between gap-2">
                <div class="space-y-1">
                  <div class="flex items-center gap-2">
                    <Layers class="size-4 text-brand-vivid" aria-hidden="true" />
                    <h3 class="font-display text-base font-semibold text-ink-primary">
                      {{ t('catalog.profile.offeringsTitle') }}
                    </h3>
                  </div>
                  <p class="text-xs leading-relaxed text-ink-secondary">
                    {{ t('catalog.profile.offeringsSubtitle') }}
                  </p>
                </div>
                <UiButton
                  v-if="!editingProducts"
                  variant="outline"
                  size="xs"
                  data-gs="catalog-edit-products-btn"
                  @click="startEditProducts"
                >
                  <Pencil class="size-3.5" aria-hidden="true" />
                  {{ t('catalog.profile.editProductsBtn') }}
                </UiButton>
              </div>

              <div v-if="editingProducts" class="space-y-3" data-gs="catalog-products-editor">
                <p class="text-xs text-ink-muted">{{ t('catalog.profile.productsInputHint') }}</p>
                <textarea
                  v-model="productsDraftText"
                  rows="6"
                  class="w-full rounded-sm border border-border-default bg-surface px-3.5 py-2.5 text-sm text-ink-primary shadow-warm-sm focus-visible:border-brand-vivid focus-visible:outline-none"
                />
                <div class="flex items-center gap-2">
                  <UiButton
                    variant="primary"
                    size="sm"
                    :loading="updateProductsMutation.isPending.value"
                    data-gs="catalog-save-products-btn"
                    @click="updateProductsMutation.mutate()"
                  >
                    {{ t('catalog.profile.saveProductsBtn') }}
                  </UiButton>
                  <UiButton variant="ghost" size="sm" @click="editingProducts = false">
                    {{ t('catalog.profile.cancelEditBtn') }}
                  </UiButton>
                </div>
              </div>

              <div v-else class="space-y-2.5">
                <div
                  v-if="(offeringsQuery.data.value?.length ?? 0) === 0"
                  class="rounded-xl border border-dashed border-border-default bg-shell/60 px-4 py-8 text-center space-y-1"
                >
                  <p class="text-xs font-semibold text-ink-primary">
                    {{ t('catalog.profile.offeringsEmptyTitle') }}
                  </p>
                  <p class="text-xs text-ink-muted">{{ t('catalog.profile.offeringsEmptyDesc') }}</p>
                </div>

                <div
                  v-for="offering in offeringsQuery.data.value"
                  :key="offering.id"
                  class="rounded-xl border border-border-subtle bg-shell/65 p-3.5 space-y-1.5"
                >
                  <div class="flex items-start justify-between gap-2">
                    <p class="text-xs font-semibold text-ink-primary">{{ offering.name }}</p>
                    <span
                      v-if="typeof offering.confidence === 'number'"
                      class="gs-triad-mint"
                    >
                      {{ t('catalog.profile.offeringConfidence', { percent: Math.round(offering.confidence * 100) }) }}
                    </span>
                  </div>
                  <p v-if="offering.description" class="text-xs leading-relaxed text-ink-secondary">
                    {{ offering.description }}
                  </p>
                  <p v-if="offering.evidence" class="text-[11px] text-ink-muted">
                    {{ t('catalog.profile.offeringEvidenceLabel') }}：{{ offering.evidence }}
                  </p>
                </div>
              </div>
            </template>
          </aside>
        </div>

        <!-- Member 视图下的产品供给目录 -->
        <section
          v-if="!isAdmin"
          class="rounded-2xl border border-border-subtle bg-surface p-6 space-y-4"
        >
          <div class="space-y-1">
            <h3 class="font-display text-base font-semibold text-ink-primary">
              {{ t('catalog.profile.offeringsTitle') }}
            </h3>
            <p class="text-xs text-ink-secondary">{{ t('catalog.profile.offeringsSubtitle') }}</p>
          </div>

          <div
            v-if="(offeringsQuery.data.value?.length ?? 0) === 0"
            class="rounded-xl border border-dashed border-border-default bg-shell/60 px-4 py-8 text-center space-y-1"
          >
            <p class="text-xs font-semibold text-ink-primary">
              {{ t('catalog.profile.offeringsEmptyTitle') }}
            </p>
            <p class="text-xs text-ink-muted">{{ t('catalog.profile.offeringsEmptyDesc') }}</p>
          </div>

          <div v-else class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <article
              v-for="offering in offeringsQuery.data.value"
              :key="offering.id"
              class="rounded-xl border border-border-subtle bg-shell/65 p-4 space-y-1.5"
            >
              <p class="text-xs font-semibold text-ink-primary">{{ offering.name }}</p>
              <p v-if="offering.description" class="text-xs leading-relaxed text-ink-secondary">
                {{ offering.description }}
              </p>
              <p v-if="offering.evidence" class="text-[11px] text-ink-muted">
                {{ t('catalog.profile.offeringEvidenceLabel') }}：{{ offering.evidence }}
              </p>
            </article>
          </div>
        </section>
      </div>

      <!-- ==================================================================== -->
      <!-- Tab 3：已审事实与冲突治理                                             -->
      <!-- ==================================================================== -->
      <div v-else class="space-y-6" data-gs="catalog-tab-claims">
        <!-- 工具条：筛选 + AI 起草 + 手动新增 -->
        <section class="rounded-2xl border border-border-subtle bg-surface p-5 space-y-4">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div class="space-y-1">
              <h2 class="font-display text-base font-semibold text-ink-primary">
                {{ t('catalog.claims.toolbarTitle') }}
              </h2>
              <p class="text-xs text-ink-secondary">
                {{ t('catalog.claims.toolbarSubtitle') }}
              </p>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <UiSelect
                v-model="claimStatusFilter"
                :options="claimStatusOptions"
                data-gs="catalog-claims-filter"
              />
              <UiButton
                variant="outline"
                size="sm"
                :loading="synthesizeClaimsMutation.isPending.value"
                data-gs="catalog-claims-synthesize-btn"
                @click="synthesizeClaimsMutation.mutate()"
              >
                <Sparkles class="size-3.5 text-brand-vivid" aria-hidden="true" />
                {{
                  synthesizeClaimsMutation.isPending.value
                    ? t('catalog.claims.synthesizing')
                    : t('catalog.claims.synthesizeBtn')
                }}
              </UiButton>
              <UiButton
                variant="primary"
                size="sm"
                data-gs="catalog-claims-create-btn"
                @click="createClaimDialogOpen = true"
              >
                <Plus class="size-3.5" aria-hidden="true" />
                {{ t('catalog.claims.createBtn') }}
              </UiButton>
            </div>
          </div>

          <!-- 业务事实清单 -->
          <div
            v-if="claimsQuery.isPending.value"
            class="space-y-2 border-t border-border-subtle pt-4"
          >
            <div class="h-16 animate-pulse rounded-xl bg-surface-subtle" />
            <div class="h-16 animate-pulse rounded-xl bg-surface-subtle" />
          </div>

          <div
            v-else-if="(claimsQuery.data.value?.length ?? 0) === 0"
            class="rounded-xl border border-dashed border-border-default bg-shell/60 px-6 py-10 text-center space-y-1.5"
            data-gs="catalog-claims-empty"
          >
            <p class="text-sm font-semibold text-ink-primary">{{ t('catalog.claims.emptyTitle') }}</p>
            <p class="mx-auto max-w-md text-xs text-ink-secondary">{{ t('catalog.claims.emptyDesc') }}</p>
          </div>

          <div v-else class="gs-clean-list border-t border-border-subtle pt-2">
            <article
              v-for="claim in claimsQuery.data.value"
              :key="claim.id"
              class="flex flex-col gap-3 py-4 sm:flex-row sm:items-start sm:justify-between"
              data-gs="catalog-claim-row"
            >
              <div class="min-w-0 flex-1 space-y-2">
                <div class="flex flex-wrap items-center gap-2">
                  <UiBadge :tone="claimStatusBadge(claim.status).tone" dot>
                    {{ claimStatusBadge(claim.status).label }}
                  </UiBadge>
                  <span class="gs-triad-slate">{{ formatClaimType(claim.type) }}</span>

                  <!-- 招牌动作 #1：页级实证可点击直达画册抽屉 -->
                  <button
                    v-if="claim.documentSource?.documentId"
                    type="button"
                    class="gs-evidence-tag cursor-pointer transition-opacity hover:opacity-85"
                    data-gs="catalog-claim-evidence-tag"
                    @click="
                      openDocumentPreview(
                        claim.documentSource.documentId,
                        null,
                        claim.documentSource.pageNumber ?? claim.documentSource.pages?.[0] ?? 1,
                      )
                    "
                  >
                    {{
                      claim.documentSource.pageNumber
                        ? t('catalog.claims.evidencePageTag', { page: claim.documentSource.pageNumber })
                        : t('catalog.claims.evidenceDocTag')
                    }}
                  </button>
                </div>

                <p class="text-sm leading-relaxed text-ink-primary">
                  {{ claim.statement || '—' }}
                </p>

                <p
                  v-if="claim.evidence?.[0]?.snippet"
                  class="text-xs leading-relaxed text-ink-muted"
                >
                  {{ claim.evidence[0].snippet }}
                </p>
              </div>

              <!-- Admin 专属审核操作（Member 彻底隐藏） -->
              <div v-if="isAdmin" class="flex shrink-0 items-center gap-1.5">
                <UiButton
                  v-if="claim.status !== 'APPROVED'"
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
          <section class="rounded-2xl border border-border-subtle bg-surface p-5 lg:col-span-7 space-y-4">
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
              <span class="gs-triad-amber">
                {{ conflictsQuery.data.value?.length ?? 0 }}
              </span>
            </div>

            <div
              v-if="(conflictsQuery.data.value?.length ?? 0) === 0"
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
          <section class="rounded-2xl border border-border-subtle bg-surface p-5 lg:col-span-5 space-y-4">
            <div class="flex items-start justify-between gap-2">
              <div class="space-y-1">
                <h3 class="font-display text-sm font-semibold text-ink-primary">
                  {{ t('catalog.claims.suggestionsTitle') }}
                </h3>
                <p class="text-xs text-ink-secondary">{{ t('catalog.claims.suggestionsSubtitle') }}</p>
              </div>
              <span class="gs-triad-slate">
                {{ pendingProfileSuggestions.length }}
              </span>
            </div>

            <div
              v-if="pendingProfileSuggestions.length === 0"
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
                <div class="flex items-center justify-between gap-2 pt-1">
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
          class="rounded-2xl border border-border-subtle bg-surface p-5 space-y-3"
          data-gs="catalog-member-own-suggestions"
        >
          <div class="space-y-1">
            <h3 class="font-display text-sm font-semibold text-ink-primary">
              {{ t('catalog.claims.myProfileSuggestionsTitle') }}
            </h3>
            <p class="text-xs text-ink-secondary">{{ t('catalog.claims.myProfileSuggestionsHint') }}</p>
          </div>

          <div
            v-if="(memberOwnSuggestionsQuery.data.value?.length ?? 0) === 0"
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
