import type { Prisma } from '@prisma/client';
import type { Source, Envelope } from '../outreach/manual-reply.types.js';
import { singleAddress } from '../outreach/manual-reply-headers.js';
import { hashDraftField } from '../outreach/outreach-content.js';
import { OUTREACH_PII_PURPOSE as purpose } from '../outreach/outreach-pii.constants.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { computeAllPiiBlindIndexes, computePiiBlindIndex } from '../shared/pii-crypto.js';

type Binding = {
  parentKey: string; oldId: string; oldKeys: string[]; archiveKey: string | null; claim: string;
  address: string; oldAddress: string; newAddress: string; replyAddress: string | null;
  recipient: string; oldRecipient: string; draftRecipient: string; oldDraftRecipient: string;
  replyRecipient: string | null; subjectHash: string; bodyHash: string;
};

function requireMatch(value: unknown): asserts value {
  if (!value) throw new Error('MANUAL_REPLY_ARCHIVE_MISMATCH');
}

// Isolated lab path: retains strict scratch-database and stub env guards.
export async function manualReplyLink(
  tx: Prisma.TransactionClient, crypto: PiiCryptoService, source: Omit<Source, 'text'>, envelope: Envelope,
) {
  const { workspaceId } = envelope;
  const env = process.env;
  requireMatch(env.NODE_ENV === 'test' && env.COMMUNICATION_MODE === 'stub' && env.COMMUNICATION_MAIL_LAB === '1' &&
    workspaceId && env.OUTREACH_MANUAL_REPLY_WORKSPACES?.split(',').some(id => id.trim() === workspaceId));
  const [gate] = await tx.$queryRaw<{ db: string; role: string; ws: string }[]>`
    SELECT current_database()::text AS db, current_user::text AS role,
      current_setting('app.current_workspace_id', true) AS ws`;
  requireMatch(gate && /^main_[0-9]+_scratch$/.test(gate.db) && gate.role === 'gain_saas_app' && gate.ws === workspaceId);
  return validateManualReplyLink(tx, crypto, source, envelope);
}

// Trusted formal path: verifies workspace RLS context and all persisted parent/thread/mailbox/recipient/hash bindings.
export async function formalManualReplyLink(
  tx: Prisma.TransactionClient, crypto: PiiCryptoService, source: Omit<Source, 'text'>, envelope: Envelope,
) {
  const { workspaceId } = envelope;
  const [gate] = await tx.$queryRaw<{ ws: string }[]>`
    SELECT current_setting('app.current_workspace_id', true) AS ws`;
  requireMatch(gate && workspaceId && gate.ws === workspaceId);
  return validateManualReplyLink(tx, crypto, source, envelope);
}

// The caller retains the live IMAP proof with retainedDetailed / retainedForService in this same transaction.
// Recheck the persisted bindings here, including the newly inserted attempt.
async function validateManualReplyLink(
  tx: Prisma.TransactionClient, crypto: PiiCryptoService, source: Omit<Source, 'text'>, envelope: Envelope,
) {
  const { workspaceId, mailboxId, threadId, sendId, from, to, messageId, references, inReplyTo } = envelope;
  requireMatch(mailboxId === source.mailboxId && threadId === source.threadId && sendId !== source.sendId &&
    from === source.from && to === source.to && from !== to && singleAddress(from) === from && singleAddress(to) === to &&
    /^<[^<>@\s\p{Cc}]+@[^<>@\s\p{Cc}]+>$/u.test(messageId) && messageId.length <= 258 &&
    inReplyTo === '<' + source.parentMessageId + '>' && references.length > 0 && references.length <= 20 &&
    references.at(-1) === inReplyTo && !references.includes(messageId) &&
    references.length === source.references.length && source.references.every((id, i) =>
      singleAddress(id) && references[i] === '<' + id + '>'));
  const bareId = messageId.slice(1, -1);
  const mailboxScope = 'mailbox:' + mailboxId;
  const rows = await tx.$queryRaw<Binding[]>`
    SELECT prior.message_key AS "archiveKey", m.message_key AS "parentKey", m.reference_keys AS "oldKeys", t.claim_state AS claim,
      b.address, r.source_mailbox AS "replyAddress", r.recipient_email AS "replyRecipient",
      s.message_id AS "oldId", s.mailbox_address AS "oldAddress", s.recipient_email AS "oldRecipient",
      d.recipient_email AS "oldDraftRecipient", n.mailbox_address AS "newAddress",
      n.recipient_email AS recipient, a.recipient_email AS "draftRecipient",
      n.subject_hash AS "subjectHash", n.body_hash AS "bodyHash"
    FROM followup_message m
    JOIN followup_thread t ON t.workspace_id=m.workspace_id AND t.id=m.thread_id
      AND t.mailbox_id=m.mailbox_id AND t.mailbox_scope=m.mailbox_scope
    JOIN outreach_mailbox b ON b.workspace_id=m.workspace_id AND b.id=m.mailbox_id AND b.state='ACTIVE'
    JOIN outreach_reply r ON r.workspace_id=m.workspace_id AND r.id=m.reply_id
    JOIN outreach_send s ON s.workspace_id=m.workspace_id AND s.id=${source.sendId}::uuid
    JOIN outreach_draft d ON d.workspace_id=s.workspace_id AND d.batch_id=s.batch_id AND d.id=s.draft_id
    JOIN outreach_send n ON n.workspace_id=m.workspace_id AND n.id=${sendId}::uuid
    JOIN outreach_draft a ON a.workspace_id=n.workspace_id AND a.batch_id=n.batch_id AND a.id=n.draft_id
    LEFT JOIN followup_message prior ON prior.workspace_id=s.workspace_id AND prior.send_id=s.id
    WHERE (prior.id IS NULL OR (prior.direction='outbound' AND prior.thread_id=m.thread_id
      AND prior.mailbox_id=m.mailbox_id AND prior.mailbox_scope=m.mailbox_scope
      AND prior.erased_at IS NULL AND prior.erasure_hold_at IS NULL
      AND (prior.retention_until IS NULL OR prior.retention_until > clock_timestamp())))
      AND m.workspace_id=${workspaceId}::uuid AND m.id=${source.messageId}::uuid AND m.direction='inbound'
      AND m.thread_id=${threadId}::uuid AND m.mailbox_id=${mailboxId}::uuid AND m.mailbox_scope=${mailboxScope}
      AND m.uid IS NOT NULL AND m.uid_validity IS NOT NULL AND m.folder_key IS NOT NULL
      AND m.erased_at IS NULL AND m.erasure_hold_at IS NULL
      AND (m.retention_until IS NULL OR m.retention_until > clock_timestamp())
      AND r.id=${source.replyId}::uuid AND r.kind='REPLY' AND r.command_id IS NULL AND r.bounce_type IS NULL
      AND r.classification IN ('POSITIVE','NEUTRAL','UNKNOWN') AND r.contact_ref=${source.contactRef}::uuid
      AND d.id=${source.draftId}::uuid AND d.contact_ref=r.contact_ref AND a.contact_ref=r.contact_ref AND a.id<>d.id
      AND d.contact_point_id IS NOT DISTINCT FROM ${source.contactPointId}::uuid
      AND d.country_code IS NOT DISTINCT FROM ${source.countryCode}::text
      AND (s.delivery_state IN ('ACCEPTED','UNCONFIRMED') OR (s.delivery_state IS NULL AND s.status='SENT'))
      AND n.message_id=${bareId} AND NOT EXISTS (
        SELECT 1 FROM outreach_send other WHERE other.workspace_id=n.workspace_id
          AND other.message_id=n.message_id AND other.id<>n.id)
    FOR UPDATE OF n FOR SHARE OF m,b,r,s,d,a`;
  const row = rows[0];
  requireMatch(rows.length === 1 && ['linked', 'legacy_matched'].includes(row.claim));
  const keys = (direction: string, id: string) => computeAllPiiBlindIndexes(
    crypto.requireKeyring(), workspaceId, direction + ':' + id, 'followup.message_id',
  );
  const recipient = (stored: string, field: string) => singleAddress(crypto.decryptField(workspaceId, stored, field)) === to;
  requireMatch(keys('inbound', source.parentMessageId).includes(row.parentKey) && row.oldId &&
    keys('outbound', row.oldId).some(key => row.oldKeys.includes(key)) &&
    (row.archiveKey === null ? row.claim === 'legacy_matched' : keys('outbound', row.oldId).includes(row.archiveKey)) &&
    source.references.slice(0, -1).every(id => keys('outbound', id).some(key => row.oldKeys.includes(key))) &&
    [row.address, row.oldAddress, row.newAddress, row.replyAddress ?? from].every(value => singleAddress(value) === from) &&
    recipient(row.recipient, purpose.SEND_RECIPIENT_EMAIL) && recipient(row.oldRecipient, purpose.SEND_RECIPIENT_EMAIL) &&
    recipient(row.draftRecipient, purpose.DRAFT_RECIPIENT_EMAIL) && recipient(row.oldDraftRecipient, purpose.DRAFT_RECIPIENT_EMAIL) &&
    (row.replyRecipient === null || recipient(row.replyRecipient, purpose.REPLY_RECIPIENT_EMAIL)) &&
    row.subjectHash === hashDraftField(envelope.subject) && row.bodyHash === hashDraftField(envelope.body));

  const outboundKey = (id: string) => computePiiBlindIndex(
    crypto.requireKeyring(), workspaceId, 'outbound:' + id, 'followup.message_id',
  );
  const messageKeys = keys('outbound', bareId);
  const referenceKeys = source.references.map(id => keys(id === source.parentMessageId ? 'inbound' : 'outbound', id));
  const matches = await tx.followupMessage.findMany({
    where: { workspaceId, OR: [{ sendId }, { direction: 'outbound', messageKey: { in: messageKeys } }] },
    select: { id: true, sendId: true, threadId: true, mailboxId: true, mailboxScope: true, direction: true,
      messageKey: true, inReplyToKey: true, referenceKeys: true, erasedAt: true, erasureHoldAt: true, retentionUntil: true,
      subjects: { where: { workspaceId, role: 'recipient', subjectKind: 'address' }, select: { subjectId: true } } },
  });
  if (matches.length) {
    const old = matches[0];
    const addresses = computeAllPiiBlindIndexes(crypto.requireKeyring(), workspaceId, to, 'followup.participant_email');
    requireMatch(matches.length === 1 && old.sendId === sendId && old.threadId === threadId && old.mailboxId === mailboxId &&
      old.mailboxScope === mailboxScope && old.direction === 'outbound' && !old.erasedAt && !old.erasureHoldAt &&
      (!old.retentionUntil || old.retentionUntil.getTime() > Date.now()) && messageKeys.includes(old.messageKey) &&
      old.inReplyToKey === row.parentKey && old.referenceKeys.length === referenceKeys.length &&
      referenceKeys.every((values, i) => values.includes(old.referenceKeys[i])) &&
      old.subjects.length && old.subjects.every(s => addresses.includes(s.subjectId)));
    return { existing: old.id };
  }
  return { data: { workspaceId, threadId, direction: 'outbound', mailboxId, mailboxScope, sendId,
    messageKey: outboundKey(bareId), inReplyToKey: row.parentKey,
    referenceKeys: source.references.map(id => id === source.parentMessageId ? row.parentKey : outboundKey(id)) } };
}
