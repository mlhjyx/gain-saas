import { ApiError, httpGet, httpPost } from '@/api/http';
import { isUnknownOutcomeError } from '@/utils/id';

export type LeadWhatsAppStatus =
  | 'created' | 'sending' | 'submitted' | 'sent' | 'delivered' | 'read'
  | 'incoming' | 'replied' | 'failed' | 'unknown';

export interface LeadWhatsAppProgressItem {
  leadId: string;
  accountId: string;
  conversationId: string;
  contactId?: string;
  phoneMasked: string;
  status: LeadWhatsAppStatus;
  at: string | null;
}

export interface LeadWhatsAppProgress {
  allowedLeadIds: string[];
  items: LeadWhatsAppProgressItem[];
}

export interface LeadWhatsAppAccount {
  id: string;
  label: string;
  generation: number;
}

export interface LeadWhatsAppTarget {
  id: string;
  label: string;
  role?: string;
  unverified?: boolean;
  phone: string;
  kind: 'whatsapp' | 'published' | 'phone';
  sourceUrl: string | null;
  allowed: boolean;
  reason: string | null;
}

export interface LeadWhatsAppOptions {
  accounts: LeadWhatsAppAccount[];
  targets: LeadWhatsAppTarget[];
  opener?: { en?: string | null; zh?: string | null };
  company: string;
  country: string;
  history: LeadWhatsAppProgressItem[];
}

export type StartLeadWhatsAppPayload = {
  accountId: string;
  generation: number;
  targetId: string;
  confirmed: true;
  requestId: string;
} & ({ text: string; syncOnly?: never } | { syncOnly: true; text?: never });

export interface StartLeadWhatsAppResult {
  conversationId: string;
  commandId: string | null;
  existing: boolean;
}

/** Timeline metadata only. The event ID cannot open an email thread. */
export interface LeadMailEventItem {
  id: string;
  at: string;
  direction: 'inbound' | 'outbound';
}

const LEADS = '/channels/chat/leads';
const MAX_PROGRESS_LEADS = 100;
export const LEAD_WHATSAPP_TEXT_LIMIT = 4000;

export async function fetchLeadWhatsAppProgress(leadIds: readonly string[], signal?: AbortSignal): Promise<LeadWhatsAppProgress> {
  const ids = [...new Set(leadIds.map(id => id.trim().toLowerCase()).filter(Boolean))];
  const allowed = new Set<string>();
  const items: LeadWhatsAppProgressItem[] = [];
  // Serial batches bound concurrency and stop immediately when the observer changes.
  for (let index = 0; index < ids.length; index += MAX_PROGRESS_LEADS) {
    signal?.throwIfAborted();
    const batch = ids.slice(index, index + MAX_PROGRESS_LEADS);
    const result = await httpPost<LeadWhatsAppProgress>(`${LEADS}/whatsapp-progress`, { leadIds: batch }, { noStore: true, signal });
    signal?.throwIfAborted();
    const allowedInBatch = new Set(result.allowedLeadIds.filter(id => batch.includes(id)));
    for (const id of allowedInBatch) allowed.add(id);
    items.push(...result.items.filter(item => allowedInBatch.has(item.leadId)));
  }
  return { allowedLeadIds: [...allowed], items };
}

export function fetchLeadWhatsAppOptions(leadId: string, signal?: AbortSignal) {
  return httpGet<LeadWhatsAppOptions>(`${LEADS}/${encodeURIComponent(leadId)}/whatsapp`, { noStore: true, signal });
}

export function startLeadWhatsApp(leadId: string, payload: StartLeadWhatsAppPayload) {
  const { accountId, generation, targetId, confirmed, requestId } = payload;
  const text = typeof payload.text === 'string' ? payload.text.trim() : '';
  const syncOnly = payload.syncOnly === true;
  if (confirmed !== true || (syncOnly ? payload.text !== undefined : !text || text.length > LEAD_WHATSAPP_TEXT_LIMIT)) {
    throw new ApiError({ status: 400, code: 'LEAD_WHATSAPP_INVALID', message: 'Invalid WhatsApp selection' });
  }
  const selection = { accountId, generation, targetId, confirmed, requestId };
  return httpPost<StartLeadWhatsAppResult>(
    `${LEADS}/${encodeURIComponent(leadId)}/whatsapp`,
    syncOnly ? { ...selection, syncOnly: true } : { ...selection, text },
    { noStore: true, requiredReceiptId: 'conversationId' },
  );
}

export function fetchLeadMailEvents(leadId: string, signal?: AbortSignal) {
  return httpGet<LeadMailEventItem[]>(`${LEADS}/${encodeURIComponent(leadId)}/mail-events`, { noStore: true, signal });
}

const progressLabelKeys = {
  created: 'leadWa.status.created',
  sending: 'leadWa.status.sending',
  submitted: 'leadWa.status.submitted',
  sent: 'leadWa.status.sending',
  delivered: 'leadWa.status.delivered',
  read: 'leadWa.status.read',
  incoming: 'leadWa.status.incoming',
  replied: 'leadWa.status.replied',
  failed: 'leadWa.status.failed',
  unknown: 'leadWa.status.unknown',
} as const;

export function leadWhatsAppStatusKey(status: string) {
  return Object.hasOwn(progressLabelKeys, status)
    ? progressLabelKeys[status as LeadWhatsAppStatus]
    : progressLabelKeys.unknown;
}

const errorLabelKeys: Readonly<Partial<Record<string, `leadWa.error.${string}`>>> = {
  CHANNEL_ACCOUNT_CHANGED: 'leadWa.error.accountChanged',
  CHAT_NOT_CONNECTED: 'leadWa.error.accountChanged',
  CONTACT_CHANGED: 'leadWa.error.contactChanged',
  LEAD_CHANGED: 'leadWa.error.leadChanged',
  PROJECTION_IN_FLIGHT: 'leadWa.error.pending',
  LEAD_WHATSAPP_UNCONFIRMED: 'leadWa.error.uncertain',
  WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED: 'leadWa.error.uncertain',
  DELIVERY_RESULT_UNKNOWN: 'leadWa.error.uncertain',
  DELIVERY_PARTIALLY_SUBMITTED: 'leadWa.error.uncertain',
  WHATSAPP_FIRST_CONTENT_REQUIRES_REVIEW: 'leadWa.error.contentReview',
  CHAT_LEAD_CONFLICT: 'leadWa.error.conversationConflict',
  CHAT_PEER_ALIAS_CONFLICT: 'leadWa.error.conversationConflict',
  IDEMPOTENCY_CONFLICT: 'leadWa.error.conversationConflict',
  IDEMPOTENCY_KEY_REUSED: 'leadWa.error.conversationConflict',
  LEAD_NOT_ASSIGNED: 'leadWa.error.access',
  SCOPE_REQUIRED: 'leadWa.error.access',
  BUYER_NOT_ELIGIBLE: 'leadWa.error.buyerNotReady',
  LEAD_SUPPRESSED: 'leadWa.error.restricted',
  COMPANY_SUPPRESSED: 'leadWa.error.restricted',
  SANCTIONS_HOLD: 'leadWa.error.restricted',
  SUPPRESSED: 'leadWa.error.suppressed',
  CHANNEL_DNC_SUPPRESSED: 'leadWa.error.suppressed',
  WHATSAPP_SUPPRESSED: 'leadWa.error.suppressed',
  DNC_UNAVAILABLE: 'leadWa.error.permissionCheck',
  CHANNEL_DNC_UNAVAILABLE: 'leadWa.error.permissionCheck',
  REPLY_ONLY: 'leadWa.error.replyOnly',
  WHATSAPP_VERIFIED_INBOUND_REPLY: 'leadWa.error.replyOnly',
  JURISDICTION_WHATSAPP_OUTBOUND_BLOCKED: 'leadWa.error.region',
  PUBLISHED_NUMBER_BLOCKED: 'leadWa.error.numberRestricted',
  NO_PHONE_OR_WHATSAPP: 'leadWa.error.numberUnavailable',
  CHANNEL_PEER_INVALID: 'leadWa.error.numberUnavailable',
  CHANNEL_PEER_UNRESOLVED: 'leadWa.error.numberUnavailable',
  LEAD_WHATSAPP_INVALID: 'leadWa.error.invalidSelection',
  CHAT_COMMAND_TEXT_TOO_LONG: 'leadWa.error.textTooLong',
  CHATWOOT_NOT_PROVISIONED: 'leadWa.error.channelUnavailable',
  LEAD_READ_UNAVAILABLE: 'leadWa.error.optionsUnavailable',
};

function leadWhatsAppErrorCode(error: unknown) {
  return typeof error === 'string' ? error : error instanceof ApiError ? error.code : '';
}

export function isLeadWhatsAppOutcomeUncertain(error: unknown) {
  const code = leadWhatsAppErrorCode(error);
  return code === 'PROJECTION_IN_FLIGHT'
    || errorLabelKeys[code] === 'leadWa.error.uncertain'
    || (error instanceof ApiError && error.status === 425)
    || (typeof error !== 'string' && isUnknownOutcomeError(error));
}

export function leadWhatsAppErrorKey(error: unknown, context: 'options' | 'start' | 'target' = 'start') {
  const code = leadWhatsAppErrorCode(error);
  if (Object.hasOwn(errorLabelKeys, code)) return errorLabelKeys[code]!;
  if (context === 'target') return 'leadWa.error.numberRestricted';
  if (error instanceof ApiError && error.status === 401) return 'leadWa.error.signIn';
  if (error instanceof ApiError && error.status === 403) return 'leadWa.error.access';
  if (context === 'options') return 'leadWa.error.optionsUnavailable';
  return isLeadWhatsAppOutcomeUncertain(error) ? 'leadWa.error.uncertain' : 'leadWa.error.startFailed';
}
