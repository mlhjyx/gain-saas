import type {
  ApprovalBatch, PendingHandoff, DraftHandoff, OutreachCheck, OutreachLetter, OutreachPage, OutreachRow, PendingApproval, SendReceipt,
} from '@/api/domains/inbox-outreach';
import {
  EMBARGOED_COUNTRIES, normalizeCountryCode, resolveD3JurisdictionPolicy,
} from '../../../../../packages/shared/src/outreach-t0';

export { resolveD3JurisdictionPolicy };

export function stopped(row: OutreachLetter) {
  return row.needsHandoffReview !== false || row.latestDeliveryState === 'UNCONFIRMED' ||
    Boolean(row.contactReplyStopId || row.sentAt) || row.status === 'SENT' ||
    EMBARGOED_COUNTRIES.has(normalizeCountryCode(row.countryCode));
}

export function evidenceAvailable(row: OutreachRow, admin: boolean) {
  return admin && row.visibility === 'workspace' && !!row.followupTouch &&
    ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(row.status) &&
    resolveD3JurisdictionPolicy(row.countryCode) !== 'OPT_OUT';
}

export function canDispatch(row: OutreachRow, page: OutreachPage, admin: boolean) {
  if (!admin || row.canSelectForSend !== true || !row.followupTouch || stopped(row) ||
      page.handoffReviewBatchIds.includes(row.batchId)) return false;
  if (row.latestSendId && !(row.hasApprovedRetry && row.latestDeliveryState === 'NOT_SENT')) return false;
  return row.batchStatus === 'QUEUED' && row.status === 'APPROVED' && !!row.contentHash &&
    ['APPROVED', 'DEFERRED'].includes(row.displayStatus) && row.statusReasonCode !== 'OUTREACH_SANCTIONS_HOLD';
}

// A private draft must become visible to an admin before that admin can register
// per-letter consent. Suppression, holdout and sanctions never fall into this exception.
export function canRequestApproval(row: OutreachRow, check: OutreachCheck, admin: boolean) {
  const v = check.drafts[0];
  // Admin direct-send eligibility permits freezing this single draft first.
  // Submission itself never queues mail. The approval ID is reviewed separately.
  const freeze = admin && row.canSelectForSend === true && row.canEdit === true &&
    check.enterpriseApprovalRequired === false && !row.latestSendId;
  return (row.canSelectForSubmit === true || freeze) && row.status === 'DRAFT' && !!row.followupTouch &&
    !stopped(row) && row.batchStatus === 'DRAFT' && check.totalDrafts === 1 && check.drafts.length === 1 &&
    v?.draftId === row.id && v.batchId === row.batchId && v.contactRef === row.contactRef &&
    v.draftStatus === row.status && v.batchStatus === row.batchStatus && !v.sanctionsCode &&
    check.sanctionsBlockedCount === 0 && ((v.allowed === true && !v.skipCode) ||
      (v.allowed === false && ['OUTREACH_CONSENT_NOT_VERIFIED', 'JURISDICTION_REVIEW_REQUIRED',
        'JURISDICTION_US_POSTAL_ADDRESS_REQUIRED'].includes(v.skipCode ?? '')));
}

// One preview corresponds to one recipient and one actual sending mailbox.
export function cleared(row: OutreachRow, check: OutreachCheck) {
  const v = check.drafts[0];
  return check.totalDrafts === 1 && check.readyCount === 1 && check.drafts.length === 1 &&
    check.sendEnabled === true && check.health?.ok === true && typeof check.shadowMode === 'boolean' &&
    (check.enterpriseApprovalRequired === false || (check.enterpriseApprovalRequired === true && row.batchStatus === 'QUEUED')) &&
    check.mailbox?.ready === true && !!check.mailbox.address?.trim() &&
    ['sandbox', 'byo', 'env'].includes(check.mailbox.source) &&
    check.sanctionsBlockedCount === 0 && check.windowBlockedCount === 0 &&
    v?.draftId === row.id && v.batchId === row.batchId && v.contactRef === row.contactRef &&
    v.draftStatus === row.status && v.batchStatus === row.batchStatus && v.allowed === true &&
    !v.skipCode && !v.sanctionsCode && !v.windowBlocked;
}

export function pendingLetters(batch: ApprovalBatch, pending: PendingApproval) {
  const letters = batch.drafts.filter(d => d.status === 'PENDING_APPROVAL');
  if (batch.id !== pending.batchId || batch.status !== 'PENDING_APPROVAL' ||
      !batch.approvals.some(a => a.id === pending.approvalId && a.state === 'PENDING') ||
      !(Date.parse(pending.expiresAt) > Date.now()) || letters.length !== pending.draftCount ||
      new Set(pending.drafts.map(d => d.id)).size !== letters.length ||
      !letters.every(d => d.batchId === batch.id && d.visibility === 'workspace' &&
        pending.drafts.some(item => item.id === d.id))) return [];
  return letters;
}

export function usableSource(row: OutreachRow, handoff: DraftHandoff, workspace: string, admin: boolean) {
  const { selected, source, issue } = handoff;
  const bound = row.followupTouch;
  return issue === null && !!selected && !!source && source.workspaceId === workspace &&
    source.leadId === handoff.leadId && source.qualifiedLeadId === selected.qualifiedLeadId &&
    handoff.options.some(o => o.id === source.qualifiedLeadId) &&
    (admin || selected.ownerState === 'mine') &&
    (!bound || (bound.deliveryId === selected.deliveryId && bound.engagementId === selected.engagementId &&
      bound.delivery.leadId === source.leadId && bound.delivery.qualifiedLeadId === source.qualifiedLeadId));
}

export function deliveryFields(handoff: DraftHandoff, index: number, confirmed: boolean) {
  const { selected, source } = handoff;
  const target = handoff.candidates[index];
  if (!target || !selected || !source || handoff.issue !== null || !confirmed ||
      (target.kind === 'contact' && !target.contactPointId) ||
      (target.kind !== 'contact' && target.kind !== 'company_channel')) return null;
  return {
    origin: 'delivery', source, deliveryId: selected.deliveryId, engagementId: selected.engagementId,
    contactRef: target.contactRef, recipientEmail: target.email,
    ...(target.kind === 'contact' ? { contactId: target.contactRef, contactPointId: target.contactPointId }
      : { contactPointId: null }),
    ...(source.productIcpVersion !== undefined ? { confirmedProductDigest: source.productDigest } : {}),
    ...(handoff.companyName ? { companyName: handoff.companyName } : {}),
    ...(handoff.countryCode ? { countryCode: handoff.countryCode } : {}),
  };
}

export function receiptFor(row: OutreachRow, response: SendReceipt) {
  const result = response?.results?.[0];
  if (response?.results?.length !== 1 || !result || result.draftId !== row.id || response.batchId !== row.batchId ||
      !['SENT', 'SKIPPED', 'FAILED', 'NOT_ATTEMPTED', 'DEFERRED', 'SHADOWED'].includes(result.status)) return null;
  return result;
}

export function retryEligible(d: OutreachRow, admin: boolean) {
  return admin && d.canRetrySend === true && d.hasApprovedRetry === false && !stopped(d) &&
    d.visibility === 'workspace' && !!d.followupTouch && d.batchStatus === 'QUEUED' &&
    !!d.latestSendId && d.latestDeliveryState === 'NOT_SENT' && !!d.contentHash &&
    ['APPROVED', 'FAILED'].includes(d.status) && d.statusReasonCode !== 'CONTENT_EVIDENCE_STALE';
}

// Compare the original list row with the frozen server record. The server hash
// alone covers contactRef, address, subject and body, not contact point or files.
export function matchingBatch(batch: ApprovalBatch, d: OutreachRow) {
  const current = batch.drafts.find(item => item.id === d.id);
  return batch.id === d.batchId && batch.status === d.batchStatus && !batch.legacyHandoffUnconfirmed &&
    batch.contentHash === d.contentHash && !!current && current.batchId === batch.id &&
    current.contentHash === d.contentHash && current.status === d.status && current.updatedAt === d.updatedAt &&
    current.recipientEmail === d.recipientEmail && current.contactRef === d.contactRef &&
    current.contactPointId === d.contactPointId && current.subject === d.subject && current.body === d.body &&
    current.latestSendId === d.latestSendId && current.latestDeliveryState === d.latestDeliveryState &&
    current.needsHandoffReview === d.needsHandoffReview && current.contactReplyStopId === d.contactReplyStopId &&
    JSON.stringify(current.attachments) === JSON.stringify(d.attachments) &&
    JSON.stringify(current.followupTouch) === JSON.stringify(d.followupTouch);
}

export function approvalFor(batch: ApprovalBatch, d: OutreachRow, state: 'APPROVED' | 'PENDING') {
  if (!matchingBatch(batch, d) || !d.contentHash) return;
  const matches = batch.approvals.filter(a => a.batchId === d.batchId && a.contentHash === d.contentHash &&
    a.state === state && a.retryOfSendId === d.latestSendId &&
    (!d.latestSendId || Date.parse(a.expiresAt) > Date.now()));
  return matches.length === 1 ? matches[0] : undefined;
}

export function reviewAction(item: PendingHandoff) {
  if (!item.known || !item.messageId || !item.sendId) return;
  if ((item.proof === 'ACCEPTED' && item.statusCode === 250) ||
      (item.proof === 'NOT_SENT' && item.statusCode !== null && item.statusCode >= 400 && item.statusCode < 500)) {
    return 'confirm' as const;
  }
  if (item.proof === null && item.requested === false) return 'request' as const;
}
