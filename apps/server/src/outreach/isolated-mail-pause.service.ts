import { randomUUID } from 'node:crypto';
import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { CommunicationClient } from '../communication/communication-client.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext as Actor } from '../tenant/tenant.guard.js';

export function mailPauseEnabled(actor: Actor) {
  return process.env.NODE_ENV === 'test' && process.env.COMMUNICATION_MODE === 'stub' &&
    actor.role === 'admin' && z.uuid().safeParse(actor.workspaceId).success &&
    (process.env.MAIL_PAUSE_WORKSPACES ?? '').split(',').some(id => id.trim() === actor.workspaceId);
}

const command = z.strictObject({
  requestId: z.uuidv4(), jobId: z.uuid(), confirmed: z.literal(true),
  version: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(1).max(200).refine(v => !/\p{Cc}/u.test(v)),
  nextAt: z.iso.datetime({ precision: 3 }),
  timeZone: z.string().max(80).refine(v => {
    try { return Boolean(new Intl.DateTimeFormat('en', { timeZone: v }).resolvedOptions().timeZone); }
    catch { return false; }
  }),
});

type Tx = Prisma.TransactionClient;
type Target = {
  jobId: string; projectId: string; originalId: string; draftId: string; sellerId: string; buyerId: string;
  contactId: string; revision: number; subject: string; contactLabel: string; projectLabel: string;
  otherPending: number; state: string; batchId: string;
};
type Receipt = {
  requestId: string; jobId: string; actorId: string; version: string; fingerprint: string;
  receiptId: string; confirmedAt: Date;
};
function changed(): never { throw new ConflictException('PAUSE_TARGET_CHANGED'); }

/** Dedicated scratch schema; this adapter cannot enqueue, cancel, resume or deliver real mail. */
@Injectable()
export class IsolatedMailPause {
  constructor(private readonly db: PrismaService, private readonly client: CommunicationClient) {}

  private allowed(t: Actor) {
    if (t.role !== 'admin') throw new ForbiddenException();
    if (!mailPauseEnabled(t)) throw new NotFoundException();
  }

  private async authorize(tx: Tx, t: Actor) {
    this.allowed(t);
    const [current] = await tx.$queryRaw<{ authorized: boolean }[]>`
      SELECT true AS authorized FROM public.membership m
      JOIN public.users u ON u.id=m.user_id JOIN public.workspace w ON w.id=m.workspace_id
      JOIN public.session s ON s.subject_id=u.id::text AND s.workspace_id=w.id
      WHERE m.workspace_id=${t.workspaceId}::uuid AND m.user_id=${t.userId}::uuid
        AND m.status='active' AND m.role='admin' AND w.status='ACTIVE' AND u.status='active'
        AND s.jti::text=${t.jti} AND s.realm='tenant' AND s.subject_type='user'
        AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
        AND current_database() ~ '^pause_[0-9]+_scratch$' AND inet_server_addr() IS NULL
        AND current_setting('listen_addresses')=''
      FOR SHARE OF m,u,w,s`;
    if (!current?.authorized || !(t.exp * 1000 > Date.now())) throw new ForbiddenException();
  }

  private targets(tx: Tx, t: Actor, conversation: string, id?: string) {
    return tx.$queryRaw<Target[]>`
      SELECT j.id AS "jobId", j.batch_id AS "batchId", j.draft_id AS "draftId",
        j.seller_id AS "sellerId", j.buyer_id AS "buyerId", j.contact_id AS "contactId",
        j.revision, j.state, j.subject, j.contact_label AS "contactLabel", b.project_id AS "projectId",
        b.original_id AS "originalId", b.project_label AS "projectLabel",
        (SELECT count(*)::int FROM pause_lab.job sibling
         WHERE sibling.workspace_id=j.workspace_id AND sibling.batch_id=j.batch_id
           AND sibling.id<>j.id AND sibling.state='PENDING' AND NOT sibling.private_draft
           AND EXISTS (SELECT 1 FROM pause_lab.binding x WHERE x.workspace_id=sibling.workspace_id
             AND x.job_id=sibling.id AND x.reader_id=${t.userId}::uuid AND x.can_read_project AND x.can_read_original)
        ) AS "otherPending"
      FROM pause_lab.job j JOIN pause_lab.binding b ON b.workspace_id=j.workspace_id AND b.job_id=j.id
      WHERE j.workspace_id=${t.workspaceId}::uuid AND NOT j.private_draft
        AND b.conversation_id=${conversation}::uuid AND b.reader_id=${t.userId}::uuid
        AND b.can_read_original AND b.can_read_project
        AND (CASE WHEN ${id ?? null}::uuid IS NULL THEN j.state='PENDING' ELSE j.id=${id ?? null}::uuid END)
        AND NOT EXISTS (SELECT 1 FROM pause_lab.binding x WHERE x.workspace_id=b.workspace_id
          AND (x.job_id=b.job_id OR x.original_id=b.original_id)
          AND (x.job_id,x.original_id,x.project_id,x.conversation_id) IS DISTINCT FROM
              (b.job_id,b.original_id,b.project_id,b.conversation_id))
      ORDER BY j.id`;
  }

  private version(t: Actor, c: string, target: Target) {
    const { state: _state, otherPending: _count, ...identity } = target;
    return this.client.version(t, ['single-mail/v1', c, identity]);
  }

  async preview(t: Actor, c: string) {
    this.allowed(t);
    if (!z.uuid().safeParse(c).success) throw new BadRequestException();
    return this.db.withWorkspace(t.workspaceId, async tx => {
      await this.authorize(tx, t);
      return { targets: (await this.targets(tx, t, c)).map(target => {
        const { state: _state, batchId: _batch, ...exposed } = target;
        return { ...exposed, version: this.version(t, c, target) };
      }) };
    });
  }

  private async lock(tx: Tx, t: Actor, id: string) {
    // Shared scope fence also covers a new binding inserted for the same original on another job.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${t.workspaceId}::uuid::text,8384))`;
    await tx.$queryRaw`SELECT id FROM pause_lab.job WHERE workspace_id=${t.workspaceId}::uuid
      AND id=${id}::uuid FOR UPDATE`;
    await this.authorize(tx, t);
  }

  async pause(t: Actor, c: string, input: unknown) {
    this.allowed(t);
    const parsed = command.safeParse(input);
    if (!parsed.success || !z.uuid().safeParse(c).success) throw new BadRequestException('INVALID_PAUSE');
    const cmd = parsed.data;
    const fingerprint = this.client.version(t, ['pause/v1', c, cmd]);
    return this.db.withWorkspace(t.workspaceId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${t.workspaceId + '/' + cmd.requestId}, 8385))`;
      await this.lock(tx, t, cmd.jobId);
      const [target] = await this.targets(tx, t, c, cmd.jobId);
      if (!target || this.version(t, c, target) !== cmd.version) changed();
      const read = () => tx.$queryRaw<Receipt[]>`
        SELECT id AS "receiptId", request_id AS "requestId", job_id AS "jobId", actor_id AS "actorId",
          version, fingerprint, confirmed_at AS "confirmedAt" FROM pause_lab.receipt
        WHERE workspace_id=${t.workspaceId}::uuid AND request_id=${cmd.requestId}::uuid`;
      let [receipt] = await read();
      if (!receipt) {
        if (target.state !== 'PENDING' || Date.parse(cmd.nextAt) <= Date.now()) changed();
        this.allowed(t);
        if (await tx.$executeRaw`UPDATE pause_lab.job SET state='PAUSED'
          WHERE workspace_id=${t.workspaceId}::uuid AND id=${cmd.jobId}::uuid AND state='PENDING'
          AND revision=${target.revision}` !== 1) changed();
        await tx.$executeRaw`INSERT INTO pause_lab.receipt
          (workspace_id,id,request_id,job_id,actor_id,version,fingerprint,reason,next_at,time_zone)
          VALUES (${t.workspaceId}::uuid,${randomUUID()}::uuid,${cmd.requestId}::uuid,${cmd.jobId}::uuid,
            ${t.userId}::uuid,${cmd.version},${fingerprint},${cmd.reason},${new Date(cmd.nextAt)},${cmd.timeZone})`;
        [receipt] = await read();
      } else if (target.state !== 'PAUSED') changed();
      if (!receipt || receipt.fingerprint !== fingerprint || receipt.jobId !== cmd.jobId ||
          receipt.actorId !== t.userId || receipt.version !== cmd.version) changed();
      return { status: 'paused' as const, jobId: receipt.jobId, affectedJobIds: [receipt.jobId],
        version: receipt.version, requestId: receipt.requestId, receiptId: receipt.receiptId,
        confirmedAt: receipt.confirmedAt.toISOString() };
    }, { requireTopLevel: true });
  }

  // Synthetic worker steps only. No HTTP routes or real delivery dependencies.
  claim(t: Actor, id: string) { return this.advance(t, id, 'PENDING', 'CLAIMED'); }
  handoff(t: Actor, id: string) { return this.advance(t, id, 'CLAIMED', 'SIMULATED'); }

  private async advance(t: Actor, id: string, from: 'PENDING' | 'CLAIMED', to: 'CLAIMED' | 'SIMULATED') {
    this.allowed(t);
    return this.db.withWorkspace(t.workspaceId, async tx => {
      await this.lock(tx, t, id);
      return (await tx.$executeRaw`UPDATE pause_lab.job AS j SET state=${to}
        WHERE j.workspace_id=${t.workspaceId}::uuid AND j.id=${id}::uuid AND j.state=${from}
         AND NOT j.private_draft AND EXISTS (SELECT 1 FROM pause_lab.binding b WHERE b.workspace_id=j.workspace_id
           AND b.job_id=j.id AND b.reader_id=${t.userId}::uuid AND b.can_read_project AND b.can_read_original
           AND NOT EXISTS (SELECT 1 FROM pause_lab.binding x WHERE x.workspace_id=b.workspace_id
             AND (x.job_id=b.job_id OR x.original_id=b.original_id)
             AND (x.job_id,x.original_id,x.project_id,x.conversation_id) IS DISTINCT FROM
                 (b.job_id,b.original_id,b.project_id,b.conversation_id)))`) === 1;
    }, { requireTopLevel: true });
  }
}
