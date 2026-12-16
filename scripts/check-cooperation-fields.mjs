import { readFileSync } from 'node:fs';
import { cooperationFields, COOPERATION_BODY_BYTES } from '../apps/server/dist/cooperation/cooperation-payload.js';

// Compare only the consumer-facing contract, independent of example values and prose.
const doc = readFileSync(new URL('../docs/api/cooperation-intents.md', import.meta.url), 'utf8');
const fields = [...doc.matchAll(/^\| `(\w+)` \| string \| (是|否) \| (\d+) \|/gm)];
if (fields.length !== Object.keys(cooperationFields).length ||
    fields.length !== new Set(fields.map(m => m[1])).size) throw new Error('Cooperation field list drift');
for (const [, name, required, limit] of fields) {
  const policy = cooperationFields[name];
  if (!policy || Boolean(policy.required) !== (required === '是') || policy.max !== Number(limit)) {
    throw new Error('Cooperation input contract differs: ' + name);
  }
}
const bytes = Number(doc.match(/^\| body 上限 \| (\d+) KiB/m)?.[1]) * 1024;
if (bytes !== COOPERATION_BODY_BYTES) throw new Error('Cooperation request size drift');
console.log('Verified %d fields and body size', fields.length);

// 8321: until collaborator and cost grants exist, no private data is eligible for customer messages.
const { isPublicChatMessage, outgoingEnvelope } = await import('../apps/server/dist/channels/chat/inbox-privacy.js');
const publicFields = ['attachments', 'content', 'evidenceDraftId', 'quoteVersionId', 'quotedSourceMessageId', 'useQuoteAttachments'];
const fileFields = ['contentBase64', 'dataBase64', 'filename', 'mimeType'];
function verifyShape(schema, allowed) {
  if (Object.keys(schema.shape).sort().join() !== allowed.join() ||
      schema.safeParse({ ...(schema.shape.filename ? { filename: 'file' } : {}), internalCost: 1 }).success) {
    throw new Error('Inbox outbound contract drift');
  }
}
verifyShape(outgoingEnvelope, publicFields);
verifyShape(outgoingEnvelope.shape.attachments.unwrap().element, fileFields);
for (const visibility of [true, false, null, undefined, 'false', 0]) {
  if (isPublicChatMessage({ private: visibility }) !== (visibility === false)) {
    throw new Error('Inbox visibility contract drift');
  }
}

const serverSource = (path) => readFileSync(new URL('../apps/server/src/' + path + '.ts', import.meta.url), 'utf8');
const chatSource = (name) => serverSource('channels/chat/' + name);
const client = chatSource('chatwoot-client');
const quote = serverSource('purchases/purchase-quote.service');
if (!client.includes('.filter(isPublicChatMessage)') ||
    !client.includes('return isPublicChatMessage(row) ? row : null') ||
    !chatSource('chat-hooks.service').includes('message && !isPublicChatMessage(message)') ||
    !chatSource('chat-command.service').includes('outgoingEnvelope.safeParse(raw)') ||
    !chatSource('chat-query.service').includes('listManualNotes(tenant.workspaceId, conversationId, tenant.userId)') ||
    !/FROM channels\.chat_manual_notes\s+WHERE workspace_id = \$1 AND conversation_id = \$2 AND actor_user_id = \$3/.test(chatSource('chat-read.repository')) ||
    !quote.includes('priceSchema.safeParse(raw).success') ||
    !quote.includes('priceTerms: hasValidPriceTerms(q.priceTerms) ? q.priceTerms : {}') ||
    !quote.includes("Pick<StructuredPriceTerms, 'unitPrice' | 'totalPrice'>") ||
    !quote.includes("Pick<StructuredQuantityTerms, 'min' | 'max' | 'unit'>") ||
    !quote.includes('const renderedSummary = canonicalSummary;')) {
  throw new Error('Inbox privacy boundary changed. Review reads, quote rendering and outbound fields.');
}
console.log('Verified inbox visibility and outbound fields');
