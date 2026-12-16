import { isPlainDeliveryNotice, replyComplianceKind, type ParsedEmail } from './outreach-email-ingest.js';
import type { RecipientReviewAssessment, RecipientReviewRoute } from './outreach-recipient-review.js';

// Only repair breaks inside a known instruction. Never combine two whole
// clauses or replace the message stored for the administrator.
const commands = new Set(['unsubscribe', 'spam', 'abmelden', 'désabonner', 'désabonnez',
  'uitschrijven', 'disiscrizione', 'descadastrar', '退订', '退訂', '取消订阅', '配信停止']);

export function reconcileReplyConflict(
  route: RecipientReviewRoute,
  email: ParsedEmail,
  assessment: RecipientReviewAssessment | null,
  context: { verifiedSender: boolean; linkedDelivery: boolean; classification: string; truncated: boolean },
): RecipientReviewRoute {
  if (route.review || route.kind !== 'REPLY' || route.suppress || !assessment ||
      !context.verifiedSender || !context.linkedDelivery || assessment.automatic ||
      assessment.subjectOnly || context.classification === 'DELETION_REQUEST' ||
      isPlainDeliveryNotice(email)) return route;

  const excerpt = assessment.excerpt;
  if (!excerpt) return route;
  // Do not interpret a partial final sentence as an unconditional instruction.
  const own = context.truncated || assessment.excerptTruncated
    ? excerpt.slice(0, Math.max(0, excerpt.search(/[^.!?。！？\n]*$/u))) : excerpt;
  const compact = own.replace(/(\p{L}{1,20})(?:[-‐]?[ \t]*\r?\n[ \t]*|[\u00ad\u200b-\u200d\u2060\ufeff]+)(\p{L}{1,20})/gu,
    (original, left: string, right: string) => {
      const joined = left + right;
      return commands.has(joined.toLowerCase()) ? joined : original;
    });
  if (compact === own) return route;
  const kind = replyComplianceKind({ ...email, subject: null, textBody: compact, htmlBody: undefined });
  if (kind === 'REPLY') return route;
  const report = kind === 'COMPLAINT';
  return {
    kind: 'REPLY', suppress: false,
    review: { kind: report ? 'REPORT' : 'REFUSAL', company: false, legacyAction: 'NONE',
      signals: [{ id: report ? 'report.spam' : 'refusal.stop_contact', source: 'rule', at: null }] },
  };
}
