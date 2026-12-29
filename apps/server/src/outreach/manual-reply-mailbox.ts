import { ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { communicationEnabled, type Actor } from '../communication/communication-client.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { bindMailbox, readMailboxBinding, requireBoundMailbox, type MailboxBinding } from './mailbox-binding.js';
import { requireMailboxRead, type MailboxReader } from './mailbox-content.js';
import { singleAddress } from './manual-reply-headers.js';
import type { State, Tx } from './manual-reply.types.js';
import { OUTREACH_PII_PURPOSE, type StoredMailboxCredentials } from './outreach-pii.constants.js';

// A failed MIME fetch does not authorize a cached draft, receipt or even a
// diagnosis of the message. Locate the mailbox independently of the snapshot.
export async function requireManualReplyOrigin(
  tx: Tx, workspaceId: string, replyId: string, reader: MailboxReader | undefined,
) {
  const reply = await tx.outreachReply.findFirst({
    where: { workspaceId, id: replyId },
    select: {
      sourceMailbox: true,
      followupMessage: { select: {
        id: true, threadId: true, direction: true, mailboxId: true, mailboxScope: true,
        thread: { select: { mailboxId: true, mailboxScope: true } },
      } },
    },
  });
  if (!reply) throw new NotFoundException();
  const message = reply.followupMessage;
  // A manually recorded reply has no origin mailbox and cannot own a draft.
  if (reply.sourceMailbox === null && reader && !('binding' in reader) &&
      (!message || (!message.mailboxId && message.mailboxScope === 'manual'))) return null;
  if (!message?.mailboxId || message.direction !== 'inbound' ||
      message.mailboxScope !== 'mailbox:' + message.mailboxId) throw new NotFoundException();
  if (message.threadId && (message.thread?.mailboxId !== message.mailboxId ||
      message.thread?.mailboxScope !== message.mailboxScope)) throw new NotFoundException();
  const mailbox = await requireMailboxRead(tx, workspaceId, message.mailboxId, reader).catch((error: unknown) => {
    if (error instanceof HttpException && [403, 404, 409].includes(error.getStatus())) throw new NotFoundException();
    throw error;
  });
  const from = singleAddress(mailbox.address);
  if (!from || (reply.sourceMailbox !== null && singleAddress(reply.sourceMailbox) !== from))
    throw new NotFoundException();
  return { messageId: message.id, threadId: message.threadId, mailboxId: mailbox.id, from };
}

type LockedBox = {
  displayName: string;
  cipher: string | null;
  authMode: string;
  expiresAt: Date | null;
};

function unavailable(): never {
  throw new ConflictException({ error: { code: 'MAILBOX_UNAVAILABLE' } });
}

// The isolated queue has no formal batch binding. Keep its confirmation in
// the encrypted attempt, never in the view, public envelope or approval digest.
type LabAttempt = NonNullable<State['attempt']> & {
  mailboxBinding?: Omit<MailboxBinding, 'mailboxBoundAt'> & { mailboxBoundAt: string };
};

export async function bindLabMailbox(tx: Tx, actor: Actor, s: State) {
  const attempt: LabAttempt | undefined = s.attempt;
  if (!attempt || attempt.owner !== actor.userId || attempt.phase !== 'issued') unavailable();
  const binding = await bindMailbox(tx, actor, s.source.mailboxId, new Date());
  attempt.mailboxBinding = { ...binding, workspaceId: actor.workspaceId, mailboxBoundAt: binding.mailboxBoundAt.toISOString() };
}

export async function requireLabMailbox(tx: Tx, actor: Actor, s: State) {
  const attempt: LabAttempt | undefined = s.attempt;
  const stored = attempt?.mailboxBinding;
  if (!stored || stored.mailboxId !== s.source.mailboxId || stored.mailboxUserId !== actor.userId ||
      stored.mailboxUserId !== attempt?.owner || typeof stored.mailboxBoundAt !== 'string') unavailable();
  const binding = readMailboxBinding({ ...stored, mailboxBoundAt: new Date(stored.mailboxBoundAt) });
  if (!binding) unavailable();
  await requireBoundMailbox(tx, actor.workspaceId, binding);
  return binding;
}

function validBundle(crypto: PiiCryptoService, ws: string, box: LockedBox, source: State['source']): boolean {
  if (!box.cipher) return false;
  try {
    const raw = crypto.decryptSecret(ws, box.cipher, OUTREACH_PII_PURPOSE.MAILBOX_CREDENTIALS);
    const entry: StoredMailboxCredentials & { synthetic?: boolean; mailboxId?: string } = JSON.parse(raw);
    if (entry.synthetic !== true || entry.mailboxId !== source.mailboxId ||
        entry.username !== source.from || entry.authMode !== box.authMode) return false;
    if (entry.authMode === 'password') return typeof entry.password === 'string' && !!entry.password.trim();
    if (entry.authMode !== 'oauth_google' && entry.authMode !== 'oauth_m365') return false;
    // The regular OAuth service refreshes within two minutes. This lab never refreshes.
    return typeof entry.accessToken === 'string' && !!entry.accessToken.trim() &&
      box.expiresAt instanceof Date && box.expiresAt.getTime() > Date.now() + 120_000 &&
      entry.expiresAt === box.expiresAt.toISOString();
  } catch {
    return false;
  }
}

/** Only for the isolated one-message dispatch. Keep all credentials inside this transaction. */
export async function lockedManualMailbox(
  tx: Tx, crypto: PiiCryptoService, ws: string, s: State,
): Promise<{ displayName: string }> {
  if (!communicationEnabled('reply', ws) || process.env.COMMUNICATION_MAIL_LAB !== '1') unavailable();
  const { mailboxId, from } = s.source;
  const envelope = s.attempt?.envelope;
  if (envelope?.workspaceId !== ws || envelope.mailboxId !== mailboxId || envelope.from !== from ||
      singleAddress(from) !== from) unavailable();
  const domain = from.split('@')[1];

  const [gate] = await tx.$queryRaw<{ db: string; role: string; ws: string }[]>`
    SELECT current_database()::text AS db, current_user::text AS role,
           current_setting('app.current_workspace_id', true) AS ws
    WHERE inet_server_addr() IS NULL AND current_setting('listen_addresses')=''
      AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user AND NOT rolsuper AND NOT rolbypassrls)`;
  if (!gate || !/^main_[0-9]+_scratch$/.test(gate.db) || gate.role !== 'gain_saas_app' || gate.ws !== ws) unavailable();

  const boxes = await tx.$queryRaw<LockedBox[]>`
    SELECT m.display_name AS "displayName", m.credentials_ciphertext AS cipher,
           m.auth_mode AS "authMode", m.oauth_token_expires_at AS "expiresAt"
    FROM public.outreach_mailbox m
    JOIN public.outreach_domain d ON d.workspace_id=m.workspace_id AND d.id=m.domain_id
    WHERE m.workspace_id=${ws}::uuid AND m.id=${mailboxId}::uuid AND lower(m.address)=${from}
      AND m.state='ACTIVE' AND m.health_state='CLOSED' AND m.smtp_host='smtp.invalid'
      AND lower(d.domain)=${domain} AND d.state='ACTIVE' AND d.health_state='CLOSED'
    FOR SHARE OF m,d`;
  if (boxes.length !== 1 || /[\p{Cc}\u2028\u2029]/u.test(boxes[0].displayName)) unavailable();

  const breakers = await tx.$queryRaw<{ state: string }[]>`
    SELECT state FROM public.outreach_breaker
    WHERE workspace_id=${ws}::uuid AND (scope='workspace'
      OR (scope='mailbox' AND lower(scope_ref)=${from})
      OR (scope='domain' AND lower(scope_ref)=${domain}))
    FOR SHARE`;
  // HALF_OPEN allows at least one message per batch (OUTREACH_HALF_OPEN_BATCH_LIMIT).
  if (breakers.some(b => b.state !== 'CLOSED' && b.state !== 'HALF_OPEN')) unavailable();
  if (!validBundle(crypto, ws, boxes[0], s.source)) unavailable();
  return { displayName: boxes[0].displayName };
}
