<script setup lang="ts">
import { formatDateTime } from '@/utils/format';
import { formatBytes } from '@/utils/format';
import { useMutation, useQueries, useQuery } from '@tanstack/vue-query';
import dayjs from 'dayjs';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FilePlus2,
  FileText,
  Paperclip,
  RefreshCw,
  Send,
  Trash2,
  Upload,
  XCircle,
} from '@lucide/vue';
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowReactive, shallowRef, watch } from 'vue';
import { buyerCountry } from './buyer-country';
import QuoteSheet from './QuoteSheet.vue';
import { dispatchLabelKey, quoteMoney } from './quote-presentation';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { ROUTES } from '@/router/navigation';
import { canDispatchQuote } from '@/domains/inbox/quote';
import {
  fileToBase64,
  getChatConversation,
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
  type PurchaseSourceView,
  type PurchaseQuoteDispatchView,
  type PurchaseQuoteStatus,
  type PurchaseQuoteVersionView,
} from '@/api/domains/purchases';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { companyAvatarProps, EntityAvatar, FileTypeIcon, GainosOpticalIcon } from '@/assets/brand';
import PurchaseContact from './PurchaseContact.vue';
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
import { useWriteIntent } from '@/composables/useWriteIntent';
import { createIdempotencyLocker, createUuidV4 } from '@/utils/id';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  projectId: string | null;
  focusVersion: string | null;
  fromDiscounts: boolean;
  project: PurchaseProjectView | null;
  chatSources: PurchaseSourceView[];
  preferredConversationId: string | null;
  mode: PurchaseMode;
  canWrite: boolean;
  isAdmin: boolean;
}>();

const emit = defineEmits<{
  updated: [];
  backToday: [];
  allVersions: [];
  focusQuote: [version: string];
  source: [source: PurchaseSourceView];
}>();

const { t, te, locale } = useI18n();
const router = useRouter();
const session = useSessionStore();
const generation = session.sessionGeneration;
const write = useWriteIntent();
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

const quoteHeader = ref<HTMLElement | null>(null);
onMounted(() => {
  const el = quoteHeader.value;
  if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: 'start' });
  el?.focus({ preventScroll: true });
});

const activeTab = ref<'list' | 'create'>('list');
const statusFilter = ref<'all' | PurchaseQuoteStatus>('all');
const revisionBase = shallowRef<PurchaseQuoteVersionView | null>(null);
const previewingVersionId = ref<string | null>(null);

// ── 1. 报价列表查询 ──

const quotesQuery = useQuery({
  queryKey: computed(() => queryKeys.purchases.quotes(props.projectId ?? 'none')),
  queryFn: ({ queryKey }) =>
    listPurchaseQuotes({
      projectId: queryKey[2],
      includeFileDrafts: true,
    }),
  enabled: computed(() => open.value && !!props.projectId && props.project?.id === props.projectId),
  staleTime: 0,
  retry: false,
});

const quotes = computed<PurchaseQuoteVersionView[]>(
  () => (quotesQuery.data.value?.quotes ?? []).filter(quote => quote.projectId === props.projectId &&
    quote.sellerCompanyId === props.project?.sellerCompanyId),
);

const selectedVersion = computed(() => {
  if (!props.focusVersion) return null;
  return quotes.value.find(q => q.id === props.focusVersion) ?? null;
});
const canMutateQuotes = computed(() =>
  open.value && generation === session.sessionGeneration && props.mode === 'active' &&
  props.canWrite && props.project?.id === props.projectId && quotesQuery.isSuccess.value &&
  (!props.focusVersion || !!selectedVersion.value),
);
const canCreateQuote = computed(() =>
  canMutateQuotes.value && !!props.project?.buyerId && props.chatSources.length > 0,
);
const quoteError = computed(() => {
  const error = quotesQuery.error.value;
  if (error instanceof ApiError) {
    if (error.status === 404) return t('purchases.quotes.notAvailable');
    if (error.status === 403) return t('purchases.errors.permissionDenied');
  }
  return t('purchases.quotes.loadFailed');
});

const canApproveSpecialDiscount = computed(
  () => props.isAdmin && quotesQuery.data.value?.canApproveSpecialDiscount === true,
);

const filteredQuotes = computed(() => {
  if (props.focusVersion) return selectedVersion.value ? [selectedVersion.value] : [];
  if (statusFilter.value === 'all') return quotes.value;
  return quotes.value.filter((q) => q.status === statusFilter.value);
});

function sourceForQuote(quote: PurchaseQuoteVersionView) {
  const linked = props.chatSources.filter(source => source.threadId === quote.conversationId &&
    source.sellerCompanyId === quote.sellerCompanyId && source.projectIds.includes(quote.projectId));
  return linked.length === 1 ? linked[0] : undefined;
}

const drawerTitle = computed(() => {
  const title = props.project?.title || '';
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
  if (canCreateQuote.value) {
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
    { value: 'superseded', label: t('purchases.quotes.status.superseded') },
    { value: 'revoked', label: t('purchases.quotes.status.revoked') },
  ],
);

// Only resolve current, active purchase links. The first inbox page is not a recipient list.
const chatIds = computed(() => [...new Set(props.chatSources.flatMap(source =>
  source.threadId && UUID_RE.test(source.threadId) ? [source.threadId] : [],
))]);
// Resolve each visible chat once, even if multiple quote versions share the same recipient.
const requestedChats = computed(() => {
  if (!open.value || !quotesQuery.isSuccess.value) return [];
  if (activeTab.value === 'create') return canCreateQuote.value ? chatIds.value : [];
  if (!props.focusVersion) return [];
  const visible = new Set(filteredQuotes.value.map(quote => quote.conversationId));
  return chatIds.value.filter(id => visible.has(id));
});
const chatQueries = useQueries({
  queries: computed(() => requestedChats.value.map(id => ({
    queryKey: queryKeys.inbox.conversation(id),
    queryFn: () => getChatConversation(id),
    retry: false,
    staleTime: 0,
  }))),
});
const loadingRecipients = computed(() => chatQueries.value.some(query => query.isFetching));

function matchesRecipient(chat: ChatConversationView, previous: PurchaseQuoteVersionView | null) {
  const hash = chat.peer?.recipientBindingHash;
  if (!hash || !HEX64_RE.test(hash) || !UUID_RE.test(chat.channelAccountId) ||
      !chat.relatedProjects?.some(project => project.id === props.projectId) ||
      !props.chatSources.some(source => source.threadId === chat.id &&
        (source.account === chat.channelAccountId || chat.verifiedAccountIds?.includes(source.account)))) return false;
  return !previous || (previous.projectId === props.projectId &&
    previous.buyerId === props.project?.buyerId && previous.sellerCompanyId === props.project?.sellerCompanyId &&
    previous.conversationId === chat.id && previous.recipientBindingHash === hash &&
    (!previous.channelAccountId || previous.channelAccountId === chat.channelAccountId ||
      chat.verifiedAccountIds?.includes(previous.channelAccountId) === true));
}

const resolvedChats = computed(() => new Map(chatQueries.value.flatMap(({ data, isSuccess, isFetching }, index) =>
  isSuccess && !isFetching && data && data.id === requestedChats.value[index] ? [[data.id, data] as const] : [],
)));
const conversations = computed(() => [...resolvedChats.value.values()].filter(chat => matchesRecipient(chat, revisionBase.value)));
function originalRecipient(quote: PurchaseQuoteVersionView) {
  const chat = resolvedChats.value.get(quote.conversationId);
  return chat && matchesRecipient(chat, quote) ? chat : null;
}
function originalRecipientLabel(quote: PurchaseQuoteVersionView) {
  const chat = originalRecipient(quote);
  if (chat) return recipientName(chat) + (chat.peer?.unverified ? t('purchases.quotes.nameUnverified') : '');
  const query = chatQueries.value[requestedChats.value.indexOf(quote.conversationId)];
  return query?.isFetching ? t('purchases.quotes.verifyingRecipient') : t('purchases.quotes.unknownRecipient');
}
function recipientName(chat: ChatConversationView) {
  return [...new Set([chat.peer?.title, chat.peer?.stableShortCode, chat.peer?.maskedIdentifier,
    chat.channelDisplayName].filter(Boolean))].join(' · ');
}
const conversationOptions = computed<SelectOption[]>(() =>
  conversations.value.map(chat => ({ value: chat.id, label: recipientName(chat) })),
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
  revisionBase.value = null;
  form.conversationId = props.preferredConversationId || (chatIds.value.length === 1 ? chatIds.value[0]! : '');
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
  form.specialDiscount = false;
  form.specialDiscountReason = '';
  form.confirmImmediately = false;
  pendingFiles.value = [];
  attachmentError.value = null;
}

function canRevise(quote: PurchaseQuoteVersionView) {
  return canCreateQuote.value && sameQuoteContext(quote) && !pendingQuote.value;
}

function prefillRevisionFrom(quote: PurchaseQuoteVersionView) {
  if (!canRevise(quote)) return;
  form.quoteId = quote.quoteId;
  form.conversationId = quote.conversationId;
  revisionBase.value = quote;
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
  form.specialDiscount = quote.specialDiscount;
  form.specialDiscountReason = quote.specialDiscountReason ?? '';
  form.confirmImmediately = false;
  pendingFiles.value = [];
  attachmentError.value = null;
  activeTab.value = 'create';
}

const recipient = computed(() => conversations.value.find(chat => chat.id === form.conversationId));
let formGeneration = 0;
let mounted = true;
onBeforeUnmount(() => {
  mounted = false;
  formGeneration++;
});
watch([open, () => props.projectId], ([isOpen]) => {
  formGeneration++;
  if (isOpen) {
    activeTab.value = 'list';
    statusFilter.value = 'all';
    resetCreateForm();
  }
}, { immediate: true });
watch([canCreateQuote, activeTab], ([allowed, tab]) => {
  if (!allowed && tab === 'create') activeTab.value = 'list';
});
watch([conversations, () => form.conversationId], ([items, id]) => {
  if (!id && chatIds.value.length === 1 && items.length === 1 && items[0]) {
    form.conversationId = items[0].id;
  }
});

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

function refreshAll() {
  // Parent invalidates both the board and quote queries once per receipt.
  emit('updated');
}

function handleQuoteError(err: unknown) {
  if (err instanceof ApiError) {
    if (err.status === 409) {
      const code = err.engineCode || err.code;
      if (code === 'WHATSAPP_QUOTE_SUMMARY_DRIFT') toast.warning(t('purchases.quotes.summaryConflict'));
      else if (['WHATSAPP_QUOTE_RECIPIENT_MISMATCH', 'WHATSAPP_QUOTE_CONVERSATION_UNLINKED',
        'WHATSAPP_QUOTE_SERIES_MISMATCH', 'WHATSAPP_QUOTE_BUYER_MISMATCH'].includes(code)) {
        toast.warning(t('purchases.quotes.form.validationConversation'));
      } else toast.warning(t('purchases.errors.conflictGeneric'));
      void refreshAll();
      return;
    }
    if (err.status === 403) {
      toast.error(t('purchases.errors.permissionDenied'));
      return;
    }
    toast.error(t('purchases.errors.actionFailed', { message: err.userCopy?.title || t('purchases.errors.retryHint') }));
    return;
  }
  toast.error(
    t('purchases.errors.actionFailed', {
      message: err instanceof Error ? err.message : t('purchases.errors.retryHint'),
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
    if (!props.projectId || !canMutateQuotes.value) throw new Error(t('purchases.errors.noProject'));
    const projectId = props.projectId;
    const pending = pendingQuotes.get(projectId);
    if (pending) return sendQuote(pending);
    const current = recipient.value;
    const intent = { ...form };
    const files = [...pendingFiles.value];
    const started = formGeneration;
    const buyerId = props.project?.buyerId;
    const convId = intent.conversationId;
    const bindHash = current?.peer?.recipientBindingHash;
    if ((intent.quoteId && !UUID_RE.test(intent.quoteId)) || !canCreateQuote.value ||
        !current || !bindHash || loadingRecipients.value ||
        !UUID_RE.test(convId) || !HEX64_RE.test(bindHash)) {
      throw new Error(t('purchases.quotes.form.validationConversation'));
    }

    const validUntil = dayjs(intent.validUntilDate).endOf('day');
    if (!validUntil.isValid() || !validUntil.isAfter(dayjs())) {
      throw new Error(t('purchases.quotes.form.validationValidUntil'));
    }

    const models = parseList(intent.modelsText);
    const qtyMin = intent.qtyMin.trim();
    const qtyMax = intent.qtyMax.trim();
    const qtyUnit = intent.qtyUnit.trim();
    const unitPrice = intent.unitPrice.trim();
    const totalPrice = intent.totalPrice.trim();
    const leadVal = intent.leadTimeValue.trim();
    const leadStart = intent.leadTimeStart.trim();
    const namedPlace = intent.namedPlace.trim();
    const paymentTerms = intent.paymentTerms.trim();
    const currency = intent.currency.trim().toUpperCase();
    const incoterm = intent.incoterm.trim();

    if (
      (qtyMin && (!DECIMAL_RE.test(qtyMin) || Number(qtyMin) <= 0)) ||
      (qtyMax && (!DECIMAL_RE.test(qtyMax) || Number(qtyMax) <= 0)) ||
      (unitPrice && (!DECIMAL_RE.test(unitPrice) || Number(unitPrice) <= 0)) ||
      (totalPrice && (!DECIMAL_RE.test(totalPrice) || Number(totalPrice) <= 0))
    ) {
      throw new Error(t('purchases.quotes.form.validationDecimal'));
    }

    if (qtyMax && (!qtyMin || Number(qtyMax) < Number(qtyMin))) {
      throw new Error(t('purchases.quotes.form.invalidQuantityRange'));
    }
    if (leadVal && (!Number.isSafeInteger(Number(leadVal)) || Number(leadVal) <= 0 || Number(leadVal) > 3650)) {
      throw new Error(t('purchases.quotes.form.invalidLeadTime'));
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

    if (!termsComplete && files.length === 0) {
      throw new Error(t('purchases.quotes.form.validationTermsOrAttachment'));
    }
    if (intent.confirmImmediately && (!termsComplete || models.length === 0)) {
      throw new Error(t('purchases.quotes.form.validationConfirmIncomplete'));
    }
    if (intent.specialDiscount && !intent.specialDiscountReason.trim()) {
      throw new Error(t('purchases.quotes.form.validationSpecialReason'));
    }

    // 再次执行附件批次硬校验并编码 Base64
    let encodedAttachments: CreatePurchaseQuoteInput['attachments'];
    if (files.length > 0) {
      const check = validateQuoteAttachmentBatch(
        files.map((f) => ({ name: f.name, size: f.size, type: f.mimeType })),
      );
      if (!check.ok) {
        throw new Error(mapAttachmentValidationError(check.code, check.fileName));
      }
      encodedAttachments = await Promise.all(
        files.map(async (item) => ({
          filename: item.name,
          mimeType: item.mimeType,
          contentBase64: await fileToBase64(item.file),
        })),
      );
    }

    // Keep the full intent stable during attachment reads. Re-check the peer before publishing this revision.
    const isCurrent = () => mounted && started === formGeneration && generation === session.sessionGeneration &&
      projectId === props.projectId && buyerId === props.project?.buyerId && canCreateQuote.value &&
      activeTab.value === 'create' && recipient.value?.id === convId;
    if (!isCurrent()) throw new Error(t('purchases.quotes.form.validationConversation'));
    const checked = await getChatConversation(convId);
    if (!isCurrent() || checked.id !== convId || checked.channelAccountId !== current.channelAccountId ||
        checked.peer?.recipientBindingHash !== bindHash || !matchesRecipient(checked, revisionBase.value)) {
      throw new Error(t('purchases.quotes.form.validationConversation'));
    }
    const payload: CreatePurchaseQuoteInput = {
      ...(intent.quoteId ? { quoteId: intent.quoteId } : {}),
      projectId,
      conversationId: convId,
      channelAccountId: current.channelAccountId,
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
              ...(intent.priceBasis.trim() ? { basis: intent.priceBasis.trim() } : {}),
            },
          }
        : {}),
      ...(incoterm ? { incoterm } : {}),
      ...(namedPlace ? { namedPlace } : {}),
      ...(hasLeadTime
        ? {
            leadTimeTerms: {
              value: Number(leadVal),
              unit: intent.leadTimeUnit,
              startEvent: leadStart,
            },
          }
        : {}),
      ...(paymentTerms ? { paymentTerms } : {}),
      validUntil: validUntil.toISOString(),
      specialDiscount: intent.specialDiscount,
      ...(intent.specialDiscount && intent.specialDiscountReason.trim()
        ? { specialDiscountReason: intent.specialDiscountReason.trim() }
        : {}),
      ...(encodedAttachments && encodedAttachments.length > 0
        ? { attachments: encodedAttachments }
        : {}),
      confirmImmediately: intent.confirmImmediately,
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
    statusFilter.value = 'all';
    await refreshAll();
    if (mounted && generation === session.sessionGeneration && props.projectId === projectId &&
        UUID_RE.test(res.id)) emit('focusQuote', res.id);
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
    const current = selectedVersion.value;
    if (!current || current.id !== quoteVersionId || !canConfirm(current)) {
      throw new Error(t('purchases.quotes.form.validationConversation'));
    }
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

const approvingId = ref<string | null>(null);
function hasNewerEffectiveOffer(quote: PurchaseQuoteVersionView) {
  return quotes.value.some(item => item.quoteId === quote.quoteId && item.revision > quote.revision &&
    (item.status === 'approved' || item.status === 'confirmed'));
}

function approvalNotice(quote: PurchaseQuoteVersionView) {
  if (quote.status !== 'draft' && quote.status !== 'pending_approval') return '';
  if (hasNewerEffectiveOffer(quote)) return t('purchases.desk.newerOffer');
  if ((quote.status === 'draft' || canApproveSpecialDiscount.value) &&
      canMutateQuotes.value && !originalRecipient(quote)) {
    return loadingRecipients.value ? t('purchases.quotes.verifyingRecipient') : t('purchases.desk.checkBeforeApproval');
  }
  return '';
}

function canMakeEffective(quote: PurchaseQuoteVersionView) {
  return canMutateQuotes.value && !quotesQuery.isFetching.value && selectedVersion.value?.id === quote.id &&
    completeCurrentQuote(quote) && !!originalRecipient(quote) && !hasNewerEffectiveOffer(quote);
}

function canConfirm(quote: PurchaseQuoteVersionView) {
  return quote.status === 'draft' && canMakeEffective(quote);
}

function canApprove(quote: PurchaseQuoteVersionView) {
  return canApproveSpecialDiscount.value && quote.specialDiscount &&
    quote.status === 'pending_approval' && canMakeEffective(quote);
}
const approvalTarget = computed(() => {
  const quote = selectedVersion.value;
  return quote && quote.id === approvingId.value && canApprove(quote) ? quote : null;
});
function reviewApproval(quote: PurchaseQuoteVersionView) {
  if (canApprove(quote) && !approveQuoteMutation.isPending.value) approvingId.value = quote.id;
}
watch(approvalTarget, value => { if (!value) approvingId.value = null; });

const approveQuoteMutation = useMutation({
  mutationFn: (quoteVersionId: string) => {
    // 硬守卫：非 Admin 绝不触发 /approve，零 403
    if (!approvalTarget.value || approvalTarget.value.id !== quoteVersionId || !canApprove(approvalTarget.value)) {
      return Promise.reject(
        new ApiError({ status: 403, code: 'FORBIDDEN', message: t('purchases.errors.permissionDenied') }),
      );
    }
    const commandId = locker.acquire(`quote-approve:${quoteVersionId}`);
    return approvePurchaseQuoteVersion(quoteVersionId, commandId);
  },
  onSuccess: async (_res, quoteVersionId) => {
    approvingId.value = null;
    locker.release(`quote-approve:${quoteVersionId}`);
    toast.success(t('purchases.quotes.approveSuccessToast'));
    await refreshAll();
  },
  onError: (err, quoteVersionId) => {
    approvingId.value = null;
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
    if (!revokeTarget.value) throw new Error(t('purchases.errors.noQuote'));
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
function openExternalDialog(quote: PurchaseQuoteVersionView) {
  if (!canRecordExternal(quote) || !originalRecipient(quote) || externalDispatchMutation.isPending.value) return;
  externalTarget.value = quote;
  externalChannelNote.value = '';
  externalDialogOpen.value = true;
}

const externalDispatchMutation = useMutation({
  mutationFn: async () => {
    const target = externalTarget.value;
    if (!target || !canRecordExternal(target) || !originalRecipient(target)) {
      throw new Error(t('purchases.quotes.unknownRecipient'));
    }
    const note = externalChannelNote.value.trim();
    if (!note) throw new Error(t('purchases.quotes.externalNoteRequired'));
    const recipient = await getChatConversation(target.conversationId);
    if (!mounted || !externalDialogOpen.value || externalTarget.value?.id !== target.id ||
        !canRecordExternal(target) || !matchesRecipient(recipient, target) ||
        !quotes.value.some(current => current.id === target.id && canRecordExternal(current) &&
          matchesRecipient(recipient, current))) {
      throw new Error(t('purchases.quotes.unknownRecipient'));
    }
    return write('quote-external:' + target.id, {
      conversationId: target.conversationId,
      recipientBindingHash: target.recipientBindingHash,
      externalChannelNote: note,
    }, (body, key) => recordQuoteExternalDispatch(target.id, { ...body, idempotencyKey: key }, key));
  },
  onSuccess: async () => {
    if (generation !== session.sessionGeneration) return;
    toast.success(t('purchases.quotes.externalDispatchSuccessToast'));
    externalDialogOpen.value = false;
    externalTarget.value = null;
    await refreshAll();
  },
  onError: (err) => {
    if (mounted && generation === session.sessionGeneration) handleQuoteError(err);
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
      throw new Error(t('purchases.errors.noDispatch'));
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
  return safeT(`purchases.quotes.dispatchStates.${state}`, t('purchases.quotes.dispatchStates.unknown'));
}

function sameQuoteContext(quote: PurchaseQuoteVersionView) {
  return quote.buyerId === props.project?.buyerId && quote.sellerCompanyId === props.project?.sellerCompanyId &&
    quote.projectId === props.projectId && chatIds.value.includes(quote.conversationId);
}

function completeCurrentQuote(quote: PurchaseQuoteVersionView) {
  return sameQuoteContext(quote) && !quote.expired && Date.parse(quote.validUntil) > Date.now() &&
    !quote.revokedAt && !quote.supersededById && quote.termsComplete && quote.pendingFields.length === 0 &&
    quote.modelOrOfferingRefs.length > 0 && !!quote.renderedSummary;
}

function canRecordExternal(quote: PurchaseQuoteVersionView): boolean {
  if (!canMutateQuotes.value || !completeCurrentQuote(quote)) return false;
  if (quote.specialDiscount) return quote.status === 'approved';
  return quote.status === 'confirmed' || quote.status === 'approved';
}

async function previewInChat(quote: PurchaseQuoteVersionView) {
  if (!canRecordExternal(quote) || previewingVersionId.value) return;
  previewingVersionId.value = quote.id;
  try {
    const chat = await getChatConversation(quote.conversationId);
    if (!mounted || generation !== session.sessionGeneration || !open.value || quote.projectId !== props.projectId) return;
    if (!canRecordExternal(quote) || !canDispatchQuote(quote, chat) || !matchesRecipient(chat, quote)) {
      toast.warning(t('purchases.quotes.form.validationConversation'));
      return;
    }
    await router.push({
      path: ROUTES.INBOX,
      query: {
        tab: 'whatsapp',
        conversationId: chat.id,
        projectId: quote.projectId,
        quoteVersionId: quote.id,
      },
    });
  } catch {
    if (mounted && generation === session.sessionGeneration && open.value) toast.warning(t('purchases.links.unavailable'));
  } finally {
    previewingVersionId.value = null;
  }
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
  <article v-if="open" class="gs-route-panel mx-auto min-w-0 max-w-[1600px] space-y-6 px-4 pb-5 text-ink-primary sm:px-7 sm:pb-6" data-gs="quote-workspace">
    <header ref="quoteHeader" tabindex="-1" class="-mx-4 flex min-h-[50px] flex-wrap items-center justify-between gap-3 border-b border-border-subtle bg-surface px-4 py-2 outline-none sm:-mx-7 sm:px-7">
      <div class="flex flex-wrap items-center gap-2">
        <UiButton v-if="fromDiscounts" variant="ghost" size="xs" @click="emit('backToday')">
          <ArrowLeft :size="14" aria-hidden="true" />{{ t('purchases.desk.today') }}
        </UiButton>
        <UiButton variant="ghost" size="xs" @click="open = false">
          <ArrowLeft :size="14" aria-hidden="true" />{{ t('purchases.desk.backInquiry') }}
        </UiButton>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <UiButton v-if="focusVersion" variant="outline" size="xs" @click="emit('allVersions')">
          {{ t('purchases.desk.allVersions') }}
        </UiButton>
        <UiButton variant="ghost" size="xs" :loading="quotesQuery.isFetching.value"
          :aria-label="t('purchases.quotes.refreshBtn')" :title="t('purchases.quotes.refreshBtn')" @click="quotesQuery.refetch()">
          <RefreshCw :size="15" aria-hidden="true" />
        </UiButton>
      </div>
    </header>
    <h1 :class="focusVersion && activeTab === 'list' ? 'sr-only' : 'text-2xl font-semibold tracking-tight'">
      {{ activeTab === 'create' ? t('purchases.quotes.tabCreate') : drawerTitle }}
    </h1>
    <div class="space-y-5">
      <div v-if="(!focusVersion || activeTab === 'create') && pendingQuote && !createQuoteMutation.isPending.value" class="gs-panel-brass p-3 text-sm">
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

      <section v-if="project && !focusVersion" class="flex flex-wrap items-center gap-3">
        <EntityAvatar kind="company" v-bind="companyAvatarProps(project)" :country="buyerCountry(project)" :name="project.buyerName || '?'" />
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="truncate text-sm font-semibold text-ink-primary">{{ project.title }}</span>
            <UiBadge tone="neutral">
              {{ safeT(`purchases.states.${project.state}`, t('purchases.errors.unknownStatus')) }}
            </UiBadge>
          </div>
          <p class="text-xs text-ink-secondary">
            {{ t('purchases.quotes.fields.buyer') }} · {{ project.buyerName || t('purchases.board.unconfirmedBuyer') }}
          </p>
        </div>

      </section>

      <div v-if="!focusVersion && canMutateQuotes && !canCreateQuote" class="gs-panel-brass flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
        <p>{{ project?.buyerId ? t('purchases.quotes.form.conversationEmptyHint') : t('purchases.quotes.form.buyerRequired') }}</p>
        <UiButton v-if="project?.buyerId" variant="outline" size="xs" @click="router.push(ROUTES.INBOX)">
          {{ t('purchases.links.inbox') }}
        </UiButton>
        <UiButton v-else-if="project" variant="outline" size="xs"
          @click="router.replace({ path: ROUTES.PURCHASES, query: { ...router.currentRoute.value.query, projectId: project.id } })">
          {{ t('purchases.board.openDetailBtn') }}
        </UiButton>
      </div>
      <div v-else-if="mode === 'active' && project && !canWrite && (!focusVersion || selectedVersion)" class="gs-panel-brass p-3 text-xs">
        {{ project.needsHandover ? t('purchases.quotes.waitHandover') : t('purchases.quotes.claimFirst') }}
      </div>

      <UiTabs v-if="!focusVersion" variant="underline" v-model="activeTab" :items="drawerTabs" />

      <!-- ==================== TAB 1: 报价版本列表 ==================== -->
      <div v-if="activeTab === 'list'" class="space-y-4">
        <!-- 状态过滤芯片 -->
        <div v-if="!focusVersion && (quotes.length || statusFilter !== 'all')" class="flex flex-wrap items-center gap-1.5">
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
          v-if="quotesQuery.isPending.value || (focusVersion && quotesQuery.isFetching.value)"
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
          <span role="alert">{{ quoteError }}</span>
          <UiButton variant="outline" size="xs" @click="quotesQuery.refetch()">
            {{ t('purchases.retry') }}
          </UiButton>
        </div>

        <div v-else-if="focusVersion && !selectedVersion" role="alert" class="gs-panel-brass p-4 text-sm" data-gs="quote-unavailable">
          {{ t('purchases.desk.missingVersion') }}
        </div>

        <!-- 空态 -->
        <div
          v-else-if="filteredQuotes.length === 0"
          class="flex flex-col items-center justify-center px-6 py-12 text-center"
        >
          <GainosOpticalIcon name="quotes" :size="36" />
          <h4 class="mt-3 text-sm font-semibold text-ink-primary">
            {{ statusFilter === 'all' ? t('purchases.quotes.emptyTitle') : t('purchases.quotes.filterEmpty') }}
          </h4>
          <p v-if="statusFilter === 'all' && canCreateQuote" class="mt-1 max-w-sm text-xs text-ink-secondary">
            {{ t('purchases.quotes.emptyDesc') }}
          </p>
          <UiButton
            v-if="canCreateQuote"
            class="mt-4"
            size="sm"
            @click="activeTab = 'create'"
          >
            <FilePlus2 :size="14" aria-hidden="true" />
            {{ t('purchases.quotes.tabCreate') }}
          </UiButton>
        </div>

        <div v-else-if="!focusVersion" class="divide-y divide-border-subtle">
          <button v-for="quote in filteredQuotes" :key="quote.id" type="button" data-gs="quote-version"
            class="gs-motion-press flex w-full cursor-pointer flex-wrap items-center gap-x-4 gap-y-2 rounded-sm px-2 py-5 text-left hover:bg-surface-hover sm:px-4"
            @click="emit('focusQuote', quote.id)">
            <span class="inline-flex size-9 shrink-0 items-center justify-center rounded-sm bg-brand-tint text-brand-primary">
              <FileText :size="17" aria-hidden="true" />
            </span>
            <span class="min-w-0 flex-1 basis-40 space-y-1 text-sm">
              <b class="block font-semibold [overflow-wrap:anywhere]">{{ quote.modelOrOfferingRefs.join(' · ') || quote.projectTitle }}</b>
              <span class="block text-xs text-ink-secondary">
                {{ t('purchases.quotes.badges.revision', { revision: quote.revision }) }} · {{ formatDateTime(quote.createdAt) }}
              </span>
              <PurchaseContact :person="quote.contactAvatar" />
            </span>
            <span class="flex min-w-0 flex-1 basis-52 flex-wrap items-center gap-1.5">
              <UiBadge :tone="quoteStatusTone(quote.status)">{{ safeT(`purchases.quotes.status.${quote.status}`, t('purchases.errors.unknownStatus')) }}</UiBadge>
              <UiBadge v-if="quote.expired" tone="danger">{{ t('purchases.quotes.badges.expired') }}</UiBadge>
              <span class="text-xs text-ink-secondary">{{ safeT(dispatchLabelKey(quote), t('purchases.quotes.dispatchStates.unknown')) }}</span>
            </span>
            <span class="gs-tabular min-w-0 space-y-1 text-right [overflow-wrap:anywhere]">
              <b class="block text-sm">{{ quoteMoney(quote.currency, quote.priceTerms?.totalPrice, locale) }}</b>
              <span class="text-xs text-ink-secondary">{{ t('purchases.quotes.badges.validUntil', { date: formatDate(quote.validUntil) }) }}</span>
            </span>
            <ChevronRight :size="15" class="shrink-0 text-ink-muted" aria-hidden="true" />
          </button>
        </div>
        <div v-else>
          <article
            v-for="quote in filteredQuotes"
            :key="quote.id"
            class="min-w-0 space-y-4 bg-surface py-6 [overflow-wrap:anywhere] first:pt-2"
          >
            <QuoteSheet
              :quote="quote" :versions="quotes" :sender="session.workspaceName"
              :source="sourceForQuote(quote)" :recipient="originalRecipientLabel(quote)"
              :approval-notice="approvalNotice(quote)"
              :can-approve="canApprove(quote)" :approving="approveQuoteMutation.isPending.value"
              :can-revise="canRevise(quote)" @revise="canApprove(quote) && prefillRevisionFrom(quote)"
              @approve="reviewApproval(quote)" @source="emit('source', $event)"
            />
            <div class="flex flex-wrap items-start justify-between gap-3 pt-2">
              <details class="min-w-0 flex-1 basis-52 text-[13px] text-ink-secondary">
                <summary class="cursor-pointer py-1 font-medium text-ink-primary">{{ t('purchases.desk.reference') }}</summary>
                <div class="mt-2 space-y-2">
                  <p><span>{{ t('purchases.quotes.fields.quoteNumber') }}</span> · <span class="select-all font-mono text-xs">{{ quote.quoteId }}</span></p>
                  <p v-if="quote.renderedSummary" class="whitespace-pre-line border-l-2 border-brand-border pl-3">{{ quote.renderedSummary }}</p>
                </div>
              </details>
              <UiButton v-if="canRevise(quote) && !canApprove(quote)" variant="outline" size="xs"
                @click="prefillRevisionFrom(quote)">
                <Copy :size="13" aria-hidden="true" />{{ t('purchases.quotes.actions.reviseBtn') }}
              </UiButton>
            </div>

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
                    v-if="canMutateQuotes && (dispatch.state === 'device_submitted' || dispatch.state === 'external_recorded') &&
                      (!dispatch.customerConfirmedAt || !dispatch.purchaseEventId)"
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
              v-if="canMutateQuotes"
              class="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-3"
            >
              <!-- 确认版本（草稿态） -->
              <UiButton
                v-if="canConfirm(quote)"
                variant="primary"
                size="xs"
                :loading="confirmQuoteMutation.isPending.value"
                @click="confirmQuoteMutation.mutate(quote.id)"
              >
                <CheckCircle2 :size="13" aria-hidden="true" />
                {{ t('purchases.quotes.actions.confirmBtn') }}
              </UiButton>

              <UiButton
                v-if="canRecordExternal(quote)"
                size="xs"
                :loading="previewingVersionId === quote.id"
                :disabled="!!previewingVersionId"
                @click="previewInChat(quote)"
              >
                {{ t('purchases.quotes.openInChat') }}
              </UiButton>
              <!-- 记录外部发送（已确认/已审批且未过期） -->
              <UiButton
                v-if="canRecordExternal(quote)"
                variant="outline"
                size="xs"
                :disabled="!originalRecipient(quote) || externalDispatchMutation.isPending.value"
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
        v-else-if="activeTab === 'create' && canCreateQuote && (!pendingQuote || createQuoteMutation.isPending.value)"
        class="mx-auto max-w-3xl space-y-4"
        :inert="createQuoteMutation.isPending.value"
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
            <div v-if="loadingRecipients" role="status" class="text-xs text-ink-muted">
              {{ t('purchases.quotes.form.conversationLoading') }}
            </div>
            <UiSelect
              v-else-if="conversationOptions.length > 0"
              v-model="form.conversationId"
              :disabled="!!revisionBase"
              :options="conversationOptions"
              :aria-label="t('purchases.quotes.form.conversationLabel')"
              :placeholder="t('purchases.quotes.form.conversationPlaceholder')"
              class="w-full"
            />
            <div v-else role="alert" class="flex flex-wrap items-center gap-2 text-xs text-cinnabar-ink">
              {{ t('purchases.quotes.form.validationConversation') }}
              <UiButton variant="outline" size="xs" @click="chatQueries.forEach(query => query.refetch())">
                {{ t('purchases.retry') }}
              </UiButton>
            </div>
            <p v-if="recipient?.peer?.unverified" class="text-xs text-brass-ink">
              {{ t('purchases.quotes.form.unverifiedName') }}
            </p>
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

          <p class="text-xs leading-relaxed text-ink-secondary">
            {{ t('purchases.quotes.form.summaryHint') }}
          </p>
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
            :disabled="!recipient || loadingRecipients"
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
  </article>

  <UiDialog
    :open="!!approvalTarget"
    :title="t('purchases.desk.approvalTitle')"
    :description="t('purchases.desk.afterApproval')"
    @update:open="!$event && (approvingId = null)"
  >
    <div v-if="approvalTarget" class="space-y-3 text-sm [overflow-wrap:anywhere]">
      <p class="font-semibold">{{ approvalTarget.buyerName }} · {{ approvalTarget.projectTitle }}</p>
      <p>{{ t('purchases.quotes.badges.revision', { revision: approvalTarget.revision }) }} · {{ approvalTarget.modelOrOfferingRefs.join(' · ') }}</p>
      <p class="gs-tabular">{{ t('purchases.quotes.fields.unitPrice') }} · {{ quoteMoney(approvalTarget.currency, approvalTarget.priceTerms?.unitPrice, locale) }}</p>
      <p v-if="approvalTarget.priceTerms?.totalPrice" class="gs-tabular font-semibold">
        {{ t('purchases.quotes.fields.totalPrice') }} · {{ quoteMoney(approvalTarget.currency, approvalTarget.priceTerms.totalPrice, locale) }}
      </p>
      <p v-if="approvalTarget.specialDiscountReason">{{ approvalTarget.specialDiscountReason }}</p>
    </div>
    <template #footer>
      <UiButton variant="outline" :disabled="approveQuoteMutation.isPending.value" @click="approvingId = null">{{ t('purchases.desk.later') }}</UiButton>
      <UiButton v-if="approvalTarget" :loading="approveQuoteMutation.isPending.value"
        @click="approveQuoteMutation.mutate(approvalTarget.id)">{{ t('purchases.quotes.actions.approveBtn') }}</UiButton>
    </template>
  </UiDialog>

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
    <div v-if="externalTarget" class="mb-4 space-y-1 text-sm">
      <p class="font-semibold text-ink-primary">{{ externalTarget.buyerName }} · {{ externalTarget.projectTitle }}</p>
      <p>{{ t('purchases.quotes.badges.revision', { revision: externalTarget.revision }) }}</p>
      <p :class="originalRecipient(externalTarget) ? 'text-ink-secondary' : 'text-brass-ink'">
        {{ t('purchases.quotes.originalRecipient') }} · {{ originalRecipientLabel(externalTarget) }}
      </p>
    </div>
    <div class="space-y-2">
      <label class="block text-xs font-medium text-ink-secondary">
        {{ t('purchases.quotes.externalNoteLabel') }}
      </label>
      <textarea
        v-model="externalChannelNote"
        :disabled="externalDispatchMutation.isPending.value"
        maxlength="300"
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
        :disabled="!externalTarget || !originalRecipient(externalTarget) || !canRecordExternal(externalTarget) || !externalChannelNote.trim()"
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
