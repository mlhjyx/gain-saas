import { httpDelete, httpGet, httpPatch, httpPost } from '@/api/http';

export interface OutreachLetter {
  id: string;
  batchId: string;
  status: string;
  displayStatus: string;
  visibility: 'workspace' | 'private';
  createdBy: string | null;
  updatedAt: string;
  contactRef: string;
  contactPointId: string | null;
  contactReplyStopId: string | null;
  companyName: string | null;
  recipientEmail: string;
  countryCode: string | null;
  subject: string;
  body: string;
  attachments: { documentId: string; filename: string; sizeBytes: number }[];
  followupTouch: {
    deliveryId: string;
    engagementId: string;
    delivery: { leadId: string; qualifiedLeadId: string };
  } | null;
  needsHandoffReview: boolean;
  latestDeliveryState: string | null;
  latestSendId: string | null;
  hasApprovedRetry: boolean;
  canRetrySend: boolean;
  contentHash: string | null;
  statusReasonCode: string | null;
  statusReasonDetail: string | null;
  sentAt: string | null;
}
export interface OutreachRow extends OutreachLetter {
  batchStatus: string;
  batchDraftCount: number;
  canEdit: boolean;
  canDelete: boolean;
  canSelectForSubmit: boolean;
  canSelectForSend: boolean;
  canReopenBatch: boolean;
}
export interface PendingApproval {
  batchId: string;
  approvalId: string;
  expiresAt: string;
  draftCount: number;
  drafts: { id: string }[];
}
export interface OutreachPage {
  items: OutreachRow[];
  nextCursor: string | null;
  counts: { all: number; pending: number; pendingApproval: number; deferred: number; sent: number; failed: number };
  pendingApprovalBatches: PendingApproval[];
  handoffReviewBatchIds: string[];
  enterpriseApprovalRequired: boolean;
}
export interface LetterApproval {
  id: string;
  batchId: string;
  contentHash: string;
  state: string;
  retryOfSendId: string | null;
  expiresAt: string;
  decisionReason: string | null;
}
export interface PendingHandoff {
  sendId: string;
  draftId: string;
  attempt: number;
  createdAt: string;
  mailboxDomain: string | null;
  messageId: string | null;
  known: boolean;
  proof: 'ACCEPTED' | 'NOT_SENT' | null;
  requested: boolean;
  statusCode: number | null;
}
export interface ApprovalBatch {
  id: string;
  status: string;
  legacyHandoffUnconfirmed: boolean;
  contentHash: string | null;
  approvals: LetterApproval[];
  drafts: OutreachLetter[];
}
export interface OutreachCheck {
  sendEnabled: boolean;
  shadowMode: boolean;
  enterpriseApprovalRequired: boolean;
  totalDrafts: number;
  readyCount: number;
  sanctionsBlockedCount: number;
  windowBlockedCount: number;
  mailbox: { ready: boolean; source: 'none' | 'byo' | 'env' | 'sandbox'; address: string | null; error?: string };
  health: { ok: boolean; error?: string };
  drafts: Array<{
    draftId: string; batchId: string; batchStatus: string; draftStatus: string; contactRef: string;
    allowed: boolean; jurisdictionPolicy: string; skipCode?: string; skipMessage?: string;
    sanctionsCode?: string; sanctionsMessage?: string; advisoryMessage?: string;
    windowBlocked?: boolean; windowBlockReason?: string; timezoneWarning?: string;
    footerLines?: string[];
  }>;
}
export interface DraftHandoff {
  leadId: string;
  options: { id: string; createdAt: string; icpId: string }[];
  selected: { deliveryId: string; engagementId: string; qualifiedLeadId: string; ownerState: string } | null;
  issue: string | null;
  companyName: string;
  countryCode: string;
  source: {
    workspaceId: string; leadId: string; qualifiedLeadId: string; sellerCompanyId: string;
    productDigest: string; productIcpVersion?: number; productRefs: { offeringId: string }[];
  } | null;
  products: string[];
  legacyOfferingIds: string[];
  candidates: Array<{
    kind: 'contact' | 'company_channel'; email: string; contactRef: string; contactPointId: string | null;
  }>;
}
export interface CopyReview {
  evidenceDraftId: string;
  review: { allowed: boolean; issues: { message: string }[]; matchedFactIds: string[] };
  facts: { id: string; statement: string }[];
  gaps: { message: string }[];
}
export interface EvidenceInput {
  purpose: string; basis: string; sourceRef: string;
  subject: string; body: string; recipientEmail: string;
  consentReplyId?: string; consentQuote?: string;
}
export interface SendReceipt {
  batchId: string;
  results: { draftId: string; status: string; error?: string }[];
}

const emails = '/outreach/emails';
const batch = (id: string) => '/outreach/batches/' + encodeURIComponent(id);
const letter = (id: string) => emails + '/' + encodeURIComponent(id);
const options = (idempotencyKey: string) => ({ noStore: true, idempotencyKey });

export const outreach = {
  list: (cursor: string | undefined, signal: AbortSignal) =>
    httpGet<OutreachPage>(emails, { params: { cursor, limit: 50 }, noStore: true, signal }),
  batch: (id: string) => httpGet<ApprovalBatch>(batch(id), { noStore: true }),
  handoff: (leadId: string, qualifiedLeadId?: string) =>
    httpGet<DraftHandoff>('/followup/engagements/by-lead/' + encodeURIComponent(leadId), {
      noStore: true, params: { qualifiedLeadId },
    }),
  review: (companyId: string, offeringIds: string[], text: string) =>
    httpPost<CopyReview>('/companies/' + encodeURIComponent(companyId) + '/content-evidence',
      { purpose: 'email', offeringIds, text }, { noStore: true, requiredReceiptId: 'evidenceDraftId' }),
  edit: (id: string, body: Record<string, unknown>, key: string) =>
    httpPatch<{ id: string }>(letter(id), body, { ...options(key), requiredReceiptId: 'id' }),
  remove: (id: string, key: string) =>
    httpDelete<{ removed: boolean; draftId: string }>(letter(id), options(key)),
  evidence: (id: string, body: EvidenceInput | { revoke: true }, key: string) =>
    httpPost<{ recorded: boolean }>(letter(id) + '/marketing-evidence', body, options(key)),
  check: (id: string) =>
    httpPost<OutreachCheck>(emails + '/preflight', { draftIds: [id] }, { noStore: true }),
  submit: (id: string, key: string) =>
    httpPost<{ count: number; submittedBatchIds: string[] }>(emails + '/submit', { draftIds: [id] }, options(key)),
  decide: (pending: Pick<PendingApproval, 'batchId' | 'approvalId'>, body: {
    decision: 'approve' | 'decline'; approvedDraftIds?: string[]; reason?: string;
  }, key: string) => httpPost<ApprovalBatch>(
    batch(pending.batchId) + '/approvals/' + encodeURIComponent(pending.approvalId) + '/decide', body, options(key)),
  reopen: (id: string, key: string) =>
    httpPost<ApprovalBatch>(batch(id) + '/reopen', {}, options(key)),
  handoffs: (id: string) => httpGet<PendingHandoff[]>(batch(id) + '/handoffs', { noStore: true }),
  reviewHandoff: (id: string, body: {
    sendId: string; mailboxAddress: string; messageId: string; action: 'request' | 'confirm';
  }) => httpPost<{ state: 'ACCEPTED' | 'NOT_SENT' | 'UNCONFIRMED'; replayed: boolean }>(
    batch(id) + '/handoffs', body, { noStore: true }),
  requestRetry: (id: string, sendId: string, key: string) =>
    httpPost<LetterApproval>(batch(id) + '/sends/' + encodeURIComponent(sendId) + '/retry-approval', {}, options(key)),
  withdraw: (id: string, key: string) =>
    httpPost<ApprovalBatch>(batch(id) + '/withdraw', {}, options(key)),
  // The email-selection route can auto-approve an editable draft. This endpoint
  // only accepts a queued batch and rechecks the frozen content in the service.
  send: (id: string, draftId: string, key: string) =>
    httpPost<SendReceipt>(batch(id) + '/send', { draftId }, { ...options(key), timeoutMs: 120_000 }),
};
