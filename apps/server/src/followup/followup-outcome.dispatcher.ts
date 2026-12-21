import { Inject, Injectable, Logger, Module } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { operations } from '@gain-saas/engine-client';
import type { AppConfig } from '../config/configuration.js';
import { EngineTokenSigner } from '../service/engine-token.signer.js';
import { ServiceModule } from '../service/service.module.js';
import { APP_CONFIG, ConfigModule } from '../shared/config.module.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { PrismaService } from '../shared/prisma.service.js';
import { lockFollowupProjection } from './delivery-projection.js';
import { packOutcome, canonicalDigest, type OutcomeWire } from './followup-outcome.service.js';
import { eraseFollowupOutcomes } from './outcome-erasure.js';
import { isRetryableOutcomeError } from './outcome-cutover.js';
import { FollowupServicePrincipals, requireServiceActor, type FollowupServiceActor } from './service-principals.service.js';

const PATH = '/api/v1/icps/outcomes/outreach/v2';
const MAX_ATTEMPTS = 12;
const LEASE_SIZE = 4;
const MAX_WORKSPACE_BATCH = 25;
const MAX_BACKOFF_SECONDS = 3600;
const AUTH_COOLDOWN_SECONDS = 600;
const AUTH_WARNING_INTERVAL_MS = 300_000;

type ReceiptDto = operations['recordOutreachOutcomeV2']['responses'][200]['content']['application/json']['data'];
const receiptSchema = z.strictObject({
  schemaVersion: z.literal(2), workspaceId: z.uuid(), eventId: z.uuid(), receiptId: z.uuid(),
  receivedAt: z.iso.datetime({ offset: true }), status: z.enum(['accepted', 'duplicate']),
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/), learningState: z.enum(['held', 'excluded_test']),
}) satisfies z.ZodType<ReceiptDto>;
const receiptEnvelope = z.object({ data: receiptSchema });
const failureEnvelope = z.object({ error: z.object({ code: z.string() }) });

type Actor = FollowupServiceActor<'outcome_dispatch'>;
interface Lease { eventId: string; token: string; attempt: number; previousError: string | null }
type EventRow = Parameters<typeof packOutcome>[0] & {
  digest: string | null;
  currentClass: string | null;
  currentVersion: number | null;
  deliveryId: string | null;
  parentState: string | null;
  parentError: string | null;
  causalState: string | null;
  causalError: string | null;
};

function retryAfterSeconds(header: string | null): number {
  if (!header) return 0;
  const raw = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(raw) ? Math.max(0, Math.min(Math.ceil(raw), MAX_BACKOFF_SECONDS)) : 0;
}

@Injectable()
export class FollowupOutcomeDispatcher {
  private readonly logger = new Logger(FollowupOutcomeDispatcher.name);
  private running = false;
  private authRetryAt = 0;
  private nextAuthWarningAt = 0;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly principals: FollowupServicePrincipals,
    private readonly signer: EngineTokenSigner,
  ) {}

  async drainOnce() {
    if (this.running) return;
    if (Date.now() < this.authRetryAt) {
      this.warnAuthPause();
      return;
    }
    const authProbe = this.authRetryAt !== 0;
    this.running = true;
    try {
      const workspaces = await this.prisma.$queryRaw<Array<{ workspace_id: string }>>`
        SELECT workspace_id FROM public.app_list_enabled_workspaces() ORDER BY workspace_id
      `;
      for (const { workspace_id } of workspaces) {
        if (Date.now() < this.authRetryAt) break;
        try {
          if (!(await this.hasDueOutcome(workspace_id))) continue;
          const actor = await this.principals.resolve(workspace_id, 'outcome_dispatch');
          if (!actor) continue;
          for (let offset = 0; offset < MAX_WORKSPACE_BATCH && Date.now() >= this.authRetryAt; offset += LEASE_SIZE) {
            const leases = await this.claim(actor, authProbe ? 1 : Math.min(LEASE_SIZE, MAX_WORKSPACE_BATCH - offset));
            if (!leases.length) break;
            await Promise.all(leases.map(lease => this.dispatch(actor, lease, authProbe).catch(() => {
              this.logger.error('FOLLOWUP_OUTCOME_DISPATCH_FAILED');
            })));
            if (authProbe) return;
          }
        } catch {
          this.logger.error('FOLLOWUP_OUTCOME_WORKSPACE_DRAIN_FAILED');
        }
      }
    } catch {
      this.logger.error('FOLLOWUP_OUTCOME_DRAIN_FAILED');
    } finally {
      this.running = false;
    }
  }

  // Resolving the actor locks the workspace even when the queue is empty.
  // This tenant-scoped hint grants no lease. claim() rechecks eligibility
  // under lock, and work arriving after the snapshot is seen next tick.
  private async hasDueOutcome(workspaceId: string): Promise<boolean> {
    return this.prisma.withWorkspace(workspaceId, async tx => {
      const [row] = await tx.$queryRaw<Array<{ due: boolean }>>`
        SELECT EXISTS (
          SELECT 1 FROM public.followup_outbox q
          JOIN public.followup_outcome_event e USING (workspace_id, event_id)
          WHERE q.workspace_id = ${workspaceId}::uuid AND e.erased_at IS NULL AND (
            (q.state = 'pending' AND q.next_attempt_at <= statement_timestamp()) OR
            (q.state = 'leased' AND q.lease_until <= statement_timestamp())
          )
        ) AS due
      `;
      return row.due;
    });
  }

  private warnAuthPause() {
    const now = Date.now();
    if (now < this.nextAuthWarningAt) return;
    this.nextAuthWarningAt = now + AUTH_WARNING_INTERVAL_MS;
    this.logger.warn('FOLLOWUP_OUTCOME_ENGINE_AUTH_PAUSED');
  }

  async claim(actor: Actor, take = LEASE_SIZE): Promise<Lease[]> {
    const { workspaceId } = actor;
    const token = randomUUID();
    return this.prisma.withWorkspace(workspaceId, async tx => {
      await requireServiceActor(tx, actor, 'outcome_dispatch');
      const rows = await tx.$queryRaw<Array<Lease & { takeover: boolean }>>`
        WITH candidate AS (
          SELECT q.event_id, q.state = 'leased' AS takeover, q.last_error_code
          FROM public.followup_outbox q
          JOIN public.followup_outcome_event e USING (workspace_id,event_id)
          JOIN public.workspace_registry r ON r.workspace_id = q.workspace_id AND r.enabled
          WHERE q.workspace_id = ${workspaceId}::uuid AND e.erased_at IS NULL AND (
            (q.state = 'pending' AND q.next_attempt_at <= clock_timestamp()) OR
            (q.state = 'leased' AND q.lease_until <= clock_timestamp())
          )
          ORDER BY CASE WHEN e.corrects_event_id IS NULL AND e.causal_event_id IS NULL THEN 0 ELSE 1 END,
            COALESCE(q.lease_until,q.next_attempt_at), q.event_id
          FOR UPDATE OF q SKIP LOCKED LIMIT ${take}
        )
        UPDATE public.followup_outbox q SET state = 'leased', lease_token = ${token}::uuid,
          lease_until = clock_timestamp() + interval '30 seconds',
          first_attempt_at = COALESCE(q.first_attempt_at, clock_timestamp()), last_attempt_at = clock_timestamp(),
          attempt_count = q.attempt_count + 1
        FROM candidate c WHERE q.workspace_id = ${workspaceId}::uuid AND q.event_id = c.event_id
        RETURNING q.event_id AS "eventId", q.lease_token AS token, q.attempt_count AS attempt,
          c.last_error_code AS "previousError", c.takeover
      `;
      if (rows.some(row => row.takeover)) this.logger.warn('FOLLOWUP_OUTCOME_LEASE_TAKEOVER');
      return rows;
    });
  }

  private async preflight(actor: Actor, lease: Lease): Promise<{ wire: OutcomeWire; digest: string } | null> {
    const { workspaceId } = actor;
    return this.prisma.withWorkspace(workspaceId, async tx => {
      await lockFollowupProjection(tx, workspaceId);
      await lockFollowupClass(tx, workspaceId, 'shared');
      await requireServiceActor(tx, actor, 'outcome_dispatch');
      const [row] = await tx.$queryRaw<EventRow[]>`
        SELECT e.workspace_id AS "workspaceId", e.event_id AS "eventId", event_type AS "eventType",
          e.source_category AS "sourceCategory", e.actor_kind AS "actorKind",
          e.workspace_class_version AS "workspaceClassVersion", e.producer_code AS "producerCode",
          e.occurred_at AS "occurredAt", e.recorded_at AS "recordedAt", e.context,
          e.evidence_refs AS "evidenceRefs", e.details, e.change_kind AS "changeKind",
          e.corrects_event_id AS "correctsEventId", e.causal_event_id AS "causalEventId",
          e.correction_reason AS "correctionReason", e.payload_digest AS digest, e.delivery_id AS "deliveryId",
          c.class AS "currentClass", c.version AS "currentVersion",
          CASE WHEN e.corrects_event_id IS NOT NULL THEN COALESCE(p.state, 'missing') END AS "parentState",
          p.last_error_code AS "parentError",
          CASE WHEN e.causal_event_id IS NOT NULL THEN COALESCE(a.state, 'missing') END AS "causalState",
          a.last_error_code AS "causalError"
        FROM public.followup_outcome_event e JOIN public.followup_outbox q USING (workspace_id,event_id)
        JOIN public.workspace_registry r ON r.workspace_id = e.workspace_id AND r.enabled
        LEFT JOIN public.followup_workspace_class c ON c.workspace_id = e.workspace_id
        LEFT JOIN public.followup_outbox p ON p.workspace_id = e.workspace_id AND p.event_id = e.corrects_event_id
        LEFT JOIN public.followup_outbox a ON a.workspace_id = e.workspace_id AND a.event_id = e.causal_event_id
        WHERE e.workspace_id = ${workspaceId}::uuid AND e.event_id = ${lease.eventId}::uuid
          AND e.erased_at IS NULL AND q.state = 'leased' AND q.lease_token = ${lease.token}::uuid
          AND q.lease_until > clock_timestamp()
        FOR UPDATE OF q
      `;
      if (!row) return null;
      if (!row.deliveryId || row.currentVersion !== row.workspaceClassVersion ||
          row.currentClass === null || row.currentClass === 'unclassified' ||
          (row.currentClass !== 'live' && row.sourceCategory !== 'test_or_demo')) {
        await this.reschedule(tx, workspaceId, lease, 'waiting_context', 'FOLLOWUP_CONTEXT_OR_CLASS_CHANGED');
        return null;
      }
      const dependencies = [
        { state: row.parentState, error: row.parentError },
        { state: row.causalState, error: row.causalError },
      ].filter(({ state }) => state !== null && state !== 'acked');
      if (dependencies.some(({ state, error }) =>
        state === 'erased' || state === 'missing' || (state === 'dead' && !isRetryableOutcomeError(error)))) {
        await this.reschedule(tx, workspaceId, lease, 'dead', 'FOLLOWUP_PARENT_TERMINAL');
        return null;
      }
      if (dependencies.length) {
        await this.reschedule(tx, workspaceId, lease, 'pending', 'PARENT_PENDING', 15, false);
        return null;
      }
      const wire = packOutcome(row);
      if (!wire || !row.digest || canonicalDigest(wire) !== row.digest) {
        await this.reschedule(tx, workspaceId, lease, 'dead', 'FOLLOWUP_PAYLOAD_INVALID');
        return null;
      }
      if (lease.attempt > MAX_ATTEMPTS) {
        await this.reschedule(tx, workspaceId, lease, 'dead', 'FOLLOWUP_ATTEMPTS_EXHAUSTED');
        return null;
      }
      return { wire, digest: row.digest };
    });
  }

  async dispatch(actor: Actor, lease: Lease, authProbe = false): Promise<void> {
    const candidate = await this.preflight(actor, lease);
    if (!candidate) return;
    const { wire, digest } = candidate;
    const url = new URL(PATH, this.config.ENGINE_ORIGIN);
    const body = JSON.stringify(wire);
    const deliver = async () => fetch(url, {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + await this.signer.mintOutcomeWriter(actor) },
      signal: AbortSignal.timeout(5_000), body,
    });
    let response: Response;
    try {
      response = await deliver();
      if (response.status === 401) {
        await response.body?.cancel();
        if (!await this.preflight(actor, lease)) return;
        response = await deliver();
      }
    } catch {
      if (authProbe) this.authRetryAt = Date.now() + AUTH_COOLDOWN_SECONDS * 1_000;
      await this.retry(actor, lease, 'FOLLOWUP_ENGINE_UNAVAILABLE');
      return;
    }

    const { status } = response;
    if (status === 401 || status === 403) {
      await response.body?.cancel();
      this.authRetryAt = Date.now() + AUTH_COOLDOWN_SECONDS * 1_000;
      this.warnAuthPause();
      await this.prisma.withWorkspace(actor.workspaceId, tx =>
        this.reschedule(tx, actor.workspaceId, lease, 'pending', 'FOLLOWUP_ENGINE_AUTH', AUTH_COOLDOWN_SECONDS, false));
      return;
    }
    if (authProbe) {
      this.authRetryAt = 0;
      this.nextAuthWarningAt = 0;
    }
    if (status === 429 || status >= 500) {
      await response.body?.cancel();
      await this.retry(actor, lease, `FOLLOWUP_ENGINE_HTTP_${status}`, retryAfterSeconds(response.headers.get('retry-after')));
      return;
    }
    const json: unknown = await response.json().catch(() => null);
    if (status >= 200 && status < 300) {
      const receipt = receiptEnvelope.safeParse(json);
      if (!receipt.success || receipt.data.data.workspaceId !== wire.workspaceId ||
          receipt.data.data.eventId !== wire.eventId || receipt.data.data.sourceDigest !== digest ||
          receipt.data.data.learningState !== (wire.sourceCategory === 'test_or_demo' ? 'excluded_test' : 'held')) {
        if (lease.previousError !== 'FOLLOWUP_BAD_RECEIPT') await this.retry(actor, lease, 'FOLLOWUP_BAD_RECEIPT');
        else await this.terminal(actor, lease, 'FOLLOWUP_BAD_RECEIPT');
        return;
      }
      await this.ack(actor, lease, receipt.data.data);
      return;
    }
    const failure = failureEnvelope.safeParse(json);
    const code = failure.success ? failure.data.error.code : null;
    if (status === 409 && code === 'PARENT_PENDING') {
      await this.retry(actor, lease, 'PARENT_PENDING');
    } else if (status === 410 && (code === 'OUTCOME_ERASED' || code === 'WORKSPACE_PURGING')) {
      await this.prisma.withWorkspace(actor.workspaceId, async tx => {
        await lockFollowupProjection(tx, actor.workspaceId);
        const [current] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT event_id AS id FROM public.followup_outbox WHERE workspace_id = ${actor.workspaceId}::uuid
            AND event_id = ${lease.eventId}::uuid AND state = 'leased' AND lease_token = ${lease.token}::uuid
          FOR UPDATE
        `;
        if (current) await eraseFollowupOutcomes(tx, actor.workspaceId, { eventIds: [current.id] });
      });
    } else {
      await this.terminal(actor, lease, code === 'EVENT_ID_CONFLICT' ? 'EVENT_ID_CONFLICT' : `FOLLOWUP_ENGINE_HTTP_${status}`);
    }
  }

  private async ack(actor: Actor, lease: Lease, receipt: ReceiptDto) {
    const { workspaceId } = actor;
    await this.prisma.withWorkspace(workspaceId, async tx => {
      // Serialize claims of an identical receipt across different event IDs. An
      // out-of-scope receipt never turns into another event's confirmation.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${workspaceId + ':receipt:' + receipt.receiptId}, 0))`;
      const updated = await tx.$executeRaw`
        UPDATE public.followup_outbox q
        SET state = 'acked', receipt_id = ${receipt.receiptId}::uuid, engine_received_at = ${new Date(receipt.receivedAt)},
            acked_at = clock_timestamp(), lease_token = NULL, lease_until = NULL, last_error_code = NULL
        WHERE q.workspace_id = ${workspaceId}::uuid AND q.event_id = ${lease.eventId}::uuid AND q.state = 'leased'
          AND q.lease_token = ${lease.token}::uuid AND q.lease_until > clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM public.followup_outbox r
            WHERE r.workspace_id = q.workspace_id AND r.receipt_id = ${receipt.receiptId}::uuid AND r.event_id <> q.event_id)
      `;
      if (!updated) await this.reschedule(tx, workspaceId, lease, 'dead', 'FOLLOWUP_RECEIPT_CONFLICT');
      else if (receipt.status === 'duplicate') this.logger.log('FOLLOWUP_OUTCOME_DUPLICATE_RECEIPT');
    });
  }

  private async terminal(actor: Actor, lease: Lease, code: string) {
    await this.prisma.withWorkspace(actor.workspaceId, tx => this.reschedule(tx, actor.workspaceId, lease, 'dead', code));
  }

  private async retry(actor: Actor, lease: Lease, code: string, retryAfter = 0) {
    if (lease.attempt >= MAX_ATTEMPTS) return this.terminal(actor, lease, code);
    const backoff = Math.min(MAX_BACKOFF_SECONDS, 10 * 2 ** (lease.attempt - 1));
    const jitter = Math.floor(Math.random() * backoff / 4);
    const delay = Math.min(MAX_BACKOFF_SECONDS, Math.max(retryAfter, backoff + jitter));
    await this.prisma.withWorkspace(actor.workspaceId, tx => this.reschedule(tx, actor.workspaceId, lease, 'pending', code, delay));
  }

  private async reschedule(
    tx: Prisma.TransactionClient, workspaceId: string, lease: Lease,
    state: 'pending' | 'waiting_context' | 'dead', code: string, delay = 0, countAttempt = true,
  ) {
    const changed = await tx.$executeRaw`
      UPDATE public.followup_outbox SET state = ${state},
        lease_token = NULL, lease_until = NULL, last_error_code = ${code},
        next_attempt_at = clock_timestamp() + (${delay}::int * interval '1 second'),
        dead_at = CASE WHEN ${state} = 'dead' THEN clock_timestamp() END,
        attempt_count = attempt_count - ${countAttempt ? 0 : 1}::int
      WHERE workspace_id = ${workspaceId}::uuid AND event_id = ${lease.eventId}::uuid
        AND state = 'leased' AND lease_token = ${lease.token}::uuid AND lease_until > clock_timestamp()
    `;
    if (changed && state === 'dead') this.logger.error(`FOLLOWUP_OUTCOME_DEAD ${code}`);
    if (changed && state === 'pending' && code !== 'FOLLOWUP_ENGINE_AUTH') this.logger.warn(`FOLLOWUP_OUTCOME_RETRY ${code}`);
  }
}

@Module({
  imports: [ConfigModule, ServiceModule],
  providers: [FollowupOutcomeDispatcher],
  exports: [FollowupOutcomeDispatcher],
})
export class FollowupOutcomeWorkerModule {}
