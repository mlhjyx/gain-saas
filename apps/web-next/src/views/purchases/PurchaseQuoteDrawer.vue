<script setup lang="ts">
import { formatDateTime } from '@/utils/format';
import { formatBytes } from '@/utils/format';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FilePlus2,
  FileText,
  Paperclip,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  Upload,
  XCircle,
} from '@lucide/vue';
import { computed, reactive, ref, shallowReactive, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  fileToBase64,
  listChatConversations,
  type ChatConversationView,
} from '@/api/domains/inbox';
import {
  approvePurchaseQuoteVersion,
  confirmPurchaseQuoteVersion,
  createPurchaseQuoteVersion,
  getPurchaseQuoteAttachmentUrl,
  listPurchaseQuotes,
  markQuoteDispatchCustomerConfirmed,
  MAX_ATTACHMENT_COUNT,
  recordQuoteExternalDispatch,
  recordQuoteOutcome,
  revokePurchaseQuoteVersion,
  SUPPORTED_QUOTE_ATTACHMENT_MIME_TYPES,
  validateQuoteAttachmentBatch,
  type CreatePurchaseQuoteInput,
  type PurchaseMode,
  type PurchaseProjectView,
  type PurchaseQuoteDispatchView,
  type PurchaseQuoteStatus,
  type PurchaseQuoteVersionView,
} from '@/api/domains/purchases';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { EntityAvatar, FileTypeIcon, GainosOpticalIcon } from '@/assets/brand';
import {
  toast,
  UiBadge,
  UiButton,
  UiDialog,
  UiDrawer,
  UiInput,
  UiSelect,
  UiTabs,
  type SelectOption,
  type TabOption,
} from '@/components/ui';
import { useSessionStore } from '@/stores/session';
import { createIdempotencyLocker, createUuidV4 } from '@/utils/id';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  projectId: string | null;
  project: PurchaseProjectView | null;
  mode: PurchaseMode;
  canWrite: boolean;
  isAdmin: boolean;
}>();

const emit = defineEmits<{
  updated: [];
}>();

const { t, te } = useI18n();
const queryClient = useQueryClient();
const session = useSessionStore();
const generation = session.sessionGeneration;
const locker = session.sessionResource('quote-keys', createIdempotencyLocker);
const pendingQuotes = session.sessionResource('quote-payloads', () =>
  shallowReactive(new Map<string, CreatePurchaseQuoteInput>()));
const pendingQuote = computed(() => props.projectId && pendingQuotes.get(props.projectId));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const DECIMAL_RE = /^\d+(?:\.\d{1,6})?$/;
const ACCEPTED_MIMES = SUPPORTED_QUOTE_ATTACHMENT_MIME_TYPES.join(',');

function safeT(key: string, fallback: string): string {
  return te(key) ? t(key) : fallback;
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = dayjs(iso);
  return d.isValid() ? d.format('YYYY-MM-DD') : iso;
}

function parseList(raw: string): string[] {
  return raw
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const activeTab = ref<'list' | 'create'>('list');
const statusFilter = ref<'all' | PurchaseQuoteStatus>('all');
const showAdvancedBinding = ref(false);

const canMutateQuotes = computed(() => props.mode === 'active' && props.canWrite);

// ── 1. 报价列表查询 ──

const quotesQuery = useQuery({
  queryKey: computed(() => queryKeys.purchases.quotes(props.projectId ?? 'none')),
  queryFn: () =>
    listPurchaseQuotes({
      projectId: props.projectId!,
      includeFileDrafts: true,
    }),
  enabled: computed(() => open.value && Boolean(props.projectId)),
  staleTime: 10_000,
});

const quotes = computed<PurchaseQuoteVersionView[]>(
  () => quotesQuery.data.value?.quotes ?? [],
);

const canApproveSpecialDiscount = computed(
  () => props.isAdmin && quotesQuery.data.value?.canApproveSpecialDiscount === true,
);

const filteredQuotes = computed(() => {
  if (statusFilter.value === 'all') return quotes.value;
  return quotes.value.filter((q) => q.status === statusFilter.value);
});

// No list price or discount rate is supplied. Compare only adjacent versions of the same quote.
function discountRevisions(quote: PurchaseQuoteVersionView) {
  const previous = quotes.value.find(item =>
    item.projectId === quote.projectId && item.quoteId === quote.quoteId &&
    item.revision === quote.revision - 1 && item.buyerId === quote.buyerId,
  );
  return previous ? [previous, quote] : [quote];
}

const drawerTitle = computed(() => {
  const title = props.project?.title || quotes.value[0]?.projectTitle || '';
  return title
    ? t('purchases.quotes.drawerTitleWithProject', { title })
    : t('purchases.quotes.drawerTitle');
});

const drawerTabs = computed<TabOption[]>(() => {
  const tabs: TabOption[] = [
    {
      value: 'list',
      label: t('purchases.quotes.tabList', { count: quotes.value.length }),
    },
  ];
  if (canMutateQuotes.value) {
    tabs.push({
      value: 'create',
      label: t('purchases.quotes.tabCreate'),
    });
  }
  return tabs;
});

const statusFilterOptions = computed<Array<{ value: 'all' | PurchaseQuoteStatus; label: string }>>(
  () => [
    { value: 'all', label: t('purchases.quotes.filterAll') },
    { value: 'draft', label: t('purchases.quotes.status.draft') },
    { value: 'pending_approval', label: t('purchases.quotes.status.pending_approval') },
    { value: 'confirmed', label: t('purchases.quotes.status.confirmed') },
    { value: 'approved', label: t('purchases.quotes.status.approved') },
    { value: 'revoked', label: t('purchases.quotes.status.revoked') },
  ],
);

// ── 2. WhatsApp 会话查询（仅新建表单打开时按需拉取，自动填充 conversationId & recipientBindingHash） ──

const conversationsQuery = useQuery({
  queryKey: computed(() => queryKeys.inbox.conversations({ forQuoteProject: props.projectId ?? 'none', limit: 50 })),
  queryFn: () => listChatConversations({ limit: 50 }),
  enabled: computed(() => open.value && activeTab.value === 'create' && canMutateQuotes.value),
  staleTime: 30_000,
});

const conversations = computed<ChatConversationView[]>(
  () => conversationsQuery.data.value?.items ?? [],
);

const conversationOptions = computed<SelectOption[]>(() =>
  conversations.value.map((conv) => {
    const labelParts = [
      conv.peer?.title || conv.peer?.companyName || conv.peer?.stableShortCode || conv.id.slice(0, 8),
      conv.channelDisplayName ? `(${conv.channelDisplayName})` : '',
    ].filter(Boolean);
    return {
      value: conv.id,
      label: labelParts.join(' '),
    };
  }),
);

// ── 3. 新建报价版本表单 & 附件硬校验 ──

interface PendingQuoteFile {
  id: string;
  file: File;
  name: string;
  size: number;
  mimeType: string;
}

const CURRENCY_OPTIONS: SelectOption[] = [
  { value: 'USD', label: 'USD' },
  { value: 'EUR', label: 'EUR' },
  { value: 'GBP', label: 'GBP' },
  { value: 'CNY', label: 'CNY' },
  { value: 'JPY', label: 'JPY' },
  { value: 'AUD', label: 'AUD' },
  { value: 'CAD', label: 'CAD' },
  { value: 'AED', label: 'AED' },
];

const INCOTERM_OPTIONS: SelectOption[] = [
  { value: 'FOB', label: 'FOB' },
  { value: 'CIF', label: 'CIF' },
  { value: 'EXW', label: 'EXW' },
  { value: 'CFR', label: 'CFR' },
  { value: 'DDP', label: 'DDP' },
  { value: 'FCA', label: 'FCA' },
  { value: 'DAP', label: 'DAP' },
];

const leadTimeUnitOptions = computed<SelectOption[]>(() => [
  { value: 'days', label: t('purchases.quotes.leadTimeUnits.days') },
  { value: 'business_days', label: t('purchases.quotes.leadTimeUnits.business_days') },
  { value: 'weeks', label: t('purchases.quotes.leadTimeUnits.weeks') },
]);

function defaultValidUntilDate(): string {
  return dayjs().add(14, 'day').format('YYYY-MM-DD');
}

const form = reactive({
  quoteId: '' as string,
  conversationId: '' as string,
  channelAccountId: '' as string,
  recipientBindingHash: '' as string,
  modelsText: '' as string,
  currency: 'USD' as string,
  unitPrice: '' as string,
  totalPrice: '' as string,
  priceBasis: '' as string,
  qtyMin: '' as string,
  qtyMax: '' as string,
  qtyUnit: 'PCS' as string,
  incoterm: 'FOB' as string,
  namedPlace: '' as string,
  leadTimeValue: '' as string,
  leadTimeUnit: 'days' as 'days' | 'business_days' | 'weeks',
  leadTimeStart: '' as string,
  paymentTerms: '' as string,
  validUntilDate: defaultValidUntilDate(),
  renderedSummary: '' as string,
  specialDiscount: false,
  specialDiscountReason: '' as string,
  confirmImmediately: false,
});

const pendingFiles = ref<PendingQuoteFile[]>([]);
const fileInputRef = ref<HTMLInputElement | null>(null);
const attachmentError = ref<string | null>(null);

const pendingTotalBytes = computed(() =>
  pendingFiles.value.reduce((acc, item) => acc + item.size, 0),
);

function resetCreateForm() {
  form.quoteId = '';
  const latestQuote = quotes.value[0];
  form.conversationId = latestQuote?.conversationId ?? '';
  form.channelAccountId = latestQuote?.channelAccountId ?? '';
  form.recipientBindingHash = latestQuote?.recipientBindingHash ?? '';
  form.modelsText = props.project?.products?.join(', ') ?? '';
  form.currency = 'USD';
  form.unitPrice = '';
  form.totalPrice = '';
  form.priceBasis = '';
  form.qtyMin = '';
  form.qtyMax = '';
  form.qtyUnit = 'PCS';
  form.incoterm = 'FOB';
  form.namedPlace = '';
  form.leadTimeValue = '';
  form.leadTimeUnit = 'days';
  form.leadTimeStart = '';
  form.paymentTerms = '';
  form.validUntilDate = defaultValidUntilDate();
  form.renderedSummary = '';
  form.specialDiscount = false;
  form.specialDiscountReason = '';
  form.confirmImmediately = false;
  pendingFiles.value = [];
  attachmentError.value = null;
}

function prefillRevisionFrom(quote: PurchaseQuoteVersionView) {
  form.quoteId = quote.quoteId;
  form.conversationId = quote.conversationId;
  form.channelAccountId = quote.channelAccountId ?? '';
  form.recipientBindingHash = quote.recipientBindingHash;
  form.modelsText = quote.modelOrOfferingRefs.join(', ');
  form.currency = quote.currency || 'USD';
  form.unitPrice = quote.priceTerms?.unitPrice ?? '';
  form.totalPrice = quote.priceTerms?.totalPrice ?? '';
  form.priceBasis = quote.priceTerms?.basis ?? '';
  form.qtyMin = quote.quantityTerms?.min ?? '';
  form.qtyMax = quote.quantityTerms?.max ?? '';
  form.qtyUnit = quote.quantityTerms?.unit ?? 'PCS';
  form.incoterm = quote.incoterm || 'FOB';
  form.namedPlace = quote.namedPlace ?? '';
  form.leadTimeValue = quote.leadTimeTerms ? String(quote.leadTimeTerms.value) : '';
  form.leadTimeUnit = quote.leadTimeTerms?.unit ?? 'days';
  form.leadTimeStart = quote.leadTimeTerms?.startEvent ?? '';
  form.paymentTerms = quote.paymentTerms ?? '';
  form.validUntilDate = dayjs(quote.validUntil).isAfter(dayjs())
    ? dayjs(quote.validUntil).format('YYYY-MM-DD')
    : defaultValidUntilDate();
  form.renderedSummary = quote.renderedSummary ?? '';
  form.specialDiscount = quote.specialDiscount;
  form.specialDiscountReason = quote.specialDiscountReason ?? '';
  form.confirmImmediately = false;
  pendingFiles.value = [];
  attachmentError.value = null;
  activeTab.value = 'create';
}

// 当选择 WhatsApp 会话时自动同步 channelAccountId 与 recipientBindingHash
watch(
  () => form.conversationId,
  (cid) => {
    if (!cid) return;
    const matched = conversations.value.find((c) => c.id === cid);
    if (matched) {
      form.channelAccountId = matched.channelAccountId ?? '';
      if (matched.peer?.recipientBindingHash) {
        form.recipientBindingHash = matched.peer.recipientBindingHash;
      }
    }
  },
);

// 切换项目或打开/关闭抽屉时重置视图状态与幂等槽位
watch(
  () => [open.value, props.projectId] as const,
  ([isOpen]) => {
    if (isOpen) {
      activeTab.value = 'list';
      statusFilter.value = 'all';
      showAdvancedBinding.value = false;
      resetCreateForm();
    }
  },
);

// 会话列表加载完成后，若尚未选会话且项目已有最新报价则继承，否则默认预选第一条相关会话
watch(
  () => [activeTab.value, conversations.value.length] as const,
  ([tab]) => {
    if (tab !== 'create') return;
    if (!form.conversationId) {
      const existing = quotes.value[0];
      if (existing) {
        form.conversationId = existing.conversationId;
        form.channelAccountId = existing.channelAccountId ?? '';
        form.recipientBindingHash = existing.recipientBindingHash;
      } else if (conversations.value.length > 0) {
        const preferred =
          conversations.value.find((c) =>
            c.relatedProjects?.some((p) => p.id === props.projectId),
          ) ?? conversations.value[0];
        if (preferred) {
          form.conversationId = preferred.id;
          form.channelAccountId = preferred.channelAccountId ?? '';
          form.recipientBindingHash = preferred.peer?.recipientBindingHash ?? '';
        }
      }
    }
  },
);

function mapAttachmentValidationError(
  code: string | undefined,
  fileName?: string,
): string {
  switch (code) {
    case 'TOO_MANY_FILES':
      return t('purchases.quotes.form.errTooManyFiles');
    case 'EMPTY_FILE':
      return t('purchases.quotes.form.errEmptyFile', { name: fileName ?? '' });
    case 'SINGLE_FILE_TOO_LARGE':
      return t('purchases.quotes.form.errSingleTooLarge', { name: fileName ?? '' });
    case 'TOTAL_SIZE_TOO_LARGE':
      return t('purchases.quotes.form.errTotalTooLarge');
    case 'UNSUPPORTED_MIME_TYPE':
    default:
      return t('purchases.quotes.form.errUnsupportedMime', { name: fileName ?? '' });
  }
}

function handleFileSelect(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (files.length === 0) return;

  attachmentError.value = null;

  // 严格调用契约层的 validateQuoteAttachmentBatch 硬校验（3 件 / 单件 ≤10MiB / 合计 ≤20MiB / 报价白名单）
  const result = validateQuoteAttachmentBatch(
    files.map((f) => ({ name: f.name, size: f.size, type: f.type })),
    {
      existingCount: pendingFiles.value.length,
      existingTotalBytes: pendingTotalBytes.value,
    },
  );
  if (!result.ok) {
    const msg = mapAttachmentValidationError(result.code, result.fileName);
    attachmentError.value = msg;
    toast.error(msg);
    return;
  }

  for (const file of files) {
    pendingFiles.value.push({
      id: createUuidV4(),
      file,
      name: file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
    });
  }
}

function removePendingFile(id: string) {
  pendingFiles.value = pendingFiles.value.filter((f) => f.id !== id);
  attachmentError.value = null;
}

// ── 4. 统一刷新与 409 冲突处理（绝不自动换 key 重试） ──

async function refreshAll() {
  if (props.projectId) {
    await queryClient.invalidateQueries({ queryKey: queryKeys.purchases.quotes(props.projectId) });
  }
  await queryClient.invalidateQueries({ queryKey: queryKeys.purchases.all });
  emit('updated');
}

function handleQuoteError(err: unknown) {
  if (err instanceof ApiError) {
    if (err.status === 409) {
      toast.warning(t('purchases.errors.conflictGeneric', { message: err.message }));
      void refreshAll();
      return;
    }
    if (err.status === 403) {
      toast.error(t('purchases.errors.permissionDenied'));
      return;
    }
    toast.error(t('purchases.errors.actionFailed', { message: err.message }));
    return;
  }
  toast.error(
    t('purchases.errors.actionFailed', {
      message: err instanceof Error ? err.message : String(err),
    }),
  );
}

// ── 5. 全部真实 Mutations ──

async function sendQuote(payload: CreatePurchaseQuoteInput) {
  const projectId = payload.projectId;
  const slot = 'quote-create:' + projectId;
  const key = locker.acquire(slot);
  pendingQuotes.set(projectId, payload);
  try {
    const res = await createPurchaseQuoteVersion(payload, key);
    pendingQuotes.delete(projectId);
    locker.release(slot);
    return { res, projectId };
  } catch (error) {
    if (!locker.settleError(slot, error)) pendingQuotes.delete(projectId);
    throw error;
  }
}

const createQuoteMutation = useMutation({
  mutationFn: async () => {
    if (!props.projectId || !canMutateQuotes.value) throw new Error('Missing projectId');
    const projectId = props.projectId;
    const pending = pendingQuotes.get(projectId);
    if (pending) return sendQuote(pending);
    const convId = form.conversationId.trim();
    const bindHash = form.recipientBindingHash.trim().toLowerCase();
    if (!UUID_RE.test(convId) || !HEX64_RE.test(bindHash)) {
      throw new Error(t('purchases.quotes.form.validationConversation'));
    }

    const validUntil = dayjs(form.validUntilDate).endOf('day');
    if (!validUntil.isValid() || !validUntil.isAfter(dayjs())) {
      throw new Error(t('purchases.quotes.form.validationValidUntil'));
    }

    const models = parseList(form.modelsText);
    const qtyMin = form.qtyMin.trim();
    const qtyMax = form.qtyMax.trim();
    const qtyUnit = form.qtyUnit.trim();
    const unitPrice = form.unitPrice.trim();
    const totalPrice = form.totalPrice.trim();
    const leadVal = form.leadTimeValue.trim();
    const leadStart = form.leadTimeStart.trim();
    const namedPlace = form.namedPlace.trim();
    const paymentTerms = form.paymentTerms.trim();
    const currency = form.currency.trim().toUpperCase();
    const incoterm = form.incoterm.trim();

    if (
      (qtyMin && (!DECIMAL_RE.test(qtyMin) || Number(qtyMin) <= 0)) ||
      (qtyMax && (!DECIMAL_RE.test(qtyMax) || Number(qtyMax) <= 0)) ||
      (unitPrice && (!DECIMAL_RE.test(unitPrice) || Number(unitPrice) <= 0)) ||
      (totalPrice && (!DECIMAL_RE.test(totalPrice) || Number(totalPrice) <= 0))
    ) {
      throw new Error(t('purchases.quotes.form.validationDecimal'));
    }

    const hasQuantity = Boolean(qtyMin && qtyUnit);
    const hasPrice = Boolean(unitPrice);
    const hasLeadTime = Boolean(leadVal && Number.isSafeInteger(Number(leadVal)) && Number(leadVal) > 0 && leadStart);
    const termsComplete = Boolean(
      hasQuantity &&
        /^[A-Z]{3}$/.test(currency) &&
        hasPrice &&
        incoterm &&
        namedPlace &&
        hasLeadTime &&
        paymentTerms,
    );

    if (!termsComplete && pendingFiles.value.length === 0) {
      throw new Error(t('purchases.quotes.form.validationTermsOrAttachment'));
    }
    if (form.confirmImmediately && (!termsComplete || models.length === 0)) {
      throw new Error(t('purchases.quotes.form.validationConfirmIncomplete'));
    }
    if (form.specialDiscount && !form.specialDiscountReason.trim()) {
      throw new Error(t('purchases.quotes.form.validationSpecialReason'));
    }

    // 再次执行附件批次硬校验并编码 Base64
    let encodedAttachments: CreatePurchaseQuoteInput['attachments'];
    if (pendingFiles.value.length > 0) {
      const check = validateQuoteAttachmentBatch(
        pendingFiles.value.map((f) => ({ name: f.name, size: f.size, type: f.mimeType })),
      );
      if (!check.ok) {
        throw new Error(mapAttachmentValidationError(check.code, check.fileName));
      }
      encodedAttachments = await Promise.all(
        pendingFiles.value.map(async (item) => ({
          filename: item.name,
          mimeType: item.mimeType,
          contentBase64: await fileToBase64(item.file),
        })),
      );
    }

    if (generation !== session.sessionGeneration || projectId !== props.projectId || !open.value || !canMutateQuotes.value) {
      throw new Error(t('purchases.quotes.pausedReadOnlyTip'));
    }
    const payload: CreatePurchaseQuoteInput = {
      ...(form.quoteId && UUID_RE.test(form.quoteId) ? { quoteId: form.quoteId } : {}),
      projectId: props.projectId,
      conversationId: convId,
      ...(form.channelAccountId && UUID_RE.test(form.channelAccountId)
        ? { channelAccountId: form.channelAccountId }
        : {}),
      recipientBindingHash: bindHash,
      modelOrOfferingRefs: models,
      ...(hasQuantity
        ? {
            quantityTerms: {
              min: qtyMin,
              ...(qtyMax ? { max: qtyMax } : {}),
              unit: qtyUnit,
            },
          }
        : {}),
      ...(currency && /^[A-Z]{3}$/.test(currency) ? { currency } : {}),
      ...(hasPrice
        ? {
            priceTerms: {
              unitPrice,
              ...(totalPrice ? { totalPrice } : {}),
              ...(form.priceBasis.trim() ? { basis: form.priceBasis.trim() } : {}),
            },
          }
        : {}),
      ...(incoterm ? { incoterm } : {}),
      ...(namedPlace ? { namedPlace } : {}),
      ...(hasLeadTime
        ? {
            leadTimeTerms: {
              value: Number(leadVal),
              unit: form.leadTimeUnit,
              startEvent: leadStart,
            },
          }
        : {}),
      ...(paymentTerms ? { paymentTerms } : {}),
      validUntil: validUntil.toISOString(),
      specialDiscount: form.specialDiscount,
      ...(form.specialDiscount && form.specialDiscountReason.trim()
        ? { specialDiscountReason: form.specialDiscountReason.trim() }
        : {}),
      ...(form.renderedSummary.trim() ? { renderedSummary: form.renderedSummary.trim() } : {}),
      ...(encodedAttachments && encodedAttachments.length > 0
        ? { attachments: encodedAttachments }
        : {}),
      confirmImmediately: form.confirmImmediately,
    };

    return sendQuote(payload);
  },
  onSuccess: async ({ res, projectId }) => {
    if (projectId !== props.projectId || generation !== session.sessionGeneration) return;
    if (res.status === 'confirmed') {
      toast.success(t('purchases.quotes.form.createdConfirmedToast', { revision: res.revision }));
    } else if (res.status === 'pending_approval') {
      toast.success(
        t('purchases.quotes.form.createdPendingApprovalToast', { revision: res.revision }),
      );
    } else {
      toast.success(t('purchases.quotes.form.createdDraftToast', { revision: res.revision }));
    }
    resetCreateForm();
    activeTab.value = 'list';
    await refreshAll();
  },
  onError: (err) => {
    handleQuoteError(err);
  },
});

function cancelCreateQuote() {
  resetCreateForm();
  activeTab.value = 'list';
}

const confirmQuoteMutation = useMutation({
  mutationFn: (quoteVersionId: string) => {
    const commandId = locker.acquire(`quote-confirm:${quoteVersionId}`);
    return confirmPurchaseQuoteVersion(quoteVersionId, commandId);
  },
  onSuccess: async (res, quoteVersionId) => {
    locker.release(`quote-confirm:${quoteVersionId}`);
    if (res.requiresAdminApproval || res.status === 'pending_approval') {
      toast.success(t('purchases.quotes.confirmPendingApprovalToast'));
    } else {
      toast.success(t('purchases.quotes.confirmSuccessToast'));
    }
    await refreshAll();
  },
  onError: (err, quoteVersionId) => {
    locker.settleError(`quote-confirm:${quoteVersionId}`, err);
    handleQuoteError(err);
  },
});

const approveQuoteMutation = useMutation({
  mutationFn: (quoteVersionId: string) => {
    // 硬守卫：非 Admin 绝不触发 /approve，零 403
    if (!canApproveSpecialDiscount.value) {
      return Promise.reject(
        new ApiError({ status: 403, code: 'FORBIDDEN', message: t('purchases.errors.permissionDenied') }),
      );
    }
    const commandId = locker.acquire(`quote-approve:${quoteVersionId}`);
    return approvePurchaseQuoteVersion(quoteVersionId, commandId);
  },
  onSuccess: async (_res, quoteVersionId) => {
    locker.release(`quote-approve:${quoteVersionId}`);
    toast.success(t('purchases.quotes.approveSuccessToast'));
    await refreshAll();
  },
  onError: (err, quoteVersionId) => {
    locker.settleError(`quote-approve:${quoteVersionId}`, err);
    handleQuoteError(err);
  },
});

// 撤回弹窗状态
const revokeDialogOpen = ref(false);
const revokeTarget = ref<PurchaseQuoteVersionView | null>(null);
const revokeReason = ref('');
let revokeActiveSlot: string | null = null;

function openRevokeDialog(quote: PurchaseQuoteVersionView) {
  revokeActiveSlot = null;
  revokeTarget.value = quote;
  revokeReason.value = '';
  revokeDialogOpen.value = true;
}

const revokeQuoteMutation = useMutation({
  mutationFn: () => {
    if (!revokeTarget.value) throw new Error('Missing quote target');
    const reason = revokeReason.value.trim();
    if (!reason) throw new Error(t('purchases.quotes.revokeReasonRequired'));
    const slotKey = `quote-revoke:${revokeTarget.value.id}`;
    revokeActiveSlot = slotKey;
    const commandId = locker.acquire(slotKey);
    return revokePurchaseQuoteVersion(revokeTarget.value.id, reason, commandId);
  },
  onSuccess: async () => {
    if (revokeActiveSlot) {
      locker.release(revokeActiveSlot);
      revokeActiveSlot = null;
    }
    toast.success(t('purchases.quotes.revokeSuccessToast'));
    revokeDialogOpen.value = false;
    revokeTarget.value = null;
    await refreshAll();
  },
  onError: (err) => {
    if (revokeActiveSlot) {
      locker.settleError(revokeActiveSlot, err);
      revokeActiveSlot = null;
    }
    handleQuoteError(err);
  },
});

// 外部发送弹窗状态
const externalDialogOpen = ref(false);
const externalTarget = ref<PurchaseQuoteVersionView | null>(null);
const externalChannelNote = ref('');
let externalActiveSlot: string | null = null;

function openExternalDialog(quote: PurchaseQuoteVersionView) {
  externalActiveSlot = null;
  externalTarget.value = quote;
  externalChannelNote.value = '';
  externalDialogOpen.value = true;
}

const externalDispatchMutation = useMutation({
  mutationFn: () => {
    if (!externalTarget.value) throw new Error('Missing quote target');
    const note = externalChannelNote.value.trim();
    if (!note) throw new Error(t('purchases.quotes.externalNoteRequired'));
    const slotKey = `quote-external:${externalTarget.value.id}`;
    externalActiveSlot = slotKey;
    const idemKey = locker.acquire(slotKey);
    return recordQuoteExternalDispatch(
      externalTarget.value.id,
      {
        idempotencyKey: idemKey,
        conversationId: externalTarget.value.conversationId,
        recipientBindingHash: externalTarget.value.recipientBindingHash,
        externalChannelNote: note,
      },
      idemKey,
    );
  },
  onSuccess: async () => {
    if (externalActiveSlot) {
      locker.release(externalActiveSlot);
      externalActiveSlot = null;
    }
    toast.success(t('purchases.quotes.externalDispatchSuccessToast'));
    externalDialogOpen.value = false;
    externalTarget.value = null;
    await refreshAll();
  },
  onError: (err) => {
    if (externalActiveSlot) {
      locker.settleError(externalActiveSlot, err);
      externalActiveSlot = null;
    }
    handleQuoteError(err);
  },
});

// 客户确认 Mutation
const customerConfirmedMutation = useMutation({
  mutationFn: (dispatchId: string) => {
    const commandId = locker.acquire(`quote-customer-confirm:${dispatchId}`);
    return markQuoteDispatchCustomerConfirmed(dispatchId, commandId);
  },
  onSuccess: async (_res, dispatchId) => {
    locker.release(`quote-customer-confirm:${dispatchId}`);
    toast.success(t('purchases.quotes.customerConfirmedToast'));
    await refreshAll();
  },
  onError: (err, dispatchId) => {
    locker.settleError(`quote-customer-confirm:${dispatchId}`, err);
    handleQuoteError(err);
  },
});

// 记录报价结果弹窗状态
const outcomeDialogOpen = ref(false);
const outcomeQuoteTarget = ref<PurchaseQuoteVersionView | null>(null);
const outcomeDispatchTarget = ref<PurchaseQuoteDispatchView | null>(null);
const outcomeEvidence = ref('');
let outcomeActiveSlot: string | null = null;

function openRecordOutcomeDialog(
  quote: PurchaseQuoteVersionView,
  dispatch: PurchaseQuoteDispatchView,
) {
  outcomeActiveSlot = null;
  outcomeQuoteTarget.value = quote;
  outcomeDispatchTarget.value = dispatch;
  outcomeEvidence.value = '';
  outcomeDialogOpen.value = true;
}

const recordOutcomeMutation = useMutation({
  mutationFn: () => {
    if (!outcomeQuoteTarget.value || !outcomeDispatchTarget.value) {
      throw new Error('Missing dispatch target');
    }
    const evidence = outcomeEvidence.value.trim();
    if (!evidence) throw new Error(t('purchases.quotes.recordOutcomeEvidenceRequired'));
    const slotKey = `quote-outcome:${outcomeQuoteTarget.value.id}:${outcomeDispatchTarget.value.id}`;
    outcomeActiveSlot = slotKey;
    const commandId = locker.acquire(slotKey);
    return recordQuoteOutcome(
      outcomeQuoteTarget.value.id,
      {
        commandId,
        dispatchId: outcomeDispatchTarget.value.id,
        evidence,
      },
      commandId,
    );
  },
  onSuccess: async () => {
    if (outcomeActiveSlot) {
      locker.release(outcomeActiveSlot);
      outcomeActiveSlot = null;
    }
    toast.success(t('purchases.quotes.recordOutcomeSuccessToast'));
    outcomeDialogOpen.value = false;
    outcomeQuoteTarget.value = null;
    outcomeDispatchTarget.value = null;
    await refreshAll();
  },
  onError: (err) => {
    if (outcomeActiveSlot) {
      locker.settleError(outcomeActiveSlot, err);
      outcomeActiveSlot = null;
    }
    handleQuoteError(err);
  },
});

function quoteStatusTone(
  status: PurchaseQuoteStatus,
): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'approved':
    case 'confirmed':
      return 'success';
    case 'pending_approval':
      return 'warning';
    case 'revoked':
      return 'danger';
    case 'superseded':
      return 'neutral';
    case 'draft':
    default:
      return 'info';
  }
}

function dispatchStateLabel(state: string): string {
  const map: Record<string, string> = {
    prepared: t('purchases.quotes.dispatchStates.prepared'),
    accepted: t('purchases.quotes.dispatchStates.accepted'),
    device_submitted: t('purchases.quotes.dispatchStates.device_submitted'),
    partial: t('purchases.quotes.dispatchStates.partial'),
    unknown: t('purchases.quotes.dispatchStates.unknown'),
    action_required: t('purchases.quotes.dispatchStates.action_required'),
    failed: t('purchases.quotes.dispatchStates.failed'),
    external_recorded: t('purchases.quotes.dispatchStates.external_recorded'),
  };
  return map[state] ?? state;
}

function canRecordExternal(quote: PurchaseQuoteVersionView): boolean {
  if (!canMutateQuotes.value || quote.expired) return false;
  if (quote.specialDiscount) return quote.status === 'approved';
  return quote.status === 'confirmed' || quote.status === 'approved';
}

function canRevoke(quote: PurchaseQuoteVersionView): boolean {
  if (!canMutateQuotes.value) return false;
  return (
    quote.status === 'draft' ||
    quote.status === 'confirmed' ||
    quote.status === 'pending_approval' ||
    quote.status === 'approved'
  );
}
</script>

<template>
  <UiDrawer
    v-model:open="open"
    :title="drawerTitle"
    :description="t('purchases.quotes.drawerDesc')"
    size="lg"
  >
    <div class="space-y-5">
      <div v-if="pendingQuote && !createQuoteMutation.isPending.value" class="gs-panel-brass p-3 text-sm">
        <p>{{ t('purchases.checkIntent') }}</p>
        <UiButton v-if="canMutateQuotes" size="xs" :loading="createQuoteMutation.isPending.value"
          @click="createQuoteMutation.mutate()">{{ t('purchases.replayQuote') }}</UiButton>
      </div>
      <!-- 暂停态只读提示 -->
      <div
        v-if="mode === 'paused'"
        class="gs-panel-brass flex items-start gap-2.5 px-3.5 py-3 text-xs"
      >
        <AlertTriangle :size="15" class="mt-0.5 shrink-0" aria-hidden="true" />
        <p>{{ t('purchases.quotes.pausedReadOnlyTip') }}</p>
      </div>

      <!-- 路由直达但当前页项目未命中时温和提示 -->
      <div
        v-else-if="!project && projectId"
        class="gs-panel-maritime flex items-start gap-2.5 px-3.5 py-3 text-xs"
      >
        <GainosOpticalIcon name="quotes" :size="16" class="mt-0.5 shrink-0" />
        <p>{{ t('purchases.quotes.projectNotFoundTip') }}</p>
      </div>

      <section v-if="project" class="flex flex-wrap items-center gap-3">
        <EntityAvatar kind="company" :name="project.buyerName || project.title" />
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="truncate text-sm font-semibold text-ink-primary">{{ project.title }}</span>
            <UiBadge tone="neutral">
              {{ safeT(`purchases.states.${project.state}`, project.state) }}
            </UiBadge>
            <span class="gs-triad-slate gs-tabular">
              {{ t('purchases.board.versionTag', { version: project.version }) }}
            </span>
          </div>
          <p class="text-xs text-ink-secondary">
            {{ t('purchases.quotes.fields.buyer') }} · {{ project.buyerName || t('purchases.board.unconfirmedBuyer') }}
          </p>
        </div>

        <UiButton
          variant="outline"
          size="xs"
          :loading="quotesQuery.isFetching.value"
          @click="quotesQuery.refetch()"
        >
          <RefreshCw :size="13" aria-hidden="true" />
          {{ t('purchases.quotes.refreshBtn') }}
        </UiButton>
      </section>

      <!-- 页签：报价版本列表 / 新建报价版本 -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <UiTabs variant="underline" v-model="activeTab" :items="drawerTabs" />
        <UiButton
          v-if="!project"
          variant="outline"
          size="xs"
          :loading="quotesQuery.isFetching.value"
          @click="quotesQuery.refetch()"
        >
          <RefreshCw :size="13" aria-hidden="true" />
          {{ t('purchases.quotes.refreshBtn') }}
        </UiButton>
      </div>

      <!-- ==================== TAB 1: 报价版本列表 ==================== -->
      <div v-if="activeTab === 'list'" class="space-y-4">
        <!-- 状态过滤芯片 -->
        <div class="flex flex-wrap items-center gap-1.5">
          <button
            v-for="opt in statusFilterOptions"
            :key="opt.value"
            type="button"
            :aria-pressed="statusFilter === opt.value"
            class="cursor-pointer rounded-sm px-2.5 py-1 text-xs font-medium transition-colors"
            :class="
              statusFilter === opt.value
                ? 'bg-brand-tint text-brand-ink'
                : 'bg-surface text-ink-secondary hover:bg-surface-hover hover:text-ink-primary'
            "
            @click="statusFilter = opt.value"
          >
            {{ opt.label }}
          </button>
        </div>

        <!-- 加载态 -->
        <div
          v-if="quotesQuery.isPending.value"
          class="flex items-center justify-center gap-2.5 py-12 text-xs text-ink-muted"
        >
          <RefreshCw :size="15" class="animate-spin" aria-hidden="true" />
          <span>{{ t('purchases.quotes.loading') }}</span>
        </div>

        <!-- 加载失败 -->
        <div
          v-else-if="quotesQuery.isError.value"
          class="gs-panel-cinnabar flex items-center justify-between gap-3 px-4 py-3 text-xs"
        >
          <span>{{ t('purchases.quotes.loadFailed') }}</span>
          <UiButton variant="outline" size="xs" @click="quotesQuery.refetch()">
            {{ t('purchases.retry') }}
          </UiButton>
        </div>

        <!-- 空态 -->
        <div
          v-else-if="filteredQuotes.length === 0"
          class="flex flex-col items-center justify-center px-6 py-12 text-center"
        >
          <GainosOpticalIcon name="quotes" :size="36" />
          <h4 class="mt-3 text-sm font-semibold text-ink-primary">
            {{ t('purchases.quotes.emptyTitle') }}
          </h4>
          <p class="mt-1 max-w-sm text-xs text-ink-secondary">
            {{ t('purchases.quotes.emptyDesc') }}
          </p>
          <UiButton
            v-if="canMutateQuotes"
            class="mt-4"
            size="sm"
            @click="activeTab = 'create'"
          >
            <FilePlus2 :size="14" aria-hidden="true" />
            {{ t('purchases.quotes.tabCreate') }}
          </UiButton>
        </div>

        <div v-else class="divide-y divide-border-default">
          <article
            v-for="quote in filteredQuotes"
            :key="quote.id"
            class="min-w-0 space-y-4 bg-surface py-6 [overflow-wrap:anywhere] first:pt-2"
          >
            <!-- 版本头信息 -->
            <div class="flex flex-wrap items-start justify-between gap-2.5 border-b border-border-subtle pb-3">
              <div class="min-w-0 flex-1 space-y-2">
                <h3 class="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink-primary">
                  <span>{{ t('purchases.quotes.fields.quoteNumber') }}</span>
                  <span class="select-all font-mono text-xs font-medium">{{ quote.quoteId }}</span>
                </h3>
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="gs-tabular mr-1 text-sm font-semibold text-ink-primary">
                    {{ t('purchases.quotes.badges.revision', { revision: quote.revision }) }}
                  </span>
                  <UiBadge :tone="quoteStatusTone(quote.status)" dot>
                    {{ safeT(`purchases.quotes.status.${quote.status}`, quote.status) }}
                  </UiBadge>
                  <span v-if="quote.termsComplete" class="gs-triad-mint">
                    {{ t('purchases.quotes.badges.termsComplete') }}
                  </span>
                  <span v-else class="gs-triad-slate">
                    {{ t('purchases.quotes.badges.fileDraft') }}
                  </span>
                  <span v-if="quote.specialDiscount" class="gs-triad-amber">
                    {{ t('purchases.quotes.badges.specialDiscount') }}
                  </span>
                  <UiBadge v-if="quote.expired" tone="danger">
                    {{ t('purchases.quotes.badges.expired') }}
                  </UiBadge>
                </div>
                <p class="text-[11px] text-ink-muted gs-tabular">
                  {{ t('purchases.quotes.fields.createdAt', { time: formatDateTime(quote.createdAt) }) }}
                  ·
                  {{ t('purchases.quotes.badges.validUntil', { date: formatDate(quote.validUntil) }) }}
                </p>
              </div>

              <!-- 修订入口 -->
              <UiButton
                v-if="canMutateQuotes"
                variant="ghost"
                size="xs"
                @click="prefillRevisionFrom(quote)"
              >
                <Copy :size="13" aria-hidden="true" />
                {{ t('purchases.quotes.actions.reviseBtn') }}
              </UiButton>
            </div>

            <!-- A single set of terms covers all model references in this revision. -->
            <div class="flex items-center gap-2.5">
              <EntityAvatar kind="company" size="sm" :name="quote.buyerName || t('purchases.board.unconfirmedBuyer')" />
              <div>
                <p class="text-sm font-semibold">{{ quote.buyerName || t('purchases.board.unconfirmedBuyer') }}</p>
                <p class="text-xs text-ink-muted">{{ quote.projectTitle }}</p>
              </div>
            </div>
            <dl class="gs-tabular grid grid-cols-2 gap-3 border-y border-border-subtle bg-shell/60 p-3 text-xs sm:grid-cols-[1.4fr_1fr_1fr_1fr]">
              <div>
                <dt class="text-ink-muted">{{ t('purchases.quotes.fields.models') }}</dt>
                <dd class="mt-1.5 font-semibold">{{ quote.modelOrOfferingRefs.join(' · ') || '—' }}</dd>
              </div>
              <div>
                <dt class="text-ink-muted">{{ t('purchases.quotes.fields.quantity') }}</dt>
                <dd class="mt-1.5 font-medium">
                  <template v-if="quote.quantityTerms">
                    {{ quote.quantityTerms.min }}{{ quote.quantityTerms.max ? ' – ' + quote.quantityTerms.max : '' }}
                    {{ quote.quantityTerms.unit }}
                    <span v-if="quote.quantityTerms.note" class="block text-ink-secondary">{{ quote.quantityTerms.note }}</span>
                  </template>
                  <template v-else>—</template>
                </dd>
              </div>
              <div class="sm:text-right">
                <dt class="text-ink-muted">{{ t('purchases.quotes.fields.unitPrice') }}</dt>
                <dd class="mt-1.5 font-medium">
                  <template v-if="quote.priceTerms?.unitPrice">{{ quote.currency }} {{ quote.priceTerms.unitPrice }}</template>
                  <template v-else>—</template>
                </dd>
              </div>
              <div class="text-right">
                <dt class="text-ink-muted">{{ t('purchases.quotes.fields.totalPrice') }}</dt>
                <dd class="mt-1 text-sm font-bold text-brand-primary">
                  <template v-if="quote.priceTerms?.totalPrice">{{ quote.currency }} {{ quote.priceTerms.totalPrice }}</template>
                  <template v-else>—</template>
                </dd>
              </div>
              <div v-if="quote.priceTerms?.basis || quote.priceTerms?.note" class="col-span-full">
                <dt class="text-ink-muted">{{ t('purchases.quotes.form.priceBasisLabel') }}</dt>
                <dd>{{ [quote.priceTerms.basis, quote.priceTerms.note].filter(Boolean).join(' · ') }}</dd>
              </div>
            </dl>

            <section v-if="quote.specialDiscount" class="space-y-2 rounded-md border border-border-tray-warm bg-tray-warm p-3 text-xs">
              <h4 class="font-semibold text-brand-ink">{{ t('purchases.quotes.badges.specialDiscount') }}</h4>
              <div class="gs-tabular grid grid-cols-[1fr_1fr_1fr] items-baseline gap-2">
                <span class="text-ink-muted">{{ t('purchases.quotes.fields.price') }}</span>
                <span class="text-right text-ink-muted">{{ t('purchases.quotes.fields.unitPrice') }}</span>
                <span class="text-right text-ink-muted">{{ t('purchases.quotes.fields.totalPrice') }}</span>
                <template v-for="version in discountRevisions(quote)" :key="version.id">
                  <span>{{ version.id === quote.id
                    ? t('purchases.quotes.fields.currentRevision', { revision: version.revision })
                    : t('purchases.quotes.fields.previousRevision', { revision: version.revision }) }}</span>
                  <span class="text-right">{{ version.priceTerms?.unitPrice ? [version.currency, version.priceTerms.unitPrice].join(' ') : '—' }}</span>
                  <span class="text-right" :class="version.id === quote.id ? 'font-bold text-brand-primary' : ''">
                    {{ version.priceTerms?.totalPrice ? [version.currency, version.priceTerms.totalPrice].join(' ') : '—' }}
                  </span>
                </template>
              </div>
              <p v-if="quote.specialDiscountReason" class="border-t border-border-tray-warm pt-2 leading-relaxed">
                <strong>{{ t('purchases.quotes.fields.specialDiscountReason') }}</strong> · {{ quote.specialDiscountReason }}
              </p>
            </section>

            <dl class="grid grid-cols-1 gap-x-4 gap-y-3 text-xs leading-relaxed sm:grid-cols-2">
              <div>
                <dt class="text-ink-muted">{{ t('purchases.quotes.fields.incoterm') }}</dt>
                <dd class="mt-0.5 text-ink-primary">
                  {{ quote.incoterm || '—' }}
                  <span v-if="quote.namedPlace" class="text-ink-secondary"> · {{ quote.namedPlace }}</span>
                </dd>
              </div>

              <div>
                <dt class="text-ink-muted">{{ t('purchases.quotes.fields.leadTime') }}</dt>
                <dd class="mt-0.5 text-ink-primary gs-tabular">
                  <template v-if="quote.leadTimeTerms">
                    {{ quote.leadTimeTerms.value }}
                    {{ safeT(`purchases.quotes.leadTimeUnits.${quote.leadTimeTerms.unit}`, quote.leadTimeTerms.unit) }}
                    · {{ quote.leadTimeTerms.startEvent }}
                  </template>
                  <span v-else class="text-ink-muted">—</span>
                </dd>
              </div>

              <div class="sm:col-span-2">
                <dt class="text-ink-muted">{{ t('purchases.quotes.fields.paymentTerms') }}</dt>
                <dd class="mt-0.5 text-ink-primary">{{ quote.paymentTerms || '—' }}</dd>
              </div>

              <div v-if="quote.renderedSummary" class="sm:col-span-2">
                <dt class="text-ink-muted">{{ t('purchases.quotes.fields.summary') }}</dt>
                <dd class="mt-1 whitespace-pre-line border-l-2 border-brand-border pl-3 text-sm text-ink-secondary">
                  {{ quote.renderedSummary }}
                </dd>
              </div>

              <div v-if="!quote.specialDiscount && quote.specialDiscountReason" class="sm:col-span-2">
                <dt class="text-brass-ink">{{ t('purchases.quotes.fields.specialDiscountReason') }}</dt>
                <dd class="mt-0.5 text-ink-primary">{{ quote.specialDiscountReason }}</dd>
              </div>

              <div v-if="quote.pendingFields.length > 0" class="sm:col-span-2">
                <dt class="text-brass-ink">{{ t('purchases.quotes.fields.pendingFields') }}</dt>
                <dd class="mt-0.5 text-ink-secondary">{{ quote.pendingFields.join(' / ') }}</dd>
              </div>

              <div v-if="quote.revokeReason" class="sm:col-span-2">
                <dt class="text-cinnabar-ink">{{ t('purchases.quotes.fields.revokeReason') }}</dt>
                <dd class="mt-0.5 text-cinnabar-ink">{{ quote.revokeReason }}</dd>
              </div>
            </dl>

            <!-- 附件列表（安全下载走 getPurchaseQuoteAttachmentUrl） -->
            <div class="border-t border-border-subtle pt-3">
              <div class="mb-2 flex items-center gap-1.5 text-xs font-medium text-ink-secondary">
                <Paperclip :size="13" aria-hidden="true" />
                <span>{{ t('purchases.quotes.fields.attachments', { count: quote.attachments.length }) }}</span>
              </div>
              <div v-if="quote.attachments.length === 0" class="text-xs text-ink-muted">
                {{ t('purchases.quotes.fields.noAttachments') }}
              </div>
              <ul v-else class="space-y-1.5">
                <li
                  v-for="att in quote.attachments"
                  :key="att.id"
                  class="flex items-center justify-between gap-2 rounded-sm border border-border-subtle bg-shell px-3 py-1.5 text-xs"
                >
                  <div class="flex min-w-0 items-center gap-2">
                    <FileTypeIcon v-if="att.mimeType === 'application/pdf' || att.filename.toLowerCase().endsWith('.pdf')" name="pdf" class="shrink-0" />
                    <FileText v-else :size="18" class="shrink-0 text-ink-muted" aria-hidden="true" />
                    <span class="truncate font-medium text-ink-primary">{{ att.filename }}</span>
                    <span class="shrink-0 text-[11px] text-ink-muted gs-tabular">
                      {{ formatBytes(att.byteLength) }}
                    </span>
                  </div>
                  <a
                    :href="getPurchaseQuoteAttachmentUrl(quote.id, att.id)"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-brand-primary hover:underline"
                  >
                    <Download :size="13" aria-hidden="true" />
                    {{ t('purchases.quotes.fields.downloadAttachment') }}
                  </a>
                </li>
              </ul>
            </div>

            <!-- 外发与客户确认记录 -->
            <div class="border-t border-border-subtle pt-3">
              <div class="mb-2 flex items-center gap-1.5 text-xs font-medium text-ink-secondary">
                <Send :size="13" aria-hidden="true" />
                <span>{{ t('purchases.quotes.fields.dispatches', { count: quote.dispatches.length }) }}</span>
              </div>
              <div v-if="quote.dispatches.length === 0" class="text-xs text-ink-muted">
                {{ t('purchases.quotes.fields.noDispatches') }}
              </div>
              <div v-else class="space-y-2">
                <div
                  v-for="dispatch in quote.dispatches"
                  :key="dispatch.id"
                  class="rounded-sm border border-border-subtle bg-shell px-3 py-2.5 text-xs"
                >
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <UiBadge
                        :tone="
                          dispatch.state === 'failed'
                            ? 'danger'
                            : dispatch.state === 'external_recorded' || dispatch.state === 'device_submitted'
                              ? 'success'
                              : 'info'
                        "
                      >
                        {{ dispatchStateLabel(dispatch.state) }}
                      </UiBadge>
                      <span v-if="dispatch.customerConfirmedAt" class="gs-triad-mint">
                        <CheckCircle2 :size="12" aria-hidden="true" />
                        {{ t('purchases.quotes.badges.customerConfirmed') }}
                      </span>
                      <span v-if="dispatch.purchaseEventId" class="gs-triad-slate">
                        {{ t('purchases.quotes.badges.outcomeRecorded') }}
                      </span>
                    </div>
                    <span class="text-[11px] text-ink-muted gs-tabular">
                      {{ formatDateTime(dispatch.createdAt) }}
                    </span>
                  </div>
                  <p v-if="dispatch.externalChannelNote" class="mt-1.5 text-ink-secondary">
                    {{ dispatch.externalChannelNote }}
                  </p>
                  <div
                    v-if="canMutateQuotes && (!dispatch.customerConfirmedAt || !dispatch.purchaseEventId)"
                    class="mt-2 flex flex-wrap items-center gap-2"
                  >
                    <UiButton
                      v-if="!dispatch.customerConfirmedAt"
                      variant="outline"
                      size="xs"
                      :loading="customerConfirmedMutation.isPending.value"
                      @click="customerConfirmedMutation.mutate(dispatch.id)"
                    >
                      <Check :size="12" aria-hidden="true" />
                      {{ t('purchases.quotes.actions.markCustomerConfirmedBtn') }}
                    </UiButton>
                    <UiButton
                      v-if="!dispatch.purchaseEventId"
                      variant="secondary"
                      size="xs"
                      @click="openRecordOutcomeDialog(quote, dispatch)"
                    >
                      <GainosOpticalIcon name="verified" :size="13" />
                      {{ t('purchases.quotes.actions.recordOutcomeBtn') }}
                    </UiButton>
                  </div>
                </div>
              </div>
            </div>

            <!-- 版本级闭环操作栏 -->
            <div
              v-if="canMutateQuotes || (quote.status === 'pending_approval' && !canApproveSpecialDiscount)"
              class="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-3"
            >
              <!-- 确认版本（草稿态） -->
              <UiButton
                v-if="canMutateQuotes && quote.status === 'draft'"
                variant="primary"
                size="xs"
                :loading="confirmQuoteMutation.isPending.value"
                @click="confirmQuoteMutation.mutate(quote.id)"
              >
                <CheckCircle2 :size="13" aria-hidden="true" />
                {{ t('purchases.quotes.actions.confirmBtn') }}
              </UiButton>

              <!-- 管理员审批（待审批态，严格仅 Admin 可见，Member 彻底隐藏零 403！） -->
              <UiButton
                v-if="quote.status === 'pending_approval' && canApproveSpecialDiscount && mode === 'active'"
                variant="emerald"
                size="xs"
                :loading="approveQuoteMutation.isPending.value"
                @click="approveQuoteMutation.mutate(quote.id)"
              >
                <ShieldCheck :size="13" aria-hidden="true" />
                {{ t('purchases.quotes.actions.approveBtn') }}
              </UiButton>
              <span
                v-else-if="quote.status === 'pending_approval' && !canApproveSpecialDiscount"
                class="gs-triad-amber"
              >
                {{ t('purchases.quotes.badges.awaitingAdminApproval') }}
              </span>

              <!-- 记录外部发送（已确认/已审批且未过期） -->
              <UiButton
                v-if="canRecordExternal(quote)"
                variant="outline"
                size="xs"
                @click="openExternalDialog(quote)"
              >
                <Send :size="13" aria-hidden="true" />
                {{ t('purchases.quotes.actions.externalDispatchBtn') }}
              </UiButton>

              <!-- 撤回版本 -->
              <UiButton
                v-if="canRevoke(quote)"
                variant="ghost"
                size="xs"
                class="text-cinnabar-ink hover:bg-cinnabar-bg"
                @click="openRevokeDialog(quote)"
              >
                <XCircle :size="13" aria-hidden="true" />
                {{ t('purchases.quotes.actions.revokeBtn') }}
              </UiButton>
            </div>
          </article>
        </div>
      </div>

      <!-- ==================== TAB 2: 新建报价版本 ==================== -->
      <form
        v-else-if="activeTab === 'create' && canMutateQuotes && (!pendingQuote || createQuoteMutation.isPending.value)"
        class="space-y-4"
        @submit.prevent="!pendingQuote && createQuoteMutation.mutate()"
      >
        <!-- 修订提示 -->
        <div
          v-if="form.quoteId"
          class="gs-panel-maritime flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
        >
          <span>{{ t('purchases.quotes.form.reviseBanner') }}</span>
          <UiButton variant="outline" size="xs" @click="resetCreateForm">
            {{ t('purchases.quotes.form.clearReviseBtn') }}
          </UiButton>
        </div>

        <!-- 对外报价合规提醒 -->
        <div class="gs-panel-brass flex items-start gap-2 px-3.5 py-2.5 text-xs">
          <GainosOpticalIcon name="shield" :size="15" class="mt-0.5 shrink-0" />
          <p>{{ t('purchases.quotes.form.complianceNotice') }}</p>
        </div>

        <!-- 关联客户会话 -->
        <div class="space-y-3 border-t border-border-subtle pt-4">
          <div class="space-y-1.5">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.quotes.form.conversationLabel') }}
            </label>
            <div v-if="conversationsQuery.isPending.value" class="text-xs text-ink-muted">
              {{ t('purchases.quotes.form.conversationLoading') }}
            </div>
            <UiSelect
              v-else-if="conversationOptions.length > 0"
              v-model="form.conversationId"
              :options="conversationOptions"
              :placeholder="t('purchases.quotes.form.conversationPlaceholder')"
              class="w-full"
            />
            <p v-else class="text-xs text-ink-muted">
              {{ t('purchases.quotes.form.conversationEmptyHint') }}
            </p>
          </div>

          <button
            type="button"
            class="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-ink-secondary hover:text-ink-primary"
            @click="showAdvancedBinding = !showAdvancedBinding"
          >
            <ChevronUp v-if="showAdvancedBinding" :size="13" aria-hidden="true" />
            <ChevronDown v-else :size="13" aria-hidden="true" />
            {{ t('purchases.quotes.form.advancedToggle') }}
          </button>

          <div v-if="showAdvancedBinding || conversationOptions.length === 0" class="grid grid-cols-1 gap-3 pt-1">
            <div class="space-y-1">
              <label class="block text-xs text-ink-secondary">
                {{ t('purchases.quotes.form.conversationIdLabel') }}
              </label>
              <UiInput v-model="form.conversationId" class="font-mono text-xs" />
            </div>
            <div class="space-y-1">
              <label class="block text-xs text-ink-secondary">
                {{ t('purchases.quotes.form.recipientHashLabel') }}
              </label>
              <UiInput v-model="form.recipientBindingHash" class="font-mono text-xs" />
            </div>
          </div>
        </div>

        <!-- 商业条款主表单 -->
        <div class="space-y-3.5 border-t border-border-subtle pt-4">
          <div class="space-y-1.5">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.quotes.form.modelsLabel') }}
            </label>
            <textarea
              v-model="form.modelsText"
              rows="2"
              :placeholder="t('purchases.quotes.form.modelsPlaceholder')"
              class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
            />
          </div>

          <!-- 币种 / 单价 / 总价 -->
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.quotes.form.currencyLabel') }}
              </label>
              <UiSelect v-model="form.currency" :options="CURRENCY_OPTIONS" class="h-10 w-full" />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.quotes.form.unitPriceLabel') }}
              </label>
              <UiInput
                v-model="form.unitPrice"
                class="gs-tabular text-right"
                :aria-label="t('purchases.quotes.form.unitPriceLabel')"
                inputmode="decimal"
                :placeholder="t('purchases.quotes.form.unitPricePlaceholder')"
              />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.quotes.form.totalPriceLabel') }}
              </label>
              <UiInput
                v-model="form.totalPrice"
                class="gs-tabular text-right font-semibold text-brand-primary"
                :aria-label="t('purchases.quotes.form.totalPriceLabel')"
                inputmode="decimal"
                :placeholder="t('purchases.quotes.form.totalPricePlaceholder')"
              />
            </div>
          </div>

          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.quotes.form.priceBasisLabel') }}
            </label>
            <UiInput
              v-model="form.priceBasis"
              :placeholder="t('purchases.quotes.form.priceBasisPlaceholder')"
            />
          </div>

          <!-- 数量条款 -->
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.quotes.form.qtyMinLabel') }}
              </label>
              <UiInput
                v-model="form.qtyMin"
                inputmode="decimal"
                :placeholder="t('purchases.quotes.form.qtyMinPlaceholder')"
              />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.quotes.form.qtyMaxLabel') }}
              </label>
              <UiInput
                v-model="form.qtyMax"
                inputmode="decimal"
                :placeholder="t('purchases.quotes.form.qtyMaxPlaceholder')"
              />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.quotes.form.qtyUnitLabel') }}
              </label>
              <UiInput
                v-model="form.qtyUnit"
                :placeholder="t('purchases.quotes.form.qtyUnitPlaceholder')"
              />
            </div>
          </div>

          <!-- 贸易条款与地点 -->
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.quotes.form.incotermLabel') }}
              </label>
              <UiSelect v-model="form.incoterm" :options="INCOTERM_OPTIONS" class="h-10 w-full" />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.quotes.form.namedPlaceLabel') }}
              </label>
              <UiInput
                v-model="form.namedPlace"
                :placeholder="t('purchases.quotes.form.namedPlacePlaceholder')"
              />
            </div>
          </div>

          <!-- 交期条款 -->
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.quotes.form.leadTimeValueLabel') }}
              </label>
              <UiInput
                v-model="form.leadTimeValue"
                inputmode="numeric"
                :placeholder="t('purchases.quotes.form.leadTimeValuePlaceholder')"
              />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.quotes.form.leadTimeUnitLabel') }}
              </label>
              <UiSelect
                v-model="form.leadTimeUnit"
                :options="leadTimeUnitOptions"
                class="h-10 w-full"
              />
            </div>
            <div class="space-y-1">
              <label class="block text-xs font-medium text-ink-secondary">
                {{ t('purchases.quotes.form.validUntilLabel') }}
              </label>
              <UiInput v-model="form.validUntilDate" type="date" />
            </div>
          </div>

          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.quotes.form.leadTimeStartLabel') }}
            </label>
            <UiInput
              v-model="form.leadTimeStart"
              :placeholder="t('purchases.quotes.form.leadTimeStartPlaceholder')"
            />
          </div>

          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.quotes.form.paymentTermsLabel') }}
            </label>
            <UiInput
              v-model="form.paymentTerms"
              :placeholder="t('purchases.quotes.form.paymentTermsPlaceholder')"
            />
          </div>

          <div class="space-y-1">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.quotes.form.summaryLabel') }}
            </label>
            <textarea
              v-model="form.renderedSummary"
              rows="2"
              :placeholder="t('purchases.quotes.form.summaryPlaceholder')"
              class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
            />
          </div>
        </div>

        <!-- 报价附件上传区（严格调用 validateQuoteAttachmentBatch 校验） -->
        <div class="space-y-3 border-t border-border-subtle pt-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p class="text-xs font-semibold text-ink-primary">
                {{ t('purchases.quotes.form.attachmentsLabel') }}
              </p>
              <p class="mt-0.5 text-[11px] text-ink-muted">
                {{ t('purchases.quotes.form.attachmentsAllowedHint') }}
              </p>
            </div>
            <input
              ref="fileInputRef"
              type="file"
              multiple
              :accept="ACCEPTED_MIMES"
              class="hidden"
              @change="handleFileSelect"
            />
            <UiButton
              variant="outline"
              size="xs"
              :disabled="pendingFiles.length >= MAX_ATTACHMENT_COUNT"
              @click="fileInputRef?.click()"
            >
              <Upload :size="13" aria-hidden="true" />
              {{ t('purchases.quotes.form.attachmentsPickBtn') }}
            </UiButton>
          </div>

          <p class="text-[11px] text-ink-secondary gs-tabular">
            {{
              t('purchases.quotes.form.attachmentsQuota', {
                count: pendingFiles.length,
                size: formatBytes(pendingTotalBytes),
              })
            }}
          </p>

          <p v-if="attachmentError" class="rounded-sm bg-cinnabar-bg px-3 py-2 text-xs text-cinnabar-ink">
            {{ attachmentError }}
          </p>

          <ul v-if="pendingFiles.length > 0" class="space-y-1.5">
            <li
              v-for="item in pendingFiles"
              :key="item.id"
              class="flex items-center justify-between gap-2 rounded-sm border border-border-subtle bg-shell px-3 py-1.5 text-xs"
            >
              <div class="flex min-w-0 items-center gap-2">
                <FileTypeIcon v-if="item.mimeType === 'application/pdf' || item.name.toLowerCase().endsWith('.pdf')" name="pdf" class="shrink-0" />
                <FileText v-else :size="18" class="shrink-0 text-ink-muted" aria-hidden="true" />
                <span class="truncate font-medium text-ink-primary">{{ item.name }}</span>
                <span class="shrink-0 text-[11px] text-ink-muted gs-tabular">
                  {{ formatBytes(item.size) }}
                </span>
              </div>
              <UiButton variant="ghost" size="xs" @click="removePendingFile(item.id)">
                <Trash2 :size="13" aria-hidden="true" />
                {{ t('purchases.quotes.form.removeAttachment') }}
              </UiButton>
            </li>
          </ul>
        </div>

        <!-- 特批折扣与立即确认选项 -->
        <div class="space-y-3 border-t border-border-subtle pt-4">
          <label class="flex cursor-pointer items-start gap-2.5 text-xs">
            <input
              v-model="form.specialDiscount"
              type="checkbox"
              class="mt-0.5 size-4 rounded-xs border-border-control"
            />
            <span>
              <span class="block font-medium text-ink-primary">
                {{ t('purchases.quotes.form.specialDiscountLabel') }}
              </span>
              <span class="text-ink-muted">
                {{ t('purchases.quotes.form.specialDiscountHint') }}
              </span>
            </span>
          </label>

          <div v-if="form.specialDiscount" class="space-y-1 pl-6">
            <label class="block text-xs font-medium text-ink-secondary">
              {{ t('purchases.quotes.form.specialDiscountReasonLabel') }}
            </label>
            <UiInput
              v-model="form.specialDiscountReason"
              :placeholder="t('purchases.quotes.form.specialDiscountReasonPlaceholder')"
            />
          </div>

          <label class="flex cursor-pointer items-start gap-2.5 text-xs">
            <input
              v-model="form.confirmImmediately"
              type="checkbox"
              class="mt-0.5 size-4 rounded-xs border-border-control"
            />
            <span>
              <span class="block font-medium text-ink-primary">
                {{ t('purchases.quotes.form.confirmImmediatelyLabel') }}
              </span>
              <span class="text-ink-muted">
                {{ t('purchases.quotes.form.confirmImmediatelyHint') }}
              </span>
            </span>
          </label>
        </div>

        <div class="flex items-center justify-end gap-2.5 pt-1">
          <UiButton variant="outline" size="sm" @click="cancelCreateQuote">
            {{ t('purchases.quotes.actions.cancel') }}
          </UiButton>
          <UiButton
            type="submit"
            variant="primary"
            size="sm"
            :loading="createQuoteMutation.isPending.value"
          >
            {{
              createQuoteMutation.isPending.value
                ? t('purchases.quotes.form.submitting')
                : form.confirmImmediately
                  ? t('purchases.quotes.form.submitConfirmBtn')
                  : t('purchases.quotes.form.submitDraftBtn')
            }}
          </UiButton>
        </div>
      </form>
    </div>
  </UiDrawer>

  <!-- 撤回报价弹窗（UiDialog） -->
  <UiDialog
    v-model:open="revokeDialogOpen"
    :title="
      t('purchases.quotes.revokeDialogTitle', {
        revision: revokeTarget?.revision ?? '',
      })
    "
  >
    <div class="space-y-2">
      <label class="block text-xs font-medium text-ink-secondary">
        {{ t('purchases.quotes.revokeReasonLabel') }}
      </label>
      <textarea
        v-model="revokeReason"
        rows="3"
        :placeholder="t('purchases.quotes.revokeReasonPlaceholder')"
        class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
      />
    </div>
    <template #footer>
      <UiButton variant="outline" size="sm" @click="revokeDialogOpen = false">
        {{ t('purchases.quotes.actions.cancel') }}
      </UiButton>
      <UiButton
        variant="danger"
        size="sm"
        :loading="revokeQuoteMutation.isPending.value"
        @click="revokeQuoteMutation.mutate()"
      >
        {{
          revokeQuoteMutation.isPending.value
            ? t('purchases.quotes.actions.revoking')
            : t('purchases.quotes.actions.revokeBtn')
        }}
      </UiButton>
    </template>
  </UiDialog>

  <!-- 记录外部发送弹窗（UiDialog） -->
  <UiDialog
    v-model:open="externalDialogOpen"
    :title="t('purchases.quotes.externalDispatchTitle')"
    :description="t('purchases.quotes.externalDispatchDesc')"
  >
    <div class="space-y-2">
      <label class="block text-xs font-medium text-ink-secondary">
        {{ t('purchases.quotes.externalNoteLabel') }}
      </label>
      <textarea
        v-model="externalChannelNote"
        rows="3"
        :placeholder="t('purchases.quotes.externalNotePlaceholder')"
        class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
      />
    </div>
    <template #footer>
      <UiButton variant="outline" size="sm" @click="externalDialogOpen = false">
        {{ t('purchases.quotes.actions.cancel') }}
      </UiButton>
      <UiButton
        variant="primary"
        size="sm"
        :loading="externalDispatchMutation.isPending.value"
        @click="externalDispatchMutation.mutate()"
      >
        {{ t('purchases.quotes.actions.submit') }}
      </UiButton>
    </template>
  </UiDialog>

  <!-- 记录报价结果弹窗（UiDialog） -->
  <UiDialog
    v-model:open="outcomeDialogOpen"
    :title="t('purchases.quotes.recordOutcomeTitle')"
  >
    <div class="space-y-2">
      <label class="block text-xs font-medium text-ink-secondary">
        {{ t('purchases.quotes.recordOutcomeEvidenceLabel') }}
      </label>
      <textarea
        v-model="outcomeEvidence"
        rows="3"
        :placeholder="t('purchases.quotes.recordOutcomeEvidencePlaceholder')"
        class="w-full rounded-sm border border-border-default bg-surface px-3 py-2 text-sm text-ink-primary placeholder:text-ink-muted focus-visible:border-brand-vivid focus-visible:outline-none"
      />
    </div>
    <template #footer>
      <UiButton variant="outline" size="sm" @click="outcomeDialogOpen = false">
        {{ t('purchases.quotes.actions.cancel') }}
      </UiButton>
      <UiButton
        variant="primary"
        size="sm"
        :loading="recordOutcomeMutation.isPending.value"
        @click="recordOutcomeMutation.mutate()"
      >
        {{ t('purchases.quotes.actions.submit') }}
      </UiButton>
    </template>
  </UiDialog>
</template>
