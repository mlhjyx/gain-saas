import { isPlainDeliveryNotice, replyComplianceKind, type ParsedEmail } from './outreach-email-ingest.js';
import type { RecipientReviewAssessment, RecipientReviewRoute } from './outreach-recipient-review.js';

/**
 * A second local reading of the sender's own text, not of the thread.
 * Joining a split word can change the meaning. It can only request review.
 * No client-supplied verdict, classifier call or new copy of the body.
 */
export function reconcileReplyConflict(
  route: RecipientReviewRoute,
  email: ParsedEmail,
  assessment: RecipientReviewAssessment | null,
  context: {
    verifiedSender: boolean;
    linkedDelivery: boolean;
    classification: string;
    truncated: boolean;
  },
): RecipientReviewRoute {
  if (route.review || route.kind !== 'REPLY' || route.suppress || !assessment ||
      !context.verifiedSender || !context.linkedDelivery || context.truncated ||
      assessment.automatic || assessment.excerptTruncated || assessment.subjectOnly ||
      !['UNKNOWN', 'NEGATIVE'].includes(context.classification) || isPlainDeliveryNotice(email)) return route;
  const own = assessment.excerpt;
  if (!own) return route;
  // Keep paragraph boundaries. Strip only discretionary breaks within a word.
  const compact = own.replace(/[\u00ad\u200b\u2060\ufeff]/gu, '')
    .replace(/(\p{L})[-‐]?[ \t]*\r?\n[ \t]*(?=\p{L})/gu, '$1');
  if (compact === own ||
      replyComplianceKind({ ...email, subject: null, textBody: compact, htmlBody: undefined }) !== 'UNSUBSCRIBE') {
    return route;
  }
  return {
    kind: 'REPLY', suppress: false,
    review: { kind: 'REFUSAL', company: false, legacyAction: 'NONE',
      signals: [{ id: 'refusal.stop_contact', source: 'rule', at: null }] },
  };
}
