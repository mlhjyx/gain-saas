import type { ContactAvatarRef } from '@/domains/customers/contact-avatar';
import { uuidValidator } from '@/utils/id';
/**
 * 商机与报价（/purchases）业务域 API 客户端（100% 对齐 apps/server 真实源码）。
 *
 * 后端路由源码对照：
 *  - apps/server/src/purchases/purchase.controller.ts:10-25（GET /api/purchases、POST /api/purchases/actions）
 *  - apps/server/src/purchases/purchase-read.ts:21-278（唯一真值 mode: 'legacy' | 'active' | 'paused'、看板/报告/旧商机）
 *  - apps/server/src/purchases/purchase-command.ts:19-39（13 类命令，必带 commandId，项目写动作必带乐观锁 version）
 *  - apps/server/src/purchases/purchase-quote.controller.ts:17-118（需同时部署放行报价路径的 BFF）
 *  - apps/server/src/channels/chat/channel-chat-read.controller.ts:47-114（WhatsApp 消息导入采购来源与来源回看）
 *  - apps/server/src/qgo/qgo.controller.ts:13-59（mode === 'legacy' 时旧商机只读兜底 GET /api/qgos、GET /api/qgos/:id）
 *
 * 硬红线：
 *  - POST /api/purchases/actions 必带 UUID commandId + Idempotency-Key，项目级变更强制校验正整数乐观锁 version；
 *  - 报价附件硬校验复用 3 件 / 单件 10MiB / 合计 20MiB 及后端允许 MIME 集（不含音频/视频/zip）；
 *  - Admin 专属：switchPurchaseMode、assignPurchaseProject、approvePurchaseQuoteVersion（Member 严禁调用，防 403）。
 */

import { ApiError, httpGet, httpPost, httpRequest, type PagedEnvelope } from '../http';
import {
  MAX_ATTACHMENT_COUNT, MAX_SINGLE_ATTACHMENT_BYTES, MAX_TOTAL_ATTACHMENT_BYTES,
  validateAttachmentBatch, type AttachmentValidationResult,
} from './inbox';

const enc = encodeURIComponent;
const QUOTES = '/purchases/quotes';

export { MAX_ATTACHMENT_COUNT, MAX_SINGLE_ATTACHMENT_BYTES, MAX_TOTAL_ATTACHMENT_BYTES };

/** 对齐 apps/server/src/purchases/purchase-quote.service.ts:116-130 允许的报价附件 MIME 集。 */
export const SUPPORTED_QUOTE_ATTACHMENT_MIME_TYPES = [
  'application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain', 'text/csv',
] as const;

const QUOTE_MIME_SET = new Set<string>(SUPPORTED_QUOTE_ATTACHMENT_MIME_TYPES);

/** 报价附件前端硬校验：最多 3 件、单件 ≤ 10MiB、合计 ≤ 20MiB，且 MIME 符合报价白名单。 */
export function validateQuoteAttachmentBatch(
  files: ReadonlyArray<{ name: string; size: number; type?: string }>,
  opts: { existingCount?: number; existingTotalBytes?: number } = {},
): AttachmentValidationResult {
  return validateAttachmentBatch(files, { ...opts, allowedMimeTypes: QUOTE_MIME_SET });
}

const assertUuid = uuidValidator(field => new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: `${field} 必须是有效 UUID` }));
function assertPositiveVersion(version: number): number {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new ApiError({ status: 400, code: 'VERSION_REQUIRED', message: '项目更新必须携带正整数乐观锁 version' });
  }
  return version;
}

// ── 1. 采购模式与项目看板类型（对齐 purchase-read.ts 与 purchase-command.ts） ──

/** 后端唯一真值枚举（purchase-read.ts:227）：未启用新采购为 legacy，启用后为 active | paused。 */
export type PurchaseMode = 'legacy' | 'active' | 'paused';
export type PurchaseProjectState = 'pending' | 'accepted' | 'quoted' | 'won' | 'lost' | 'review';
export type PurchaseSourceKind = 'site' | 'fair' | 'whatsapp' | 'phone' | 'social' | 'manual' | 'email' | 'delivery';

export type DeliveryDiscoverySource =
  | { status: 'recorded'; scope: 'scoring_run_first'; label: { zh: string; en: string }; knownProvider: boolean }
  | { status: 'missing'; reason: 'not_recorded_at_delivery' | 'unverified' };

export interface PurchaseSourceView {
  id: string; sellerCompanyId: string; origin: 'manual' | 'form' | 'mail' | 'chat' | 'delivery';
  kind: PurchaseSourceKind; account: string; threadId?: string | null; externalId: string;
  revision: number; occurredAt: string; summary: string; projectIds: string[];
  discoverySource?: DeliveryDiscoverySource;
}
export interface PurchaseProjectEventView {
  id: string; kind: string; version: number; occurredAt: string; recordedAt: string;
  actorId: string | null; detail: Record<string, unknown>;
}
export interface PurchaseProjectView {
  contactAvatar?: ContactAvatarRef | null;
  id: string; sellerCompanyId: string; title: string; version: number; state: PurchaseProjectState;
  ownerMembershipId: string | null; needsHandover: boolean; formerOwnerName: string | null;
  buyerId: string | null; buyerName: string | null; products: string[]; participants: string[];
  nextStep: string; sourceIds: string[]; deliveryIds: string[];
  directLead?: boolean; relatedLead?: boolean; relatedConversation?: boolean;
  currentOutcomeId: string | null; createdAt?: string; events: PurchaseProjectEventView[];
}
export interface PurchaseTotalsView {
  projects: number; accepted: number; won: number; lost: number; unattributed: number;
  amounts: Record<string, string>; eligible: boolean;
  reportedAmounts?: Record<string, string>; verifiedWon?: number; quoted?: number; buyers?: number; review?: number;
}
export interface LegacyOpportunitySummary {
  opportunityId: string; qgoId: string; saoId: string | null; title: string; state: string;
  leadId: string; decision: string | null; outcomes: Array<{ outcome: string; occurredAt: string }>; readOnly: boolean;
}
export interface PurchasesBoardResponse {
  mode: PurchaseMode; canManage: boolean; membershipId: string; sellerCompanyId: string | null;
  members: Array<{ id: string; name: string }>;
  deliveries: Array<{
    id: string; sellerCompanyId: string | null; leadId: string; buyerCompanyId: string;
    companyName: string | null; planStatus: string | null; planMissingReason?: string | null;
    sourceCount: number; discoverySource?: DeliveryDiscoverySource;
  }>;
  sources: PurchaseSourceView[]; projects: PurchaseProjectView[];
  nextCursor: string | null; nextSourceCursor: string | null; legacy: LegacyOpportunitySummary[];
  report: PurchaseTotalsView & {
    scope?: string; totals?: PurchaseTotalsView;
    rows?: Array<{ projectId: string; disputed: boolean; firstSourceId: string | null; primarySourceId: string | null; assistSourceIds: string[] }>;
  };
}
export interface PurchaseSourceInput {
  kind: Exclude<PurchaseSourceKind, 'delivery'>; account: string; externalId: string; summary: string; occurredAt: string; revision?: number;
}
/** 对齐 purchase-command.ts:19-39 全部 13 类命令（项目写动作严格要求正整数乐观锁 version）。 */
export type PurchaseActionCommand =
  | { commandId: string; kind: 'mode'; mode: 'active' | 'paused' }
  | { commandId: string; kind: 'intake'; projectId?: string; source: PurchaseSourceInput }
  | { commandId: string; kind: 'open'; sourceId?: string; deliveryId?: string; title: string; products?: string[]; participants?: string[]; nextStep?: string }
  | { commandId: string; kind: 'claim'; projectId: string; version: number }
  | { commandId: string; kind: 'assign'; projectId: string; version: number; ownerMembershipId: string }
  | { commandId: string; kind: 'edit'; projectId: string; version: number; title: string; products?: string[]; participants?: string[]; nextStep: string }
  | { commandId: string; kind: 'link'; projectId: string; version: number; sourceId?: string; deliveryId?: string }
  | { commandId: string; kind: 'unlink'; projectId: string; version: number; sourceId: string; reason: string }
  | { commandId: string; kind: 'confirm'; projectId: string; version: number; buyerName: string; buyerId?: string; evidence: string }
  | { commandId: string; kind: 'revoke'; projectId: string; version: number; reason: string }
  | { commandId: string; kind: 'accept'; projectId: string; version: number; nextStep: string; evidence: string }
  | { commandId: string; kind: 'outcome'; projectId: string; version: number; outcome: 'quote' | 'won' | 'lost'; occurredAt: string; evidence: string; sourceId?: string; currency?: string; transactionRef?: string; amount?: string }
  | { commandId: string; kind: 'correct'; projectId: string; version: number; eventId: string; reason: string };

// ── 2. 结构化报价类型（对齐 purchase-quote.controller.ts & purchase-quote.service.ts） ──

export type PurchaseQuoteStatus = 'draft' | 'confirmed' | 'pending_approval' | 'approved' | 'superseded' | 'revoked';
export type PurchaseQuoteDispatchState =
  | 'prepared' | 'accepted' | 'device_submitted' | 'partial' | 'unknown' | 'action_required' | 'failed' | 'external_recorded';

export interface PurchaseQuoteAttachmentView {
  id: string; ordinal: number; filename: string; mimeType: string; byteLength: number; sha256: string;
}
export interface PurchaseQuoteDispatchView {
  id: string; state: PurchaseQuoteDispatchState | string; channelCommandId: string | null;
  deliveryItems: Array<{
    itemIndex: number; itemKind?: string; kind?: string; filename?: string | null;
    status: string; platformMessageId?: string | null; errorCode?: string | null; submittedAt?: string | null;
  }> | null;
  lastFailureCode: string | null; lastObservedAt: string | null; deviceSubmittedAt: string | null;
  customerConfirmedAt: string | null; purchaseEventId: string | null; externalChannelNote: string | null; createdAt: string;
}
export interface PurchaseQuoteVersionView {
  contactAvatar?: ContactAvatarRef | null;
  id: string; quoteId: string; revision: number; projectId: string; projectTitle: string; projectState: string;
  sellerCompanyId: string; buyerId: string; buyerName: string; conversationId: string;
  channelAccountId: string | null; recipientBindingHash: string; termsComplete: boolean;
  modelOrOfferingRefs: string[]; quantityTerms: { min: string; max?: string; unit: string; note?: string } | null;
  currency: string | null; priceTerms: { unitPrice?: string; totalPrice?: string; basis?: string; note?: string };
  incoterm: string | null; namedPlace: string | null;
  leadTimeTerms: { value: number; unit: 'days' | 'business_days' | 'weeks'; startEvent: string } | null;
  paymentTerms: string | null; validUntil: string; expired: boolean;
  specialDiscount: boolean; specialDiscountReason: string | null; pendingFields: string[];
  renderedSummary: string; status: PurchaseQuoteStatus; supersededById: string | null;
  createdByMembershipId: string; confirmedAt: string | null; approvedAt: string | null;
  revokedAt: string | null; revokeReason: string | null; createdAt: string;
  attachments: PurchaseQuoteAttachmentView[]; dispatches: PurchaseQuoteDispatchView[];
}
export interface CreatePurchaseQuoteInput {
  quoteId?: string; projectId: string; conversationId: string; channelAccountId?: string;
  recipientBindingHash: string; modelOrOfferingRefs: string[];
  quantityTerms?: { min: string; max?: string; unit: string; note?: string };
  currency?: string; priceTerms?: { unitPrice: string; totalPrice?: string; basis?: string; note?: string };
  incoterm?: string; namedPlace?: string;
  leadTimeTerms?: { value: number; unit: 'days' | 'business_days' | 'weeks'; startEvent: string };
  paymentTerms?: string; validUntil: string; specialDiscount?: boolean; specialDiscountReason?: string;
  pendingFields?: string[]; renderedSummary?: string;
  attachments?: Array<{ filename: string; mimeType: string; contentBase64: string }>; confirmImmediately?: boolean;
}
export interface ExternalQuoteDispatchInput {
  idempotencyKey: string; conversationId?: string; recipientBindingHash?: string; externalChannelNote: string;
}
export interface RecordQuoteOutcomeInput {
  commandId: string; dispatchId: string; evidence: string;
  reminder?: { commandId: string; dueAt: string; timeZone: string; note: string; messageId?: string; messageExcerpt?: string };
}

// ── 3. 旧商机（QGO / SAO）只读兜底类型（对齐 qgo.service.ts:225-249） ──

export interface LegacyQgoItem {
  id: string; leadRef: string; canonicalCompanyRef: string | null; icpRef: string | null;
  campaignId: string | null; title: string; score: number | null;
  evidence: Array<{ type: string; url?: string; retrievedAt?: string; support?: string }>;
  nextStep: string; state: 'OPEN' | 'CONVERTED' | 'DROPPED' | string;
  createdBy: string; createdAt: string; updatedAt: string;
  sao: { id: string; state: string; decidedAt: string; reason: string | null } | null;
  outcomes?: Array<{ id: string; outcome: string; occurredAt: string; source: string; evidenceRef: string | null; note: string | null; createdAt: string }>;
}

// ── 4. API 调用函数 ──

/** 读取采购看板与唯一模式真值（mode: 'legacy' | 'active' | 'paused'）。 */
export const readPurchases = (params: {
  leadId?: string; conversationId?: string; cursor?: string; sourceBefore?: string; focusId?: string; focusSourceId?: string;
} = {}, signal?: AbortSignal) => httpGet<PurchasesBoardResponse>('/purchases', { params, signal, noStore: true });

/** 执行采购动作（必带 UUID commandId + Idempotency-Key；项目级变更强制校验乐观锁 version）。 */
export function actPurchase(command: PurchaseActionCommand, idempotencyKey?: string) {
  const cmdId = assertUuid(command.commandId, 'commandId');
  if ('version' in command) assertPositiveVersion(command.version);
  return httpPost<{ projectId: string | null; sourceId: string | null }>(
    '/purchases/actions', { ...command, commandId: cmdId }, { idempotencyKey: idempotencyKey ?? cmdId, noStore: true },
  );
}
/** 仅 Admin：切换采购模式（active / paused）。Member 严禁调用。 */
export const switchPurchaseMode = (mode: 'active' | 'paused', commandId: string, idempotencyKey?: string) =>
  actPurchase({ kind: 'mode', mode, commandId }, idempotencyKey);
/** 仅 Admin：指派项目负责人（必带乐观锁 version）。Member 严禁调用。 */
export const assignPurchaseProject = (projectId: string, version: number, ownerMembershipId: string, commandId: string, idempotencyKey?: string) =>
  actPurchase({ kind: 'assign', projectId, version, ownerMembershipId, commandId }, idempotencyKey);
export const claimPurchaseProject = (projectId: string, version: number, commandId: string, idempotencyKey?: string) =>
  actPurchase({ kind: 'claim', projectId, version, commandId }, idempotencyKey);

export const importChatMessageAsPurchaseSource = (conversationId: string, messageId: string, projectId?: string, idempotencyKey?: string) =>
  httpPost<{ sourceId: string; projectId: null }>(
    `/channels/chat/conversations/${enc(conversationId)}/messages/${enc(messageId)}/purchase-source`,
    projectId ? { projectId } : {}, { idempotencyKey, noStore: true },
  );
export const readPurchaseSourceMessage = (sourceId: string) =>
  httpGet<{ verified: boolean; conversationId?: string; message?: Record<string, unknown>; accountContinuity?: 'exact' | 'verified_rebind'; reason?: string; messageText?: string }>(
    `/channels/chat/purchase-sources/${enc(sourceId)}/message`, { noStore: true },
  );

// 结构化报价（/api/purchases/quotes*）
export const listPurchaseQuotes = (params: { projectId?: string; conversationId?: string; includeFileDrafts?: boolean } = {}) =>
  httpGet<{ canApproveSpecialDiscount: boolean; quotes: PurchaseQuoteVersionView[] }>(QUOTES, {
    noStore: true, params: { includeFileDrafts: params.includeFileDrafts ?? true, projectId: params.projectId, conversationId: params.conversationId },
  });
export const createPurchaseQuoteVersion = (payload: CreatePurchaseQuoteInput, idempotencyKey: string) =>
  httpPost<{
    id: string; quoteId: string; revision: number; status: PurchaseQuoteStatus; termsComplete: boolean;
    pendingFields?: string[]; specialDiscount: boolean; requiresAdminApproval: boolean; renderedSummary: string; attachmentCount: number;
  }>(QUOTES, payload, { idempotencyKey: assertUuid(idempotencyKey, 'idempotencyKey'), requiredReceiptId: 'id', noStore: true });
export const confirmPurchaseQuoteVersion = (quoteVersionId: string, idempotencyKey?: string) =>
  httpPost<{ id: string; status: PurchaseQuoteStatus; requiresAdminApproval: boolean }>(`${QUOTES}/${enc(quoteVersionId)}/confirm`, {}, { idempotencyKey, noStore: true });
/** 仅 Admin：审批特批折扣报价版本（Member 严禁调用，防 403）。 */
export const approvePurchaseQuoteVersion = (quoteVersionId: string, idempotencyKey?: string) =>
  httpPost<{ id: string; status: 'approved'; approvedAt: string }>(`${QUOTES}/${enc(quoteVersionId)}/approve`, {}, { idempotencyKey, noStore: true });
export const revokePurchaseQuoteVersion = (quoteVersionId: string, reason: string, idempotencyKey?: string) =>
  httpPost<{ id: string; status: 'revoked'; revokedAt?: string }>(`${QUOTES}/${enc(quoteVersionId)}/revoke`, { reason }, { idempotencyKey, noStore: true });
export const recordQuoteExternalDispatch = (quoteVersionId: string, payload: ExternalQuoteDispatchInput, idempotencyKey?: string) =>
  httpPost<{ id: string; state: PurchaseQuoteDispatchState | string }>(`${QUOTES}/${enc(quoteVersionId)}/external-dispatch`, payload, { idempotencyKey: idempotencyKey ?? payload.idempotencyKey, noStore: true });
export const recordQuoteOutcome = (quoteVersionId: string, payload: RecordQuoteOutcomeInput, idempotencyKey?: string) =>
  httpPost<{ projectId: string; eventId: string; reminderId: string | null }>(
    `${QUOTES}/${enc(quoteVersionId)}/record-outcome`,
    { ...payload, commandId: assertUuid(payload.commandId, 'commandId') },
    { idempotencyKey: idempotencyKey ?? payload.commandId, noStore: true },
  );
export const markQuoteDispatchCustomerConfirmed = (dispatchId: string, idempotencyKey?: string) =>
  httpPost<{ id: string; customerConfirmedAt: string }>(`${QUOTES}/dispatches/${enc(dispatchId)}/customer-confirmed`, {}, { idempotencyKey, noStore: true });
export const getPurchaseQuoteAttachmentUrl = (quoteVersionId: string, attachmentId: string) =>
  `/api${QUOTES}/${enc(quoteVersionId)}/attachments/${enc(attachmentId)}`;

// 旧商机只读兜底（mode === 'legacy' 时只读展示 QGO / SAO 数据）
export async function listLegacyQgos(params: { state?: 'OPEN' | 'CONVERTED' | 'DROPPED'; campaignId?: string; limit?: number; cursor?: string } = {}): Promise<PagedEnvelope<LegacyQgoItem>> {
  const raw = await httpRequest<{ data?: LegacyQgoItem[]; page?: { next_cursor?: string | null; has_more?: boolean; nextCursor?: string | null; hasMore?: boolean } }>(
    '/qgos', { method: 'GET', params, rawEnvelope: true, noStore: true },
  );
  return {
    data: Array.isArray(raw?.data) ? raw.data : [],
    page: raw?.page ? { nextCursor: raw.page.nextCursor ?? raw.page.next_cursor ?? null, hasMore: raw.page.hasMore ?? raw.page.has_more ?? false } : undefined,
  };
}
export const getLegacyQgoDetail = (id: string) => httpGet<LegacyQgoItem>(`/qgos/${enc(id)}`, { noStore: true });

// The QGO service excludes imported projects outside the current member’s scope.
// Its writer enforces legacy mode for every command, including outcome records.
export const LEGACY_OUTCOMES = [
  'REPLIED', 'MEETING_BOOKED', 'QUOTE_SENT', 'WON', 'LOST', 'NO_RESPONSE', 'DISQUALIFIED',
] as const;
export type LegacyCommand =
  | { kind: 'promote'; leadRef: string; evidence: LegacyQgoItem['evidence']; nextStep: string }
  | { kind: 'accept'; id: string }
  | { kind: 'decline'; id: string; reason: string }
  | {
      kind: 'outcome'; id: string; saoId: string;
      outcome: typeof LEGACY_OUTCOMES[number]; occurredAt?: string; note?: string;
    };

export async function submitLegacyOpportunity(command: LegacyCommand, key: string): Promise<string> {
  const commandId = assertUuid(key, 'idempotencyKey');
  const options = { idempotencyKey: commandId, noStore: true };
  if (command.kind === 'promote') {
    const receipt = await httpPost<{ qgo: LegacyQgoItem }>('/qgos', {
      leadRef: assertUuid(command.leadRef, 'leadRef'), evidence: command.evidence, nextStep: command.nextStep,
    }, options);
    if (!receipt?.qgo?.id || receipt.qgo.leadRef !== command.leadRef) {
      throw new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: 'Missing opportunity receipt' });
    }
    return receipt.qgo.id;
  }
  const id = assertUuid(command.id, 'qgoId');
  if (command.kind === 'outcome') {
    const { saoId, outcome, occurredAt, note } = command;
    await httpPost('/saos/' + enc(assertUuid(saoId, 'saoId')) + '/outcomes',
      { outcome, occurredAt, note, commandId }, { ...options, requiredReceiptId: 'id' });
  } else {
    await httpPost('/qgos/' + enc(id) + '/' + command.kind,
      command.kind === 'decline' ? { reason: command.reason } : {}, { ...options, requiredReceiptId: 'id' });
  }
  return id;
}
