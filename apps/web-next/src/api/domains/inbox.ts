import type { ContactAvatarRef } from '@/domains/customers/contact-avatar';
import { uuidValidator } from '@/utils/id';
/**
 * 统一沟通（/inbox）业务域 API 客户端（100% 对齐 apps/server 真实源码）。
 * 路由源码：channel-chat-{read,command,context}.controller.ts、chat-communication.controller.ts、
 * purchase-reminder.controller.ts、communication-capabilities.controller.ts、outreach-reply.controller.ts、
 * outreach-inbound-threads.controller.ts、outreach-recipient-review.controller.ts、manual-reply.controller.ts、outreach-emails.controller.ts
 */

import type { OutreachLetter } from './inbox-outreach';
import { isUnknownOutcomeError } from '@/utils/id';
import { ApiError, httpDelete, httpGet, httpPatch, httpPost, httpPut, httpRequest } from '../http';

const enc = encodeURIComponent;
const CHAT = '/channels/chat';

// ── 1. 附件硬校验常量与工具（对齐 chat-attachment-policy.ts:1-29 与 00-权威口径总表） ──

export const MAX_ATTACHMENT_COUNT = 3;
export const MAX_SINGLE_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MiB
export const OUTREACH_IMAP_MANUAL_SYNC_COOLDOWN_MS = 10_000; // 10s（对齐 configuration.ts:181-185）

export const SUPPORTED_CHAT_ATTACHMENT_MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/aac', 'audio/amr',
  'video/mp4', 'video/webm', 'application/pdf', 'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain', 'text/csv', 'application/zip',
] as const;

export type AttachmentValidationErrorCode =
  | 'TOO_MANY_FILES' | 'EMPTY_FILE' | 'SINGLE_FILE_TOO_LARGE' | 'TOTAL_SIZE_TOO_LARGE' | 'UNSUPPORTED_MIME_TYPE';
export interface AttachmentValidationResult {
  ok: boolean; code?: AttachmentValidationErrorCode; fileName?: string; totalBytes: number;
}

export function validateAttachmentBatch(
  files: ReadonlyArray<{ name: string; size: number; type?: string }>,
  opts: { existingCount?: number; existingTotalBytes?: number; allowedMimeTypes?: ReadonlySet<string> } = {},
): AttachmentValidationResult {
  let totalBytes = opts.existingTotalBytes ?? 0;
  if ((opts.existingCount ?? 0) + files.length > MAX_ATTACHMENT_COUNT) return { ok: false, code: 'TOO_MANY_FILES', totalBytes };
  const allowed = opts.allowedMimeTypes ?? new Set<string>(SUPPORTED_CHAT_ATTACHMENT_MIME_TYPES);
  for (const f of files) {
    if (!Number.isFinite(f.size) || f.size <= 0) return { ok: false, code: 'EMPTY_FILE', fileName: f.name, totalBytes };
    if (f.size > MAX_SINGLE_ATTACHMENT_BYTES) return { ok: false, code: 'SINGLE_FILE_TOO_LARGE', fileName: f.name, totalBytes };
    const mime = (f.type ?? '').trim().toLowerCase();
    if (mime && !allowed.has(mime)) return { ok: false, code: 'UNSUPPORTED_MIME_TYPE', fileName: f.name, totalBytes };
    totalBytes += f.size;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) return { ok: false, code: 'TOTAL_SIZE_TOO_LARGE', fileName: f.name, totalBytes };
  }
  return { ok: true, totalBytes };
}

export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function assertKey(key: string, label = 'Idempotency-Key'): string {
  const t = key.trim();
  if (!t || t.length > 200) throw new ApiError({ status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED', message: `缺少或非法的 ${label}` });
  return t;
}
const assertUuid = uuidValidator(field => new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: `${field} 必须是有效 UUID` }));

// ── 2. WhatsApp 会话、消息流、上下文与个人提醒类型 ──

export type ChatConversationFilter = 'all' | 'unread' | 'awaiting' | 'issue';
export type ChatReplyMode = 'standard' | 'clarification' | 'evidence_draft' | 'quote';
export type ChatPersonalReminderStatus = 'open' | 'done' | 'cancelled';

export interface ChatPeerView {
  contactAvatar?: ContactAvatarRef | null;
  title: string; titleSource: 'confirmed_buyer' | 'manual_buyer' | 'push_name_unverified' | 'masked_identifier' | 'short_code';
  unverified: boolean; companyName: string | null; pushName: string | null;
  maskedIdentifier: string | null; stableShortCode: string; recipientBindingHash: string;
}
export interface ChatConversationView {
  qualifiedLeadId?: string | null;
  id: string; channelAccountId: string; originChannelAccountId?: string | null; verifiedAccountIds?: string[];
  channelDisplayName: string | null; channelExternalIdentifier?: string | null; connectionStatus: string;
  peer?: ChatPeerView; unreadCount?: number; awaitingSince?: string | null; hasDeliveryIssue?: boolean;
  lastMessage?: { direction: 'incoming' | 'outgoing' | null; origin: string | null; preview: string | null; mediaKind: string | null; at: string | null };
  relatedProjects?: Array<{ id: string; title: string; state: string; buyerName: string | null }>;
  status: string; resourceVersion?: number; version?: number; lastMessageAt: string | null; updatedAt: string;
}
export interface ChatAttachmentView {
  id: string; mimeType: string | null; mediaCategory?: 'image' | 'audio' | 'video' | 'document' | 'unknown';
  fileSize: number | null; filename: string | null; failureCode?: string | null; retryable?: boolean;
  availabilityStatus?: 'available' | 'missing' | 'download_failed' | 'unsupported' | 'oversize';
}
export interface ChatDeliveryItemView {
  itemIndex: number; itemKind: string; filename: string | null; platformMessageId: string | null; errorCode: string | null; submittedAt: string | null;
  status: 'pending' | 'submitted' | 'failed' | 'result_unknown' | 'not_attempted';
}
export interface ChatMessageView {
  id: string; direction: 'incoming' | 'outgoing' | 'inbound' | 'outbound' | string; origin?: 'unknown' | 'inbound_peer' | 'saas_web' | 'other_device';
  authorDisplayName?: string | null; commandId?: string | null; platformMessageId?: string | null;
  status?: string; deliveryStatus?: string; deliveryItems?: ChatDeliveryItemView[];
  content: string | null; contentStatus?: 'available' | 'unavailable'; contentRetryable?: boolean;
  textVersion?: string; commitmentVersion?: string; sentAt?: string | null; createdAt: string; attachments: ChatAttachmentView[];
  missingAttachments?: Array<{ kind: string; declaredMimeType: string | null; filename: string | null; byteLength: number | null; reason: string; retryable: boolean }>;
}
export interface ChatManualNoteView { id: string; actorUserId: string; actorDisplayName: string; occurredAt: string; summary: string; reconciledMessageId: string | null; createdAt: string }
export interface ChatCommandStatusView {
  id: string; conversationId: string; status: string; errorCode: string | null; messageId: string | null;
  deliveryStatus: string | null; replyMode: ChatReplyMode | string; quoteVersionId: string | null; quoteDispatchId: string | null;
  deliveryItems: ChatDeliveryItemView[]; createdAt: string; updatedAt: string; resourceVersion: number;
}
export interface ChatSubmitMessageInput {
  content: string; attachments?: Array<{ filename: string; mimeType: string; dataBase64: string }>;
  evidenceDraftId?: string; quoteVersionId?: string; quotedSourceMessageId?: string; useQuoteAttachments?: boolean;
}
export interface ChatSubmitMessageResult { commandId: string; replayed: boolean; replyMode: ChatReplyMode; quoteDispatchId?: string }
export interface ChatBuyerLead { id: string; source: 'confirmed' | 'manual'; name: string | null; company: string | null; hint: string | null }
export interface ChatContextLinks {
  conversationId: string; buyerLead?: ChatBuyerLead | null; leadRef: string | null; customerRef: string | null;
  links: Array<{ kind: 'customer' | 'lead'; referenceId: string; updatedAt: string; updatedBy: string | null }>; version: number; updatedAt: string | null;
}
export interface ChatAssignPurchaseInput {
  commandId: string; messageIds: string[]; existingSourceIds?: string[];
  target: { mode: 'existing'; projectId: string; expectedVersion?: number } | { mode: 'new'; title: string; products?: string[]; participants?: string[]; nextStep?: string; buyerId?: string };
}
export interface ChatPersonalReminderView {
  id: string; conversationId: string; messageId: string | null; messageExcerpt: string | null; projectId: string | null; quoteVersionId: string | null;
  dueAt: string; timeZone: string; originalDueAt: string; originalTimeZone: string; note: string; status: ChatPersonalReminderStatus; completedAt: string | null; version: number;
  rescheduleHistory: Array<{ fromVersion: number; toVersion: number; previousDueAt: string; previousTimeZone: string; newDueAt: string; newTimeZone: string; reason: string | null; changedAt: string }>;
  createdAt?: string; updatedAt?: string;
}
export interface ChatGuardErrorDetail {
  code: string; message: string; recoveryActions: string[]; quoteVersionId?: string; quoteStatus?: string;
  issues: Array<{ sentenceIndex: number; sentence: string; kind: string; code: string; message: string }>;
}

export function extractChatGuardError(error: unknown): ChatGuardErrorDetail | null {
  if (!(error instanceof ApiError) || isUnknownOutcomeError(error)) return null;
  const det = (error.details && typeof error.details === 'object' ? error.details : {}) as Record<string, unknown>;
  const rawIssues = Array.isArray(det.issues) ? det.issues : [];
  const recoveryActions = Array.isArray(det.recoveryActions) ? det.recoveryActions.filter((a): a is string => typeof a === 'string') : [];
  const isGuard = error.status === 409 || rawIssues.length > 0 || recoveryActions.length > 0 || error.code.startsWith('WHATSAPP_')
    || error.code === 'CONTENT_EVIDENCE_REQUIRED' || error.code === 'CHAT_ATTACHMENT_MENTION_MISSING' || error.code === 'PURCHASE_INACTIVE';
  if (!isGuard) return null;
  return {
    code: error.code, message: error.message, recoveryActions,
    issues: rawIssues.filter((i): i is Record<string, unknown> => Boolean(i && typeof i === 'object')).map((i) => ({
      sentenceIndex: typeof i.sentenceIndex === 'number' ? i.sentenceIndex : 0,
      sentence: typeof i.sentence === 'string' ? i.sentence : '', kind: typeof i.kind === 'string' ? i.kind : '',
      code: typeof i.code === 'string' ? i.code : '', message: typeof i.message === 'string' ? i.message : '',
    })),
    quoteVersionId: typeof det.quoteVersionId === 'string' ? det.quoteVersionId : undefined,
    quoteStatus: typeof det.quoteStatus === 'string' ? det.quoteStatus : undefined,
  };
}

// ── 3. 邮件回复、纯入站改挂、疑似拒联裁决（仅 Admin）与人工回信类型 ──

export interface CommunicationCapabilities {
  manualReply: boolean; manualReplyMode: 'formal' | 'stub' | 'disabled'; mail: boolean; whatsapp: boolean; mailPause?: boolean;
}
export interface ExternalMail {
  id: string; sentAt: string; kind?: string;
}
interface ExternalReplyState {
  externallyAnswered?: boolean;
  externalHistory?: ExternalMail[];
}
export interface OutreachReplyItem extends ExternalReplyState {
  contactAvatar?: ContactAvatarRef | null;
  qualifiedLeadId?: string | null;
  id: string; workspaceId: string; contactRef: string; recipientEmail: string | null;
  kind: 'REPLY' | 'BOUNCE' | 'UNSUBSCRIBE' | 'COMPLAINT';
  classification: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'DELETION_REQUEST' | 'OUT_OF_OFFICE' | 'UNKNOWN';
  subject: string | null; snippet: string | null; externalId: string | null;
  receivedAt: string; createdAt: string; replyIntent?: string | null;
}
export interface WorkspaceImapSyncSummary {
  enabled: boolean; mailboxesChecked: number; skippedCooldown: number; skippedInFlight: number;
  skippedBackoff: number; processed: number; duplicates: number; unmatched: number; errors: number; lastPolledAt: string | null;
}
export interface ReplyCopilotDraft {
  replyId: string; intent: string; classification: string; language: string; recommendedAction: string;
  sendBlocked: boolean; summary: string; checklist: string[];
  suggestedSubject: string | null; suggestedBody: string | null; referredEmails: string[];
}
export type InboundAttributionTargetKind = 'unassigned' | 'qualified_lead' | 'purchase_buyer' | 'offsite_customer';
export interface InboundThreadSummary extends ExternalReplyState {
  contactAvatar?: ContactAvatarRef | null;
  id: string;
  originKind: 'offsite_first_inquiry' | 'possible_outbound_reply' | 'legacy_pending' | 'unmatched_bounce' | 'unmatched_complaint';
  hasOutboundHistory: boolean | null; hasDiscoveryTask: boolean | null; hasEngineAdoption: false;
  mailboxAddress: string | null; senderEmail: string | null; senderName: string | null;
  subject: string | null; latestSnippet: string | null; latestKind: OutreachReplyItem['kind'];
  latestClassification: OutreachReplyItem['classification']; workspaceSuppressed: boolean;
  outboundCandidateCount: number; messageCount: number; firstMessageAt: string; latestMessageAt: string;
  attribution: {
    targetKind: InboundAttributionTargetKind; qualifiedLeadId: string | null; leadId: string | null;
    buyerCompanyId: string | null; purchaseBuyerId: string | null; customerLabel: string | null;
    assignedVia: 'auto_inbound' | 'inherited_sender' | 'sales_manual'; linkedSendId: string | null;
    version: number; assignedByEmail: string | null; assignedAt: string | null; lastReason: string | null;
  };
}
export interface InboundThreadDetail extends InboundThreadSummary {
  canReassign: boolean; cannotReassignReason: string | null;
  outboundCandidates: Array<{ sendId: string; mailboxAddress: string; sentAt: string | null; subject: string | null; companyName: string | null; qualifiedLeadId: string | null; leadId: string | null; canLink: boolean }>;
  messages: Array<{ id: string; arrivedAt: string; senderEmail: string | null; senderName: string | null; subject: string | null; excerpt: string | null; kind: OutreachReplyItem['kind']; classification: OutreachReplyItem['classification']; matchedBy: string }>;
  relatedPurchaseProjects: Array<{ id: string; title: string; state: string; buyerName: string | null }>;
}
export interface UpdateInboundAttributionInput {
  expectedVersion: number; targetKind: InboundAttributionTargetKind;
  qualifiedLeadId?: string; purchaseBuyerId?: string; linkedSendId?: string; customerLabel?: string; reason: string;
}
export interface RecipientReviewItem {
  id: string; status: 'PENDING' | 'CONFIRMED' | 'DISMISSED'; kind: string;
  companyScope: boolean; companyReleasedAt: string | null; personalSuppressed: boolean; personalRefused: boolean;
  recipientEmail: string | null; senderVerified: boolean; signals: Array<Record<string, unknown>>;
  subject: string | null; receivedAt: string; createdAt: string; decidedAt: string | null;
  decidedBy: string | null; decisionNote: string | null; originalAvailable: boolean;
  origin: { contactAvatar?: ContactAvatarRef | null; replyId: string; sendId: string | null; batchId: string | null; draftId: string; contactRef: string; companyName: string | null; source: string };
}
export interface ManualReplyView {
  eligibility: boolean; mode?: 'formal' | 'stub'; approvalRequired: boolean;
  from: string | null; to: string | null; defaultSubject: string | null;
  draft: { version: number; subject: string; body: string } | null;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'QUEUED' | 'NOT_SENT' | 'UNCONFIRMED' | 'ACCEPTED' | null;
  reasonCode: string | null; approvalId: string | null; sendId: string | null;
}

// ── 4. API 函数：WhatsApp 会话/消息/附件/上下文/提醒 ──

export async function listChatConversations(params: { limit?: number; before?: string; q?: string; filter?: ChatConversationFilter } = {}, signal?: AbortSignal) {
  const raw = await httpGet<{ items?: ChatConversationView[]; conversations?: ChatConversationView[]; nextBefore?: string | null; nextCursor?: string | null }>(
    `${CHAT}/conversations`,
    { noStore: true, signal, params: { limit: params.limit ?? 20, before: params.before, q: params.q?.trim(), filter: params.filter && params.filter !== 'all' ? params.filter : undefined } },
  );
  return { items: raw.items ?? raw.conversations ?? [], nextBefore: raw.nextBefore ?? raw.nextCursor ?? null };
}
export const getChatConversation = (conversationId: string) =>
  httpGet<ChatConversationView>(`${CHAT}/conversations/${enc(conversationId)}`, { noStore: true });
export const markChatConversationRead = (conversationId: string, body: { messageId?: string; readAt?: string } = {}) =>
  httpPost<{ conversationId: string; lastReadMessageAt: string }>(`${CHAT}/conversations/${enc(conversationId)}/read`, body, { noStore: true });

export async function listChatMessages(conversationId: string, params: { limit?: number; before?: string } = {}, signal?: AbortSignal) {
  const raw = await httpGet<{ conversation: ChatConversationView; messages?: ChatMessageView[]; manualNotes?: ChatManualNoteView[]; nextBefore?: string | null; nextCursor?: string | null }>(
    `${CHAT}/conversations/${enc(conversationId)}/messages`, { noStore: true, signal, params: { limit: params.limit ?? 30, before: params.before } },
  );
  return { conversation: raw.conversation, messages: raw.messages ?? [], manualNotes: raw.manualNotes ?? [], nextBefore: raw.nextBefore ?? raw.nextCursor ?? null };
}
/** 202 幂等发送 WhatsApp 消息（必传 Idempotency-Key 防重发，支持最多 3 个 base64 附件或报价附件）。 */
export const submitChatMessage = (conversationId: string, payload: ChatSubmitMessageInput, idempotencyKey: string) =>
  httpPost<ChatSubmitMessageResult>(`${CHAT}/conversations/${enc(conversationId)}/messages`, payload, { requiredReceiptId: 'commandId', idempotencyKey: assertKey(idempotencyKey), noStore: true });
export const getChatCommandStatus = (commandId: string) =>
  httpGet<ChatCommandStatusView>(`${CHAT}/commands/${enc(commandId)}`, { noStore: true });
export const retryChatInboundAttachment = (conversationId: string, messageId: string) =>
  httpPost<{ retried: boolean; attachment?: ChatAttachmentView; reason?: string; message?: string }>(`${CHAT}/conversations/${enc(conversationId)}/messages/${enc(messageId)}/attachments/retry`, {}, { noStore: true });
export const getChatAttachmentUrl = (conversationId: string, messageId: string, attachmentId: string, download = false) =>
  `/api${CHAT}/conversations/${enc(conversationId)}/messages/${enc(messageId)}/attachments/${enc(attachmentId)}${download ? '?download=1' : ''}`;
export const createChatManualNote = (conversationId: string, payload: { occurredAt: string; summary: string }) =>
  httpPost<ChatManualNoteView>(`${CHAT}/conversations/${enc(conversationId)}/manual-notes`, payload, { noStore: true });
export const findVerifiedInboundWhatsapp = (params: { leadId?: string; phone?: string }) =>
  httpGet<{ verified: boolean; phoneMatched: boolean; conversationId: string | null; inboundPhoneMasked: string | null; lastInboundAt: string | null; mismatchReason: string | null }>(`${CHAT}/verified-inbound`, { params, noStore: true });
export const assignChatMessagesToPurchase = (conversationId: string, payload: ChatAssignPurchaseInput, idempotencyKey?: string) =>
  httpPost<{ projectId: string; sourceIds: string[]; projectVersion: number; createdProject: boolean }>(`${CHAT}/conversations/${enc(conversationId)}/messages/assign-purchase`, { ...payload, commandId: assertUuid(payload.commandId, 'commandId') }, { idempotencyKey: idempotencyKey ?? payload.commandId, requiredReceiptId: 'projectId', noStore: true });

export const getChatContext = (conversationId: string) => httpGet<ChatContextLinks>(`${CHAT}/conversations/${enc(conversationId)}/context`, { noStore: true });
export const searchChatBuyerLeads = (conversationId: string, q = '') => httpGet<{ choices: ChatBuyerLead[]; more: boolean }>(`${CHAT}/conversations/${enc(conversationId)}/context/buyer-leads`, { params: { q }, noStore: true });
export const createChatBuyerLead = (conversationId: string, payload: { name: string; company?: string; email?: string; phone?: string; version: number }) => httpPost<{ buyerLead: ChatBuyerLead; version: number }>(`${CHAT}/conversations/${enc(conversationId)}/context/buyer-leads`, payload, { noStore: true });
export const updateChatContext = (conversationId: string, payload: { leadRef?: string | null; customerRef?: string | null; version?: number }) => httpPut<ChatContextLinks>(`${CHAT}/conversations/${enc(conversationId)}/context`, payload, { noStore: true });
export const clearChatContext = (conversationId: string, version?: number) => httpDelete<void>(`${CHAT}/conversations/${enc(conversationId)}/context`, { params: version === undefined ? undefined : { version } });

export const translateChatMessage = (conversationId: string, body: Record<string, unknown>, idempotencyKey?: string) => httpPost<Record<string, unknown>>(`${CHAT}/conversations/${enc(conversationId)}/translations`, body, { idempotencyKey, noStore: true });
export const suggestChatReply = (conversationId: string, body: Record<string, unknown>, locale?: string, idempotencyKey?: string) => httpPost<Record<string, unknown>>(`${CHAT}/conversations/${enc(conversationId)}/reply-suggestion`, body, { idempotencyKey, noStore: true, headers: locale ? { 'x-communication-locale': locale } : undefined });
export const extractCommitmentCandidate = (conversationId: string, body: Record<string, unknown>, idempotencyKey?: string) => httpPost<Record<string, unknown>>(`${CHAT}/conversations/${enc(conversationId)}/commitment-candidate`, body, { idempotencyKey, noStore: true });
export const confirmCommitmentReminder = (conversationId: string, body: Record<string, unknown>, idempotencyKey?: string) => httpPost<ChatPersonalReminderView>(`${CHAT}/conversations/${enc(conversationId)}/commitment-reminder`, body, { idempotencyKey, noStore: true });

export const listChatReminders = (params: { conversationId?: string; status?: ChatPersonalReminderStatus } = {}) => httpGet<ChatPersonalReminderView[]>(`${CHAT}/reminders`, { params, noStore: true });
export const createChatReminder = (payload: { commandId: string; conversationId: string; dueAt: string; timeZone: string; note: string; messageId?: string; messageExcerpt?: string; projectId?: string; quoteVersionId?: string }, idempotencyKey?: string) =>
  httpPost<ChatPersonalReminderView>(`${CHAT}/reminders`, { ...payload, commandId: assertUuid(payload.commandId, 'commandId') }, { idempotencyKey: idempotencyKey ?? payload.commandId, requiredReceiptId: 'id' });
export const updateChatReminder = (reminderId: string, payload: { version: number; dueAt?: string; timeZone?: string; note?: string; status?: ChatPersonalReminderStatus; rescheduleReason?: string }, idempotencyKey?: string) =>
  httpPatch<ChatPersonalReminderView>(`${CHAT}/reminders/${enc(reminderId)}`, payload, { idempotencyKey });

// ── 5. API 函数：邮件回复、10s 冷却同步、纯入站改挂、疑似拒联裁决（Admin）与人工回信/外发门禁 ──

export const getCommunicationCapabilities = () => httpGet<CommunicationCapabilities>('/communication/capabilities', { noStore: true });
export const listOutreachReplies = (before?: string) =>
  httpGet<OutreachReplyItem[]>('/outreach/replies', { params: before ? { before } : undefined, noStore: true });
export const getOutreachReplyBody = (replyId: string, full = false) =>
  httpGet<{ format: 'text' | 'html' | 'excerpt' | 'unavailable'; body: string | null }>(`/outreach/replies/${enc(replyId)}/body`, { params: full ? { full: true } : undefined, noStore: true });
export const getOutreachReplyCopilot = (replyId: string) => httpGet<ReplyCopilotDraft>(`/outreach/replies/${enc(replyId)}/copilot`, { noStore: true });
/** 手动触发增量 IMAP 同步（遵守 OUTREACH_IMAP_MANUAL_SYNC_COOLDOWN_MS = 10_000 冷却）。 */
export const syncOutreachReplies = () => httpPost<WorkspaceImapSyncSummary>('/outreach/replies/sync', {});

export const listInboundThreads = (params: { limit?: number; offset?: number; status?: 'all' | 'unassigned' | 'attributed'; origin?: string; q?: string } = {}) =>
  httpGet<{ items: InboundThreadSummary[]; total: number; limit: number; offset: number; hasMore: boolean }>('/outreach/inbound-threads', { params, noStore: true });
export const getInboundThreadDetail = (threadId: string) =>
  httpGet<InboundThreadDetail>(`/outreach/inbound-threads/${enc(threadId)}`, { noStore: true });
export const listInboundThreadTargets = (threadId: string, q = '') =>
  httpGet<{
    qualifiedLeads: Array<{ qualifiedLeadId: string; leadId: string; buyerCompanyId: string | null; companyName: string; domain: string | null; country: string | null }>;
    purchaseBuyers: Array<{ purchaseBuyerId: string; name: string; canonicalId: string | null }>;
    offsiteCustomers: Array<{ customerLabel: string; threadCount: number }>; more: boolean;
  }>(`/outreach/inbound-threads/${enc(threadId)}/targets`, { params: { q }, noStore: true });
export const updateInboundThreadAttribution = (threadId: string, payload: UpdateInboundAttributionInput) =>
  httpPost<InboundThreadDetail>(`/outreach/inbound-threads/${enc(threadId)}/attribution`, payload, { noStore: true });

/** 仅 Admin：疑似拒联/退订回复列表/详情/原件/裁决/解除公司限制（Member 严禁调用，防 403）。 */
export const listRecipientReviews = (params: { status?: 'PENDING' | 'CONFIRMED' | 'DISMISSED' | 'ALL'; limit?: number; cursor?: string } = {}) =>
  httpGet<{ items: RecipientReviewItem[]; nextCursor: string | null; pendingCount: number }>('/outreach/recipient-reviews', { params, noStore: true });
export const getRecipientReviewDetail = (id: string) =>
  httpGet<RecipientReviewItem & { excerpt: string | null; excerptTruncated: boolean; companyDomain?: string | null; affectedContactCount?: number }>(`/outreach/recipient-reviews/${enc(id)}`, { noStore: true });
export const getRecipientReviewOriginal = (id: string) =>
  httpGet<{ format: 'text' | 'html' | 'excerpt' | 'unavailable'; body: string | null }>(`/outreach/recipient-reviews/${enc(id)}/original`, { noStore: true });
export const decideRecipientReview = (
  id: string, payload: { commandId: string; decision: 'confirm' | 'dismiss'; personalOnly?: true; note?: string }, idempotencyKey?: string,
) => httpPost<{ id: string; status: RecipientReviewItem['status'] }>(`/outreach/recipient-reviews/${enc(id)}/decision`, { ...payload, commandId: assertUuid(payload.commandId, 'commandId') }, { idempotencyKey: idempotencyKey ?? payload.commandId, requiredReceiptId: 'id' });
export const releaseRecipientReviewCompany = (id: string, reason: string, idempotencyKey?: string) =>
  httpPost<{ companyReleasedAt: string }>(`/outreach/recipient-reviews/${enc(id)}/release-company`, { reason }, { idempotencyKey, requiredReceiptId: 'companyReleasedAt' });

/** 仅 Admin：人工回信草稿读写/提交/审批/发送（必带 requestId 与 Idempotency-Key）。 */
export const getManualReplyDraft = (replyId: string) => httpGet<ManualReplyView>(`/outreach/replies/${enc(replyId)}/reply-draft`, { noStore: true });
export const editManualReplyDraft = (replyId: string, payload: { expectedVersion: number; requestId?: string; subject: string; body: string }, idempotencyKey?: string) =>
  httpPut<ManualReplyView>(`/outreach/replies/${enc(replyId)}/reply-draft`, payload, { idempotencyKey: idempotencyKey ?? payload.requestId, noStore: true });
export const submitManualReplyDraft = (replyId: string, payload: { expectedVersion: number; requestId: string }, idempotencyKey?: string) =>
  httpPost<ManualReplyView>(`/outreach/replies/${enc(replyId)}/reply-draft/submit`, { ...payload, requestId: assertUuid(payload.requestId, 'requestId') }, { idempotencyKey: idempotencyKey ?? payload.requestId, noStore: true });
export const decideManualReplyApproval = (replyId: string, approvalId: string, payload: { expectedVersion: number; requestId: string; decision: 'approve' | 'decline'; reason?: string }, idempotencyKey?: string) =>
  httpPost<ManualReplyView>(`/outreach/replies/${enc(replyId)}/reply-draft/approvals/${enc(approvalId)}/decide`, { ...payload, requestId: assertUuid(payload.requestId, 'requestId') }, { idempotencyKey: idempotencyKey ?? payload.requestId, noStore: true });
export const sendManualReplyDraft = (replyId: string, payload: { expectedVersion: number; requestId: string; expectedApprovalId?: string | null; retryOfSendId?: string | null }, idempotencyKey?: string) =>
  httpPost<ManualReplyView>(`/outreach/replies/${enc(replyId)}/reply-draft/send`, { ...payload, requestId: assertUuid(payload.requestId, 'requestId') }, { idempotencyKey: idempotencyKey ?? payload.requestId, noStore: true });

// 外发邮件草稿、发前合规门禁预检与发送
export const listOutreachEmails = (params: { limit?: number; cursor?: string } = {}) => httpGet<Record<string, unknown>>('/outreach/emails', { params, noStore: true });
export const createOutreachEmail = (payload: Record<string, unknown>, idempotencyKey?: string) =>
  httpPost<Pick<OutreachLetter, 'id' | 'batchId' | 'createdBy' | 'contactRef' | 'contactPointId' | 'recipientEmail' |
    'subject' | 'body' | 'followupTouch'>>('/outreach/emails', payload, { idempotencyKey, requiredReceiptId: 'id', noStore: true });

export const verifyHandoffLead = (leadId: string, signal: AbortSignal) =>
  httpGet<{
    confirmed: boolean; suppressed: boolean; sanctionsHold: boolean;
    lead: { id: string; queue: string; status: string } | null;
  }>(`/followup/engagements/by-lead/${enc(leadId)}/verify-handoff`, { noStore: true, signal });

export const preflightOutreachEmails = (payload: { draftIds: string[]; mailboxId?: string }) => httpPost<Record<string, unknown>>('/outreach/emails/preflight', payload);
export const submitOutreachEmails = (draftIds: string[]) => httpPost<Record<string, unknown>>('/outreach/emails/submit', { draftIds });
/** 仅 Admin：发送外发草稿（必带幂等键防重发）。 */
export const sendOutreachEmails = (
  payload: { draftIds: string[]; mailboxId?: string; overrideSendWindow?: boolean; overrideDraftIds?: string[]; deferDraftIds?: string[] },
  idempotencyKey: string,
) => httpRequest<Record<string, unknown>>('/outreach/emails/send', { method: 'POST', body: payload, idempotencyKey: assertKey(idempotencyKey) });
