import {
  classifyReplyIntent, headerValues, htmlReplyToText, isPlainDeliveryNotice, parseArf,
  parseDsn, replyComplianceKind, type ParsedEmail,
} from './outreach-email-ingest.js';

// 只接受可无歧义拆分的单地址。不能从列表、组或展示名称里搜索第一个地址。
export function singleAddress(value: string): string | null {
  const address = value.trim();
  if (address.length > 254 || !/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9.-]+$/i.test(address)) return null;
  const [local, domain] = address.split('@');
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..') ||
      !domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null;
  return address.toLowerCase();
}

export function mailbox(value: string) {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 998) return null;
  const named = /^(?:"(?:[^"\\\r\n]|\\.)*"|[^"<>@,;:()\\]*)\s*<([^<>]+)>$/.exec(trimmed);
  return singleAddress(named?.[1] ?? trimmed);
}

function messageId(value: string) {
  const match = /^<([^<>\s]+)>$/.exec(value.trim());
  return match && singleAddress(match[1]) ? match[1] : null;
}

export type ManualReplyHeaders = {
  to: string;
  direct: string | null;
  candidates: string[];
  references: string[];
  parentMessageId: string;
  subject: string;
  text: string;
  requestedQuote?: true;
};

export function manualReplyHeadersDetailed(
  email: ParsedEmail,
): ManualReplyHeaders | { reason: string } {
  if (email.truncated) return { reason: 'PARENT_MESSAGE_MISSING' };
  if (isPlainDeliveryNotice(email) || parseDsn(email)) return { reason: 'BOUNCE' };
  if (parseArf(email)) return { reason: 'COMPLAINT' };
  const compliance = replyComplianceKind(email);
  if (compliance === 'COMPLAINT') return { reason: 'COMPLAINT' };
  if (compliance === 'UNSUBSCRIBE') return { reason: 'UNSUBSCRIBE' };
  const analysis = classifyReplyIntent(email);
  const intent = analysis.classification;
  if (intent === 'OUT_OF_OFFICE') return { reason: 'AUTO_REPLY' };
  if (intent === 'NEGATIVE' || intent === 'DELETION_REQUEST') return { reason: 'REFUSAL' };
  if (!['POSITIVE', 'NEUTRAL', 'UNKNOWN'].includes(intent)) return { reason: 'REPLY_KIND' };

  const fields = (name: string) => headerValues(email.headers, name);
  if (fields('message-id').length > 1) return { reason: 'PARENT_MESSAGE_MISSING' };
  if (['from', 'reply-to', 'sender'].some(name => fields(name).length > 1)) {
    return { reason: 'RECIPIENT_MISMATCH' };
  }
  if (['references', 'in-reply-to'].some(name => fields(name).length > 1)) {
    return { reason: 'REFERENCE_MISMATCH' };
  }
  if (['auto-submitted', 'x-autoreply', 'precedence'].some(name => fields(name).length > 1)) {
    return { reason: 'AUTO_REPLY' };
  }

  const parentMessageId = messageId(fields('message-id')[0] ?? '');
  if (!parentMessageId) return { reason: 'PARENT_MESSAGE_MISSING' };
  const to = mailbox(fields('from')[0] ?? '');
  if (!to || ['reply-to', 'sender'].some(name =>
    fields(name).some(value => mailbox(value) !== to))) return { reason: 'RECIPIENT_MISMATCH' };

  const direct = messageId(fields('in-reply-to')[0] ?? '');
  if (!direct && fields('in-reply-to').length) return { reason: 'REFERENCE_MISMATCH' };
  const refs: string[] = [];
  const rawRefs = fields('references')[0];
  if (rawRefs !== undefined) {
    const trimmedRefs = rawRefs.trim();
    if (!trimmedRefs) return { reason: 'REFERENCE_MISMATCH' };
    for (const value of trimmedRefs.split(/\s+/)) {
      const id = messageId(value);
      if (!id) return { reason: 'REFERENCE_MISMATCH' };
      refs.push(id);
    }
  }
  const candidates = [...new Set([...(direct ? [direct] : []), ...refs.slice(-40).reverse()])];
  if (!candidates.length) return { reason: 'PARENT_UNVERIFIABLE' };
  if (direct === parentMessageId || refs.includes(parentMessageId)) {
    return { reason: 'REFERENCE_MISMATCH' };
  }
  const references = [...new Set([...refs, ...(direct ? [direct] : []), parentMessageId])].slice(-20);
  while (Buffer.byteLength(references.map(id => '<' + id + '>').join(' ')) > 900) references.shift();
  const text = email.textBody.trim() || htmlReplyToText(email.htmlBody ?? '').trim();
  return { to, direct, candidates, references, parentMessageId, subject: email.subject ?? '', text,
    ...(analysis.intent === 'ASK_DATASHEET_QUOTE' ? { requestedQuote: true as const } : {}) };
}

export function manualReplyHeaders(email: ParsedEmail): ManualReplyHeaders | null {
  const result = manualReplyHeadersDetailed(email);
  return 'reason' in result ? null : result;
}
