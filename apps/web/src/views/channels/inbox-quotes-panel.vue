<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  Alert,
  Button,
  Checkbox,
  Input,
  InputNumber,
  Modal,
  Select,
  Skeleton,
  Space,
  Tag,
  Tooltip,
} from 'ant-design-vue';

import type { ChatConversationView } from '#/api/channels';
import {
  purchaseQuotesApi,
  purchases,
  type PurchaseData,
  type PurchaseQuoteDispatchView,
  type PurchaseQuoteVersionView,
} from '#/api/purchases';
import { earlierVersions, quoteDiff } from './quote-version-diff';
import InboxQuoteLineReview from './inbox-quote-line-review.vue';
import { extractConversationQuoteModels, isQuoteLineReviewEnabled } from './quote-line-review';
import { feedback } from '#/feedback';
import {
  COMMON_TIME_ZONES,
  defaultTimeZone,
  deliveryItemTagColor,
  deliveryStatusLabel,
  evaluateAttachmentsAppend,
  formatBytes,
  formatDateTimeInTz,
  formatStamp,
  QUOTE_FILE_ACCEPT,
  quoteStatusMeta,
  SUPPORTED_QUOTE_MIME_TYPES,
  toLocalDateTimeInputValue,
  type PendingChatAttachment,
  type RejectedChatAttachment,
} from './inbox-helpers';

const props = defineProps<{
  conversation: ChatConversationView;
  activeQuoteVersionId: string | null;
}>();

const emit = defineEmits<{
  useQuote: [quote: PurchaseQuoteVersionView];
  updated: [];
  reminderCreated: [];
}>();

const loading = ref(false);
const error = ref('');
const quotes = ref<PurchaseQuoteVersionView[]>([]);
const comparison = ref<{ current: string; previous: string } | null>(null);
const historyById = computed(() => new Map(quotes.value.map(q => [q.id, earlierVersions(quotes.value, q)])));
const diff = computed(() => {
  const current = quotes.value.find(q => q.id === comparison.value?.current);
  if (!current || current.conversationId !== props.conversation.id || error.value) return;
  const history = historyById.value.get(current.id) ?? [];
  const previous = history.find(q => q.id === comparison.value?.previous);
  if (previous) return { current, previous, history, rows: quoteDiff(previous, current) };
});

function toggleComparison(current: PurchaseQuoteVersionView) {
  const previous = historyById.value.get(current.id)?.[0];
  comparison.value = previous && diff.value?.current.id !== current.id
    ? { current: current.id, previous: previous.id }
    : null;
}

const canApproveSpecialDiscount = ref(false);
const busyId = ref<string | null>(null);
const lineReviewAvailable = isQuoteLineReviewEnabled();
const conversationQuoteModels = computed(() =>
  extractConversationQuoteModels(quotes.value, props.conversation.id),
);

// Create / revision modal state
const createOpen = ref(false);
const createSaving = ref(false);
const createError = ref('');
const purchaseData = ref<PurchaseData | null>(null);
const loadingProjects = ref(false);
const quoteFileInputRef = ref<HTMLInputElement | null>(null);

const baseQuoteId = ref<string | undefined>(undefined);
const baseRevisionLabel = ref('');
const formDraftMode = ref<'structured' | 'file_only'>('structured');
const formProjectId = ref<string | undefined>(undefined);
const formModels = ref('');
const formQtyMin = ref('100');
const formQtyMax = ref('');
const formQtyUnit = ref('pcs');
const formCurrency = ref('USD');
const formUnitPrice = ref('');
const formTotalPrice = ref('');
const formIncoterm = ref('FOB');
const formNamedPlace = ref('');
const formLeadValue = ref<number>(15);
const formLeadUnit = ref<'days' | 'business_days' | 'weeks'>('days');
const formLeadStart = ref('收到定金');
const formPaymentTerms = ref('T/T 30% 定金，70% 发货前付清');
const formValidUntilLocal = ref('');
const formPendingFields = ref('');
const formSpecialDiscount = ref(false);
const formSpecialDiscountReason = ref('');
const formSummary = ref('');
const formConfirmImmediately = ref(true);
const formAttachments = ref<PendingChatAttachment[]>([]);
const formRejectedAttachments = ref<RejectedChatAttachment[]>([]);

// Revoke modal
const revokeOpen = ref(false);
const revokeTarget = ref<PurchaseQuoteVersionView | null>(null);
const revokeReason = ref('');
const revokeSaving = ref(false);
const revokeError = ref('');

// Delivery items detail modal
const detailOpen = ref(false);
const detailQuote = ref<PurchaseQuoteVersionView | null>(null);

// External dispatch modal
const externalOpen = ref(false);
const externalTarget = ref<PurchaseQuoteVersionView | null>(null);
const externalNote = ref('');
const externalSaving = ref(false);
const externalError = ref('');
const externalIdempotencyKey = ref(crypto.randomUUID());

// Record outcome + reminder modal
const outcomeOpen = ref(false);
const outcomeTarget = ref<PurchaseQuoteVersionView | null>(null);
const outcomeDispatch = ref<PurchaseQuoteDispatchView | null>(null);
const outcomeEvidence = ref('');
const outcomeWithReminder = ref(true);
const outcomeDueLocal = ref('');
const outcomeTimeZone = ref(defaultTimeZone());
const outcomeReminderNote = ref('');
const outcomeSaving = ref(false);
const outcomeError = ref('');
const outcomeCommandId = ref(crypto.randomUUID());
const outcomeReminderCommandId = ref(crypto.randomUUID());

let quotesRequestSeq = 0;
let projectsRequestSeq = 0;

const confirmedBuyerProjects = computed(() =>
  (purchaseData.value?.projects ?? [])
    .filter((p) => Boolean(p.buyerId) && Boolean(p.relatedConversation)),
);

const selectableBuyerProjects = computed(() => {
  const related = confirmedBuyerProjects.value;
  if (!baseQuoteId.value || !formProjectId.value) return related;
  if (related.some((p) => p.id === formProjectId.value)) return related;
  const locked = (purchaseData.value?.projects ?? []).find(
    (p) => p.id === formProjectId.value && Boolean(p.buyerId),
  );
  return locked ? [locked, ...related] : related;
});

const recipientBindingHash = computed(() => props.conversation.peer?.recipientBindingHash ?? '');
const lockedRecipientLabel = computed(
  () =>
    props.conversation.peer?.title?.trim() ||
    props.conversation.peer?.pushName?.trim() ||
    props.conversation.peer?.maskedIdentifier?.trim() ||
    props.conversation.peer?.stableShortCode?.trim() ||
    '当前会话对端',
);

// datetime-local 仅具分钟精度，拒绝浏览器对夏令时跳空或非法日期的静默顺延。
function browserDeadline(local: string): Date | null {
  if (!local) return null;
  const date = new Date(local);
  return Number.isFinite(date.getTime()) && toLocalDateTimeInputValue(date) === local ? date : null;
}

function deadlinePreview(local: string, zone: string): string {
  const date = browserDeadline(local);
  return date ? `${formatDateTimeInTz(date.toISOString(), zone)} · ${date.toISOString()}` : '';
}

function resetConversationScopedState() {
  quotesRequestSeq += 1;
  projectsRequestSeq += 1;
  comparison.value = null;
  quotes.value = [];
  error.value = '';
  canApproveSpecialDiscount.value = false;
  busyId.value = null;
  purchaseData.value = null;
  loadingProjects.value = false;

  createOpen.value = false;
  createSaving.value = false;
  createError.value = '';
  baseQuoteId.value = undefined;
  baseRevisionLabel.value = '';
  formDraftMode.value = 'structured';
  formProjectId.value = undefined;
  formModels.value = '';
  formQtyMin.value = '100';
  formQtyMax.value = '';
  formQtyUnit.value = 'pcs';
  formCurrency.value = 'USD';
  formUnitPrice.value = '';
  formTotalPrice.value = '';
  formIncoterm.value = 'FOB';
  formNamedPlace.value = '';
  formLeadValue.value = 15;
  formLeadUnit.value = 'days';
  formLeadStart.value = '收到定金';
  formPaymentTerms.value = 'T/T 30% 定金，70% 发货前付清';
  formValidUntilLocal.value = '';
  formPendingFields.value = '';
  formSpecialDiscount.value = false;
  formSpecialDiscountReason.value = '';
  formSummary.value = '';
  formConfirmImmediately.value = true;
  formAttachments.value = [];
  formRejectedAttachments.value = [];

  revokeOpen.value = false;
  revokeTarget.value = null;
  revokeReason.value = '';
  revokeSaving.value = false;
  revokeError.value = '';

  detailOpen.value = false;
  detailQuote.value = null;

  externalOpen.value = false;
  externalTarget.value = null;
  externalNote.value = '';
  externalSaving.value = false;
  externalError.value = '';
  externalIdempotencyKey.value = crypto.randomUUID();

  outcomeOpen.value = false;
  outcomeTarget.value = null;
  outcomeDispatch.value = null;
  outcomeEvidence.value = '';
  outcomeWithReminder.value = true;
  outcomeDueLocal.value = '';
  outcomeTimeZone.value = defaultTimeZone();
  outcomeReminderNote.value = '';
  outcomeSaving.value = false;
  outcomeError.value = '';
  outcomeCommandId.value = crypto.randomUUID();
  outcomeReminderCommandId.value = crypto.randomUUID();
}

async function loadQuotes() {
  const conversationId = props.conversation.id;
  const seq = ++quotesRequestSeq;
  loading.value = true;
  error.value = '';
  try {
    const res = await purchaseQuotesApi.list({ conversationId });
    if (seq !== quotesRequestSeq || conversationId !== props.conversation.id) return;
    quotes.value = res.quotes ?? [];
    canApproveSpecialDiscount.value = Boolean(res.canApproveSpecialDiscount);
  } catch {
    if (seq !== quotesRequestSeq || conversationId !== props.conversation.id) return;
    error.value = '暂时无法读取单客报价列表，请重试。';
  } finally {
    if (seq === quotesRequestSeq && conversationId === props.conversation.id) {
      loading.value = false;
    }
  }
}

watch(
  () => props.conversation.id,
  (nextId, prevId) => {
    if (prevId && nextId !== prevId) {
      resetConversationScopedState();
    }
    void loadQuotes();
  },
  { immediate: true },
);

function canSendQuote(quote: PurchaseQuoteVersionView): boolean {
  if (quote.expired) return false;
  if (!quote.termsComplete) return false;
  if (quote.modelOrOfferingRefs.length === 0) return false;
  if (quote.pendingFields.length > 0) return false;
  if (quote.specialDiscount) return quote.status === 'approved';
  return quote.status === 'confirmed' || quote.status === 'approved';
}

function latestDispatchOf(quote: PurchaseQuoteVersionView): PurchaseQuoteDispatchView | null {
  return quote.dispatches[0] ?? null;
}

function canRecordOutcome(dispatch: PurchaseQuoteDispatchView | null): boolean {
  if (!dispatch) return false;
  return dispatch.state === 'device_submitted' || dispatch.state === 'external_recorded';
}

function leadUnitLabel(unit: 'days' | 'business_days' | 'weeks'): string {
  if (unit === 'business_days') return '个工作日';
  if (unit === 'weeks') return '周';
  return '天';
}

async function openCreateModal(base?: PurchaseQuoteVersionView) {
  createError.value = '';
  formAttachments.value = [];
  formRejectedAttachments.value = [];
  const defaultValid = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
  defaultValid.setHours(23, 59, 0, 0);

  if (base) {
    const autoMissingTerms = new Set([
      '数量条款',
      '币种',
      '价格条款',
      '贸易条款',
      '交货地点',
      '交期条款',
      '付款方式',
      '型号或产品',
    ]);
    const customPendingFields = base.termsComplete
      ? base.pendingFields
      : base.pendingFields.filter((item) => !autoMissingTerms.has(item));
    baseQuoteId.value = base.quoteId;
    baseRevisionLabel.value = `基于 v${base.revision} 创建新修订版`;
    formDraftMode.value = 'structured';
    formProjectId.value = base.projectId;
    formModels.value = base.modelOrOfferingRefs.join(', ');
    formQtyMin.value = base.quantityTerms?.min ?? '';
    formQtyMax.value = base.quantityTerms?.max ?? '';
    formQtyUnit.value = base.quantityTerms?.unit ?? 'pcs';
    formCurrency.value = base.currency ?? 'USD';
    formUnitPrice.value = base.priceTerms?.unitPrice ?? '';
    formTotalPrice.value = base.priceTerms?.totalPrice ?? '';
    formIncoterm.value = base.incoterm ?? 'FOB';
    formNamedPlace.value = base.namedPlace ?? '';
    formLeadValue.value = base.leadTimeTerms?.value ?? 15;
    formLeadUnit.value = base.leadTimeTerms?.unit ?? 'days';
    formLeadStart.value = base.leadTimeTerms?.startEvent ?? '收到定金';
    formPaymentTerms.value = base.paymentTerms ?? '';
    formValidUntilLocal.value = toLocalDateTimeInputValue(defaultValid);
    formPendingFields.value = customPendingFields.join(', ');
    formSpecialDiscount.value = base.specialDiscount;
    formSpecialDiscountReason.value = base.specialDiscountReason ?? '';
    formSummary.value = '';
    formConfirmImmediately.value = base.termsComplete && customPendingFields.length === 0;
  } else {
    baseQuoteId.value = undefined;
    baseRevisionLabel.value = '';
    formDraftMode.value = 'structured';
    formProjectId.value = undefined;
    formModels.value = '';
    formQtyMin.value = '100';
    formQtyMax.value = '';
    formQtyUnit.value = 'pcs';
    formCurrency.value = 'USD';
    formUnitPrice.value = '';
    formTotalPrice.value = '';
    formIncoterm.value = 'FOB';
    formNamedPlace.value = 'Shanghai';
    formLeadValue.value = 15;
    formLeadUnit.value = 'days';
    formLeadStart.value = '收到定金';
    formPaymentTerms.value = 'T/T 30% 定金，70% 发货前付清';
    formValidUntilLocal.value = toLocalDateTimeInputValue(defaultValid);
    formPendingFields.value = '';
    formSpecialDiscount.value = false;
    formSpecialDiscountReason.value = '';
    formSummary.value = '';
    formConfirmImmediately.value = true;
  }

  const conversationId = props.conversation.id;
  const seq = ++projectsRequestSeq;
  createOpen.value = true;
  loadingProjects.value = true;
  try {
    const data = await purchases.read({ conversationId });
    if (seq !== projectsRequestSeq || conversationId !== props.conversation.id) return;
    purchaseData.value = data;
    if (!formProjectId.value) {
      // P0-05/P1-10：仅预选与当前会话明确关联且已确认买方的采购项目，绝不回退选其他客户项目。
      const relatedConfirmed = data.projects.find((p) => Boolean(p.buyerId) && Boolean(p.relatedConversation));
      if (relatedConfirmed) formProjectId.value = relatedConfirmed.id;
    }
  } catch {
    if (seq !== projectsRequestSeq || conversationId !== props.conversation.id) return;
    createError.value = '暂时无法读取采购项目列表，请关闭后重试。';
  } finally {
    if (seq === projectsRequestSeq && conversationId === props.conversation.id) {
      loadingProjects.value = false;
    }
  }
}

async function onQuoteFilesSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  if (!files.length) return;
  const conversationId = props.conversation.id;
  const seq = projectsRequestSeq;
  const { accepted, rejected } = await evaluateAttachmentsAppend(formAttachments.value, files, {
    allowedMimes: SUPPORTED_QUOTE_MIME_TYPES,
  });
  // 切换会话、重开报价表单后，旧表单的文件读取结果全部丢弃。
  if (!createOpen.value || seq !== projectsRequestSeq || conversationId !== props.conversation.id) return;
  formAttachments.value = [...formAttachments.value, ...accepted];
  if (rejected.length) {
    formRejectedAttachments.value = [...formRejectedAttachments.value, ...rejected];
  }
  input.value = '';
}

function removeQuoteAttachment(attId: string) {
  formAttachments.value = formAttachments.value.filter((a) => a.id !== attId);
}

function splitCommaList(raw: string): string[] {
  return raw
    .split(/[,，、;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function submitCreateQuote() {
  if (createSaving.value) return;
  if (!recipientBindingHash.value || !/^[0-9a-f]{64}$/.test(recipientBindingHash.value)) {
    createError.value = '当前会话缺少对端绑定标识，请先刷新会话后再创建单客报价。';
    return;
  }
  if (!formProjectId.value) {
    createError.value = '请先选择一个已确认买方的采购项目。';
    return;
  }
  const isFileOnly = formDraftMode.value === 'file_only';
  if (isFileOnly) {
    if (formAttachments.value.length === 0) {
      createError.value = '仅报价文件草稿请至少上传 1 份报价文件。';
      return;
    }
  } else {
    const toMicroUnits = (value: string): bigint => {
      const [intPart, fracPart = ''] = value.split('.');
      const padded = (fracPart + '000000').slice(0, 6);
      return BigInt(intPart || '0') * 1_000_000n + BigInt(padded);
    };
    const qtyMinRaw = formQtyMin.value.trim();
    if (!/^\d+(?:\.\d{1,6})?$/.test(qtyMinRaw) || toMicroUnits(qtyMinRaw) <= 0n) {
      createError.value = '数量下限必须为大于 0 的有效数字。';
      return;
    }
    const qtyMaxRaw = formQtyMax.value.trim();
    if (qtyMaxRaw) {
      if (!/^\d+(?:\.\d{1,6})?$/.test(qtyMaxRaw) || toMicroUnits(qtyMaxRaw) <= 0n) {
        createError.value = '数量上限必须为大于 0 的有效数字。';
        return;
      }
      if (toMicroUnits(qtyMaxRaw) < toMicroUnits(qtyMinRaw)) {
        createError.value = '数量上限不能小于数量下限。';
        return;
      }
    }
    if (!formQtyUnit.value.trim()) {
      createError.value = '请填写数量单位。';
      return;
    }
    const unitPriceRaw = formUnitPrice.value.trim();
    if (!/^\d+(?:\.\d{1,6})?$/.test(unitPriceRaw) || toMicroUnits(unitPriceRaw) <= 0n) {
      createError.value = '单价必须为大于 0 的有效数字。';
      return;
    }
    const totalPriceRaw = formTotalPrice.value.trim();
    if (totalPriceRaw && (!/^\d+(?:\.\d{1,6})?$/.test(totalPriceRaw) || toMicroUnits(totalPriceRaw) <= 0n)) {
      createError.value = '总价必须为大于 0 的有效数字。';
      return;
    }
    if (!formNamedPlace.value.trim() || !formIncoterm.value.trim() || !formPaymentTerms.value.trim()) {
      createError.value = '请完整填写贸易条款、交货地点与付款方式。';
      return;
    }
    if (!Number.isInteger(Number(formLeadValue.value)) || Number(formLeadValue.value) < 1) {
      createError.value = '交期时长必须为大于 0 的整数。';
      return;
    }
    if (!formLeadStart.value.trim()) {
      createError.value = '请填写交期起算点。';
      return;
    }
  }
  const validDate = browserDeadline(formValidUntilLocal.value);
  if (!validDate || validDate.getTime() <= Date.now()) {
    createError.value = '报价有效期必须为有效的未来时间（请避开夏令时跳过时段）。';
    return;
  }
  if (formSpecialDiscount.value && !formSpecialDiscountReason.value.trim()) {
    createError.value = '勾选特价/特殊折扣时，请填写申请原因（提交后需管理员批准）。';
    return;
  }

  const modelOrOfferingRefs = splitCommaList(formModels.value);
  const pendingFields = splitCommaList(formPendingFields.value);
  const confirmImmediately =
    !isFileOnly && formConfirmImmediately.value && pendingFields.length === 0 && modelOrOfferingRefs.length > 0;

  const conversationId = props.conversation.id;
  createSaving.value = true;
  createError.value = '';
  try {
    const payload = isFileOnly
      ? {
          quoteId: baseQuoteId.value,
          projectId: formProjectId.value,
          conversationId,
          channelAccountId: props.conversation.channelAccountId,
          recipientBindingHash: recipientBindingHash.value,
          modelOrOfferingRefs,
          validUntil: validDate.toISOString(),
          specialDiscount: formSpecialDiscount.value,
          ...(formSpecialDiscountReason.value.trim()
            ? { specialDiscountReason: formSpecialDiscountReason.value.trim() }
            : {}),
          pendingFields,
          attachments: formAttachments.value.map((att) => ({
            filename: att.filename,
            mimeType: att.mimeType,
            contentBase64: att.dataBase64,
          })),
          confirmImmediately: false,
        }
      : {
          quoteId: baseQuoteId.value,
          projectId: formProjectId.value,
          conversationId,
          channelAccountId: props.conversation.channelAccountId,
          recipientBindingHash: recipientBindingHash.value,
          modelOrOfferingRefs,
          quantityTerms: {
            min: formQtyMin.value.trim(),
            ...(formQtyMax.value.trim() ? { max: formQtyMax.value.trim() } : {}),
            unit: formQtyUnit.value.trim(),
          },
          currency: formCurrency.value.trim().toUpperCase(),
          priceTerms: {
            unitPrice: formUnitPrice.value.trim(),
            ...(formTotalPrice.value.trim() ? { totalPrice: formTotalPrice.value.trim() } : {}),
          },
          incoterm: formIncoterm.value.trim(),
          namedPlace: formNamedPlace.value.trim(),
          leadTimeTerms: {
            value: Number(formLeadValue.value),
            unit: formLeadUnit.value,
            startEvent: formLeadStart.value.trim(),
          },
          paymentTerms: formPaymentTerms.value.trim(),
          validUntil: validDate.toISOString(),
          specialDiscount: formSpecialDiscount.value,
          ...(formSpecialDiscountReason.value.trim()
            ? { specialDiscountReason: formSpecialDiscountReason.value.trim() }
            : {}),
          pendingFields,
          renderedSummary: formSummary.value.trim(),
          attachments: formAttachments.value.map((att) => ({
            filename: att.filename,
            mimeType: att.mimeType,
            contentBase64: att.dataBase64,
          })),
          confirmImmediately,
        };
    const created = await purchaseQuotesApi.create(payload);
    feedback.message.success(
      created.status === 'pending_approval'
        ? `单客报价 v${created.revision} 已创建并提交管理员审批`
        : created.status === 'confirmed'
          ? `单客报价 v${created.revision} 已确认生效，可选用发送`
          : isFileOnly
            ? `仅文件报价草稿 v${created.revision} 已保存（未填条款，确认前不可批准或发送）`
            : `单客报价草稿 v${created.revision} 已保存`,
    );
    if (conversationId !== props.conversation.id) return;
    createOpen.value = false;
    await loadQuotes();
    emit('updated');
  } catch (err) {
    if (conversationId !== props.conversation.id) return;
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    createError.value = serverMsg || '创建单客报价失败，请检查表单字段后重试。';
  } finally {
    if (conversationId === props.conversation.id) {
      createSaving.value = false;
    }
  }
}

async function confirmQuote(quote: PurchaseQuoteVersionView) {
  if (busyId.value) return;
  const conversationId = props.conversation.id;
  busyId.value = quote.id;
  try {
    const res = await purchaseQuotesApi.confirm(quote.id);
    feedback.message.success(
      res.requiresAdminApproval ? '已提交工作空间管理员审批' : '报价已确认生效',
    );
    if (conversationId !== props.conversation.id) return;
    await loadQuotes();
    emit('updated');
  } catch (err) {
    if (conversationId !== props.conversation.id) return;
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    feedback.message.error(serverMsg || '确认报价失败');
  } finally {
    if (conversationId === props.conversation.id) {
      busyId.value = null;
    }
  }
}

async function approveQuote(quote: PurchaseQuoteVersionView) {
  if (busyId.value) return;
  const conversationId = props.conversation.id;
  busyId.value = quote.id;
  try {
    await purchaseQuotesApi.approve(quote.id);
    feedback.message.success(`管理员已批准单客报价 v${quote.revision}`);
    if (conversationId !== props.conversation.id) return;
    await loadQuotes();
    emit('updated');
  } catch (err) {
    if (conversationId !== props.conversation.id) return;
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    feedback.message.error(serverMsg || '批准特价报价失败');
  } finally {
    if (conversationId === props.conversation.id) {
      busyId.value = null;
    }
  }
}

function openRevoke(quote: PurchaseQuoteVersionView) {
  revokeTarget.value = quote;
  revokeReason.value = '';
  revokeError.value = '';
  revokeOpen.value = true;
}

async function submitRevoke() {
  const target = revokeTarget.value;
  if (!target || revokeSaving.value) return;
  if (!revokeReason.value.trim()) {
    revokeError.value = '请填写撤销原因。';
    return;
  }
  const conversationId = props.conversation.id;
  revokeSaving.value = true;
  revokeError.value = '';
  try {
    await purchaseQuotesApi.revoke(target.id, revokeReason.value.trim());
    feedback.message.success(`已撤销报价 v${target.revision}`);
    if (conversationId !== props.conversation.id) return;
    revokeOpen.value = false;
    await loadQuotes();
    emit('updated');
  } catch (err) {
    if (conversationId !== props.conversation.id) return;
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    revokeError.value = serverMsg || '撤销报价失败，请重试。';
  } finally {
    if (conversationId === props.conversation.id) {
      revokeSaving.value = false;
    }
  }
}

function openDispatchDetail(quote: PurchaseQuoteVersionView) {
  detailQuote.value = quote;
  detailOpen.value = true;
}

function openExternalDispatch(quote: PurchaseQuoteVersionView) {
  externalTarget.value = quote;
  externalNote.value = '';
  externalError.value = '';
  externalIdempotencyKey.value = crypto.randomUUID();
  externalOpen.value = true;
}

async function submitExternalDispatch() {
  const target = externalTarget.value;
  if (!target || externalSaving.value) return;
  if (!externalNote.value.trim()) {
    externalError.value = '请说明外部发送途径与时间（例如：手机 WhatsApp 或邮件已发送）。';
    return;
  }
  if (!recipientBindingHash.value) {
    externalError.value = '当前会话缺少对端绑定指纹，请刷新会话后重试。';
    return;
  }
  const conversationId = props.conversation.id;
  externalSaving.value = true;
  externalError.value = '';
  try {
    await purchaseQuotesApi.externalDispatch(target.id, {
      idempotencyKey: externalIdempotencyKey.value,
      conversationId,
      recipientBindingHash: recipientBindingHash.value,
      externalChannelNote: externalNote.value.trim(),
    });
    feedback.message.success('已补记外部发送记录');
    if (conversationId !== props.conversation.id) return;
    externalOpen.value = false;
    await loadQuotes();
    emit('updated');
  } catch (err) {
    if (conversationId !== props.conversation.id) return;
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    externalError.value = serverMsg || '补记外部发送失败，请重试。';
  } finally {
    if (conversationId === props.conversation.id) {
      externalSaving.value = false;
    }
  }
}

async function markCustomerConfirmed(dispatch: PurchaseQuoteDispatchView) {
  if (busyId.value) return;
  const conversationId = props.conversation.id;
  busyId.value = dispatch.id;
  try {
    await purchaseQuotesApi.markCustomerConfirmed(dispatch.id);
    feedback.message.success('已标记客户确认收到该报价');
    if (conversationId !== props.conversation.id) return;
    await loadQuotes();
    emit('updated');
  } catch (err) {
    if (conversationId !== props.conversation.id) return;
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    feedback.message.error(serverMsg || '标记失败，请重试');
  } finally {
    if (conversationId === props.conversation.id) {
      busyId.value = null;
    }
  }
}

function openRecordOutcome(quote: PurchaseQuoteVersionView, dispatch: PurchaseQuoteDispatchView) {
  const followDate = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  followDate.setHours(10, 0, 0, 0);
  outcomeTarget.value = quote;
  outcomeDispatch.value = dispatch;
  outcomeEvidence.value = quote.termsComplete
    ? `已发出单客报价 v${quote.revision}（${quote.currency ?? ''} ${quote.priceTerms.unitPrice ?? ''} · ${quote.incoterm ?? ''} ${quote.namedPlace ?? ''}）`
    : `已发出单客报价 v${quote.revision}`;
  outcomeWithReminder.value = true;
  outcomeDueLocal.value = toLocalDateTimeInputValue(followDate);
  outcomeTimeZone.value = defaultTimeZone();
  outcomeReminderNote.value = `跟进单客报价 v${quote.revision} 客户反馈`;
  outcomeError.value = '';
  outcomeCommandId.value = crypto.randomUUID();
  outcomeReminderCommandId.value = crypto.randomUUID();
  outcomeOpen.value = true;
}

async function submitRecordOutcome() {
  const quote = outcomeTarget.value;
  const dispatch = outcomeDispatch.value;
  if (!quote || !dispatch || outcomeSaving.value) return;
  if (!outcomeEvidence.value.trim()) {
    outcomeError.value = '请填写报价发出说明。';
    return;
  }
  let reminderPayload:
    | {
        commandId: string;
        dueAt: string;
        timeZone: string;
        note: string;
      }
    | undefined;
  if (outcomeWithReminder.value) {
    const due = browserDeadline(outcomeDueLocal.value);
    if (!due) {
      outcomeError.value = '请选择有效的跟进提醒时间（请避开夏令时跳过时段）。';
      return;
    }
    if (!outcomeReminderNote.value.trim()) {
      outcomeError.value = '请填写跟进提醒内容。';
      return;
    }
    reminderPayload = {
      commandId: outcomeReminderCommandId.value,
      dueAt: due.toISOString(),
      timeZone: outcomeTimeZone.value,
      note: outcomeReminderNote.value.trim(),
    };
  }

  const conversationId = props.conversation.id;
  outcomeSaving.value = true;
  outcomeError.value = '';
  try {
    const res = await purchaseQuotesApi.recordOutcome(quote.id, {
      commandId: outcomeCommandId.value,
      dispatchId: dispatch.id,
      evidence: outcomeEvidence.value.trim(),
      ...(reminderPayload ? { reminder: reminderPayload } : {}),
    });
    feedback.message.success(
      res.reminderId ? '已登记采购报价进展并创建跟进提醒（不计入成交额）' : '已登记采购报价进展（不计入成交额）',
    );
    if (conversationId !== props.conversation.id) return;
    outcomeOpen.value = false;
    await loadQuotes();
    emit('updated');
    if (res.reminderId) emit('reminderCreated');
  } catch (err) {
    if (conversationId !== props.conversation.id) return;
    const serverMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message;
    outcomeError.value = serverMsg || '登记报价进展失败，请重试。';
  } finally {
    if (conversationId === props.conversation.id) {
      outcomeSaving.value = false;
    }
  }
}

defineExpose({
  openCreateModal,
  refresh: loadQuotes,
});
</script>

<template>
  <div class="iqp" data-gs="inbox-quotes-panel">
    <div class="iqp__head">
      <div class="iqp__title-group">
        <strong class="iqp__title">单客报价</strong>
        <span v-if="quotes.length" class="iqp__badge">{{ quotes.length }}</span>
      </div>
      <Button size="small" type="primary" class="iqp__create-btn" @click="openCreateModal()">
        新建报价
      </Button>
    </div>

    <p class="iqp__hint">
      单客报价强制绑定当前买方、采购项目、条款与有效期，仅用于当前客户，不进入通用资料库。特价需管理员批准。
    </p>

    <InboxQuoteLineReview
      v-if="lineReviewAvailable"
      :conversation-id="props.conversation.id"
      :channel-account-id="props.conversation.channelAccountId"
      :known-models="conversationQuoteModels"
    />

    <Skeleton v-if="loading && !quotes.length" active :paragraph="{ rows: 3 }" />
    <Alert v-else-if="error" type="error" show-icon :message="error">
      <template #action>
        <Button size="small" @click="loadQuotes">重试</Button>
      </template>
    </Alert>

    <div v-else-if="quotes.length" class="iqp__list">
      <article
        v-for="quote in quotes"
        :key="quote.id"
        class="iqp__card"
        :class="{
          'is-active': activeQuoteVersionId === quote.id,
          'is-busy': busyId === quote.id || busyId === latestDispatchOf(quote)?.id,
        }"
      >
        <div class="flex flex-wrap items-center justify-between gap-1">
          <div class="flex flex-wrap items-center gap-1">
            <strong class="text-sm text-[var(--gs-fg)]">v{{ quote.revision }}</strong>
            <Tag :color="quoteStatusMeta(quote.status, quote.expired).color">
              {{ quoteStatusMeta(quote.status, quote.expired).label }}
            </Tag>
            <Tag v-if="!quote.termsComplete" color="gold">仅文件草稿</Tag>
            <Tag v-if="quote.specialDiscount" color="volcano">特价</Tag>
          </div>
          <span class="tabular-nums text-[11px] text-[var(--gs-fg-muted)]">
            有效期至 {{ quote.validUntil.slice(0, 10) }}
          </span>
        </div>

        <div class="grid gap-0.5 text-[var(--gs-fg-2)]">
          <div>
            <strong>{{ quote.projectTitle }}</strong> · {{ quote.buyerName }}
          </div>
          <div v-if="quote.modelOrOfferingRefs.length">
            型号：{{ quote.modelOrOfferingRefs.join(' / ') }}
          </div>
          <div v-else-if="quote.status === 'draft' || quote.status === 'pending_approval'" class="text-[var(--gs-fg-muted)]">
            型号或产品待核，请新建修订版补齐后再确认。
          </div>
          <template v-if="quote.termsComplete && quote.quantityTerms && quote.leadTimeTerms">
            <div class="font-medium tabular-nums text-[var(--gs-fg)]">
              {{ quote.currency }} {{ quote.priceTerms.unitPrice }}
              <span v-if="quote.priceTerms.totalPrice" class="font-normal text-[var(--gs-fg-muted)]">
                （总价 {{ quote.currency }} {{ quote.priceTerms.totalPrice }}）
              </span>
              · {{ quote.quantityTerms.min }}{{ quote.quantityTerms.max ? `–${quote.quantityTerms.max}` : '' }} {{ quote.quantityTerms.unit }}
            </div>
            <div>
              条款：{{ quote.incoterm }} {{ quote.namedPlace }} · 交期：{{ quote.leadTimeTerms.startEvent }}后
              {{ quote.leadTimeTerms.value }} {{ leadUnitLabel(quote.leadTimeTerms.unit) }}
            </div>
            <div>付款：{{ quote.paymentTerms }}</div>
          </template>
          <div v-else class="text-[var(--gs-fg-muted)]">
            仅报价文件草稿，商业条款待补齐（未伪造价格或条款；请新建修订版补齐后再确认、审批或发送）。
          </div>
          <div v-if="quote.specialDiscountReason" class="text-[var(--gs-warn-fg)]">
            特价说明：{{ quote.specialDiscountReason }}
          </div>
          <div v-if="quote.pendingFields.length" class="text-[var(--gs-warn-fg)]">
            待确认项：{{ quote.pendingFields.join('、') }}
          </div>
          <div v-if="quote.revokeReason" class="text-[var(--gs-danger-fg)]">
            撤销原因：{{ quote.revokeReason }}
          </div>
        </div>

        <!-- 报价专属附件 -->
        <div v-if="quote.attachments.length" class="flex flex-wrap items-center gap-1.5">
          <span class="text-[11px] text-[var(--gs-fg-muted)]">专属附件（{{ quote.attachments.length }}）：</span>
          <a
            v-for="att in quote.attachments"
            :key="att.id"
            :href="purchaseQuotesApi.attachmentUrl(quote.id, att.id)"
            target="_blank"
            rel="noopener"
            class="inline-flex items-center gap-1 rounded border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--gs-accent-fg)] no-underline hover:underline"
          >
            {{ att.filename }} ({{ formatBytes(att.byteLength) }})
          </a>
        </div>

        <!-- 最近发送结果 -->
        <div
          v-if="latestDispatchOf(quote)"
          class="grid gap-1 rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-2"
        >
          <div class="flex flex-wrap items-center justify-between gap-1">
            <span>
              最近发送：
              <Tag :color="deliveryItemTagColor(latestDispatchOf(quote)!.state)">
                {{ deliveryStatusLabel(latestDispatchOf(quote)!.state) }}
              </Tag>
            </span>
            <span class="text-[11px] text-[var(--gs-fg-muted)]">
              {{ formatStamp(latestDispatchOf(quote)!.createdAt) }}
            </span>
          </div>
          <div v-if="latestDispatchOf(quote)!.customerConfirmedAt" class="text-[11px] text-[var(--gs-success-fg)]">
            客户已确认收到（{{ formatStamp(latestDispatchOf(quote)!.customerConfirmedAt) }}）
          </div>
          <div v-if="latestDispatchOf(quote)!.externalChannelNote" class="text-[11px] text-[var(--gs-fg-muted)]">
            外部记录：{{ latestDispatchOf(quote)!.externalChannelNote }}
          </div>
          <div v-if="latestDispatchOf(quote)!.purchaseEventId" class="text-[11px] text-[var(--gs-success-fg)]">
            已登记至采购项目进展
          </div>
        </div>

        <section v-if="diff && diff.current.id === quote.id" class="grid min-w-0 gap-2">
          <div class="flex flex-wrap items-center gap-1">
            对比来源
            <Button
              v-for="version in diff.history"
              :key="version.id"
              size="small"
              :aria-pressed="version.id === diff.previous.id"
              :type="version.id === diff.previous.id ? 'primary' : 'default'"
              @click="comparison = { current: quote.id, previous: version.id }"
            >v{{ version.revision }}</Button>
          </div>
          <p class="iqp__hint">仅对比可见版本。频率和运费摘自原文，请核实。修订时需重新上传附件，旧版批准不沿用。</p>
          <table class="iqp__diff">
            <thead>
              <tr><th>商业字段</th><th>来源 v{{ diff.previous.revision }}</th><th>当前 v{{ quote.revision }}</th></tr>
            </thead>
            <tbody>
              <tr v-for="row in diff.rows" :key="row.label" :class="{ 'is-changed': row.changed }">
                <th scope="row">{{ row.label }}<span v-if="row.changed"> · 有变更</span></th>
                <td>{{ row.from ?? '待核' }}</td>
                <td>{{ row.to ?? '待核' }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <!-- 操作区 -->
        <div class="flex flex-wrap items-center gap-1.5 pt-1">
          <Button
            v-if="canSendQuote(quote)"
            size="small"
            type="primary"
            @click="emit('useQuote', quote)"
          >
            {{ activeQuoteVersionId === quote.id ? '已选用发送' : '选用此报价发送' }}
          </Button>

          <Button
            v-if="quote.status === 'draft' && !quote.expired"
            size="small"
            type="primary"
            :disabled="!quote.termsComplete || !quote.modelOrOfferingRefs.length || quote.pendingFields.length > 0 || busyId === quote.id"
            @click="confirmQuote(quote)"
          >
            {{ quote.specialDiscount ? '提交管理员审批' : '确认生效' }}
          </Button>

          <Button
            v-if="quote.status === 'pending_approval' && canApproveSpecialDiscount && !quote.expired"
            size="small"
            type="primary"
            :disabled="!quote.termsComplete || !quote.modelOrOfferingRefs.length || quote.pendingFields.length > 0 || busyId === quote.id"
            @click="approveQuote(quote)"
          >
            管理员批准
          </Button>

          <Button
            v-if="historyById.get(quote.id)?.length"
            size="small"
            :aria-expanded="diff?.current.id === quote.id"
            @click="toggleComparison(quote)"
          >{{ diff?.current.id === quote.id ? '收起核对' : '核对版本' }}</Button>

          <Button size="small" @click="openCreateModal(quote)">新建修订版</Button>

          <Button
            v-if="quote.dispatches.length"
            size="small"
            @click="openDispatchDetail(quote)"
          >
            查看逐件发送结果
          </Button>

          <Button
            v-if="canSendQuote(quote)"
            size="small"
            @click="openExternalDispatch(quote)"
          >
            补记外部发送
          </Button>

          <Button
            v-if="
              latestDispatchOf(quote) &&
              canRecordOutcome(latestDispatchOf(quote)) &&
              !latestDispatchOf(quote)!.customerConfirmedAt
            "
            size="small"
            :disabled="busyId === latestDispatchOf(quote)!.id"
            @click="markCustomerConfirmed(latestDispatchOf(quote)!)"
          >
            标记客户确认收到
          </Button>

          <template v-if="latestDispatchOf(quote) && !latestDispatchOf(quote)!.purchaseEventId">
            <Button
              v-if="canRecordOutcome(latestDispatchOf(quote))"
              size="small"
              @click="openRecordOutcome(quote, latestDispatchOf(quote)!)"
            >
              登记报价并设提醒
            </Button>
            <Tooltip
              v-else
              title="当前发送结果为未知、部分失败或尚未提交设备，不能登记为已发报价；请先核对实际发送结果。"
            >
              <Button size="small" disabled>登记报价并设提醒</Button>
            </Tooltip>
          </template>

          <Button
            v-if="quote.status !== 'revoked'"
            size="small"
            danger
            @click="openRevoke(quote)"
          >
            撤销
          </Button>
        </div>
      </article>
    </div>

    <div v-else class="iqp__empty">
      <p class="m-0 mb-1.5 font-medium text-[var(--gs-fg)]">暂无单客报价版本</p>
      <p class="m-0 mb-3">在采购项目中确认买方后，可在此创建带版本、条款和专属附件的单客报价。</p>
      <Button size="small" type="primary" @click="openCreateModal()">新建单客报价</Button>
    </div>

    <!-- 新建 / 修订单客报价弹窗 -->
    <Modal
      v-model:open="createOpen"
      :title="baseQuoteId ? `新建单客报价修订版（${baseRevisionLabel}）` : '新建单客报价'"
      ok-text="保存报价版本"
      cancel-text="取消"
      :width="680"
      :confirm-loading="createSaving"
      :closable="!createSaving"
      :mask-closable="!createSaving"
      @ok="submitCreateQuote"
    >
      <div class="grid gap-3 pt-2">
        <Skeleton v-if="loadingProjects" active :paragraph="{ rows: 2 }" />
        <Alert
          v-else-if="!baseQuoteId && !confirmedBuyerProjects.length"
          type="warning"
          show-icon
          message="当前会话尚未关联已确认买方主体的采购项目，已留空避免误选其他客户项目。请先通过消息上的「归入采购」将本会话归入采购项目并确认买方，再创建单客报价。"
        />

        <label class="grid gap-1 text-xs">
          <span class="font-medium">关联采购项目（仅限本会话已关联且已确认买方的项目）</span>
          <Select
            v-model:value="formProjectId"
            show-search
            option-filter-prop="label"
            placeholder="请先通过「归入采购」关联本会话对应的采购项目"
            :disabled="createSaving || Boolean(baseQuoteId) || !selectableBuyerProjects.length"
            :options="
              selectableBuyerProjects.map((p) => ({
                value: p.id,
                label: `${p.relatedConversation ? '[本会话]' : '[关联已失效]'} ${p.title} · 买方：${p.buyerName}`,
              }))
            "
          />
          <span class="text-[11px] text-[var(--gs-fg-muted)]">
            锁定收件人：{{ lockedRecipientLabel }}（切换采购项目不会更换当前会话收件人）
          </span>
        </label>

        <div
          class="inline-flex w-fit rounded-full border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-0.5"
          role="tablist"
          aria-label="报价录入方式"
        >
          <button
            type="button"
            role="tab"
            class="cursor-pointer rounded-full border-0 px-3 py-1 text-xs font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50"
            :class="
              formDraftMode === 'structured'
                ? 'bg-[var(--gs-accent-soft)] text-[var(--gs-accent-fg)]'
                : 'bg-transparent text-[var(--gs-fg-muted)]'
            "
            :aria-selected="formDraftMode === 'structured'"
            :disabled="createSaving"
            @click="formDraftMode = 'structured'"
          >
            填写结构化条款（可确认 / 发送）
          </button>
          <button
            type="button"
            role="tab"
            class="cursor-pointer rounded-full border-0 px-3 py-1 text-xs font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50"
            :class="
              formDraftMode === 'file_only'
                ? 'bg-[var(--gs-accent-soft)] text-[var(--gs-accent-fg)]'
                : 'bg-transparent text-[var(--gs-fg-muted)]'
            "
            :aria-selected="formDraftMode === 'file_only'"
            :disabled="createSaving"
            @click="formDraftMode = 'file_only'"
          >
            仅报价文件草稿（不填条款）
          </button>
        </div>

        <Alert
          v-if="formDraftMode === 'file_only'"
          type="info"
          show-icon
          message="仅报价文件草稿会加密保存报价附件，不伪造价格、币种、数量、交期或付款条款。未通过修订版补齐结构化条款并确认/批准前，不能批准或发送。"
        />

        <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <label class="grid gap-1 text-xs">
            <span class="font-medium">
              {{ formDraftMode === 'file_only' ? '型号 / 产品（选填，留空记为待核）' : '型号 / 产品（确认前必填，逗号分隔）' }}
            </span>
            <Input v-model:value="formModels" :disabled="createSaving" placeholder="例如：WP-500-60Hz" />
          </label>
          <label v-if="formDraftMode === 'structured'" class="grid gap-1 text-xs">
            <span class="font-medium">币种（ISO 三字母）</span>
            <Select
              v-model:value="formCurrency"
              :disabled="createSaving"
              :options="[
                { label: 'USD 美元', value: 'USD' },
                { label: 'EUR 欧元', value: 'EUR' },
                { label: 'CNY 人民币', value: 'CNY' },
                { label: 'GBP 英镑', value: 'GBP' },
                { label: 'MXN 墨西哥比索', value: 'MXN' },
              ]"
            />
          </label>
          <label v-else class="grid gap-1 text-xs">
            <span class="font-medium">有效期至（必填，浏览器时间 {{ defaultTimeZone() }}）</span>
            <input
              v-model="formValidUntilLocal"
              type="datetime-local"
              class="rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface)] px-2.5 py-1 text-sm"
              :disabled="createSaving"
            />
          </label>
        </div>

        <template v-if="formDraftMode === 'structured'">
        <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <label class="grid gap-1 text-xs">
            <span class="font-medium">数量下限（必填）</span>
            <Input v-model:value="formQtyMin" :disabled="createSaving" placeholder="500" />
          </label>
          <label class="grid gap-1 text-xs">
            <span class="font-medium">数量上限（选填）</span>
            <Input v-model:value="formQtyMax" :disabled="createSaving" placeholder="1000" />
          </label>
          <label class="grid gap-1 text-xs">
            <span class="font-medium">单位（必填）</span>
            <Input v-model:value="formQtyUnit" :disabled="createSaving" placeholder="pcs / sets" />
          </label>
        </div>

        <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <label class="grid gap-1 text-xs">
            <span class="font-medium">单价（必填）</span>
            <Input v-model:value="formUnitPrice" :disabled="createSaving" placeholder="128.50" />
          </label>
          <label class="grid gap-1 text-xs">
            <span class="font-medium">总价（选填）</span>
            <Input v-model:value="formTotalPrice" :disabled="createSaving" placeholder="64250.00" />
          </label>
        </div>

        <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <label class="grid gap-1 text-xs">
            <span class="font-medium">贸易条款（必填）</span>
            <Select
              v-model:value="formIncoterm"
              :disabled="createSaving"
              :options="[
                { label: 'FOB', value: 'FOB' },
                { label: 'CIF', value: 'CIF' },
                { label: 'EXW', value: 'EXW' },
                { label: 'CFR', value: 'CFR' },
                { label: 'DDP', value: 'DDP' },
                { label: 'DAP', value: 'DAP' },
              ]"
            />
          </label>
          <label class="grid gap-1 text-xs">
            <span class="font-medium">交货 / 目的港口地点（必填）</span>
            <Input v-model:value="formNamedPlace" :disabled="createSaving" placeholder="例如：Manzanillo / Shanghai" />
          </label>
        </div>

        <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <label class="grid gap-1 text-xs">
            <span class="font-medium">交期时长</span>
            <InputNumber v-model:value="formLeadValue" :min="1" :max="3650" class="w-full" :disabled="createSaving" />
          </label>
          <label class="grid gap-1 text-xs">
            <span class="font-medium">交期单位</span>
            <Select
              v-model:value="formLeadUnit"
              :disabled="createSaving"
              :options="[
                { label: '自然天', value: 'days' },
                { label: '工作日', value: 'business_days' },
                { label: '周', value: 'weeks' },
              ]"
            />
          </label>
          <label class="grid gap-1 text-xs">
            <span class="font-medium">起算点（必填）</span>
            <Input v-model:value="formLeadStart" :disabled="createSaving" placeholder="收到定金" />
          </label>
        </div>

        <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <label class="grid gap-1 text-xs">
            <span class="font-medium">付款方式（必填）</span>
            <Input v-model:value="formPaymentTerms" :disabled="createSaving" />
          </label>
          <label class="grid gap-1 text-xs">
            <span class="font-medium">有效期至（必填，浏览器时间 {{ defaultTimeZone() }}）</span>
            <input
              v-model="formValidUntilLocal"
              type="datetime-local"
              class="rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface)] px-2.5 py-1 text-sm"
              :disabled="createSaving"
            />
          </label>
        </div>
        </template>

        <label class="grid gap-1 text-xs">
          <span class="font-medium">
            {{
              formDraftMode === 'file_only'
                ? '其他待确认项（选填，逗号分隔；未填商业条款将自动列入待确认项）'
                : '待确认项（逗号分隔，填了则只能先存草稿）'
            }}
          </span>
          <Input v-model:value="formPendingFields" :disabled="createSaving" placeholder="例如：目的港海运费、包装唛头" />
        </label>

        <div class="grid gap-2 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-3">
          <Checkbox v-model:checked="formSpecialDiscount" :disabled="createSaving">
            此报价包含特价或特殊折扣（提交后需工作空间管理员批准）
          </Checkbox>
          <Input
            v-if="formSpecialDiscount"
            v-model:value="formSpecialDiscountReason"
            :maxlength="300"
            :disabled="createSaving"
            placeholder="请说明特价或特殊折扣申请原因（必填）"
          />
        </div>

        <label v-if="formDraftMode === 'structured'" class="grid gap-1 text-xs">
          <span class="font-medium">对外报价摘要（留空将自动按条款生成）</span>
          <Input.TextArea
            v-model:value="formSummary"
            :rows="3"
            :maxlength="4000"
            :disabled="createSaving"
            placeholder="可留空自动生成标准报价摘要，发送时会自动填入输入框。"
          />
        </label>

        <!-- 专属报价附件 -->
        <div class="grid gap-2 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-medium">
              {{
                formDraftMode === 'file_only'
                  ? '专属报价附件（必填 1–3 件，加密隔离存储，不进通用资料库）'
                  : '专属报价附件（0–3 件，加密隔离存储，不进通用资料库）'
              }}
            </span>
            <input
              ref="quoteFileInputRef"
              type="file"
              multiple
              :accept="QUOTE_FILE_ACCEPT"
              class="hidden"
              @change="onQuoteFilesSelected"
            />
            <Button
              size="small"
              :disabled="createSaving || formAttachments.length >= 3"
              @click="quoteFileInputRef?.click()"
            >
              上传报价单 / PDF / 表格
            </Button>
          </div>
          <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
            现有报价文件将作为专属附件保存。仅上传文件可先存草稿，系统不会从文件自动提取或伪造条款；确认发送前需补齐结构化条款。
          </p>
          <div v-if="formAttachments.length" class="grid gap-1">
            <div
              v-for="att in formAttachments"
              :key="att.id"
              class="flex items-center justify-between rounded bg-[var(--gs-surface)] px-2 py-1 text-xs"
            >
              <span class="truncate">{{ att.filename }} · {{ formatBytes(att.size) }}</span>
              <Button type="link" size="small" danger @click="removeQuoteAttachment(att.id)">移除</Button>
            </div>
          </div>
          <div v-if="formRejectedAttachments.length" class="grid gap-1">
            <div
              v-for="rej in formRejectedAttachments"
              :key="rej.id"
              class="text-xs text-[var(--gs-danger-fg)]"
            >
              未加入：{{ rej.filename }} — {{ rej.reason }}
            </div>
          </div>
        </div>

        <p
          v-if="formDraftMode === 'file_only'"
          class="m-0 text-xs text-[var(--gs-fg-muted)]"
        >
          仅报价文件草稿只会保存为草稿；补齐结构化条款并经确认/批准前，不可批准或发送。
        </p>
        <p v-else-if="!splitCommaList(formModels).length || splitCommaList(formPendingFields).length" class="m-0 text-xs text-[var(--gs-fg-muted)]">
          缺少型号或产品，或仍有待确认条款，本次只保存草稿。
        </p>
        <Checkbox v-else v-model:checked="formConfirmImmediately" :disabled="createSaving">
          {{
            formSpecialDiscount
              ? '创建后直接提交管理员审批'
              : '创建后直接确认生效（确认后可立即在会话中选用发送）'
          }}
        </Checkbox>

        <Alert v-if="createError" type="error" show-icon :message="createError" />
      </div>
    </Modal>

    <!-- 撤销报价弹窗 -->
    <Modal
      v-model:open="revokeOpen"
      title="撤销单客报价版本"
      ok-text="确认撤销"
      cancel-text="取消"
      :ok-button-props="{ danger: true }"
      :confirm-loading="revokeSaving"
      @ok="submitRevoke"
    >
      <div class="grid gap-3 pt-2">
        <p class="m-0 text-sm">撤销后该报价版本不可再被选用发送，已有历史发送记录仍会保留供审计。</p>
        <Input.TextArea
          v-model:value="revokeReason"
          :rows="3"
          :maxlength="300"
          :disabled="revokeSaving"
          placeholder="请填写撤销原因（例如：海运费变动，已改出新版）"
        />
        <Alert v-if="revokeError" type="error" show-icon :message="revokeError" />
      </div>
    </Modal>

    <!-- 逐件发送结果弹窗 -->
    <Modal
      v-model:open="detailOpen"
      :title="detailQuote ? `单客报价 v${detailQuote.revision} 发送记录与逐件结果` : '发送记录'"
      :footer="null"
      :width="620"
    >
      <div v-if="detailQuote" class="grid gap-3 pt-2">
        <div
          v-for="dispatch in detailQuote.dispatches"
          :key="dispatch.id"
          class="grid gap-2 rounded-lg border border-[var(--gs-border)] p-3 text-xs"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <Space :size="6">
              <Tag :color="deliveryItemTagColor(dispatch.state)">{{ deliveryStatusLabel(dispatch.state) }}</Tag>
              <span v-if="dispatch.customerConfirmedAt" class="text-[var(--gs-success-fg)]">
                客户确认收到：{{ formatStamp(dispatch.customerConfirmedAt) }}
              </span>
            </Space>
            <span class="text-[var(--gs-fg-muted)]">{{ formatStamp(dispatch.createdAt) }}</span>
          </div>

          <Alert
            v-if="dispatch.state === 'unknown' || dispatch.state === 'partial'"
            type="warning"
            show-icon
            message="部分或全部发送结果待核实，请先查看手机或等待回执，切勿整包重发，也不能登记为已报价。"
          />

          <div v-if="dispatch.externalChannelNote" class="text-[var(--gs-fg-2)]">
            外部补记说明：{{ dispatch.externalChannelNote }}
          </div>
          <div v-if="dispatch.lastFailureCode" class="text-[var(--gs-danger-fg)]">
            失败码：{{ dispatch.lastFailureCode }}
          </div>

          <div v-if="Array.isArray(dispatch.deliveryItems) && dispatch.deliveryItems.length" class="grid gap-1">
            <strong class="text-xs">逐件投递明细：</strong>
            <div
              v-for="item in dispatch.deliveryItems"
              :key="item.itemIndex"
              class="flex flex-wrap items-center justify-between gap-2 rounded bg-[var(--gs-surface-2)] px-2 py-1"
            >
              <span>
                #{{ item.itemIndex + 1 }} · {{ item.filename || item.itemKind || item.kind || '正文' }}
              </span>
              <Space :size="4">
                <Tag :color="deliveryItemTagColor(item.status)">{{ deliveryStatusLabel(item.status) }}</Tag>
                <span v-if="item.errorCode" class="text-[var(--gs-danger-fg)]">{{ item.errorCode }}</span>
              </Space>
            </div>
          </div>
        </div>
      </div>
    </Modal>

    <!-- 补记外部发送弹窗 -->
    <Modal
      v-model:open="externalOpen"
      title="补记外部发送单客报价"
      ok-text="保存外部记录"
      cancel-text="取消"
      :confirm-loading="externalSaving"
      @ok="submitExternalDispatch"
    >
      <div class="grid gap-3 pt-2">
        <Alert
          type="info"
          show-icon
          message="仅用于登记已在手机 WhatsApp、邮件或其他渠道发出的已确认报价，不会通过系统重新发送。"
        />
        <Input.TextArea
          v-model:value="externalNote"
          :rows="3"
          :maxlength="300"
          :disabled="externalSaving"
          placeholder="例如：已通过业务手机 WhatsApp 直接发送 PDF 报价单给 Ana"
        />
        <Alert v-if="externalError" type="error" show-icon :message="externalError" />
      </div>
    </Modal>

    <!-- 登记报价并设提醒弹窗 -->
    <Modal
      v-model:open="outcomeOpen"
      title="登记采购报价进展并设提醒"
      ok-text="确认登记"
      cancel-text="取消"
      :confirm-loading="outcomeSaving"
      @ok="submitRecordOutcome"
    >
      <div class="grid gap-3 pt-2">
        <Alert
          type="info"
          show-icon
          message="登记后会复用原采购项目记录「已报价」进展（绝不计入成交额），并可顺带创建个人跟进提醒。"
        />
        <label class="grid gap-1 text-xs">
          <span class="font-medium">报价发出依据（必填）</span>
          <Input.TextArea
            v-model:value="outcomeEvidence"
            :rows="2"
            :maxlength="500"
            :disabled="outcomeSaving"
          />
        </label>
        <div class="grid gap-2 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-3">
          <Checkbox v-model:checked="outcomeWithReminder" :disabled="outcomeSaving">
            同时设置个人跟进提醒
          </Checkbox>
          <template v-if="outcomeWithReminder">
            <label class="grid gap-1 text-xs">
              <span class="font-medium">提醒时间（浏览器时间 {{ defaultTimeZone() }}）</span>
              <input
                v-model="outcomeDueLocal"
                type="datetime-local"
                class="rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface)] px-2.5 py-1 text-sm"
                :disabled="outcomeSaving"
              />
            </label>
            <label class="grid gap-1 text-xs">
              <span class="font-medium">显示时区（仅调整显示，不改变提醒时刻）</span>
              <Select
                v-model:value="outcomeTimeZone"
                show-search
                size="small"
                :options="COMMON_TIME_ZONES"
                :disabled="outcomeSaving"
              />
              <span class="text-[11px] text-[var(--gs-fg-muted)]" aria-live="polite">
                {{ deadlinePreview(outcomeDueLocal, outcomeTimeZone) || '请选择有效的浏览器当地时间，请避开夏令时跳过的时段。' }}
              </span>
            </label>
            <label class="grid gap-1 text-xs">
              <span class="font-medium">提醒内容</span>
              <Input v-model:value="outcomeReminderNote" :maxlength="400" :disabled="outcomeSaving" />
            </label>
          </template>
        </div>
        <Alert v-if="outcomeError" type="error" show-icon :message="outcomeError" />
      </div>
    </Modal>
  </div>
</template>

<style scoped>
.iqp {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.iqp__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.iqp__title-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.iqp__title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--gs-fg);
}

.iqp__badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 7px;
  border-radius: 9999px;
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.iqp__create-btn {
  border-radius: 9999px;
  padding-inline: 12px;
}

.iqp__hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--gs-fg-muted);
}

.iqp__list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.iqp__card {
  display: grid;
  gap: 8px;
  padding: 12px;
  border-radius: 14px;
  background: var(--gs-surface-2);
  border: 1px solid transparent;
  font-size: 12px;
  transition: background-color 150ms cubic-bezier(0.2, 0, 0, 1), border-color 150ms cubic-bezier(0.2, 0, 0, 1), opacity 150ms ease;
}

.iqp__card:hover {
  border-color: var(--gs-border);
}

.iqp__card.is-active {
  background: var(--gs-accent-soft);
  border-color: var(--gs-accent-soft-border);
}

.iqp__card.is-busy {
  opacity: 0.6;
  pointer-events: none;
}

.iqp__diff {
  width: 100%;
  table-layout: fixed;
  text-align: left;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}

.iqp__diff :is(th, td) {
  padding: 5px;
  vertical-align: top;
  white-space: pre-wrap;
  border-bottom: 1px solid var(--gs-border);
}

.iqp__diff .is-changed {
  background: var(--gs-accent-soft);
  font-weight: 600;
}

.iqp__empty {
  padding: 20px 14px;
  border-radius: 14px;
  background: var(--gs-surface-2);
  text-align: center;
  font-size: 12px;
  color: var(--gs-fg-muted);
}

@media (prefers-reduced-motion: reduce) {
  .iqp__card,
  .transition-colors {
    transition: none;
  }
}
</style>
