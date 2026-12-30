import type { ChatConversationView } from '@/api/domains/inbox';
import type { PurchaseQuoteVersionView } from '@/api/domains/purchases';

export function canDispatchQuote(q: PurchaseQuoteVersionView, chat?: ChatConversationView | null) {
  return !!chat && !!q.recipientBindingHash && q.recipientBindingHash === chat.peer?.recipientBindingHash
    && q.conversationId === chat.id && (!q.channelAccountId || q.channelAccountId === chat.channelAccountId)
    && chat.relatedProjects?.some(p => p.id === q.projectId) === true
    && (q.status === 'approved' || (q.status === 'confirmed' && !q.specialDiscount))
    && q.termsComplete && !q.expired && !q.revokedAt && !q.supersededById && !!q.renderedSummary
    && Date.parse(q.validUntil) > Date.now();
}
