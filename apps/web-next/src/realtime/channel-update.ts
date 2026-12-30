// The current stream identifies a resource. Older messages may carry an
// explicit conversationId or only a domain. A message ID is never a chat ID.
export function channelUpdate(data: Record<string, unknown>) {
  const type = typeof data.resourceType === 'string' ? data.resourceType : '';
  const id = typeof data.resourceId === 'string' ? data.resourceId : '';
  const publishing = type === 'publish_task' || type === 'publish_batch' || type === 'publish_draft';
  const conversationId = publishing ? '' : typeof data.conversationId === 'string' && data.conversationId
    ? data.conversationId
    : type === 'chat_conversation' ? id : '';
  const domain = (typeof data.resource === 'string' && data.resource
    ? data.resource : typeof data.domain === 'string' ? data.domain : '').toLowerCase();
  const legacySocial = !publishing && (domain.includes('social') || domain.includes('publish'));
  return { type, id, conversationId, publishing, legacySocial };
}
