import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Actor } from '../communication/communication-client.js';
import type { AppConfig } from '../config/configuration.js';
import { FollowupMailLinksService } from '../followup/mail-links.service.js';
import { AuditService } from '../shared/audit.service.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { requireBoundMailbox, type MailboxBinding } from './mailbox-binding.js';
import { lockedManualMailbox } from './manual-reply-mailbox.js';
import { ManualReplyQueue } from './manual-reply-queue.js';
import type { InboundArchive, ManualReplyStub, Outcome, State, Tx } from './manual-reply.types.js';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';
import { hashDraftField, hashJson, manualReplyFreezeDigest } from './outreach-content.js';
import { lockOutreachReplyStop } from './outreach-dispatch-lock.js';
import { ManualReplyStore } from './manual-reply.store.js';
import { singleAddress } from './manual-reply-headers.js';
import { OPS_ENGINE_WORKSPACE } from '../service/engine-token.signer.js';
import { OutreachFooterService } from './outreach-footer.service.js';
import type { OutreachGlobalSuppressionService } from './outreach-global-suppression.service.js';
import { evaluateVerifiedReplyJurisdiction } from './outreach-jurisdiction.js';
import { OUTREACH_PII_PURPOSE as purpose } from './outreach-pii.constants.js';
import { OutreachSendService } from './outreach-send.service.js';
import { buildMimeMessage } from './outreach-smtp.transport.js';
import { OutreachUnsubscribeService } from './outreach-unsubscribe.service.js';

function requireMatch(value: unknown): asserts value {
  if (!value) throw new ConflictException({ error: { code: 'MANUAL_REPLY_CONFLICT' } });
}

// A committed claim outlives the source's editable snapshot and action receipts.
// Keep only identifiers needed to settle this exact job, never message content.
function claimBinding(s: State) {
  requireMatch(s.approvalId && s.digest && s.attempt?.claimToken && s.attempt.owner);
  const { replyId, messageId, mailboxId, threadId, contactRef } = s.source;
  const { requestId, claimToken, owner, envelope } = s.attempt;
  return { replyId, messageId, mailboxId, threadId, contactRef, requestId, claimToken, owner,
    version: s.draft.version, approvalId: s.approvalId, digest: s.digest, sendId: envelope.sendId,
    outboundId: envelope.messageId.slice(1, -1) };
}
type Claim = ReturnType<typeof claimBinding>;
type Ticket = Claim & {
  batchId: string; draftId: string; authorizationId: string; jobId: string; archiveId: string;
  envelopeHash: string; fingerprint: string;
};
type AttemptRow = {
  batchId: string; draftId: string; jobId: string; authorizationId: string;
  state: string; jobState: string; leaseUntil: Date | null;
};

/** Only registered by the isolated module. No network transport, fallback mailbox or queue polling. */
export class ManualReplyDispatch {
  private readonly queue: ManualReplyQueue;
  private readonly links: FollowupMailLinksService;
  private readonly store: ManualReplyStore;
  private readonly footers: OutreachFooterService;
  private readonly unsubscribe: Pick<OutreachUnsubscribeService, 'issue'>;
  constructor(private readonly db: PrismaService, private readonly crypto: PiiCryptoService) {
    this.queue = new ManualReplyQueue(crypto);
    this.links = new FollowupMailLinksService(crypto);
    this.store = new ManualReplyStore(db, crypto);
    const audit = new AuditService(db);
    // No engine, process configuration, or suppression delivery adapter in the lab.
    // issue() needs only the active workspace transaction, audit and encryption.
    this.footers = new OutreachFooterService(db, audit, Object.freeze({}) as AppConfig);
    this.unsubscribe = new OutreachUnsubscribeService(db, audit,
      Object.freeze({}) as OutreachGlobalSuppressionService, crypto);
  }

  checkSession(a: Actor, historical = false) {
    return this.db.withWorkspace(a.workspaceId, tx => this.authorize(tx, a, historical), { requireTopLevel: true });
  }

  async authorize(tx: Tx, a: Actor, historical = false) {
    const { jti, exp } = a as Partial<TenantRequestContext>;
    if (a.role !== 'admin' || !jti || !exp || exp * 1000 <= Date.now() ||
        process.env.NODE_ENV !== 'test' || process.env.COMMUNICATION_MODE !== 'stub' ||
        (!historical && process.env.COMMUNICATION_MAIL_LAB !== '1')) throw new ForbiddenException();
    await this.queue.scope(tx, a.workspaceId, historical);
    const [current] = await tx.$queryRaw<{ ok: boolean; expiresAt: Date }[]>`
      SELECT true AS ok, s.expires_at AS "expiresAt" FROM public.session s JOIN public.users u ON u.id::text=s.subject_id
      JOIN public.membership m ON m.user_id=u.id AND m.workspace_id=s.workspace_id
      JOIN public.workspace w ON w.id=m.workspace_id
      WHERE s.jti=${jti} AND s.workspace_id=${a.workspaceId}::uuid AND s.realm='tenant'
        AND s.subject_type='user' AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
        AND m.user_id=${a.userId}::uuid AND m.status='active' AND m.role='admin'
        AND u.status='active' AND w.status='ACTIVE' AND inet_server_addr() IS NULL
        AND current_setting('listen_addresses')='' FOR SHARE OF s,m,u,w`;
    if (!current?.ok) throw new ForbiddenException();
    return Math.min(exp * 1000, current.expiresAt.getTime());
  }

  private async checkDispatch(tx: Tx, a: Actor, s: State) {
    const m = s.attempt?.envelope;
    requireMatch(m && [m.from, m.to].every(address => singleAddress(address)?.endsWith('.invalid')) &&
      [m.messageId, m.inReplyTo, ...m.references].every(value =>
        value.startsWith('<') && value.endsWith('>') && singleAddress(value.slice(1, -1))?.endsWith('.invalid')));
    // The isolated batch has no experiment of its own. Check the original
    // campaign's assignment at every transition, including after enqueue.
    let send = s.source.sendId;
    let origin: { experiment: string | null; draft: string; company: string | null };
    const visited = new Set<string>();
    for (;;) {
      requireMatch(!visited.has(send));
      visited.add(send);
      const [batch] = await tx.$queryRaw<{
        experiment: string | null; purpose: string; reply: string | null; draft: string; company: string | null;
      }[]>`
        SELECT b.experiment_id AS experiment, b.purpose, b.manual_reply_id AS reply, n.draft_id AS draft,
               d.company_name AS company
        FROM public.outreach_send n
        JOIN public.outreach_batch b ON b.workspace_id=n.workspace_id AND b.id=n.batch_id
        JOIN public.outreach_draft d ON d.workspace_id=n.workspace_id AND d.id=n.draft_id AND d.batch_id=b.id
        WHERE n.workspace_id=${a.workspaceId}::uuid AND n.id=${send}::uuid
          AND d.contact_ref=${s.source.contactRef}::uuid FOR SHARE OF n,b,d`;
      requireMatch(batch && (visited.size > 1 || batch.draft === s.source.draftId));
      if (batch.purpose === 'ORDINARY') {
        origin = batch;
        break;
      }
      requireMatch(batch.purpose === 'MANUAL_REPLY' && batch.reply);
      const [parent] = await tx.$queryRaw<{ source: string }[]>`
        SELECT r.source_send_id AS source FROM public.outreach_manual_reply r
        JOIN public.followup_message m ON m.workspace_id=r.workspace_id AND m.id=r.message_id
        WHERE r.workspace_id=${a.workspaceId}::uuid AND r.reply_id=${batch.reply}::uuid
          AND r.thread_id=${s.source.threadId}::uuid AND r.mailbox_id=${s.source.mailboxId}::uuid
          AND m.thread_id=r.thread_id AND m.mailbox_id=r.mailbox_id AND m.reply_id=r.reply_id
          AND m.erased_at IS NULL AND m.erasure_hold_at IS NULL
          AND (m.retention_until IS NULL OR m.retention_until>clock_timestamp()) FOR SHARE OF r,m`;
      requireMatch(parent);
      send = parent.source;
    }
    const { experiment: experimentId, company, draft } = origin;
    const { contactRef, countryCode, to } = s.source;
    // Local-only links never enter the suppression queue. Resolve only prior
    // outbound recipients indexed for this address, including previous keys.
    // Lock matching tokens before filtering used_at so an in-flight click
    // under a different contact's advisory lock cannot slip past this read.
    const keys = this.links.addressKeys(a.workspaceId, to);
    const used = await tx.$queryRaw<{ recipient: string | null }[]>`
      WITH candidates AS MATERIALIZED (
        SELECT t.recipient_email, t.used_at FROM public.outreach_unsubscribe_token t
        JOIN public.outreach_send n ON n.workspace_id=t.workspace_id AND n.unsubscribe_token_id=t.id
        JOIN public.followup_message m ON m.workspace_id=n.workspace_id AND m.send_id=n.id
        WHERE t.workspace_id=${a.workspaceId}::uuid AND t.local_only
          AND t.contact_ref<>${contactRef}::uuid AND m.direction='outbound'
          AND EXISTS (SELECT 1 FROM public.followup_message_subject p
            WHERE p.workspace_id=m.workspace_id AND p.message_id=m.id AND p.subject_kind='address'
              AND p.role='recipient' AND p.subject_id=ANY(${keys}::text[]))
        FOR SHARE OF t
      ) SELECT c.recipient_email AS recipient FROM candidates c WHERE c.used_at IS NOT NULL`;
    for (const token of used) {
      let recipient: string | null;
      try {
        recipient = token.recipient && singleAddress(this.crypto.decryptField(
          a.workspaceId, token.recipient, purpose.UNSUBSCRIBE_RECIPIENT_EMAIL,
        ));
      } catch { recipient = null; }
      if (!recipient || recipient === to) throw new ConflictException({ error: { code: 'UNSUBSCRIBE' } });
    }
    if (experimentId) {
      const [experiment] = await tx.$queryRaw<{ state: string }[]>`
        SELECT state FROM public.outreach_experiment WHERE workspace_id=${a.workspaceId}::uuid
          AND id=${experimentId}::uuid FOR SHARE`;
      if (!experiment || (experiment.state === 'RUNNING' && await tx.outreachExperimentAssignment.findFirst({
        where: { workspaceId: a.workspaceId, experimentId, subjectType: 'contact',
          subjectRef: contactRef, arm: 'holdout' }, select: { id: true },
      }))) throw new ConflictException({ error: { code: 'BLOCKED_EXPERIMENT' } });
    }
    if (await this.store.dispatchHeld(tx, a.workspaceId, s.source, company)) {
      throw new ConflictException({ error: { code: 'DNC_HELD' } });
    }
    const consent = await tx.outreachConsent.findFirst({
      where: { workspaceId: a.workspaceId, contactRef, channel: 'email' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { status: true },
    });
    const config = await this.footers.resolveForDrafts(a, [{ id: draft, recipientEmail: to, countryCode }]);
    // Provenance follows the original delivery. Neither its marketing purpose
    // nor a positive stub proof establishes marketing consent for a new reply.
    const decision = evaluateVerifiedReplyJurisdiction(s.source, {
      companyName: company, consentStatus: consent?.status ?? 'MISSING',
      usPostalAddress: config.usPostalAddress, frSourceNotice: config.frSourceNoticeTemplate,
      contactProvenanceSource: config.provenanceByDraftId.get(draft),
    });
    if (!decision.allowed) throw new ConflictException({ error: { code: decision.code } });
    return decision.footerLines;
  }

  async issue(tx: Tx, a: Actor, s: State) {
    OutreachSendService.assertManualPermit(a.workspaceId, s);
    await this.checkDispatch(tx, a, s);
    await lockedManualMailbox(tx, this.crypto, a.workspaceId, s);
    await this.queue.issue(tx, a, s);
  }

  async enqueue(tx: Tx, a: Actor, s: State) {
    OutreachSendService.assertManualPermit(a.workspaceId, s);
    await this.checkDispatch(tx, a, s);
    await lockedManualMailbox(tx, this.crypto, a.workspaceId, s);
    await this.queue.enqueue(tx, a, s);
  }

  async expire(tx: Tx, ws: string, s: State) {
    requireMatch(s.attempt && s.approvalId && s.status === 'UNCONFIRMED' &&
      (s.attempt.phase === 'issued' || s.attempt.phase === 'queued') &&
      Number.isSafeInteger(s.expires) && s.expires <= Date.now() && s.attempt.envelope.workspaceId === ws);
    const [batch] = await tx.$queryRaw<{ id: string; auth: string; draftId: string }[]>`
      SELECT b.id, b.authorization_id AS auth, b.manual_draft_id AS "draftId" FROM public.outreach_batch b
      JOIN public.campaign_execution_authorization x ON x.workspace_id=b.workspace_id AND x.id=b.authorization_id
        AND x.purpose=b.purpose AND x.campaign_id=b.id AND x.revision_id=b.id AND x.plan_hash=b.content_hash
      JOIN public.outreach_batch_approval p ON p.workspace_id=b.workspace_id AND p.batch_id=b.id
        AND p.purpose=b.purpose AND p.id=b.manual_approval_id AND p.content_hash=b.content_hash
      WHERE b.workspace_id=${ws}::uuid AND b.purpose='MANUAL_REPLY' AND b.manual_reply_id=${s.source.replyId}::uuid
        AND b.manual_request_id=${s.attempt.requestId}::uuid AND b.manual_approval_id=${s.approvalId}::uuid
        AND b.manual_send_id=${s.attempt.envelope.sendId}::uuid AND b.manual_version=${s.draft.version}
        AND b.content_hash=${s.digest} AND b.status::text=${s.attempt.phase === 'queued' ? 'QUEUED' : 'APPROVED'}
        AND x.state='ISSUED' AND x.revoked_at IS NULL AND x.uses=0 AND x.max_uses=1 AND p.state='APPROVED'
        AND ((b.worker_lease_token IS NULL AND b.worker_lease_until IS NULL) OR b.worker_lease_until<=clock_timestamp())
        AND ((b.send_lock_token IS NULL AND b.send_locked_until IS NULL) OR b.send_locked_until<=clock_timestamp())
      FOR UPDATE OF b,x,p`;
    requireMatch(batch);
    const cancelled = await tx.outreachSendJob.updateMany({
      where: { workspaceId: ws, batchId: batch.id, draftId: batch.draftId, approvalId: s.approvalId,
        state: 'PENDING', attempts: 0, claimToken: null, claimedAt: null },
      data: { state: 'CANCELLED' },
    });
    requireMatch(cancelled.count === (s.attempt.phase === 'queued' ? 1 : 0));
    const auth = await tx.campaignExecutionAuthorization.updateMany({
      where: { workspaceId: ws, id: batch.auth, state: 'ISSUED', revokedAt: null, uses: 0, maxUses: 1 },
      data: { state: 'EXPIRED' },
    });
    requireMatch(auth.count === 1);
    await tx.outreachBatch.update({ where: { workspaceId: ws, id: batch.id }, data: { status: 'EXPIRED' } });
    await tx.outreachBatchApproval.update({
      where: { workspaceId: ws, id: s.approvalId, batchId: batch.id, state: 'APPROVED' }, data: { state: 'EXPIRED' },
    });
  }

  async reserve(tx: Tx, a: Actor, s: State, stub: ManualReplyStub, fingerprint: string,
    readStore = this.store, binding?: MailboxBinding) {
    const ws = a.workspaceId;
    OutreachSendService.assertManualPermit(ws, s);
    const lines = await this.checkDispatch(tx, a, s);
    const box = await lockedManualMailbox(tx, this.crypto, ws, s);
    const { batchId, draftId, jobId, approvalId, authorizationId } = await this.queue.claim(tx, a, s);
    requireMatch(jobId && approvalId === s.approvalId && s.attempt?.claimToken);
    const { claimToken } = s.attempt;
    const m = structuredClone(s.attempt.envelope);
    const consumed = await tx.campaignExecutionAuthorization.updateMany({
      where: { workspaceId: ws, id: authorizationId, state: 'ISSUED', revokedAt: null, uses: 0,
        maxUses: 1, expiresAt: { gt: new Date() } },
      data: { state: 'CONSUMED', uses: 1 },
    });
    requireMatch(consumed.count === 1);
    const unsubscribe = await this.unsubscribe.issue(a, s.source.contactRef, m.to, true);
    const url = 'https://unsubscribe.invalid/api/public/outreach/unsubscribe?token=' + encodeURIComponent(unsubscribe.token);
    await tx.outreachSend.create({ data: {
      id: m.sendId, workspaceId: ws, batchId, draftId, approvalId, authorizationId, authorizationUse: 1,
      unsubscribeTokenId: unsubscribe.tokenId,
      mailboxAddress: m.from, recipientEmail: this.crypto.encryptField(ws, m.to, purpose.SEND_RECIPIENT_EMAIL),
      messageId: m.messageId.slice(1, -1), subjectHash: hashDraftField(m.subject), bodyHash: hashDraftField(m.body),
      status: 'FAILED', deliveryState: 'UNCONFIRMED',
    } });
    const archiveId = await this.links.bindManualReply(tx, s.source, m);
    const mime = buildMimeMessage({
      fromAddress: m.from, fromName: box.displayName, to: m.to, subject: m.subject,
      body: [m.body, '', '---', ...lines, 'Désinscription / Abmelden / Unsubscribe: ' + url].join('\r\n'),
      messageId: m.messageId.slice(1, -1), date: new Date(),
      headers: { 'In-Reply-To': m.inReplyTo, References: m.references.join(' '),
        'List-Unsubscribe': '<' + url + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    });
    await this.authorize(tx, a);
    OutreachSendService.assertManualPermit(ws, s);
    // Only the owner of the committed claim receives this one-use capability.
    // A rollback discards it. A process loss leaves an unconfirmed attempt.
    const owner = { ...a };
    const ticket = { ...claimBinding(s), batchId, draftId, authorizationId, jobId, archiveId,
      envelopeHash: hashJson(m), fingerprint };
    let used = false;
    return async (): Promise<void> => {
      requireMatch(!used);
      used = true;
      let outcome: Outcome = 'NOT_SENT';
      // A newly committed stop, expired lease or lost session precludes handoff.
      // The transaction must end before calling even the in-memory transport.
      const deadline = await readStore.run(owner, ticket.replyId, async (last, current, retainedUntil) => {
        const sessionUntil = await this.authorize(last, owner);
        if (binding) await requireBoundMailbox(last, ws, binding);
        requireMatch(current?.attempt?.phase === 'reserved' && current.attempt.claimToken === claimToken &&
          current.attempt.owner === owner.userId && current.attempt.requestId === ticket.requestId &&
          current.approvalId === ticket.approvalId && current.digest === ticket.digest &&
          hashJson(current.attempt.envelope) === ticket.envelopeHash);
        OutreachSendService.assertManualPermit(ws, current);
        if (await this.store.clearReason(last, ws, current.source)) return 0;
        const latest = await this.checkDispatch(last, owner, current);
        const mailbox = await lockedManualMailbox(last, this.crypto, ws, current);
        requireMatch(mailbox.displayName === box.displayName && hashJson(latest) === hashJson(lines));
        const claim = await this.attempt(last, ws, ticket);
        return claim.state === 'UNCONFIRMED'
          ? Math.min(claim.leaseUntil?.getTime() ?? 0, sessionUntil, retainedUntil, current.expires) : 0;
      }).catch(() => 0);
      if (stub.mode === 'stub' && process.env.COMMUNICATION_MAIL_LAB === '1' &&
          process.env.NODE_ENV === 'test' && process.env.COMMUNICATION_MODE === 'stub' &&
          process.env.OUTREACH_MANUAL_REPLY_WORKSPACES?.split(',').some(x => x.trim() === ws) &&
          deadline > Date.now()) {
        outcome = 'UNCONFIRMED';
        try {
          const response = await stub.handoff(structuredClone(m), Buffer.from(mime, 'utf8'));
          if (response === 'ACCEPTED' || response === 'NOT_SENT') outcome = response;
        } catch { /* A lost response must never trigger a second attempt. */ }
      }
      // An unavailable archive must deny the response only after accounting commits.
      if (!await this.settleCommitted(owner, ticket, outcome)) throw new NotFoundException();
    };
  }

  private async attempt(tx: Tx, ws: string, key: Claim | Ticket, reconciling = false) {
    const [row] = await tx.$queryRaw<AttemptRow[]>`
      SELECT n.batch_id AS "batchId", n.draft_id AS "draftId", n.delivery_state::text AS state,
             j.id AS "jobId", j.state::text AS "jobState", x.id AS "authorizationId",
             CASE WHEN b.worker_lease_until IS NOT NULL THEN
               LEAST(b.worker_lease_until, x.expires_at, p.expires_at, t.expires_at) END AS "leaseUntil"
      FROM public.outreach_send n JOIN public.outreach_batch b ON b.id=n.batch_id AND b.workspace_id=n.workspace_id
      JOIN public.campaign_execution_authorization x ON x.workspace_id=b.workspace_id
        AND x.id=b.authorization_id AND x.id=n.authorization_id AND x.purpose=b.purpose
        AND x.campaign_id=b.id AND x.revision_id=b.id AND x.plan_hash=b.content_hash
      JOIN public.outreach_batch_approval p ON p.workspace_id=b.workspace_id AND p.id=n.approval_id AND p.batch_id=b.id
        AND p.purpose=b.purpose AND p.id=b.manual_approval_id
      JOIN public.outreach_send_job j ON j.workspace_id=b.workspace_id AND j.batch_id=b.id
        AND j.draft_id=n.draft_id AND j.approval_id=p.id AND j.purpose=b.purpose
      LEFT JOIN public.outreach_unsubscribe_token t ON t.workspace_id=n.workspace_id AND t.id=n.unsubscribe_token_id
      WHERE n.workspace_id=${ws}::uuid AND n.id=${key.sendId}::uuid AND n.approval_id=${key.approvalId}::uuid
        AND n.message_id=${key.outboundId} AND b.purpose='MANUAL_REPLY' AND b.content_hash=${key.digest}
        AND b.manual_reply_id=${key.replyId}::uuid AND b.manual_request_id=${key.requestId}::uuid
        AND b.manual_send_id=n.id AND b.manual_draft_id=n.draft_id AND b.mailbox_id=${key.mailboxId}::uuid
        AND b.created_by=${key.owner} AND b.manual_version=${key.version} AND n.authorization_use=1
        AND j.state IN ('CLAIMED','DONE') AND j.attempts=1 AND x.state='CONSUMED' AND x.uses=1 AND x.max_uses=1 AND p.content_hash=b.content_hash
        AND (j.state='DONE' OR j.claim_token=${key.claimToken}::uuid)
        AND p.state='APPROVED' AND (${reconciling} OR
          (x.revoked_at IS NULL AND x.expires_at>clock_timestamp() AND p.expires_at>clock_timestamp()
           AND b.status='QUEUED' AND j.state='CLAIMED'
           AND b.worker_lease_token=j.claim_token AND b.worker_lease_until>clock_timestamp()
           AND ((b.send_lock_token IS NULL AND b.send_locked_until IS NULL) OR b.send_locked_until<=clock_timestamp())
           AND t.local_only AND t.contact_ref=${key.contactRef}::uuid
           AND t.used_at IS NULL AND t.expires_at>clock_timestamp()))
      FOR UPDATE OF n FOR SHARE OF b,x,p,j`;
    requireMatch(row && (row.state === 'UNCONFIRMED' || row.state === 'ACCEPTED'));
    if ('jobId' in key) requireMatch(row.batchId === key.batchId && row.draftId === key.draftId &&
      row.authorizationId === key.authorizationId && row.jobId === key.jobId);
    return row;
  }

  private async finish(tx: Tx, ws: string, key: Claim & { archiveId?: string }, row: AttemptRow, outcome: Outcome) {
    const accepted = outcome === 'ACCEPTED';
    const done = await tx.outreachSendJob.updateMany({
      where: { workspaceId: ws, id: row.jobId, batchId: row.batchId, draftId: row.draftId, approvalId: key.approvalId,
        ...(row.jobState === 'DONE' ? { state: 'DONE', claimToken: null } : { state: 'CLAIMED', claimToken: key.claimToken }),
        attempts: 1 },
      data: { state: 'DONE', claimToken: null, claimedAt: null },
    });
    requireMatch(done.count === 1);
    if (outcome === 'NOT_SENT') {
      // Erasure can already have detached or removed the archive. Preserve opaque tombstones.
      requireMatch(key.archiveId);
      await tx.followupMessage.deleteMany({
        where: { workspaceId: ws, id: key.archiveId, threadId: key.threadId, mailboxId: key.mailboxId,
          sendId: key.sendId, direction: 'outbound', erasedAt: null, erasureHoldAt: null },
      });
    }
    const updated = await tx.outreachSend.updateMany({
      where: { id: key.sendId, workspaceId: ws, deliveryState: 'UNCONFIRMED' },
      data: { deliveryState: outcome, status: accepted ? 'SENT' : 'FAILED', sentAt: accepted ? new Date() : null },
    });
    requireMatch(updated.count === 1);
    const draft = await tx.outreachDraft.updateMany({
      where: { id: row.draftId, workspaceId: ws, batchId: row.batchId },
      data: { status: accepted ? 'SENT' : 'FAILED' },
    });
    const batch = await tx.outreachBatch.updateMany({
      where: { id: row.batchId, workspaceId: ws }, data: { status: accepted ? 'SENT' : 'COMPLETED' },
    });
    requireMatch(draft.count === 1 && batch.count === 1);
    // An overdue or lost response is still evidence about this send. It does
    // not grant a new attempt or the right to release another worker's lease.
    await tx.outreachBatch.updateMany({
      where: { workspaceId: ws, id: row.batchId, workerLeaseToken: key.claimToken },
      data: { workerLeaseToken: null, workerLeaseUntil: null },
    });
  }

  // Only the in-process, single-use closure returned by reserve can get here.
  // No user read authority is conferred by the ticket. Its immutable identifiers
  // and the consumed grant suffice for bookkeeping if erasure removed the action.
  private async settleCommitted(a: Actor, ticket: Ticket, outcome: Outcome): Promise<boolean> {
    const ws = a.workspaceId;
    const { replyId, requestId, sendId, approvalId, digest, envelopeHash, fingerprint } = ticket;
    requireMatch(process.env.NODE_ENV === 'test' && process.env.COMMUNICATION_MODE === 'stub' &&
      ws !== OPS_ENGINE_WORKSPACE && digest && ticket.owner === a.userId);
    return this.db.withWorkspace(ws, async tx => {
      const [gate] = await tx.$queryRaw<{ ws: string }[]>`
        SELECT set_config('app.manual_reply_workspace', ${ws}, true) AS ws,
               set_config('TimeZone', 'UTC', true) AS zone
        FROM pg_catalog.pg_roles WHERE rolname=current_user AND NOT rolsuper AND NOT rolbypassrls
          AND current_database() ~ '^main_[0-9]+_scratch$' AND current_user='gain_saas_app'
          AND session_user=current_user AND public.current_workspace_id()=${ws}::uuid
          AND inet_server_addr() IS NULL AND current_setting('listen_addresses')=''`;
      requireMatch(gate?.ws === ws);
      await lockOutreachReplyStop(tx, ws);
      const retainedUntil = await this.store.archiveDeadline(tx, ws, ticket, sendId);
      const claim = await this.attempt(tx, ws, ticket, true);
      if (retainedUntil <= Date.now()) {
        // A direct reply could already have established acceptance before erasure.
        if (claim.state === 'ACCEPTED' && claim.jobState === 'DONE') return false;
        requireMatch(claim.state === 'UNCONFIRMED' && claim.jobState === 'CLAIMED');
        await this.finish(tx, ws, ticket, claim, outcome);
        return false;
      }
      const [row] = await tx.$queryRaw<{ snapshot: string }[]>`
        SELECT r.snapshot FROM public.outreach_manual_reply r
        JOIN public.outreach_manual_reply_action act ON act.workspace_id=r.workspace_id AND act.reply_id=r.reply_id
        WHERE r.workspace_id=${ws}::uuid AND r.reply_id=${replyId}::uuid
          AND r.message_id=${ticket.messageId}::uuid AND r.thread_id=${ticket.threadId}::uuid
          AND r.mailbox_id=${ticket.mailboxId}::uuid AND r.version=${ticket.version}
          AND act.request_id=${requestId}::uuid AND act.kind='send' AND act.actor_id=${a.userId}::uuid
        FOR UPDATE OF r,act`;
      requireMatch(row);
      const s = JSON.parse(this.crypto.decryptSecret(ws, row.snapshot, 'manual/v1/' + replyId)) as State;
      const receipt = await this.store.receipt(tx, ws, replyId, requestId);
      requireMatch(s.attempt && receipt?.envelope && s.source.replyId === replyId &&
        s.attempt.owner === a.userId && s.attempt.claimToken === ticket.claimToken &&
        s.attempt.requestId === requestId && s.attempt.envelope.sendId === sendId &&
        s.approvalId === approvalId && s.digest === digest && manualReplyFreezeDigest(ws, s) === digest &&
        receipt.fingerprint === fingerprint && hashJson(s.attempt.envelope) === envelopeHash &&
        hashJson(receipt.envelope) === envelopeHash);
      // A direct reply may already have confirmed delivery during handoff.
      if (s.attempt.phase === 'settled' && s.status === 'ACCEPTED' && s.attempt.inboundId) {
        requireMatch(claim.state === 'ACCEPTED' && claim.jobState === 'DONE');
        return true;
      }
      requireMatch(s.attempt.phase === 'reserved' && s.status === 'UNCONFIRMED' &&
        claim.state === 'UNCONFIRMED' && claim.jobState === 'CLAIMED');
      await this.finish(tx, ws, ticket, claim, outcome);
      if (retainedUntil <= Date.now()) return false;
      s.status = outcome;
      s.attempt.phase = 'settled';
      s.reasonCode = outcome === 'ACCEPTED' ? null : outcome === 'NOT_SENT' ? 'NOT_SENT' : 'HANDOFF_UNCONFIRMED';
      if (outcome === 'NOT_SENT') {
        s.approvalId = null;
        s.expires = 0;
      }
      await this.store.save(tx, ws, s, true);
      receipt.view = { ...receipt.view, status: outcome, reasonCode: s.reasonCode, approvalId: s.approvalId };
      await this.store.record(tx, a, replyId, requestId, 'send', receipt, true);
      return true;
    }, { requireTopLevel: true });
  }

  // Only the verified in-memory mailbox adapter supplies the new IMAP locator.
  // Match its direct parent by the stored outbound identifier, never by subject.
  async reconcile(tx: Tx, a: Actor, s: State, incomingId: string, evidence: InboundArchive) {
    await this.authorize(tx, a, true);
    const ws = a.workspaceId;
    const key = claimBinding(s);
    const row = await this.attempt(tx, ws, key, true);
    const sent = s.attempt!.envelope;
    const direct = sent.messageId.slice(1, -1);
    requireMatch(/^[1-9][0-9]{0,18}$/.test(evidence.uidValidity) && Number.isInteger(evidence.uid) &&
      evidence.uid > 0 && evidence.uid <= 4294967295 && BigInt(evidence.uidValidity) <= 9223372036854775807n);
    const [reply] = await tx.$queryRaw<{ recipient: string }[]>`
      SELECT r.recipient_email AS recipient FROM public.outreach_reply r
      JOIN public.outreach_mailbox b ON r.workspace_id=b.workspace_id AND lower(r.source_mailbox)=lower(b.address)
      WHERE r.workspace_id=${ws}::uuid AND b.id=${sent.mailboxId}::uuid AND b.imap_mailbox=${evidence.folder}
        AND r.id=${evidence.replyId}::uuid AND r.contact_ref=${s.source.contactRef}::uuid
        AND r.kind='REPLY' AND r.command_id IS NULL AND r.bounce_type IS NULL
        AND r.external_id=${incomingId} FOR SHARE OF r,b`;
    requireMatch(reply && this.crypto.decryptField(ws, reply.recipient, purpose.REPLY_RECIPIENT_EMAIL) === sent.to);
    const parents = await tx.followupMessage.findMany({
      where: { workspaceId: ws, mailboxId: sent.mailboxId, mailboxScope: 'mailbox:' + sent.mailboxId,
        direction: 'outbound', erasedAt: null, erasureHoldAt: null,
        OR: [{ retentionUntil: null }, { retentionUntil: { gt: new Date() } }],
        messageKey: { in: computeAllPiiBlindIndexes(
          this.crypto.requireKeyring(), ws, 'outbound:' + direct, 'followup.message_id') } },
      select: { threadId: true, sendId: true, messageKey: true }, take: 2,
    });
    requireMatch(parents.length === 1 && parents[0].sendId === sent.sendId && parents[0].threadId === sent.threadId);
    // The verified mailbox adapter supplies the parser's canonical candidate
    // order. Older references are archived only, never used to choose a parent.
    const { candidates } = evidence;
    requireMatch(Array.isArray(candidates) && candidates[0] === direct && candidates.length <= 41 &&
      new Set(candidates).size === candidates.length && candidates.every(id =>
        typeof id === 'string' && id === id.trim() && !!singleAddress(id) && id !== incomingId));
    const refs = candidates.slice(0, 40);
    const keys = this.links.keys(ws, incomingId, '', refs, direct, {
      accountAddress: sent.from, mailboxId: sent.mailboxId, folder: evidence.folder, uid: evidence.uid, uidValidity: BigInt(evidence.uidValidity),
    });
    keys.inReplyToKey = parents[0].messageKey;
    keys.referenceKeys[0] = parents[0].messageKey;
    requireMatch(!(await this.links.findErasedInbound(tx, ws, keys)));
    const existing = await this.links.findInbound(tx, ws, keys);
    if (existing) {
      const found = await tx.followupMessage.findFirst({ where: {
        workspaceId: ws, id: existing.id, threadId: sent.threadId, replyId: evidence.replyId,
        messageKey: { in: keys.messageKeys }, inReplyToKey: parents[0].messageKey, folderKey: { in: keys.folderKeys },
        uid: keys.uid, uidValidity: keys.uidValidity, erasedAt: null, erasureHoldAt: null,
        OR: [{ retentionUntil: null }, { retentionUntil: { gt: new Date() } }],
      } });
      requireMatch(found && found.referenceKeys.length === refs.length && refs.every((id, i) =>
        computeAllPiiBlindIndexes(this.crypto.requireKeyring(), ws, 'outbound:' + id, 'followup.message_id')
          .includes(found.referenceKeys[i])));
    } else {
      requireMatch(!s.attempt?.inboundId);
      await this.links.recordInbound(tx, ws, keys, [{ email: sent.to, role: 'sender' }],
        { id: parents[0].threadId }, evidence.replyId, null);
    }
    if (row.state === 'UNCONFIRMED') await this.finish(tx, a.workspaceId, key, row, 'ACCEPTED');
  }
}
