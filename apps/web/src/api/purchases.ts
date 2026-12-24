import { requestClient } from './request';

export type DeliveryDiscoverySource =
  | {
      status: 'recorded';
      scope: 'scoring_run_first';
      label: { zh: string; en: string };
      knownProvider: boolean;
    }
  | {
      status: 'missing';
      reason: 'not_recorded_at_delivery' | 'unverified';
    };

export interface Source {
  sellerCompanyId: string;
  id: string;
  origin: 'manual' | 'form' | 'mail' | 'chat' | 'delivery';
  kind: 'site' | 'whatsapp' | 'email' | 'phone' | 'social' | 'fair' | 'manual' | 'delivery';
  account: string;
  threadId?: string | null;
  externalId: string;
  revision: number;
  occurredAt: string;
  summary: string;
  projectIds: string[];
  discoverySource?: DeliveryDiscoverySource;
}

export interface Project {
  sellerCompanyId: string;
  id: string;
  title: string;
  version: number;
  state: 'pending' | 'accepted' | 'quoted' | 'won' | 'lost' | 'review';
  ownerMembershipId: string | null;
  needsHandover: boolean;
  formerOwnerName: string | null;
  buyerId: string | null;
  buyerName: string | null;
  products: string[];
  participants: string[];
  nextStep: string;
  sourceIds: string[];
  deliveryIds: string[];
  directLead?: boolean;
  relatedLead?: boolean;
  relatedConversation?: boolean;
  currentOutcomeId: string | null;
  events: {
    id: string;
    kind: string;
    version: number;
    occurredAt: string;
    recordedAt: string;
    actorId: string | null;
    detail: Record<string, unknown>;
  }[];
}

export interface PurchaseTotals {
  projects: number;
  accepted: number;
  won: number;
  lost: number;
  unattributed: number;
  amounts: Record<string, string>;
  eligible: boolean;
  reportedAmounts?: Record<string, string>;
  verifiedWon?: number;
  quoted?: number;
  buyers?: number;
  review?: number;
}

export interface PurchaseData {
  mode: 'legacy' | 'active' | 'paused';
  canManage: boolean;
  membershipId: string;
  members: { id: string; name: string }[];
  sellerCompanyId: string | null;
  deliveries: {
    sellerCompanyId: string | null;
    id: string;
    leadId: string;
    buyerCompanyId: string;
    companyName: string | null;
    planStatus: string | null;
    planMissingReason?: string | null;
    sourceCount: number;
    discoverySource?: DeliveryDiscoverySource;
  }[];
  sources: Source[];
  projects: Project[];
  nextCursor: string | null;
  nextSourceCursor: string | null;
  legacy: {
    opportunityId: string;
    qgoId: string;
    saoId: string | null;
    title: string;
    state: string;
    leadId: string;
    decision: string | null;
    outcomes: { outcome: string; occurredAt: string }[];
  }[];
  report: PurchaseTotals & {
    totals?: PurchaseTotals;
    rows?: {
      projectId: string;
      disputed: boolean;
      firstSourceId: string | null;
      primarySourceId: string | null;
      assistSourceIds: string[];
    }[];
  };
}

export interface PurchaseQuoteAttachmentView {
  id: string;
  ordinal: number;
  filename: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
}

export interface PurchaseQuoteDeliveryItemView {
  itemIndex: number;
  itemKind?: string;
  kind?: string;
  filename?: string | null;
  status: 'pending' | 'submitted' | 'failed' | 'result_unknown' | 'not_attempted' | string;
  platformMessageId?: string | null;
  errorCode?: string | null;
  submittedAt?: string | null;
}

export type PurchaseQuoteDispatchState =
  | 'prepared'
  | 'accepted'
  | 'device_submitted'
  | 'partial'
  | 'unknown'
  | 'action_required'
  | 'failed'
  | 'external_recorded';

export interface PurchaseQuoteDispatchView {
  id: string;
  state: PurchaseQuoteDispatchState | string;
  channelCommandId: string | null;
  deliveryItems: PurchaseQuoteDeliveryItemView[] | null;
  lastFailureCode: string | null;
  lastObservedAt: string | null;
  deviceSubmittedAt: string | null;
  customerConfirmedAt: string | null;
  purchaseEventId: string | null;
  externalChannelNote: string | null;
  createdAt: string;
}

export type PurchaseQuoteStatus =
  | 'draft'
  | 'confirmed'
  | 'pending_approval'
  | 'approved'
  | 'superseded'
  | 'revoked';

export interface PurchaseQuoteQuantityTerms {
  min: string;
  max?: string;
  unit: string;
  note?: string;
}

export interface PurchaseQuotePriceTerms {
  unitPrice?: string;
  totalPrice?: string;
  basis?: string;
  note?: string;
}

export interface PurchaseQuotePriceTermsInput {
  unitPrice: string;
  totalPrice?: string;
  basis?: string;
  note?: string;
}

export interface PurchaseQuoteLeadTimeTerms {
  value: number;
  unit: 'days' | 'business_days' | 'weeks';
  startEvent: string;
}

export interface PurchaseQuoteVersionView {
  id: string;
  quoteId: string;
  revision: number;
  projectId: string;
  projectTitle: string;
  projectState: string;
  sellerCompanyId: string;
  buyerId: string;
  buyerName: string;
  conversationId: string;
  channelAccountId: string | null;
  recipientBindingHash: string;
  termsComplete: boolean;
  modelOrOfferingRefs: string[];
  quantityTerms: PurchaseQuoteQuantityTerms | null;
  currency: string | null;
  priceTerms: PurchaseQuotePriceTerms;
  incoterm: string | null;
  namedPlace: string | null;
  leadTimeTerms: PurchaseQuoteLeadTimeTerms | null;
  paymentTerms: string | null;
  validUntil: string;
  expired: boolean;
  specialDiscount: boolean;
  specialDiscountReason: string | null;
  pendingFields: string[];
  renderedSummary: string;
  status: PurchaseQuoteStatus;
  supersededById: string | null;
  createdByMembershipId: string;
  confirmedAt: string | null;
  approvedAt: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  createdAt: string;
  attachments: PurchaseQuoteAttachmentView[];
  dispatches: PurchaseQuoteDispatchView[];
}

export interface PurchaseQuoteListResult {
  canApproveSpecialDiscount: boolean;
  quotes: PurchaseQuoteVersionView[];
}

export interface CreatePurchaseQuotePayload {
  quoteId?: string;
  projectId: string;
  conversationId: string;
  channelAccountId?: string;
  recipientBindingHash: string;
  modelOrOfferingRefs: string[];
  quantityTerms?: PurchaseQuoteQuantityTerms;
  currency?: string;
  priceTerms?: PurchaseQuotePriceTermsInput;
  incoterm?: string;
  namedPlace?: string;
  leadTimeTerms?: PurchaseQuoteLeadTimeTerms;
  paymentTerms?: string;
  validUntil: string;
  specialDiscount?: boolean;
  specialDiscountReason?: string;
  pendingFields?: string[];
  renderedSummary?: string;
  attachments?: Array<{
    filename: string;
    mimeType: string;
    contentBase64: string;
  }>;
  confirmImmediately?: boolean;
}

export interface CreatePurchaseQuoteResult {
  id: string;
  quoteId: string;
  revision: number;
  status: PurchaseQuoteStatus;
  termsComplete: boolean;
  pendingFields?: string[];
  specialDiscount: boolean;
  requiresAdminApproval: boolean;
  renderedSummary: string;
  attachmentCount: number;
}

export interface ExternalQuoteDispatchPayload {
  idempotencyKey: string;
  conversationId?: string;
  recipientBindingHash?: string;
  externalChannelNote: string;
}

export interface RecordQuoteOutcomePayload {
  commandId: string;
  dispatchId: string;
  evidence: string;
  reminder?: {
    commandId: string;
    dueAt: string;
    timeZone: string;
    note: string;
    messageId?: string;
    messageExcerpt?: string;
  };
}

const quoteSilent = { silentErrorToast: true } as Record<string, unknown>;
const quoteBase = '/purchases/quotes';
const enc = encodeURIComponent;

export const purchaseQuotesApi = {
  list: (params: { projectId?: string; conversationId?: string } = {}) =>
    requestClient.get<PurchaseQuoteListResult>(quoteBase, {
      ...quoteSilent,
      params: {
        includeFileDrafts: true,
        ...(params.projectId ? { projectId: params.projectId } : {}),
        ...(params.conversationId ? { conversationId: params.conversationId } : {}),
      },
    }),
  create: (payload: CreatePurchaseQuotePayload) =>
    requestClient.post<CreatePurchaseQuoteResult>(quoteBase, payload, quoteSilent),
  confirm: (quoteVersionId: string) =>
    requestClient.post<{ id: string; status: PurchaseQuoteStatus; requiresAdminApproval: boolean }>(
      `${quoteBase}/${enc(quoteVersionId)}/confirm`,
      {},
      quoteSilent,
    ),
  approve: (quoteVersionId: string) =>
    requestClient.post<{ id: string; status: 'approved'; approvedAt: string }>(
      `${quoteBase}/${enc(quoteVersionId)}/approve`,
      {},
      quoteSilent,
    ),
  revoke: (quoteVersionId: string, reason: string) =>
    requestClient.post<{ id: string; status: 'revoked'; revokedAt?: string }>(
      `${quoteBase}/${enc(quoteVersionId)}/revoke`,
      { reason },
      quoteSilent,
    ),
  externalDispatch: (quoteVersionId: string, payload: ExternalQuoteDispatchPayload) =>
    requestClient.post<{ id: string; state: PurchaseQuoteDispatchState | string }>(
      `${quoteBase}/${enc(quoteVersionId)}/external-dispatch`,
      payload,
      quoteSilent,
    ),
  recordOutcome: (quoteVersionId: string, payload: RecordQuoteOutcomePayload) =>
    requestClient.post<{ projectId: string; eventId: string; reminderId: string | null }>(
      `${quoteBase}/${enc(quoteVersionId)}/record-outcome`,
      payload,
      quoteSilent,
    ),
  markCustomerConfirmed: (dispatchId: string) =>
    requestClient.post<{ id: string; customerConfirmedAt: string }>(
      `${quoteBase}/dispatches/${enc(dispatchId)}/customer-confirmed`,
      {},
      quoteSilent,
    ),
  attachmentUrl: (quoteVersionId: string, attachmentId: string) =>
    `/api${quoteBase}/${enc(quoteVersionId)}/attachments/${enc(attachmentId)}`,
};

export const purchases = {
  read: (
    params: {
      leadId?: string;
      conversationId?: string;
      cursor?: string;
      sourceBefore?: string;
      focusId?: string;
      focusSourceId?: string;
    } = {},
  ) => requestClient.get<PurchaseData>('/purchases', { params }),
  importChat: (conversationId: string, messageId: string, projectId?: string) =>
    requestClient.post<{ projectId: null; sourceId: string }>(
      '/channels/chat/conversations/' +
        encodeURIComponent(conversationId) +
        '/messages/' +
        encodeURIComponent(messageId) +
        '/purchase-source',
      projectId ? { projectId } : {},
    ),
  act: (body: { commandId: string; kind: string }) =>
    requestClient.post<{ projectId: string | null; sourceId: string | null }>('/purchases/actions', body),
  quotes: purchaseQuotesApi,
};
