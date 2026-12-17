import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { OutreachAuthorizationIssuer } from '../campaign/outreach-authorization.issuer.js';
import { assertCommunicationEnabled, type Actor } from '../communication/communication-client.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import type { Receipt, State, Tx } from './manual-reply.types.js';
import { OutreachBatchService } from './outreach-batch.service.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import { sendJobKey } from './outreach-send-jobs.service.js';

export interface QueueLink {
  batchId: string;
  draftId: string;
  approvalId: string;
  authorizationId: string;
  jobId: string | null;
}

type Binding = Omit<QueueLink, 'jobId'>;
type Approval = ReturnType<typeof OutreachBatchService.manualReplyApproval>;
const recipientPurpose = OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL;

function conflict(): never {
  throw new ConflictException({
    error: { code: 'MANUAL_REPLY_CONFLICT', message: '请重新核对人工回信、批准和发信授权' },
  });
}

/** Only called inside the scope and locks of ManualReplyStore.run. No transport access. */
export class ManualReplyQueue {
  constructor(private readonly crypto: PiiCryptoService) {}

  async scope(tx: Tx, ws: string, historical = false): Promise<void> {
    assertCommunicationEnabled('reply', ws);
    if (!historical && process.env.COMMUNICATION_MAIL_LAB !== '1') throw new NotFoundException('NOT_FOUND');
    // Prisma stores DateTime in timestamp(3) without a zone. Keep UTC for all
    // timestamp/timestamptz casts in the isolated transaction, including the
    // later authorization consumption and handoff checks.
    const [scope] = await tx.$queryRaw<{ ws: string }[]>`
      SELECT set_config('app.manual_reply_workspace', ${ws}, true) AS ws,
             set_config('TimeZone', 'UTC', true) AS zone
      WHERE current_database() ~ '^main_[0-9]+_scratch$' AND current_user = 'gain_saas_app'
        AND public.current_workspace_id() = ${ws}::uuid
        AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user
                    AND NOT rolsuper AND NOT rolbypassrls)`;
    if (scope?.ws !== ws) throw new NotFoundException('NOT_FOUND');
  }

  async issue(tx: Tx, actor: Actor, s: State): Promise<QueueLink> {
    return this.run(tx, actor, s, 'issue');
  }

  async enqueue(tx: Tx, actor: Actor, s: State): Promise<QueueLink> {
    return this.run(tx, actor, s, 'enqueue');
  }

  async claim(tx: Tx, actor: Actor, s: State): Promise<QueueLink> {
    return this.run(tx, actor, s, 'claim');
  }

  private async run(tx: Tx, actor: Actor, s: State, phase: 'issue' | 'enqueue' | 'claim'): Promise<QueueLink> {
    const { workspaceId: ws, userId } = actor;
    if (actor.role !== 'admin' || ('kind' in actor && actor.kind === 'service')) throw new ForbiddenException();
    await this.scope(tx, ws);
    const approval = OutreachBatchService.manualReplyApproval(ws, s);
    const { approvalId, attempt, expiresAt } = approval;
    const { replyId, messageId, mailboxId, threadId, sendId } = s.source;

    // Serialize even the first issuance. A lost acknowledgement can be resumed
    // only by the original send action, which may not yet exist during issue.
    const [source] = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.reply_id AS id FROM public.outreach_manual_reply r
      WHERE r.workspace_id = ${ws}::uuid AND r.reply_id = ${replyId}::uuid
        AND r.version = ${s.draft.version} AND r.message_id = ${messageId}::uuid
        AND r.mailbox_id = ${mailboxId}::uuid AND r.thread_id = ${threadId}::uuid
        AND r.source_send_id = ${sendId}::uuid
        AND (${phase === 'issue'} OR EXISTS (
          SELECT 1 FROM public.outreach_manual_reply_action e
          WHERE e.workspace_id = r.workspace_id AND e.reply_id = r.reply_id
            AND e.kind = 'send' AND e.actor_id = ${userId}::uuid AND e.request_id = ${attempt.requestId}::uuid
        )) FOR UPDATE OF r`;
    if (!source) conflict();

    const bindings = await tx.$queryRaw<Binding[]>`
      SELECT id AS "batchId", manual_draft_id AS "draftId", manual_approval_id AS "approvalId",
             authorization_id AS "authorizationId"
      FROM public.outreach_batch WHERE workspace_id = ${ws}::uuid AND purpose = 'MANUAL_REPLY'
        AND (manual_approval_id = ${approvalId}::uuid OR manual_request_id = ${attempt.requestId}::uuid
             OR manual_send_id = ${attempt.envelope.sendId}::uuid) FOR UPDATE`;
    if (bindings.length > 1 || (phase !== 'issue' && !bindings.length)) conflict();
    const link = bindings[0] ?? {
      batchId: randomUUID(), draftId: randomUUID(), authorizationId: randomUUID(), approvalId,
    };
    const grant = OutreachAuthorizationIssuer.manualReplyGrant(actor, s, link);
    if (!bindings.length) await this.create(tx, actor, s, approval, link, grant);

    const { batchId, draftId } = link;
    const status = await this.verify(tx, actor, s, approval, link, grant);
    if (phase === 'issue' && status === 'APPROVED') return { ...link, jobId: null };
    const key = sendJobKey(batchId, draftId);
    if (status === 'APPROVED') {
      if (phase !== 'enqueue') conflict();
      const jobId = randomUUID();
      const inserted = await tx.$executeRaw`
        INSERT INTO public.outreach_send_job
          (id, workspace_id, purpose, batch_id, draft_id, approval_id, idempotency_key, next_attempt_at, updated_at)
        VALUES (${jobId}::uuid, ${ws}::uuid, 'MANUAL_REPLY', ${batchId}::uuid, ${draftId}::uuid,
                ${approvalId}::uuid, ${key}, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')
        ON CONFLICT DO NOTHING`;
      if (inserted !== 1) conflict();
      const queued = await tx.$executeRaw`
        UPDATE public.outreach_batch SET status = 'QUEUED', queued_at = now(), updated_at = now()
        WHERE workspace_id = ${ws}::uuid AND purpose = 'MANUAL_REPLY' AND id = ${batchId}::uuid
          AND status = 'APPROVED' AND ${expiresAt}::timestamptz > clock_timestamp()`;
      if (queued !== 1) conflict();
      return { ...link, jobId };
    }
    // Never recreate a missing job or reset a previous claim, including on replay.
    const [job] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM public.outreach_send_job
      WHERE workspace_id = ${ws}::uuid AND purpose = 'MANUAL_REPLY' AND batch_id = ${batchId}::uuid
        AND draft_id = ${draftId}::uuid AND approval_id = ${approvalId}::uuid AND idempotency_key = ${key}
        AND state = 'PENDING' AND attempts = 0 AND claim_token IS NULL AND claimed_at IS NULL
      FOR UPDATE`;
    if (!job) conflict();
    if (phase === 'claim') {
      // The ordinary worker's lease helper intentionally cannot see these batches.
      // Fence this one job with the same token and the ordinary 120s default TTL.
      const token = randomUUID();
      const leased = await tx.$executeRaw`
        UPDATE public.outreach_batch
        SET worker_lease_token = ${token}::uuid,
            worker_lease_until = LEAST(${expiresAt}::timestamptz, clock_timestamp() + interval '120 seconds')
        WHERE workspace_id = ${ws}::uuid AND id = ${batchId}::uuid AND purpose = 'MANUAL_REPLY'
          AND status = 'QUEUED' AND ${expiresAt}::timestamptz > clock_timestamp()
          AND ((worker_lease_token IS NULL AND worker_lease_until IS NULL) OR worker_lease_until <= clock_timestamp())
          AND ((send_lock_token IS NULL AND send_locked_until IS NULL) OR send_locked_until <= clock_timestamp())`;
      if (leased !== 1) conflict();
      const claimed = await tx.$executeRaw`
        UPDATE public.outreach_send_job SET state = 'CLAIMED', claim_token = ${token}::uuid,
          claimed_at = clock_timestamp() AT TIME ZONE 'UTC', attempts = 1, updated_at = now()
        WHERE workspace_id = ${ws}::uuid AND purpose = 'MANUAL_REPLY' AND id = ${job.id}::uuid
          AND state = 'PENDING' AND attempts = 0 AND next_attempt_at <= (clock_timestamp() AT TIME ZONE 'UTC')
          AND ${expiresAt}::timestamptz > clock_timestamp()`;
      if (claimed !== 1) conflict();
      attempt.claimToken = token;
    }
    return { ...link, jobId: job.id };
  }

  // Keep the original decision maker when another admin confirms the send.
  // One-click confirmation creates both approval facts in this transaction.
  private async approvalActors(tx: Tx, actor: Actor, s: State) {
    const { workspaceId, userId } = actor;
    const { replyId } = s.source;
    const action = async (kind: 'submit' | 'decide') => {
      const row = await tx.outreachManualReplyAction.findFirst({
        where: { workspaceId, replyId, kind },
        orderBy: { createdAt: 'desc' },
        select: { actorId: true, requestId: true, receipt: true, createdAt: true },
      });
      if (!row) return null;
      const { view } = JSON.parse(this.crypto.decryptSecret(
        workspaceId, row.receipt, 'manual/action/' + replyId + '/' + row.requestId,
      )) as Receipt;
      if (view.approvalId !== s.approvalId) return null;
      if (view.draft?.version !== s.draft.version || view.draft.subject !== s.draft.subject ||
          view.draft.body !== s.draft.body || (kind === 'decide' && view.status !== 'APPROVED')) conflict();
      return row;
    };
    const submit = await action('submit');
    const decision = await action('decide');
    if (Boolean(submit) !== Boolean(decision)) conflict();
    const now = new Date();
    return {
      requestedBy: submit?.actorId ?? userId, submittedAt: submit?.createdAt ?? now,
      decidedBy: decision?.actorId ?? userId, decidedAt: decision?.createdAt ?? now,
    };
  }

  private async create(
    tx: Tx, actor: Actor, s: State, approval: Approval, link: Binding,
    grant: ReturnType<typeof OutreachAuthorizationIssuer.manualReplyGrant>,
  ) {
    const { workspaceId: ws, userId } = actor;
    const { digest, attempt, expiresAt, pointer } = approval;
    const { batchId, draftId, authorizationId, approvalId } = link;
    const { replyId, mailboxId, contactRef, contactPointId, countryCode, to } = s.source;
    const { requestedBy, submittedAt, decidedBy, decidedAt } = await this.approvalActors(tx, actor, s);
    const recipient = this.crypto.encryptSecret(ws, to, recipientPurpose).ciphertext;
    const inserted = await tx.$executeRaw`
      INSERT INTO public.outreach_batch
        (id, workspace_id, purpose, mailbox_id, name, status, content_hash, created_by, submitted_at,
         decided_at, updated_at, authorization_id, manual_reply_id, manual_version,
         manual_request_id, manual_send_id, manual_approval_id, manual_draft_id)
      VALUES (${batchId}::uuid, ${ws}::uuid, 'MANUAL_REPLY', ${mailboxId}::uuid, 'manual-reply/v1',
              'APPROVED', ${digest}, ${userId}, ${submittedAt}, ${decidedAt}, now(), ${authorizationId}::uuid,
              ${replyId}::uuid, ${s.draft.version}, ${attempt.requestId}::uuid, ${attempt.envelope.sendId}::uuid,
              ${approvalId}::uuid, ${draftId}::uuid)
      ON CONFLICT DO NOTHING`;
    if (inserted !== 1) conflict();
    await tx.$executeRaw`
      INSERT INTO public.outreach_draft
        (id, workspace_id, purpose, batch_id, contact_ref, contact_point_id, recipient_email, country_code,
         subject, body, status, content_hash, approved_by, approved_at, created_by, visibility, updated_at)
      VALUES (${draftId}::uuid, ${ws}::uuid, 'MANUAL_REPLY', ${batchId}::uuid, ${contactRef}::uuid,
              ${contactPointId}::uuid, ${recipient}, ${countryCode}, ${pointer}, ${pointer}, 'APPROVED',
              ${digest}, ${decidedBy}, ${decidedAt}, ${requestedBy}, 'private', now())`;
    await tx.$executeRaw`
      INSERT INTO public.outreach_batch_approval
        (id, workspace_id, purpose, batch_id, content_hash, state, requested_by, decided_by, decided_at, expires_at)
      VALUES (${approvalId}::uuid, ${ws}::uuid, 'MANUAL_REPLY', ${batchId}::uuid, ${digest}, 'APPROVED',
              ${requestedBy}, ${decidedBy}, ${decidedAt}, ${expiresAt})`;
    await tx.$executeRaw`
      INSERT INTO public.campaign_execution_authorization
        (id, workspace_id, purpose, campaign_id, revision_id, plan_hash, scope, token, state, max_uses, uses, expires_at)
      VALUES (${authorizationId}::uuid, ${ws}::uuid, 'MANUAL_REPLY', ${batchId}::uuid, ${batchId}::uuid,
              ${grant.planHash}, ${JSON.stringify(grant.scope)}::jsonb, ${grant.token}, 'ISSUED', 1, 0, ${expiresAt})`;
  }

  private async verify(
    tx: Tx, actor: Actor, s: State, approval: Approval, link: Binding,
    grant: ReturnType<typeof OutreachAuthorizationIssuer.manualReplyGrant>,
  ) {
    const { workspaceId: ws, userId } = actor;
    const { digest, attempt, expiresAt, pointer } = approval;
    const { replyId, mailboxId, contactRef, contactPointId, countryCode, to } = s.source;
    const [row] = await tx.$queryRaw<{ status: string; recipient: string }[]>`
      SELECT b.status::text AS status, d.recipient_email AS recipient
      FROM public.outreach_batch b
      JOIN public.outreach_draft d ON d.workspace_id = b.workspace_id AND d.batch_id = b.id
        AND d.id = b.manual_draft_id AND d.purpose = b.purpose
      JOIN public.outreach_batch_approval p ON p.workspace_id = b.workspace_id AND p.batch_id = b.id
        AND p.id = b.manual_approval_id AND p.purpose = b.purpose
      JOIN public.campaign_execution_authorization a ON a.workspace_id = b.workspace_id
        AND a.id = b.authorization_id AND a.campaign_id = b.id AND a.revision_id = b.id AND a.purpose = b.purpose
      WHERE b.workspace_id = ${ws}::uuid AND b.purpose = 'MANUAL_REPLY' AND b.id = ${link.batchId}::uuid
        AND b.status IN ('APPROVED', 'QUEUED') AND b.content_hash = ${digest} AND b.created_by = ${userId}
        AND b.manual_reply_id = ${replyId}::uuid AND b.manual_version = ${s.draft.version}
        AND b.manual_request_id = ${attempt.requestId}::uuid AND b.manual_send_id = ${attempt.envelope.sendId}::uuid
        AND b.mailbox_id = ${mailboxId}::uuid AND d.status = 'APPROVED' AND d.content_hash = b.content_hash
        AND d.contact_ref = ${contactRef}::uuid AND d.contact_point_id IS NOT DISTINCT FROM ${contactPointId}::uuid
        AND d.country_code IS NOT DISTINCT FROM ${countryCode}::char(2)
        AND d.subject = ${pointer} AND d.body = ${pointer} AND d.contact_reply_stop_id IS NULL
        AND p.id = ${approval.approvalId}::uuid AND p.content_hash = b.content_hash AND p.state = 'APPROVED'
        AND p.requested_by = d.created_by AND p.decided_by = d.approved_by AND p.decided_at = d.approved_at
        AND p.expires_at = (${expiresAt}::timestamptz AT TIME ZONE 'UTC')
        AND a.state = 'ISSUED' AND a.revoked_at IS NULL AND a.uses = 0 AND a.max_uses = 1
        AND a.plan_hash = b.content_hash AND a.token = ${grant.token} AND a.scope = ${JSON.stringify(grant.scope)}::jsonb
        AND a.expires_at = p.expires_at AND a.expires_at > (clock_timestamp() AT TIME ZONE 'UTC')
      FOR UPDATE OF b, d, p, a`;
    if (!row) conflict();
    let address: string;
    try {
      address = this.crypto.decryptSecret(ws, row.recipient, recipientPurpose);
    } catch {
      conflict();
    }
    if (address !== to) conflict();
    return row.status;
  }
}
