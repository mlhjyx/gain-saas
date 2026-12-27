import { requestClient } from './request';

export type InboundOriginKind =
  | 'legacy_pending'
  | 'offsite_first_inquiry'
  | 'possible_outbound_reply'
  | 'unmatched_bounce'
  | 'unmatched_complaint';

export type InboundAttributionTargetKind =
  | 'offsite_customer'
  | 'purchase_buyer'
  | 'qualified_lead'
  | 'unassigned';

export type InboundAssignedVia = 'auto_inbound' | 'inherited_sender' | 'sales_manual';

export type InboundMessageMatchedBy =
  | 'header_chain'
  | 'initial'
  | 'sender_mismatch_isolated'
  | 'sender_subject';

export interface InboundThreadAttributionView {
  assignedAt: string | null;
  assignedByEmail: string | null;
  assignedVia: InboundAssignedVia;
  buyerCompanyId: string | null;
  customerLabel: string | null;
  inheritedFromThreadId: string | null;
  lastReason: string | null;
  leadId: string | null;
  linkedSendId: string | null;
  purchaseBuyerId: string | null;
  qualifiedLeadId: string | null;
  targetKind: InboundAttributionTargetKind;
  version: number;
}

export interface InboundOutboundCandidateView {
  buyerCompanyId: string | null;
  canLink: boolean;
  companyName: string | null;
  leadId: string | null;
  mailboxAddress: string;
  qualifiedLeadId: string | null;
  sendId: string;
  sentAt: string | null;
  subject: string | null;
}

export interface InboundThreadSummaryView {
  externallyAnswered?: boolean;
  externalHistory?: { id: string; kind: string; sentAt: string }[];
  attribution: InboundThreadAttributionView;
  firstMessageAt: string;
  hasDiscoveryTask: boolean | null;
  hasEngineAdoption: false;
  hasOutboundHistory: boolean | null;
  headerRefMismatch: boolean;
  headerRefThreadId: string | null;
  id: string;
  isSharedSender: boolean;
  latestClassification: 'DELETION_REQUEST' | 'NEGATIVE' | 'NEUTRAL' | 'OUT_OF_OFFICE' | 'POSITIVE' | 'UNKNOWN';
  latestKind: 'BOUNCE' | 'COMPLAINT' | 'REPLY' | 'UNSUBSCRIBE';
  latestMessageAt: string;
  latestSnippet: string | null;
  mailboxAddress: string | null;
  messageCount: number;
  originKind: InboundOriginKind;
  outboundCandidateCount: number;
  relayFromEmail: string | null;
  senderEmail: string | null;
  senderName: string | null;
  subject: string | null;
  workspaceSuppressed: boolean;
}

export interface InboundThreadListPageView {
  hasMore: boolean;
  items: InboundThreadSummaryView[];
  limit: number;
  offset: number;
  total: number;
}

export interface InboundThreadMessageView {
  arrivedAt: string;
  classification: 'DELETION_REQUEST' | 'NEGATIVE' | 'NEUTRAL' | 'OUT_OF_OFFICE' | 'POSITIVE' | 'UNKNOWN';
  excerpt: string | null;
  id: string;
  kind: 'BOUNCE' | 'COMPLAINT' | 'REPLY' | 'UNSUBSCRIBE';
  matchedBy: InboundMessageMatchedBy;
  relayFromEmail: string | null;
  replyIntent: string | null;
  senderEmail: string | null;
  senderName: string | null;
  subject: string | null;
  workspaceSuppressed: boolean;
}

export interface InboundThreadAuditEntryView {
  action:
    | 'outreach.inbound_thread.attributed'
    | 'outreach.inbound_thread.inherited'
    | 'outreach.inbound_thread.reassigned'
    | 'outreach.inbound_thread.suppressed'
    | 'outreach.inbound_thread.unassigned';
  actorEmail: string | null;
  actorId: string;
  actorRole: string | null;
  at: string;
  id: string;
  nextCustomerLabel: string | null;
  nextTargetKind: InboundAttributionTargetKind;
  previousCustomerLabel: string | null;
  previousTargetKind: InboundAttributionTargetKind;
  reason: string | null;
  version: number | null;
}

export interface InboundThreadDetailView extends InboundThreadSummaryView {
  auditHistory: InboundThreadAuditEntryView[];
  cannotReassignReason: string | null;
  canReassign: boolean;
  messages: InboundThreadMessageView[];
  outboundCandidates: InboundOutboundCandidateView[];
  relatedPurchaseProjects: Array<{
    buyerName: string | null;
    id: string;
    state: string;
    title: string;
  }>;
}

export interface InboundAttributionTargetsView {
  more: boolean;
  offsiteCustomers: Array<{
    customerLabel: string;
    threadCount: number;
  }>;
  purchaseBuyers: Array<{
    canonicalId: string | null;
    name: string;
    purchaseBuyerId: string;
  }>;
  qualifiedLeads: Array<{
    buyerCompanyId: string | null;
    companyName: string;
    country: string | null;
    domain: string | null;
    leadId: string;
    qualifiedLeadId: string;
  }>;
}

export interface UpdateInboundAttributionBody {
  customerLabel?: string;
  expectedVersion: number;
  linkedSendId?: string;
  purchaseBuyerId?: string;
  qualifiedLeadId?: string;
  reason: string;
  targetKind: InboundAttributionTargetKind;
}

export const outreachInboundThreadsApi = {
  list: (
    params: {
      limit?: number;
      offset?: number;
      origin?: 'all' | 'legacy_pending' | 'offsite_first_inquiry' | 'possible_outbound_reply';
      q?: string;
      status?: 'all' | 'attributed' | 'unassigned';
    } = {},
  ) =>
    requestClient.get<InboundThreadListPageView>('/outreach/inbound-threads', {
      params: {
        limit: params.limit ?? 20,
        offset: params.offset ?? 0,
        status: params.status ?? 'all',
        origin: params.origin ?? 'all',
        ...(params.q ? { q: params.q } : {}),
      },
    }),

  detail: (threadId: string) =>
    requestClient.get<InboundThreadDetailView>(
      `/outreach/inbound-threads/${encodeURIComponent(threadId)}`,
    ),

  targets: (threadId: string, q = '') =>
    requestClient.get<InboundAttributionTargetsView>(
      `/outreach/inbound-threads/${encodeURIComponent(threadId)}/targets`,
      { params: q ? { q } : {} },
    ),

  updateAttribution: (threadId: string, body: UpdateInboundAttributionBody) =>
    requestClient.post<InboundThreadDetailView>(
      `/outreach/inbound-threads/${encodeURIComponent(threadId)}/attribution`,
      body,
    ),
};
